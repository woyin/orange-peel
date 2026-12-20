import { readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { FileEntry } from "./types.ts";

const posix = path.posix;
const mainConfigs = ["tsconfig.json", "jsconfig.json", "package.json", "pnpm-workspace.yaml", "pyproject.toml", "Cargo.toml"];
type Json = Record<string, unknown>;
type Alias = { pattern: string; values: string[] };
type CompilerPaths = { base?: string; aliases?: { directory: string; rules: Alias[] } };
type Package = { directory: string; manifest: Json };

export function isJavaScript(entry: FileEntry): boolean {
  return ["JavaScript", "TypeScript", "Vue", "Svelte"].includes(entry.language);
}

function optional(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function record(value: unknown): Json | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Json;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function json(source = "", comments = false): Json {
  if (comments) source = source.replace(/"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    token => token.startsWith("/") ? " " : token)
    .replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g, token => token === "," ? "" : token);
  try {
    return record(JSON.parse(source.replace(/^\uFEFF/, ""))) ?? {};
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return {};
  }
}

function* ancestors(folder: string): Generator<string> {
  for (;;) {
    yield folder;
    if (folder === ".") return;
    folder = posix.dirname(folder);
  }
}

function inside(relative: string): boolean {
  return !posix.isAbsolute(relative) && relative !== ".." && !relative.startsWith("../");
}

function localPath(folder: string, target: string): string | undefined {
  if (target.includes("\\") || posix.isAbsolute(target)) return;
  const relative = posix.join(folder, target);
  if (inside(relative)) return relative;
}

function findMatch<T>(entries: [string, T][], specifier: string): { value: T; wildcard?: string } | undefined {
  const exact = entries.find(([key]) => key === specifier);
  if (exact) return { value: exact[1] };
  const patterns = entries.filter(([key]) => key.includes("*") && key.indexOf("*") === key.lastIndexOf("*"))
    .sort(([a], [b]) => b.indexOf("*") - a.indexOf("*") || b.length - a.length);
  for (const [pattern, value] of patterns) {
    const [prefix, suffix] = pattern.split("*");
    if (specifier.length >= prefix.length + suffix.length && specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
      return { value, wildcard: specifier.slice(prefix.length, specifier.length - suffix.length) };
    }
  }
}

function pnpmPatterns(source: string): string[] {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex(line => /^packages:\s*(?:#.*)?$/.test(line));
  if (start < 0) return [];
  const patterns: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S[^:]*:/.test(line)) break;
    const match = line.match(/^\s*-\s*(?:'([^']*)'|"([^"]*)"|([^#\s]+))\s*(?:#.*)?$/);
    if (match) patterns.push(match[1] ?? match[2] ?? match[3]);
  }
  return patterns;
}

function workspaceMatches(patterns: string[], relative: string): boolean {
  let included = false;
  for (const pattern of patterns) {
    const exclude = pattern.startsWith("!");
    const glob = (exclude ? pattern.slice(1) : pattern).replace(/^\.\//, "").replace(/\/$/, "");
    const regex = glob.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, token => {
      if (token === "**/") return "(?:.*/)?";
      if (token === "**") return ".*";
      if (token === "*") return "[^/]*";
      if (token === "?") return "[^/]";
      return `\\${token}`;
    });
    if (new RegExp(`^${regex}$`).test(relative)) included = !exclude;
  }
  return included;
}

function packageTargets(directory: string, value: unknown, wildcard?: string): string[] {
  if (typeof value === "string") {
    const target = wildcard === undefined ? value : value.replaceAll("*", () => wildcard);
    if (!target.startsWith("./") || target.slice(2).split(/[\\/]/).some(part => [".", "..", "node_modules"].includes(part))) return [];
    const relative = localPath(directory, target);
    return relative ? [relative] : [];
  }
  const conditions = record(value);
  return (Array.isArray(value) ? value : Object.values(conditions ?? {}))
    .flatMap(item => packageTargets(directory, item, wildcard));
}

function packageName(specifier: string): string {
  const parts = specifier.split("/");
  return parts.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
}

const quotedValue = String.raw`(?:"([^"\n]+)"|'([^'\n]+)')`;
function pythonRoots(directory: string, source: string): string[] {
  const mapping = source.match(/^\[tool\.setuptools\.package-dir\][^\S\n]*\r?\n([^\[]*)/m)?.[1]
    ?? source.match(/^[ \t]*package-dir\s*=\s*\{([^}]+)\}/m)?.[1];
  const entry = mapping?.match(new RegExp(`(?:""|'')\\s*=\\s*${quotedValue}`));
  const preferred = entry ? localPath(directory, entry[1] ?? entry[2]) : posix.join(directory, "src");
  return [...new Set(preferred ? [preferred, directory] : [directory])];
}

function manifestFolders(entries: Iterable<FileEntry>): Map<string, Set<string>> {
  const folders = new Map<string, Set<string>>();
  for (const entry of entries) {
    const names = isJavaScript(entry) ? mainConfigs.slice(0, 4) : entry.language === "Python" ? ["pyproject.toml"] : [];
    if (!names.length) continue;
    for (const folder of ancestors(entry.folder)) {
      const set = folders.get(folder) ?? new Set<string>();
      if (set.size >= names.length && names.every(name => set.has(name))) continue;
      for (const name of names) set.add(name);
      folders.set(folder, set);
    }
  }
  return folders;
}

async function collectManifests(layout: ProjectLayout, root: string, canonicalRoot: string,
  folders: Map<string, Set<string>>, manifests?: string[]) {
  const read = async (file: string) => {
    layout.watched.add(file);
    try {
      const absolute = path.join(canonicalRoot, file);
      const resolved = await realpath(absolute);
      if (absolute !== resolved) return;
      const source = await readFile(absolute, "utf8");
      layout.manifests.set(file, source);
      return source;
    } catch (error) {
      if (!optional(error)) throw error;
    }
  };
  if (manifests) {
    for (let offset = 0; offset < manifests.length; offset += 24) {
      await Promise.all(manifests.slice(offset, offset + 24).filter(ProjectLayout.isManifest).map(read));
    }
    return;
  }
  const scopes = [...folders];
  for (let offset = 0; offset < scopes.length; offset += 24) {
    await Promise.all(scopes.slice(offset, offset + 24).map(async ([folder, names]) => {
      try {
        const files = await readdir(path.join(root, folder), { withFileTypes: true });
        await Promise.all(files.filter(entry => entry.isFile() && names.has(entry.name))
          .map(entry => read(posix.join(folder, entry.name))));
      } catch (error) {
        if (!optional(error)) throw error;
      }
    }));
  }
}

function indexManifests(layout: ProjectLayout) {
  const directories = new Set([...layout.manifests.keys()].map(file => posix.dirname(file)));
  for (const folder of directories) {
    const manifest = layout.manifests.get(posix.join(folder, "package.json"));
    if (manifest !== undefined) layout.packages.set(folder, { directory: folder, manifest: json(manifest) });
    const pyproject = layout.manifests.get(posix.join(folder, "pyproject.toml"));
    if (pyproject !== undefined) layout.python.set(folder, pythonRoots(folder, pyproject));
  }
  return directories;
}

function workspaceMembers(layout: ProjectLayout, folder: string, patterns: string[]): Map<string, Package[]> {
  const members = new Map<string, Package[]>();
  for (const [directory, pkg] of layout.packages) {
    const relative = posix.relative(folder, directory);
    const name = pkg.manifest.name;
    if (!relative || !inside(relative) || typeof name !== "string" || !workspaceMatches(patterns, relative)) continue;
    members.set(name, [...members.get(name) ?? [], pkg]);
  }
  return members;
}

function indexWorkspaces(layout: ProjectLayout, directories: Set<string>) {
  for (const folder of directories) {
    const workspaces = layout.packages.get(folder)?.manifest.workspaces;
    const patterns = [...strings(workspaces), ...strings(record(workspaces)?.packages),
      ...pnpmPatterns(layout.manifests.get(posix.join(folder, "pnpm-workspace.yaml")) ?? "")];
    if (!patterns.length) continue;
    layout.workspaces.set(folder, workspaceMembers(layout, folder, patterns));
  }
}

async function compilerPaths(layout: ProjectLayout, read: (file: string) => Promise<string | undefined>,
  file: string, seen: Set<string>): Promise<CompilerPaths> {
  if (seen.has(file)) return {};
  const source = layout.manifests.get(file) ?? await read(file);
  if (source === undefined) return {};
  const directory = posix.dirname(file);
  const config = json(source, true);
  const opts = record(config.compilerOptions);
  let inherited: CompilerPaths = {};
  const bases = typeof config.extends === "string" ? [config.extends] : strings(config.extends);
  for (const base of bases) {
    const local = base.startsWith("./") || base.startsWith("../");
    const specifier = base.endsWith(".json") ? base : base + ".json";
    const match = local ? localPath(directory, specifier) : undefined;
    const targets = local ? (match ? [match] : []) : layout.workspaceTargets(directory, specifier).paths;
    if (targets.length === 1) {
      inherited = { ...inherited, ...await compilerPaths(layout, read, targets[0], new Set([...seen, file])) };
    }
  }
  const base = typeof opts?.baseUrl === "string" ? localPath(directory, opts.baseUrl) : inherited.base;
  const paths = record(opts?.paths);
  const aliases = paths ? { directory, rules: Object.entries(paths).map(([pattern, values]) => ({ pattern, values: strings(values) })) }
    : inherited.aliases;
  return { ...(base === undefined ? {} : { base }), ...(aliases ? { aliases } : {}) };
}

async function loadCompilerConfigs(layout: ProjectLayout, directories: Set<string>, read: (file: string) => Promise<string | undefined>) {
  for (const folder of directories) {
    const ts = posix.join(folder, "tsconfig.json");
    const js = posix.join(folder, "jsconfig.json");
    const config = layout.manifests.has(ts) ? ts : js;
    if (layout.manifests.has(config)) layout.configs.set(folder, await compilerPaths(layout, read, config, new Set()));
  }
}


/** Internal maps are package-visible so module-level loaders can fill them. */
export class ProjectLayout {
  configs = new Map<string, CompilerPaths>();
  packages = new Map<string, Package>();
  workspaces = new Map<string, Map<string, Package[]>>();
  python = new Map<string, string[]>();
  manifests = new Map<string, string>();
  watched = new Set<string>();

  static async load(root: string, entries: Iterable<FileEntry>, manifests?: string[]): Promise<ProjectLayout> {
    const layout = new ProjectLayout();
    const folders = manifestFolders(manifests === undefined ? entries : []);
    const canonicalRoot = await realpath(root);
    const read = async (file: string) => {
      layout.watched.add(file);
      try {
        const absolute = path.join(canonicalRoot, file);
        const resolved = await realpath(absolute);
        if (absolute !== resolved) return;
        const source = await readFile(absolute, "utf8");
        layout.manifests.set(file, source);
        return source;
      } catch (error) {
        if (!optional(error)) throw error;
      }
    };
    await collectManifests(layout, root, canonicalRoot, folders, manifests);
    const directories = indexManifests(layout);
    indexWorkspaces(layout, directories);
    await loadCompilerConfigs(layout, directories, read);
    return layout;
  }

  manifestPaths(): string[] {
    return [...this.manifests.keys()].filter(ProjectLayout.isManifest).sort();
  }

  static isManifest(file: string): boolean {
    return inside(file) && file === posix.normalize(file) && !file.includes("\\") && mainConfigs.includes(posix.basename(file));
  }

  signature(): string {
    return JSON.stringify([...this.manifests].sort(([a], [b]) => a.localeCompare(b)));
  }

  watches(file: string): boolean {
    return ProjectLayout.isManifest(file) || this.watched.has(file);
  }

  aliases(folder: string, specifier: string): string[] {
    for (const dir of ancestors(folder)) {
      const config = this.configs.get(dir);
      if (!config) continue;
      const { base, aliases } = config;
      const match = findMatch(aliases?.rules.map(({ pattern, values }) => [pattern, values]) ?? [], specifier);
      if (match && aliases) return match.value.flatMap(target => {
        const relative = localPath(base ?? aliases.directory, target.replace("*", () => match.wildcard ?? ""));
        return relative ? [relative] : [];
      });
      const relative = base !== undefined ? localPath(base, specifier) : undefined;
      return relative ? [relative] : [];
    }
    return [];
  }

  frameworkAliases(folder: string, specifier: string): string[] {
    for (const dir of ancestors(folder)) {
      const pkg = this.packages.get(dir);
      if (!pkg) continue;
      const dependencies = { ...record(pkg.manifest.dependencies), ...record(pkg.manifest.devDependencies) };
      let targets: string[] = [];
      if (dependencies["@sveltejs/kit"] && specifier.startsWith("$lib/")) {
        targets = ["src/lib/" + specifier.slice(5)];
      } else if (dependencies.nuxt || dependencies["nuxt-edge"]) {
        const match = specifier.match(/^(~~|@@|~|@)\/(.+)$/);
        if (match) {
          const [, prefix, target] = match;
          const src = (prefix === "~" || prefix === "@") &&
            (posix.relative(dir, folder).startsWith("app/") || posix.relative(dir, folder) === "app");
          targets = src ? ["app/" + target, target] : [target];
        }
      }
      return targets.flatMap(target => localPath(dir, target) ?? []);
    }
    return [];
  }

  packageImport(folder: string, specifier: string): string[] {
    for (const dir of ancestors(folder)) {
      const pkg = this.packages.get(dir);
      if (!pkg) continue;
      const match = findMatch(Object.entries(record(pkg.manifest.imports) ?? {}), specifier);
      return match && typeof match.value === "string" ? packageTargets(dir, match.value, match.wildcard) : [];
    }
    return [];
  }

  workspaceTargets(folder: string, specifier: string): { paths: string[]; publicMap: boolean } {
    const name = packageName(specifier);
    const subpath = specifier.slice(name.length + 1);
    let pkg: Package | undefined;
    for (const dir of ancestors(folder)) {
      const members = this.workspaces.get(dir)?.get(name);
      if (members) {
        if (members.length === 1) pkg = members[0];
        break;
      }
    }
    if (!pkg) return { paths: [], publicMap: false };
    const { directory, manifest } = pkg;
    if (Object.hasOwn(manifest, "exports")) {
      const exports = record(manifest.exports);
      if (exports && Object.keys(exports).some(key => key.startsWith("."))) {
        const match = findMatch(Object.entries(exports), subpath ? "./" + subpath : ".");
        return { paths: match ? packageTargets(directory, match.value, match.wildcard) : [], publicMap: true };
      }
      return { paths: subpath ? [] : packageTargets(directory, manifest.exports), publicMap: true };
    }
    const targets = subpath ? [subpath] : [manifest.types, manifest.module, manifest.main, "index"];
    return { paths: targets.flatMap(target => typeof target === "string" ? localPath(directory, target) ?? [] : []), publicMap: false };
  }

  pythonRoots(folder: string): string[] {
    for (const dir of ancestors(folder)) {
      const roots = this.python.get(dir);
      if (roots) return roots;
    }
    return ["."];
  }
}
