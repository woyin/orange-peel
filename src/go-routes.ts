import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { FileEntry, FrameworkRoute } from "./types.ts";

/**
 * Static route discovery for Go's net/http ServeMux (including the Go 1.22
 * method-and-path patterns).
 *
 * Only `Handle` and `HandleFunc` calls on variables that are visibly a
 * `*http.ServeMux` are collected. Pattern arguments are evaluated as string
 * literals, concatenations, and file-local constants; unresolved expressions
 * are skipped rather than guessed. No Go tooling is invoked and no source is
 * executed.
 *
 * Reads stay inside the indexed boundary. The root is canonicalized once, each
 * path component must be a real directory, and the file itself must be a
 * regular file (lstat, so a symlink is never followed).
 */

const READ_BATCH = 24;
const METHOD_CONSTANTS: Record<string, string> = {
  "http.MethodConnect": "CONNECT",
  "http.MethodDelete": "DELETE",
  "http.MethodGet": "GET",
  "http.MethodHead": "HEAD",
  "http.MethodOptions": "OPTIONS",
  "http.MethodPatch": "PATCH",
  "http.MethodPost": "POST",
  "http.MethodPut": "PUT",
  "http.MethodTrace": "TRACE",
};

interface SourceScan {
  entry: FileEntry;
  file: string;
  text: string;
  code: string;
  lineStarts: number[];
  constants: Map<string, Constant[]>;
  muxes: Set<string>;
}

interface Constant {
  name: string;
  expression: string;
  index: number;
}

interface Args {
  raw: string;
  start: number;
  end: number;
}

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Replace Go comments and string/rune bodies with spaces, keeping offsets. */
function maskGo(source: string): string {
  const chars = source.split("");
  let i = 0;
  while (i < source.length) {
    if (source.startsWith("//", i)) {
      let stop = source.indexOf("\n", i);
      if (stop < 0) stop = source.length;
      for (; i < stop; i++) chars[i] = " ";
      continue;
    }
    if (source.startsWith("/*", i)) {
      const close = source.indexOf("*/", i + 2);
      const stop = close < 0 ? source.length : close + 2;
      for (; i < stop; i++) if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
      continue;
    }
    const quote = source[i];
    if (quote === '"' || quote === "`" || quote === "'") {
      let stop = i + 1;
      while (stop < source.length) {
        if (quote === "`") {
          if (source[stop] === "`") {
            stop++;
            break;
          }
          stop++;
          continue;
        }
        if (source[stop] === "\\") {
          stop += 2;
          continue;
        }
        if (source[stop] === quote) {
          stop++;
          break;
        }
        if (source[stop] === "\n" || source[stop] === "\r") break;
        stop++;
      }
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

/** End of an expression, allowing multiline literals but stopping at a statement boundary. */
function expressionEnd(code: string, start: number): number {
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    const char = code[i];
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") {
      if (depth === 0) return i;
      depth--;
    } else if (depth === 0 && (char === "\n" || char === ";")) {
      return i;
    }
  }
  return code.length;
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
      args.push({ raw: text.slice(itemStart, i), start: itemStart, end: i });
      itemStart = i + 1;
    }
  }
  if (itemStart < end) args.push({ raw: text.slice(itemStart, end), start: itemStart, end });
  return args.filter(arg => arg.raw.trim() !== "");
}

function addConstant(constants: Map<string, Constant[]>, name: string, expression: string, index: number): void {
  if (name === "_") return;
  const list = constants.get(name) ?? [];
  list.push({ name, expression, index });
  constants.set(name, list);
}

/** File-local `const`, `var`, and `:=` declarations that can feed a route pattern. */
function collectConstants(code: string, text: string): Map<string, Constant[]> {
  const constants = new Map<string, Constant[]>();
  const declaration = /\b(?:const|var)\s+([A-Za-z_]\w*)\s*([^=\n;]*?)=/g;
  for (const match of code.matchAll(declaration)) {
    const start = match.index + match[0].length;
    addConstant(constants, match[1], text.slice(start, expressionEnd(code, start)), match.index);
  }
  const short = /\b([A-Za-z_]\w*)\s*:=/g;
  for (const match of code.matchAll(short)) {
    const start = match.index + match[0].length;
    addConstant(constants, match[1], text.slice(start, expressionEnd(code, start)), match.index);
  }
  const group = /\b(?:const|var)\s*\(/g;
  for (const match of code.matchAll(group)) {
    const open = match.index + match[0].length - 1;
    const close = matchClose(code, open);
    if (close < 0) continue;
    let itemStart = open + 1;
    let depth = 0;
    for (let i = open + 1; i <= close; i++) {
      if (i === close) {
        const segment = code.slice(itemStart, i);
        const entry = segment.match(/^[ \t]*([A-Za-z_]\w*)\s*([^=\n;]*?)=/);
        if (entry) {
          const start = itemStart + entry[0].length;
          addConstant(constants, entry[1], text.slice(start, expressionEnd(code, start)), itemStart + entry.index!);
        }
        break;
      }
      const char = code[i];
      if (char === "(" || char === "[" || char === "{") depth++;
      else if (char === ")" || char === "]" || char === "}") depth--;
      if ((char === "\n" || char === ";") && depth === 0) {
        const segment = code.slice(itemStart, i);
        const entry = segment.match(/^[ \t]*([A-Za-z_]\w*)\s*([^=\n;]*?)=/);
        if (entry) {
          const start = itemStart + entry[0].length;
          addConstant(constants, entry[1], text.slice(start, expressionEnd(code, start)), itemStart + entry.index!);
        }
        itemStart = i + 1;
      }
    }
  }
  return constants;
}

function collectMuxes(code: string): Set<string> {
  const muxes = new Set<string>();
  for (const match of code.matchAll(/\b([A-Za-z_]\w*)\s+\*?(?:http\.)?ServeMux\b/g)) muxes.add(match[1]);
  for (const match of code.matchAll(/\b([A-Za-z_]\w*)\s*:=\s*(?:http\.NewServeMux\s*\(|new\(http\.ServeMux\))/g)) muxes.add(match[1]);
  return muxes;
}

function readStringLiteral(expression: string): string | undefined {
  const text = expression.trim();
  if (!text) return undefined;
  const quote = text[0];
  if (quote === "`") {
    const close = text.indexOf("`", 1);
    if (close < 0 || text.slice(close + 1).trim().replace(/^;/, "").trim() !== "") return undefined;
    return text.slice(1, close);
  }
  if (quote !== '"' && quote !== "'") return undefined;
  let value = "";
  let i = 1;
  for (; i < text.length; i++) {
    const char = text[i];
    if (char === "\\") {
      const next = text[++i];
      if (next === undefined) return undefined;
      if (next === "n") value += "\n";
      else if (next === "r") value += "\r";
      else if (next === "t") value += "\t";
      else if (next === "x") {
        const hex = text.slice(i + 1, i + 3);
        value += String.fromCharCode(parseInt(hex, 16));
        i += 2;
      } else if (next === "u") {
        const hex = text.slice(i + 1, i + 5);
        value += String.fromCharCode(parseInt(hex, 16));
        i += 4;
      } else if (next === "U") {
        const hex = text.slice(i + 1, i + 9);
        value += String.fromCodePoint(parseInt(hex, 16));
        i += 8;
      } else value += next;
      continue;
    }
    if (char === quote) {
      const rest = text.slice(i + 1).trim().replace(/^;/, "").trim();
      return rest === "" ? value : undefined;
    }
    value += char;
  }
  return undefined;
}

function splitPlus(expression: string): string[] | undefined {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < expression.length; i++) {
    const char = expression[i];
    if (char === '"' || char === "`" || char === "'") {
      const rest = readFrom(expression, i);
      if (rest === undefined) return undefined;
      i = rest - 1;
      continue;
    }
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") depth--;
    else if (char === "+" && depth === 0) {
      parts.push(expression.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(expression.slice(start));
  return parts;
}

/** Index after a quoted literal, or undefined when it is not closed. */
function readFrom(text: string, index: number): number | undefined {
  const quote = text[index];
  let i = index + 1;
  while (i < text.length) {
    if (quote === "`") {
      if (text[i] === "`") return i + 1;
      i++;
      continue;
    }
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    if (text[i] === "\n" || text[i] === "\r") return undefined;
    i++;
  }
  return undefined;
}

function enclosingParens(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return undefined;
  let depth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "(") depth++;
    else if (trimmed[i] === ")") {
      depth--;
      if (depth === 0 && i !== trimmed.length - 1) return undefined;
    }
  }
  return depth === 0 ? trimmed.slice(1, -1) : undefined;
}

/** Remove Go comments from a small expression while preserving quoted text. */
function stripExpressionComments(expression: string): string {
  let output = "";
  for (let i = 0; i < expression.length;) {
    const char = expression[i];
    if (char === '"' || char === "`" || char === "'") {
      const end = readFrom(expression, i);
      if (end === undefined) return output + expression.slice(i);
      output += expression.slice(i, end);
      i = end;
      continue;
    }
    if (expression.startsWith("//", i)) {
      const newline = expression.indexOf("\n", i);
      if (newline < 0) break;
      output += "\n";
      i = newline + 1;
      continue;
    }
    if (expression.startsWith("/*", i)) {
      const close = expression.indexOf("*/", i + 2);
      i = close < 0 ? expression.length : close + 2;
      continue;
    }
    output += char;
    i++;
  }
  return output;
}

function constantValue(scan: SourceScan, name: string, index: number, stack: Set<string>): string | undefined {
  const candidates = scan.constants.get(name);
  if (!candidates?.length) return undefined;
  const preceding = candidates.filter(candidate => candidate.index < index);
  const candidate = preceding.length ? preceding[preceding.length - 1] : candidates[0];
  const key = candidate.name + "\u0000" + candidate.index;
  if (stack.has(key)) return undefined;
  stack.add(key);
  const value = evaluateString(scan, candidate.expression, candidate.index, stack);
  stack.delete(key);
  return value;
}

function evaluateString(scan: SourceScan, expression: string, index: number, stack = new Set<string>()): string | undefined {
  const text = stripExpressionComments(expression).trim().replace(/^;+/, "").trim();
  if (!text) return undefined;
  const wrapped = enclosingParens(text);
  if (wrapped !== undefined) return evaluateString(scan, wrapped, index, stack);
  const literal = readStringLiteral(text);
  if (literal !== undefined) return literal;
  const parts = splitPlus(text);
  if (parts && parts.length > 1) {
    let value = "";
    for (const part of parts) {
      const piece = evaluateString(scan, part, index, stack);
      if (piece === undefined) return undefined;
      value += piece;
    }
    return value;
  }
  if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(text)) {
    if (METHOD_CONSTANTS[text]) return METHOD_CONSTANTS[text];
    return constantValue(scan, text, index, stack);
  }
  return undefined;
}

interface ParsedPattern {
  route: string;
  methods?: string[];
}

/** Split a Go 1.22 mux pattern into method and path and normalize its anchors. */
function parsePattern(value: string): ParsedPattern | undefined {
  let pattern = value.trim();
  if (!pattern) return undefined;
  let methods: string[] | undefined;
  const space = pattern.search(/\s/);
  if (space > 0) {
    const token = pattern.slice(0, space);
    const rest = pattern.slice(space).trim();
    if (/^[A-Z][A-Z0-9-]*$/.test(token) && rest.startsWith("/")) {
      methods = [token];
      pattern = rest;
    }
  }
  if (!pattern.startsWith("/")) {
    // A host-qualified pattern such as "example.com/health".
    const slash = pattern.indexOf("/");
    if (slash < 0) return undefined;
    pattern = pattern.slice(slash);
  }
  if (!pattern.startsWith("/")) return undefined;
  // The URL matcher distinguishes an exact trailing slash from child paths.
  if (pattern.includes("{$}") && !pattern.endsWith("/{$}")) return undefined;
  if (!pattern.startsWith("/")) pattern = "/" + pattern;
  return { route: pattern, ...(methods ? { methods } : {}) };
}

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

async function readSource(base: string, entry: FileEntry, directories: Map<string, Promise<boolean>>): Promise<SourceScan | undefined> {
  if (path.isAbsolute(entry.path) || entry.path.includes("\u0000")) return undefined;
  const absolute = path.resolve(base, entry.path);
  if (absolute !== base && !absolute.startsWith(base + path.sep)) return undefined;
  if (!(await directoryInside(base, path.dirname(absolute), directories))) return undefined;
  try {
    // lstat, not stat: a replacement symlink is not an indexed regular file.
    const info = await lstat(absolute);
    if (!info.isFile()) return undefined;
    const text = await readFile(absolute, "utf8");
    const code = maskGo(text);
    return {
      entry,
      file: path.relative(base, absolute).split(path.sep).join("/"),
      text,
      code,
      lineStarts: measureLines(text),
      constants: collectConstants(code, text),
      muxes: collectMuxes(code),
    };
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

async function readSources(root: string, files: FileEntry[]): Promise<SourceScan[]> {
  const base = await realpath(path.resolve(root));
  const directories = new Map<string, Promise<boolean>>();
  const candidates = files.filter(file =>
    (file.language === "Go" || file.path.endsWith(".go")) && !file.path.endsWith("_test.go"));
  const scans: SourceScan[] = [];
  for (let index = 0; index < candidates.length; index += READ_BATCH) {
    const batch = candidates.slice(index, index + READ_BATCH);
    const read = await Promise.all(batch.map(entry => readSource(base, entry, directories)));
    for (const scan of read) if (scan) scans.push(scan);
  }
  return scans;
}

function scanRoutes(scan: SourceScan): FrameworkRoute[] {
  const routes: FrameworkRoute[] = [];
  const calls = /(?:([A-Za-z_]\w*)\s*\.\s*)?\b(HandleFunc|Handle)\s*\(/g;
  for (const match of scan.code.matchAll(calls)) {
    const receiver = match[1];
    // A package-level http.Handle/HandleFunc uses DefaultServeMux. Otherwise the
    // receiver must be a locally visible *http.ServeMux, not an arbitrary object.
    if (!receiver || (receiver !== "http" && !scan.muxes.has(receiver))) continue;
    const open = match.index + match[0].length - 1;
    const close = matchClose(scan.code, open);
    if (close < 0) continue;
    const args = parseArgs(scan.code, scan.text, open + 1, close);
    if (!args.length) continue;
    const value = evaluateString(scan, args[0].raw, args[0].start);
    if (value === undefined) continue;
    const parsed = parsePattern(value);
    if (!parsed) continue;
    routes.push({
      framework: "Go",
      route: parsed.route,
      file: scan.file,
      line: lineAt(scan.lineStarts, match.index),
      ...(parsed.methods ? { methods: parsed.methods } : {}),
      kind: "api",
    });
  }
  return routes;
}

/** Finds static net/http ServeMux route registrations in Go sources under "root". */
export async function goRoutes(root: string, files: FileEntry[]): Promise<FrameworkRoute[]> {
  const scans = await readSources(root, files);
  const seen = new Set<string>();
  const routes: FrameworkRoute[] = [];
  for (const scan of scans) {
    for (const route of scanRoutes(scan)) {
      const key = [route.framework, route.route, route.file, route.line ?? 0, route.methods?.join(",") ?? "", route.kind].join("\u0000");
      if (seen.has(key)) continue;
      seen.add(key);
      routes.push(route);
    }
  }
  return routes.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) ||
    a.route.localeCompare(b.route) || (a.methods?.join(",") ?? "").localeCompare(b.methods?.join(",") ?? ""));
}
