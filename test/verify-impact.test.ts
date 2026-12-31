import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { queryScope } from "../src/change-scope.ts";
import { queryImpact } from "../src/agent-impact.ts";
import { ProjectIndexer } from "../src/indexer.ts";
import { snapshotId, verifyImpact, WORKFLOWS } from "../scripts/verify-impact.mjs";

const scriptPath = fileURLToPath(new URL("../scripts/verify-impact.mjs", import.meta.url));

const fixtureFiles = {
  "src/a.ts": "export const A = 1;\n",
  "src/u.ts": "export const U = 2;\n",
  "src/barrel.ts": 'export { A } from "./a";\nexport { U } from "./u";\n',
  "test/a.test.ts": 'import { A } from "../src/barrel";\n',
  "test/u.test.ts": 'import { U } from "../src/barrel";\n',
};

async function fixture(t, files = fixtureFiles) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-verify-"));
  const cache = await mkdtemp(path.join(tmpdir(), "orange-verify-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const write = async (file, text) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  };
  for (const [file, text] of Object.entries(files)) await write(file, text);
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=Verify Test", "-c", "user.email=verify@example.test", "commit", "-qm", "base");
  const indexer = new ProjectIndexer(root, { cachePath: path.join(cache, "index.json") });
  const head = git("rev-parse", "HEAD").toString().trim();
  return { root, indexer, git, write, head };
}

function snapshotOf(fixture) {
  return { root: fixture.root, head: fixture.head, files: { "src/a.ts": ["file", "hash-a"], "test/a.test.ts": ["file", "hash-test"] } };
}

function receiptsFor(snapshot, runs) {
  return { snapshot: { id: snapshotId(snapshot), head: snapshot.head }, runs };
}

function passedRun(testFile, extra = {}) {
  return { test: testFile, status: "passed", command: "node --test " + testFile, complete: true, ...extra };
}

async function writeJson(dir, name, value) {
  const file = path.join(dir, name);
  await writeFile(file, JSON.stringify(value, null, 2));
  return file;
}

function runCli(args) {
  return spawnSync(process.execPath, [scriptPath, ...args], { encoding: "utf8" });
}

test("positive: real queryImpact JSON plus bound complete receipts claims all-passed", async t => {
  const fixtureCtx = await fixture(t);
  const impact = await queryImpact(fixtureCtx.indexer, { paths: ["src/a.ts"], explain: true, symbolWave: true });
  assert.equal(impact.truncated, false);
  assert.deepEqual(impact.affectedTests.map(item => item.path), ["test/a.test.ts", "test/u.test.ts"]);
  assert.deepEqual(impact.firstWave, ["test/a.test.ts"]);
  const snapshot = snapshotOf(fixtureCtx);
  const workDir = await mkdtemp(path.join(tmpdir(), "orange-verify-cli-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const sentinel = path.join(workDir, "sentinel.txt");
  const receipts = receiptsFor(snapshot, [
    passedRun("test/a.test.ts", { command: "touch " + sentinel }),
    passedRun("test/u.test.ts"),
  ]);
  const impactFile = await writeJson(workDir, "impact.json", impact);
  const receiptsFile = await writeJson(workDir, "receipts.json", receipts);
  const snapshotFile = await writeJson(workDir, "snapshot.json", snapshot);
  const outFile = path.join(workDir, "report.json");

  const result = runCli(["--impact", impactFile, "--receipts", receiptsFile, "--snapshot", snapshotFile, "--workflow", "run-refactor", "--out", outFile]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, "orange-peel-verify/v1");
  assert.equal(report.verdict, "all-passed");
  assert.equal(report.allPassed, true);
  assert.deepEqual(report.reasons, []);
  assert.equal(report.workflow.name, "run-refactor");
  assert.equal(report.workflow.readOnly, true);
  assert.deepEqual(report.static.requiredTests.map(item => item.path), ["test/a.test.ts", "test/u.test.ts"]);
  assert.deepEqual(report.static.firstWave, ["test/a.test.ts"]);
  assert.equal(report.static.truncated, false);
  assert.equal(report.static.stale, false);
  assert.deepEqual(report.historical.hits, []);
  assert.equal(report.historical.causal, false);
  assert.deepEqual(report.executed.passed, ["test/a.test.ts", "test/u.test.ts"]);
  assert.equal(report.executed.commandsExecuted, 0);
  assert.deepEqual(report.unverified, []);
  assert.equal(report.fallback.active, false);
  assert.equal(report.snapshot.bound, true);
  assert.equal(report.snapshot.expected.id, snapshotId(snapshot));
  assert.equal(report.snapshot.expected.head, fixtureCtx.head);
  assert.deepEqual(report.multiTask.writeConflicts, []);
  assert.deepEqual(report.multiTask.sharedDependencies, []);
  assert.equal(existsSync(sentinel), false, "receipt commands must never be executed");
  assert.match(await readFile(outFile, "utf8"), /"verdict": "all-passed"/);

  const idResult = runCli(["--snapshot-id", snapshotFile]);
  assert.equal(idResult.status, 0);
  assert.equal(idResult.stdout.trim(), snapshotId(snapshot));
});

test("negative: stale impact, stale receipt, or snapshot mismatch never claims all-passed", async t => {
  const fixtureCtx = await fixture(t);
  const impact = await queryImpact(fixtureCtx.indexer, { paths: ["src/a.ts"], symbolWave: true });
  const snapshot = snapshotOf(fixtureCtx);
  const runs = [passedRun("test/a.test.ts"), passedRun("test/u.test.ts")];

  const mismatched = verifyImpact({
    impacts: [impact],
    snapshot,
    receipts: {
      snapshot: { id: snapshotId({ ...snapshot, head: "0".repeat(40) }), head: fixtureCtx.head },
      runs,
    },
  });
  assert.equal(mismatched.verdict, "stale");
  assert.equal(mismatched.allPassed, false);
  assert.ok(mismatched.reasons.includes("snapshot-mismatch"));
  assert.equal(mismatched.snapshot.bound, false);

  const staleImpact = verifyImpact({
    impacts: [{ ...impact, staleFiles: ["src/a.ts"] }],
    snapshot,
    receipts: receiptsFor(snapshot, runs),
  });
  assert.equal(staleImpact.verdict, "stale");
  assert.ok(staleImpact.reasons.includes("stale"));
  assert.deepEqual(staleImpact.static.staleFiles, ["src/a.ts"]);

  const staleReceipt = verifyImpact({
    impacts: [impact],
    snapshot,
    receipts: receiptsFor(snapshot, [passedRun("test/a.test.ts", { stale: true }), passedRun("test/u.test.ts")]),
  });
  assert.equal(staleReceipt.verdict, "stale");
  assert.ok(staleReceipt.reasons.includes("stale"));
});

test("negative: truncated impact or receipt never claims all-passed", async t => {
  const fixtureCtx = await fixture(t);
  const snapshot = snapshotOf(fixtureCtx);
  const limited = await queryImpact(fixtureCtx.indexer, { paths: ["src/a.ts"], limit: 1 });
  assert.equal(limited.truncated, true);
  const report = verifyImpact({
    impacts: [limited],
    snapshot,
    receipts: receiptsFor(snapshot, [passedRun("test/a.test.ts")]),
  });
  assert.notEqual(report.verdict, "all-passed");
  assert.equal(report.verdict, "truncated");
  assert.ok(report.reasons.includes("truncated"));
  assert.equal(report.static.truncated, true);
  assert.deepEqual(report.unverified, []);

  const full = await queryImpact(fixtureCtx.indexer, { paths: ["src/a.ts"] });
  const incomplete = verifyImpact({
    impacts: [full],
    snapshot,
    receipts: receiptsFor(snapshot, [passedRun("test/a.test.ts"), passedRun("test/u.test.ts", { complete: false })]),
  });
  assert.equal(incomplete.verdict, "truncated");
  assert.ok(incomplete.reasons.includes("truncated"));
  assert.equal(incomplete.allPassed, false);
});

test("negative: first-wave pass alone leaves other affected tests unverified", async t => {
  const fixtureCtx = await fixture(t);
  const impact = await queryImpact(fixtureCtx.indexer, { paths: ["src/a.ts"], explain: true, symbolWave: true });
  assert.deepEqual(impact.firstWave, ["test/a.test.ts"]);
  const snapshot = snapshotOf(fixtureCtx);
  const report = verifyImpact({
    impacts: [impact],
    snapshot,
    receipts: receiptsFor(snapshot, [passedRun("test/a.test.ts")]),
  });
  assert.equal(report.verdict, "unverified");
  assert.equal(report.allPassed, false);
  assert.ok(report.reasons.includes("first-wave-only"));
  assert.ok(report.reasons.includes("missing-receipt"));
  assert.deepEqual(report.unverified.map(item => item.path), ["test/u.test.ts"]);
  assert.deepEqual(report.executed.passed, ["test/a.test.ts"]);
});

test("negative: fallback impact requires the full list before claiming all-passed", async t => {
  const fixtureCtx = await fixture(t);
  const impact = await queryImpact(fixtureCtx.indexer, { paths: ["src/a.ts", "src/missing.ts"] });
  assert.equal(impact.inputStatus, "partial");
  assert.deepEqual(impact.missingFiles, ["src/missing.ts"]);
  const snapshot = snapshotOf(fixtureCtx);
  const report = verifyImpact({
    impacts: [impact],
    snapshot,
    receipts: receiptsFor(snapshot, [passedRun("test/a.test.ts"), passedRun("test/u.test.ts")]),
  });
  assert.equal(report.verdict, "fallback");
  assert.equal(report.allPassed, false);
  assert.equal(report.fallback.active, true);
  assert.ok(report.reasons.includes("fallback"));
  assert.ok(report.fallback.reasons.includes("inputStatus:partial"));
  assert.ok(report.fallback.reasons.includes("missing-files"));
});

test("negative: a failed receipt and an unbound snapshot both block all-passed", async t => {
  const fixtureCtx = await fixture(t);
  const impact = await queryImpact(fixtureCtx.indexer, { paths: ["src/a.ts"] });
  const snapshot = snapshotOf(fixtureCtx);

  const failed = verifyImpact({
    impacts: [impact],
    snapshot,
    receipts: receiptsFor(snapshot, [
      passedRun("test/a.test.ts"),
      { test: "test/u.test.ts", status: "failed", exitCode: 1, complete: true },
    ]),
  });
  assert.equal(failed.verdict, "failed");
  assert.ok(failed.reasons.includes("failed"));
  assert.deepEqual(failed.executed.failed, ["test/u.test.ts"]);
  assert.equal(failed.allPassed, false);

  const unbound = verifyImpact({
    impacts: [impact],
    receipts: { runs: [passedRun("test/a.test.ts"), passedRun("test/u.test.ts")] },
  });
  assert.equal(unbound.verdict, "unverified");
  assert.ok(unbound.reasons.includes("snapshot-unbound"));
  assert.equal(unbound.snapshot.bound, false);
  assert.equal(unbound.allPassed, false);
  void snapshot;
});

test("history hits stay separate from current execution; why never claims all-passed", async () => {
  const history = {
    path: "src/a.ts",
    base: "1".repeat(40),
    commitCount: 2,
    truncated: false,
    coChanges: [
      { path: "test/a.test.ts", together: 2, ratio: 1, evidence: [{ commit: "2".repeat(40), subject: "fix" }] },
    ],
    causal: false,
    note: "correlation only",
  };
  const why = verifyImpact({
    impacts: [{ taskId: "why", affectedTests: [] }],
    history,
    workflow: "why",
  });
  assert.equal(why.verdict, "historical-only");
  assert.equal(why.allPassed, false);
  assert.ok(why.reasons.includes("historical-only"));
  assert.deepEqual(why.historical.hits.map(hit => hit.path), ["test/a.test.ts"]);
  assert.equal(why.historical.causal, false);
  assert.deepEqual(why.executed.passed, []);

  const snapshot = { root: "/tmp/why", head: "1".repeat(40), files: { "src/a.ts": ["file", "x"] } };
  const historicalIsNotExecution = verifyImpact({
    impacts: [{ affectedTests: [{ path: "test/x.test.ts", hop: 1 }] }],
    history,
    snapshot,
    receipts: receiptsFor(snapshot, [passedRun("test/a.test.ts")]),
    workflow: "blast-radius",
  });
  assert.equal(historicalIsNotExecution.verdict, "unverified");
  assert.ok(historicalIsNotExecution.reasons.includes("missing-receipt"));
  assert.deepEqual(historicalIsNotExecution.executed.passed, ["test/a.test.ts"]);
  assert.deepEqual(historicalIsNotExecution.unverified.map(item => item.path), ["test/x.test.ts"]);
  assert.deepEqual(historicalIsNotExecution.historical.hits.map(hit => hit.path), ["test/a.test.ts"]);

  for (const name of Object.keys(WORKFLOWS)) {
    const report = verifyImpact({ impacts: [{ affectedTests: [] }], workflow: name });
    assert.equal(report.workflow.name, name);
    assert.equal(report.allPassed, false);
  }
  assert.deepEqual(Object.keys(WORKFLOWS).sort(), ["blast-radius", "interrogate", "plan-precheck", "run-refactor", "why"]);
});

test("multi-task write conflicts and shared dependencies are reported separately", async () => {
  const report = verifyImpact({
    impacts: [
      { taskId: "t1", writes: ["src/a.ts", "src/only1.ts"], dependencies: ["src/barrel.ts"], affectedTests: [{ path: "test/a.test.ts" }] },
      { taskId: "t2", writes: ["src/a.ts"], dependencies: ["src/barrel.ts", "src/other.ts"], affectedTests: [{ path: "test/u.test.ts" }] },
    ],
    workflow: "run-refactor",
  });
  assert.deepEqual(report.multiTask.writeConflicts, [{ path: "src/a.ts", tasks: ["t1", "t2"] }]);
  assert.deepEqual(report.multiTask.sharedDependencies, [{ path: "src/barrel.ts", tasks: ["t1", "t2"] }]);
  assert.ok(!report.multiTask.writeConflicts.some(item => item.path === "src/barrel.ts"));
  assert.ok(!report.multiTask.sharedDependencies.some(item => item.path === "src/a.ts"));
  assert.equal(report.allPassed, false);
});

test("real index_change_scope shape: truncated impacted tests and snapshot token are read", async t => {
  const fixtureCtx = await fixture(t);
  const scope = await queryScope(fixtureCtx.indexer, { path: "src/a.ts", detail: "standard", impactLimit: 1 });
  assert.equal(scope.status, "matched");
  assert.equal(typeof scope.snapshot, "string");
  assert.equal(scope.impact.truncated.impactedTests, true);
  const report = verifyImpact({
    impacts: [scope],
    receipts: {
      snapshot: { id: scope.snapshot },
      runs: scope.impact.impactedTests.map(item => passedRun(item.path)),
    },
  });
  assert.equal(report.verdict, "truncated");
  assert.equal(report.snapshot.expected.id, scope.snapshot);
  assert.ok(report.reasons.includes("truncated"));
  assert.ok(report.static.requiredTests.length >= 1);
  assert.equal(report.static.truncated, true);
});

test("malformed inputs are rejected and the script never executes commands", async () => {
  assert.throws(() => verifyImpact({ impacts: [] }), /At least one impact JSON is required/);
  assert.throws(() => verifyImpact({ impacts: [{}], workflow: "nope" }), /Unknown workflow/);
  assert.throws(
    () => verifyImpact({ impacts: [{}], receipts: { runs: [{ status: "passed" }] } }),
    /must name test or tests/
  );
  const missing = runCli([]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /Provide at least one --impact/);

  const source = await readFile(scriptPath, "utf8");
  assert.doesNotMatch(source, /child_process/);
  assert.doesNotMatch(source, /spawn\(|execFile|execSync|spawnSync|fork\(/);
  assert.doesNotMatch(source, /eval\(/);
});
