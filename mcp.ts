#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatDeps, formatFolder, formatOverview, formatRefs, formatRoutes } from "./src/formatter.ts";
import { analyzeHealth, formatHealth } from "./src/health.ts";
import { changeScopeDescription, suggestChangeScope } from "./src/change-scope.ts";
import { findRouteClients } from "./src/api-clients.ts";
import { flowToolDescription, formatFlow, traceFlow } from "./src/flow.ts";
import { ProjectIndexer } from "./src/indexer.ts";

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

export const MCP_SERVER_INSTRUCTIONS =
  "Use index_change_scope first to scope changes, find symbol callers and impacted tests, trace multi-hop impact, and assess file or folder cycle risk. One call returns verified source snippets and an impact graph. " +
  "Use index_health for repo-wide cycles, top fan-in hotspots, and large files. Use index_routes for URL routes, index_deps for direct imports and importedBy, index_flow for shortest dependency paths between two files or symbols, and index_overview or index_folder for orientation. " +
  "Trust orange-peel's deterministic graph and source snippets. Do not rerun grep or shell scripts to recount or re-verify static imports or cycles unless a file is flagged stale or dynamic loads or re-exports apply.";

const TOOLS = [
  {
    name: "index_overview",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Summarize indexed files, languages, top-level folders, key exports, and folder dependencies.",
    inputSchema: {
      type: "object",
      properties: {
        maxChars: { type: "integer", minimum: 1, description: "Optional max characters for the summary (default 2500)." },
        cwd: { type: "string", description: "Optional project root directory (defaults to server cwd)." },
      },
    },
  },
  {
    name: "index_folder",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Bounded, paginated summary of a folder's production files, exports, and internal imports (default <=4000 chars, tests collapsed). Prefer grep for specific symbol or text search.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Relative folder path (e.g. 'src' or '.')." },
        offset: { type: "integer", minimum: 0, description: "Optional 0-based file offset for pagination (default 0)." },
        limit: { type: "integer", minimum: 1, description: "Optional max files to include per page (default 25)." },
        maxChars: { type: "integer", minimum: 200, description: "Optional max output characters (default 4000)." },
        includeTests: { type: "boolean", description: "Expand test files instead of collapsing them (default false)." },
        cwd: { type: "string", description: "Optional project root directory (defaults to server cwd)." },
      },
    },
  },
  {
    name: "index_deps",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Show a file's or Go package directory's resolved internal imports and reverse dependents (importedBy). Best for impact analysis, path aliases, workspaces, and Go packages.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Relative file path or Go package directory." },
        direction: { type: "string", enum: ["imports", "importedBy", "both"], description: "Query direction (default 'both')." },
        cwd: { type: "string", description: "Optional project root directory (defaults to server cwd)." },
      },
    },
  },
  {
    name: "index_flow",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: flowToolDescription,
    inputSchema: {
      type: "object",
      required: ["from", "to"],
      properties: {
        from: { type: "string" },
        to: { type: "string" },
        maxPaths: { type: "integer", minimum: 1 },
        maxDepth: { type: "integer", minimum: 1 },
        cwd: { type: "string", description: "Optional project root directory (defaults to server cwd)." },
      },
    },
  },
  {
    name: "index_change_scope",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: changeScopeDescription,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Exact repository-relative indexed file path." },
        symbol: { type: "string", description: "Exact indexed declaration or export name." },
        route: { type: "string", description: "Static URL path, e.g. /api/posts/42." },
        method: { type: "string", description: "Optional HTTP method when route is supplied." },
        offset: { type: "integer", minimum: 0, description: "Use nextOffset from the previous result with the same selectors." },
        impactLimit: { type: "integer", minimum: 1, description: "Max items for impact arrays (default 20, max 200)." },
        cwd: { type: "string", description: "Optional project root directory (defaults to server cwd)." },
      },
    },
  },
  {
    name: "index_routes",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Find static web route declarations AND frontend HTTP/navigation callers (fetch, axios, router.push, Link) by URL path and optional HTTP method.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "URL path beginning with /, e.g. /api/posts/42." },
        method: { type: "string", description: "Optional HTTP method, e.g. GET or POST." },
        cwd: { type: "string", description: "Optional project root directory (defaults to server cwd)." },
      },
    },
  },
  {
    name: "index_refs",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Find where a Go symbol is declared and used: same-package references, qualified uses in importing packages, method calls matched by name, or candidate implementations of an interface.",
    inputSchema: {
      type: "object",
      required: ["path", "symbol"],
      properties: {
        path: { type: "string", description: "Go file path or Go package directory that declares the symbol." },
        symbol: { type: "string", description: "Symbol name: function, method, type, variable, or constant." },
        kind: { type: "string", enum: ["references", "implementations"], description: "references (default) lists uses; implementations lists types that provide every method of an interface." },
        receiver: { type: "string", description: "Optional receiver type name to select one method among several with the same name." },
        cwd: { type: "string", description: "Optional project root directory (defaults to server cwd)." },
      },
    },
  },
  {
    name: "index_health",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Deterministic 0-token architecture health check: circular file/folder dependencies, high fan-in hotspots, and large files (>=maxLines). Use when auditing architecture, cycles, refactoring risk, or oversized files.",
    inputSchema: {
      type: "object",
      properties: {
        maxLines: { type: "integer", minimum: 1 },
        topFanIn: { type: "integer", minimum: 1 },
        includeTests: { type: "boolean" },
        maxCycles: { type: "integer", minimum: 1 },
        cwd: { type: "string", description: "Optional project root directory (defaults to server cwd)." },
      },
    },
  },
  {
    name: "index_refresh",
    description: "Refresh the project index. Set force=true to reanalyze every eligible file.",
    inputSchema: {
      type: "object",
      properties: {
        force: { type: "boolean", description: "Reanalyze all files ignoring cached mtime/size." },
        cwd: { type: "string", description: "Optional project root directory (defaults to server cwd)." },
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
