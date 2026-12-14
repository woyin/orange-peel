#!/usr/bin/env node
// Disk-level cold/incremental index benchmark for orange-peel.
//
// Generates a throwaway but real repository (default 10,000 TypeScript files with
// resolving relative imports) inside os.tmpdir(), then measures against the disk
// cache .pi/cache/project-index.json:
//
//   1. cold build        fresh ProjectIndexer, empty cache, refresh()
//   2. no-change refresh refresh() with nothing touched
//   3. one-file change   refresh() after one edit + incremental updateFile()
//   4. concurrent        N overlapping refresh() calls
//   5. RSS               resident set size after every phase plus sampled peak
//
// Every phase asserts the resulting file and edge counts, so a fast-but-wrong
// index cannot pass. Nothing outside the temp directory is written, no
// dependencies are installed, and no model is called.
//
// Usage: node docs/benchmarks/disk-index.mjs [--files 10000] [--pad 320]
//        [--concurrency 8] [--json] [--keep]
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { arch, cpus, release, tmpdir, totalmem } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { ProjectIndexer } from "../../src/indexer.ts";

const CACHE = ".pi/cache/project-index.json";
const SUBDIRS_PER_MODULE = 10;

const { values } = parseArgs({
  options: {
    files: { type: "string", default: "10000" },
    pad: { type: "string", default: "320" },
    concurrency: { type: "string", default: "8" },
    json: { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
  },
});

const total = Math.max(2, Number.parseInt(values.files, 10) || 10000);
const pad = Math.max(0, Number.parseInt(values.pad, 10) || 0);
const concurrency = Math.max(2, Number.parseInt(values.concurrency, 10) || 8);
// 400 leaf folders keep the walk realistic without an absurd fan-out.
const filesPerFolder = Math.max(1, Math.round(total / 400));
const folderCount = Math.ceil(total / filesPerFolder);
const expected = total;
const expectedEdges = expected - 1;
// Edit targets follow the generated layout so tiny --files sizes still work.
const editLocal = Math.min(1, filesPerFolder - 1);
const EDITED = `mod00/sub00/m${editLocal}.ts`;
// The edited file is imported by its successor in the folder, or by the next folder's first file.
const EDITED_IMPORTER = editLocal + 1 < filesPerFolder
  ? `mod00/sub00/m${editLocal + 1}.ts`
  : folderCount > 1 ? "mod00/sub01/m0.ts" : undefined;
const WATCHED = folderCount > 1 ? `mod00/sub01/m${filesPerFolder - 1}.ts` : `mod00/sub00/m${filesPerFolder - 1}.ts`;

const pad2 = (value) => String(value).padStart(2, "0");
const rss = () => process.memoryUsage().rss;
const mb = (bytes) => Math.round((bytes / 1048576) * 10) / 10;
const round = (ms) => Math.round(ms * 10) / 10;

/** Folder index -> repo-relative folder path, e.g. 13 -> "mod01/sub03". */
function folderPath(index) {
  return `mod${pad2(Math.floor(index / SUBDIRS_PER_MODULE))}/sub${pad2(index % SUBDIRS_PER_MODULE)}`;
}

function filePath(folderIndex, localIndex) {
  return `${folderPath(folderIndex)}/m${localIndex}.ts`;
}

/** One import per file, so every file except the very first has exactly one resolved edge. */
function importLine(folderIndex, localIndex, count) {
  if (localIndex > 0) return `import { v${localIndex - 1} } from "./m${localIndex - 1}.ts";`;
  if (folderIndex === 0) return "";
  const sibling = folderIndex % SUBDIRS_PER_MODULE === 0
    ? `../../${folderPath(folderIndex - 1)}/m${count - 1}.ts`
    : `../sub${pad2((folderIndex - 1) % SUBDIRS_PER_MODULE)}/m${count - 1}.ts`;
  return `import { v${count - 1} } from "${sibling}";`;
}

function sourceFor(folderIndex, localIndex, count) {
  const header = importLine(folderIndex, localIndex, count);
  const filler = pad > 0 ? `// ${"filler ".repeat(Math.ceil(pad / 7)).slice(0, pad)}\n` : "";
  return `${header ? header + "\n" : ""}${filler}` +
    `export interface Shape${localIndex} { value: number; label: string }\n` +
    `export const v${localIndex} = ${localIndex};\n` +
    `export function use${localIndex}(input: Shape${localIndex}): number { return input.value + v${localIndex}; }\n`;
}

async function writeRepo(root) {
  let written = 0;
  let bytes = 0;
  for (let folder = 0; folder < folderCount; folder++) {
    const count = Math.min(filesPerFolder, total - written);
    const dir = path.join(root, folderPath(folder));
    await mkdir(dir, { recursive: true });
    const batch = [];
    for (let local = 0; local < count; local++) {
      const source = sourceFor(folder, local, count);
      bytes += Buffer.byteLength(source);
      batch.push(writeFile(path.join(dir, `m${local}.ts`), source));
      if (batch.length === 256) await Promise.all(batch.splice(0));
    }
    await Promise.all(batch);
    written += count;
  }
  return { written, bytes };
}

function edgeCount(indexer) {
  return Object.values(indexer.getCache().files).reduce((sum, entry) => sum + entry.resolvedImports.length, 0);
}

let peak = rss();
function startSampler() {
  const timer = setInterval(() => {
    peak = Math.max(peak, rss());
  }, 20);
  timer.unref();
  return () => clearInterval(timer);
}

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: !!ok, detail });
}

function printReport(report) {
  const { machine, repo, phases } = report;
  console.log(`# orange-peel disk index benchmark
`);
  console.log(`${machine.platform} ${machine.arch} | ${machine.cpu} (${machine.cores} cores, ${machine.totalMemMb} MB) | node ${machine.node}`);
  console.log(`${repo.files} files in ${repo.folders} folders, ${repo.importEdges} import edges, ${(repo.sourceBytes / 1048576).toFixed(1)} MB source, cache ${(repo.cacheBytes / 1048576).toFixed(1)} MB\n`);
  const rows = [
    ["cold build", `${phases.cold.refreshMs} ms`, `scanned ${phases.cold.scanned}, updated ${phases.cold.updated}`, `${phases.cold.rssMb} MB`],
    ["no-change refresh", `${phases.noChange.refreshMs} ms`, `updated ${phases.noChange.updated}, removed ${phases.noChange.removed}`, `${phases.noChange.rssMb} MB`],
    ["one-file refresh", `${phases.singleChange.refreshMs} ms`, `updated ${phases.singleChange.updated}`, `${phases.singleChange.rssMb} MB`],
    ["one-file updateFile", `${phases.incremental.updateMs} ms`, `updated ${phases.incremental.updated}`, `${phases.incremental.rssMb} MB`],
    ["concurrent refresh x" + phases.concurrent.calls, `${phases.concurrent.wallMs} ms`, `coalesced ${phases.concurrent.coalesced}/${phases.concurrent.calls}`, `${phases.concurrent.rssMb} MB`],
    ["cache reload", `${phases.reload.loadMs} ms`, `${phases.reload.files} files, ${phases.reload.edges} edges`, `${phases.reload.rssMb} MB`],
  ];
  console.log("| phase | wall time | result | RSS |");
  console.log("| --- | --- | --- | --- |");
  for (const row of rows) console.log(`| ${row.join(" | ")} |`);
  console.log(`\npeak RSS ${report.machine.peakRssMb} MB\n`);
  for (const entry of checks) console.log(`${entry.ok ? "ok  " : "FAIL"} ${entry.name}: ${entry.detail}`);
  console.log(`\n${report.ok ? "PASS" : "FAIL"} (${checks.filter((entry) => entry.ok).length}/${checks.length} checks)`);
}

const root = await mkdtemp(path.join(tmpdir(), "orange-peel-disk-"));
const phases = {};
try {
  const genStart = performance.now();
  const generated = await writeRepo(root);
  const genMs = round(performance.now() - genStart);
  check("generated file count", generated.written === expected, `wrote ${generated.written}, expected ${expected}`);

  // 1. Cold build: fresh indexer, no cache on disk, one full walk and read.
  const stopSampler = startSampler();
  const coldStart = performance.now();
  const indexer = new ProjectIndexer(root, { cachePath: CACHE });
  await indexer.loadCache();
  const cold = await indexer.refresh();
  const coldWall = round(performance.now() - coldStart);
  const coldCache = Object.keys(indexer.getCache().files).length;
  const coldEdges = edgeCount(indexer);
  const rssCold = rss();
  phases.cold = { wallMs: coldWall, refreshMs: cold.elapsedMs, ...cold, cacheEntries: coldCache, edges: coldEdges, rssMb: mb(rssCold) };
  check("cold totalFiles", cold.totalFiles === expected, `${cold.totalFiles} vs ${expected}`);
  check("cold updated", cold.updated === expected, `${cold.updated} vs ${expected}`);
  check("cold cache entries", coldCache === expected, `${coldCache} vs ${expected}`);
  check("cold resolved edges", coldEdges === expectedEdges, `${coldEdges} vs ${expectedEdges}`);

  // 2. No-change refresh: unchanged entries must be reused, nothing rewritten.
  const warm = await indexer.refresh();
  phases.noChange = { refreshMs: warm.elapsedMs, ...warm, rssMb: mb(rss()) };
  check("no-change updated", warm.updated === 0, `${warm.updated} vs 0`);
  check("no-change removed", warm.removed === 0, `${warm.removed} vs 0`);
  check("no-change totalFiles", warm.totalFiles === expected, `${warm.totalFiles} vs ${expected}`);

  // 3a. One file changed, then a full refresh: exactly one entry re-read.
  const editedPath = path.join(root, EDITED);
  await writeFile(editedPath, (await readFile(editedPath, "utf8")) + "export const edited = true;\n");
  const single = await indexer.refresh();
  const editedEntry = indexer.getCache().files[EDITED];
  const editedDeps = indexer.getDependencies(EDITED, "both");
  phases.singleChange = { refreshMs: single.elapsedMs, ...single, rssMb: mb(rss()) };
  check("single-change updated", single.updated === 1, `${single.updated} vs 1`);
  check("single-change totalFiles", single.totalFiles === expected, `${single.totalFiles} vs ${expected}`);
  check("single-change exports", editedEntry?.exports.includes("edited"), `exports=${editedEntry?.exports.join(",")}`);
  const expectedImports = editLocal > 0 ? 1 : 0;
  check("single-change imports",
    editedDeps.imports.length === expectedImports && editedDeps.resolvedImports.length === expectedImports,
    `imports=${editedDeps.imports.length} resolved=${editedDeps.resolvedImports.length}`);
  check("single-change importedBy",
    EDITED_IMPORTER ? editedDeps.importedBy.includes(EDITED_IMPORTER) : editedDeps.importedBy.length === 0,
    `importedBy=${editedDeps.importedBy.join(",") || "none"}`);

  // 3b. Incremental path the file watcher uses: one file, no full walk.
  const watched = path.join(root, WATCHED);
  await writeFile(watched, (await readFile(watched, "utf8")) + "export const watched = true;\n");
  const updateStart = performance.now();
  const changed = await indexer.updateFile(watched);
  const updateMs = round(performance.now() - updateStart);
  const watchedEntry = indexer.getCache().files[WATCHED];
  const filesAfterUpdate = Object.keys(indexer.getCache().files).length;
  phases.incremental = { updateMs, updated: changed ? 1 : 0, totalFiles: filesAfterUpdate, rssMb: mb(rss()) };
  check("updateFile reported change", changed === true, String(changed));
  check("updateFile kept file count", filesAfterUpdate === expected, `${filesAfterUpdate} vs ${expected}`);
  check("updateFile applied edit", watchedEntry?.exports.includes("watched"), `exports=${watchedEntry?.exports.join(",")}`);

  // 4. Concurrent refresh: overlapping calls must coalesce into one scan.
  const concStart = performance.now();
  const results = await Promise.all(Array.from({ length: concurrency }, () => indexer.refresh()));
  const concWall = round(performance.now() - concStart);
  const identical = results.filter((result) => result === results[0]).length;
  phases.concurrent = {
    calls: concurrency, wallMs: concWall, coalesced: identical,
    totals: [...new Set(results.map((result) => result.totalFiles))], rssMb: mb(rss()),
  };
  check("concurrent coalesced", identical === concurrency, `${identical}/${concurrency} identical results`);
  check("concurrent totalFiles", results.every((result) => result.totalFiles === expected), "all calls agree");

  // 5. Reload from disk: the persisted cache must reproduce the same graph.
  const reload = new ProjectIndexer(root, { cachePath: CACHE });
  const loadStart = performance.now();
  await reload.loadCache();
  const reloadMs = round(performance.now() - loadStart);
  const reloadFiles = Object.keys(reload.getCache().files).length;
  const reloadEdges = edgeCount(reload);
  phases.reload = { loadMs: reloadMs, files: reloadFiles, edges: reloadEdges, rssMb: mb(rss()) };
  check("cache parsed", reload.getCache().updatedAt !== "", `updatedAt=${reload.getCache().updatedAt}`);
  check("reload file count", reloadFiles === expected, `${reloadFiles} vs ${expected}`);
  check("reload resolved edges", reloadEdges === expectedEdges, `${reloadEdges} vs ${expectedEdges}`);

  stopSampler();
  const cacheBytes = (await stat(path.join(root, CACHE))).size;
  const report = {
    machine: {
      platform: `${process.platform} ${release()}`, arch, cpu: (cpus()[0]?.model ?? "unknown").trim(),
      cores: cpus().length, totalMemMb: mb(totalmem()), node: process.version, peakRssMb: Math.max(mb(peak), ...Object.values(phases).map(phase => phase.rssMb)),
    },
    repo: {
      root, files: expected, folders: folderCount, filesPerFolder, importEdges: expectedEdges,
      sourceBytes: generated.bytes, avgFileBytes: Math.round(generated.bytes / expected),
      padBytes: pad, cacheBytes, cachePath: CACHE, genMs,
    },
    phases,
    checks,
    ok: checks.every((entry) => entry.ok),
  };
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
  process.exitCode = report.ok ? 0 : 1;
} finally {
  if (values.keep) console.error(`kept ${root}`);
  else await rm(root, { recursive: true, force: true });
}
