import { createImpactGraph } from "./change-impact.ts";
import type { ImpactGraph } from "./change-impact.ts";
import { symbolWave } from "./symbol-wave.ts";
import { isTestFile } from "./health.ts";
import type { ProjectIndexer } from "./indexer.ts";

export interface AffectedTestPath {
  path: string;
  hop: number;
  inline?: true;
  /** Importer → dependency chain from the changed input to this test, when explain was requested. */
  via?: string[];
}

export interface AffectedTestsResult {
  inputStatus: "indexed" | "partial" | "empty";
  inputFiles: string[];
  missingFiles: string[];
  affectedTests: AffectedTestPath[];
  firstWave?: string[];
}

export async function findAffectedTests(
  indexer: ProjectIndexer,
  files: string[],
  options?: { depth?: number; explain?: boolean; symbolWave?: boolean },
): Promise<AffectedTestsResult> {
  await indexer.refresh(false);
  const graph = createImpactGraph(indexer);
  const result = findAffectedTestsWithGraph(graph, files, options);
  if (options?.symbolWave) result.firstWave = await symbolWave(indexer, graph, result);
  return result;
}

/** Batch entry point: one reverse graph and one SCC pass for every input file. */
export function findAffectedTestsWithGraph(
  graph: ImpactGraph,
  files: string[],
  options?: { depth?: number; explain?: boolean },
): AffectedTestsResult {
  const indexed = graph.files;
  const inputFiles = [...new Set(files.map(file => file.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "")))].sort();
  const missingFiles: string[] = [];
  const hops = new Map<string, number>();
  // Keep the input that produced the shortest hop so explain can rebuild its chain.
  const origins = new Map<string, string>();
  const visited = new Set<string>();
  const queue: Array<{ path: string; hop: number; origin: string }> = [];

  // Seed every valid input in sorted order so the earliest (lexicographically smallest)
  // origin claims each node on hop ties, matching the per-input loop's strict "<" update.
  for (const file of inputFiles) {
    if (!Object.hasOwn(indexed, file)) {
      missingFiles.push(file);
      continue;
    }
    visited.add(file);
    queue.push({ path: file, hop: 0, origin: file });
    if (isTestFile(file) || indexed[file]?.inlineTests) {
      hops.set(file, 0);
      origins.set(file, file);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    for (const importer of graph.reverse.get(current.path) ?? []) {
      if (visited.has(importer)) continue;
      visited.add(importer);
      const nextHop = current.hop + 1;
      if (isTestFile(importer) || indexed[importer]?.inlineTests) {
        hops.set(importer, nextHop);
        origins.set(importer, current.origin);
      }
      queue.push({ path: importer, hop: nextHop, origin: current.origin });
    }
  }

  const affectedTests = [...hops.keys()].sort()
    .map(path => {
      const hop = hops.get(path)!;
      const item: AffectedTestPath = { path, hop };
      if (indexed[path]?.inlineTests) item.inline = true;
      if (!options?.explain) return item;
      const origin = origins.get(path) ?? path;
      const chain = hop === 0 ? [path] : graph.shortestPath(origin, path, { maxHop: hop })?.path;
      return chain ? { ...item, via: chain } : item;
    })
    .filter(({ hop }) => hop <= (options?.depth ?? Infinity))
    .sort((a, b) => a.hop - b.hop);
  const inputStatus = !inputFiles.length ? "empty" : missingFiles.length ? "partial" : "indexed";
  return { inputStatus, inputFiles, missingFiles, affectedTests };
}
