import path from "node:path";
import type { RouteClientMatch } from "./api-clients.ts";
import type { ProjectIndexer } from "./indexer.ts";
import type { FrameworkRoute, ReferencesResult } from "./types.ts";

const summarize = (items: string[]) => items.join(", ") || "none";

export function formatOverview(indexer: ProjectIndexer, maxChars = 2500): string {
  const folders = indexer.getFolders();
  const languages = new Map<string, number>();
  const top = new Map<string, { count: number; exports: Set<string> }>();
  for (const folder of folders) {
    for (const [language, count] of Object.entries(folder.languages)) {
      languages.set(language, (languages.get(language) ?? 0) + count);
    }
    const name = folder.path.split("/")[0];
    const group = top.get(name) ?? { count: 0, exports: new Set<string>() };
    group.count += folder.fileCount;
    for (const symbol of folder.exports) group.exports.add(symbol);
    top.set(name, group);
  }
  const counts = [...languages.keys()].sort().map(language => `${language} ${languages.get(language)}`);
  const lines = [
    `Project index · ${Object.keys(indexer.getCache().files).length} files · ${folders.length} folders`,
    `Languages: ${summarize(counts)}`,
    ...[...top].map(([name, group]) => `${name}/ · ${group.count} files · exports: ${summarize([...group.exports].sort().slice(0, 5))}`),
    ...folders.flatMap(folder => folder.internalDeps.map(target => `${folder.path} → ${target}`)),
  ];
  const text = lines.join("\n");
  const limit = Math.max(0, Math.floor(maxChars));
  if (text.length <= limit) return text;
  if (limit === 0) return "";
  const boundary = text.lastIndexOf("\n", limit - 2);
  if (boundary > 0 && limit > 1) return text.slice(0, boundary) + "\n…";
  return text.slice(0, limit - 1).trimEnd() + "…";
}

export interface FolderFormatOptions {
  offset?: number;
  limit?: number;
  maxChars?: number;
  includeTests?: boolean;
}

function isTestFile(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  const parts = relPath.split("/");
  return /(?:_test\.go|\.(?:test|spec)\.[^.]+|^test_.*\.py|_test\.py)$/i.test(base) ||
    parts.some(part => part === "__tests__" || part === "tests" || part === "test");
}

function capList(items: string[], max: number, hint?: string): string {
  if (items.length <= max) return items.join(", ");
  const extra = `+${items.length - max} more${hint ? `; ${hint}` : ""}`;
  return `${items.slice(0, max).join(", ")} (${extra})`;
}

export function buildIndexGuideline(indexer: ProjectIndexer): string | undefined {
  const files = Object.values(indexer.getCache().files);
  const folders = indexer.getFolders();
  const edgeCount = folders.reduce((sum, folder) => sum + folder.internalDeps.length, 0);
  if (files.length < 45 && folders.length <= 4 && edgeCount <= 3) return undefined;
  const hasGo = files.some(file => file.language === "Go");
  const parts: string[] = [];
  if (edgeCount > 0) {
    parts.push("index_change_scope for single-call change scope, multi-hop blast radius, impacted tests, and cycle risk (resolves aliases and returns source snippets)");
    parts.push("index_deps for reverse impact (importedBy) and resolved internal dependencies");
  }
  parts.push("index_routes for web URL paths and their frontend HTTP/navigation callers");
  parts.push("index_flow for shortest dependency paths between files or symbols");
  if (hasGo) parts.push("index_refs for Go symbol references and interface implementers");
  parts.push("index_folder for unfamiliar directory exports");
  return `Use ${parts.join(", ")}. Use grep/read directly for known identifiers or small local lookups.`;
}

export function formatFolder(indexer: ProjectIndexer, folderPath: string, options: FolderFormatOptions = {}): string {
  const cache = indexer.getCache();
  const folder = path.relative(cache.root, path.resolve(cache.root, folderPath)).split(path.sep).join("/") || ".";
  const allFiles = Object.values(cache.files).filter(file => file.folder === folder).sort((a, b) => a.path.localeCompare(b.path));
  if (allFiles.length === 0) return `No indexed files in ${folder}.`;

  const prodFiles = allFiles.filter(file => !isTestFile(file.path));
  const testFiles = allFiles.filter(file => isTestFile(file.path));
  const expandTests = Boolean(options.includeTests) || prodFiles.length === 0;
  const targetFiles = expandTests ? allFiles : prodFiles;

  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const limit = Math.max(1, Math.floor(options.limit ?? 25));
  const maxChars = Math.max(200, Math.floor(options.maxChars ?? 4000));

  const header = expandTests || testFiles.length === 0
    ? `${folder} · ${targetFiles.length} files`
    : `${folder} · ${prodFiles.length} production files (${testFiles.length} test files collapsed)`;

  if (offset >= targetFiles.length) {
    return `${header}\nNo files at offset ${offset} (total ${targetFiles.length}).`;
  }

  const testFooter = !expandTests && testFiles.length > 0
    ? `Tests (${testFiles.length} files): ${capList(testFiles.map(file => path.posix.basename(file.path)), 6)} (pass includeTests=true to expand)`
    : "";

  const blocks: string[] = [];
  const endBound = Math.min(targetFiles.length, offset + limit);
  const reserveFooter = (testFooter ? testFooter.length + 1 : 0) + 72;
  let used = header.length;

  for (let i = offset; i < endBound; i++) {
    const file = targetFiles[i];
    const relative = (specifier: string) => file.language === "Python"
      ? specifier.startsWith(".") : specifier.startsWith("./") || specifier.startsWith("../");
    const external = file.imports.filter(specifier => !relative(specifier) && !file.resolvedSpecifiers?.includes(specifier));
    const exportSet = new Set(file.exports);
    const extraSymbols = (file.symbols ?? [])
      .map(symbol => symbol.receiver ? `${symbol.receiver}.${symbol.name}` : symbol.name)
      .filter(name => !exportSet.has(name));

    const lines = [`- ${file.path} (${file.language})`];
    if (file.exports.length) lines.push(`  Exports: ${capList(file.exports, 12)}`);
    if (extraSymbols.length) lines.push(`  Symbols: ${capList(extraSymbols, 8, "use index_refs for symbol lookup")}`);
    if (file.resolvedImports.length) lines.push(`  Internal imports: ${capList(file.resolvedImports, 10)}`);
    if (external.length) lines.push(`  External imports: ${capList(external, 10)}`);

    const block = lines.join("\n");
    if (blocks.length > 0 && used + 1 + block.length + reserveFooter > maxChars) break;
    blocks.push(block);
    used += 1 + block.length;
  }

  const shownEnd = offset + blocks.length;
  const out = [header, ...blocks];
  if (testFooter) out.push(testFooter);
  if (shownEnd < targetFiles.length) {
    out.push(`Showing ${offset + 1}–${shownEnd} of ${targetFiles.length} files. Use offset=${shownEnd} to continue.`);
  } else if (offset > 0) {
    out.push(`Showing ${offset + 1}–${shownEnd} of ${targetFiles.length} files.`);
  }
  return out.join("\n");
}

export function formatDeps(indexer: ProjectIndexer, filePath: string, direction: "imports" | "importedBy" | "both"): string {
  const result = indexer.getDependencies(filePath, direction);
  if (!result.exists) return `File is not indexed: ${result.path}`;
  const lines = [result.path];
  if ("package" in result && result.package) {
    const folder = indexer.getCache().files[result.path]?.folder ?? result.path;
    lines.push(`Package: ${folder} (${result.package})`);
  }
  if ("module" in result && result.module) lines.push(`Module: ${result.module}`);
  if (direction !== "importedBy") {
    lines.push(`Imports: ${summarize(result.imports)}`, `Internal imports: ${summarize(result.resolvedImports)}`);
  }
  if (direction !== "imports") {
    // Go packages have many importers; group them by package folder to keep the line readable.
    lines.push(`Imported by: ${result.package && result.importedBy.length > 1 ? groupFolders(result.importedBy) : summarize(result.importedBy)}`);
  }
  return lines.join("\n");
}

function groupFolders(files: string[]): string {
  const groups = new Map<string, string[]>();
  for (const file of files) {
    const folder = path.posix.dirname(file);
    groups.set(folder, [...(groups.get(folder) ?? []), path.posix.basename(file)]);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([folder, names]) => names.length === 1
    ? path.posix.join(folder, names[0])
    : `${folder} (${names.length} files: ${names.slice(0, 6).join(", ")}${names.length > 6 ? ", …" : ""})`).join("; ") || "none";
}

export function formatRoutes(query: string, routes: FrameworkRoute[], clients?: RouteClientMatch[]): string {
  const lines = routes.length ? routes.map(item => {
    const methods = item.methods?.join(", ");
    const source = item.line === undefined ? item.file : `${item.file}:${item.line}`;
    return `${[item.framework, item.kind, methods, item.route].filter(Boolean).join(" · ")} → ${source}`;
  }) : [`No indexed route matches ${query}.`];
  if (clients?.length) {
    lines.push("", "Frontend callers:");
    for (const { file, line, method, rawUrl, snippet } of clients) {
      lines.push(`  ${file}:${line}${method ? ` [${method}]` : ""} ${rawUrl} — ${snippet}`);
    }
  }
  return lines.join("\n");
}

export function formatRefs(result: ReferencesResult): string {
  const first = result.definitions[0];
  const where = result.package ? ` in package ${result.package.name}${result.package.importPath ? ` (${result.package.importPath})` : ""}` : "";
  if (!first) return [`No symbol ${result.symbol} at ${result.path}.${where}.`, ...result.notes.map(note => `Note: ${note}`)].join("\n");
  const extra = result.definitions.length > 1 ? ` (+${result.definitions.length - 1} more declarations)` : "";
  const lines = [`${first.path}:${first.line} · ${result.symbol}${first.receiver ? ` (${first.kind} on ${first.receiver})` : ` (${first.kind})`}${where}${extra}`];
  if (result.kind === "implementations") {
    lines.push(`Implementations: ${result.implementations.length}`);
    lines.push(...result.implementations.map(item => `  ${item.type} — ${item.path}:${item.line}`));
  } else {
    lines.push(`References: ${result.references.length}${result.references.some(ref => ref.test) ? ` (${result.references.filter(ref => ref.test).length} in test files)` : ""}`);
    const counts = new Map<string, number>();
    for (const ref of result.references) counts.set(ref.how, (counts.get(ref.how) ?? 0) + 1);
    const order = ["same-package", "qualified", "dot-import", "method-name"];
    const labels: Record<string, string> = { "same-package": "same package", qualified: "qualified", "dot-import": "dot import", "method-name": "method name" };
    if (counts.size > 1) lines.push(`Matched by: ${order.filter(how => counts.has(how)).map(how => `${labels[how]} ${counts.get(how)}`).join(", ")}`);
    lines.push(...result.references.map(ref => `  ${ref.path}:${ref.line}: ${ref.text}${ref.test ? " [test]" : ""}`));
  }
  lines.push(...result.definitions.slice(1).map(item => `Also declared at ${item.path}:${item.line}${item.receiver ? ` (${item.kind} on ${item.receiver})` : ` (${item.kind})`}`));
  lines.push(...result.notes.map(note => `Note: ${note}`));
  return lines.join("\n");
}

export function exportMarkdown(indexer: ProjectIndexer): string {
  const folders = indexer.getFolders();
  const ids = new Map(folders.map((folder, index) => [folder.path, `folder${index}`]));
  const cell = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/\|/g, "&#124;").replace(/[\r\n]/g, " ");
  const label = (text: string) => text.replace(/["#&<>\[\]`\r\n]/g, char => `#${char.charCodeAt(0)};`);
  const [totals, languages] = formatOverview(indexer, Infinity).split("\n");
  return [
    "# Project index", "", "## Overview", "", cell(totals), "", cell(languages),
    "", "## Directories", "", "| Directory | Files | Languages | Exports | Internal dependencies |", "| --- | ---: | --- | --- | --- |",
    ...folders.map(folder => `| ${cell(folder.path)} | ${folder.fileCount} | ${cell(summarize(Object.entries(folder.languages).sort().map(([language, count]) => `${language} ${count}`)))} | ${cell(summarize(folder.exports))} | ${cell(summarize(folder.internalDeps))} |`),
    "", "## Folder dependencies", "", "```mermaid", "graph TB",
    ...folders.map(folder => `  ${ids.get(folder.path)}["${label(folder.path)}"]`),
    ...folders.flatMap(folder => folder.internalDeps.map(target => `  ${ids.get(folder.path)} --> ${ids.get(target)}`)),
    "```", "",
  ].join("\n");
}
