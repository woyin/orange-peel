import { analyzeImpactWithGraph, createImpactGraph } from "./change-impact.ts";
import type { ImpactGraph } from "./change-impact.ts";
import { symbolWave } from "./symbol-wave.ts";
import { isTestFile } from "./health.ts";
import type { ProjectIndexer } from "./indexer.ts";

export interface AffectedTestPath {
  path: string;
  hop: number;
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

  for (const file of inputFiles) {
    if (!Object.hasOwn(indexed, file)) {
      missingFiles.push(file);
      continue;
    }
    if (isTestFile(file)) {
      hops.set(file, 0);
      origins.set(file, file);
    }
    for (const { path, hop } of analyzeImpactWithGraph(graph, file, Infinity).impactedTests) {
      if (hop < (hops.get(path) ?? Infinity)) {
        hops.set(path, hop);
        origins.set(path, file);
      }
    }
  }

  const affectedTests = [...hops.keys()].sort()
    .map(path => {
      const hop = hops.get(path)!;
      if (!options?.explain) return { path, hop };
      const origin = origins.get(path) ?? path;
      const chain = hop === 0 ? [path] : graph.shortestPath(origin, path, { maxHop: hop })?.path;
      return chain ? { path, hop, via: chain } : { path, hop };
    })
    .filter(({ hop }) => hop <= (options?.depth ?? Infinity))
    .sort((a, b) => a.hop - b.hop);
  const inputStatus = !inputFiles.length ? "empty" : missingFiles.length ? "partial" : "indexed";
  return { inputStatus, inputFiles, missingFiles, affectedTests };
}
