#!/usr/bin/env node
// Deterministic batch-impact benchmark: old per-target rebuild vs v0.10 shared graph.
// Usage: node --expose-gc scripts/benchmark-impact.mjs [--files=10000] [--runs=5] [--json]
import { isTestFile, stronglyConnectedComponents } from "../src/health.ts";
import {
  analyzeImpactWithGraph,
  createImpactGraph,
  shortestImpactPath,
} from "../src/change-impact.ts";

const startedAt = performance.now();

function arg(name, fallback) {
  const prefix = "--" + name + "=";
  const hit = process.argv.find(value => value.startsWith(prefix));
  return hit ? Number(hit.slice(prefix.length)) : fallback;
}

const FILE_COUNT = arg("files", 10000);
const RUNS = arg("runs", 5);
const JSON_OUT = process.argv.includes("--json");

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Fixed synthetic repo: 90% production, 10% tests, chains, fan-in, file cycles and folder cycles. */
function syntheticProject(total) {
  const random = rng(0x5eed1234);
  const testCount = Math.round(total * 0.1);
  const prodCount = total - testCount;
  const production = Array.from({ length: prodCount }, (_, i) => "src/mod-" + String(i).padStart(4, "0") + ".ts");
  const tests = Array.from({ length: testCount }, (_, i) => "test/case-" + String(i).padStart(4, "0") + ".test.ts");
  const imports = new Map();
  for (let i = 0; i < production.length; i++) {
    const targets = [];
    if (i > 0) targets.push(production[i - 1]);
    for (let k = 0; k < 2; k++) targets.push(production[Math.floor(random() * Math.max(1, i))]);
    if (i > 4 && i % 500 === 0) targets.push(production[i - 1]);
    imports.set(production[i], [...new Set(targets.filter(target => target !== production[i]))]);
  }
  for (let i = 0; i < tests.length; i++) {
    const targets = new Set();
    const picks = 1 + Math.floor(random() * 3);
    for (let k = 0; k < picks; k++) targets.add(production[Math.floor(random() * prodCount)]);
    imports.set(tests[i], [...targets]);
  }
  const files = Object.fromEntries([...imports].map(([path, resolvedImports]) => [path, {
    path,
    folder: path.slice(0, path.lastIndexOf("/")),
    language: "TypeScript",
    mtimeMs: 0,
    size: 0,
    imports: [],
    resolvedImports,
    exports: [],
  }]));
  const folderDeps = new Map();
  for (const [path, resolvedImports] of imports) {
    const folder = path.slice(0, path.lastIndexOf("/"));
    const deps = folderDeps.get(folder) ?? new Set();
    for (const target of resolvedImports) deps.add(target.slice(0, target.lastIndexOf("/")));
    folderDeps.set(folder, deps);
  }
  const folders = [...folderDeps].map(([path, internalDeps]) => ({
    path, internalDeps: [...internalDeps].filter(dep => dep !== path), fileCount: 0, languages: {}, exports: [],
  }));
  return { files, folders, production };
}

function fakeIndexer(project) {
  return {
    async refresh() {
      return { totalFiles: Object.keys(project.files).length, scanned: 0, updated: 0, removed: 0, elapsedMs: 0 };
    },
    getCache: () => ({ version: 5, root: "/bench", updatedAt: "", files: project.files }),
    getFolders: () => project.folders,
  };
}

// ---- old v0.9.1 algorithm, copied so the comparison uses the same inputs and outputs ----
function oldNodesInCycles(graph) {
  const normalized = new Map();
  for (const [node, targets] of graph) {
    normalized.set(node, [...new Set(targets.filter(target => target !== node && graph.has(target)))]);
  }
  const cyclic = new Set();
  for (const component of stronglyConnectedComponents(normalized)) {
    if (component.length > 1) for (const node of component) cyclic.add(node);
  }
  return cyclic;
}

function oldBuildReverseEdges(files) {
  const reverse = new Map();
  const add = (target, importer) => {
    let set = reverse.get(target);
    if (!set) { set = new Set(); reverse.set(target, set); }
    set.add(importer);
  };
  const goByFolder = new Map();
  for (const entry of Object.values(files)) {
    if (entry.language === "Go") {
      const list = goByFolder.get(entry.folder) ?? [];
      list.push(entry.path);
      goByFolder.set(entry.folder, list);
    }
  }
  for (const entry of Object.values(files)) {
    for (const target of entry.resolvedImports) {
      if (Object.hasOwn(files, target)) {
        if (target !== entry.path) add(target, entry.path);
      } else if (goByFolder.has(target)) {
        for (const member of goByFolder.get(target)) if (member !== entry.path) add(member, entry.path);
      }
    }
  }
  return new Map([...reverse].map(([key, set]) => [key, [...set].sort()]));
}

function oldAnalyze(indexer, targetPath, limit = 20) {
  const { files } = indexer.getCache();
  const target = files[targetPath];
  const reverse = oldBuildReverseEdges(files);
  const productionHops = new Map();
  const impactedTests = new Map();
  const traversed = new Set([targetPath]);
  const queue = [{ path: targetPath, hop: 0 }];
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    for (const importer of reverse.get(current.path) ?? []) {
      if (traversed.has(importer)) continue;
      const nextHop = current.hop + 1;
      traversed.add(importer);
      (isTestFile(importer) ? impactedTests : productionHops).set(importer, nextHop);
      queue.push({ path: importer, hop: nextHop });
    }
  }
  const transitiveProd = [...productionHops.entries()].filter(([file]) => file !== targetPath)
    .map(([file, hop]) => ({ path: file, hop })).sort((a, b) => a.hop - b.hop || a.path.localeCompare(b.path));
  const directProd = transitiveProd.filter(item => item.hop === 1).map(item => item.path);
  const tests = [...impactedTests.entries()].map(([file, hop]) => ({ path: file, hop }))
    .sort((a, b) => a.hop - b.hop || a.path.localeCompare(b.path));
  const folders = new Set();
  if (target) folders.add(target.folder);
  for (const item of transitiveProd) {
    const entry = files[item.path];
    if (entry) folders.add(entry.folder);
  }
  const prodEntries = Object.values(files).filter(file => !isTestFile(file.path));
  const cyclicFiles = oldNodesInCycles(new Map(prodEntries.map(file => [file.path, file.resolvedImports])));
  const cyclicFolders = oldNodesInCycles(new Map(indexer.getFolders().map(folder => [folder.path, folder.internalDeps])));
  const inFileCycle = cyclicFiles.has(targetPath);
  const touchesFileCycle = inFileCycle || directProd.some(file => cyclicFiles.has(file));
  const inFolderCycle = target ? cyclicFolders.has(target.folder) : false;
  const touchesFolderCycle = inFolderCycle || directProd.some(file => {
    const folder = files[file]?.folder;
    return folder !== undefined && cyclicFolders.has(folder);
  });
  const maxHop = Math.max(0, ...transitiveProd.map(item => item.hop), ...tests.map(item => item.hop));
  return {
    directProduction: directProd.slice(0, limit),
    transitiveProduction: transitiveProd.slice(0, limit),
    impactedTests: tests.slice(0, limit),
    affectedFolders: [...folders].sort().slice(0, limit),
    risk: { inFileCycle, touchesFileCycle, inFolderCycle, touchesFolderCycle, maxHop },
  };
}

function summarize(results) {
  const checksum = results.reduce((sum, item) =>
    sum + item.directProduction.length + item.transitiveProduction.length * 31
      + item.impactedTests.length * 131 + item.risk.maxHop * 17, 0);
  return {
    hopChecksum: checksum,
    direct: results.reduce((sum, item) => sum + item.directProduction.length, 0),
    transitive: results.reduce((sum, item) => sum + item.transitiveProduction.length, 0),
    tests: results.reduce((sum, item) => sum + item.impactedTests.length, 0),
    maxHop: Math.max(0, ...results.map(item => item.risk.maxHop)),
    cycleHits: results.filter(item => item.risk.touchesFileCycle || item.risk.touchesFolderCycle).length,
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function heapMb() {
  globalThis.gc?.();
  return process.memoryUsage().heapUsed / 2 ** 20;
}

const project = syntheticProject(FILE_COUNT);
const indexer = fakeIndexer(project);
const targetsFor = count => Array.from({ length: count }, (_, i) =>
  project.production[Math.floor((i + 1) * project.production.length / (count + 1))]);

const coldStartMs = performance.now() - startedAt;
const rows = [];
let parity = true;

for (const count of [1, 10, 100]) {
  const targets = targetsFor(count);
  const oldTimes = [];
  const coldTimes = [];
  const hotTimes = [];
  const oldHeaps = [];
  const newHeaps = [];
  let oldSummary;
  let newSummary;

  for (let run = 0; run < RUNS; run++) {
    const beforeOld = heapMb();
    const oldStart = performance.now();
    oldSummary = summarize(targets.map(file => oldAnalyze(indexer, file, Infinity)));
    oldTimes.push(performance.now() - oldStart);
    oldHeaps.push(process.memoryUsage().heapUsed / 2 ** 20 - beforeOld);

    const beforeCold = heapMb();
    const coldStartAt = performance.now();
    const graph = createImpactGraph(indexer);
    newSummary = summarize(targets.map(file => analyzeImpactWithGraph(graph, file, Infinity)));
    coldTimes.push(performance.now() - coldStartAt);
    newHeaps.push(process.memoryUsage().heapUsed / 2 ** 20 - beforeCold);

    const hotStart = performance.now();
    const hotSummary = summarize(targets.map(file => analyzeImpactWithGraph(graph, file, Infinity)));
    hotTimes.push(performance.now() - hotStart);
    if (JSON.stringify(hotSummary) !== JSON.stringify(newSummary)) parity = false;

    // Explain query on the reused graph: rebuilt per request, not stored as all-pairs.
    const path = shortestImpactPath(graph, targets[0], project.production[project.production.length - 1], { maxHop: 64 });
    if (path && path.path[0] !== targets[0]) parity = false;
  }
  if (JSON.stringify(oldSummary) !== JSON.stringify(newSummary)) parity = false;
  rows.push({
    changes: count,
    oldMs: median(oldTimes),
    newColdMs: median(coldTimes),
    newHotMs: median(hotTimes),
    oldHeapMb: median(oldHeaps),
    newHeapMb: median(newHeaps),
    oldSummary,
    newSummary,
  });
}

const output = {
  files: Object.keys(project.files).length,
  folders: project.folders.length,
  coldStartMs,
  parity,
  rows: rows.map(row => ({
    changes: row.changes,
    oldMs: Number(row.oldMs.toFixed(1)),
    newColdMs: Number(row.newColdMs.toFixed(1)),
    newHotMs: Number(row.newHotMs.toFixed(1)),
    speedupCold: Number((row.oldMs / row.newColdMs).toFixed(2)),
    speedupHot: Number((row.oldMs / row.newHotMs).toFixed(2)),
    oldHeapMb: Number(row.oldHeapMb.toFixed(1)),
    newHeapMb: Number(row.newHeapMb.toFixed(1)),
    oldHops: row.oldSummary,
    newHops: row.newSummary,
  })),
};

if (JSON_OUT) {
  console.log(JSON.stringify(output, null, 2));
} else {
  console.log("# Batch impact benchmark: " + output.files + " files, " + output.folders
    + " folders, cold start " + output.coldStartMs.toFixed(0) + " ms");
  console.log("| changes | old ms | new cold ms | new hot ms | speedup cold | speedup hot | old heap MB | new heap MB |");
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const row of output.rows) {
    console.log("| " + row.changes + " | " + row.oldMs + " | " + row.newColdMs + " | " + row.newHotMs
      + " | " + row.speedupCold + "x | " + row.speedupHot + "x | " + row.oldHeapMb + " | " + row.newHeapMb + " |");
  }
  console.log("\nresult parity (counts, hop checksum, maxHop, cycle hits): " + (output.parity ? "identical" : "MISMATCH"));
  if (!output.parity) process.exitCode = 1;
}
