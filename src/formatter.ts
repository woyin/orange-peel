import path from "node:path";
import type { ProjectIndexer } from "./indexer.ts";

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
  if (direction !== "importedBy") {
    lines.push(`Imports: ${summarize(result.imports)}`, `Internal imports: ${summarize(result.resolvedImports)}`);
  }
  if (direction !== "imports") lines.push(`Imported by: ${summarize(result.importedBy)}`);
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
