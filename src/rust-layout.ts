import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { FileEntry } from "./types.ts";

const posix = path.posix;
const identifier = /^(?:r#)?[A-Za-z_]\w*$/;
const sourceNames = /^(?:lib|main|mod)\.rs$/;

function rustTokens(source: string): string[] {
  const tokens: string[] = [];
  const pattern = /\/\/[^\n]*|\/\*|\b(?:br|r)(#*)"[\s\S]*?"\1|b?"(?:\\[\s\S]|[^"\\])*"|b?'(?:\\.|[^'\n\\])'|(?:r#)?[A-Za-z_]\w*|::|[^\s]/g;
  for (let token = pattern.exec(source); token; token = pattern.exec(source)) {
    const value = token[0];
    if (value === "/*") {
      let depth = 1;
      let end = pattern.lastIndex;
      while (end < source.length && depth) {
        if (source.startsWith("/*", end)) { depth++; end += 2; }
        else if (source.startsWith("*/", end)) { depth--; end += 2; }
        else end++;
      }
      pattern.lastIndex = end;
    } else if (!value.startsWith("//") && !value.includes('"') && !value.includes("'")) {
      tokens.push(value.replace(/^r#/, ""));
    }
  }
  return tokens;
}

const inlineTestAttributes = new Set(["test", "rstest", "test_case", "wasm_bindgen_test"]);

function isTestAttribute(tokens: string[], start: number, end: number, depth = 0): boolean {
  if (depth > 8) return false;
  let index = start;
  if (tokens[index] === "::") index++;
  const parts: string[] = [];
  while (identifier.test(tokens[index] ?? "")) {
    parts.push(tokens[index++]);
    if (tokens[index] !== "::") break;
    index++;
  }
  if (!parts.length) return false;
  if (inlineTestAttributes.has(parts.at(-1)!)) return true;
  if (parts.length !== 1 || parts[0] !== "cfg_attr" || tokens[index] !== "(") return false;
  let close = index + 1;
  let nesting = 1;
  for (; close < end; close++) {
    if (tokens[close] === "(") nesting++;
    else if (tokens[close] === ")" && --nesting === 0) break;
  }
  if (close >= end) return false;
  const args: Array<[number, number]> = [];
  let argumentStart = index + 1;
  let level = 0;
  for (let cursor = index + 1; cursor < close; cursor++) {
    const token = tokens[cursor];
    if (token === "(" || token === "[" || token === "{") level++;
    else if (token === ")" || token === "]" || token === "}") level--;
    else if (token === "," && level === 0) {
      args.push([argumentStart, cursor]);
      argumentStart = cursor + 1;
    }
  }
  args.push([argumentStart, close]);
  return args.slice(1).some(([from, to]) => isTestAttribute(tokens, from, to, depth + 1));
}

export function rustIndexAnalysis(source: string) {
  const tokens = rustTokens(source);
  return { imports: collectRustImports(tokens), inlineTests: containsTests(tokens) };
}

export function hasRustInlineTests(source: string): boolean {
  return containsTests(rustTokens(source));
}

function containsTests(tokens: string[]): boolean {
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index] !== "#" || tokens[index + 1] !== "[") continue;
    let depth = 1;
    let end = index + 2;
    for (; end < tokens.length && depth > 0; end++) {
      if (tokens[end] === "[") depth++;
      else if (tokens[end] === "]") depth--;
    }
    if (depth !== 0) continue;
    if (isTestAttribute(tokens, index + 2, end - 1)) return true;
    index = end - 1;
  }
  return false;
}

function expandUse(tokens: string[], start: number): string[] {
  const imports: string[] = [];
  let index = start;
  const readTree = (prefix: string[], depth: number): void => {
    if (depth > 32) return;
    const name = [...prefix];
    while (identifier.test(tokens[index] ?? "") || tokens[index] === "*") {
      name.push(tokens[index++]);
      if (tokens[index] !== "::") break;
      index++;
    }
    if (tokens[index] === "{") {
      index++;
      while (index < tokens.length && tokens[index] !== "}" && tokens[index] !== ";") {
        const before = index;
        readTree(name, depth + 1);
        if (tokens[index] !== "," || index === before) break;
        index++;
      }
      if (tokens[index] === "}") index++;
      return;
    }
    if (tokens[index] === "as") index += 2;
    if (name.length && [",", "}", ";"].includes(tokens[index])) {
      if (prefix.length && name.at(-1) === "self") name.pop();
      imports.push(name.join("::"));
    }
  };
  if (tokens[index] === "::") index++;
  readTree([], 0);
  return imports;
}

export function rustImports(source: string): string[] {
  return collectRustImports(rustTokens(source));
}

function collectRustImports(tokens: string[]): string[] {
  const imports = new Set<string>();
  let braceDepth = 0;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === "{") braceDepth++;
    else if (token === "}") braceDepth--;
    else if (token === "mod" && braceDepth === 0 && identifier.test(tokens[index + 1] ?? "") && tokens[index + 2] === ";") {
      imports.add(`mod ${tokens[index + 1]}`);
    } else if (token === "use" && braceDepth === 0) {
      for (const specifier of expandUse(tokens, index + 1)) imports.add(specifier);
    }
  }
  return [...imports].sort();
}

type Dependency = { name: string; path?: string; workspace?: boolean };
type Manifest = { dir: string; name?: string; libPath?: string; libName?: string; bins: string[]; deps: Dependency[]; shared: Dependency[] };

function localPath(dir: string, value: string): string | undefined {
  if (posix.isAbsolute(value) || value.includes("\\")) return;
  const relative = posix.join(dir, value);
  if (relative !== ".." && !relative.startsWith("../")) return relative;
}

const literal = /^(?:"([^"\r\n]*)"|'([^'\r\n]*)')/;
function stringValue(raw: string): string | undefined {
  const match = raw.match(literal);
  return match?.[1] ?? match?.[2];
}

function manifestField(text: string): { key: string; value: string } | undefined {
  const field = text.match(/^(?:([\w-]+)|"([\w-]+)"|'([\w-]+)')\s*=\s*(.+)$/);
  if (!field) return undefined;
  const [, bare, quoted, single, value] = field;
  return { key: bare ?? quoted ?? single, value };
}

function applyManifestField(manifest: Manifest, section: string, key: string, value: string): void {
  const string = stringValue(value);
  if (section === "package" && key === "name") manifest.name = string;
  if (section === "lib" && key === "path") manifest.libPath = string;
  if (section === "lib" && key === "name") manifest.libName = string;
  if (section === "bin" && key === "path" && string) manifest.bins.push(string);
}

function applyDependencyField(target: Map<string, Dependency>, section: string, key: string, value: string): void {
  const table = section.match(/(?:^|\.)(?:dev-|build-)?dependencies(?:\.([\w-]+))?$/);
  if (!table) return;
  if (table[1]) {
    const mapKey = `${section}:${table[1]}`;
    const dep = target.get(mapKey) ?? { name: table[1] };
    if (key === "path") dep.path = stringValue(value);
    if (key === "workspace") dep.workspace = /^true\b/.test(value);
    target.set(mapKey, dep);
    return;
  }
  if (!value.startsWith("{")) return;
  const match = value.match(/(?:^\{|,)\s*path\s*=\s*([^,}]+)/);
  const dep = { name: key, path: match ? stringValue(match[1]) : undefined, workspace: /(?:^\{|,)\s*workspace\s*=\s*true\b/.test(value) };
  target.set(`${section}:${key}`, dep);
}

function parseManifest(dir: string, source: string): Manifest {
  const manifest: Manifest = { dir, bins: [], deps: [], shared: [] };
  let section = "";
  const dependencies = new Map<string, Dependency>();
  const shared = new Map<string, Dependency>();
  for (const line of source.split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    const heading = text.match(/^\[\[?([^\]]+)\]\]?\s*(?:#.*)?$/);
    if (heading) { section = heading[1]; continue; }
    const field = manifestField(text);
    if (!field) continue;
    applyManifestField(manifest, section, field.key, field.value);
    applyDependencyField(section.startsWith("workspace.") ? shared : dependencies, section, field.key, field.value);
  }
  manifest.deps = [...dependencies.values()];
  manifest.shared = [...shared.values()];
  return manifest;
}

type Location = { root: string; names: string[] };

function buildCrateModules(entries: Map<string, FileEntry>, rootOwners: Map<string, Manifest>) {
  const crateModules = new Map<string, Map<string, string>>();
  const locations = new Map<string, Location[]>();
  const modEdges = new Map<string, Map<string, string>>();
  function indexModules(moduleRoot: string) {
    const modules = new Map<string, string>();
    const queue: Array<{ file: string; names: string[] }> = [{ file: moduleRoot, names: [] }];
    const seen = new Set<string>();
    for (const { file, names } of queue) {
      if (seen.has(file)) continue;
      seen.add(file);
      modules.set(names.join("::"), file);
      const previous = locations.get(file) ?? [];
      previous.push({ root: moduleRoot, names });
      locations.set(file, previous);
      const dir = file === moduleRoot || posix.basename(file) === "mod.rs" ? posix.dirname(file) : file.slice(0, -3);
      for (const specifier of entries.get(file)?.imports ?? []) {
        if (!specifier.startsWith("mod ")) continue;
        const name = specifier.slice(4);
        const base = posix.join(dir, name);
        const matches = [`${base}.rs`, posix.join(base, "mod.rs")].filter(item => entries.has(item));
        if (matches.length !== 1) continue;
        const edge = modEdges.get(file) ?? new Map<string, string>();
        edge.set(specifier, matches[0]);
        modEdges.set(file, edge);
        queue.push({ file: matches[0], names: [...names, name] });
      }
    }
    crateModules.set(moduleRoot, modules);
  }
  for (const file of rootOwners.keys()) indexModules(file);
  for (const file of entries.keys()) {
    if (!locations.has(file) && sourceNames.test(posix.basename(file))) indexModules(file);
  }
  return { crateModules, locations, modEdges };
}

function resolveDependencyRoot(manifest: Manifest, name: string, manifests: Map<string, Manifest>,
  libraryPaths: Map<string, string>, ancestors: (dir: string) => Generator<string>): string | undefined {
  const targets = new Set<string>();
  for (const dependency of manifest.deps.filter(dep => dep.name.replaceAll("-", "_") === name)) {
    let paths: Array<string | undefined> = [];
    if (dependency.workspace) {
      for (const dir of ancestors(manifest.dir)) {
        const shared = manifests.get(dir)?.shared.filter(item => item.name === dependency.name && item.path);
        if (!shared?.length) continue;
        paths = shared.map(item => localPath(dir, item.path!));
        break;
      }
    } else if (dependency.path) paths = [localPath(manifest.dir, dependency.path)];
    for (const dir of paths) {
      const file = dir && libraryPaths.get(dir);
      if (file) targets.add(file);
    }
  }
  if (targets.size === 1) return targets.values().next().value;
  const localLib = libraryPaths.get(manifest.dir);
  if (!targets.size && localLib && (manifest.libName ?? manifest.name)?.replaceAll("-", "_") === name) return localLib;
}

function splitSpecifierPrefix(specifier: string, location: Location, moduleRoot: string): { parts: string[]; names: string[]; root: string } | undefined {
  const parts = specifier.split("::");
  if (parts[0] === "crate") return { parts: parts.slice(1), names: [], root: moduleRoot };
  if (parts[0] === "self") return { parts: parts.slice(1), names: location.names, root: moduleRoot };
  if (parts[0] !== "super") return { parts, names: [], root: moduleRoot };
  let level = 0;
  while (parts[level] === "super") level++;
  if (level > location.names.length) return undefined;
  return {
    parts: parts.slice(level),
    names: location.names.slice(0, location.names.length - level),
    root: moduleRoot,
  };
}

function matchModule(modules: Map<string, string> | undefined, names: string[], parts: string[], location: Location, root: string, entries: Map<string, FileEntry>): string | undefined {
  const module = modules?.get([...names, ...parts].join("::"));
  if (module) return module;
  const member = parts.at(-1);
  const parent = member && modules?.get([...names, ...parts.slice(0, -1)].join("::"));
  if (parent && (names.length || parts.length > 1 || root !== location.root || entries.get(parent)?.exports.includes(member))) return parent;
}

function resolveSpecifier(entry: FileEntry, specifier: string, locations: Map<string, Location[]>,
  crateModules: Map<string, Map<string, string>>, modEdges: Map<string, Map<string, string>>,
  rootOwners: Map<string, Manifest>, manifests: Map<string, Manifest>, libraryPaths: Map<string, string>,
  ancestors: (dir: string) => Generator<string>, entries: Map<string, FileEntry>): string[] {
  if (specifier.startsWith("mod ")) {
    const module = modEdges.get(entry.path)?.get(specifier);
    return module ? [module] : [];
  }
  const resolved = new Set<string>();
  for (const location of locations.get(entry.path) ?? []) {
    const prefixed = splitSpecifierPrefix(specifier, location, location.root);
    if (!prefixed) continue;
    let { parts, root } = prefixed;
    const { names } = prefixed;
    if (specifier.split("::")[0] !== "crate" && specifier.split("::")[0] !== "self" && specifier.split("::")[0] !== "super") {
      const owner = rootOwners.get(root);
      const dependency = owner && resolveDependencyRoot(owner, parts[0], manifests, libraryPaths, ancestors);
      if (dependency) { root = dependency; parts = parts.slice(1); }
    }
    if (parts.at(-1) === "*") parts = parts.slice(0, -1);
    const module = matchModule(crateModules.get(root), names, parts, location, root, entries);
    if (module) resolved.add(module);
  }
  return resolved.size === 1 ? [...resolved] : [];
}

export async function rustResolver(
  root: string, files: FileEntry[], manifestPaths?: readonly string[],
): Promise<(entry: FileEntry, specifier: string) => string[]> {
  const entries = new Map(files.filter(file => file.language === "Rust").map(file => [file.path, file]));
  const canonicalRoot = await realpath(root);
  const ancestors = function* (dir: string) {
    for (;;) { yield dir; if (dir === ".") return; dir = posix.dirname(dir); }
  };
  const candidates = manifestPaths ?? [...new Set(files.flatMap(file => [...ancestors(file.folder)].map(dir => posix.join(dir, "Cargo.toml"))))];
  const manifests = new Map<string, Manifest>();
  for (const file of candidates) {
    if (file !== localPath(".", file) || posix.basename(file) !== "Cargo.toml") continue;
    try {
      const absolute = path.join(canonicalRoot, file);
      if (await realpath(absolute) !== absolute) continue;
      const dir = posix.dirname(file);
      manifests.set(dir, parseManifest(dir, await readFile(absolute, "utf8")));
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  const libraryPaths = new Map<string, string>();
  const rootOwners = new Map<string, Manifest>();
  for (const manifest of manifests.values()) {
    if (!manifest.name) continue;
    const lib = localPath(manifest.dir, manifest.libPath ?? "src/lib.rs");
    if (lib && entries.has(lib)) { libraryPaths.set(manifest.dir, lib); rootOwners.set(lib, manifest); }
    for (const bin of ["src/main.rs", ...manifest.bins]) {
      const relative = localPath(manifest.dir, bin);
      if (relative && entries.has(relative)) rootOwners.set(relative, manifest);
    }
  }
  for (const file of entries.keys()) {
    const owner = [...ancestors(posix.dirname(file))].map(dir => manifests.get(dir)).find(manifest => manifest?.name);
    if (owner && /^(?:src\/bin\/(?:[^/]+\.rs|[^/]+\/main\.rs)|tests\/[^/]+\.rs|examples\/[^/]+\.rs)$/.test(posix.relative(owner.dir, file))) {
      rootOwners.set(file, owner);
    }
  }
  const { crateModules, locations, modEdges } = buildCrateModules(entries, rootOwners);
  return (entry, specifier) => resolveSpecifier(entry, specifier, locations, crateModules, modEdges, rootOwners, manifests, libraryPaths, ancestors, entries);
}
