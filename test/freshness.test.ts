import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ProjectIndexer } from "../src/indexer.ts";

// Pi provides TypeBox at runtime. Supply schemas only when running outside its loader.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier !== "typebox" || (error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
      const source = `export const Type = {
        Object: properties => ({ type: 'object', properties }),
        Optional: schema => schema, Integer: options => ({ type: 'integer', ...options }),
        String: () => ({ type: 'string' }), Boolean: () => ({ type: 'boolean' }),
        Union: anyOf => ({ anyOf }), Literal: value => ({ const: value }),
      };`;
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
  },
});
const { default: register } = await import("../index.ts").finally(() => hooks.deregister());
// Loaded by path so this test file is not indexed as an importer of mcp.ts.
const { createMcpHandler } = await import(pathToFileURL(path.resolve(import.meta.dirname, "../mcp.ts")).href) as {
  createMcpHandler: (defaultCwd?: string) => (msg: Record<string, unknown>) => Promise<{ result?: { content: Array<{ text: string }> } } | null>;
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-freshness-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (file: string, source: string) => {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, source);
  };
  await put("src/util.ts", "export const answer = 42;\n");
  await put("src/app.ts", 'import { answer } from "./util.js";\nexport function run() { return answer; }\n');
  await put("src/removed.ts", "export const gone = true;\n");
  await put("pkg/thing.go", "package pkg\n\nfunc target() {}\n");
  await put("pkg/caller.go", "package pkg\n\nfunc call() { target() }\n");
  return { root, put };
}

type Context = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];

function loadExtension() {
  const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  type Handler = (event: Record<string, unknown>, ctx: Context) => unknown;
  const events = new Map<string, Handler>();
  register({
    registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => commands.set(name, command),
    on: (name: string, handler: Handler) => events.set(name, handler),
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
    const result = response?.result as { content: Array<{ text: string }> };
    return result.content[0].text;
  };
}

test("Pi index tools and turn map refresh external changes like MCP", async t => {
  const { root, put } = await fixture(t);
  const ext = loadExtension();
  const ctx = ext.ctx(root);
  const mcpCall = mcp(root);
  await ext.emit("session_start", {}, ctx);

  // External delete, modify, and add without any write/edit tool callback.
  await rm(path.join(root, "src/removed.ts"));
  await put("src/util.ts", "export const answer = 43;\nexport const doubled = answer * 2;\n");
  await put("src/extra.ts", 'import { answer } from "./util.js";\nexport const extra = answer;\n');

  const folder = await ext.call("index_folder", { path: "src" }, ctx);
  assert.doesNotMatch(folder.content[0].text, /removed\.ts/);
  assert.match(folder.content[0].text, /extra\.ts/);
  assert.equal(folder.content[0].text, await mcpCall("index_folder", { path: "src" }));

  const removedDeps = await ext.call("index_deps", { path: "src/removed.ts" }, ctx);
  assert.equal((removedDeps.details as { exists: boolean }).exists, false);
  assert.equal(removedDeps.content[0].text, await mcpCall("index_deps", { path: "src/removed.ts" }));

  // Turn map must also be fresh on the next before_agent_start without a manual refresh.
  const sections: Record<string, string> = {};
  const promptGuidelines: string[] = [];
  await put("src/turn.ts", "export const turn = true;\n");
  await ext.emit("before_agent_start", { systemPromptOptions: { sections, promptGuidelines } }, ctx);
  assert.equal(sections.project_index, await mcpCall("index_overview", { maxChars: 1000 }));
  assert.equal(sections.project_index, (await ext.call("index_overview", { maxChars: 1000 }, ctx)).content[0].text);

  // Each query independently observes an external addition and matches MCP.
  await put("src/overview-marker.ts", "export const overviewMarker = true;\n");
  const overview = await ext.call("index_overview", { maxChars: 1000 }, ctx);
  assert.match(overview.content[0].text, /7 files/);
  assert.equal(overview.content[0].text, await mcpCall("index_overview", { maxChars: 1000 }));

  await put("src/folder-marker.ts", "export const folderMarker = true;\n");
  const folderMarker = await ext.call("index_folder", { path: "src" }, ctx);
  assert.match(folderMarker.content[0].text, /folder-marker\.ts/);
  assert.equal(folderMarker.content[0].text, await mcpCall("index_folder", { path: "src" }));

  await put("src/deps-marker.ts", 'import { answer } from "./util.js";\nexport const depsMarker = answer;\n');
  const deps = await ext.call("index_deps", { path: "src/util.ts", direction: "importedBy" }, ctx);
  assert.match(deps.content[0].text, /deps-marker\.ts/);
  assert.equal(deps.content[0].text, await mcpCall("index_deps", { path: "src/util.ts", direction: "importedBy" }));

  await put("pkg/refs-marker.go", "package pkg\n\nfunc refs() { target() }\n");
  const refs = await ext.call("index_refs", { path: "pkg/thing.go", symbol: "target" }, ctx);
  assert.match(refs.content[0].text, /refs-marker\.go/);
  assert.equal(refs.content[0].text, await mcpCall("index_refs", { path: "pkg/thing.go", symbol: "target" }));

  await put("src/health-marker.ts", "export const healthMarker = true;\n");
  const health = await ext.call("index_health", { maxLines: 1, topFanIn: 1 }, ctx);
  assert.match(health.content[0].text, /health-marker\.ts/);
  assert.equal(health.content[0].text, await mcpCall("index_health", { maxLines: 1, topFanIn: 1 }));
});

test("Pi queries and turn map follow git branch switches like MCP", async t => {
  const { root, put } = await fixture(t);
  const env = { ...process.env };
  const localGitVariables = execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" });
  for (const key of localGitVariables.trim().split(/\r?\n/)) delete env[key];
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, stdio: "pipe" });
  const commit = (message: string) => git(
    "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", message,
  );
  git("init", "-q", "-b", "main");
  git("add", ".");
  commit("main baseline");
  git("checkout", "-q", "-b", "feature");
  await put("src/util.ts", "export const answer = 100;\nexport const branch = 'feature';\n");
  await rm(path.join(root, "src/app.ts"));
  await put("src/feature.ts", 'import { answer } from "./util.js";\nexport const feature = answer;\n');
  git("add", "-A");
  commit("feature branch");

  const ext = loadExtension();
  const ctx = ext.ctx(root);
  const mcpCall = mcp(root);
  await ext.emit("session_start", {}, ctx);

  const checkBranch = async (expected: string, absent: string) => {
    const folder = await ext.call("index_folder", { path: "src" }, ctx);
    assert.match(folder.content[0].text, new RegExp(expected.replace(".", "\\.")));
    assert.doesNotMatch(folder.content[0].text, new RegExp(absent.replace(".", "\\.")));
    assert.equal(folder.content[0].text, await mcpCall("index_folder", { path: "src" }));
    const deps = await ext.call("index_deps", { path: "src/util.ts", direction: "importedBy" }, ctx);
    assert.match(deps.content[0].text, new RegExp(expected.replace(".", "\\.")));
    assert.equal(deps.content[0].text, await mcpCall("index_deps", { path: "src/util.ts", direction: "importedBy" }));
    const sections: Record<string, string> = {};
    await ext.emit("before_agent_start", { systemPromptOptions: { sections, promptGuidelines: [] } }, ctx);
    assert.equal(sections.project_index, await mcpCall("index_overview", { maxChars: 1000 }));
  };

  git("checkout", "-q", "feature");
  await checkBranch("feature.ts", "app.ts");
  git("checkout", "-q", "main");
  await checkBranch("app.ts", "feature.ts");
});

test("Pi queries refresh once and self-refreshing tools do not double scan", async t => {
  const { root } = await fixture(t);
  const original = ProjectIndexer.prototype.refresh;
  const calls: Array<{ root: string; force: boolean }> = [];
  ProjectIndexer.prototype.refresh = function (force = false) {
    calls.push({ root: this.root, force });
    return original.call(this, force);
  };
  t.after(() => { ProjectIndexer.prototype.refresh = original; });

  const ext = loadExtension();
  const ctx = ext.ctx(root);
  await ext.emit("session_start", {}, ctx);
  calls.length = 0;

  const single = async (label: string, run: () => Promise<unknown>) => {
    const before = calls.length;
    await run();
    assert.equal(calls.length - before, 1, `${label} should refresh once`);
    assert.deepEqual(calls.slice(before).map(call => call.force), [false], `${label} should use incremental refresh`);
  };

  await single("index_overview", () => ext.call("index_overview", {}, ctx));
  await single("index_folder", () => ext.call("index_folder", { path: "src" }, ctx));
  await single("index_deps", () => ext.call("index_deps", { path: "src/util.ts" }, ctx));
  await single("index_refs", () => ext.call("index_refs", { path: "pkg/thing.go", symbol: "target" }, ctx));
  await single("index_health", () => ext.call("index_health", { maxLines: 1 }, ctx));
  await single("before_agent_start", () => ext.emit("before_agent_start", {
    systemPromptOptions: { sections: {}, promptGuidelines: [] },
  }, ctx));

  // These tools already refresh inside their core implementation.
  await single("index_change_scope", () => ext.call("index_change_scope", { path: "src/util.ts" }, ctx));
  await single("index_flow", () => ext.call("index_flow", { from: "src/app.ts", to: "src/util.ts" }, ctx));
  await single("index_routes", () => ext.call("index_routes", { path: "/" }, ctx));
});

test("Pi tool_result callbacks keep the index current between queries", async t => {
  const { root, put } = await fixture(t);
  const ext = loadExtension();
  const ctx = ext.ctx(root);
  await ext.emit("session_start", {}, ctx);

  await put("src/callback.ts", "export const fromCallback = true;\n");
  await ext.emit("tool_result", { toolName: "write", isError: false, input: { path: "src/callback.ts" } }, ctx);
  await ext.commands.get("index-status")!.handler("", ctx);
  assert.match(ext.notices.at(-1)!.text, /6 个文件/);

  await put("src/error-callback.ts", "export const ignored = true;\n");
  await ext.emit("tool_result", { toolName: "write", isError: true, input: { path: "src/error-callback.ts" } }, ctx);
  await ext.commands.get("index-status")!.handler("", ctx);
  assert.match(ext.notices.at(-1)!.text, /6 个文件/);

  await put("src/callback.ts", "export const fromEdit = true;\n");
  await ext.emit("tool_result", { toolName: "edit", isError: false, input: { path: path.join(root, "src/callback.ts") } }, ctx);
  await ext.commands.get("index-status")!.handler("", ctx);
  assert.match(ext.notices.at(-1)!.text, /6 个文件/);

  await rm(path.join(root, "pkg/caller.go"));
  const overview = await ext.call("index_overview", {}, ctx);
  assert.match(overview.content[0].text, /5 files/);
});
