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
  const tokens = rustTokens(source);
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
    const field = text.match(/^(?:([\w-]+)|"([\w-]+)"|'([\w-]+)')\s*=\s*(.+)$/);
    if (!field) continue;
    const [, bare, quoted, single, value] = field;
    const key = bare ?? quoted ?? single;
    const string = stringValue(value);
    if (section === "package" && key === "name") manifest.name = string;
    if (section === "lib" && key === "path") manifest.libPath = string;
    if (section === "lib" && key === "name") manifest.libName = string;
    if (section === "bin" && key === "path" && string) manifest.bins.push(string);
    const table = section.match(/(?:^|\.)(?:dev-|build-)?dependencies(?:\.([\w-]+))?$/);
    if (!table) continue;
    const target = section.startsWith("workspace.") ? shared : dependencies;
    if (table[1]) {
      const mapKey = `${section}:${table[1]}`;
      const dep = target.get(mapKey) ?? { name: table[1] };
      if (key === "path") dep.path = string;
      if (key === "workspace") dep.workspace = /^true\b/.test(value);
      target.set(mapKey, dep);
    } else if (value.startsWith("{")) {
      const match = value.match(/(?:^\{|,)\s*path\s*=\s*([^,}]+)/);
      const dep = { name: key, path: match ? stringValue(match[1]) : undefined, workspace: /(?:^\{|,)\s*workspace\s*=\s*true\b/.test(value) };
      target.set(`${section}:${key}`, dep);
    }
  }
  manifest.deps = [...dependencies.values()];
  manifest.shared = [...shared.values()];
  return manifest;
}

type Location = { root: string; names: string[] };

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

  function dependencyRoot(manifest: Manifest, name: string): string | undefined {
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

  return (entry, specifier) => {
    if (specifier.startsWith("mod ")) {
      const module = modEdges.get(entry.path)?.get(specifier);
      return module ? [module] : [];
    }
    const resolved = new Set<string>();
    for (const location of locations.get(entry.path) ?? []) {
      const parts = specifier.split("::");
      let moduleRoot = location.root;
      let names: string[] = [];
      if (parts[0] === "crate") parts.shift();
      else if (parts[0] === "self") { parts.shift(); names = location.names; }
      else if (parts[0] === "super") {
        let level = 0;
        while (parts[0] === "super") { parts.shift(); level++; }
        if (level > location.names.length) continue;
        names = location.names.slice(0, location.names.length - level);
      } else {
        const owner = rootOwners.get(moduleRoot);
        const dependency = owner && dependencyRoot(owner, parts[0]);
        if (dependency) { moduleRoot = dependency; parts.shift(); }
      }
      if (parts.at(-1) === "*") parts.pop();
      const modules = crateModules.get(moduleRoot);
      const module = modules?.get([...names, ...parts].join("::"));
      if (module) { resolved.add(module); continue; }
      const member = parts.pop();
      const parent = member && modules?.get([...names, ...parts].join("::"));
      if (parent && (names.length || parts.length || moduleRoot !== location.root || entries.get(parent)?.exports.includes(member))) {
        resolved.add(parent);
      }
    }
    return resolved.size === 1 ? [...resolved] : [];
  };
}
