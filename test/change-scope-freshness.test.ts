import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { suggestChangeScope } from "../src/change-scope.ts";
import { ProjectIndexer } from "../src/indexer.ts";

async function fixture(t: TestContext, afterRefresh?: (root: string, attempt: number) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-scope-freshness-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "target.go"), "package scope\nfunc target() {}\n");
  await writeFile(path.join(root, "caller.go"), "package scope\nfunc call() { target() }\n");

  return new class extends ProjectIndexer {
    refreshCalls: boolean[] = [];

    override async refresh(force = false) {
      this.refreshCalls.push(force);
      const result = await super.refresh(force);
      await afterRefresh?.(root, this.refreshCalls.length);
      return result;
    }
  }(root);
}

const query = { path: "target.go", symbol: "target" };

function assertFresh(result: Awaited<ReturnType<typeof suggestChangeScope>>) {
  assert.equal(Object.hasOwn(result, "staleFiles"), false);
  assert.equal(Object.hasOwn(result, "staleWarning"), false);
}

test("fresh scope queries preserve the output shape", async t => {
  const indexer = await fixture(t);
  const result = await suggestChangeScope(indexer, query);
  assertFresh(result);
  assert.deepEqual(indexer.refreshCalls, [false]);
});

test("scope retries once and returns updated declaration and caller evidence", async t => {
  const indexer = await fixture(t, async (root, attempt) => {
    if (attempt !== 1) return;
    await writeFile(path.join(root, "target.go"), "package scope\n\nfunc target() { println(1) }\n");
    await writeFile(path.join(root, "caller.go"), "package scope\n\n\nfunc updated() { target() }\n");
  });
  const result = await suggestChangeScope(indexer, query);
  assert.deepEqual(result.candidates[0].evidence, ["exact indexed path", "target declared at line 3: func target() { println(1) }"]);
  assert.deepEqual(result.verify, [{ path: "caller.go", evidence: "Go reference candidate for target at line 4: func updated() { target() }" }]);
  assertFresh(result);
  assert.deepEqual(indexer.refreshCalls, [false, false]);
});

test("scope retries an equal-size rewrite after refresh even when mtime is restored", async t => {
  const indexer = await fixture(t, async (root, attempt) => {
    if (attempt !== 1) return;
    const file = path.join(root, "caller.go");
    await writeFile(file, "package scope\nfunc next() { target() }\n");
    await utimes(file, 1700000000, 1700000000);
  });
  await utimes(path.join(indexer.root, "caller.go"), 1700000000, 1700000000);
  const result = await suggestChangeScope(indexer, query);
  assert.deepEqual(indexer.refreshCalls, [false, false]);
  assertFresh(result);
  assert.match(result.verify[0].evidence, /func next/);
});

test("scope warns when a caller disappears before Go reference extraction", async t => {
  const indexer = await fixture(t, async (root, attempt) => {
    if (attempt === 1) await rm(path.join(root, "caller.go"));
  });
  const result = await suggestChangeScope(indexer, query);
  assert.deepEqual(result.verify, []);
  assert.deepEqual(result.staleFiles, ["caller.go"]);
  assert.match(result.staleWarning ?? "", /caller\.go.*read .*directly/i);
  assert.deepEqual(indexer.refreshCalls, [false, false]);
});

test("scope warns when a verified caller changes again after refresh", async t => {
  const indexer = await fixture(t, async (root, attempt) => {
    await writeFile(path.join(root, "caller.go"), `package scope\nfunc ${"updated".repeat(attempt)}() { target() }\n`);
  });
  const result = await suggestChangeScope(indexer, query);
  assert.deepEqual(result.staleFiles, ["caller.go"]);
  assert.match(result.staleWarning ?? "", /caller\.go.*read .*directly/i);
  assert.deepEqual(indexer.refreshCalls, [false, false]);
});
