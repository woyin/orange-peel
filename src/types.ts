import type { GoSymbol } from "./analyzer.ts";

export interface FileEntry {
  path: string;
  folder: string;
  language: string;
  mtimeMs: number;
  /** Metadata change time. Older cache entries are re-read on the next refresh. */
  ctimeMs?: number;
  size: number;
  imports: string[];
  resolvedImports: string[];
  resolvedSpecifiers?: string[];
  scriptCandidates?: string[];
  exports: string[];
  /** Explicit names listed in Python absolute from-import statements. */
  pythonFrom?: Record<string, string[]>;
  /** Go package clause or Java package name. */
  package?: string;
  // Go only:
  /** Explicit import aliases, including ".", mapped to import paths. */
  importAliases?: Record<string, string>;
  /** Top-level declarations in source order. */
  symbols?: GoSymbol[];
  /** Candidate references without imports, resolved by the impact graph. */
  localNames?: string[];
  inlineTests?: true;
}

export interface FolderSummary {
  path: string;
  fileCount: number;
  languages: Record<string, number>;
  exports: string[];
  internalDeps: string[];
}

export interface IndexCache {
  version: 7;
  root: string;
  updatedAt: string;
  /** Folders holding a go.mod, mapped to their module paths. */
  goModules?: Record<string, string>;
  layoutManifests?: string[];
  files: Record<string, FileEntry>;
}

export interface FrameworkRoute {
  framework: string;
  route: string;
  file: string;
  line?: number;
  methods?: string[];
  kind: "page" | "api";
}

export interface RefreshStats {
  totalFiles: number;
  scanned: number;
  updated: number;
  removed: number;
  elapsedMs: number;
}

export interface SymbolDefinition {
  path: string;
  line: number;
  kind: GoSymbol["kind"];
  receiver?: string;
}

export interface SymbolReference {
  path: string;
  line: number;
  /** The source line, trimmed and collapsed. */
  text: string;
  test: boolean;
  /** How the reference reaches the symbol. */
  how: "same-package" | "qualified" | "dot-import" | "method-name";
}

export interface InterfaceImplementation {
  path: string;
  line: number;
  type: string;
}

export interface ReferencesResult {
  path: string;
  symbol: string;
  kind: "references" | "implementations";
  package?: { folder: string; name: string; importPath?: string };
  definitions: SymbolDefinition[];
  references: SymbolReference[];
  implementations: InterfaceImplementation[];
  /** More than one declaration matches the name, such as methods on different receivers. */
  ambiguous: boolean;
  /** Limits of the result that the caller must know to interpret it. */
  notes: string[];
}
