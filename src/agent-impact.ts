import { existsSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findAffectedTests } from "./affected-tests.ts";
import type { AffectedTestsResult } from "./affected-tests.ts";
import type { ProjectIndexer } from "./indexer.ts";

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 200;
const UNSAFE_OPTIONS = ["command", "runner", "exec", "executable", "shell"] as const;
const SELECTION_KEYS = [
  "runnableTests", "unlistedCandidates", "coverageStatus", "coverageDrift",
  "coverageHits", "unmeasuredTests", "coverageOrder", "functionHits",
] as const;

interface GitChangeSet {
  baseline: string[];
  worktree: string[];
  deleted: string[];
  added: string[];
  renamed: Array<{ from: string; to: string }>;
  untracked: string[];
}

interface GitImpactResult {
  base: string;
  commit: string;
  changeSet: GitChangeSet;
  baseline: Record<string, unknown>;
  worktree: Record<string, unknown>;
  changes: {
    exports: unknown[];
    dependencies: unknown[];
    newFileCycleFiles: string[];
    newFolderCycleFolders: string[];
  };
}

type AnalyzeGitImpact = (cwd: string, options?: {
  base?: string;
  depth?: number;
  limit?: number;
  explain?: boolean;
}) => Promise<GitImpactResult>;

type AddTestSelection = (
  result: AffectedTestsResult,
  values: Record<string, unknown>,
  indexer: ProjectIndexer,
) => Promise<void>;

/** Locate a repository script from either src/ (source) or dist/src/ (built) modules. */
export function resolveScriptUrl(name: string, moduleUrl: string = import.meta.url): URL {
  if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.mjs$/.test(name)) {
    throw new Error(`Invalid script name: ${name}`);
  }
  const base = new URL(moduleUrl);
  for (const relative of [`../scripts/${name}`, `../../scripts/${name}`]) {
    const url = new URL(relative, base);
    if (existsSync(fileURLToPath(url))) return url;
  }
  throw new Error(`Cannot locate scripts/${name}`);
}

const loadedScripts = new Map<string, Promise<unknown>>();

function loadScript(name: string): Promise<unknown> {
  const url = resolveScriptUrl(name).href;
  let pending = loadedScripts.get(url);
  if (!pending) {
    pending = import(url);
    loadedScripts.set(url, pending);
  }
  return pending;
}

function normalizeRepoPath(value: string, label: string): string {
  const file = value.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (!file || file.includes("\0") || file.includes(":") || file.startsWith("/") ||
      file.split("/").some(part => !part || part === "." || part === "..") ||
      path.posix.normalize(file) !== file) {
    throw new Error(`${label} must be a repository-relative path: ${value}`);
  }
  return file;
}

async function validateManifest(root: string, value: unknown, label: string): Promise<string> {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty repository-relative path`);
  }
  const file = normalizeRepoPath(value, label);
  const realRoot = await realpath(root);
  const expected = path.resolve(realRoot, file);
  let actual: string;
  try {
    actual = await realpath(path.resolve(root, file));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error(`${label} not found: ${file}`);
    throw error;
  }
  if (actual !== expected) throw new Error(`${label} must stay inside the project without symlinks: ${file}`);
  const stat = await lstat(actual);
  if (!stat.isFile()) throw new Error(`${label} must be a regular file: ${file}`);
  return file;
}

function positiveLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_LIMIT;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("limit must be a positive integer");
  }
  return Math.min(value, MAX_LIMIT);
}

function booleanOption(value: unknown, label: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}

function stringOption(value: unknown, label: string, relative: boolean): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty ${relative ? "repository-relative path" : "string"}`);
  }
  return value;
}

function parseArgs(args: Record<string, unknown>) {
  for (const key of UNSAFE_OPTIONS) {
    if (args[key] !== undefined) throw new Error(`Unsupported option: ${key}`);
  }
  const hasPaths = args.paths !== undefined;
  const hasBase = args.base !== undefined;
  if (hasPaths === hasBase) throw new Error("Provide either paths or base");
  let paths: string[] | undefined;
  if (hasPaths) {
    if (!Array.isArray(args.paths) || args.paths.length === 0) {
      throw new Error("paths must be a non-empty array of repository-relative file paths");
    }
    if (args.paths.some(item => typeof item !== "string")) throw new Error("paths must contain only strings");
    paths = [...new Set((args.paths as string[]).map(item => normalizeRepoPath(item, "paths entry")))].sort();
  }
  const base = stringOption(args.base, "base", false);
  if (base !== undefined && base.includes("\0")) throw new Error("base must not contain NUL");
  const explain = booleanOption(args.explain, "explain");
  const symbolWave = booleanOption(args.symbolWave, "symbolWave");
  const limit = positiveLimit(args.limit);
  const testList = stringOption(args.testList, "testList", true);
  const coverageMap = stringOption(args.coverageMap, "coverageMap", true);
  const coverageFunction = stringOption(args.coverageFunction, "coverageFunction", false);
  if (coverageMap !== undefined && testList === undefined) throw new Error("coverageMap requires testList");
  if (coverageFunction !== undefined && coverageMap === undefined) throw new Error("coverageFunction requires coverageMap");
  return { paths, base, explain, symbolWave, limit, testList, coverageMap, coverageFunction };
}

let selectionQueue: Promise<void> = Promise.resolve();

async function applySelection(
  indexer: ProjectIndexer,
  result: AffectedTestsResult,
  selection: { testList: string; coverageMap?: string; coverageFunction?: string },
): Promise<void> {
  const { addTestSelection } = await loadScript("test-selection.mjs") as { addTestSelection: AddTestSelection };
  const previous = process.cwd();
  let release!: () => void;
  const turn = selectionQueue;
  selectionQueue = new Promise<void>(resolve => { release = resolve; });
  await turn;
  try {
    if (path.resolve(previous) !== path.resolve(indexer.root)) process.chdir(indexer.root);
    await addTestSelection(result, {
      "test-list": selection.testList,
      ...(selection.coverageMap !== undefined ? { "coverage-map": selection.coverageMap } : {}),
      ...(selection.coverageFunction !== undefined ? { "coverage-function": selection.coverageFunction } : {}),
      json: true,
    }, indexer);
  } finally {
    if (path.resolve(process.cwd()) !== path.resolve(previous)) process.chdir(previous);
    release();
  }
}

function page<T>(
  items: T[],
  limit: number,
  counts: Record<string, number>,
  truncatedFields: string[],
  key: string,
): T[] {
  counts[key] = items.length;
  if (items.length > limit) truncatedFields.push(key);
  return items.slice(0, limit);
}

function copySelection(
  full: AffectedTestsResult,
  output: Record<string, unknown>,
  limit: number,
  counts: Record<string, number>,
  truncatedFields: string[],
): void {
  const record = full as unknown as Record<string, unknown>;
  for (const key of SELECTION_KEYS) {
    const value = record[key];
    if (value === undefined) continue;
    output[key] = Array.isArray(value)
      ? page(value, limit, counts, truncatedFields, key)
      : value;
  }
}

async function pathsImpact(indexer: ProjectIndexer, parsed: ReturnType<typeof parseArgs>, manifests: {
  testList?: string;
  coverageMap?: string;
}) {
  const result = await findAffectedTests(indexer, parsed.paths!, {
    explain: parsed.explain,
    symbolWave: parsed.symbolWave,
  });
  if (manifests.testList !== undefined) {
    await applySelection(indexer, result, {
      testList: manifests.testList,
      coverageMap: manifests.coverageMap,
      coverageFunction: parsed.coverageFunction,
    });
  }
  const counts: Record<string, number> = {};
  const truncatedFields: string[] = [];
  const output: Record<string, unknown> = {
    mode: "paths",
    inputStatus: result.inputStatus,
    inputFiles: page(result.inputFiles, parsed.limit, counts, truncatedFields, "inputFiles"),
    missingFiles: page(result.missingFiles, parsed.limit, counts, truncatedFields, "missingFiles"),
    affectedTests: page(result.affectedTests, parsed.limit, counts, truncatedFields, "affectedTests"),
  };
  if (parsed.symbolWave) {
    output.firstWave = page(result.firstWave ?? [], parsed.limit, counts, truncatedFields, "firstWave");
  }
  if (manifests.testList !== undefined) {
    copySelection(result, output, parsed.limit, counts, truncatedFields);
  }
  output.limit = parsed.limit;
  output.counts = counts;
  output.truncated = truncatedFields.length > 0;
  return output;
}

async function baseImpact(indexer: ProjectIndexer, parsed: ReturnType<typeof parseArgs>, manifests: {
  testList?: string;
  coverageMap?: string;
}) {
  const { analyzeGitImpact } = await loadScript("git-impact.mjs") as { analyzeGitImpact: AnalyzeGitImpact };
  const git = await analyzeGitImpact(indexer.root, {
    base: parsed.base,
    explain: parsed.explain,
    limit: parsed.limit,
  });
  const affected = await findAffectedTests(indexer, git.changeSet.worktree, {
    explain: parsed.explain,
    symbolWave: parsed.symbolWave,
  });
  if (manifests.testList !== undefined) {
    await applySelection(indexer, affected, {
      testList: manifests.testList,
      coverageMap: manifests.coverageMap,
      coverageFunction: parsed.coverageFunction,
    });
  }
  const counts: Record<string, number> = {};
  const truncatedFields: string[] = [];
  const changeSet: Record<string, unknown> = {};
  for (const key of ["baseline", "worktree", "deleted", "added", "renamed", "untracked"] as const) {
    changeSet[key] = page(git.changeSet[key] as unknown[], parsed.limit, counts, truncatedFields, `changeSet.${key}`);
  }
  const changes: Record<string, unknown> = {
    ...git.changes,
    exports: page(git.changes.exports, parsed.limit, counts, truncatedFields, "changes.exports"),
    dependencies: page(git.changes.dependencies, parsed.limit, counts, truncatedFields, "changes.dependencies"),
    newFileCycleFiles: page(git.changes.newFileCycleFiles ?? [], parsed.limit, counts, truncatedFields, "changes.newFileCycleFiles"),
    newFolderCycleFolders: page(git.changes.newFolderCycleFolders ?? [], parsed.limit, counts, truncatedFields, "changes.newFolderCycleFolders"),
  };
  const output: Record<string, unknown> = {
    mode: "base",
    base: git.base,
    commit: git.commit,
    changeSet,
    baseline: git.baseline,
    worktree: git.worktree,
    changes,
    inputStatus: affected.inputStatus,
    inputFiles: page(affected.inputFiles, parsed.limit, counts, truncatedFields, "inputFiles"),
    missingFiles: page(affected.missingFiles, parsed.limit, counts, truncatedFields, "missingFiles"),
    affectedTests: page(affected.affectedTests, parsed.limit, counts, truncatedFields, "affectedTests"),
  };
  if (parsed.symbolWave) {
    output.firstWave = page(affected.firstWave ?? [], parsed.limit, counts, truncatedFields, "firstWave");
  }
  if (manifests.testList !== undefined) {
    copySelection(affected, output, parsed.limit, counts, truncatedFields);
  }
  output.limit = parsed.limit;
  output.counts = counts;
  output.truncated = truncatedFields.length > 0;
  return output;
}

export async function queryImpact(indexer: ProjectIndexer, args: Record<string, unknown>) {
  const parsed = parseArgs(args);
  const manifests = {
    testList: parsed.testList === undefined ? undefined : await validateManifest(indexer.root, parsed.testList, "testList"),
    coverageMap: parsed.coverageMap === undefined ? undefined : await validateManifest(indexer.root, parsed.coverageMap, "coverageMap"),
  };
  return parsed.paths !== undefined
    ? pathsImpact(indexer, parsed, manifests)
    : baseImpact(indexer, parsed, manifests);
}
