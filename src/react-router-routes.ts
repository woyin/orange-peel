import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { FileEntry, FrameworkRoute } from "./types.ts";

const posix = path.posix;
const framework = "React Router";
const helperModule = "@react-router/dev/routes";
const scriptExtensions = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts", ".mdx"]);
const configBasename = /^routes\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/;

type TokenKind = "id" | "string" | "number" | "punct" | "template";
type Token = { value: string; kind: TokenKind; line: number };

type Expr =
  | { kind: "string"; value: string; line: number }
  | { kind: "number"; value: number; line: number }
  | { kind: "boolean"; value: boolean; line: number }
  | { kind: "null"; line: number }
  | { kind: "id"; name: string; line: number }
  | { kind: "array"; items: Expr[]; line: number }
  | { kind: "spread"; value: Expr; line: number }
  | { kind: "object"; entries: Array<{ key?: string; value: Expr }>; line: number }
  | { kind: "call"; callee: Expr; args: Expr[]; line: number }
  | { kind: "member"; object: Expr; property: string; line: number }
  | { kind: "function"; body: Expr; line: number }
  | { kind: "import"; specifier: Expr; line: number }
  | { kind: "unknown"; line: number };

type Value =
  | { type: "string"; value: string }
  | { type: "number"; value: number }
  | { type: "boolean"; value: boolean }
  | { type: "null" }
  | { type: "array"; items: Value[] }
  | { type: "object"; properties: Map<string, Value>; line: number }
  | { type: "routes"; nodes: RouteNode[] }
  | { type: "function"; body: Expr }
  | { type: "namespace"; module: string }
  | { type: "helper"; module: string; name: string }
  | { type: "unknown" };

type RouteNode = {
  path?: string;
  file?: string;
  index: boolean;
  layout: boolean;
  group: boolean;
  children: RouteNode[];
  line: number;
};

type Binding = { module: string; imported: string };
type ModuleInfo = {
  bindings: Map<string, Binding>;
  variables: Map<string, Expr>;
  defaultExport?: Expr;
};

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Repository-relative path, or undefined for absolute paths, traversal, or backslashes. */
function relativePath(file: string): string | undefined {
  if (path.isAbsolute(file) || /^[A-Za-z]:[\\/]/.test(file)) return;
  let value = file.replace(/\\/g, "/");
  while (value.startsWith("./")) value = value.slice(2);
  value = value.replace(/^\/+/, "");
  if (!value || value.split("/").includes("..")) return;
  const normalized = posix.normalize(value);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return;
  return normalized;
}

function decodeEscape(source: string, index: number): { text: string; next: number } {
  const char = source[index];
  if (char === undefined) return { text: "", next: index };
  const simple: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" };
  if (simple[char] !== undefined) return { text: simple[char], next: index + 1 };
  if (char === "\n") return { text: "", next: index + 1 };
  if (char === "\r") return { text: "", next: source[index + 1] === "\n" ? index + 2 : index + 1 };
  if (char === "x") {
    const hex = source.slice(index + 1, index + 3);
    if (/^[0-9a-f]{2}$/i.test(hex)) return { text: String.fromCharCode(parseInt(hex, 16)), next: index + 3 };
  }
  if (char === "u") {
    if (source[index + 1] === "{") {
      const end = source.indexOf("}", index + 2);
      const hex = end < 0 ? "" : source.slice(index + 2, end);
      if (/^[0-9a-f]+$/i.test(hex)) return { text: String.fromCodePoint(parseInt(hex, 16)), next: end + 1 };
    }
    const hex = source.slice(index + 1, index + 5);
    if (/^[0-9a-f]{4}$/i.test(hex)) return { text: String.fromCharCode(parseInt(hex, 16)), next: index + 5 };
  }
  return { text: char, next: index + 1 };
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let line = 1;
  const advance = (text: string) => {
    for (const char of text) if (char === "\n") line++;
    index += text.length;
  };
  while (index < source.length) {
    const char = source[index];
    if (/\s/.test(char)) {
      advance(char);
      continue;
    }
    if (index === 0 && char === "#" && source[1] === "!") {
      const end = source.indexOf("\n", index);
      advance(source.slice(index, end < 0 ? source.length : end));
      continue;
    }
    if (char === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index);
      advance(source.slice(index, end < 0 ? source.length : end));
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      advance(source.slice(index, end < 0 ? source.length : end + 2));
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      const quote = char;
      const startLine = line;
      const start = index;
      let cursor = index + 1;
      let value = "";
      let interpolated = false;
      while (cursor < source.length) {
        const current = source[cursor];
        if (current === "\\") {
          const decoded = decodeEscape(source, cursor + 1);
          value += decoded.text;
          cursor = decoded.next;
          continue;
        }
        if (current === quote) {
          cursor++;
          break;
        }
        if (quote === "`" && current === "$" && source[cursor + 1] === "{") interpolated = true;
        value += current;
        cursor++;
      }
      const raw = source.slice(start, cursor);
      for (const item of raw) if (item === "\n") line++;
      tokens.push({ value: interpolated ? "" : value, kind: quote === "`" ? "template" : "string", line: startLine });
      index = cursor;
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      const start = index;
      while (index < source.length && /[\w$]/.test(source[index])) index++;
      tokens.push({ value: source.slice(start, index), kind: "id", line });
      continue;
    }
    if (/\d/.test(char)) {
      const start = index;
      while (index < source.length && /[\w.]/.test(source[index])) index++;
      tokens.push({ value: source.slice(start, index), kind: "number", line });
      continue;
    }
    const punct = ["...", "=>", "?.", "??", "==", "!=", "&&", "||", "++", "--", "+=", "-="].find(item => source.startsWith(item, index));
    if (punct) {
      tokens.push({ value: punct, kind: "punct", line });
      index += punct.length;
      continue;
    }
    tokens.push({ value: char, kind: "punct", line });
    index++;
  }
  return tokens;
}

class Parser {
  readonly tokens: Token[];
  pos = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset];
  }

  at(value: string): boolean {
    return this.peek()?.value === value;
  }

  take(): Token | undefined {
    return this.tokens[this.pos++];
  }

  matching(open: string, close: string): number {
    let depth = 0;
    for (let index = this.pos; index < this.tokens.length; index++) {
      const value = this.tokens[index].value;
      if (value === open) depth++;
      else if (value === close && --depth === 0) return index;
    }
    return -1;
  }

  skipBalanced(open: string, close: string): void {
    if (!this.at(open)) return;
    const end = this.matching(open, close);
    this.pos = end < 0 ? this.tokens.length : end + 1;
  }

  skipType(): void {
    let depth = 0;
    while (this.pos < this.tokens.length) {
      const value = this.peek()!.value;
      if (depth === 0 && [",", ";", "]", "}", ")"].includes(value)) return;
      if (["(", "[", "{"].includes(value)) depth++;
      else if ([")", "]", "}"].includes(value)) depth--;
      else if (value === "<") depth++;
      else if (value === ">") depth--;
      this.pos++;
    }
  }

  parseExpression(): Expr {
    let expression = this.parsePrimary();
    for (;;) {
      if (this.at(".") || this.at("?.")) {
        this.take();
        const property = this.take();
        expression = {
          kind: "member", object: expression, property: property?.value ?? "", line: expression.line,
        };
        continue;
      }
      if (this.at("(")) {
        const args = this.parseCallArguments();
        expression = { kind: "call", callee: expression, args, line: expression.line };
        continue;
      }
      if (this.at("!")) {
        this.take();
        continue;
      }
      if (this.at("as") || this.at("satisfies")) {
        this.take();
        this.skipType();
        continue;
      }
      break;
    }
    return expression;
  }

  parseCallArguments(): Expr[] {
    const args: Expr[] = [];
    if (!this.at("(")) return args;
    this.take();
    while (this.pos < this.tokens.length && !this.at(")")) {
      if (this.at(",")) {
        this.take();
        continue;
      }
      if (this.at("...")) {
        const line = this.take()!.line;
        args.push({ kind: "spread", value: this.parseExpression(), line });
      } else {
        args.push(this.parseExpression());
      }
      if (this.at(",")) this.take();
    }
    if (this.at(")")) this.take();
    return args;
  }

  parseArray(): Expr {
    const line = this.take()!.line;
    const items: Expr[] = [];
    while (this.pos < this.tokens.length && !this.at("]")) {
      if (this.at(",")) {
        this.take();
        continue;
      }
      if (this.at("...")) {
        const spreadLine = this.take()!.line;
        items.push({ kind: "spread", value: this.parseExpression(), line: spreadLine });
      } else {
        items.push(this.parseExpression());
      }
      if (this.at(",")) this.take();
    }
    if (this.at("]")) this.take();
    return { kind: "array", items, line };
  }

  parseObject(): Expr {
    const line = this.take()!.line;
    const entries: Array<{ key?: string; value: Expr }> = [];
    while (this.pos < this.tokens.length && !this.at("}")) {
      if (this.at(",")) {
        this.take();
        continue;
      }
      if (this.at("...")) {
        this.take();
        entries.push({ value: { kind: "spread", value: this.parseExpression(), line } });
        if (this.at(",")) this.take();
        continue;
      }
      let key: string | undefined;
      if (this.at("[")) {
        this.skipBalanced("[", "]");
      } else if (this.peek()?.kind === "id" || this.peek()?.kind === "string" || this.peek()?.kind === "number") {
        key = this.take()!.value;
      } else {
        this.take();
        continue;
      }
      if (this.at(":")) {
        this.take();
        entries.push({ key, value: this.parseExpression() });
      } else if (this.at("(")) {
        this.skipBalanced("(", ")");
        if (this.at("{")) this.skipBalanced("{", "}");
        entries.push({ key, value: { kind: "unknown", line } });
      } else if (key !== undefined) {
        entries.push({ key, value: { kind: "id", name: key, line } });
      }
      if (this.at(",")) this.take();
    }
    if (this.at("}")) this.take();
    return { kind: "object", entries, line };
  }

  parseFunctionBody(): Expr {
    const line = this.peek()?.line ?? 1;
    if (!this.at("{")) return { kind: "unknown", line };
    this.take();
    let body: Expr = { kind: "unknown", line };
    let depth = 1;
    while (this.pos < this.tokens.length && depth > 0) {
      if (this.at("return")) {
        this.take();
        body = this.parseExpression();
        continue;
      }
      if (this.at("{")) {
        depth++;
        this.take();
        continue;
      }
      if (this.at("}")) {
        depth--;
        this.take();
        continue;
      }
      this.take();
    }
    return { kind: "function", body, line };
  }

  parseArrowBody(): Expr {
    return this.at("{") ? this.parseFunctionBody() : this.parseExpression();
  }

  parsePrimary(): Expr {
    const token = this.peek();
    if (!token) return { kind: "unknown", line: this.tokens.at(-1)?.line ?? 1 };
    if (token.kind === "string") {
      this.take();
      return { kind: "string", value: token.value, line: token.line };
    }
    if (token.kind === "number") {
      this.take();
      const value = Number(token.value);
      return Number.isFinite(value) ? { kind: "number", value, line: token.line } : { kind: "unknown", line: token.line };
    }
    if (token.kind === "template") {
      this.take();
      return token.value ? { kind: "string", value: token.value, line: token.line } : { kind: "unknown", line: token.line };
    }
    if (token.value === "[") return this.parseArray();
    if (token.value === "{") return this.parseObject();
    if (token.value === "(") {
      const end = this.matching("(", ")");
      if (end >= 0 && this.tokens[end + 1]?.value === "=>") {
        this.pos = end + 1;
        this.take();
        return { kind: "function", body: this.parseArrowBody(), line: token.line };
      }
      this.take();
      if (this.at(")")) {
        this.take();
        return { kind: "unknown", line: token.line };
      }
      const expression = this.parseExpression();
      let depth = 0;
      while (this.pos < this.tokens.length) {
        if (this.at("(") || this.at("[") || this.at("{")) {
          depth++;
          this.take();
        } else if (this.at(")") || this.at("]") || this.at("}")) {
          if (depth === 0) break;
          depth--;
          this.take();
        } else {
          this.take();
        }
      }
      if (this.at(")")) this.take();
      return expression;
    }
    if (token.kind === "id") {
      const value = token.value;
      this.take();
      if (value === "true" || value === "false") return { kind: "boolean", value: value === "true", line: token.line };
      if (value === "null" || value === "undefined") return { kind: "null", line: token.line };
      if (value === "import" && this.at("(")) {
        const args = this.parseCallArguments();
        return { kind: "import", specifier: args[0] ?? { kind: "unknown", line: token.line }, line: token.line };
      }
      if (value === "async") {
        if (this.at("function")) {
          this.take();
          return this.parseNamedFunction(token.line);
        }
        if (this.at("(")) {
          const end = this.matching("(", ")");
          if (end >= 0 && this.tokens[end + 1]?.value === "=>") {
            this.pos = end + 1;
            this.take();
            return { kind: "function", body: this.parseArrowBody(), line: token.line };
          }
        }
        if (this.peek()?.kind === "id" && this.peek(1)?.value === "=>") {
          this.take();
          this.take();
          return { kind: "function", body: this.parseArrowBody(), line: token.line };
        }
        return { kind: "unknown", line: token.line };
      }
      if (value === "function") return this.parseNamedFunction(token.line);
      if (this.at("=>")) {
        this.take();
        return { kind: "function", body: this.parseArrowBody(), line: token.line };
      }
      return { kind: "id", name: value, line: token.line };
    }
    this.take();
    return { kind: "unknown", line: token.line };
  }

  parseNamedFunction(line: number): Expr {
    if (this.peek()?.kind === "id" && !this.at("(")) this.take();
    if (this.at("(")) this.skipBalanced("(", ")");
    if (this.at("<")) {
      let depth = 0;
      while (this.pos < this.tokens.length) {
        if (this.at("<")) depth++;
        else if (this.at(">") && --depth === 0) {
          this.take();
          break;
        }
        this.take();
      }
    }
    if (this.at("{")) return this.parseFunctionBody();
    return { kind: "unknown", line };
  }
}

function parseImport(parser: Parser, module: ModuleInfo): void {
  parser.take();
  let typeOnly = false;
  if (parser.at("type")) {
    typeOnly = true;
    parser.take();
  }
  const entries: Array<[string, string]> = [];
  if (parser.peek()?.kind === "string") {
    parser.take();
    return;
  }
  if (parser.at("*")) {
    parser.take();
    if (parser.at("as")) parser.take();
    const local = parser.take()?.value;
    if (local) entries.push([local, "*"]);
  } else if (parser.at("{")) {
    parser.take();
    while (parser.pos < parser.tokens.length && !parser.at("}")) {
      if (parser.at(",")) {
        parser.take();
        continue;
      }
      let entryType = false;
      if (parser.at("type")) {
        entryType = true;
        parser.take();
      }
      const imported = parser.take()?.value;
      let local = imported;
      if (parser.at("as")) {
        parser.take();
        local = parser.take()?.value;
      }
      if (imported && local && !entryType && !typeOnly) entries.push([local, imported]);
      if (parser.at(",")) parser.take();
    }
    if (parser.at("}")) parser.take();
  } else if (parser.peek()?.kind === "id") {
    const local = parser.take()?.value;
    if (local && !typeOnly) entries.push([local, "default"]);
    if (parser.at(",")) {
      parser.take();
      if (parser.at("{")) {
        parser.take();
        while (parser.pos < parser.tokens.length && !parser.at("}")) {
          if (parser.at(",")) {
            parser.take();
            continue;
          }
          let entryType = false;
          if (parser.at("type")) {
            entryType = true;
            parser.take();
          }
          const imported = parser.take()?.value;
          let name = imported;
          if (parser.at("as")) {
            parser.take();
            name = parser.take()?.value;
          }
          if (imported && name && !entryType && !typeOnly) entries.push([name, imported]);
          if (parser.at(",")) parser.take();
        }
        if (parser.at("}")) parser.take();
      }
    }
  }
  while (parser.pos < parser.tokens.length && !parser.at("from") && !parser.at(";")) parser.take();
  let source: string | undefined;
  if (parser.at("from")) {
    parser.take();
    if (parser.peek()?.kind === "string") source = parser.take()!.value;
  }
  if (source === helperModule) {
    for (const [local, imported] of entries) module.bindings.set(local, { module: source, imported });
  }
}

function parsePattern(parser: Parser): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  if (parser.at("{")) {
    parser.take();
    while (parser.pos < parser.tokens.length && !parser.at("}")) {
      if (parser.at(",")) {
        parser.take();
        continue;
      }
      const imported = parser.take()?.value;
      let local = imported;
      if (parser.at(":")) {
        parser.take();
        local = parser.take()?.value;
      }
      if (imported && local) entries.push([local, imported]);
      if (parser.at(",")) parser.take();
    }
    if (parser.at("}")) parser.take();
  } else if (parser.at("[")) {
    parser.take();
    while (parser.pos < parser.tokens.length && !parser.at("]")) {
      if (parser.at(",")) {
        parser.take();
        continue;
      }
      const name = parser.take()?.value;
      if (name) entries.push([name, name]);
      if (parser.at("=")) {
        parser.take();
        parser.parseExpression();
      }
      if (parser.at(",")) parser.take();
    }
    if (parser.at("]")) parser.take();
  }
  return entries;
}

function requireModule(expression: Expr): string | undefined {
  if (expression.kind !== "call" || expression.callee.kind !== "id" || expression.callee.name !== "require") return;
  const argument = expression.args[0];
  return argument?.kind === "string" ? argument.value : undefined;
}

function skipDeclarationEnd(parser: Parser): void {
  let depth = 0;
  while (parser.pos < parser.tokens.length) {
    const value = parser.peek()!.value;
    if (depth === 0 && (value === "," || value === ";")) return;
    if (value === "(" || value === "[" || value === "{") depth++;
    else if (value === ")" || value === "]" || value === "}") {
      if (depth === 0) return;
      depth--;
    }
    parser.take();
  }
}

function parseVariableDeclaration(parser: Parser, module: ModuleInfo): void {
  for (;;) {
    const token = parser.peek();
    if (!token || token.kind !== "id" && !parser.at("{") && !parser.at("[")) break;
    if (parser.at("{") || parser.at("[")) {
      const pattern = parsePattern(parser);
      while (parser.pos < parser.tokens.length && !parser.at("=") && !parser.at(",") && !parser.at(";")) parser.take();
      if (parser.at("=")) {
        parser.take();
        const value = parser.parseExpression();
        const required = requireModule(value);
        if (required === helperModule) {
          for (const [local, imported] of pattern) module.bindings.set(local, { module: required, imported });
        }
      }
    } else {
      const name = parser.take()!.value;
      while (parser.pos < parser.tokens.length && !parser.at("=") && !parser.at(",") && !parser.at(";")) parser.take();
      if (parser.at("=")) {
        parser.take();
        const value = parser.parseExpression();
        const required = requireModule(value);
        if (required === helperModule) module.bindings.set(name, { module: required, imported: "*" });
        else module.variables.set(name, value);
      }
    }
    skipDeclarationEnd(parser);
    if (parser.at(",")) {
      parser.take();
      continue;
    }
    if (parser.at(";")) parser.take();
    break;
  }
}

function parseFunctionDeclaration(parser: Parser, module: ModuleInfo): void {
  parser.take();
  const name = parser.peek()?.kind === "id" && !parser.at("(") ? parser.take()?.value : undefined;
  if (parser.at("(")) parser.skipBalanced("(", ")");
  const body = parser.at("{") ? parser.parseFunctionBody() : { kind: "unknown" as const, line: parser.peek()?.line ?? 1 };
  if (name) module.variables.set(name, body);
}

function parseNamedExports(parser: Parser, module: ModuleInfo): void {
  parser.take();
  parser.take();
  let from: string | undefined;
  const entries: Array<[string, string]> = [];
  while (parser.pos < parser.tokens.length && !parser.at("}")) {
    if (parser.at(",")) {
      parser.take();
      continue;
    }
    const local = parser.take()?.value;
    let exported = local;
    if (parser.at("as")) {
      parser.take();
      exported = parser.take()?.value;
    }
    if (local && exported) entries.push([local, exported]);
    if (parser.at(",")) parser.take();
  }
  if (parser.at("}")) parser.take();
  if (parser.at("from")) {
    parser.take();
    if (parser.peek()?.kind === "string") from = parser.take()!.value;
  }
  if (!from) {
    const defaultEntry = entries.find(([, exported]) => exported === "default");
    if (defaultEntry) module.defaultExport = { kind: "id", name: defaultEntry[0], line: parser.peek()?.line ?? 1 };
  }
}

function parseModule(source: string): ModuleInfo {
  const parser = new Parser(tokenize(source));
  const module: ModuleInfo = { bindings: new Map(), variables: new Map() };
  while (parser.pos < parser.tokens.length) {
    const token = parser.peek()!;
    if (token.value === "import" && parser.peek(1)?.value !== "(" && parser.peek(1)?.value !== ".") {
      parseImport(parser, module);
      continue;
    }
    if (token.value === "export") {
      const next = parser.peek(1)?.value;
      if (next === "default") {
        parser.take();
        parser.take();
        module.defaultExport = parser.parseExpression();
        continue;
      }
      if (next === "{") {
        parseNamedExports(parser, module);
        continue;
      }
      if (next === "const" || next === "let" || next === "var") {
        parser.take();
        parser.take();
        parseVariableDeclaration(parser, module);
        continue;
      }
      if (next === "function") {
        parser.take();
        parseFunctionDeclaration(parser, module);
        continue;
      }
      parser.take();
      continue;
    }
    if (token.value === "const" || token.value === "let" || token.value === "var") {
      parser.take();
      parseVariableDeclaration(parser, module);
      continue;
    }
    if (token.value === "function") {
      parseFunctionDeclaration(parser, module);
      continue;
    }
    parser.take();
  }
  return module;
}

function stringValue(value: Value | undefined): string | undefined {
  return value?.type === "string" ? value.value : undefined;
}

function truthy(value: Value | undefined): boolean {
  if (!value) return false;
  if (value.type === "boolean") return value.value;
  if (value.type === "number") return value.value !== 0;
  if (value.type === "string") return value.value.length > 0;
  if (value.type === "null" || value.type === "unknown") return false;
  return true;
}

function findImport(expression: Expr): string | undefined {
  switch (expression.kind) {
    case "import": {
      const specifier = expression.specifier;
      return specifier.kind === "string" ? specifier.value : undefined;
    }
    case "call": {
      for (const candidate of [expression.callee, ...expression.args]) {
        const found = findImport(candidate);
        if (found) return found;
      }
      return;
    }
    case "member":
      return findImport(expression.object);
    case "function":
      return findImport(expression.body);
    case "array": {
      for (const item of expression.items) {
        const found = findImport(item);
        if (found) return found;
      }
      return;
    }
    case "spread":
      return findImport(expression.value);
    case "object": {
      for (const entry of expression.entries) {
        const found = findImport(entry.value);
        if (found) return found;
      }
      return;
    }
    default:
      return;
  }
}

function extensionCandidates(base: string): string[] {
  const candidates = [base];
  if (!/\.[^/.]+$/.test(base)) {
    for (const extension of [".tsx", ".ts", ".jsx", ".js", ".mdx", ".mjs", ".cjs", ".mts", ".cts"]) {
      candidates.push(base + extension);
    }
    for (const extension of [".tsx", ".ts", ".jsx", ".js", ".mdx"]) candidates.push(posix.join(base, `index${extension}`));
  }
  return candidates;
}

function resolveRouteFile(specifier: string | undefined, configPath: string, known: Set<string>): string | undefined {
  if (!specifier || specifier.includes("\\") || specifier.startsWith("/")) return;
  const clean = specifier.replace(/[?#].*$/, "");
  if (!clean) return;
  const base = posix.normalize(posix.join(posix.dirname(configPath), clean));
  if (base === ".." || base.startsWith("../")) return;
  for (const candidate of extensionCandidates(base)) {
    if (known.has(candidate)) return candidate;
  }
  // The config is still a declaration: report a safe relative path even if the index is stale.
  return base;
}

function joinRoutePath(parent: string, child: string | undefined): string {
  if (child === undefined || child === "") return parent;
  const parts = [...parent.split("/"), ...child.split("/")].filter(Boolean);
  return parts.length ? `/${parts.join("/")}` : "/";
}

function normalizeRoutePath(route: string): string {
  const value = `/${route.split("/").filter(Boolean).join("/")}`;
  return value === "/" ? value : value.replace(/\/+$/, "");
}

function evaluate(expression: Expr, module: ModuleInfo, configPath: string, known: Set<string>,
  cache: Map<Expr, Value>, visiting: Set<Expr>): Value {
  const cached = cache.get(expression);
  if (cached) return cached;
  if (visiting.has(expression)) return { type: "unknown" };
  visiting.add(expression);
  let value: Value;
  switch (expression.kind) {
    case "string":
      value = { type: "string", value: expression.value };
      break;
    case "number":
      value = { type: "number", value: expression.value };
      break;
    case "boolean":
      value = { type: "boolean", value: expression.value };
      break;
    case "null":
      value = { type: "null" };
      break;
    case "id": {
      const binding = module.bindings.get(expression.name);
      if (binding) {
        value = binding.imported === "*"
          ? { type: "namespace", module: binding.module }
          : { type: "helper", module: binding.module, name: binding.imported };
      } else {
        const variable = module.variables.get(expression.name);
        value = variable ? evaluate(variable, module, configPath, known, cache, visiting) : { type: "unknown" };
      }
      break;
    }
    case "array": {
      const items: Value[] = [];
      for (const item of expression.items) {
        const itemValue = evaluate(item, module, configPath, known, cache, visiting);
        if (itemValue.type === "array") items.push(...itemValue.items);
        else items.push(itemValue);
      }
      value = { type: "array", items };
      break;
    }
    case "spread": {
      value = evaluate(expression.value, module, configPath, known, cache, visiting);
      break;
    }
    case "object": {
      const properties = new Map<string, Value>();
      for (const entry of expression.entries) {
        const entryValue = evaluate(entry.value, module, configPath, known, cache, visiting);
        if (entryValue.type === "object" && entry.key === undefined) {
          for (const [key, item] of entryValue.properties) properties.set(key, item);
        } else if (entry.key !== undefined) {
          properties.set(entry.key, entryValue);
        }
      }
      const lazy = properties.get("lazy");
      const importPath = lazy?.type === "function" ? findImport(lazy.body) : undefined;
      if (importPath) properties.set("__lazyFile", { type: "string", value: importPath });
      value = { type: "object", properties, line: expression.line };
      break;
    }
    case "member": {
      const object = evaluate(expression.object, module, configPath, known, cache, visiting);
      value = object.type === "namespace"
        ? { type: "helper", module: object.module, name: expression.property }
        : { type: "unknown" };
      break;
    }
    case "function":
      value = { type: "function", body: expression.body };
      break;
    case "import": {
      const specifier = evaluate(expression.specifier, module, configPath, known, cache, visiting);
      value = specifier.type === "string"
        ? { type: "string", value: specifier.value }
        : { type: "unknown" };
      break;
    }
    case "call": {
      const callee = evaluate(expression.callee, module, configPath, known, cache, visiting);
      if (callee.type === "helper") {
        const arg = (index: number) => expression.args[index]
          ? evaluate(expression.args[index], module, configPath, known, cache, visiting)
          : undefined;
        const file = (index: number) => resolveRouteFile(stringValue(arg(index)), configPath, known);
        const children = (index: number) => toNodes(arg(index), module, configPath, known, cache, visiting);
        const line = expression.line;
        if (callee.name === "index") {
          value = { type: "routes", nodes: [{ file: file(0), index: true, layout: false, group: false, children: children(1), line }] };
        } else if (callee.name === "route") {
          value = {
            type: "routes",
            nodes: [{
              path: stringValue(arg(0)), file: file(1), index: false, layout: false, group: false,
              children: children(2), line,
            }],
          };
        } else if (callee.name === "layout") {
          value = {
            type: "routes",
            nodes: [{
              file: file(0), index: false, layout: true, group: false, children: children(1), line,
            }],
          };
        } else if (callee.name === "prefix" || callee.name === "relative") {
          value = {
            type: "routes",
            nodes: [{
              path: stringValue(arg(0)), index: false, layout: false, group: true,
              children: children(1), line,
            }],
          };
        } else {
          value = { type: "unknown" };
        }
      } else if (callee.type === "function") {
        value = evaluate(callee.body, module, configPath, known, cache, visiting);
      } else {
        value = { type: "unknown" };
      }
      break;
    }
    default:
      value = { type: "unknown" };
  }
  visiting.delete(expression);
  cache.set(expression, value);
  return value;
}

function toNodes(value: Value | undefined, module: ModuleInfo, configPath: string, known: Set<string>,
  cache: Map<Expr, Value>, visiting: Set<Expr>): RouteNode[] {
  if (!value) return [];
  if (value.type === "routes") return value.nodes;
  if (value.type === "array") {
    return value.items.flatMap(item => toNodes(item, module, configPath, known, cache, visiting));
  }
  if (value.type === "object") {
    const properties = value.properties;
    const hasShape = ["path", "file", "lazy", "index", "children"].some(key => properties.has(key));
    if (!hasShape) return [];
    const explicitFile = stringValue(properties.get("file"));
    const lazyImport = stringValue(properties.get("__lazyFile"));
    const file = resolveRouteFile(explicitFile ?? lazyImport, configPath, known);
    const childValue = properties.get("children");
    const children = toNodes(childValue, module, configPath, known, cache, visiting);
    return [{
      path: stringValue(properties.get("path")),
      file,
      index: truthy(properties.get("index")),
      layout: false,
      group: !file && !truthy(properties.get("index")),
      children,
      line: value.line,
    }];
  }
  return [];
}

function flatten(nodes: RouteNode[], parent: string, output: FrameworkRoute[]): void {
  for (const node of nodes) {
    const routePath = node.path === undefined ? parent : joinRoutePath(parent, node.path);
    if (node.group) {
      flatten(node.children, routePath, output);
      continue;
    }
    if (node.layout) {
      flatten(node.children, parent, output);
      continue;
    }
    if (node.index) {
      if (node.file) {
        output.push({
          framework, route: normalizeRoutePath(parent), file: node.file, line: node.line, kind: "page",
        });
      }
      flatten(node.children, parent, output);
      continue;
    }
    if (node.file) {
      output.push({
        framework, route: normalizeRoutePath(routePath), file: node.file, line: node.line, kind: "page",
      });
    }
    flatten(node.children, routePath, output);
  }
}

function routesFromConfig(source: string, configPath: string, known: Set<string>): FrameworkRoute[] {
  const module = parseModule(source);
  if (!module.defaultExport) return [];
  const cache = new Map<Expr, Value>();
  const visiting = new Set<Expr>();
  let value = evaluate(module.defaultExport, module, configPath, known, cache, visiting);
  if (value.type === "function") value = evaluate(value.body, module, configPath, known, cache, visiting);
  const nodes = toNodes(value, module, configPath, known, cache, visiting);
  const output: FrameworkRoute[] = [];
  flatten(nodes, "", output);
  return output;
}

async function canonicalRoot(root: string): Promise<string | undefined> {
  try {
    return await realpath(path.resolve(root));
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
}

/** Reads an ordinary in-root regular file. Symbolic links are skipped. */
async function readConfig(root: string, file: string): Promise<string | undefined> {
  if (path.isAbsolute(file) || file.includes("\\") || file.split("/").includes("..")) return;
  const absolute = path.resolve(root, file);
  if (!inside(root, absolute)) return;
  try {
    if (!(await lstat(absolute)).isFile()) return;
    const real = await realpath(absolute);
    if (!inside(root, real)) return;
    return await readFile(real, "utf8");
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
}

/**
 * React Router v7 framework-mode routes from the app/routes.ts config.
 * Understands the @react-router/dev/routes helpers for index, nested, layout,
 * prefix, relative and lazy entries. Runtime-computed route configs are skipped.
 */
export async function reactRouterRoutes(root: string, files: FileEntry[]): Promise<FrameworkRoute[]> {
  const base = await canonicalRoot(root);
  if (!base) return [];
  const known = new Set<string>();
  const configs = new Set<string>();
  for (const entry of files) {
    const relative = relativePath(entry.path);
    if (!relative) continue;
    known.add(relative);
    if (configBasename.test(posix.basename(relative)) ||
        entry.imports?.includes(helperModule)) {
      const extension = posix.extname(relative);
      if (scriptExtensions.has(extension)) configs.add(relative);
    }
  }
  const routes: FrameworkRoute[] = [];
  for (const config of [...configs].sort()) {
    const source = await readConfig(base, config);
    if (source === undefined || !source.includes(helperModule)) continue;
    routes.push(...routesFromConfig(source, config, known));
  }
  const unique = new Map<string, FrameworkRoute>();
  for (const route of routes) {
    unique.set([route.framework, route.kind, route.route, route.file, route.line ?? 0].join("|"), route);
  }
  return [...unique.values()].sort((a, b) =>
    a.route.localeCompare(b.route) || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
}
