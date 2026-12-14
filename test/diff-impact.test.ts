import assert from "node:assert/strict";
import { findAffectedTests } from "../src/affected-tests.ts";

import { posix } from "node:path";
import test from "node:test";
import { analyzeDiffImpact, formatDiffImpactMarkdown } from "../src/diff-impact.ts";
import type { ProjectIndexer } from "../src/indexer.ts";
import type { FileEntry, FolderSummary } from "../src/types.ts";

function fixture(imports: Record<string, string[]>, folderImports: Record<string, string[]> = {}): ProjectIndexer {
  const files = Object.fromEntries(Object.entries(imports).map(([path, resolvedImports]) => [path, {
    path, folder: posix.dirname(path), language: "TypeScript", mtimeMs: 0, size: 0,
    imports: [], resolvedImports, exports: [],
  } satisfies FileEntry]));
  const folders: FolderSummary[] = Object.entries(folderImports).map(([path, internalDeps]) => ({
    path, internalDeps, fileCount: 0, languages: {}, exports: [],
  }));
  let refreshed = false;
  const indexer: Pick<ProjectIndexer, "refresh" | "getCache" | "getFolders"> = {
    async refresh(force) {
      assert.equal(force, false);
      await Promise.resolve();
      refreshed = true;
      return { totalFiles: Object.keys(files).length, scanned: 0, updated: 0, removed: 0, elapsedMs: 0 };
    },
    getCache() {
      assert.equal(refreshed, true);
      return { version: 6, root: "/project", updatedAt: "", files };
    },
    getFolders: () => folders,
  };
  return indexer as ProjectIndexer;
}

test("affected keeps all candidates beyond the report display limit", async () => {
  const imports: Record<string, string[]> = { "base.ts": [] };
  for (let i = 0; i < 10001; i++) imports[`test/${i}.test.ts`] = ["base.ts"];
  const result = await findAffectedTests(fixture(imports), ["base.ts"]);
  assert.equal(result.affectedTests.length, 10001);
  assert.equal(result.inputStatus, "indexed");
});

const changes = ["./core/b.ts", "./checks/changed.test.ts", "core\\a.ts", "././core/a.ts", "./gone.ts", "gone.ts", "constructor"];

function dependencyFixture(): ProjectIndexer {
  return fixture({
    "core/a.ts": [],
    "core/b.ts": ["core/a.ts"],
    "app/bridge.ts": ["core/a.ts", "core/b.ts"],
    "app/use.ts": ["app/bridge.ts", "core/b.ts"],
    "ui/view.ts": ["app/use.ts"],
    "checks/changed.test.ts": ["app/use.ts", "core/b.ts"],
    "checks/smoke.test.ts": ["app/use.ts", "core/b.ts"],
    "checks/view.test.ts": ["ui/view.ts"],
  });
}

test("merges changed files and keeps the shortest production and test hops", async () => {
  const report = await analyzeDiffImpact(dependencyFixture(), changes);
  assert.deepEqual(report, {
    changedFiles: ["checks/changed.test.ts", "core/a.ts", "core/b.ts"],
    missingFiles: ["constructor", "gone.ts"],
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
});

test("applies depth before counting and caps each list independently", async () => {
  const report = await analyzeDiffImpact(dependencyFixture(), changes, { depth: 1, limit: 1 });
  assert.equal(report.directProductionCount, 2);
  assert.deepEqual(report.directProduction, ["app/bridge.ts"]);
  assert.equal(report.transitiveProductionCount, 2);
  assert.deepEqual(report.transitiveProduction, [{ path: "app/bridge.ts", hop: 1 }]);
  assert.equal(report.affectedFolderCount, 4);
  assert.deepEqual(report.affectedFolders, ["app"]);
  assert.equal(report.impactedTestCount, 2);
  assert.deepEqual(report.impactedTests, [{ path: "checks/changed.test.ts", hop: 0 }]);
  assert.equal(report.risk.maxHop, 4);
});

test("keeps exact counts beyond the upstream list and enforces both report limits", async () => {
  const importers = Object.fromEntries(Array.from({ length: 10001 }, (_, i) => [`fan-in/file-${i}.ts`, ["entry.ts"]]));
  const indexer = fixture({ "entry.ts": [], ...importers });
  const defaults = await analyzeDiffImpact(indexer, ["entry.ts"]);
  const capped = await analyzeDiffImpact(indexer, ["entry.ts"], { limit: 1000 });
  assert.equal(defaults.directProduction.length, 30);
  assert.equal(defaults.transitiveProduction.length, 30);
  assert.equal(capped.directProduction.length, 500);
  assert.equal(capped.transitiveProduction.length, 500);
  assert.equal(capped.directProductionCount, 10001);
  assert.equal(capped.transitiveProductionCount, 10001);
});

test("aggregates cycle members and detects cycles reached by an unchanged importer", async () => {
  const indexer = fixture({
    "base/start.ts": [],
    "left/a.ts": ["base/start.ts", "right/b.ts"],
    "left/extra.ts": [],
    "right/b.ts": ["left/a.ts"],
  }, { base: [], left: ["base", "right"], right: ["left"] });
  const touched = await analyzeDiffImpact(indexer, ["base/start.ts"]);
  assert.deepEqual(touched.risk, {
    inFileCycleFiles: [], touchesFileCycle: true,
    inFolderCycleFolders: [], touchesFolderCycle: true, maxHop: 2,
  });
  const members = await analyzeDiffImpact(indexer, ["right/b.ts", "left/extra.ts", "left/a.ts"]);
  assert.deepEqual(members.risk, {
    inFileCycleFiles: ["left/a.ts", "right/b.ts"], touchesFileCycle: true,
    inFolderCycleFolders: ["left", "right"], touchesFolderCycle: true, maxHop: 1,
  });
  assert.deepEqual(members.directProduction, []);
  assert.deepEqual(members.transitiveProduction, []);
  const markdown = formatDiffImpactMarkdown(members);
  assert.match(markdown, /Touches a file cycle: Yes/);
  assert.match(markdown, /Touches a folder cycle: Yes/);
  assert.match(markdown, /Changed files in cycles: .*left\/a\.ts.*right\/b\.ts/);
  assert.match(markdown, /Changed folders in cycles: .*left.*right/);
});

test("formats a compact PR brief with totals, missing files and hop labels", async () => {
  const report = await analyzeDiffImpact(dependencyFixture(), changes, { limit: 1 });
  const markdown = formatDiffImpactMarkdown(report);
  assert.match(markdown, /### Changed files \(3\)[\s\S]*core\/a\.ts/);
  assert.match(markdown, /Missing from index: .*gone\.ts/);
  assert.match(markdown, /### Blast radius\n- Direct production files: 2\n- Transitive production files \(including direct\): 3/);
  assert.match(markdown, /Affected folders \(4\): .*app/);
  assert.match(markdown, /3 more affected folders/);
  assert.match(markdown, /### Cycle risk\n- Touches a file cycle: No\n- Touches a folder cycle: No\n- Maximum hop: 4/);
  assert.match(markdown, /### Impacted tests \(3\)\n- ` checks\/changed\.test\.ts ` \(hop 0\)\n- 2 more impacted tests/);
});

test("reports zero impact for an empty indexed change set", async () => {
  const report = await analyzeDiffImpact(fixture({}), ["deleted.ts"]);
  assert.deepEqual(report.changedFiles, []);
  assert.deepEqual(report.missingFiles, ["deleted.ts"]);
  assert.equal(report.risk.maxHop, 0);
  assert.match(formatDiffImpactMarkdown(report), /### Impacted tests \(0\)\nNone\.$/);
});
