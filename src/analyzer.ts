import { extname } from "node:path";

const languages = new Map(Object.entries({
  ".ts": "TypeScript", ".tsx": "TypeScript", ".mts": "TypeScript", ".cts": "TypeScript",
  ".js": "JavaScript", ".jsx": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript",
  ".vue": "Vue", ".svelte": "Svelte",
  ".py": "Python", ".go": "Go", ".rs": "Rust", ".java": "Java", ".kt": "Kotlin",
  ".c": "C", ".cpp": "C++", ".h": "C", ".hpp": "C++", ".cs": "C#",
  ".rb": "Ruby", ".php": "PHP", ".swift": "Swift",
}));

export function languageForPath(filePath: string): string | undefined {
  return languages.get(extname(filePath).toLowerCase());
}

function stripComments(source: string, language: string) {
  const hash = ["Python", "Ruby", "PHP"].includes(language);
  const slash = language !== "Python" && language !== "Ruby";
  const nestedBlocks = ["Rust", "Kotlin", "Swift"].includes(language);
  const literals = new Uint8Array(source.length);
  const chars = source.split("");
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    const next = source[i + 1];
    const line = slash && char === "/" && next === "/" ||
      hash && char === "#" && !(language === "PHP" && next === "[");
    const block = slash && char === "/" && next === "*";
    if (line || block) {
      let stop = source.indexOf("\n", i);
      if (block) {
        stop = i + 2;
        let depth = 1;
        while (stop < source.length && depth > 0) {
          if (source.startsWith("*/", stop)) {
            depth--;
            stop += 2;
          } else if (nestedBlocks && source.startsWith("/*", stop)) {
            depth++;
            stop += 2;
          } else {
            stop++;
          }
        }
      }
      if (stop < 0) stop = source.length;
      for (; i < stop; i++) {
        if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
      }
      continue;
    }
    // Rust lifetimes and numeric separators can also contain apostrophes.
    const rustLifetime = language === "Rust" && char === "'" && /^'[A-Za-z_]\w*(?![\w'])/.test(source.slice(i));
    const separator = char === "'" && /\d/.test(source[i - 1] ?? "") && /\d/.test(next ?? "");
    if ((char === '"' || char === "'" || char === "`") && !rustLifetime && !separator) {
      const triple = ["Python", "Java", "Kotlin", "Swift"].includes(language) && source.startsWith(char.repeat(3), i);
      const quote = triple ? char.repeat(3) : char;
      const start = i;
      i += quote.length;
      while (i < source.length && !source.startsWith(quote, i)) {
        if (!triple && char !== "`" && (source[i] === "\n" || source[i] === "\r")) break;
        i += source[i] === "\\" && !(language === "Go" && char === "`") ? 2 : 1;
      }
      if (source.startsWith(quote, i)) i += quote.length;
      literals.fill(1, start, i);
      continue;
    }
    i++;
  }
  return { text: chars.join(""), literals };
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

export function analyzeSource(source: string, language: string, pythonFrom?: Map<string, Set<string>>): { imports: string[]; exports: string[] } {
  const { text, literals } = stripComments(source, language);
  const imports = new Set<string>();
  const exports = new Set<string>();
  const matches = (pattern: RegExp) => [...text.matchAll(pattern)].filter(match => !literals[match.index]);
  const collect = (target: Set<string>, pattern: RegExp) => {
    for (const match of matches(pattern)) target.add(match[1]);
  };

  switch (language) {
    case "TypeScript":
    case "JavaScript": {
      collect(imports, /\bimport\s*(?:(?:[^\s'"`;{}]+|\{[^}]*\})\s+)*?from\s*['"]([^'"\r\n]+)['"]/g);
      collect(imports, /\bexport\s+(?:type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)\s*from\s*['"]([^'"\r\n]+)['"]/g);
      collect(imports, /\bimport\s*['"]([^'"\r\n]+)['"]/g);
      collect(imports, /\b(?:import|require)\s*\(\s*['"]([^'"\r\n]+)['"]/g);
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
        collectObjectKeys(text, literals, match.index + match[0].length, exports);
      }
      break;
    }
    case "Python":
      for (const [, module, names] of matches(/^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]*(\([^)]*\)|[^\r\n;]*)/gm)) {
        if (!/^\.+$/.test(module)) {
          imports.add(module);
          if (pythonFrom && !module.startsWith(".")) {
            const members = pythonFrom.get(module) ?? new Set<string>();
            for (const part of names.replace(/^\(|\)$/g, "").split(",")) {
              const member = part.trim().match(/^\w+/)?.[0];
              if (member) members.add(member);
            }
            if (members.size) pythonFrom.set(module, members);
          }
          continue;
        }
        for (const part of names.replace(/^\(|\)$/g, "").split(",")) {
          const name = part.trim().match(/^\w+/)?.[0];
          if (name) imports.add(module + name);
          else if (part.trim() === "*") imports.add(module);
        }
      }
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
      break;
    case "Go":
      collect(imports, /^[ \t]*import[ \t]+(?:[\w.]+[ \t]+)?["`]([^"`\n]+)["`]/gm);
      for (const [, block] of matches(/^[ \t]*import\s*\(([^)]*)\)/gm)) {
        for (const [, name] of block.matchAll(/["`]([^"`\n]+)["`]/g)) imports.add(name);
      }
      collect(exports, /^[ \t]*(?:func(?:[ \t]+\([^\n)]*\))?|type|var|const)[ \t]+(\p{Lu}\w*)/gmu);
      for (const [, block] of matches(/^[ \t]*(?:type|var|const)\s*\(([^)]*)\)/gm)) {
        for (const [, name] of block.matchAll(/^[ \t]*(\p{Lu}\w*)/gmu)) exports.add(name);
      }
      break;
    case "Rust":
      collect(imports, /\buse\s+([^;]+);/g);
      collect(imports, /\bmod\s+(\w+)\s*;/g);
      collect(exports, /\bpub\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const|mod)\s+(\w+)/g);
      break;
    case "Java":
    case "Kotlin":
    case "C#":
    case "Swift":
      collect(imports, /^[ \t]*(?:import|(?:global\s+)?using)\s+(?:static\s+|\w+\s*=\s*|(?:class|struct|func|enum|protocol|typealias|let|var)\s+)?([\w.*]+)\s*(?=;|\bas\b|$)/gm);
      collect(exports, /\b(?:public|open)\s+(?:(?:static|final|abstract|sealed|data|suspend|readonly|async|partial|override)\s+)*(?:class|interface|record|enum|struct|protocol|object|func|fun|typealias|val|var|let|event)\s+(\w+)/g);
      collect(exports, /\bpublic\s+(?:(?:static|final|virtual|abstract|async|override|readonly)\s+)*[\w.<>,?\[\]]+\s+(\w+)\s*(?=[(={;])/g);
      if (language === "Kotlin") collect(exports, /^(?:data[ \t]+|suspend[ \t]+)?(?:class|interface|object|fun|typealias|val|var)[ \t]+(\w+)/gm);
      break;
    case "C":
    case "C++":
      collect(imports, /^[ \t]*#[ \t]*include[ \t]*[<"]([^>"\n]+)[>"]/gm);
      collect(exports, /^(?:extern[ \t]+)?(?:class|struct|enum(?:[ \t]+class)?|union|namespace)[ \t]+(\w+)/gm);
      collect(exports, /^(?!static\b)(?:[\w:*&<>]+[ \t]+)+([A-Za-z_]\w*)[ \t]*\([^;{}]*\)[ \t]*(?=[;{])/gm);
      break;
    case "PHP":
      collect(imports, /\buse\s+(?:function\s+|const\s+)?([\w\\]+)/g);
      collect(imports, /\b(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"\n]+)['"]/g);
      collect(exports, /^[ \t]*(?:public\s+)?(?:(?:abstract|final|static|readonly)\s+)*(?:class|interface|trait|enum|function|const)\s+(\w+)/gm);
      break;
    case "Ruby":
      collect(imports, /\b(?:require(?:_relative)?|load)\s*\(?\s*['"]([^'"\n]+)['"]/g);
      collect(exports, /^[ \t]*(?:class|module)\s+([A-Z]\w*(?:::\w+)*)/gm);
      collect(exports, /^def\s+(?:self\.)?([a-zA-Z]\w*[!?=]?)/gm);
      break;
  }
  return { imports: [...imports].sort(), exports: [...exports].sort() };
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

export function analyzeGo(source: string): GoInfo {
  const { text, literals } = maskGo(source);
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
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
  const outerLines = new Set<number>();
  let nesting = 0;
  for (let line = 0; line < starts.length; line++) {
    const start = starts[line];
    if (!nesting && !literals[start]) outerLines.add(start);
    for (let i = start; i < (starts[line + 1] ?? text.length); i++) {
      if (literals[i]) continue;
      if ("{([".includes(text[i])) nesting++;
      else if ("})]".includes(text[i])) nesting--;
    }
  }
  const topLevel = (offset: number) => outerLines.has(starts[lineAt(offset) - 1]);
  const info: GoInfo = { importAliases: {}, symbols: [] };
  for (const match of text.matchAll(/^[ \t]*package[ \t]+(\w+)/gm)) {
    if (topLevel(match.index)) { info.package = match[1]; break; }
  }

  for (const match of text.matchAll(/^[ \t]*import[ \t]+([\w.]+)[ \t]+(["`])([^"`\n]+)\2/gm)) {
    if (topLevel(match.index)) info.importAliases[match[1]] = match[3];
  }
  for (const match of text.matchAll(/^[ \t]*import[ \t]*\(([^)]*)\)/gm)) {
    if (!topLevel(match.index)) continue;
    for (const line of match[1].split("\n")) {
      const spec = line.match(/^[ \t]*([\w.]+)[ \t]*["`]([^"`\n]+)["`]/);
      if (spec) info.importAliases[spec[1]] = spec[2];
    }
  }

  const bodyEnd = (open: number): number => {
    let depth = 0;
    for (let i = open; i < text.length; i++) {
      if (literals[i]) continue;
      if (text[i] === "{") depth++;
      else if (text[i] === "}" && --depth === 0) return i;
    }
    return -1;
  };
  const bareName = (line: string) => line.match(/^[ \t]*\*?([\w.]+)[ \t]*$/)?.[1];
  const interfaceMembers = (start: number) => {
    const open = text.indexOf("{", start);
    const close = open < 0 ? -1 : bodyEnd(open);
    if (close < 0) return {};
    const methods: string[] = [];
    const embeds: string[] = [];
    for (const member of text.slice(open + 1, close).split("\n")) {
      const method = member.match(/^[ \t]*(\w+)[ \t]*\(/);
      const embedded = method ? undefined : bareName(member);
      if (method) methods.push(method[1]);
      else if (embedded && !embedded.includes(".")) embeds.push(embedded);
    }
    return { methods, ...(embeds.length ? { embeds } : {}) };
  };
  const structEmbeds = (start: number) => {
    const open = text.indexOf("{", start);
    const close = open < 0 ? -1 : bodyEnd(open);
    if (close < 0) return [];
    return text.slice(open + 1, close).split("\n").map(bareName)
      .filter((name): name is string => !!name && !name.includes("."));
  };

  const typeExtra = (rest: string, start: number): Record<string, unknown> => {
    if (/\binterface\b/.test(rest)) return interfaceMembers(start);
    if (!/\bstruct\b/.test(rest)) return {};
    const embeds = structEmbeds(start);
    return embeds.length ? { embeds } : {};
  };
  const found: { index: number; symbol: GoSymbol }[] = [];
  const add = (index: number, name: string, kind: GoSymbol["kind"], extra: Record<string, unknown> = {}) => {
    found.push({ index, symbol: { name, kind, line: lineAt(index), ...extra } });
  };
  for (const match of text.matchAll(/^[ \t]*func[ \t]+(\w+)[ \t]*(?:\[[^\]\n]*\])?[ \t]*\(/gm)) {
    if (topLevel(match.index)) add(match.index, match[1], "func");
  }
  for (const match of text.matchAll(/^[ \t]*func[ \t]*\([ \t]*(?:\w+[ \t]+)?\*?([\w.]+)(?:\[[^\]\n]*\])?[ \t]*\)[ \t]*(\w+)[ \t]*(?:\[[^\]\n]*\])?[ \t]*\(/gm)) {
    if (topLevel(match.index)) add(match.index, match[2], "method", { receiver: match[1].split(".").pop() });
  }
  for (const match of text.matchAll(/^[ \t]*type[ \t]+(\w+)[ \t]*(?:\[[^\]\n]*\])?[ \t]*([^\n]*)/gm)) {
    if (!topLevel(match.index)) continue;
    const rest = match[2];
    add(match.index, match[1], "type", typeExtra(rest, match.index + match[0].length - rest.length));
  }
  for (const [keyword, kind] of [["var", "var"], ["const", "const"]] as const) {
    for (const match of text.matchAll(new RegExp(`^[ \\t]*${keyword}[ \\t]+([A-Za-z_]\\w*)`, "gm"))) {
      if (topLevel(match.index)) add(match.index, match[1], kind);
    }
  }
  // Grouped declarations end at a line that holds only the closing parenthesis.
  for (const match of text.matchAll(/^[ \t]*(type|var|const)[ \t]*\([ \t]*$/gm)) {
    if (!topLevel(match.index)) continue;
    const kind = match[1] as GoSymbol["kind"];
    let depth = 0;
    for (let index = lineAt(match.index); index < starts.length; index++) {
      const start = starts[index];
      const line = text.slice(start, index + 1 < starts.length ? starts[index + 1] : text.length).replace(/[\r\n]+$/, "");
      if (!depth && /^[ \t]*\)[ \t]*$/.test(line)) break;
      const spec = depth || literals[start] ? undefined : line.match(/^[ \t]*([A-Za-z_]\w*)(?:[ \t*,=]|$)/);
      // Skip the body of an interface or struct opened by an earlier line of the group.
      for (let i = start; i < start + line.length; i++) {
        if (literals[i]) continue;
        if ("{([".includes(text[i])) depth++;
        else if ("})]".includes(text[i])) depth--;
      }
      if (!spec) continue;
      if (kind === "type") add(starts[index], spec[1], kind, typeExtra(line, starts[index]));
      else add(starts[index], spec[1], kind);
    }
  }
  info.symbols = found.sort((a, b) => a.index - b.index).map(item => item.symbol);
  return info;
}

export function isGoSymbol(value: unknown): value is GoSymbol {
  if (!value || typeof value !== "object") return false;
  const symbol = value as Record<string, unknown>;
  return typeof symbol.name === "string" && typeof symbol.line === "number" && Number.isInteger(symbol.line) &&
    typeKinds.has(symbol.kind as string) && (symbol.line >= 1);
}
