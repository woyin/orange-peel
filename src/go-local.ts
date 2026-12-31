import { maskGo } from "./analyzer.ts";
import { isTestFile } from "./health.ts";
import type { FileEntry } from "./types.ts";

/**
 * Local Go names that can participate in same-package file edges.
 *
 * The scan is intentionally syntactic: it keeps identifiers that could refer to
 * package-level declarations in another file of the same package and drops
 * comments, string/rune contents, imports, declarations, selector members and
 * obvious local bindings. It never reads from disk.
 */

const GO_KEYWORDS = new Set([
  "break", "default", "func", "interface", "select", "case", "defer", "go", "map", "struct",
  "chan", "else", "goto", "package", "switch", "const", "fallthrough", "if", "range", "type",
  "continue", "for", "import", "return", "var",
]);

const GO_PREDECLARED = new Set([
  "any", "bool", "byte", "comparable", "complex64", "complex128", "error", "float32", "float64",
  "int", "int8", "int16", "int32", "int64", "rune", "string", "uint", "uint8", "uint16",
  "uint32", "uint64", "uintptr", "true", "false", "iota", "nil", "append", "cap", "clear",
  "close", "complex", "copy", "delete", "imag", "len", "make", "max", "min", "new", "panic",
  "print", "println", "real", "recover",
]);

const TYPE_KEYWORDS = new Set(["map", "chan", "func", "struct", "interface"]);

const GO_TOKEN = /\r?\n|:=|\.\.\.|<-|==|!=|<=|>=|&&|\|\||\+\+|--|[-+*/%&|^]=|[\p{L}_][\p{L}\p{N}_]*|\d[\p{L}\p{N}_.]*|\S/gu;

interface Token {
  value: string;
  word: boolean;
  keyword: boolean;
}

function tokenize(text: string, literals: Uint8Array): Token[] {
  const tokens: Token[] = [];
  for (const match of text.matchAll(GO_TOKEN)) {
    const index = match.index ?? 0;
    if (literals[index]) continue;
    const raw = match[0];
    const value = raw === "\r\n" ? "\n" : raw;
    const word = /^[\p{L}_]/u.test(value);
    tokens.push({ value, word, keyword: word && GO_KEYWORDS.has(value) });
  }
  return tokens;
}

function collectImportNames(text: string, literals: Uint8Array): Set<string> {
  const names = new Set<string>();
  const pattern = /\bimport\b[ \t]*(?:\(([\s\S]*?)\)|([^\n;]*))/g;
  for (const match of text.matchAll(pattern)) {
    if (literals[match.index ?? 0]) continue;
    const body = match[1] ?? match[2] ?? "";
    for (const spec of body.matchAll(/(?:([A-Za-z_.]\w*)[ \t]+)?(?:"([^"\n]*)"|`([^`]*)`)/g)) {
      const alias = spec[1];
      if (alias === "_" || alias === ".") continue;
      if (alias) { names.add(alias); continue; }
      const path = spec[2] ?? spec[3] ?? "";
      const base = path.replace(/^.*\//, "").replace(/\.v\d+$/, "");
      if (/^[A-Za-z_]\w*$/.test(base)) names.add(base);
    }
  }
  return names;
}

class GoLocalScanner {
  private readonly tokens: Token[];
  private readonly importNames: Set<string>;
  private readonly ignored = new Set<number>();
  private readonly declared = new Set<string>();
  private readonly refs = new Set<string>();

  constructor(tokens: Token[], importNames: Set<string>) {
    this.tokens = tokens;
    this.importNames = importNames;
  }

  run(): void {
    this.scan(0, this.tokens.length, [], true);
  }

  result(): string[] {
    const names: string[] = [];
    for (const name of this.refs) {
      if (name === "_" || this.declared.has(name) || this.importNames.has(name)) continue;
      if (GO_KEYWORDS.has(name) || GO_PREDECLARED.has(name)) continue;
      names.push(name);
    }
    return names.sort();
  }

  private nextNonNewline(from: number, to: number): number {
    let i = from;
    while (i < to && this.tokens[i].value === "\n") i++;
    return i;
  }

  private matchDelimiter(index: number, to: number, open: string, close: string): number {
    let depth = 0;
    for (let i = index; i < to; i++) {
      const value = this.tokens[i].value;
      if (value === open) depth++;
      else if (value === close) {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  private splitEntries(from: number, to: number): Array<[number, number]> {
    const entries: Array<[number, number]> = [];
    let depth = 0;
    let start = from;
    for (let i = from; i < to; i++) {
      const value = this.tokens[i].value;
      if (value === "(" || value === "[" || value === "{") depth++;
      else if (value === ")" || value === "]" || value === "}") { if (depth > 0) depth--; }
      else if (depth === 0 && value === ",") {
        entries.push([start, i]);
        start = i + 1;
      }
    }
    entries.push([start, to]);
    return entries;
  }

  private splitStatements(from: number, to: number): Array<[number, number]> {
    const entries: Array<[number, number]> = [];
    let depth = 0;
    let start = from;
    for (let i = from; i < to; i++) {
      const value = this.tokens[i].value;
      if (value === "(" || value === "[" || value === "{") depth++;
      else if (value === ")" || value === "]" || value === "}") { if (depth > 0) depth--; }
      else if (depth === 0 && (value === "\n" || value === ";")) {
        if (i > start) entries.push([start, i]);
        start = i + 1;
      }
    }
    if (start < to) entries.push([start, to]);
    return entries;
  }

  private statementEnd(from: number, to: number): number {
    let depth = 0;
    for (let i = from; i < to; i++) {
      const value = this.tokens[i].value;
      if (value === "(" || value === "[" || value === "{") depth++;
      else if (value === ")" || value === "]" || value === "}") { if (depth > 0) depth--; }
      else if (depth === 0 && (value === "\n" || value === ";")) return i;
    }
    return to;
  }

  private isShadowed(scopes: Set<string>[], name: string): boolean {
    return scopes.some(scope => scope.has(name));
  }

  /** True when the identifier at `index` is part of a short-declaration left side. */
  private isShortDeclLhs(index: number, to: number): boolean {
    let i = index + 1;
    while (i < to) {
      const value = this.tokens[i].value;
      if (value === ",") { i++; continue; }
      if (this.tokens[i].word && !this.tokens[i].keyword) { i++; continue; }
      break;
    }
    return this.tokens[i]?.value === ":=";
  }

  private canStartType(index: number, to: number): boolean {
    if (index >= to) return false;
    const token = this.tokens[index];
    if (token.word) return !token.keyword || TYPE_KEYWORDS.has(token.value);
    return token.value === "*" || token.value === "[" || token.value === "(" || token.value === "<-" || token.value === "...";
  }

  private parseTypeEnd(index: number, to: number): number {
    if (index >= to) return index;
    const token = this.tokens[index];
    const value = token.value;
    if (value === "*" || value === "...") return this.parseTypeEnd(index + 1, to);
    if (value === "(") {
      const close = this.matchDelimiter(index, to, "(", ")");
      return close < 0 ? to : close + 1;
    }
    if (value === "[") {
      const close = this.matchDelimiter(index, to, "[", "]");
      return close < 0 ? to : this.parseTypeEnd(close + 1, to);
    }
    if (value === "map") {
      const close = this.matchDelimiter(index + 1, to, "[", "]");
      return close < 0 ? to : this.parseTypeEnd(close + 1, to);
    }
    if (value === "chan") {
      let next = index + 1;
      if (this.tokens[next]?.value === "<-") next++;
      return this.parseTypeEnd(next, to);
    }
    if (value === "<-") {
      let next = index + 1;
      if (this.tokens[next]?.value === "chan") next++;
      return this.parseTypeEnd(next, to);
    }
    if (value === "func") {
      let next = index + 1;
      if (this.tokens[next]?.value === "[") {
        const close = this.matchDelimiter(next, to, "[", "]");
        if (close > 0) next = close + 1;
      }
      if (this.tokens[next]?.value === "(") {
        const close = this.matchDelimiter(next, to, "(", ")");
        if (close > 0) next = close + 1;
      }
      if (next < to && this.canStartType(next, to)) next = this.parseTypeEnd(next, to);
      return next;
    }
    if (value === "struct" || value === "interface") {
      if (this.tokens[index + 1]?.value === "{") {
        const close = this.matchDelimiter(index + 1, to, "{", "}");
        return close < 0 ? to : close + 1;
      }
      return index + 1;
    }
    if (token.word && !token.keyword) {
      let next = index + 1;
      while (this.tokens[next]?.value === "." && this.tokens[next + 1]?.word) next += 2;
      if (this.tokens[next]?.value === "[") {
        const close = this.matchDelimiter(next, to, "[", "]");
        if (close > 0) next = close + 1;
      }
      return next;
    }
    return index + 1;
  }

  private parseParamList(from: number, to: number): number[] {
    const names: number[] = [];
    let pending: number[] = [];
    for (const [start, end] of this.splitEntries(from, to)) {
      const sig: number[] = [];
      for (let i = start; i < end; i++) {
        const value = this.tokens[i].value;
        if (value !== "\n" && value !== ";") sig.push(i);
      }
      if (!sig.length) continue;
      const first = this.tokens[sig[0]];
      if (sig.length === 1) {
        if (first.word && !first.keyword) pending.push(sig[0]);
        else pending = [];
        continue;
      }
      let named = false;
      if (first.word && !first.keyword) {
        const second = this.tokens[sig[1]];
        if (second.value === ".") named = false;
        else if (second.value === "[") {
          let depth = 0;
          let close = -1;
          for (let p = 1; p < sig.length; p++) {
            const value = this.tokens[sig[p]].value;
            if (value === "[") depth++;
            else if (value === "]") {
              depth--;
              if (depth === 0) { close = p; break; }
            }
          }
          named = close >= 0 && close < sig.length - 1;
        } else {
          named = true;
        }
      }
      if (named) {
        for (const index of pending) {
          this.ignored.add(index);
          names.push(index);
        }
        pending = [];
        this.ignored.add(sig[0]);
        names.push(sig[0]);
      } else {
        pending = [];
      }
    }
    return names;
  }

  private parseSignature(start: number, to: number, scopes: Set<string>[], tpScope: Set<string>): { end: number; names: number[] } {
    const names: number[] = [];
    if (this.tokens[start]?.value !== "(") return { end: start, names };
    const close = this.matchDelimiter(start, to, "(", ")");
    if (close < 0) return { end: to, names };
    const params = this.parseParamList(start + 1, close);
    names.push(...params);
    this.scan(start + 1, close, [...scopes, tpScope], false);
    let end = close + 1;
    if (end < to && this.canStartType(end, to)) {
      if (this.tokens[end].value === "(") {
        const resultClose = this.matchDelimiter(end, to, "(", ")");
        if (resultClose > 0) {
          const results = this.parseParamList(end + 1, resultClose);
          names.push(...results);
          this.scan(end + 1, resultClose, [...scopes, tpScope], false);
          end = resultClose + 1;
        }
      } else {
        const typeEnd = this.parseTypeEnd(end, to);
        this.scan(end, Math.min(typeEnd, to), [...scopes, tpScope], false);
        end = Math.min(typeEnd, to);
      }
    }
    return { end, names };
  }

  private parseFunc(index: number, to: number, scopes: Set<string>[], topLevel: boolean): number {
    let next = this.nextNonNewline(index + 1, to);
    let receiver: { open: number; close: number } | undefined;
    if (this.tokens[next]?.value === "(") {
      const close = this.matchDelimiter(next, to, "(", ")");
      const after = close + 1;
      const afterToken = this.tokens[after];
      if (afterToken?.word && !afterToken.keyword) {
        const afterName = this.tokens[after + 1]?.value;
        if (afterName === "(" || afterName === "[") {
          receiver = { open: next, close };
          next = after;
        }
      }
    }
    let nameIndex = -1;
    if (this.tokens[next]?.word && !this.tokens[next].keyword) {
      const following = this.tokens[next + 1]?.value;
      if (receiver || following === "(" || following === "[") {
        nameIndex = next;
        next++;
      }
    }
    const tpNames: number[] = [];
    const tpScope = new Set<string>();
    if (this.tokens[next]?.value === "[") {
      const close = this.matchDelimiter(next, to, "[", "]");
      if (close > 0) {
        tpNames.push(...this.parseParamList(next + 1, close));
        for (const idx of tpNames) tpScope.add(this.tokens[idx].value);
        this.scan(next + 1, close, [...scopes, tpScope], false);
        next = close + 1;
      }
    }
    const receiverNames: number[] = [];
    if (receiver) {
      receiverNames.push(...this.parseParamList(receiver.open + 1, receiver.close));
      this.scan(receiver.open + 1, receiver.close, scopes, false);
    }
    let end = next;
    let paramNames: number[] = [];
    if (this.tokens[next]?.value === "(") {
      const signature = this.parseSignature(next, to, scopes, tpScope);
      paramNames = signature.names;
      end = signature.end;
    }
    if (nameIndex >= 0) {
      this.ignored.add(nameIndex);
      if (!receiver && topLevel) this.declared.add(this.tokens[nameIndex].value);
    }
    if (this.tokens[end]?.value === "{") {
      const close = this.matchDelimiter(end, to, "{", "}");
      if (close > 0) {
        const funcScope = new Set<string>(tpScope);
        for (const idx of [...receiverNames, ...paramNames]) funcScope.add(this.tokens[idx].value);
        this.scan(end + 1, close, [...scopes, funcScope], false);
        return close + 1;
      }
    }
    return end;
  }

  private collectLeadingNames(from: number, to: number): number[] {
    const names: number[] = [];
    let i = from;
    while (i < to && (this.tokens[i].value === "\n" || this.tokens[i].value === ";")) i++;
    if (i >= to || !this.tokens[i].word || this.tokens[i].keyword) return names;
    names.push(i);
    i++;
    while (i < to) {
      if (this.tokens[i].value !== ",") break;
      let next = i + 1;
      while (next < to && this.tokens[next].value === "\n") next++;
      if (next >= to || !this.tokens[next].word || this.tokens[next].keyword) break;
      names.push(next);
      i = next + 1;
    }
    return names;
  }

  private recordDeclarations(indices: number[], scopes: Set<string>[], topLevel: boolean): void {
    const scope = scopes[scopes.length - 1];
    for (const index of indices) {
      const name = this.tokens[index].value;
      if (topLevel) this.declared.add(name);
      else scope?.add(name);
    }
  }

  private parseVarConst(index: number, to: number, scopes: Set<string>[], topLevel: boolean): number {
    const next = this.nextNonNewline(index + 1, to);
    if (this.tokens[next]?.value === "(") {
      const close = this.matchDelimiter(next, to, "(", ")");
      if (close < 0) return to;
      const names: number[] = [];
      for (const [start, end] of this.splitStatements(next + 1, close)) {
        const found = this.collectLeadingNames(start, end);
        for (const idx of found) {
          this.ignored.add(idx);
          names.push(idx);
        }
      }
      this.scan(next + 1, close, scopes, false);
      this.recordDeclarations(names, scopes, topLevel);
      return close + 1;
    }
    const end = this.statementEnd(next, to);
    const names = this.collectLeadingNames(next, end);
    for (const idx of names) this.ignored.add(idx);
    this.scan(next, end, scopes, false);
    this.recordDeclarations(names, scopes, topLevel);
    return end;
  }

  private parseTypeEntry(from: number, to: number, scopes: Set<string>[], topLevel: boolean): void {
    let i = from;
    while (i < to && (this.tokens[i].value === "\n" || this.tokens[i].value === ";")) i++;
    if (i >= to || !this.tokens[i].word || this.tokens[i].keyword) return;
    const nameIndex = i;
    this.ignored.add(nameIndex);
    let next = nameIndex + 1;
    const tpScope = new Set<string>();
    if (this.tokens[next]?.value === "[") {
      const close = this.matchDelimiter(next, to, "[", "]");
      if (close > 0) {
        const tpNames = this.parseParamList(next + 1, close);
        for (const idx of tpNames) tpScope.add(this.tokens[idx].value);
        this.scan(next + 1, close, [...scopes, tpScope], false);
        next = close + 1;
      }
    }
    this.scan(next, to, [...scopes, tpScope], false);
    if (topLevel) this.declared.add(this.tokens[nameIndex].value);
    else scopes[scopes.length - 1]?.add(this.tokens[nameIndex].value);
  }

  private parseTypeDecl(index: number, to: number, scopes: Set<string>[], topLevel: boolean): number {
    const next = this.nextNonNewline(index + 1, to);
    if (this.tokens[next]?.value === "(") {
      const close = this.matchDelimiter(next, to, "(", ")");
      if (close < 0) return to;
      for (const [start, end] of this.splitStatements(next + 1, close)) {
        this.parseTypeEntry(start, end, scopes, topLevel);
      }
      return close + 1;
    }
    const end = this.statementEnd(next, to);
    this.parseTypeEntry(next, end, scopes, topLevel);
    return end;
  }

  private parseTypeBody(kind: "struct" | "interface", from: number, to: number, scopes: Set<string>[]): void {
    const innerScopes = [...scopes, new Set<string>()];
    for (const [start, end] of this.splitStatements(from, to)) {
      if (kind === "struct") {
        this.parseParamList(start, end);
        this.scan(start, end, innerScopes, false);
        continue;
      }
      let first = start;
      while (first < end && this.tokens[first].value === "\n") first++;
      if (first < end && this.tokens[first].word && !this.tokens[first].keyword) {
        let second = first + 1;
        while (second < end && this.tokens[second].value === "\n") second++;
        if (second < end && this.tokens[second].value === "(") {
          this.ignored.add(first);
          this.parseSignature(second, end, innerScopes, new Set<string>());
          continue;
        }
      }
      this.scan(start, end, innerScopes, false);
    }
  }

  private scan(from: number, to: number, scopes: Set<string>[], topLevel: boolean): void {
    let inCase = false;
    let i = from;
    while (i < to) {
      const token = this.tokens[i];
      const value = token.value;
      if (token.keyword) {
        if (value === "func") {
          i = this.parseFunc(i, to, scopes, topLevel);
          continue;
        }
        if (value === "type") {
          let previous = i - 1;
          while (previous >= 0 && this.tokens[previous].value === "\n") previous--;
          if (previous >= 0 && this.tokens[previous].value === ".") {
            i++;
            continue;
          }
          i = this.parseTypeDecl(i, to, scopes, topLevel);
          continue;
        }
        if (value === "var" || value === "const") {
          i = this.parseVarConst(i, to, scopes, topLevel);
          continue;
        }
        if (value === "package") {
          const next = this.nextNonNewline(i + 1, to);
          if (next < to && this.tokens[next].word) this.ignored.add(next);
          i = next + 1;
          continue;
        }
        if (value === "struct" || value === "interface") {
          const next = this.nextNonNewline(i + 1, to);
          if (this.tokens[next]?.value === "{") {
            const close = this.matchDelimiter(next, to, "{", "}");
            if (close > 0) {
              this.parseTypeBody(value, next + 1, close, scopes);
              i = close + 1;
              continue;
            }
          }
          i++;
          continue;
        }
        if (value === "case" || value === "default") inCase = true;
        if (value === ":") inCase = false;
        i++;
        continue;
      }
      if (value === "{") {
        const close = this.matchDelimiter(i, to, "{", "}");
        if (close < 0) { i = to; break; }
        this.scan(i + 1, close, [...scopes, new Set<string>()], false);
        i = close + 1;
        continue;
      }
      if (value === ":=") {
        const names: number[] = [];
        let k = i - 1;
        while (k >= from) {
          const item = this.tokens[k];
          if (item.value === "\n") break;
          if (item.value === ",") { k--; continue; }
          if (item.word && !item.keyword) {
            names.push(k);
            k--;
            continue;
          }
          break;
        }
        const scope = scopes[scopes.length - 1];
        for (const idx of names) {
          this.ignored.add(idx);
          scope?.add(this.tokens[idx].value);
        }
        i++;
        continue;
      }
      if (value === ":") {
        if (inCase) inCase = false;
        i++;
        continue;
      }
      if (token.word) {
        if (value === "_" || this.ignored.has(i)) { i++; continue; }
        let previous = i - 1;
        while (previous >= 0 && this.tokens[previous].value === "\n") previous--;
        if (previous >= 0 && this.tokens[previous].value === ".") { i++; continue; }
        let next = i + 1;
        while (next < to && this.tokens[next].value === "\n") next++;
        if (!inCase && this.tokens[next]?.value === ":") {
          let previousNonNewline = i - 1;
          while (previousNonNewline >= 0 && this.tokens[previousNonNewline].value === "\n") previousNonNewline--;
          const previousValue = previousNonNewline >= 0 ? this.tokens[previousNonNewline].value : "";
          if (previousValue !== "[" && previousValue !== ":") { i++; continue; }
        }
        if (!this.isShortDeclLhs(i, to) && !this.isShadowed(scopes, value)) this.refs.add(value);
        i++;
        continue;
      }
      i++;
    }
  }
}

/** Extract identifiers in `source` that could reference package-level names in other files. */
export function goLocalNames(source: string): string[] {
  const { text, literals } = maskGo(source);
  const importNames = collectImportNames(text, literals);
  const scanner = new GoLocalScanner(tokenize(text, literals), importNames);
  scanner.run();
  return scanner.result();
}

/**
 * Same-package, same-folder file edges derived from optional `localNames` and
 * existing `symbols`. Self edges, method-name matches, cross-package/directory
 * matches, and production-to-test edges are not emitted.
 */
export function goLocalEdges(files: Record<string, FileEntry>): Map<string, string[]> {
  interface Group {
    files: Array<{ path: string; entry: FileEntry & { localNames?: string[] } }>;
    byName: Map<string, Set<string>>;
  }
  const groups = new Map<string, Group>();
  for (const [path, entry] of Object.entries(files)) {
    if (entry.language !== "Go" || !entry.package) continue;
    const key = `${entry.folder}\u0000${entry.package}`;
    let group = groups.get(key);
    if (!group) {
      group = { files: [], byName: new Map() };
      groups.set(key, group);
    }
    const extended = entry as FileEntry & { localNames?: string[] };
    group.files.push({ path, entry: extended });
    for (const symbol of entry.symbols ?? []) {
      if (symbol.kind === "method" || symbol.receiver) continue;
      let owners = group.byName.get(symbol.name);
      if (!owners) {
        owners = new Set();
        group.byName.set(symbol.name, owners);
      }
      owners.add(path);
    }
  }
  const edges = new Map<string, string[]>();
  for (const group of groups.values()) {
    for (const file of group.files) {
      const targets = new Set<string>();
      const sourceIsTest = isTestFile(file.path);
      for (const name of file.entry.localNames ?? []) {
        if (!name || name === "_") continue;
        const owners = group.byName.get(name);
        if (!owners) continue;
        for (const target of owners) {
          if (target === file.path) continue;
          if (!sourceIsTest && isTestFile(target)) continue;
          targets.add(target);
        }
      }
      if (targets.size) edges.set(file.path, [...targets].sort());
    }
  }
  return edges;
}
