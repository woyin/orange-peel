import assert from "node:assert/strict";
import { lstat, mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { analyzeSource, languageForPath } from "../src/analyzer.ts";
import { exportMarkdown, formatDeps, formatFolder, formatOverview } from "../src/formatter.ts";
import { ProjectIndexer } from "../src/indexer.ts";
import { findAffectedTests } from "../src/affected-tests.ts";

const sources = {
  "main.ts": 'import { value } from "./lib/value.js";\nimport "./lib";\nimport os from "node:os";\nexport const main = value;\n',
  "lib/value.ts": "export const value = 1;\n",
  "lib/index.ts": "export { value } from './value';\n",
  "scripts/task.py": "import json\ndef run(): pass\n",
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "pi-project-index-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (file: string, source: string) => {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, source);
  };
  for (const [file, source] of Object.entries(sources)) await put(file, source);
  return { root, put, indexer: new ProjectIndexer(root) };
}

/** Rewrites a file with different content of equal length and puts the old timestamps back. */
async function rewriteKeepingMtime(root: string, file: string, source: string) {
  const absolute = path.join(root, file);
  const before = await lstat(absolute);
  await writeFile(absolute, source);
  await utimes(absolute, before.atimeMs / 1000, before.mtimeMs / 1000);
  const after = await lstat(absolute);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);
}

test("JavaScript and TypeScript imports, exports, and comments", () => {
  const source = [
    `// import fake from 'line-comment'; export const Ghost = 1;`,
    `/* export { ghost } from 'block-comment'; */`,
    `const text = "http://example.test/"; export async function real() {}`,
    `const fake = "import('ignored') and export const Pattern";`,
    "const template = `\nexport const AlsoIgnored = 1;\n`;",
    `import { a,\n b } from 'static'; import './side';`,
    `export { a, b as c } from 'reexport'; export type { Remote as Alias } from 'reexport';`,
    `export * as all from 'namespace'; export * from 'star';`,
    `const lazy = import('dynamic'); require('commonjs'); require('commonjs');`,
    `import url from 'http://example.test/module';`,
    `export interface Config {} export type Id = string; export enum Mode {} export let current;`,
    `export default class Entry {}`,
  ].join("\n");
  const expected = {
    imports: ["./side", "commonjs", "dynamic", "http://example.test/module", "namespace", "reexport", "star", "static"],
    exports: ["Alias", "Config", "Entry", "Id", "Mode", "a", "all", "c", "current", "default", "real"],
  };
  assert.deepEqual(analyzeSource(source, "TypeScript"), expected);
  assert.deepEqual(analyzeSource(source, "JavaScript"), expected);
  assert.deepEqual(analyzeSource("export default 1;", "JavaScript").exports, ["default"]);
});

test("Python, Go, and Rust extract imports and public symbols", () => {
  assert.deepEqual(analyzeSource([
    "# from ignored import thing", '"""\nimport ignored\n"""', "import os as system, json", "from foo.bar import baz",
    "from . import sibling", "def _private(): pass", "async def run(): pass", "class Worker:", "    def method(self): pass",
  ].join("\n"), "Python"), { imports: [".sibling", "foo.bar", "json", "os"], exports: ["Worker", "run"] });
  assert.deepEqual(analyzeSource([
    'import "solo"', 'import (\n alias "pkg/one"\n _ "pkg/two"\n // "ignored"\n)',
    "func Run() {}", "func (r Runner) Start() {}", "func hidden() {}", "type Runner struct{}", "var V int", "const C = 1",
  ].join("\n"), "Go"), { imports: ["pkg/one", "pkg/two", "solo"], exports: ["C", "Run", "Runner", "Start", "V"] });
  assert.deepEqual(analyzeSource([
    "use std::fs;", "mod local;", "// use fake;", "/* /* nested */ pub struct Fake; */", "pub async fn run<'a>() {}",
    "pub struct Data; pub const COUNT: usize = 1; pub mod public; fn hidden() {}",
  ].join("\n"), "Rust"), { imports: ["local", "public", "std::fs"], exports: ["COUNT", "Data", "public", "run"] });
});

test("preserves literal boundaries and nested comments during source analysis", () => {
  const cases = [
    ["Python", '"""\nimport ignored\n\"\"\"\nimport os\ndef run(): pass', ["os"], ["run"]],
    ["JavaScript", 'const text = "escaped \\\" export const Ghost = 1";\r\n/* hidden */ export const visible = 1; // comment', [], ["visible"]],
    ["Rust", "/* outer /* nested */ use hidden; */ pub fn read<'a>() {}", [], ["read"]],
    ["PHP", "#[Attribute]\n# use Hidden;\nuse App\\Visible;\npublic function run() {}", ["App\\Visible"], ["run"]],
  ] as const;
  for (const [language, source, imports, exports] of cases) {
    assert.deepEqual(analyzeSource(source, language), { imports, exports }, language);
  }
});

test("basic extraction for each remaining language", () => {
  const cases = [
    [".java", "import java.io.File;\npublic class Reader {}", "java.io.File", "Reader"],
    [".kt", "import kotlinx.coroutines.*\nfun run() {}", "kotlinx.coroutines.*", "run"],
    [".cs", "using System.IO;\npublic class Reader {}", "System.IO", "Reader"],
    [".swift", "import Foundation\npublic func read() {}", "Foundation", "read"],
    [".php", "use App\\Reader;\nrequire_once 'boot.php';\npublic function read() {}", "App\\Reader", "read"],
    [".c", "#include <stdio.h>\nint run(void) {}", "stdio.h", "run"],
    [".cpp", '#include "reader.hpp"\nclass Reader {};', "reader.hpp", "Reader"],
    [".rb", "# require 'ignored'\nrequire_relative 'boot'\nclass Reader\nend", "boot", "Reader"],
  ];
  for (const [extension, source, dependency, symbol] of cases) {
    const result = analyzeSource(source, languageForPath(`file${extension}`)!);
    assert.ok(result.imports.includes(dependency), extension);
    assert.ok(result.exports.includes(symbol), extension);
  }
});

test("queued refresh requests share one scan until a write or forced scan intervenes", async t => {
  const { indexer, put } = await fixture(t);
  const first = indexer.refresh();
  const concurrent = indexer.refresh(false);
  const [a, b] = await Promise.all([first, concurrent]);
  assert.equal(a.updated, 4);
  assert.equal(b.updated, 4);
  assert.equal((await indexer.refresh()).updated, 0);
  await put("fresh.ts", "export const fresh = 1;");
  const [before, , after, forced] = await Promise.all([
    indexer.refresh(), indexer.updateFile("fresh.ts"), indexer.refresh(), indexer.refresh(true),
  ]);
  assert.equal(before.updated, 1);
  assert.equal(after.updated, 0);
  assert.equal(forced.updated, 5);
});

test("obsolete cache is discarded and rebuilt on disk", async t => {
  const { indexer, root } = await fixture(t);
  await indexer.refresh();
  await writeFile(indexer.cachePath, JSON.stringify({ ...indexer.getCache(), version: 5 }));
  const next = new ProjectIndexer(root);
  await next.loadCache();
  assert.equal(Object.keys(next.getCache().files).length, 0);
  assert.equal((await next.refresh()).updated, 4);
  const reopened = new ProjectIndexer(root);
  await reopened.loadCache();
  assert.equal(Object.keys(reopened.getCache().files).length, 4);
});

test("refresh, disk cache, incremental updates, and source preservation", async t => {
  const { root, put, indexer } = await fixture(t);
  await put("node_modules/skip.ts", "export const ignore = 0;");
  await put(".pi/skip.ts", "export const ignore = 0;");
  await put("large.js", " ".repeat(512 * 1024 + 1));
  await put("note.txt", "not indexed");
  await symlink(path.join(root, "lib"), path.join(root, "linked"));
  assert.equal((await indexer.refresh()).updated, 4);
  assert.equal(await indexer.updateFile("linked/value.ts"), false);
  assert.deepEqual(indexer.getDependencies("main.ts", "imports").resolvedImports, ["lib/index.ts", "lib/value.ts"]);
  assert.deepEqual(indexer.getDependencies("lib/value.ts", "importedBy").importedBy, ["lib/index.ts", "main.ts"]);
  assert.deepEqual(indexer.getFolders().find(folder => folder.path === ".")?.internalDeps, ["lib"]);
  assert.equal((await indexer.refresh()).updated, 0);
  const reopened = new ProjectIndexer(root);
  await reopened.loadCache();
  assert.equal((await reopened.refresh()).updated, 0);
  assert.equal((await reopened.refresh(true)).updated, 4);
  for (const [file, source] of Object.entries(sources)) assert.equal(await readFile(path.join(root, file), "utf8"), source);

  await put("lib/value.ts", "export const renamed = 42;\n");
  assert.equal(await indexer.updateFile(path.join(root, "lib/value.ts")), true);
  assert.deepEqual(indexer.getCache().files["lib/value.ts"].exports, ["renamed"]);
  await rm(path.join(root, "lib/value.ts"));
  assert.equal(await indexer.updateFile("lib/value.ts"), true);
  assert.deepEqual(indexer.getDependencies("main.ts", "both").resolvedImports, ["lib/index.ts"]);
  await put("lib/value.ts", sources["lib/value.ts"]);
  await Promise.all([indexer.updateFile("lib/value.ts"), indexer.refresh()]);
  assert.deepEqual(indexer.getDependencies("lib/value.ts", "both").importedBy, ["lib/index.ts", "main.ts"]);
  await rm(path.join(root, "scripts/task.py"));
  assert.equal((await indexer.refresh()).removed, 1);
  for (const file of ["main.ts", "lib/index.ts", "lib/value.ts"] as const) {
    assert.equal(await readFile(path.join(root, file), "utf8"), sources[file]);
  }
  assert.equal(JSON.parse(await readFile(indexer.cachePath, "utf8")).files["lib/value.ts"].path, "lib/value.ts");
});

test("equal-length rewrites that keep mtime are detected by refresh", async t => {
  const { root, put, indexer } = await fixture(t);
  await put("target-a.ts", "export const a = 1;\n");
  await put("target-b.ts", "export const b = 1;\n");
  await put("entry.ts", 'export { a } from "./target-a.js";\n');
  await utimes(path.join(root, "entry.ts"), 1700000000, 1700000000);
  assert.equal((await indexer.refresh()).updated, 7);
  assert.deepEqual(indexer.getDependencies("entry.ts", "imports").resolvedImports, ["target-a.ts"]);
  await rewriteKeepingMtime(root, "entry.ts", 'export { b } from "./target-b.js";\n');
  assert.equal((await indexer.refresh(false)).updated, 1);
  assert.deepEqual(indexer.getDependencies("entry.ts", "imports").resolvedImports, ["target-b.ts"]);
  assert.deepEqual(indexer.getCache().files["entry.ts"].exports, ["b"]);
  assert.deepEqual(indexer.getDependencies("target-a.ts", "importedBy").importedBy, []);
});

test("cached source text follows an equal-length rewrite that keeps mtime", async t => {
  const { root, put, indexer } = await fixture(t);
  await put("target.go", "package scope\nfunc target() {}\n");
  await put("caller.go", "package scope\nfunc call() { target() }\n");
  await utimes(path.join(root, "caller.go"), 1700000000, 1700000000);
  await indexer.refresh();
  const before = await indexer.getReferences("target.go", "target");
  assert.deepEqual(before.references.map(reference => reference.text), ["func call() { target() }"]);
  await rewriteKeepingMtime(root, "caller.go", "package scope\nfunc cal2() { target() }\n");
  assert.equal((await indexer.refresh(false)).updated, 1);
  const after = await indexer.getReferences("target.go", "target");
  assert.deepEqual(after.references.map(reference => reference.text), ["func cal2() { target() }"]);
});

test("caches written without ctimeMs still load and re-read once", async t => {
  const { root, put, indexer } = await fixture(t);
  await indexer.refresh();
  const cached = JSON.parse(await readFile(indexer.cachePath, "utf8"));
  for (const entry of Object.values(cached.files) as { ctimeMs?: number }[]) delete entry.ctimeMs;
  await put(".pi/cache/project-index.json", JSON.stringify(cached));
  const reopened = new ProjectIndexer(root);
  await reopened.loadCache();
  assert.equal(Object.keys(reopened.getCache().files).length, 4);
  assert.deepEqual(reopened.getDependencies("main.ts", "imports").resolvedImports, ["lib/index.ts", "lib/value.ts"]);
  assert.equal((await reopened.refresh()).updated, 4);
  assert.equal((await reopened.refresh()).updated, 0);
  assert.ok(Object.values(reopened.getCache().files).every(entry => Number.isFinite(entry.ctimeMs)));
});

test("unmodified files are reused in place across refreshes and cache reloads", async t => {
  const { root, indexer } = await fixture(t);
  await indexer.refresh();
  const before = indexer.getCache().files["main.ts"];
  assert.equal((await indexer.refresh()).updated, 0);
  assert.equal(indexer.getCache().files["main.ts"], before);
  const reopened = new ProjectIndexer(root);
  await reopened.loadCache();
  assert.equal((await reopened.refresh()).updated, 0);
  assert.deepEqual(reopened.getCache().files["main.ts"].resolvedImports, ["lib/index.ts", "lib/value.ts"]);
});

test("missing, corrupt, and wrong-root caches are ignored", async t => {
  const { root, put } = await fixture(t);
  const indexer = new ProjectIndexer(root, { cachePath: ".pi/custom.json" });
  await indexer.loadCache();
  assert.deepEqual(Object.keys(indexer.getCache().files), []);
  for (const invalid of ["{", JSON.stringify({ version: 2, root, updatedAt: "", files: { "main.ts": null } }),
    JSON.stringify({ version: 2, root: "/other", files: {} })]) {
    await put(".pi/custom.json", invalid);
    await indexer.loadCache();
    assert.deepEqual(Object.keys(indexer.getCache().files), []);
  }
  assert.equal((await indexer.refresh()).updated, 4);
});

test("Go go.mod internal package resolution and *_test.go export filtering", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "pi-project-index-go-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "cmd"), { recursive: true });
  await mkdir(path.join(root, "internal/registry"), { recursive: true });
  await writeFile(path.join(root, "go.mod"), "module example.com/demo\n\ngo 1.24\n");
  await writeFile(
    path.join(root, "internal/registry/store.go"),
    'package registry\n\ntype Store struct{}\nfunc NewStore() *Store { return nil }\n',
  );
  await writeFile(
    path.join(root, "internal/registry/store_test.go"),
    'package registry\nimport "testing"\nfunc TestStore(t *testing.T) {}\nfunc BenchmarkStore(b *testing.B) {}\n',
  );
  await writeFile(
    path.join(root, "cmd/root.go"),
    'package cmd\nimport (\n\t"fmt"\n\t"example.com/demo/internal/registry"\n)\nfunc Execute() { fmt.Println(registry.NewStore()) }\n',
  );

  const indexer = new ProjectIndexer(root);
  await indexer.refresh(true);

  const regFolder = indexer.getFolders().find(f => f.path === "internal/registry")!;
  assert.deepEqual(regFolder.exports, ["NewStore", "Store"]);
  const cmdFolder = indexer.getFolders().find(f => f.path === "cmd")!;
  assert.deepEqual(cmdFolder.internalDeps, ["internal/registry"]);

  assert.deepEqual(indexer.getDependencies("cmd/root.go", "imports").resolvedImports, ["internal/registry"]);
  assert.deepEqual(indexer.getDependencies("internal/registry", "importedBy").importedBy, ["cmd/root.go"]);
  assert.deepEqual(indexer.getDependencies("internal/registry/store.go", "importedBy").importedBy, ["cmd/root.go"]);
});

test("overview, folder, dependency, and Markdown reports", async t => {
  const { indexer } = await fixture(t);
  await indexer.refresh();
  assert.match(formatOverview(indexer), /4 files · 3 folders/);
  assert.match(formatOverview(indexer), /\. → lib/);
  assert.match(formatOverview(indexer), /Python 1, TypeScript 3/);
  assert.ok(formatOverview(indexer, 40).length <= 40);
  assert.match(formatOverview(indexer, 40), /…$/);
  assert.equal(formatOverview(indexer, 0), "");
  assert.match(formatFolder(indexer, "."), /Internal imports: lib\/index.ts, lib\/value.ts/);
  assert.match(formatFolder(indexer, "."), /External imports: node:os/);
  assert.match(formatFolder(indexer, "lib/"), /Exports: value/);
  assert.match(formatDeps(indexer, "lib/value.ts", "importedBy"), /Imported by: lib\/index.ts, main.ts/);
  assert.doesNotMatch(formatDeps(indexer, "main.ts", "imports"), /Imported by/);
  assert.match(formatDeps(indexer, "missing.ts", "both"), /not indexed/);
  const markdown = exportMarkdown(indexer);
  assert.match(markdown, /Languages: Python 1, TypeScript 3/);
  assert.match(markdown, /\| lib \| 2 \|/);
  assert.match(markdown, /```mermaid\ngraph TB/);
  assert.match(markdown, /folder0 --> folder1/);
});

test("extension tools, commands, and lifecycle events work together", async t => {
  // Pi provides TypeBox at runtime. Supply schemas only when running outside its loader.
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (specifier !== "typebox" || (error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
        const source = `export const Type = {
          Object: properties => ({ type: 'object', properties }),
          Optional: schema => schema, Integer: options => ({ type: 'integer', ...options }),
          String: () => ({ type: 'string' }), Boolean: () => ({ type: 'boolean' }),
          Union: anyOf => ({ anyOf }), Literal: value => ({ const: value }),
        };`;
        return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
      }
    },
  });
  const { default: register } = await import("../index.ts").finally(() => hooks.deregister());
  const { root, put } = await fixture(t);
  const other = await mkdtemp(path.join(tmpdir(), "pi-project-index-empty-"));
  t.after(() => rm(other, { recursive: true, force: true }));
  const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  type Context = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];
  type Handler = (event: Record<string, unknown>, ctx: Context) => unknown;
  const events = new Map<string, Handler>();
  register({
    registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => commands.set(name, command),
    on: (name: string, handler: Handler) => events.set(name, handler),
  } as unknown as ExtensionAPI);
  assert.deepEqual([...tools.keys()], ["index_overview", "index_folder", "index_deps", "index_flow", "index_change_scope", "index_routes", "index_refs", "index_health", "index_refresh", "index_impact", "index_search", "index_history"]);
  assert.deepEqual([...commands.keys()], ["index-refresh", "index-status", "index-health", "index-export", "index-clean-legacy"]);
  assert.deepEqual([...events.keys()], ["session_start", "tool_result", "before_agent_start"]);

  const notices: { text: string; level: string }[] = [];
  const ctx = { cwd: root, ui: { notify: (text: string, level: string) => notices.push({ text, level }) } } as unknown as Context;
  const call = (name: string, params: Record<string, unknown>, context = ctx) =>
    tools.get(name)!.execute("test", params, undefined, undefined,
      context as unknown as Parameters<Parameters<ExtensionAPI["registerTool"]>[0]["execute"]>[4]);
  const emit = (name: string, event: Record<string, unknown> = {}, context = ctx) => events.get(name)!(event, context);
  await emit("session_start");
  const overview = await call("index_overview", { maxChars: 40 });
  const first = overview.content[0];
  assert.equal(first.type, "text");
  assert.ok(first.text.length <= 40);
  assert.equal((overview.details as { totalFiles: number }).totalFiles, 4);
  assert.match(JSON.stringify((await call("index_folder", { path: "lib" })).content), /lib\/value.ts/);
  assert.deepEqual((await call("index_deps", { path: "lib/value.ts" })).details, {
    path: "lib/value.ts", exists: true, imports: [], resolvedImports: [], importedBy: ["lib/index.ts", "main.ts"],
  });
  assert.deepEqual((await call("index_change_scope", { path: "lib/value.ts" })).details, {
    status: "matched", candidateCount: 1,
    candidates: [{ path: "lib/value.ts", evidence: ["exact indexed path"] }],
    importerCount: 2,
    verifyCount: 2,
    verify: ["lib/index.ts", "main.ts"].map(path => ({ path, evidence: "direct importer of lib/value.ts" })),
    impact: {
      directProductionCount: 2,
      directProduction: ["lib/index.ts", "main.ts"],
      transitiveProductionCount: 2,
      transitiveProduction: [{ path: "lib/index.ts", hop: 1 }, { path: "main.ts", hop: 1 }],
      affectedFolderCount: 2,
      affectedFolders: [".", "lib"],
      impactedTestCount: 0,
      impactedTests: [],
      risk: { inFileCycle: false, touchesFileCycle: false, inFolderCycle: false, touchesFolderCycle: false, maxHop: 1 },
    },
  });
  assert.equal(((await call("index_refresh", { force: true })).details as { updated: number }).updated, 4);
  assert.equal(((await call("index_refresh", {})).details as { updated: number }).updated, 0);
  await commands.get("index-refresh")!.handler("--force", ctx);
  assert.match(notices.at(-1)!.text, /更新 4 个/);
  await commands.get("index-status")!.handler("", ctx);
  assert.ok(notices.at(-1)!.text.includes(path.join(root, ".pi/cache/project-index.json")));
  await commands.get("index-export")!.handler("", ctx);
  await commands.get("index-export")!.handler("index copy.md", ctx);
  for (const file of ["PROJECT_INDEX.md", "index copy.md"]) assert.match(await readFile(path.join(root, file), "utf8"), /graph TB/);
  await commands.get("index-export")!.handler("main.ts", ctx);
  assert.equal(notices.at(-1)?.level, "warning");
  assert.equal(await readFile(path.join(root, "main.ts"), "utf8"), sources["main.ts"]);

  const sections: Record<string, string> = { existing: "keep" };
  const promptGuidelines: string[] = [];
  await emit("before_agent_start", { systemPromptOptions: { sections, promptGuidelines } });
  assert.match(sections.project_index, /4 files/);
  assert.equal(sections.existing, "keep");
  // Small flat fixtures (<45 files, <=4 folders, <=3 edges) inject project_index without pushing heavy tool guidelines.
  assert.equal(promptGuidelines.length, 0);
  await emit("before_agent_start", { systemPromptOptions: { sections, promptGuidelines } });
  assert.equal(promptGuidelines.length, 0);
  await emit("before_agent_start");
  await put("new.ts", "export const written = true;");
  assert.equal(await emit("tool_result", { toolName: "write", isError: true, input: { path: "new.ts" } }), undefined);
  const persisted = JSON.parse(await readFile(path.join(root, ".pi/cache/project-index.json"), "utf8"));
  assert.equal(persisted.files["new.ts"], undefined, "failed write events leave the persisted index untouched");
  assert.match(JSON.stringify((await call("index_deps", { path: "new.ts" })).details), /"exists":true/);
  assert.equal(await emit("tool_result", { toolName: "write", isError: false, input: { path: "new.ts" } }), undefined);
  await put("new.ts", "export const edited = true;");
  await emit("tool_result", { toolName: "edit", isError: false, input: { path: path.join(root, "new.ts") } });
  assert.match(JSON.stringify((await call("index_folder", { path: "." })).content), /edited/);
  const emptyCtx = { ...ctx, cwd: other };
  await emit("session_start", {}, emptyCtx);
  assert.match(JSON.stringify((await call("index_overview", {}, emptyCtx)).content), /0 files/);
  await emit("before_agent_start", { systemPromptOptions: { sections } }, emptyCtx);
  assert.equal(sections.project_index, undefined);
  assert.match(JSON.stringify((await call("index_overview", {})).content), /5 files/);

  await put("legacy.ts", "/**\n * Input: ./lib\n * Output: old\n * Pos: test\n *\n * 🔄 Self-reference: When this file changes, update this header\n */\n\nexport const old = 1;\n");
  await commands.get("index-clean-legacy")!.handler("", ctx);
  assert.match(notices.at(-1)!.text, /\[预览\].*1 个含旧文件头源码/);
  await commands.get("index-clean-legacy")!.handler("--apply", ctx);
  assert.match(notices.at(-1)!.text, /已清理旧索引.*剥离 1 个源码文件头/);
  assert.equal(await readFile(path.join(root, "legacy.ts"), "utf8"), "export const old = 1;\n");

  await emit("session_start", {}, { ...ctx, cwd: path.join(root, "absent") });
  assert.equal(notices.at(-1)?.level, "warning");
});

test("TypeScript paths resolve aliases and follow config-only changes", async t => {
  const { root, put } = await fixture(t);
  await put("src/app.ts", 'import "@app/exact"; import "@app/other.js"; import "@app/deep/feature"; import "@app/missing"; import "@outside";');
  for (const file of ["lib/exact.ts", "lib/other.ts", "preferred/index.ts", "deep/feature/index.ts"]) await put(`src/${file}`, "");
  await put("tsconfig.json", `{
    // Path aliases are read as JSONC.
    "compilerOptions": {"baseUrl": "src", "paths": {
      "@app/*": ["missing/*", "lib/*"],
      "@app/deep/*": ["deep/*"],
      "@app/exact": ["preferred"],
      "@outside": ["../../outside/index.ts"],
    }},
  }`);
  const indexer = new ProjectIndexer(root);
  await indexer.refresh();
  assert.deepEqual(indexer.getDependencies("src/app.ts", "both").resolvedImports,
    ["src/deep/feature/index.ts", "src/lib/other.ts", "src/preferred/index.ts"]);
  assert.deepEqual(indexer.getDependencies("src/preferred/index.ts", "importedBy").importedBy, ["src/app.ts"]);
  assert.match(formatFolder(indexer, "src"), /External imports: @app\/missing, @outside/);
  assert.match(formatOverview(indexer), /src → src\/preferred/);
  await put("tsconfig.json", '{"compilerOptions":{"paths":{"@app/exact":["./src/lib/exact"]}}}');
  assert.equal((await indexer.refresh()).updated, 0);
  assert.deepEqual(indexer.getDependencies("src/app.ts", "imports").resolvedImports, ["src/lib/exact.ts"]);
  const reloaded = new ProjectIndexer(root);
  await reloaded.loadCache();
  assert.deepEqual(reloaded.getDependencies("src/app.ts", "imports").resolvedImports, ["src/lib/exact.ts"]);
  await rm(path.join(root, "tsconfig.json"));
  await indexer.updateFile("tsconfig.json");
  assert.deepEqual(indexer.getDependencies("src/app.ts", "imports").resolvedImports, []);
});

test("refresh recomputes Go dependencies after a module-only change", async t => {
  const { root, put } = await fixture(t);
  await put("go.mod", "module example.com/original\n");
  await put("cmd/main.go", 'package main\nimport "example.com/original/lib"\n');
  await put("lib/value.go", "package lib\n");
  const indexer = new ProjectIndexer(root);
  await indexer.refresh();
  assert.deepEqual(indexer.getDependencies("cmd/main.go", "imports").resolvedImports, ["lib"]);
  await put("go.mod", "module example.com/replacement\n");
  assert.equal((await indexer.refresh()).updated, 0);
  assert.deepEqual(indexer.getDependencies("cmd/main.go", "imports").resolvedImports, []);
});

test("CommonJS static exports and Python __all__ exclude comments and dynamic declarations", () => {
  assert.deepEqual(analyzeSource(`
    // exports.comment = 1;
    const message = "exports.string = 1";
    exports.first = 1;
    module.exports.second = 2;
    module.exports = { first, second: { nested: true }, 'third': true, [dynamic]: true };
    another.exports.ignored = 3;
  `, "JavaScript").exports, ["first", "second", "third"]);
  assert.deepEqual(analyzeSource(`
"""
__all__ = ["string"]
"""
# __all__ = ["comment"]
__all__ = (
    "_visible",
    'other',
)
def hidden(): pass
`, "Python").exports, ["_visible", "other"]);
  assert.deepEqual(analyzeSource('__all__ = []\ndef hidden(): pass', "Python").exports, []);
  assert.deepEqual(analyzeSource('__all__ = [choose()]\ndef visible(): pass', "Python").exports, ["visible"]);
});

test("Python relative imports resolve unique modules and report reverse dependencies", async t => {
  const { root, put } = await fixture(t);
  await put("pkg/sub/app.py", "from . import (\n    sibling as local,\n    ambiguous,\n)\nfrom ..models import User\nfrom ...outside import Bad\n");
  for (const file of ["pkg/models/__init__.py", "pkg/sub/sibling.py", "pkg/sub/ambiguous.py", "pkg/sub/ambiguous/__init__.py", "outside.py"]) await put(file, "");
  const indexer = new ProjectIndexer(root);
  await indexer.refresh();
  assert.deepEqual(indexer.getDependencies("pkg/sub/app.py", "imports").resolvedImports,
    ["pkg/models/__init__.py", "pkg/sub/sibling.py"]);
  assert.deepEqual(indexer.getDependencies("pkg/sub/sibling.py", "importedBy").importedBy, ["pkg/sub/app.py"]);
  assert.match(formatFolder(indexer, "pkg/sub"), /Internal imports: pkg\/models\/__init__\.py, pkg\/sub\/sibling\.py/);
});

test("Node imports use the closest package scope and refresh after manifest changes", async t => {
  const { root, put } = await fixture(t);
  await put("package.json", JSON.stringify({ imports: { "#shared": "./root.js" } }));
  await put("root.js", "");
  await put("root-user.js", 'import "#shared";');
  await put("nested/src/app.js", 'import "#shared"; import "#fn/math"; import "#conditional"; import "#escape";');
  await put("nested/math.js", "");
  await put("nested/replacement.js", "");
  await put("nested/package.json", JSON.stringify({ imports: {
    "#fn/*": "./*.js",
    "#escape": "./../root.js",
    "#conditional": { node: "./math.js" },
  } }));
  const indexer = new ProjectIndexer(root);
  await indexer.refresh();
  assert.deepEqual(indexer.getDependencies("root-user.js", "imports").resolvedImports, ["root.js"]);
  assert.deepEqual(indexer.getDependencies("nested/src/app.js", "imports").resolvedImports, ["nested/math.js"]);
  assert.deepEqual(indexer.getDependencies("nested/math.js", "importedBy").importedBy, ["nested/src/app.js"]);
  await put("nested/package.json", '{"imports":{"#shared":"./replacement.js"}}');
  assert.equal((await indexer.refresh()).updated, 0);
  assert.deepEqual(indexer.getDependencies("nested/src/app.js", "imports").resolvedImports, ["nested/replacement.js"]);
  assert.match(formatFolder(indexer, "nested/src"), /External imports: #conditional, #escape, #fn\/math/);
});

test("version 1 caches rebuild source analysis on refresh", async t => {
  const { root, put } = await fixture(t);
  await put("common.js", "exports.answer = 42;\n");
  const indexer = new ProjectIndexer(root);
  await indexer.refresh();
  const previous = indexer.getCache();
  previous.files["common.js"].exports = [];
  await put(".pi/cache/project-index.json", JSON.stringify({ ...previous, version: 1 }));
  const reloaded = new ProjectIndexer(root);
  await reloaded.loadCache();
  await reloaded.refresh();
  assert.deepEqual(reloaded.getCache().files["common.js"].exports, ["answer"]);
});

test("relative parent imports '..' and '../' resolve to the parent entry file", async t => {
  const { root, put, indexer } = await fixture(t);
  await put("pkg/index.js", "module.exports = require('..');\n");
  await put("index.js", "module.exports = { ok: true };\n");
  await put("test/uses-parent.js", "const p = require('..');\nconst q = require('../');\nmodule.exports = { p, q };\n");
  await put("test/support/helper.js", "module.exports = 1;\n");
  const fresh = new ProjectIndexer(root);
  await fresh.refresh();
  const files = fresh.getCache().files;
  assert.deepEqual(files["test/uses-parent.js"].resolvedImports, ["index.js"]);
  assert.deepEqual(files["pkg/index.js"].resolvedImports, ["index.js"]);
  assert.deepEqual(fresh.getDependencies("index.js", "importedBy").importedBy.sort(), ["pkg/index.js", "test/uses-parent.js"]);
  const affected = await findAffectedTests(fresh, ["index.js"]);
  assert.deepEqual(affected.affectedTests.map(item => item.path), ["test/uses-parent.js"]);
});
