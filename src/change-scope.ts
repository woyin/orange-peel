import { lstat } from "node:fs/promises";
import nodePath from "node:path";
import type { FileEntry } from "./types.ts";
import { findRouteClients } from "./api-clients.ts";
import { analyzeChangeImpact } from "./change-impact.ts";
import type { ProjectIndexer } from "./indexer.ts";
import { createScopeSourceReader, scopeDeclaration, scopeReferences, scopeSymbolSelector } from "./scope-symbols.ts";

export const changeScopeDescription = "Deterministic 0-token change-scope & blast-radius analysis for an indexed path, symbol, or static URL. Returns: (1) target declaration snippet and direct symbol callers with line snippets (resolving aliases, default-export renames, tsconfig paths, Java/Go same-package refs); (2) multi-hop impact: transitive production blast radius with hop distances, affected folders, directly & transitively impacted tests, and file/folder cycle risk. Trust its deterministic graph & snippets without manually traversing imports with grep.";

export async function suggestChangeScope(indexer: ProjectIndexer, args: Record<string, unknown>) {
  const { path, symbol, route, method } = args;
  for (const [key, value] of Object.entries({ path, symbol, route, method })) {
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new Error(`${key} must be a non-empty string`);
    }
  }
  if (!path && !symbol && !route) throw new Error("Provide an indexed path, an exported symbol, or a static URL");
  if (method && !route) throw new Error("method requires a route");
  const offset = args.offset ?? 0;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("offset must be a non-negative integer");
  }
  const rawImpactLimit = args.impactLimit ?? 20;
  if (typeof rawImpactLimit !== "number" || !Number.isSafeInteger(rawImpactLimit) || rawImpactLimit < 1) {
    throw new Error("impactLimit must be a positive integer");
  }
  const impactLimit = Math.min(rawImpactLimit, 200);

  const query = {
    target: typeof path === "string" ? path.replace(/^\.\//, "") : undefined,
    symbol: typeof symbol === "string" ? symbol : undefined,
    route: typeof route === "string" ? route : undefined,
    method: typeof method === "string" ? method : undefined,
    offset, impactLimit,
  };
  const initial = await extractScope(indexer, query, []);
  const { result, drifted } = initial.drifted.length
    ? await extractScope(indexer, query, initial.drifted)
    : initial;
  const routeClients = typeof route === "string"
    ? await findRouteClients(indexer, route, typeof method === "string" ? method : undefined)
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

async function detectDriftedFiles(root: string, files: Record<string, FileEntry>, paths: string[]) {
  const checks = await Promise.all(paths.map(async file => {
    const stat = await lstat(nodePath.join(root, file)).catch(() => undefined);
    return !stat?.isFile() || stat.mtimeMs !== files[file]?.mtimeMs || stat.size !== files[file]?.size;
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

async function extractScope(indexer: ProjectIndexer, query: {
  target?: string; symbol?: string; route?: string; method?: string; offset: number; impactLimit: number;
}, previouslyDrifted: string[]) {
  const { target, symbol, route, method, offset, impactLimit } = query;
  const unreadable = new Set<string>();
  const routes = route === undefined ? undefined : await indexer.getRoutes(route, method).catch(error => {
    const failed = unreadableFile(error, indexer.root, indexer.getCache().files);
    if (!failed) throw error;
    unreadable.add(failed);
    return [];
  });
  if (!routes) await indexer.refresh(false);

  const files = indexer.getCache().files;
  const routeFiles = new Map<string, string[]>();
  for (const match of routes ?? []) {
    const methods = match.methods ?? (match.kind === "page" ? ["GET", "HEAD"] : ["any method"]);
    const location = `${match.route} [${methods.join(", ")}] · ${match.framework}${match.line === undefined ? "" : ` (line ${match.line})`}`;
    const reasons = routeFiles.get(match.file) ?? [];
    if (!reasons.includes(location)) reasons.push(location);
    routeFiles.set(match.file, reasons);
  }

  const eligible = Object.keys(files).sort().filter(file => (target === undefined || target === file) && (!routes || routeFiles.has(file)));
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
  const decls = new Map<string, { line: number; snippet?: string }>();
  let matches = eligible;
  if (selector) {
    const indexed = eligible.filter(file => {
      const entry = files[file];
      return (!selector.receiver && entry.exports.includes(selector.name)) ||
        entry.symbols?.some(item => item.name === selector.name && (!selector.receiver || item.receiver === selector.receiver));
    });
    const candidates = indexed.length ? indexed : eligible;
    for (let offset = 0; offset < candidates.length; offset += 24) {
      await Promise.all(candidates.slice(offset, offset + 24).map(async file => {
        const decl = await scopeDeclaration(files[file], selector, read);
        if (decl !== undefined) decls.set(file, decl);
      }));
    }
    matches = candidates.filter(file => decls.has(file) || indexed.includes(file));
  }

  const limit = 20;
  const visible = matches.length === 1 ? matches : matches.slice(offset, offset + limit);
  const candidates = (target && !matches.length ? eligible : visible).map(file => ({
    path: file,
    evidence: [
      ...(target !== undefined ? ["exact indexed path"] : []),
      ...(decls.has(file) ? [`${selector!.name} declared at line ${decls.get(file)!.line}${decls.get(file)!.snippet ? `: ${decls.get(file)!.snippet}` : ""}`]
        : selector && matches.includes(file) ? [`indexed symbol: ${symbol}`] : []),
      ...(routeFiles.get(file) ?? []).slice(0, limit).map(item => `static route: ${item}`),
    ],
  }));

  let verify = new Map<string, string>();
  let importerCount = 0;
  let moduleOnly: string[] = [];
  if (matches.length === 1) {
    const [file] = matches;
    const entry = files[file];
    const importers = indexer.getDependencies(file, "importedBy").importedBy;
    importerCount = importers.length;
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
    moduleOnly = importers.filter(importer => !verify.has(importer));
  }
  const verification = [...verify.keys()].sort();
  const total = matches.length === 1 ? verification.length : matches.length;
  const nextOffset = offset + limit;
  const status = matches.length === 1 ? "matched" : matches.length > 1 ? "ambiguous" : target && eligible.length ? "path-only" : "unresolved";
  const result = {
    status,
    candidateCount: matches.length,
    candidates,
    importerCount,
    verifyCount: verification.length,
    verify: verification.slice(offset, nextOffset).map(file => ({ path: file, evidence: verify.get(file)! })),
    ...(moduleOnly.length ? { moduleOnlyCount: moduleOnly.length, moduleOnly: moduleOnly.slice(0, limit) } : {}),
    ...(matches.length === 1 ? { impact: analyzeChangeImpact(indexer, matches[0], impactLimit) } : {}),
    ...(nextOffset < total ? { nextOffset } : {}),
  };
  const checked = [...new Set([...candidates.map(candidate => candidate.path), ...verification, ...previouslyDrifted])];
  const drifted = await detectDriftedFiles(indexer.root, files, checked);
  for (const file of checked) {
    if (failedReads.has(file)) unreadable.add(file);
  }
  return { result, drifted: [...new Set([...drifted, ...unreadable])].sort() };
}
