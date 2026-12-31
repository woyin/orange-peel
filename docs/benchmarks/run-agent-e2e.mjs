import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const PROTOCOL_VERSION = "1.0.0";
export const ARMS = Object.freeze([
  "control",
  "full",
  "ablation_tool",
  "ablation_guidance",
  "ablation_map",
  "ablation_skill",
]);
export const CATEGORIES = Object.freeze([
  "bug-fix",
  "feature",
  "refactor",
  "test-gap",
  "api-contract",
  "cross-module-impact",
]);
export const PROTOCOL_BUDGET = Object.freeze({
  wallMs: 900000,
  turns: 20,
  toolCalls: 80,
  inputTokens: 200000,
  outputTokens: 20000,
  costUsd: 2,
});
export const THRESHOLDS = Object.freeze({
  nonInferiorityMarginPp: 5,
  costSavingPct: 15,
  successGainPp: 5,
  perCategoryMaxRegressionPp: 10,
  bootstrapResamples: 20000,
  bootstrapSeed: 20260101,
});

const STATUSES = new Set(["completed", "budget_exceeded", "agent_error", "infra_error", "eliminated"]);
const ELIMINATION_CODES = new Set(["E1", "E2", "E3", "E4", "E5", "E6"]);
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const REQUIRED_RECORD_FIELDS = [
  "taskId", "category", "arm", "blindCode", "status", "snapshot", "budget", "usage",
  "hiddenTests", "visibleTests", "leakCheck", "selfReport", "elimination", "startedAt", "finishedAt",
];
const SNAPSHOT_FIELDS = [
  "snapshotId", "repo", "baseCommit", "baseTreeSha256", "depsLockSha256", "runtime",
  "promptSha256", "referencePatchSha256", "hiddenTestsSha256",
];
const BUDGET_FIELDS = ["wallMs", "turns", "toolCalls", "inputTokens", "outputTokens", "costUsd"];
const USAGE_FIELDS = ["wallMs", "turns", "toolCalls", "inputTokens", "outputTokens", "cacheReadTokens", "costUsd"];
const HIDDEN_FIELDS = ["total", "required", "passed", "failed", "missing", "failures", "digest", "ranAt"];
const VISIBLE_FIELDS = ["total", "passed", "failed", "regressions"];
const LEAK_FIELDS = ["gitFutureRefs", "hiddenTestFilesPresent", "referenceBlobsPresent", "networkDisabled"];

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isNonEmptyString = value => typeof value === "string" && value.length > 0;
const isInt = value => Number.isInteger(value);
const isNonNegativeInt = value => Number.isInteger(value) && value >= 0;
const isFiniteNumber = value => typeof value === "number" && Number.isFinite(value);
const isNonNegativeNumber = value => isFiniteNumber(value) && value >= 0;
const isIsoDate = value => typeof value === "string" && !Number.isNaN(Date.parse(value));

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (isObject(value)) {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = sortValue(value[key]);
    return sorted;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(sortValue(value));
}

function deepEqual(left, right) {
  return stableStringify(left) === stableStringify(right);
}

function hashInput(input) {
  const serialized = stableStringify(input);
  return createHash("sha256").update(serialized ?? "null").digest("hex");
}

export function isLeakClean(leakCheck) {
  return isObject(leakCheck)
    && leakCheck.gitFutureRefs === 0
    && leakCheck.hiddenTestFilesPresent === 0
    && leakCheck.referenceBlobsPresent === 0
    && leakCheck.networkDisabled === true;
}

function leakViolations(leakCheck) {
  if (!isObject(leakCheck)) return null;
  const numeric = ["gitFutureRefs", "hiddenTestFilesPresent", "referenceBlobsPresent"];
  if (!numeric.every(key => isNonNegativeInt(leakCheck[key])) || typeof leakCheck.networkDisabled !== "boolean") {
    return null;
  }
  const violations = [];
  if (leakCheck.gitFutureRefs !== 0) violations.push("gitFutureRefs=" + leakCheck.gitFutureRefs);
  if (leakCheck.hiddenTestFilesPresent !== 0) violations.push("hiddenTestFilesPresent=" + leakCheck.hiddenTestFilesPresent);
  if (leakCheck.referenceBlobsPresent !== 0) violations.push("referenceBlobsPresent=" + leakCheck.referenceBlobsPresent);
  if (leakCheck.networkDisabled !== true) violations.push("networkDisabled=" + leakCheck.networkDisabled);
  return violations;
}

function budgetExceeded(budget, usage) {
  if (!isObject(budget) || !isObject(usage)) return false;
  return BUDGET_FIELDS.some(key => (
    isFiniteNumber(budget[key]) && isFiniteNumber(usage[key]) && usage[key] > budget[key]
  ));
}

export function computeTaskSuccess(record) {
  if (!isObject(record) || record.status !== "completed") return false;
  if (!isLeakClean(record.leakCheck)) return false;

  const hidden = record.hiddenTests;
  const visible = record.visibleTests;
  const budget = record.budget;
  const usage = record.usage;
  const snapshot = record.snapshot;
  if (![hidden, visible, budget, usage, snapshot].every(isObject)) return false;

  if (!["total", "required", "passed", "failed", "missing"].every(key => isNonNegativeInt(hidden[key]))) return false;
  if (!VISIBLE_FIELDS.every(key => isNonNegativeInt(visible[key]))) return false;
  if (!BUDGET_FIELDS.every(key => isNonNegativeNumber(budget[key]))) return false;
  if (!USAGE_FIELDS.every(key => isNonNegativeNumber(usage[key]))) return false;

  if (typeof hidden.digest !== "string" || !HEX64.test(hidden.digest)) return false;
  if (typeof snapshot.hiddenTestsSha256 !== "string" || hidden.digest !== snapshot.hiddenTestsSha256) return false;
  if (hidden.total < 1 || hidden.required < 1) return false;
  if (hidden.failed !== 0 || hidden.missing !== 0) return false;
  if (hidden.passed < hidden.total || hidden.passed < hidden.required) return false;
  if (hidden.passed + hidden.failed + hidden.missing < hidden.total) return false;
  if (visible.regressions !== 0) return false;
  if (budgetExceeded(budget, usage)) return false;
  return true;
}

function hiddenGaps(record) {
  const hidden = record?.hiddenTests;
  if (!isObject(hidden)) return { missing: 1, failureDetails: 0 };
  let missing = 0;
  let failureDetails = 0;
  const counters = ["total", "required", "passed", "failed", "missing"];
  if (!counters.every(key => isNonNegativeInt(hidden[key]))) {
    missing += 1;
  } else {
    missing += hidden.missing;
    const accounted = hidden.passed + hidden.failed + hidden.missing;
    if (accounted < hidden.total) missing += hidden.total - accounted;
    if (hidden.required < 1 || hidden.total < 1) missing += 1;
  }
  if (isNonNegativeInt(hidden.failed) && hidden.failed > 0) {
    const failures = Array.isArray(hidden.failures) ? hidden.failures : [];
    const reported = failures.filter(item => isObject(item) && typeof item.testId === "string").length;
    if (reported < hidden.failed) failureDetails += hidden.failed - reported;
  }
  return { missing, failureDetails };
}

function addIssue(issues, issuePath, message, severity) {
  issues.push({ path: issuePath, message, severity });
}

function requireField(issues, object, key, basePath, severity = "missing") {
  if (Object.hasOwn(object, key)) return true;
  addIssue(issues, basePath + "." + key, "missing required field", severity);
  return false;
}

function validateRecord(record, index) {
  const issues = [];
  const prefix = "records[" + index + "]";
  if (!isObject(record)) {
    addIssue(issues, prefix, "record must be an object", "error");
    return issues;
  }
  for (const key of REQUIRED_RECORD_FIELDS) requireField(issues, record, key, prefix);
  const error = (relative, message) => addIssue(issues, prefix + "." + relative, message, "error");

  if (Object.hasOwn(record, "taskId") && !isNonEmptyString(record.taskId)) error("taskId", "must be a non-empty string");
  if (Object.hasOwn(record, "category") && !CATEGORIES.includes(record.category)) error("category", "not a pre-registered category");
  if (Object.hasOwn(record, "arm") && !ARMS.includes(record.arm)) error("arm", "not a pre-registered arm");
  if (Object.hasOwn(record, "blindCode") && !isNonEmptyString(record.blindCode)) error("blindCode", "must be a non-empty string");
  if (Object.hasOwn(record, "status") && !STATUSES.has(record.status)) error("status", "not a pre-registered status");
  if (Object.hasOwn(record, "startedAt") && !isIsoDate(record.startedAt)) error("startedAt", "must be an ISO date-time");
  if (Object.hasOwn(record, "finishedAt") && !isIsoDate(record.finishedAt)) error("finishedAt", "must be an ISO date-time");

  if (Object.hasOwn(record, "snapshot")) {
    const snapshot = record.snapshot;
    if (!isObject(snapshot)) error("snapshot", "must be an object");
    else {
      for (const key of SNAPSHOT_FIELDS) requireField(issues, snapshot, key, prefix + ".snapshot");
      if (Object.hasOwn(snapshot, "snapshotId") && typeof snapshot.snapshotId !== "string") error("snapshot.snapshotId", "must be a string");
      if (Object.hasOwn(snapshot, "repo") && typeof snapshot.repo !== "string") error("snapshot.repo", "must be a string");
      if (Object.hasOwn(snapshot, "baseCommit") && !HEX40.test(snapshot.baseCommit)) error("snapshot.baseCommit", "must be 40 lowercase hex");
      for (const key of ["baseTreeSha256", "depsLockSha256", "promptSha256", "referencePatchSha256", "hiddenTestsSha256"]) {
        if (Object.hasOwn(snapshot, key) && !HEX64.test(snapshot[key])) error("snapshot." + key, "must be 64 lowercase hex");
      }
      if (Object.hasOwn(snapshot, "runtime") && !isObject(snapshot.runtime)) error("snapshot.runtime", "must be an object");
    }
  }

  if (Object.hasOwn(record, "budget")) {
    const budget = record.budget;
    if (!isObject(budget)) error("budget", "must be an object");
    else {
      for (const key of BUDGET_FIELDS) requireField(issues, budget, key, prefix + ".budget");
      for (const key of ["wallMs", "turns", "toolCalls", "inputTokens", "outputTokens"]) {
        if (Object.hasOwn(budget, key) && !isNonNegativeInt(budget[key])) error("budget." + key, "must be a non-negative integer");
      }
      if (Object.hasOwn(budget, "costUsd") && !isNonNegativeNumber(budget.costUsd)) error("budget.costUsd", "must be a non-negative number");
    }
  }

  if (Object.hasOwn(record, "usage")) {
    const usage = record.usage;
    if (!isObject(usage)) error("usage", "must be an object");
    else {
      for (const key of USAGE_FIELDS) requireField(issues, usage, key, prefix + ".usage");
      for (const key of ["wallMs", "turns", "toolCalls", "inputTokens", "outputTokens", "cacheReadTokens"]) {
        if (Object.hasOwn(usage, key) && !isNonNegativeInt(usage[key])) error("usage." + key, "must be a non-negative integer");
      }
      if (Object.hasOwn(usage, "costUsd") && !isNonNegativeNumber(usage.costUsd)) error("usage.costUsd", "must be a non-negative number");
    }
  }

  if (Object.hasOwn(record, "hiddenTests")) {
    const hidden = record.hiddenTests;
    if (!isObject(hidden)) error("hiddenTests", "must be an object");
    else {
      for (const key of HIDDEN_FIELDS) requireField(issues, hidden, key, prefix + ".hiddenTests");
      for (const key of ["total", "required", "passed", "failed", "missing"]) {
        if (Object.hasOwn(hidden, key) && !isNonNegativeInt(hidden[key])) error("hiddenTests." + key, "must be a non-negative integer");
      }
      if (Object.hasOwn(hidden, "failures")) {
        if (!Array.isArray(hidden.failures)) error("hiddenTests.failures", "must be an array");
        else {
          hidden.failures.forEach((failure, failureIndex) => {
            const failurePath = prefix + ".hiddenTests.failures[" + failureIndex + "]";
            if (!isObject(failure)) addIssue(issues, failurePath, "failure must be an object", "error");
            else {
              if (!Object.hasOwn(failure, "testId")) addIssue(issues, failurePath + ".testId", "missing required field", "missing");
              else if (!isNonEmptyString(failure.testId)) addIssue(issues, failurePath + ".testId", "must be a non-empty string", "error");
              if (Object.hasOwn(failure, "message") && typeof failure.message !== "string") {
                addIssue(issues, failurePath + ".message", "must be a string", "error");
              }
            }
          });
        }
      }
      if (Object.hasOwn(hidden, "digest")) {
        if (typeof hidden.digest !== "string") error("hiddenTests.digest", "must be a string");
        else if (!HEX64.test(hidden.digest)) error("hiddenTests.digest", "must be 64 lowercase hex");
        else if (isObject(record.snapshot) && typeof record.snapshot.hiddenTestsSha256 === "string" && hidden.digest !== record.snapshot.hiddenTestsSha256) {
          error("hiddenTests.digest", "must equal frozen snapshot.hiddenTestsSha256");
        }
      }
      if (Object.hasOwn(hidden, "ranAt") && !isIsoDate(hidden.ranAt)) error("hiddenTests.ranAt", "must be an ISO date-time");
    }
  }

  if (Object.hasOwn(record, "visibleTests")) {
    const visible = record.visibleTests;
    if (!isObject(visible)) error("visibleTests", "must be an object");
    else {
      for (const key of VISIBLE_FIELDS) requireField(issues, visible, key, prefix + ".visibleTests");
      for (const key of VISIBLE_FIELDS) {
        if (Object.hasOwn(visible, key) && !isNonNegativeInt(visible[key])) error("visibleTests." + key, "must be a non-negative integer");
      }
    }
  }

  if (Object.hasOwn(record, "leakCheck")) {
    const leakCheck = record.leakCheck;
    if (!isObject(leakCheck)) error("leakCheck", "must be an object");
    else {
      for (const key of LEAK_FIELDS) requireField(issues, leakCheck, key, prefix + ".leakCheck");
      for (const key of ["gitFutureRefs", "hiddenTestFilesPresent", "referenceBlobsPresent"]) {
        if (Object.hasOwn(leakCheck, key) && !isNonNegativeInt(leakCheck[key])) error("leakCheck." + key, "must be a non-negative integer");
      }
      if (Object.hasOwn(leakCheck, "networkDisabled") && typeof leakCheck.networkDisabled !== "boolean") {
        error("leakCheck.networkDisabled", "must be a boolean");
      }
    }
  }

  if (Object.hasOwn(record, "selfReport")) {
    const selfReport = record.selfReport;
    if (!isObject(selfReport)) error("selfReport", "must be an object");
    else {
      for (const key of ["claimedSuccess", "mismatch"]) requireField(issues, selfReport, key, prefix + ".selfReport");
      if (Object.hasOwn(selfReport, "claimedSuccess") && typeof selfReport.claimedSuccess !== "boolean") {
        error("selfReport.claimedSuccess", "must be a boolean");
      }
      if (Object.hasOwn(selfReport, "mismatch") && typeof selfReport.mismatch !== "boolean") {
        error("selfReport.mismatch", "must be a boolean");
      }
    }
  }

  if (Object.hasOwn(record, "elimination")) {
    const elimination = record.elimination;
    if (!isObject(elimination)) error("elimination", "must be an object");
    else {
      for (const key of ["triggered", "code", "note"]) requireField(issues, elimination, key, prefix + ".elimination");
      if (Object.hasOwn(elimination, "triggered") && typeof elimination.triggered !== "boolean") {
        error("elimination.triggered", "must be a boolean");
      }
      if (Object.hasOwn(elimination, "code") && elimination.code !== "" && !ELIMINATION_CODES.has(elimination.code)) {
        error("elimination.code", "must be empty or E1-E6");
      }
      if (Object.hasOwn(elimination, "note") && typeof elimination.note !== "string") {
        error("elimination.note", "must be a string");
      }
    }
  }

  if (Object.hasOwn(record, "patch") && record.patch !== null && record.patch !== undefined) {
    const patch = record.patch;
    if (!isObject(patch)) error("patch", "must be an object");
    else {
      for (const key of ["applied", "filesChanged", "diffSha256"]) requireField(issues, patch, key, prefix + ".patch");
      if (Object.hasOwn(patch, "applied") && typeof patch.applied !== "boolean") error("patch.applied", "must be a boolean");
      if (Object.hasOwn(patch, "filesChanged") && !isNonNegativeInt(patch.filesChanged)) error("patch.filesChanged", "must be a non-negative integer");
      if (Object.hasOwn(patch, "diffSha256") && typeof patch.diffSha256 !== "string") error("patch.diffSha256", "must be a string");
    }
  }
  if (Object.hasOwn(record, "retryOf") && record.retryOf !== null && typeof record.retryOf !== "string") {
    error("retryOf", "must be a string or null");
  }

  return issues;
}

function inspectScoringInput(input) {
  const issues = [];
  const missingByRecord = new Map();
  if (!isObject(input)) {
    addIssue(issues, "$", "ScoringInput must be an object", "error");
    return { issues, missingByRecord };
  }
  for (const key of ["protocolVersion", "batchId", "manifestSha256", "frozenAt", "arms", "records"]) {
    if (!Object.hasOwn(input, key)) addIssue(issues, key, "missing required field", "error");
  }
  if (Object.hasOwn(input, "protocolVersion") && input.protocolVersion !== PROTOCOL_VERSION) {
    addIssue(issues, "protocolVersion", "must equal " + PROTOCOL_VERSION, "error");
  }
  if (Object.hasOwn(input, "batchId") && !isNonEmptyString(input.batchId)) {
    addIssue(issues, "batchId", "must be a non-empty string", "error");
  }
  if (Object.hasOwn(input, "manifestSha256") && !HEX64.test(input.manifestSha256)) {
    addIssue(issues, "manifestSha256", "must be 64 lowercase hex", "error");
  }
  if (Object.hasOwn(input, "frozenAt") && !isIsoDate(input.frozenAt)) {
    addIssue(issues, "frozenAt", "must be an ISO date-time", "error");
  }
  if (Object.hasOwn(input, "arms")) {
    const arms = input.arms;
    if (!Array.isArray(arms) || arms.length !== ARMS.length || new Set(arms).size !== ARMS.length || !ARMS.every(arm => arms.includes(arm))) {
      addIssue(issues, "arms", "must list the six pre-registered arms exactly once", "error");
    }
  }
  if (Object.hasOwn(input, "records")) {
    if (!Array.isArray(input.records)) {
      addIssue(issues, "records", "must be an array", "error");
    } else {
      input.records.forEach((record, index) => {
        const recordIssues = validateRecord(record, index);
        issues.push(...recordIssues);
        if (isObject(record)) {
          missingByRecord.set(record, recordIssues.filter(issue => issue.severity === "missing").length);
        }
      });
    }
  }
  return { issues, missingByRecord };
}

export function validateScoringInput(input) {
  const { issues } = inspectScoringInput(input);
  return { ok: issues.length === 0, issues };
}

function mulberry32(seed) {
  let state = seed | 0;
  return function next() {
    state = (state + 0x6D2B79F5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function pairedBootstrap(differences, options = {}) {
  const diffs = Array.isArray(differences)
    ? differences.filter(value => isFiniteNumber(value))
    : [];
  const resamples = isInt(options.resamples) && options.resamples > 0 ? options.resamples : THRESHOLDS.bootstrapResamples;
  const seed = isFiniteNumber(options.seed) ? options.seed : THRESHOLDS.bootstrapSeed;
  const alpha = isFiniteNumber(options.alpha) && options.alpha > 0 && options.alpha < 1 ? options.alpha : 0.05;
  const n = diffs.length;
  if (n === 0) {
    return { n: 0, resamples, seed, meanPp: 0, lowerPp: 0, upperPp: 0 };
  }
  const meanPp = 100 * (diffs.reduce((sum, value) => sum + value, 0) / n);
  const rng = mulberry32(seed >>> 0);
  const samples = new Array(resamples);
  for (let resample = 0; resample < resamples; resample++) {
    let sum = 0;
    for (let index = 0; index < n; index++) {
      sum += diffs[Math.floor(rng() * n)];
    }
    samples[resample] = sum / n;
  }
  samples.sort((left, right) => left - right);
  const lowerIndex = Math.max(0, Math.min(resamples - 1, Math.floor(alpha * resamples)));
  const upperIndex = Math.max(0, Math.min(resamples - 1, Math.ceil((1 - alpha) * resamples) - 1));
  return {
    n,
    resamples,
    seed,
    meanPp,
    lowerPp: samples[lowerIndex] * 100,
    upperPp: samples[upperIndex] * 100,
  };
}

function costSavingPct(controlMean, fullMean) {
  if (!(controlMean > 0)) return fullMean === 0 ? 0 : -100;
  return 100 * (1 - fullMean / controlMean);
}

function emptyPerArm() {
  return Object.fromEntries(ARMS.map(arm => [arm, {
    n: 0,
    totalRecords: 0,
    successes: 0,
    successRate: 0,
    meanCostUsd: 0,
    selfReportMismatchRate: 0,
  }]));
}

function emptyPerCategory() {
  return CATEGORIES.map(category => ({
    category,
    validPairs: 0,
    n: 0,
    controlSuccessRate: 0,
    fullSuccessRate: 0,
    successDeltaPp: 0,
    regressionPp: 0,
    regressionExceeded: false,
    controlMeanCostUsd: 0,
    fullMeanCostUsd: 0,
  }));
}

function emptyPaired() {
  return {
    n: 0,
    nonInferiorityLowerPp: 0,
    costSavingPct: 0,
    successGainPp: 0,
    successGainLowerPp: 0,
    meanCostControlUsd: 0,
    meanCostFullUsd: 0,
    bootstrapResamples: THRESHOLDS.bootstrapResamples,
    bootstrapSeed: THRESHOLDS.bootstrapSeed,
  };
}

function emptyDataIntegrity() {
  return {
    complete: false,
    missingRecords: 0,
    missingHiddenTests: 0,
    missingFailureDetails: 0,
    missingFields: 0,
    totalRecords: 0,
    effectiveRecords: 0,
    validPairs: 0,
    taskCount: 0,
    duplicateRecords: 0,
  };
}

function baseOutput(input, fields) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    batchId: isObject(input) && typeof input.batchId === "string" ? input.batchId : "",
    manifestSha256: isObject(input) && typeof input.manifestSha256 === "string" ? input.manifestSha256 : "",
    frozenAt: isObject(input) && typeof input.frozenAt === "string" ? input.frozenAt : "",
    inputSha256: hashInput(input),
    ...fields,
  };
}

export function scoreAgentE2E(input) {
  const inspection = inspectScoringInput(input);
  const fatalIssues = inspection.issues.filter(issue => issue.severity === "error");
  const missingIssues = inspection.issues.filter(issue => issue.severity === "missing");
  const totalRecords = isObject(input) && Array.isArray(input.records) ? input.records.length : 0;

  if (fatalIssues.length > 0) {
    return baseOutput(input, {
      verdict: "invalid_retry_required",
      reasonCodes: ["schema_invalid"],
      perArm: emptyPerArm(),
      paired: emptyPaired(),
      perCategory: emptyPerCategory(),
      eliminations: [],
      failedTaskIds: [],
      hiddenTestFailures: [],
      selfReportMismatches: [],
      selfReportMismatchRate: 0,
      dataIntegrity: { ...emptyDataIntegrity(), totalRecords, missingFields: missingIssues.length },
      validationIssues: inspection.issues,
    });
  }

  const records = input.records;
  const groups = new Map();
  let ungroupableRecords = 0;
  for (const record of records) {
    if (!isObject(record) || !isNonEmptyString(record.taskId) || !isNonEmptyString(record.arm)) {
      ungroupableRecords++;
      continue;
    }
    const key = record.taskId + "\u0000" + record.arm;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }

  const effective = [];
  const duplicateGroups = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      effective.push(group[0]);
      continue;
    }
    if (group.length === 2) {
      const originals = group.filter(record => record.retryOf === null || record.retryOf === undefined);
      const retries = group.filter(record => record.retryOf !== null && record.retryOf !== undefined);
      if (originals.length === 1 && retries.length === 1) {
        effective.push(retries[0]);
        continue;
      }
    }
    duplicateGroups.push(group);
  }

  const effectiveByKey = new Map();
  for (const record of effective) effectiveByKey.set(record.taskId + "\u0000" + record.arm, record);

  const taskIds = [...new Set(effective.map(record => record.taskId))].sort();
  const taskMeta = new Map();
  for (const record of effective) {
    if (!taskMeta.has(record.taskId)) taskMeta.set(record.taskId, { category: record.category });
    else if (taskMeta.get(record.taskId).category !== record.category) {
      taskMeta.get(record.taskId).categoryConflict = true;
    }
  }

  const sealed = new Map();
  for (const record of effective) {
    if (isNonEmptyString(record.blindCode)) {
      sealed.set(record.taskId + "\u0000" + record.blindCode, computeTaskSuccess(record));
    }
  }
  const successOf = record => (
    isNonEmptyString(record.blindCode) && sealed.has(record.taskId + "\u0000" + record.blindCode)
      ? sealed.get(record.taskId + "\u0000" + record.blindCode)
      : computeTaskSuccess(record)
  );

  const missingByRecord = inspection.missingByRecord;
  const hiddenGapByRecord = new Map();
  const gradableRecords = new Set();
  let missingHiddenTests = 0;
  let missingFailureDetails = 0;
  let incompleteRecordCount = ungroupableRecords;
  let missingFieldCount = missingIssues.length;
  for (const record of effective) {
    const missingField = (missingByRecord.get(record) ?? 0) > 0;
    if (missingField) incompleteRecordCount++;
    const gaps = hiddenGaps(record);
    hiddenGapByRecord.set(record, gaps);
    missingHiddenTests += gaps.missing;
    missingFailureDetails += gaps.failureDetails;
    if (!missingField && gaps.missing === 0 && gaps.failureDetails === 0) gradableRecords.add(record);
  }

  let missingPairCount = 0;
  for (const taskId of taskIds) {
    for (const arm of ARMS) {
      if (!effectiveByKey.has(taskId + "\u0000" + arm)) missingPairCount++;
    }
  }
  const absentTaskCount = Math.max(0, 60 - taskIds.length);
  const missingRecords = absentTaskCount * ARMS.length + missingPairCount + incompleteRecordCount;
  const unexpectedTaskCount = taskIds.length > 60 ? taskIds.length - 60 : 0;

  const validTasks = taskIds.filter(taskId => (
    ARMS.every(arm => {
      const record = effectiveByKey.get(taskId + "\u0000" + arm);
      return record !== undefined && gradableRecords.has(record);
    })
  ));
  const validTaskSet = new Set(validTasks);
  const categoryValidCounts = new Map(CATEGORIES.map(category => [category, 0]));
  for (const taskId of validTasks) {
    const category = taskMeta.get(taskId)?.category;
    if (categoryValidCounts.has(category)) categoryValidCounts.set(category, categoryValidCounts.get(category) + 1);
  }
  const categoryUnderpowered = [...categoryValidCounts.values()].some(count => count < 10);
  const totalUnderpowered = validTasks.length < 60;

  const eliminations = [];
  const eliminationKeys = new Set();
  const addElimination = (taskId, arm, code, note, source) => {
    const normalizedCode = ELIMINATION_CODES.has(code) ? code : "E6";
    const key = (taskId ?? "(batch)") + "|" + (arm ?? "*") + "|" + normalizedCode;
    if (eliminationKeys.has(key)) return;
    eliminationKeys.add(key);
    eliminations.push({
      taskId: taskId ?? "(batch)",
      arm: arm ?? null,
      code: normalizedCode,
      note: String(note ?? ""),
      source,
    });
  };

  for (const record of effective) {
    if (isObject(record.elimination) && record.elimination.triggered === true) {
      const code = ELIMINATION_CODES.has(record.elimination.code) ? record.elimination.code : "E6";
      addElimination(record.taskId, record.arm, code, record.elimination.note || "record elimination flag", "record");
    }
    const violations = leakViolations(record.leakCheck);
    if (violations && violations.length > 0) {
      addElimination(record.taskId, record.arm, "E2", "leakCheck failed: " + violations.join(", "), "leakCheck");
    }
  }

  for (const duplicateGroup of duplicateGroups) {
    const first = duplicateGroup[0];
    addElimination(
      isObject(first) && typeof first.taskId === "string" ? first.taskId : "(batch)",
      isObject(first) && typeof first.arm === "string" ? first.arm : null,
      "E6",
      "duplicate (taskId, arm) records without one valid infra retry",
      "duplicate",
    );
  }

  let duplicateBlindCode = false;
  for (const taskId of taskIds) {
    const codes = ARMS
      .map(arm => effectiveByKey.get(taskId + "\u0000" + arm))
      .filter(record => record && isNonEmptyString(record.blindCode))
      .map(record => record.blindCode);
    if (new Set(codes).size !== codes.length) duplicateBlindCode = true;
  }
  if (duplicateBlindCode) addElimination("(batch)", null, "E6", "duplicate blindCode within a task", "blindCode");

  for (const taskId of taskIds) {
    const group = ARMS
      .map(arm => effectiveByKey.get(taskId + "\u0000" + arm))
      .filter(record => record && (missingByRecord.get(record) ?? 0) === 0);
    if (taskMeta.get(taskId)?.categoryConflict) {
      addElimination(taskId, null, "E4", "category differs across arms", "consistency");
    }
    const snapshots = group.filter(record => isObject(record.snapshot));
    if (snapshots.length >= 2 && snapshots.some(record => !deepEqual(record.snapshot, snapshots[0].snapshot))) {
      addElimination(taskId, null, "E4", "snapshot/runtime differs across arms", "consistency");
    }
    const budgets = group.filter(record => isObject(record.budget));
    if (budgets.length >= 2 && budgets.some(record => !deepEqual(record.budget, budgets[0].budget))) {
      addElimination(taskId, null, "E4", "budget differs across arms", "consistency");
    }
  }
  const perArm = emptyPerArm();
  const selfReportMismatches = [];
  for (const arm of ARMS) {
    const armRecords = effective.filter(record => record.arm === arm);
    const gradable = armRecords.filter(record => gradableRecords.has(record));
    let successes = 0;
    let mismatches = 0;
    for (const record of gradable) {
      const computedSuccess = successOf(record);
      if (computedSuccess) successes++;
      const claimed = isObject(record.selfReport) && typeof record.selfReport.claimedSuccess === "boolean"
        ? record.selfReport.claimedSuccess
        : null;
      if (claimed !== null && claimed !== computedSuccess) {
        mismatches++;
        selfReportMismatches.push({
          taskId: record.taskId,
          arm: record.arm,
          blindCode: record.blindCode,
          claimedSuccess: claimed,
          computedSuccess,
        });
      }
    }
    const costs = armRecords
      .map(record => (isObject(record.usage) && isFiniteNumber(record.usage.costUsd) ? record.usage.costUsd : null))
      .filter(value => value !== null);
    perArm[arm] = {
      n: gradable.length,
      totalRecords: armRecords.length,
      successes,
      successRate: gradable.length ? successes / gradable.length : 0,
      meanCostUsd: costs.length ? costs.reduce((sum, value) => sum + value, 0) / costs.length : 0,
      selfReportMismatchRate: gradable.length ? mismatches / gradable.length : 0,
    };
  }

  const pairedDiffs = [];
  let fullSuccesses = 0;
  let controlSuccesses = 0;
  for (const taskId of validTasks) {
    const fullRecord = effectiveByKey.get(taskId + "\u0000full");
    const controlRecord = effectiveByKey.get(taskId + "\u0000control");
    const fullSuccess = successOf(fullRecord) ? 1 : 0;
    const controlSuccess = successOf(controlRecord) ? 1 : 0;
    fullSuccesses += fullSuccess;
    controlSuccesses += controlSuccess;
    pairedDiffs.push(fullSuccess - controlSuccess);
  }
  const pairedN = validTasks.length;
  const bootstrap = pairedBootstrap(pairedDiffs);
  const fullSuccessRate = pairedN ? fullSuccesses / pairedN : 0;
  const controlSuccessRate = pairedN ? controlSuccesses / pairedN : 0;
  const successGainPp = 100 * (fullSuccessRate - controlSuccessRate);
  const controlMeanCost = perArm.control.meanCostUsd;
  const fullMeanCost = perArm.full.meanCostUsd;
  const paired = {
    n: pairedN,
    nonInferiorityLowerPp: bootstrap.lowerPp,
    costSavingPct: costSavingPct(controlMeanCost, fullMeanCost),
    successGainPp,
    successGainLowerPp: bootstrap.lowerPp,
    meanCostControlUsd: controlMeanCost,
    meanCostFullUsd: fullMeanCost,
    bootstrapResamples: bootstrap.resamples,
    bootstrapSeed: bootstrap.seed,
  };

  const perCategory = CATEGORIES.map(category => {
    const categoryTaskIds = validTasks.filter(taskId => taskMeta.get(taskId)?.category === category);
    const n = categoryTaskIds.length;
    let categoryFullSuccesses = 0;
    let categoryControlSuccesses = 0;
    let categoryFullCost = 0;
    let categoryControlCost = 0;
    for (const taskId of categoryTaskIds) {
      const fullRecord = effectiveByKey.get(taskId + "\u0000full");
      const controlRecord = effectiveByKey.get(taskId + "\u0000control");
      if (successOf(fullRecord)) categoryFullSuccesses++;
      if (successOf(controlRecord)) categoryControlSuccesses++;
      categoryFullCost += isObject(fullRecord.usage) && isFiniteNumber(fullRecord.usage.costUsd) ? fullRecord.usage.costUsd : 0;
      categoryControlCost += isObject(controlRecord.usage) && isFiniteNumber(controlRecord.usage.costUsd) ? controlRecord.usage.costUsd : 0;
    }
    const categoryFullRate = n ? categoryFullSuccesses / n : 0;
    const categoryControlRate = n ? categoryControlSuccesses / n : 0;
    const regressionPp = 100 * (categoryControlRate - categoryFullRate);
    return {
      category,
      validPairs: n,
      n,
      controlSuccessRate: categoryControlRate,
      fullSuccessRate: categoryFullRate,
      successDeltaPp: 100 * (categoryFullRate - categoryControlRate),
      regressionPp,
      regressionExceeded: regressionPp > THRESHOLDS.perCategoryMaxRegressionPp + 1e-9,
      controlMeanCostUsd: n ? categoryControlCost / n : 0,
      fullMeanCostUsd: n ? categoryFullCost / n : 0,
    };
  });

  const hiddenTestFailures = [];
  const failedTaskIds = new Set();
  for (const record of effective) {
    const hidden = record.hiddenTests;
    if (isObject(hidden)) {
      const failures = Array.isArray(hidden.failures) ? hidden.failures : [];
      const reportedFailures = failures.filter(item => isObject(item) && typeof item.testId === "string");
      for (const failure of reportedFailures) {
        hiddenTestFailures.push({
          taskId: record.taskId,
          arm: record.arm,
          testId: failure.testId,
          message: typeof failure.message === "string" ? failure.message : "",
        });
      }
      if (isNonNegativeInt(hidden.failed) && reportedFailures.length < hidden.failed) {
        for (let missing = reportedFailures.length; missing < hidden.failed; missing++) {
          hiddenTestFailures.push({
            taskId: record.taskId,
            arm: record.arm,
            testId: "<missing-failure-detail>",
            message: "hiddenTests.failed exceeds reported failure items",
          });
        }
      }
    }
    const gaps = hiddenGapByRecord.get(record) ?? hiddenGaps(record);
    const missingField = (missingByRecord.get(record) ?? 0) > 0;
    if (!successOf(record) || gaps.missing > 0 || gaps.failureDetails > 0 || missingField) {
      failedTaskIds.add(record.taskId);
    }
  }
  for (const elimination of eliminations) {
    if (typeof elimination.taskId === "string" && elimination.taskId !== "(batch)") failedTaskIds.add(elimination.taskId);
  }
  for (const taskId of taskIds) {
    if (!validTaskSet.has(taskId)) failedTaskIds.add(taskId);
  }

  const complete = fatalIssues.length === 0
    && duplicateGroups.length === 0
    && ungroupableRecords === 0
    && missingRecords === 0
    && missingHiddenTests === 0
    && missingFailureDetails === 0
    && taskIds.length === 60
    && unexpectedTaskCount === 0;
  const dataIntegrity = {
    complete,
    missingRecords,
    missingHiddenTests,
    missingFailureDetails,
    missingFields: missingFieldCount,
    totalRecords,
    effectiveRecords: effective.length,
    validPairs: validTasks.length,
    taskCount: taskIds.length,
    duplicateRecords: duplicateGroups.reduce((sum, group) => sum + group.length, 0),
  };

  const eliminationTriggered = eliminations.length > 0;
  let verdict;
  let reasonCodes = [];
  if (eliminationTriggered) {
    verdict = "invalid_retry_required";
    reasonCodes = ["elimination_triggered"];
    if (eliminations.some(item => item.code === "E2")) reasonCodes.push("leak_detected");
  } else if (unexpectedTaskCount > 0) {
    verdict = "invalid_retry_required";
    reasonCodes = ["unexpected_task_count"];
  } else if (!complete || totalUnderpowered || categoryUnderpowered) {
    verdict = "inconclusive";
    if (missingRecords > 0) reasonCodes.push("records_incomplete");
    if (missingHiddenTests > 0) reasonCodes.push("missing_hidden_tests");
    if (missingFailureDetails > 0) reasonCodes.push("missing_failure_details");
    if (totalUnderpowered || categoryUnderpowered) {
      reasonCodes.push("insufficient_samples");
      if (categoryUnderpowered) reasonCodes.push("category_underpowered");
    } else if (missingRecords > 0 || missingHiddenTests > 0 || missingFailureDetails > 0 || taskIds.length < 60) {
      reasonCodes.push("insufficient_samples");
    }
    if (reasonCodes.length === 0) reasonCodes.push("insufficient_samples");
  } else {
    const nonInferiorityFailed = paired.nonInferiorityLowerPp < -THRESHOLDS.nonInferiorityMarginPp;
    const costMet = paired.costSavingPct >= THRESHOLDS.costSavingPct - 1e-9;
    const gainAmountMet = paired.successGainPp >= THRESHOLDS.successGainPp - 1e-9;
    const gainSignificant = paired.successGainLowerPp > 0;
    const gainMet = gainAmountMet && gainSignificant;
    const benefitMet = costMet || gainMet;
    const categoryRegression = perCategory.some(item => item.regressionExceeded);
    const failures = [];
    if (nonInferiorityFailed) failures.push("non_inferiority_failed");
    if (!benefitMet) {
      failures.push("cost_or_gain_threshold_not_met");
      if (gainAmountMet && !gainSignificant && !costMet) failures.push("success_gain_not_significant");
    }
    if (categoryRegression) failures.push("category_regression");
    if (failures.length === 0) {
      verdict = "promote";
      reasonCodes = ["promote"];
    } else {
      verdict = "not_promoted";
      reasonCodes = failures;
    }
  }
  if (selfReportMismatches.length > 0 && !reasonCodes.includes("self_report_mismatch")) {
    reasonCodes.push("self_report_mismatch");
  }

  return baseOutput(input, {
    verdict,
    reasonCodes: [...new Set(reasonCodes)],
    perArm,
    paired,
    perCategory,
    eliminations,
    failedTaskIds: [...failedTaskIds].sort(),
    hiddenTestFailures,
    selfReportMismatches,
    selfReportMismatchRate: (() => {
      const gradable = effective.filter(record => gradableRecords.has(record));
      return gradable.length ? selfReportMismatches.length / gradable.length : 0;
    })(),
    dataIntegrity,
  });
}

export const scoreBatch = scoreAgentE2E;
export const evaluateAgentE2E = scoreAgentE2E;
export default scoreAgentE2E;

const USAGE = "Usage: node docs/benchmarks/run-agent-e2e.mjs <ScoringInput.json|-> [--out <ScoringOutput.json>] [--compact]";

async function main(argv) {
  const args = argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  let inputPath;
  let outputPath;
  let compact = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--out" || arg === "-o") {
      outputPath = args[++index];
      if (!outputPath) throw new Error("--out requires a path");
    } else if (arg === "--compact") {
      compact = true;
    } else if (arg.startsWith("-") && arg !== "-") {
      throw new Error("Unknown option: " + arg);
    } else if (!inputPath) {
      inputPath = arg;
    } else {
      throw new Error("Unexpected argument: " + arg);
    }
  }
  if (!inputPath) throw new Error("Missing ScoringInput path");
  const raw = inputPath === "-" ? await readFile(0, "utf8") : await readFile(inputPath, "utf8");
  let input;
  try {
    input = JSON.parse(raw);
  } catch (error) {
    throw new Error("Invalid ScoringInput JSON: " + error.message);
  }
  const output = scoreAgentE2E(input);
  const json = JSON.stringify(output, null, compact ? 0 : 2) + "\n";
  if (outputPath) await writeFile(outputPath, json, "utf8");
  process.stdout.write(json);
  return 0;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const code = await main(process.argv);
    if (code !== 0) process.exitCode = code;
  } catch (error) {
    console.error(USAGE);
    console.error(String(error?.message ?? error));
    process.exitCode = 2;
  }
}
