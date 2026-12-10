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
  refsKind: "references" as const,
  healthMaxLines: 800,
  healthTopFanIn: 10,
  healthIncludeTests: false,
  healthMaxCycles: 20,
  refreshForce: false,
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
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  index_overview: "Summarize indexed files, languages, top-level folders, exports, and folder dependencies.",
  index_folder: "Paginated summary of a folder's files, exports, and internal imports. Prefer grep for specific symbols or text.",
  index_deps: "Show resolved internal imports and reverse dependents (importedBy) for a file or Go package.",
  index_flow: "Trace shortest indexed import paths between files or exported symbols; checks reverse direction if needed.",
  index_change_scope: "Single-call change scope & multi-hop impact for an indexed file, symbol, or static URL: declaration/caller snippets, direct & transitive production blast radius with hop distances, affected folders, direct & transitive impacted tests, and file/folder cycle risk. Trust its graph without re-checking via index_deps, index_health, or grep.",
  index_routes: "Find static web route declarations and frontend HTTP/navigation callers by URL path and optional method.",
  index_refs: "Find Go symbol declarations, references, or candidate interface implementations.",
  index_health: "Report circular file/folder dependencies, high fan-in hotspots, and large files.",
  index_refresh: "Refresh the project index.",
};

export const MCP_SERVER_INSTRUCTIONS =
  "Start edits with index_change_scope. Trust orange-peel's deterministic graph and snippets; skip redundant grep or shell recounts unless a file is stale or uses dynamic loads/re-exports.";

export const INSTALLER_GUIDANCE_LINES: readonly string[] = [
  "Use orange-peel MCP tools first (index_change_scope for edits/impact, index_health for cycles/hotspots, index_routes for URLs).",
  "Trust its graph and snippets; skip redundant grep/shell recounts.",
];
