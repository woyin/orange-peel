import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { queryImpact, resolveScriptUrl } from "../src/agent-impact.ts";
import { ProjectIndexer } from "../src/indexer.ts";

async function temporary(t: { after: (cleanup: () => Promise<void> | void) => void }, prefix: string) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(t: { after: (cleanup: () => Promise<void> | void) => void }, files: Record<string, string>) {
  const root = await temporary(t, "orange-agent-impact-");
  const cache = await temporary(t, "orange-agent-impact-cache-");
  const write = async (file: string, text: string) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  };
  for (const [file, text] of Object.entries(files)) await write(file, text);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const commit = (message = "base") => {
    git("add", "-A");
    git("-c", "user.name=Agent Impact Test", "-c", "user.email=impact@example.test", "commit", "-qm", message);
  };
  const indexer = new ProjectIndexer(root, { cachePath: path.join(cache, "index.json") });
  return { root, indexer, write, git, commit };
}

test("Java first wave prioritizes direct tests only for large single-source queries", async t => {
  const files: Record<string, string> = {
    'Policy.java': 'package demo; public class Policy {}',
    'Hub.java': 'package demo; public class Hub { Policy p; }',
    'PolicyTest.java': 'package demo; class PolicyTest { Policy p; }',
  };
  for (let i = 0; i < 29; i++) files[`User${i}Test.java`] = `package demo; class User${i}Test { Hub h; }`;
  const { indexer, write, root } = await fixture(t, files);
  const query = (paths = ['Policy.java']) => queryImpact(indexer, {paths, symbolWave:true, limit:200});
  assert.equal((await query()).counts.firstWave, 30);
  await write('ExtraTest.java', 'package demo; class ExtraTest { Hub h; }');
  const full = await query();
  assert.deepEqual(full.firstWave, ['PolicyTest.java']);
  assert.deepEqual(full.affectedTests, (await queryImpact(indexer, {paths:['Policy.java'], limit:200})).affectedTests);
  assert.equal((await query(['Policy.java', 'missing.java'])).counts.firstWave, 31);
  assert.equal((await query(['Policy.java', 'Hub.java'])).counts.firstWave, 31);
  const page = await queryImpact(indexer, {paths:['Policy.java'], symbolWave:true});
  assert.deepEqual(page.firstWave, full.firstWave);
  assert.equal(page.truncated, true);
  await rm(path.join(root, 'PolicyTest.java'));
  await write('MoreTest.java', 'package demo; class MoreTest { Hub h; }');
  assert.equal((await query()).counts.firstWave, 31);
});

const barrelFiles = {
  "src/a.ts": "export const A = 1;\n",
  "src/u.ts": "export const U = 2;\n",
  "src/barrel.ts": 'export { A } from "./a";\nexport { U } from "./u";\n',
  "test/a.test.ts": 'import { A } from "../src/barrel";\n',
  "test/u.test.ts": 'import { U } from "../src/barrel";\n',
};

test("paths mode reuses affected chains, symbol wave, and bounded totals", async t => {
  const { indexer } = await fixture(t, barrelFiles);
  const explained = await queryImpact(indexer, { paths: ["./src/a.ts"], explain: true, symbolWave: true });
  assert.equal(explained.mode, "paths");
  assert.equal(explained.inputStatus, "indexed");
  assert.deepEqual(explained.inputFiles, ["src/a.ts"]);
  assert.deepEqual(explained.missingFiles, []);
  assert.deepEqual(explained.affectedTests.map(item => item.path), ["test/a.test.ts", "test/u.test.ts"]);
  for (const item of explained.affectedTests) {
    assert.ok(Array.isArray(item.via), "explain must attach the import chain");
    assert.equal(item.via[0], "src/a.ts");
    assert.equal(item.via.at(-1), item.path);
  }
  assert.deepEqual(explained.firstWave, ["test/a.test.ts"]);
  assert.equal(explained.counts.affectedTests, 2);
  assert.equal(explained.counts.firstWave, 1);
  assert.equal(explained.limit, 30);
  assert.equal(explained.truncated, false);

  const plain = await queryImpact(indexer, { paths: ["src/a.ts"] });
  assert.equal(plain.affectedTests[0].via, undefined);
  assert.equal(plain.firstWave, undefined);

  const limited = await queryImpact(indexer, { paths: ["src/a.ts"], explain: true, limit: 1 });
  assert.equal(limited.limit, 1);
  assert.equal(limited.affectedTests.length, 1);
  assert.equal(limited.affectedTests[0].path, "test/a.test.ts");
  assert.equal(limited.counts.affectedTests, 2);
  assert.equal(limited.truncated, true);
  const capped = await queryImpact(indexer, { paths: ["src/a.ts"], limit: 999 });
  assert.equal(capped.limit, 200);
});

test("paths mode reports missing inputs explicitly and falls back to all tests", async t => {
  const files = {
    ...barrelFiles,
    "list.json": JSON.stringify(["test/a.test.ts", "test/u.test.ts"]),
    "map.json": JSON.stringify({ "test/a.test.ts": ["src/a.ts"], "test/u.test.ts": [] }),
  };
  const { indexer } = await fixture(t, files);
  const result = await queryImpact(indexer, {
    paths: ["src/a.ts", "src/missing.ts"],
    testList: "list.json",
    coverageMap: "map.json",
  });
  assert.equal(result.inputStatus, "partial");
  assert.deepEqual(result.missingFiles, ["src/missing.ts"]);
  assert.deepEqual(result.runnableTests, ["test/a.test.ts", "test/u.test.ts"]);
  assert.equal(result.coverageStatus, "unverified");
  assert.deepEqual(result.coverageHits, ["test/a.test.ts"]);
  assert.deepEqual(result.coverageOrder, ["test/a.test.ts", "test/u.test.ts"]);
  assert.equal(result.counts.coverageOrder, 2);
});

test("test list and coverage ordering drive runnable and unlisted candidates", async t => {
  const files = {
    "src/a.ts": "export const A = 1;\n",
    "test/t1.test.ts": 'import { A } from "../src/a";\n',
    "test/t2.test.ts": 'import { A } from "../src/a";\n',
    "test/t3.test.ts": 'import { A } from "../src/a";\n',
    "list.json": JSON.stringify(["test/t3.test.ts", "test/t1.test.ts"]),
    "map.json": JSON.stringify({ "test/t3.test.ts": [], "test/t1.test.ts": ["src/a.ts"] }),
  };
  const { indexer } = await fixture(t, files);
  const result = await queryImpact(indexer, { paths: ["src/a.ts"], testList: "list.json", coverageMap: "map.json" });
  assert.deepEqual(result.runnableTests, ["test/t1.test.ts", "test/t3.test.ts"]);
  assert.deepEqual(result.unlistedCandidates, ["test/t2.test.ts"]);
  assert.deepEqual(result.coverageHits, ["test/t1.test.ts"]);
  assert.deepEqual(result.unmeasuredTests, []);
  assert.deepEqual(result.coverageOrder, ["test/t1.test.ts", "test/t3.test.ts"]);
});

const snapshotFiles = {
  "src/a.ts": "export function fnA() { return 1; }\nexport function fnB() { return 2; }\n",
  "src/other.ts": "export const OTHER = 1;\n",
  "test/t1.test.ts": 'import { fnA } from "../src/a";\nvoid fnA();\n',
  "test/t2.test.ts": 'import { fnB } from "../src/a";\nvoid fnB();\n',
  "test/t3.test.ts": 'import { OTHER } from "../src/other";\nvoid OTHER();\n',
  "list.json": JSON.stringify(["test/t1.test.ts", "test/t2.test.ts", "test/t3.test.ts"]),
};

async function digest(root: string, file: string) {
  try {
    return createHash("sha256").update(await readFile(path.join(root, file))).digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeSnapshot(root: string, indexer: ProjectIndexer, entries: Record<string, Record<string, string[]>>) {
  await indexer.refresh(false);
  const sources = Object.keys(indexer.getCache().files).sort();
  const tests = Object.keys(entries).sort();
  const manifests = ["package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "tsconfig.json"];
  const hashes: Record<string, string | null> = Object.create(null);
  for (const file of new Set([...manifests, ...tests, ...sources])) hashes[file] = await digest(root, file);
  await writeFile(path.join(root, "map.json"), JSON.stringify({
    format: "orange-peel-v1",
    node: process.versions.node,
    sources,
    hashes,
    entries,
  }));
}

test("refreshed coverage ranks executed functions and stale coverage falls back explicitly", async t => {
  const { root, indexer, write } = await fixture(t, snapshotFiles);
  await writeSnapshot(root, indexer, {
    "test/t1.test.ts": { "src/a.ts": ["fnA"], "test/t1.test.ts": [] },
    "test/t2.test.ts": { "src/a.ts": ["fnB"], "test/t2.test.ts": [] },
    "test/t3.test.ts": { "src/other.ts": [], "test/t3.test.ts": [] },
  });

  const fresh = await queryImpact(indexer, {
    paths: ["src/a.ts"], testList: "list.json", coverageMap: "map.json", coverageFunction: "fnB",
  });
  assert.equal(fresh.coverageStatus, "fresh");
  assert.deepEqual(fresh.coverageDrift, undefined);
  assert.deepEqual(fresh.functionHits, ["test/t2.test.ts"]);
  assert.deepEqual(fresh.coverageHits, ["test/t1.test.ts", "test/t2.test.ts"]);
  assert.deepEqual(fresh.coverageOrder, ["test/t2.test.ts", "test/t1.test.ts"]);

  await write("src/other.ts", "export const OTHER = 2;\n");
  const stale = await queryImpact(indexer, {
    paths: ["src/a.ts"], testList: "list.json", coverageMap: "map.json", coverageFunction: "fnB",
  });
  assert.equal(stale.coverageStatus, "stale");
  assert.deepEqual(stale.coverageDrift, ["src/other.ts"]);
  assert.deepEqual(stale.coverageHits, []);
  assert.deepEqual(stale.functionHits, []);
  assert.deepEqual(stale.unmeasuredTests, ["test/t1.test.ts", "test/t2.test.ts", "test/t3.test.ts"]);
  assert.deepEqual(stale.coverageOrder, ["test/t1.test.ts", "test/t2.test.ts", "test/t3.test.ts"]);

  const partial = await queryImpact(indexer, {
    paths: ["src/a.ts", "src/gone.ts"], testList: "list.json", coverageMap: "map.json",
  });
  assert.equal(partial.inputStatus, "partial");
  assert.deepEqual(partial.coverageOrder, ["test/t1.test.ts", "test/t2.test.ts", "test/t3.test.ts"]);
});

test("base mode reuses the dual Git snapshot for untracked, deleted, and renamed files", async t => {
  const files = {
    "src/a.ts": 'import { B } from "./b";\nexport function A() { return B(); }\n',
    "src/b.ts": "export function B() { return 1; }\n",
    "src/old.ts": 'import { A } from "./a";\nexport const OLD = A;\n',
    "test/a.test.ts": 'import { A } from "../src/a";\n',
    "src/deep.ts": 'import { A } from "./a";\nexport const DEEP = A;\n',
    "test/deep.test.ts": 'import { DEEP } from "../src/deep";\n',
  };
  const { root, indexer, write, git, commit } = await fixture(t, {
    ...files,
    "tests.json": JSON.stringify(["test/a.test.ts", "test/deep.test.ts"]),
    "map.json": JSON.stringify({ "test/a.test.ts": [], "test/deep.test.ts": ["src/a.ts"] }),
  });
  git("init", "-q");
  commit();
  await write("src/a.ts", 'import { C } from "./c";\nexport function C() { return C(); }\n');
  git("add", "src/a.ts");
  git("mv", "src/b.ts", "src/c.ts");
  await rm(path.join(root, "src/old.ts"));
  await write("src/new.ts", 'import { C } from "./a";\nexport const N = C;\n');
  await write("test/a.test.ts", 'import { A } from "../src/a";\n// unstaged\n');

  const result = await queryImpact(indexer, {
    base: "HEAD", explain: true, limit: 20, testList: "tests.json", coverageMap: "map.json",
  });
  assert.equal(result.mode, "base");
  assert.equal(result.base, "HEAD");
  assert.match(result.commit, /^[0-9a-f]{40,64}$/);
  assert.deepEqual(result.changeSet.deleted, ["src/old.ts"]);
  assert.deepEqual(result.changeSet.renamed, [{ from: "src/b.ts", to: "src/c.ts" }]);
  assert.deepEqual(result.changeSet.untracked, ["src/new.ts"]);
  assert.ok(result.changeSet.added.includes("src/new.ts"));
  assert.ok(result.changeSet.baseline.includes("src/old.ts"));
  assert.ok(result.changeSet.worktree.includes("src/c.ts"));
  assert.ok(!result.changeSet.worktree.includes("src/old.ts"));
  assert.ok(result.baseline.impactedTests.some(item => item.path === "test/a.test.ts"));
  assert.ok(result.worktree.evidence, "explain must attach evidence to both snapshots");
  assert.ok(result.baseline.evidence);
  assert.ok(result.affectedTests.some(item => item.path === "test/a.test.ts" && Array.isArray(item.via)));
  assert.ok(result.affectedTests.some(item => item.path === "test/deep.test.ts"));
  assert.deepEqual(result.runnableTests, ["test/a.test.ts", "test/deep.test.ts"]);
  assert.equal(result.counts["changeSet.worktree"], result.changeSet.worktree.length);
  assert.equal(result.counts.affectedTests, result.affectedTests.length);

  const limited = await queryImpact(indexer, { base: "HEAD", limit: 1 });
  assert.equal(limited.limit, 1);
  assert.ok(limited.changeSet.worktree.length <= 1);
  assert.ok(limited.counts["changeSet.worktree"] > 1);
  assert.ok(limited.affectedTests.length <= 1);
  assert.equal(limited.counts.affectedTests, result.counts.affectedTests);
  assert.equal(limited.truncated, true);
  assert.equal(limited.worktree.changedFiles.length > 1, true);
});

test("concurrent selections across roots stay isolated from the process working directory", async t => {
  const shared = {
    "src/a.ts": "export function fnA() { return 1; }\n",
    "src/u.ts": "export function fnU() { return 2; }\n",
    "test/a.test.ts": 'import { fnA } from "../src/a";\nvoid fnA();\n',
    "test/u.test.ts": 'import { fnU } from "../src/u";\nvoid fnU();\n',
  };
  const one = await fixture(t, {
    ...shared,
    "list.json": JSON.stringify(["test/a.test.ts"]),
    "map.json": JSON.stringify({ "test/a.test.ts": ["src/a.ts"] }),
  });
  const two = await fixture(t, {
    ...shared,
    "list.json": JSON.stringify(["test/u.test.ts"]),
    "map.json": JSON.stringify({ "test/u.test.ts": ["src/u.ts"] }),
  });
  const before = process.cwd();
  const tasks = [
    { tag: "one", indexer: one.indexer, input: "src/a.ts", runnable: ["test/a.test.ts"], hits: ["test/a.test.ts"] },
    { tag: "two", indexer: two.indexer, input: "src/u.ts", runnable: ["test/u.test.ts"], hits: ["test/u.test.ts"] },
  ];
  const plain = await Promise.all(tasks.flatMap(task => [0, 1].map(async () => ({
    task,
    result: await queryImpact(task.indexer, { paths: [task.input], testList: "list.json", coverageMap: "map.json" }),
  }))));
  for (const { task, result } of plain) {
    assert.deepEqual(result.runnableTests, task.runnable, task.tag);
    assert.deepEqual(result.coverageHits, task.hits, task.tag);
  }

  await writeSnapshot(one.root, one.indexer, { "test/a.test.ts": { "src/a.ts": ["fnA"], "test/a.test.ts": [] } });
  await writeSnapshot(two.root, two.indexer, { "test/u.test.ts": { "src/u.ts": ["fnU"], "test/u.test.ts": [] } });
  const snapped = await Promise.all(tasks.flatMap(task => [0, 1].map(async () => ({
    task,
    result: await queryImpact(task.indexer, {
      paths: [task.input], testList: "list.json", coverageMap: "map.json",
      coverageFunction: task.tag === "one" ? "fnA" : "fnU",
    }),
  }))));
  for (const { task, result } of snapped) {
    assert.equal(result.coverageStatus, "fresh", task.tag);
    assert.deepEqual(result.coverageDrift, undefined, task.tag);
    assert.deepEqual(result.runnableTests, task.runnable, task.tag);
    assert.deepEqual(result.functionHits, task.runnable, task.tag);
  }
  assert.equal(process.cwd(), before, "selection must not change the process working directory");
});

test("input and manifest boundaries are validated without reading outside files", async t => {
  const { root, indexer, write } = await fixture(t, barrelFiles);
  await assert.rejects(() => queryImpact(indexer, {}), /Provide either paths or base/);
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], base: "HEAD" }), /Provide either paths or base/);
  await assert.rejects(() => queryImpact(indexer, { paths: [] }), /paths must be a non-empty array/);
  await assert.rejects(() => queryImpact(indexer, { paths: [1] }), /paths must contain only strings/);
  for (const bad of ["/etc/passwd", "../outside.ts", "src/../a.ts", "src\\..\\a.ts", "a:b.ts", "a//b.ts", "a\0b.ts", "src/"]) {
    await assert.rejects(() => queryImpact(indexer, { paths: [bad] }), /repository-relative/);
  }
  await assert.rejects(() => queryImpact(indexer, { base: "  " }), /base must be a non-empty string/);
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], limit: 0 }), /limit must be a positive integer/);
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], limit: 1.5 }), /limit must be a positive integer/);
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], explain: "yes" }), /explain must be a boolean/);
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], symbolWave: 1 }), /symbolWave must be a boolean/);
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], coverageMap: "map.json" }), /coverageMap requires testList/);
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], testList: "list.json", coverageFunction: "fn" }), /coverageFunction requires coverageMap/);

  const outside = await temporary(t, "orange-agent-outside-");
  await writeFile(path.join(outside, "evil.json"), JSON.stringify(["test/a.test.ts"]));
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], testList: "../" + path.basename(outside) + "/evil.json" }), /repository-relative/);
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], testList: path.join(outside, "evil.json") }), /repository-relative|must be a repository-relative path/);
  await symlink(path.join(outside, "evil.json"), path.join(root, "link.json"));
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], testList: "link.json" }), /must stay inside the project/);
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], testList: "missing.json" }), /not found/);
  await write("list.json", JSON.stringify(["test/a.test.ts"]));
  await symlink(path.join(outside, "evil.json"), path.join(root, "map-link.json"));
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], testList: "list.json", coverageMap: "map-link.json" }), /must stay inside the project/);
  await write("list.json", JSON.stringify(["../outside.test.ts"]));
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], testList: "list.json" }), /Unindexed path in test metadata/);
});

test("queryImpact rejects command options and never executes listed tests", async t => {
  const files = {
    "src/a.ts": "export const A = 1;\n",
    "test/a.test.ts": 'import { writeFileSync } from "node:fs";\nimport { A } from "../src/a";\nwriteFileSync("EXECUTED", String(A));\n',
    "list.json": JSON.stringify(["test/a.test.ts"]),
    "map.json": JSON.stringify({ "test/a.test.ts": ["src/a.ts"] }),
  };
  const { root, indexer } = await fixture(t, files);
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], command: "sh -c touch BAD" }), /Unsupported option: command/);
  await assert.rejects(() => queryImpact(indexer, { paths: ["src/a.ts"], runner: "node" }), /Unsupported option: runner/);
  const result = await queryImpact(indexer, { paths: ["src/a.ts"], testList: "list.json", coverageMap: "map.json" });
  assert.deepEqual(result.runnableTests, ["test/a.test.ts"]);
  await assert.rejects(() => lstat(path.join(root, "EXECUTED")), { code: "ENOENT" });
  await assert.rejects(() => lstat(path.join(root, "BAD")), { code: "ENOENT" });
});

test("resolves checks that locate existing scripts from source and dist layouts", async t => {
  for (const moduleUrl of [
    new URL("../src/agent-impact.ts", import.meta.url).href,
    new URL("../dist/src/agent-impact.js", import.meta.url).href,
  ]) {
    for (const name of ["git-impact.mjs", "test-selection.mjs"]) {
      const url = resolveScriptUrl(name, moduleUrl);
      assert.ok(url.href.endsWith("/scripts/" + name), url.href);
      assert.ok(existsSync(fileURLToPath(url)), url.href);
    }
  }
  await assert.rejects(async () => resolveScriptUrl("../evil.mjs"), /Invalid script name/);
});
