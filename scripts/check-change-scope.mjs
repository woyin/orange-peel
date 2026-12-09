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

async function affected(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      stdin: { type: "boolean" },
      quiet: { type: "boolean", short: "q" },
      json: { type: "boolean", short: "j" },
      depth: { type: "string", short: "d" },
    },
  });
  const depth = values.depth === undefined ? undefined : Number(values.depth);
  if (depth !== undefined && (!/^\d+$/.test(values.depth) || !Number.isSafeInteger(depth) || depth < 1)) {
    throw new Error("--depth requires a positive integer");
  }
  if (values.stdin) {
    process.stdin.setEncoding("utf8");
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    for (const file of input.split(/\r?\n/)) {
      if (file.trim()) positionals.push(file);
    }
  }

  const distAffected = new URL("../dist/src/affected-tests.js", import.meta.url);
  const distIndexer = new URL("../dist/src/indexer.js", import.meta.url);
  const { findAffectedTests } = await import(existsSync(distAffected) ? distAffected.href : "../src/affected-tests.ts");
  const { ProjectIndexer } = await import(existsSync(distIndexer) ? distIndexer.href : "../src/indexer.ts");
  const cacheDir = await mkdtemp(path.join(tmpdir(), "orange-peel-affected-"));
  try {
    const indexer = new ProjectIndexer(process.cwd(), { cachePath: path.join(cacheDir, "index.json") });
    const result = await findAffectedTests(indexer, positionals, { depth });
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

async function main([action, ...args]) {
  if (action === "affected") return affected(args);
  const [baselineFile, ...allowed] = args;
  if (action === "snapshot" && baselineFile === undefined) {
    console.log(JSON.stringify(await snapshot(process.cwd())));
    return;
  }
  if (action !== "check" || !baselineFile) {
    throw new Error("Usage: orange-peel-scope snapshot | check <snapshot.json> [allowed-file ...] | affected [--stdin] [--quiet|-q] [--json|-j] [--depth|-d <n>] [file ...]");
  }
  const approved = new Set(allowed.map(allowedPath));
  const before = JSON.parse(await readFile(baselineFile, "utf8"));
  const after = await snapshot(process.cwd());
  if (before.root !== after.root || before.head !== after.head || !before.files ||
      typeof before.files !== "object" || Array.isArray(before.files)) {
    throw new Error("Use a snapshot from the same worktree and HEAD, before committing the change");
  }
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  const changed = [...paths].sort().filter(file => JSON.stringify(Object.hasOwn(before.files, file) ? before.files[file] : null) !==
    JSON.stringify(after.files[file] ?? null));
  const outOfScope = changed.filter(file => !approved.has(file));
  console.log(JSON.stringify({ changed, outOfScope }, null, 2));
  process.exitCode = outOfScope.length ? 1 : 0;
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
