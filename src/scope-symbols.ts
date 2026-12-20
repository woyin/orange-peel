import { realpath } from "node:fs/promises";
import path from "node:path";
import { stripComments } from "./analyzer.ts";
import type { ProjectIndexer } from "./indexer.ts";
import { readRouteSource } from "./route-source.ts";
import type { FileEntry } from "./types.ts";

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;
const snippetAt = (raw: string, line: number) => (raw.split(/\r?\n/)[line - 1] ?? "").trim().slice(0, 120);
const identifier = "[\\w$]+";
const fromScope = "(?<![\\w$.])";

type ScopeLang = "python" | "javascript" | "java" | "rust";

function languageKind(language: string): ScopeLang | undefined {
  if (language === "Python") return "python";
  if (language === "JavaScript" || language === "TypeScript") return "javascript";
  if (language === "Java") return "java";
  if (language === "Rust") return "rust";
}

export function createScopeSourceReader(root: string) {
  const base = realpath(root);
  const directories = new Map<string, Promise<boolean>>();
  const sources = new Map<string, Promise<string | undefined>>();
  return (file: FileEntry) => {
    let value = sources.get(file.path);
    if (!value) {
      value = base.then(absolute => readRouteSource(absolute, path.resolve(absolute, file.path), directories));
      sources.set(file.path, value);
    }
    return value;
  };
}

type ReadSource = ReturnType<typeof createScopeSourceReader>;

export function scopeSymbolSelector(value: string) {
  const match = value.match(/^\(?\*?(\w+)\)?\.(\w+)$/);
  return match ? { name: match[2], receiver: match[1] } : { name: value, receiver: undefined };
}

function declarationPattern(kind: ScopeLang, name: string) {
  const exact = escape(name);
  if (kind === "python") return new RegExp(`^(?:async[ \\t]+)?(?:def|class)[ \\t]+${exact}(?![\\w$])`, "gm");
  if (kind === "java") {
    return new RegExp(`^[ \\t]*(?:(?:public|protected|private|static|final|abstract|sealed|non-sealed|strictfp)[ \\t]+)*(?:class|interface|enum|record)[ \\t]+${exact}(?![\\w$])`, "gm");
  }
  if (kind === "rust") {
    return new RegExp(`^[ \\t]*(?:pub(?:\\([^)]*\\))?[ \\t]+)?(?:async[ \\t]+)?(?:fn|struct|enum|trait|type|const|static|mod)[ \\t]+${exact}(?![\\w$])`, "gm");
  }
  return new RegExp(`^(?:(?:export[ \\t]+(?:default[ \\t]+)?|module\\.exports[ \\t]*=[ \\t]*))?(?:(?:declare|abstract|async)[ \\t]+)*(?:function[ \\t]*\\*?|class|interface|type|enum|const|let|var)[ \\t]+${exact}(?![\\w$])`, "gm");
}

export async function scopeDeclaration(file: FileEntry, selector: ReturnType<typeof scopeSymbolSelector>, read: ReadSource) {
  const { name, receiver } = selector;
  if (file.language === "Go") {
    const line = file.symbols?.find(item => item.name === name && (!receiver || item.receiver === receiver))?.line;
    if (line === undefined) return;
    const raw = await read(file);
    return { line, snippet: raw ? snippetAt(raw, line) : undefined };
  }
  const kind = languageKind(file.language);
  if (receiver || !kind) return;
  const raw = await read(file);
  if (!raw?.includes(name)) return;
  const pattern = declarationPattern(kind, name);
  if (!pattern.test(raw)) return;
  const { text, literals } = stripComments(raw, file.language);
  pattern.lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    if (!literals[match.index]) {
      const line = lineAt(text, match.index);
      return { line, snippet: snippetAt(raw, line) };
    }
  }
}

function namedBinding(list: string, name: string, separator: "as" | ":") {
  for (const item of list.replace(/^[({]|[)}]$/g, "").split(",")) {
    const match = item.trim().match(new RegExp(`^(${identifier})(?:\\s*${separator}\\s*(${identifier}))?$`));
    if (match?.[1] === name) return match[2] ?? name;
  }
}

function memberReference(alias: string, member: string) {
  return `${escape(alias)}(?:\\s*\\.\\s*${identifier})*\\s*\\.\\s*${escape(member)}`;
}

interface Binding {
  expression: string;
  alias?: string;
  start: number;
  end: number;
}

function pythonBindings(text: string, specifiers: Set<string>, member: string) {
  const bindings: Binding[] = [];
  for (const match of text.matchAll(/^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]*(\([^)]*\)|[^\r\n;]*)/gm)) {
    if (!specifiers.has(match[1])) continue;
    const alias = namedBinding(match[2].trim(), member, "as");
    if (alias) bindings.push({ expression: escape(alias), alias: alias !== member ? alias : undefined, start: match.index, end: match.index + match[0].length });
  }
  for (const match of text.matchAll(/^[ \t]*import[ \t]+([\w.]+)(?:[ \t]+as[ \t]+(\w+))?/gm)) {
    if (!specifiers.has(match[1])) continue;
    bindings.push({ expression: memberReference(match[2] ?? match[1], member), start: match.index, end: match.index + match[0].length });
  }
  return bindings;
}

function requireBindings(text: string, specifiers: Set<string>, member: string, defaultBinding: boolean): Binding[] {
  const bindings: Binding[] = [];
  const requireBinding = /\b(?:const|let|var)\s+(\{[^}]*\}|[\w$]+)\s*=\s*require\(\s*(['"])([^'"\n]+)\2\s*\)(?:[ \t]*\.[ \t]*([\w$]+))?/g;
  for (const match of text.matchAll(requireBinding)) {
    if (!specifiers.has(match[3])) continue;
    const [, binding, , , property] = match;
    const isObject = binding.startsWith("{");
    const alias = isObject ? namedBinding(binding, member, ":") : property === member ? binding : undefined;
    const defaultAlias = !property && !isObject && defaultBinding ? binding : undefined;
    const expression = alias ? escape(alias) : !property && !isObject
      ? defaultBinding ? `${escape(binding)}|${memberReference(binding, member)}` : memberReference(binding, member)
      : undefined;
    const local = alias ?? defaultAlias;
    if (!expression) continue;
    bindings.push({ expression, alias: local && local !== member ? local : undefined, start: match.index, end: match.index + match[0].length });
  }
  return bindings;
}

function importBindings(text: string, specifiers: Set<string>, member: string, defaultBinding: boolean): Binding[] {
  const bindings: Binding[] = [];
  const importBinding = /\bimport\s+(?:type\s+)?(\{[^}]*\}|\*\s+as\s+[\w$]+|[\w$]+(?:\s*,\s*\{[^}]*\})?)\s+from\s+(['"])([^'"\n]+)\2/g;
  for (const match of text.matchAll(importBinding)) {
    if (!specifiers.has(match[3])) continue;
    const binding = match[1];
    const types = binding.match(/\{[^}]*\}/)?.[0];
    const alias = types ? namedBinding(types, member, "as") : undefined;
    const namespace = binding.match(/^\*\s+as\s+([\w$]+)$/)?.[1];
    const defaultAlias = defaultBinding ? binding.match(/^[\w$]+/)?.[0] : undefined;
    const expressions = [alias && escape(alias), namespace && memberReference(namespace, member), defaultAlias && escape(defaultAlias)].filter(Boolean);
    const local = alias ?? defaultAlias;
    if (!expressions.length) continue;
    bindings.push({ expression: expressions.join("|"), alias: local && local !== member ? local : undefined, start: match.index, end: match.index + match[0].length });
  }
  return bindings;
}

function javascriptBindings(text: string, specifiers: Set<string>, member: string, defaultBinding: boolean): Binding[] {
  return [...requireBindings(text, specifiers, member, defaultBinding), ...importBindings(text, specifiers, member, defaultBinding)];
}

function scanJavaOrRustReference(raw: string, language: "Java" | "Rust", name: string): { line: number; kind: "call" | "reference"; alias?: string; snippet: string } | undefined {
  const { text, literals } = stripComments(raw, language);
  const aliases = new Set<string>([name]);
  const skipRanges: Array<[number, number]> = [];
  const headerPattern = language === "Java"
    ? /^[ \t]*(?:package|import)[ \t]+[^;\n]+;?/gm
    : /^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?(?:use|mod)[ \t]+[^;]+;/gm;
  for (const match of text.matchAll(headerPattern)) {
    if (literals[match.index]) continue;
    skipRanges.push([match.index, match.index + match[0].length]);
    if (language === "Rust") {
      const aliasMatch = match[0].match(new RegExp(`\\b${escape(name)}\\s+as\\s+(\\w+)\\b`));
      if (aliasMatch) aliases.add(aliasMatch[1]);
    }
  }
  const insideSkip = (index: number) => skipRanges.some(([start, end]) => index >= start && index < end);
  let first: { index: number; alias?: string } | undefined;
  let call: { index: number; alias?: string } | undefined;
  for (const local of aliases) {
    const pattern = new RegExp(`(?<![\\w$.])${escape(local)}(?![\\w$])([ \\t]*\\()?`, "g");
    for (const match of text.matchAll(pattern)) {
      if (literals[match.index] || insideSkip(match.index)) continue;
      const alias = local !== name ? local : undefined;
      if (first === undefined || match.index < first.index) first = { index: match.index, alias };
      if (match[1] && (call === undefined || match.index < call.index)) call = { index: match.index, alias };
    }
  }
  const chosen = call ?? first;
  if (!chosen) return undefined;
  const line = lineAt(text, chosen.index);
  return { line, kind: call ? "call" : "reference", alias: chosen.alias, snippet: snippetAt(raw, line) };
}

function findReferenceSite(text: string, literals: ArrayLike<number | boolean>, bindings: Binding[]) {
  let first: { index: number; alias?: string } | undefined;
  let call: { index: number; alias?: string } | undefined;
  for (const binding of bindings) {
    const pattern = new RegExp(`${fromScope}(?:${binding.expression})(?![\\w$])([ \\t]*\\()?`, "g");
    for (const match of text.matchAll(pattern)) {
      if (literals[match.index] || match.index < binding.end) continue;
      if (bindings.some(other => match.index >= other.start && match.index < other.end)) continue;
      if (first === undefined || match.index < first.index) first = { index: match.index, alias: binding.alias };
      if (match[1] && (call === undefined || match.index < call.index)) call = { index: match.index, alias: binding.alias };
    }
  }
  const chosen = call ?? first;
  if (chosen === undefined) return;
  return { line: lineAt(text, chosen.index), isCall: call !== undefined, alias: chosen.alias };
}

function referenceCandidates(files: Record<string, FileEntry>, target: FileEntry, importers: string[], kind: "java" | "rust") {
  const candidates = new Set(importers);
  if (kind === "java" && target.package) {
    for (const entry of Object.values(files)) {
      if (entry.language === "Java" && entry.package === target.package && entry.path !== target.path) {
        candidates.add(entry.path);
      }
    }
  }
  return [...candidates].sort();
}

async function javaOrRustReferences(indexer: ProjectIndexer, target: FileEntry, name: string,
  importers: string[], read: ReadSource, kind: "java" | "rust") {
  const files = indexer.getCache().files;
  const references = new Map<string, string>();
  for (const file of referenceCandidates(files, target, importers, kind)) {
    const entry = files[file];
    if (!entry || languageKind(entry.language) !== kind) continue;
    const raw = await read(entry);
    if (!raw) continue;
    const hit = scanJavaOrRustReference(raw, entry.language as "Java" | "Rust", name);
    if (!hit) continue;
    const asAlias = hit.alias ? ` (as ${hit.alias})` : "";
    references.set(file, `${hit.kind} to ${name}${asAlias} at line ${hit.line}: ${hit.snippet}`);
  }
  return references;
}

async function scriptReferences(indexer: ProjectIndexer, target: FileEntry, name: string,
  importers: string[], read: ReadSource, kind: "python" | "javascript") {
  const files = indexer.getCache().files;
  const references = new Map<string, string>();
  const targetRaw = await read(target);
  const defaultExport = new RegExp(`(?:module\\.exports\\s*=\\s*(?:(?:async\\s+)?function\\s*\\*?\\s*|class\\s+)?${escape(name)}(?![\\w$.])|export\\s+default\\s+(?:(?:async\\s+)?function\\s*\\*?\\s*|class\\s+)?${escape(name)}(?![\\w$.]))`, "g");
  const targetText = targetRaw && stripComments(targetRaw, target.language);
  const defaultBinding = kind === "javascript" && !!targetText &&
    [...targetText.text.matchAll(defaultExport)].some(match => !targetText.literals[match.index]);
  for (const file of importers) {
    const entry = files[file];
    if (languageKind(entry.language) !== kind) continue;
    const specifiers = new Set(indexer.scopeImportSpecifiers(entry, target.path));
    const raw = specifiers.size ? await read(entry) : undefined;
    if (!raw) continue;
    const { text, literals } = stripComments(raw, entry.language);
    const bindings = (kind === "python" ? pythonBindings(text, specifiers, name)
      : javascriptBindings(text, specifiers, name, defaultBinding)).filter(binding => !literals[binding.start]);
    const site = findReferenceSite(text, literals, bindings);
    if (!site) continue;
    const asAlias = site.alias ? ` (as ${site.alias})` : "";
    references.set(file, `${site.isCall ? "call" : "reference"} to ${name}${asAlias} at line ${site.line}: ${snippetAt(raw, site.line)}`);
  }
  return references;
}

export async function scopeReferences(indexer: ProjectIndexer, target: FileEntry, name: string,
  importers: string[], read: ReadSource): Promise<Map<string, string>> {
  const kind = languageKind(target.language);
  if (!kind) return new Map();
  if (kind === "java" || kind === "rust") return javaOrRustReferences(indexer, target, name, importers, read, kind);
  return scriptReferences(indexer, target, name, importers, read, kind);
}
