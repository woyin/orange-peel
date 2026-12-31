import { stripComments } from "./src/analyzer.ts";
import { createScopeSourceReader } from "./src/scope-symbols.ts";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { buildIndexGuideline, exportMarkdown, formatDeps, formatFolder, formatOverview, formatRefs, formatRoutes } from "./src/formatter.ts";
import { analyzeHealth, formatHealth, isTestFile } from "./src/health.ts";
import { queryScope } from "./src/change-scope.ts";
import { findRouteClients } from "./src/api-clients.ts";
import { formatFlow, traceFlow } from "./src/flow.ts";
import { queryImpact } from "./src/agent-impact.ts";
import { querySearch } from "./src/agent-search.ts";
import { queryHistory } from "./src/agent-history.ts";
import { SCOPE_DETAIL_VALUES, TOOL_DEFAULTS, TOOL_DESCRIPTIONS } from "./src/tool-specs.ts";
import { ProjectIndexer } from "./src/indexer.ts";
import { cleanLegacyIndex } from "./scripts/clean-legacy-index.mjs";

export async function declarationMap(indexer: ProjectIndexer, prompt: string) {
  if (!/(?:定位|定义|声明|在哪|\b(?:locate|declared|declaration|defined|definition)\b)/i.test(prompt)) return;
  if (/`[^`]+`|[a-z\d][A-Z]|\w_\w/.test(prompt)) return;
  const files = Object.values(indexer.getCache().files).filter(file =>
    file.path.startsWith("src/") && !isTestFile(file.path) && !/\.d\.[cm]?ts$/.test(file.path) &&
    (file.language === "JavaScript" || file.language === "TypeScript"));
  if (!files.length || files.length > 40 || files.reduce((sum, file) => sum + file.size, 0) > 256 * 1024) return;
  const read = createScopeSourceReader(indexer.root);
  const rows = ["JS/TS value declarations (partial, name:line)"];
  for (const file of files) {
    const raw = await read(file);
    if (!raw) continue;
    const { text, literals } = stripComments(raw, file.language);
    const names = [];
    let offset = 0;
    for (const [i, line] of text.split("\n").entries()) {
      const match = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|const|class|enum)\s+([\w$]+)/.exec(line);
      if (match && !literals[offset]) names.push(`${match[1]}:${i + 1}`);
      offset += line.length + 1;
    }
    if (names.length) rows.push(`${file.path} ${names.join(" ")}`);
  }
  if (rows.length > 1 && rows.join("\n").length <= 2000) return rows.join("\n");
}

function toolResult<T>(text: string, details: T) {
  return { content: [{ type: "text" as const, text }], details };
}

type ContextMode = "off" | "guidance" | "map" | "full";

function contextMode(): ContextMode {
  const value = process.env.ORANGE_PEEL_CONTEXT?.trim().toLowerCase();
  return value === "off" || value === "guidance" || value === "map" || value === "full" ? value : "full";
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
  /** Queries that read the cache directly must refresh first; self-refreshing tools use forCwd. */
  async function freshIndexer(cwd: string): Promise<ProjectIndexer> {
    const indexer = await forCwd(cwd);
    await indexer.refresh(false);
    return indexer;
  }

  pi.registerTool({
    name: "index_overview",
    label: "Project overview",
    description: TOOL_DESCRIPTIONS.index_overview,
    parameters: Type.Object({ maxChars: Type.Optional(Type.Integer({ minimum: 1, default: TOOL_DEFAULTS.overviewMaxChars })) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const indexer = await freshIndexer(ctx.cwd);
      return toolResult(formatOverview(indexer, params.maxChars), {
        totalFiles: Object.keys(indexer.getCache().files).length,
        folders: indexer.getFolders().length,
      });
    },
  });

  pi.registerTool({
    name: "index_folder",
    label: "Indexed folder",
    description: TOOL_DESCRIPTIONS.index_folder,
    parameters: Type.Object({
      path: Type.String(),
      offset: Type.Optional(Type.Integer({ minimum: 0, default: TOOL_DEFAULTS.folderOffset })),
      limit: Type.Optional(Type.Integer({ minimum: 1, default: TOOL_DEFAULTS.folderLimit })),
      maxChars: Type.Optional(Type.Integer({ minimum: 200, default: TOOL_DEFAULTS.folderMaxChars })),
      includeTests: Type.Optional(Type.Boolean({ default: TOOL_DEFAULTS.folderIncludeTests })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const indexer = await freshIndexer(ctx.cwd);
      return toolResult(formatFolder(indexer, params.path, params), { path: params.path });
    },
  });

  pi.registerTool({
    name: "index_deps",
    label: "File dependencies",
    description: TOOL_DESCRIPTIONS.index_deps,
    parameters: Type.Object({
      path: Type.String(),
      direction: Type.Optional(Type.Union([Type.Literal("imports"), Type.Literal("importedBy"), Type.Literal("both")], { default: TOOL_DEFAULTS.depsDirection })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const indexer = await freshIndexer(ctx.cwd);
      const direction = params.direction ?? "both";
      return toolResult(formatDeps(indexer, params.path, direction), indexer.getDependencies(params.path, direction));
    },
  });

  pi.registerTool({
    name: "index_flow",
    label: "Dependency flow",
    description: TOOL_DESCRIPTIONS.index_flow,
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
    description: TOOL_DESCRIPTIONS.index_change_scope,
    parameters: Type.Object({
      path: Type.Optional(Type.String()),
      symbol: Type.Optional(Type.String()),
      route: Type.Optional(Type.String()),
      method: Type.Optional(Type.String()),
      offset: Type.Optional(Type.Integer({ minimum: 0, default: TOOL_DEFAULTS.changeScopeOffset })),
      impactOffset: Type.Optional(Type.Integer({ minimum: 0, description: "Use impactNextOffset on the same snapshot." })),
      impactLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: TOOL_DEFAULTS.changeScopeMaxImpactLimit, default: TOOL_DEFAULTS.changeScopeImpactLimit })),
      detail: Type.Optional(Type.Union(SCOPE_DETAIL_VALUES.map(value => Type.Literal(value)), { default: TOOL_DEFAULTS.changeScopeDetail })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const result = await queryScope(await forCwd(ctx.cwd), params);
      return toolResult(JSON.stringify(result), result);
    },
  });

  pi.registerTool({
    name: "index_routes",
    label: "Application routes",
    description: TOOL_DESCRIPTIONS.index_routes,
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
    description: TOOL_DESCRIPTIONS.index_refs,
    parameters: Type.Object({
      path: Type.String(),
      symbol: Type.String(),
      kind: Type.Optional(Type.Union([Type.Literal("references"), Type.Literal("implementations")], { default: TOOL_DEFAULTS.refsKind })),
      receiver: Type.Optional(Type.String()),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const indexer = await freshIndexer(ctx.cwd);
      const result = await indexer.getReferences(params.path, params.symbol, params);
      return toolResult(formatRefs(result), result);
    },
  });

  pi.registerTool({
    name: "index_health",
    label: "Project health",
    description: TOOL_DESCRIPTIONS.index_health,
    parameters: Type.Object({
      maxLines: Type.Optional(Type.Integer({ minimum: 1, default: TOOL_DEFAULTS.healthMaxLines })),
      topFanIn: Type.Optional(Type.Integer({ minimum: 1, default: TOOL_DEFAULTS.healthTopFanIn })),
      includeTests: Type.Optional(Type.Boolean({ default: TOOL_DEFAULTS.healthIncludeTests })),
      maxCycles: Type.Optional(Type.Integer({ minimum: 1, default: TOOL_DEFAULTS.healthMaxCycles })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const indexer = await freshIndexer(ctx.cwd);
      const report = await analyzeHealth(indexer, params);
      return toolResult(formatHealth(report), report);
    },
  });

  pi.registerTool({
    name: "index_refresh",
    label: "Refresh project index",
    description: TOOL_DESCRIPTIONS.index_refresh,
    parameters: Type.Object({ force: Type.Optional(Type.Boolean({ default: TOOL_DEFAULTS.refreshForce })) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const stats = await (await forCwd(ctx.cwd)).refresh(params.force);
      return toolResult(`Indexed ${stats.totalFiles} files (${stats.updated} updated, ${stats.removed} removed) in ${stats.elapsedMs} ms.`, stats);
    },
  });

  pi.registerTool({
    name: "index_impact",
    label: "Test impact",
    description: TOOL_DESCRIPTIONS.index_impact,
    parameters: Type.Object({
      paths: Type.Optional(Type.Array(Type.String(), { minItems: 1 })),
      base: Type.Optional(Type.String()),
      explain: Type.Optional(Type.Boolean({ default: TOOL_DEFAULTS.impactExplain })),
      symbolWave: Type.Optional(Type.Boolean({ default: TOOL_DEFAULTS.impactSymbolWave })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: TOOL_DEFAULTS.impactMaxLimit, default: TOOL_DEFAULTS.impactLimit })),
      testList: Type.Optional(Type.String()),
      coverageMap: Type.Optional(Type.String()),
      coverageFunction: Type.Optional(Type.String()),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      // queryImpact refreshes the index itself; refreshing here would scan twice.
      const result = await queryImpact(await forCwd(ctx.cwd), params);
      return toolResult(JSON.stringify(result), result);
    },
  });

  pi.registerTool({
    name: "index_search",
    label: "Indexed search",
    description: TOOL_DESCRIPTIONS.index_search,
    parameters: Type.Object({
      query: Type.String(),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: TOOL_DEFAULTS.searchMaxLimit, default: TOOL_DEFAULTS.searchLimit })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const result = await querySearch(await freshIndexer(ctx.cwd), params);
      return toolResult(JSON.stringify(result), result);
    },
  });

  pi.registerTool({
    name: "index_history",
    label: "File history",
    description: TOOL_DESCRIPTIONS.index_history,
    parameters: Type.Object({
      path: Type.String(),
      base: Type.Optional(Type.String({ default: TOOL_DEFAULTS.historyBase })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: TOOL_DEFAULTS.historyMaxLimit, default: TOOL_DEFAULTS.historyLimit })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      // History reads Git only, so it neither needs nor triggers an index scan.
      const result = await queryHistory(await forCwd(ctx.cwd), params);
      return toolResult(JSON.stringify(result), result);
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
    const mode = contextMode();
    if (mode === "off") {
      delete sections.project_index;
      return;
    }
    const includeMap = mode === "full" || mode === "map";
    const includeGuidance = mode === "full" || mode === "guidance";
    try {
      // Turning the map off must not scan the project; cached index state is enough for guidance.
      const indexer = includeMap ? await freshIndexer(ctx.cwd) : await forCwd(ctx.cwd);
      const hasFiles = Object.keys(indexer.getCache().files).length > 0;
      if (includeMap) {
        if (hasFiles) sections.project_index = await declarationMap(indexer, "prompt" in event ? event.prompt : "") ?? formatOverview(indexer, 1000);
        else delete sections.project_index;
      } else {
        delete sections.project_index;
      }
      if (includeGuidance && hasFiles) {
        const guideline = buildIndexGuideline(indexer);
        const guidelines = event.systemPromptOptions?.promptGuidelines;
        if (guideline && Array.isArray(guidelines) && !guidelines.includes(guideline)) {
          guidelines.push(guideline);
        }
      }
    } catch {
      // Pi can start the turn without an index.
    }
  });
}
