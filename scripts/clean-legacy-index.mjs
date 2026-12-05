#!/usr/bin/env node
import { lstat, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const IGNORED_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", "target", "vendor",
  "__pycache__", ".cache", "coverage", ".turbo", ".venv", "venv", ".pi",
]);

const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rs", ".java", ".kt", ".c", ".cpp", ".h", ".hpp",
  ".cs", ".rb", ".php", ".swift",
]);

const INDEX_FILENAMES = new Set(["PROJECT_INDEX.md", "FOLDER_INDEX.md"]);

const LEGACY_CONFIG_PATHS = [
  ".claude/locale-config.json",
  ".cursor/index-config.json",
  ".cursor/rules/doc-maintenance.md",
  ".windsurf/rules/doc-maintenance.md",
  ".kiro/rules/doc-maintenance.md",
  ".kiro/steering/index-system.md",
];

const MAX_FILE_SIZE = 2 * 1024 * 1024;

function isLegacyHeaderBlock(block) {
  const hasInput = /(?:Input|输入)\s*[:：]/i.test(block);
  const hasOutput = /(?:Output|输出)\s*[:：]/i.test(block);
  const hasSelfRef = /(?:Self-reference|自指|一旦我|变化时|更新我|update this header)/i.test(block);
  return hasInput && hasOutput && hasSelfRef;
}

function matchTopCommentBlock(text) {
  const leadingWs = text.match(/^[ \t\r\n]*/)[0];
  const rest = text.slice(leadingWs.length);

  // 1. Block comment: /** ... */
  if (rest.startsWith("/**")) {
    const end = rest.indexOf("*/", 3);
    if (end !== -1) {
      const block = rest.slice(0, end + 2);
      const after = rest.slice(end + 2).replace(/^[ \t]*(?:\r?\n)*/, "");
      return { block, after };
    }
  }

  // 2. Triple-quoted docstring: """ ... """ or ''' ... '''
  for (const quote of ['"""', "'''"]) {
    if (rest.startsWith(quote)) {
      const end = rest.indexOf(quote, 3);
      if (end !== -1) {
        const block = rest.slice(0, end + 3);
        const after = rest.slice(end + 3).replace(/^[ \t]*(?:\r?\n)*/, "");
        return { block, after };
      }
    }
  }

  // 3. Consecutive line comments: //!, //, or #
  for (const prefix of ["//!", "//", "#"]) {
    if (rest.startsWith(prefix)) {
      const lines = rest.split(/\r?\n/);
      let count = 0;
      while (count < lines.length && lines[count].startsWith(prefix)) {
        count++;
      }
      if (count > 0) {
        const block = lines.slice(0, count).join("\n");
        let restLines = lines.slice(count);
        while (restLines.length > 0 && restLines[0].trim() === "") {
          restLines = restLines.slice(1);
        }
        const eol = text.includes("\r\n") ? "\r\n" : "\n";
        return { block, after: restLines.join(eol) };
      }
    }
  }

  return null;
}

/**
 * Strip one or more legacy self-referential headers from the very top of a source file.
 * Preserves UTF-8 BOM, leading shebang (#!), and leading <?php tag.
 */
export function stripLegacyHeaders(content) {
  let bom = "";
  let body = content;
  if (body.startsWith("\uFEFF")) {
    bom = "\uFEFF";
    body = body.slice(1);
  }

  let prefix = "";
  const shebang = body.match(/^#![^\r\n]*\r?\n/);
  if (shebang) {
    prefix = shebang[0];
    body = body.slice(shebang[0].length);
  } else {
    const phpTag = body.match(/^<\?php[ \t]*\r?\n/);
    if (phpTag) {
      prefix = phpTag[0];
      body = body.slice(phpTag[0].length);
    }
  }

  let removedCount = 0;
  while (true) {
    const matched = matchTopCommentBlock(body);
    if (!matched || !isLegacyHeaderBlock(matched.block)) break;
    body = matched.after;
    removedCount++;
  }

  if (removedCount === 0) {
    return { changed: false, removedCount: 0, content };
  }

  return { changed: true, removedCount, content: bom + prefix + body };
}

async function* walkFiles(root, folder = ".") {
  const entries = await readdir(path.join(root, folder), { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const rel = folder === "." ? entry.name : `${folder}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) yield* walkFiles(root, rel);
    } else if (entry.isFile()) {
      yield rel;
    }
  }
}

export async function cleanLegacyIndex(targetDir, options = {}) {
  const { apply = false, includeConfigs = false } = options;
  const root = path.resolve(targetDir);
  const indexFiles = [];
  const headerFiles = [];
  const configFiles = [];

  for (const rel of LEGACY_CONFIG_PATHS) {
    try {
      const st = await lstat(path.join(root, rel));
      if (st.isFile()) {
        configFiles.push(rel);
        if (apply && includeConfigs) {
          await rm(path.join(root, rel));
        }
      }
    } catch {
      // Ignore missing config files.
    }
  }

  for await (const rel of walkFiles(root)) {
    const base = path.posix.basename(rel);
    const abs = path.join(root, rel);

    if (INDEX_FILENAMES.has(base)) {
      indexFiles.push(rel);
      if (apply) await rm(abs);
      continue;
    }

    const ext = path.extname(rel).toLowerCase();
    if (!CODE_EXTENSIONS.has(ext)) continue;

    const st = await lstat(abs);
    if (st.size > MAX_FILE_SIZE) continue;

    const original = await readFile(abs, "utf8");
    const result = stripLegacyHeaders(original);
    if (result.changed) {
      headerFiles.push({ path: rel, removedCount: result.removedCount });
      if (apply) await writeFile(abs, result.content, "utf8");
    }
  }

  return { root, apply, includeConfigs, indexFiles, headerFiles, configFiles };
}

function parseCliArgs(argv) {
  let targetDir = ".";
  let apply = false;
  let includeConfigs = false;
  let help = false;

  for (const arg of argv) {
    if (arg === "--apply") apply = true;
    else if (arg === "--include-configs") includeConfigs = true;
    else if (arg === "-h" || arg === "--help") help = true;
    else if (!arg.startsWith("-")) targetDir = arg;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return { targetDir, apply, includeConfigs, help };
}

async function main() {
  const { targetDir, apply, includeConfigs, help } = parseCliArgs(process.argv.slice(2));
  if (help) {
    console.log(`Usage: node clean-legacy-index.mjs [targetDir] [--apply] [--include-configs]

Defaults to dry-run mode (no files modified).
  --apply            Delete PROJECT_INDEX.md / FOLDER_INDEX.md and strip legacy top headers.
  --include-configs  Also delete known legacy config/rule files when used with --apply.
`);
    return;
  }

  const report = await cleanLegacyIndex(targetDir, { apply, includeConfigs });
  const mode = apply ? "APPLIED" : "DRY-RUN";
  console.log(`[${mode}] ${report.root}`);
  console.log(`Static index files (${report.indexFiles.length}):`);
  for (const file of report.indexFiles) console.log(`  - ${file}`);
  console.log(`Source files with legacy headers (${report.headerFiles.length}):`);
  for (const item of report.headerFiles) {
    console.log(`  - ${item.path} (${item.removedCount} header block${item.removedCount > 1 ? "s" : ""})`);
  }
  console.log(`Legacy config/rule files (${report.configFiles.length}${apply && !includeConfigs ? ", kept; pass --include-configs to delete" : ""}):`);
  for (const file of report.configFiles) console.log(`  - ${file}`);
  if (!apply) {
    console.log("\nRe-run with --apply to make these changes.");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
