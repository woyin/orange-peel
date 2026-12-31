import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { stripComments } from "./analyzer.ts";
import type { ProjectIndexer } from "./indexer.ts";

export const SEARCH_DEFAULT_LIMIT = 10;
export const SEARCH_MAX_LIMIT = 50;
export const SEARCH_MAX_TERMS = 12;
export const SEARCH_MAX_HITS_PER_FILE = 40;
export const SEARCH_MAX_HITS_PER_TERM_FIELD = 5;
export const SEARCH_MAX_SNIPPET_CHARS = 160;
export const SEARCH_FIELD_WEIGHTS = {
  path: 8,
  symbol: 6,
  comment: 4,
  string: 3,
} as const;

export type SearchField = keyof typeof SEARCH_FIELD_WEIGHTS;

export interface SearchHit {
  field: SearchField;
  term: string;
  /** 1-based line for source hits; omitted for path-only hits. */
  line?: number;
  /** 1-based column for source hits; omitted for path-only hits. */
  column?: number;
  snippet: string;
}

export interface SearchRelatedFile {
  path: string;
  relation: "imports" | "importedBy";
  matched: boolean;
}

export interface SearchFileResult {
  path: string;
  language: string;
  score: number;
  matchedTerms: string[];
  reasons: string[];
  hits: SearchHit[];
  hitsTruncated: boolean;
  related: SearchRelatedFile[];
  relatedTruncated: boolean;
}

export interface SearchResult {
  query: string;
  terms: string[];
  limit: number;
  totalFiles: number;
  scannedFiles: number;
  totalMatches: number;
  matchesTruncated: boolean;
  results: SearchFileResult[];
  notes: string[];
}

const MAX_COUNT_PER_TERM_FIELD = 50;
const MAX_SCORE_OCCURRENCES = 3;
const MAX_RELATED_FILES = 8;
const MAX_SCAN_FILES = 5000;
const MAX_TOTAL_SOURCE_CHARS = 16 * 1024 * 1024;
const MAX_FILE_SOURCE_BYTES = 512 * 1024;
const FIELD_ORDER: SearchField[] = ["path", "symbol", "comment", "string"];
const fieldRank: Record<SearchField, number> = { path: 0, symbol: 1, comment: 2, string: 3 };
const ASCII_TERM = /^[a-z0-9_]+$/;
const IDENTIFIER = /[\p{L}_$][\p{L}\p{N}_$]*/gu;

type ReadOutcome =
  | { ok: true; text: string }
  | { ok: false; reason: "unreadable" | "oversized" | "unsafe" };

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function splitWords(value: string): string[] {
  return value
    .replace(/([\p{Script=Han}])([A-Za-z0-9])/gu, "$1 $2")
    .replace(/([A-Za-z0-9])([\p{Script=Han}])/gu, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .map(token => token.toLowerCase())
    .filter(Boolean);
}

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[a-z0-9_]/.test(char);
}

/** Finds non-overlapping case-insensitive term occurrences; ASCII terms need word boundaries. */
function findTermPositions(lowerText: string, term: string, max: number): number[] {
  const positions: number[] = [];
  if (!term || max <= 0) return positions;
  const ascii = ASCII_TERM.test(term);
  let cursor = 0;
  while (positions.length < max) {
    const index = lowerText.indexOf(term, cursor);
    if (index < 0) break;
    const before = index > 0 ? lowerText[index - 1] : undefined;
    const after = lowerText[index + term.length];
    if (!ascii || (!isWordChar(before) && !isWordChar(after))) positions.push(index);
    cursor = index + Math.max(1, term.length);
  }
  return positions;
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

function positionAt(starts: number[], index: number): { line: number; column: number } {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if (starts[mid] <= index) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, column: index - starts[low] + 1 };
}

const collapseSpaces = (text: string) => text.replace(/\s+/g, " ").trim();

function lineSnippet(source: string, starts: number[], index: number): string {
  const { line } = positionAt(starts, index);
  const start = starts[line - 1];
  let end = starts[line] ?? source.length;
  if (end > start && source[end - 1] === "\n") end--;
  if (end > start && source[end - 1] === "\r") end--;
  const raw = source.slice(start, end);
  if (raw.length <= SEARCH_MAX_SNIPPET_CHARS) return collapseSpaces(raw);
  const relative = Math.max(0, Math.min(raw.length, index - start));
  const windowStart = Math.max(0, relative - Math.floor(SEARCH_MAX_SNIPPET_CHARS / 3));
  const windowEnd = Math.min(raw.length, windowStart + SEARCH_MAX_SNIPPET_CHARS);
  return `${windowStart > 0 ? "…" : ""}${collapseSpaces(raw.slice(windowStart, windowEnd))}${windowEnd < raw.length ? "…" : ""}`;
}

function pathSnippet(value: string): string {
  return value.length <= SEARCH_MAX_SNIPPET_CHARS
    ? value
    : value.slice(0, SEARCH_MAX_SNIPPET_CHARS - 1) + "…";
}

function commentSpans(source: string, masked: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let index = 0;
  while (index < source.length) {
    if (masked[index] !== source[index]) {
      const start = index;
      index++;
      while (index < source.length && (masked[index] !== source[index] || /\s/.test(source[index]))) index++;
      spans.push({ start, end: index });
    } else {
      index++;
    }
  }
  return spans;
}

function literalSpans(literals: Uint8Array): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let index = 0;
  while (index < literals.length) {
    if (literals[index]) {
      const start = index;
      index++;
      while (index < literals.length && literals[index]) index++;
      spans.push({ start, end: index });
    } else {
      index++;
    }
  }
  return spans;
}

function* codeIdentifiers(text: string, literals: Uint8Array): Generator<{ value: string; index: number }> {
  for (const match of text.matchAll(IDENTIFIER)) {
    const index = match.index ?? 0;
    if (literals[index]) continue;
    yield { value: match[0], index };
  }
}

function withinRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function expectedReadError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR" || code === "ELOOP" ||
    code === "EACCES" || code === "EPERM" || code === "ENAMETOOLONG";
}

async function readIndexedSource(root: string, rootReal: string, relative: string, maxBytes: number): Promise<ReadOutcome> {
  if (!relative || path.isAbsolute(relative) || path.posix.normalize(relative) !== relative || relative.startsWith("../")) {
    return { ok: false, reason: "unsafe" };
  }
  const absolute = path.resolve(root, relative);
  if (!withinRoot(root, absolute)) return { ok: false, reason: "unsafe" };
  let info;
  try {
    info = await lstat(absolute);
  } catch (error) {
    if (expectedReadError(error)) return { ok: false, reason: "unreadable" };
    throw error;
  }
  if (!info.isFile()) return { ok: false, reason: "unsafe" };
  if (info.size > maxBytes) return { ok: false, reason: "oversized" };
  let canonical: string;
  try {
    canonical = await realpath(absolute);
  } catch (error) {
    if (expectedReadError(error)) return { ok: false, reason: "unreadable" };
    throw error;
  }
  if (!withinRoot(rootReal, canonical)) return { ok: false, reason: "unsafe" };
  try {
    return { ok: true, text: await readFile(canonical, "utf8") };
  } catch (error) {
    if (expectedReadError(error)) return { ok: false, reason: "unreadable" };
    throw error;
  }
}

interface Accumulator {
  counts: Map<string, number>;
  pairHits: Map<string, number>;
  hits: SearchHit[];
  hitsTruncated: boolean;
}

const pairKey = (field: SearchField, term: string) => `${field}\u0000${term}`;

function recordOccurrence(acc: Accumulator, field: SearchField, term: string, index: number,
  source: string, starts: number[]): void {
  const key = pairKey(field, term);
  const previous = acc.counts.get(key) ?? 0;
  if (previous >= MAX_COUNT_PER_TERM_FIELD) return;
  acc.counts.set(key, previous + 1);
  const shown = acc.pairHits.get(key) ?? 0;
  if (shown >= SEARCH_MAX_HITS_PER_TERM_FIELD || acc.hits.length >= SEARCH_MAX_HITS_PER_FILE) {
    acc.hitsTruncated = true;
    return;
  }
  const { line, column } = positionAt(starts, index);
  acc.hits.push({ field, term, line, column, snippet: lineSnippet(source, starts, index) });
  acc.pairHits.set(key, shown + 1);
}

function scanTextSpans(acc: Accumulator, field: "comment" | "string", source: string, starts: number[],
  spans: Array<{ start: number; end: number }>, terms: string[]): void {
  for (const span of spans) {
    const lower = source.slice(span.start, span.end).toLowerCase();
    for (const term of terms) {
      const key = pairKey(field, term);
      const remaining = MAX_COUNT_PER_TERM_FIELD - (acc.counts.get(key) ?? 0);
      if (remaining <= 0) continue;
      for (const position of findTermPositions(lower, term, remaining)) {
        recordOccurrence(acc, field, term, span.start + position, source, starts);
      }
    }
  }
}

interface ScoredFile {
  path: string;
  language: string;
  score: number;
  matchedTerms: string[];
  reasons: string[];
  hits: SearchHit[];
  hitsTruncated: boolean;
}

function scoreFile(filePath: string, language: string, source: string, terms: string[]): ScoredFile | undefined {
  const starts = buildLineStarts(source);
  const acc: Accumulator = {
    counts: new Map(),
    pairHits: new Map(),
    hits: [],
    hitsTruncated: false,
  };

  const pathTokens = splitWords(filePath);
  for (const term of terms) {
    const ascii = ASCII_TERM.test(term);
    let matched = 0;
    for (const token of pathTokens) {
      if (token === term || (!ascii && token.includes(term))) matched++;
    }
    if (!matched) continue;
    const key = pairKey("path", term);
    acc.counts.set(key, Math.min(matched, MAX_COUNT_PER_TERM_FIELD));
    if ((acc.pairHits.get(key) ?? 0) < SEARCH_MAX_HITS_PER_TERM_FIELD && acc.hits.length < SEARCH_MAX_HITS_PER_FILE) {
      acc.hits.push({ field: "path", term, snippet: pathSnippet(filePath) });
      acc.pairHits.set(key, 1);
    } else {
      acc.hitsTruncated = true;
    }
  }

  const { text, literals } = stripComments(source, language);

  for (const identifier of codeIdentifiers(text, literals)) {
    const tokens = new Set(splitWords(identifier.value));
    for (const term of terms) {
      if (!tokens.has(term)) continue;
      recordOccurrence(acc, "symbol", term, identifier.index, source, starts);
    }
  }

  scanTextSpans(acc, "comment", source, starts, commentSpans(source, text), terms);
  scanTextSpans(acc, "string", source, starts, literalSpans(literals), terms);

  const reasons: string[] = [];
  const matchedTerms = new Set<string>();
  let score = 0;
  for (const field of FIELD_ORDER) {
    for (const term of terms) {
      const count = acc.counts.get(pairKey(field, term));
      if (!count) continue;
      const weight = SEARCH_FIELD_WEIGHTS[field];
      const applied = Math.min(count, MAX_SCORE_OCCURRENCES);
      score += weight * applied;
      matchedTerms.add(term);
      const shownCount = count >= MAX_COUNT_PER_TERM_FIELD ? `${count}+` : String(count);
      reasons.push(`${field} "${term}" ×${shownCount} (+${weight * applied})`);
    }
  }
  if (score === 0) return undefined;

  acc.hits.sort((a, b) =>
    (a.line ?? 0) - (b.line ?? 0) ||
    (a.column ?? 0) - (b.column ?? 0) ||
    fieldRank[a.field] - fieldRank[b.field] ||
    compareText(a.term, b.term));
  if (acc.hits.length > SEARCH_MAX_HITS_PER_FILE) {
    acc.hits.length = SEARCH_MAX_HITS_PER_FILE;
    acc.hitsTruncated = true;
  }

  return {
    path: filePath,
    language,
    score,
    matchedTerms: terms.filter(term => matchedTerms.has(term)),
    reasons,
    hits: acc.hits,
    hitsTruncated: acc.hitsTruncated,
  };
}

function relatedFiles(indexer: ProjectIndexer, files: Record<string, { resolvedImports: string[] }>,
  pathName: string, matchedPaths: Set<string>): { related: SearchRelatedFile[]; relatedTruncated: boolean } {
  const related: SearchRelatedFile[] = [];
  const seen = new Set<string>([pathName]);
  let relatedTruncated = false;
  const add = (target: string, relation: SearchRelatedFile["relation"]) => {
    if (target === pathName || seen.has(target) || !Object.hasOwn(files, target)) return;
    if (related.length >= MAX_RELATED_FILES) {
      relatedTruncated = true;
      return;
    }
    seen.add(target);
    related.push({ path: target, relation, matched: matchedPaths.has(target) });
  };
  for (const target of [...files[pathName].resolvedImports].sort(compareText)) add(target, "imports");
  const importedBy = indexer.getDependencies(pathName, "importedBy").importedBy;
  for (const importer of [...new Set(importedBy)].sort(compareText)) add(importer, "importedBy");
  return { related, relatedTruncated };
}

export async function querySearch(indexer: ProjectIndexer, args: Record<string, unknown>): Promise<SearchResult> {
  const input = args ?? {};
  const rawQuery = input.query;
  if (typeof rawQuery !== "string" || !rawQuery.trim()) throw new Error("query must be a non-empty string");
  const query = rawQuery.trim();
  const rawLimit = input.limit ?? SEARCH_DEFAULT_LIMIT;
  if (typeof rawLimit !== "number" || !Number.isSafeInteger(rawLimit) || rawLimit < 1) {
    throw new Error("limit must be a positive integer");
  }
  const limit = Math.min(rawLimit, SEARCH_MAX_LIMIT);
  const notes: string[] = [];
  if (rawLimit > SEARCH_MAX_LIMIT) notes.push(`Requested limit ${rawLimit} was capped at ${SEARCH_MAX_LIMIT}.`);

  const allTerms = [...new Set(splitWords(query))];
  if (!allTerms.length) throw new Error("query must contain at least one searchable term");
  let terms = allTerms;
  if (allTerms.length > SEARCH_MAX_TERMS) {
    terms = allTerms.slice(0, SEARCH_MAX_TERMS);
    notes.push(`Query had ${allTerms.length} terms; search was truncated to ${SEARCH_MAX_TERMS}.`);
  }

  const files = indexer.getCache().files;
  const allPaths = Object.keys(files).sort(compareText);
  let scanPaths = allPaths;
  if (allPaths.length > MAX_SCAN_FILES) {
    scanPaths = allPaths.slice(0, MAX_SCAN_FILES);
    notes.push(`Scanned first ${MAX_SCAN_FILES} of ${allPaths.length} indexed files (scan budget).`);
  }

  let rootReal = path.resolve(indexer.root);
  try {
    rootReal = await realpath(indexer.root);
  } catch (error) {
    if (!expectedReadError(error)) throw error;
  }

  const scored: ScoredFile[] = [];
  let sourceBudget = 0;
  let scannedFiles = 0;
  let skippedUnreadable = 0;
  let skippedOversized = 0;
  for (const filePath of scanPaths) {
    const entry = files[filePath];
    if (!entry) continue;
    if (sourceBudget + entry.size > MAX_TOTAL_SOURCE_CHARS) {
      notes.push(`Source read budget (${MAX_TOTAL_SOURCE_CHARS} chars) reached; remaining files were not scanned.`);
      break;
    }
    const read = await readIndexedSource(indexer.root, rootReal, filePath, MAX_FILE_SOURCE_BYTES);
    if (!read.ok) {
      if (read.reason === "oversized") skippedOversized++;
      else skippedUnreadable++;
      continue;
    }
    sourceBudget += read.text.length;
    scannedFiles++;
    const result = scoreFile(filePath, entry.language, read.text, terms);
    if (result) scored.push(result);
  }
  if (skippedUnreadable > 0) {
    notes.push(`Could not read ${skippedUnreadable} indexed ${skippedUnreadable === 1 ? "file" : "files"}; skipped.`);
  }
  if (skippedOversized > 0) {
    notes.push(`Skipped ${skippedOversized} indexed ${skippedOversized === 1 ? "file" : "files"} larger than ${MAX_FILE_SOURCE_BYTES} bytes.`);
  }

  scored.sort((a, b) => b.score - a.score || compareText(a.path, b.path));
  const matchedPaths = new Set(scored.map(item => item.path));
  const totalMatches = scored.length;
  const results: SearchFileResult[] = scored.slice(0, limit).map(item => ({
    ...item,
    ...relatedFiles(indexer, files, item.path, matchedPaths),
  }));

  return {
    query,
    terms,
    limit,
    totalFiles: allPaths.length,
    scannedFiles,
    totalMatches,
    matchesTruncated: totalMatches > results.length,
    results,
    notes,
  };
}
