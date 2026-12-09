import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { buildIndexGuideline, exportMarkdown, formatDeps, formatFolder, formatOverview, formatRefs, formatRoutes } from "./src/formatter.ts";
import { analyzeHealth, formatHealth } from "./src/health.ts";
import { changeScopeDescription, suggestChangeScope } from "./src/change-scope.ts";
import { findRouteClients } from "./src/api-clients.ts";
import { flowToolDescription, formatFlow, traceFlow } from "./src/flow.ts";
import { ProjectIndexer } from "./src/indexer.ts";
import { cleanLegacyIndex } from "./scripts/clean-legacy-index.mjs";

function toolResult<T>(text: string, details: T) {
  return { content: [{ type: "text" as const, text }], details };
}

export default function (pi: ExtensionAPI) {
  const indexers = new Map<string, Promise<ProjectIndexer>>();
  function forCwd(cwd: string): Promise<ProjectIndexer> {
    const root = path.resolve(cwd);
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

  pi.registerTool({
    name: "index_overview",
    label: "Project overview",
    description: "Summarize indexed files, languages, folders, and folder dependencies.",
    parameters: Type.Object({ maxChars: Type.Optional(Type.Integer({ minimum: 1 })) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const indexer = await forCwd(ctx.cwd);
      return toolResult(formatOverview(indexer, params.maxChars), {
        totalFiles: Object.keys(indexer.getCache().files).length,
        folders: indexer.getFolders().length,
      });
    },
  });

  pi.registerTool({
    name: "index_folder",
    label: "Indexed folder",
    description: "Bounded, paginated summary of a folder's production files, exports, and internal imports (default <=4000 chars, tests collapsed). Prefer grep for specific symbol or text search.",
    parameters: Type.Object({
      path: Type.String(),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      limit: Type.Optional(Type.Integer({ minimum: 1 })),
      maxChars: Type.Optional(Type.Integer({ minimum: 200 })),
      includeTests: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const indexer = await forCwd(ctx.cwd);
      return toolResult(formatFolder(indexer, params.path, params), { path: params.path });
    },
  });

  pi.registerTool({
    name: "index_deps",
    label: "File dependencies",
    description: "Show a file's or Go package's resolved internal imports and reverse dependents (importedBy). Best for impact analysis, path aliases, workspaces, and Go packages.",
    parameters: Type.Object({
      path: Type.String(),
      direction: Type.Optional(Type.Union([Type.Literal("imports"), Type.Literal("importedBy"), Type.Literal("both")])),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const indexer = await forCwd(ctx.cwd);
      const direction = params.direction ?? "both";
      return toolResult(formatDeps(indexer, params.path, direction), indexer.getDependencies(params.path, direction));
    },
  });

  pi.registerTool({
    name: "index_flow",
    label: "Dependency flow",
    description: flowToolDescription,
    parameters: Type.Object({
      from: Type.String(),
      to: Type.String(),
      maxPaths: Type.Optional(Type.Integer({ minimum: 1 })),
      maxDepth: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const indexer = await forCwd(ctx.cwd);
      const result = await traceFlow(indexer, params);
      return toolResult(formatFlow(result), result);
    },
  });

  pi.registerTool({
    name: "index_change_scope",
    label: "Suggest change scope",
    description: changeScopeDescription,
    parameters: Type.Object({
      path: Type.Optional(Type.String()),
      symbol: Type.Optional(Type.String()),
      route: Type.Optional(Type.String()),
      method: Type.Optional(Type.String()),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      impactLimit: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const result = await suggestChangeScope(await forCwd(ctx.cwd), params);
      return toolResult(JSON.stringify(result, null, 2), result);
    },
  });

  pi.registerTool({
    name: "index_routes",
    label: "Application routes",
    description: "Find static web route declarations AND frontend HTTP/navigation callers (fetch, axios, router.push, Link) by URL path and optional HTTP method.",
    parameters: Type.Object({ path: Type.String(), method: Type.Optional(Type.String()) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const indexer = await forCwd(ctx.cwd);
      const routes = await indexer.getRoutes(params.path, params.method);
      const clients = await findRouteClients(indexer, params.path, params.method);
      return toolResult(formatRoutes(params.path, routes, clients), { routes });
    },
  });

  pi.registerTool({
    name: "index_refs",
    label: "Symbol references",
    description: "Find where a Go symbol is declared and used: same-package references, qualified uses in importing packages, method calls matched by name, or candidate implementations of an interface. Pass a Go file path or package directory and the symbol name.",
    parameters: Type.Object({
      path: Type.String(),
      symbol: Type.String(),
      kind: Type.Optional(Type.Union([Type.Literal("references"), Type.Literal("implementations")])),
      receiver: Type.Optional(Type.String()),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const indexer = await forCwd(ctx.cwd);
      const result = await indexer.getReferences(params.path, params.symbol, params);
      return toolResult(formatRefs(result), result);
    },
  });

  pi.registerTool({
    name: "index_health",
    label: "Project health",
    description: "Deterministic 0-token architecture health check: circular file/folder dependencies, high fan-in hotspots, and large files (>=maxLines). Use when auditing architecture, cycles, refactoring risk, or oversized files.",
    parameters: Type.Object({
      maxLines: Type.Optional(Type.Integer({ minimum: 1 })),
      topFanIn: Type.Optional(Type.Integer({ minimum: 1 })),
      includeTests: Type.Optional(Type.Boolean()),
      maxCycles: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const indexer = await forCwd(ctx.cwd);
      const report = await analyzeHealth(indexer, params);
      return toolResult(formatHealth(report), report);
    },
  });

  pi.registerTool({
    name: "index_refresh",
    label: "Refresh project index",
    description: "Refresh the project index. Set force to analyze every eligible file again.",
    parameters: Type.Object({ force: Type.Optional(Type.Boolean()) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const stats = await (await forCwd(ctx.cwd)).refresh(params.force);
      return toolResult(`Indexed ${stats.totalFiles} files (${stats.updated} updated, ${stats.removed} removed) in ${stats.elapsedMs} ms.`, stats);
    },
  });

  pi.registerCommand("index-refresh", {
    description: "Refresh the project index (use --force to reanalyze all files)",
    async handler(args, ctx) {
      try {
        const stats = await (await forCwd(ctx.cwd)).refresh(args.trim().split(/\s+/).includes("--force"));
        ctx.ui.notify(`项目索引共 ${stats.totalFiles} 个文件，更新 ${stats.updated} 个，移除 ${stats.removed} 个。`, "info");
      } catch (error) {
        ctx.ui.notify(`项目索引刷新失败。${String(error)}`, "warning");
      }
    },
  });

  pi.registerCommand("index-status", {
    description: "Show project index counts and cache location",
    async handler(_args, ctx) {
      try {
        const indexer = await forCwd(ctx.cwd);
        ctx.ui.notify(`项目索引共 ${Object.keys(indexer.getCache().files).length} 个文件，${indexer.getFolders().length} 个目录。缓存位于 ${indexer.cachePath}`, "info");
      } catch (error) {
        ctx.ui.notify(`项目索引状态读取失败。${String(error)}`, "warning");
      }
    },
  });

  pi.registerCommand("index-health", {
    description: "Run a 0-token architecture health check (circular deps, high fan-in hotspots, large files)",
    async handler(_args, ctx) {
      const indexer = await forCwd(ctx.cwd);
      await indexer.refresh(false);
      const report = await analyzeHealth(indexer);
      ctx.ui.notify(formatHealth(report), "info");
    },
  });

  pi.registerCommand("index-export", {
    description: "Export the project index to a new Markdown file (default PROJECT_INDEX.md)",
    async handler(args, ctx) {
      const target = path.resolve(ctx.cwd, args.trim() || "PROJECT_INDEX.md");
      try {
        await writeFile(target, exportMarkdown(await forCwd(ctx.cwd)), { encoding: "utf8", flag: "wx" });
        ctx.ui.notify(`项目索引已导出至 ${target}`, "info");
      } catch (error) {
        ctx.ui.notify(`项目索引导出失败。${String(error)}`, "warning");
      }
    },
  });

  pi.registerCommand("index-clean-legacy", {
    description: "Clean legacy intrusive PROJECT_INDEX/FOLDER_INDEX files and top headers (dry-run by default; pass --apply, --include-configs)",
    async handler(args, ctx) {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const apply = tokens.includes("--apply");
      const includeConfigs = tokens.includes("--include-configs");
      try {
        const report = await cleanLegacyIndex(ctx.cwd, { apply, includeConfigs });
        const total = report.indexFiles.length + report.headerFiles.length + (includeConfigs ? report.configFiles.length : 0);
        if (apply) {
          if (total > 0) await (await forCwd(ctx.cwd)).refresh(false);
          ctx.ui.notify(
            `已清理旧索引：删除 ${report.indexFiles.length} 个静态索引文件，剥离 ${report.headerFiles.length} 个源码文件头，${includeConfigs ? `删除 ${report.configFiles.length} 个旧配置文件` : `保留 ${report.configFiles.length} 个旧配置文件（加 --include-configs 可删除）`}。`,
            "info",
          );
        } else {
          ctx.ui.notify(
            `[预览] 发现 ${report.indexFiles.length} 个静态索引文件、${report.headerFiles.length} 个含旧文件头源码、${report.configFiles.length} 个旧配置文件。确认后执行 /index-clean-legacy --apply。`,
            "info",
          );
        }
      } catch (error) {
        ctx.ui.notify(`清理旧索引失败。${String(error)}`, "warning");
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      await (await forCwd(ctx.cwd)).refresh(false);
    } catch (error) {
      ctx.ui.notify(`项目索引初始化失败。${String(error)}`, "warning");
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.isError || (event.toolName !== "write" && event.toolName !== "edit")) return;
    const file = event.input?.path;
    if (typeof file !== "string" || !file) return;
    try {
      await (await forCwd(ctx.cwd)).updateFile(path.resolve(ctx.cwd, file));
    } catch {
      // Indexing must leave the original tool result intact.
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const sections = event.systemPromptOptions?.sections;
    if (!sections) return;
    try {
      const indexer = await forCwd(ctx.cwd);
      const hasFiles = Object.keys(indexer.getCache().files).length > 0;
      if (hasFiles) {
        sections.project_index = formatOverview(indexer, 1000);
        const guideline = buildIndexGuideline(indexer);
        const guidelines = event.systemPromptOptions?.promptGuidelines;
        if (guideline && Array.isArray(guidelines) && !guidelines.includes(guideline)) {
          guidelines.push(guideline);
        }
      } else {
        delete sections.project_index;
      }
    } catch {
      // Pi can start the turn without an index.
    }
  });
}
