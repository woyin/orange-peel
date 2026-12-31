#!/usr/bin/env node
// Read-only verification report builder. Collates an index impact JSON and
// explicitly provided machine test receipts into a verification report.
// This module never executes tests, never spawns subprocesses, and never
// writes project files; receipt commands are informational strings only.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const SCHEMA = "orange-peel-verify/v1";

export const WORKFLOWS = {
  "blast-radius": "Static impact is not proof: each safety fact needs a bound, complete passing receipt or stays unverified.",
  interrogate: "Only a receipt that reruns the reported finding counts; unreproduced findings are dropped.",
  "plan-precheck": "Read-only static check; missing receipts stay unverified and never become PASS.",
  "run-refactor": "Compare baseline and after behavior with complete, snapshot-bound receipts.",
  why: "Git history explains intent; historical hits are never execution proof or an all-passed claim.",
};

const WORKFLOW_NAMES = Object.keys(WORKFLOWS);
const STATUS = new Set(["passed", "failed", "skipped", "error"]);
const BLOCKING_UNVERIFIED = ["missing-receipt", "snapshot-unbound", "first-wave-only", "no-affected-tests", "skipped", "unverified"];

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(item => typeof item === "string" && item.length > 0);
}

function unique(values) {
  return [...new Set(values)];
}

function normalizePath(value) {
  return value.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value;
}

/** Canonical id for an orange-peel-scope snapshot ({root, head, files}). */
export function snapshotId(snapshot) {
  if (!isRecord(snapshot)) throw new Error("snapshot must be an object with head and files");
  return createHash("sha256").update(JSON.stringify(stableValue(snapshot))).digest("hex").slice(0, 16);
}

function testEntries(value) {
  if (!Array.isArray(value)) return [];
  const rows = new Map();
  for (const item of value) {
    if (typeof item === "string") {
      const path = normalizePath(item);
      if (path && !rows.has(path)) rows.set(path, { path });
      continue;
    }
    if (!isRecord(item) || typeof item.path !== "string" || !item.path) continue;
    const path = normalizePath(item.path);
    const hop = typeof item.hop === "number" ? item.hop : undefined;
    const via = Array.isArray(item.via) ? stringArray(item.via).map(normalizePath) : undefined;
    const previous = rows.get(path);
    if (!previous || (hop !== undefined && (previous.hop === undefined || hop < previous.hop))) {
      rows.set(path, { path, ...(hop !== undefined ? { hop } : {}), ...(via?.length ? { via } : {}) });
    }
  }
  return [...rows.values()];
}

function mergeRequiredTests(impacts) {
  const rows = new Map();
  for (const impact of impacts) {
    for (const entry of impact.requiredTests) {
      const previous = rows.get(entry.path);
      if (!previous) rows.set(entry.path, entry);
      else if (entry.hop !== undefined && (previous.hop === undefined || entry.hop < previous.hop)) rows.set(entry.path, entry);
    }
  }
  return [...rows.values()];
}

function parseImpact(raw, index) {
  if (!isRecord(raw)) throw new Error("impact #" + (index + 1) + " must be a JSON object");
  const impact = isRecord(raw.impact) ? raw.impact : undefined;
  const requiredTests = testEntries(
    raw.affectedTests ?? raw.impactedTests ?? impact?.impactedTests ?? impact?.affectedTests ?? []
  );
  const firstWave = unique(stringArray(raw.firstWave ?? impact?.firstWave).map(normalizePath));
  const staleFiles = unique([
    ...stringArray(raw.staleFiles),
    ...stringArray(impact?.staleFiles),
  ].map(normalizePath));
  const stale = raw.stale === true || impact?.stale === true || staleFiles.length > 0;

  const truncatedFlags = [];
  if (raw.truncated === true) truncatedFlags.push("truncated");
  for (const field of stringArray(raw.truncatedFields)) truncatedFlags.push("truncatedFields:" + field);
  if (isRecord(raw.impactTruncated)) {
    for (const [key, value] of Object.entries(raw.impactTruncated)) {
      if (value === true) truncatedFlags.push("impactTruncated." + key);
    }
  }
  if (isRecord(impact?.truncated)) {
    for (const [key, value] of Object.entries(impact.truncated)) {
      if (value === true) truncatedFlags.push("impact.truncated." + key);
    }
  }
  if (raw.nextOffset !== undefined) truncatedFlags.push("nextOffset");
  if (raw.impactNextOffset !== undefined) truncatedFlags.push("impactNextOffset");
  if (impact?.nextOffset !== undefined) truncatedFlags.push("impact.nextOffset");
  if (impact?.impactNextOffset !== undefined) truncatedFlags.push("impact.impactNextOffset");

  const fallbackReasons = [];
  if (raw.fallback === true || impact?.fallback === true) fallbackReasons.push("fallback-flag");
  if (typeof raw.status === "string" && raw.status !== "matched") fallbackReasons.push("status:" + raw.status);
  if (typeof raw.inputStatus === "string" && raw.inputStatus !== "indexed") {
    fallbackReasons.push("inputStatus:" + raw.inputStatus);
  }
  if (stringArray(raw.missingFiles).length) fallbackReasons.push("missing-files");

  const snapshotToken = typeof raw.snapshot === "string"
    ? raw.snapshot
    : typeof raw.snapshotId === "string"
      ? raw.snapshotId
      : isRecord(raw.snapshot) && typeof raw.snapshot.id === "string"
        ? raw.snapshot.id
        : isRecord(raw.snapshot) && typeof raw.snapshot.token === "string"
          ? raw.snapshot.token
          : undefined;
  const head = [raw.commit, raw.head, raw.snapshot?.head, raw.snapshot?.commit]
    .find(value => typeof value === "string" && /^[0-9a-f]{7,64}$/i.test(value));

  const writes = unique([
    ...stringArray(raw.writes),
    ...stringArray(raw.changedFiles),
    ...stringArray(raw.inputFiles),
    ...stringArray(raw.inputs),
  ].map(normalizePath));
  const dependencies = unique([
    ...stringArray(raw.sharedDependencies),
    ...stringArray(raw.dependencies),
    ...stringArray(raw.dependsOn),
    ...stringArray(raw.dependencyFiles),
  ].map(normalizePath));

  const taskId = typeof raw.taskId === "string" && raw.taskId
    ? raw.taskId
    : typeof raw.task === "string" && raw.task
      ? raw.task
      : "task-" + (index + 1);

  const history = raw.history !== undefined ? raw.history : undefined;
  const historicalHits = raw.historicalHits ?? raw.historyHits ?? [];

  return {
    raw,
    requiredTests,
    firstWave,
    staleFiles,
    stale,
    truncatedFlags: unique(truncatedFlags),
    fallbackReasons: unique(fallbackReasons),
    snapshotToken,
    head,
    writes,
    dependencies,
    taskId,
    history,
    historicalHits,
  };
}

function snapshotFields(value) {
  if (typeof value === "string" && value) return { id: value };
  if (!isRecord(value)) return {};
  const id = [value.id, value.token, value.snapshotId, value.snapshot]
    .find(item => typeof item === "string" && item.length > 0);
  const head = [value.head, value.commit, value.headCommit]
    .find(item => typeof item === "string" && item.length > 0);
  return { ...(id ? { id } : {}), ...(head ? { head } : {}) };
}

function parseReceipts(raw) {
  if (raw === undefined) return { runs: [], snapshot: {} };
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.runs)
      ? raw.runs
      : isRecord(raw) && Array.isArray(raw.receipts)
        ? raw.receipts
        : null;
  if (!list) throw new Error("receipts must be an array or an object with runs[]");

  let top = {};
  if (isRecord(raw)) {
    top = { ...snapshotFields(raw), ...snapshotFields(raw.snapshot) };
    if (typeof raw.snapshotId === "string") top.id ??= raw.snapshotId;
    if (typeof raw.head === "string") top.head ??= raw.head;
    if (typeof raw.commit === "string") top.head ??= raw.commit;
  }

  const runs = list.map((run, index) => {
    if (!isRecord(run)) throw new Error("receipt #" + (index + 1) + " must be an object");
    const rawTests = typeof run.test === "string" ? [run.test] : Array.isArray(run.tests) ? run.tests : [];
    const tests = unique(rawTests.filter(item => typeof item === "string" && item.length > 0).map(normalizePath));
    if (!tests.length) throw new Error("receipt #" + (index + 1) + " must name test or tests");
    let status = typeof run.status === "string" ? run.status.toLowerCase() : undefined;
    if (status === "pass") status = "passed";
    if (status === "fail") status = "failed";
    if (!status && typeof run.exitCode === "number") status = run.exitCode === 0 ? "passed" : "failed";
    if (!STATUS.has(status)) throw new Error("receipt #" + (index + 1) + " has invalid status: " + String(run.status));
    const truncated = run.truncated === true || run.outputTruncated === true || run.complete === false;
    const snapshot = {
      ...top,
      ...snapshotFields(run.snapshot),
      ...(typeof run.snapshotId === "string" ? { id: run.snapshotId } : {}),
      ...(typeof run.head === "string" ? { head: run.head } : {}),
      ...(typeof run.commit === "string" ? { head: run.commit } : {}),
    };
    return {
      index,
      tests,
      status,
      truncated,
      stale: run.stale === true,
      snapshot,
      command: typeof run.command === "string" ? run.command : undefined,
      round: typeof run.round === "number" ? run.round : undefined,
    };
  });

  return { runs, snapshot: top };
}

function parseHistory(raw) {
  if (raw === undefined) {
    return { hits: [], causal: false, truncated: false };
  }
  if (!isRecord(raw)) throw new Error("history must be a JSON object");
  const hits = new Map();
  const pushHit = (item, source) => {
    if (typeof item === "string") {
      const path = normalizePath(item);
      if (path && !hits.has(path)) hits.set(path, { path, source });
      return;
    }
    if (!isRecord(item) || typeof item.path !== "string" || !item.path) return;
    const path = normalizePath(item.path);
    const row = {
      path,
      source,
      ...(typeof item.together === "number" ? { together: item.together } : {}),
      ...(typeof item.ratio === "number" ? { ratio: item.ratio } : {}),
      ...(Array.isArray(item.evidence) ? { evidence: item.evidence } : {}),
    };
    if (!hits.has(path)) hits.set(path, row);
  };
  for (const item of Array.isArray(raw.coChanges) ? raw.coChanges : []) pushHit(item, "coChanges");
  for (const item of Array.isArray(raw.historicalHits) ? raw.historicalHits : Array.isArray(raw.hits) ? raw.hits : Array.isArray(raw.history) ? raw.history : []) {
    pushHit(item, "historicalHits");
  }
  const truncated = raw.truncated === true || raw.coChangesTruncated === true;
  return {
    hits: [...hits.values()],
    causal: false,
    truncated,
    note: typeof raw.note === "string" ? raw.note : undefined,
    path: typeof raw.path === "string" ? normalizePath(raw.path) : undefined,
    base: typeof raw.base === "string" ? raw.base : undefined,
    commitCount: typeof raw.commitCount === "number" ? raw.commitCount : undefined,
  };
}

function expectedSnapshot(impacts, snapshotFile) {
  const sources = [];
  for (const impact of impacts) {
    if (impact.snapshotToken) sources.push({ kind: "impact.token", value: impact.snapshotToken });
    if (impact.head) sources.push({ kind: "impact.head", value: impact.head });
  }
  if (snapshotFile !== undefined) {
    sources.push({ kind: "snapshot.id", value: snapshotId(snapshotFile) });
    if (typeof snapshotFile.head === "string") sources.push({ kind: "snapshot.head", value: snapshotFile.head });
  }
  // The sources name different things and are alternatives, not values that must agree:
  // impact.snapshot is an index-state token, a --snapshot id hashes the worktree snapshot
  // ({root, head, files, lines}), and a base-mode impact commit is the baseline diff ref.
  const valueOf = (kinds, lower = false) => unique(sources
    .filter(source => kinds.includes(source.kind))
    .map(source => (lower ? source.value.toLowerCase() : source.value)));
  const impactTokens = valueOf(["impact.token"]);
  const impactHeads = valueOf(["impact.head"], true);
  const snapshotIds = valueOf(["snapshot.id"]);
  const snapshotHeads = valueOf(["snapshot.head"], true);
  const ids = unique([...snapshotIds, ...impactTokens]);
  const heads = unique([...snapshotHeads, ...impactHeads]);
  const conflicts = [];
  if (impactTokens.length > 1) conflicts.push("impact snapshot tokens disagree");
  if (impactHeads.length > 1) conflicts.push("impact head sources disagree");
  return {
    expected: {
      ...(ids.length ? { id: ids[0] } : {}),
      ...(heads.length ? { head: heads[0] } : {}),
      ids,
      heads,
    },
    sources,
    conflicts,
  };
}

function checkBinding(runSnapshot, expected) {
  const ids = expected.ids ?? (expected.id ? [expected.id] : []);
  const heads = expected.heads ?? (expected.head ? [expected.head] : []);
  const problems = [];
  if (!ids.length && !heads.length) return ["snapshot-unbound"];
  // A receipt binds when it matches any provided source (index token or worktree snapshot id).
  if (ids.length) {
    if (!runSnapshot.id) problems.push("snapshot-unbound");
    else if (!ids.includes(runSnapshot.id)) problems.push("snapshot-mismatch");
  }
  if (heads.length) {
    if (!runSnapshot.head) problems.push("snapshot-unbound");
    else if (!heads.includes(runSnapshot.head.toLowerCase())) problems.push("snapshot-mismatch");
  }
  return unique(problems);
}

function pickUnverifiedReason(codes) {
  for (const candidate of ["snapshot-mismatch", "stale", "truncated", "snapshot-unbound", "skipped"]) {
    if (codes.has(candidate)) return candidate;
  }
  return "missing-receipt";
}

/** Pure report builder over already-parsed JSON values. */
export function verifyImpact(input) {
  if (!isRecord(input)) throw new Error("verifyImpact requires an input object");
  const workflowName = input.workflow ?? "blast-radius";
  if (!WORKFLOW_NAMES.includes(workflowName)) throw new Error("Unknown workflow: " + workflowName);
  const impactRaws = Array.isArray(input.impacts) ? input.impacts : [];
  if (!impactRaws.length) throw new Error("At least one impact JSON is required");
  const impacts = impactRaws.map((raw, index) => parseImpact(raw, index));

  if (input.snapshot !== undefined && !isRecord(input.snapshot)) {
    throw new Error("snapshot must be a JSON object with head and files");
  }
  const { expected, sources, conflicts } = expectedSnapshot(impacts, input.snapshot);

  const reasonSet = new Set();
  const reasons = [];
  const addReason = code => {
    if (!reasonSet.has(code)) {
      reasonSet.add(code);
      reasons.push(code);
    }
  };

  const staticStaleFiles = unique(impacts.flatMap(impact => impact.staleFiles));
  const impactStale = impacts.some(impact => impact.stale) || conflicts.length > 0;
  const impactTruncatedFlags = unique(impacts.flatMap(impact => impact.truncatedFlags));
  const impactTruncated = impactTruncatedFlags.length > 0;
  const fallbackReasons = unique(impacts.flatMap(impact => impact.fallbackReasons));
  const fallbackActive = fallbackReasons.length > 0;
  const requiredTests = mergeRequiredTests(impacts);
  const firstWave = unique(impacts.flatMap(impact => impact.firstWave));

  if (impactStale) addReason("stale");
  if (conflicts.length) addReason("snapshot-mismatch");
  if (impactTruncated) addReason("truncated");
  if (fallbackActive) addReason("fallback");

  const history = parseHistory(
    input.history !== undefined
      ? input.history
      : impacts.length === 1 && impacts[0].history !== undefined
        ? impacts[0].history
        : undefined
  );
  const historyHits = new Map(history.hits.map(hit => [hit.path, hit]));
  if (impacts.length === 1 && Array.isArray(impacts[0].historicalHits)) {
    for (const hit of parseHistory({ historicalHits: impacts[0].historicalHits }).hits) {
      if (!historyHits.has(hit.path)) historyHits.set(hit.path, hit);
    }
  }
  if (history.truncated) addReason("truncated");

  const { runs: rawRuns, snapshot: receiptSnapshot } = parseReceipts(input.receipts);
  const runs = rawRuns.map(run => {
    const integrity = [];
    if (run.stale) integrity.push("stale");
    if (run.truncated) integrity.push("truncated");
    integrity.push(...checkBinding(run.snapshot, expected));
    const uniqueIntegrity = unique(integrity);
    return { ...run, integrity: uniqueIntegrity, integrityOk: uniqueIntegrity.length === 0 };
  });

  const passedByTest = new Map();
  const failedByTest = new Map();
  const skippedByTest = new Map();
  const problemsByTest = new Map();
  const push = (map, key, value) => {
    const list = map.get(key) ?? [];
    list.push(value);
    map.set(key, list);
  };
  const addProblem = (test, code) => {
    const set = problemsByTest.get(test) ?? new Set();
    set.add(code);
    problemsByTest.set(test, set);
  };

  for (const run of runs) {
    for (const code of run.integrity) addReason(code);
    for (const test of run.tests) {
      if (!run.integrityOk) {
        for (const code of run.integrity) addProblem(test, code);
        continue;
      }
      if (run.status === "passed") push(passedByTest, test, run);
      else if (run.status === "failed" || run.status === "error") push(failedByTest, test, run);
      else {
        push(skippedByTest, test, run);
        addProblem(test, "skipped");
      }
    }
  }
  for (const test of failedByTest.keys()) addReason("failed");

  const unverified = [];
  for (const test of requiredTests) {
    if (passedByTest.has(test.path) || failedByTest.has(test.path)) continue;
    const codes = new Set(problemsByTest.get(test.path) ?? ["missing-receipt"]);
    if (!codes.size) codes.add("missing-receipt");
    const reason = pickUnverifiedReason(codes);
    unverified.push({ path: test.path, reason, reasons: [...codes].sort() });
    addReason(reason);
  }

  const requiredPaths = new Set(requiredTests.map(test => test.path));
  const passedRequired = [...passedByTest.keys()].filter(test => requiredPaths.has(test));
  const firstWaveOnly = unverified.length > 0 && passedRequired.length > 0 && firstWave.length > 0 &&
    passedRequired.every(test => firstWave.includes(test));
  if (firstWaveOnly) addReason("first-wave-only");

  if (workflowName === "why") addReason("historical-only");
  else if (requiredTests.length === 0) addReason("no-affected-tests");

  let verdict;
  if (reasonSet.has("failed")) verdict = "failed";
  else if (reasonSet.has("stale") || reasonSet.has("snapshot-mismatch")) verdict = "stale";
  else if (reasonSet.has("truncated")) verdict = "truncated";
  else if (reasonSet.has("fallback")) verdict = "fallback";
  else if (BLOCKING_UNVERIFIED.some(code => reasonSet.has(code))) verdict = "unverified";
  else if (reasonSet.has("historical-only")) verdict = "historical-only";
  else verdict = "all-passed";

  const tasks = new Map();
  const addTask = (id, writes, dependencies) => {
    const task = tasks.get(id) ?? { id, writes: new Set(), dependencies: new Set() };
    for (const file of writes) task.writes.add(file);
    for (const file of dependencies) task.dependencies.add(file);
    tasks.set(id, task);
  };
  impacts.forEach((impact, index) => {
    const raw = impactRaws[index];
    addTask(impact.taskId, impact.writes, impact.dependencies);
    const embedded = isRecord(raw) && Array.isArray(raw.tasks) ? raw.tasks : [];
    for (const task of embedded) {
      if (!isRecord(task) || typeof task.id !== "string" || !task.id) continue;
      addTask(
        task.id,
        stringArray(task.writes ?? task.files ?? task.changedFiles).map(normalizePath),
        stringArray(task.dependencies ?? task.dependsOn ?? task.sharedDependencies).map(normalizePath)
      );
    }
  });
  const writeOwners = new Map();
  const dependencyOwners = new Map();
  const claim = (map, file, id) => {
    const owners = map.get(file) ?? new Set();
    owners.add(id);
    map.set(file, owners);
  };
  for (const task of tasks.values()) {
    for (const file of task.writes) claim(writeOwners, file, task.id);
    for (const file of task.dependencies) claim(dependencyOwners, file, task.id);
  }
  const writeConflicts = [...writeOwners]
    .filter(([, owners]) => owners.size > 1)
    .map(([file, owners]) => ({ path: file, tasks: [...owners].sort() }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const sharedDependencies = [...dependencyOwners]
    .filter(([, owners]) => owners.size > 1)
    .map(([file, owners]) => ({ path: file, tasks: [...owners].sort() }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const allPassed = verdict === "all-passed";
  const names = unique([...reasonSet]).sort();
  return {
    schema: SCHEMA,
    workflow: {
      name: workflowName,
      readOnly: true,
      executionRequired: workflowName !== "why",
      notice: WORKFLOWS[workflowName],
    },
    verdict,
    allPassed,
    scope: {
      candidateTestsOnly: true,
      requiredCount: requiredTests.length,
      notice: "Verdict all-passed is candidate-scoped: it covers only static.requiredTests bound to passing receipts, never the full test suite.",
    },
    reasons: names,
    snapshot: {
      bound: !["snapshot-unbound", "snapshot-mismatch"].some(code => reasonSet.has(code)) && Boolean(expected.id || expected.head),
      expected,
      sources,
      conflicts,
      receipt: receiptSnapshot,
    },
    static: {
      requiredTests,
      requiredCount: requiredTests.length,
      firstWave,
      truncated: impactTruncated,
      truncatedReasons: impactTruncatedFlags,
      stale: impactStale,
      staleFiles: staticStaleFiles,
    },
    historical: {
      hits: [...historyHits.values()],
      causal: false,
      truncated: history.truncated,
      ...(history.note ? { note: history.note } : {}),
      ...(history.path ? { path: history.path } : {}),
      ...(history.base ? { base: history.base } : {}),
      ...(history.commitCount !== undefined ? { commitCount: history.commitCount } : {}),
    },
    executed: {
      runs: runs.map(run => ({
        tests: run.tests,
        status: run.status,
        ...(run.command ? { command: run.command } : {}),
        ...(run.round !== undefined ? { round: run.round } : {}),
        integrity: run.integrity,
        usable: run.integrityOk,
        snapshot: run.snapshot,
      })),
      passed: [...passedByTest.keys()].sort(),
      failed: [...failedByTest.keys()].sort(),
      skipped: [...skippedByTest.keys()].sort(),
      commandsExecuted: 0,
    },
    unverified,
    fallback: {
      active: fallbackActive,
      reasons: fallbackReasons,
      ...(fallbackActive ? { note: "Selection fell back to an untrusted set; run the full test list before claiming all passed." } : {}),
    },
    multiTask: {
      tasks: [...tasks.values()].map(task => ({
        id: task.id,
        writes: [...task.writes].sort(),
        dependencies: [...task.dependencies].sort(),
      })),
      writeConflicts,
      sharedDependencies,
    },
    notes: [
      "Built read-only from provided JSON; no tests, scripts, or shell commands were executed.",
      "Static hits and historical hits never prove current behavior; only snapshot-bound passing receipts count as current execution.",
      "Verdict all-passed requires complete, fresh impact evidence plus every required test covered by a complete passing receipt bound to the same snapshot.",
      "All-passed is candidate-scoped: it covers static.requiredTests only. Tests outside that candidate set were never observed here, so never call it a full test suite pass.",
      "Snapshot binding accepts any provided source: an impact index token or a --snapshot id, and an impact commit/head or the --snapshot head.",
    ],
  };
}

const USAGE = [
  "Usage: node scripts/verify-impact.mjs --impact <impact.json> [--impact <task2.json> ...] [options]",
  "",
  "  --impact <file>      Real index impact JSON (index_change_scope or index_impact/queryImpact output), repeatable",
  "  --receipts <file>    Explicit machine test receipts JSON ({snapshot, runs:[{test|tests,status,...}]}) or array",
  "  --history <file>     Optional history correlation JSON (queryHistory output); historical hits never prove execution",
  "  --snapshot <file>    Optional worktree snapshot JSON ({root, head, files}); binds receipts by snapshot id + head",
  "  --workflow <name>    blast-radius (default) | interrogate | plan-precheck | run-refactor | why",
  "  --out <file>         Also write the JSON report to this file",
  "  --snapshot-id <file> Print the canonical snapshot id for a snapshot JSON and exit",
  "  --json               Accepted for compatibility; output is always JSON",
  "  -h, --help           Show this help",
  "",
  "Read-only: no test command is ever executed. Exit 0 = all-passed over static.requiredTests candidates only (not the full test suite), 1 = not all-passed, 2 = input/usage error.",
].join("\n");

async function readJson(file, label) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    throw new Error("Cannot read " + label + " " + file + ": " + error.message);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error("Invalid JSON in " + label + " " + file + ": " + error.message);
  }
}

export async function runCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      impact: { type: "string", multiple: true },
      receipts: { type: "string" },
      history: { type: "string" },
      snapshot: { type: "string" },
      workflow: { type: "string" },
      out: { type: "string" },
      "snapshot-id": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (values["snapshot-id"] !== undefined) {
    console.log(snapshotId(await readJson(values["snapshot-id"], "snapshot")));
    return 0;
  }
  const impactPaths = values.impact ?? [];
  if (!impactPaths.length) throw new Error("Provide at least one --impact <file>");
  const impacts = await Promise.all(impactPaths.map(file => readJson(file, "impact")));
  const report = verifyImpact({
    impacts,
    ...(values.receipts !== undefined ? { receipts: await readJson(values.receipts, "receipts") } : {}),
    ...(values.history !== undefined ? { history: await readJson(values.history, "history") } : {}),
    ...(values.snapshot !== undefined ? { snapshot: await readJson(values.snapshot, "snapshot") } : {}),
    ...(values.workflow !== undefined ? { workflow: values.workflow } : {}),
  });
  const text = JSON.stringify(report, null, 2);
  if (values.out !== undefined) await writeFile(values.out, text + "\n");
  console.log(text);
  return report.allPassed ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
