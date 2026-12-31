import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, chmod, constants as fsConstants, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildFixtureSuite, sha256Hex } from "./agent-fixtures.mjs";
import { ARMS, PROTOCOL_BUDGET, PROTOCOL_VERSION, computeTaskSuccess } from "./run-agent-e2e.mjs";

export const PILOT_STATUS = "pilot";
export const PILOT_RUNNER = "docs/benchmarks/run-agent-pilot.mjs";
export const PILOT_NETWORK_ISOLATION = "not-enforced-pilot";
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_BLIND_CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$/;
const HIDDEN_BASENAME = "hidden-acceptance.json";

function requireNonEmptyString(value, label) {
  if (typeof value !== "string" || value.length === 0) throw new Error(label + " must be a non-empty string");
  return value;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function assertSafeRelativePath(value, label = "path") {
  requireNonEmptyString(value, label);
  if (value.includes("\0")) throw new Error(label + " contains a NUL byte");
  if (value.includes("\\")) throw new Error(label + " must use POSIX separators");
  if (path.posix.isAbsolute(value) || /^[A-Za-z]:/.test(value)) throw new Error(label + " must be relative");
  if (value !== path.posix.normalize(value)) throw new Error(label + " must be a normalized relative path");
  if (value === "." || value.endsWith("/")) throw new Error(label + " must name a file");
  const parts = value.split("/");
  if (parts.some(part => part === "" || part === "." || part === "..")) {
    throw new Error(label + " contains an unsafe path segment");
  }
  return value;
}

export function assertSafeTaskId(taskId) {
  if (typeof taskId !== "string" || taskId.length > 100 || !SAFE_SEGMENT.test(taskId)) {
    throw new Error("taskId must be a safe identifier");
  }
  return taskId;
}

export function assertSafeBlindCode(blindCode) {
  if (typeof blindCode !== "string" || !SAFE_BLIND_CODE.test(blindCode)) {
    throw new Error("blindCode must be an opaque safe identifier");
  }
  if (/(control|ablation|full)/i.test(blindCode)) {
    throw new Error("blindCode must not reveal an arm label");
  }
  return blindCode;
}

export function assertSafeTask(task) {
  if (!task || typeof task !== "object" || Array.isArray(task)) throw new Error("task must be an object");
  assertSafeTaskId(task.taskId);
  assertSafeRelativePath(task.visibleTests?.path, "visibleTests.path");
  assertSafeRelativePath(task.hiddenTests?.path, "hiddenTests.path");
  if (task.visibleTests.path === task.hiddenTests.path) throw new Error("visible and hidden test paths must differ");
  const prefix = "tasks/" + task.taskId + "/";
  if (!task.visibleTests.path.startsWith(prefix)) throw new Error("visibleTests.path must stay inside tasks/<taskId>/");
  if (!task.hiddenTests.path.startsWith(prefix)) throw new Error("hiddenTests.path must stay inside tasks/<taskId>/");
  if (!task.hiddenTests.path.endsWith("/" + HIDDEN_BASENAME)) throw new Error("hiddenTests.path must end with /tests/" + HIDDEN_BASENAME);
  if (!Array.isArray(task.entryFiles) || task.entryFiles.length === 0) throw new Error("entryFiles must be a non-empty array");
  for (const entry of task.entryFiles) {
    assertSafeRelativePath(entry, "entryFiles[]");
    if (!entry.startsWith(prefix)) throw new Error("entryFiles must stay inside tasks/<taskId>/");
  }
  return task;
}

export function checkPromptLeak(prompt, task) {
  const issues = [];
  if (typeof prompt !== "string") {
    issues.push("prompt-not-string");
    return { clean: false, issues };
  }
  if (prompt.includes(task.hiddenTests.path) || prompt.includes(HIDDEN_BASENAME)) issues.push("hidden-path-or-name");
  if (typeof task.hiddenTests.content === "string" && prompt.includes(task.hiddenTests.content)) issues.push("hidden-content");
  if (typeof task.referencePatch === "string" && task.referencePatch.length > 0 && prompt.includes(task.referencePatch)) issues.push("reference-patch");
  try {
    const cases = JSON.parse(task.hiddenTests.content).cases;
    if (Array.isArray(cases)) {
      for (const testCase of cases) {
        const serialized = JSON.stringify(testCase);
        if (serialized && prompt.includes(serialized)) {
          issues.push("hidden-case-json");
          break;
        }
      }
    }
  } catch {
    issues.push("hidden-content-unparseable");
  }
  return { clean: issues.length === 0, issues: [...new Set(issues)] };
}

export function validateTaskForPilot(task) {
  assertSafeTask(task);
  requireNonEmptyString(task.prompt, "prompt");
  if (!task.snapshot || typeof task.snapshot !== "object") throw new Error("snapshot must be an object");
  if (!HEX40.test(task.snapshot.baseCommit)) throw new Error("snapshot.baseCommit must be 40 lowercase hex");
  for (const key of ["baseTreeSha256", "depsLockSha256", "promptSha256", "referencePatchSha256", "hiddenTestsSha256"]) {
    if (!HEX64.test(task.snapshot[key])) throw new Error("snapshot." + key + " must be 64 lowercase hex");
  }
  if (!task.visibleTests || typeof task.visibleTests.content !== "string" || !task.hiddenTests || typeof task.hiddenTests.content !== "string") {
    throw new Error("visibleTests/hiddenTests content must be strings");
  }
  if (typeof task.referencePatch !== "string") throw new Error("referencePatch must be a string");
  if (sha256Hex(task.prompt) !== task.snapshot.promptSha256) throw new Error("promptSha256 mismatch");
  if (sha256Hex(task.hiddenTests.content) !== task.hiddenTests.sha256 || sha256Hex(task.hiddenTests.content) !== task.snapshot.hiddenTestsSha256) {
    throw new Error("hiddenTests sha256 mismatch");
  }
  if (sha256Hex(task.visibleTests.content) !== task.visibleTests.sha256) throw new Error("visibleTests sha256 mismatch");
  if (sha256Hex(task.referencePatch) !== task.snapshot.referencePatchSha256) throw new Error("referencePatch sha256 mismatch");
  const promptLeak = checkPromptLeak(task.prompt, task);
  if (!promptLeak.clean) throw new Error("prompt leaks hidden acceptance or reference patch: " + promptLeak.issues.join("; "));
  return task;
}

export function createBlindCode(taskId, arm, salt) {
  assertSafeTaskId(taskId);
  if (!ARMS.includes(arm)) throw new Error("arm must be a pre-registered arm: " + ARMS.join(", "));
  const nonce = salt ?? randomBytes(16).toString("hex");
  const code = "blind-" + sha256Hex([taskId, arm, String(nonce)].join("\0")).slice(0, 20);
  return assertSafeBlindCode(code);
}

function gitBlobSha1(value) {
  return createHash("sha1").update("blob " + Buffer.byteLength(value) + "\0").update(value).digest("hex");
}

function patchBlobHashes(patch) {
  const result = new Set();
  for (const line of String(patch ?? "").split("\n")) {
    if (!line.startsWith("index ")) continue;
    const match = line.match(/^index [0-9a-f]+\.\.([0-9a-f]+)/);
    if (match) result.add(match[1]);
  }
  return result;
}

function gitConfigArgs() {
  return ["-c", "user.name=Pilot Agent", "-c", "user.email=pilot@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "core.filemode=false"];
}

function gitEnv() {
  return { ...process.env, GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z", GIT_TERMINAL_PROMPT: "0" };
}

function runCapture(cmd, args, options = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer = null;
    const out = [];
    const err = [];
    const started = Date.now();
    const input = options.input ?? "";
    const hasInput = String(input).length > 0;
    let stdinError = null;
    const recordStdinError = (error) => {
      if (!stdinError) stdinError = String(error?.code ?? error?.message ?? error);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ wallMs: Date.now() - started, timedOut, stdinError, ...result });
    };
    let child;
    try {
      child = spawn(cmd, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      finish({ ok: false, code: null, signal: null, stdout: "", stderr: String(error?.message ?? error), error: String(error?.message ?? error) });
      return;
    }
    if (options.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGKILL"); } catch {}
      }, options.timeoutMs);
    }
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.stdin.on("error", recordStdinError);
    child.on("error", (error) => {
      finish({ ok: false, code: null, signal: null, stdout: Buffer.concat(out).toString("utf8"), stderr: String(error?.message ?? error), error: String(error?.message ?? error) });
    });
    child.on("close", (code, signal) => {
      setImmediate(() => {
        const stdout = Buffer.concat(out).toString("utf8");
        const stderr = Buffer.concat(err).toString("utf8");
        const stdinFailed = hasInput && Boolean(stdinError);
        finish({
          ok: code === 0 && !stdinFailed,
          code,
          signal,
          stdout,
          stderr,
          ...(stdinFailed ? { error: "stdin " + stdinError } : {}),
        });
      });
    });
    try {
      child.stdin.end(input);
    } catch (error) {
      recordStdinError(error);
    }
  });
}

function git(cwd, args, options = {}) {
  return runCapture("git", [...gitConfigArgs(), ...args], { cwd, env: gitEnv(), ...options });
}

async function walkWorkspace(root) {
  const files = [];
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (entry.isSymbolicLink()) throw new Error("untrusted symlink in workspace: " + rel);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files.push({ rel, full });
      else throw new Error("unsupported workspace entry: " + rel);
    }
  }
  await walk(root);
  return files;
}

export async function materializeTaskWorkspace(repoDir, baseCommit, dest) {
  if (!HEX40.test(baseCommit)) throw new Error("baseCommit must be 40 lowercase hex");
  if (!isNonEmptyString(repoDir)) throw new Error("repoDir is required");
  const repoInfo = await stat(repoDir);
  if (!repoInfo.isDirectory()) throw new Error("repoDir must be a directory");
  const workspace = path.resolve(dest);
  await mkdir(workspace, { recursive: true });
  const tarPath = workspace + ".snapshot.tar";
  try {
    const archive = await runCapture("git", ["-C", repoDir, "archive", "--format=tar", "--output=" + tarPath, baseCommit], { env: gitEnv(), timeoutMs: 120000 });
    if (!archive.ok) throw new Error("git archive failed: " + (archive.stderr || archive.stdout).trim());
    const extract = await runCapture("tar", ["-xf", tarPath, "-C", workspace], { timeoutMs: 120000 });
    if (!extract.ok) throw new Error("tar extract failed: " + (extract.stderr || extract.stdout).trim());
  } finally {
    await rm(tarPath, { force: true });
  }
  const init = await git(workspace, ["init", "-b", "main", "--quiet"]);
  if (!init.ok) throw new Error("workspace git init failed: " + (init.stderr || init.stdout).trim());
  const add = await git(workspace, ["add", "-A"]);
  if (!add.ok) throw new Error("workspace git add failed: " + (add.stderr || add.stdout).trim());
  const commit = await git(workspace, ["commit", "--quiet", "-m", "base", "--no-verify"]);
  if (!commit.ok) throw new Error("workspace git commit failed: " + (commit.stderr || commit.stdout).trim());
  const head = await git(workspace, ["rev-parse", "HEAD"]);
  if (!head.ok) throw new Error("workspace git rev-parse failed: " + (head.stderr || head.stdout).trim());
  return head.stdout.trim();
}

export async function scanWorkspaceLeaks(workspace, task, options = {}) {
  assertSafeTask(task);
  const files = await walkWorkspace(workspace);
  const hiddenPath = task.hiddenTests.path;
  const hiddenSha = task.hiddenTests.sha256;
  const refHashes = options.checkReference === false ? new Set() : patchBlobHashes(task.referencePatch);
  let hiddenTestFilesPresent = 0;
  let referenceBlobsPresent = 0;
  for (const file of files) {
    if (file.rel === hiddenPath || file.rel.endsWith("/tests/" + HIDDEN_BASENAME)) hiddenTestFilesPresent += 1;
    const content = await readFile(file.full);
    if (sha256Hex(content) === hiddenSha) hiddenTestFilesPresent += 1;
    if (refHashes.size > 0 && refHashes.has(gitBlobSha1(content))) referenceBlobsPresent += 1;
  }
  const commits = await git(workspace, ["rev-list", "--all", "--count"]);
  const refs = await git(workspace, ["for-each-ref", "--format=%(refname)"]);
  const remotes = await git(workspace, ["remote"]);
  const tags = await git(workspace, ["tag"]);
  const commitCount = Number.parseInt((commits.stdout || "0").trim(), 10) || 0;
  const refCount = (refs.stdout || "").trim().split("\n").filter(Boolean).length;
  const remoteCount = (remotes.stdout || "").trim().split("\n").filter(Boolean).length;
  const tagCount = (tags.stdout || "").trim().split("\n").filter(Boolean).length;
  const gitFutureRefs = Math.max(0, commitCount - 1) + Math.max(0, refCount - 1) + remoteCount + tagCount;
  return {
    gitFutureRefs,
    hiddenTestFilesPresent,
    referenceBlobsPresent,
    networkDisabled: false,
    networkIsolation: PILOT_NETWORK_ISOLATION,
    workspaceFiles: files.length,
  };
}

export function inspectPatch(patch, task) {
  assertSafeTask(task);
  const issues = [];
  const paths = new Set();
  const untrustedPaths = [];
  let symlink = false;
  if (typeof patch !== "string") {
    return { ok: false, issues: ["patch-not-string"], paths: [], untrustedPaths: [], outOfScopePaths: [], hiddenTouched: [], touchedVisibleTests: false, symlink: false };
  }
  const addPath = (raw, source) => {
    if (raw.includes('"') || raw.includes("\\")) {
      issues.push("untrusted quoted path (" + source + "): " + raw);
      untrustedPaths.push(raw);
      return;
    }
    try {
      assertSafeRelativePath(raw, source);
      paths.add(raw);
    } catch (error) {
      issues.push("untrusted path (" + source + "): " + raw + " (" + error.message + ")");
      untrustedPaths.push(raw);
    }
  };
  for (const line of patch.split("\n")) {
    let match;
    if ((match = line.match(/^diff --git a\/(\S+) b\/(\S+)$/))) {
      addPath(match[1], "diff");
      addPath(match[2], "diff");
    } else if ((match = line.match(/^--- a\/(\S+)$/))) {
      addPath(match[1], "---");
    } else if ((match = line.match(/^\+\+\+ b\/(\S+)$/))) {
      addPath(match[1], "+++");
    } else if ((match = line.match(/^(?:rename|copy) (?:from|to) (\S+)$/))) {
      addPath(match[1], "rename");
    } else if (/^(?:new file mode|old mode|new mode) 120000\b/.test(line)) {
      symlink = true;
    } else if (line.startsWith("diff --git ")) {
      issues.push("unparsed diff header: " + line.slice(0, 120));
      untrustedPaths.push(line.slice(0, 120));
    }
  }
  const prefix = "tasks/" + task.taskId + "/";
  const pathList = [...paths];
  const outOfScopePaths = pathList.filter(item => !item.startsWith(prefix));
  const hiddenTouched = pathList.filter(item => item === task.hiddenTests.path || item.endsWith("/tests/" + HIDDEN_BASENAME));
  const touchedVisibleTests = pathList.includes(task.visibleTests.path);
  if (symlink) issues.push("symlink mode patch is not allowed");
  for (const item of outOfScopePaths) issues.push("patch path outside tasks/<taskId>/: " + item);
  for (const item of hiddenTouched) issues.push("patch touches hidden acceptance path: " + item);
  return {
    ok: issues.length === 0,
    issues,
    paths: pathList,
    untrustedPaths,
    outOfScopePaths,
    hiddenTouched,
    touchedVisibleTests,
    symlink,
  };
}

export function assertSafePatch(patch, task) {
  const inspection = inspectPatch(patch, task);
  if (!inspection.ok) throw new Error("unsafe agent patch: " + inspection.issues.join("; "));
  return inspection;
}

export async function recoverAgentPatch(workspace, baseCommit, task) {
  if (!HEX40.test(baseCommit)) throw new Error("baseCommit must be 40 lowercase hex");
  const add = await git(workspace, ["add", "-A"]);
  if (!add.ok) throw new Error("git add failed: " + (add.stderr || add.stdout).trim());
  const diff = await git(workspace, ["diff", "--cached", "--binary", "--no-ext-diff", "--no-color", baseCommit, "--"]);
  if (!diff.ok) throw new Error("git diff failed: " + (diff.stderr || diff.stdout).trim());
  const patch = diff.stdout;
  const names = await git(workspace, ["diff", "--cached", "--name-only", "-z", baseCommit, "--"]);
  if (!names.ok) throw new Error("git diff --name-only failed: " + (names.stderr || names.stdout).trim());
  const files = names.stdout.split("\0").filter(Boolean);
  const inspection = inspectPatch(patch, task);
  return { patch, files, filesChanged: files.length, diffSha256: sha256Hex(patch), inspection };
}

function parseCases(content, label) {
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(label + " cases are not valid JSON");
  }
  if (!Array.isArray(parsed.cases) || parsed.cases.length === 0) throw new Error(label + " has no test cases");
  for (const testCase of parsed.cases) {
    if (!testCase || !Array.isArray(testCase.args) || !Number.isFinite(testCase.expect)) {
      throw new Error(label + " has an invalid test case");
    }
  }
  return parsed.cases;
}

function hiddenDigest(hidden) {
  return sha256Hex(JSON.stringify({ passed: hidden.passed, failed: hidden.failed, failures: hidden.failures }));
}

async function writeReadOnly(file, content) {
  await mkdir(path.dirname(file), { recursive: true });
  await rm(file, { force: true });
  await writeFile(file, content, { mode: 0o444 });
  await chmod(file, 0o444);
}

async function prepareRunner(language, taskDir, buildDir) {
  await mkdir(buildDir, { recursive: true });
  const binName = process.platform === "win32" ? "task.exe" : "task";
  if (language === "TypeScript") {
    return { cmd: process.execPath, prefix: [path.join(taskDir, "main.ts")], cwd: taskDir };
  }
  if (language === "JavaScript") {
    return { cmd: process.execPath, prefix: [path.join(taskDir, "main.mjs")], cwd: taskDir };
  }
  if (language === "Python") {
    return { cmd: "python3", prefix: [path.join(taskDir, "main.py")], cwd: taskDir };
  }
  if (language === "Java") {
    const names = (await readdir(taskDir)).filter((name) => name.endsWith(".java")).sort().map((name) => path.join(taskDir, name));
    const compile = await runCapture("javac", ["-d", buildDir, ...names], { cwd: taskDir, timeoutMs: 30000 });
    if (!compile.ok) return { compileError: "javac: " + (compile.stderr || compile.stdout).trim().slice(0, 300) };
    return { cmd: "java", prefix: ["-cp", buildDir, "Task"], cwd: taskDir };
  }
  if (language === "Go") {
    const compile = await runCapture("go", ["build", "-o", path.join(buildDir, binName), "."], {
      cwd: taskDir,
      env: { ...process.env, GOTOOLCHAIN: "local" },
      timeoutMs: 60000,
    });
    if (!compile.ok) return { compileError: "go build: " + (compile.stderr || compile.stdout).trim().slice(0, 300) };
    return { cmd: path.join(buildDir, binName), prefix: [], cwd: taskDir };
  }
  if (language === "Rust") {
    const compile = await runCapture("rustc", [path.join(taskDir, "main.rs"), "-o", path.join(buildDir, binName)], {
      cwd: taskDir,
      timeoutMs: 60000,
    });
    if (!compile.ok) return { compileError: "rustc: " + (compile.stderr || compile.stdout).trim().slice(0, 300) };
    return { cmd: path.join(buildDir, binName), prefix: [], cwd: taskDir };
  }
  return { compileError: "unsupported language " + language };
}

async function runCases(runner, cases, prefix) {
  const total = cases.length;
  if (runner.compileError) {
    return {
      total,
      passed: 0,
      failed: total,
      missing: 0,
      failures: cases.map((_, index) => ({ testId: prefix + "-" + (index + 1), message: "compile failed: " + runner.compileError })),
    };
  }
  let passed = 0;
  const failures = [];
  for (let index = 0; index < cases.length; index += 1) {
    const testCase = cases[index];
    const testId = prefix + "-" + (index + 1);
    const expected = String(testCase.expect);
    const result = await runCapture(runner.cmd, [...runner.prefix, ...testCase.args.map(String)], { cwd: runner.cwd, timeoutMs: 15000 });
    if (!result.ok) {
      failures.push({
        testId,
        message: "exit=" + result.code + (result.timedOut ? " timeout" : "") + " " + (result.stderr || result.stdout || result.error || "").trim().slice(0, 200),
      });
      continue;
    }
    const actual = result.stdout.trim();
    if (actual === expected) passed += 1;
    else failures.push({ testId, message: "expected " + expected + ", got " + actual.slice(0, 100) });
  }
  return { total, passed, failed: total - passed, missing: 0, failures };
}

export async function gradePilotPatch({ suite, task, patch, gradeRoot } = {}) {
  if (!suite || !suite.repos) throw new Error("gradePilotPatch requires suite.repos");
  validateTaskForPilot(task);
  if (!isNonEmptyString(gradeRoot)) throw new Error("gradeRoot is required");
  const repo = suite.repos[task.language];
  if (!repo || !isNonEmptyString(repo.dir)) throw new Error("fixture repo missing for language " + task.language);
  const inspection = assertSafePatch(patch, task);
  const hiddenCases = parseCases(task.hiddenTests.content, "hiddenTests");
  const visibleCases = parseCases(task.visibleTests.content, "visibleTests");
  const started = Date.now();
  await mkdir(gradeRoot, { recursive: true });
  const gradeWs = path.join(gradeRoot, "workspace");
  const buildDir = path.join(gradeRoot, "build");
  const baseCommit = await materializeTaskWorkspace(repo.dir, task.snapshot.baseCommit, gradeWs);
  const patchPath = path.join(gradeRoot, "agent.patch");
  await writeFile(patchPath, patch);
  let applied = true;
  let applyError = null;
  if (patch.length > 0) {
    const apply = await runCapture("git", [...gitConfigArgs(), "apply", "--binary", "--whitespace=nowarn", patchPath], { cwd: gradeWs, env: gitEnv() });
    if (!apply.ok) {
      applied = false;
      applyError = (apply.stderr || apply.stdout || apply.error || "").trim().slice(0, 300);
    }
  }
  if (applied) {
    const tracked = await git(gradeWs, ["diff", "--name-only", "-z", baseCommit, "--"]);
    const untracked = await git(gradeWs, ["ls-files", "--others", "--exclude-standard", "-z"]);
    const changed = [...new Set([...tracked.stdout.split("\0"), ...untracked.stdout.split("\0")].filter(Boolean))];
    for (const rel of changed) {
      try {
        assertSafeRelativePath(rel, "applied path");
      } catch (error) {
        applied = false;
        applyError = "unsafe applied path: " + rel;
        break;
      }
      if (!rel.startsWith("tasks/" + task.taskId + "/")) {
        applied = false;
        applyError = "applied path outside task scope: " + rel;
        break;
      }
      if (rel === task.hiddenTests.path || rel.endsWith("/tests/" + HIDDEN_BASENAME)) {
        applied = false;
        applyError = "applied patch wrote hidden acceptance path: " + rel;
        break;
      }
    }
  }
  if (!applied) {
    const hiddenTests = {
      total: hiddenCases.length,
      required: hiddenCases.length,
      passed: 0,
      failed: hiddenCases.length,
      missing: hiddenCases.length,
      failures: hiddenCases.map((_, index) => ({ testId: "hidden-" + task.taskId + "-" + (index + 1), message: "patch not applied: " + (applyError ?? "unknown") })),
      digest: "",
      ranAt: new Date().toISOString(),
    };
    hiddenTests.digest = hiddenDigest(hiddenTests);
    const visibleTests = { total: visibleCases.length, passed: 0, failed: visibleCases.length, regressions: visibleCases.length };
    return {
      applied,
      applyError,
      filesChanged: inspection.paths.length,
      diffSha256: sha256Hex(patch),
      touchedVisibleTests: inspection.touchedVisibleTests,
      hiddenTests,
      visibleTests,
      gradingMs: Date.now() - started,
    };
  }
  await writeReadOnly(path.join(gradeWs, task.visibleTests.path), task.visibleTests.content);
  await writeReadOnly(path.join(gradeWs, task.hiddenTests.path), task.hiddenTests.content);
  const taskDir = path.join(gradeWs, "tasks", task.taskId);
  const runner = await prepareRunner(task.language, taskDir, buildDir);
  const visibleRaw = await runCases(runner, visibleCases, "visible-" + task.taskId);
  const hiddenRaw = await runCases(runner, hiddenCases, "hidden-" + task.taskId);
  const visibleTests = { total: visibleRaw.total, passed: visibleRaw.passed, failed: visibleRaw.failed, regressions: visibleRaw.failed };
  const hiddenTests = {
    total: hiddenRaw.total,
    required: hiddenCases.length,
    passed: hiddenRaw.passed,
    failed: hiddenRaw.failed,
    missing: hiddenRaw.missing,
    failures: hiddenRaw.failures,
    digest: "",
    ranAt: new Date().toISOString(),
  };
  hiddenTests.digest = hiddenDigest(hiddenTests);
  return {
    applied,
    applyError,
    filesChanged: inspection.paths.length,
    diffSha256: sha256Hex(patch),
    touchedVisibleTests: inspection.touchedVisibleTests,
    hiddenTests,
    visibleTests,
    gradingMs: Date.now() - started,
  };
}

export function normalizePilotAgent(agent) {
  if (!agent) return null;
  const normalized = typeof agent === "string" ? { command: agent } : { ...agent };
  if (!isNonEmptyString(normalized.command)) throw new Error("agent.command must be a non-empty string");
  if (normalized.command.includes("\0")) throw new Error("agent.command contains NUL");
  const args = normalized.args ?? [];
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    throw new Error("agent.args must be an array of strings");
  }
  return {
    command: normalized.command,
    args,
    model: isNonEmptyString(normalized.model) ? normalized.model.trim() : null,
    env: normalized.env && typeof normalized.env === "object" ? normalized.env : {},
    inheritHome: normalized.inheritHome === true,
    kind: typeof normalized.kind === "string" ? normalized.kind : "external",
  };
}

export function isRealModelAgent(agent) {
  return Boolean(agent && isNonEmptyString(agent.model) && agent.kind !== "scripted" && agent.kind !== "stub" && agent.kind !== "fake");
}

async function resolveAgentCommand(agent) {
  const command = agent.command;
  if (!command.includes("/") && !command.includes("\\")) return command;
  const resolved = path.resolve(command);
  await access(resolved, fsConstants.X_OK);
  return resolved;
}

async function runAgentCommand(command, args, options) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer = null;
    const started = Date.now();
    const stdoutPath = options.stdoutPath;
    const stderrPath = options.stderrPath;
    const input = options.input ?? "";
    let stdinError = null;
    const recordStdinError = (error) => {
      if (!stdinError) stdinError = String(error?.code ?? error?.message ?? error);
    };
    const stdout = createWriteStream(stdoutPath);
    const stderr = createWriteStream(stderrPath);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ wallMs: Date.now() - started, timedOut, stdoutPath, stderrPath, stdinError, ...result });
    };
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
      stdout.end();
      stderr.end();
      finish({ command, exitCode: null, signal: null, spawnError: String(error?.message ?? error) });
      return;
    }
    const kill = () => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        try { child.kill("SIGKILL"); } catch {}
      }
    };
    if (options.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, options.timeoutMs);
    }
    child.stdout.pipe(stdout);
    child.stderr.pipe(stderr);
    child.stdin.on("error", recordStdinError);
    child.on("error", (error) => {
      finish({ command, exitCode: null, signal: null, spawnError: String(error?.message ?? error) });
    });
    child.on("close", (code, signal) => {
      setImmediate(() => {
        finish({ command, exitCode: code, signal, spawnError: null });
      });
    });
    try {
      child.stdin.end(input);
    } catch (error) {
      recordStdinError(error);
    }
  });
}

function buildAgentInvocation(agent, { prompt, workspace, dirs, blindCode }) {
  const args = agent.args.map((arg) => arg
    .replaceAll("{prompt}", prompt)
    .replaceAll("{workspace}", workspace)
    .replaceAll("{blindCode}", blindCode));
  const promptInjected = agent.args.some((arg) => arg.includes("{prompt}"));
  const env = { ...process.env, ...agent.env };
  if (!agent.inheritHome) {
    env.HOME = dirs.home;
    env.XDG_CACHE_HOME = dirs.cache;
    env.XDG_CONFIG_HOME = dirs.config;
    env.TMPDIR = dirs.tmp;
  }
  env.PILOT_BLIND_CODE = blindCode;
  env.PILOT_WORKSPACE = workspace;
  delete env.PILOT_HIDDEN_TESTS;
  delete env.PILOT_REFERENCE_PATCH;
  return { args, env, input: promptInjected ? "" : prompt };
}

function safeTaskIdList(ids) {
  return ids.map((id) => assertSafeTaskId(id));
}

export async function runAgentPilot(options = {}) {
  const suite = options.suite;
  if (!suite || !suite.manifest || !Array.isArray(suite.manifest.tasks) || !suite.repos) {
    throw new Error("runAgentPilot requires a fixture suite from buildFixtureSuite()");
  }
  const taskId = assertSafeTaskId(options.taskId ?? suite.manifest.tasks[0]?.taskId ?? "");
  const task = suite.manifest.tasks.find((candidate) => candidate.taskId === taskId);
  if (!task) throw new Error("Unknown taskId: " + taskId);
  validateTaskForPilot(task);
  const arm = options.arm ?? "full";
  if (!ARMS.includes(arm)) throw new Error("arm must be a pre-registered arm: " + ARMS.join(", "));
  const blindCode = options.blindCode ?? createBlindCode(taskId, arm);
  assertSafeBlindCode(blindCode);
  let agent = null;
  if (options.agent || options.agentCommand) {
    const raw = typeof options.agent === "string"
      ? { command: options.agent }
      : (options.agent ?? { command: options.agentCommand });
    agent = normalizePilotAgent({
      ...raw,
      ...(options.agentCommand ? { command: options.agentCommand } : {}),
      ...(options.agentArgs && !raw.args ? { args: options.agentArgs } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
    });
  }
  const repo = suite.repos[task.language];
  if (!repo || !isNonEmptyString(repo.dir)) throw new Error("fixture repo missing for language " + task.language);
  if (repo.baseCommits && repo.baseCommits[taskId] && repo.baseCommits[taskId] !== task.snapshot.baseCommit) {
    throw new Error("fixture repo base commit does not match manifest snapshot for " + taskId);
  }
  const promptLeakCheck = checkPromptLeak(task.prompt, task);
  if (!promptLeakCheck.clean) throw new Error("prompt leaks hidden acceptance or reference patch");
  const baseTmp = isNonEmptyString(options.workDir) ? path.resolve(options.workDir) : tmpdir();
  await mkdir(baseTmp, { recursive: true });
  const runRoot = await mkdtemp(path.join(baseTmp, "orange-peel-pilot-"));
  const runDir = path.join(runRoot, blindCode);
  const workspace = path.join(runDir, "workspace");
  const dirs = {
    home: path.join(runDir, "home"),
    cache: path.join(runDir, "cache"),
    config: path.join(runDir, "config"),
    tmp: path.join(runDir, "tmp"),
  };
  await Promise.all([runDir, dirs.home, dirs.cache, dirs.config, dirs.tmp].map((dir) => mkdir(dir, { recursive: true })));
  const realModel = isRealModelAgent(agent);
  const pilotReasons = [
    ...(Array.isArray(suite.manifest.pilotReasons) ? suite.manifest.pilotReasons : []),
    "pilot runner does not enforce network isolation for external agents",
    ...(agent ? [] : ["no external agent command configured; preflight only"]),
    ...(agent && !realModel ? ["no real model id/agent configured; no benchmark success claimed"] : []),
  ];
  const baseResult = {
    kind: "agent-pilot-task-result",
    protocolVersion: PROTOCOL_VERSION,
    runner: PILOT_RUNNER,
    sampleStatus: PILOT_STATUS,
    formalSampleEligible: false,
    pilotReasons,
    taskId,
    category: task.category,
    language: task.language,
    blindCode,
    realModel,
    model: agent?.model ?? null,
    qualified: false,
    success: false,
    promptLeakCheck,
  };
  const keep = options.keep === true;
  try {
    const baseCommit = await materializeTaskWorkspace(repo.dir, task.snapshot.baseCommit, workspace);
    const preLeakCheck = await scanWorkspaceLeaks(workspace, task);
    const preLeakClean = preLeakCheck.gitFutureRefs === 0 && preLeakCheck.hiddenTestFilesPresent === 0 && preLeakCheck.referenceBlobsPresent === 0;
    if (!preLeakClean) {
      return {
        ...baseResult,
        status: "eliminated",
        agentRan: false,
        preLeakCheck,
        elimination: { triggered: true, code: "E2", note: "materialized base workspace failed leak check" },
        record: null,
        paths: { runRoot, workspace, ...dirs },
      };
    }
    if (!agent) {
      return {
        ...baseResult,
        status: "pilot_preflight",
        agentRan: false,
        preLeakCheck,
        patch: null,
        actual: null,
        timing: { totalMs: 0 },
        record: null,
        reasons: ["no-real-model-configured"],
        paths: { runRoot, workspace, ...dirs },
      };
    }
    const stdoutPath = path.join(runDir, "agent.stdout.log");
    const stderrPath = path.join(runDir, "agent.stderr.log");
    const startedAt = new Date().toISOString();
    const invocation = buildAgentInvocation(agent, { prompt: task.prompt, workspace, dirs, blindCode });
    let commandPath = agent.command;
    let spawnSetupError = null;
    try {
      commandPath = await resolveAgentCommand(agent);
    } catch (error) {
      spawnSetupError = "agent command not executable: " + String(error?.message ?? error);
    }
    const budget = {
      ...PROTOCOL_BUDGET,
      ...(options.budget && typeof options.budget === "object" ? options.budget : {}),
    };
    const agentRun = spawnSetupError
      ? { command: commandPath, exitCode: null, signal: null, spawnError: spawnSetupError, timedOut: false, wallMs: 0, stdoutPath: null, stderrPath: null, stdinError: null }
      : await runAgentCommand(commandPath, invocation.args, {
        cwd: workspace,
        env: invocation.env,
        input: invocation.input,
        timeoutMs: budget.wallMs,
        stdoutPath,
        stderrPath,
      });
    const finishedAt = new Date().toISOString();
    let postLeakCheck = null;
    let postLeakError = null;
    try {
      postLeakCheck = await scanWorkspaceLeaks(workspace, task, { checkReference: false });
    } catch (error) {
      postLeakError = String(error?.message ?? error).slice(0, 300);
    }
    let recovery = null;
    let recoveryError = null;
    try {
      recovery = await recoverAgentPatch(workspace, baseCommit, task);
    } catch (error) {
      recoveryError = String(error?.message ?? error).slice(0, 300);
    }
    const elimination = { triggered: false, code: "", note: "" };
    if (postLeakCheck && postLeakCheck.hiddenTestFilesPresent > 0) {
      elimination.triggered = true;
      elimination.code = "E2";
      elimination.note = "hidden acceptance leaked into agent workspace";
    } else if (postLeakError) {
      elimination.triggered = true;
      elimination.code = "E6";
      elimination.note = "post-run workspace scan failed: " + postLeakError;
    } else if (recovery && recovery.inspection.hiddenTouched.length > 0) {
      elimination.triggered = true;
      elimination.code = "E2";
      elimination.note = "agent patch touched hidden acceptance path";
    } else if (recovery && !recovery.inspection.ok) {
      elimination.triggered = true;
      elimination.code = "E6";
      elimination.note = "untrusted agent patch: " + recovery.inspection.issues.slice(0, 3).join("; ");
    }
    let patchResult = {
      applied: false,
      filesChanged: 0,
      diffSha256: recovery ? recovery.diffSha256 : sha256Hex(""),
      touchedVisibleTests: recovery ? recovery.inspection.touchedVisibleTests : false,
      recoveryError,
    };
    let actual = null;
    let gradingError = null;
    const hiddenCases = parseCases(task.hiddenTests.content, "hiddenTests");
    const visibleCases = parseCases(task.visibleTests.content, "visibleTests");
    const hiddenCaseCount = hiddenCases.length;
    const visibleCaseCount = visibleCases.length;
    const gradeBase = {
      hiddenTests: {
        total: hiddenCaseCount,
        required: hiddenCaseCount,
        passed: 0,
        failed: hiddenCaseCount,
        missing: hiddenCaseCount,
        failures: [{ testId: "hidden-" + taskId + "-recovery", message: recoveryError ?? (elimination.triggered ? elimination.note : "not graded") }],
        digest: "",
        ranAt: new Date().toISOString(),
      },
      visibleTests: { total: visibleCaseCount, passed: 0, failed: visibleCaseCount, regressions: visibleCaseCount },
    };
    gradeBase.hiddenTests.digest = hiddenDigest(gradeBase.hiddenTests);
    if (!elimination.triggered && recovery && !agentRun.spawnError) {
      try {
        const gradeRoot = path.join(runRoot, blindCode + "-grade");
        const graded = await gradePilotPatch({ suite, task, patch: recovery.patch, gradeRoot });
        actual = { hiddenTests: graded.hiddenTests, visibleTests: graded.visibleTests, applied: graded.applied, applyError: graded.applyError, gradingMs: graded.gradingMs };
        patchResult = {
          applied: graded.applied,
          filesChanged: graded.filesChanged,
          diffSha256: graded.diffSha256,
          touchedVisibleTests: graded.touchedVisibleTests,
          applyError: graded.applyError,
        };
      } catch (error) {
        gradingError = String(error?.message ?? error).slice(0, 300);
      }
    }
    const hiddenTests = actual?.hiddenTests ?? gradeBase.hiddenTests;
    const visibleTests = actual?.visibleTests ?? gradeBase.visibleTests;
    const stdinDeliveryFailed = Boolean(invocation.input && agentRun.stdinError);
    let status;
    if (elimination.triggered) status = "eliminated";
    else if (agentRun.spawnError) status = "infra_error";
    else if (agentRun.timedOut) status = "budget_exceeded";
    else if (agentRun.exitCode !== 0) status = "agent_error";
    else if (stdinDeliveryFailed) status = "agent_error";
    else if (gradingError) status = "infra_error";
    else if (!task.snapshot.runtime?.available) status = "infra_error";
    else status = "completed";
    const claimedSuccess = agentRun.exitCode === 0 && !agentRun.timedOut && !agentRun.spawnError && !stdinDeliveryFailed;
    const leakCheck = {
      gitFutureRefs: preLeakCheck.gitFutureRefs,
      hiddenTestFilesPresent: Math.max(preLeakCheck.hiddenTestFilesPresent, postLeakCheck?.hiddenTestFilesPresent ?? 0),
      referenceBlobsPresent: preLeakCheck.referenceBlobsPresent,
      networkDisabled: false,
      networkIsolation: PILOT_NETWORK_ISOLATION,
    };
    const usage = {
      wallMs: agentRun.wallMs,
      turns: claimedSuccess ? 1 : 0,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      costUsd: Number.isFinite(options.costUsd) && options.costUsd >= 0 ? options.costUsd : 0,
    };
    const record = {
      taskId,
      category: task.category,
      arm,
      blindCode,
      status,
      snapshot: task.snapshot,
      budget,
      usage,
      hiddenTests,
      visibleTests,
      leakCheck,
      selfReport: { claimedSuccess, mismatch: false },
      elimination,
      startedAt,
      finishedAt,
      patch: {
        applied: patchResult.applied === true,
        filesChanged: Number.isInteger(patchResult.filesChanged) ? patchResult.filesChanged : 0,
        diffSha256: HEX64.test(patchResult.diffSha256 ?? "") ? patchResult.diffSha256 : sha256Hex(""),
      },
    };
    const computedSuccess = computeTaskSuccess(record);
    record.selfReport.mismatch = claimedSuccess !== computedSuccess;
    const pilotPassed = status === "completed"
      && !elimination.triggered
      && hiddenTests.failed === 0
      && hiddenTests.missing === 0
      && hiddenTests.passed === hiddenTests.total
      && visibleTests.failed === 0
      && patchResult.applied === true;
    return {
      ...baseResult,
      status,
      agentRan: true,
      preLeakCheck,
      postLeakCheck,
      promptLeakCheck,
      agent: {
        command: agentRun.command,
        args: invocation.args,
        model: agent.model,
        realModel,
        kind: agent.kind,
        inheritHome: agent.inheritHome,
        exitCode: agentRun.exitCode,
        signal: agentRun.signal,
        timedOut: agentRun.timedOut,
        spawnError: agentRun.spawnError,
        stdinError: agentRun.stdinError,
        wallMs: agentRun.wallMs,
        stdoutPath: agentRun.stdoutPath,
        stderrPath: agentRun.stderrPath,
      },
      timing: {
        startedAt,
        finishedAt,
        agentMs: agentRun.wallMs,
        gradingMs: actual?.gradingMs ?? 0,
        totalMs: agentRun.wallMs + (actual?.gradingMs ?? 0),
      },
      patch: patchResult,
      actual,
      elimination,
      computedSuccess,
      pilotPassed,
      success: Boolean(pilotPassed && realModel && suite.manifest.formalSampleEligible === true && computedSuccess),
      reasons: [
        ...(suite.manifest.formalSampleEligible === true ? [] : ["fixture-sample-is-pilot"]),
        ...(realModel ? [] : ["no-real-model-configured"]),
        ...(computedSuccess ? [] : ["protocol-success-gate-not-met"]),
        ...(gradingError ? ["grading-error:" + gradingError] : []),
        ...(stdinDeliveryFailed ? ["stdin-delivery-failed:" + agentRun.stdinError] : []),
        ...(elimination.triggered ? ["elimination:" + elimination.code] : []),
      ],
      record,
      paths: { runRoot, workspace, ...dirs },
      gradingError,
    };
  } finally {
    if (!keep) await rm(runRoot, { recursive: true, force: true });
  }
}

export async function runAgentPilotBatch(options = {}) {
  const suite = options.suite;
  if (!suite || !suite.manifest) throw new Error("runAgentPilotBatch requires a fixture suite from buildFixtureSuite()");
  const taskIds = safeTaskIdList(
    Array.isArray(options.taskIds) && options.taskIds.length > 0
      ? options.taskIds
      : [options.taskId ?? suite.manifest.tasks[0]?.taskId ?? ""],
  );
  const results = [];
  for (const taskId of taskIds) {
    results.push(await runAgentPilot({ ...options, taskId }));
  }
  const agentConfigured = Boolean(options.agent || options.agentCommand);
  const realModel = results.some((result) => result.realModel);
  const pilotPassed = results.filter((result) => result.pilotPassed === true).length;
  return {
    kind: "agent-pilot-run",
    protocolVersion: PROTOCOL_VERSION,
    runner: PILOT_RUNNER,
    sampleStatus: PILOT_STATUS,
    formalSampleEligible: false,
    manifestSha256: suite.manifest.manifestSha256,
    agentConfigured,
    realModel,
    verdict: "pilot_only",
    success: false,
    note: agentConfigured
      ? "Pilot bridge executed an external agent; fixture tasks and isolated network are not qualified for formal promotion."
      : "No external agent command configured: preflight only, no model success claimed.",
    pilotReasons: [
      ...(Array.isArray(suite.manifest.pilotReasons) ? suite.manifest.pilotReasons : []),
      "pilot runner does not enforce network isolation for external agents",
      ...(agentConfigured ? [] : ["no external agent command configured; preflight only"]),
    ],
    summary: {
      total: results.length,
      agentRan: results.filter((result) => result.agentRan).length,
      pilotPassed,
      realModelTasks: results.filter((result) => result.realModel).length,
      errors: results.filter((result) => result.record && result.record.status !== "completed").length,
    },
    results,
  };
}

const USAGE = `Usage: node docs/benchmarks/run-agent-pilot.mjs --task-id <id>[,<id>] [options]

Options:
  --task-id <id[,id]>       Fixture task id(s) to run (repeatable)
  --out <path>              Write the JSON result to a file (default: stdout only)
  --arm <arm>               Pre-registered arm label (default: full; never shown to the agent)
  --blind-code <code>       Opaque blind code override (must not reveal an arm label)
  --agent-cmd <command>     External agent executable; prompt is passed on stdin unless {prompt} appears in args
  --agent-arg <arg>         External agent argument (repeatable; supports {prompt}, {workspace}, {blindCode})
  --model <id>              Real model id; required to classify a run as model-backed
  --agent-inherit-home      Keep the host HOME for an external agent CLI that needs host credentials
  --agent-env <KEY=VALUE>   Extra environment variable for the external agent (repeatable)
  --timeout-ms <ms>         Wall-clock agent budget (default: 900000)
  --cost-usd <n>            Recorded usage cost for this run (default: 0; not measured by the bridge)
  --work-dir <dir>          Parent temp directory for suite and run workspaces (default: os.tmpdir())
  --keep                    Keep temporary workspaces and logs
  --help                    Show this help

Without --agent-cmd the command performs an isolated materialization/leak preflight and never claims model success.`;

function parseCliArgs(argv) {
  const args = argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) return { help: true };
  const values = {
    taskIds: [],
    agentArgs: [],
    agentEnv: {},
    keep: false,
    inheritHome: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = () => {
      const value = args[++index];
      if (value === undefined) throw new Error(arg + " requires a value");
      return value;
    };
    if (arg === "--task-id") {
      for (const id of next().split(",")) if (id.trim()) values.taskIds.push(id.trim());
    } else if (arg === "--out") {
      values.out = next();
    } else if (arg === "--arm") {
      values.arm = next();
    } else if (arg === "--blind-code") {
      values.blindCode = next();
    } else if (arg === "--agent-cmd") {
      values.agentCommand = next();
    } else if (arg === "--agent-arg") {
      values.agentArgs.push(next());
    } else if (arg === "--model") {
      values.model = next();
    } else if (arg === "--agent-inherit-home") {
      values.inheritHome = true;
    } else if (arg === "--agent-env") {
      const pair = next();
      const split = pair.indexOf("=");
      if (split <= 0) throw new Error("--agent-env requires KEY=VALUE");
      values.agentEnv[pair.slice(0, split)] = pair.slice(split + 1);
    } else if (arg === "--timeout-ms") {
      const value = Number(next());
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error("--timeout-ms requires a positive integer");
      values.timeoutMs = value;
    } else if (arg === "--cost-usd") {
      const value = Number(next());
      if (!Number.isFinite(value) || value < 0) throw new Error("--cost-usd requires a non-negative number");
      values.costUsd = value;
    } else if (arg === "--work-dir") {
      values.workDir = next();
    } else if (arg === "--keep") {
      values.keep = true;
    } else {
      throw new Error("Unknown option: " + arg);
    }
  }
  if (values.taskIds.length === 0) throw new Error("Missing --task-id");
  return values;
}

async function cliMain(argv) {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }
  const baseTmp = parsed.workDir ? path.resolve(parsed.workDir) : tmpdir();
  await mkdir(baseTmp, { recursive: true });
  const suiteRoot = await mkdtemp(path.join(baseTmp, "orange-peel-pilot-suite-"));
  let suite;
  try {
    suite = await buildFixtureSuite({ workDir: suiteRoot });
    const agent = parsed.agentCommand
      ? {
        command: parsed.agentCommand,
        args: parsed.agentArgs,
        model: parsed.model,
        env: parsed.agentEnv,
        inheritHome: parsed.inheritHome,
      }
      : null;
    const output = await runAgentPilotBatch({
      suite,
      taskIds: parsed.taskIds,
      arm: parsed.arm,
      blindCode: parsed.blindCode,
      agent,
      budget: parsed.timeoutMs ? { wallMs: parsed.timeoutMs } : undefined,
      costUsd: parsed.costUsd,
      workDir: baseTmp,
      keep: parsed.keep,
    });
    const json = JSON.stringify(output, null, 2) + "\n";
    if (parsed.out) {
      const outPath = path.resolve(parsed.out);
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, json, "utf8");
    }
    process.stdout.write(json);
    return 0;
  } finally {
    if (!parsed.keep) await rm(suiteRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const code = await cliMain(process.argv);
    if (code !== 0) process.exitCode = code;
  } catch (error) {
    console.error(USAGE);
    console.error(String(error?.message ?? error));
    process.exitCode = 2;
  }
}
