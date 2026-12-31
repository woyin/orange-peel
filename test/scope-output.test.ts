import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { queryScope, suggestChangeScope } from "../src/change-scope.ts";
import { ProjectIndexer } from "../src/indexer.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-scope-output-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "test"), { recursive: true });
  await writeFile(path.join(root, "target.ts"),
    'export function getA() {\n  return "A";\n}\n\nexport function getB() {\n  return "B";\n}\n');
  await writeFile(path.join(root, "call-a.ts"),
    'import { getA } from "./target.ts";\nexport const valueA = getA();\n');
  await writeFile(path.join(root, "call-b.ts"),
    'import { getB } from "./target.ts";\nexport const valueB = getB();\n');
  await writeFile(path.join(root, "import-only.ts"),
    'import { getA, getB } from "./target.ts";\nexport const unused = 1;\n');
  await writeFile(path.join(root, "test/a.test.ts"),
    'import { valueA } from "../call-a.ts";\nexport const testedA = valueA;\n');
  await writeFile(path.join(root, "test/b.test.ts"),
    'import { valueB } from "../call-b.ts";\nexport const testedB = valueB;\n');
  return { root, indexer: new ProjectIndexer(root) };
}

test("queryScope keeps full output compatible and separates getA/getB in compact details", async t => {
  const { indexer } = await fixture(t);
  const args = { path: "target.ts", symbol: "getA" };
  const raw = await suggestChangeScope(indexer, args);
  assert.deepEqual(await queryScope(indexer, { ...args, detail: "full" }), raw);
  const defaulted = await queryScope(indexer, args);
  assert.deepEqual(defaulted, raw);

  const standard = await queryScope(indexer, { ...args, detail: "standard" });
  assert.equal(standard.status, "matched");
  assert.equal(standard.detail, "standard");
  assert.equal(standard.candidates.total, 1);
  assert.deepEqual(standard.candidates.items.map((item: { path: string }) => item.path), ["target.ts"]);
  assert.match(standard.candidates.items[0].evidence.join(" "), /getA declared/);
  assert.equal(standard.symbolReferences.total, 1);
  assert.deepEqual(standard.symbolReferences.items.map((item: { path: string }) => item.path), ["call-a.ts"]);
  assert.match(standard.symbolReferences.items[0].evidence, /call to getA/);
  assert.equal(standard.symbolReferences.moduleOnlyTotal, 2);
  assert.deepEqual(standard.symbolReferences.moduleOnly, ["call-b.ts", "import-only.ts"]);
  assert.equal(standard.importers.total, 0);
  assert.ok(!Object.hasOwn(standard, "verify"));
  assert.ok(!Object.hasOwn(standard, "moduleOnly"));
  assert.ok(!JSON.stringify(standard).includes("getB"));
  assert.equal(standard.limits.runtime, "not-provided");
  assert.equal(standard.limits.execution, "not-run");
  assert.match(standard.limits.notes.join(" "), /runtime behavior is not provided/);
  assert.match(standard.limits.notes.join(" "), /No code, tests, or commands were executed/);
  assert.deepEqual(JSON.parse(JSON.stringify(standard)), standard);
  assert.ok(!standard.symbolReferences.moduleOnly.some((file: string) =>
    standard.symbolReferences.items.some((item: { path: string }) => item.path === file)));

  const summary = await queryScope(indexer, { ...args, detail: "summary" });
  assert.equal(summary.detail, "summary");
  assert.deepEqual(summary.candidates.items, [{ path: "target.ts" }]);
  assert.deepEqual(summary.symbolReferences.items, [{ path: "call-a.ts" }]);
  assert.deepEqual(summary.symbolReferences.moduleOnly, ["call-b.ts", "import-only.ts"]);
  assert.equal(summary.impact?.directProductionTotal, standard.impact?.directProduction.length);
  assert.equal(summary.impact?.transitiveProductionTotal, standard.impact?.transitiveProduction.length);
  assert.equal(summary.impact?.impactedTestTotal, standard.impact?.impactedTests.length);
  assert.ok(!JSON.stringify(summary).includes("call to getA"));
  assert.ok(!JSON.stringify(summary).includes("getB"));
  assert.equal(summary.limits.runtime, "not-provided");
  assert.equal(summary.limits.execution, "not-run");
  assert.match(summary.limits.notes.join(" "), /detail=standard/);
});

test("queryScope never labels plain importers as symbol references", async t => {
  const { indexer } = await fixture(t);
  for (const detail of ["summary", "standard"] as const) {
    const output = await queryScope(indexer, { path: "target.ts", detail });
    assert.equal(output.status, "matched");
    assert.equal(output.symbolReferences.kind, "not-applicable");
    assert.equal(output.symbolReferences.total, 0);
    assert.deepEqual(output.symbolReferences.items, []);
    assert.deepEqual(output.symbolReferences.moduleOnly, []);
    assert.equal(output.importers.kind, "module-importers");
    assert.equal(output.importers.total, 3);
    assert.deepEqual(output.importers.items.map((item: { path: string }) => item.path),
      ["call-a.ts", "call-b.ts", "import-only.ts"]);
    assert.ok(output.importers.items.every((item: { evidence?: string }) =>
      item.evidence === undefined || item.evidence === "direct importer of target.ts"));
    assert.equal(output.importers.truncated, false);
    assert.match(output.limits.notes.join(" "), /not symbol references/);
  }
  const pathOnly = await queryScope(indexer, { path: "target.ts", symbol: "getMissing", detail: "standard" });
  assert.equal(pathOnly.status, "path-only");
  assert.equal(pathOnly.symbolReferences.total, 0);
  assert.deepEqual(pathOnly.candidates.items.map((item: { path: string }) => item.path), ["target.ts"]);
  assert.equal(pathOnly.impact, undefined);
  assert.match(pathOnly.limits.notes.join(" "), /No single target matched/);
});

test("queryScope compact output includes route evidence and stale warnings", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-scope-output-route-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "app/api/items"), { recursive: true });
  await writeFile(path.join(root, "package.json"), '{"dependencies":{"next":"15.0.0"}}');
  await writeFile(path.join(root, "app/api/items/route.ts"), "export function GET() { return 1; }\n");
  await writeFile(path.join(root, "client.ts"), 'export const load = () => fetch("/api/items");\n');
  const indexer = new ProjectIndexer(root);
  const route = await queryScope(indexer, { route: "/api/items", method: "GET", detail: "standard" });
  assert.equal(route.status, "matched");
  assert.deepEqual(route.routeEvidence.declarations, [{
    path: "app/api/items/route.ts",
    evidence: [route.candidates.items[0].evidence.find((line: string) => line.startsWith("static route: "))],
  }]);
  assert.match(route.routeEvidence.declarations[0].evidence[0], /static route: \/api\/items/);
  assert.deepEqual(route.routeEvidence.clients.map((client: { file: string; rawUrl: string }) => [client.file, client.rawUrl]),
    [["client.ts", "/api/items"]]);

  const driftRoot = await mkdtemp(path.join(tmpdir(), "orange-scope-output-drift-"));
  t.after(() => rm(driftRoot, { recursive: true, force: true }));
  await writeFile(path.join(driftRoot, "target.ts"), "export function target() { return 1; }\n");
  await writeFile(path.join(driftRoot, "caller.ts"),
    'import { target } from "./target.ts";\nexport const value = target();\n');
  const drifting = new class extends ProjectIndexer {
    override async refresh(force = false) {
      const result = await super.refresh(force);
      await writeFile(path.join(driftRoot, "caller.ts"),
        'import { target } from "./target.ts";\nexport const value = target() + 1;\n');
      return result;
    }
  }(driftRoot);
  const drift = await queryScope(drifting, { path: "target.ts", symbol: "target", detail: "summary" });
  assert.deepEqual(drift.staleFiles, ["caller.ts"]);
  assert.match(drift.staleWarning ?? "", /caller\.ts/);
  assert.match(drift.limits.notes.join(" "), /changed or could not be read/);
});

test("queryScope compact pages recover all 205 references and impact items", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-scope-output-pages-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (rel: string, content: string) => {
    const full = path.join(root, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  };
  const count = 205;
  const pad = (value: number) => String(value).padStart(3, "0");
  await put("pkg/f000/target.ts", "export function target() { return 1; }\n");
  for (let start = 0; start < count; start += 32) {
    await Promise.all(Array.from({ length: Math.min(32, count - start) }, async (_, index) => {
      const i = start + index;
      await put(`pkg/f${pad(i)}/use.ts`,
        'import { target } from "../f000/target.ts";\nexport const value = target();\n');
      await put(`pkg/f${pad(i)}/only.test.ts`,
        'import { target } from "../f000/target.ts";\nexport const only = 1;\n');
    }));
  }
  const indexer = new ProjectIndexer(root);
  const first = await queryScope(indexer, {
    path: "pkg/f000/target.ts", symbol: "target", detail: "standard", impactLimit: 20,
  });
  assert.equal(first.symbolReferences.total, count);
  assert.equal(first.symbolReferences.items.length, 20);
  assert.equal(first.symbolReferences.truncated, true);
  assert.equal(first.symbolReferences.nextOffset, 20);
  assert.equal(first.symbolReferences.moduleOnlyTotal, count);
  assert.equal(first.symbolReferences.moduleOnly.length, 20);
  assert.equal(first.symbolReferences.moduleOnlyTruncated, true);
  assert.equal(first.impact.directProductionTotal, count);
  assert.equal(first.impact.directProduction.length, 20);
  assert.equal(first.impact.truncated.directProduction, true);
  assert.equal(first.impact.nextOffset, 20);
  assert.equal(first.impactNextOffset, 20);
  assert.ok(first.snapshot);

  const summary = await queryScope(indexer, {
    path: "pkg/f000/target.ts", symbol: "target", detail: "summary", impactLimit: 20,
  });
  assert.equal(summary.symbolReferences.total, count);
  assert.equal(summary.symbolReferences.items.length, 20);
  assert.equal(summary.symbolReferences.truncated, true);
  assert.equal(summary.symbolReferences.nextOffset, 20);
  assert.equal(summary.impact.directProductionTotal, count);
  assert.equal(summary.impact.impactedTestTotal, count);
  assert.equal(summary.impact.truncated.directProduction, true);
  assert.equal(summary.impact.nextOffset, 20);
  assert.ok(!("directProduction" in summary.impact));

  const references: string[] = [];
  let offset = 0;
  for (;;) {
    const page = await queryScope(indexer, {
      path: "pkg/f000/target.ts", symbol: "target", detail: "standard", offset, impactLimit: 20,
    });
    references.push(...page.symbolReferences.items.map((item: { path: string }) => item.path));
    if (page.symbolReferences.nextOffset === undefined) break;
    assert.equal(page.symbolReferences.nextOffset, offset + 20);
    offset = page.symbolReferences.nextOffset;
  }
  assert.equal(new Set(references).size, count);
  assert.equal(references.length, count);
  assert.deepEqual(references, Array.from({ length: count }, (_, i) => `pkg/f${pad(i)}/use.ts`));

  const production: string[] = [];
  const tests: string[] = [];
  const moduleOnly: string[] = [];
  let impactOffset = 0;
  for (;;) {
    const page = await queryScope(indexer, {
      path: "pkg/f000/target.ts", symbol: "target", detail: "standard", impactOffset, impactLimit: 20,
    });
    production.push(...page.impact.directProduction);
    tests.push(...page.impact.impactedTests.map((item: { path: string }) => item.path));
    moduleOnly.push(...page.symbolReferences.moduleOnly);
    if (page.impact.nextOffset === undefined) break;
    assert.equal(page.impact.nextOffset, impactOffset + 20);
    impactOffset = page.impact.nextOffset;
  }
  assert.equal(new Set(production).size, count);
  assert.equal(new Set(tests).size, count);
  assert.equal(new Set(moduleOnly).size, count);
  assert.equal(production.length, count);
  assert.equal(tests.length, count);
  assert.equal(moduleOnly.length, count);
});

test("queryScope rejects unknown detail values", async t => {
  const { indexer } = await fixture(t);
  await assert.rejects(queryScope(indexer, { path: "target.ts", detail: "verbose" }), /detail must be/);
});
