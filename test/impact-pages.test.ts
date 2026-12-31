import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { suggestChangeScope } from "../src/change-scope.ts";
import { ProjectIndexer } from "../src/indexer.ts";

const pad = (value: number) => String(value).padStart(3, "0");
const targetPath = "pkg/f000/target.ts";

async function makeTemp(t: TestContext, prefix: string) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (rel: string, content: string) => {
    const full = path.join(root, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  };
  return { root, put };
}

async function makeImpactFixture(t: TestContext, count: number) {
  const { root, put } = await makeTemp(t, "orange-scope-impact-pages-");
  await put(targetPath, "export function target() { return 1; }\n");
  for (let start = 0; start < count; start += 32) {
    await Promise.all(Array.from({ length: Math.min(32, count - start) }, async (_, index) => {
      const i = start + index;
      const folder = `pkg/f${pad(i)}`;
      await put(`${folder}/use.ts`,
        `import { target } from "../f000/target.ts";\nexport const use${i} = target();\n`);
      await put(`${folder}/only.test.ts`,
        `import { target } from "../f000/target.ts";\nexport const only${i} = 1;\n`);
    }));
  }
  const names = Array.from({ length: count }, (_, i) => `f${pad(i)}`);
  return {
    root,
    put,
    expectedProduction: names.map(name => `pkg/${name}/use.ts`),
    expectedTransitive: names.map(name => ({ path: `pkg/${name}/use.ts`, hop: 1 })),
    expectedFolders: names.map(name => `pkg/${name}`),
    expectedTests: names.map(name => ({ path: `pkg/${name}/only.test.ts`, hop: 1 })),
    expectedModuleOnly: names.map(name => `pkg/${name}/only.test.ts`),
  };
}

test("scope impact pagination covers 205 items without gaps or duplicates and is independent of offset", async t => {
  const count = 205;
  const fixture = await makeImpactFixture(t, count);
  const indexer = new ProjectIndexer(fixture.root);
  const call = (args: Record<string, unknown>) =>
    suggestChangeScope(indexer, { path: targetPath, symbol: "target", ...args });

  await t.test("pages every impact list and moduleOnly to completion", async () => {
    const limit = 20;
    const seen = {
      directProduction: [] as string[],
      transitiveProduction: [] as Array<{ path: string; hop: number }>,
      affectedFolders: [] as string[],
      impactedTests: [] as Array<{ path: string; hop: number }>,
      moduleOnly: [] as string[],
    };
    const snapshots = new Set<string>();
    let pages = 0;
    let offset = 0;
    for (;;) {
      // A fixed legacy offset must not affect impact pagination, and vice versa.
      const page = await call({ offset: 60, impactOffset: offset, impactLimit: limit });
      assert.equal(page.status, "matched");
      assert.ok(page.impact);
      assert.equal(page.verify.length, limit);
      assert.equal(page.verify[0].path, fixture.expectedProduction[60]);
      assert.equal(page.nextOffset, 80);
      assert.equal(page.moduleOnlyCount, count);
      assert.equal(page.moduleOnly?.length, Math.min(limit, count - offset));
      assert.equal(page.impact.directProduction.length, Math.min(limit, count - offset));
      const hasMore = offset + limit < count;
      assert.deepEqual(page.impactTruncated, {
        directProduction: hasMore,
        transitiveProduction: hasMore,
        affectedFolders: hasMore,
        impactedTests: hasMore,
        moduleOnly: hasMore,
      });
      assert.ok(page.snapshot);
      snapshots.add(page.snapshot);
      seen.directProduction.push(...page.impact.directProduction);
      seen.transitiveProduction.push(...page.impact.transitiveProduction);
      seen.affectedFolders.push(...page.impact.affectedFolders);
      seen.impactedTests.push(...page.impact.impactedTests);
      seen.moduleOnly.push(...(page.moduleOnly ?? []));
      pages++;
      if (page.impactNextOffset === undefined) {
        assert.equal(hasMore, false);
        break;
      }
      assert.equal(page.impactNextOffset, offset + limit);
      offset = page.impactNextOffset;
      assert.ok(pages < 20, "pagination must terminate");
    }
    assert.equal(pages, 11);
    assert.equal(snapshots.size, 1);
    assert.match([...snapshots][0], /^[0-9a-f]{16}$/);
    assert.deepEqual(seen.directProduction, fixture.expectedProduction);
    assert.deepEqual(seen.transitiveProduction, fixture.expectedTransitive);
    assert.deepEqual(seen.affectedFolders, fixture.expectedFolders);
    assert.deepEqual(seen.impactedTests, fixture.expectedTests);
    assert.deepEqual(seen.moduleOnly, fixture.expectedModuleOnly);
    assert.equal(new Set(seen.directProduction).size, count);
    assert.equal(new Set(seen.affectedFolders).size, count);
    assert.equal(new Set(seen.impactedTests.map(item => item.path)).size, count);
    assert.equal(new Set(seen.moduleOnly).size, count);
  });

  await t.test("returns explicit empty pages past the end and validates impactOffset", async () => {
    const empty = await call({ impactOffset: count, impactLimit: 20 });
    assert.equal(empty.status, "matched");
    assert.equal(empty.impact.directProductionCount, count);
    assert.equal(empty.impact.transitiveProductionCount, count);
    assert.equal(empty.impact.affectedFolderCount, count);
    assert.equal(empty.impact.impactedTestCount, count);
    assert.deepEqual(empty.impact.directProduction, []);
    assert.deepEqual(empty.impact.transitiveProduction, []);
    assert.deepEqual(empty.impact.affectedFolders, []);
    assert.deepEqual(empty.impact.impactedTests, []);
    assert.equal(empty.moduleOnlyCount, count);
    assert.deepEqual(empty.moduleOnly, []);
    assert.deepEqual(empty.impactTruncated, {
      directProduction: false,
      transitiveProduction: false,
      affectedFolders: false,
      impactedTests: false,
      moduleOnly: false,
    });
    assert.equal(empty.impactNextOffset, undefined);
    assert.ok(empty.snapshot);

    const beyond = await call({ impactOffset: 999, impactLimit: 20 });
    assert.deepEqual(beyond.impact.directProduction, []);
    assert.equal(beyond.impactNextOffset, undefined);
    assert.ok(beyond.snapshot);

    const last = await call({ impactOffset: count - 1, impactLimit: 20 });
    assert.deepEqual(last.impact.directProduction, [fixture.expectedProduction[count - 1]]);
    assert.equal(last.impactNextOffset, undefined);
    assert.equal(last.moduleOnly?.length, 1);

    for (const bad of [-1, 1.5, "1", Number.NaN]) {
      await assert.rejects(
        call({ impactOffset: bad }),
        /impactOffset must be a non-negative integer/,
      );
    }
  });

  await t.test("keeps legacy offset pagination unchanged when impactOffset moves", async () => {
    const first = await call({ offset: 40, impactOffset: 0, impactLimit: 20 });
    const shifted = await call({ offset: 40, impactOffset: 60, impactLimit: 20 });
    assert.deepEqual(shifted.candidates, first.candidates);
    assert.deepEqual(shifted.verify, first.verify);
    assert.equal(shifted.nextOffset, first.nextOffset);
    assert.deepEqual(shifted.impact.directProduction, fixture.expectedProduction.slice(60, 80));
  });
});

test("scope snapshot marker stays stable across pages and changes after index drift", async t => {
  const fixture = await makeImpactFixture(t, 12);
  const indexer = new ProjectIndexer(fixture.root);
  const call = (args: Record<string, unknown>) =>
    suggestChangeScope(indexer, { path: targetPath, symbol: "target", ...args });

  const page1 = await call({ impactOffset: 0, impactLimit: 5 });
  const page2 = await call({ impactOffset: 5, impactLimit: 5 });
  assert.ok(page1.snapshot);
  assert.equal(page2.snapshot, page1.snapshot);
  assert.deepEqual(page1.impact.directProduction, fixture.expectedProduction.slice(0, 5));
  assert.deepEqual(page2.impact.directProduction, fixture.expectedProduction.slice(5, 10));

  // Insert a file that sorts before the existing pages: old offsets now shift by one.
  await fixture.put("pkg/a000/extra.ts",
    'import { target } from "../f000/target.ts";\nexport const extra = target();\n');
  const afterDrift = await call({ impactOffset: 0, impactLimit: 5 });
  assert.ok(afterDrift.snapshot);
  assert.notEqual(afterDrift.snapshot, page1.snapshot);
  assert.equal(afterDrift.impact.directProductionCount, 13);
  assert.equal(afterDrift.impact.directProduction[0], "pkg/a000/extra.ts");
  const nextPageAfterDrift = await call({ impactOffset: 5, impactLimit: 5 });
  assert.equal(nextPageAfterDrift.snapshot, afterDrift.snapshot);
  assert.notEqual(nextPageAfterDrift.snapshot, page2.snapshot);
  assert.deepEqual(
    nextPageAfterDrift.impact.directProduction,
    ["pkg/f004/use.ts", "pkg/f005/use.ts", "pkg/f006/use.ts", "pkg/f007/use.ts", "pkg/f008/use.ts"],
  );
});
