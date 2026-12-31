import { SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT } from "./agent-search.ts";

export const SCOPE_DETAIL_VALUES = ["summary", "standard", "full"] as const;

export const TOOL_DEFAULTS = {
  overviewMaxChars: 2500,
  folderOffset: 0,
  folderLimit: 25,
  folderMaxChars: 4000,
  folderIncludeTests: false,
  depsDirection: "both" as const,
  changeScopeOffset: 0,
  changeScopeImpactLimit: 20,
  changeScopeMaxImpactLimit: 200,
  changeScopeDetail: "full" as const,
  refsKind: "references" as const,
  healthMaxLines: 800,
  healthTopFanIn: 10,
  healthIncludeTests: false,
  healthMaxCycles: 20,
  refreshForce: false,
  impactLimit: 30,
  impactMaxLimit: 200,
  impactExplain: false,
  impactSymbolWave: false,
  searchLimit: SEARCH_DEFAULT_LIMIT,
  searchMaxLimit: SEARCH_MAX_LIMIT,
  historyBase: "HEAD",
  historyLimit: 50,
  historyMaxLimit: 200,
} as const;

export const TOOL_NAMES = [
  "index_overview",
  "index_folder",
  "index_deps",
  "index_flow",
  "index_change_scope",
  "index_routes",
  "index_refs",
  "index_health",
  "index_refresh",
  "index_impact",
  "index_search",
  "index_history",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  index_overview: "Project map and exports.",
  index_folder: "Folder files, exports and imports.",
  index_deps: "Direct imports and importers.",
  index_flow: "Shortest import paths between files or symbols.",
  index_change_scope: "Single file, symbol or URL: callers, snippets, impact and cycles.",
  index_routes: "Static routes and clients by URL.",
  index_refs: "Go references or implementations.",
  index_health: "Cycles, fan-in and large files.",
  index_refresh: "Refresh index.",
  index_impact: "All direct and transitive static test candidates in one call. Supply paths together OR a Git base, never both. Check inputStatus and truncated.",
  index_search: "Ranked local code search.",
  index_history: "Git co-changes, not causation.",
};

export const MCP_SERVER_INSTRUCTIONS =
  "Start edits with index_change_scope. Trust orange-peel's deterministic graph and snippets; skip redundant grep or shell recounts unless a file is stale or uses dynamic loads/re-exports.";

export const INSTALLER_GUIDANCE_LINES: readonly string[] = [
  "Use orange-peel MCP tools first (index_change_scope for edits/impact, index_health for cycles/hotspots, index_routes for URLs).",
  "Trust its graph and snippets; skip redundant grep/shell recounts.",
];
