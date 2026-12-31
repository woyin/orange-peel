#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatDeps, formatFolder, formatOverview, formatRefs, formatRoutes } from "./src/formatter.ts";
import { analyzeHealth, formatHealth } from "./src/health.ts";
import { queryScope } from "./src/change-scope.ts";
import { findRouteClients } from "./src/api-clients.ts";
import { formatFlow, traceFlow } from "./src/flow.ts";
import { queryImpact } from "./src/agent-impact.ts";
import { querySearch } from "./src/agent-search.ts";
import { queryHistory } from "./src/agent-history.ts";
import { ProjectIndexer } from "./src/indexer.ts";
import { MCP_SERVER_INSTRUCTIONS, SCOPE_DETAIL_VALUES, TOOL_DEFAULTS, TOOL_DESCRIPTIONS } from "./src/tool-specs.ts";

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
        impactOffset: { type: "integer", minimum: 0, description: "Resume impact and moduleOnly lists at impactNextOffset. Restart if snapshot changes." },
        impactLimit: { type: "integer", minimum: 1, maximum: TOOL_DEFAULTS.changeScopeMaxImpactLimit, default: TOOL_DEFAULTS.changeScopeImpactLimit },
        detail: { type: "string", enum: [...SCOPE_DETAIL_VALUES], default: TOOL_DEFAULTS.changeScopeDetail },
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
  {
    name: "index_impact",
    annotations: READ_ONLY,
    description: TOOL_DESCRIPTIONS.index_impact,
    inputSchema: {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" }, minItems: 1 },
        base: { type: "string" },
        explain: { type: "boolean", default: TOOL_DEFAULTS.impactExplain },
        symbolWave: { type: "boolean", default: TOOL_DEFAULTS.impactSymbolWave },
        limit: { type: "integer", minimum: 1, maximum: TOOL_DEFAULTS.impactMaxLimit, default: TOOL_DEFAULTS.impactLimit },
        testList: { type: "string" },
        coverageMap: { type: "string" },
        coverageFunction: { type: "string" },
        cwd: CWD_PROP,
      },
    },
  },
  {
    name: "index_search",
    annotations: READ_ONLY,
    description: TOOL_DESCRIPTIONS.index_search,
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: TOOL_DEFAULTS.searchMaxLimit, default: TOOL_DEFAULTS.searchLimit },
        cwd: CWD_PROP,
      },
    },
  },
  {
    name: "index_history",
    annotations: READ_ONLY,
    description: TOOL_DESCRIPTIONS.index_history,
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string" },
        base: { type: "string", default: TOOL_DEFAULTS.historyBase },
        limit: { type: "integer", minimum: 1, maximum: TOOL_DEFAULTS.historyMaxLimit, default: TOOL_DEFAULTS.historyLimit },
        cwd: CWD_PROP,
      },
    },
  },
];

function toolResult(text: string, isError = false) {
  const content = [{ type: "text", text }];
  return isError ? { content, isError: true } : { content };
}

type ToolArgs = Record<string, unknown>;
const stringArg = (args: ToolArgs, key: string, fallback = "") => typeof args[key] === "string" ? args[key] as string : fallback;
const optionalString = (args: ToolArgs, key: string) => typeof args[key] === "string" ? args[key] as string : undefined;
const numberArg = (args: ToolArgs, key: string) => typeof args[key] === "number" ? args[key] as number : undefined;
const booleanArg = (args: ToolArgs, key: string) => typeof args[key] === "boolean" ? args[key] as boolean : undefined;

function healthArgs(args: ToolArgs) {
  return {
    maxLines: numberArg(args, "maxLines"),
    topFanIn: numberArg(args, "topFanIn"),
    includeTests: booleanArg(args, "includeTests"),
    maxCycles: numberArg(args, "maxCycles"),
  };
}

function folderArgs(args: ToolArgs) {
  return {
    offset: numberArg(args, "offset"),
    limit: numberArg(args, "limit"),
    maxChars: numberArg(args, "maxChars"),
    includeTests: booleanArg(args, "includeTests"),
  };
}

function flowArgs(args: ToolArgs) {
  return {
    from: stringArg(args, "from"),
    to: stringArg(args, "to"),
    maxPaths: numberArg(args, "maxPaths"),
    maxDepth: numberArg(args, "maxDepth"),
  };
}

function refsArgs(args: ToolArgs) {
  return {
    kind: args.kind === "implementations" ? "implementations" as const : "references" as const,
    receiver: optionalString(args, "receiver"),
  };
}

async function routeTool(indexer: ProjectIndexer, name: string, args: ToolArgs): Promise<ReturnType<typeof toolResult>> {
  switch (name) {
    case "index_health":
      return toolResult(formatHealth(await analyzeHealth(indexer, healthArgs(args))));
    case "index_overview":
      return toolResult(formatOverview(indexer, numberArg(args, "maxChars")));
    case "index_folder":
      return toolResult(formatFolder(indexer, stringArg(args, "path", "."), folderArgs(args)));
    case "index_deps": {
      const dir = args.direction === "imports" || args.direction === "importedBy" ? args.direction : "both";
      return toolResult(formatDeps(indexer, stringArg(args, "path"), dir));
    }
    case "index_flow":
      return toolResult(formatFlow(await traceFlow(indexer, flowArgs(args))));
    case "index_routes": {
      const target = stringArg(args, "path");
      const method = optionalString(args, "method");
      const routes = await indexer.getRoutes(target, method);
      const clients = await findRouteClients(indexer, target, method);
      return toolResult(formatRoutes(target, routes, clients));
    }
    case "index_refs":
      return toolResult(formatRefs(await indexer.getReferences(stringArg(args, "path"), stringArg(args, "symbol"), refsArgs(args))));
    case "index_search":
      return toolResult(JSON.stringify(await querySearch(indexer, args), null, 2));
    default:
      return toolResult(`Unknown tool: ${name}`, true);
  }
}

async function runTool(indexer: ProjectIndexer, name: string, args: ToolArgs): Promise<ReturnType<typeof toolResult>> {
  if (name === "index_refresh") {
    const stats = await indexer.refresh(Boolean(args.force));
    return toolResult(`Indexed ${stats.totalFiles} files (${stats.updated} updated, ${stats.removed} removed) in ${stats.elapsedMs} ms.`);
  }
  if (name === "index_change_scope") {
    return toolResult(JSON.stringify(await queryScope(indexer, args), null, 2));
  }
  if (name === "index_impact") {
    // queryImpact refreshes the index itself; refreshing here would scan twice.
    return toolResult(JSON.stringify(await queryImpact(indexer, args), null, 2));
  }
  if (name === "index_history") {
    // History reads Git only, so it neither needs nor triggers an index scan.
    return toolResult(JSON.stringify(await queryHistory(indexer, args), null, 2));
  }
  // Route queries and flow tracing refresh the index themselves; search needs one incremental refresh.
  if (name !== "index_routes" && name !== "index_flow") await indexer.refresh(false);
  return routeTool(indexer, name, args);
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
