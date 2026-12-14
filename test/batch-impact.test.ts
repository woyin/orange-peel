import assert from "node:assert/strict";
import { posix } from "node:path";
import test from "node:test";
import { findAffectedTests } from "../src/affected-tests.ts";
import {
  analyzeChangeImpact,
  analyzeImpactWithGraph,
  createImpactGraph,
  shortestImpactPath,
} from "../src/change-impact.ts";
import { analyzeDiffImpact } from "../src/diff-impact.ts";
import type { ProjectIndexer } from "../src/indexer.ts";
import type { FileEntry, FolderSummary } from "../src/types.ts";

interface Stats {
  refreshes: number;
  folders: number;
  caches: number;
}

function fixture(
  imports: Record<string, string[]>,
  folderImports: Record<string, string[]> = {},
): { indexer: ProjectIndexer; stats: Stats } {
  const files = Object.fromEntries(Object.entries(imports).map(([path, resolvedImports]) => [path, {
    path, folder: posix.dirname(path), language: "TypeScript", mtimeMs: 0, size: 0,
    imports: [], resolvedImports, exports: [],
  } satisfies FileEntry]));
  const folders: FolderSummary[] = Object.entries(folderImports).map(([path, internalDeps]) => ({
    path, internalDeps, fileCount: 0, languages: {}, exports: [],
  }));
  const stats: Stats = { refreshes: 0, folders: 0, caches: 0 };
  let refreshed = false;
  const indexer: Pick<ProjectIndexer, "refresh" | "getCache" | "getFolders"> = {
    async refresh(force) {
      assert.equal(force, false);
      await Promise.resolve();
      refreshed = true;
      stats.refreshes++;
      return { totalFiles: Object.keys(files).length, scanned: 0, updated: 0, removed: 0, elapsedMs: 0 };
    },
    getCache() {
      assert.equal(refreshed, true);
      stats.caches++;
      return { version: 6, root: "/project", updatedAt: "", files };
    },
    getFolders: () => {
      stats.folders++;
      return folders;
    },
  };
  return { indexer: indexer as ProjectIndexer, stats };
}

const dependencies = {
  "core/a.ts": [],
  "core/b.ts": ["core/a.ts"],
  "app/bridge.ts": ["core/a.ts", "core/b.ts"],
  "app/use.ts": ["app/bridge.ts", "core/b.ts"],
  "ui/view.ts": ["app/use.ts"],
  "checks/changed.test.ts": ["app/use.ts", "core/b.ts"],
  "checks/smoke.test.ts": ["app/use.ts", "core/b.ts"],
  "checks/view.test.ts": ["ui/view.ts"],
};

test("one batch analysis shares the reverse graph and SCC across changed files", async () => {
  const { indexer, stats } = fixture(dependencies);
  const report = await analyzeDiffImpact(indexer, [
    "./core/b.ts", "./checks/changed.test.ts", "core\\a.ts", "././core/a.ts", "./gone.ts",
  ]);
  assert.deepEqual(report, {
    changedFiles: ["checks/changed.test.ts", "core/a.ts", "core/b.ts"],
    missingFiles: ["gone.ts"],
    directProductionCount: 2,
    directProduction: ["app/bridge.ts", "app/use.ts"],
    transitiveProductionCount: 3,
    transitiveProduction: [
      { path: "app/bridge.ts", hop: 1 }, { path: "app/use.ts", hop: 1 }, { path: "ui/view.ts", hop: 2 },
    ],
    affectedFolderCount: 4,
    affectedFolders: ["app", "checks", "core", "ui"],
    impactedTestCount: 3,
    impactedTests: [
      { path: "checks/changed.test.ts", hop: 0 }, { path: "checks/smoke.test.ts", hop: 1 },
      { path: "checks/view.test.ts", hop: 3 },
    ],
    risk: {
      inFileCycleFiles: [], touchesFileCycle: false,
      inFolderCycleFolders: [], touchesFolderCycle: false, maxHop: 4,
    },
  });
  assert.equal(stats.folders, 1, "folder cycles must be computed once per batch");
});

test("batch folder and file cycle detection matches per-target analysis", async () => {
  const imports: Record<string, string[]> = {
    "left/a.ts": ["left/b.ts"],
    "left/b.ts": ["left/a.ts"],
    "left/extra.ts": ["left/a.ts"],
    "right/a.ts": ["right/b.ts"],
    "right/b.ts": ["right/a.ts"],
    "right/leaf.ts": ["right/a.ts"],
    "top.ts": ["left/a.ts", "right/a.ts"],
  };
  const folders = { left: ["left", "right"], right: ["left", "right"] };
  const single = fixture(imports, folders);
  const perTarget = await Promise.all(["left/a.ts", "right/b.ts", "top.ts"].map(async file => {
    const { indexer } = fixture(imports, folders);
    await indexer.refresh(false);
    return analyzeChangeImpact(indexer, file, Infinity);
  }));
  const batch = await analyzeDiffImpact(fixture(imports, folders).indexer, ["right/b.ts", "left/a.ts", "top.ts"]);
  assert.deepEqual(batch.risk.inFileCycleFiles, ["left/a.ts", "right/b.ts"]);
  assert.deepEqual(batch.risk.inFolderCycleFolders, ["left", "right"]);
  assert.equal(batch.risk.touchesFileCycle, perTarget.some(item => item.risk.touchesFileCycle));
  assert.equal(batch.risk.touchesFolderCycle, perTarget.some(item => item.risk.touchesFolderCycle));
  assert.equal(batch.risk.maxHop, Math.max(...perTarget.map(item => item.risk.maxHop)));
  const changed = new Set(["left/a.ts", "right/b.ts", "top.ts"]);
  assert.equal(batch.transitiveProductionCount, new Set(perTarget
    .flatMap(item => item.transitiveProduction.map(produced => produced.path))
    .filter(path => !changed.has(path))).size);
});

test("affected tests merge the same shortest hops whether analysed in batch or per file", async () => {
  const imports: Record<string, string[]> = { "src/base.ts": [] };
  for (let i = 0; i < 50; i++) imports[`src/use-${i}.ts`] = ["src/base.ts"];
  for (let i = 0; i < 50; i++) imports[`test/case-${i}.test.ts`] = [`src/use-${i % 10}.ts`];
  imports["test/direct.test.ts"] = ["src/base.ts"];
  imports["test/helper.ts"] = ["src/base.ts"];
  imports["test/via-helper.test.ts"] = ["test/helper.ts"];
  const inputs = ["src/base.ts", "src/use-3.ts", "test/case-7.test.ts"];
  const { indexer } = fixture(imports);
  const batch = await findAffectedTests(indexer, inputs);
  const hops = new Map<string, number>();
  for (const file of inputs) {
    const single = await findAffectedTests(fixture(imports).indexer, [file]);
    for (const { path, hop } of single.affectedTests) hops.set(path, Math.min(hop, hops.get(path) ?? Infinity));
  }
  assert.deepEqual(batch.affectedTests, [...hops.keys()].sort()
    .map(path => ({ path, hop: hops.get(path)! }))
    .sort((a, b) => a.hop - b.hop));
  assert.equal(batch.inputStatus, "indexed");
  assert.ok(batch.affectedTests.some(item => item.path === "test/via-helper.test.ts"));
});

test("affected tests keep empty and partial input status", async () => {
  const { indexer } = fixture({ "base.ts": [] });
  assert.deepEqual(await findAffectedTests(indexer, []), {
    inputStatus: "empty", inputFiles: [], missingFiles: [], affectedTests: [],
  });
  const partial = await findAffectedTests(indexer, ["gone.ts", "base.ts"]);
  assert.equal(partial.inputStatus, "partial");
  assert.deepEqual(partial.missingFiles, ["gone.ts"]);
});

async function graphFor(): Promise<ReturnType<typeof createImpactGraph>> {
  const { indexer } = fixture(dependencies);
  await indexer.refresh(false);
  return createImpactGraph(indexer);
}

test("large fan-in reports the maximum distance without spreading every hop into a call", async () => {
  const graph = await graphFor();
  const paths = Array.from({ length: 150000 }, (_, i) => `test/case-${i}.ts`);
  graph.reverse.set("core/a.ts", paths);
  const impact = analyzeImpactWithGraph(graph, "core/a.ts", 1);
  assert.equal(impact.risk.maxHop, 1);
  assert.equal(impact.impactedTestCount, paths.length);
  assert.equal(impact.impactedTests.length, 1);
});

test("test directories also classify modules without a test filename suffix", async () => {
  const { indexer } = fixture({ "base.ts": [], "__tests__/a.ts": ["base.ts"], "test/b.ts": ["base.ts"], "tests/c.ts": ["base.ts"] });
  const report = await findAffectedTests(indexer, ["base.ts"]);
  assert.deepEqual(report.affectedTests.map(t => t.path), ["__tests__/a.ts", "test/b.ts", "tests/c.ts"]);
});

test("shortest impact path is rebuilt on demand and stays shortest", async () => {
  const graph = await graphFor();
  const path = shortestImpactPath(graph, "core/a.ts", "ui/view.ts");
  assert.ok(path);
  assert.equal(path.hop, 3);
  assert.equal(path.path[0], "core/a.ts");
  assert.equal(path.path.at(-1), "ui/view.ts");
  assert.equal(path.path.length, path.hop + 1);
  for (let i = 1; i < path.path.length; i++) {
    assert.ok((graph.reverse.get(path.path[i - 1]) ?? []).includes(path.path[i]), "each step must be a reverse import edge");
  }
  assert.deepEqual(shortestImpactPath(graph, "ui/view.ts", "core/a.ts"), null);
  assert.deepEqual(shortestImpactPath(graph, "missing.ts", "core/a.ts"), null);
});

test("shortest path honours multiple sources and the hop cap", async () => {
  const graph = await graphFor();
  const multi = shortestImpactPath(graph, ["core/b.ts", "app/use.ts"], "checks/view.test.ts");
  assert.ok(multi);
  assert.equal(multi.source, "app/use.ts");
  assert.equal(multi.hop, 2);
  assert.deepEqual(multi.path, ["app/use.ts", "ui/view.ts", "checks/view.test.ts"]);
  const far = shortestImpactPath(graph, "core/b.ts", "checks/view.test.ts");
  assert.ok(far);
  assert.equal(far.hop, 3);
  assert.equal(shortestImpactPath(graph, "core/b.ts", "checks/view.test.ts", { maxHop: 2 }), null);
  assert.deepEqual(shortestImpactPath(graph, "core/a.ts", "core/a.ts"), {
    source: "core/a.ts", target: "core/a.ts", path: ["core/a.ts"], hop: 0,
  });
  assert.equal(graph.reverse.size, 5);
});

test("single-target analysis and the graph share one code path", async () => {
  const { indexer } = fixture(dependencies);
  await indexer.refresh(false);
  const direct = analyzeChangeImpact(indexer, "core/a.ts", 5);
  const graph = createImpactGraph(indexer);
  assert.equal(direct.transitiveProductionCount, 4);
  assert.deepEqual(direct.impactedTests.map(item => item.path), [
    "checks/changed.test.ts", "checks/smoke.test.ts", "checks/view.test.ts",
  ]);
  assert.equal(shortestImpactPath(graph, "core/a.ts", "checks/view.test.ts")?.hop, 4);
});
