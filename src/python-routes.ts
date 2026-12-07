import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { FileEntry, FrameworkRoute } from "./types.ts";

/**
 * Static route discovery for FastAPI and Django.
 *
 * Sources are read from disk and scanned as text. Nothing is imported or executed,
 * so only statically knowable values become routes: decorated handlers, URL patterns,
 * mount prefixes, and the string constants those prefixes refer to. A value that stays
 * dynamic (f-string, call, unresolved name) is skipped instead of guessed.
 *
 * Reads stay inside the indexed boundary: the root is canonicalized once, every path
 * component must be a real directory and the file itself a regular file (lstat, so a
 * replacement symlink is not followed), and only ENOENT/ENOTDIR mean "absent".
 */

type RouteKind = "page" | "api";

interface LocalRoute {
  route: string;
  line: number;
  kind: RouteKind;
  methods?: string[];
  /** Identity of the router or URL module that owns the route. */
  key: string;
}

interface Edge {
  from: string;
  to: string;
  prefix: string;
}

interface SourceScan {
  entry: FileEntry;
  text: string;
  code: string;
  lineStarts: number[];
}

interface Args {
  start: number;
  end: number;
  masked: string;
  raw: string;
}

interface Call {
  args: Args[];
  line: number;
}

interface Binding {
  specifier: string;
  member?: string;
}

/** A prefix argument: a literal, an expression to resolve, or unknown. */
interface PrefixSource {
  literal?: string;
  expression?: string;
}

interface RouterDefinition {
  prefix?: PrefixSource;
}

interface RouterRef {
  key: string;
  prefix?: PrefixSource;
}

interface FastApiFile {
  definitions: Map<string, RouterDefinition>;
  decorators: { expression: string; route: string; line: number; methods?: string[] }[];
  mounts: { caller: string; target: string; prefix?: PrefixSource }[];
}

interface DjangoFile {
  routes: { route: string; line: number; kind: RouteKind }[];
  mounts: { target: string; prefix: string }[];
}

interface Discovered {
  nodes: Map<string, PrefixSource | undefined>;
  edges: { from: string; to: string; prefix: PrefixSource | undefined }[];
  routes: { file: string; route: LocalRoute }[];
}

const READ_BATCH = 24;
const FASTAPI = "fastapi";
const DJANGO = "django";

function fastapiKey(file: string, name: string): string {
  return FASTAPI + "\u0000" + file + "\u0000" + name;
}

function djangoKey(file: string): string {
  return DJANGO + "\u0000" + file;
}

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Replace comments and string bodies with spaces, keeping offsets and newlines. */
function maskPython(source: string): string {
  const chars = source.split("");
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (char === "#") {
      let stop = source.indexOf("\n", i);
      if (stop < 0) stop = source.length;
      for (; i < stop; i++) chars[i] = " ";
      continue;
    }
    if (char === '"' || char === "'") {
      const triple = source.startsWith(char.repeat(3), i);
      const quote = triple ? char.repeat(3) : char;
      let stop = i + quote.length;
      while (stop < source.length && !source.startsWith(quote, stop)) {
        if (!triple && (source[stop] === "\n" || source[stop] === "\r")) break;
        stop += source[stop] === "\\" ? 2 : 1;
      }
      if (source.startsWith(quote, stop)) stop += quote.length;
      for (let k = i; k < stop; k++) {
        if (chars[k] !== "\n" && chars[k] !== "\r") chars[k] = " ";
      }
      i = stop;
      continue;
    }
    i++;
  }
  return chars.join("");
}

function measureLines(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

function lineAt(starts: number[], index: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= index) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

function stringLiteral(raw: string): string | undefined {
  const match = raw.trim().match(/^([A-Za-z]{0,2})(?:"""([\s\S]*?)"""|'''([\s\S]*?)'''|"([^"\\\r\n]*)"|'([^'\\\r\n]*)')/);
  if (!match) return undefined;
  if (/[fF]/.test(match[1])) return undefined;
  return match[2] ?? match[3] ?? match[4] ?? match[5] ?? "";
}

/** A string literal that is the whole value, ignoring a trailing comment. */
function staticString(raw: string): string | undefined {
  const trimmed = raw.trim();
  const literal = stringLiteral(trimmed);
  if (literal === undefined) return undefined;
  const match = trimmed.match(/^([A-Za-z]{0,2})(?:"""([\s\S]*?)"""|'''([\s\S]*?)'''|"(?:[^"\\\r\n]*)"|'(?:[^'\\\r\n]*)')/);
  if (!match) return undefined;
  const rest = trimmed.slice(match[0].length).trim();
  return rest === "" || rest.startsWith("#") ? literal : undefined;
}

function joinRoute(parts: string[]): string {
  let route = "";
  for (const part of parts) {
    if (!part) continue;
    if (!route) {
      route = part;
      continue;
    }
    const left = route.endsWith("/") ? route.slice(0, -1) : route;
    const right = part.startsWith("/") ? part : "/" + part;
    route = left + right;
  }
  if (!route.startsWith("/")) route = "/" + route;
  return route.replace(/\/{2,}/g, "/");
}

function matchClose(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const char = code[i];
    if (char === "(") depth++;
    else if (char === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseArgs(code: string, text: string, start: number, end: number): Args[] {
  const args: Args[] = [];
  let depth = 0;
  let itemStart = start;
  for (let i = start; i < end; i++) {
    const char = code[i];
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") depth--;
    else if (char === "," && depth === 0) {
      args.push(sliceArgs(code, text, itemStart, i));
      itemStart = i + 1;
    }
  }
  if (itemStart < end) args.push(sliceArgs(code, text, itemStart, end));
  return args.filter(arg => arg.raw.trim() !== "");
}

function sliceArgs(code: string, text: string, start: number, end: number): Args {
  return {
    start,
    end,
    masked: code.slice(start, end).trim(),
    raw: text.slice(start, end).trim(),
  };
}

function callAt(scan: SourceScan, match: RegExpExecArray): Call | undefined {
  const open = match.index + match[0].length - 1;
  if (scan.code[open] !== "(") return undefined;
  const close = matchClose(scan.code, open);
  if (close < 0) return undefined;
  return { args: parseArgs(scan.code, scan.text, open + 1, close), line: lineAt(scan.lineStarts, match.index) };
}

function namedArg(args: Args[], name: string): Args | undefined {
  const pattern = new RegExp("^" + name + "[ \\t]*=");
  return args.find(arg => pattern.test(arg.masked));
}

function rawAfterEquals(raw: string): string {
  const index = raw.indexOf("=");
  return index < 0 ? raw : raw.slice(index + 1);
}

function prefixSource(args: Args[]): PrefixSource | undefined {
  const arg = namedArg(args, "prefix");
  if (!arg) return undefined;
  const raw = rawAfterEquals(arg.raw);
  const literal = staticString(raw);
  if (literal !== undefined) return { literal };
  const expression = raw.trim();
  if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(expression)) return {};
  return { expression };
}

function apiRouteMethods(args: Args[]): string[] | undefined {
  const arg = namedArg(args, "methods");
  if (!arg) return ["GET"];
  const list = rawAfterEquals(arg.raw).match(/\[([^\]]*)\]/);
  if (!list) return undefined;
  const methods = [...list[1].matchAll(/['"]([A-Za-z]+)['"]/g)].map(match => match[1].toUpperCase());
  return methods.length ? methods : undefined;
}

function importBindings(scan: SourceScan): Map<string, Binding> {
  const bindings = new Map<string, Binding>();
  for (const match of scan.code.matchAll(/^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]+([^\r\n]+)/gm)) {
    for (const item of match[2].replace(/[()]/g, "").split(",")) {
      const name = item.trim().match(/^(\w+)(?:[ \t]+as[ \t]+(\w+))?$/);
      if (!name) continue;
      bindings.set(name[2] ?? name[1], { specifier: match[1], member: name[1] });
    }
  }
  for (const match of scan.code.matchAll(/^[ \t]*import[ \t]+([^\r\n]+)/gm)) {
    for (const item of match[1].split(",")) {
      const name = item.trim().match(/^([\w.]+)(?:[ \t]+as[ \t]+(\w+))?$/);
      if (!name) continue;
      const local = name[2] ?? name[1];
      bindings.set(local, { specifier: name[2] ? name[1] : name[1].split(".")[0] });
    }
  }
  return bindings;
}

/** Module-level and class-level string constants, keyed by name. */
function stringConstants(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const match of text.matchAll(/^[ \t]*([A-Za-z_]\w*)[ \t]*(?::[^=\r\n]*)?=[ \t]*([^\r\n]*)/gm)) {
    if (values.has(match[1])) continue;
    const literal = staticString(match[2]);
    if (literal !== undefined) values.set(match[1], literal);
  }
  return values;
}

function dotted(...parts: string[]): string {
  return parts.filter(part => part !== "").join(".");
}

/**
 * Resolve a dotted module name to a file that this entry already imports.
 * Resolution is restricted to resolvedImports, so no unimported module is reported.
 */
function resolveModule(entry: FileEntry, module: string): string | undefined {
  if (!module) return undefined;
  let base: string;
  const relative = module.match(/^(\.+)(.*)$/);
  if (relative) {
    let folder = entry.folder === "." ? "" : entry.folder;
    for (let level = 1; level < relative[1].length; level++) folder = folder === "" ? ".." : path.posix.dirname(folder);
    const rest = (relative[2] ?? "").replaceAll(".", "/");
    if (!rest && !folder) return undefined;
    base = folder === "" ? rest : rest === "" ? folder : folder + "/" + rest;
  } else {
    base = module.replaceAll(".", "/");
  }
  const py = base + ".py";
  const init = base + "/__init__.py";
  const matches = entry.resolvedImports.filter(target =>
    target === py || target === init || target.endsWith("/" + py) || target.endsWith("/" + init));
  matches.sort((left, right) => left.length - right.length);
  return matches[0];
}

function resolveExpression(entry: FileEntry, bindings: Map<string, Binding>, expression: string): string | undefined {
  const segments = expression.split(".").filter(Boolean);
  if (segments.length === 0) return undefined;
  const binding = bindings.get(segments[0]);
  if (!binding) return undefined;
  const rest = segments.slice(1);
  const candidates = binding.member === undefined
    ? [dotted(binding.specifier, ...rest), rest.length ? dotted(binding.specifier, rest[0]) : "", binding.specifier]
    : [dotted(binding.specifier, binding.member, ...rest), dotted(binding.specifier, binding.member), binding.specifier];
  for (const candidate of candidates) {
    const target = resolveModule(entry, candidate);
    if (target) return target;
  }
  return undefined;
}

function scanFastApi(scan: SourceScan): FastApiFile {
  const file: FastApiFile = { definitions: new Map(), decorators: [], mounts: [] };

  for (const match of scan.code.matchAll(/\b(?:APIRouter|FastAPI)\s*\(/g)) {
    const lineStart = scan.code.lastIndexOf("\n", match.index) + 1;
    const assignment = scan.code.slice(lineStart, match.index)
      .match(/([A-Za-z_]\w*)\s*(?::\s*[^=\r\n]*)?=\s*(?:[\w.]*\.\s*)?$/);
    if (!assignment) continue;
    const call = callAt(scan, match);
    if (!call) continue;
    const app = match[0].trim().startsWith("FastAPI");
    file.definitions.set(assignment[1], { prefix: app ? { literal: "" } : prefixSource(call.args) });
  }

  const decorator = /^[ \t]*@[ \t]*([A-Za-z_][\w.]*)[ \t]*\.[ \t]*(get|post|put|patch|delete|options|head|api_route)[ \t]*\(/gm;
  for (const match of scan.code.matchAll(decorator)) {
    const call = callAt(scan, match);
    if (!call || call.args.length === 0) continue;
    const route = staticString(call.args[0].raw);
    if (route === undefined) continue;
    const methods = match[2] === "api_route" ? apiRouteMethods(call.args) : [match[2].toUpperCase()];
    file.decorators.push({
      expression: match[1],
      route,
      line: call.line,
      ...(methods ? { methods } : {}),
    });
  }

  for (const match of scan.code.matchAll(/(?<![\w.])([A-Za-z_][\w.]*)[ \t]*\.[ \t]*include_router[ \t]*\(/g)) {
    const call = callAt(scan, match);
    if (!call || call.args.length === 0) continue;
    const expression = call.args[0].masked.trim();
    if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(expression)) continue;
    file.mounts.push({ caller: match[1], target: expression, prefix: prefixSource(call.args) });
  }

  return file;
}

function includeSpecifier(raw: string): string | undefined {
  const trimmed = raw.trim();
  // `include(("blog.urls", "blog"), namespace="blog")` passes a tuple; take its first element.
  return trimmed.startsWith("(") ? stringLiteral(trimmed.slice(1)) : staticString(trimmed);
}

function apiView(bindings: Map<string, Binding>, view: string): boolean {
  const binding = bindings.get(view.split(".")[0]);
  return !!binding && binding.specifier.split(".").includes("api");
}

function scanDjango(scan: SourceScan): DjangoFile | undefined {
  if (!/^[ \t]*urlpatterns\s*\+?=/m.test(scan.code)) return undefined;
  const file: DjangoFile = { routes: [], mounts: [] };
  const bindings = importBindings(scan);
  const restFramework = scan.entry.imports.some(name => name === "rest_framework" || name.startsWith("rest_framework."));

  for (const match of scan.code.matchAll(/(?<![\w.])path[ \t]*\(/g)) {
    const call = callAt(scan, match);
    if (!call || call.args.length < 2) continue;
    const pattern = staticString(call.args[0].raw);
    if (pattern === undefined) continue;
    const view = call.args[1];
    if (/^include[ \t]*\(/.test(view.masked)) {
      const open = view.start + view.masked.indexOf("(");
      const close = matchClose(scan.code, open);
      if (close < 0) continue;
      const inner = parseArgs(scan.code, scan.text, open + 1, close);
      const specifier = inner.length === 0 ? undefined : includeSpecifier(inner[0].raw);
      if (specifier === undefined) continue;
      const target = resolveModule(scan.entry, specifier);
      if (!target) continue;
      file.mounts.push({ target, prefix: pattern });
      continue;
    }
    const concrete = view.masked.match(/^([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)(?:\s*\.\s*as_view\s*\([\s\S]*\))?$/);
    if (!concrete) continue;
    const viewName = concrete[1].replace(/\s+/g, "");
    // `admin.site.urls` and similar are nested URL lists, not views.
    if (viewName.split(".").pop() === "urls") continue;
    file.routes.push({ route: pattern, line: call.line, kind: restFramework || apiView(bindings, viewName) ? "api" : "page" });
  }

  return file;
}

/**
 * Prefixes per node; a node prefix already includes the router's own prefix.
 * A node with an unknown prefix is omitted, so its routes are never reported.
 */
function effectivePrefixes(nodes: Map<string, string | null>, edges: Edge[]): Map<string, string[]> {
  const incoming = new Set(edges.map(edge => edge.to));
  const prefixes = new Map<string, Set<string>>();
  for (const [key, own] of nodes) if (own !== null) prefixes.set(key, new Set(incoming.has(key) ? [] : [own]));
  for (let round = 0; round < 12; round++) {
    let changed = false;
    for (const edge of edges) {
      const source = prefixes.get(edge.from);
      if (!source || source.size === 0) continue;
      const target = prefixes.get(edge.to);
      if (!target) continue;
      const own = nodes.get(edge.to);
      if (own === null) continue;
      for (const external of source) {
        const value = joinRoute([external, edge.prefix, own ?? ""]);
        if (target.has(value) || target.size >= 32) continue;
        target.add(value);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const result = new Map<string, string[]>();
  for (const [key, set] of prefixes) {
    if (set.size === 0) set.add(nodes.get(key) ?? "");
    result.set(key, [...set].sort());
  }
  return result;
}

async function readSource(base: string, entry: FileEntry, directories: Map<string, Promise<boolean>>): Promise<SourceScan | undefined> {
  if (path.isAbsolute(entry.path)) return undefined;
  const absolute = path.join(base, entry.path);
  if (absolute !== base && !absolute.startsWith(base + path.sep)) return undefined;
  if (!(await directoryInside(base, path.dirname(absolute), directories))) return undefined;
  try {
    // lstat, not stat: a replacement symlink is not an indexed regular file.
    const info = await lstat(absolute);
    if (!info.isFile()) return undefined;
    const text = await readFile(absolute, "utf8");
    return { entry, text, code: maskPython(text), lineStarts: measureLines(text) };
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

/** True when every component from the canonical root down to `folder` is a real directory. */
async function directoryInside(base: string, folder: string, cache: Map<string, Promise<boolean>>): Promise<boolean> {
  if (folder === base) return true;
  if (!folder.startsWith(base + path.sep)) return false;
  const cached = cache.get(folder);
  if (cached) return cached;
  const pending = (async () => {
    if (!(await directoryInside(base, path.dirname(folder), cache))) return false;
    try {
      return (await lstat(folder)).isDirectory();
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  })();
  cache.set(folder, pending);
  return pending;
}

async function readSources(root: string, files: FileEntry[]): Promise<SourceScan[]> {
  const base = await realpath(path.resolve(root));
  const directories = new Map<string, Promise<boolean>>();
  const candidates = files.filter(file => file.language === "Python" || file.path.endsWith(".py"));
  const scans: SourceScan[] = [];
  for (let index = 0; index < candidates.length; index += READ_BATCH) {
    const batch = candidates.slice(index, index + READ_BATCH);
    const read = await Promise.all(batch.map(entry => readSource(base, entry, directories)));
    for (const scan of read) if (scan) scans.push(scan);
  }
  return scans;
}

export async function pythonRoutes(root: string, files: FileEntry[]): Promise<FrameworkRoute[]> {
  const scans = await readSources(root, files);
  const fastapi = new Map<string, FastApiFile>();
  const django = new Map<string, DjangoFile>();
  for (const scan of scans) {
    fastapi.set(scan.entry.path, scanFastApi(scan));
    const pages = scanDjango(scan);
    if (pages) django.set(scan.entry.path, pages);
  }

  const definitions = new Map<string, Map<string, RouterDefinition>>();
  for (const [file, data] of fastapi) if (data.definitions.size) definitions.set(file, data.definitions);

  const bindingCache = new Map<string, Map<string, Binding>>();
  const bindingsFor = (scan: SourceScan) => {
    let cached = bindingCache.get(scan.entry.path);
    if (!cached) {
      cached = importBindings(scan);
      bindingCache.set(scan.entry.path, cached);
    }
    return cached;
  };

  const sources = new Map(scans.map(scan => [scan.entry.path, scan.text]));
  const constantCache = new Map<string, Map<string, string>>();
  const constantIn = (file: string, name: string): string | undefined => {
    let values = constantCache.get(file);
    if (!values) {
      const text = sources.get(file);
      values = text === undefined ? new Map() : stringConstants(text);
      constantCache.set(file, values);
    }
    return values.get(name);
  };

  /** Static string for `NAME`, `module.NAME`, or a name imported from another module. */
  const literalOf = (scan: SourceScan, expression: string): string | undefined => {
    const segments = expression.split(".").filter(Boolean);
    if (segments.length === 0) return undefined;
    if (segments.length === 1) {
      const local = constantIn(scan.entry.path, segments[0]);
      if (local !== undefined) return local;
      const binding = bindingsFor(scan).get(segments[0]);
      if (binding?.member === undefined) return undefined;
      const target = resolveModule(scan.entry, binding.specifier);
      return target === undefined ? undefined : constantIn(target, binding.member);
    }
    const target = resolveExpression(scan.entry, bindingsFor(scan), segments.slice(0, -1).join("."));
    return target === undefined ? undefined : constantIn(target, segments[segments.length - 1]);
  };

  const resolvePrefix = (scan: SourceScan, source: PrefixSource | undefined): string | null => {
    if (source === undefined) return "";
    if (source.literal !== undefined) return source.literal;
    if (source.expression === undefined) return null;
    const value = literalOf(scan, source.expression);
    return value === undefined ? null : value;
  };

  const owner = (file: string, name: string): RouterRef | undefined => {
    const definition = definitions.get(file)?.get(name);
    return definition === undefined ? undefined : { key: fastapiKey(file, name), prefix: definition.prefix };
  };

  /** Resolve `app`, `router`, `users.router`, or a router imported by name. */
  const routerRef = (scan: SourceScan, expression: string): RouterRef | undefined => {
    const segments = expression.split(".").filter(Boolean);
    if (segments.length === 0) return undefined;
    if (segments.length === 1) {
      const name = segments[0];
      const direct = owner(scan.entry.path, name);
      if (direct) return direct;
      const binding = bindingsFor(scan).get(name);
      if (binding?.member !== undefined) {
        const target = resolveModule(scan.entry, binding.specifier);
        const imported = target === undefined ? undefined : owner(target, binding.member);
        if (imported) return imported;
      }
      // Fallback inside the import boundary: an imported module that defines the name.
      for (const target of scan.entry.resolvedImports) {
        const found = owner(target, name);
        if (found) return found;
      }
      return undefined;
    }
    const target = resolveExpression(scan.entry, bindingsFor(scan), segments.slice(0, -1).join("."));
    return target === undefined ? undefined : owner(target, segments[segments.length - 1]);
  };

  const result: Discovered = { nodes: new Map(), edges: [], routes: [] };

  for (const scan of scans) {
    const data = fastapi.get(scan.entry.path);
    if (!data) continue;
    for (const [name, definition] of data.definitions) {
      result.nodes.set(fastapiKey(scan.entry.path, name), definition.prefix);
    }
    for (const decorator of data.decorators) {
      const ref = routerRef(scan, decorator.expression);
      if (!ref) continue;
      result.routes.push({
        file: scan.entry.path,
        route: { key: ref.key, route: decorator.route, line: decorator.line, kind: "api", ...(decorator.methods ? { methods: decorator.methods } : {}) },
      });
    }
    for (const mount of data.mounts) {
      const caller = routerRef(scan, mount.caller);
      const target = routerRef(scan, mount.target);
      if (!caller || !target) continue;
      result.edges.push({ from: caller.key, to: target.key, prefix: mount.prefix });
    }
  }

  for (const [file, data] of django) {
    const key = djangoKey(file);
    result.nodes.set(key, { literal: "" });
    for (const route of data.routes) result.routes.push({ file, route: { key, ...route } });
    for (const mount of data.mounts) result.edges.push({ from: key, to: djangoKey(mount.target), prefix: { literal: mount.prefix } });
  }

  const scanFor = new Map(scans.map(scan => [scan.entry.path, scan]));
  const resolvedNodes = new Map<string, string | null>();
  for (const [key, source] of result.nodes) {
    const scan = scanFor.get(key.split("\u0000")[1]);
    resolvedNodes.set(key, scan ? resolvePrefix(scan, source) : null);
  }
  const resolvedEdges: Edge[] = [];
  for (const edge of result.edges) {
    const scan = scanFor.get(edge.from.split("\u0000")[1]);
    const prefix = scan ? resolvePrefix(scan, edge.prefix) : null;
    if (prefix !== null) resolvedEdges.push({ from: edge.from, to: edge.to, prefix });
  }

  const prefixes = effectivePrefixes(resolvedNodes, resolvedEdges);
  const routes: FrameworkRoute[] = [];
  const seen = new Set<string>();
  for (const item of result.routes) {
    const framework = item.route.key.startsWith(FASTAPI + "\u0000") ? "FastAPI" : "Django";
    for (const prefix of prefixes.get(item.route.key) ?? []) {
      const route = joinRoute([prefix, item.route.route]);
      const methods = item.route.methods;
      const key = [framework, item.file, route, item.route.kind, (methods ?? []).join(",")].join("\u0000");
      if (seen.has(key)) continue;
      seen.add(key);
      routes.push({
        framework,
        route,
        file: item.file,
        line: item.route.line,
        ...(methods ? { methods } : {}),
        kind: item.route.kind,
      });
    }
  }

  routes.sort((left, right) =>
    left.file.localeCompare(right.file) ||
    (left.line ?? 0) - (right.line ?? 0) ||
    left.route.localeCompare(right.route));
  return routes;
}
