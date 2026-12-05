import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { analyzeSource, languageForPath } from "./analyzer.ts";
import type { FileEntry, FolderSummary, IndexCache, RefreshStats } from "./types.ts";

const ignored = new Set([
  "node_modules", ".git", "dist", "build", ".next", "target", "vendor", "__pycache__",
  ".cache", "coverage", ".turbo", ".venv", "venv", ".pi", ".idea", ".vscode",
]);
const maxSize = 512 * 1024;
const moduleExtensions = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
const extensionAliases = new Map([
  [".js", [".ts", ".tsx"]], [".jsx", [".tsx"]], [".mjs", [".mts"]], [".cjs", [".cts"]],
]);

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function validEntry(key: string, entry: FileEntry): boolean {
  return !!entry && key === entry.path && key === path.posix.normalize(key) &&
    !path.posix.isAbsolute(key) && !key.startsWith("../") && !!languageForPath(key) &&
    entry.folder === path.posix.dirname(key) && entry.language === languageForPath(key) &&
    Number.isFinite(entry.mtimeMs) && Number.isFinite(entry.size) &&
    [entry.imports, entry.exports, entry.resolvedImports].every(list =>
      Array.isArray(list) && list.every(value => typeof value === "string"));
}

function isTestFile(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  const parts = relPath.split("/");
  return /(?:_test\.go|\.(?:test|spec)\.[^.]+|^test_.*\.py|_test\.py)$/i.test(base) ||
    parts.some(part => part === "__tests__" || part === "tests" || part === "test");
}

function parseGoModule(goMod: string): string | undefined {
  for (const line of goMod.split(/\r?\n/)) {
    const clean = line.replace(/\/\/.*$/, "").trim();
    const match = clean.match(/^module\s+(?:"([^"]+)"|(\S+))$/);
    if (match) return (match[1] ?? match[2]).replace(/\/+$/, "");
  }
}

function parseTsPaths(source: string) {
  if (!source) return;
  try {
    const json = source.replace(/"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
      token => token.startsWith("/") ? " " : token)
      .replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g, token => token === "," ? "" : token);
    const options = JSON.parse(json.replace(/^\uFEFF/, ""))?.compilerOptions;
    if (!options?.paths || typeof options.paths !== "object" || Array.isArray(options.paths)) return;
    const base = typeof options.baseUrl === "string" ? options.baseUrl : ".";
    const rules = Object.entries(options.paths).flatMap(([pattern, targets]) => {
      const star = pattern.indexOf("*");
      if (!Array.isArray(targets) || star !== pattern.lastIndexOf("*")) return [];
      const paths = targets.filter((target): target is string => typeof target === "string" &&
        target.indexOf("*") === target.lastIndexOf("*"));
      if (paths.length === 0) return [];
      return [{ pattern, star, paths }];
    });
    return { base, rules: rules.sort((a, b) => (b.star < 0 ? Infinity : b.star) - (a.star < 0 ? Infinity : a.star)) };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

export class ProjectIndexer {
  readonly root: string;
  readonly cachePath: string;
  private cache: IndexCache;
  private goModule?: string;
  private refreshed = false;
  private committedGoModule?: string;
  private tsPathsSource = "";
  private committedTsPathsSource = "";
  private tsPaths: ReturnType<typeof parseTsPaths>;
  private packageImports = new Map<string, Record<string, unknown>>();
  private committedPackageImports = "";
  private pending: Promise<unknown> = Promise.resolve();

  constructor(root: string, options?: { cachePath?: string }) {
    this.root = path.resolve(root);
    this.cachePath = path.resolve(this.root, options?.cachePath ?? ".pi/cache/project-index.json");
    this.cache = { version: 2, root: this.root, updatedAt: "", files: Object.create(null) };
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  private async detectGoModule(): Promise<string | undefined> {
    try {
      this.goModule = parseGoModule(await readFile(path.join(this.root, "go.mod"), "utf8"));
    } catch (error) {
      if (missing(error)) this.goModule = undefined;
      else throw error;
    }
    return this.goModule;
  }

  private async detectTsPaths(): Promise<void> {
    let source = "";
    try {
      source = await readFile(path.join(this.root, "tsconfig.json"), "utf8");
    } catch (error) {
      if (!missing(error)) throw error;
    }
    if (source !== this.tsPathsSource) {
      this.tsPaths = parseTsPaths(source);
      this.tsPathsSource = source;
    }
  }

  private async detectPackageImports(files: IndexCache["files"]): Promise<string> {
    const visited = new Set<string>();
    const packages = new Map<string, Record<string, unknown>>();
    for (const entry of Object.values(files)) {
      if (!["JavaScript", "TypeScript"].includes(entry.language)) continue;
      for (let folder = entry.folder; !visited.has(folder); folder = path.posix.dirname(folder)) {
        visited.add(folder);
        let source: string;
        try {
          source = await readFile(path.join(this.root, folder, "package.json"), "utf8");
        } catch (error) {
          if (missing(error)) continue;
          throw error;
        }
        let imports: unknown;
        try {
          imports = JSON.parse(source.replace(/^\uFEFF/, ""))?.imports;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
        packages.set(folder, imports && typeof imports === "object" && !Array.isArray(imports)
          ? imports as Record<string, unknown> : {});
      }
    }
    this.packageImports = packages;
    return JSON.stringify([...packages].sort(([a], [b]) => a.localeCompare(b)));
  }

  private resolvePackageImport(folder: string, specifier: string): string | undefined {
    for (let scope = folder; ; scope = path.posix.dirname(scope)) {
      const imports = this.packageImports.get(scope);
      if (imports) {
        const pattern = Object.hasOwn(imports, specifier) ? specifier : Object.keys(imports)
          .filter(key => {
            const star = key.indexOf("*");
            return key.startsWith("#") && star >= 0 && star === key.lastIndexOf("*") &&
              specifier.startsWith(key.slice(0, star)) && specifier.endsWith(key.slice(star + 1)) &&
              specifier.length >= key.length;
          })
          .sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length)[0];
        if (!pattern) return;
        const target = imports[pattern];
        if (typeof target !== "string" || !target.startsWith("./")) return;
        const star = pattern.indexOf("*");
        const local = star < 0 ? target : target.replaceAll("*",
          () => specifier.slice(star, specifier.length - (pattern.length - star - 1)));
        if (local.slice(2).split(/[\\/]+/).some(part => [".", "..", "node_modules"].includes(part))) return;
        return path.posix.join(scope, local);
      }
      if (scope === ".") return;
    }
  }

  loadCache(): Promise<void> {
    return this.enqueue(async () => {
      await this.detectGoModule();
      await this.detectTsPaths();
      try {
        const data = JSON.parse(await readFile(this.cachePath, "utf8")) as IndexCache;
        if (data?.version !== 2 || data.root !== this.root || typeof data.updatedAt !== "string" ||
            !data.files || typeof data.files !== "object" || Array.isArray(data.files)) return;
        const entries = Object.entries(data.files);
        if (!entries.every(([key, entry]) => validEntry(key, entry))) return;
        this.cache = { ...data, files: Object.assign(Object.create(null), data.files) };
        await this.detectPackageImports(this.cache.files);
        this.resolveInternalImports();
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
      await writeFile(temp, JSON.stringify(cache, null, 2) + "\n", { flag: "wx" });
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

  private async *walk(folder: string): AsyncGenerator<string> {
    try {
      const entries = await readdir(path.join(this.root, folder), { withFileTypes: true });
      entries.sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name));
      for (const entry of entries) {
        const relative = path.posix.join(folder, entry.name);
        if (entry.isDirectory() && !ignored.has(entry.name)) yield* this.walk(relative);
        if (entry.isFile() && this.eligible(relative)) yield relative;
      }
    } catch (error) {
      if (folder === "." || !missing(error)) throw error;
    }
  }

  private async readEntry(relative: string, previous?: FileEntry): Promise<FileEntry | undefined> {
    const absolute = path.join(this.root, relative);
    const language = languageForPath(relative)!;
    try {
      const stat = await lstat(absolute);
      if (!stat.isFile() || stat.size > maxSize) return;
      if (previous?.mtimeMs === stat.mtimeMs && previous.size === stat.size) return previous;
      const source = await readFile(absolute, "utf8");
      return {
        path: relative, folder: path.posix.dirname(relative), language,
        mtimeMs: stat.mtimeMs, size: stat.size, ...analyzeSource(source, language), resolvedImports: [],
      };
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }

  refresh(force = false): Promise<RefreshStats> {
    return this.enqueue(async () => {
      const start = Date.now();
      await this.detectGoModule();
      await this.detectTsPaths();
      const previous = this.cache.files;
      const files: IndexCache["files"] = Object.create(null);
      let scanned = 0;
      let updated = 0;
      for await (const relative of this.walk(".")) {
        const entry = await this.readEntry(relative, force ? undefined : previous[relative]);
        if (!entry) continue;
        files[relative] = entry;
        scanned++;
        if (entry !== previous[relative]) updated++;
      }
      const packageImports = await this.detectPackageImports(files);
      const removed = Object.keys(previous).filter(relative => !files[relative]).length;
      if (!this.refreshed || force || updated || removed ||
          this.goModule !== this.committedGoModule || this.tsPathsSource !== this.committedTsPathsSource ||
          packageImports !== this.committedPackageImports) {
        await this.commit(files);
        this.committedGoModule = this.goModule;
        this.committedTsPathsSource = this.tsPathsSource;
        this.committedPackageImports = packageImports;
        this.refreshed = true;
      }
      return { totalFiles: scanned, scanned, updated, removed, elapsedMs: Date.now() - start };
    });
  }

  updateFile(filePath: string): Promise<boolean> {
    const changedPath = this.relative(filePath);
    if (changedPath === "tsconfig.json" || changedPath === "go.mod" ||
        (path.posix.basename(changedPath) === "package.json" && !changedPath.startsWith("../") &&
          !changedPath.split("/").some(part => ignored.has(part)))) {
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
      if (!entry && !this.cache.files[relative]) return false;
      const files = Object.assign(Object.create(null), this.cache.files);
      if (entry) files[relative] = entry;
      else delete files[relative];
      const packageImports = await this.detectPackageImports(files);
      await this.commit(files);
      this.committedPackageImports = packageImports;
      return true;
    });
  }

  private async commit(files: IndexCache["files"]): Promise<void> {
    const cache = { ...this.cache, updatedAt: new Date().toISOString(), files: this.withResolvedImports(files) };
    await this.persist(cache);
    this.cache = cache;
  }

  private tsAliasTargets(specifier: string): string[] {
    if (!this.tsPaths) return [];
    for (const { pattern, star, paths } of this.tsPaths.rules) {
      const prefix = pattern.slice(0, star);
      const suffix = pattern.slice(star + 1);
      if (star < 0 ? pattern !== specifier : !specifier.startsWith(prefix) ||
          !specifier.endsWith(suffix) || specifier.length < prefix.length + suffix.length) continue;
      const wildcard = star < 0 ? "" : specifier.slice(prefix.length, specifier.length - suffix.length);
      const base = path.resolve(this.root, this.tsPaths.base);
      return paths.map(target => this.relative(path.resolve(base, target.replace("*", () => wildcard))));
    }
    return [];
  }

  private withResolvedImports(files: IndexCache["files"]): IndexCache["files"] {
    const goFolders = new Set<string>();
    for (const entry of Object.values(files)) {
      if (entry.language === "Go") goFolders.add(entry.folder);
    }
    const resolved: IndexCache["files"] = Object.create(null);
    for (const [relative, entry] of Object.entries(files)) {
      const dependencies = new Set<string>();
      const resolvedSpecifiers: string[] = [];
      if (entry.language === "JavaScript" || entry.language === "TypeScript") {
        for (const specifier of entry.imports) {
          if (specifier.startsWith("#")) {
            const target = this.resolvePackageImport(entry.folder, specifier);
            if (target && files[target]) {
              dependencies.add(target);
              resolvedSpecifiers.push(specifier);
            }
            continue;
          }
          const bases = specifier.startsWith("./") || specifier.startsWith("../")
            ? [path.posix.join(entry.folder, specifier).replace(/\/$/, "") || "."]
            : this.tsAliasTargets(specifier);
          for (const base of bases) {
            const ext = path.posix.extname(base);
            const candidates = [base];
            for (const alias of extensionAliases.get(ext) ?? []) candidates.push(base.slice(0, -ext.length) + alias);
            for (const suffix of moduleExtensions) candidates.push(base + suffix);
            for (const suffix of moduleExtensions) candidates.push(path.posix.join(base, "index" + suffix));
            const match = candidates.find(candidate => files[candidate]);
            if (!match) continue;
            dependencies.add(match);
            resolvedSpecifiers.push(specifier);
            break;
          }
        }
      } else if (entry.language === "Python") {
        for (const specifier of entry.imports) {
          const match = specifier.match(/^(\.+)(\w+(?:\.\w+)*)?$/);
          if (!match) continue;
          let folder = entry.folder;
          for (let level = 1; level < match[1].length; level++) {
            folder = folder === "." ? ".." : path.posix.dirname(folder);
          }
          if (folder === "." || folder === "..") continue;
          const base = path.posix.join(folder, (match[2] ?? "").replaceAll(".", "/"));
          const candidates = [path.posix.join(base, "__init__.py")];
          if (match[2]) candidates.push(base + ".py");
          const targets = candidates.filter(candidate => files[candidate]);
          if (targets.length === 1) {
            dependencies.add(targets[0]);
            resolvedSpecifiers.push(specifier);
          }
        }
      } else if (entry.language === "Go" && this.goModule) {
        const prefix = `${this.goModule}/`;
        for (const specifier of entry.imports) {
          let targetFolder: string | undefined;
          if (specifier === this.goModule) targetFolder = ".";
          else if (specifier.startsWith(prefix)) targetFolder = specifier.slice(prefix.length).replace(/\/+$/, "");
          if (targetFolder && targetFolder !== entry.folder && goFolders.has(targetFolder)) {
            dependencies.add(targetFolder);
            resolvedSpecifiers.push(specifier);
          }
        }
      }
      resolved[relative] = { ...entry, resolvedImports: [...dependencies].sort(), resolvedSpecifiers };
    }
    return resolved;
  }

  resolveInternalImports(): void {
    this.cache = { ...this.cache, files: this.withResolvedImports(this.cache.files) };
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

  getDependencies(relPath: string, direction: "imports" | "importedBy" | "both") {
    const relative = this.relative(relPath);
    const entry = this.cache.files[relative];
    if (entry) {
      const matchTargets = entry.language === "Go" ? [relative, entry.folder] : [relative];
      return {
        path: relative, exists: true,
        imports: direction === "importedBy" ? [] : entry.imports,
        resolvedImports: direction === "importedBy" ? [] : entry.resolvedImports,
        importedBy: direction === "imports" ? [] : Object.values(this.cache.files)
          .filter(file => file.path !== relative && matchTargets.some(target => file.resolvedImports.includes(target)))
          .map(file => file.path).sort(),
      };
    }
    const folderFiles = Object.values(this.cache.files).filter(file => file.folder === relative);
    if (folderFiles.length > 0) {
      const imports = new Set<string>();
      const resolvedImports = new Set<string>();
      for (const file of folderFiles) {
        for (const imp of file.imports) imports.add(imp);
        for (const res of file.resolvedImports) resolvedImports.add(res);
      }
      return {
        path: relative, exists: true,
        imports: direction === "importedBy" ? [] : [...imports].sort(),
        resolvedImports: direction === "importedBy" ? [] : [...resolvedImports].sort(),
        importedBy: direction === "imports" ? [] : Object.values(this.cache.files)
          .filter(file => file.folder !== relative && file.resolvedImports.includes(relative))
          .map(file => file.path).sort(),
      };
    }
    return {
      path: relative, exists: false,
      imports: [], resolvedImports: [], importedBy: [],
    };
  }

  getCache(): IndexCache {
    return this.cache;
  }
}
