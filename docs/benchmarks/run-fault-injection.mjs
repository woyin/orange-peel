#!/usr/bin/env node
// Offline fault-injection benchmark for orange-peel.
//
// Two case kinds share one runner:
//
//   * fault cases copy the current repository into an isolated temp directory
//     (no node_modules, .git, dist, .pi), inject a real source fault and ask the
//     copy's own public affected CLI for the recommended test set.
//   * the historical coding task materializes the *complete* tested repository
//     from its fix commit with `git archive` (never by swapping single files into
//     the current tree, which would mix generations and break the newer graph
//     interfaces). The latest affected implementation from this repository is
//     pointed at that isolated copy, while the copy's own historical test files
//     stay the ground truth, so the recorded historical comparison is preserved.
//
// For every case it runs the relevant test suite file by file to learn which test
// files actually fail, scores recall, reduction rate, missed files and fallback
// need. It never mutates the source repository, never installs dependencies and
// never calls a model.
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const AFFECTED_CLI = "scripts/check-change-scope.mjs";
const TEST_CONCURRENCY = 6;

export function scoreCase({ failedFiles, affectedTests, totalTestFiles, inputStatus }) {
  const failed = [...new Set(failedFiles)].sort();
  const recommended = [...new Set(affectedTests)].sort();
  const failedSet = new Set(failed);
  const recommendedSet = new Set(recommended);
  const hit = failed.filter(file => recommendedSet.has(file));
  const missed = failed.filter(file => !recommendedSet.has(file));
  const overSelected = recommended.filter(file => !failedSet.has(file));
  return {
    failedCount: failed.length,
    recommendedCount: recommended.length,
    hitCount: hit.length,
    recall: failed.length ? Number((hit.length / failed.length).toFixed(4)) : null,
    reduction: totalTestFiles ? Number((1 - recommended.length / totalTestFiles).toFixed(4)) : null,
    missed,
    overSelected,
    fallbackNeeded: inputStatus !== "indexed" || missed.length > 0 || recommended.length === 0,
  };
}

function run(command, args, cwd, timeoutMs = 600000) {
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", error => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}${error}` });
    });
    child.on("close", code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function pool(items, limit, task) {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      await task(items[index]);
    }
  });
  await Promise.all(workers);
}

async function copyRepo(label) {
  const dest = await mkdtemp(path.join(tmpdir(), `orange-peel-fault-${label}-`));
  const skip = new Set(["node_modules", ".git", "dist", ".pi"]);
  await cp(repoRoot, dest, {
    recursive: true,
    filter: source => {
      const relative = path.relative(repoRoot, source);
      if (!relative) return true;
      return !skip.has(relative.split(path.sep)[0]);
    },
  });
  return dest;
}

async function extractArchive(ref, dest) {
  return new Promise((resolve, reject) => {
    const archive = spawn("git", ["archive", "--format=tar", ref], { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] });
    const tar = spawn("tar", ["-x", "-C", dest], { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    archive.stderr.on("data", chunk => { stderr += chunk; });
    tar.stderr.on("data", chunk => { stderr += chunk; });
    archive.on("error", error => reject(new Error(`Cannot archive ${ref}: ${error.message}`)));
    tar.on("error", error => reject(new Error(`Cannot extract ${ref} (tar is required): ${error.message}`)));
    archive.stdout.pipe(tar.stdin);
    archive.on("close", () => { tar.stdin.end(); });
    tar.on("close", code => (code === 0 ? resolve() : reject(new Error(`Extracting ${ref} exited ${code}: ${stderr.trim().slice(0, 400)}`))));
  });
}

async function treeFiles(root, prefix = "") {
  const entries = await readdir(path.join(root, prefix), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await treeFiles(root, relative));
    else files.push(relative);
  }
  return files.sort();
}

async function committedFiles(ref) {
  const { code, stdout, stderr } = await run("git", ["ls-tree", "-r", "--name-only", "--full-tree", ref], repoRoot);
  if (code !== 0) throw new Error(`Cannot list ${ref}: ${stderr.trim().slice(0, 400)}`);
  return stdout.split("\n").filter(Boolean).sort();
}

// Materializes the complete tree of a historical commit into an isolated copy.
// The tree is verified against `git ls-tree` so a partial download or a shallow
// clone fails loudly instead of silently scoring an incomplete repository.
export async function materializeHistoricalRepo(ref, label) {
  const dest = await mkdtemp(path.join(tmpdir(), `orange-peel-historical-${label}-`));
  try {
    const expected = await committedFiles(ref);
    if (!expected.length) throw new Error(`Commit ${ref} is empty`);
    await extractArchive(ref, dest);
    const actual = await treeFiles(dest);
    if (actual.length !== expected.length || actual.some((file, index) => file !== expected[index])) {
      throw new Error(`Extracted tree for ${ref} has ${actual.length} files, expected ${expected.length}`);
    }
    return dest;
  } catch (error) {
    await rm(dest, { recursive: true, force: true });
    throw error;
  }
}

async function testFiles(root) {
  const files = await readdir(path.join(root, "test"));
  return files.filter(file => file.endsWith(".test.ts")).sort().map(file => `test/${file}`);
}

async function runAllTests(root, files) {
  const results = new Map();
  await pool(files, TEST_CONCURRENCY, async file => {
    const { code } = await run(process.execPath, ["--test", file], root);
    results.set(file, code === 0 ? "pass" : "fail");
  });
  return {
    total: files.length,
    passed: [...results.values()].filter(value => value === "pass").length,
    failedFiles: [...results.entries()].filter(([, value]) => value === "fail").map(([file]) => file).sort(),
  };
}

async function applyEdits(root, edits) {
  for (const edit of edits) {
    const target = path.join(root, edit.file);
    const source = await readFile(target, "utf8");
    const occurrences = source.split(edit.old).length - 1;
    if (occurrences !== 1) {
      throw new Error(`Anchor for ${edit.file} must appear exactly once, found ${occurrences}`);
    }
    await writeFile(target, source.replace(edit.old, edit.new));
  }
}

export async function applyBlobs(root, entries) {
  for (const entry of entries) {
    const { code, stdout } = await run("git", ["show", entry.blob], repoRoot);
    if (code !== 0) throw new Error(`Cannot read blob ${entry.blob}`);
    await writeFile(path.join(root, entry.file), stdout);
  }
}

export async function recommendAffected(root, changedFiles, cli = AFFECTED_CLI) {
  const { code, stdout, stderr } = await run(
    process.execPath,
    [cli, "affected", "--json", ...changedFiles],
    root,
  );
  if (code !== 0) return { error: `affected CLI exited ${code}: ${stderr.trim().slice(0, 400)}` };
  try {
    const parsed = JSON.parse(stdout);
    return {
      inputStatus: parsed.inputStatus,
      missingFiles: parsed.missingFiles ?? [],
      affectedTests: (parsed.affectedTests ?? []).map(entry => entry.path),
    };
  } catch (error) {
    return { error: `affected CLI returned non-JSON output: ${String(error)}` };
  }
}

// Supplemental experiment only. Never use full-suite outcomes to choose the first wave.
async function firstWave(root, changed, files) {
  const { code, stdout, stderr } = await run(process.execPath, [
    path.join(repoRoot, AFFECTED_CLI), "affected", "--json", "--strict", "--depth", "2", ...changed,
  ], root);
  if (code !== 0 && code !== 1) throw new Error(`Strict CLI failed (${code}): ${stderr}`);
  const { inputStatus, affectedTests } = JSON.parse(stdout);
  const candidates = new Set(affectedTests.map(entry => entry.path));
  const selected = files.filter(file => candidates.has(file));
  const fallback = code === 1 || inputStatus !== "indexed" || !selected.length;
  const suite = await runAllTests(root, fallback ? files : selected);
  return { code, inputStatus, fallback, suite };
}

// Both strategies are scored against the same observed full-suite failures.
export function compareChangedTests(files, changed, recommended, failures) {
  const edited = new Set(changed);
  const candidates = new Set(recommended);
  const failed = new Set(failures);
  const changedTests = files.filter(file => edited.has(file));
  const additionalTests = files.filter(file => !edited.has(file) && candidates.has(file));
  return {
    changedTests,
    changedHits: changedTests.filter(file => failed.has(file)),
    additionalTests,
    additionalHits: additionalTests.filter(file => failed.has(file)),
    missedByBoth: failures.filter(file => !edited.has(file) && !candidates.has(file)),
  };
}

async function historicalChanges(task) {
  if (!task.baseCommit || !task.fixCommit) throw new Error("Pilot comparison requires baseCommit and fixCommit");
  const diff = await run("git", ["diff", "--name-only", "--no-renames", "-z", "--end-of-options",
    task.baseCommit, task.fixCommit, "--", "test"], repoRoot);
  if (diff.code !== 0) throw new Error(`Cannot identify changed tests: ${diff.stderr}`);
  return diff.stdout.split("\0").filter(Boolean);
}

export function compareWave(first, full) {
  const { code, inputStatus, fallback, suite } = first;
  const missed = full.failedFiles.filter(file => !suite.failedFiles.includes(file));
  const unexpected = suite.failedFiles.filter(file => !full.failedFiles.includes(file));
  return { code, inputStatus, fallback, ran: suite.total, total: full.total,
    failedFiles: suite.failedFiles, missed, unexpected,
    reduction: Number((1 - suite.total / full.total).toFixed(4)) };
}

async function runFault(fault, totalTestFiles, pilot) {
  const root = await copyRepo(fault.id);
  try {
    await applyEdits(root, fault.edits);
    const recommendation = await recommendAffected(root, fault.changedFiles);
    const files = await testFiles(root);
    const first = pilot && await firstWave(root, fault.changedFiles, files);
    const suite = await runAllTests(root, files);
    const score = scoreCase({
      failedFiles: suite.failedFiles,
      affectedTests: recommendation.affectedTests ?? [],
      totalTestFiles,
      inputStatus: recommendation.error ? "error" : recommendation.inputStatus,
    });
    const verdict = recommendation.error
      ? "fail"
      : score.recall === null
        ? "inconclusive"
        : fault.kind === "inRepoSource"
          ? score.recall === 1 && score.reduction >= 0.5 ? "pass" : "fail"
          : score.fallbackNeeded === Boolean(fault.fallbackExpected) ? "pass" : "fail";
    return {
      id: fault.id,
      kind: fault.kind,
      summary: fault.summary,
      changedFiles: fault.changedFiles,
      inputStatus: recommendation.inputStatus ?? "error",
      missingFiles: recommendation.missingFiles ?? [],
      recommendationError: recommendation.error ?? null,
      fullSuite: { total: suite.total, passed: suite.passed, failedFiles: suite.failedFiles },
      affectedTests: [...(recommendation.affectedTests ?? [])].sort(),
      ...score,
      ...(pilot && {
        firstWave: compareWave(first, suite),
        changedTestBaseline: compareChangedTests(files, fault.edits.map(edit => edit.file), recommendation.affectedTests ?? [], suite.failedFiles),
      }),
      verdict,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runCodingTask(task, pilot) {
  // The tested repository is the complete historical tree, never the current tree
  // with a single historical file dropped in: the newer graph/api surface rejects
  // the old module and the case could not be replayed. The recommendation still
  // comes from the latest affected implementation, which reads the isolated copy.
  const ref = task.fixCommit ?? task.baseCommit;
  const root = await materializeHistoricalRepo(ref, task.id);
  try {
    await applyBlobs(root, task.preState);
    const historicalTests = await testFiles(root);
    const totalTestFiles = historicalTests.length;
    const recommendation = await recommendAffected(root, task.changedFiles, path.join(repoRoot, AFFECTED_CLI));
    const first = pilot && await firstWave(root, task.changedFiles, historicalTests);
    const before = await runAllTests(root, historicalTests);
    const subset = recommendation.affectedTests ?? [];
    const covered = before.failedFiles.filter(file => subset.includes(file));
    const missed = before.failedFiles.filter(file => !subset.includes(file));

    await applyBlobs(root, task.fix);
    const subsetRun = await runAllTests(root, subset);
    const after = await runAllTests(root, historicalTests);

    const tasks = {
      redLineProven: before.failedFiles.length > 0,
      subsetCoveredRedLine: before.failedFiles.length > 0 && missed.length === 0,
      subsetGreen: subsetRun.failedFiles.length === 0 && subset.length > 0,
      fullGreen: after.failedFiles.length === 0,
    };
    return {
      id: task.id,
      summary: task.summary,
      changedFiles: task.changedFiles,
      ...(pilot && {
        firstWave: compareWave(first, before),
        changedTestBaseline: compareChangedTests(historicalTests, await historicalChanges(task), subset, before.failedFiles),
      }),
      testedRepo: { ref, source: "git archive", testFiles: totalTestFiles },
      analyzer: "latest",
      inputStatus: recommendation.inputStatus ?? "error",
      recommendationError: recommendation.error ?? null,
      affectedTests: [...subset].sort(),
      totalTestFiles,
      reduction: totalTestFiles ? Number((1 - subset.length / totalTestFiles).toFixed(4)) : null,
      beforeFix: { total: before.total, passed: before.passed, failedFiles: before.failedFiles },
      afterFix: { total: after.total, passed: after.passed, failedFiles: after.failedFiles },
      subsetRun: { total: subsetRun.total, passed: subsetRun.passed, failedFiles: subsetRun.failedFiles },
      redLine: { covered, missed },
      ...tasks,
      verdict: Object.values(tasks).every(Boolean) ? "pass" : "fail",
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function formatMarkdown(results) {
  const lines = ["# Offline fault injection (machine generated)", ""];
  lines.push("## Faults", "", "| case | recall | reduction | missed | fallback | verdict |", "| --- | --- | --- | --- | --- | --- |");
  for (const fault of results.faults) {
    lines.push(
      `| ${fault.id} | ${fault.recall ?? "n/a"} | ${fault.reduction ?? "n/a"} | ${fault.missed.join(", ") || "none"} | ${fault.fallbackNeeded} | ${fault.verdict} |`,
    );
  }
  if (results.codingTask) {
    const task = results.codingTask;
    lines.push("", "## Coding task", "", `- id: ${task.id}`, `- tested repo: ${task.testedRepo.ref} (git archive, ${task.testedRepo.testFiles} test files)`, `- analyzer: ${task.analyzer}`, `- subset size: ${task.affectedTests.length}/${task.totalTestFiles}`, `- reduction: ${task.reduction}`, `- red line covered: ${task.redLine.covered.join(", ") || "none"}`, `- red line missed: ${task.redLine.missed.join(", ") || "none"}`, `- verdict: ${task.verdict}`);
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      cases: { type: "string", default: path.join(repoRoot, "docs/benchmarks/fault-injection-cases.json") },
      out: { type: "string", default: path.join(repoRoot, "fault-injection-latest.json") },
      only: { type: "string" },
      pilot: { type: "boolean" },
    },
  });
  const cases = JSON.parse(await readFile(values.cases, "utf8"));
  const selected = values.only ? cases.faults.filter(fault => fault.id === values.only) : cases.faults;
  const selectedTask = cases.codingTask && (!values.only || values.only === cases.codingTask.id)
    ? cases.codingTask
    : null;
  if (values.only && !selected.length && !selectedTask) throw new Error(`Unknown case id: ${values.only}`);

  // Fault cases score reduction against the current suite, so only they need a
  // green baseline copy. The coding task materializes its own historical tree.
  let totalTestFiles = 0;
  if (selected.length) {
    const baseline = await copyRepo("baseline");
    try {
      const files = await testFiles(baseline);
      totalTestFiles = files.length;
      const suite = await runAllTests(baseline, files);
      if (suite.failedFiles.length) {
        throw new Error(`Baseline copy is not green: ${suite.failedFiles.join(", ")}`);
      }
    } finally {
      await rm(baseline, { recursive: true, force: true });
    }
  }

  let control;
  if (values.pilot) {
    const root = await copyRepo("unindexed");
    try {
      const files = await testFiles(root);
      const first = await firstWave(root, ["package.json"], files);
      if (first.code !== 1 || first.inputStatus !== "partial" || !first.fallback ||
          first.suite.total !== files.length || first.suite.failedFiles.length) {
        throw new Error("Unindexed manifest must trigger a successful full-suite fallback");
      }
      control = { input: "package.json", ...first };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  const faults = [];
  for (const fault of selected) faults.push(await runFault(fault, totalTestFiles, values.pilot));
  const codingTask = selectedTask ? await runCodingTask(selectedTask, values.pilot) : null;

  const results = { version: cases.version, totalTestFiles, faults, codingTask };
  if (values.pilot) results.unindexedControl = control;
  await writeFile(values.out, `${JSON.stringify(results, null, 2)}\n`);
  process.stdout.write(formatMarkdown(results));
  if (values.pilot) {
    const items = [...faults, codingTask].filter(Boolean);
    console.table(items.map(item => ({ id: item.id, ...item.firstWave })));
    console.table(items.map(({ id, changedTestBaseline: baseline }) => ({ id,
      ...Object.fromEntries(Object.entries(baseline).map(([key, files]) => [key, files.length])),
    })));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
