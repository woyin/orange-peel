import { isTestFile, stronglyConnectedComponents } from "./health.ts";
import type { ProjectIndexer } from "./indexer.ts";
import type { FileEntry } from "./types.ts";

export interface ChangeImpact {
  directProductionCount: number;
  directProduction: string[];
  transitiveProductionCount: number;
  transitiveProduction: Array<{ path: string; hop: number }>;
  affectedFolderCount: number;
  affectedFolders: string[];
  impactedTestCount: number;
  impactedTests: Array<{ path: string; hop: number }>;
  risk: {
    inFileCycle: boolean;
    touchesFileCycle: boolean;
    inFolderCycle: boolean;
    touchesFolderCycle: boolean;
    maxHop: number;
  };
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
  const goByFolder = new Map<string, string[]>();
  for (const entry of Object.values(files)) {
    if (entry.language === "Go") {
      const list = goByFolder.get(entry.folder) ?? [];
      list.push(entry.path);
      goByFolder.set(entry.folder, list);
    }
  }
  for (const entry of Object.values(files)) {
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

export function analyzeChangeImpact(indexer: ProjectIndexer, targetPath: string, limit = 20): ChangeImpact {
  const { files } = indexer.getCache();
  const target = files[targetPath];
  const reverse = buildReverseEdges(files);
  const productionHops = new Map<string, number>();
  const impactedTests = new Map<string, number>();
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
      (isTestFile(importer) ? impactedTests : productionHops).set(importer, nextHop);
      queue.push({ path: importer, hop: nextHop });
    }
  }

  const transitiveProd = [...productionHops.entries()]
    .filter(([file]) => file !== targetPath)
    .map(([file, hop]) => ({ path: file, hop }))
    .sort((a, b) => a.hop - b.hop || a.path.localeCompare(b.path));
  const directProd = transitiveProd.filter(item => item.hop === 1).map(item => item.path);
  const tests = [...impactedTests.entries()]
    .map(([file, hop]) => ({ path: file, hop }))
    .sort((a, b) => a.hop - b.hop || a.path.localeCompare(b.path));

  const folders = new Set<string>();
  if (target) folders.add(target.folder);
  for (const item of transitiveProd) {
    const entry = files[item.path];
    if (entry) folders.add(entry.folder);
  }
  const affectedFolders = [...folders].sort();

  const prodEntries = Object.values(files).filter(file => !isTestFile(file.path));
  const cyclicFiles = nodesInCycles(new Map(prodEntries.map(file => [file.path, file.resolvedImports])));
  const cyclicFolders = nodesInCycles(new Map(indexer.getFolders().map(folder => [folder.path, folder.internalDeps])));

  const inFileCycle = cyclicFiles.has(targetPath);
  const touchesFileCycle = inFileCycle || directProd.some(file => cyclicFiles.has(file));
  const inFolderCycle = target ? cyclicFolders.has(target.folder) : false;
  const touchesFolderCycle = inFolderCycle || directProd.some(file => {
    const folder = files[file]?.folder;
    return folder !== undefined && cyclicFolders.has(folder);
  });
  const maxHop = Math.max(0, ...transitiveProd.map(item => item.hop), ...tests.map(item => item.hop));

  return {
    directProductionCount: directProd.length,
    directProduction: directProd.slice(0, limit),
    transitiveProductionCount: transitiveProd.length,
    transitiveProduction: transitiveProd.slice(0, limit),
    affectedFolderCount: affectedFolders.length,
    affectedFolders: affectedFolders.slice(0, limit),
    impactedTestCount: tests.length,
    impactedTests: tests.slice(0, limit),
    risk: { inFileCycle, touchesFileCycle, inFolderCycle, touchesFolderCycle, maxHop },
  };
}
