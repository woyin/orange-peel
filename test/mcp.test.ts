import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createMcpHandler } from "../mcp.ts";
import { TOOL_DEFAULTS, TOOL_DESCRIPTIONS, TOOL_NAMES } from "../src/tool-specs.ts";

const MCP_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../mcp.ts");

test("MCP handler supports initialize, tools/list, and all index tools", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-mcp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "src/util.ts"), "export const answer = 42;\n");
  await writeFile(path.join(root, "src/app.ts"), 'import { answer } from "./util.js";\nexport function run() { return answer; }\n');

  const handle = createMcpHandler(root);

  const init = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  assert.equal(init?.id, 1);
  assert.equal((init?.result as { serverInfo: { name: string } }).serverInfo.name, "pi-orange-peel");

  const { instructions } = init?.result as { instructions: unknown };
  assert.equal(typeof instructions, "string");

  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal((init?.result as { serverInfo: { version: string } }).serverInfo.version, version);

  const list = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tools = (list?.result as { tools: Array<{ name: string; description: string; inputSchema: { properties?: Record<string, Record<string, unknown>> } }> }).tools;
  assert.deepEqual(tools.map(tool => tool.name), [...TOOL_NAMES]);
  for (const tool of tools) {
    assert.equal(tool.description, TOOL_DESCRIPTIONS[tool.name as keyof typeof TOOL_DESCRIPTIONS]);
    assert.doesNotMatch(tool.description, /0-token|\(default\b/i, `${tool.name} description has fluff or restated default`);
    for (const [param, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
      if (typeof schema.description === "string") {
        assert.doesNotMatch(schema.description, /\(default\b|defaults to/i, `${tool.name}.${param} restates default in prose`);
      }
    }
  }
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
  assert.equal(byName.index_overview.inputSchema.properties?.maxChars?.default, TOOL_DEFAULTS.overviewMaxChars);
  assert.equal(byName.index_folder.inputSchema.properties?.maxChars?.default, TOOL_DEFAULTS.folderMaxChars);
  assert.equal(byName.index_folder.inputSchema.properties?.includeTests?.default, TOOL_DEFAULTS.folderIncludeTests);
  assert.equal(byName.index_deps.inputSchema.properties?.direction?.default, TOOL_DEFAULTS.depsDirection);
  assert.equal(byName.index_change_scope.inputSchema.properties?.impactLimit?.default, TOOL_DEFAULTS.changeScopeImpactLimit);
  assert.equal(byName.index_change_scope.inputSchema.properties?.impactLimit?.maximum, TOOL_DEFAULTS.changeScopeMaxImpactLimit);
  assert.equal(byName.index_refs.inputSchema.properties?.kind?.default, TOOL_DEFAULTS.refsKind);
  assert.equal(byName.index_health.inputSchema.properties?.maxLines?.default, TOOL_DEFAULTS.healthMaxLines);
  assert.equal(byName.index_refresh.inputSchema.properties?.force?.default, TOOL_DEFAULTS.refreshForce);
  assert.equal(byName.index_change_scope.inputSchema.properties?.detail?.default, TOOL_DEFAULTS.changeScopeDetail);
  assert.equal(byName.index_impact.inputSchema.properties?.limit?.default, TOOL_DEFAULTS.impactLimit);
  assert.equal(byName.index_impact.inputSchema.properties?.limit?.maximum, TOOL_DEFAULTS.impactMaxLimit);
  assert.equal(byName.index_search.inputSchema.properties?.limit?.default, TOOL_DEFAULTS.searchLimit);
  assert.equal(byName.index_search.inputSchema.properties?.limit?.maximum, TOOL_DEFAULTS.searchMaxLimit);
  assert.equal(byName.index_history.inputSchema.properties?.limit?.default, TOOL_DEFAULTS.historyLimit);
  assert.equal(byName.index_history.inputSchema.properties?.limit?.maximum, TOOL_DEFAULTS.historyMaxLimit);

  const overview = await handle({
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "index_overview", arguments: {} },
  });
  const overviewText = (overview?.result as { content: Array<{ text: string }> }).content[0].text;
  assert.match(overviewText, /2 files/);

  const folder = await handle({
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "index_folder", arguments: { path: "src" } },
  });
  assert.match((folder?.result as { content: Array<{ text: string }> }).content[0].text, /src\/app\.ts/);

  const deps = await handle({
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "index_deps", arguments: { path: "src/util.ts", direction: "importedBy" } },
  });
  assert.match((deps?.result as { content: Array<{ text: string }> }).content[0].text, /src\/app\.ts/);

  const scope = await handle({
    jsonrpc: "2.0", id: 9, method: "tools/call",
    params: { name: "index_change_scope", arguments: { symbol: "answer" } },
  });
  const scopeText = (scope?.result as { content: Array<{ text: string }> }).content[0].text;
  assert.deepEqual(JSON.parse(scopeText), {
    status: "matched",
    candidateCount: 1,
    candidates: [{ path: "src/util.ts", evidence: ["answer declared at line 1: export const answer = 42;"] }],
    importerCount: 1,
    verifyCount: 1,
    verify: [{ path: "src/app.ts", evidence: "reference to answer at line 2: export function run() { return answer; }" }],
    impact: {
      directProductionCount: 1,
      directProduction: ["src/app.ts"],
      transitiveProductionCount: 1,
      transitiveProduction: [{ path: "src/app.ts", hop: 1 }],
      affectedFolderCount: 1,
      affectedFolders: ["src"],
      impactedTestCount: 0,
      impactedTests: [],
      risk: { inFileCycle: false, touchesFileCycle: false, inFolderCycle: false, touchesFolderCycle: false, maxHop: 1 },
    },
  });

  const health = await handle({
    jsonrpc: "2.0", id: 6, method: "tools/call",
    params: { name: "index_health", arguments: { maxLines: 1 } },
  });
  assert.match((health?.result as { content: Array<{ text: string }> }).content[0].text, /^Project health .*2 large files \(>=1 lines\)/);

  const refresh = await handle({
    jsonrpc: "2.0", id: 7, method: "tools/call",
    params: { name: "index_refresh", arguments: { force: true } },
  });
  assert.match((refresh?.result as { content: Array<{ text: string }> }).content[0].text, /Indexed 2 files/);

  const unknown = await handle({ jsonrpc: "2.0", id: 8, method: "nope/unknown" });
  assert.equal((unknown?.error as { code: number }).code, -32601);
});

test("MCP flow returns the shortest dependency path with an import snippet", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-mcp-flow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directImport = 'import { answer } from "./util.js";';
  await writeFile(path.join(root, "app.ts"), directImport + '\nimport "./bridge.js";\n');
  await writeFile(path.join(root, "bridge.ts"), 'import "./util.js";\n');
  await writeFile(path.join(root, "util.ts"), "export const answer = 42;\n");

  const handle = createMcpHandler(root);
  const response = await handle({ id: 1, method: "tools/call", params: {
    name: "index_flow", arguments: { from: "app.ts", to: "answer" },
  } });
  const { content } = response?.result as { content: Array<{ text: string }> };
  assert.equal(content[0].text, [
    "app.ts → util.ts",
    "1 hop · 1 path",
    "- app.ts",
    `  → util.ts  (${directImport})`,
  ].join("\n"));
});

test("MCP preserves notification, default argument, and tool error responses", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-mcp-contract-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const handle = createMcpHandler(root);
  const textResponse = (id: number | null, text: string, isError = false) => ({
    jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) },
  });

  assert.deepEqual(await handle({ id: 0, method: "ping" }), { jsonrpc: "2.0", id: 0, result: {} });
  assert.equal(await handle({ method: "notifications/cancelled" }), null);
  assert.equal(await handle({ method: "unknown" }), null);
  assert.deepEqual(await handle({ method: "tools/call" }), textResponse(null, "Unknown tool: ", true));
  assert.deepEqual(await handle({ id: 1, method: "tools/call", params: { name: "other" } }),
    textResponse(1, "Unknown tool: other", true));
  assert.match(JSON.stringify(await handle({ id: 2, method: "tools/call", params: { name: "index_refs" } })),
    /symbol/i);

  const invalidRoot = path.join(root, "file.ts");
  await writeFile(invalidRoot, "");
  const result = await handle({ id: 3, method: "tools/call", params: {
    name: "index_overview", arguments: { cwd: invalidRoot },
  } });
  const errorText = (result?.result as { content: Array<{ text: string }> }).content[0].text;
  assert.match(errorText, /^Error: ENOTDIR:/);
  assert.ok(errorText.includes(invalidRoot));
  assert.deepEqual(result, textResponse(3, errorText, true));
});

test("MCP route queries find handlers and reflect route edits", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-mcp-routes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "package.json"), '{"dependencies":{"next":"15.0.0"}}');
  const folder = path.join(root, "app/api/items/[id]");
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, "route.ts");
  await writeFile(file, "export function GET() {}\n");
  const handle = createMcpHandler(root);
  const query = async (method: string) => {
    const response = await handle({ id: 1, method: "tools/call", params: {
      name: "index_routes", arguments: { path: "/api/items/42", method },
    } });
    return (response?.result as { content: Array<{ text: string }> }).content[0].text;
  };
  assert.match(await query("GET"), /app\/api\/items\/\[id\]\/route.ts/);
  assert.equal(await query("POST"), "No indexed route matches /api/items/42.");
  const snippet = 'export const item = fetch("/api/items/42");';
  await writeFile(path.join(root, "app/client.ts"), snippet + "\n");
  assert.ok((await query("GET")).endsWith(
    `\n\nFrontend callers:\n  app/client.ts:1 [GET] /api/items/42 — ${snippet}`,
  ));
  assert.equal(await query("POST"), "No indexed route matches /api/items/42.");
  await writeFile(file, "export function POST() {}\n");
  assert.match(await query("POST"), /app\/api\/items\/\[id\]\/route.ts/);
  assert.match(await query("GET"), /No indexed route matches/);
});

test("MCP stdio process responds cleanly to newline-delimited JSON-RPC", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-mcp-stdio-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "main.ts"), "export const hello = 'world';\n");

  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_ENTRY, "--cwd", root], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) reject(new Error(`exit ${code}: ${stderr}`));
      else resolve(stdout);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    child.stdin.write("  \n{\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "index_overview", arguments: {} } }) + "\n");
    child.stdin.end();
  });

  const responses = output.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(responses.length, 3);
  assert.equal(responses[0].id, 1);
  assert.deepEqual(responses[1], {
    jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" },
  });
  assert.equal(responses[2].id, 2);
  assert.match(responses[2].result.content[0].text, /1 files/);
});

test("MCP queries reuse unchanged caches and reflect external edits", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-mcp-refresh-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const handle = createMcpHandler(root);
  const folder = async () => {
    const result = await handle({ id: 1, method: "tools/call", params: { name: "index_folder", arguments: { path: "." } } });
    return (result?.result as { content: Array<{ text: string }> }).content[0].text;
  };
  const source = path.join(root, "one.ts");
  const renamed = path.join(root, "two.ts");
  const cache = path.join(root, ".pi/cache/project-index.json");
  await writeFile(source, "export const original = 1;\n");
  const original = await folder();
  assert.match(original, /original/);
  const before = await stat(cache);
  assert.equal(await folder(), original);
  const after = await stat(cache);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);
  await writeFile(source, "export const replacement = 2;\n");
  assert.match(await folder(), /replacement/);
  await writeFile(path.join(root, "added.ts"), "export const added = 1;\n");
  assert.match(await folder(), /added\.ts/);
  await rename(source, renamed);
  const renamedOutput = await folder();
  assert.match(renamedOutput, /two\.ts/);
  assert.doesNotMatch(renamedOutput, /one\.ts/);
  await rm(renamed);
  assert.doesNotMatch(await folder(), /two\.ts/);
});
