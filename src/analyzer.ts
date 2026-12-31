import { extname } from "node:path";

const languages = new Map(Object.entries({
  ".ts": "TypeScript", ".tsx": "TypeScript", ".mts": "TypeScript", ".cts": "TypeScript",
  ".js": "JavaScript", ".jsx": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript",
  ".vue": "Vue", ".svelte": "Svelte",
  ".py": "Python", ".go": "Go", ".rs": "Rust", ".java": "Java", ".kt": "Kotlin",
  ".c": "C", ".cpp": "C++", ".h": "C", ".hpp": "C++", ".cs": "C#",
  ".rb": "Ruby", ".php": "PHP", ".swift": "Swift",
}));

/** JavaScript/TypeScript relative specifiers, including the parent shorthands `..` and `../`. */
export function isRelativeModuleSpecifier(specifier: string): boolean {
  return specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../");
}

export function languageForPath(filePath: string): string | undefined {
  return languages.get(extname(filePath).toLowerCase());
}

function blockCommentEnd(source: string, start: number, nested: boolean): number {
  let end = start + 2;
  let depth = 1;
  while (end < source.length && depth > 0) {
    if (source.startsWith("*/", end)) {
      depth--;
      end += 2;
    } else if (nested && source.startsWith("/*", end)) {
      depth++;
      end += 2;
    } else {
      end++;
    }
  }
  return end;
}

function quotedLiteralEnd(source: string, start: number, language: string): number {
  const char = source[start];
  const triple = ["Python", "Java", "Kotlin", "Swift"].includes(language) && source.startsWith(char.repeat(3), start);
  const quote = triple ? char.repeat(3) : char;
  const singleLine = !triple && char !== "`";
  const escapes = !(language === "Go" && char === "`");
  let end = start + quote.length;
  while (end < source.length && !source.startsWith(quote, end)) {
    if (singleLine && (source[end] === "\n" || source[end] === "\r")) break;
    end += source[end] === "\\" && escapes ? 2 : 1;
  }
  return source.startsWith(quote, end) ? end + quote.length : end;
}

function isRustLifetime(source: string, index: number): boolean {
  return /^'[A-Za-z_]\w*(?![\w'])/.test(source.slice(index));
}

function isDigitSeparator(source: string, index: number): boolean {
  return /\d/.test(source[index - 1] ?? "") && /\d/.test(source[index + 1] ?? "");
}

function commentStart(source: string, i: number, language: string, nestedBlocks: boolean): { end: number } | undefined {
  const char = source[i];
  const next = source[i + 1];
  const hash = ["Python", "Ruby", "PHP"].includes(language);
  const slash = language !== "Python" && language !== "Ruby";
  const line = slash && char === "/" && next === "/" || hash && char === "#" && !(language === "PHP" && next === "[");
  const block = slash && char === "/" && next === "*";
  if (!line && !block) return;
  const end = block ? blockCommentEnd(source, i, nestedBlocks) : source.indexOf("\n", i);
  return { end: end < 0 ? source.length : end };
}

function isQuoteStart(source: string, i: number, language: string): boolean {
  const char = source[i];
  if (char !== '"' && char !== "'" && char !== "`") return false;
  // Rust lifetimes and numeric separators can also contain apostrophes.
  if (char === "'" && language === "Rust" && isRustLifetime(source, i)) return false;
  return !(char === "'" && isDigitSeparator(source, i));
}

// Only recognize expression starts where a division operator would be invalid.
function jsRegexEnd(source: string, start: number): number {
  let prev = start - 1;
  while (prev >= 0 && /\s/.test(source[prev])) prev--;
  if (prev >= 0 && !"(=,:![{;?".includes(source[prev])) return start;
  let inClass = false;
  for (let i = start + 1; i < source.length; i++) {
    const char = source[i];
    if (char === "\n" || char === "\r") break;
    if (char === "\\") i++;
    else if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) return i + 1;
  }
  return start;
}

export function stripComments(source: string, language: string) {
  const nestedBlocks = ["Rust", "Kotlin", "Swift"].includes(language);
  const literals = new Uint8Array(source.length);
  const parts: string[] = [];
  let cursor = 0;
  let i = 0;
  while (i < source.length) {
    const comment = commentStart(source, i, language, nestedBlocks);
    if (comment) {
      if (cursor < i) parts.push(source.slice(cursor, i));
      parts.push(source.slice(i, comment.end).replace(/[^\r\n]+/g, run => " ".repeat(run.length)));
      cursor = comment.end;
      i = comment.end;
      continue;
    }
    if (source[i] === "/" && (language === "JavaScript" || language === "TypeScript")) {
      const end = jsRegexEnd(source, i);
      if (end > i) {
        literals.fill(1, i, end);
        i = end;
        continue;
      }
    }
    if (isQuoteStart(source, i, language)) {
      const start = i;
      i = quotedLiteralEnd(source, start, language);
      literals.fill(1, start, i);
      continue;
    }
    i++;
  }
  if (parts.length === 0) return { text: source, literals };
  parts.push(source.slice(cursor));
  return { text: parts.join(""), literals };
}

function collectObjectKeys(text: string, literals: Uint8Array, start: number, exports: Set<string>) {
  const keys: string[] = [];
  let depth = 0;
  let property = start;
  for (let i = start; i < text.length; i++) {
    if (literals[i]) continue;
    const char = text[i];
    if (depth === 0 && (char === "," || char === "}")) {
      const key = text.slice(property, i).match(/^\s*(?:([\w$]+)|(['"])([\w$]+)\2)\s*(?=:|\(|$)/);
      if (key) keys.push(key[1] ?? key[3]);
      if (char === "}") {
        for (const name of keys) exports.add(name);
        return;
      }
      property = i + 1;
    } else if ("{[(".includes(char)) depth++;
    else if ("}])".includes(char)) depth--;
  }
}

function collectPythonFromImports(matches: (pattern: RegExp) => RegExpMatchArray[], imports: Set<string>,
  pythonFrom?: Map<string, Set<string>>): void {
  for (const [, module, names] of matches(/^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]*(\([^)]*\)|[^\r\n;]*)/gm)) {
    const relativePackage = /^\.+$/.test(module);
    if (!relativePackage) imports.add(module);
    const trackMembers = pythonFrom && !module.startsWith(".");
    if (!relativePackage && !trackMembers) continue;

    const members = trackMembers ? pythonFrom.get(module) ?? new Set<string>() : undefined;
    for (const part of names.replace(/^\(|\)$/g, "").split(",")) {
      const item = part.trim();
      const name = item.match(/^\w+/)?.[0];
      if (relativePackage) {
        if (name) imports.add(module + name);
        else if (item === "*") imports.add(module);
      } else if (name) {
        members?.add(name);
      }
    }
    if (members?.size) pythonFrom?.set(module, members);
  }
}

type LanguageMatcher = (pattern: RegExp) => RegExpMatchArray[];

type Collect = (target: Set<string>, pattern: RegExp) => void;

interface AnalysisState {
  imports: Set<string>;
  exports: Set<string>;
  scriptCandidates: Set<string>;
  matches: LanguageMatcher;
  collect: Collect;
}

function analyzeScriptLanguages(state: AnalysisState, text: string, literals: Uint8Array): void {
  const { imports, exports, scriptCandidates, matches, collect } = state;
  collect(imports, /\bimport\s*(?:(?:[^\s'"`;{}]+|\{[^}]*\})\s+)*?from\s*['"]([^'"\r\n]+)['"]/g);
  collect(imports, /\bexport\s+(?:type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)\s*from\s*['"]([^'"\r\n]+)['"]/g);
  collect(imports, /\bimport\s*['"]([^'"\r\n]+)['"]/g);
  collect(imports, /\b(?:import|require)\s*\(\s*['"]([^'"\r\n]+)['"]/g);
  // Literal script references may launch another process or select a source fallback.
  // Keep them separate from confirmed imports and architecture cycle analysis.
  collect(scriptCandidates, /\bnew\s+URL\s*\(\s*['"](\.{1,2}\/[^'"\r\n]+\.[cm]?[jt]sx?)['"]\s*,\s*import\.meta\.url\s*,?\s*\)/g);
  collect(scriptCandidates, /\bimport\s*\(\s*[^?;\n]+\?[^:;\n]+:\s*['"](\.{1,2}\/[^'"\r\n]+\.[cm]?[jt]sx?)['"]\s*\)/g);
  collect(exports, /\bexport\s+(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\s*\*?|class|interface|type|enum|const|let|var)\s+([\w$]+)/g);
  collect(exports, /\bexport\s*\*\s+as\s+([\w$]+)/g);
  for (const [, list] of matches(/\bexport\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const item of list.split(",")) {
      const name = item.trim().match(/^(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?$/);
      if (name) exports.add(name[2] ?? name[1]);
    }
  }
  for (const [, name] of matches(/\bexport\s+default\b(?:\s+(?:async\s+|abstract\s+)?(?:function\s*\*?|class)\s+([\w$]+))?/g)) {
    exports.add("default");
    if (name) exports.add(name);
  }
  collect(exports, /(?<![\w$.])(?:module\s*\.\s*)?exports\s*\.\s*([\w$]+)\s*=(?!=|>)/g);
  for (const match of matches(/(?<![\w$.])module\s*\.\s*exports\s*=\s*\{/g)) {
    collectObjectKeys(text, literals, (match.index ?? 0) + match[0].length, exports);
  }
}

function analyzePython(state: AnalysisState, pythonFrom?: Map<string, Set<string>>): void {
  const { imports, exports, matches, collect } = state;
  collectPythonFromImports(matches, imports, pythonFrom);
  for (const [, list] of matches(/^[ \t]*import[ \t]+([^\r\n;]+)/gm)) {
    for (const item of list.split(",")) {
      const name = item.trim().match(/^[\w.]+/);
      if (name) imports.add(name[0]);
    }
  }
  collect(exports, /^(?:async[ \t]+)?(?:def|class)[ \t]+([^\W_]\w*)\b/gm);
  for (const [, container, values, end] of matches(/^__all__[ \t]*=[ \t]*([[(])((?:\s*(?:'\w+'|"\w+")\s*,)*\s*(?:(?:'\w+'|"\w+")\s*)?)([\])])[ \t\r]*(?=$|;)/gm)) {
    const assignment = values.matchAll(/(['"])(\w+)\1/g);
    const names = [...assignment].map(match => match[2]);
    if (end !== (container === "(" ? ")" : "]") ||
        (container === "(" && names.length === 1 && !values.includes(","))) continue;
    exports.clear();
    for (const name of names) exports.add(name);
  }
}

function collectGoModule(state: AnalysisState): void {
  const { imports, exports, matches, collect } = state;
  collect(imports, /^[ \t]*import[ \t]+(?:[\w.]+[ \t]+)?["`]([^"`\n]+)["`]/gm);
  for (const [, block] of matches(/^[ \t]*import\s*\(([^)]*)\)/gm)) {
    for (const [, name] of block.matchAll(/["`]([^"`\n]+)["`]/g)) imports.add(name);
  }
  collect(exports, /^[ \t]*(?:func(?:[ \t]+\([^\n)]*\))?|type|var|const)[ \t]+(\p{Lu}\w*)/gmu);
  for (const [, block] of matches(/^[ \t]*(?:type|var|const)\s*\(([^)]*)\)/gm)) {
    for (const [, name] of block.matchAll(/^[ \t]*(\p{Lu}\w*)/gmu)) exports.add(name);
  }
}

function analyzeRust(state: AnalysisState): void {
  const { imports, exports, collect } = state;
  collect(imports, /\buse\s+([^;]+);/g);
  collect(imports, /\bmod\s+(\w+)\s*;/g);
  collect(exports, /\bpub\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const|mod)\s+(\w+)/g);
}

function analyzeJavaFamily(state: AnalysisState, language: string): void {
  const { exports, collect } = state;
  collect(exports, /\b(?:public|open)\s+(?:(?:static|final|abstract|sealed|data|suspend|readonly|async|partial|override)\s+)*(?:class|interface|record|enum|struct|protocol|object|func|fun|typealias|val|var|let|event)\s+(\w+)/g);
  collect(exports, /\bpublic\s+(?:(?:static|final|virtual|abstract|async|override|readonly)\s+)*[\w.<>,?\[\]]+\s+(\w+)\s*(?=[(={;])/g);
  if (language === "Kotlin") collect(exports, /^(?:data[ \t]+|suspend[ \t]+)?(?:class|interface|object|fun|typealias|val|var)[ \t]+(\w+)/gm);
}

function analyzeCFamily(state: AnalysisState): void {
  const { imports, exports, collect } = state;
  collect(imports, /^[ \t]*#[ \t]*include[ \t]*[<"]([^>"\n]+)[>"]/gm);
  collect(exports, /^(?:extern[ \t]+)?(?:class|struct|enum(?:[ \t]+class)?|union|namespace)[ \t]+(\w+)/gm);
  collect(exports, /^(?!static\b)(?:[\w:*&<>]+[ \t]+)+([A-Za-z_]\w*)[ \t]*\([^;{}]*\)[ \t]*(?=[;{])/gm);
}

function analyzePhp(state: AnalysisState): void {
  const { imports, exports, collect } = state;
  collect(imports, /\buse\s+(?:function\s+|const\s+)?([\w\\]+)/g);
  collect(imports, /\b(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"\n]+)['"]/g);
  collect(exports, /^[ \t]*(?:public\s+)?(?:(?:abstract|final|static|readonly)\s+)*(?:class|interface|trait|enum|function|const)\s+(\w+)/gm);
}

function analyzeRuby(state: AnalysisState): void {
  const { imports, exports, collect } = state;
  collect(imports, /\b(?:require(?:_relative)?|load)\s*\(?\s*['"]([^'"\n]+)['"]/g);
  collect(exports, /^[ \t]*(?:class|module)\s+([A-Z]\w*(?:::\w+)*)/gm);
  collect(exports, /^def\s+(?:self\.)?([a-zA-Z]\w*[!?=]?)/gm);
}

function analyzeJavaImport(state: AnalysisState): void {
  state.collect(state.imports, /^[ \t]*(?:import|(?:global\s+)?using)\s+(?:static\s+|\w+\s*=\s*|(?:class|struct|func|enum|protocol|typealias|let|var)\s+)?([\w.*]+)\s*(?=;|\bas\b|$)/gm);
}

export function analyzeSource(source: string, language: string, pythonFrom?: Map<string, Set<string>>): { imports: string[]; exports: string[]; scriptCandidates?: string[] } {
  const scriptCandidates = new Set<string>();
  const { text, literals } = stripComments(source, language);
  const imports = new Set<string>();
  const exports = new Set<string>();
  const matches: LanguageMatcher = (pattern) => [...text.matchAll(pattern)].filter(match => !literals[match.index]);
  const collect: Collect = (target, pattern) => {
    for (const match of matches(pattern)) target.add(match[1]);
  };
  const state: AnalysisState = { imports, exports, scriptCandidates, matches, collect };

  switch (language) {
    case "TypeScript":
    case "JavaScript":
      analyzeScriptLanguages(state, text, literals);
      break;
    case "Python":
      analyzePython(state, pythonFrom);
      break;
    case "Go":
      collectGoModule(state);
      break;
    case "Rust":
      analyzeRust(state);
      break;
    case "Java":
    case "Kotlin":
    case "C#":
    case "Swift":
      analyzeJavaImport(state);
      analyzeJavaFamily(state, language);
      break;
    case "C":
    case "C++":
      analyzeCFamily(state);
      break;
    case "PHP":
      analyzePhp(state);
      break;
    case "Ruby":
      analyzeRuby(state);
      break;
  }
  return { imports: [...imports].sort(), exports: [...exports].sort(),
    ...(scriptCandidates.size ? { scriptCandidates: [...scriptCandidates].sort() } : {}) };
}

export interface GoSymbol {
  name: string;
  kind: "func" | "method" | "type" | "var" | "const";
  /** 1-based line of the declaration in the source file. */
  line: number;
  /** Base type name of the method receiver. */
  receiver?: string;
  /** Method names declared by an interface type. */
  methods?: string[];
  /** Local type names embedded in a struct or interface. */
  embeds?: string[];
}

export interface GoInfo {
  package?: string;
  /** Explicit import aliases, including ".", mapped to their import paths. */
  importAliases: Record<string, string>;
  symbols: GoSymbol[];
}

/** Go comments, strings, and runes, scanned left to right like the Go lexer. */
const goTokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\n])*"?|`[^`]*`?|'(?:\\[\s\S]|[^'\\\n])*'?/g;

/** Masks Go comments and string literals while keeping every character position. */
export function maskGo(source: string): { text: string; literals: Uint8Array } {
  const literals = new Uint8Array(source.length);
  let text = "";
  let copied = 0;
  for (const match of source.matchAll(goTokens)) {
    const index = match.index;
    const token = match[0];
    if (token.startsWith("/")) {
      text += source.slice(copied, index) + token.replace(/[^\n]/g, " ");
      copied = index + token.length;
    } else {
      literals.fill(1, index, index + token.length);
    }
  }
  return { text: text + source.slice(copied), literals };
}

const typeKinds = new Set(["func", "method", "type", "var", "const"]);

function goNestingAfter(text: string, literals: Uint8Array, start: number, end: number, depth: number): number {
  for (let i = start; i < end; i++) {
    if (literals[i]) continue;
    if ("{([".includes(text[i])) depth++;
    else if ("})]".includes(text[i])) depth--;
  }
  return depth;
}

function goDeclarationSource(source: string) {
  const { text, literals } = maskGo(source);
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);

  const outerLines = new Set<number>();
  let depth = 0;
  for (const [line, start] of starts.entries()) {
    if (!depth && !literals[start]) outerLines.add(start);
    depth = goNestingAfter(text, literals, start, starts[line + 1] ?? text.length, depth);
  }

  const lineAt = (index: number) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >>> 1;
      if (starts[mid] <= index) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
  function* topLevelMatches(pattern: RegExp) {
    for (const match of text.matchAll(pattern)) {
      if (outerLines.has(starts[lineAt(match.index) - 1])) yield match;
    }
  }
  return { text, literals, starts, lineAt, topLevelMatches };
}

type GoDeclarationSource = ReturnType<typeof goDeclarationSource>;

function goImportAliases({ topLevelMatches }: GoDeclarationSource): GoInfo["importAliases"] {
  const aliases: GoInfo["importAliases"] = {};
  for (const match of topLevelMatches(/^[ \t]*import[ \t]+([\w.]+)[ \t]+(["`])([^"`\n]+)\2/gm)) {
    aliases[match[1]] = match[3];
  }
  for (const match of topLevelMatches(/^[ \t]*import[ \t]*\(([^)]*)\)/gm)) {
    for (const line of match[1].split("\n")) {
      const spec = line.match(/^[ \t]*([\w.]+)[ \t]*["`]([^"`\n]+)["`]/);
      if (spec) aliases[spec[1]] = spec[2];
    }
  }
  return aliases;
}

function goTypeBody({ text, literals }: GoDeclarationSource, start: number): string | undefined {
  const open = text.indexOf("{", start);
  if (open < 0) return;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (literals[i]) continue;
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(open + 1, i);
  }
}

function goTypeDetails(source: GoDeclarationSource, declaration: string, start: number): Pick<GoSymbol, "methods" | "embeds"> {
  const isInterface = /\binterface\b/.test(declaration);
  if (!isInterface && !/\bstruct\b/.test(declaration)) return {};
  const body = goTypeBody(source, start);
  if (body === undefined) return {};

  const details: Pick<GoSymbol, "methods" | "embeds"> = {};
  const methods: string[] = [];
  const embeds: string[] = [];
  for (const member of body.split("\n")) {
    const method = isInterface ? member.match(/^[ \t]*(\w+)[ \t]*\(/) : undefined;
    if (method) {
      methods.push(method[1]);
      continue;
    }
    const embedded = member.match(/^[ \t]*\*?([\w.]+)[ \t]*$/)?.[1];
    if (embedded && !embedded.includes(".")) embeds.push(embedded);
  }
  if (isInterface) details.methods = methods;
  if (embeds.length) details.embeds = embeds;
  return details;
}

type GoGroupedKind = "type" | "var" | "const";

function* goGroupMembers({ text, literals, starts, lineAt }: GoDeclarationSource, groupStart: number) {
  let depth = 0;
  for (let index = lineAt(groupStart); index < starts.length; index++) {
    const start = starts[index];
    const line = text.slice(start, starts[index + 1] ?? text.length).replace(/[\r\n]+$/, "");
    // The group's closing parenthesis must be on its own line.
    if (!depth && /^[ \t]*\)[ \t]*$/.test(line)) return;
    const spec = depth || literals[start] ? undefined : line.match(/^[ \t]*([A-Za-z_]\w*)(?:[ \t*,=]|$)/);
    depth = goNestingAfter(text, literals, start, start + line.length, depth);
    if (spec) yield { start, name: spec[1], line };
  }
}

function goSymbols(source: GoDeclarationSource): GoSymbol[] {
  const { lineAt, topLevelMatches } = source;
  const found: { index: number; symbol: GoSymbol }[] = [];
  const add = (index: number, name: string, kind: GoSymbol["kind"], details: Pick<GoSymbol, "receiver" | "methods" | "embeds"> = {}) => {
    found.push({ index, symbol: { name, kind, line: lineAt(index), ...details } });
  };

  for (const match of topLevelMatches(/^[ \t]*func[ \t]+(\w+)[ \t]*(?:\[[^\]\n]*\])?[ \t]*\(/gm)) {
    add(match.index, match[1], "func");
  }
  for (const match of topLevelMatches(/^[ \t]*func[ \t]*\([ \t]*(?:\w+[ \t]+)?\*?([\w.]+)(?:\[[^\]\n]*\])?[ \t]*\)[ \t]*(\w+)[ \t]*(?:\[[^\]\n]*\])?[ \t]*\(/gm)) {
    add(match.index, match[2], "method", { receiver: match[1].split(".").pop() });
  }
  for (const match of topLevelMatches(/^[ \t]*type[ \t]+(\w+)[ \t]*(?:\[[^\]\n]*\])?[ \t]*([^\n]*)/gm)) {
    const rest = match[2];
    add(match.index, match[1], "type", goTypeDetails(source, rest, match.index + match[0].length - rest.length));
  }
  for (const match of topLevelMatches(/^[ \t]*(var|const)[ \t]+([A-Za-z_]\w*)/gm)) {
    add(match.index, match[2], match[1] as "var" | "const");
  }
  for (const match of topLevelMatches(/^[ \t]*(type|var|const)[ \t]*\([ \t]*$/gm)) {
    const kind = match[1] as GoGroupedKind;
    for (const { start, name, line } of goGroupMembers(source, match.index)) {
      add(start, name, kind, kind === "type" ? goTypeDetails(source, line, start) : undefined);
    }
  }
  return found.sort((a, b) => a.index - b.index).map(item => item.symbol);
}

export function analyzeGo(source: string): GoInfo {
  const declarations = goDeclarationSource(source);
  const packageName = declarations.topLevelMatches(/^[ \t]*package[ \t]+(\w+)/gm).next().value?.[1];
  return {
    importAliases: goImportAliases(declarations),
    symbols: goSymbols(declarations),
    ...(packageName ? { package: packageName } : {}),
  };
}

export function isGoSymbol(value: unknown): value is GoSymbol {
  if (!value || typeof value !== "object") return false;
  const symbol = value as Record<string, unknown>;
  return typeof symbol.name === "string" && typeof symbol.line === "number" && Number.isInteger(symbol.line) &&
    typeKinds.has(symbol.kind as string) && (symbol.line >= 1);
}
