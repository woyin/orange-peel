import { realpath } from "node:fs/promises";
import path from "node:path";
import { readRouteSource } from "./route-source.ts";
import type { FileEntry, FrameworkRoute } from "./types.ts";

/**
 * Static route discovery for Express.
 *
 * Only source text is inspected. Nothing is imported or executed. Route calls,
 * router mounts and handler exports are recognised when all of their parts are
 * statically written; expressions that stay dynamic are skipped rather than
 * guessed.
 *
 * Reads stay inside the indexed boundary. The root is canonicalized once, every
 * path component must be a real directory, and the file itself must be a regular
 * file found by lstat, so a replacement symlink is not followed.
 */

type RouteKind = "page" | "api";

interface LocalRoute {
  route: string;
  line: number;
  kind: RouteKind;
  methods?: string[];
  handler?: string;
  owner: string;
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
  close: number;
}

interface Binding {
  specifier: string;
  member?: string;
  namespace?: boolean;
  default?: boolean;
}

interface ExportRef {
  local?: string;
  line?: number;
}

interface Mount {
  owner: string;
  prefix?: string;
  target: string;
}

interface JsFile {
  scan: SourceScan;
  bindings: Map<string, Binding>;
  aliases: Set<string>;
  routerAliases: Set<string>;
  routers: Map<string, string>;
  routes: LocalRoute[];
  mounts: Mount[];
  functions: Map<string, number>;
  exports: Map<string, ExportRef>;
  defaultExport?: ExportRef;
}

interface Discovered {
  nodes: Map<string, undefined>;
  edges: Edge[];
  routes: { file: string; key: string; route: LocalRoute }[];
}

const scriptExtensions = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"]);
const extensionOrder = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"];
const replacementExtensions: Record<string, string[]> = {
  ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"],
};
const routeMethods = new Set(["get", "post", "put", "patch", "delete", "del", "all", "options", "head"]);
const methodNames: Record<string, string | undefined> = {
  get: "GET", post: "POST", put: "PUT", patch: "PATCH", delete: "DELETE",
  del: "DELETE", options: "OPTIONS", head: "HEAD", all: undefined,
};
const regexKeywords = new Set([
  "return", "throw", "case", "delete", "void", "typeof", "instanceof", "in", "of",
  "new", "yield", "await", "else", "do",
]);
const READ_BATCH = 24;
const EXPRESS = "Express";

function isScript(entry: FileEntry): boolean {
  const ext = path.posix.extname(entry.path).toLowerCase();
  return scriptExtensions.has(ext) || entry.language === "JavaScript" || entry.language === "TypeScript";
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

function quotedJavaScriptBodyEnd(source: string, start: number, quote: string): number {
  let end = start + 1;
  while (end < source.length) {
    const char = source[end];
    if (char === "\\") {
      end += 2;
      continue;
    }
    if (char === quote || (quote !== "`" && (char === "\n" || char === "\r"))) break;
    end++;
  }
  return end;
}

function regexLiteralEnd(source: string, start: number): number {
  let end = start + 1;
  let inClass = false;
  while (end < source.length) {
    const char = source[end];
    if (char === "\\") {
      end += 2;
      continue;
    }
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) return end + 1;
    end++;
  }
  return end;
}

/** Blank a region with spaces, keeping offsets and newlines. */
function blankJsSegment(source: string, start: number, end: number): string {
  return source.slice(start, end).replace(/[^\r\n]/g, " ");
}

function isWordChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function wordEnd(source: string, start: number): number {
  let stop = start + 1;
  while (stop < source.length && isWordChar(source.charCodeAt(stop))) stop++;
  return stop;
}

function numberEnd(source: string, start: number): number {
  let stop = start + 1;
  while (stop < source.length && (isWordChar(source.charCodeAt(stop)) || source[stop] === ".")) stop++;
  return stop;
}

function regexAfterPunctuation(char: string, canStartRegex: boolean): boolean {
  if (")]}.".includes(char)) return false;
  if ("([{,;:?=!&|+-*%<>~^".includes(char)) return true;
  return canStartRegex;
}

function maskJavaScript(source: string): string {
  const parts: string[] = [];
  let copied = 0;
  let canStartRegex = true;
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (char === "/" && source[i + 1] === "/") {
      let stop = source.indexOf("\n", i + 2);
      if (stop < 0) stop = source.length;
      parts.push(source.slice(copied, i), blankJsSegment(source, i, stop));
      copied = stop;
      i = stop;
      continue;
    }
    if (char === "/" && source[i + 1] === "*") {
      const found = source.indexOf("*/", i + 2);
      const stop = found < 0 ? source.length : found + 2;
      parts.push(source.slice(copied, i), blankJsSegment(source, i, stop));
      copied = stop;
      i = stop;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      const stop = quotedJavaScriptBodyEnd(source, i, char);
      parts.push(source.slice(copied, i + 1), blankJsSegment(source, i + 1, stop));
      copied = stop;
      i = source[stop] === char ? stop + 1 : stop;
      canStartRegex = false;
      continue;
    }
    if (char === "/" && canStartRegex) {
      const stop = regexLiteralEnd(source, i);
      parts.push(source.slice(copied, i), blankJsSegment(source, i, stop));
      copied = stop;
      i = stop;
      canStartRegex = false;
      continue;
    }
    if (isIdentStart(source.charCodeAt(i))) {
      const stop = wordEnd(source, i);
      canStartRegex = regexKeywords.has(source.slice(i, stop));
      i = stop;
      continue;
    }
    const code = source.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      canStartRegex = false;
      i = numberEnd(source, i);
      continue;
    }
    canStartRegex = regexAfterPunctuation(char, canStartRegex);
    i++;
  }
  if (copied === 0) return source;
  parts.push(source.slice(copied));
  return parts.join("");
}

function decodeEscape(text: string, index: number): { value: string; next: number } {
  const char = text[index + 1];
  if (char === undefined) return { value: "", next: index + 1 };
  const simple: Record<string, string> = {
    n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0",
    "'": "'", '"': '"', "`": "`", "\\": "\\", "/": "/",
  };
  if (simple[char] !== undefined) return { value: simple[char], next: index + 2 };
  if (char === "\n") return { value: "", next: index + 2 };
  if (char === "x" && /^[0-9a-fA-F]{2}$/.test(text.slice(index + 2, index + 4))) {
    return { value: String.fromCharCode(parseInt(text.slice(index + 2, index + 4), 16)), next: index + 4 };
  }
  if (char === "u") {
    const braced = text.slice(index + 2).match(/^\{([0-9a-fA-F]+)\}/);
    if (braced) return { value: String.fromCodePoint(parseInt(braced[1], 16)), next: index + 2 + braced[0].length };
    if (/^[0-9a-fA-F]{4}$/.test(text.slice(index + 2, index + 6))) {
      return { value: String.fromCharCode(parseInt(text.slice(index + 2, index + 6), 16)), next: index + 6 };
    }
  }
  return { value: char, next: index + 2 };
}

function literalAt(text: string, start = 0): { value: string; end: number } | undefined {
  let index = start;
  while (index < text.length && /\s/.test(text[index])) index++;
  const quote = text[index];
  if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
  let value = "";
  let i = index + 1;
  while (i < text.length) {
    const char = text[i];
    if (char === "\\") {
      const decoded = decodeEscape(text, i);
      value += decoded.value;
      i = decoded.next;
      continue;
    }
    if (char === quote) return { value, end: i + 1 };
    if (quote !== "`" && (char === "\n" || char === "\r")) return undefined;
    if (quote === "`" && char === "$" && text[i + 1] === "{") return undefined;
    value += char;
    i++;
  }
  return undefined;
}

/** A quoted or template literal that is the whole value, optionally followed by a comment. */
function staticString(raw: string): string | undefined {
  const literal = literalAt(raw);
  if (!literal) return undefined;
  const rest = raw.slice(literal.end).trim();
  if (rest !== "" && !rest.startsWith("//") && !rest.startsWith("/*")) return undefined;
  return literal.value;
}

function splitTopLevel(raw: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (quote) {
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
    else if (char === separator && depth === 0) {
      parts.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(raw.slice(start));
  return parts;
}

function splitArgs(code: string, text: string, start: number, end: number): Args[] {
  const args: Args[] = [];
  let depth = 0;
  let itemStart = start;
  for (let i = start; i < end; i++) {
    const char = code[i];
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") depth--;
    else if (char === "," && depth === 0) {
      args.push({
        start: itemStart,
        end: i,
        masked: code.slice(itemStart, i).trim(),
        raw: text.slice(itemStart, i).trim(),
      });
      itemStart = i + 1;
    }
  }
  if (itemStart < end) {
    args.push({
      start: itemStart,
      end,
      masked: code.slice(itemStart, end).trim(),
      raw: text.slice(itemStart, end).trim(),
    });
  }
  return args.filter(arg => arg.raw.trim() !== "");
}

function matchClose(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function matchBrace(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function callAt(scan: SourceScan, open: number, matchIndex = open): Call | undefined {
  if (scan.code[open] !== "(") return undefined;
  const close = matchClose(scan.code, open);
  if (close < 0) return undefined;
  return { args: splitArgs(scan.code, scan.text, open + 1, close), line: lineAt(scan.lineStarts, matchIndex), close };
}

function routePaths(raw: string): string[] | undefined {
  const literal = staticString(raw);
  if (literal !== undefined) return [literal];
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;
  const values: string[] = [];
  for (const item of splitTopLevel(trimmed.slice(1, -1), ",")) {
    if (item.trim() === "") continue;
    const value = staticString(item);
    if (value === undefined) return undefined;
    values.push(value);
  }
  return values.length ? values : undefined;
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

function compact(expression: string): string {
  return expression.replace(/\s+/g, "");
}

function isExpressSpecifier(specifier: string): boolean {
  return specifier === "express" || /(^|\/)express(\/|$)/.test(specifier);
}

function moduleSpecifier(scan: SourceScan, call: Call): string | undefined {
  return call.args.length ? staticString(call.args[0].raw) : undefined;
}

/** Parse import bindings and destructured/named CommonJS bindings. */
interface ImportBindings {
  bindings: Map<string, Binding>;
  aliases: Set<string>;
  routerAliases: Set<string>;
}

function collectEsmImports(scan: SourceScan, imports: ImportBindings): void {
  if (!scan.code.includes("import")) return;
  for (const match of scan.code.matchAll(/^[ \t]*import[ \t]+([^;\r\n]+?)[ \t]+from[ \t]*(['"])/gm)) {
    const quote = match.index + match[0].length - 1;
    const literal = literalAt(scan.text, quote);
    if (!literal) continue;
    collectEsmImportClause(match[1].trim(), literal.value, imports);
  }
}

function collectEsmImportClause(clause: string, specifier: string, { bindings, aliases, routerAliases }: ImportBindings): void {
  const expressLike = isExpressSpecifier(specifier);
  const namedStart = clause.indexOf("{");
  if (namedStart < 0) {
    const namespace = clause.startsWith("*");
    const local = namespace ? clause.replace(/^\*\s*as\s+/, "").trim() : clause;
    if (!/^[A-Za-z_$][\w$]*$/.test(local)) return;
    bindings.set(local, namespace ? { specifier, namespace: true } : { specifier, default: true });
    if (expressLike) aliases.add(local);
    return;
  }

  const before = clause.slice(0, namedStart).replace(/,\s*$/, "").trim();
  const namespace = before.startsWith("*");
  const local = namespace ? before.replace(/^\*\s*as\s+/, "").trim() : before;
  if (local) {
    bindings.set(local, { specifier, default: !namespace, namespace });
    if (expressLike) aliases.add(local);
  }
  const namedEnd = clause.indexOf("}", namedStart);
  if (namedEnd < 0) return;
  for (const item of clause.slice(namedStart + 1, namedEnd).split(",")) {
    const names = item.trim().match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
    if (!names) continue;
    const [ , imported, alias = imported] = names;
    bindings.set(alias, { specifier, member: imported, default: false });
    if (expressLike && imported === "Router") routerAliases.add(alias);
  }
}

function recordRequireBinding(scan: SourceScan, match: RegExpMatchArray, imports: ImportBindings): void {
  const open = (match.index ?? 0) + match[0].length - 1;
  const call = callAt(scan, open);
  if (!call) return;
  const specifier = moduleSpecifier(scan, call);
  if (specifier === undefined) return;
  let index = call.close + 1;
  while (index < scan.code.length && /\s/.test(scan.code[index])) index++;
  let member: string | undefined;
  if (scan.code[index] === ".") {
    const property = scan.code.slice(index + 1).match(/^\s*([A-Za-z_$][\w$]*)/);
    if (property) member = property[1];
  }
  const { bindings, aliases, routerAliases } = imports;
  const expressLike = isExpressSpecifier(specifier);
  bindings.set(match[1], member === undefined
    ? { specifier, namespace: true }
    : { specifier, member, default: member === "default" });
  if (expressLike && member === undefined) aliases.add(match[1]);
  if (expressLike && member === "Router") routerAliases.add(match[1]);
}

function recordDestructuredRequire(scan: SourceScan, match: RegExpMatchArray, imports: ImportBindings): void {
  const open = (match.index ?? 0) + match[0].length - 1;
  const call = callAt(scan, open);
  if (!call) return;
  const specifier = moduleSpecifier(scan, call);
  if (specifier === undefined) return;
  const expressLike = isExpressSpecifier(specifier);
  for (const item of match[1].split(",")) {
    const names = item.trim().match(/^([A-Za-z_$][\w$]*)(?:\s*:\s*([A-Za-z_$][\w$]*))?$/);
    if (!names) continue;
    const local = names[2] ?? names[1];
    imports.bindings.set(local, { specifier, member: names[1], default: names[1] === "default" });
    if (expressLike && names[1] === "Router") imports.routerAliases.add(local);
  }
}

function collectCommonJsImports(scan: SourceScan, imports: ImportBindings): void {
  if (!scan.code.includes("require")) return;
  for (const match of scan.code.matchAll(/(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)(?:[ \t]*:[^=;\r\n]+)?[ \t]*=[ \t]*require[ \t]*\(/g)) {
    recordRequireBinding(scan, match, imports);
  }
  for (const match of scan.code.matchAll(/(?:const|let|var)[ \t]*\{([^}]*)\}[ \t]*=[ \t]*require[ \t]*\(/g)) {
    recordDestructuredRequire(scan, match, imports);
  }
}

function importBindings(scan: SourceScan): ImportBindings {
  const imports: ImportBindings = {
    bindings: new Map(),
    aliases: new Set(["express"]),
    routerAliases: new Set(["Router"]),
  };
  collectEsmImports(scan, imports);
  collectCommonJsImports(scan, imports);
  return imports;
}

function constructorKind(scan: SourceScan, rhsMasked: string, rhsRaw: string, expressAliases: Set<string>, routerAliases: Set<string>): "app" | "router" | undefined {
  let rhs = rhsMasked.trim().replace(/^module\s*\.\s*exports\s*=\s*/, "");
  if (rhs.startsWith("new ")) rhs = rhs.slice(4).trim();

  const requireMatch = /\brequire\s*\(/.exec(rhs);
  if (requireMatch) {
    const open = requireMatch.index + requireMatch[0].length - 1;
    const close = matchClose(rhs, open);
    if (close < 0) return undefined;
    const call = splitArgs(rhs, rhsRaw, open + 1, close);
    if (!call.length) return undefined;
    const specifier = staticString(call[0].raw);
    if (!specifier || !isExpressSpecifier(specifier)) return undefined;
    const rest = rhs.slice(close + 1).match(/^\s*\.\s*([A-Za-z_$][\w$]*)/);
    if (rest) return rest[1] === "Router" ? "router" : undefined;
    return rhs.slice(close + 1).trim() === "(" ? "app" : undefined;
  }

  const callee = rhs.match(/^([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/);
  if (!callee) return undefined;
  const name = compact(callee[1]);
  if (!name.includes(".")) {
    if (routerAliases.has(name)) return "router";
    if (expressAliases.has(name) || /^express$/i.test(name)) return "app";
    return undefined;
  }
  const [root, ...parts] = name.split(".");
  const last = parts[parts.length - 1];
  if (last === "Router" && (expressAliases.has(root) || /^express$/i.test(root))) return "router";
  return undefined;
}

function scanRouters(scan: SourceScan, importInfo: ImportBindings): Map<string, string> {
  const routers = new Map<string, string>();
  if (!scan.code.includes("=")) return routers;
  const declarations = /(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)(?:[ \t]*:[^=;\r\n]+)?[ \t]*=[ \t]*([^;\r\n]+)/g;
  for (const match of scan.code.matchAll(declarations)) {
    const rhsStart = match.index + match[0].lastIndexOf(match[2]);
    const kind = constructorKind(scan, match[2], scan.text.slice(rhsStart, rhsStart + match[2].length), importInfo.aliases, importInfo.routerAliases);
    if (kind) routers.set(match[1], match[1] + "\u0000" + scan.entry.path);
  }
  // A few projects assign an app without a declaration keyword.
  for (const match of scan.code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)[ \t]*=[ \t]*(?:module\s*\.\s*exports\s*=\s*)?(express\s*\([^;\r\n]*\)|[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*\.\s*Router\s*\([^;\r\n]*\))/g)) {
    const rhsStart = match.index + match[0].lastIndexOf(match[2]);
    const kind = constructorKind(scan, match[2], scan.text.slice(rhsStart, rhsStart + match[2].length), importInfo.aliases, importInfo.routerAliases);
    if (kind && !routers.has(match[1])) routers.set(match[1], match[1] + "\u0000" + scan.entry.path);
  }
  // Simple aliases such as `var api = app` share the same router identity.
  for (const match of scan.code.matchAll(/(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)(?:[ \t]*:[^=;\r\n]+)?[ \t]*=[ \t]*([A-Za-z_$][\w$]*)[ \t]*[;\r\n]/g)) {
    const target = routers.get(match[2]);
    if (target) routers.set(match[1], target);
  }
  return routers;
}

function collectCommonJsObjectExports(scan: SourceScan, functions: Map<string, number>, exports: Map<string, ExportRef>): void {
  if (!scan.code.includes("module")) return;
  for (const match of scan.code.matchAll(/module\s*\.\s*exports[ \t]*=[ \t]*\{/g)) {
    const open = match.index + match[0].length - 1;
    const close = matchBrace(scan.code, open);
    if (close < 0) continue;
    const innerRaw = scan.text.slice(open + 1, close);
    const innerCode = scan.code.slice(open + 1, close);
    let offset = 0;
    for (const item of splitTopLevel(innerRaw, ",")) {
      const itemStart = innerRaw.indexOf(item, offset);
      offset = itemStart + item.length;
      const codeItem = innerCode.slice(itemStart, itemStart + item.length);
      const trimmed = codeItem.trim();
      if (!trimmed || trimmed.startsWith("...")) continue;
      const method = trimmed.match(/^(?:async[ \t]+)?([A-Za-z_$][\w$]*)[ \t]*\(/);
      if (method) {
        const line = lineAt(scan.lineStarts, open + 1 + itemStart + codeItem.indexOf(method[1]));
        functions.set(method[1], line);
        exports.set(method[1], { local: method[1], line });
        continue;
      }
      const colon = trimmed.indexOf(":");
      if (colon < 0) {
        const name = trimmed.match(/^([A-Za-z_$][\w$]*)$/);
        if (name) exports.set(name[1], { local: name[1] });
        continue;
      }
      const keyRaw = item.slice(0, colon).trim();
      const key = staticString(keyRaw) ?? keyRaw.match(/^([A-Za-z_$][\w$]*)$/)?.[1];
      if (!key) continue;
      const valueRaw = item.slice(colon + 1).trim();
      const valueCode = codeItem.slice(colon + 1).trim();
      if (/^(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(valueCode)) {
        const line = lineAt(scan.lineStarts, open + 1 + itemStart + codeItem.indexOf(valueRaw));
        functions.set(key, line);
        exports.set(key, { local: key, line });
      } else {
        const local = valueCode.match(/^([A-Za-z_$][\w$]*)$/)?.[1];
        if (local) exports.set(key, { local });
      }
    }
  }
}

function exportedFunctions(scan: SourceScan): { functions: Map<string, number>; exports: Map<string, ExportRef>; defaultExport?: ExportRef } {
  const functions = new Map<string, number>();
  const exports = new Map<string, ExportRef>();
  let defaultExport: ExportRef | undefined;

  if (scan.code.includes("function")) {
    for (const match of scan.code.matchAll(/(?:^|[;\r\n])[ \t]*(?:async[ \t]+)?function[ \t]+([A-Za-z_$][\w$]*)[ \t]*\(/gm)) {
      functions.set(match[1], lineAt(scan.lineStarts, match.index + match[0].lastIndexOf("function")));
    }
  }
  if (scan.code.includes("=")) {
    for (const match of scan.code.matchAll(/(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)(?:[ \t]*:[^=;\r\n]+)?[ \t]*=[ \t]*(?:async[ \t]+)?(?:function\b|\([^)]*\)[ \t]*=>|[A-Za-z_$][\w$]*[ \t]*=>)/g)) {
      functions.set(match[1], lineAt(scan.lineStarts, match.index));
    }
  }
  if (scan.code.includes("exports")) {
    for (const match of scan.code.matchAll(/(?:exports|module\s*\.\s*exports)[ \t]*\.[ \t]*([A-Za-z_$][\w$]*)[ \t]*=[ \t]*(?:async[ \t]+)?(?:function\b|\([^)]*\)[ \t]*=>|[A-Za-z_$][\w$]*[ \t]*=>)/g)) {
      const line = lineAt(scan.lineStarts, match.index);
      functions.set(match[1], line);
      exports.set(match[1], { local: match[1], line });
    }
  }
  for (const match of scan.code.matchAll(/export[ \t]+(?:async[ \t]+)?function[ \t]+([A-Za-z_$][\w$]*)[ \t]*\(/g)) {
    const line = lineAt(scan.lineStarts, match.index);
    functions.set(match[1], line);
    exports.set(match[1], { local: match[1], line });
  }
  for (const match of scan.code.matchAll(/export[ \t]+(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)(?:[ \t]*:[^=;\r\n]+)?[ \t]*=[ \t]*(?:async[ \t]+)?(?:function\b|\([^)]*\)[ \t]*=>|[A-Za-z_$][\w$]*[ \t]*=>)/g)) {
    const line = lineAt(scan.lineStarts, match.index);
    functions.set(match[1], line);
    exports.set(match[1], { local: match[1], line });
  }
  for (const match of scan.code.matchAll(/export[ \t]+(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)(?:[ \t]*:[^=;\r\n]+)?[ \t]*=/g)) {
    exports.set(match[1], { local: match[1], line: lineAt(scan.lineStarts, match.index) });
  }

  for (const match of scan.code.matchAll(/(?:exports|module\s*\.\s*exports)[ \t]*\.[ \t]*([A-Za-z_$][\w$]*)[ \t]*=[ \t]*([A-Za-z_$][\w$]*)[ \t]*[;\r\n]/g)) {
    exports.set(match[1], { local: match[2], line: lineAt(scan.lineStarts, match.index) });
  }

  for (const match of scan.code.matchAll(/export[ \t]*\{([^}]*)\}/g)) {
    for (const item of match[1].split(",")) {
      const names = item.trim().match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      if (!names) continue;
      exports.set(names[2] ?? names[1], { local: names[1], line: lineAt(scan.lineStarts, match.index) });
    }
  }

  for (const match of scan.code.matchAll(/(?:(?:module\s*\.\s*exports)[ \t]*=|export[ \t]+default)[ \t]*([A-Za-z_$][\w$]*)[ \t]*(?:[;\r\n]|$)/g)) {
    defaultExport = { local: match[1], line: lineAt(scan.lineStarts, match.index) };
  }
  const defaultFunction = scan.code.match(/(?:(?:module\s*\.\s*exports)[ \t]*=|export[ \t]+default)[ \t]*(?:async[ \t]+)?(?:function\b|\([^)]*\)[ \t]*=>|[A-Za-z_$][\w$]*[ \t]*=>)/);
  if (defaultFunction) defaultExport = { line: lineAt(scan.lineStarts, defaultFunction.index ?? 0) };

  collectCommonJsObjectExports(scan, functions, exports);

  return { functions, exports, defaultExport };
}

function resolveModule(scan: SourceScan, specifier: string, files: Map<string, JsFile>): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const folder = scan.entry.folder === "." ? "" : scan.entry.folder;
  const base = path.posix.normalize(path.posix.join(folder, specifier)).replace(/^\.\//, "");
  if (base.startsWith("../") || path.posix.isAbsolute(base)) return undefined;
  const candidates: string[] = [];
  const ext = path.posix.extname(base);
  candidates.push(base);
  if (ext && replacementExtensions[ext]) {
    const stem = base.slice(0, -ext.length);
    for (const replacement of replacementExtensions[ext]) candidates.push(stem + replacement);
  }
  if (!scriptExtensions.has(ext)) for (const suffix of extensionOrder) candidates.push(base + suffix);
  for (const suffix of extensionOrder) candidates.push(path.posix.join(base, "index" + suffix));
  for (const candidate of candidates) if (files.has(candidate)) return candidate;
  for (const resolved of scan.entry.resolvedImports) if (candidates.includes(resolved) && files.has(resolved)) return resolved;
  return undefined;
}

function appendLocalRoutes(routes: LocalRoute[], paths: string[], declaration: { owner: string; line: number },
  method: string | undefined, handler: string | undefined): void {
  for (const route of paths) {
    routes.push({
      route,
      line: declaration.line,
      kind: "api",
      owner: declaration.owner,
      ...(method ? { methods: [method] } : {}),
      ...(handler ? { handler } : {}),
    });
  }
}

function scanDirectRoutes(scan: SourceScan, routers: Map<string, string>, routes: LocalRoute[]): void {
  for (const match of scan.code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)[ \t]*\.[ \t]*(get|post|put|patch|delete|del|all|options|head)[ \t]*\(/g)) {
    if (!routers.has(match[1]) || !routeMethods.has(match[2])) continue;
    const open = match.index + match[0].length - 1;
    const call = callAt(scan, open, match.index);
    if (!call || call.args.length === 0) continue;
    const paths = routePaths(call.args[0].raw);
    if (!paths) continue;
    const last = call.args.length > 1 ? call.args.at(-1) : undefined;
    const rawHandler = last?.raw.trim();
    const handler = rawHandler?.startsWith("[") && rawHandler.endsWith("]")
      ? splitTopLevel(rawHandler.slice(1, -1), ",").at(-1)?.trim()
      : rawHandler;
    appendLocalRoutes(routes, paths, { owner: routers.get(match[1])!, line: call.line },
      methodNames[match[2]], handler ? compact(handler) : undefined);
  }
}

function scanChainedRoutes(scan: SourceScan, routers: Map<string, string>, routes: LocalRoute[]): void {
  // app.route('/book').get(...).post(...)
  for (const match of scan.code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)[ \t]*\.[ \t]*route[ \t]*\(/g)) {
    if (!routers.has(match[1])) continue;
    const open = match.index + match[0].length - 1;
    const call = callAt(scan, open, match.index);
    if (!call || call.args.length === 0) continue;
    const paths = routePaths(call.args[0].raw);
    if (!paths) continue;
    let index = call.close + 1;
    while (index < scan.code.length) {
      const chain = scan.code.slice(index).match(/^\s*\.\s*(get|post|put|patch|delete|del|all|options|head)\s*\(/);
      if (!chain) break;
      const methodOpen = index + (chain[0].lastIndexOf("("));
      const methodCall = callAt(scan, methodOpen, index + chain[0].indexOf(chain[1]));
      if (!methodCall) break;
      const last = methodCall.args.at(-1);
      appendLocalRoutes(routes, paths, { owner: routers.get(match[1])!, line: call.line },
        methodNames[chain[1]], last ? compact(last.raw) : undefined);
      index = methodCall.close + 1;
    }
  }
}

function scanMounts(scan: SourceScan, routers: Map<string, string>): Mount[] {
  const mounts: Mount[] = [];
  for (const match of scan.code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)[ \t]*\.[ \t]*use[ \t]*\(/g)) {
    if (!routers.has(match[1])) continue;
    const open = match.index + match[0].length - 1;
    const call = callAt(scan, open, match.index);
    if (!call || call.args.length === 0) continue;
    const firstPaths = routePaths(call.args[0].raw);
    const prefixes = firstPaths ?? [""];
    const targets = firstPaths ? call.args.slice(1) : call.args;
    for (const target of targets) {
      const expression = compact(target.raw);
      if (!expression) continue;
      for (const prefix of prefixes) mounts.push({ owner: match[1], prefix, target: expression });
    }
  }
  return mounts;
}

function scanFile(scan: SourceScan, files: Map<string, JsFile>): JsFile {
  const importInfo = importBindings(scan);
  const routers = scanRouters(scan, importInfo);
  const { functions, exports, defaultExport } = exportedFunctions(scan);
  const routes: LocalRoute[] = [];
  scanDirectRoutes(scan, routers, routes);
  scanChainedRoutes(scan, routers, routes);
  const mounts = scanMounts(scan, routers);
  return { scan, ...importInfo, routers, routes, mounts, functions, exports, defaultExport };
}

async function readSource(base: string, entry: FileEntry, directories: Map<string, Promise<boolean>>): Promise<SourceScan | undefined> {
  if (path.isAbsolute(entry.path)) return undefined;
  const absolute = path.join(base, entry.path);
  const text = await readRouteSource(base, absolute, directories);
  if (text === undefined) return undefined;
  // Without assignments, imports, exports or function declarations this file
  // cannot produce bindings, routers, routes, or exported handlers.
  const relevant = text.includes("=") || text.includes("exports") || text.includes("export")
    || text.includes("function") || text.includes("require") || text.includes("import");
  return { entry, text, code: relevant ? maskJavaScript(text) : "", lineStarts: measureLines(text) };
}

async function readSources(root: string, files: FileEntry[]): Promise<SourceScan[]> {
  const base = await realpath(path.resolve(root));
  const directories = new Map<string, Promise<boolean>>();
  const candidates = files.filter(isScript);
  const scans: SourceScan[] = [];
  for (let index = 0; index < candidates.length; index += READ_BATCH) {
    const batch = candidates.slice(index, index + READ_BATCH);
    const read = await Promise.all(batch.map(entry => readSource(base, entry, directories)));
    for (const scan of read) if (scan) scans.push(scan);
  }
  return scans;
}

function exportedRef(file: JsFile | undefined, name: string): ExportRef | undefined {
  if (!file) return undefined;
  return file.exports.get(name);
}

function routerExport(file: JsFile | undefined, name: string | undefined): string | undefined {
  if (!file) return undefined;
  if (name === undefined) {
    const local = file.defaultExport?.local;
    return local === undefined ? undefined : file.routers.get(local);
  }
  const ref = file.exports.get(name);
  return ref?.local === undefined ? undefined : file.routers.get(ref.local);
}

function resolveRouterExpression(owner: JsFile, expression: string, files: Map<string, JsFile>): string | undefined {
  const compactExpression = compact(expression);
  if (compactExpression.startsWith("[")) {
    for (const item of splitTopLevel(compactExpression.slice(1, -1), ",")) {
      const found = resolveRouterExpression(owner, item, files);
      if (found) return found;
    }
    return undefined;
  }
  if (compactExpression.startsWith("require")) {
    const match = /^require\s*\(/.exec(compactExpression);
    if (!match) return undefined;
    const open = compactExpression.indexOf("(");
    const close = matchClose(compactExpression, open);
    if (close < 0) return undefined;
    const args = splitArgs(compactExpression, expression, open + 1, close);
    const specifier = args.length ? staticString(args[0].raw) : undefined;
    if (specifier === undefined) return undefined;
    const target = resolveModule(owner.scan, specifier, files);
    const rest = compactExpression.slice(close + 1);
    if (rest.startsWith(".")) return routerExport(files.get(target ?? ""), rest.slice(1));
    return routerExport(files.get(target ?? ""), undefined);
  }
  const segments = compactExpression.split(".").filter(Boolean);
  if (!segments.length) return undefined;
  if (segments.length === 1) {
    const local = owner.routers.get(segments[0]);
    if (local) return local;
    const binding = owner.bindings.get(segments[0]);
    if (!binding) return undefined;
    const target = resolveModule(owner.scan, binding.specifier, files);
    return routerExport(files.get(target ?? ""), binding.member);
  }
  const root = segments[0];
  const binding = owner.bindings.get(root);
  if (!binding) return undefined;
  const target = resolveModule(owner.scan, binding.specifier, files);
  const name = binding.member ?? segments[1];
  return routerExport(files.get(target ?? ""), name);
}

function resolveRequireHandler(owner: JsFile, expression: string, files: Map<string, JsFile>): { target?: string; exportedName?: string; defaultHandler: boolean } {
  const open = expression.indexOf("(");
  const close = matchClose(expression, open);
  if (close < 0) return { defaultHandler: false };
  const args = splitArgs(expression, expression, open + 1, close);
  const specifier = args.length ? staticString(args[0].raw) : undefined;
  if (specifier === undefined) return { defaultHandler: false };
  const target = resolveModule(owner.scan, specifier, files);
  const rest = expression.slice(close + 1).replace(/^\./, "");
  return { target, exportedName: rest || undefined, defaultHandler: !rest };
}

function resolveMemberHandler(owner: JsFile, segments: string[], files: Map<string, JsFile>): { target?: string; exportedName?: string; defaultHandler: boolean; localLine?: number } | undefined {
  if (segments.length === 1) {
    const localLine = owner.functions.get(segments[0]);
    if (localLine !== undefined) return { defaultHandler: false, localLine };
    const binding = owner.bindings.get(segments[0]);
    if (!binding) return undefined;
    return {
      target: resolveModule(owner.scan, binding.specifier, files),
      exportedName: binding.member,
      defaultHandler: binding.member === undefined,
    };
  }
  const binding = owner.bindings.get(segments[0]);
  if (!binding) return undefined;
  return {
    target: resolveModule(owner.scan, binding.specifier, files),
    exportedName: binding.member ?? segments[1],
    defaultHandler: false,
  };
}

function handlerResult(file: JsFile, ref: { local?: string; line?: number } | undefined): { file: string; line?: number } {
  if (!ref) return { file: file.scan.entry.path };
  const line = ref.local ? file.functions.get(ref.local) ?? ref.line : ref.line;
  return { file: file.scan.entry.path, ...(line !== undefined ? { line } : {}) };
}

function resolveHandler(owner: JsFile, expression: string | undefined, files: Map<string, JsFile>, fallbackLine?: number): { file: string; line?: number } {
  const fallback = { file: owner.scan.entry.path, ...(fallbackLine !== undefined ? { line: fallbackLine } : {}) };
  if (!expression) return fallback;
  let resolved: { target?: string; exportedName?: string; defaultHandler: boolean; localLine?: number };
  if (expression.startsWith("require")) {
    resolved = resolveRequireHandler(owner, expression, files);
  } else {
    const segments = expression.split(".").filter(Boolean);
    if (!segments.length) return fallback;
    const member = resolveMemberHandler(owner, segments, files);
    if (!member) return fallback;
    resolved = member;
  }
  if (resolved.localLine !== undefined) return { file: owner.scan.entry.path, line: resolved.localLine };
  const file = files.get(resolved.target ?? "");
  if (!file) return fallback;
  if (resolved.defaultHandler) return handlerResult(file, file.defaultExport);
  return handlerResult(file, exportedRef(file, resolved.exportedName ?? ""));
}

/**
 * Prefixes per node, propagated through router mounts. A node with no incoming
 * edge is reported at its own prefix, so an unmounted router still contributes
 * useful declarations. Unknown prefixes are omitted instead of guessed.
 */
function effectivePrefixes(nodes: Map<string, undefined>, edges: Edge[]): Map<string, string[]> {
  const incoming = new Set(edges.map(edge => edge.to));
  const prefixes = new Map<string, Set<string>>();
  for (const key of nodes.keys()) prefixes.set(key, new Set(incoming.has(key) ? [] : [""]));
  for (let round = 0; round < 12; round++) {
    let changed = false;
    for (const edge of edges) {
      const source = prefixes.get(edge.from);
      const target = prefixes.get(edge.to);
      if (!source || !target) continue;
      for (const prefix of source) {
        const value = joinRoute([prefix, edge.prefix]);
        if (target.has(value) || target.size >= 32) continue;
        target.add(value);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const result = new Map<string, string[]>();
  for (const [key, set] of prefixes) {
    if (set.size === 0) set.add("");
    result.set(key, [...set].sort());
  }
  return result;
}

export async function expressRoutes(root: string, files: FileEntry[]): Promise<FrameworkRoute[]> {
  const scans = await readSources(root, files);
  const byPath = new Map<string, JsFile>();
  const discovered: Discovered = { nodes: new Map(), edges: [], routes: [] };

  // Two passes: constructors, imports and exports first, then mounts and
  // handlers can see every module even when a route was read before its target.
  const jsFiles: JsFile[] = [];
  for (const scan of scans) {
    const fake: JsFile = {
      scan, bindings: new Map(), aliases: new Set(), routerAliases: new Set(),
      routers: new Map(), routes: [], mounts: [], functions: new Map(), exports: new Map(),
    };
    byPath.set(scan.entry.path, fake);
    jsFiles.push(fake);
  }
  for (let i = 0; i < scans.length; i++) {
    const scanned = scanFile(scans[i], byPath);
    jsFiles[i] = scanned;
    byPath.set(scans[i].entry.path, scanned);
  }

  const keyToFile = new Map<string, JsFile>();
  for (const file of jsFiles) {
    for (const key of file.routers.values()) {
      discovered.nodes.set(key, undefined);
      keyToFile.set(key, file);
    }
    for (const route of file.routes) discovered.routes.push({ file: file.scan.entry.path, key: route.owner, route });
    for (const mount of file.mounts) {
      const from = file.routers.get(mount.owner);
      const to = resolveRouterExpression(file, mount.target, byPath);
      if (from && to) discovered.edges.push({ from, to, prefix: mount.prefix ?? "" });
    }
  }

  const prefixes = effectivePrefixes(discovered.nodes, discovered.edges);
  const routes: FrameworkRoute[] = [];
  const seen = new Set<string>();
  for (const item of discovered.routes) {
    const routeOwner = keyToFile.get(item.key);
    for (const prefix of prefixes.get(item.key) ?? []) {
      const route = joinRoute([prefix, item.route.route]);
      const handler = routeOwner && item.route.handler
        ? resolveHandler(routeOwner, item.route.handler, byPath, item.route.line)
        : { file: item.file, ...(item.route.line !== undefined ? { line: item.route.line } : {}) };
      const methods = item.route.methods;
      const key = [EXPRESS, handler.file, route, item.route.kind, (methods ?? []).join(",")].join("\u0000");
      if (seen.has(key)) continue;
      seen.add(key);
      routes.push({
        framework: EXPRESS,
        route,
        file: handler.file,
        ...(handler.line !== undefined ? { line: handler.line } : {}),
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
