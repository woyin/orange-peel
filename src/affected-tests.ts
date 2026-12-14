import { analyzeImpactWithGraph, createImpactGraph } from "./change-impact.ts";
import type { ImpactGraph } from "./change-impact.ts";
import { isTestFile } from "./health.ts";
import type { ProjectIndexer } from "./indexer.ts";

export interface AffectedTestsResult {
  inputStatus: "indexed" | "partial" | "empty";
  inputFiles: string[];
  missingFiles: string[];
  affectedTests: Array<{ path: string; hop: number }>;
}

export async function findAffectedTests(
  indexer: ProjectIndexer,
  files: string[],
  options?: { depth?: number },
): Promise<AffectedTestsResult> {
  await indexer.refresh(false);
  return findAffectedTestsWithGraph(createImpactGraph(indexer), files, options);
}

/** Batch entry point: one reverse graph and one SCC pass for every input file. */
export function findAffectedTestsWithGraph(
  graph: ImpactGraph,
  files: string[],
  options?: { depth?: number },
): AffectedTestsResult {
  const indexed = graph.files;
  const inputFiles = [...new Set(files.map(file => file.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "")))].sort();
  const missingFiles: string[] = [];
  const hops = new Map<string, number>();

  for (const file of inputFiles) {
    if (!Object.hasOwn(indexed, file)) {
      missingFiles.push(file);
      continue;
    }
    if (isTestFile(file)) hops.set(file, 0);
    for (const { path, hop } of analyzeImpactWithGraph(graph, file, Infinity).impactedTests) {
      if (hop < (hops.get(path) ?? Infinity)) hops.set(path, hop);
    }
  }

  const affectedTests = [...hops.keys()].sort()
    .map(path => ({ path, hop: hops.get(path)! }))
    .filter(({ hop }) => hop <= (options?.depth ?? Infinity))
    .sort((a, b) => a.hop - b.hop);
  const inputStatus = !inputFiles.length ? "empty" : missingFiles.length ? "partial" : "indexed";
  return { inputStatus, inputFiles, missingFiles, affectedTests };
}
