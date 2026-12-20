import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type { FileEntry, FrameworkRoute } from "./types.ts";

const posix = path.posix;

/** HTTP methods that Next.js route handlers and SvelteKit endpoints export. */
const httpMethods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const httpMethodSet = new Set(httpMethods);
const methodExport = new RegExp("export\\s+(?:async\\s+)?(?:function\\s+|const\\s+|let\\s+|var\\s+)?(" +
  httpMethods.join("|") + ")\\b", "g");
const exportedNames = /export\s*\{([^}]*)\}/g;
const scriptExtensions = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"]);
const appExtensions = new Set([...scriptExtensions, ".mdx"]);
const nuxtExtensions = new Set([".vue", ".ts", ".tsx", ".js", ".jsx", ".mjs"]);
const ignoredSegments = new Set([".git", "node_modules"]);

type Framework = "next" | "nuxt" | "sveltekit";
type Json = Record<string, unknown>;
type Owner = { framework: Framework; projectRoot: string };

const frameworkNames: Record<Framework, string> = { next: "Next.js", nuxt: "Nuxt", sveltekit: "SvelteKit" };

/** Route directories, relative to the package that declares the framework. */
const routeDirectories: Record<Framework, Set<string>> = {
  next: new Set(["app", "src/app", "pages", "src/pages"]),
  nuxt: new Set(["pages", "src/pages", "app/pages"]),
  sveltekit: new Set(["routes", "src/routes"]),
};

const frameworkDependencies: Array<[Framework, string[]]> = [
  ["next", ["next"]],
  ["nuxt", ["nuxt", "nuxt3", "nuxt-edge"]],
  ["sveltekit", ["@sveltejs/kit"]],
];

const frameworkScripts: Array<[Framework, RegExp]> = [
  ["next", /(?:^|\s)next(?:\s|$)/],
  ["nuxt", /(?:^|\s)nuxt(?:\s|$)/],
  ["sveltekit", /svelte-kit/],
];

type FrameworkConfig = { framework: Framework; files: string[]; content?: RegExp };

const frameworkConfigs: FrameworkConfig[] = [
  { framework: "next", files: ["next.config.js", "next.config.mjs", "next.config.cjs", "next.config.ts"] },
  { framework: "nuxt", files: ["nuxt.config.js", "nuxt.config.mjs", "nuxt.config.ts"] },
  // Plain Svelte projects also ship svelte.config.js; only Kit projects reference the Kit package.
  { framework: "sveltekit", files: ["svelte.config.js", "svelte.config.mjs", "svelte.config.ts"], content: /@sveltejs\/kit/ },
];

/** Replaces everything except line breaks with spaces, so offsets and line numbers stay stable. */
function blank(source: string): string {
  return source.replace(/[^\r\n]/g, " ");
}

function startsAsMarkup(source: string): boolean {
  let index = 0;
  while (index < source.length) {
    if (/\s/.test(source[index])) {
      index++;
      continue;
    }
    if (source[index] !== "<") return false;
    if (source.startsWith("<!--", index)) {
      const end = source.indexOf("-->", index + 4);
      if (end < 0) return false;
      index = end + 3;
      continue;
    }
    return true;
  }
  return false;
}

/** Finds the ">" that ends an opening tag, ignoring attribute values that contain ">". */
function tagEnd(source: string, from: number): number {
  let quote: string | undefined;
  for (let index = from; index < source.length; index++) {
    const char = source[index];
    if (quote) {
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ">") return index;
  }
  return -1;
}

function closingScript(source: string, from: number): number {
  const pattern = /<\/script(?=[\s/>])/gi;
  pattern.lastIndex = from;
  const match = pattern.exec(source);
  return match ? match.index : -1;
}

function scriptBodies(source: string): Array<[number, number]> {
  const bodies: Array<[number, number]> = [];
  let from = 0;
  while (from < source.length) {
    const open = source.indexOf("<", from);
    if (open < 0) break;
    if (source.startsWith("<!--", open)) {
      const end = source.indexOf("-->", open + 4);
      if (end < 0) break;
      from = end + 3;
      continue;
    }
    const name = source.slice(open + 1, open + 7).toLowerCase();
    if (name === "script" && /[\s/>]/.test(source[open + 7] ?? "")) {
      const end = tagEnd(source, open);
      if (end < 0) break;
      if (source[end - 1] === "/") {
        from = end + 1;
        continue;
      }
      const close = closingScript(source, end + 1);
      if (close < 0) {
        bodies.push([end + 1, source.length]);
        break;
      }
      bodies.push([end + 1, close]);
      const after = source.indexOf(">", close);
      from = after < 0 ? source.length : after + 1;
      continue;
    }
    from = open + 1;
  }
  return bodies;
}

/**
 * Extracts the script bodies of a Vue or Svelte single-file component.
 * Everything outside the scripts becomes spaces, so offsets and line numbers match the source.
 * Sources that are not markup, such as plain JavaScript or TypeScript, are returned unchanged.
 */
export function frontendScripts(source: string): string {
  if (!startsAsMarkup(source)) return source;
  const bodies = scriptBodies(source);
  if (bodies.length === 0) return "";
  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of bodies) {
    parts.push(blank(source.slice(cursor, start)), source.slice(start, end));
    cursor = end;
  }
  parts.push(blank(source.slice(cursor)));
  return parts.join("");
}

function lineAt(source: string, index: number): number {
  let line = 1;
  for (let offset = 0; offset < index && offset < source.length; offset++) {
    if (source[offset] === "\n") line++;
  }
  return line;
}

/** HTTP methods exported by a route handler, plus the line of the first one. */
function routeMethods(source: string, exports?: readonly string[]): { methods: string[]; line?: number } {
  const text = frontendScripts(source);
  const found = new Map<string, number>();
  for (const match of text.matchAll(methodExport)) {
    if (!found.has(match[1])) found.set(match[1], lineAt(text, match.index));
  }
  for (const match of text.matchAll(exportedNames)) {
    for (const part of match[1].split(",")) {
      const [local, alias] = part.trim().split(/\s+as\s+/);
      const name = (alias ?? local).trim();
      if (httpMethodSet.has(name) && !found.has(name)) found.set(name, lineAt(text, match.index));
    }
  }
  const methods = httpMethods.filter(method => found.has(method) || exports?.includes(method) === true);
  if (methods.length === 0) return { methods };
  const lines = methods.map(method => found.get(method)).filter((line): line is number => line !== undefined);
  return lines.length === 0 ? { methods } : { methods, line: Math.min(...lines) };
}

function defaultExportLine(source: string): number | undefined {
  const match = /\bexport\s+default\b/.exec(frontendScripts(source));
  return match ? lineAt(source, match.index) : undefined;
}

function extension(file: string): string {
  return posix.extname(file).toLowerCase();
}

function stripExtension(name: string): string {
  const index = name.lastIndexOf(".");
  return index > 0 ? name.slice(0, index) : name;
}

// Route discovery treats only filename-marked tests and `__tests__` as tests. Unlike the
// impact classifier in `health.ts`, it must not skip `/test` or `/tests` URL segments: a Next.js
// page at `app/test/page.tsx` is a real route.
function isTestFile(relative: string): boolean {
  const base = posix.basename(relative);
  return /\.(?:test|spec)\.[^.]+$/i.test(base) || relative.split("/").includes("__tests__");
}

function isDeclaration(relative: string): boolean {
  return /\.d\.[cm]?ts$/i.test(relative);
}

function manifestFramework(manifest: Json): Framework | undefined {
  const names = new Set<string>();
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const block = manifest[field];
    if (block && typeof block === "object" && !Array.isArray(block)) {
      for (const name of Object.keys(block)) names.add(name);
    }
  }
  for (const [framework, dependencies] of frameworkDependencies) {
    if (dependencies.some(dependency => names.has(dependency))) return framework;
  }
  const scripts = manifest.scripts;
  const text = scripts && typeof scripts === "object" && !Array.isArray(scripts)
    ? Object.values(scripts).filter(value => typeof value === "string").join(" ")
    : "";
  for (const [framework, pattern] of frameworkScripts) {
    if (pattern.test(text)) return framework;
  }
  return undefined;
}

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

class Discovery {
  private readonly base: string;
  private manifests = new Map<string, Json | null>();
  private evidence = new Map<string, Framework | null>();
  private roots = new Map<string, { dir: string; framework: Framework } | null>();
  private owners = new Map<string, Owner | null>();
  private sources = new Map<string, string>();

  constructor(root: string) {
    this.base = path.resolve(root);
  }

  private absolute(relative: string): string {
    return path.join(this.base, relative);
  }

  /** Reads one regular file. Symbolic links are skipped, as the index does. */
  private async read(relative: string): Promise<string | undefined> {
    const cached = this.sources.get(relative);
    if (cached !== undefined) return cached;
    let source: string | undefined;
    try {
      if ((await lstat(this.absolute(relative))).isFile()) {
        source = await readFile(this.absolute(relative), "utf8");
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
    if (source !== undefined) this.sources.set(relative, source);
    return source;
  }

  /** File text, or undefined when the path is missing, unreadable, or a symbolic link. */
  async source(file: string): Promise<string | undefined> {
    return this.read(file);
  }

  /** True for a regular file. lstat reports symbolic links as links, not files. */
  async regular(file: string): Promise<boolean> {
    return this.exists(file);
  }

  private async exists(relative: string): Promise<boolean> {
    try {
      return (await lstat(this.absolute(relative))).isFile();
    } catch (error) {
      if (!missing(error)) throw error;
      return false;
    }
  }

  private async manifest(dir: string): Promise<Json | undefined> {
    const cached = this.manifests.get(dir);
    if (cached !== undefined) return cached ?? undefined;
    const source = await this.read(dir === "." ? "package.json" : posix.join(dir, "package.json"));
    let parsed: Json | undefined;
    if (source !== undefined) {
      try {
        const value = JSON.parse(source);
        if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Json;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    this.manifests.set(dir, parsed ?? null);
    return parsed;
  }

  /** Framework evidence at one directory: dependencies, scripts, or a framework config file. */
  private async framework(dir: string): Promise<Framework | undefined> {
    const cached = this.evidence.get(dir);
    if (cached !== undefined) return cached ?? undefined;
    let found: Framework | undefined;
    const manifest = await this.manifest(dir);
    if (manifest) found = manifestFramework(manifest);
    if (!found && (manifest || dir === ".")) {
      for (const config of frameworkConfigs) {
        for (const name of config.files) {
          const file = posix.join(dir, name);
          if (!(await this.exists(file))) continue;
          if (config.content && !config.content.test((await this.source(file)) ?? "")) continue;
          found = config.framework;
          break;
        }
        if (found) break;
      }
    }
    this.evidence.set(dir, found ?? null);
    return found;
  }

  /** Nearest directory, including this one, that declares a framework. */
  async projectRoot(dir: string): Promise<{ dir: string; framework: Framework } | undefined> {
    const cached = this.roots.get(dir);
    if (cached !== undefined) return cached ?? undefined;
    let found: { dir: string; framework: Framework } | undefined;
    for (let current = dir; ; current = posix.dirname(current)) {
      const framework = await this.framework(current);
      if (framework) {
        found = { dir: current, framework };
        break;
      }
      if (current === ".") break;
    }
    this.roots.set(dir, found ?? null);
    return found;
  }

  /** Deepest directory below limit that holds a package.json. */
  private async nestedRoot(from: string, limit: string): Promise<string | undefined> {
    for (let current = from; current !== limit; current = posix.dirname(current)) {
      if (await this.manifest(current)) return current;
      if (current === ".") break;
    }
    return undefined;
  }

  /**
   * Owner of a route directory. The directory must sit inside the package that declares the
   * framework, or inside a nested workspace package of a monorepo whose ancestor declares it.
   */
  async owner(dir: string): Promise<Owner | undefined> {
    const cached = this.owners.get(dir);
    if (cached !== undefined) return cached ?? undefined;
    const evidence = await this.projectRoot(dir);
    let owner: Owner | undefined;
    if (evidence) {
      if (routeDirectories[evidence.framework].has(posix.relative(evidence.dir, dir))) {
        owner = { framework: evidence.framework, projectRoot: evidence.dir };
      } else {
        const nested = await this.nestedRoot(posix.dirname(dir), evidence.dir);
        if (nested && routeDirectories[evidence.framework].has(posix.relative(nested, dir))) {
          owner = { framework: evidence.framework, projectRoot: nested };
        }
      }
    }
    this.owners.set(dir, owner ?? null);
    return owner;
  }
}

function normalizedFiles(files: FileEntry[]): Map<string, FileEntry> {
  const entries = new Map<string, FileEntry>();
  for (const entry of files) {
    const file = entry?.path;
    if (typeof file !== "string" || !file || file.includes("\\") || posix.isAbsolute(file)) continue;
    const normalized = posix.normalize(file);
    if (normalized === "." || normalized === ".." || normalized.startsWith("../")) continue;
    if (normalized.split("/").some(segment => ignoredSegments.has(segment))) continue;
    if (!entries.has(normalized)) entries.set(normalized, entry);
  }
  return entries;
}

/** Directories named app, pages, or routes that hold indexed files. */
function candidateRouteDirectories(files: string[]): string[] {
  const dirs = new Set<string>();
  for (const file of files) {
    const segments = file.split("/");
    for (let index = 0; index < segments.length - 1; index++) {
      const name = segments[index];
      if (name === "app" || name === "pages" || name === "routes") {
        dirs.add(segments.slice(0, index + 1).join("/"));
      }
    }
  }
  return [...dirs].sort();
}

function routeDirectoryKind(framework: Framework, relative: string): "app" | "pages" | "routes" | undefined {
  if (framework === "next") {
    if (relative === "app" || relative === "src/app") return "app";
    if (relative === "pages" || relative === "src/pages") return "pages";
    return undefined;
  }
  if (framework === "nuxt") {
    return relative === "pages" || relative === "src/pages" || relative === "app/pages" ? "pages" : undefined;
  }
  return relative === "routes" || relative === "src/routes" ? "routes" : undefined;
}

function routableSegment(segment: string, framework: Framework): boolean {
  if (!segment || ignoredSegments.has(segment) || segment.startsWith(".")) return false;
  if (framework !== "next") return true;
  return !segment.startsWith("_") && !segment.startsWith("@") && !/^\(\.+\)/.test(segment);
}

function routePath(segments: string[], groups: boolean): string {
  const kept = groups ? segments.filter(segment => !/^\([^)]*\)$/.test(segment)) : segments;
  return "/" + kept.join("/");
}

async function nextAppRoutes(discovery: Discovery, dir: string, files: string[], entries: Map<string, FileEntry>): Promise<FrameworkRoute[]> {
  const routes: FrameworkRoute[] = [];
  for (const file of files) {
    const relative = file.slice(dir.length + 1);
    if (!appExtensions.has(extension(relative))) continue;
    const segments = relative.split("/");
    const name = stripExtension(segments.pop()!);
    if (name !== "page" && name !== "route") continue;
    if (!segments.every(segment => routableSegment(segment, "next"))) continue;
    const source = await discovery.source(file);
    if (source === undefined) continue;
    const api = name === "route";
    const methods = api ? routeMethods(source, entries.get(file)?.exports) : undefined;
    const line = api ? methods?.line : defaultExportLine(source);
    routes.push({
      framework: frameworkNames.next,
      route: routePath(segments, true),
      file,
      kind: api ? "api" : "page",
      ...(line === undefined ? {} : { line }),
      ...(methods && methods.methods.length > 0 ? { methods: methods.methods } : {}),
    });
  }
  return routes;
}

async function nextPagesRoutes(discovery: Discovery, dir: string, files: string[], entries: Map<string, FileEntry>): Promise<FrameworkRoute[]> {
  const routes: FrameworkRoute[] = [];
  for (const file of files) {
    const relative = file.slice(dir.length + 1);
    if (!scriptExtensions.has(extension(relative))) continue;
    if (isTestFile(relative) || isDeclaration(relative)) continue;
    const segments = relative.split("/");
    const name = stripExtension(segments.pop()!);
    if (!routableSegment(name, "next")) continue;
    if (!segments.every(segment => routableSegment(segment, "next"))) continue;
    if (name !== "index") segments.push(name);
    const source = await discovery.source(file);
    if (source === undefined) continue;
    const api = segments[0] === "api";
    const methods = routeMethods(source, entries.get(file)?.exports);
    const line = api ? methods.line : defaultExportLine(source);
    routes.push({
      framework: frameworkNames.next,
      route: routePath(segments, false),
      file,
      kind: api ? "api" : "page",
      ...(line === undefined ? {} : { line }),
      ...(methods.methods.length > 0 ? { methods: methods.methods } : {}),
    });
  }
  return routes;
}

/** Nuxt 2 writes dynamic segments as _name; Nuxt 3 writes them as [name]. */
function nuxtSegment(segment: string): string | undefined {
  if (!segment || segment.startsWith(".") || segment === "_") return undefined;
  return segment.startsWith("_") ? "[" + segment.slice(1) + "]" : segment;
}

async function nuxtRoutes(discovery: Discovery, dir: string, files: string[]): Promise<FrameworkRoute[]> {
  const routes: FrameworkRoute[] = [];
  for (const file of files) {
    const relative = file.slice(dir.length + 1);
    if (!nuxtExtensions.has(extension(relative))) continue;
    if (isTestFile(relative) || isDeclaration(relative)) continue;
    if (!(await discovery.regular(file))) continue;
    const segments = relative.split("/");
    const name = stripExtension(segments.pop()!);
    const mapped: string[] = [];
    let valid = true;
    for (const segment of segments) {
      const value = nuxtSegment(segment);
      if (value === undefined) {
        valid = false;
        break;
      }
      mapped.push(value);
    }
    if (!valid) continue;
    if (name !== "index") {
      const value = nuxtSegment(name);
      if (value === undefined) continue;
      mapped.push(value);
    }
    routes.push({ framework: frameworkNames.nuxt, route: routePath(mapped, false), file, kind: "page" });
  }
  return routes;
}

async function nuxtServerRoutes(discovery: Discovery, projectRoot: string, files: string[]): Promise<FrameworkRoute[]> {
  const routes: FrameworkRoute[] = [];
  for (const file of files) {
    const relative = projectRoot === "." ? file : file.slice(projectRoot.length + 1);
    const segments = relative.split("/");
    const start = segments[0] === "src" ? 2 : 1;
    if (segments[start - 1] !== "server") continue;
    const scope = segments[start];
    if (scope !== "api" && scope !== "routes") continue;
    if (!scriptExtensions.has(extension(relative))) continue;
    if (isTestFile(relative) || isDeclaration(relative)) continue;
    if (!(await discovery.regular(file))) continue;
    const name = stripExtension(segments.pop()!);
    const suffix = /\.(get|post|put|patch|delete|head|options)$/i.exec(name);
    const routeName = suffix ? name.slice(0, suffix.index) : name;
    if (!routeName) continue;
    const tail = segments.slice(start + 1);
    if (routeName !== "index") tail.push(routeName);
    if (!tail.every(segment => !segment.startsWith("."))) continue;
    const path = routePath(tail, false);
    const route = scope === "api" ? (path === "/" ? "/api" : "/api" + path) : path;
    routes.push({
      framework: frameworkNames.nuxt,
      route,
      file,
      kind: "api",
      ...(suffix ? { methods: [suffix[1].toUpperCase()] } : {}),
    });
  }
  return routes;
}

function sveltePageKind(base: string): { kind: "page" | "api"; suffix: string } | undefined {
  const head = base.split(".")[0];
  const suffix = base.slice(head.length);
  const page = head === "+page" || head.startsWith("+page@");
  // A route page needs +page.svelte; +page.ts and +page.server.ts only load data for it.
  const kind = page ? (suffix === ".svelte" ? "page" : undefined) : head === "+server" ? "api" : undefined;
  return kind ? { kind, suffix } : undefined;
}

function sveltePriority(kind: "page" | "api", suffix: string): number {
  return kind === "page" || suffix === ".ts" ? 0 : suffix === ".js" ? 1 : 9;
}

function collectSvelteRoutes(files: string[], dir: string): Map<string, { file: string; segments: string[]; kind: "page" | "api"; priority: number }> {
  const best = new Map<string, { file: string; segments: string[]; kind: "page" | "api"; priority: number }>();
  for (const file of files) {
    const relative = file.slice(dir.length + 1);
    const segments = relative.split("/");
    const base = segments.pop()!;
    if (!base.startsWith("+") || isDeclaration(relative)) continue;
    const parsed = sveltePageKind(base);
    if (!parsed) continue;
    const priority = sveltePriority(parsed.kind, parsed.suffix);
    if (priority > 1) continue;
    if (!segments.every(segment => routableSegment(segment, "sveltekit"))) continue;
    const key = segments.join("/") + "|" + parsed.kind;
    const current = best.get(key);
    if (!current || priority < current.priority) best.set(key, { file, segments, kind: parsed.kind, priority });
  }
  return best;
}

async function svelteKitRoutes(discovery: Discovery, dir: string, files: string[], entries: Map<string, FileEntry>): Promise<FrameworkRoute[]> {
  const best = collectSvelteRoutes(files, dir);
  const routes: FrameworkRoute[] = [];
  for (const entry of best.values()) {
    const source = await discovery.source(entry.file);
    if (source === undefined) continue;
    const methods = entry.kind === "api" ? routeMethods(source, entries.get(entry.file)?.exports) : undefined;
    routes.push({
      framework: frameworkNames.sveltekit,
      route: routePath(entry.segments, true),
      file: entry.file,
      kind: entry.kind,
      ...(methods?.line === undefined ? {} : { line: methods.line }),
      ...(methods && methods.methods.length > 0 ? { methods: methods.methods } : {}),
    });
  }
  return routes;
}

/** Filesystem routes for the frontend frameworks that a local project declares. */
export async function frontendRoutes(root: string, files: FileEntry[]): Promise<FrameworkRoute[]> {
  const discovery = new Discovery(root);
  const entries = normalizedFiles(files);
  const paths = [...entries.keys()].sort();
  const routes: FrameworkRoute[] = [];
  for (const dir of candidateRouteDirectories(paths)) {
    const owner = await discovery.owner(dir);
    if (!owner) continue;
    const kind = routeDirectoryKind(owner.framework, posix.relative(owner.projectRoot, dir));
    if (!kind) continue;
    const scoped = paths.filter(file => file.startsWith(dir + "/"));
    if (owner.framework === "next") {
      routes.push(...(kind === "app"
        ? await nextAppRoutes(discovery, dir, scoped, entries)
        : await nextPagesRoutes(discovery, dir, scoped, entries)));
    } else if (owner.framework === "nuxt") {
      routes.push(...await nuxtRoutes(discovery, dir, scoped));
    } else {
      routes.push(...await svelteKitRoutes(discovery, dir, scoped, entries));
    }
  }
  const servers = new Set<string>();
  for (const file of paths) {
    const segments = file.split("/");
    const index = segments.indexOf("server");
    if (index < 0 || (segments[index + 1] !== "api" && segments[index + 1] !== "routes")) continue;
    const parent = segments.slice(0, index).join("/") || ".";
    const project = await discovery.projectRoot(parent);
    if (project?.framework === "nuxt") servers.add(project.dir);
  }
  for (const project of [...servers].sort()) {
    const scoped = project === "." ? paths : paths.filter(file => file.startsWith(project + "/"));
    routes.push(...await nuxtServerRoutes(discovery, project, scoped));
  }
  const unique = new Map<string, FrameworkRoute>();
  for (const route of routes) unique.set([route.framework, route.kind, route.route, route.file].join("|"), route);
  return [...unique.values()].sort((a, b) =>
    a.framework.localeCompare(b.framework) || a.route.localeCompare(b.route) || a.file.localeCompare(b.file));
}
