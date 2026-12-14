#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { lstat, mkdtemp, readFile, readlink, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const decoder = new TextDecoder("utf-8", { fatal: true });

function git(cwd, ...args) {
  const output = execFileSync("git", args, { cwd, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  try {
    return decoder.decode(output);
  } catch (error) {
    throw new Error("Scope check requires UTF-8 Git paths", { cause: error });
  }
}

async function fingerprint(root, file) {
  const absolute = path.resolve(root, file);
  let stat;
  try {
    stat = await lstat(absolute);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
  if (stat.isDirectory()) return null; // A directory can replace a removed tracked file.
  if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error(`Unsupported Git path: ${file}`);
  const hash = createHash("sha256");
  if (stat.isSymbolicLink()) {
    hash.update(await readlink(absolute, { encoding: "buffer" }));
    return ["link", hash.digest("hex")];
  }
  for await (const chunk of createReadStream(absolute)) hash.update(chunk);
  return [stat.mode & 0o111 ? "executable" : "file", hash.digest("hex")];
}

async function snapshot(cwd) {
  const root = await realpath(git(cwd, "rev-parse", "--show-toplevel").replace(/\n$/, ""));
  const head = git(root, "rev-parse", "HEAD").trim();
  const records = git(root, "--no-optional-locks", "status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=none");
  const files = Object.create(null);
  for (const record of records.split("\0").filter(Boolean)) {
    // Porcelain v2 type 1 records contain XY status, submodule flags, three modes,
    // and two object IDs before the unquoted path. A zero worktree mode means missing.
    const tracked = record.match(/^(1 [^ ]+ N\.\.\. [0-7]{6} [0-7]{6} ([0-7]{6}) [^ ]+ [^ ]+ )([\s\S]+)$/);
    const untracked = record.startsWith("? ");
    if (!tracked && !untracked) throw new Error("Scope check requires Git status without conflicts or changed submodules");
    const file = tracked ? tracked[3] : record.slice(2);
    if (file.endsWith("/")) throw new Error(`Scope check cannot inspect the nested repository at ${file}`);
    const worktree = tracked?.[2] === "000000" ? null : await fingerprint(root, file);
    (files[file] ??= []).push([tracked?.[1] ?? "?", worktree]);
  }
  return { root, head, files };
}

function allowedPath(value) {
  if (!value || path.isAbsolute(value) || value.split("/").includes("..") ||
      value.includes("\0") || path.posix.normalize(value) !== value || value === "." || value.endsWith("/")) {
    throw new Error(`Expected an exact repository-relative file path: ${value}`);
  }
  return value;
}

async function appendStdinFiles(files) {
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  for (const file of input.split(/\r?\n/)) {
    if (file.trim()) files.push(file);
  }
}

async function affected(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      stdin: { type: "boolean" },
      strict: { type: "boolean" },
      quiet: { type: "boolean", short: "q" },
      json: { type: "boolean", short: "j" },
      depth: { type: "string", short: "d" },
    },
  });
  const depth = values.depth === undefined ? undefined : Number(values.depth);
  if (depth !== undefined && (!/^\d+$/.test(values.depth) || !Number.isSafeInteger(depth) || depth < 1)) {
    throw new Error("--depth requires a positive integer");
  }
  if (values.stdin) await appendStdinFiles(positionals);

  const distAffected = new URL("../dist/src/affected-tests.js", import.meta.url);
  const distIndexer = new URL("../dist/src/indexer.js", import.meta.url);
  const { findAffectedTests } = await import(existsSync(distAffected) ? distAffected.href : "../src/affected-tests.ts");
  const { ProjectIndexer } = await import(existsSync(distIndexer) ? distIndexer.href : "../src/indexer.ts");
  const cacheDir = await mkdtemp(path.join(tmpdir(), "orange-peel-affected-"));
  try {
    const indexer = new ProjectIndexer(process.cwd(), { cachePath: path.join(cacheDir, "index.json") });
    const result = await findAffectedTests(indexer, positionals, { depth });
    if (values.strict && result.missingFiles.length) {
      console.error(`Unindexed input files: ${result.missingFiles.join(", ")}`);
      process.exitCode = 1;
    }
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const { path, hop } of result.affectedTests) {
        console.log(values.quiet ? path : `${path} (hop ${hop})`);
      }
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

async function impact(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      stdin: { type: "boolean" },
      base: { type: "string", default: "HEAD" },
      baseline: { type: "boolean" },
      explain: { type: "boolean" },
      markdown: { type: "boolean", short: "m" },
      json: { type: "boolean", short: "j" },
      depth: { type: "string", short: "d" },
      limit: { type: "string" },
    },
  });
  for (const option of ["depth", "limit"]) {
    const value = values[option];
    if (value !== undefined && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)) {
      throw new Error(`--${option} requires a positive integer`);
    }
  }
  const cwd = process.cwd();
  if (values.baseline) {
    if (values.stdin || positionals.length) {
      throw new Error("impact --baseline analyzes the Git baseline and the worktree; do not pass files");
    }
    const { analyzeGitImpact, formatGitImpactMarkdown } = await import("./git-impact.mjs");
    const result = await analyzeGitImpact(cwd, {
      base: values.base,
      depth: values.depth === undefined ? undefined : Number(values.depth),
      explain: values.explain,
      limit: values.limit === undefined ? undefined : Number(values.limit),
    });
    console.log(values.json ? JSON.stringify(result, null, 2) : await formatGitImpactMarkdown(result));
    return;
  }
  if (values.stdin) await appendStdinFiles(positionals);
  const files = values.stdin || positionals.length
    ? positionals
    : git(cwd, "diff", "--name-only", "-z", "--end-of-options", values.base, "--").split("\0").filter(Boolean);

  const distImpact = new URL("../dist/src/diff-impact.js", import.meta.url);
  const distIndexer = new URL("../dist/src/indexer.js", import.meta.url);
  const { analyzeDiffImpact, formatDiffImpactMarkdown } = await import(existsSync(distImpact) ? distImpact.href : "../src/diff-impact.ts");
  const { ProjectIndexer } = await import(existsSync(distIndexer) ? distIndexer.href : "../src/indexer.ts");
  const cacheDir = await mkdtemp(path.join(tmpdir(), "orange-peel-impact-"));
  try {
    const indexer = new ProjectIndexer(cwd, { cachePath: path.join(cacheDir, "index.json") });
    const report = await analyzeDiffImpact(indexer, files, {
      depth: values.depth === undefined ? undefined : Number(values.depth),
      explain: values.explain,
      limit: values.limit === undefined ? undefined : Number(values.limit),
    });
    console.log(values.json ? JSON.stringify(report, null, 2) : formatDiffImpactMarkdown(report));
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

async function main([action, ...args]) {
  if (action === "affected") return affected(args);
  if (action === "impact") return impact(args);
  const [baselineFile, ...allowed] = args;
  if (action === "snapshot" && baselineFile === undefined) {
    console.log(JSON.stringify(await snapshot(process.cwd())));
    return;
  }
  if (action !== "check" || !baselineFile) {
    throw new Error("Usage: orange-peel-scope snapshot | check <snapshot.json> [file[#symbol] ...] | affected [--stdin] [--strict] [--quiet|-q] [--json|-j] [--depth|-d <n>] [file ...] | impact [--stdin] [--base <ref>] [--baseline] [--explain] [--markdown|-m] [--json|-j] [--depth|-d <n>] [--limit <n>] [file ...]");
  }
  const approved = new Set();
  const allowedByFile = new Map();
  for (const entry of allowed) {
    const separator = entry.indexOf("#");
    if (separator === -1) {
      approved.add(allowedPath(entry));
      continue;
    }
    const file = allowedPath(entry.slice(0, separator));
    const symbol = entry.slice(separator + 1);
    if (!symbol || /[\s#]/.test(symbol)) throw new Error(`Expected a symbol name after #: ${entry}`);
    const symbols = allowedByFile.get(file) ?? [];
    symbols.push(symbol);
    allowedByFile.set(file, symbols);
  }
  const before = JSON.parse(await readFile(baselineFile, "utf8"));
  const after = await snapshot(process.cwd());
  if (before.root !== after.root || before.head !== after.head || !before.files ||
      typeof before.files !== "object" || Array.isArray(before.files)) {
    throw new Error("Use a snapshot from the same worktree and HEAD, before committing the change");
  }
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  const changed = [...paths].sort().filter(file => JSON.stringify(Object.hasOwn(before.files, file) ? before.files[file] : null) !==
    JSON.stringify(after.files[file] ?? null));
  const outOfScope = changed.filter(file => !approved.has(file) && !allowedByFile.has(file));
  const restrictedFiles = changed.filter(file => !approved.has(file) && allowedByFile.has(file));
  let symbolViolations = [];
  if (restrictedFiles.length) {
    const diffText = git(after.root, "diff", "-U0", "HEAD", "--", ...restrictedFiles);
    const distSymbols = new URL("../dist/src/symbol-ranges.js", import.meta.url);
    const { checkSymbolScopeViolations } = await import(existsSync(distSymbols) ? distSymbols.href : "../src/symbol-ranges.ts");
    const restrictedApprovals = new Map(restrictedFiles.map(file => [file, allowedByFile.get(file)]));
    symbolViolations = await checkSymbolScopeViolations(after.root, diffText, restrictedApprovals);
  }
  const report = symbolViolations.length ? { changed, outOfScope, symbolViolations } : { changed, outOfScope };
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = outOfScope.length || symbolViolations.length ? 1 : 0;
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
