export const helperModule = "@react-router/dev/routes";

type TokenKind = "id" | "string" | "number" | "punct" | "template";
type Token = { value: string; kind: TokenKind; line: number };

export type Expr =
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

type Binding = { module: string; imported: string };
export type ModuleInfo = {
  bindings: Map<string, Binding>;
  variables: Map<string, Expr>;
  defaultExport?: Expr;
};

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

function readQuoted(source: string, index: number, line: number): { token: Token; next: number; lines: number } {
  const quote = source[index];
  const startLine = line;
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
  let lines = 0;
  for (const item of source.slice(index, cursor)) if (item === "\n") lines++;
  return {
    token: { value: interpolated ? "" : value, kind: quote === "`" ? "template" : "string", line: startLine },
    next: cursor,
    lines,
  };
}

function skipTrivia(source: string, index: number): number {
  const char = source[index];
  if (/\s/.test(char)) return index + 1;
  if (index === 0 && char === "#" && source[1] === "!") {
    const end = source.indexOf("\n", index);
    return end < 0 ? source.length : end;
  }
  if (char === "/" && source[index + 1] === "/") {
    const end = source.indexOf("\n", index);
    return end < 0 ? source.length : end;
  }
  if (char === "/" && source[index + 1] === "*") {
    const end = source.indexOf("*/", index + 2);
    return end < 0 ? source.length : end + 2;
  }
  return -1;
}

function readWord(source: string, index: number, pattern: RegExp): number {
  let cursor = index;
  while (cursor < source.length && pattern.test(source[cursor])) cursor++;
  return cursor;
}

const punctuation = ["...", "=>", "?.", "??", "==", "!=", "&&", "||", "++", "--", "+=", "-="];

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let line = 1;
  while (index < source.length) {
    const trivia = skipTrivia(source, index);
    if (trivia >= 0) {
      for (const char of source.slice(index, trivia)) if (char === "\n") line++;
      index = trivia;
      continue;
    }
    const char = source[index];
    if (char === '"' || char === "'" || char === "`") {
      const quoted = readQuoted(source, index, line);
      tokens.push(quoted.token);
      line += quoted.lines;
      index = quoted.next;
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      const end = readWord(source, index, /[\w$]/);
      tokens.push({ value: source.slice(index, end), kind: "id", line });
      index = end;
      continue;
    }
    if (/\d/.test(char)) {
      const end = readWord(source, index, /[\w.]/);
      tokens.push({ value: source.slice(index, end), kind: "number", line });
      index = end;
      continue;
    }
    const punct = punctuation.find(item => source.startsWith(item, index));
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
    if (token.value === "(") return this.parseParenthesized(token.line);
    this.take();
    if (token.kind === "id") return this.parseIdentifier(token);
    return { kind: "unknown", line: token.line };
  }

  private parseParenthesized(line: number): Expr {
    const arrow = this.parseParenthesizedArrow(line);
    if (arrow) return arrow;
    this.take();
    if (this.at(")")) {
      this.take();
      return { kind: "unknown", line };
    }
    const expression = this.parseExpression();
    let depth = 0;
    while (this.pos < this.tokens.length) {
      const value = this.peek()!.value;
      if (value === "(" || value === "[" || value === "{") depth++;
      else if (value === ")" || value === "]" || value === "}") {
        if (depth === 0) break;
        depth--;
      }
      this.take();
    }
    if (this.at(")")) this.take();
    return expression;
  }

  private parseParenthesizedArrow(line: number): Expr | undefined {
    const end = this.matching("(", ")");
    if (end < 0 || this.tokens[end + 1]?.value !== "=>") return;
    this.pos = end + 2;
    return { kind: "function", body: this.parseArrowBody(), line };
  }

  private parseIdentifier({ value, line }: Token): Expr {
    if (value === "true" || value === "false") return { kind: "boolean", value: value === "true", line };
    if (value === "null" || value === "undefined") return { kind: "null", line };
    if (value === "import" && this.at("(")) {
      const [specifier] = this.parseCallArguments();
      return { kind: "import", specifier: specifier ?? { kind: "unknown", line }, line };
    }
    if (value === "async") return this.parseAsyncFunction(line);
    if (value === "function") return this.parseNamedFunction(line);
    if (this.at("=>")) {
      this.take();
      return { kind: "function", body: this.parseArrowBody(), line };
    }
    return { kind: "id", name: value, line };
  }

  private parseAsyncFunction(line: number): Expr {
    if (this.at("function")) {
      this.take();
      return this.parseNamedFunction(line);
    }
    if (this.at("(")) {
      const arrow = this.parseParenthesizedArrow(line);
      if (arrow) return arrow;
    }
    if (this.peek()?.kind === "id" && this.peek(1)?.value === "=>") {
      this.take();
      this.take();
      return { kind: "function", body: this.parseArrowBody(), line };
    }
    return { kind: "unknown", line };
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

function parseNamedImports(parser: Parser, typeOnly: boolean): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  parser.take();
  while (parser.pos < parser.tokens.length && !parser.at("}")) {
    if (parser.at(",")) {
      parser.take();
      continue;
    }
    const entryType = parser.at("type");
    if (entryType) parser.take();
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
  return entries;
}

function parseImport(parser: Parser, module: ModuleInfo): void {
  parser.take();
  const typeOnly = parser.at("type");
  if (typeOnly) parser.take();
  if (parser.peek()?.kind === "string") {
    parser.take();
    return;
  }

  const entries: Array<[string, string]> = [];
  if (parser.at("*")) {
    parser.take();
    if (parser.at("as")) parser.take();
    const local = parser.take()?.value;
    if (local) entries.push([local, "*"]);
  } else if (parser.at("{")) {
    entries.push(...parseNamedImports(parser, typeOnly));
  } else if (parser.peek()?.kind === "id") {
    const local = parser.take()?.value;
    if (local && !typeOnly) entries.push([local, "default"]);
    if (parser.at(",")) {
      parser.take();
      if (parser.at("{")) entries.push(...parseNamedImports(parser, typeOnly));
    }
  }
  while (parser.pos < parser.tokens.length && !parser.at("from") && !parser.at(";")) parser.take();
  if (!parser.at("from")) return;
  parser.take();
  const source = parser.peek()?.kind === "string" ? parser.take()!.value : undefined;
  if (source !== helperModule) return;
  for (const [local, imported] of entries) module.bindings.set(local, { module: source, imported });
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

function parseVariableEntry(parser: Parser, module: ModuleInfo, name: string): void {
  while (parser.pos < parser.tokens.length && !parser.at("=") && !parser.at(",") && !parser.at(";")) parser.take();
  if (!parser.at("=")) return;
  parser.take();
  const value = parser.parseExpression();
  const required = requireModule(value);
  if (required === helperModule) module.bindings.set(name, { module: required, imported: "*" });
  else module.variables.set(name, value);
}

function parseDestructuredEntry(parser: Parser, module: ModuleInfo): void {
  const pattern = parsePattern(parser);
  while (parser.pos < parser.tokens.length && !parser.at("=") && !parser.at(",") && !parser.at(";")) parser.take();
  if (!parser.at("=")) return;
  parser.take();
  const value = parser.parseExpression();
  const required = requireModule(value);
  if (required !== helperModule) return;
  for (const [local, imported] of pattern) module.bindings.set(local, { module: required, imported });
}

function parseVariableDeclaration(parser: Parser, module: ModuleInfo): void {
  for (;;) {
    const token = parser.peek();
    if (!token || token.kind !== "id" && !parser.at("{") && !parser.at("[")) break;
    if (parser.at("{") || parser.at("[")) parseDestructuredEntry(parser, module);
    else parseVariableEntry(parser, module, parser.take()!.value);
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

export function parseModule(source: string): ModuleInfo {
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
