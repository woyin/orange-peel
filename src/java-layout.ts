import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { FileEntry, FrameworkRoute } from "./types.ts";

const posix = path.posix;

/* ------------------------------------------------------------------ */
/* Java lexing                                                        */
/* ------------------------------------------------------------------ */

/**
 * Blanks Java comments while keeping every character position.
 * "literals" marks every character inside a string, text block, or char literal.
 */
function maskJava(source: string): { text: string; literals: Uint8Array } {
  const chars = source.split("");
  const literals = new Uint8Array(source.length);
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
    }
  };
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (char === "/" && source[i + 1] === "/") {
      let stop = source.indexOf("\n", i);
      if (stop < 0) stop = source.length;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (char === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      const stop = close < 0 ? source.length : close + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (char === '"' && source.startsWith('"""', i)) {
      const close = source.indexOf('"""', i + 3);
      let stop = close < 0 ? source.length : close + 3;
      while (source[stop] === '"') stop++;
      literals.fill(1, i, stop);
      i = stop;
      continue;
    }
    if (char === '"' || char === "'") {
      const start = i;
      i++;
      while (i < source.length && source[i] !== char && source[i] !== "\n") {
        i += source[i] === "\\" ? 2 : 1;
      }
      if (source[i] === char) i++;
      literals.fill(1, start, i);
      continue;
    }
    i++;
  }
  return { text: chars.join(""), literals };
}

function skipSpace(text: string, start: number): number {
  let i = start;
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
}

/** Returns the index of the bracket that closes the one at "open". */
function matchPair(text: string, literals: Uint8Array, open: number, left: string, right: string): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (literals[i]) continue;
    if (text[i] === left) depth++;
    else if (text[i] === right && --depth === 0) return i;
  }
  return -1;
}

/* ------------------------------------------------------------------ */
/* Source analysis                                                    */
/* ------------------------------------------------------------------ */

interface JavaHeader {
  imports: string[];
  package?: string;
}

function javaHeader(text: string, literals: Uint8Array): JavaHeader {
  const imports = new Set<string>();
  let packageName: string | undefined;
  for (const match of text.matchAll(/\bpackage[ \t\r\n]+([\w$]+(?:\.[\w$]+)*)[ \t\r\n]*;/g)) {
    if (literals[match.index]) continue;
    packageName = match[1];
    break;
  }
  for (const match of text.matchAll(/\bimport[ \t\r\n]+(?:static[ \t\r\n]+)?([\w$]+(?:\.[\w$]+)*(?:\.\*)?)[ \t\r\n]*;/g)) {
    if (literals[match.index]) continue;
    imports.add(match[1]);
  }
  return { imports: [...imports].sort(), ...(packageName === undefined ? {} : { package: packageName }) };
}

/**
 * Extracts the package declaration, import specifiers, and locally resolvable type names of one Java file.
 * Static imports keep their member path, so "import static a.b.C.make" becomes "a.b.C.make".
 * Wildcards stay as "a.b.*". Comments, strings, text blocks, and char literals are ignored.
 * localNames is a non-enumerable optional property so existing consumers keep their result shape.
 */
export function javaAnalysis(source: string): JavaHeader & { localNames?: string[] } {
  const { text, literals } = maskJava(source);
  const header = javaHeader(text, literals);
  const result: JavaHeader & { localNames?: string[] } = {
    imports: header.imports,
    ...(header.package === undefined ? {} : { package: header.package }),
  };
  let cached: string[] | undefined;
  Object.defineProperty(result, "localNames", {
    enumerable: false,
    configurable: true,
    get: () => (cached ??= javaLocalNames(source)),
  });
  return result;
}

/**
 * Type-like names a Java file could resolve through its own package without an explicit import.
 * Comments and literals are masked, explicit imports from another package shadow the name, and
 * qualified references from other packages are ignored. Own-package qualified names are kept.
 */
export function javaLocalNames(source: string): string[] {
  const { text, literals } = maskJava(source);
  const header = javaHeader(text, literals);
  const chars = text.split("");
  for (let index = 0; index < chars.length; index++) {
    if (literals[index] && chars[index] !== "\n" && chars[index] !== "\r") chars[index] = " ";
  }
  const scan = chars.join("");
  const declared = new Set<string>();
  for (const match of scan.matchAll(/\b(?:class|interface|enum|record)[ \t\r\n]+([A-Za-z_$][\w$]*)/g)) {
    declared.add(match[1]);
  }
  const conflicts = new Set<string>();
  for (const specifier of header.imports) {
    if (specifier.endsWith(".*")) continue;
    const cut = specifier.lastIndexOf(".");
    if (cut < 0) continue;
    if (specifier.slice(0, cut) !== header.package) conflicts.add(specifier.slice(cut + 1));
  }
  const names = new Set<string>();
  for (const match of scan.matchAll(/(?<![\w$.])([A-Z][\w$]*)(?![\w$])/g)) {
    const name = match[1];
    if (!declared.has(name) && !conflicts.has(name)) names.add(name);
  }
  if (header.package) {
    const prefix = header.package.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp("(?<![\\w$.])" + prefix + "\\.([A-Z][\\w$]*)", "g");
    for (const match of scan.matchAll(pattern)) {
      const name = match[1];
      if (!declared.has(name) && !conflicts.has(name)) names.add(name);
    }
  }
  return [...names].sort();
}

/* ------------------------------------------------------------------ */
/* Local import resolution                                            */
/* ------------------------------------------------------------------ */

interface JavaModule {
  /** Maven or Gradle module folder, "." for the repository root module. */
  module?: string;
  /** "main", "test", or another source set name. */
  sourceSet?: string;
}

const typeKeywords = new Set(["class", "interface", "enum", "record"]);

/** Declared type names of a Java entry: the file name plus public type names from exports. */
function javaTypeNames(entry: FileEntry): string[] {
  const names = new Set<string>();
  const base = posix.basename(entry.path).replace(/\.java$/i, "");
  if (/^[A-Za-z_$][\w$]*$/.test(base)) names.add(base);
  for (const name of entry.exports) {
    if (/^[A-Z][\w$]*$/.test(name)) names.add(name);
  }
  return [...names];
}

/**
 * Infers the module and source set from a path that ends with the package path.
 * "app/src/main/java/com/ex" with package "com.ex" yields module "app", source set "main".
 */
function javaModule(entry: FileEntry): JavaModule {
  if (entry.package === undefined) return {};
  const suffix = entry.package.replaceAll(".", "/");
  const folder = entry.folder === "." ? "" : entry.folder;
  let root: string;
  if (!suffix) root = folder;
  else if (folder === suffix) root = "";
  else if (folder.endsWith("/" + suffix)) root = folder.slice(0, folder.length - suffix.length - 1);
  else return {};
  const match = /^(?:(.+)\/)?src\/([^/]+)\/java$/.exec(root);
  if (!match) return {};
  return {
    module: match[1] ?? ".",
    sourceSet: match[2] === "main" ? "main" : match[2] === "test" ? "test" : "other",
  };
}

function sameModule(left: FileEntry, right: FileEntry): boolean {
  const one = javaModule(left);
  const other = javaModule(right);
  return one.module !== undefined && one.module === other.module;
}

/** Narrows candidates that share one module: prefer the importer's source set, then stay ambiguous. */
function narrowBySourceSet(entry: FileEntry, files: FileEntry[]): FileEntry[] {
  if (files.length <= 1) return files;
  const sourceSet = javaModule(entry).sourceSet;
  if (sourceSet === undefined) return [];
  const same = files.filter(file => javaModule(file).sourceSet === sourceSet);
  return same.length === 1 ? same : [];
}

/**
 * Chooses among files that declare the same package and type name.
 * A duplicated class in another module stays unresolved instead of producing a false edge.
 */
function selectTarget(entry: FileEntry, candidates: FileEntry[]): FileEntry[] {
  const unique = [...new Set(candidates)].filter(file => file.path !== entry.path);
  if (unique.length <= 1) return unique;
  const modules = new Set(unique.map(file => javaModule(file).module));
  if (modules.size > 1 && javaModule(entry).module !== undefined) {
    const same = unique.filter(file => sameModule(entry, file));
    return same.length ? narrowBySourceSet(entry, same) : [];
  }
  return narrowBySourceSet(entry, unique);
}

/** Longest package + type prefix of a qualified name. Static members resolve to their class file. */
function classTargets(name: string, classes: Map<string, Map<string, FileEntry[]>>): FileEntry[] {
  const segments = name.split(".").filter(Boolean);
  for (let length = segments.length - 1; length >= 1; length--) {
    const found = classes.get(segments.slice(0, length).join("."))?.get(segments[length]);
    if (found?.length) return found;
  }
  return [];
}

/**
 * Builds a resolver for fully qualified Java imports.
 * Entries need "package" set by the indexer; "exports" supplies public type names.
 * Unresolved, external, and ambiguous names return an empty list.
 */
export function javaResolver(files: FileEntry[]): (entry: FileEntry, specifier: string) => string[] {
  const classes = new Map<string, Map<string, FileEntry[]>>();
  const packages = new Map<string, FileEntry[]>();
  for (const entry of files) {
    if (entry.language !== "Java" || entry.package === undefined) continue;
    packages.set(entry.package, [...packages.get(entry.package) ?? [], entry]);
    let names = classes.get(entry.package);
    if (!names) {
      names = new Map();
      classes.set(entry.package, names);
    }
    for (const name of javaTypeNames(entry)) {
      names.set(name, [...names.get(name) ?? [], entry]);
    }
  }
  return (entry, raw) => {
    let specifier = raw.trim();
    if (specifier.startsWith("import ")) specifier = specifier.slice("import ".length).trim();
    if (specifier.startsWith("static ")) specifier = specifier.slice("static ".length).trim();
    if (specifier.endsWith(";")) specifier = specifier.slice(0, -1).trim();
    if (!specifier) return [];
    if (specifier.endsWith(".*")) {
      const owner = specifier.slice(0, -2);
      const owned = classTargets(owner, classes);
      if (owned.length) return selectTarget(entry, owned).map(file => file.path).sort();
      const members = packages.get(owner) ?? [];
      const unique = [...new Set(members)].filter(file => file.path !== entry.path);
      if (!unique.length) return [];
      const modules = new Set(unique.map(file => javaModule(file).module));
      if (modules.size > 1 && javaModule(entry).module !== undefined) {
        const same = unique.filter(file => sameModule(entry, file));
        if (!same.length) return [];
        return same.map(file => file.path).sort();
      }
      return unique.map(file => file.path).sort();
    }
    return selectTarget(entry, classTargets(specifier, classes)).map(file => file.path).sort();
  };
}

/* ------------------------------------------------------------------ */
/* Local same-package resolution                                      */
/* ------------------------------------------------------------------ */

function cachedModule(entry: FileEntry, cache: Map<FileEntry, JavaModule>): JavaModule {
  let found = cache.get(entry);
  if (!found) {
    found = javaModule(entry);
    cache.set(entry, found);
  }
  return found;
}

/** Picks one same-module target, allowing tests to fall back to production classes only. */
function localTargets(entry: FileEntry, candidates: FileEntry[], cache: Map<FileEntry, JavaModule>): FileEntry[] {
  const own = cachedModule(entry, cache);
  const unique = [...new Set(candidates)].filter(target => target.path !== entry.path &&
    cachedModule(target, cache).module === own.module);
  if (!unique.length) return [];
  if (own.sourceSet === undefined) return unique.length === 1 ? unique : [];
  const sameSet = unique.filter(target => cachedModule(target, cache).sourceSet === own.sourceSet);
  if (sameSet.length) return sameSet.length === 1 ? sameSet : [];
  if (own.sourceSet === "test") {
    const production = unique.filter(target => cachedModule(target, cache).sourceSet === "main");
    return production.length === 1 ? production : [];
  }
  return [];
}

/**
 * Resolves same-package Java references without explicit imports.
 * Entries carry localNames from javaAnalysis/javaLocalNames; the target index is built once by
 * package and type name, so work stays linear in entries and referenced names instead of O(n^2).
 * Tests resolve production classes (src/test/java -> src/main/java) in the same module; duplicated
 * or ambiguous names stay unresolved instead of producing false edges.
 */
export function javaLocalEdges(files: Record<string, FileEntry>): Map<string, string[]> {
  const entries = Object.values(files);
  const classes = new Map<string, Map<string, FileEntry[]>>();
  for (const entry of entries) {
    if (entry.language !== "Java" || entry.package === undefined) continue;
    let names = classes.get(entry.package);
    if (!names) {
      names = new Map();
      classes.set(entry.package, names);
    }
    for (const name of javaTypeNames(entry)) {
      const list = names.get(name);
      if (list) list.push(entry);
      else names.set(name, [entry]);
    }
  }
  const modules = new Map<FileEntry, JavaModule>();
  const edges = new Map<string, string[]>();
  for (const entry of entries) {
    const localNames = (entry as FileEntry & { localNames?: string[] }).localNames;
    if (!Array.isArray(localNames)) continue;
    const targets = new Set<string>();
    const names = entry.language === "Java" && entry.package !== undefined ? classes.get(entry.package) : undefined;
    if (names) {
      for (const name of localNames) {
        const candidates = names.get(name);
        if (!candidates?.length) continue;
        for (const target of localTargets(entry, candidates, modules)) targets.add(target.path);
      }
    }
    edges.set(entry.path, [...targets].sort());
  }
  return edges;
}

/* ------------------------------------------------------------------ */
/* Spring routes                                                      */
/* ------------------------------------------------------------------ */

interface Annotation {
  name: string;
  index: number;
  end: number;
  argsStart?: number;
  argsEnd?: number;
}

interface TypeDeclaration {
  name: string;
  keywordIndex: number;
  bodyStart: number;
  bodyEnd: number;
}

interface ControllerInfo {
  kind: FrameworkRoute["kind"];
  paths: string[];
  methods: string[];
}

const modifiers = new Set([
  "public", "protected", "private", "abstract", "final", "static", "sealed",
  "strictfp", "default", "transient", "volatile", "synchronized", "native",
]);

const readBatch = 24;

const httpMappings = new Map<string, string[]>([
  ["GetMapping", ["GET"]],
  ["PostMapping", ["POST"]],
  ["PutMapping", ["PUT"]],
  ["DeleteMapping", ["DELETE"]],
  ["PatchMapping", ["PATCH"]],
]);

function annotationAt(text: string, literals: Uint8Array, index: number): Annotation | undefined {
  if (text[index] !== "@") return undefined;
  const name = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/.exec(text.slice(index + 1))?.[0];
  if (!name) return undefined;
  let end = index + 1 + name.length;
  const open = skipSpace(text, end);
  if (text[open] === "(" && !literals[open]) {
    const close = matchPair(text, literals, open, "(", ")");
    if (close > 0) {
      return { name: name.slice(name.lastIndexOf(".") + 1), index, end: close + 1, argsStart: open + 1, argsEnd: close };
    }
  }
  return { name: name.slice(name.lastIndexOf(".") + 1), index, end };
}

function annotationsIn(text: string, literals: Uint8Array): Annotation[] {
  const found: Annotation[] = [];
  for (let i = 0; i < text.length;) {
    if (text[i] === "@" && !literals[i]) {
      const annotation = annotationAt(text, literals, i);
      if (annotation) {
        found.push(annotation);
        i = annotation.end;
        continue;
      }
    }
    i++;
  }
  return found;
}

/** Skips whitespace, modifiers, and further annotations; returns a type keyword index if one follows. */
function nextTypeKeyword(text: string, literals: Uint8Array, start: number): number | undefined {
  for (let i = start; i < text.length;) {
    if (/\s/.test(text[i])) {
      i++;
      continue;
    }
    if (text[i] === "@" && !literals[i]) {
      const annotation = annotationAt(text, literals, i);
      if (!annotation) return undefined;
      i = annotation.end;
      continue;
    }
    if (!literals[i] && text.startsWith("non-sealed", i)) {
      i += "non-sealed".length;
      continue;
    }
    const word = /^[A-Za-z_$][\w$]*/.exec(text.slice(i))?.[0];
    if (!word || literals[i]) return undefined;
    if (modifiers.has(word)) {
      i += word.length;
      continue;
    }
    return typeKeywords.has(word) ? i : undefined;
  }
  return undefined;
}

function findBody(text: string, literals: Uint8Array, start: number): number {
  for (let i = start; i < text.length; i++) {
    if (literals[i]) continue;
    if (text[i] === "{") return i;
    if (text[i] === "(") {
      const close = matchPair(text, literals, i, "(", ")");
      if (close < 0) return -1;
      i = close;
      continue;
    }
    if (text[i] === ";" || text[i] === "}") return -1;
  }
  return -1;
}

function typeDeclarations(text: string, literals: Uint8Array): TypeDeclaration[] {
  const declarations: TypeDeclaration[] = [];
  for (const match of text.matchAll(/(?<![\w$.@])(class|interface|enum|record)[ \t\r\n]+([A-Za-z_$][\w$]*)/g)) {
    if (literals[match.index]) continue;
    const bodyStart = findBody(text, literals, match.index + match[0].length);
    if (bodyStart < 0) continue;
    const bodyEnd = matchPair(text, literals, bodyStart, "{", "}");
    if (bodyEnd < 0) continue;
    declarations.push({ name: match[2], keywordIndex: match.index, bodyStart, bodyEnd });
  }
  return declarations;
}

function innermost(declarations: TypeDeclaration[], index: number): TypeDeclaration | undefined {
  let best: TypeDeclaration | undefined;
  for (const declaration of declarations) {
    if (index <= declaration.bodyStart || index >= declaration.bodyEnd) continue;
    if (!best || declaration.bodyStart > best.bodyStart) best = declaration;
  }
  return best;
}

function splitArguments(text: string, literals: Uint8Array, start: number, end: number): { start: number; end: number }[] {
  const parts: { start: number; end: number }[] = [];
  let depth = 0;
  let partStart = start;
  for (let i = start; i < end; i++) {
    if (literals[i]) continue;
    const char = text[i];
    if (char === "(" || char === "{" || char === "[") depth++;
    else if (char === ")" || char === "}" || char === "]") depth--;
    else if (char === "," && depth === 0) {
      parts.push({ start: partStart, end: i });
      partStart = i + 1;
    }
  }
  if (text.slice(partStart, end).trim() || parts.length) parts.push({ start: partStart, end });
  return parts;
}

/** The text of a range without string literal contents, used to detect anonymous path values. */
function stripLiterals(text: string, literals: Uint8Array, start: number, end: number): string {
  let result = "";
  for (let i = start; i < end; i++) {
    if (!literals[i]) result += text[i];
  }
  return result;
}

function stringLiterals(text: string, literals: Uint8Array, start: number, end: number): string[] {
  const values: string[] = [];
  for (let i = start; i < end; i++) {
    if (!literals[i] || text[i] !== '"' || (i > 0 && literals[i - 1])) continue;
    let stop = i;
    while (stop < end && literals[stop]) stop++;
    const raw = text.slice(i + 1, stop - 1);
    values.push(raw.replace(/\\(["'\\])/g, "$1"));
    i = stop - 1;
  }
  return values;
}

function assignedName(text: string, part: { start: number; end: number }): { name: string; value: number } | undefined {
  const match = /^\s*([A-Za-z_$][\w$]*)\s*=/.exec(text.slice(part.start, part.end));
  return match ? { name: match[1], value: part.start + match[0].length } : undefined;
}

function annotationPaths(text: string, literals: Uint8Array, annotation: Annotation): string[] {
  if (annotation.argsStart === undefined || annotation.argsEnd === undefined) return [];
  for (const part of splitArguments(text, literals, annotation.argsStart, annotation.argsEnd)) {
    const assigned = assignedName(text, part);
    if (assigned) {
      if (assigned.name !== "value" && assigned.name !== "path") continue;
      const values = stringLiterals(text, literals, assigned.value, part.end);
      if (values.length) return values;
      continue;
    }
    if (!/^[\s{},]*$/.test(stripLiterals(text, literals, part.start, part.end))) continue;
    const values = stringLiterals(text, literals, part.start, part.end);
    if (values.length) return values;
  }
  return [];
}

function annotationMethods(text: string, literals: Uint8Array, annotation: Annotation): string[] {
  if (annotation.argsStart === undefined || annotation.argsEnd === undefined) return [];
  const methods: string[] = [];
  for (const part of splitArguments(text, literals, annotation.argsStart, annotation.argsEnd)) {
    const assigned = assignedName(text, part);
    if (assigned && assigned.name !== "method") continue;
    const body = text.slice(assigned ? assigned.value : part.start, part.end);
    for (const match of body.matchAll(/RequestMethod\s*\.\s*([A-Z]+)/g)) methods.push(match[1]);
  }
  return [...new Set(methods)];
}

function joinPath(prefix: string, route: string): string {
  const joined = [prefix, route].map(part => part.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");
  return "/" + joined;
}

function buildSpringRoutes(text: string, literals: Uint8Array, declarations: TypeDeclaration[], members: Map<TypeDeclaration, Annotation[]>,
  routeAnnotations: Annotation[], controllerOf: (declaration: TypeDeclaration) => ControllerInfo | undefined,
  file: string, lineAt: (index: number) => number): FrameworkRoute[] {
  const routes: FrameworkRoute[] = [];
  for (const annotation of routeAnnotations) {
    const declaration = innermost(declarations, annotation.index);
    if (!declaration) continue;
    const controller = controllerOf(declaration);
    if (!controller) continue;
    const paths = annotationPaths(text, literals, annotation);
    const verbs = annotation.name === "RequestMapping" ? annotationMethods(text, literals, annotation) :
      httpMappings.get(annotation.name) ?? [];
    const methods = verbs.length ? verbs : controller.methods.length ? controller.methods : undefined;
    const line = lineAt(annotation.index);
    for (const prefix of controller.paths.length ? controller.paths : [""]) {
      for (const route of paths.length ? paths : [""]) {
        routes.push({
          framework: "Spring",
          route: joinPath(prefix, route),
          file,
          line,
          ...(methods === undefined ? {} : { methods: [...methods] }),
          kind: controller.kind,
        });
      }
    }
  }
  const seen = new Set<string>();
  return routes.filter(item => {
    const key = [item.file, item.line ?? 0, item.route, item.kind, item.methods?.join(",") ?? ""].join("\u0000");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function collectJavaAnnotations(text: string, literals: Uint8Array, declarations: TypeDeclaration[]) {
  const byKeyword = new Map(declarations.map(item => [item.keywordIndex, item]));
  const members = new Map<TypeDeclaration, Annotation[]>();
  const routeAnnotations: Annotation[] = [];
  for (const annotation of annotationsIn(text, literals)) {
    if (annotation.name === "interface") continue;
    const keyword = nextTypeKeyword(text, literals, annotation.end);
    const declaration = keyword === undefined ? undefined : byKeyword.get(keyword);
    if (declaration) {
      members.set(declaration, [...members.get(declaration) ?? [], annotation]);
    } else if (annotation.name === "RequestMapping" || httpMappings.has(annotation.name)) {
      routeAnnotations.push(annotation);
    }
  }
  return { members, routeAnnotations };
}

function routesInSource(source: string, file: string): FrameworkRoute[] {
  const { text, literals } = maskJava(source);
  const lineStarts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const lineAt = (index: number): number => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >>> 1;
      if (lineStarts[mid] <= index) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
  const declarations = typeDeclarations(text, literals);
  const { members, routeAnnotations } = collectJavaAnnotations(text, literals, declarations);
  const controllers = new Map<TypeDeclaration, ControllerInfo | null>();
  const controllerOf = (declaration: TypeDeclaration): ControllerInfo | undefined => {
    if (controllers.has(declaration)) return controllers.get(declaration) ?? undefined;
    const annotations = members.get(declaration) ?? [];
    const names = new Set(annotations.map(annotation => annotation.name));
    const kind: FrameworkRoute["kind"] | undefined = names.has("RestController") ? "api" :
      names.has("Controller") ? (names.has("ResponseBody") ? "api" : "page") : undefined;
    let info: ControllerInfo | undefined;
    if (kind) {
      const mapping = annotations.find(annotation => annotation.name === "RequestMapping");
      info = {
        kind,
        paths: mapping ? annotationPaths(text, literals, mapping) : [],
        methods: mapping ? annotationMethods(text, literals, mapping) : [],
      };
    }
    controllers.set(declaration, info ?? null);
    return info;
  };
  return buildSpringRoutes(text, literals, declarations, members, routeAnnotations, controllerOf, file, lineAt);
}

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Reads one entry only when its file and every ancestor are real inside the canonical root. */
async function readSource(base: string, entry: FileEntry, directories: Map<string, Promise<boolean>>):
  Promise<{ file: string; source: string } | undefined> {
  if (posix.isAbsolute(entry.path)) return undefined;
  const absolute = path.join(base, entry.path);
  if (absolute !== base && !absolute.startsWith(base + path.sep)) return undefined;
  if (!(await directoryInside(base, path.dirname(absolute), directories))) return undefined;
  try {
    // lstat, not stat: a replacement symlink is not an indexed regular file.
    if (!(await lstat(absolute)).isFile()) return undefined;
    return { file: entry.path, source: await readFile(absolute, "utf8") };
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

/** True when every component from the canonical root down to "folder" is a real directory. */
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

/**
 * Finds Spring route mappings in Java sources under "root".
 * Only files that import org.springframework are read; a class must carry @RestController or
 * @Controller for its method mappings to be reported. Class-level @RequestMapping prefixes,
 * static HTTP annotations, and @RequestMapping method attributes are supported.
 * Reads stay inside the indexed boundary: the root is canonicalized once, every ancestor must
 * be a real directory, and the file itself must be a regular file (lstat, so symlinks are skipped).
 */
export async function springRoutes(root: string, files: FileEntry[]): Promise<FrameworkRoute[]> {
  const base = await realpath(path.resolve(root));
  const directories = new Map<string, Promise<boolean>>();
  const candidates = files.filter(file => file.language === "Java" &&
    file.imports.some(name => name === "org.springframework" || name.startsWith("org.springframework.")));
  const routes: FrameworkRoute[] = [];
  for (let offset = 0; offset < candidates.length; offset += readBatch) {
    const batch = await Promise.all(candidates.slice(offset, offset + readBatch)
      .map(file => readSource(base, file, directories)));
    for (const scan of batch) if (scan) routes.push(...routesInSource(scan.source, scan.file));
  }
  return routes.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || a.route.localeCompare(b.route));
}
