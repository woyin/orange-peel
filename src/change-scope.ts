import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import nodePath from "node:path";
import type { FileEntry } from "./types.ts";
import { findRouteClients } from "./api-clients.ts";
import { analyzeChangeImpact } from "./change-impact.ts";
import type { ProjectIndexer } from "./indexer.ts";
import { createScopeSourceReader, scopeDeclaration, scopeReferences, scopeSymbolSelector } from "./scope-symbols.ts";

import { TOOL_DESCRIPTIONS } from "./tool-specs.ts";

export const changeScopeDescription = TOOL_DESCRIPTIONS.index_change_scope;

function validateScopeArgs(args: Record<string, unknown>) {
  const { path, symbol, route, method } = args;
  for (const [key, value] of Object.entries({ path, symbol, route, method })) {
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new Error(`${key} must be a non-empty string`);
    }
  }
  if (!path && !symbol && !route) throw new Error("Provide an indexed path, an exported symbol, or a static URL");
  if (method && !route) throw new Error("method requires a route");
  return { path, symbol, route, method };
}

function positiveInteger(value: unknown, fallback: number, message: string): number {
  const resolved = value ?? fallback;
  if (typeof resolved !== "number" || !Number.isSafeInteger(resolved) || resolved < 1) throw new Error(message);
  return resolved;
}

function nonNegativeInteger(value: unknown, fallback: number, message: string): number {
  const resolved = value ?? fallback;
  if (typeof resolved !== "number" || !Number.isSafeInteger(resolved) || resolved < 0) throw new Error(message);
  return resolved;
}

function scopeQuery(args: Record<string, unknown>, fields: ReturnType<typeof validateScopeArgs>) {
  const offset = nonNegativeInteger(args.offset, 0, "offset must be a non-negative integer");
  const impactOffset = nonNegativeInteger(args.impactOffset, 0, "impactOffset must be a non-negative integer");
  const impactLimit = Math.min(positiveInteger(args.impactLimit, 20, "impactLimit must be a positive integer"), 200);
  const { path, symbol, route, method } = fields;
  return {
    target: typeof path === "string" ? path.replace(/^\.\//, "") : undefined,
    symbol: typeof symbol === "string" ? symbol : undefined,
    route: typeof route === "string" ? route : undefined,
    method: typeof method === "string" ? method : undefined,
    offset,
    impactOffset,
    impactOffsetExplicit: args.impactOffset !== undefined,
    impactLimit,
  };
}

export async function suggestChangeScope(indexer: ProjectIndexer, args: Record<string, unknown>) {
  const fields = validateScopeArgs(args);
  const query = scopeQuery(args, fields);
  const initial = await extractScope(indexer, query, []);
  const { result, drifted } = initial.drifted.length
    ? await extractScope(indexer, query, initial.drifted)
    : initial;
  const routeClients = typeof fields.route === "string"
    ? await findRouteClients(indexer, fields.route, typeof fields.method === "string" ? fields.method : undefined)
    : [];
  return {
    ...result,
    ...(routeClients.length ? { routeClients } : {}),
    ...(drifted.length ? {
      staleFiles: drifted,
      staleWarning: `These files changed or could not be read during scope analysis: ${drifted.join(", ")}. Read them directly to verify line numbers and snippets.`,
    } : {}),
  };
}

export type ScopeDetail = "summary" | "standard" | "full";

function scopeDetail(value: unknown): ScopeDetail {
  const detail = value ?? "full";
  if (detail !== "summary" && detail !== "standard" && detail !== "full") {
    throw new Error('detail must be "summary", "standard", or "full"');
  }
  return detail;
}

function isImportEvidence(evidence: string) {
  return evidence.startsWith("direct importer of ") || evidence.startsWith("imports the Go package containing ");
}

type ScopeResult = Awaited<ReturnType<typeof suggestChangeScope>>;

function mergeCandidateEvidence(items: ScopeResult["candidates"]) {
  const byPath = new Map<string, string[]>();
  for (const item of items) {
    const list = byPath.get(item.path) ?? [];
    for (const evidence of item.evidence) {
      if (evidence && !list.includes(evidence)) list.push(evidence);
    }
    if (!byPath.has(item.path)) byPath.set(item.path, list);
  }
  return [...byPath].map(([path, evidence]) => ({ path, evidence }));
}

function mergeReferenceEvidence(items: ScopeResult["verify"]) {
  const byPath = new Map<string, string[]>();
  for (const item of items) {
    const evidence = item.evidence.trim();
    const list = byPath.get(item.path) ?? [];
    if (evidence && !list.includes(evidence)) list.push(evidence);
    if (!byPath.has(item.path)) byPath.set(item.path, list);
  }
  return [...byPath].map(([path, evidence]) => ({ path, evidence: evidence.join(" | ") }));
}

function compactItems<T extends { path: string; evidence: string[] }>(items: T[], detail: "summary" | "standard") {
  return detail === "standard" ? items.map(item => ({ path: item.path, evidence: item.evidence })) : items.map(item => ({ path: item.path }));
}

function compactReferenceItems(items: Array<{ path: string; evidence: string }>, detail: "summary" | "standard") {
  return detail === "standard" ? items.map(item => ({ path: item.path, evidence: item.evidence })) : items.map(item => ({ path: item.path }));
}

function compactScopeResult(result: ScopeResult, detail: "summary" | "standard", args: Record<string, unknown>) {
  const hasSymbol = typeof args.symbol === "string";
  const offset = typeof args.offset === "number" ? args.offset : 0;
  const impactOffset = typeof args.impactOffset === "number" ? args.impactOffset : 0;
  const candidateEntries = mergeCandidateEvidence(result.candidates);
  const candidateTotal = Math.max(result.candidateCount ?? 0, candidateEntries.length);
  const candidatesPaged = result.status !== "matched" && result.nextOffset !== undefined;

  const verifyEntries = mergeReferenceEvidence(result.verify);
  const symbolEntries = hasSymbol ? verifyEntries.filter(item => !isImportEvidence(item.evidence)) : [];
  const importerEntries = hasSymbol
    ? verifyEntries.filter(item => isImportEvidence(item.evidence))
    : verifyEntries;
  const verifyTotal = Math.max(result.verifyCount ?? 0, verifyEntries.length);
  const mixed = hasSymbol && symbolEntries.length > 0 && importerEntries.length > 0;
  const symbolTotal = hasSymbol
    ? mixed ? symbolEntries.length : verifyEntries.length > 0 && symbolEntries.length > 0 ? verifyTotal : 0
    : 0;
  const importerTotal = !hasSymbol || (!mixed && importerEntries.length > 0 && symbolEntries.length === 0)
    ? verifyTotal
    : mixed ? importerEntries.length : importerEntries.length > 0 ? verifyTotal : 0;

  const verifyPaged = result.status === "matched" && result.nextOffset !== undefined;
  const verifyOffset = result.status === "matched" ? offset : 0;
  const moduleOnly = hasSymbol ? [...new Set(result.moduleOnly ?? [])] : [];
  const symbolPaths = new Set(symbolEntries.map(item => item.path));
  const importerPaths = new Set(importerEntries.map(item => item.path));
  const moduleOnlyVisible = moduleOnly.filter(file => !symbolPaths.has(file) && !importerPaths.has(file));
  const moduleOnlyTotal = Math.max(result.moduleOnlyCount ?? moduleOnly.length, moduleOnly.length);
  const moduleOnlyTruncated = result.impactTruncated?.moduleOnly ?? false;

  const impact = result.impact ? (() => {
    const common = {
      directProductionTotal: result.impact.directProductionCount,
      transitiveProductionTotal: result.impact.transitiveProductionCount,
      affectedFolderTotal: result.impact.affectedFolderCount,
      impactedTestTotal: result.impact.impactedTestCount,
      risk: { ...result.impact.risk },
      offset: impactOffset,
      truncated: result.impactTruncated ?? {
        directProduction: false, transitiveProduction: false, affectedFolders: false, impactedTests: false, moduleOnly: false,
      },
      ...(result.impactNextOffset !== undefined ? { nextOffset: result.impactNextOffset } : {}),
    };
    if (detail === "summary") return common;
    return {
      ...common,
      directProduction: [...new Set(result.impact.directProduction)],
      transitiveProduction: result.impact.transitiveProduction.filter((item, index, all) =>
        all.findIndex(other => other.path === item.path) === index),
      affectedFolders: [...new Set(result.impact.affectedFolders)],
      impactedTests: result.impact.impactedTests.filter((item, index, all) =>
        all.findIndex(other => other.path === item.path) === index),
    };
  })() : undefined;

  const routeDeclarations = candidateEntries
    .map(item => ({ path: item.path, evidence: item.evidence.filter(line => line.startsWith("static route: ")) }))
    .filter(item => item.evidence.length > 0);
  const routeClients = (result.routeClients ?? []).map(client => ({
    file: client.file,
    line: client.line,
    kind: client.kind,
    ...(client.method ? { method: client.method } : {}),
    rawUrl: client.rawUrl,
    ...(detail === "standard" ? { snippet: client.snippet } : {}),
  }));
  const routeEvidence = routeDeclarations.length || routeClients.length
    ? { declarations: routeDeclarations, clients: routeClients }
    : undefined;

  const notes = [
    "Static index and source-scan evidence only; runtime behavior is not provided.",
    "No code, tests, or commands were executed for this evidence.",
  ];
  if (!hasSymbol) {
    notes.push("No symbol selector was provided; importers are module-level import evidence, not symbol references.");
  } else if (importerEntries.length) {
    notes.push("Importer entries are module-level import evidence, not symbol references.");
  }
  if (hasSymbol && moduleOnly.length) {
    notes.push("moduleOnly paths import the target module but no matching symbol reference was found in source.");
  }
  if (result.status !== "matched") {
    notes.push("No single target matched, so symbol references and impact are unavailable or incomplete.");
  }
  if (verifyPaged || candidatesPaged || result.impactNextOffset !== undefined) {
    notes.push("Truncated lists keep full totals and nextOffset/impactNextOffset so remaining items can be recovered by paging.");
  }
  if (result.staleFiles?.length) {
    notes.push("Files changed or could not be read during analysis; re-read them before relying on snippets or line numbers.");
  }
  if (detail === "summary") {
    notes.push("Summary omits evidence strings and impact item lists; use detail=standard or the page cursors to recover them.");
  }

  return {
    status: result.status,
    detail,
    candidates: {
      total: candidateTotal,
      count: candidateEntries.length,
      offset: result.status === "matched" ? 0 : offset,
      truncated: candidatesPaged,
      ...(candidatesPaged ? { nextOffset: result.nextOffset } : {}),
      items: compactItems(candidateEntries, detail),
    },
    symbolReferences: {
      kind: hasSymbol ? "symbol" : "not-applicable",
      total: symbolTotal,
      count: symbolEntries.length,
      offset: hasSymbol ? verifyOffset : 0,
      truncated: hasSymbol && verifyPaged,
      ...(hasSymbol && verifyPaged ? { nextOffset: result.nextOffset } : {}),
      items: compactReferenceItems(symbolEntries, detail),
      moduleOnlyTotal: hasSymbol ? moduleOnlyTotal : 0,
      moduleOnlyCount: moduleOnlyVisible.length,
      moduleOnlyTruncated: hasSymbol && moduleOnlyTruncated,
      ...(hasSymbol && result.impactNextOffset !== undefined ? { moduleOnlyNextOffset: result.impactNextOffset } : {}),
      moduleOnly: moduleOnlyVisible,
    },
    importers: {
      kind: "module-importers",
      total: importerTotal,
      count: importerEntries.length,
      offset: !hasSymbol ? verifyOffset : 0,
      truncated: !hasSymbol && verifyPaged,
      ...(!hasSymbol && verifyPaged ? { nextOffset: result.nextOffset } : {}),
      items: compactReferenceItems(importerEntries, detail),
    },
    ...(impact ? { impact } : {}),
    ...(routeEvidence ? { routeEvidence } : {}),
    ...(result.nextOffset !== undefined ? { nextOffset: result.nextOffset } : {}),
    ...(result.impactNextOffset !== undefined ? { impactNextOffset: result.impactNextOffset } : {}),
    ...(result.impactTruncated ? { impactTruncated: result.impactTruncated } : {}),
    ...(result.snapshot ? { snapshot: result.snapshot } : {}),
    ...(result.staleFiles?.length ? { staleFiles: result.staleFiles } : {}),
    ...(result.staleWarning ? { staleWarning: result.staleWarning } : {}),
    limits: {
      runtime: "not-provided",
      execution: "not-run",
      notes,
    },
  };
}

export async function queryScope(indexer: ProjectIndexer, args: Record<string, unknown>) {
  const detail = scopeDetail(args.detail);
  const result = await suggestChangeScope(indexer, args);
  return detail === "full" ? result : compactScopeResult(result, detail, args);
}


async function detectDriftedFiles(root: string, files: Record<string, FileEntry>, paths: string[]) {
  const checks = await Promise.all(paths.map(async file => {
    const stat = await lstat(nodePath.join(root, file)).catch(() => undefined);
    const entry = files[file];
    return !stat?.isFile() || !entry || stat.mtimeMs !== entry.mtimeMs || stat.size !== entry.size ||
      stat.ctimeMs !== entry.ctimeMs;
  }));
  return paths.filter((_, index) => checks[index]);
}

function isUnreadable(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return ["ENOENT", "ENOTDIR", "EISDIR", "ELOOP", "EACCES", "EPERM"].includes(code ?? "");
}

function unreadableFile(error: unknown, root: string, files: Record<string, FileEntry>) {
  if (!isUnreadable(error)) return;
  const { path } = error as NodeJS.ErrnoException;
  if (!path) return;
  const relative = nodePath.relative(root, path).split(nodePath.sep).join("/");
  if (Object.hasOwn(files, relative)) return relative;
}

// Keyed by the files snapshot object so unchanged index objects reuse the hash.
const snapshotCache = new WeakMap<Record<string, FileEntry>, string>();

function indexSnapshot(files: Record<string, FileEntry>): string {
  const cached = snapshotCache.get(files);
  if (cached) return cached;
  const hash = createHash("sha256");
  for (const path of Object.keys(files).sort()) {
    const entry = files[path];
    hash.update(path).update("\0")
      .update(String(entry.mtimeMs)).update("\0")
      .update(String(entry.ctimeMs ?? "")).update("\0")
      .update(String(entry.size)).update("\n");
  }
  const token = hash.digest("hex").slice(0, 16);
  snapshotCache.set(files, token);
  return token;
}

type ScopeSelector = ReturnType<typeof scopeSymbolSelector>;
type ReadSource = ReturnType<typeof createScopeSourceReader>;

async function matchDeclarations(files: Record<string, FileEntry>, eligible: string[], selector: ScopeSelector | undefined, read: ReadSource) {
  const decls = new Map<string, { line: number; snippet?: string }>();
  if (!selector) return { decls, matches: eligible };

  const indexed = eligible.filter(file => {
    const entry = files[file];
    return (!selector.receiver && entry.exports.includes(selector.name)) ||
      entry.symbols?.some(item => item.name === selector.name && (!selector.receiver || item.receiver === selector.receiver));
  });
  // Fall back to a source scan only when the index has no candidate for this name.
  const candidates = indexed.length ? indexed : eligible;
  for (let offset = 0; offset < candidates.length; offset += 24) {
    await Promise.all(candidates.slice(offset, offset + 24).map(async file => {
      const decl = await scopeDeclaration(files[file], selector, read);
      if (decl !== undefined) decls.set(file, decl);
    }));
  }
  const matches = indexed.length ? indexed : eligible.filter(file => decls.has(file));
  return { decls, matches };
}

async function verifyImporters(indexer: ProjectIndexer, files: Record<string, FileEntry>, file: string,
  selector: ScopeSelector | undefined, read: ReadSource, unreadable: Set<string>) {
  const entry = files[file];
  const importers = indexer.getDependencies(file, "importedBy").importedBy;
  let verify = new Map<string, string>();
  if (selector && entry.language === "Go") {
    const references = await indexer.getReferences(file, selector.name, { receiver: selector.receiver }).catch(error => {
      const failed = unreadableFile(error, indexer.root, files);
      if (!failed) throw error;
      unreadable.add(failed);
    });
    for (const reference of references?.references ?? []) {
      if (reference.path !== file && !verify.has(reference.path)) {
        verify.set(reference.path, `Go reference candidate for ${selector.name} at line ${reference.line}: ${reference.text}`);
      }
    }
  } else if (selector && ["JavaScript", "TypeScript", "Python", "Java", "Rust"].includes(entry.language)) {
    verify = await scopeReferences(indexer, entry, selector.name, importers, async source => {
      const raw = await read(source);
      if (raw === undefined) unreadable.add(source.path);
      return raw;
    });
  } else {
    for (const importer of importers) {
      verify.set(importer, entry.language === "Go" && !files[importer].resolvedImports.includes(file)
        ? `imports the Go package containing ${file}` : `direct importer of ${file}`);
    }
  }
  return { verify, importerCount: importers.length, moduleOnly: importers.filter(importer => !verify.has(importer)) };
}

async function scopeRouteFiles(indexer: ProjectIndexer, route: string | undefined, method: string | undefined, unreadable: Set<string>) {
  if (route === undefined) {
    await indexer.refresh(false);
    return;
  }
  const routes = await indexer.getRoutes(route, method).catch(error => {
    const failed = unreadableFile(error, indexer.root, indexer.getCache().files);
    if (!failed) throw error;
    unreadable.add(failed);
    return [];
  });
  const routeFiles = new Map<string, string[]>();
  for (const match of routes) {
    const methods = match.methods ?? (match.kind === "page" ? ["GET", "HEAD"] : ["any method"]);
    const location = `${match.route} [${methods.join(", ")}] · ${match.framework}${match.line === undefined ? "" : ` (line ${match.line})`}`;
    const reasons = routeFiles.get(match.file) ?? [];
    if (!reasons.includes(location)) reasons.push(location);
    routeFiles.set(match.file, reasons);
  }
  return routeFiles;
}

async function extractScope(indexer: ProjectIndexer, query: {
  target?: string; symbol?: string; route?: string; method?: string;
  offset: number; impactOffset: number; impactOffsetExplicit: boolean; impactLimit: number;
}, previouslyDrifted: string[]) {
  const { target, symbol, route, method, offset, impactOffset, impactOffsetExplicit, impactLimit } = query;
  const unreadable = new Set<string>();
  const routeFiles = await scopeRouteFiles(indexer, route, method, unreadable);
  const files = indexer.getCache().files;
  const eligible = Object.keys(files).sort().filter(file => (target === undefined || target === file) && (!routeFiles || routeFiles.has(file)));
  const selector = typeof symbol === "string" ? scopeSymbolSelector(symbol) : undefined;
  const readSource = createScopeSourceReader(indexer.root);
  const failedReads = new Set<string>();
  const read = async (source: FileEntry) => {
    const raw = await readSource(source).catch(error => {
      if (!isUnreadable(error)) throw error;
      return undefined;
    });
    if (raw === undefined) failedReads.add(source.path);
    return raw;
  };
  const { decls, matches } = await matchDeclarations(files, eligible, selector, read);

  const limit = 20;
  const visible = matches.length === 1 ? matches : matches.slice(offset, offset + limit);
  const candidates = (target && !matches.length ? eligible : visible).map(file => ({
    path: file,
    evidence: [
      ...(target !== undefined ? ["exact indexed path"] : []),
      ...(decls.has(file) ? [`${selector!.name} declared at line ${decls.get(file)!.line}${decls.get(file)!.snippet ? `: ${decls.get(file)!.snippet}` : ""}`]
        : selector && matches.includes(file) ? [`indexed symbol: ${symbol}`] : []),
      ...(routeFiles?.get(file) ?? []).slice(0, limit).map(item => `static route: ${item}`),
    ],
  }));

  const { verify, importerCount, moduleOnly } = matches.length === 1
    ? await verifyImporters(indexer, files, matches[0], selector, read, unreadable)
    : { verify: new Map<string, string>(), importerCount: 0, moduleOnly: [] };
  const verification = [...verify.keys()].sort();
  const total = matches.length === 1 ? verification.length : matches.length;
  const nextOffset = offset + limit;
  const status = matches.length === 1 ? "matched" : matches.length > 1 ? "ambiguous" : target && eligible.length ? "path-only" : "unresolved";
  const impact = matches.length === 1
    ? analyzeChangeImpact(indexer, matches[0], impactLimit, impactOffset)
    : undefined;
  const impactEnd = impactOffset + impactLimit;
  const impactTruncated = impact ? {
    directProduction: impact.directProductionCount > impactEnd,
    transitiveProduction: impact.transitiveProductionCount > impactEnd,
    affectedFolders: impact.affectedFolderCount > impactEnd,
    impactedTests: impact.impactedTestCount > impactEnd,
    moduleOnly: moduleOnly.length > impactEnd,
  } : undefined;
  const hasMoreImpact = impactTruncated !== undefined && Object.values(impactTruncated).some(Boolean);
  const impactPaged = impact !== undefined && (impactOffset > 0 || impactOffsetExplicit || hasMoreImpact);
  const legacyPaged = offset > 0 || nextOffset < total;
  const result = {
    status,
    candidateCount: matches.length,
    candidates,
    importerCount,
    verifyCount: verification.length,
    verify: verification.slice(offset, nextOffset).map(file => ({ path: file, evidence: verify.get(file)! })),
    ...(moduleOnly.length ? {
      moduleOnlyCount: moduleOnly.length,
      moduleOnly: moduleOnly.slice(impactOffset, impactEnd),
    } : {}),
    ...(impact ? { impact } : {}),
    ...(nextOffset < total ? { nextOffset } : {}),
    ...(hasMoreImpact ? { impactNextOffset: impactEnd } : {}),
    ...(impactPaged ? { impactTruncated } : {}),
    ...(impactPaged || legacyPaged ? { snapshot: indexSnapshot(files) } : {}),
  };
  const checked = [...new Set([...candidates.map(candidate => candidate.path), ...verification, ...previouslyDrifted])];
  const drifted = await detectDriftedFiles(indexer.root, files, checked);
  for (const file of checked) {
    if (failedReads.has(file)) unreadable.add(file);
  }
  return { result, drifted: [...new Set([...drifted, ...unreadable])].sort() };
}
