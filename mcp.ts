#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatDeps, formatFolder, formatOverview, formatRefs, formatRoutes } from "./src/formatter.ts";
import { analyzeHealth, formatHealth } from "./src/health.ts";
import { suggestChangeScope } from "./src/change-scope.ts";
import { findRouteClients } from "./src/api-clients.ts";
import { formatFlow, traceFlow } from "./src/flow.ts";
import { ProjectIndexer } from "./src/indexer.ts";
import { MCP_SERVER_INSTRUCTIONS, TOOL_DEFAULTS, TOOL_DESCRIPTIONS } from "./src/tool-specs.ts";

export { MCP_SERVER_INSTRUCTIONS };

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const { version } = JSON.parse(readFileSync(new URL(import.meta.url.endsWith(".ts") ? "./package.json" : "../package.json", import.meta.url), "utf8")) as { version: string };

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const CWD_PROP = { type: "string", description: "Project root directory." };

const TOOLS = [
  {
    name: "index_overview",
    annotations: READ_ONLY,
    description: TOOL_DESCRIPTIONS.index_overview,
    inputSchema: {
      type: "object",
      properties: {
        maxChars: { type: "integer", minimum: 1, default: TOOL_DEFAULTS.overviewMaxChars },
        cwd: CWD_PROP,
      },
    },
  },
  {
    name: "index_folder",
    annotations: READ_ONLY,
    description: TOOL_DESCRIPTIONS.index_folder,
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Relative folder path (e.g. 'src' or '.')." },
        offset: { type: "integer", minimum: 0, default: TOOL_DEFAULTS.folderOffset },
        limit: { type: "integer", minimum: 1, default: TOOL_DEFAULTS.folderLimit },
        maxChars: { type: "integer", minimum: 200, default: TOOL_DEFAULTS.folderMaxChars },
        includeTests: { type: "boolean", default: TOOL_DEFAULTS.folderIncludeTests },
        cwd: CWD_PROP,
      },
    },
  },
  {
    name: "index_deps",
    annotations: READ_ONLY,
    description: TOOL_DESCRIPTIONS.index_deps,
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Relative file path or Go package directory." },
        direction: { type: "string", enum: ["imports", "importedBy", "both"], default: TOOL_DEFAULTS.depsDirection },
        cwd: CWD_PROP,
      },
    },
  },
  {
    name: "index_flow",
    annotations: READ_ONLY,
    description: TOOL_DESCRIPTIONS.index_flow,
    inputSchema: {
      type: "object",
      required: ["from", "to"],
      properties: {
        from: { type: "string" },
        to: { type: "string" },
        maxPaths: { type: "integer", minimum: 1 },
        maxDepth: { type: "integer", minimum: 1 },
        cwd: CWD_PROP,
      },
    },
  },
  {
    name: "index_change_scope",
    annotations: READ_ONLY,
    description: TOOL_DESCRIPTIONS.index_change_scope,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        symbol: { type: "string" },
        route: { type: "string", pattern: "^/" },
        method: { type: "string" },
        offset: { type: "integer", minimum: 0, default: TOOL_DEFAULTS.changeScopeOffset },
        impactLimit: { type: "integer", minimum: 1, maximum: TOOL_DEFAULTS.changeScopeMaxImpactLimit, default: TOOL_DEFAULTS.changeScopeImpactLimit },
        cwd: CWD_PROP,
      },
    },
  },
  {
    name: "index_routes",
    annotations: READ_ONLY,
    description: TOOL_DESCRIPTIONS.index_routes,
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", pattern: "^/" },
        method: { type: "string" },
        cwd: CWD_PROP,
      },
    },
  },
  {
    name: "index_refs",
    annotations: READ_ONLY,
    description: TOOL_DESCRIPTIONS.index_refs,
    inputSchema: {
      type: "object",
      required: ["path", "symbol"],
      properties: {
        path: { type: "string", description: "Go file path or package directory." },
        symbol: { type: "string" },
        kind: { type: "string", enum: ["references", "implementations"], default: TOOL_DEFAULTS.refsKind },
        receiver: { type: "string" },
        cwd: CWD_PROP,
      },
    },
  },
  {
    name: "index_health",
    annotations: READ_ONLY,
    description: TOOL_DESCRIPTIONS.index_health,
    inputSchema: {
      type: "object",
      properties: {
        maxLines: { type: "integer", minimum: 1, default: TOOL_DEFAULTS.healthMaxLines },
        topFanIn: { type: "integer", minimum: 1, default: TOOL_DEFAULTS.healthTopFanIn },
        includeTests: { type: "boolean", default: TOOL_DEFAULTS.healthIncludeTests },
        maxCycles: { type: "integer", minimum: 1, default: TOOL_DEFAULTS.healthMaxCycles },
        cwd: CWD_PROP,
      },
    },
  },
  {
    name: "index_refresh",
    description: TOOL_DESCRIPTIONS.index_refresh,
    inputSchema: {
      type: "object",
      properties: {
        force: { type: "boolean", default: TOOL_DEFAULTS.refreshForce },
        cwd: CWD_PROP,
      },
    },
  },
];

function toolResult(text: string, isError = false) {
  const content = [{ type: "text", text }];
  return isError ? { content, isError: true } : { content };
}

async function runTool(indexer: ProjectIndexer, name: string, args: Record<string, unknown>): Promise<ReturnType<typeof toolResult>> {
  if (name === "index_refresh") {
    const stats = await indexer.refresh(Boolean(args.force));
    return toolResult(`Indexed ${stats.totalFiles} files (${stats.updated} updated, ${stats.removed} removed) in ${stats.elapsedMs} ms.`);
  }

  if (name === "index_change_scope") {
    return toolResult(JSON.stringify(await suggestChangeScope(indexer, args), null, 2));
  }

  // Route queries and flow tracing refresh the index themselves.
  if (name !== "index_routes" && name !== "index_flow") await indexer.refresh(false);
  switch (name) {
    case "index_health": {
      const report = await analyzeHealth(indexer, {
        maxLines: typeof args.maxLines === "number" ? args.maxLines : undefined,
        topFanIn: typeof args.topFanIn === "number" ? args.topFanIn : undefined,
        includeTests: typeof args.includeTests === "boolean" ? args.includeTests : undefined,
        maxCycles: typeof args.maxCycles === "number" ? args.maxCycles : undefined,
      });
      return toolResult(formatHealth(report));
    }
    case "index_overview": {
      const maxChars = typeof args.maxChars === "number" ? args.maxChars : undefined;
      return toolResult(formatOverview(indexer, maxChars));
    }
    case "index_folder": {
      const folderPath = typeof args.path === "string" ? args.path : ".";
      const options = {
        offset: typeof args.offset === "number" ? args.offset : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
        maxChars: typeof args.maxChars === "number" ? args.maxChars : undefined,
        includeTests: typeof args.includeTests === "boolean" ? args.includeTests : undefined,
      };
      return toolResult(formatFolder(indexer, folderPath, options));
    }
    case "index_deps": {
      const targetPath = typeof args.path === "string" ? args.path : "";
      const dir = args.direction === "imports" || args.direction === "importedBy" ? args.direction : "both";
      return toolResult(formatDeps(indexer, targetPath, dir));
    }
    case "index_flow": {
      return toolResult(formatFlow(await traceFlow(indexer, {
        from: typeof args.from === "string" ? args.from : "",
        to: typeof args.to === "string" ? args.to : "",
        maxPaths: typeof args.maxPaths === "number" ? args.maxPaths : undefined,
        maxDepth: typeof args.maxDepth === "number" ? args.maxDepth : undefined,
      })));
    }
    case "index_routes": {
      const target = typeof args.path === "string" ? args.path : "";
      const method = typeof args.method === "string" ? args.method : undefined;
      const routes = await indexer.getRoutes(target, method);
      const clients = await findRouteClients(indexer, target, method);
      return toolResult(formatRoutes(target, routes, clients));
    }
    case "index_refs": {
      const result = await indexer.getReferences(typeof args.path === "string" ? args.path : "", typeof args.symbol === "string" ? args.symbol : "", {
        kind: args.kind === "implementations" ? "implementations" : "references",
        receiver: typeof args.receiver === "string" ? args.receiver : undefined,
      });
      return toolResult(formatRefs(result));
    }
    default:
      return toolResult(`Unknown tool: ${name}`, true);
  }
}

export function createMcpHandler(defaultCwd = process.cwd()) {
  const indexers = new Map<string, Promise<ProjectIndexer>>();

  function forCwd(cwd?: string): Promise<ProjectIndexer> {
    const root = path.resolve(cwd || defaultCwd);
    const existing = indexers.get(root);
    if (existing) return existing;
    const indexer = new ProjectIndexer(root);
    const ready = indexer.loadCache().then(() => indexer).catch(error => {
      indexers.delete(root);
      throw error;
    });
    indexers.set(root, ready);
    return ready;
  }

  return async function handleMessage(msg: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const isNotification = msg.id === undefined;
    const id = msg.id ?? null;

    if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
      return null;
    }

    if (msg.method === "initialize") {
      const protocolVersion = typeof msg.params?.protocolVersion === "string"
        ? msg.params.protocolVersion
        : "2024-11-05";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "pi-orange-peel", version },
          instructions: MCP_SERVER_INSTRUCTIONS,
        },
      };
    }

    if (msg.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (msg.method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    }

    if (msg.method === "tools/call") {
      const name = typeof msg.params?.name === "string" ? msg.params.name : "";
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      const cwd = typeof args.cwd === "string" && args.cwd ? args.cwd : undefined;
      try {
        const indexer = await forCwd(cwd);
        const result = await runTool(indexer, name, args);
        return { jsonrpc: "2.0", id, result };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { jsonrpc: "2.0", id, result: toolResult(`Error: ${message}`, true) };
      }
    }

    if (isNotification) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    };
  };
}

function parseCwdArg(argv: string[]): string {
  const idx = argv.indexOf("--cwd");
  if (idx !== -1 && argv[idx + 1]) return path.resolve(argv[idx + 1]);
  return process.cwd();
}

function startStdioServer() {
  const handle = createMcpHandler(parseCwdArg(process.argv.slice(2)));
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      try {
        const msg = JSON.parse(trimmed) as JsonRpcRequest;
        const response = await handle(msg);
        if (response) process.stdout.write(JSON.stringify(response) + "\n");
      } catch {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }) + "\n");
      }
    });
  });
}

function isMainScript(entry: string | undefined): boolean {
  if (!entry || entry === "-") return false;
  try {
    return realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

if (isMainScript(process.argv[1])) {
  startStdioServer();
}
