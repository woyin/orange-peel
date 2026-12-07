import path from "node:path";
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

export function formatFolder(indexer: ProjectIndexer, folderPath: string): string {
  const cache = indexer.getCache();
  const folder = path.relative(cache.root, path.resolve(cache.root, folderPath)).split(path.sep).join("/") || ".";
  const files = Object.values(cache.files).filter(file => file.folder === folder).sort((a, b) => a.path.localeCompare(b.path));
  if (files.length === 0) return `No indexed files in ${folder}.`;
  return [`${folder} · ${files.length} files`, ...files.flatMap(file => {
    const relative = (specifier: string) => file.language === "Python"
      ? specifier.startsWith(".") : specifier.startsWith("./") || specifier.startsWith("../");
    return [
      `- ${file.path} (${file.language})`,
      `  Exports: ${summarize(file.exports)}`,
      ...(file.symbols?.length ? [`  Symbols: ${summarize(file.symbols.map(symbol => symbol.receiver ? `${symbol.receiver}.${symbol.name}` : symbol.name))}`] : []),
      `  Internal imports: ${summarize(file.resolvedImports)}`,
      `  External imports: ${summarize(file.imports.filter(specifier => !relative(specifier) && !file.resolvedSpecifiers?.includes(specifier)))}`,
      `  Relative specifiers: ${summarize(file.imports.filter(relative))}`,
    ];
  })].join("\n");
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

export function formatRoutes(query: string, routes: FrameworkRoute[]): string {
  if (!routes.length) return `No indexed route matches ${query}.`;
  return routes.map(item => {
    const methods = item.methods?.join(", ");
    const source = item.line === undefined ? item.file : `${item.file}:${item.line}`;
    return `${[item.framework, item.kind, methods, item.route].filter(Boolean).join(" · ")} → ${source}`;
  }).join("\n");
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
