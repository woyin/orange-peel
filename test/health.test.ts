import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { analyzeHealth, formatHealth } from "../src/health.ts";
import { ProjectIndexer } from "../src/indexer.ts";

async function fixture(t: TestContext, sources: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-health-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, source] of Object.entries(sources)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, source);
  }
  const indexer = new ProjectIndexer(root);
  await indexer.refresh();
  return indexer;
}

test("an acyclic project produces a compact empty report", async t => {
  const indexer = await fixture(t, {
    "app/main.ts": 'import "../lib/value";\n',
    "lib/value.ts": "export const value = 1;\n",
  });
  const report = await analyzeHealth(indexer);
  assert.deepEqual(report, {
    totalFiles: 2, productionFiles: 2, maxLines: 800,
    fileCycles: [], folderCycles: [], hotspots: [], largeFiles: [],
  });
  assert.equal(formatHealth(report), [
    "Project health · 2 production files (2 total) · 0 file cycles · 0 folder cycles · 0 large files (>=800 lines)",
    "File cycles: none",
    "Folder cycles: none",
    "High fan-in hotspots: none",
    "Large files (>=800 lines): none",
  ].join("\n"));
});

test("cycle reports are canonical and retain distinct cycles within an SCC", async t => {
  const indexer = await fixture(t, {
    "gamma/c.ts": 'import "../alpha/a";\n',
    "beta/b.ts": 'import "../alpha/a";\nimport "../gamma/c";\n',
    "alpha/a.ts": 'import "../beta/b";\nimport "./a.spec";\n',
    "alpha/a.spec.ts": 'import "./a";\n',
  });
  const report = await analyzeHealth(indexer);
  assert.deepEqual(report.fileCycles, [
    ["alpha/a.ts", "beta/b.ts", "alpha/a.ts"],
    ["alpha/a.ts", "beta/b.ts", "gamma/c.ts", "alpha/a.ts"],
  ]);
  assert.deepEqual(report.folderCycles, [["alpha", "beta", "alpha"], ["alpha", "beta", "gamma", "alpha"]]);
  const withTests = await analyzeHealth(indexer, { includeTests: true });
  assert.deepEqual(withTests.fileCycles, [["alpha/a.spec.ts", "alpha/a.ts", "alpha/a.spec.ts"], ...report.fileCycles]);
  assert.deepEqual(withTests.folderCycles, report.folderCycles);
  const capped = await analyzeHealth(indexer, { maxCycles: 1 });
  assert.deepEqual(capped.fileCycles, report.fileCycles.slice(0, 1));
  assert.deepEqual(capped.folderCycles, report.folderCycles.slice(0, 1));
  const disabled = await analyzeHealth(indexer, { maxCycles: 0 });
  assert.deepEqual([disabled.fileCycles, disabled.folderCycles], [[], []]);
});

test("dense dependency graphs respect the default cycle cap", async t => {
  const names = Array.from({ length: 12 }, (_, index) => `f${String(index).padStart(2, "0")}`);
  const indexer = await fixture(t, Object.fromEntries(names.map(name => [
    `${name}/index.ts`, names.filter(other => other !== name).map(other => `import "../${other}/index";`).join("\n"),
  ])));
  const report = await analyzeHealth(indexer);
  assert.equal(report.fileCycles.length, 20);
  assert.equal(report.folderCycles.length, 20);
  for (const cycles of [report.fileCycles, report.folderCycles]) {
    const keys = cycles.map(cycle => cycle.join(" → "));
    assert.equal(new Set(keys).size, 20);
    assert.deepEqual(keys, [...keys].sort());
    for (const cycle of cycles) {
      assert.equal(cycle[0], cycle.at(-1));
      assert.equal(cycle[0], [...cycle].sort()[0]);
      assert.equal(new Set(cycle).size, cycle.length - 1);
    }
  }
});

test("hotspots rank production importers first and count each importer once", async t => {
  const indexer = await fixture(t, {
    "shared/a.ts": "export const a = 1;\n",
    "shared/b.js": "export const b = 1;\n",
    "shared/c.ts": "export const c = 1;\n",
    "web/main.ts": 'import "../shared/a";\nimport "../shared/a.ts";\nimport "../shared/b";\nimport "../shared/c";\n',
    "web/worker.js": 'import "../shared/a";\nimport "../shared/c";\n',
    "tests/main.ts": 'import "../shared/a";\nimport "../shared/b";\n',
    "web/worker.spec.js": 'import "../shared/b";\n',
    "go.mod": "module example.com/health\n\ngo 1.24\n",
    "store/store.go": "package store\n",
    "api/main.go": 'package api\nimport "example.com/health/store"\n',
    "api/worker.go": 'package api\nimport "example.com/health/store"\n',
    "api/main_test.go": 'package api\nimport "example.com/health/store"\n',
  });
  const report = await analyzeHealth(indexer);
  assert.equal(report.totalFiles, 11);
  assert.equal(report.productionFiles, 8);
  assert.deepEqual(report.hotspots, [
    { path: "shared/a.ts", fanIn: 3, productionFanIn: 2, kind: "file" },
    { path: "store", fanIn: 3, productionFanIn: 2, kind: "go-package" },
    { path: "shared/c.ts", fanIn: 2, productionFanIn: 2, kind: "file" },
    { path: "shared/b.js", fanIn: 3, productionFanIn: 1, kind: "file" },
  ]);
  assert.deepEqual((await analyzeHealth(indexer, { includeTests: true, topFanIn: 2 })).hotspots, report.hotspots.slice(0, 2));
});

test("large files use physical line counts, exclude tests by default, and skip stale paths", async t => {
  const indexer = await fixture(t, {
    "a.ts": "// one\r\n// two\r\n// three\r\n",
    "b.ts": "// one\n// two\n// three",
    "short.ts": "// one\n// two\n",
    "empty.ts": "",
    "main_test.go": "package main\n\n// three\n// four\n",
    "tests/test_main.py": "# one\n# two\n# three\n# four\n",
    "escaped.ts": "// one\n// two\n// three\n",
    "missing.ts": "// one\n// two\n// three\n",
  });
  const outside = await fixture(t, { "outside.ts": "// one\n// two\n// three\n" });
  const escaped = path.join(indexer.root, "escaped.ts");
  await rm(escaped);
  await symlink(path.join(outside.root, "outside.ts"), escaped);
  await rm(path.join(indexer.root, "missing.ts"));

  const production = await analyzeHealth(indexer, { maxLines: 3 });
  assert.deepEqual(production.largeFiles, [
    { path: "a.ts", lines: 3, language: "TypeScript" },
    { path: "b.ts", lines: 3, language: "TypeScript" },
  ]);
  const all = await analyzeHealth(indexer, { maxLines: 3, includeTests: true });
  assert.deepEqual(all.largeFiles, [
    { path: "main_test.go", lines: 4, language: "Go" },
    { path: "tests/test_main.py", lines: 4, language: "Python" },
    ...production.largeFiles,
  ]);
  assert.deepEqual((await analyzeHealth(indexer, { maxLines: 0 })).largeFiles.at(-1),
    { path: "empty.ts", lines: 0, language: "TypeScript" });
});

test("large file results are sorted before the 25-file cap", async t => {
  const names = Array.from({ length: 26 }, (_, index) => `f${String(index).padStart(2, "0")}.ts`);
  const indexer = await fixture(t, Object.fromEntries(names.map(name => [name, name === "f25.ts" ? "// one\n// two" : "// one\n"])));
  const report = await analyzeHealth(indexer, { maxLines: 1 });
  assert.deepEqual(report.largeFiles.map(file => file.path), ["f25.ts", ...names.slice(0, 24)]);
});

test("populated reports use one line per entry and label Go packages", () => {
  assert.equal(formatHealth({
    productionFiles: 4, totalFiles: 5, maxLines: 30,
    fileCycles: [["a/main.ts", "b/util.ts", "a/main.ts"]],
    folderCycles: [["a", "b", "a"]],
    hotspots: [
      { path: "b/util.ts", kind: "file", fanIn: 3, productionFanIn: 2 },
      { path: "store", kind: "go-package", fanIn: 2, productionFanIn: 1 },
    ],
    largeFiles: [{ path: "b/util.ts", lines: 30, language: "TypeScript" }],
  }), [
    "Project health · 4 production files (5 total) · 1 file cycles · 1 folder cycles · 1 large files (>=30 lines)",
    "File cycles:",
    "  a/main.ts → b/util.ts → a/main.ts",
    "Folder cycles:",
    "  a → b → a",
    "High fan-in hotspots:",
    "  b/util.ts — 3 importers (2 prod)",
    "  store [Go package] — 2 importers (1 prod)",
    "Large files (>=30 lines):",
    "  b/util.ts — 30 lines (TypeScript)",
  ].join("\n"));
});
