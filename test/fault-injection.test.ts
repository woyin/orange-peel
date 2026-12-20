import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  applyBlobs,
  compareWave,
  compareChangedTests,
  materializeHistoricalRepo,
  recommendAffected,
  scoreCase,
} from "../docs/benchmarks/run-fault-injection.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const casesFile = fileURLToPath(new URL("../docs/benchmarks/fault-injection-cases.json", import.meta.url));
const resultsFile = fileURLToPath(new URL("../docs/benchmarks/fault-injection-results.json", import.meta.url));
const affectedCli = fileURLToPath(new URL("../scripts/check-change-scope.mjs", import.meta.url));

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" });
}

function gitHas(ref: string): boolean {
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}^{commit}`], { cwd: repoRoot, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function treeFileList(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter(entry => entry.isFile())
    .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

test("fault injection cases stay pre-registered and self-consistent", async () => {
  const cases = JSON.parse(await readFile(casesFile, "utf8"));
  assert.equal(typeof cases.version, "string");
  assert.ok(cases.faults.length >= 3);
  assert.deepEqual(Object.keys(cases.scoring).sort(), ["fallbackRule", "missed", "overSelected", "recall", "reduction", "verdict"]);

  const ids = cases.faults.map(fault => fault.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const fault of cases.faults) {
    assert.match(fault.id, /^F\d+-/);
    assert.ok(["inRepoSource", "nonSourceScript"].includes(fault.kind));
    assert.ok(fault.edits.length > 0);
    assert.deepEqual([...fault.changedFiles].sort(), [...new Set(fault.edits.map(edit => edit.file))].sort());
    for (const edit of fault.edits) {
      assert.notEqual(edit.old, edit.new);
      assert.ok(edit.old.length > 0);
    }
  }

  const task = cases.codingTask;
  assert.match(task.id, /^T\d+-/);
  assert.match(task.baseCommit, /^[0-9a-f]{7,40}$/);
  assert.match(task.fixCommit, /^[0-9a-f]{7,40}$/);
  assert.deepEqual([...task.changedFiles].sort(), [...new Set(task.fix.map(entry => entry.file))].sort());
  for (const entry of [...task.preState, ...task.fix]) assert.match(entry.blob, /^[0-9a-f]{7,40}:.+/);
});

test("historical T1 replay isolates the complete commit tree and keeps the recorded comparison", async t => {
  const cases = JSON.parse(await readFile(casesFile, "utf8"));
  const task = cases.codingTask;
  if (!gitHas(task.baseCommit) || !gitHas(task.fixCommit)) {
    t.skip(`history for ${task.baseCommit}/${task.fixCommit} is unavailable, likely a shallow clone`);
    return;
  }
  const recorded = JSON.parse(await readFile(resultsFile, "utf8")).codingTask;
  const statusBefore = git("status", "--porcelain=v1", "--untracked-files=all");

  const root = await materializeHistoricalRepo(task.fixCommit, "test");
  t.after(() => rm(root, { recursive: true, force: true }));

  // The tested repository is the complete historical tree, not the current tree
  // with one historical file swapped in, so the newer graph interfaces never see
  // a foreign module generation.
  const committed = git("ls-tree", "-r", "--name-only", "--full-tree", task.fixCommit).split("\n").filter(Boolean).sort();
  assert.deepEqual(await treeFileList(root), committed);
  assert.ok(!committed.includes("test/fault-injection.test.ts"));

  await applyBlobs(root, task.preState);
  assert.equal(
    await readFile(path.join(root, "src/change-impact.ts"), "utf8"),
    git("show", `${task.baseCommit}:src/change-impact.ts`),
  );

  // The recommendation comes from this repository's latest affected implementation
  // reading the isolated copy, so the historical comparison stays reproducible.
  const recommendation = await recommendAffected(root, task.changedFiles, affectedCli);
  assert.equal(recommendation.error, undefined);
  assert.equal(recommendation.inputStatus, "indexed");
  const historical = await recommendAffected(root, task.changedFiles);
  assert.deepEqual([...historical.affectedTests].sort(), recorded.affectedTests);
  assert.ok(recorded.redLine.missed.includes("test/affected-cli.test.ts"));
  for (const file of [...recorded.affectedTests, ...recorded.redLine.missed]) {
    assert.ok(recommendation.affectedTests.includes(file), `missing historical coverage for ${file}`);
  }

  // Replaying a case must never mutate the tested repository.
  assert.equal(git("status", "--porcelain=v1", "--untracked-files=all"), statusBefore);
});

test("indexed benchmark scripts select their importer while manifests require fallback", async () => {
  const cases = JSON.parse(await readFile(casesFile, "utf8"));
  const script = cases.faults.find(item => item.id.startsWith("F4-"));
  const result = await recommendAffected(repoRoot, script.changedFiles, affectedCli);
  assert.equal(result.inputStatus, "indexed");
  assert.ok(result.affectedTests.includes("test/ablation-runner.test.ts"));
  const control = await recommendAffected(repoRoot, ["package.json"], affectedCli);
  assert.equal(control.inputStatus, "partial");
  assert.deepEqual(control.missingFiles, ["package.json"]);
});

test("first wave exposes false greens and keeps the full-suite denominator", () => {
  const full = { total: 30, failedFiles: ["test/cli.test.ts"] };
  const first = { code: 0, inputStatus: "indexed", fallback: false, suite: { total: 4, failedFiles: [] as string[] } };
  const report = compareWave(first, full);
  assert.deepEqual(report.missed, full.failedFiles);
  assert.equal(report.reduction, 0.8667);
  const fallback = compareWave({ ...first, code: 1, inputStatus: "partial", fallback: true, suite: full }, full);
  assert.equal(fallback.reduction, 0);
  assert.deepEqual(fallback.missed, []);
  assert.equal(fallback.fallback, true);
});

test("same-change baseline separates extra failure coverage from already edited tests", () => {
  const files = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts"];
  const report = compareChangedTests(files, ["src.ts", "a.test.ts", "gone.test.ts"],
    ["a.test.ts", "b.test.ts", "helper.ts"], ["a.test.ts", "b.test.ts", "c.test.ts"]);
  assert.deepEqual(report, {
    changedTests: ["a.test.ts"], changedHits: ["a.test.ts"],
    additionalTests: ["b.test.ts"], additionalHits: ["b.test.ts"], missedByBoth: ["c.test.ts"],
  });
  assert.deepEqual(compareChangedTests(files, [], ["d.test.ts"], []).additionalHits, []);
});

test("scoreCase reports recall, reduction, missed files and fallback need", () => {
  const full = scoreCase({
    failedFiles: ["test/a.test.ts", "test/b.test.ts"],
    affectedTests: ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"],
    totalTestFiles: 10,
    inputStatus: "indexed",
  });
  assert.deepEqual(full, {
    failedCount: 2,
    recommendedCount: 3,
    hitCount: 2,
    recall: 1,
    reduction: 0.7,
    missed: [],
    overSelected: ["test/c.test.ts"],
    fallbackNeeded: false,
  });

  const partial = scoreCase({
    failedFiles: ["test/a.test.ts", "test/b.test.ts"],
    affectedTests: ["test/a.test.ts"],
    totalTestFiles: 10,
    inputStatus: "indexed",
  });
  assert.equal(partial.recall, 0.5);
  assert.deepEqual(partial.missed, ["test/b.test.ts"]);
  assert.equal(partial.fallbackNeeded, true);

  const unindexed = scoreCase({ failedFiles: [], affectedTests: [], totalTestFiles: 10, inputStatus: "partial" });
  assert.equal(unindexed.recall, null);
  assert.equal(unindexed.fallbackNeeded, true);
});
