import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  querySearch,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_HITS_PER_TERM_FIELD,
  SEARCH_MAX_LIMIT,
  SEARCH_MAX_SNIPPET_CHARS,
  SEARCH_MAX_TERMS,
} from "../src/agent-search.ts";
import { ProjectIndexer } from "../src/indexer.ts";

async function fixture(t: TestContext, files: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), "pi-agent-search-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, source] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, source);
  }
  const indexer = new ProjectIndexer(root);
  await indexer.refresh();
  return { root, indexer };
}

test("validates query and limit arguments before scanning (参数校验)", async t => {
  const { indexer } = await fixture(t, { "src/a.ts": "export const value = 1;\n" });
  await assert.rejects(() => querySearch(indexer, {}), /query must be a non-empty string/);
  await assert.rejects(() => querySearch(indexer, { query: "   " }), /query must be a non-empty string/);
  await assert.rejects(() => querySearch(indexer, { query: 7 }), /query must be a non-empty string/);
  await assert.rejects(() => querySearch(indexer, { query: "!!!" }), /searchable term/);
  for (const limit of [0, -1, 1.5, "2", Number.NaN]) {
    await assert.rejects(() => querySearch(indexer, { query: "value", limit }), /limit must be a positive integer/);
  }
  const result = await querySearch(indexer, { query: "value", limit: 999 });
  assert.equal(result.limit, SEARCH_MAX_LIMIT);
  assert.equal(SEARCH_DEFAULT_LIMIT, 10);
  assert.match(result.notes.join("\n"), new RegExp(`capped at ${SEARCH_MAX_LIMIT}`));
});

test("ranks path, split symbol, comment, and string hits with explainable evidence (英文权重与排序)", async t => {
  const { indexer } = await fixture(t, {
    "config/path.ts": "export const unrelated = 1;\n",
    "src/symbol.ts": "export function config() { return 1; }\n",
    "src/comment.ts": "// config loader\nexport const commentOnly = 1;\n",
    "src/string.ts": `export const label = "config";\n`,
  });
  const result = await querySearch(indexer, { query: "config", limit: 10 });
  assert.deepEqual(result.terms, ["config"]);
  assert.equal(result.totalMatches, 4);
  assert.deepEqual(result.results.map(item => item.path), [
    "config/path.ts",
    "src/symbol.ts",
    "src/comment.ts",
    "src/string.ts",
  ]);
  assert.deepEqual(result.results.map(item => item.score), [8, 6, 4, 3]);
  for (const item of result.results) {
    assert.deepEqual(item.matchedTerms, ["config"]);
    assert.equal(item.reasons.length, 1);
    assert.equal(item.hits.length, 1);
    assert.equal(item.hits[0].term, "config");
    assert.ok(item.hits[0].snippet.includes("config"), item.path);
  }
  const byPath = new Map(result.results.map(item => [item.path, item]));
  assert.equal(byPath.get("config/path.ts")!.hits[0].field, "path");
  assert.equal(byPath.get("config/path.ts")!.hits[0].line, undefined);
  assert.equal(byPath.get("src/symbol.ts")!.hits[0].field, "symbol");
  assert.equal(byPath.get("src/symbol.ts")!.hits[0].line, 1);
  assert.ok((byPath.get("src/symbol.ts")!.hits[0].column ?? 0) > 0);
  assert.equal(byPath.get("src/comment.ts")!.hits[0].field, "comment");
  assert.equal(byPath.get("src/comment.ts")!.hits[0].line, 1);
  assert.equal(byPath.get("src/string.ts")!.hits[0].field, "string");
  assert.equal(byPath.get("src/string.ts")!.hits[0].line, 1);
  assert.match(byPath.get("config/path.ts")!.reasons[0], /^path "config" ×1 \(\+8\)$/);
});

test("groups multiple field hits per file with line positions and snippets (分组证据)", async t => {
  const { indexer } = await fixture(t, {
    "src/evidence.ts": [
      "// config loader",
      "export function config() {",
      `  return "config";`,
      "}",
      "",
    ].join("\n"),
  });
  const result = await querySearch(indexer, { query: "config" });
  assert.equal(result.results.length, 1);
  const file = result.results[0];
  assert.equal(file.path, "src/evidence.ts");
  assert.equal(file.score, 13);
  assert.deepEqual(file.hits.map(hit => hit.field), ["comment", "symbol", "string"]);
  assert.deepEqual(file.hits.map(hit => hit.line), [1, 2, 3]);
  for (const hit of file.hits) {
    assert.ok(hit.snippet.includes("config"), hit.snippet);
    assert.ok((hit.column ?? 0) > 0);
  }
  assert.equal(file.reasons.length, 3);
  assert.equal(file.hitsTruncated, false);
});

test("splits camelCase and snake_case query and symbol tokens (拆词符号)", async t => {
  const { indexer } = await fixture(t, {
    "src/widget.ts": "export function parseConfig() { return 1; }\n",
    "src/widget2.ts": "export function parse_config() { return 1; }\n",
    "src/notes.ts": "// parse config parser\nexport const other = 1;\n",
  });
  const result = await querySearch(indexer, { query: "parseConfig", limit: 10 });
  assert.deepEqual(result.terms, ["parse", "config"]);
  const byPath = new Map(result.results.map(item => [item.path, item]));
  assert.equal(byPath.get("src/widget.ts")!.score, 12);
  assert.equal(byPath.get("src/widget2.ts")!.score, 12);
  assert.equal(byPath.get("src/notes.ts")!.score, 8);
  assert.deepEqual(byPath.get("src/widget.ts")!.matchedTerms, ["parse", "config"]);
  assert.ok(byPath.get("src/widget.ts")!.reasons.some(reason => reason.startsWith('symbol "parse"')));
  assert.ok(byPath.get("src/widget.ts")!.reasons.some(reason => reason.startsWith('symbol "config"')));
});

test("finds Chinese keywords in paths, comments, and strings (中文检索)", async t => {
  const { indexer } = await fixture(t, {
    "src/搜索模块.ts": "export const value = 1;\n",
    "src/notes.ts": `// 本地词法搜索工具\nexport const note = "索引刷新";\n`,
  });
  const search = await querySearch(indexer, { query: "搜索" });
  assert.deepEqual(search.terms, ["搜索"]);
  assert.deepEqual(search.results.map(item => item.path), ["src/搜索模块.ts", "src/notes.ts"]);
  assert.deepEqual(search.results.map(item => item.score), [8, 4]);
  assert.equal(search.results[0].hits[0].field, "path");
  assert.equal(search.results[1].hits[0].field, "comment");
  assert.ok(search.results[1].hits[0].snippet.includes("搜索"));

  const indexed = await querySearch(indexer, { query: "索引" });
  assert.equal(indexed.results.length, 1);
  assert.equal(indexed.results[0].path, "src/notes.ts");
  assert.equal(indexed.results[0].score, 3);
  assert.equal(indexed.results[0].hits[0].field, "string");
  assert.ok(indexed.results[0].hits[0].snippet.includes("索引"));

  const phrase = await querySearch(indexer, { query: "本地 词法" });
  assert.equal(phrase.results.length, 1);
  assert.equal(phrase.results[0].score, 8);
  assert.deepEqual(phrase.results[0].matchedTerms, ["本地", "词法"]);
});

test("supplements direct imports and importers as related files (相关依赖补充)", async t => {
  const { indexer } = await fixture(t, {
    "src/app.ts": 'import { helper } from "./helper.js";\nexport default "zebrasearch";\n',
    "src/helper.ts": "export const helper = 1;\n",
    "src/consumer.ts": 'import app from "./app.js";\nexport const use = app;\n',
  });
  const result = await querySearch(indexer, { query: "zebrasearch" });
  assert.equal(result.results.length, 1);
  const file = result.results[0];
  assert.equal(file.path, "src/app.ts");
  assert.deepEqual(file.related, [
    { path: "src/helper.ts", relation: "imports", matched: false },
    { path: "src/consumer.ts", relation: "importedBy", matched: false },
  ]);
});

test("bounds results, hits, snippets, terms, and related dependencies (预算边界)", async t => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 12; i++) files[`src/f${String(i).padStart(2, "0")}.ts`] = 'export const value = "needle";\n';
  files["src/many.ts"] = Array.from({ length: 20 }, () => "// needle").join("\n") + "\n";
  files["src/long.ts"] = `// ${"a".repeat(300)} needle ${"b".repeat(300)}\n`;
  const relatedImports = Array.from({ length: 10 }, (_, i) => `import { h${i} } from "./h${i}.js";`).join("\n");
  files["src/hub.ts"] = `${relatedImports}\nexport const hub = "zebra";\n`;
  for (let i = 0; i < 10; i++) files[`src/h${i}.ts`] = `export const h${i} = ${i};\n`;
  const { indexer } = await fixture(t, files);

  const limited = await querySearch(indexer, { query: "needle", limit: 3 });
  assert.equal(limited.totalMatches, 14);
  assert.equal(limited.results.length, 3);
  assert.equal(limited.matchesTruncated, true);
  assert.deepEqual(limited.results.map(item => item.path), [
    "src/many.ts",
    "src/long.ts",
    "src/f00.ts",
  ]);

  const capped = await querySearch(indexer, { query: "needle", limit: 999 });
  assert.equal(capped.limit, SEARCH_MAX_LIMIT);
  assert.match(capped.notes.join("\n"), /capped at 50/);
  assert.equal(capped.matchesTruncated, false);

  const many = await querySearch(indexer, { query: "needle", limit: 50 });
  const manyFile = many.results.find(item => item.path === "src/many.ts")!;
  assert.equal(manyFile.score, 12);
  assert.equal(manyFile.hits.length, SEARCH_MAX_HITS_PER_TERM_FIELD);
  assert.equal(manyFile.hitsTruncated, true);
  assert.ok(manyFile.reasons[0].includes('comment "needle" ×20 (+12)'));
  assert.deepEqual(manyFile.hits.map(hit => hit.line), [1, 2, 3, 4, 5]);

  const long = await querySearch(indexer, { query: "needle", limit: 50 });
  const longHit = long.results.find(item => item.path === "src/long.ts")!.hits[0];
  assert.ok(longHit.snippet.includes("needle"));
  assert.ok(longHit.snippet.length <= SEARCH_MAX_SNIPPET_CHARS + 2, String(longHit.snippet.length));

  const hub = await querySearch(indexer, { query: "zebra", limit: 10 });
  const hubFile = hub.results.find(item => item.path === "src/hub.ts")!;
  assert.equal(hubFile.related.length, 8);
  assert.equal(hubFile.relatedTruncated, true);

  const longQuery = Array.from({ length: SEARCH_MAX_TERMS + 3 }, (_, i) => `word${i}`).join(" ");
  const truncated = await querySearch(indexer, { query: longQuery });
  assert.equal(truncated.terms.length, SEARCH_MAX_TERMS);
  assert.match(truncated.notes.join("\n"), /truncated to 12/);
});

test("does not follow symlinks that escape the indexed root (逃逸链接)", async t => {
  if (process.platform === "win32") return;
  const outside = await mkdtemp(path.join(tmpdir(), "pi-agent-search-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "secret.ts"), 'export const EXTERNAL_SECRET = "EXTERNAL_SECRET_TOKEN";\n');
  const { root, indexer } = await fixture(t, {
    "src/leak.ts": 'export const safe = "safe";\n',
    "src/keep.ts": "export const keep = 1;\n",
  });
  await rm(path.join(root, "src/leak.ts"));
  await symlink(path.join(outside, "secret.ts"), path.join(root, "src/leak.ts"));
  const escaped = await querySearch(indexer, { query: "EXTERNAL_SECRET_TOKEN" });
  assert.equal(escaped.results.length, 0);
  assert.match(escaped.notes.join("\n"), /Could not read 1 indexed file/);
  const afterRefresh = await querySearch(indexer, { query: "keep" });
  assert.deepEqual(afterRefresh.results.map(item => item.path), ["src/keep.ts"]);
});
