import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { FileEntry, FrameworkRoute } from "./types.ts";

/**
 * Static route discovery for NestJS controllers.
 *
 * Only source text is inspected: nothing is imported or executed. A route needs a
 * class-level @Controller decorator and a method-level HTTP decorator. Controller
 * paths and method paths are read from string literals, string arrays, and a
 * `{ path: ... }` object. Simple module-level string constants and `+` concatenation
 * are resolved; anything dynamic is skipped instead of guessed.
 *
 * Reads stay inside the indexed boundary: the root is canonicalized once, every
 * ancestor must be a real directory, and the file itself must be a regular file
 * (lstat, so a replacement symlink is not followed).
 */

const posix = path.posix;
const READ_BATCH = 24;
const NEST_FILE = /\.(?:[cm]?[jt]s)$/i;

interface Decorator {
  name: string;
  index: number;
  end: number;
  argsStart?: number;
  argsEnd?: number;
}

interface ClassRange {
  index: number;
  bodyStart: number;
  bodyEnd: number;
}

interface SourceScan {
  file: string;
  source: string;
  code: string;
  lineStarts: number[];
}

const httpMethods = new Map<string, string[]>([
  ["Get", ["GET"]],
  ["Post", ["POST"]],
  ["Put", ["PUT"]],
  ["Delete", ["DELETE"]],
  ["Patch", ["PATCH"]],
  ["Options", ["OPTIONS"]],
  ["Head", ["HEAD"]],
  // Server-sent events are served over GET.
  ["Sse", ["GET"]],
]);

/* ------------------------------------------------------------------ */
/* Source masking                                                     */
/* ------------------------------------------------------------------ */

/** True when a slash at this position can start a regular expression literal. */
function regexAllowed(previous: string): boolean {
  return previous === "" || "=(:,[!&|?{};>+-*%~^".includes(previous);
}

/**
 * Blanks comments, string bodies, template literals, and regex literals while
 * keeping every offset and newline. Braces and parentheses inside those regions
 * therefore never affect structural matching.
 */
function maskTypeScript(source: string): string {
  const chars = source.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
    }
  };
  let previous = "";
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
    if (char === '"' || char === "'" || char === "`") {
      const start = i;
      i++;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === char) {
          i++;
          break;
        }
        i++;
      }
      blank(start, i);
      previous = char;
      continue;
    }
    if (char === "/" && regexAllowed(previous)) {
      const start = i;
      let inClass = false;
      i++;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === "[") inClass = true;
        else if (source[i] === "]") inClass = false;
        else if (source[i] === "/" && !inClass) {
          i++;
          break;
        } else if (source[i] === "\n") {
          break;
        }
        i++;
      }
      blank(start, i);
      previous = "/";
      continue;
    }
    if (!/\s/.test(char)) previous = char;
    i++;
  }
  return chars.join("");
}

/* ------------------------------------------------------------------ */
/* Structural scanning                                                */
/* ------------------------------------------------------------------ */

function skipSpace(text: string, start: number): number {
  let i = start;
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
}

/** Returns the index of the bracket closing the one at "open", or -1. */
function matchPair(text: string, open: number, left: string, right: string): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === left) depth++;
    else if (text[i] === right && --depth === 0) return i;
  }
  return -1;
}

function decoratorsIn(code: string): Decorator[] {
  const decorators: Decorator[] = [];
  const pattern = /@\s*([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)/g;
  for (const match of code.matchAll(pattern)) {
    const index = match.index;
    const name = match[1].split(".").map(part => part.trim()).pop()!;
    let end = index + match[0].length;
    const open = skipSpace(code, end);
    if (code[open] === "(") {
      const close = matchPair(code, open, "(", ")");
      if (close > 0) {
        decorators.push({ name, index, end: close + 1, argsStart: open + 1, argsEnd: close });
        pattern.lastIndex = close + 1;
        continue;
      }
    }
    decorators.push({ name, index, end });
    pattern.lastIndex = end;
  }
  return decorators;
}

function classesIn(code: string): ClassRange[] {
  const classes: ClassRange[] = [];
  const pattern = /\bclass\s+[A-Za-z_$][\w$]*/g;
  for (const match of code.matchAll(pattern)) {
    const bodyStart = code.indexOf("{", match.index + match[0].length);
    if (bodyStart < 0) continue;
    const bodyEnd = matchPair(code, bodyStart, "{", "}");
    if (bodyEnd > bodyStart) classes.push({ index: match.index, bodyStart, bodyEnd });
  }
  return classes;
}

/**
 * Finds the @Controller decorator attached to a class. Decorators are walked
 * backwards so intervening class decorators and export/abstract/default
 * modifiers are allowed.
 */
function controllerDecorator(code: string, declaration: ClassRange, decorators: Decorator[]): Decorator | undefined {
  let boundary = declaration.index;
  for (let i = decorators.length - 1; i >= 0; i--) {
    const decorator = decorators[i];
    if (decorator.end > boundary) continue;
    const between = code.slice(decorator.end, boundary)
      .replace(/\b(?:export|default|abstract|declare)\b/g, "")
      .trim();
    if (between !== "") break;
    if (decorator.name === "Controller") return decorator;
    boundary = decorator.index;
  }
  return undefined;
}

function depthBetween(code: string, from: number, to: number): number {
  let depth = 0;
  for (let i = from; i < to; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}") depth--;
  }
  return depth;
}

function lineStarts(source: string): number[] {
  const starts = [0];
  for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

function lineAt(starts: number[], index: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if (starts[mid] <= index) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

/* ------------------------------------------------------------------ */
/* Static path expressions                                            */
/* ------------------------------------------------------------------ */

function splitTopLevel(text: string, delimiter: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote !== undefined) {
      if (char === "\\") i++;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") depth--;
    else if (char === delimiter && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function unwrapParens(text: string): string {
  let value = text.trim();
  while (value.startsWith("(")) {
    const close = matchPair(value, 0, "(", ")");
    if (close !== value.length - 1) break;
    value = value.slice(1, -1).trim();
  }
  return value;
}

/** Reads a complete quoted literal, returning undefined for templates with expressions. */
function stringLiteral(text: string): string | undefined {
  const quote = text[0];
  if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
  let i = 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === quote) break;
    i++;
  }
  if (i >= text.length || text.slice(i + 1).trim() !== "") return undefined;
  const body = text.slice(1, i);
  if (quote === "`" && body.includes("${")) return undefined;
  return body.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_all, escape: string) => {
    if (escape[0] === "u" || escape[0] === "x") {
      const hex = escape.replace(/^u\{?|\}$/g, "");
      const value = Number.parseInt(hex, 16);
      return Number.isNaN(value) ? "" : String.fromCodePoint(value);
    }
    return ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" } as Record<string, string>)[escape] ?? escape;
  });
}

/** Resolves a purely static string expression, or undefined when it stays dynamic. */
function staticString(expression: string, lookup: (name: string) => string | undefined): string | undefined {
  const value = unwrapParens(expression);
  if (value === "") return undefined;
  const literal = stringLiteral(value);
  if (literal !== undefined) return literal;
  const parts = splitTopLevel(value, "+");
  if (parts.length > 1) {
    const values = parts.map(part => staticString(part, lookup));
    return values.every(part => part !== undefined) ? values.join("") : undefined;
  }
  if (/^[A-Za-z_$][\w$]*$/.test(value)) return lookup(value);
  return undefined;
}

/** Resolves `path` in a static object literal; an object without `path` means no prefix. */
function objectPath(expression: string, lookup: (name: string) => string | undefined): string[] | undefined {
  const close = matchPair(expression, 0, "{", "}");
  if (close !== expression.length - 1) return undefined;
  for (const property of splitTopLevel(expression.slice(1, -1), ",")) {
    const parts = splitTopLevel(property, ":");
    if (parts.length < 2) continue;
    const key = parts[0].trim().replace(/^["'`]|["'`]$/g, "");
    if (key !== "path") continue;
    return staticPathList(parts.slice(1).join(":"), lookup);
  }
  return [""];
}

/** Resolves a decorator path argument to zero or more static paths. */
function staticPathList(expression: string, lookup: (name: string) => string | undefined): string[] | undefined {
  const value = unwrapParens(expression);
  if (value === "") return [""];
  if (value.startsWith("[")) {
    const close = matchPair(value, 0, "[", "]");
    if (close !== value.length - 1) return undefined;
    const inner = value.slice(1, -1).trim();
    if (inner === "") return [];
    const paths: string[] = [];
    for (const item of splitTopLevel(inner, ",")) {
      const path = staticString(item, lookup);
      if (path === undefined) return undefined;
      paths.push(path);
    }
    return paths;
  }
  if (value.startsWith("{")) return objectPath(value, lookup);
  const path = staticString(value, lookup);
  return path === undefined ? undefined : [path];
}

/** The first top-level argument of a decorator call. */
function firstArgument(raw: string): string {
  return splitTopLevel(raw, ",")[0]?.trim() ?? "";
}

/**
 * Collects module-level `const` string initializers and resolves them lazily so
 * declarations may refer to constants defined later in the file.
 */
function constantResolver(source: string, code: string): (name: string) => string | undefined {
  const initializers = new Map<string, string>();
  const pattern = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g;
  for (const match of code.matchAll(pattern)) {
    const start = match.index + match[0].length;
    let depth = 0;
    let end = start;
    for (; end < code.length; end++) {
      const char = code[end];
      if (char === "(" || char === "[" || char === "{") depth++;
      else if (char === ")" || char === "]" || char === "}") depth--;
      else if (depth === 0 && (char === ";" || char === "\n")) break;
    }
    initializers.set(match[1], source.slice(start, end).trim());
  }

  const resolved = new Map<string, string | null>();
  const resolving = new Set<string>();
  const resolve = (name: string): string | undefined => {
    if (resolved.has(name)) return resolved.get(name) ?? undefined;
    const expression = initializers.get(name);
    if (expression === undefined || resolving.has(name)) return undefined;
    resolving.add(name);
    const value = staticString(expression, resolve);
    resolving.delete(name);
    resolved.set(name, value ?? null);
    return value;
  };
  return resolve;
}

/* ------------------------------------------------------------------ */
/* Route extraction                                                   */
/* ------------------------------------------------------------------ */

function joinPath(prefix: string, route: string): string {
  const joined = [prefix, route]
    .map(part => part.trim().replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)
    .join("/");
  return "/" + joined;
}

function routesInSource(scan: SourceScan): FrameworkRoute[] {
  const { source, code, file } = scan;
  const decorators = decoratorsIn(code);
  const classes = classesIn(code);
  const lookup = constantResolver(source, code);
  const routes: FrameworkRoute[] = [];

  for (const declaration of classes) {
    const controller = controllerDecorator(code, declaration, decorators);
    if (!controller) continue;
    const prefixArgument = controller.argsStart === undefined ? "" :
      firstArgument(source.slice(controller.argsStart, controller.argsEnd));
    const prefixes = staticPathList(prefixArgument, lookup);
    if (prefixes === undefined || prefixes.length === 0) continue;

    for (const decorator of decorators) {
      if (decorator.index <= declaration.bodyStart || decorator.end > declaration.bodyEnd) continue;
      const methods = httpMethods.get(decorator.name);
      if (methods === undefined && decorator.name !== "All") continue;
      // A route decorator belongs on the class body, not inside a method body.
      if (depthBetween(code, declaration.bodyStart, decorator.index) !== 1) continue;

      const pathArgument = decorator.argsStart === undefined ? "" :
        firstArgument(source.slice(decorator.argsStart, decorator.argsEnd));
      const paths = staticPathList(pathArgument, lookup);
      if (paths === undefined || paths.length === 0) continue;

      const line = lineAt(scan.lineStarts, decorator.index);
      for (const prefix of prefixes) {
        for (const route of paths) {
          routes.push({
            framework: "NestJS",
            route: joinPath(prefix, route),
            file,
            line,
            ...(methods === undefined ? {} : { methods: [...methods] }),
            kind: "api",
          });
        }
      }
    }
  }

  const seen = new Set<string>();
  return routes.filter(route => {
    const key = [route.file, route.line ?? 0, route.route, route.kind, route.methods?.join(",") ?? ""].join("\u0000");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/* ------------------------------------------------------------------ */
/* Bounded file reads                                                 */
/* ------------------------------------------------------------------ */

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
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

/** Reads one entry only when its file and every ancestor are real inside the canonical root. */
async function readSource(base: string, entry: FileEntry, directories: Map<string, Promise<boolean>>):
  Promise<SourceScan | undefined> {
  if (posix.isAbsolute(entry.path)) return undefined;
  const absolute = path.join(base, entry.path);
  if (absolute !== base && !absolute.startsWith(base + path.sep)) return undefined;
  if (!(await directoryInside(base, path.dirname(absolute), directories))) return undefined;
  try {
    // lstat, not stat: a replacement symlink is not an indexed regular file.
    if (!(await lstat(absolute)).isFile()) return undefined;
    const source = await readFile(absolute, "utf8");
    const code = maskTypeScript(source);
    return { file: entry.path, source, code, lineStarts: lineStarts(source) };
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

/**
 * Finds NestJS route mappings in TypeScript and JavaScript sources under "root".
 * Only @Controller classes contribute routes, and only method decorators directly
 * on the controller class body are considered.
 */
export async function nestRoutes(root: string, files: FileEntry[]): Promise<FrameworkRoute[]> {
  const base = await realpath(path.resolve(root));
  const directories = new Map<string, Promise<boolean>>();
  const candidates = files.filter(file => NEST_FILE.test(file.path));
  const routes: FrameworkRoute[] = [];
  for (let offset = 0; offset < candidates.length; offset += READ_BATCH) {
    const batch = await Promise.all(candidates.slice(offset, offset + READ_BATCH)
      .map(file => readSource(base, file, directories)));
    for (const scan of batch) if (scan) routes.push(...routesInSource(scan));
  }
  return routes.sort((a, b) =>
    a.file.localeCompare(b.file) ||
    (a.line ?? 0) - (b.line ?? 0) ||
    a.route.localeCompare(b.route));
}
