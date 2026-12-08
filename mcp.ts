#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatDeps, formatFolder, formatOverview, formatRefs, formatRoutes } from "./src/formatter.ts";
import { analyzeHealth, formatHealth } from "./src/health.ts";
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

const TOOLS = [
  {
    name: "index_overview",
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
    name: "index_routes",
    description: "Find static web route candidates by URL path and optional HTTP method.",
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
        if (name === "index_refresh") {
          const stats = await indexer.refresh(Boolean(args.force));
          const text = `Indexed ${stats.totalFiles} files (${stats.updated} updated, ${stats.removed} removed) in ${stats.elapsedMs} ms.`;
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } };
        }

        // Route queries refresh through getRoutes so both entry points see filesystem edits.
        if (name !== "index_routes") await indexer.refresh(false);

        if (name === "index_health") {
          const options = {
            maxLines: typeof args.maxLines === "number" ? args.maxLines : undefined,
            topFanIn: typeof args.topFanIn === "number" ? args.topFanIn : undefined,
            includeTests: typeof args.includeTests === "boolean" ? args.includeTests : undefined,
            maxCycles: typeof args.maxCycles === "number" ? args.maxCycles : undefined,
          };
          const report = await analyzeHealth(indexer, options);
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: formatHealth(report) }] } };
        }
        if (name === "index_overview") {
          const maxChars = typeof args.maxChars === "number" ? args.maxChars : undefined;
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: formatOverview(indexer, maxChars) }] } };
        }
        if (name === "index_folder") {
          const folderPath = typeof args.path === "string" ? args.path : ".";
          const options = {
            offset: typeof args.offset === "number" ? args.offset : undefined,
            limit: typeof args.limit === "number" ? args.limit : undefined,
            maxChars: typeof args.maxChars === "number" ? args.maxChars : undefined,
            includeTests: typeof args.includeTests === "boolean" ? args.includeTests : undefined,
          };
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: formatFolder(indexer, folderPath, options) }] } };
        }
        if (name === "index_deps") {
          const targetPath = typeof args.path === "string" ? args.path : "";
          const dir = args.direction === "imports" || args.direction === "importedBy" ? args.direction : "both";
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: formatDeps(indexer, targetPath, dir) }] } };
        }
        if (name === "index_routes") {
          const target = typeof args.path === "string" ? args.path : "";
          const routes = await indexer.getRoutes(target, typeof args.method === "string" ? args.method : undefined);
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: formatRoutes(target, routes) }] } };
        }
        if (name === "index_refs") {
          const result = await indexer.getReferences(typeof args.path === "string" ? args.path : "", typeof args.symbol === "string" ? args.symbol : "", {
            kind: args.kind === "implementations" ? "implementations" : "references",
            receiver: typeof args.receiver === "string" ? args.receiver : undefined,
          });
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: formatRefs(result) }] } };
        }

        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true },
        };
      } catch (error) {
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: `Error: ${error instanceof Error ? error.message : String(error)}` }], isError: true },
        };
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
