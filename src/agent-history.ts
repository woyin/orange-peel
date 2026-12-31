import { execFileSync } from "node:child_process";
import path from "node:path";
import type { ProjectIndexer } from "./indexer.ts";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_COCHANGES = 20;
const MAX_EVIDENCE_PER_COCHANGE = 5;
const MAX_SUBJECT_LENGTH = 200;
const BULK_FILE_THRESHOLD = 20;
const MAX_GIT_OUTPUT_BYTES = 256 * 1024;
const GIT_TIMEOUT_MS = 10_000;

export interface HistoryCommitEvidence {
  commit: string;
  subject: string;
}

export interface HistoryCoChange {
  path: string;
  together: number;
  denominator: number;
  ratio: number;
  evidence: HistoryCommitEvidence[];
}

export interface HistoryReport {
  path: string;
  base: string;
  limit: number;
  commitCount: number;
  truncated: boolean;
  bulkFiltered: number;
  coChanges: HistoryCoChange[];
  coChangesTruncated: boolean;
  causal: false;
  note: string;
}

function historyPath(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("path must be a non-empty string");
  if (value.length > 1024) throw new Error("path is too long");
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("path must not contain control characters");
  const slashed = value.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (/^[A-Za-z]:\//.test(slashed)) throw new Error("path must be repository-relative");
  const normalized = path.posix.normalize(slashed);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") || path.posix.isAbsolute(normalized)) {
    throw new Error("path must be a repository-relative path inside the repository");
  }
  if (normalized.startsWith("-")) throw new Error("path must not start with '-'");
  return normalized;
}

function historyBase(value: unknown): string {
  const ref = value === undefined ? "HEAD" : value;
  if (typeof ref !== "string" || !ref.trim()) throw new Error("base must be a non-empty string");
  if (ref.length > 256) throw new Error("base is too long");
  if (/[\x00-\x20\x7f]/.test(ref)) throw new Error("base must not contain whitespace or control characters");
  if (ref.startsWith("-")) throw new Error("base must not start with '-'");
  return ref;
}

function historyLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_LIMIT;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("limit must be a positive safe integer");
  }
  return Math.min(value, MAX_LIMIT);
}

function isOutputOverflow(error: unknown): boolean {
  const code = (error as { code?: string } | undefined)?.code;
  return code === "ENOBUFS" || /ENOBUFS|maxBuffer/i.test(String((error as Error | undefined)?.message ?? ""));
}

function git(root: string, args: string[], maxBuffer = MAX_GIT_OUTPUT_BYTES): string {
  return execFileSync("git", ["--no-pager", "-c", "core.quotepath=false", "--literal-pathspecs", ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer,
    timeout: GIT_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
  });
}

function resolveBase(root: string, ref: string): string {
  let resolved: string;
  try {
    resolved = git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  } catch {
    throw new Error(`base must resolve to a commit in this Git repository: ${ref}`);
  }
  if (!/^[0-9a-f]{40,64}$/.test(resolved)) throw new Error(`base did not resolve to a commit: ${ref}`);
  return resolved;
}

function sanitizeSubject(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_SUBJECT_LENGTH);
}

/** Parses `git show --format=%s%x1e --name-only -z` output. */
function parseCommit(raw: string): { subject: string; files: string[] } {
  const nul = raw.indexOf("\0");
  const header = nul === -1 ? raw : raw.slice(0, nul);
  const subject = sanitizeSubject(header.split("\x1e")[0] ?? "");
  if (nul === -1) return { subject, files: [] };
  const files = raw.slice(nul + 1).split("\0")
    .map((item, index) => (index === 0 ? item.replace(/^\n/, "") : item))
    .filter(Boolean);
  return { subject, files };
}

export async function queryHistory(indexer: ProjectIndexer, args: Record<string, unknown>): Promise<HistoryReport> {
  const target = historyPath(args.path);
  const ref = historyBase(args.base);
  const limit = historyLimit(args.limit);
  const root = indexer.root;
  const base = resolveBase(root, ref);

  const logRaw = git(root, [
    "log", `--max-count=${limit + 1}`, "--no-merges", "--format=%H", base, "--", target,
  ]);
  const commits = logRaw.split("\n").map(line => line.trim()).filter(line => /^[0-9a-f]{40,64}$/.test(line));
  const truncated = commits.length > limit;
  const examined = commits.slice(0, limit);

  const coChanges = new Map<string, { together: number; evidence: HistoryCommitEvidence[] }>();
  let commitCount = 0;
  let bulkFiltered = 0;

  for (const sha of examined) {
    let parsed: { subject: string; files: string[] };
    try {
      parsed = parseCommit(git(root, ["show", "--format=%s%x1e", "--name-only", "-z", "--relative", sha]));
    } catch (error) {
      if (isOutputOverflow(error)) {
        bulkFiltered += 1;
        continue;
      }
      throw error;
    }
    if (parsed.files.length > BULK_FILE_THRESHOLD) {
      bulkFiltered += 1;
      continue;
    }
    commitCount += 1;
    for (const file of parsed.files) {
      if (file === target) continue;
      const entry = coChanges.get(file) ?? { together: 0, evidence: [] };
      entry.together += 1;
      if (entry.evidence.length < MAX_EVIDENCE_PER_COCHANGE) {
        entry.evidence.push({ commit: sha, subject: parsed.subject });
      }
      coChanges.set(file, entry);
    }
  }

  const rows = [...coChanges.entries()]
    .map(([file, entry]) => ({
      path: file,
      together: entry.together,
      denominator: commitCount,
      ratio: entry.together / commitCount,
      evidence: entry.evidence,
    }))
    .sort((a, b) => b.together - a.together || a.path.localeCompare(b.path));

  return {
    path: target,
    base,
    limit,
    commitCount,
    truncated,
    bulkFiltered,
    coChanges: rows.slice(0, MAX_COCHANGES),
    coChangesTruncated: rows.length > MAX_COCHANGES,
    causal: false,
    note: `Co-change counts are correlation in baseline-reachable history, not causal evidence. denominator is the number of examined non-bulk commits touching path; merge commits and commits changing more than ${BULK_FILE_THRESHOLD} files are excluded, and at most ${limit} commits are examined.`,
  };
}
