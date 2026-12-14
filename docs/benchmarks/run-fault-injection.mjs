#!/usr/bin/env node
// Offline fault-injection benchmark for orange-peel.
//
// For each pre-registered case this script:
//   1. copies the repository into an isolated temp directory (no node_modules, .git, dist, .pi)
//   2. injects a real source fault (or replays a real historical coding task)
//   3. runs the full test suite file by file to learn which test files actually fail
//   4. asks the public affected CLI for the recommended test set at the pre-change tree
//   5. scores recall, reduction rate, missed files and fallback need
//
// It never mutates the source repository, never installs dependencies and never calls a model.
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

async function applyBlobs(root, entries) {
  for (const entry of entries) {
    const { code, stdout } = await run("git", ["show", entry.blob], repoRoot);
    if (code !== 0) throw new Error(`Cannot read blob ${entry.blob}`);
    await writeFile(path.join(root, entry.file), stdout);
  }
}

async function recommendAffected(root, changedFiles) {
  const { code, stdout, stderr } = await run(
    process.execPath,
    [AFFECTED_CLI, "affected", "--json", ...changedFiles],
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

async function runFault(fault, totalTestFiles) {
  const root = await copyRepo(fault.id);
  try {
    await applyEdits(root, fault.edits);
    const recommendation = await recommendAffected(root, fault.changedFiles);
    const suite = await runAllTests(root, await testFiles(root));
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
      verdict,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runCodingTask(task, totalTestFiles) {
  const root = await copyRepo(task.id);
  try {
    await applyBlobs(root, task.preState);
    const recommendation = await recommendAffected(root, task.changedFiles);
    const before = await runAllTests(root, await testFiles(root));
    const subset = recommendation.affectedTests ?? [];
    const covered = before.failedFiles.filter(file => subset.includes(file));
    const missed = before.failedFiles.filter(file => !subset.includes(file));

    await applyBlobs(root, task.fix);
    const subsetRun = await runAllTests(root, subset);
    const after = await runAllTests(root, await testFiles(root));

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
    lines.push("", "## Coding task", "", `- id: ${task.id}`, `- subset size: ${task.affectedTests.length}/${task.totalTestFiles}`, `- reduction: ${task.reduction}`, `- red line covered: ${task.redLine.covered.join(", ") || "none"}`, `- red line missed: ${task.redLine.missed.join(", ") || "none"}`, `- verdict: ${task.verdict}`);
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      cases: { type: "string", default: path.join(repoRoot, "docs/benchmarks/fault-injection-cases.json") },
      out: { type: "string", default: path.join(repoRoot, "docs/benchmarks/fault-injection-results.json") },
      only: { type: "string" },
    },
  });
  const cases = JSON.parse(await readFile(values.cases, "utf8"));
  const selected = values.only ? cases.faults.filter(fault => fault.id === values.only) : cases.faults;

  const baseline = await copyRepo("baseline");
  let totalTestFiles;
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

  const faults = [];
  for (const fault of selected) faults.push(await runFault(fault, totalTestFiles));
  const codingTask = cases.codingTask && !values.only ? await runCodingTask(cases.codingTask, totalTestFiles) : null;

  const results = { version: cases.version, totalTestFiles, faults, codingTask };
  await writeFile(values.out, `${JSON.stringify(results, null, 2)}\n`);
  process.stdout.write(formatMarkdown(results));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
