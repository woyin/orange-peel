import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { ProjectIndexer } from "./indexer.ts";

export interface HealthOptions {
  maxLines?: number;
  topFanIn?: number;
  includeTests?: boolean;
  maxCycles?: number;
}

export interface HotspotEntry {
  path: string;
  fanIn: number;
  productionFanIn: number;
  kind: "file" | "go-package";
}

export interface LargeFileEntry {
  path: string;
  lines: number;
  language: string;
}

export interface HealthReport {
  totalFiles: number;
  productionFiles: number;
  maxLines: number;
  fileCycles: string[][];
  folderCycles: string[][];
  hotspots: HotspotEntry[];
  largeFiles: LargeFileEntry[];
}

/**
 * Impact classification treats anything under a `test`, `tests` or `__tests__` directory as a test.
 * Route discovery in `frontend-frameworks.ts` uses a narrower rule so real `/test` pages stay routable.
 */
export function isTestFile(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  const parts = relPath.split("/");
  if (/(?:Test|Tests|TestCase)\.java$/.test(base) && !/(?:^|\/)src\/main\/java\//.test(relPath)) return true;
  return /(?:_test\.go|\.(?:test|spec)\.[^.]+|^test_.*\.py|_test\.py)$/i.test(base) ||
    parts.some(part => part === "__tests__" || part === "tests" || part === "test");
}

const comparePaths = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

type Graph = Map<string, string[]>;

interface SearchFrame {
  node: string;
  next: number;
}

export function stronglyConnectedComponents(graph: Graph): string[][] {
  const indexes = new Map<string, number>();
  const lowlinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const search: SearchFrame[] = [];
  const components: string[][] = [];

  const visit = (node: string) => {
    const index = indexes.size;
    indexes.set(node, index);
    lowlinks.set(node, index);
    stack.push(node);
    onStack.add(node);
    search.push({ node, next: 0 });
  };

  // Iterative Tarjan traversal keeps long dependency chains off the call stack.
  for (const start of graph.keys()) {
    if (indexes.has(start)) continue;
    visit(start);
    while (search.length) {
      const frame = search[search.length - 1];
      const { node } = frame;
      const target = graph.get(node)![frame.next++];
      if (target !== undefined) {
        if (!indexes.has(target)) visit(target);
        else if (onStack.has(target)) lowlinks.set(node, Math.min(lowlinks.get(node)!, indexes.get(target)!));
        continue;
      }

      if (lowlinks.get(node) === indexes.get(node)) {
        const component: string[] = [];
        let member: string;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          component.push(member);
        } while (member !== node);
        components.push(component);
      }
      search.pop();
      const parent = search[search.length - 1]?.node;
      if (parent !== undefined) lowlinks.set(parent, Math.min(lowlinks.get(parent)!, lowlinks.get(node)!));
    }
  }
  return components;
}

function findCycles(graph: Graph, limit: number): string[][] {
  const cycles: string[][] = [];
  if (limit === 0) return cycles;
  for (const [node, targets] of graph) {
    graph.set(node, [...new Set(targets.filter(target => target !== node && graph.has(target)))].sort(comparePaths));
  }

  const neighbors: Graph = new Map();
  const budgets = new Map<string, { steps: number }>();
  for (const component of stronglyConnectedComponents(graph)) {
    const members = new Set(component);
    const budget = { steps: 64 * component.length };
    for (const node of component) {
      const targets = graph.get(node)!.filter(target => members.has(target));
      if (!targets.length) continue;
      neighbors.set(node, targets);
      budgets.set(node, budget);
      budget.steps += 4 * targets.length;
    }
  }

  // Sorted starts and edges yield lexicographic order. Restrict each search to
  // nodes at or after its start so each directed cycle has one representation.
  for (const start of [...neighbors.keys()].sort(comparePaths)) {
    const budget = budgets.get(start)!;
    if (budget.steps === 0) continue;
    const search: SearchFrame[] = [{ node: start, next: 0 }];
    const inPath = new Set([start]);
    while (search.length && budget.steps > 0) {
      budget.steps--;
      const frame = search[search.length - 1];
      const target = neighbors.get(frame.node)![frame.next++];
      if (target === undefined) {
        search.pop();
        inPath.delete(frame.node);
      } else if (target === start) {
        cycles.push([...search.map(({ node }) => node), start]);
        if (cycles.length >= limit) return cycles;
      } else if (target > start && !inPath.has(target)) {
        search.push({ node: target, next: 0 });
        inPath.add(target);
      }
    }
  }
  return cycles;
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function countLines(root: string, file: string, boundaryCache: Map<string, boolean>): Promise<number | undefined> {
  const target = path.resolve(root, file);
  if (!isWithin(root, target)) return;
  try {
    const canonical = await realpath(target);
    const parent = path.dirname(canonical);
    let withinRoot = boundaryCache.get(parent);
    if (withinRoot === undefined) {
      withinRoot = isWithin(root, parent);
      boundaryCache.set(parent, withinRoot);
    }
    if (!withinRoot || !(await stat(canonical)).isFile()) return;
    const source = await readFile(canonical, "utf8");
    let lines = source.length > 0 && !source.endsWith("\n") ? 1 : 0;
    for (let newline = source.indexOf("\n"); newline !== -1; newline = source.indexOf("\n", newline + 1)) lines++;
    return lines;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP" && code !== "EISDIR") throw error;
  }
}

export async function analyzeHealth(indexer: ProjectIndexer, options: HealthOptions = {}): Promise<HealthReport> {
  const { maxLines = 800, topFanIn = 10, includeTests = false, maxCycles = 20 } = options;
  const { files } = indexer.getCache();
  const allFiles = Object.values(files);
  const production = allFiles.filter(file => !isTestFile(file.path));
  const productionPaths = new Set(production.map(file => file.path));
  const active = includeTests ? allFiles : production;
  const cycleLimit = Math.max(0, Math.floor(maxCycles) || 0);
  const fileCycles = findCycles(new Map(active.map(file => [file.path, file.resolvedImports])), cycleLimit);
  const folderCycles = findCycles(new Map(indexer.getFolders().map(folder => [folder.path, folder.internalDeps])), cycleLimit);

  const counts = new Map<string, HotspotEntry>();
  for (const file of allFiles) {
    for (const target of new Set(file.resolvedImports)) {
      let entry = counts.get(target);
      if (!entry) {
        entry = { path: target, fanIn: 0, productionFanIn: 0, kind: Object.hasOwn(files, target) ? "file" : "go-package" };
        counts.set(target, entry);
      }
      entry.fanIn++;
      if (productionPaths.has(file.path)) entry.productionFanIn++;
    }
  }
  const hotspots = [...counts.values()].filter(entry => entry.fanIn >= 2)
    .sort((a, b) => b.productionFanIn - a.productionFanIn || b.fanIn - a.fanIn || comparePaths(a.path, b.path))
    .slice(0, Math.max(0, topFanIn));

  const candidates = active.filter(file => !(file.size < maxLines - 1 || (maxLines > 0 && file.size === 0)));
  const largeFiles: LargeFileEntry[] = [];
  const root = await realpath(indexer.root).catch(error => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
  if (root !== undefined) {
    const boundaryCache = new Map<string, boolean>();
    for (let offset = 0; offset < candidates.length; offset += 24) {
      const results = await Promise.all(candidates.slice(offset, offset + 24).map(async file => {
        const lines = await countLines(root, file.path, boundaryCache);
        return lines !== undefined && lines >= maxLines ? { path: file.path, lines, language: file.language } : undefined;
      }));
      for (const entry of results) if (entry !== undefined) largeFiles.push(entry);
    }
  }
  largeFiles.sort((a, b) => b.lines - a.lines || comparePaths(a.path, b.path));

  return {
    totalFiles: allFiles.length, productionFiles: production.length, maxLines,
    fileCycles, folderCycles, hotspots, largeFiles: largeFiles.slice(0, 25),
  };
}

export function formatHealth(report: HealthReport): string {
  const { productionFiles, totalFiles, maxLines, fileCycles, folderCycles, hotspots, largeFiles } = report;
  const section = (label: string, entries: string[]) => entries.length
    ? [`${label}:`, ...entries.map(entry => `  ${entry}`)] : [`${label}: none`];
  const formatCycles = (cycles: string[][]) => {
    const ordered = [...cycles].sort((a, b) => a.length - b.length || comparePaths(a.join("\0"), b.join("\0")));
    const shown = ordered.slice(0, 5).map(cycle => cycle.join(" → "));
    if (ordered.length > 5) shown.push(`… (+${ordered.length - 5} more cycles)`);
    return shown;
  };
  return [
    `Project health · ${productionFiles} production files (${totalFiles} total) · ${fileCycles.length} file cycles · ${folderCycles.length} folder cycles · ${largeFiles.length} large files (>=${maxLines} lines)`,
    ...section("File cycles", formatCycles(fileCycles)),
    ...section("Folder cycles", formatCycles(folderCycles)),
    ...section("High fan-in hotspots", hotspots.map(({ path, kind, fanIn, productionFanIn }) =>
      `${path}${kind === "go-package" ? " [Go package]" : ""} — ${fanIn} importers (${productionFanIn} prod)`)),
    ...section(`Large files (>=${maxLines} lines)`, largeFiles.map(({ path, lines, language }) => `${path} — ${lines} lines (${language})`)),
  ].join("\n");
}
