import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createMcpHandler } from "../mcp.ts";
import { buildIndexGuideline, formatFolder } from "../src/formatter.ts";
import { ProjectIndexer } from "../src/indexer.ts";

async function makeTemp(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-folder-opt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (rel: string, content: string) => {
    const full = path.join(root, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  };
  return { root, put };
}

test("formatFolder collapses test files by default, expands all-test dirs, and supports includeTests", async t => {
  const { root, put } = await makeTemp(t);
  await put("src/a.ts", "export const a = 1;\n");
  await put("src/b.ts", "export const b = 2;\n");
  await put("src/a.test.ts", "export const testA = 1;\n");
  await put("src/b.spec.ts", "export const testB = 2;\n");
  await put("tests/helper.test.ts", "export const helper = 3;\n");

  const indexer = new ProjectIndexer(root);
  await indexer.refresh(true);

  const collapsed = formatFolder(indexer, "src");
  assert.match(collapsed, /src · 2 production files \(2 test files collapsed\)/);
  assert.match(collapsed, /src\/a\.ts/);
  assert.doesNotMatch(collapsed, /- src\/a\.test\.ts/);
  assert.match(collapsed, /Tests \(2 files\): a\.test\.ts, b\.spec\.ts \(pass includeTests=true to expand\)/);

  const expanded = formatFolder(indexer, "src", { includeTests: true });
  assert.match(expanded, /src · 4 files/);
  assert.match(expanded, /- src\/a\.test\.ts/);
  assert.doesNotMatch(expanded, /test files collapsed/);

  const testsOnly = formatFolder(indexer, "tests");
  assert.match(testsOnly, /tests · 1 files/);
  assert.match(testsOnly, /- tests\/helper\.test\.ts/);
});

test("formatFolder paginates by limit and maxChars and caps per-file exports and Go symbols", async t => {
  const { root, put } = await makeTemp(t);
  const manyExports = Array.from({ length: 16 }, (_, i) => `export const sym${String(i).padStart(2, "0")} = ${i};`).join("\n");
  for (let i = 0; i < 6; i++) {
    await put(`pkg/file${i}.ts`, `${manyExports}\n`);
  }
  const goMethods = Array.from({ length: 12 }, (_, i) => `func (s *Svc) m${i}() {}`).join("\n");
  await put("go.mod", "module example.com/demo\n");
  await put("goapp/svc.go", `package goapp\ntype Svc struct{}\n${goMethods}\n`);

  const indexer = new ProjectIndexer(root);
  await indexer.refresh(true);

  const page1 = formatFolder(indexer, "pkg", { limit: 2 });
  assert.match(page1, /\(\+4 more\)/);
  assert.match(page1, /Showing 1–2 of 6 files\. Use offset=2 to continue\./);

  const page2 = formatFolder(indexer, "pkg", { offset: 2, limit: 2 });
  assert.match(page2, /pkg\/file2\.ts/);
  assert.match(page2, /Showing 3–4 of 6 files\. Use offset=4 to continue\./);

  const bounded = formatFolder(indexer, "pkg", { maxChars: 450 });
  assert.ok(bounded.length <= 520, `expected bounded output near maxChars, got ${bounded.length}`);
  assert.match(bounded, /Use offset=\d+ to continue\./);

  const outOfRange = formatFolder(indexer, "pkg", { offset: 99 });
  assert.match(outOfRange, /No files at offset 99/);

  const goOut = formatFolder(indexer, "goapp");
  assert.match(goOut, /Exports: Svc/);
  assert.match(goOut, /Symbols: Svc\.m0, .* \(\+4 more; use index_refs for symbol lookup\)/);
  assert.doesNotMatch(goOut, /Symbols:.*\bSvc,/);
});

test("buildIndexGuideline skips small flat repos and adapts to complex Go vs non-Go repos", async t => {
  const small = await makeTemp(t);
  await small.put("src/a.ts", "export const a = 1;\n");
  const smallIdx = new ProjectIndexer(small.root);
  await smallIdx.refresh(true);
  assert.equal(buildIndexGuideline(smallIdx), undefined);

  const complexTs = await makeTemp(t);
  for (let i = 0; i < 6; i++) {
    await complexTs.put(`m${i}/index.ts`, i === 0 ? "export const x = 1;\n" : `import { x } from "../m0/index.ts";\nexport const v${i} = x;\n`);
  }
  const tsIdx = new ProjectIndexer(complexTs.root);
  await tsIdx.refresh(true);
  const tsGuide = buildIndexGuideline(tsIdx);
  assert.ok(tsGuide);
  assert.match(tsGuide, /index_deps/);
  assert.match(tsGuide, /grep\/read directly/);
  assert.doesNotMatch(tsGuide, /index_refs/);

  const complexGo = await makeTemp(t);
  await complexGo.put("go.mod", "module example.com/big\n");
  for (let i = 0; i < 6; i++) {
    await complexGo.put(`pkg${i}/f.go`, i === 0 ? "package pkg0\nfunc A() {}\n" : `package pkg${i}\nimport "example.com/big/pkg0"\nfunc B() { pkg0.A() }\n`);
  }
  const goIdx = new ProjectIndexer(complexGo.root);
  await goIdx.refresh(true);
  const goGuide = buildIndexGuideline(goIdx);
  assert.ok(goGuide);
  assert.match(goGuide, /index_refs/);
  assert.match(goGuide, /grep\/read directly/);
});

test("MCP index_folder forwards pagination and includeTests options", async t => {
  const { root, put } = await makeTemp(t);
  await put("src/a.ts", "export const a = 1;\n");
  await put("src/b.ts", "export const b = 2;\n");
  await put("src/a.test.ts", "export const t1 = 1;\n");

  const handle = createMcpHandler(root);
  const res = await handle({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "index_folder", arguments: { path: "src", limit: 1, offset: 0 } },
  });
  const text = (res?.result as { content: { text: string }[] }).content[0].text;
  assert.match(text, /Showing 1–1 of 2 files\. Use offset=1 to continue\./);
  assert.match(text, /1 test files collapsed/);
});
