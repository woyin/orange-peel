import { goLocalEdges } from "./go-local.ts";
import { javaLocalEdges } from "./java-layout.ts";
import { posix } from "node:path";
import { isTestFile, stronglyConnectedComponents } from "./health.ts";
import type { ProjectIndexer } from "./indexer.ts";
import type { FileEntry, IndexCache } from "./types.ts";

export interface ChangeImpact {
  directProductionCount: number;
  directProduction: string[];
  transitiveProductionCount: number;
  transitiveProduction: Array<{ path: string; hop: number }>;
  affectedFolderCount: number;
  affectedFolders: string[];
  impactedTestCount: number;
  impactedTests: Array<{ path: string; hop: number; inline?: true }>;
  risk: {
    inFileCycle: boolean;
    touchesFileCycle: boolean;
    inFolderCycle: boolean;
    touchesFolderCycle: boolean;
    maxHop: number;
  };
}

export interface ImpactPath {
  source: string;
  target: string;
  /** Reverse-import chain: path[i] imports path[i - 1]. */
  path: string[];
  hop: number;
}

/**
 * Reverse dependency graph plus file and folder cycle membership, built once per index
 * snapshot so a batch of changed files can reuse it instead of rebuilding per target.
 */
export interface ImpactGraph {
  files: Record<string, FileEntry>;
  reverse: Map<string, string[]>;
  cyclicFiles: Set<string>;
  cyclicFolders: Set<string>;
  /**
   * Shortest reverse-import path from one or more changed files to a target, rebuilt on
   * demand: one BFS parent map per query instead of an all-pairs table.
   */
  shortestPath(from: string | string[], to: string, options?: { maxHop?: number }): ImpactPath | null;
}

function nodesInCycles(graph: Map<string, string[]>): Set<string> {
  const normalized = new Map<string, string[]>();
  for (const [node, targets] of graph) {
    normalized.set(node, [...new Set(targets.filter(target => target !== node && graph.has(target)))]);
  }
  const cyclic = new Set<string>();
  for (const component of stronglyConnectedComponents(normalized)) {
    if (component.length > 1) {
      for (const node of component) cyclic.add(node);
    }
  }
  return cyclic;
}

function buildReverseEdges(files: Record<string, FileEntry>): Map<string, string[]> {
  const reverse = new Map<string, Set<string>>();
  const add = (target: string, importer: string) => {
    let set = reverse.get(target);
    if (!set) {
      set = new Set();
      reverse.set(target, set);
    }
    set.add(importer);
  };
  // Implicit references are candidates, not imports for SCC analysis.
  for (const resolve of [goLocalEdges, javaLocalEdges]) {
    for (const [importer, targets] of resolve(files)) {
      for (const target of targets) add(target, importer);
    }
  }
  const goByFolder = new Map<string, string[]>();
  for (const entry of Object.values(files)) {
    if (entry.language === "Go") {
      const list = goByFolder.get(entry.folder) ?? [];
      list.push(entry.path);
      goByFolder.set(entry.folder, list);
    }
  }
  for (const entry of Object.values(files)) {
    for (const specifier of entry.scriptCandidates ?? []) {
      const target = posix.join(entry.folder, specifier);
      if (target !== entry.path && Object.hasOwn(files, target)) add(target, entry.path);
    }
    for (const target of entry.resolvedImports) {
      if (Object.hasOwn(files, target)) {
        if (target !== entry.path) add(target, entry.path);
      } else if (goByFolder.has(target)) {
        for (const member of goByFolder.get(target)!) {
          if (member !== entry.path) add(member, entry.path);
        }
      }
    }
  }
  return new Map([...reverse].map(([key, set]) => [key, [...set].sort()]));
}

function shortestReversePath(
  reverse: Map<string, string[]>,
  sources: string[],
  target: string,
  maxHop: number,
): ImpactPath | null {
  const parent = new Map<string, string | null>();
  for (const source of sources) if (!parent.has(source)) parent.set(source, null);
  const hit = parent.has(target) ? target : undefined;
  if (hit) return { source: hit, target, path: [hit], hop: 0 };
  let frontier = [...parent.keys()];
  for (let hop = 1; hop <= maxHop && frontier.length; hop++) {
    const next: string[] = [];
    for (const node of frontier) {
      for (const importer of reverse.get(node) ?? []) {
        if (parent.has(importer)) continue;
        parent.set(importer, node);
        if (importer === target) {
          const chain: string[] = [importer];
          let source = importer;
          for (let current = parent.get(source) ?? null; current !== null; current = parent.get(current) ?? null) {
            chain.push(current);
            source = current;
          }
          chain.reverse();
          return { source: chain[0], target, path: chain, hop };
        }
        next.push(importer);
      }
    }
    frontier = next;
  }
  return null;
}

// Keyed by the files object identity, which the indexer replaces on every cache commit/load.
const impactGraphCache = new WeakMap<IndexCache["files"], ImpactGraph>();

export function createImpactGraph(indexer: ProjectIndexer): ImpactGraph {
  const { files } = indexer.getCache();
  const cached = impactGraphCache.get(files);
  if (cached) return cached;
  const reverse = buildReverseEdges(files);
  const prodEntries = Object.values(files).filter(file => !isTestFile(file.path));
  const cyclicFiles = nodesInCycles(new Map(prodEntries.map(file => [file.path, file.resolvedImports])));
  const cyclicFolders = nodesInCycles(new Map(indexer.getFolders().map(folder => [folder.path, folder.internalDeps])));
  const graph: ImpactGraph = {
    files,
    reverse,
    cyclicFiles,
    cyclicFolders,
    shortestPath: (from, to, options) => shortestReversePath(
      reverse,
      (Array.isArray(from) ? from : [from]).filter(source => files[source] !== undefined),
      to,
      options?.maxHop ?? Infinity,
    ),
  };
  impactGraphCache.set(files, graph);
  return graph;
}

/** Shortest-path query over an existing graph; no all-pairs table is stored. */
export function shortestImpactPath(
  graph: ImpactGraph,
  from: string | string[],
  to: string,
  options?: { maxHop?: number },
): ImpactPath | null {
  return graph.shortestPath(from, to, options);
}

export function analyzeChangeImpact(indexer: ProjectIndexer, targetPath: string, limit = 20, offset = 0): ChangeImpact {
  return analyzeImpactWithGraph(createImpactGraph(indexer), targetPath, limit, offset);
}

/** Analyzes one target against an already-built graph, without redoing reverse edges or SCC. */
export function analyzeImpactWithGraph(graph: ImpactGraph, targetPath: string, limit = 20, offset = 0): ChangeImpact {
  const { files, reverse, cyclicFiles, cyclicFolders } = graph;
  const start = Math.max(0, offset);
  const end = start + limit;
  const target = files[targetPath];
  const productionHops = new Map<string, number>();
  const impactedTests = new Map<string, number>();
  if (target?.inlineTests) impactedTests.set(targetPath, 0);
  // One upstream BFS keeps hops minimal. Test files stay traversable so a test helper
  // can bridge a production file to the specs importing it, but classification is by
  // path: traversed test files are reported as tests and never as production.
  const traversed = new Set<string>([targetPath]);
  const queue: Array<{ path: string; hop: number }> = [{ path: targetPath, hop: 0 }];
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    for (const importer of reverse.get(current.path) ?? []) {
      if (traversed.has(importer)) continue;
      const nextHop = current.hop + 1;
      traversed.add(importer);
      if (!isTestFile(importer)) productionHops.set(importer, nextHop);
      if (isTestFile(importer) || files[importer]?.inlineTests) impactedTests.set(importer, nextHop);
      queue.push({ path: importer, hop: nextHop });
    }
  }

  const transitiveProd = [...productionHops.entries()]
    .map(([file, hop]) => ({ path: file, hop }))
    .sort((a, b) => a.hop - b.hop || a.path.localeCompare(b.path));
  const directProd = transitiveProd.filter(item => item.hop === 1).map(item => item.path);
  const tests = [...impactedTests.entries()]
    .map(([file, hop]) => ({ path: file, hop, ...(files[file]?.inlineTests ? { inline: true as const } : {}) }))
    .sort((a, b) => a.hop - b.hop || a.path.localeCompare(b.path));

  const folders = new Set<string>();
  if (target) folders.add(target.folder);
  for (const item of transitiveProd) {
    const entry = files[item.path];
    if (entry) folders.add(entry.folder);
  }
  const affectedFolders = [...folders].sort();

  const inFileCycle = cyclicFiles.has(targetPath);
  const touchesFileCycle = inFileCycle || directProd.some(file => cyclicFiles.has(file));
  const inFolderCycle = target ? cyclicFolders.has(target.folder) : false;
  const touchesFolderCycle = inFolderCycle || directProd.some(file => {
    const folder = files[file]?.folder;
    return folder !== undefined && cyclicFolders.has(folder);
  });
  // BFS enqueues in nondecreasing distance, including the initial target at hop zero.
  const maxHop = queue[queue.length - 1].hop;

  return {
    directProductionCount: directProd.length,
    directProduction: directProd.slice(start, end),
    transitiveProductionCount: transitiveProd.length,
    transitiveProduction: transitiveProd.slice(start, end),
    affectedFolderCount: affectedFolders.length,
    affectedFolders: affectedFolders.slice(start, end),
    impactedTestCount: tests.length,
    impactedTests: tests.slice(start, end),
    risk: { inFileCycle, touchesFileCycle, inFolderCycle, touchesFolderCycle, maxHop },
  };
}
