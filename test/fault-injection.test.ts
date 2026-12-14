import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { scoreCase } from "../docs/benchmarks/run-fault-injection.mjs";

const casesFile = fileURLToPath(new URL("../docs/benchmarks/fault-injection-cases.json", import.meta.url));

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
  assert.deepEqual([...task.changedFiles].sort(), [...new Set(task.fix.map(entry => entry.file))].sort());
  for (const entry of [...task.preState, ...task.fix]) assert.match(entry.blob, /^[0-9a-f]{7,40}:.+/);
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
