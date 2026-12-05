import { extname } from "node:path";

const languages = new Map(Object.entries({
  ".ts": "TypeScript", ".tsx": "TypeScript", ".mts": "TypeScript", ".cts": "TypeScript",
  ".js": "JavaScript", ".jsx": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript",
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

export function analyzeSource(source: string, language: string): { imports: string[]; exports: string[] } {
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
