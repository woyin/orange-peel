export interface FileEntry {
  path: string;
  folder: string;
  language: string;
  mtimeMs: number;
  size: number;
  imports: string[];
  resolvedImports: string[];
  exports: string[];
}

export interface FolderSummary {
  path: string;
  fileCount: number;
  languages: Record<string, number>;
  exports: string[];
  internalDeps: string[];
}

export interface IndexCache {
  version: 1;
  root: string;
  updatedAt: string;
  files: Record<string, FileEntry>;
}

export interface RefreshStats {
  totalFiles: number;
  scanned: number;
  updated: number;
  removed: number;
  elapsedMs: number;
}
