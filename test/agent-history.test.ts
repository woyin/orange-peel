import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { queryHistory } from "../src/agent-history.ts";
import { ProjectIndexer } from "../src/indexer.ts";

function gitIn(root: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", ...env },
  }).trim();
}

async function repo(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-agent-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  gitIn(root, ["init", "-q"]);
  gitIn(root, ["config", "commit.gpgsign", "false"]);
  gitIn(root, ["config", "user.name", "History Test"]);
  gitIn(root, ["config", "user.email", "history@example.test"]);
  let dated = 0;
  const commit = async (message: string, files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      const absolute = path.join(root, file);
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, text);
    }
    gitIn(root, ["add", "-A"]);
    const date = `2024-01-01T00:00:${String(dated++).padStart(2, "0")}Z`;
    gitIn(root, ["commit", "-qm", message], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
    return gitIn(root, ["rev-parse", "HEAD"]);
  };
  return {
    root,
    commit,
    indexer: new ProjectIndexer(root),
    git: (...args: string[]) => gitIn(root, args),
  };
}

test("queryHistory reports co-change counts, denominator, evidence and non-causal marker", async t => {
  const { commit, indexer } = await repo(t);
  const c1 = await commit("a and b", { "src/a.ts": "a1\n", "src/b.ts": "b1\n" });
  const c2 = await commit("a solo", { "src/a.ts": "a2\n" });
  const c3 = await commit("a b c", { "src/a.ts": "a3\n", "src/b.ts": "b2\n", "src/c.ts": "c1\n" });
  const result = await queryHistory(indexer, { path: "src/a.ts" });
  assert.equal(result.path, "src/a.ts");
  assert.equal(result.base, c3);
  assert.equal(result.commitCount, 3);
  assert.equal(result.truncated, false);
  assert.equal(result.bulkFiltered, 0);
  assert.equal(result.causal, false);
  assert.match(result.note, /correlation/i);
  assert.match(result.note, /not causal/i);
  assert.deepEqual(result.coChanges.map(row => [row.path, row.together, row.denominator]), [
    ["src/b.ts", 2, 3],
    ["src/c.ts", 1, 3],
  ]);
  assert.ok(Math.abs(result.coChanges[0].ratio - 2 / 3) < 1e-9);
  assert.deepEqual(result.coChanges[0].evidence, [
    { commit: c3, subject: "a b c" },
    { commit: c1, subject: "a and b" },
  ]);
  assert.deepEqual(result.coChanges[1].evidence, [{ commit: c3, subject: "a b c" }]);
  assert.ok(c2.length > 0);
});

test("queryHistory only follows baseline-reachable history (no future leakage)", async t => {
  const baseline = [
    { message: "base a+b", files: { "src/a.ts": "a1\n", "src/b.ts": "b1\n" } },
    { message: "base a+b 2", files: { "src/a.ts": "a2\n", "src/b.ts": "b2\n" } },
  ];
  const control = await repo(t);
  for (const item of baseline) await control.commit(item.message, item.files);
  const baseSha = await control.git("rev-parse", "HEAD");

  const leaked = await repo(t);
  for (const item of baseline) await leaked.commit(item.message, item.files);
  assert.equal(await leaked.git("rev-parse", "HEAD"), baseSha);

  await leaked.git("checkout", "-qb", "side");
  await leaked.commit("side a+d", { "src/a.ts": "a-side\n", "src/d.ts": "d-side\n" });
  await leaked.git("checkout", "-q", "-");

  const future1 = await leaked.commit("future a+c", { "src/a.ts": "a-future\n", "src/c.ts": "c-future\n" });
  const future2 = await leaked.commit("future a only", { "src/a.ts": "a-future2\n" });

  const leakedResult = await queryHistory(leaked.indexer, { path: "src/a.ts", base: baseSha });
  const controlResult = await queryHistory(control.indexer, { path: "src/a.ts", base: baseSha });
  assert.deepEqual(leakedResult, controlResult);
  assert.equal(leakedResult.commitCount, 2);
  assert.deepEqual(leakedResult.coChanges.map(row => [row.path, row.together, row.denominator]), [
    ["src/b.ts", 2, 2],
  ]);
  const serialized = JSON.stringify(leakedResult);
  for (const future of [future1, future2]) assert.ok(!serialized.includes(future));
  assert.ok(!serialized.includes("src/c.ts"));
  assert.ok(!serialized.includes("src/d.ts"));

  const headResult = await queryHistory(leaked.indexer, { path: "src/a.ts" });
  assert.ok(headResult.coChanges.some(row => row.path === "src/c.ts"));
});

test("queryHistory bounds commits, filters bulk migration noise, and clamps limit", async t => {
  const { commit, indexer } = await repo(t);
  await commit("normal1", { "src/a.ts": "a1\n", "src/b.ts": "b1\n" });
  const bulkFiles: Record<string, string> = { "src/a.ts": "a2\n" };
  for (let i = 0; i < 25; i++) bulkFiles[`migration/f${i}.ts`] = `m${i}\n`;
  await commit("bulk migrate", bulkFiles);
  await commit("normal2", { "src/a.ts": "a3\n", "src/c.ts": "c1\n" });

  const result = await queryHistory(indexer, { path: "src/a.ts" });
  assert.equal(result.limit, 50);
  assert.equal(result.commitCount, 2);
  assert.equal(result.bulkFiltered, 1);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.coChanges.map(row => [row.path, row.together, row.denominator]), [
    ["src/b.ts", 1, 2],
    ["src/c.ts", 1, 2],
  ]);
  assert.ok(!JSON.stringify(result).includes("migration/"));

  const limited = await queryHistory(indexer, { path: "src/a.ts", limit: 1 });
  assert.equal(limited.limit, 1);
  assert.equal(limited.commitCount, 1);
  assert.equal(limited.truncated, true);
  assert.deepEqual(limited.coChanges.map(row => [row.path, row.together, row.denominator]), [
    ["src/c.ts", 1, 1],
  ]);

  const clamped = await queryHistory(indexer, { path: "src/a.ts", limit: 100000 });
  assert.equal(clamped.limit, 200);
  assert.equal(clamped.truncated, false);
});

test("queryHistory sanitizes and truncates commit subjects", async t => {
  const { commit, indexer } = await repo(t);
  await commit("x".repeat(500), { "a.ts": "1\n", "b.ts": "2\n" });
  const result = await queryHistory(indexer, { path: "a.ts" });
  assert.equal(result.coChanges[0].evidence[0].subject.length, 200);
});

test("queryHistory matches pathspecs literally (bracket paths are not globs)", async t => {
  const { commit, indexer } = await repo(t);
  await commit("seed target", { "src/[id].ts": "1\n" });
  const unrelated = await commit("d only", { "src/d.ts": "1\n", "src/other.ts": "1\n" });
  const together = await commit("target and b", { "src/[id].ts": "2\n", "src/b.ts": "1\n" });

  const result = await queryHistory(indexer, { path: "src/[id].ts" });
  assert.equal(result.commitCount, 2);
  assert.deepEqual(result.coChanges.map(row => [row.path, row.together, row.denominator]), [
    ["src/b.ts", 1, 2],
  ]);
  assert.deepEqual(result.coChanges[0].evidence, [
    { commit: together, subject: "target and b" },
  ]);
  assert.equal(result.coChanges[0].evidence.length, result.coChanges[0].together);
  assert.equal(result.coChanges[0].denominator, result.commitCount);
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(unrelated));
  assert.ok(!serialized.includes("src/d.ts"));
  assert.ok(!serialized.includes("src/other.ts"));
});

test("queryHistory reports project-relative paths limited to a subdirectory project subtree", async t => {
  const { commit, root } = await repo(t);
  const project = path.join(root, "proj");
  await mkdir(project, { recursive: true });
  const projectIndexer = new ProjectIndexer(project);

  const first = await commit("proj a+b", { "proj/src/a.ts": "1\n", "proj/src/b.ts": "1\n", "outside/c.ts": "1\n" });
  await commit("proj a only", { "proj/src/a.ts": "2\n" });
  await commit("outside only", { "outside/d.ts": "1\n" });
  const last = await commit("proj a+b again", { "proj/src/a.ts": "3\n", "proj/src/b.ts": "2\n" });

  const result = await queryHistory(projectIndexer, { path: "src/a.ts" });
  assert.equal(result.path, "src/a.ts");
  assert.equal(result.commitCount, 3);
  assert.deepEqual(result.coChanges.map(row => [row.path, row.together, row.denominator]), [
    ["src/b.ts", 2, 3],
  ]);
  assert.deepEqual(result.coChanges[0].evidence, [
    { commit: last, subject: "proj a+b again" },
    { commit: first, subject: "proj a+b" },
  ]);
  assert.equal(result.coChanges[0].denominator, result.commitCount);
  assert.equal(result.coChanges[0].evidence.length, result.coChanges[0].together);
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes("proj/"));
  assert.ok(!serialized.includes("outside/"));
  assert.ok(!serialized.includes("src/d.ts"));
});

test("queryHistory validates arguments and never invokes a shell", async t => {
  const { root, commit, indexer } = await repo(t);
  await commit("seed", { "a.ts": "1\n", "b.ts": "2\n" });
  const sentinel = path.join(root, "pwned");

  const literal = await queryHistory(indexer, { path: `a.ts; touch ${sentinel}` });
  assert.equal(literal.commitCount, 0);
  assert.deepEqual(literal.coChanges, []);
  await assert.rejects(() => stat(sentinel));

  await assert.rejects(() => queryHistory(indexer, { path: "a.ts", base: `HEAD; touch ${sentinel}` }), /base/);
  await assert.rejects(() => stat(sentinel));
  await assert.rejects(() => queryHistory(indexer, { path: "a.ts", base: "--all" }), /base/);
  await assert.rejects(() => queryHistory(indexer, { path: "a.ts", base: "HEAD;touch" }), /base/);

  const invalid: Record<string, unknown>[] = [
    {},
    { path: "" },
    { path: 42 },
    { path: "../outside.ts" },
    { path: "/abs.ts" },
    { path: "-a.ts" },
    { path: "a\0.ts" },
    { path: "a\nts" },
    { path: "a.ts", base: 7 },
    { path: "a.ts", base: "" },
    { path: "a.ts", limit: 0 },
    { path: "a.ts", limit: -1 },
    { path: "a.ts", limit: 1.5 },
    { path: "a.ts", limit: "5" },
    { path: "a.ts", limit: Number.NaN },
    { path: "a.ts", limit: Number.POSITIVE_INFINITY },
  ];
  for (const args of invalid) await assert.rejects(() => queryHistory(indexer, args));
});
