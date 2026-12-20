import { readFile } from "node:fs/promises";
import path from "node:path";
import { languageForPath, stripComments } from "./analyzer.ts";

export interface SymbolRange {
  name: string;
  startLine: number;
  endLine: number;
}

export interface SymbolScopeViolation {
  file: string;
  line: number;
  allowedSymbols: string[];
  reason: "outside-symbol" | "symbol-not-found";
}

const languageNames = new Map([
  ["js", "JavaScript"], ["javascript", "JavaScript"], ["jsx", "JavaScript"],
  ["ts", "TypeScript"], ["typescript", "TypeScript"], ["tsx", "TypeScript"],
  ["vue", "Vue"], ["svelte", "Svelte"], ["go", "Go"], ["rust", "Rust"],
  ["java", "Java"], ["python", "Python"], ["py", "Python"],
]);

function delimiters(text: string) {
  const ends = new Map<number, number>();
  const parents = new Map<number, number | undefined>();
  const stack: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if ("({[".includes(text[i])) {
      parents.set(i, stack.at(-1));
      stack.push(i);
    } else if (")}]".includes(text[i])) {
      const open = stack.at(-1);
      if (open !== undefined && "({[".indexOf(text[open]) === ")}]".indexOf(text[i])) {
        ends.set(open, i);
        stack.pop();
      }
    }
  }
  return { ends, parents };
}

function indentation(line: string): number {
  let width = 0;
  for (const char of line.match(/^[ \t]*/)?.[0] ?? "") {
    width += char === "\t" ? 8 - width % 8 : 1;
  }
  return width;
}

function pythonRanges(text: string, name: string, escapedName: string): SymbolRange[] {
  const lines = text.split("\n");
  const declaration = new RegExp(`^([ \\t]*)(?:(?:async[ \\t]+)?def[ \\t]+${escapedName}[ \\t]*\\(|class[ \\t]+${escapedName}[ \\t]*[:(])`);
  const { ends } = delimiters(text);
  const ranges: SymbolRange[] = [];
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    const match = declaration.exec(line);
    let end = index;
    if (match) {
      const width = indentation(line);
      if (match[0].endsWith("(")) {
        const close = ends.get(offset + match[0].length - 1);
        if (close !== undefined) end += text.slice(offset, close).split("\n").length - 1;
      }
      for (let next = end + 1; next < lines.length; next++) {
        if (!lines[next].trim()) continue;
        if (indentation(lines[next]) <= width) break;
        end = next;
      }
      ranges.push({ name, startLine: index + 1, endLine: end + 1 });
    }
    offset += line.length + 1;
  }
  return ranges;
}

function maskLiterals(text: string, literals: ArrayLike<number | boolean>): string {
  return text.split("").map((char, index) => {
    if (!literals[index] || char === "\n" || char === "\r") return char;
    return literals[index - 1] ? " " : "~";
  }).join("");
}

function declarationPattern(lang: string, js: boolean, symbol: string): string | null {
  if (js) return `\\b(?:async\\s+)?function\\s+${symbol}\\s*(?=[(<])`;
  if (lang === "Go") return `\\b(?:func\\s*(?:\\([^)]*\\)\\s*)?${symbol}\\s*(?=\\()|type\\s+${symbol}\\s+(?:struct|interface)\\b)`;
  if (lang === "Rust") return `\\b(?:(?:pub(?:\\([^)]*\\))?\\s+)?(?:(?:async\\s+)?fn\\s+${symbol}|(?:struct|enum|trait)\\s+${symbol})|impl\\b(?=[^{;]*(?<![\\w$])${symbol}))`;
  return null;
}

function collectClassMethods(code: string, js: boolean, lang: string, symbolName: string, symbol: string,
  ends: Map<number, number>, parents: Map<number, number | undefined>, classPattern: RegExp,
  bodyStart: (from: number) => number, record: (start: number, end: number) => void) {
  if (!js && lang !== "Java") return;
  const classBodies = new Set<number>();
  for (const match of code.matchAll(classPattern)) {
    const open = bodyStart(match.index + match[0].length);
    if (!ends.has(open)) continue;
    classBodies.add(open);
    if (match[1] === symbolName) record(match.index, ends.get(open)!);
  }
  const method = new RegExp(`(?<![\\w$.])${symbol}\\s*\\(`, "g");
  for (const match of code.matchAll(method)) {
    const open = match.index + match[0].length - 1;
    const parent = parents.get(open);
    if (parent === undefined || !classBodies.has(parent)) continue;
    const close = ends.get(open);
    if (close === undefined) continue;
    const suffix = js ? /^\s*(?:\{|:)/ : /^\s*(?:\{|throws\b)/;
    if (!suffix.test(code.slice(close + 1))) continue;
    const body = bodyStart(close + 1);
    const end = ends.get(body);
    if (end !== undefined) record(match.index, end);
  }
}

function collectArrowBindings(code: string, js: boolean, symbol: string, ends: Map<number, number>,
  bodyStart: (from: number) => number, record: (start: number, end: number) => void) {
  if (!js) return;
  const binding = new RegExp(`\\b(?:const|let|var)\\s+${symbol}\\s*=\\s*(?:async\\s+)?`, "g");
  for (const match of code.matchAll(binding)) {
    const from = match.index + match[0].length;
    if (/^function\b/.test(code.slice(from))) {
      const open = bodyStart(from);
      const end = ends.get(open);
      if (end !== undefined) record(match.index, end);
      continue;
    }
    const paramsEnd = code[from] === "(" ? ends.get(from) : undefined;
    const arrow = (paramsEnd === undefined ? /^[\w$]+\s*=>\s*/ : /^\s*=>\s*/)
      .exec(code.slice(paramsEnd === undefined ? from : paramsEnd + 1));
    if (!arrow) continue;
    const expression = (paramsEnd === undefined ? from : paramsEnd + 1) + arrow[0].length;
    if (code[expression] === "{") {
      const end = ends.get(expression);
      if (end !== undefined) record(match.index, end);
      continue;
    }
    let end = expression;
    while (end < code.length && !";\r\n}".includes(code[end])) {
      end = (ends.get(end) ?? end) + 1;
    }
    record(match.index, end);
  }
}

export function findSymbolRanges(source: string, language: string, symbolName: string): SymbolRange[] {
  const lang = languageNames.get(language.toLowerCase());
  if (!lang || !symbolName) return [];
  const name = symbolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const { text, literals } = stripComments(source, lang);
  // Keep one placeholder per literal so expression boundaries and Python indentation survive.
  const code = maskLiterals(text, literals);
  if (lang === "Python") return pythonRanges(code, symbolName, name);

  const { ends, parents } = delimiters(code);
  const js = ["JavaScript", "TypeScript", "Vue", "Svelte"].includes(lang);
  const symbol = `${name}(?![\\w$])`;
  const classNames = js ? "class" : "(?:class|interface|enum|record)";
  const classPattern = new RegExp(`\\b${classNames}\\s+([\\w$]+)`, "g");
  const ranges = new Map<number, SymbolRange>();
  const lineAt = (offset: number) => code.slice(0, offset).split("\n").length;

  function record(start: number, end: number) {
    const startLine = lineAt(start);
    const endLine = lineAt(end);
    const previous = ranges.get(startLine);
    if (!previous || endLine > previous.endLine) ranges.set(startLine, { name: symbolName, startLine, endLine });
  }

  function bodyStart(from: number): number {
    for (let i = from; i < code.length; i++) {
      const char = code[i];
      if (char === "{" || char === ";" || char === "}" || char === "=") return char === "{" ? i : -1;
      if (char === "(" || char === "[") i = ends.get(i) ?? i;
    }
    return -1;
  }

  function recordBody(start: number, open: number) {
    const end = ends.get(open);
    if (end !== undefined) record(start, end);
  }

  collectClassMethods(code, js, lang, symbolName, symbol, ends, parents, classPattern, bodyStart, record);

  const declarations = declarationPattern(lang, js, symbol);
  if (declarations) {
    for (const match of code.matchAll(new RegExp(declarations, "g"))) {
      recordBody(match.index, bodyStart(match.index + match[0].length));
    }
  }

  collectArrowBindings(code, js, symbol, ends, bodyStart, record);
  return [...ranges.values()].sort((a, b) => a.startLine - b.startLine);
}

function diffPath(header: string): string {
  if (!header.startsWith('"')) return header.split("\t", 1)[0];
  // Git uses C-style quoting, including octal escapes for UTF-8 bytes.
  const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(header)?.[1] ?? "";
  const escapes = new Map(Object.entries({ a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" }));
  return Buffer.from(quoted.replace(/\\([0-7]{3}|.)/g, (_, value: string) =>
    value.length === 3 ? String.fromCharCode(parseInt(value, 8)) : escapes.get(value) ?? value), "latin1").toString("utf8");
}

interface DiffParseState {
  changed: Map<string, Set<number>>;
  file: string | undefined;
  oldPath: string | undefined;
  oldRemaining: number;
  newRemaining: number;
}

function consumeHunkLine(line: string, state: DiffParseState): boolean {
  if (!state.oldRemaining && !state.newRemaining) return false;
  const prefix = line[0];
  if (prefix === "-" || prefix === "+" || prefix === " ") {
    if (prefix !== "+") state.oldRemaining--;
    if (prefix !== "-") state.newRemaining--;
    return true;
  }
  if (prefix === "\\") return true;
  state.oldRemaining = 0;
  state.newRemaining = 0;
  return false;
}

function recordHunk(lines: Set<number>, start: number, count: number): void {
  if (count === 0) lines.add(Math.max(1, start));
  for (let i = 0; i < count; i++) lines.add(start + i);
}

function applyHeaderLine(line: string, state: DiffParseState): void {
  if (line.startsWith("diff --git ")) {
    state.file = undefined;
    state.oldPath = undefined;
  } else if (line.startsWith("--- ")) {
    const previous = diffPath(line.slice(4));
    state.oldPath = previous.startsWith("a/") ? previous.slice(2) : undefined;
  } else if (line.startsWith("+++ ")) {
    const current = diffPath(line.slice(4));
    state.file = current.startsWith("b/") ? current.slice(2) : current === "/dev/null" ? state.oldPath : undefined;
  }
}

export function parseUnifiedDiffChangedLines(diffText: string): Map<string, number[]> {
  const state: DiffParseState = { changed: new Map(), file: undefined, oldPath: undefined, oldRemaining: 0, newRemaining: 0 };
  for (const line of diffText.split(/\r?\n/)) {
    if (consumeHunkLine(line, state)) continue;
    if (line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      applyHeaderLine(line, state);
      continue;
    }
    if (!state.file) continue;
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    state.oldRemaining = Number(hunk[1] ?? 1);
    state.newRemaining = Number(hunk[3] ?? 1);
    const lines = state.changed.get(state.file) ?? new Set<number>();
    recordHunk(lines, Number(hunk[2]), state.newRemaining);
    state.changed.set(state.file, lines);
  }
  return new Map([...state.changed].map(([file, lines]) => [file, [...lines].sort((a, b) => a - b)]));
}

export async function checkSymbolScopeViolations(
  root: string,
  diffText: string | Map<string, number[]>,
  allowedByFile: Map<string, string[]>,
): Promise<SymbolScopeViolation[]> {
  const changed = typeof diffText === "string" ? parseUnifiedDiffChangedLines(diffText) : diffText;
  const violations: SymbolScopeViolation[] = [];
  for (const [file, allowedSymbols] of allowedByFile) {
    const lines = changed.get(file);
    if (!lines?.length) continue;
    const language = languageForPath(file);
    const source = language ? await readFile(path.join(root, file), "utf8").catch(error => {
      if (error.code === "ENOENT") return "";
      throw error;
    }) : "";
    const ranges = language ? allowedSymbols.flatMap(name => findSymbolRanges(source, language, name)) : [];
    if (!ranges.length) violations.push({ file, line: lines[0], allowedSymbols, reason: "symbol-not-found" });
    for (const line of lines) {
      if (!ranges.some(range => range.startLine <= line && line <= range.endLine)) {
        violations.push({ file, line, allowedSymbols, reason: "outside-symbol" });
      }
    }
  }
  return violations;
}
