import { loadSnapshot } from "./coverage-status.mjs";
import { readFile } from "node:fs/promises";
import path from "node:path";

function indexedPath(input, files) {
  if (typeof input !== "string") throw new Error("Expected a repository-relative path string");
  const file = input.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (!Object.hasOwn(files, file)) throw new Error(`Unindexed path in test metadata: ${input}`);
  return file;
}

async function addCoverage(result, tests, file, name, indexed, root) {
  const data = JSON.parse(await readFile(file, "utf8"));
  const versioned = data?.format === "orange-peel-v1";
  if (name && !versioned) throw new Error("--coverage-function requires a refreshed V8 snapshot");
  let map = data;
  let entries = null;
  result.coverageStatus = "unverified";
  if (versioned) {
    const snapshot = await loadSnapshot(data, tests, result.inputFiles, indexed, root);
    if (snapshot.stale.length) {
      result.coverageStatus = "stale";
      result.coverageDrift = snapshot.stale;
      result.coverageHits = [];
      if (name) result.functionHits = [];
      result.unmeasuredTests = [...tests];
      result.coverageOrder = [...tests];
      return;
    }
    result.coverageStatus = "fresh";
    map = snapshot.map;
    entries = snapshot.entries;
  }
  if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error("Expected a test-to-files coverage map");
  const changed = new Set(result.inputFiles);
  const hits = new Set();
  for (const [test, paths] of Object.entries(map)) {
    if (!tests.has(test) || !Array.isArray(paths) || !paths.every(path => typeof path === "string")) {
      throw new Error(`Invalid coverage entry for ${test}`);
    }
    if (paths.some(path => changed.has(path))) hits.add(test);
  }
  const all = [...tests];
  // Preserve static hop order among equally covered tests. Manifest order is arbitrary.
  const candidates = new Set([...result.runnableTests, ...all]);
  result.coverageHits = [...candidates].filter(test => hits.has(test));
  result.unmeasuredTests = all.filter(test => !Object.hasOwn(map, test));
  const direct = all.filter(test => changed.has(test));
  const unknown = result.runnableTests.filter(test => !Object.hasOwn(map, test));
  if (name) result.functionHits = result.coverageHits.filter(test => entries?.[test]?.[result.inputFiles[0]]?.includes(name));
  const order = new Set([...direct, ...(result.functionHits ?? []), ...result.coverageHits, ...unknown, ...result.runnableTests]);
  result.coverageOrder = result.inputStatus === "partial" ? all : [...order];
}

export async function addTestSelection(result, values, indexer) {
  const list = values["test-list"];
  const coverage = values["coverage-map"];
  const name = values["coverage-function"];
  if (name !== undefined && (!name.trim() || !coverage || result.inputFiles.length !== 1)) {
    throw new Error("--coverage-function requires --coverage-map and one input file");
  }
  if (coverage !== undefined && list === undefined) throw new Error("--coverage-map requires --test-list");
  if (list === undefined) return;
  if (!values.json) throw new Error("--test-list requires --json");
  const root = path.resolve(indexer.root);
  const paths = JSON.parse(await readFile(path.resolve(root, list), "utf8"));
  if (!Array.isArray(paths) || !paths.length) throw new Error("--test-list requires a non-empty JSON array");
  const { files } = indexer.getCache();
  const tests = new Set(paths.map(file => indexedPath(file, files)));
  // Partition only after traversal. Unlisted helpers can connect sources to real tests.
  result.runnableTests = [];
  result.unlistedCandidates = [];
  for (const { path } of result.affectedTests) {
    (tests.has(path) ? result.runnableTests : result.unlistedCandidates).push(path);
  }
  if (coverage !== undefined) await addCoverage(result, tests, path.resolve(root, coverage), name, files, root);
}
