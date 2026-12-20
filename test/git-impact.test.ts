import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/check-change-scope.mjs", import.meta.url));

async function fixture(t: { after: (cleanup: () => Promise<void>) => void }) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-git-impact-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (args: string[]) => execFileSync(process.execPath, [script, ...args], {
    cwd: root, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const write = async (file: string, text: string) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  };
  return { root, run, git, write };
}

test("baseline keeps alias manifests when a dependency is deleted", async t => {
  const { root, git, run, write } = await fixture(t);
  await write("tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }));
  await write("src/removed.ts", "export const id = 1;");
  await write("test/check.test.ts", 'import "@/removed";');
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=Impact Test", "-c", "user.email=impact@example.test", "commit", "-qm", "base");
  await rm(path.join(root, "src/removed.ts"));
  const report = JSON.parse(run(["impact", "--baseline", "-j"]));
  assert.deepEqual(report.baseline.impactedTests, [{ path: "test/check.test.ts", hop: 1 }]);
});

test("baseline compares unchanged cycle members and newly broken imports", async t => {
  const { root, git, run, write } = await fixture(t);
  await write("a.ts", 'export const a = 1;');
  await write("b.ts", 'import "./a";\nimport "./c";');
  await write("c.ts", 'export const c = 1;');
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=Impact Test", "-c", "user.email=impact@example.test", "commit", "-qm", "base");
  await write("a.ts", 'import "./b";');
  await rm(path.join(root, "c.ts"));
  const report = JSON.parse(run(["impact", "--baseline", "--explain", "-j"]));
  assert.deepEqual(report.changes.newFileCycleFiles, ["a.ts", "b.ts"]);
  assert.deepEqual(report.changes.dependencies.find((item: { path: string }) => item.path === "b.ts"),
    { path: "b.ts", added: [], removed: ["c.ts"] });
  assert.deepEqual(report.worktree.evidence.unresolved, [{ file: "b.ts", specifier: "./c" }]);
});

test("baseline pairs renamed files before comparing their exports", async t => {
  const { git, run, write } = await fixture(t);
  const shared = "export const kept = 1;\nexport const another = 2;\n";
  await write("old.ts", shared + "export const oldName = 3;\n");
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=Impact Test", "-c", "user.email=impact@example.test", "commit", "-qm", "base");
  git("mv", "old.ts", "new.ts");
  await write("new.ts", shared + "export const newName = 3;\n");
  const report = JSON.parse(run(["impact", "--baseline", "-j"]));
  assert.deepEqual(report.changes.exports, [{ path: "new.ts", added: ["newName"], removed: ["oldName"] }]);
});

async function repository(t: { after: (cleanup: () => Promise<void>) => void }) {
  const { root, run, git, write } = await fixture(t);
  await write("src/a.ts", 'import { B } from "./b";\nexport function A() { return B(); }\n');
  await write("src/b.ts", "export function B() { return 1; }\n");
  await write("src/old.ts", 'import { A } from "./a";\nexport const OLD = A;\n');
  await write("test/a.test.ts", 'import { A } from "../src/a";\n');
  await write("src/deep.ts", 'import { A } from "./a";\nexport const DEEP = A;\n');
  await write("test/deep.test.ts", 'import { DEEP } from "../src/deep";\n');
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=Impact Test", "-c", "user.email=impact@example.test", "commit", "-qm", "base");
  await write("src/a.ts", 'import { B } from "./c";\nexport function C() { return B(); }\n');
  git("add", "src/a.ts");
  git("mv", "src/b.ts", "src/c.ts");
  await rm(path.join(root, "src/old.ts"));
  await write("src/new.ts", 'import { C } from "./a";\nexport const N = C;\n');
  await write("src/l1.ts", 'import { L2 } from "./l2";\nexport const L1 = L2;\n');
  await write("src/l2.ts", 'import { L1 } from "./l1";\nexport const L2 = L1;\n');
  // Stage the new cycle members so one added path is tracked and one stays untracked.
  git("add", "src/l1.ts", "src/l2.ts");
  await write("test/a.test.ts", 'import { A } from "../src/a";\n// unstaged\n');
  return { root, run, git, write };
}

test("impact --baseline reports baseline and worktree indexes over one change set", async t => {
  const { root, run } = await repository(t);
  const report = JSON.parse(run(["impact", "--baseline", "--json"]));

  assert.equal(report.base, "HEAD");
  assert.match(report.commit, /^[0-9a-f]{40,64}$/);
  assert.deepEqual(report.changeSet.baseline, ["src/a.ts", "src/b.ts", "src/old.ts", "test/a.test.ts"]);
  assert.deepEqual(report.changeSet.worktree, ["src/a.ts", "src/c.ts", "src/l1.ts", "src/l2.ts", "src/new.ts", "test/a.test.ts"]);
  assert.deepEqual(report.changeSet.deleted, ["src/old.ts"]);
  assert.deepEqual(report.changeSet.added, ["src/l1.ts", "src/l2.ts", "src/new.ts"]);
  assert.deepEqual(report.changeSet.renamed, [{ from: "src/b.ts", to: "src/c.ts" }]);
  assert.deepEqual(report.changeSet.untracked, ["src/new.ts"]);
  for (const added of ["src/l1.ts", "src/l2.ts", "src/new.ts"]) {
    assert.ok(!report.changeSet.baseline.includes(added), added);
  }

  // The baseline index can only see files that exist at the ref, so the deleted
  // and renamed-away paths resolve there while the new worktree paths do not.
  assert.deepEqual(report.baseline.changedFiles, ["src/a.ts", "src/b.ts", "src/old.ts", "test/a.test.ts"]);
  assert.deepEqual(report.worktree.changedFiles, report.changeSet.worktree);
  assert.deepEqual(report.baseline.missingFiles, []);
  assert.deepEqual(report.worktree.missingFiles, []);
  assert.deepEqual(report.baseline.impactedTests, [
    { path: "test/a.test.ts", hop: 0 }, { path: "test/deep.test.ts", hop: 2 },
  ]);
  assert.deepEqual(report.worktree.impactedTests, report.baseline.impactedTests);

  assert.deepEqual(report.changes.exports, [
    { path: "src/a.ts", added: ["C"], removed: ["A"] },
    { path: "src/l1.ts", added: ["L1"], removed: [] },
    { path: "src/l2.ts", added: ["L2"], removed: [] },
    { path: "src/new.ts", added: ["N"], removed: [] },
    { path: "src/old.ts", added: [], removed: ["OLD"] },
  ]);
  assert.deepEqual(report.changes.dependencies, [
    { path: "src/a.ts", added: ["src/c.ts"], removed: ["src/b.ts"] },
    { path: "src/l1.ts", added: ["src/l2.ts"], removed: [] },
    { path: "src/l2.ts", added: ["src/l1.ts"], removed: [] },
    { path: "src/new.ts", added: ["src/a.ts"], removed: [] },
    { path: "src/old.ts", added: [], removed: ["src/a.ts"] },
  ]);
  assert.deepEqual(report.baseline.risk.inFileCycleFiles, []);
  assert.deepEqual(report.changes.newFileCycleFiles, ["src/l1.ts", "src/l2.ts"]);
  assert.deepEqual(report.changes.newFolderCycleFolders, []);
  assert.equal(report.worktree.risk.touchesFileCycle, true);

  const markdown = run(["impact", "--baseline"]);
  for (const heading of ["## Change impact", "### Baseline impact", "### Worktree impact", "### Change set",
    "### Export and dependency changes", "### New cycle members"]) {
    assert.ok(markdown.includes(heading), heading);
  }
  assert.ok(markdown.includes(report.commit));
  assert.ok(markdown.includes("src/old.ts") && markdown.includes("src/c.ts"));
  assert.ok(markdown.includes("exports: +C / -A"));
  assert.ok(markdown.includes("Renamed:"));
});

test("impact --baseline honors depth and limit on both sides", async t => {
  const { run } = await repository(t);
  const report = JSON.parse(run(["impact", "--baseline", "--json", "--depth", "1"]));
  assert.deepEqual(report.baseline.impactedTests, [{ path: "test/a.test.ts", hop: 0 }]);
  assert.deepEqual(report.worktree.impactedTests, report.baseline.impactedTests);
  assert.equal(report.baseline.impactedTestCount, 1);
  const limited = JSON.parse(run(["impact", "--baseline", "--json", "--limit", "1"]));
  assert.equal(limited.worktree.changedFiles.length, 6);
  assert.throws(() => run(["impact", "--baseline", "--depth", "0"]), { status: 2 });
});

test("impact --baseline fails clearly when the ref is unavailable", async t => {
  const { run } = await repository(t);
  assert.throws(() => run(["impact", "--baseline", "--base", "does-not-exist"]), {
    status: 2, stderr: "Baseline ref is unavailable: does-not-exist\n",
  });
});

test("impact --baseline rejects explicit files and leaves the default output alone", async t => {
  const { run } = await repository(t);
  assert.throws(() => run(["impact", "--baseline", "src/a.ts"]), {
    status: 2, stderr: "impact --baseline analyzes the Git baseline and the worktree; do not pass files\n",
  });
  const plain = JSON.parse(run(["impact", "--json"]));
  assert.deepEqual(Object.keys(plain), ["changedFiles", "missingFiles", "directProductionCount", "directProduction",
    "transitiveProductionCount", "transitiveProduction", "affectedFolderCount", "affectedFolders",
    "impactedTestCount", "impactedTests", "risk"]);
  assert.deepEqual(plain.changedFiles, ["src/a.ts", "src/c.ts", "src/l1.ts", "src/l2.ts", "test/a.test.ts"]);
  assert.deepEqual(plain.missingFiles, ["src/old.ts"]);
});

test("impact --baseline skips binary and oversized baseline blobs", async t => {
  const { run, git, write } = await fixture(t);
  await write("src/keep.ts", "export const keep = 1;\n");
  await write("assets/logo.png", "\u0000PNG\u0000");
  await write("src/big.ts", `export const big = "${"a".repeat(600 * 1024)}";\n`);
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=Impact Test", "-c", "user.email=impact@example.test", "commit", "-qm", "base");
  await write("src/keep.ts", "export const keep = 2;\n");
  await write("assets/logo.png", "\u0000PNG2\u0000");
  await write("src/big.ts", `export const big = "${"b".repeat(600 * 1024)}";\n`);
  const report = JSON.parse(run(["impact", "--baseline", "--explain", "--json"]));
  for (const side of [report.baseline, report.worktree]) {
    assert.deepEqual(side.evidence.skipped, [
      { file: "assets/logo.png", reason: "unsupported" }, { file: "src/big.ts", reason: "oversized" },
    ]);
  }
  assert.deepEqual(report.baseline.changedFiles, ["src/keep.ts"]);
  assert.deepEqual(report.baseline.missingFiles, ["assets/logo.png", "src/big.ts"]);
  assert.deepEqual(report.worktree.changedFiles, ["src/keep.ts"]);
  assert.deepEqual(report.worktree.missingFiles, ["assets/logo.png", "src/big.ts"]);
});

test("impact --baseline --explain reports imports a delete or rename left stale", async t => {
  const { root, git, run, write } = await fixture(t);
  await write("tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }));
  await write("src/b.ts", "export const B = 1;\n");
  await write("src/uses-b.ts", 'import { B } from "./b";\nimport "./already-missing";\nexport const U = B;\n');
  await write("src/c.ts", "export const C = 1;\n");
  await write("src/uses-c.ts", 'import { C } from "./c";\nexport const V = C;\n');
  await write("src/alias.ts", 'import { B } from "@/b";\nexport const A = B;\n');
  await write("src/keep.ts", "export const K = 1;\n");
  await write("src/uses-keep.ts", 'import { K } from "./keep";\nexport const P = K;\n');
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=Impact Test", "-c", "user.email=impact@example.test", "commit", "-qm", "base");
  await rm(path.join(root, "src/b.ts"));
  git("mv", "src/c.ts", "src/d.ts");
  const report = JSON.parse(run(["impact", "--baseline", "--explain", "-j"]));
  assert.deepEqual(report.changeSet.deleted, ["src/b.ts"]);
  assert.deepEqual(report.changeSet.renamed, [{ from: "src/c.ts", to: "src/d.ts" }]);
  assert.deepEqual(report.worktree.changedFiles, ["src/d.ts"]);
  assert.deepEqual(report.baseline.evidence.unresolved, [{ file: "src/uses-b.ts", specifier: "./already-missing" }]);
  // The unchanged importers are not part of the change set, but the worktree index can no longer
  // resolve their relative imports. Alias and still-resolving importers stay out of the report.
  assert.deepEqual(report.worktree.evidence.unresolved, [
    { file: "src/uses-b.ts", specifier: "./b" },
    { file: "src/uses-c.ts", specifier: "./c" },
  ]);
  assert.equal(report.worktree.evidence.truncated, false);

  const plain = JSON.parse(run(["impact", "--baseline", "-j"]));
  const withoutEvidence = ({ evidence: _evidence, ...rest }: { evidence?: unknown }) => rest;
  assert.deepEqual(withoutEvidence(report.worktree), plain.worktree);
  assert.deepEqual(withoutEvidence(report.baseline), plain.baseline);
});

test("impact --baseline --explain bounds the stale imports it reports", async t => {
  const { root, git, run, write } = await fixture(t);
  await write("src/gone.ts", "export const G = 1;\n");
  for (let index = 0; index < 51; index++) {
    await write(`src/u${String(index).padStart(2, "0")}.ts`, 'import { G } from "./gone";\nexport const X = G;\n');
  }
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=Impact Test", "-c", "user.email=impact@example.test", "commit", "-qm", "base");
  await rm(path.join(root, "src/gone.ts"));
  const evidence = JSON.parse(run(["impact", "--baseline", "--explain", "-j"])).worktree.evidence;
  assert.equal(evidence.unresolved.length, 50);
  assert.deepEqual(evidence.unresolved[0], { file: "src/u00.ts", specifier: "./gone" });
  assert.equal(new Set(evidence.unresolved.map((item: { file: string }) => item.file)).size, 50);
  assert.equal(evidence.truncated, true);
});

test("impact --baseline requires the repository root", async t => {
  const { root } = await repository(t);
  const real = await realpath(root);
  assert.throws(() => execFileSync(process.execPath, [script, "impact", "--baseline", "--json"], {
    cwd: path.join(root, "src"), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  }), { status: 2, stderr: `impact --baseline must run at the repository root: ${real}\n` });
});

test("impact --baseline removes its temporary snapshot directory", async t => {
  const { root } = await repository(t);
  const scratch = await mkdtemp(path.join(tmpdir(), "orange-scratch-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  execFileSync(process.execPath, [script, "impact", "--baseline", "--json"], {
    cwd: root, env: { ...process.env, TMPDIR: scratch, TEMP: scratch, TMP: scratch },
  });
  assert.deepEqual(await readdir(scratch), []);
});
