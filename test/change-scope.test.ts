import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { suggestChangeScope } from "../src/change-scope.ts";
import { ProjectIndexer } from "../src/indexer.ts";

test("scope suggestions narrow duplicate symbols and use HTTP methods to select routes", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "app/api/items"), { recursive: true });
  await writeFile(path.join(root, "package.json"), '{"dependencies":{"next":"15.0.0"}}');
  await writeFile(path.join(root, "app/api/items/route.ts"), "export function GET() {}\n");
  await writeFile(path.join(root, "other.ts"), "export function GET() {}\n");
  const indexer = new ProjectIndexer(root);

  const broad = await suggestChangeScope(indexer, { symbol: "GET" });
  assert.equal(broad.status, "ambiguous");
  assert.deepEqual(broad.candidates.map(item => item.path), ["app/api/items/route.ts", "other.ts"]);
  assert.deepEqual(broad.verify, []);
  assert.equal((await suggestChangeScope(indexer, { path: "./other.ts", symbol: "GET" })).status, "matched");
  const route = await suggestChangeScope(indexer, { route: "/api/items", method: "GET", symbol: "GET" });
  assert.equal(route.status, "matched");
  assert.equal(route.candidates[0].path, "app/api/items/route.ts");
  assert.match(route.candidates[0].evidence.join(" "), /static route: \/api\/items/);
  assert.equal((await suggestChangeScope(indexer, { route: "/api/items", method: "POST" })).status, "unresolved");
  await writeFile(path.join(root, "post.js"), 'const express = require("express");\nconst app = express();\napp.post("/api/items", handler);\n');
  const methods = await suggestChangeScope(indexer, { route: "/api/items" });
  assert.equal(methods.status, "ambiguous");
  assert.match(methods.candidates[0].evidence.join(" "), /\[GET\].*Next\.js/);
  assert.match(methods.candidates[1].evidence.join(" "), /\[POST\].*Express/);
  await assert.rejects(suggestChangeScope(indexer, {}), /Provide an indexed path/);
});

test("scope results page duplicate symbols and a unique target's importers", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-scope-paged-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "target.ts"), "export function target() {}\n");
  const importers = Array.from({ length: 21 }, (_, i) => `caller${String(i).padStart(2, "0")}.ts`);
  await Promise.all(importers.map(file => writeFile(path.join(root, file), 'import { target } from "./target.js";\nexport function run() { target(); }\n')));
  const indexer = new ProjectIndexer(root);
  const candidates = await suggestChangeScope(indexer, { symbol: "run" });
  const rest = await suggestChangeScope(indexer, { symbol: "run", offset: candidates.nextOffset });
  assert.equal(candidates.nextOffset, 20);
  assert.equal(rest.nextOffset, undefined);
  assert.deepEqual([...candidates.candidates, ...rest.candidates].map(file => file.path), importers);
  const target = await suggestChangeScope(indexer, { symbol: "target" });
  const more = await suggestChangeScope(indexer, { symbol: "target", offset: target.nextOffset });
  assert.equal(target.nextOffset, 20);
  assert.equal(more.nextOffset, undefined);
  assert.deepEqual([...target.verify, ...more.verify].map(file => file.path), importers);
});

test("Go scope distinguishes same-package references from package imports", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-scope-go-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "p"));
  await mkdir(path.join(root, "q"));
  await writeFile(path.join(root, "go.mod"), "module example.org/scope\n");
  await writeFile(path.join(root, "p/def.go"), "package p\nfunc lookup() {}\n");
  await writeFile(path.join(root, "p/use.go"), "package p\nfunc use() { lookup() }\n");
  await writeFile(path.join(root, "q/use.go"), 'package q\nimport _ "example.org/scope/p"\n');
  const indexer = new ProjectIndexer(root);
  const result = await suggestChangeScope(indexer, { path: "p/def.go", symbol: "lookup" });
  assert.equal(result.importerCount, 1);
  assert.equal(result.verifyCount, 1);
  assert.deepEqual(result.verify, [{ path: "p/use.go", evidence: "Go reference candidate for lookup at line 2: func use() { lookup() }" }]);
  assert.deepEqual(result.moduleOnly, ["q/use.go"]);
  await writeFile(path.join(root, "p/context.go"), "package p\ntype Context struct{}\nfunc (c *Context) FullPath() string { return \"\" }\n");
  const method = await suggestChangeScope(indexer, { symbol: "(*Context).FullPath" });
  assert.deepEqual(method.candidates, [{ path: "p/context.go", evidence: ["FullPath declared at line 3: func (c *Context) FullPath() string { return \"\" }"] }]);
});

test("scope locates unlisted CommonJS and Python declarations and checks only actual symbol references", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-scope-symbols-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "dispatch.js"), "function handle() {}\nmodule.exports = handle;\n");
  await writeFile(path.join(root, "calls.js"), 'const run = require("./dispatch");\nrun();\n');
  await writeFile(path.join(root, "only-imports.js"), 'const run = require("./dispatch");\nconst sample = "run()";\n// run();\n');
  await writeFile(path.join(root, "unrelated.js"), 'function other() {}\nconst run = require("./unrelated");\nrun();\n');
  await writeFile(path.join(root, "helpers.py"), "def _helper():\n    pass\n\ndef other():\n    pass\n");
  await writeFile(path.join(root, "caller.py"), "from helpers import _helper as use\nuse()\n");
  await writeFile(path.join(root, "only_other.py"), "from helpers import other\nother()\n");
  const indexer = new ProjectIndexer(root);
  const commonjs = await suggestChangeScope(indexer, { path: "dispatch.js", symbol: "handle" });
  assert.deepEqual(commonjs.candidates, [{ path: "dispatch.js", evidence: ["exact indexed path", "handle declared at line 1: function handle() {}"] }]);
  assert.deepEqual(commonjs.verify, [{ path: "calls.js", evidence: "call to handle (as run) at line 2: run();" }]);
  assert.deepEqual(commonjs.moduleOnly, ["only-imports.js"]);
  const python = await suggestChangeScope(indexer, { symbol: "_helper" });
  assert.deepEqual(python.candidates, [{ path: "helpers.py", evidence: ["_helper declared at line 1: def _helper():"] }]);
  assert.deepEqual(python.verify, [{ path: "caller.py", evidence: "call to _helper (as use) at line 2: use()" }]);
  assert.deepEqual(python.moduleOnly, ["only_other.py"]);
  const pathOnly = await suggestChangeScope(indexer, { path: "dispatch.js", symbol: "missing" });
  assert.equal(pathOnly.status, "path-only");
  assert.deepEqual(pathOnly.candidates, [{ path: "dispatch.js", evidence: ["exact indexed path"] }]);
});

test("scope resolves Java same-package references and Rust aliased uses with snippets", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-scope-java-rust-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "src/main/java/demo/owner"), { recursive: true });
  await mkdir(path.join(root, "src/main/java/demo/service"), { recursive: true });
  await mkdir(path.join(root, "crates/app/src"), { recursive: true });
  await writeFile(path.join(root, "src/main/java/demo/owner/Repo.java"), "package demo.owner;\npublic interface Repo {}\n");
  await writeFile(path.join(root, "src/main/java/demo/owner/Controller.java"), "package demo.owner;\npublic class Controller { Repo repo; }\n");
  await writeFile(path.join(root, "src/main/java/demo/service/Service.java"), "package demo.service;\nimport demo.owner.Repo;\npublic class Service { Repo r; }\n");
  await writeFile(path.join(root, "crates/app/Cargo.toml"), '[package]\nname = "app"\nversion = "0.1.0"\n');
  await writeFile(path.join(root, "crates/app/src/lib.rs"), "mod color;\nmod printer;\n");
  await writeFile(path.join(root, "crates/app/src/color.rs"), "pub struct ColorSpecs;\n");
  await writeFile(path.join(root, "crates/app/src/printer.rs"), "use crate::color::ColorSpecs as Palette;\npub fn make() -> Palette { Palette }\n");
  const indexer = new ProjectIndexer(root);
  const java = await suggestChangeScope(indexer, { path: "src/main/java/demo/owner/Repo.java", symbol: "Repo" });
  assert.equal(java.status, "matched");
  assert.deepEqual(java.verify.map(item => item.path), [
    "src/main/java/demo/owner/Controller.java",
    "src/main/java/demo/service/Service.java",
  ]);
  assert.match(java.verify[0].evidence, /line 2: public class Controller/);
  const rust = await suggestChangeScope(indexer, { path: "crates/app/src/color.rs", symbol: "ColorSpecs" });
  assert.equal(rust.status, "matched");
  assert.deepEqual(rust.verify, [
    { path: "crates/app/src/printer.rs", evidence: "reference to ColorSpecs (as Palette) at line 2: pub fn make() -> Palette { Palette }" },
  ]);
});

test("change impact computes multi-hop blast radius, transitive tests, and cycle risk", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-scope-impact-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "core"), { recursive: true });
  await mkdir(path.join(root, "api"), { recursive: true });
  await mkdir(path.join(root, "test"), { recursive: true });
  await writeFile(path.join(root, "core/base.ts"), "export const base = 1;\n");
  await writeFile(path.join(root, "core/mid.ts"), 'import { base } from "./base.ts";\nimport { route } from "../api/route.ts";\nexport const mid = base + route;\n');
  await writeFile(path.join(root, "api/route.ts"), 'import { mid } from "../core/mid.ts";\nexport const route = mid;\n');
  await writeFile(path.join(root, "test/route.test.ts"), 'import { route } from "../api/route.ts";\nexport const ok = route;\n');
  const indexer = new ProjectIndexer(root);
  const result = await suggestChangeScope(indexer, { path: "core/base.ts" });
  assert.deepEqual(result.impact, {
    directProductionCount: 1,
    directProduction: ["core/mid.ts"],
    transitiveProductionCount: 2,
    transitiveProduction: [
      { path: "core/mid.ts", hop: 1 },
      { path: "api/route.ts", hop: 2 },
    ],
    affectedFolderCount: 2,
    affectedFolders: ["api", "core"],
    impactedTestCount: 1,
    impactedTests: [{ path: "test/route.test.ts", hop: 3 }],
    risk: {
      inFileCycle: false,
      touchesFileCycle: true,
      inFolderCycle: true,
      touchesFolderCycle: true,
      maxHop: 3,
    },
  });
});

test("scope check ignores unchanged dirty files and checks staged edits and both paths of a rename", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "orange-scope-git-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "repo");
  const baseline = path.join(dir, "baseline.json");
  const script = fileURLToPath(new URL("../scripts/check-change-scope.mjs", import.meta.url));
  await mkdir(root);
  const env = { ...process.env };
  const localGitVariables = execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" });
  for (const key of localGitVariables.trim().split(/\r?\n/)) delete env[key];
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, stdio: "pipe" });
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: root, env, encoding: "utf8" });
  const write = (file: string, data: string) => writeFile(path.join(root, file), data);
  await write("feature.ts", "original\n");
  await write("existing.ts", "original\n");
  await write("old name.ts", "old\n");
  await mkdir(path.join(root, "nested"));
  await write("nested/entry.ts", "tracked\n");
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "baseline");
  await write("existing.ts", "user edit\n");
  await write("untracked.txt", "user file\n");
  const snapshot = run("snapshot");
  assert.equal(snapshot.status, 0, snapshot.stderr);
  await writeFile(baseline, snapshot.stdout);

  await write("feature.ts", "task edit\n");
  git("add", "feature.ts");
  await write("feature.ts", "original\n");
  const allowed = run("check", baseline, "feature.ts");
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.deepEqual(JSON.parse(allowed.stdout), { changed: ["feature.ts"], outOfScope: [] });

  await rename(path.join(root, "old name.ts"), path.join(root, "new name.ts"));
  await write("existing.ts", "user edit plus task edit\n");
  const outside = run("check", baseline, "feature.ts", "new name.ts");
  assert.equal(outside.status, 1, outside.stderr);
  assert.deepEqual(JSON.parse(outside.stdout), {
    changed: ["existing.ts", "feature.ts", "new name.ts", "old name.ts"],
    outOfScope: ["existing.ts", "old name.ts"],
  });

  git("init", "-q", "untracked-repo");
  const blocked = run("snapshot");
  assert.equal(blocked.status, 2, blocked.stdout);
  assert.match(blocked.stderr, /nested repository at untracked-repo\//);
  await rename(path.join(root, "untracked-repo"), path.join(dir, "untracked-repo"));

  if (process.platform === "win32") return; // Creating symlinks may require elevated privileges.

  // Replacing a tracked directory with a symlink must not read the new target's contents.
  const external = path.join(dir, "external");
  await rename(path.join(root, "nested"), external);
  await symlink(external, path.join(root, "nested"), "dir");
  const replaced = run("snapshot");
  assert.equal(replaced.status, 0, replaced.stderr);
  await writeFile(baseline, replaced.stdout);
  await writeFile(path.join(external, "entry.ts"), "external edit\n");
  const unchanged = run("check", baseline);
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.deepEqual(JSON.parse(unchanged.stdout), { changed: [], outOfScope: [] });
});