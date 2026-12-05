#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatDeps, formatFolder, formatOverview } from "./src/formatter.ts";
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
    description: "List indexed files, exports, and internal/external imports in one folder. Use '.' for the project root.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Relative folder path (e.g. 'src' or '.')." },
        cwd: { type: "string", description: "Optional project root directory (defaults to server cwd)." },
      },
    },
  },
  {
    name: "index_deps",
    description: "Show a file's or Go package directory's imports, resolved internal imports, or reverse dependents (importedBy).",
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

        // Fast incremental refresh so edits made by any coding agent are reflected automatically.
        await indexer.refresh(false);

        if (name === "index_overview") {
          const maxChars = typeof args.maxChars === "number" ? args.maxChars : undefined;
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: formatOverview(indexer, maxChars) }] } };
        }
        if (name === "index_folder") {
          const folderPath = typeof args.path === "string" ? args.path : ".";
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: formatFolder(indexer, folderPath) }] } };
        }
        if (name === "index_deps") {
          const targetPath = typeof args.path === "string" ? args.path : "";
          const dir = args.direction === "imports" || args.direction === "importedBy" ? args.direction : "both";
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: formatDeps(indexer, targetPath, dir) }] } };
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
