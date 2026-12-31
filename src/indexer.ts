import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isTestFile } from "./health.ts";
import { analyzeGo, analyzeSource, isGoSymbol, isRelativeModuleSpecifier, languageForPath, maskGo } from "./analyzer.ts";
import { expressRoutes } from "./express-routes.ts";
import { frontendRoutes, frontendScripts } from "./frontend-frameworks.ts";
import { findFrameworkRoutes } from "./framework-routes.ts";
import { goRoutes } from "./go-routes.ts";
import { javaIndexAnalysis, javaResolver, springRoutes } from "./java-layout.ts";
import { nestRoutes } from "./nest-routes.ts";
import { isJavaScript, ProjectLayout } from "./project-layout.ts";
import { pythonRoutes } from "./python-routes.ts";
import { reactRouterRoutes } from "./react-router-routes.ts";
import { goLocalNames } from "./go-local.ts";
import { rustIndexAnalysis, rustResolver } from "./rust-layout.ts";
import type { FileEntry, FolderSummary, FrameworkRoute, IndexCache, ReferencesResult, RefreshStats, SymbolReference } from "./types.ts";

const ignored = new Set([
  "node_modules", ".git", "dist", "build", ".next", "target", "vendor", "__pycache__",
  ".cache", "coverage", ".turbo", ".nuxt", ".output", ".svelte-kit", ".gradle", ".venv", "venv", ".pi", ".idea", ".vscode",
]);
const maxSize = 512 * 1024;
const maxSourceEntries = 1024;
const maxSourceBytes = 32 * 1024 * 1024;
const walkReadBatch = 16;
type ReadGate = { active: number; queue: Array<() => void> };
const moduleExtensions = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
const extensionAliases = new Map([
  [".js", [".ts", ".tsx"]], [".jsx", [".tsx"]], [".mjs", [".mts"]], [".cjs", [".cts"]],
]);

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

function stringRecord(value: unknown): value is Record<string, string> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.values(value).every(item => typeof item === "string");
}

function stringGroups(value: unknown): value is Record<string, string[]> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.values(value).every(stringList);
}

const optional = <T>(value: T | undefined, valid: (input: T) => boolean) => value === undefined || valid(value);
const isString = (value: unknown) => typeof value === "string";
const isSymbolList = (value: unknown) => Array.isArray(value) && value.every(isGoSymbol);

function validEntry(key: string, entry: FileEntry): boolean {
  if (!entry) return false;
  const language = languageForPath(key);
  return key === entry.path && key === path.posix.normalize(key) &&
    !path.posix.isAbsolute(key) && !key.startsWith("../") && !!language &&
    entry.folder === path.posix.dirname(key) && entry.language === language &&
    Number.isFinite(entry.mtimeMs) && Number.isFinite(entry.size) && optional(entry.ctimeMs, Number.isFinite) &&
    [entry.imports, entry.exports, entry.resolvedImports].every(stringList) &&
    optional(entry.scriptCandidates, stringList) && optional(entry.pythonFrom, stringGroups) &&
    optional(entry.package, isString) && optional(entry.importAliases, stringRecord) &&
    optional(entry.symbols, isSymbolList) && optional(entry.localNames, stringList) &&
    (entry.inlineTests === undefined || (language === "Rust" && entry.inlineTests === true));
}

function parseGoModule(goMod: string): string | undefined {
  for (const line of goMod.split(/\r?\n/)) {
    const clean = line.replace(/\/\/.*$/, "").trim();
    const match = clean.match(/^module\s+(?:"([^"]+)"|(\S+))$/);
    if (match) return (match[1] ?? match[2]).replace(/\/+$/, "");
  }
}

export class ProjectIndexer {
  readonly root: string;
  readonly cachePath: string;
  private cache: IndexCache;
  private goModules = new Map<string, string>();
  private committedGoModules = "";
  private sources = new Map<string, { mtimeMs: number; ctimeMs?: number; size: number; raw: string; masked?: MaskedSource }>();
  private sourceBytes = 0;
  private cachedRoutes?: { filesRef: IndexCache["files"]; routes: FrameworkRoute[] };
  private cachedReverseImports?: { filesRef: IndexCache["files"]; importers: Map<string, string[]> };
  private refreshed = false;
  private oversized = new Set<string>();

  static readonly maxSourceBytes = maxSize;

  static snapshotInput(file: string): boolean {
    if (file.split("/").slice(0, -1).some(part => ignored.has(part))) return false;
    return !!languageForPath(file) || ProjectLayout.isManifest(file) || file.endsWith(".json") || path.posix.basename(file) === "go.mod";
  }

  unindexedReason(file: string): string {
    if (file.split("/").slice(0, -1).some(part => ignored.has(part))) return "ignored";
    if (!languageForPath(file)) return "unsupported";
    return this.oversized.has(file) ? "oversized" : "missing-or-nonregular";
  }
  private layout = new ProjectLayout();
  private committedLayout = "";
  private pending: Promise<unknown> = Promise.resolve();

  constructor(root: string, options?: { cachePath?: string }) {
    this.root = path.resolve(root);
    this.cachePath = path.resolve(this.root, options?.cachePath ?? ".pi/cache/project-index.json");
    this.cache = { version: 7, root: this.root, updatedAt: "", files: Object.create(null) };
  }

  private queuedRefresh?: Promise<RefreshStats>;

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    this.queuedRefresh = undefined;
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  /** Reads every go.mod found by the last walk. Each Go file belongs to the nearest module above it. */
  private async detectGoModules(folders: Iterable<string>): Promise<string> {
    const modules = new Map<string, string>();
    for (const folder of [...new Set(folders)].sort()) {
      let source: string;
      try {
        source = await readFile(path.join(this.root, folder, "go.mod"), "utf8");
      } catch (error) {
        if (missing(error)) continue;
        throw error;
      }
      const module = parseGoModule(source);
      if (module) modules.set(folder, module);
    }
    this.goModules = modules;
    return JSON.stringify([...modules]);
  }

  private moduleDirFor(folder: string): { dir: string; module: string } | undefined {
    for (let dir = folder; ; dir = path.posix.dirname(dir)) {
      const module = this.goModules.get(dir);
      if (module) return { dir, module };
      if (dir === ".") return undefined;
    }
  }

  private goImportPath(folder: string): string | undefined {
    const owner = this.moduleDirFor(folder);
    if (!owner) return undefined;
    return path.posix.join(owner.module, path.posix.relative(owner.dir, folder));
  }

  loadCache(): Promise<void> {
    return this.enqueue(async () => {
      try {
        const data = JSON.parse(await readFile(this.cachePath, "utf8")) as IndexCache;
        if (data?.version !== 7 || data.root !== this.root || typeof data.updatedAt !== "string" ||
            !data.files || typeof data.files !== "object" || Array.isArray(data.files)) return;
        if (data.layoutManifests !== undefined && (!Array.isArray(data.layoutManifests) ||
            !data.layoutManifests.every(file => typeof file === "string" && ProjectLayout.isManifest(file)))) return;
        const entries = Object.entries(data.files);
        if (!entries.every(([key, entry]) => validEntry(key, entry))) return;
        const modules = data.goModules;
        if (modules && (typeof modules !== "object" || Array.isArray(modules) ||
            !Object.values(modules).every(value => typeof value === "string"))) return;
        this.goModules = new Map(Object.entries(modules ?? {}));
        this.committedGoModules = JSON.stringify([...this.goModules]);
        this.cache = { ...data, files: Object.assign(Object.create(null), data.files) };
        this.layout = await ProjectLayout.load(this.root, Object.values(this.cache.files), data.layoutManifests);
        const files = await this.withResolvedImports(this.cache.files);
        this.cache = { ...this.cache, files };
      } catch (error) {
        if (!(error instanceof SyntaxError) && !missing(error)) throw error;
      }
    });
  }

  saveCache(): Promise<void> {
    return this.enqueue(() => this.persist(this.cache));
  }

  private async persist(cache: IndexCache): Promise<void> {
    const temp = `${this.cachePath}.${randomUUID()}.tmp`;
    await mkdir(path.dirname(this.cachePath), { recursive: true });
    try {
      await writeFile(temp, JSON.stringify(cache) + "\n", { flag: "wx" });
      await rename(temp, this.cachePath);
    } finally {
      await rm(temp, { force: true });
    }
  }

  private relative(filePath: string): string {
    return path.relative(this.root, path.resolve(this.root, filePath)).split(path.sep).join("/") || ".";
  }

  private eligible(relative: string): boolean {
    return relative !== ".." && !relative.startsWith("../") && !path.isAbsolute(relative) &&
      !relative.split("/").slice(0, -1).some(part => ignored.has(part)) &&
      path.resolve(this.root, relative) !== this.cachePath && !!languageForPath(relative);
  }

  private readDirEntries(folder: string, gate: ReadGate): Promise<Dirent[] | undefined> {
    const read = async (): Promise<Dirent[] | undefined> => {
      try {
        const entries = await readdir(path.join(this.root, folder), { withFileTypes: true });
        entries.sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name));
        return entries;
      } catch (error) {
        if (folder === "." || !missing(error)) throw error;
        return undefined;
      }
    };
    return new Promise<Dirent[] | undefined>((resolve, reject) => {
      const start = () => {
        gate.active++;
        read().then(resolve, reject).finally(() => {
          gate.active--;
          gate.queue.shift()?.();
        });
      };
      if (gate.active < walkReadBatch) start();
      else gate.queue.push(start);
    });
  }

  private async *walk(folder: string, manifests: Set<string>, layoutFiles: string[],
    gate: ReadGate = { active: 0, queue: [] }, ready?: Promise<Dirent[] | undefined>): AsyncGenerator<string> {
    const entries = await (ready ?? this.readDirEntries(folder, gate));
    if (!entries) return;
    const directories = entries.filter(entry => entry.isDirectory() && !ignored.has(entry.name))
      .map(entry => path.posix.join(folder, entry.name));
    const pending = new Map<string, Promise<Dirent[] | undefined>>();
    let next = 0;
    const fill = () => {
      while (next < directories.length && pending.size < walkReadBatch) {
        const directory = directories[next++];
        const promise = this.readDirEntries(directory, gate);
        void promise.catch(() => {});
        pending.set(directory, promise);
      }
    };
    fill();
    for (const entry of entries) {
      const relative = path.posix.join(folder, entry.name);
      if (entry.isDirectory() && !ignored.has(entry.name)) {
        const child = pending.get(relative);
        pending.delete(relative);
        fill();
        yield* this.walk(relative, manifests, layoutFiles, gate, child);
      }
      if (entry.isFile() && entry.name === "go.mod") manifests.add(folder);
      if (entry.isFile() && ProjectLayout.isManifest(relative)) layoutFiles.push(relative);
      if (entry.isFile() && this.eligible(relative)) yield relative;
    }
  }

  private analyzeEntry(relative: string, language: string, source: string,
    mtimeMs: number, ctimeMs: number, size: number): FileEntry {
    const extra = language === "Go" ? analyzeGo(source) : undefined;
    const pythonFrom = language === "Python" ? new Map<string, Set<string>>() : undefined;
    const component = language === "Vue" || language === "Svelte";
    const analysis = analyzeSource(component ? frontendScripts(source) : source, component ? "TypeScript" : language, pythonFrom);
    const java = language === "Java" ? javaIndexAnalysis(source) : undefined;
    const rust = language === "Rust" ? rustIndexAnalysis(source) : undefined;
    const imports = java?.imports ?? rust?.imports ?? analysis.imports;
    const packageName = extra?.package ?? java?.package;
    const localNames = extra ? goLocalNames(source) : java?.localNames;
    return {
      path: relative, folder: path.posix.dirname(relative), language,
      mtimeMs, ctimeMs, size, ...analysis, imports, resolvedImports: [],
      ...(pythonFrom?.size ? { pythonFrom: Object.fromEntries([...pythonFrom].map(([module, names]) => [module, [...names].sort()])) } : {}),
      ...(packageName === undefined ? {} : { package: packageName }),
      ...(extra?.importAliases && Object.keys(extra.importAliases).length ? { importAliases: extra.importAliases } : {}),
      ...(extra?.symbols.length ? { symbols: extra.symbols } : {}),
      ...(localNames?.length ? { localNames } : {}),
      ...(rust?.inlineTests ? { inlineTests: true } : {}),
    };
  }

  private async readEntry(relative: string, previous?: FileEntry, oversized?: Set<string>): Promise<FileEntry | undefined> {
    const absolute = path.join(this.root, relative);
    const language = languageForPath(relative)!;
    try {
      const stat = await lstat(absolute);
      if (!stat.isFile()) return;
      if (stat.size > maxSize) {
        oversized?.add(relative);
        return;
      }
      // ctime catches equal-length rewrites that restore mtime, and legacy entries without it must be re-read.
      if (previous?.mtimeMs === stat.mtimeMs && previous.size === stat.size && previous.ctimeMs === stat.ctimeMs) return previous;
      const source = await readFile(absolute, "utf8");
      return this.analyzeEntry(relative, language, source, stat.mtimeMs, stat.ctimeMs, stat.size);
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }

  refresh(force = false): Promise<RefreshStats> {
    // Only scans that have not started can observe all changes preceding a new request.
    if (!force && this.queuedRefresh) return this.queuedRefresh;
    const scan: Promise<RefreshStats> = this.enqueue(async () => {
      if (this.queuedRefresh === scan) this.queuedRefresh = undefined;
      const start = Date.now();
      const previous = this.cache.files;
      const files: IndexCache["files"] = Object.create(null);
      const manifests = new Set<string>();
      const layoutFiles: string[] = [];
      const oversized = new Set<string>();
      let scanned = 0;
      let updated = 0;
      let batch: string[] = [];
      const readBatch = async () => {
        const entries = await Promise.all(batch.map(relative => this.readEntry(relative, force ? undefined : previous[relative], oversized)));
        for (const entry of entries) {
          if (!entry) continue;
          files[entry.path] = entry;
          scanned++;
          if (entry !== previous[entry.path]) updated++;
        }
        batch = [];
      };
      for await (const relative of this.walk(".", manifests, layoutFiles)) {
        batch.push(relative);
        if (batch.length === 24) await readBatch();
      }
      if (batch.length) await readBatch();
      const goModules = await this.detectGoModules(manifests);
      this.layout = await ProjectLayout.load(this.root, Object.values(files), layoutFiles);
      const layout = this.layout.signature();
      const removed = Object.keys(previous).filter(relative => !files[relative]).length;
      if (!this.refreshed || force || updated || removed ||
          goModules !== this.committedGoModules || layout !== this.committedLayout) {
        await this.commit(files);
        this.committedGoModules = goModules;
        this.committedLayout = layout;
        this.refreshed = true;
      }
      this.oversized = oversized;
      return { totalFiles: scanned, scanned, updated, removed, elapsedMs: Date.now() - start };
    });
    if (!force) this.queuedRefresh = scan;
    return scan;
  }

  updateFile(filePath: string): Promise<boolean> {
    const changedPath = this.relative(filePath);
    if (!changedPath.startsWith("../") && !changedPath.split("/").some(part => ignored.has(part)) &&
        (path.posix.basename(changedPath) === "go.mod" || this.layout.watches(changedPath))) {
      return this.refresh().then(() => true);
    }
    return this.enqueue(async () => {
      const relative = this.relative(filePath);
      if (!this.eligible(relative)) return false;
      const absolute = path.join(this.root, relative);
      let entry: FileEntry | undefined;
      try {
        const canonical = await realpath(absolute);
        const root = await realpath(this.root);
        if (canonical === path.join(root, relative)) entry = await this.readEntry(relative);
      } catch (error) {
        if (!missing(error)) throw error;
      }
      const previous = this.cache.files[relative];
      if (!entry && !previous) return false;
      const files = Object.assign(Object.create(null), this.cache.files);
      if (entry) files[relative] = entry;
      else delete files[relative];
      const incremental = !!previous && !!entry && previous.language === entry.language &&
        !(entry.language === "Go" && previous.package !== entry.package);
      if (incremental) {
        files[relative] = await this.resolveSingleEntry(relative, files);
        await this.commit(files, true);
      } else {
        await this.commit(files);
      }
      return true;
    });
  }

  private async commit(files: IndexCache["files"], resolved = false): Promise<void> {
    const cache: IndexCache = { ...this.cache, updatedAt: new Date().toISOString(),
      files: resolved ? files : await this.withResolvedImports(files),
      goModules: Object.fromEntries([...this.goModules].sort(([a], [b]) => a.localeCompare(b))),
      layoutManifests: this.layout.manifestPaths() };
    await this.persist(cache);
    this.cache = cache;
  }

  private resolveJavaScript(folder: string, specifier: string, files: IndexCache["files"]): string | undefined {
    const find = (base: string) => {
      const ext = path.posix.extname(base);
      const candidates = [base];
      for (const alias of extensionAliases.get(ext) ?? []) candidates.push(base.slice(0, -ext.length) + alias);
      for (const suffix of moduleExtensions) candidates.push(base + suffix);
      for (const suffix of moduleExtensions) candidates.push(path.posix.join(base, "index" + suffix));
      return candidates.find(candidate => files[candidate]);
    };
    if (isRelativeModuleSpecifier(specifier)) {
      return find(path.posix.join(folder, specifier).replace(/\/$/, "") || ".");
    }
    const aliases = [...this.layout.aliases(folder, specifier), ...this.layout.frameworkAliases(folder, specifier)];
    for (const alias of aliases) {
      const target = find(alias);
      if (target) return target;
    }
    if (specifier.startsWith("#")) return this.layout.packageImport(folder, specifier).find(target => files[target]);
    const workspace = this.layout.workspaceTargets(folder, specifier);
    if (!workspace.publicMap) {
      for (const base of workspace.paths) {
        const target = find(base);
        if (target) return target;
      }
      return;
    }
    const targets = new Set(workspace.paths.map(find).filter(Boolean));
    if (targets.size === 1) return targets.values().next().value;
  }

  private resolvePython(entry: FileEntry, specifier: string, files: IndexCache["files"]): string[] {
    const relative = specifier.match(/^(\.+)(\w+(?:\.\w+)*)?$/);
    if (relative) {
      let folder = entry.folder;
      for (let level = 1; level < relative[1].length; level++) {
        folder = folder === "." ? ".." : path.posix.dirname(folder);
      }
      if (folder === "." || folder === "..") return [];
      const base = path.posix.join(folder, (relative[2] ?? "").replaceAll(".", "/"));
      const candidates = [path.posix.join(base, "__init__.py")];
      if (relative[2]) candidates.push(base + ".py");
      const targets = candidates.filter(candidate => files[candidate]);
      return targets.length === 1 ? targets : [];
    }
    if (!/^\w+(?:\.\w+)*$/.test(specifier)) return [];
    const candidates = (base: string) => [path.posix.join(base, "__init__.py"), base + ".py"].find(candidate => files[candidate]);
    const parts = specifier.split(".");
    const members = entry.pythonFrom && Object.hasOwn(entry.pythonFrom, specifier) ? entry.pythonFrom[specifier] : [];
    for (const root of this.layout.pythonRoots(entry.folder)) {
      const base = path.posix.join(root, ...parts);
      const target = candidates(base);
      const children = target?.endsWith(".py") && !target.endsWith("/__init__.py") ? [] :
        members.map(name => candidates(path.posix.join(base, name))).filter((name): name is string => !!name);
      if (target || children.length) return target ? [target, ...children] : children;
      if (candidates(path.posix.join(root, parts[0]))) return [];
    }
    return [];
  }

  private resolveScriptTargets(entry: FileEntry, files: IndexCache["files"]): Array<[string, string[]]> {
    const results: Array<[string, string[]]> = [];
    for (const specifier of entry.imports) {
      const targets = entry.language === "Python" ? this.resolvePython(entry, specifier, files) :
        [this.resolveJavaScript(entry.folder, specifier, files)].filter((target): target is string => !!target);
      if (targets.length) results.push([specifier, targets]);
    }
    return results;
  }

  private resolveCompiledTargets(entry: FileEntry, files: IndexCache["files"],
    resolve: ((entry: FileEntry, specifier: string) => string[]) | undefined): Array<[string, string[]]> {
    const results: Array<[string, string[]]> = [];
    for (const specifier of entry.imports) {
      const targets = (resolve?.(entry, specifier) ?? []).filter(target => target !== entry.path && files[target]);
      if (targets.length) results.push([specifier, targets]);
    }
    return results;
  }

  private resolveGoTargets(entry: FileEntry, goFolders: Set<string>): Array<[string, string[]]> {
    const owner = this.moduleDirFor(entry.folder);
    if (!owner) return [];
    const results: Array<[string, string[]]> = [];
    const prefix = `${owner.module}/`;
    for (const specifier of entry.imports) {
      let targetFolder: string | undefined;
      if (specifier === owner.module) targetFolder = owner.dir;
      else if (specifier.startsWith(prefix)) targetFolder = path.posix.join(owner.dir, specifier.slice(prefix.length));
      // An external test package in the same folder imports its own package by path.
      const externalTest = entry.package?.endsWith("_test");
      if (targetFolder && (targetFolder !== entry.folder || externalTest) && goFolders.has(targetFolder) &&
          this.goImportPath(targetFolder) === specifier) {
        results.push([specifier, [targetFolder]]);
      }
    }
    return results;
  }

  private async withResolvedImports(files: IndexCache["files"]): Promise<IndexCache["files"]> {
    const entries = Object.values(files);
    const rust = entries.filter(entry => entry.language === "Rust");
    const cargoManifests = this.layout.manifestPaths().filter(file => path.posix.basename(file) === "Cargo.toml");
    const resolveRust = rust.length ? await rustResolver(this.root, rust, cargoManifests) : undefined;
    const resolveJava = javaResolver(entries.filter(entry => entry.language === "Java"));
    const goFolders = this.collectGoFolders(entries);
    const resolved: IndexCache["files"] = Object.create(null);
    for (const [relative, entry] of Object.entries(files)) {
      resolved[relative] = this.resolveEntry(entry, files, goFolders, resolveRust, resolveJava);
    }
    return resolved;
  }

  private collectGoFolders(entries: FileEntry[]): Set<string> {
    const goFolders = new Set<string>();
    for (const entry of entries) {
      if (entry.language === "Go") goFolders.add(entry.folder);
    }
    return goFolders;
  }

  private resolveEntry(entry: FileEntry, files: IndexCache["files"], goFolders: Set<string>,
    resolveRust: ((entry: FileEntry, specifier: string) => string[]) | undefined,
    resolveJava: ((entry: FileEntry, specifier: string) => string[]) | undefined): FileEntry {
    const dependencies = new Set<string>();
    const resolvedSpecifiers: string[] = [];
    let matches: Array<[string, string[]]>;
    if (isJavaScript(entry) || entry.language === "Python") matches = this.resolveScriptTargets(entry, files);
    else if (entry.language === "Rust" || entry.language === "Java") {
      matches = this.resolveCompiledTargets(entry, files, entry.language === "Rust" ? resolveRust : resolveJava);
    } else matches = entry.language === "Go" ? this.resolveGoTargets(entry, goFolders) : [];
    for (const [specifier, targets] of matches) {
      for (const target of targets) dependencies.add(target);
      resolvedSpecifiers.push(specifier);
    }
    return { ...entry, resolvedImports: [...dependencies].sort(), resolvedSpecifiers };
  }

  private async resolveSingleEntry(relative: string, files: IndexCache["files"]): Promise<FileEntry> {
    const entry = files[relative];
    const entries = Object.values(files);
    const goFolders = this.collectGoFolders(entries);
    let resolveRust: ((entry: FileEntry, specifier: string) => string[]) | undefined;
    if (entry.language === "Rust") {
      const rust = entries.filter(candidate => candidate.language === "Rust");
      const cargoManifests = this.layout.manifestPaths().filter(file => path.posix.basename(file) === "Cargo.toml");
      resolveRust = rust.length ? await rustResolver(this.root, rust, cargoManifests) : undefined;
    }
    const resolveJava = entry.language === "Java"
      ? javaResolver(entries.filter(candidate => candidate.language === "Java")) : undefined;
    return this.resolveEntry(entry, files, goFolders, resolveRust, resolveJava);
  }

  async getRoutes(query: string, method?: string): Promise<FrameworkRoute[]> {
    // Validate before walking the project.
    findFrameworkRoutes([], query, method);
    await this.refresh(false);
    const files = this.cache.files;
    if (this.cachedRoutes?.filesRef !== files) {
      const entries = Object.values(files);
      const scripts = entries.filter(isJavaScript);
      const groups = await Promise.all([
        frontendRoutes(this.root, scripts),
        expressRoutes(this.root, scripts.filter(entry => !isTestFile(entry.path))),
        nestRoutes(this.root, scripts),
        reactRouterRoutes(this.root, scripts),
        goRoutes(this.root, entries.filter(entry => entry.language === "Go" && !isTestFile(entry.path))),
        pythonRoutes(this.root, entries.filter(entry => entry.language === "Python")),
        springRoutes(this.root, entries.filter(entry => entry.language === "Java")),
      ]);
      this.cachedRoutes = { filesRef: files, routes: groups.flat() };
    }
    return findFrameworkRoutes(this.cachedRoutes.routes, query, method);
  }

  getFolders(): FolderSummary[] {
    const folders = new Map<string, { summary: FolderSummary; prodExports: Set<string>; testExports: Set<string>; deps: Set<string> }>();
    for (const entry of Object.values(this.cache.files)) {
      let folder = folders.get(entry.folder);
      if (!folder) {
        folder = {
          summary: { path: entry.folder, fileCount: 0, languages: {}, exports: [], internalDeps: [] },
          prodExports: new Set(), testExports: new Set(), deps: new Set(),
        };
        folders.set(entry.folder, folder);
      }
      folder.summary.fileCount++;
      folder.summary.languages[entry.language] = (folder.summary.languages[entry.language] ?? 0) + 1;
      const targetSet = isTestFile(entry.path) ? folder.testExports : folder.prodExports;
      for (const symbol of entry.exports) {
        if (entry.language === "Go" && isTestFile(entry.path) && /^(?:Test|Benchmark|Example|Fuzz)/.test(symbol)) continue;
        targetSet.add(symbol);
      }
      for (const dependency of entry.resolvedImports) {
        const target = this.cache.files[dependency] ? path.posix.dirname(dependency) : dependency;
        if (target !== entry.folder) folder.deps.add(target);
      }
    }
    return [...folders.keys()].sort().map(key => {
      const { summary, prodExports, testExports, deps } = folders.get(key)!;
      const chosen = prodExports.size > 0 ? prodExports : testExports;
      return { ...summary, exports: [...chosen].sort(), internalDeps: [...deps].sort() };
    });
  }

  private goInfo(folder: string, pkg?: string): { package: string; module?: string } {
    const files = Object.values(this.cache.files).filter(file => file.language === "Go" && file.folder === folder);
    const owner = this.moduleDirFor(folder);
    return {
      package: pkg ?? files.find(file => file.package && !file.package.endsWith("_test"))?.package ?? "",
      ...(owner ? { module: `${owner.module} (${path.posix.join(owner.dir, "go.mod")})` } : {}),
    };
  }

  /** Returns the literal specifiers from one indexed file that resolve to this target. */
  scopeImportSpecifiers(importer: FileEntry, target: string): string[] {
    const files = this.cache.files;
    return (importer.resolvedSpecifiers ?? []).filter(specifier => importer.language === "Python"
      ? this.resolvePython(importer, specifier, files).includes(target)
      : this.resolveJavaScript(importer.folder, specifier, files) === target);
  }

  private reverseImportMap(files: IndexCache["files"]): Map<string, string[]> {
    if (this.cachedReverseImports?.filesRef !== files) {
      const importers = new Map<string, string[]>();
      for (const file of Object.values(files)) {
        for (const target of new Set(file.resolvedImports)) {
          const list = importers.get(target);
          if (list) list.push(file.path);
          else importers.set(target, [file.path]);
        }
      }
      this.cachedReverseImports = { filesRef: files, importers };
    }
    return this.cachedReverseImports.importers;
  }

  getDependencies(relPath: string, direction: "imports" | "importedBy" | "both") {
    const relative = this.relative(relPath);
    const files = this.cache.files;
    const entry = files[relative];
    if (entry) {
      const matchTargets = entry.language === "Go" ? [relative, entry.folder] : [relative];
      let importedBy: string[] = [];
      if (direction !== "imports") {
        const index = this.reverseImportMap(files);
        const paths = new Set<string>();
        for (const target of matchTargets) {
          for (const importer of index.get(target) ?? []) {
            if (importer !== relative) paths.add(importer);
          }
        }
        importedBy = [...paths].sort();
      }
      return {
        path: relative, exists: true,
        ...(entry.language === "Go" ? this.goInfo(entry.folder, entry.package) : {}),
        imports: direction === "importedBy" ? [] : entry.imports,
        resolvedImports: direction === "importedBy" ? [] : entry.resolvedImports,
        importedBy,
      };
    }
    const folderFiles = Object.values(files).filter(file => file.folder === relative);
    if (folderFiles.length > 0) {
      const imports = new Set<string>();
      const resolvedImports = new Set<string>();
      for (const file of folderFiles) {
        for (const imp of file.imports) imports.add(imp);
        for (const res of file.resolvedImports) resolvedImports.add(res);
      }
      const info: { package?: string; module?: string } = folderFiles.some(file => file.language === "Go")
        ? this.goInfo(relative) : {};
      let importedBy: string[] = [];
      if (direction !== "imports") {
        const index = this.reverseImportMap(files);
        importedBy = (index.get(relative) ?? [])
          .filter(path => {
            const file = files[path];
            return file.folder !== relative || (!!info.package && !!file.package && file.package !== info.package);
          })
          .sort();
      }
      return {
        path: relative, exists: true,
        ...info,
        imports: direction === "importedBy" ? [] : [...imports].sort(),
        resolvedImports: direction === "importedBy" ? [] : [...resolvedImports].sort(),
        // An external test package sits in the folder of the package it imports.
        importedBy,
      };
    }
    return {
      path: relative, exists: false,
      imports: [], resolvedImports: [], importedBy: [],
    };
  }

  getReferences(target: string, symbol: string, options: { kind?: "references" | "implementations"; receiver?: string } = {}): Promise<ReferencesResult> {
    const kind = options.kind ?? "references";
    const relative = this.relative(target);
    const files = this.cache.files;
    const entry = files[relative];
    const folder = entry ? entry.folder : relative;
    const packageFiles = Object.values(files).filter(file => file.language === "Go" && file.folder === folder);
    const packageName = entry?.package ?? packageFiles.find(file => file.package && !file.package.endsWith("_test"))?.package;
    const result: ReferencesResult = { path: relative, symbol, kind, definitions: [], references: [], implementations: [], ambiguous: false, notes: [] };
    if (!packageName) {
      result.notes.push(`No Go package found at ${relative}.`);
      return Promise.resolve(result);
    }
    result.package = { folder, name: packageName, importPath: packageName.endsWith("_test") ? undefined : this.goImportPath(folder) };
    result.definitions = packageFiles.filter(file => file.package === packageName).flatMap(file => (file.symbols ?? [])
      .filter(item => item.name === symbol && (!options.receiver || item.receiver === options.receiver) &&
        (kind === "references" || item.kind === "type"))
      .map(item => ({ path: file.path, line: item.line, kind: item.kind, ...(item.receiver ? { receiver: item.receiver } : {}) })));
    if (result.definitions.length === 0) {
      result.notes.push(`No symbol ${symbol} in package ${packageName} (${folder}).`);
      return Promise.resolve(result);
    }
    result.ambiguous = result.definitions.length > 1;
    if (kind === "implementations") {
      this.findImplementations(result, symbol);
      return Promise.resolve(result);
    }
    return this.findReferences(result, packageFiles, packageName);
  }

  private findImplementations(result: ReferencesResult, symbol: string): void {
    const declared = result.definitions[0];
    const declaration = (this.cache.files[declared.path].symbols ?? [])
      .find(item => item.name === symbol && item.kind === "type" && item.line === declared.line);
    if (!declaration?.methods) {
      result.notes.push(`${symbol} is not an interface.`);
      return;
    }
    const scope = this.moduleDirFor(result.package!.folder);
    const key = (file: FileEntry, name: string) => `${file.folder}\u0000${file.package}\u0000${name}`;
    const files = Object.values(this.cache.files).filter(file => file.language === "Go" &&
      this.moduleDirFor(file.folder)?.dir === scope?.dir);
    const types = new Map<string, { file: FileEntry; line: number; name: string; methods: Set<string>; embeds: string[] }>();
    for (const file of files) {
      for (const item of file.symbols ?? []) {
        if (item.kind !== "type" || types.has(key(file, item.name))) continue;
        types.set(key(file, item.name), { file, line: item.line, name: item.name,
          methods: new Set(item.methods ?? []), embeds: item.embeds ?? [] });
      }
    }
    for (const file of files) {
      for (const item of file.symbols ?? []) {
        if (item.receiver) types.get(key(file, item.receiver))?.methods.add(item.name);
      }
    }
    const self = key(this.cache.files[declared.path], symbol);
    const methodNames = (id: string, seen = new Set<string>()): Set<string> => {
      const type = types.get(id);
      if (!type || seen.has(id)) return new Set();
      seen.add(id);
      const names = new Set(type.methods);
      for (const embedded of type.embeds) {
        for (const name of methodNames(key(type.file, embedded), seen)) names.add(name);
      }
      return names;
    };
    const required = methodNames(self);
    result.notes.push("Implementations are candidates based on method names. Signatures, pointer method sets, and embeds from other packages are not resolved.");
    if (!required.size) {
      result.notes.push("The interface has no indexed methods to compare.");
      return;
    }
    for (const [id, type] of types) {
      if (id === self || (!type.methods.size && !type.embeds.length)) continue;
      const names = methodNames(id);
      if ([...required].every(name => names.has(name) && (/^\p{Lu}/u.test(name) ||
          (type.file.folder === result.package!.folder && type.file.package === result.package!.name)))) {
        result.implementations.push({ path: type.file.path, line: type.line, type: type.name });
      }
    }
    result.implementations.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
    result.notes.push("Implementations are matched by method names only: signatures are not compared, and embedded types from other packages are not followed.");
  }

  private referenceCandidates(result: ReferencesResult, packageFiles: FileEntry[], packageName: string,
    plain: RegExp, member: RegExp, qualified: (alias: string) => RegExp,
    hasMethod: boolean, hasPackageSymbol: boolean): { file: FileEntry; pattern: RegExp; how: SymbolReference["how"] }[] {
    const folder = result.package!.folder;
    const { importPath } = result.package!;
    const candidates: { file: FileEntry; pattern: RegExp; how: SymbolReference["how"] }[] = [];
    for (const file of packageFiles) {
      if (file.package !== packageName) continue;
      if (hasPackageSymbol) candidates.push({ file, pattern: plain, how: "same-package" });
      if (hasMethod) candidates.push({ file, pattern: member, how: "same-package" });
    }
    if (!importPath || !/^\p{Lu}/u.test(result.symbol)) return candidates;
    const files = Object.values(this.cache.files).filter(file => file.language === "Go");
    const importers = files.filter(file => file.imports.includes(importPath) &&
      !(file.folder === folder && file.package === packageName));
    if (hasMethod) {
      // Any file in the importing package can hold a value of the receiver type.
      const packages = new Set(importers.map(file => `${file.folder}\u0000${file.package}`));
      for (const file of files) {
        if (packages.has(`${file.folder}\u0000${file.package}`)) candidates.push({ file, pattern: member, how: "method-name" });
      }
    }
    if (!hasPackageSymbol) return candidates;
    for (const file of importers) {
      const alias = Object.entries(file.importAliases ?? {}).find(([, spec]) => spec === importPath)?.[0];
      if (alias === ".") candidates.push({ file, pattern: plain, how: "dot-import" });
      else if (alias !== "_") candidates.push({ file, pattern: qualified(alias ?? packageName), how: "qualified" });
    }
    return candidates;
  }

  private async findReferences(result: ReferencesResult, packageFiles: FileEntry[], packageName: string): Promise<ReferencesResult> {
    const { symbol } = result;
    const hasMethod = result.definitions.some(item => item.kind === "method");
    const hasPackageSymbol = result.definitions.some(item => item.kind !== "method");
    if (result.ambiguous) {
      result.notes.push(`${result.definitions.length} declarations named ${symbol} exist in package ${packageName}; results cover all of them. Pass receiver to narrow.`);
    }
    result.notes.push("Syntax-based matches can include shadowed names and miss indirect references.");
    if (hasMethod) result.notes.push("Method references are matched by name after a dot, in this package and in every package that imports it; the receiver type is not resolved.");
    if (!result.package!.importPath) result.notes.push("Search is limited to this package because it has no resolved import path.");
    const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const plain = new RegExp(`(?<![\\w.])${escape(symbol)}\\b`, "g");
    const member = new RegExp(`\\.[ \\t]*${escape(symbol)}\\b`, "g");
    const qualified = (alias: string) => new RegExp(`(?<![\\w.])${escape(alias)}[ \\t]*\\.[ \\t]*${escape(symbol)}\\b`, "g");
    const declared = new Map<string, Set<number>>();
    for (const item of result.definitions) {
      const lines = declared.get(item.path) ?? new Set<number>();
      lines.add(item.line);
      declared.set(item.path, lines);
    }
    const candidates = this.referenceCandidates(result, packageFiles, packageName, plain, member, qualified, hasMethod, hasPackageSymbol);
    const scan = async ({ file, pattern, how }: typeof candidates[number]) => {
      const source = await this.sourceOf(file, symbol);
      if (!source) return;
      for (const match of source.text.matchAll(pattern)) {
        const index = match.index;
        if (source.literals[index]) continue;
        const line = source.lineAt(index);
        if (declared.get(file.path)?.has(line)) continue;
        const snippet = source.text.slice(source.starts[line - 1], source.starts[line] ?? source.text.length)
          .replace(/\s+/g, " ").trim().slice(0, 120);
        result.references.push({ path: file.path, line, text: snippet, test: isTestFile(file.path), how });
      }
    };
    for (let offset = 0; offset < candidates.length; offset += 24) {
      await Promise.all(candidates.slice(offset, offset + 24).map(scan));
    }
    result.references.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.text.localeCompare(b.text));
    const limit = 500;
    if (result.references.length > limit) {
      result.notes.push(`${result.references.length - limit} references were omitted after the first ${limit}.`);
      result.references.length = limit;
    }
    return result;
  }

  private sourceBytesOf(source: { raw: string; masked?: MaskedSource }): number {
    return source.raw.length * 2 + (source.masked ? source.raw.length * 3 : 0);
  }

  private evictSources(protectedPath?: string): void {
    for (const key of this.sources.keys()) {
      if (this.sources.size <= 1 || (this.sources.size <= maxSourceEntries && this.sourceBytes <= maxSourceBytes)) break;
      if (key === protectedPath) continue;
      const entry = this.sources.get(key)!;
      this.sources.delete(key);
      this.sourceBytes -= this.sourceBytesOf(entry);
    }
  }

  private storeSource(filePath: string, source: { mtimeMs: number; ctimeMs?: number; size: number; raw: string; masked?: MaskedSource }): void {
    const previous = this.sources.get(filePath);
    if (previous) {
      this.sourceBytes -= this.sourceBytesOf(previous);
      this.sources.delete(filePath);
    }
    this.sources.set(filePath, source);
    this.sourceBytes += this.sourceBytesOf(source);
    this.evictSources(filePath);
  }

  private async sourceOf(file: FileEntry, symbol: string): Promise<MaskedSource | undefined> {
    let source = this.sources.get(file.path);
    if (!source || source.mtimeMs !== file.mtimeMs || source.size !== file.size || source.ctimeMs !== file.ctimeMs) {
      const raw = await readFile(path.join(this.root, file.path), "utf8");
      source = { mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs, size: file.size, raw };
      this.storeSource(file.path, source);
    }
    if (!source.raw.includes(symbol)) return;
    if (source.masked) return source.masked;
    const { text, literals } = maskGo(source.raw);
    const starts = [0];
    for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
    source.masked = {
      text, literals, starts,
      lineAt(index: number) {
        let low = 0;
        let high = starts.length - 1;
        while (low < high) {
          const mid = (low + high + 1) >>> 1;
          if (starts[mid] <= index) low = mid;
          else high = mid - 1;
        }
        return low + 1;
      },
    };
    this.sourceBytes += source.raw.length * 3;
    this.evictSources(file.path);
    return source.masked;
  }

  getCache(): IndexCache {
    return this.cache;
  }
}

interface MaskedSource {
  /** The source with comments blanked. */
  text: string;
  /** Marks every character inside a string literal. */
  literals: Uint8Array;
  /** Offset of each line start. */
  starts: number[];
  lineAt(index: number): number;
}
