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
  assert.equal(result.verifyCount, 2);
  assert.deepEqual(result.verify, [
    { path: "p/use.go", evidence: "Go reference candidate for lookup" },
    { path: "q/use.go", evidence: "imports the Go package containing p/def.go" },
  ]);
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