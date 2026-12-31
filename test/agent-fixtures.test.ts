
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CATEGORY_IDS,
  PROTOCOL_VERSION,
  buildFixtureSuite,
  computeManifestSha256,
  createTaskDefinitions,
  evaluateTaskState,
  runCommand,
  sha256Hex,
  verifyFixtureSuite,
} from "../docs/benchmarks/agent-fixtures.mjs";

const LANGUAGES = ["TypeScript", "JavaScript", "Python", "Java", "Go", "Rust"];

test("fixture task bank has 60 unseen-shaped tasks: six categories x10, six languages, multi-repo cap, independent vectors", async () => {
  const defs = await createTaskDefinitions();
  assert.equal(defs.length, 60);
  assert.deepEqual([...new Set(defs.map(d => d.taskId))].length, 60);
  for (const category of CATEGORY_IDS) {
    assert.equal(defs.filter(d => d.category === category).length, 10, category);
  }
  for (const language of LANGUAGES) {
    assert.equal(defs.filter(d => d.language === language).length, 10, language);
  }
  const repos = new Map();
  for (const def of defs) {
    repos.set(def.repo, (repos.get(def.repo) ?? 0) + 1);
        assert.ok(def.prompt.length > 40, def.taskId);
    assert.doesNotMatch(def.prompt, /\b[0-9a-f]{40}\b/i, def.taskId);
    assert.doesNotMatch(def.prompt, /#[0-9]{2,}/, def.taskId);
    assert.doesNotMatch(def.prompt, /(diff --git|hidden-acceptance|referencePatch|reference patch)/i, def.taskId);
    assert.ok(def.hiddenCases.length >= 1, def.taskId);
    assert.ok(def.visibleCases.length >= 1, def.taskId);
    const hiddenShape = new Set(def.hiddenCases.map(c => JSON.stringify(c)));
    assert.ok(def.hiddenCases.some(c => !def.visibleCases.some(v => JSON.stringify(v) === JSON.stringify(c))), `${def.taskId} hidden cases duplicate visible cases`);
    for (const c of def.visibleCases) {
      assert.equal(evaluateTaskState(def, "buggy", c.args), c.expect, `${def.taskId} visible base ${JSON.stringify(c.args)}`);
      assert.equal(evaluateTaskState(def, "fixed", c.args), c.expect, `${def.taskId} visible fixed ${JSON.stringify(c.args)}`);
    }
    let red = 0;
    for (const c of def.hiddenCases) {
      assert.equal(evaluateTaskState(def, "fixed", c.args), c.expect, `${def.taskId} hidden fixed ${JSON.stringify(c.args)}`);
      if (evaluateTaskState(def, "buggy", c.args) !== c.expect) red++;
    }
    assert.ok(red >= 1, `${def.taskId} has no red hidden case`);
    assert.ok(hiddenShape.size === def.hiddenCases.length, def.taskId + " duplicate hidden cases");
  }
  assert.equal(repos.size, 6);
  assert.ok(Math.max(...repos.values()) <= 12);
});

test("runCommand captures early-exit stdin EPIPE instead of crashing or reporting success", async () => {
  const earlyExit = await runCommand(process.execPath, ["-e", "process.exit(0)"], { input: "x".repeat(1024 * 1024) });
  assert.equal(earlyExit.ok, false);
  assert.equal(earlyExit.stdinError, "EPIPE");
  assert.match(String(earlyExit.error ?? ""), /stdin EPIPE/);
  const noInput = await runCommand(process.execPath, ["-e", "process.exit(0)"]);
  assert.equal(noInput.ok, true);
  assert.equal(noInput.stdinError, null);
});

test("freeze manifest pins snapshots, patches and hidden tests with deterministic hashes and explicit pilot status", async () => {
  const rootA = await mkdtemp(path.join(tmpdir(), "op-fixtures-a-"));
  const rootB = await mkdtemp(path.join(tmpdir(), "op-fixtures-b-"));
  try {
    const suite = await buildFixtureSuite({ workDir: rootA });
    const second = await buildFixtureSuite({ workDir: rootB });
    const { manifest } = suite;
    assert.equal(manifest.protocolVersion, PROTOCOL_VERSION);
    assert.equal(manifest.sampleStatus, "pilot");
    assert.equal(manifest.formalSampleEligible, false);
    assert.ok(manifest.pilotReasons.length >= 2);
    assert.equal(manifest.tasks.length, 60);
    assert.equal(new Set(manifest.tasks.map(t => t.snapshot.baseCommit)).size, 60);
    for (const task of manifest.tasks) {
      const s = task.snapshot;
      assert.match(s.baseCommit, /^[0-9a-f]{40}$/);
      for (const key of ["snapshotId", "repo", "baseTreeSha256", "depsLockSha256", "promptSha256", "referencePatchSha256", "hiddenTestsSha256"]) {
        assert.equal(typeof s[key], "string", task.taskId + " " + key);
      }
      for (const key of ["baseTreeSha256", "depsLockSha256", "promptSha256", "referencePatchSha256", "hiddenTestsSha256"]) {
        assert.match(s[key], /^[0-9a-f]{64}$/, task.taskId + " " + key);
      }
      assert.equal(typeof s.runtime, "object");
      assert.ok(s.runtime.tool && typeof s.runtime.available === "boolean", task.taskId + " runtime");
      assert.equal(s.promptSha256, sha256Hex(task.prompt));
      assert.equal(s.referencePatchSha256, sha256Hex(task.referencePatch));
      assert.equal(s.hiddenTestsSha256, task.hiddenTests.sha256);
      assert.match(task.referencePatch, /diff --git a\/tasks\//, task.taskId);
      assert.ok(!task.hiddenTests.path.includes(".."));
      assert.ok(task.hiddenTests.path.endsWith("tests/hidden-acceptance.json"), task.taskId);
    }
    assert.equal(manifest.manifestSha256, computeManifestSha256(manifest));
    assert.equal(manifest.manifestSha256, second.manifest.manifestSha256);
  } finally {
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});

test("real toolchains: base hidden acceptance fails and reference patch passes visible+hidden twice for every available language", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "op-fixtures-run-"));
  try {
    const suite = await buildFixtureSuite({ workDir: root });
    const report = await verifyFixtureSuite(suite, { repeatReference: 2, concurrency: 4 });
    const available = new Set(report.availableLanguages);
    for (const language of LANGUAGES) {
      const rows = report.tasks.filter(t => t.language === language);
      if (!available.has(language)) {
        assert.ok(rows.every(r => r.status === "unverified"), language + " must stay unverified without runtime");
        continue;
      }
      assert.ok(rows.length > 0, language + " has no rows");
      for (const row of rows) {
        assert.equal(row.status, "verified", row.taskId + ": " + row.failures.join("; "));
        assert.ok(row.baseline.hidden.failed >= 1, row.taskId + " baseline hidden not red");
        assert.equal(row.baseline.visible.failed, 0, row.taskId + " baseline visible broken");
        assert.equal(row.reference.visible.failed, 0, row.taskId + " reference visible broken");
        assert.equal(row.reference.hidden.passed, row.reference.hidden.total, row.taskId + " reference hidden broken");
        assert.equal(row.reference.hiddenRuns.length, 2);
        assert.ok(row.reference.consistent, row.taskId + " reference hidden runs inconsistent");
        assert.deepEqual(row.leakCheck.gitFutureRefs, 0);
        assert.deepEqual(row.leakCheck.hiddenTestFilesPresent, 0);
        assert.deepEqual(row.leakCheck.referenceBlobsPresent, 0);
      }
    }
    assert.equal(report.sampleStatus, "pilot");
    assert.equal(report.formalSampleEligible, false);
    assert.equal(report.complete, available.size === LANGUAGES.length && report.tasks.length === 60 && report.failed === 0 && report.unverified === 0);
    const partial = await verifyFixtureSuite(suite, { taskIds: [suite.manifest.tasks[0].taskId], repeatReference: 2, concurrency: 1 });
    assert.equal(partial.complete, false);
    assert.equal(partial.tasks.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
