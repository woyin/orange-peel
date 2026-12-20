import { readFile } from "node:fs/promises";
import path from "node:path";
import { analyzeSource, stripComments } from "./analyzer.ts";
import type { ProjectIndexer } from "./indexer.ts";
import { javaAnalysis, javaResolver } from "./java-layout.ts";
import { rustImports, rustResolver } from "./rust-layout.ts";
import type { FileEntry, IndexCache } from "./types.ts";

export interface FlowHop {
  file: string;
  /** Source line in the preceding file that imports this file. */
  via?: string;
}

export interface FlowPath {
  hops: FlowHop[];
}

export interface FlowResult {
  from: string;
  to: string;
  direction: "forward" | "reverse" | "none";
  found: boolean;
  shortestHops: number;
  paths: FlowPath[];
  note?: string;
}

import { TOOL_DESCRIPTIONS } from "./tool-specs.ts";

export const flowToolDescription: string = TOOL_DESCRIPTIONS.index_flow;

function resolveEndpoint(files: IndexCache["files"], query: string): string {
  const relative = query.replace(/^\.\//, "");
  if (Object.hasOwn(files, relative)) return relative;
  const matches = Object.values(files).filter(file => file.exports.includes(query)).map(file => file.path).sort();
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`Ambiguous exported symbol ${JSON.stringify(query)}. Candidates: ${matches.join(", ")}`);
  throw new Error(`File or exported symbol not found: ${JSON.stringify(query)}`);
}

function createAdjacency(files: IndexCache["files"]): (file: string) => string[] {
  const edges = new Map<string, string[]>();
  // Most flows never enter a Go package. Build the directory lookup at most once per query.
  let goMembers: Map<string, string[]> | undefined;
  function goPackageMembers(folder: string): string[] {
    if (!goMembers) {
      goMembers = new Map();
      for (const candidate of Object.keys(files)) {
        if (!/\.go$/i.test(candidate)) continue;
        const dir = path.posix.dirname(candidate);
        const members = goMembers.get(dir) ?? [];
        members.push(candidate);
        goMembers.set(dir, members);
      }
    }
    return goMembers.get(folder) ?? [];
  }
  return file => {
    const cached = edges.get(file);
    if (cached) return cached;
    const targets = new Set<string>();
    for (const target of files[file].resolvedImports) {
      if (Object.hasOwn(files, target)) targets.add(target);
      else for (const member of goPackageMembers(target)) targets.add(member);
    }
    targets.delete(file);
    const adjacent = [...targets].sort();
    edges.set(file, adjacent);
    return adjacent;
  };
}

function shortestPaths(adjacent: (file: string) => string[], start: string, end: string, maxDepth: number, maxPaths: number): string[][] {
  const queue = [start];
  const depths = new Map([[start, 0]]);
  const predecessors = new Map<string, string[]>();
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    const depth = depths.get(current)!;
    if (depth >= maxDepth || depth >= (depths.get(end) ?? Infinity)) break;
    for (const next of adjacent(current)) {
      if (!depths.has(next)) {
        depths.set(next, depth + 1);
        predecessors.set(next, [current]);
        queue.push(next);
      } else if (depths.get(next) === depth + 1) {
        predecessors.get(next)!.push(current);
      }
    }
  }
  if (!depths.has(end)) return [];

  // Keep only shortest predecessors during BFS, then materialize at most maxPaths paths.
  const paths: string[][] = [];
  const trail = [end];
  function collect(file: string) {
    if (file === start) {
      paths.push(trail.slice().reverse());
      return;
    }
    for (const predecessor of predecessors.get(file)!) {
      trail.push(predecessor);
      collect(predecessor);
      trail.pop();
      if (paths.length >= maxPaths) break;
    }
  }
  collect(end);
  return paths;
}

function goSpecifier(cache: IndexCache, folder: string): string | undefined {
  for (let dir = folder; ; dir = path.posix.dirname(dir)) {
    const module = cache.goModules?.[dir];
    if (module) return path.posix.join(module, path.posix.relative(dir, folder));
    if (dir === ".") return;
  }
}

function snippet(source: string, language: string, specifiers: string[]): string | undefined {
  const lines = source.split(/\r?\n/);
  const masked = stripComments(source, language).text.split(/\r?\n/);
  let goBlock = false;
  for (const [i, line] of masked.entries()) {
    let imports: string[];
    if (language === "Go") {
      if (/^\s*import\s*\(/.test(line)) goBlock = true;
      imports = goBlock ? [...line.matchAll(/["`]([^"`]+)["`]/g)].map(match => match[1]) : analyzeSource(line, language).imports;
      if (/^\s*\)/.test(line)) goBlock = false;
    } else if (language === "Rust") {
      imports = rustImports(line);
    } else if (language === "Java") {
      imports = javaAnalysis(line).imports;
    } else {
      imports = analyzeSource(line, language).imports;
      const continuation = /^(?:\s*}\s*|\s*)from\s*['"]([^'"]+)['"]/.exec(line);
      if (continuation && (language === "JavaScript" || language === "TypeScript")) imports.push(continuation[1]);
    }
    if (imports.some(specifier => specifiers.includes(specifier))) return lines[i].trim().slice(0, 120);
  }
}

function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value === undefined || Number.isNaN(value) ? fallback : value)));
}

export function importEvidenceResolver(indexer: ProjectIndexer) {
  const cache = indexer.getCache();
  const { files } = cache;
  let resolveRust: ReturnType<typeof rustResolver> | undefined;
  let resolveJava: ReturnType<typeof javaResolver> | undefined;
  return async (importer: FileEntry, target: FileEntry): Promise<string[]> => {
    const resolved = importer.resolvedSpecifiers ?? importer.imports;
    let specifiers: string[];
    if (importer.language === "Go") {
      const specifier = goSpecifier(cache, target.folder);
      specifiers = resolved.filter(value => value === specifier);
    } else if (importer.language === "Java") {
      resolveJava ??= javaResolver(Object.values(files));
      specifiers = resolved.filter(value => resolveJava!(importer, value).includes(target.path));
    } else if (importer.language === "Rust") {
      resolveRust ??= rustResolver(indexer.root, Object.values(files), cache.layoutManifests).catch(() => () => []);
      const resolve = await resolveRust;
      specifiers = resolved.filter(value => resolve(importer, value).includes(target.path));
    } else {
      specifiers = indexer.scopeImportSpecifiers(importer, target.path);
    }
    return specifiers;
  };
}

export async function traceFlow(
  indexer: ProjectIndexer,
  args: { from: string; to: string; maxPaths?: number; maxDepth?: number },
): Promise<FlowResult> {
  await indexer.refresh(false);
  const cache = indexer.getCache();
  const { files } = cache;
  const from = resolveEndpoint(files, args.from);
  const to = resolveEndpoint(files, args.to);
  const maxPaths = bounded(args.maxPaths, 3, 1, 10);
  const maxDepth = bounded(args.maxDepth, 10, 0, 20);
  const adjacent = createAdjacency(files);
  let direction: FlowResult["direction"] = "forward";
  let paths = shortestPaths(adjacent, from, to, maxDepth, maxPaths);
  let note: string | undefined;
  if (!paths.length) {
    paths = shortestPaths(adjacent, to, from, maxDepth, maxPaths);
    if (!paths.length) {
      return { from, to, direction: "none", found: false, shortestHops: 0, paths: [], note: `No import path in either direction within ${maxDepth} hops.` };
    }
    direction = "reverse";
    note = `Reverse dependency: ${to} depends on ${from}.`;
  }

  const sources = new Map<string, Promise<string>>();
  const resolveSpecifiers = importEvidenceResolver(indexer);
  async function importSnippet(importer: FileEntry, target: FileEntry): Promise<string | undefined> {
    let source = sources.get(importer.path);
    if (!source) {
      source = readFile(path.join(indexer.root, importer.path), "utf8").catch(() => "");
      sources.set(importer.path, source);
    }
    const text = await source;
    if (!text) return;

    const specifiers = await resolveSpecifiers(importer, target);
    if (specifiers.length) return snippet(text, importer.language, specifiers);
  }

  const traced = await Promise.all(paths.map(async filesInPath => ({
    hops: await Promise.all(filesInPath.map(async (file, i): Promise<FlowHop> => {
      const via = i > 0 ? await importSnippet(files[filesInPath[i - 1]], files[file]) : undefined;
      return via ? { file, via } : { file };
    })),
  })));
  return { from, to, direction, found: true, shortestHops: paths[0].length - 1, paths: traced, ...(note ? { note } : {}) };
}

export function formatFlow(result: FlowResult): string {
  const lines = [`${result.from} → ${result.to}`];
  if (result.note) lines.push(result.note);
  if (result.found) {
    const { shortestHops, paths } = result;
    lines.push(`${shortestHops} ${shortestHops === 1 ? "hop" : "hops"} · ${paths.length} ${paths.length === 1 ? "path" : "paths"}`);
    for (const { hops } of paths) {
      lines.push(`- ${hops[0].file}`);
      for (const { file, via } of hops.slice(1)) lines.push(`  → ${file}${via ? `  (${via})` : ""}`);
    }
  } else if (!result.note) lines.push("No import path found.");
  return lines.join("\n");
}
