import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ARMS,
  CATEGORIES,
  PROTOCOL_BUDGET,
  THRESHOLDS,
  computeTaskSuccess,
  isLeakClean,
  pairedBootstrap,
  scoreAgentE2E,
  validateScoringInput,
} from "../docs/benchmarks/run-agent-e2e.mjs";

const RUNNER = fileURLToPath(new URL("../docs/benchmarks/run-agent-e2e.mjs", import.meta.url));

const TASKS = CATEGORIES.flatMap((category, categoryIndex) =>
  Array.from({ length: 10 }, (_, index) => ({
    taskId: `syn-${categoryIndex}-${String(index + 1).padStart(2, "0")}`,
    category,
  })),
);

function snapshotFor(taskIndex: number) {
  return {
    snapshotId: `snap-${taskIndex}`,
    repo: `synthetic/repo-${taskIndex % 5}`,
    baseCommit: (taskIndex + 1).toString(16).padStart(40, "0"),
    baseTreeSha256: "a".repeat(64),
    depsLockSha256: "b".repeat(64),
    runtime: { node: "22.18.0", python: "3.12.0", java: "21", go: "1.23.0", rust: "1.82.0" },
    promptSha256: "c".repeat(64),
    referencePatchSha256: "d".repeat(64),
    hiddenTestsSha256: "e".repeat(64),
  };
}

function makeRecord(task: { taskId: string; category: string }, taskIndex: number, arm: string, options: any = {}) {
  const hiddenFailed = options.hiddenFailed ?? 0;
  const hiddenMissing = options.hiddenMissing ?? 0;
  const regressions = options.regressions ?? 0;
  const costUsd = options.costUsd ?? 1;
  const status = options.status ?? "completed";
  const leakCheck = options.leakCheck ?? {
    gitFutureRefs: 0,
    hiddenTestFilesPresent: 0,
    referenceBlobsPresent: 0,
    networkDisabled: true,
  };
  const failures = options.failures ?? (hiddenFailed > 0
    ? [{ testId: `hidden-${task.taskId}`, message: "synthetic assertion failure" }]
    : []);
  const snapshot = options.snapshot ?? snapshotFor(taskIndex);
  const record = {
    taskId: task.taskId,
    category: task.category,
    arm,
    blindCode: `blind-${task.taskId}-${arm}`,
    status,
    snapshot,
    budget: options.budget ?? { ...PROTOCOL_BUDGET },
    usage: options.usage ?? {
      wallMs: 1000,
      turns: 5,
      toolCalls: 10,
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadTokens: 0,
      costUsd,
    },
    hiddenTests: options.hiddenTests ?? {
      total: 3,
      required: 2,
      passed: Math.max(0, 3 - hiddenFailed - hiddenMissing),
      failed: hiddenFailed,
      missing: hiddenMissing,
      failures,
      digest: options.digest ?? snapshot.hiddenTestsSha256,
      ranAt: "2026-01-01T00:00:00.000Z",
    },
    visibleTests: options.visibleTests ?? {
      total: 10,
      passed: 10,
      failed: 0,
      regressions,
    },
    leakCheck,
    selfReport: options.selfReport ?? { claimedSuccess: true, mismatch: false },
    elimination: options.elimination ?? { triggered: false, code: "", note: "" },
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:01:00.000Z",
  };
  return record;
}

function makeInput(configure: (record: any, task: any, taskIndex: number, arm: string) => void = () => {}) {
  const records: any[] = [];
  TASKS.forEach((task, taskIndex) => {
    for (const arm of ARMS) {
      const record = makeRecord(task, taskIndex, arm);
      configure(record, task, taskIndex, arm);
      records.push(record);
    }
  });
  return {
    protocolVersion: "1.0.0",
    batchId: "synthetic-batch",
    manifestSha256: "f".repeat(64),
    frozenAt: "2026-01-01T00:00:00.000Z",
    arms: [...ARMS],
    records,
  };
}

function promoteByCostInput() {
  return makeInput((record, _task, _index, arm) => {
    if (arm === "control") record.usage.costUsd = 2;
    if (arm === "full") record.usage.costUsd = 1.5;
  });
}

test("protocol constants match the pre-registered D8 matrix, budget, and thresholds", () => {
  assert.deepEqual(ARMS, ["control", "full", "ablation_tool", "ablation_guidance", "ablation_map", "ablation_skill"]);
  assert.deepEqual(CATEGORIES, ["bug-fix", "feature", "refactor", "test-gap", "api-contract", "cross-module-impact"]);
  assert.deepEqual(PROTOCOL_BUDGET, {
    wallMs: 900000, turns: 20, toolCalls: 80, inputTokens: 200000, outputTokens: 20000, costUsd: 2,
  });
  assert.equal(THRESHOLDS.nonInferiorityMarginPp, 5);
  assert.equal(THRESHOLDS.costSavingPct, 15);
  assert.equal(THRESHOLDS.successGainPp, 5);
  assert.equal(THRESHOLDS.perCategoryMaxRegressionPp, 10);
  assert.equal(THRESHOLDS.bootstrapResamples, 20000);
  assert.equal(THRESHOLDS.bootstrapSeed, 20260101);
});

test("computeTaskSuccess recomputes from machine evidence and never trusts self-report", () => {
  const task = TASKS[0];
  const base = makeRecord(task, 0, "full");
  assert.equal(computeTaskSuccess(base), true);
  assert.equal(isLeakClean(base.leakCheck), true);

  assert.equal(computeTaskSuccess({ ...base, selfReport: { claimedSuccess: false, mismatch: true } }), true);
  assert.equal(computeTaskSuccess(makeRecord(task, 0, "full", { hiddenFailed: 1, selfReport: { claimedSuccess: true, mismatch: false } })), false);
  assert.equal(computeTaskSuccess(makeRecord(task, 0, "full", { hiddenMissing: 1 })), false);
  assert.equal(computeTaskSuccess(makeRecord(task, 0, "full", { regressions: 1 })), false);
  assert.equal(computeTaskSuccess({ ...base, status: "budget_exceeded" }), false);
  assert.equal(computeTaskSuccess({ ...base, status: "agent_error" }), false);
  assert.equal(computeTaskSuccess({ ...base, usage: { ...base.usage, turns: 21 } }), false);
  assert.equal(computeTaskSuccess({ ...base, usage: { ...base.usage, costUsd: 2.01 } }), false);
  assert.equal(computeTaskSuccess({ ...base, hiddenTests: { ...base.hiddenTests, passed: 2 } }), false);
  assert.equal(computeTaskSuccess({ ...base, hiddenTests: { ...base.hiddenTests, required: 0 } }), false);
});

test("computeTaskSuccess rejects a hiddenTests.digest that does not match the frozen snapshot digest", () => {
  const task = TASKS[0];
  const base = makeRecord(task, 0, "full");
  assert.equal(base.hiddenTests.digest, base.snapshot.hiddenTestsSha256);
  assert.equal(computeTaskSuccess(base), true);
  assert.equal(computeTaskSuccess({ ...base, hiddenTests: { ...base.hiddenTests, digest: "bogus" } }), false);
  assert.equal(computeTaskSuccess({ ...base, hiddenTests: { ...base.hiddenTests, digest: "f".repeat(64) } }), false);
  assert.equal(computeTaskSuccess({ ...base, hiddenTests: { ...base.hiddenTests, digest: "e".repeat(63) } }), false);
  assert.equal(computeTaskSuccess({ ...base, hiddenTests: { ...base.hiddenTests, digest: "" } }), false);
  assert.equal(computeTaskSuccess({ ...base, hiddenTests: { ...base.hiddenTests, digest: null } }), false);
  assert.equal(computeTaskSuccess({ ...base, snapshot: null }), false);
});

test("hiddenTests.digest must match the frozen snapshot hash or the whole batch is invalid_retry_required", () => {
  const valid = promoteByCostInput();
  assert.equal(validateScoringInput(valid).ok, true);
  assert.equal(scoreAgentE2E(valid).verdict, "promote");

  const forged = promoteByCostInput();
  const record = forged.records.find(item => item.taskId === TASKS[0].taskId && item.arm === "full");
  record.hiddenTests.digest = "bogus";
  record.selfReport.claimedSuccess = true;
  const validation = validateScoringInput(forged);
  assert.equal(validation.ok, false);
  assert.ok(validation.issues.some(issue => (
    issue.path.endsWith("hiddenTests.digest") && /snapshot\.hiddenTestsSha256|64 lowercase hex/.test(issue.message)
  )));
  const output = scoreAgentE2E(forged);
  assert.equal(output.verdict, "invalid_retry_required");
  assert.ok(output.reasonCodes.includes("schema_invalid"));
  assert.ok(!output.reasonCodes.includes("promote"));
  assert.equal(computeTaskSuccess(record), false);

  const wrongHash = promoteByCostInput();
  const wrongRecord = wrongHash.records.find(item => item.taskId === TASKS[0].taskId && item.arm === "control");
  wrongRecord.hiddenTests.digest = "0".repeat(64);
  assert.equal(scoreAgentE2E(wrongHash).verdict, "invalid_retry_required");
  assert.equal(computeTaskSuccess(wrongRecord), false);
});

test("isLeakClean requires every D6/D10 leak gate simultaneously", () => {
  const clean = { gitFutureRefs: 0, hiddenTestFilesPresent: 0, referenceBlobsPresent: 0, networkDisabled: true };
  assert.equal(isLeakClean(clean), true);
  assert.equal(isLeakClean({ ...clean, gitFutureRefs: 1 }), false);
  assert.equal(isLeakClean({ ...clean, hiddenTestFilesPresent: 1 }), false);
  assert.equal(isLeakClean({ ...clean, referenceBlobsPresent: 1 }), false);
  assert.equal(isLeakClean({ ...clean, networkDisabled: false }), false);
  assert.equal(isLeakClean({ ...clean, networkDisabled: "true" }), false);
  assert.equal(isLeakClean(null), false);
});

test("pairedBootstrap is deterministic and anchors all-positive and all-zero differences", () => {
  const positive = pairedBootstrap([1, 1, 1, 1]);
  assert.equal(positive.lowerPp, 100);
  assert.equal(positive.meanPp, 100);
  assert.equal(pairedBootstrap([0, 0, 0, 0]).lowerPp, 0);
  const mixed = [1, 1, 0, -1, 0];
  const first = pairedBootstrap(mixed);
  const second = pairedBootstrap(mixed);
  assert.deepEqual(first, second);
  assert.ok(first.lowerPp <= first.meanPp);
  assert.ok(first.lowerPp <= first.upperPp);
  assert.equal(first.resamples, 20000);
});

test("scoreAgentE2E promotes a complete synthetic batch on the >=15% cost-saving gate", () => {
  const input = promoteByCostInput();
  const output = scoreAgentE2E(input);
  assert.equal(output.verdict, "promote");
  assert.equal(output.protocolVersion, "1.0.0");
  assert.equal(output.batchId, "synthetic-batch");
  assert.equal(output.paired.n, 60);
  assert.equal(output.paired.costSavingPct, 25);
  assert.equal(output.paired.successGainPp, 0);
  assert.equal(output.paired.nonInferiorityLowerPp, 0);
  assert.equal(output.dataIntegrity.complete, true);
  assert.equal(output.dataIntegrity.missingRecords, 0);
  assert.equal(output.dataIntegrity.missingHiddenTests, 0);
  assert.deepEqual(output.failedTaskIds, []);
  assert.equal(output.perArm.control.successes, 60);
  assert.equal(output.perArm.full.successes, 60);
  assert.equal(output.perArm.control.meanCostUsd, 2);
  assert.equal(output.perArm.full.meanCostUsd, 1.5);
  assert.equal(output.perCategory.length, 6);
  assert.ok(output.perCategory.every((item: any) => item.validPairs === 10 && item.regressionExceeded === false));
  assert.match(output.inputSha256, /^[0-9a-f]{64}$/);
  assert.ok(output.reasonCodes.includes("promote"));
});

test("scoreAgentE2E promotes when cost saving is <15% but success gain is >=5pp with positive lower bound", () => {
  const input = makeInput((record, _task, taskIndex) => {
    if (record.arm === "control" && taskIndex < 10) {
      record.hiddenTests.failed = 1;
      record.hiddenTests.passed = 2;
      record.hiddenTests.failures = [{ testId: `hidden-${record.taskId}`, message: "control failure" }];
      record.selfReport.claimedSuccess = false;
    }
  });
  const output = scoreAgentE2E(input);
  assert.equal(output.verdict, "promote");
  assert.ok(output.paired.costSavingPct < 15);
  assert.ok(output.paired.successGainPp >= 5);
  assert.ok(output.paired.successGainLowerPp > 0);
  assert.ok(output.reasonCodes.includes("promote"));
});

test("scoreAgentE2E returns not_promoted when neither cost nor success gain clears thresholds", () => {
  const output = scoreAgentE2E(makeInput());
  assert.equal(output.verdict, "not_promoted");
  assert.equal(output.paired.costSavingPct, 0);
  assert.equal(output.paired.successGainPp, 0);
  assert.ok(output.reasonCodes.includes("cost_or_gain_threshold_not_met"));
});

test("scoreAgentE2E returns not_promoted when non-inferiority lower bound falls below -5pp", () => {
  const input = makeInput((record, _task, taskIndex, arm) => {
    if (arm === "control") record.usage.costUsd = 2;
    if (arm === "full") {
      record.usage.costUsd = 0.5;
      if (taskIndex < 20) {
        record.hiddenTests.failed = 1;
        record.hiddenTests.passed = 2;
        record.hiddenTests.failures = [{ testId: `hidden-${record.taskId}`, message: "full regression" }];
        record.selfReport.claimedSuccess = false;
      }
    }
  });
  const output = scoreAgentE2E(input);
  assert.equal(output.verdict, "not_promoted");
  assert.ok(output.paired.costSavingPct >= 15);
  assert.ok(output.paired.nonInferiorityLowerPp < -5);
  assert.ok(output.reasonCodes.includes("non_inferiority_failed"));
});

test("scoreAgentE2E blocks promotion when any category regresses by more than 10pp", () => {
  const input = makeInput((record, _task, taskIndex, arm) => {
    if (arm === "control") record.usage.costUsd = 2;
    if (arm === "full") record.usage.costUsd = 1.5;
    if (record.category === "bug-fix" && taskIndex >= 8 && arm === "full") {
      record.hiddenTests.failed = 1;
      record.hiddenTests.passed = 2;
      record.hiddenTests.failures = [{ testId: `hidden-${record.taskId}`, message: "category regression" }];
      record.selfReport.claimedSuccess = false;
    }
    if (record.category === "feature" && taskIndex >= 18 && arm === "control") {
      record.hiddenTests.failed = 1;
      record.hiddenTests.passed = 2;
      record.hiddenTests.failures = [{ testId: `hidden-${record.taskId}`, message: "control category loss" }];
      record.selfReport.claimedSuccess = false;
    }
  });
  const output = scoreAgentE2E(input);
  assert.equal(output.verdict, "not_promoted");
  const bugFix = output.perCategory.find((item: any) => item.category === "bug-fix");
  assert.ok(bugFix.regressionPp > 10);
  assert.equal(bugFix.regressionExceeded, true);
  assert.ok(output.reasonCodes.includes("category_regression"));
});

test("missing planned records are inconclusive and counted, never imputed as pass", () => {
  const input = promoteByCostInput();
  const missingKey = { taskId: TASKS[0].taskId, arm: "full" };
  input.records = input.records.filter(record => !(record.taskId === missingKey.taskId && record.arm === missingKey.arm));
  const output = scoreAgentE2E(input);
  assert.equal(output.verdict, "inconclusive");
  assert.equal(output.dataIntegrity.complete, false);
  assert.equal(output.dataIntegrity.missingRecords, 1);
  assert.ok(output.reasonCodes.includes("records_incomplete"));
  assert.ok(output.reasonCodes.includes("insufficient_samples"));
});

test("a category with fewer than 10 valid pairs is inconclusive even when total records are 360", () => {
  const input = promoteByCostInput();
  for (const record of input.records) {
    if (record.taskId === TASKS[0].taskId) record.category = "feature";
  }
  const output = scoreAgentE2E(input);
  assert.equal(output.verdict, "inconclusive");
  const bugFix = output.perCategory.find((item: any) => item.category === "bug-fix");
  assert.equal(bugFix.validPairs, 9);
  assert.ok(output.reasonCodes.includes("category_underpowered"));
  assert.ok(output.reasonCodes.includes("insufficient_samples"));
});

test("missing hidden test results force task failure and inconclusive batch instead of pass", () => {
  const input = promoteByCostInput();
  const record = input.records.find(item => item.taskId === TASKS[0].taskId && item.arm === "full");
  record.hiddenTests.missing = 1;
  record.hiddenTests.passed = 2;
  record.selfReport.claimedSuccess = true;
  const output = scoreAgentE2E(input);
  assert.equal(output.verdict, "inconclusive");
  assert.ok(output.dataIntegrity.missingHiddenTests >= 1);
  assert.equal(output.dataIntegrity.complete, false);
  assert.ok(output.failedTaskIds.includes(TASKS[0].taskId));
  assert.equal(output.perArm.full.successes, 59);
  assert.ok(output.reasonCodes.includes("missing_hidden_tests"));
});

test("explicit E1 elimination makes the batch invalid_retry_required and keeps the task and code", () => {
  const input = promoteByCostInput();
  const record = input.records.find(item => item.taskId === TASKS[0].taskId && item.arm === "control");
  record.elimination = { triggered: true, code: "E1", note: "base did not fail hidden tests" };
  const output = scoreAgentE2E(input);
  assert.equal(output.verdict, "invalid_retry_required");
  assert.ok(output.eliminations.some((item: any) => item.taskId === TASKS[0].taskId && item.code === "E1"));
  assert.ok(output.reasonCodes.includes("elimination_triggered"));
});

test("each leakCheck violation independently triggers E2 and invalid_retry_required", () => {
  const mutations = [
    { gitFutureRefs: 1 },
    { hiddenTestFilesPresent: 1 },
    { referenceBlobsPresent: 1 },
    { networkDisabled: false },
  ];
  for (const mutation of mutations) {
    const input = promoteByCostInput();
    const record = input.records.find(item => item.taskId === TASKS[0].taskId && item.arm === "full");
    Object.assign(record.leakCheck, mutation);
    const output = scoreAgentE2E(input);
    assert.equal(output.verdict, "invalid_retry_required", JSON.stringify(mutation));
    assert.ok(output.eliminations.some((item: any) => item.code === "E2"), JSON.stringify(mutation));
    assert.ok(output.reasonCodes.includes("leak_detected"), JSON.stringify(mutation));
    assert.ok(output.failedTaskIds.includes(TASKS[0].taskId));
  }
});

test("snapshot or budget drift across arms triggers E4 elimination", () => {
  const snapshotInput = promoteByCostInput();
  const snapshotRecord = snapshotInput.records.find(item => item.taskId === TASKS[0].taskId && item.arm === "full");
  snapshotRecord.snapshot.baseTreeSha256 = "1".repeat(64);
  const snapshotOutput = scoreAgentE2E(snapshotInput);
  assert.equal(snapshotOutput.verdict, "invalid_retry_required");
  assert.ok(snapshotOutput.eliminations.some((item: any) => item.taskId === TASKS[0].taskId && item.code === "E4"));

  const budgetInput = promoteByCostInput();
  const budgetRecord = budgetInput.records.find(item => item.taskId === TASKS[0].taskId && item.arm === "full");
  budgetRecord.budget.costUsd = 3;
  const budgetOutput = scoreAgentE2E(budgetInput);
  assert.equal(budgetOutput.verdict, "invalid_retry_required");
  assert.ok(budgetOutput.eliminations.some((item: any) => item.code === "E4"));
});

test("self-report mismatch and hidden failures are reported with all failed task IDs and failure items", () => {
  const input = promoteByCostInput();
  const taskId = TASKS[0].taskId;
  const record = input.records.find(item => item.taskId === taskId && item.arm === "full");
  record.hiddenTests.failed = 1;
  record.hiddenTests.passed = 2;
  record.hiddenTests.failures = [{ testId: "hidden-regression-1", message: "assertion failed" }];
  record.selfReport.claimedSuccess = true;
  record.selfReport.mismatch = false;
  const output = scoreAgentE2E(input);
  assert.equal(output.perArm.full.successes, 59);
  assert.ok(output.failedTaskIds.includes(taskId));
  assert.ok(output.hiddenTestFailures.some((item: any) => (
    item.taskId === taskId && item.arm === "full" && item.testId === "hidden-regression-1"
  )));
  assert.ok(output.selfReportMismatches.some((item: any) => (
    item.taskId === taskId && item.arm === "full" && item.claimedSuccess === true && item.computedSuccess === false
  )));
  assert.ok(output.perArm.full.selfReportMismatchRate > 0);
  assert.ok(output.reasonCodes.includes("self_report_mismatch"));
});

test("hidden failure count without failure details is treated as missing reporting evidence", () => {
  const input = promoteByCostInput();
  const record = input.records.find(item => item.taskId === TASKS[0].taskId && item.arm === "full");
  record.hiddenTests.failed = 2;
  record.hiddenTests.passed = 1;
  record.hiddenTests.failures = [];
  record.selfReport.claimedSuccess = false;
  const output = scoreAgentE2E(input);
  assert.equal(output.verdict, "inconclusive");
  assert.ok(output.dataIntegrity.missingFailureDetails >= 1);
  assert.ok(output.failedTaskIds.includes(TASKS[0].taskId));
  assert.ok(output.hiddenTestFailures.some((item: any) => item.taskId === TASKS[0].taskId));
});

test("invalid protocolVersion, arms, manifest hash, or duplicate records fail schema validation", () => {
  const badVersion = promoteByCostInput();
  badVersion.protocolVersion = "0.0.0";
  const versionOutput = scoreAgentE2E(badVersion);
  assert.equal(versionOutput.verdict, "invalid_retry_required");
  assert.ok(versionOutput.reasonCodes.includes("schema_invalid"));
  assert.equal(validateScoringInput(badVersion).ok, false);

  const badHash = promoteByCostInput();
  badHash.manifestSha256 = "not-a-hash";
  assert.equal(scoreAgentE2E(badHash).verdict, "invalid_retry_required");

  const badArms = promoteByCostInput();
  badArms.arms = ARMS.slice(0, 5);
  assert.equal(scoreAgentE2E(badArms).verdict, "invalid_retry_required");

  const duplicate = promoteByCostInput();
  duplicate.records.push(structuredClone(duplicate.records[0]));
  const duplicateOutput = scoreAgentE2E(duplicate);
  assert.equal(duplicateOutput.verdict, "invalid_retry_required");
  assert.ok(duplicateOutput.eliminations.some((item: any) => item.code === "E6"));

  const valid = promoteByCostInput();
  const validation = validateScoringInput(valid);
  assert.equal(validation.ok, true);
  assert.deepEqual(validation.issues, []);
});

test("one infra retry record replaces its original while two retries are invalid", () => {
  const input = promoteByCostInput();
  const original = input.records.find(item => item.taskId === TASKS[0].taskId && item.arm === "full");
  const retry = structuredClone(original);
  retry.blindCode = `blind-retry-${original.taskId}`;
  retry.retryOf = `original-${original.taskId}`;
  original.status = "infra_error";
  original.selfReport.claimedSuccess = false;
  input.records.push(retry);
  const output = scoreAgentE2E(input);
  assert.equal(output.verdict, "promote");
  assert.equal(output.dataIntegrity.complete, true);

  const secondRetry = structuredClone(retry);
  secondRetry.blindCode = `blind-retry-2-${original.taskId}`;
  input.records.push(secondRetry);
  const invalid = scoreAgentE2E(input);
  assert.equal(invalid.verdict, "invalid_retry_required");
});

test("CLI reads a ScoringInput file and emits the same ScoringOutput JSON", async (t: test.TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-agent-e2e-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inputPath = path.join(root, "input.json");
  const outputPath = path.join(root, "output.json");
  const input = promoteByCostInput();
  await writeFile(inputPath, JSON.stringify(input, null, 2));
  const expected = scoreAgentE2E(input);
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [RUNNER, inputPath, "--out", outputPath], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("close", code => resolve({ code, stdout, stderr }));
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), expected);
  assert.deepEqual(JSON.parse(await readFile(outputPath, "utf8")), expected);
});

test("CLI rejects missing arguments with exit code 2", async () => {
  const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [RUNNER], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("close", code => resolve({ code, stderr }));
  });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /Usage:/);
});
