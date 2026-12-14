import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const decoder = new TextDecoder("utf-8", { fatal: true });
const MAX_BUFFER = 256 * 1024 * 1024;
// Mirrors the indexer's per-file limit, so oversized blobs are never written to the snapshot.
const MAX_SNAPSHOT_BYTES = 512 * 1024;
const MAX_BATCH_BYTES = 16 * 1024 * 1024;

function git(cwd, args, input) {
  return execFileSync("git", args, { cwd, input, maxBuffer: MAX_BUFFER, stdio: ["pipe", "pipe", "pipe"] });
}

function gitText(cwd, args) {
  const output = git(cwd, args);
  try {
    return decoder.decode(output);
  } catch (error) {
    throw new Error("Impact analysis requires UTF-8 Git paths", { cause: error });
  }
}

function safePath(value) {
  if (!value || value.includes("\0") || path.isAbsolute(value) || value.split("/").includes("..") ||
      path.posix.normalize(value) !== value || value === "." || value.endsWith("/")) {
    throw new Error(`Unexpected Git path: ${value}`);
  }
  return value;
}

async function repositoryRoot(cwd) {
  let top;
  try {
    top = gitText(cwd, ["rev-parse", "--show-toplevel"]).trim();
  } catch {
    throw new Error("impact --baseline requires a Git worktree");
  }
  const [root, repo] = await Promise.all([realpath(cwd), realpath(top)]);
  if (root !== repo) throw new Error(`impact --baseline must run at the repository root: ${repo}`);
  return repo;
}

function resolveCommit(root, ref) {
  try {
    const commit = gitText(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]).trim();
    if (/^[0-9a-f]{40,64}$/.test(commit)) return commit;
  } catch {
    // Reported below with the requested ref.
  }
  throw new Error(`Baseline ref is unavailable: ${ref}`);
}

function changeSet(root, ref) {
  const raw = gitText(root, ["diff", "--name-status", "-z", "-M", "--no-ext-diff", "--no-color", ref, "--"]);
  const fields = raw.split("\0");
  const entries = [];
  for (let index = 0; fields[index];) {
    const status = fields[index++];
    if (status[0] === "R" || status[0] === "C") {
      entries.push({ status, from: safePath(fields[index++]), to: safePath(fields[index++]) });
    } else {
      entries.push({ status, path: safePath(fields[index++]) });
    }
  }
  const untracked = gitText(root, ["ls-files", "-z", "--others", "--exclude-standard"]).split("\0").filter(Boolean).map(safePath);
  const baseline = new Set();
  const worktree = new Set();
  for (const entry of entries) {
    if (entry.from !== undefined) {
      baseline.add(entry.from);
      worktree.add(entry.to);
      continue;
    }
    // Added paths do not exist at the baseline, so only the worktree index may see them.
    if (entry.status[0] !== "A") baseline.add(entry.path);
    if (entry.status[0] !== "D") worktree.add(entry.path);
  }
  for (const file of untracked) worktree.add(file);
  return { entries, untracked, baseline: [...baseline].sort(), worktree: [...worktree].sort() };
}

async function materialize(root, commit, target, languageForPath) {
  const records = gitText(root, ["ls-tree", "-r", "-z", "-l", "--full-tree", commit]).split("\0");
  const blobs = [];
  for (const record of records) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    const [mode, type, oid, size] = record.slice(0, tab).split(/\s+/);
    const file = safePath(record.slice(tab + 1));
    // Snapshots contain regular files only; symlinks and submodules are skipped, and so is
    // anything the indexer would never read: binary or unknown languages and oversized files.
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) continue;
    // The resolver also reads manifests and JSON configs referenced via tsconfig extends.
    const config = file.endsWith(".json") || ["go.mod", "Cargo.toml", "pyproject.toml", "pnpm-workspace.yaml"].includes(path.posix.basename(file));
    if (Number(size) > MAX_SNAPSHOT_BYTES || (!config && !languageForPath(file))) continue;
    blobs.push({ oid, file, executable: mode === "100755", size: Number(size) });
  }
  let cursor = 0;
  while (cursor < blobs.length) {
    const batch = [];
    let bytes = 0;
    // Read bounded byte ranges per cat-file call instead of buffering the whole tree at once.
    while (cursor < blobs.length && (!batch.length || bytes + blobs[cursor].size <= MAX_BATCH_BYTES)) {
      bytes += blobs[cursor].size;
      batch.push(blobs[cursor++]);
    }
    await extract(root, batch, target);
  }
  return blobs.length;
}

async function extract(root, batch, target) {
  const output = git(root, ["cat-file", "--batch"], batch.map(blob => `${blob.oid}\n`).join(""));
  let position = 0;
  for (const blob of batch) {
    const newline = output.indexOf(10, position);
    const [oid, type, size] = output.toString("utf8", position, newline).split(" ");
    if (oid !== blob.oid || type !== "blob") throw new Error(`Cannot read the Git blob for ${blob.file}`);
    const content = output.subarray(newline + 1, newline + 1 + Number(size));
    position = newline + 2 + Number(size);
    const absolute = path.resolve(target, blob.file);
    if (!absolute.startsWith(target + path.sep)) throw new Error(`Unexpected Git path: ${blob.file}`);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content, { mode: blob.executable ? 0o755 : 0o644 });
  }
}

function delta(before = [], after = []) {
  const oldNames = new Set(before);
  const newNames = new Set(after);
  return {
    added: after.filter(name => !oldNames.has(name)).sort(),
    removed: before.filter(name => !newNames.has(name)).sort(),
  };
}

function compareIndexes(baselineFiles, worktreeFiles, entries) {
  const paths = new Set([...Object.keys(baselineFiles), ...Object.keys(worktreeFiles)]);
  const previous = new Map();
  for (const { status, from, to } of entries) {
    if (!status.startsWith("R")) continue;
    previous.set(to, from);
    if (!Object.hasOwn(worktreeFiles, from)) paths.delete(from);
    paths.add(to);
  }
  const exports = [];
  const dependencies = [];
  for (const file of [...paths].sort()) {
    const before = baselineFiles[previous.get(file) ?? file];
    const after = worktreeFiles[file];
    const exportDelta = delta(before?.exports, after?.exports);
    if (exportDelta.added.length || exportDelta.removed.length) exports.push({ path: file, ...exportDelta });
    const dependencyDelta = delta(before?.resolvedImports, after?.resolvedImports);
    if (dependencyDelta.added.length || dependencyDelta.removed.length) dependencies.push({ path: file, ...dependencyDelta });
  }
  return { exports, dependencies };
}

let loaded;
async function loadImpact() {
  if (loaded) return loaded;
  const distImpact = new URL("../dist/src/diff-impact.js", import.meta.url);
  const distIndexer = new URL("../dist/src/indexer.js", import.meta.url);
  const distAnalyzer = new URL("../dist/src/analyzer.js", import.meta.url);
  const [impact, indexer, analyzer] = await Promise.all([
    import(existsSync(distImpact) ? distImpact.href : "../src/diff-impact.ts"),
    import(existsSync(distIndexer) ? distIndexer.href : "../src/indexer.ts"),
    import(existsSync(distAnalyzer) ? distAnalyzer.href : "../src/analyzer.ts"),
  ]);
  return loaded = { ...impact, ...indexer, ...analyzer };
}

export async function analyzeGitImpact(cwd, options = {}) {
  const base = options.base ?? "HEAD";
  const root = await repositoryRoot(cwd);
  const commit = resolveCommit(root, base);
  const changes = changeSet(root, commit);
  const { analyzeDiffSnapshot, ProjectIndexer, languageForPath } = await loadImpact();
  const temp = await mkdtemp(path.join(tmpdir(), "orange-peel-git-impact-"));
  try {
    const baselineRoot = path.join(temp, "baseline");
    await mkdir(baselineRoot, { recursive: true });
    await materialize(root, commit, baselineRoot, languageForPath);
    const cachePath = path.join(temp, "cache", "index.json");
    const analysis = { depth: options.depth, limit: options.limit, explain: options.explain };
    const baselineIndexer = new ProjectIndexer(baselineRoot, { cachePath });
    const before = await analyzeDiffSnapshot(baselineIndexer, changes.baseline, analysis);
    const worktreeIndexer = new ProjectIndexer(root, { cachePath });
    const after = await analyzeDiffSnapshot(worktreeIndexer, changes.worktree, analysis);
    const compared = compareIndexes(
      baselineIndexer.getCache().files,
      worktreeIndexer.getCache().files,
      changes.entries,
    );
    const newMembers = (before, after) => [...after].filter(item => !before.has(item)).sort();
    const deleted = changes.entries.filter(entry => entry.status[0] === "D").map(entry => entry.path);
    const added = [
      ...changes.entries.filter(entry => entry.status[0] === "A").map(entry => entry.path),
      ...changes.untracked,
    ].sort();
    const renamed = changes.entries
      .filter(entry => entry.from !== undefined)
      .map(entry => ({ from: entry.from, to: entry.to }))
      .sort((a, b) => a.from.localeCompare(b.from));
    return {
      base,
      commit,
      changeSet: {
        baseline: changes.baseline,
        worktree: changes.worktree,
        deleted,
        added,
        renamed,
        untracked: [...changes.untracked].sort(),
      },
      baseline: before.report,
      worktree: after.report,
      changes: {
        ...compared,
        newFileCycleFiles: newMembers(before.cyclicFiles, after.cyclicFiles),
        newFolderCycleFolders: newMembers(before.cyclicFolders, after.cyclicFolders),
      },
    };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function codeSpan(value) {
  const longestRun = Math.max(0, ...(value.match(/`+/g) ?? []).map(run => run.length));
  const fence = "`".repeat(longestRun + 1);
  return `${fence} ${value} ${fence}`;
}

function demote(markdown) {
  return markdown.replace(/^## Change impact\n\n/, "").replace(/^### /gm, "#### ");
}

export async function formatGitImpactMarkdown(result) {
  const { formatDiffImpactMarkdown } = await loadImpact();
  const { baseline, worktree, changeSet, changes } = result;
  const lines = [
    "## Change impact",
    "",
    `- Baseline ref: ${codeSpan(result.commit)} (${result.base})`,
    "",
    "### Baseline impact",
    demote(formatDiffImpactMarkdown(baseline)),
    "",
    "### Worktree impact",
    demote(formatDiffImpactMarkdown(worktree)),
    "",
    "### Change set",
    `- Deleted: ${changeSet.deleted.map(codeSpan).join(", ") || "None"}`,
    `- Added: ${changeSet.added.map(codeSpan).join(", ") || "None"}`,
    `- Renamed: ${changeSet.renamed.map(({ from, to }) => `${codeSpan(from)} -> ${codeSpan(to)}`).join(", ") || "None"}`,
    "",
    "### Export and dependency changes",
  ];
  if (!changes.exports.length && !changes.dependencies.length) lines.push("None.");
  for (const { path: file, added, removed } of changes.exports) {
    lines.push(`- ${codeSpan(file)} exports: +${added.join(", ") || "none"} / -${removed.join(", ") || "none"}`);
  }
  for (const { path: file, added, removed } of changes.dependencies) {
    lines.push(`- ${codeSpan(file)} dependencies: +${added.map(codeSpan).join(", ") || "none"} / -${removed.map(codeSpan).join(", ") || "none"}`);
  }
  lines.push(
    "",
    "### New cycle members",
    `- Files: ${changes.newFileCycleFiles.map(codeSpan).join(", ") || "None"}`,
    `- Folders: ${changes.newFolderCycleFolders.map(codeSpan).join(", ") || "None"}`,
  );
  return lines.join("\n");
}
