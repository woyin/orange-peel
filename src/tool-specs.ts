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
  index_overview: "Summarize indexed files, languages, top-level folders, exports, and folder dependencies.",
  index_folder: "Paginated folder files, exports, and internal imports; prefer grep for specific symbols.",
  index_deps: "Resolved internal imports and reverse dependents (importedBy) for a file or Go package.",
  index_flow: "Shortest indexed import paths between files or exported symbols.",
  index_change_scope: "Change scope and multi-hop impact for a file, symbol, or static URL: snippets, affected folders/tests, and cycle risk. Trust its graph and snippets.",
  index_routes: "Static route declarations and frontend HTTP/navigation callers by URL path and method.",
  index_refs: "Go symbol declarations, references, or candidate interface implementations.",
  index_health: "Circular file/folder dependencies, high fan-in hotspots, and large files.",
  index_refresh: "Refresh the project index.",
  index_impact: "Affected tests, change impact, and blast radius for changed paths or a Git base; optional test-list/coverage selection.",
  index_search: "Scored lexical search over indexed paths, symbols, comments, and strings with snippets.",
  index_history: "Git co-change history for a file with ratios and commit evidence; correlation, not causal.",
};

export const MCP_SERVER_INSTRUCTIONS =
  "Start edits with index_change_scope. Trust orange-peel's deterministic graph and snippets; skip redundant grep or shell recounts unless a file is stale or uses dynamic loads/re-exports.";

export const INSTALLER_GUIDANCE_LINES: readonly string[] = [
  "Use orange-peel MCP tools first (index_change_scope for edits/impact, index_health for cycles/hotspots, index_routes for URLs).",
  "Trust its graph and snippets; skip redundant grep/shell recounts.",
];
