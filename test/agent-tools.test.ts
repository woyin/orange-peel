import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ProjectIndexer } from "../src/indexer.ts";
import { SCOPE_DETAIL_VALUES, TOOL_DEFAULTS, TOOL_DESCRIPTIONS, TOOL_NAMES } from "../src/tool-specs.ts";

// Loaded by path so this test file is not indexed as an importer of index.ts or mcp.ts.
const { default: register } = await import(pathToFileURL(path.resolve(import.meta.dirname, "../index.ts")).href) as {
  default: (pi: ExtensionAPI) => void;
};
const { createMcpHandler } = await import(pathToFileURL(path.resolve(import.meta.dirname, "../mcp.ts")).href) as {
  createMcpHandler: (defaultCwd?: string) => (msg: Record<string, unknown>) => Promise<{ result?: unknown } | null>;
};

const LEGACY_TOOL_NAMES = [
  "index_overview", "index_folder", "index_deps", "index_flow", "index_change_scope",
  "index_routes", "index_refs", "index_health", "index_refresh",
] as const;
const AGENT_TOOL_NAMES = ["index_impact", "index_search", "index_history"] as const;

async function temporary(t: TestContext, prefix: string) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function put(root: string, file: string, source: string) {
  const target = path.join(root, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, source);
}

function gitIn(root: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_DATE: "2024-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2024-01-01T00:00:00Z",
    },
  }).trim();
}

async function commitAll(root: string, message: string) {
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["-c", "user.name=Agent Tools Test", "-c", "user.email=tools@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", message]);
}

type Context = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];

function loadExtension() {
  const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  const events = new Map<string, (event: Record<string, unknown>, ctx: Context) => unknown>();
  register({
    registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => commands.set(name, command),
    on: (name: string, handler: (event: Record<string, unknown>, ctx: Context) => unknown) => events.set(name, handler),
  } as unknown as ExtensionAPI);
  const notices: { text: string; level: string }[] = [];
  const ctx = (cwd: string) => ({ cwd, ui: { notify: (text: string, level: string) => notices.push({ text, level }) } }) as unknown as Context;
  const call = (name: string, params: Record<string, unknown>, context: Context) =>
    tools.get(name)!.execute("test", params, undefined, undefined,
      context as unknown as Parameters<Parameters<ExtensionAPI["registerTool"]>[0]["execute"]>[4]);
  const emit = (name: string, event: Record<string, unknown>, context: Context) => events.get(name)!(event, context);
  return { tools, commands, events, notices, ctx, call, emit };
}

function mcp(root: string) {
  const handle = createMcpHandler(root);
  let id = 0;
  return async (name: string, args: Record<string, unknown> = {}) => {
    const response = await handle({
      jsonrpc: "2.0", id: ++id, method: "tools/call",
      params: { name, arguments: args },
    });
    return response?.result as { content: Array<{ text: string; type: string }>; isError?: boolean };
  };
}

async function agentRepo(t: TestContext) {
  const root = await temporary(t, "orange-agent-tools-");
  gitIn(root, ["init", "-q"]);
  await put(root, "src/a.ts", "export const needleA = 1;\nexport function helper() { return needleA; }\n");
  await put(root, "src/u.ts", "export const needleU = 2;\n");
  await put(root, "src/barrel.ts", 'export { needleA } from "./a.ts";\nexport { needleU } from "./u.ts";\n');
  await put(root, "test/a.test.ts", 'import { needleA } from "../src/barrel.ts";\nexport const ta = needleA;\n');
  await put(root, "test/u.test.ts", 'import { needleU } from "../src/barrel.ts";\nexport const tu = needleU;\n');
  await commitAll(root, "first");
  await put(root, "src/a.ts", "export const needleA = 3;\nexport function helper() { return needleA; }\n");
  await commitAll(root, "second");
  return root;
}

test("MCP and Pi register legacy tools first, then agent tools with aligned schemas", async t => {
  const root = await temporary(t, "orange-agent-tools-register-");
  const handle = createMcpHandler(root);
  const list = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const tools = (list?.result as {
    tools: Array<{ name: string; description: string; inputSchema: { properties?: Record<string, Record<string, unknown>>; required?: string[] } }>;
  }).tools;
  assert.deepEqual(tools.map(tool => tool.name), [...LEGACY_TOOL_NAMES, ...AGENT_TOOL_NAMES]);
  assert.deepEqual(tools.map(tool => tool.name), [...TOOL_NAMES]);
  for (const tool of tools) {
    assert.equal(tool.description, TOOL_DESCRIPTIONS[tool.name as keyof typeof TOOL_DESCRIPTIONS]);
  }

  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
  const detail = byName.index_change_scope.inputSchema.properties?.detail;
  assert.deepEqual(detail?.enum, [...SCOPE_DETAIL_VALUES]);
  assert.equal(detail?.default, "full");
  assert.equal(detail?.default, TOOL_DEFAULTS.changeScopeDetail);

  const impactProps = byName.index_impact.inputSchema.properties;
  assert.deepEqual(impactProps?.paths, { type: "array", items: { type: "string" }, minItems: 1 });
  assert.deepEqual(impactProps?.limit, { type: "integer", minimum: 1, maximum: TOOL_DEFAULTS.impactMaxLimit, default: TOOL_DEFAULTS.impactLimit });
  assert.equal(impactProps?.limit?.default, 30);
  assert.equal(impactProps?.limit?.maximum, 200);
  assert.equal(impactProps?.explain?.default, false);
  assert.equal(impactProps?.symbolWave?.default, false);
  for (const key of ["testList", "coverageMap", "coverageFunction"]) {
    assert.equal(impactProps?.[key]?.type, "string");
  }
  assert.equal(impactProps?.command, undefined);

  assert.deepEqual(byName.index_search.inputSchema.required, ["query"]);
  assert.deepEqual(byName.index_search.inputSchema.properties?.limit, {
    type: "integer", minimum: 1, maximum: TOOL_DEFAULTS.searchMaxLimit, default: TOOL_DEFAULTS.searchLimit,
  });
  assert.equal(byName.index_search.inputSchema.properties?.limit?.default, 10);
  assert.equal(byName.index_search.inputSchema.properties?.limit?.maximum, 50);

  assert.deepEqual(byName.index_history.inputSchema.required, ["path"]);
  assert.deepEqual(byName.index_history.inputSchema.properties?.limit, {
    type: "integer", minimum: 1, maximum: TOOL_DEFAULTS.historyMaxLimit, default: TOOL_DEFAULTS.historyLimit,
  });
  assert.equal(byName.index_history.inputSchema.properties?.limit?.default, 50);
  assert.equal(byName.index_history.inputSchema.properties?.limit?.maximum, 200);
  assert.equal(byName.index_history.inputSchema.properties?.base?.default, "HEAD");

  const ext = loadExtension();
  assert.deepEqual([...ext.tools.keys()], tools.map(tool => tool.name));
  assert.deepEqual([...ext.events.keys()], ["session_start", "tool_result", "before_agent_start"]);
});

test("index_change_scope detail modes and paging work through Pi and MCP", async t => {
  const root = await temporary(t, "orange-agent-tools-scope-");
  await put(root, "pkg/f000/target.ts", "export function target() { return 1; }\n");
  const count = 30;
  const pad = (value: number) => String(value).padStart(3, "0");
  for (let i = 0; i < count; i++) {
    await put(root, `pkg/f${pad(i)}/use.ts`,
      'import { target } from "../f000/target.ts";\nexport const value = target();\n');
  }
  const ext = loadExtension();
  const ctx = ext.ctx(root);
  await ext.emit("session_start", {}, ctx);
  const mcpCall = mcp(root);
  const args = { path: "pkg/f000/target.ts", symbol: "target", impactLimit: 10 };

  const full = await mcpCall("index_change_scope", args);
  assert.equal((await mcpCall("index_change_scope", { ...args, detail: "full" })).content[0].text, full.content[0].text);
  const fullParsed = JSON.parse(full.content[0].text);
  assert.equal(full.content[0].text, JSON.stringify(fullParsed));
  assert.equal(fullParsed.status, "matched");
  assert.equal(fullParsed.verifyCount, count);
  const piFull = await ext.call("index_change_scope", args, ctx);
  assert.equal(piFull.content[0].text, full.content[0].text);
  assert.deepEqual(piFull.details, fullParsed);

  const summary = JSON.parse((await mcpCall("index_change_scope", { ...args, detail: "summary" })).content[0].text);
  assert.equal(summary.detail, "summary");
  assert.equal(summary.symbolReferences.total, count);
  assert.equal(summary.symbolReferences.truncated, true);
  assert.equal(summary.symbolReferences.items.length, 20);
  assert.equal(summary.symbolReferences.nextOffset, 20);
  assert.equal(summary.candidates.items[0].evidence, undefined);

  const standardText = (await mcpCall("index_change_scope", { ...args, detail: "standard" })).content[0].text;
  assert.equal((await ext.call("index_change_scope", { ...args, detail: "standard" }, ctx)).content[0].text, standardText);
  const standard = JSON.parse(standardText);
  assert.equal(standard.detail, "standard");
  assert.match(standard.candidates.items[0].evidence.join(" "), /target declared/);

  const references: string[] = [];
  let offset = 0;
  for (;;) {
    const page = JSON.parse((await mcpCall("index_change_scope", { ...args, detail: "standard", offset })).content[0].text);
    references.push(...page.symbolReferences.items.map((item: { path: string }) => item.path));
    if (page.symbolReferences.nextOffset === undefined) break;
    assert.equal(page.symbolReferences.nextOffset, offset + 20);
    offset = page.symbolReferences.nextOffset;
  }
  assert.deepEqual(references, Array.from({ length: count }, (_, i) => `pkg/f${pad(i)}/use.ts`));

  const production: string[] = [];
  let impactOffset = 0;
  for (;;) {
    const page = JSON.parse((await mcpCall("index_change_scope", { ...args, detail: "standard", impactOffset })).content[0].text);
    production.push(...page.impact.directProduction);
    if (page.impact.nextOffset === undefined) break;
    assert.equal(page.impact.nextOffset, impactOffset + 10);
    impactOffset = page.impact.nextOffset;
  }
  assert.equal(production.length, count);
  assert.equal(new Set(production).size, count);

  const invalid = await mcpCall("index_change_scope", { path: "pkg/f000/target.ts", detail: "verbose" });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /detail must be/);
});

test("index_impact, index_search, index_history page results and refresh once in Pi and MCP", async t => {
  const root = await agentRepo(t);
  const ext = loadExtension();
  const ctx = ext.ctx(root);
  await ext.emit("session_start", {}, ctx);
  const mcpCall = mcp(root);

  const original = ProjectIndexer.prototype.refresh;
  const calls: string[] = [];
  ProjectIndexer.prototype.refresh = function (force = false) {
    calls.push(`${this.root}:${force}`);
    return original.call(this, force);
  };
  t.after(() => { ProjectIndexer.prototype.refresh = original; });
  const refreshed = async <T>(label: string, expected: number, run: () => Promise<T>): Promise<T> => {
    const before = calls.length;
    const output = await run();
    assert.equal(calls.length - before, expected, `${label} refresh count`);
    return output;
  };

  const piSearch = await refreshed("pi search", 1, () => ext.call("index_search", { query: "needle", limit: 1 }, ctx));
  const mcpSearch = await refreshed("mcp search", 1, () => mcpCall("index_search", { query: "needle", limit: 1 }));
  assert.equal(piSearch.content[0].text, mcpSearch.content[0].text);
  const searchPage = JSON.parse(mcpSearch.content[0].text);
  assert.equal(mcpSearch.content[0].text, JSON.stringify(searchPage));
  assert.equal(searchPage.results.length, 1);
  assert.equal(searchPage.matchesTruncated, true);
  assert.equal(searchPage.totalMatches, 5);
  const searchAll = JSON.parse((await refreshed("mcp search default", 1,
    () => mcpCall("index_search", { query: "needle" }))).content[0].text);
  assert.equal(searchAll.limit, 10);
  assert.equal(searchAll.results.length, 5);
  assert.equal(searchAll.matchesTruncated, false);

  const piImpact = await refreshed("pi impact", 1,
    () => ext.call("index_impact", { paths: ["src/a.ts"], explain: true, limit: 1 }, ctx));
  const mcpImpact = await refreshed("mcp impact", 1,
    () => mcpCall("index_impact", { paths: ["src/a.ts"], explain: true, limit: 1 }));
  assert.equal(piImpact.content[0].text, mcpImpact.content[0].text);
  const impactPage = JSON.parse(mcpImpact.content[0].text);
  assert.equal(mcpImpact.content[0].text, JSON.stringify(impactPage));
  assert.equal(impactPage.mode, "paths");
  assert.equal(impactPage.limit, 1);
  assert.equal(impactPage.affectedTests.length, 1);
  assert.equal(impactPage.counts.affectedTests, 2);
  assert.equal(impactPage.truncated, true);
  assert.ok(Array.isArray(impactPage.affectedTests[0].via));
  const impactDefault = JSON.parse((await refreshed("mcp impact default", 1,
    () => mcpCall("index_impact", { paths: ["src/a.ts"] }))).content[0].text);
  assert.equal(impactDefault.limit, 30);
  assert.equal(impactDefault.affectedTests.length, 2);
  assert.equal(impactDefault.truncated, false);

  const piHistory = await refreshed("pi history", 0,
    () => ext.call("index_history", { path: "src/a.ts", limit: 1 }, ctx));
  const mcpHistory = await refreshed("mcp history", 0, () => mcpCall("index_history", { path: "src/a.ts", limit: 1 }));
  assert.equal(piHistory.content[0].text, mcpHistory.content[0].text);
  const historyPage = JSON.parse(mcpHistory.content[0].text);
  assert.equal(mcpHistory.content[0].text, JSON.stringify(historyPage));
  assert.equal(historyPage.limit, 1);
  assert.equal(historyPage.commitCount, 1);
  assert.equal(historyPage.truncated, true);
  const historyAll = JSON.parse((await refreshed("mcp history default", 0,
    () => mcpCall("index_history", { path: "src/a.ts" }))).content[0].text);
  assert.equal(historyAll.limit, 50);
  assert.equal(historyAll.commitCount, 2);
  assert.equal(historyAll.truncated, false);
  assert.ok(historyAll.coChanges.some((row: { path: string }) => row.path === "src/u.ts"));

  const baseImpact = JSON.parse((await mcpCall("index_impact", { base: "HEAD", limit: 1 })).content[0].text);
  assert.equal(baseImpact.mode, "base");

  await refreshed("pi change scope", 1,
    () => ext.call("index_change_scope", { path: "src/a.ts", symbol: "helper" }, ctx));
  await refreshed("mcp change scope", 1,
    () => mcpCall("index_change_scope", { path: "src/a.ts", symbol: "helper" }));
});

test("Pi shows bounded production declarations only for eligible lookups", async t => {
  const root = await temporary(t, "orange-decl-map-");
  await put(root, "src/foo.ts", "/*\nconst fake = 0\n*/\nexport const realValue = 1\n");
  await put(root, "src/foo.test.ts", "const testOnly = 1\n");
  await put(root, "src/types.d.ts", "export class Types {}\n");
  const ext = loadExtension();
  const ctx = ext.ctx(root);
  const saved = process.env.ORANGE_PEEL_CONTEXT;
  t.after(() => {
    if (saved === undefined) delete process.env.ORANGE_PEEL_CONTEXT;
    else process.env.ORANGE_PEEL_CONTEXT = saved;
  });
  process.env.ORANGE_PEEL_CONTEXT = "full";
  await ext.emit("session_start", {}, ctx);
  async function run(prompt: string) {
    const sections: Record<string, string> = {};
    await ext.emit("before_agent_start", { prompt, systemPromptOptions: { sections } }, ctx);
    return sections.project_index;
  }
  const map = await run("定位返回真实值的常量声明");
  assert.match(map, /src\/foo\.ts realValue:4/);
  assert.doesNotMatch(map, /fake|testOnly|Types/);
  for (const prompt of ["修改文件", "定位 realValue", "locate some_name", "where is \u0060foo\u0060 defined?"]) {
    assert.match(await run(prompt), /^Project index/);
  }
  await put(root, "src/big.ts", "x".repeat(270000));
  assert.match(await run("定位常量声明"), /^Project index/);
});

test("Pi before_agent_start honors ORANGE_PEEL_CONTEXT modes and skips map-off refreshes", async t => {
  const root = await temporary(t, "orange-agent-tools-context-");
  for (let i = 0; i < 5; i++) {
    const next = i < 4 ? `import "../f${i + 1}/index.ts";\n` : "";
    await put(root, `f${i}/index.ts`, `${next}export const value${i} = ${i};\n`);
  }
  const ext = loadExtension();
  const ctx = ext.ctx(root);
  await ext.emit("session_start", {}, ctx);

  const original = ProjectIndexer.prototype.refresh;
  const calls: string[] = [];
  ProjectIndexer.prototype.refresh = function (force = false) {
    calls.push(`${this.root}:${force}`);
    return original.call(this, force);
  };
  t.after(() => { ProjectIndexer.prototype.refresh = original; });
  const savedEnv = process.env.ORANGE_PEEL_CONTEXT;
  t.after(() => {
    if (savedEnv === undefined) delete process.env.ORANGE_PEEL_CONTEXT;
    else process.env.ORANGE_PEEL_CONTEXT = savedEnv;
  });

  const run = async (value?: string) => {
    if (value === undefined) delete process.env.ORANGE_PEEL_CONTEXT;
    else process.env.ORANGE_PEEL_CONTEXT = value;
    const sections: Record<string, string> = { existing: "keep", project_index: "stale" };
    const promptGuidelines: string[] = [];
    const before = calls.length;
    await ext.emit("before_agent_start", { systemPromptOptions: { sections, promptGuidelines } }, ctx);
    return { sections, promptGuidelines, refreshes: calls.length - before };
  };

  const defaulted = await run(undefined);
  assert.match(defaulted.sections.project_index, /5 files/);
  assert.equal(defaulted.sections.existing, "keep");
  assert.equal(defaulted.promptGuidelines.length, 1);
  assert.match(defaulted.promptGuidelines[0], /index_change_scope/);
  assert.equal(defaulted.refreshes, 1);

  const full = await run("full");
  assert.match(full.sections.project_index, /5 files/);
  assert.equal(full.promptGuidelines.length, 1);
  assert.equal(full.refreshes, 1);

  const mapOnly = await run("map");
  assert.match(mapOnly.sections.project_index, /5 files/);
  assert.equal(mapOnly.promptGuidelines.length, 0);
  assert.equal(mapOnly.refreshes, 1);

  const guidanceOnly = await run("guidance");
  assert.equal(guidanceOnly.sections.project_index, undefined);
  assert.equal(guidanceOnly.sections.existing, "keep");
  assert.equal(guidanceOnly.promptGuidelines.length, 1);
  assert.equal(guidanceOnly.refreshes, 0);

  const off = await run("off");
  assert.equal(off.sections.project_index, undefined);
  assert.equal(off.promptGuidelines.length, 0);
  assert.equal(off.refreshes, 0);

  const unknown = await run("weird");
  assert.match(unknown.sections.project_index, /5 files/);
  assert.equal(unknown.promptGuidelines.length, 1);
  assert.equal(unknown.refreshes, 1);
});
