import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isTestFile } from "./health.ts";
import { TOOL_DEFAULTS } from "./tool-specs.ts";
import type { AffectedTestsResult } from "./affected-tests.ts";
import type { ImpactGraph } from "./change-impact.ts";
import type { ProjectIndexer } from "./indexer.ts";
import type { FileEntry } from "./types.ts";

// Recognize a deliberately small ESM grammar. Unknown syntax keeps the test in wave one.
function namedClause(text: string, keyword: "import" | "export") {
  const match = /^(import|export)\s*\{([^{}]+)\}\s*from\s*(['"])([^'"\\\s]+)\3\s*;/.exec(text);
  if (!match || match[1] !== keyword) return;
  const names: string[] = [];
  for (const part of match[2].trim().replace(/,$/, "").split(",")) {
    const pair = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(part.trim());
    if (!pair) return;
    names.push(keyword === "export" ? pair[2] ?? pair[1] : pair[1]);
  }
  return { names, specifier: match[4], rest: text.slice(match[0].length).trimStart() };
}

function importedNames(source: string, specifiers: string[]) {
  const names: string[] = [];
  let text = source.trimStart();
  while (text.startsWith("import")) {
    const clause = namedClause(text, "import");
    if (clause) {
      if (specifiers.includes(clause.specifier)) names.push(...clause.names);
      text = clause.rest;
      continue;
    }
    // A test framework often precedes the barrel import. Never skip a default
    // or namespace import of the barrel itself, including a second alias.
    const other = /^import\s+(?:[\w$]+|\*\s+as\s+[\w$]+)\s+from\s*(['"])([^'"\\\s]+)\1\s*;/.exec(text);
    if (!other || specifiers.includes(other[2])) return;
    text = text.slice(other[0].length).trimStart();
  }
  if (names.length && !/\b(?:import|require|export)\b/.test(text)) return names;
}

function barrelNames(indexer: ProjectIndexer, file: FileEntry, source: string, affected: Set<string>) {
  const bySpecifier = new Map<string, string>();
  for (const target of file.resolvedImports) {
    for (const spec of indexer.scopeImportSpecifiers(file, target)) bySpecifier.set(spec, target);
  }
  const names = new Map<string, boolean>();
  let text = source.trimStart();
  while (text) {
    const clause = namedClause(text, "export");
    if (!clause) return;
    const target = bySpecifier.get(clause.specifier);
    if (!target) return;
    for (const name of clause.names) {
      if (names.has(name)) return;
      names.set(name, affected.has(target));
    }
    text = clause.rest;
  }
  return names;
}

export async function symbolWave(indexer: ProjectIndexer, graph: ImpactGraph, result: AffectedTestsResult) {
  const paths = result.affectedTests.map(test => test.path);
  if (result.inputStatus !== "indexed") return paths;
  // A shared Java builder can fan out to the entire module. Only change scheduling,
  // never the full candidate set. A second input could depend on a different hub.
  const [input] = result.inputFiles;
  if (result.inputFiles.length === 1 && paths.length > TOOL_DEFAULTS.impactLimit &&
      graph.files[input]?.language === "Java" && !isTestFile(input)) {
    const direct = result.affectedTests.filter(test => test.hop === 1);
    if (direct.length) return direct.map(test => test.path);
  }
  // Include every alternate path, even if it is longer than the explanation chain.
  const inputs = new Set(result.inputFiles);
  const affected = new Set(inputs);
  for (const file of affected) {
    for (const importer of graph.reverse.get(file) ?? []) affected.add(importer);
  }
  const cache = new Map<string, ReturnType<typeof barrelNames>>();
  const read = (file: string) => readFile(join(indexer.root, file), "utf8").catch(() => "");
  async function canDefer(path: string) {
    const test = graph.files[path];
    if (inputs.has(path) || !/\.[cm]?[jt]sx?$/.test(path)) return false;
    const targets = test.resolvedImports.filter(target => affected.has(target));
    if (targets.length !== 1) return false;
    const barrel = targets[0];
    if (inputs.has(barrel) || graph.cyclicFiles.has(barrel) || !/\.[cm]?[jt]sx?$/.test(barrel)) return false;
    const imported = importedNames(await read(path), indexer.scopeImportSpecifiers(test, barrel));
    if (!imported) return false;
    if (!cache.has(barrel)) cache.set(barrel, barrelNames(indexer, graph.files[barrel], await read(barrel), affected));
    const names = cache.get(barrel);
    return imported.every(name => names?.get(name) === false);
  }
  const first: string[] = [];
  for (const path of paths) if (!await canDefer(path)) first.push(path);
  return first;
}
