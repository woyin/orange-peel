import type { ImpactGraph } from "./change-impact.ts";
import type { DiffImpactReport } from "./diff-impact.ts";
import { importEvidenceResolver } from "./flow.ts";
import type { ProjectIndexer } from "./indexer.ts";

interface ImportEvidence {
  kind: "resolved" | "candidate";
  specifier?: string;
}

export interface ImpactEvidence {
  paths: Array<{ target: string; chain: string[]; edges: ImportEvidence[] }>;
  unresolved: Array<{ file: string; specifier: string }>;
  skipped: Array<{ file: string; reason: string }>;
  truncated: boolean;
}

/** Explain displayed paths and newly broken imports. Edges point from importer to dependency. */
export async function explainImpact(
  indexer: ProjectIndexer, graph: ImpactGraph, report: DiffImpactReport, baselineFiles?: ImpactGraph["files"],
): Promise<ImpactEvidence> {
  const resolve = importEvidenceResolver(indexer);
  const paths: ImpactEvidence["paths"] = [];
  const unresolved: ImpactEvidence["unresolved"] = [];
  const inspected = new Set(report.changedFiles);
  const skipped = report.missingFiles.map(file => ({ file, reason: indexer.unindexedReason(file) }));
  let truncated = report.transitiveProductionCount > report.transitiveProduction.length ||
    report.impactedTestCount > report.impactedTests.length || report.affectedFolderCount > report.affectedFolders.length;
  // Bound extra work and output even for deep graphs and large --limit values.
  let remaining = 500;
  for (const { path: target, hop } of [...report.impactedTests, ...report.transitiveProduction]) {
    if (hop + 1 > remaining) {
      truncated = true;
      continue;
    }
    const match = graph.shortestPath(report.changedFiles, target, { maxHop: hop });
    if (!match) {
      truncated = true;
      continue;
    }
    const chain = match.path.reverse();
    remaining -= chain.length;
    const edges: ImportEvidence[] = [];
    for (let i = 0; i + 1 < chain.length; i++) {
      const importer = graph.files[chain[i]];
      const dependency = graph.files[chain[i + 1]];
      inspected.add(importer.path);
      const [specifier] = await resolve(importer, dependency);
      // Go imports identify packages, not the particular member that changed.
      const kind = specifier && importer.resolvedImports.includes(dependency.path) ? "resolved" : "candidate";
      edges.push({ kind, ...(specifier ? { specifier } : {}) });
    }
    paths.push({ target, chain, edges });
  }
  // Deleted dependencies leave no edge in the new graph. Check unchanged callers
  // after visible paths, and only surface imports that resolved in the baseline.
  function* importers() {
    yield* inspected;
    if (!baselineFiles) return;
    for (const file of Object.keys(graph.files).sort()) {
      if (!inspected.has(file) && baselineFiles[file]?.resolvedSpecifiers?.length) yield file;
    }
  }
  for (const file of importers()) {
    const entry = graph.files[file];
    const outsidePaths = !inspected.has(file);
    if (outsidePaths && entry.imports.length === entry.resolvedSpecifiers?.length) continue;
    const resolved = new Set(entry.resolvedSpecifiers);
    const previouslyResolved = outsidePaths ? new Set(baselineFiles?.[file]?.resolvedSpecifiers) : undefined;
    for (const specifier of entry.imports) {
      if (!specifier.startsWith(".") || resolved.has(specifier)) continue;
      if (previouslyResolved && !previouslyResolved.has(specifier)) continue;
      if (unresolved.length === 50) return { paths, skipped, unresolved, truncated: true };
      unresolved.push({ file, specifier });
    }
  }
  return { paths, skipped, unresolved, truncated };
}
