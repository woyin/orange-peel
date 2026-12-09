import type { ProjectIndexer } from "./indexer.ts";

export const changeScopeDescription = "Suggest files to change and direct importers to verify from an exact indexed path, exported symbol, or static URL. Combine selectors to narrow ambiguous matches. Results are evidence for scope review, never write approval.";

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

  const routes = typeof route === "string"
    ? await indexer.getRoutes(route, typeof method === "string" ? method : undefined)
    : undefined;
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

  const target = typeof path === "string" ? path.replace(/^\.\//, "") : undefined;
  const matches = Object.keys(files).sort().filter(file => {
    const entry = files[file];
    return (target === undefined || target === file) &&
      (typeof symbol !== "string" || entry.exports.includes(symbol) || entry.symbols?.some(item => item.name === symbol)) &&
      (!routes || routeFiles.has(file));
  });

  const limit = 20;
  const candidates = (matches.length === 1 ? matches : matches.slice(offset, offset + limit)).map(file => ({
    path: file,
    evidence: [
      ...(target !== undefined ? ["exact indexed path"] : []),
      ...(symbol ? [`indexed symbol: ${symbol}`] : []),
      ...(routeFiles.get(file) ?? []).slice(0, limit).map(item => `static route: ${item}`),
    ],
  }));

  const verify = new Map<string, string>();
  let importerCount = 0;
  if (matches.length === 1) {
    const [file] = matches;
    const entry = files[file];
    const importers = indexer.getDependencies(file, "importedBy").importedBy;
    importerCount = importers.length;
    for (const importer of importers) {
      verify.set(importer, entry.language === "Go" && !files[importer].resolvedImports.includes(file)
        ? `imports the Go package containing ${file}`
        : `direct importer of ${file}`);
    }
    if (entry.language === "Go" && typeof symbol === "string") {
      const references = await indexer.getReferences(file, symbol);
      for (const reference of references.references) {
        if (reference.path !== file) verify.set(reference.path, `Go reference candidate for ${symbol}`);
      }
    }
  }
  const verification = [...verify.keys()].sort();
  const total = matches.length === 1 ? verification.length : matches.length;
  const nextOffset = offset + limit;
  return {
    status: matches.length === 1 ? "matched" : matches.length > 1 ? "ambiguous" : "unresolved",
    candidateCount: matches.length,
    candidates,
    importerCount,
    verifyCount: verification.length,
    verify: verification.slice(offset, nextOffset).map(file => ({ path: file, evidence: verify.get(file)! })),
    ...(nextOffset < total ? { nextOffset } : {}),
  };
}
