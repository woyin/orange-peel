import { analyzeImpactWithGraph, createImpactGraph } from "./change-impact.ts";
import type { ImpactGraph } from "./change-impact.ts";
import { isTestFile } from "./health.ts";
import type { ProjectIndexer } from "./indexer.ts";

import { explainImpact, type ImpactEvidence } from "./impact-evidence.ts";

export interface DiffImpactReport {
  evidence?: ImpactEvidence;
  changedFiles: string[];
  missingFiles: string[];
  directProductionCount: number;
  directProduction: string[];
  transitiveProductionCount: number;
  transitiveProduction: Array<{ path: string; hop: number }>;
  affectedFolderCount: number;
  affectedFolders: string[];
  impactedTestCount: number;
  impactedTests: Array<{ path: string; hop: number; inline?: true }>;
  risk: {
    inFileCycleFiles: string[];
    touchesFileCycle: boolean;
    inFolderCycleFolders: string[];
    touchesFolderCycle: boolean;
    maxHop: number;
  };
}

export async function analyzeDiffImpact(
  indexer: ProjectIndexer,
  files: string[],
  options?: { depth?: number; limit?: number; explain?: boolean },
): Promise<DiffImpactReport> {
  return (await analyzeDiffSnapshot(indexer, files, options)).report;
}

/** Git comparison needs cycle membership even for files whose contents did not change. */
export async function analyzeDiffSnapshot(
  indexer: ProjectIndexer,
  files: string[],
  options?: { depth?: number; limit?: number; explain?: boolean; baselineFiles?: ImpactGraph["files"] },
) {
  await indexer.refresh(false);
  const graph = createImpactGraph(indexer);
  const report = analyzeDiffImpactWithGraph(graph, files, options);
  if (options?.explain) report.evidence = await explainImpact(indexer, graph, report, options.baselineFiles);
  return { report, cyclicFiles: graph.cyclicFiles, cyclicFolders: graph.cyclicFolders };
}

/** Batch entry point: one reverse graph and one SCC pass for every changed file. */
export function analyzeDiffImpactWithGraph(
  graph: ImpactGraph,
  files: string[],
  options?: { depth?: number; limit?: number },
): DiffImpactReport {
  const indexed = graph.files;
  const inputFiles = [...new Set(files.map(file => file.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "")))].sort();
  const changedFiles = inputFiles.filter(file => Object.hasOwn(indexed, file));
  const missingFiles = inputFiles.filter(file => !Object.hasOwn(indexed, file));
  const changed = new Set(changedFiles);
  const direct = new Set<string>();
  const productionHops = new Map<string, number>();
  const testHops = new Map<string, number>();
  const folders = new Set<string>();
  const fileCycles: string[] = [];
  const folderCycles = new Set<string>();
  let touchesFileCycle = false;
  let touchesFolderCycle = false;
  let maxHop = 0;

  for (const file of changedFiles) {
    const impact = analyzeImpactWithGraph(graph, file, Infinity);

    for (const path of impact.directProduction) {
      if (!changed.has(path)) direct.add(path);
    }
    for (const { path, hop } of impact.transitiveProduction) {
      if (!changed.has(path) && hop < (productionHops.get(path) ?? Infinity)) productionHops.set(path, hop);
    }
    if (isTestFile(file)) testHops.set(file, 0);
    for (const { path, hop } of impact.impactedTests) {
      if (hop < (testHops.get(path) ?? Infinity)) testHops.set(path, hop);
    }
    for (const folder of impact.affectedFolders) folders.add(folder);
    if (impact.risk.inFileCycle) fileCycles.push(file);
    if (impact.risk.inFolderCycle) folderCycles.add(indexed[file].folder);
    touchesFileCycle ||= impact.risk.touchesFileCycle;
    touchesFolderCycle ||= impact.risk.touchesFolderCycle;
    maxHop = Math.max(maxHop, impact.risk.maxHop);
  }

  const depth = options?.depth ?? Infinity;
  const limit = Math.min(options?.limit ?? 30, 500);
  const byHop = (hops: Map<string, number>) => [...hops]
    .filter(([, hop]) => hop <= depth)
    .map(([path, hop]) => ({ path, hop }))
    .sort((a, b) => a.hop - b.hop || a.path.localeCompare(b.path));
  const transitiveProduction = byHop(productionHops);
  const impactedTests = byHop(testHops).map(item => indexed[item.path]?.inlineTests
    ? { ...item, inline: true as const } : item);

  return {
    changedFiles,
    missingFiles,
    directProductionCount: direct.size,
    directProduction: [...direct].sort().slice(0, limit),
    transitiveProductionCount: transitiveProduction.length,
    transitiveProduction: transitiveProduction.slice(0, limit),
    affectedFolderCount: folders.size,
    affectedFolders: [...folders].sort().slice(0, limit),
    impactedTestCount: impactedTests.length,
    impactedTests: impactedTests.slice(0, limit),
    risk: {
      inFileCycleFiles: fileCycles,
      touchesFileCycle,
      inFolderCycleFolders: [...folderCycles].sort(),
      touchesFolderCycle,
      maxHop,
    },
  };
}

function codeSpan(path: string): string {
  const longestRun = Math.max(0, ...(path.match(/`+/g) ?? []).map(run => run.length));
  const fence = "`".repeat(longestRun + 1);
  return `${fence} ${path} ${fence}`;
}

export function formatDiffImpactMarkdown(report: DiffImpactReport): string {
  const { risk } = report;
  const paths = (items: string[]) => items.map(codeSpan).join(", ");
  const lines = [
    "## Change impact",
    "",
    `### Changed files (${report.changedFiles.length})`,
    ...(report.changedFiles.length ? report.changedFiles.map(file => `- ${codeSpan(file)}`) : ["None."]),
  ];
  if (report.missingFiles.length) lines.push(`- Missing from index: ${paths(report.missingFiles)}`);

  lines.push(
    "",
    "### Blast radius",
    `- Direct production files: ${report.directProductionCount}`,
    `- Transitive production files (including direct): ${report.transitiveProductionCount}`,
    `- Affected folders (${report.affectedFolderCount}): ${paths(report.affectedFolders) || "None shown"}`,
  );
  const hiddenFolders = report.affectedFolderCount - report.affectedFolders.length;
  if (hiddenFolders > 0) lines.push(`- ${hiddenFolders} more affected folders`);

  lines.push(
    "",
    "### Cycle risk",
    `- Touches a file cycle: ${risk.touchesFileCycle ? "Yes" : "No"}`,
    `- Touches a folder cycle: ${risk.touchesFolderCycle ? "Yes" : "No"}`,
    `- Maximum hop: ${risk.maxHop}`,
  );
  if (risk.inFileCycleFiles.length) lines.push(`- Changed files in cycles: ${paths(risk.inFileCycleFiles)}`);
  if (risk.inFolderCycleFolders.length) lines.push(`- Changed folders in cycles: ${paths(risk.inFolderCycleFolders)}`);

  lines.push("", `### Impacted tests (${report.impactedTestCount})`);
  if (!report.impactedTestCount) lines.push("None.");
  for (const { path, hop } of report.impactedTests) lines.push(`- ${codeSpan(path)} (hop ${hop})`);
  const hiddenTests = report.impactedTestCount - report.impactedTests.length;
  if (hiddenTests > 0) lines.push(`- ${hiddenTests} more impacted tests`);
  if (report.evidence) {
    lines.push("", "### Import evidence (importer → dependency)");
    for (const { chain, edges } of report.evidence.paths) {
      const steps = edges.map(({ kind, specifier }, i) =>
        ` → ${codeSpan(chain[i + 1])} (${kind}${specifier ? ` ${codeSpan(specifier)}` : ""})`);
      lines.push(`- ${codeSpan(chain[0])}${steps.join("")}`);
    }
    for (const { file, reason } of report.evidence.skipped) lines.push(`- Skipped ${codeSpan(file)} (${reason})`);
    for (const { file, specifier } of report.evidence.unresolved) {
      lines.push(`- Unresolved relative import in ${codeSpan(file)}: ${codeSpan(specifier)}`);
    }
    if (report.evidence.truncated) lines.push("- Evidence truncated by report limits.");
  }
  return lines.join("\n");
}
