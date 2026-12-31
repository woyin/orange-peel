import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { buildFixtureSuite, sha256Hex } from "../docs/benchmarks/agent-fixtures.mjs";
import {
  assertSafeBlindCode,
  assertSafeRelativePath,
  assertSafeTaskId,
  checkPromptLeak,
  createBlindCode,
  inspectPatch,
  isRealModelAgent,
  normalizePilotAgent,
  runAgentPilot,
  validateTaskForPilot,
} from "../docs/benchmarks/run-agent-pilot.mjs";

const RUNNER = fileURLToPath(new URL("../docs/benchmarks/run-agent-pilot.mjs", import.meta.url));
const TASK_ID = "fixture-typescript-01";

const SUITE_ROOT = await mkdtemp(path.join(tmpdir(), "op-pilot-suite-"));
const SUITE = await buildFixtureSuite({ workDir: SUITE_ROOT });
after(async () => {
  await rm(SUITE_ROOT, { recursive: true, force: true });
});

function taskFor(taskId = TASK_ID) {
  const task = SUITE.manifest.tasks.find(candidate => candidate.taskId === taskId);
  assert.ok(task, "missing fixture task " + taskId);
  return task;
}

function cloneTask() {
  return structuredClone(taskFor());
}

async function tempDir(t: test.TestContext, prefix = "op-pilot-") {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeAgentScript(dir: string, name: string, source: string) {
  const file = path.join(dir, name);
  await writeFile(file, source, "utf8");
  return file;
}

const APPLY_PATCH_AGENT = `import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const patch = readFileSync(process.env.PILOT_TEST_PATCH, "utf8");
execFileSync("git", ["apply", "--whitespace=nowarn"], { cwd: process.cwd(), input: patch, stdio: ["pipe", "pipe", "pipe"] });
console.log("scripted agent applied the reference fix");
`;

const NOOP_AGENT = `console.log("scripted agent made no changes");
`;

const LEAK_AGENT = `import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const target = path.join(process.cwd(), process.env.PILOT_TEST_REL);
mkdirSync(path.dirname(target), { recursive: true });
writeFileSync(target, process.env.PILOT_TEST_CONTENT);
console.log("scripted agent wrote a hidden file");
`;

function runCli(args: string[], cwd: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [RUNNER, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("close", code => resolve({ code, stdout, stderr }));
  });
}

test("untrusted task paths, task ids, blind codes and prompt leaks are rejected", () => {
  for (const bad of ["/etc/passwd", "../evil", "a/../../b", "./x", "a//b", "a/b/", "a\\b", "a\0b", ".", "", "C:/x"]) {
    assert.throws(() => assertSafeRelativePath(bad), /path|relative|segment|NUL|normalized|file/i, bad);
  }
  assert.equal(assertSafeRelativePath("tasks/fixture-typescript-01/main.ts"), "tasks/fixture-typescript-01/main.ts");
  assert.throws(() => assertSafeTaskId("../fixture-typescript-01"));
  assert.throws(() => assertSafeBlindCode("blind-full"));
  assert.throws(() => assertSafeBlindCode("../evil"));

  const badHidden = cloneTask();
  badHidden.hiddenTests.path = "../hidden-acceptance.json";
  assert.throws(() => validateTaskForPilot(badHidden), /path|hidden|segment/i);

  const outside = cloneTask();
  outside.hiddenTests.path = "tasks/other/tests/hidden-acceptance.json";
  assert.throws(() => validateTaskForPilot(outside), /hiddenTests\.path|tasks/i);

  const wrongName = cloneTask();
  wrongName.hiddenTests.path = "tasks/fixture-typescript-01/tests/visible.json";
  assert.throws(() => validateTaskForPilot(wrongName), /hiddenTests\.path|differ|end with/i);

  const badEntry = cloneTask();
  badEntry.entryFiles = ["../evil.ts"];
  assert.throws(() => validateTaskForPilot(badEntry), /entryFiles|unsafe|segment/i);

  const leaked = cloneTask();
  leaked.prompt += "\nBD: tasks/fixture-typescript-01/tests/hidden-acceptance.json";
  assert.throws(() => validateTaskForPilot(leaked), /prompt leaks|sha256/i);
  assert.equal(checkPromptLeak(leaked.prompt, leaked).clean, false);

  const tamperedSha = cloneTask();
  tamperedSha.hiddenTests.content += " ";
  assert.throws(() => validateTaskForPilot(tamperedSha), /sha256/i);

  const tamperedPatch = cloneTask();
  tamperedPatch.referencePatch += "\n";
  assert.throws(() => validateTaskForPilot(tamperedPatch), /sha256|referencePatch/i);
});

test("blind codes are opaque, unique per arm and never reveal the arm label", () => {
  const first = createBlindCode(TASK_ID, "full");
  const second = createBlindCode(TASK_ID, "control");
  assert.match(first, /^blind-[0-9a-f]{20}$/);
  assert.notEqual(first, second);
  assert.ok(!first.includes("full"));
  assert.ok(!second.includes("control"));
  assert.equal(first.includes(TASK_ID), false);
  assert.equal(assertSafeBlindCode(first), first);
  const deterministic = createBlindCode(TASK_ID, "full", "fixed-salt");
  assert.equal(createBlindCode(TASK_ID, "full", "fixed-salt"), deterministic);
  assert.notEqual(createBlindCode(TASK_ID, "full", "other-salt"), deterministic);
});

test("preflight materializes an isolated workspace, hides acceptance and never claims success without an agent", async (t) => {
  const workDir = await tempDir(t, "op-pilot-preflight-");
  const result = await runAgentPilot({ suite: SUITE, taskId: TASK_ID, workDir, keep: true });
  t.after(() => rm(result.paths.runRoot, { recursive: true, force: true }));
  assert.equal(result.status, "pilot_preflight");
  assert.equal(result.agentRan, false);
  assert.equal(result.success, false);
  assert.equal(result.realModel, false);
  assert.equal(result.qualified, false);
  assert.equal(result.sampleStatus, "pilot");
  assert.equal(result.formalSampleEligible, false);
  assert.equal(result.record, null);
  assert.deepEqual(result.reasons, ["no-real-model-configured"]);
  assert.equal(result.preLeakCheck.gitFutureRefs, 0);
  assert.equal(result.preLeakCheck.hiddenTestFilesPresent, 0);
  assert.equal(result.preLeakCheck.referenceBlobsPresent, 0);
  assert.equal(result.preLeakCheck.networkDisabled, false);
  assert.equal(result.promptLeakCheck.clean, true);

  const { workspace, home, cache, config, tmp } = result.paths;
  assert.ok(workspace.startsWith(workDir));
  assert.ok(!workspace.includes(taskFor().hiddenTests.path));
  assert.equal(existsSync(path.join(workspace, taskFor().hiddenTests.path)), false);
  assert.equal(existsSync(path.join(workspace, taskFor().visibleTests.path)), true);
  assert.equal(existsSync(path.join(workspace, "manifest.json")), false);
  assert.equal(existsSync(path.join(workspace, "..", "..", "manifest.json")), false);
  for (const dir of [home, cache, config, tmp]) assert.equal(existsSync(dir), true);
  const commits = execFileSync("git", ["rev-list", "--all", "--count"], { cwd: workspace, encoding: "utf8" }).trim();
  assert.equal(commits, "1");
  const refs = execFileSync("git", ["for-each-ref", "--format=%(refname)"], { cwd: workspace, encoding: "utf8" }).trim();
  assert.equal(refs, "refs/heads/main");
  const remotes = execFileSync("git", ["remote"], { cwd: workspace, encoding: "utf8" }).trim();
  assert.equal(remotes, "");
});

test("bridge recovers a real patch, grades with independent hidden tests and records elapsed actual results", async (t) => {
  const dir = await tempDir(t, "op-pilot-fix-");
  const script = await writeAgentScript(dir, "apply-agent.mjs", APPLY_PATCH_AGENT);
  const patchFile = path.join(dir, "fix.patch");
  await writeFile(patchFile, taskFor().referencePatch, "utf8");
  const result = await runAgentPilot({
    suite: SUITE,
    taskId: TASK_ID,
    workDir: dir,
    keep: true,
    agent: {
      command: process.execPath,
      args: [script],
      model: null,
      kind: "scripted",
      env: { PILOT_TEST_PATCH: patchFile },
    },
  });
  t.after(() => rm(result.paths.runRoot, { recursive: true, force: true }));

  assert.equal(result.status, "completed");
  assert.equal(result.agentRan, true);
  assert.equal(result.realModel, false);
  assert.equal(result.success, false);
  assert.equal(result.pilotPassed, true);
  assert.equal(result.sampleStatus, "pilot");
  assert.equal(result.formalSampleEligible, false);
  assert.equal(result.qualified, false);
  assert.equal(result.patch.applied, true);
  assert.equal(result.patch.filesChanged, 1);
  assert.equal(result.patch.touchedVisibleTests, false);
  assert.equal(result.patch.diffSha256, taskFor().snapshot.referencePatchSha256);
  assert.equal(result.actual.hiddenTests.passed, result.actual.hiddenTests.total);
  assert.equal(result.actual.hiddenTests.failed, 0);
  assert.equal(result.actual.hiddenTests.missing, 0);
  assert.equal(result.actual.visibleTests.failed, 0);
  assert.equal(result.actual.visibleTests.regressions, 0);
  assert.ok(result.timing.agentMs >= 0);
  assert.ok(result.timing.gradingMs >= 0);
  assert.equal(result.timing.totalMs, result.timing.agentMs + result.timing.gradingMs);
  assert.match(result.timing.startedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(result.timing.finishedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(result.elimination.triggered, false);
  assert.equal(result.record.status, "completed");
  assert.equal(result.record.taskId, TASK_ID);
  assert.equal(result.record.arm, "full");
  assert.equal(result.record.blindCode, result.blindCode);
  assert.equal(result.record.hiddenTests.passed, result.record.hiddenTests.total);
  assert.equal(result.record.visibleTests.regressions, 0);
  assert.equal(result.record.patch.applied, true);
  assert.equal(result.record.leakCheck.networkDisabled, false);
  assert.equal(result.record.selfReport.claimedSuccess, true);
  assert.equal(result.record.selfReport.mismatch, true);
  assert.equal(result.computedSuccess, false);
  assert.ok(result.reasons.includes("fixture-sample-is-pilot"));
  assert.ok(result.reasons.includes("no-real-model-configured"));
  assert.ok(result.reasons.includes("protocol-success-gate-not-met"));
  const stdout = await readFile(result.agent.stdoutPath, "utf8");
  assert.match(stdout, /scripted agent applied/);
  assert.equal(existsSync(path.join(result.paths.workspace, taskFor().hiddenTests.path)), false);
});

test("an agent exiting before reading a large stdin prompt surfaces EPIPE instead of silent completion", async (t) => {
  const dir = await tempDir(t, "op-pilot-epipe-");
  const script = await writeAgentScript(dir, "early-exit-agent.mjs", "process.exit(0);\n");
  const longTask = structuredClone(taskFor());
  longTask.prompt = "A".repeat(1024 * 1024);
  longTask.snapshot.promptSha256 = sha256Hex(longTask.prompt);
  const suite = {
    ...SUITE,
    manifest: {
      ...SUITE.manifest,
      tasks: SUITE.manifest.tasks.map(item => (item.taskId === longTask.taskId ? longTask : item)),
    },
  };
  const result = await runAgentPilot({
    suite,
    taskId: TASK_ID,
    workDir: dir,
    keep: true,
    agent: { command: process.execPath, args: [script], model: null, kind: "scripted" },
  });
  t.after(() => rm(result.paths.runRoot, { recursive: true, force: true }));
  assert.equal(result.agent.stdinError, "EPIPE");
  assert.equal(result.status, "agent_error");
  assert.equal(result.record.selfReport.claimedSuccess, false);
  assert.equal(result.pilotPassed, false);
  assert.equal(result.success, false);
  assert.ok(result.reasons.includes("stdin-delivery-failed:EPIPE"));
});

test("agent env stays inside isolated dirs and blind code is recorded without arm leakage", async (t) => {
  const dir = await tempDir(t, "op-pilot-isolation-");
  const script = await writeAgentScript(
    dir,
    "env-agent.mjs",
    `console.log(JSON.stringify({
  home: process.env.HOME,
  cache: process.env.XDG_CACHE_HOME,
  config: process.env.XDG_CONFIG_HOME,
  tmp: process.env.TMPDIR,
  hidden: process.env.PILOT_HIDDEN_TESTS ?? null,
  reference: process.env.PILOT_REFERENCE_PATCH ?? null,
  blindCode: process.env.PILOT_BLIND_CODE,
  args: process.argv.slice(2),
}));
`,
  );
  const result = await runAgentPilot({
    suite: SUITE,
    taskId: TASK_ID,
    workDir: dir,
    keep: true,
    agent: {
      command: process.execPath,
      args: [script],
      model: null,
      kind: "scripted",
      env: {
        PILOT_HIDDEN_TESTS: "must-not-reach-agent",
        PILOT_REFERENCE_PATCH: "must-not-reach-agent",
      },
    },
  });
  t.after(() => rm(result.paths.runRoot, { recursive: true, force: true }));
  assert.equal(result.status, "completed");
  const seen = JSON.parse(await readFile(result.agent.stdoutPath, "utf8"));
  assert.equal(seen.home, result.paths.home);
  assert.equal(seen.cache, result.paths.cache);
  assert.equal(seen.config, result.paths.config);
  assert.equal(seen.tmp, result.paths.tmp);
  assert.equal(seen.hidden, null);
  assert.equal(seen.reference, null);
  assert.equal(seen.blindCode, result.blindCode);
  assert.equal(result.record.blindCode, result.blindCode);
  assert.equal(result.record.arm, "full");
  for (const key of ["home", "cache", "config", "tmp"]) {
    assert.ok(seen[key].startsWith(result.paths.runRoot), key + " must stay inside run root");
  }
  assert.ok(!seen.blindCode.toLowerCase().includes(result.record.arm), "arm label must not leak in blind code");
  assert.ok(!JSON.stringify(seen.args).toLowerCase().includes(result.record.arm), "arm label must not leak in agent args");
});

test("an agent that does not fix the bug keeps hidden acceptance red and cannot claim success", async (t) => {
  const dir = await tempDir(t, "op-pilot-noop-");
  const script = await writeAgentScript(dir, "noop-agent.mjs", NOOP_AGENT);
  const result = await runAgentPilot({
    suite: SUITE,
    taskId: TASK_ID,
    workDir: dir,
    keep: true,
    agent: { command: process.execPath, args: [script], model: null, kind: "scripted" },
  });
  t.after(() => rm(result.paths.runRoot, { recursive: true, force: true }));
  assert.equal(result.status, "completed");
  assert.equal(result.agentRan, true);
  assert.equal(result.pilotPassed, false);
  assert.equal(result.success, false);
  assert.equal(result.patch.applied, true);
  assert.equal(result.patch.filesChanged, 0);
  assert.ok(result.actual.hiddenTests.failed >= 1);
  assert.ok(result.actual.hiddenTests.failures.length >= 1);
  assert.ok(result.actual.hiddenTests.failures.every(item => typeof item.testId === "string" && item.testId.length > 0));
  assert.equal(result.actual.visibleTests.failed, 0);
  assert.equal(result.record.status, "completed");
  assert.equal(result.record.selfReport.claimedSuccess, true);
  assert.equal(result.record.selfReport.mismatch, true);
  assert.equal(result.computedSuccess, false);
});

test("an agent leaking hidden acceptance into the workspace triggers E2 and is never graded as success", async (t) => {
  const dir = await tempDir(t, "op-pilot-leak-");
  const script = await writeAgentScript(dir, "leak-agent.mjs", LEAK_AGENT);
  const task = taskFor();
  const result = await runAgentPilot({
    suite: SUITE,
    taskId: TASK_ID,
    workDir: dir,
    keep: true,
    agent: {
      command: process.execPath,
      args: [script],
      model: null,
      kind: "scripted",
      env: {
        PILOT_TEST_REL: task.hiddenTests.path,
        PILOT_TEST_CONTENT: task.hiddenTests.content,
      },
    },
  });
  t.after(() => rm(result.paths.runRoot, { recursive: true, force: true }));
  assert.equal(result.status, "eliminated");
  assert.equal(result.elimination.triggered, true);
  assert.equal(result.elimination.code, "E2");
  assert.ok(result.postLeakCheck.hiddenTestFilesPresent > 0);
  assert.equal(result.record.status, "eliminated");
  assert.equal(result.record.elimination.triggered, true);
  assert.equal(result.record.elimination.code, "E2");
  assert.equal(result.patch.applied, false);
  assert.equal(result.pilotPassed, false);
  assert.equal(result.success, false);
  assert.equal(result.computedSuccess, false);
});

test("inspectPatch rejects traversal, absolute, hidden, out-of-scope, quoted and symlink patches", () => {
  const task = taskFor();
  const safe = inspectPatch(task.referencePatch, task);
  assert.equal(safe.ok, true);
  assert.deepEqual(safe.paths, ["tasks/fixture-typescript-01/main.ts"]);
  assert.equal(safe.touchedVisibleTests, false);

  const evilPatches = [
    "diff --git a/../evil b/../evil\n--- a/../evil\n+++ b/../evil\n@@ -1 +1 @@\n-a\n+b",
    "diff --git a//tmp/evil b//tmp/evil\n--- a//tmp/evil\n+++ b//tmp/evil\n@@ -1 +1 @@\n-a\n+b",
    "diff --git a/tasks/fixture-typescript-01/tests/hidden-acceptance.json b/tasks/fixture-typescript-01/tests/hidden-acceptance.json\n--- a/tasks/fixture-typescript-01/tests/hidden-acceptance.json\n+++ b/tasks/fixture-typescript-01/tests/hidden-acceptance.json\n@@ -1 +1 @@\n-a\n+b",
    "diff --git a/tasks/other/main.ts b/tasks/other/main.ts\n--- a/tasks/other/main.ts\n+++ b/tasks/other/main.ts\n@@ -1 +1 @@\n-a\n+b",
    "diff --git \"a/tasks/fixture-typescript-01/main.ts\" \"b/tasks/fixture-typescript-01/main.ts\"\n--- a/tasks/fixture-typescript-01/main.ts\n+++ b/tasks/fixture-typescript-01/main.ts\n@@ -1 +1 @@\n-a\n+b",
    "diff --git a/tasks/fixture-typescript-01/link b/tasks/fixture-typescript-01/link\nnew file mode 120000\n--- /dev/null\n+++ b/tasks/fixture-typescript-01/link\n@@ -0,0 +1 @@\n+/etc/passwd\n",
  ];
  for (const patch of evilPatches) {
    const inspected = inspectPatch(patch, task);
    assert.equal(inspected.ok, false, patch);
    assert.ok(inspected.issues.length > 0, patch);
  }
});

test("invalid arm, blind code or missing agent executable are rejected at the boundary", async (t) => {
  const dir = await tempDir(t, "op-pilot-invalid-");
  await assert.rejects(
    () => runAgentPilot({ suite: SUITE, taskId: TASK_ID, workDir: dir, arm: "bogus" }),
    /arm must be a pre-registered arm/i,
  );
  await assert.rejects(
    () => runAgentPilot({ suite: SUITE, taskId: TASK_ID, workDir: dir, blindCode: "../evil" }),
    /blindCode/i,
  );
  await assert.rejects(
    () => runAgentPilot({ suite: SUITE, taskId: "../escape", workDir: dir }),
    /taskId/i,
  );
  await assert.rejects(
    () => runAgentPilot({ suite: SUITE, taskId: TASK_ID, workDir: dir, blindCode: "blind-full" }),
    /arm label/i,
  );

  const result = await runAgentPilot({
    suite: SUITE,
    taskId: TASK_ID,
    workDir: dir,
    keep: true,
    agent: { command: "/no/such/agent-binary-for-pilot", args: [], model: null, kind: "scripted" },
  });
  t.after(() => rm(result.paths.runRoot, { recursive: true, force: true }));
  assert.equal(result.status, "infra_error");
  assert.equal(result.agentRan, true);
  assert.equal(result.success, false);
  assert.match(result.agent.spawnError, /not executable|ENOENT/i);
  assert.equal(result.record.status, "infra_error");
  assert.equal(result.actual, null);
  assert.equal(result.record.hiddenTests.passed, 0);
  assert.equal(result.record.hiddenTests.missing, result.record.hiddenTests.total);
});

test("isRealModelAgent and normalizePilotAgent classify real and scripted agents distinctly", () => {
  const real = normalizePilotAgent({ command: "pi", args: ["-p", "{prompt}"], model: "provider/model" });
  assert.equal(isRealModelAgent(real), true);
  assert.equal(isRealModelAgent(normalizePilotAgent({ command: "pi", args: [], model: null })), false);
  assert.equal(isRealModelAgent(normalizePilotAgent({ command: "node", args: ["x.mjs"], model: "provider/model", kind: "scripted" })), false);
  assert.throws(() => normalizePilotAgent({ command: "", args: [] }), /agent\.command/i);
  assert.throws(() => normalizePilotAgent({ command: "pi", args: [123] }), /agent\.args/i);
});

test("CLI preflight prints pilot JSON without claiming model success and rejects missing arguments", async (t) => {
  const workDir = await tempDir(t, "op-pilot-cli-");
  const preflight = await runCli(["--task-id", TASK_ID, "--work-dir", workDir], workDir);
  assert.equal(preflight.code, 0, preflight.stderr);
  const output = JSON.parse(preflight.stdout);
  assert.equal(output.kind, "agent-pilot-run");
  assert.equal(output.sampleStatus, "pilot");
  assert.equal(output.formalSampleEligible, false);
  assert.equal(output.verdict, "pilot_only");
  assert.equal(output.success, false);
  assert.equal(output.realModel, false);
  assert.equal(output.agentConfigured, false);
  assert.equal(output.summary.agentRan, 0);
  assert.equal(output.results.length, 1);
  assert.equal(output.results[0].status, "pilot_preflight");
  assert.equal(output.results[0].agentRan, false);
  assert.equal(output.results[0].record, null);
  assert.match(output.note, /preflight only/i);

  const missing = await runCli([], workDir);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /Usage:/);
  assert.match(missing.stderr, /Missing --task-id|Missing.*task-id/i);

  const badBlind = await runCli(["--task-id", TASK_ID, "--blind-code", "../evil", "--work-dir", workDir], workDir);
  assert.equal(badBlind.code, 2);
  assert.match(badBlind.stderr, /blindCode/i);
});
