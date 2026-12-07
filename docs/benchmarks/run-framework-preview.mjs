import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { finished } from "node:stream/promises";

const args = process.argv.slice(2);
if (args.length < 5 || args.length > 6) {
  console.error("Usage: node run-framework-preview.mjs <snapshot-map.json> <baseline-package> <preview-package> <provider-extension.ts> <new-output-dir> [cases.json]");
  process.exit(2);
}
const [snapshotMap, baseline, preview, gateway, out, caseFile] = args.map(arg => path.resolve(arg));
const casesText = await readFile(caseFile ?? new URL("./framework-preview-cases.json", import.meta.url), "utf8");
const allCases = JSON.parse(casesText);
const projectFilter = process.env.ORANGE_PEEL_AB_PROJECT;
const cases = projectFilter ? allCases.filter(project => project.id === projectFilter) : allCases;
if (!cases.length) throw new Error(`No benchmark project matched ${projectFilter}`);
const snapshots = JSON.parse(await readFile(snapshotMap, "utf8"));
const versions = { baseline, preview };
const model = process.env.ORANGE_PEEL_AB_MODEL ?? "codex/gpt-6.2-sol";
const provider = "magpie";
const thinking = process.env.ORANGE_PEEL_AB_THINKING ?? "low";
const commonTools = ["read", "grep", "find", "ls", "index_deps", "index_refs", "index_folder", "index_overview"];
const previewTools = [...commonTools, "index_routes"];
const toolsets = { baseline: process.env.ORANGE_PEEL_AB_BASELINE_ROUTES === "1" ? previewTools : commonTools, preview: previewTools };
const workers = 4;
const digest = text => createHash("sha256").update(text).digest("hex");
const encode = value => JSON.stringify(value, null, 2) + "\n";
const save = (file, value) => writeFile(path.join(out, file), encode(value));

async function treeDigest(root) {
  const hash = createHash("sha256");
  async function walk(dir) {
    const entries = await readdir(path.join(root, dir), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".pi" || entry.name === ".git") continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file);
      if (entry.isFile()) {
        hash.update(file.split(path.sep).join("/") + "\0");
        hash.update(digest(await readFile(path.join(root, file))) + "\n");
      }
    }
  }
  await walk(".");
  return hash.digest("hex");
}

const packageInfo = {};
for (const [variant, directory] of Object.entries(versions)) {
  const { version } = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
  packageInfo[variant] = {
    version,
    indexSha256: digest(await readFile(path.join(directory, "index.ts"))),
    sourceSha256: await treeDigest(path.join(directory, "src")),
  };
}
if (packageInfo.baseline.sourceSha256 === packageInfo.preview.sourceSha256) throw new Error("Both extension source trees are identical");
await mkdir(out);

function finalJson(answer) {
  const text = answer.trim().replace(/^```(?:json)?\s*\n/i, "").replace(/\n```$/, "");
  try { return JSON.parse(text); } catch { return null; }
}

function score(question, response) {
  const normalize = value => typeof value === "string" ? value.trim().replace(/^\.\//, "") : value;
  return Object.entries(question.expected).every(([key, expected]) => {
    const answer = response?.[key];
    if (!Array.isArray(expected)) return normalize(answer) === expected;
    return Array.isArray(answer) && JSON.stringify(answer.map(normalize).sort()) === JSON.stringify([...expected].sort());
  });
}

async function session(project, row, prompt, cwd, variant, attempt) {
  const label = `${String(row).padStart(2,"0")}-${variant}-${attempt}`;
  const CLI = ["--mode", "json", "--no-session", "--no-extensions", "--no-skills", "--no-mcp", "--no-context-files",
    "--provider", provider, "--model", model, "--thinking", thinking, "--tools", toolsets[variant].join(","),
    "--extension", gateway, "--extension", path.join(versions[variant], "index.ts"), prompt];
  const start = performance.now();
  const child = spawn("pi", CLI, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  const status = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const log = createWriteStream(path.join(out, project.id, `${label}.jsonl`));
  const stderr = createWriteStream(path.join(out, project.id, `${label}.stderr`));
  child.stderr.pipe(stderr);
  const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
  const calls = [];
  let answer = "";
  let error;
  let failedTools = 0;
  let toolTextChars = 0;
  let modelReported;
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      log.write(line + "\n");
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type === "tool_execution_start") calls.push({ tool: event.toolName, args: event.args });
      if (event.type === "tool_execution_end") {
        if (event.isError) failedTools++;
        for (const item of event.result?.content ?? []) if (item.type === "text") toolTextChars += item.text.length;
      }
      const message = event.message;
      if (event.type !== "message_end" || message?.role !== "assistant") continue;
      modelReported = message.model ?? modelReported;
      for (const key of Object.keys(usage)) usage[key] += message.usage?.[key] ?? 0;
      if (message.errorMessage) error = message.errorMessage.split("\n")[0].slice(0, 180);
      if (message.stopReason === "stop" || message.stopReason === "length") {
        answer = (message.content ?? []).filter(item => item.type === "text").map(item => item.text).join("");
      }
    }
  } finally {
    clearTimeout(timer);
    log.end();
  }
  const { code, signal } = await status;
  const seconds = Number(((performance.now() - start) / 1000).toFixed(2));
  await Promise.all([finished(log), finished(stderr)]);
  const parsed = finalJson(answer);
  const correct = project.questions.map(question => score(question, parsed));
  return {
    project: project.id, row, pair: Math.ceil(row / 2), variant, attempt, code, signal, error, modelReported,
    seconds, searches: calls.filter(call => ["grep", "find"].includes(call.tool)).length,
    toolCalls: calls.length, toolTextChars, failedTools, index: calls.some(call => call.tool.startsWith("index_")),
    routes: calls.filter(call => call.tool === "index_routes").length,
    deps: calls.filter(call => call.tool === "index_deps").length, calls, usage, answer, correct,
  };
}

const orders = Object.fromEntries(allCases.map((project, index) => [project.id, index % 2
  ? ["preview", "baseline", "baseline", "preview", "preview", "baseline"]
  : ["baseline", "preview", "preview", "baseline", "baseline", "preview"]]));
const projectInfo = [];
for (const project of cases) {
  const source = snapshots[project.id];
  if (!source) throw new Error(`Missing snapshot for ${project.id}`);
  await mkdir(path.join(out, project.id));
  const roots = Object.fromEntries(Object.keys(versions).map(variant => [variant, path.join(out, project.id, variant)]));
  await Promise.all(Object.values(roots).map(root => cp(source, root, {
    recursive: true, preserveTimestamps: true, filter: file => ![".pi", ".git"].includes(path.basename(file)),
  })));
  const [baselineHash, previewHash] = await Promise.all(Object.values(roots).map(treeDigest));
  if (baselineHash !== previewHash) throw new Error(`Snapshot copies for ${project.id} differ`);
  projectInfo.push({ id: project.id, sha: project.sha, treeSha256: baselineHash, order: orders[project.id], roots });
}
const manifest = { date: new Date().toISOString().slice(0, 10), model, provider, thinking, workers, packageInfo,
  questionsSha256: digest(casesText), toolsets, projects: projectInfo.map(({ roots, ...project }) => project) };
await save("manifest.json", manifest);
console.log(JSON.stringify({ ready: projectInfo.length, ...manifest.packageInfo }));

async function evaluate(project) {
  const rows = [];
  const attempts = [];
  const plan = projectInfo.find(item => item.id === project.id);
  const prompt = "只读调查当前源码工作目录。回答三道题，所有路径均相对当前工作目录。最终只输出一个 JSON 对象，使用指定字段。\n"
    + project.questions.map((question, index) => `${index + 1}. ${question.prompt}`).join("\n");
  for (const [index, variant] of plan.order.entries()) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const row = await session(project, index + 1, prompt, plan.roots[variant], variant, attempt);
      const transportFailed = row.code !== 0 || Boolean(row.error) || Boolean(row.signal);
      attempts.push(row);
      console.log(JSON.stringify({ project: row.project, row: row.row, variant, attempt,
        transportFailed, correct: row.correct.filter(Boolean).length, searches: row.searches, tools: row.toolCalls,
        seconds: row.seconds, routes: row.routes, error: row.error, signal: row.signal }));
      await save(`${project.id}/attempts.json`, attempts);
      if (!transportFailed || attempt === 3) {
        rows.push({ ...row, transportFailed });
        await save(`${project.id}/results.json`, rows);
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 2500));
    }
  }
  return { rows, attempts };
}
let next = 0;
const results = [];
await Promise.all(Array.from({ length: workers }, async () => {
  while (next < cases.length) {
    const index = next++;
    results[index] = await evaluate(cases[index]);
  }
}));
const all = { manifest, rows: results.flatMap(result => result.rows), attempts: results.flatMap(result => result.attempts) };
await save("results.json", all);
console.log(JSON.stringify({ rows: all.rows.length, attempts: all.attempts.length,
  completed: all.rows.filter(row => !row.transportFailed).length }));
if (all.rows.some(row => row.transportFailed)) process.exitCode = 1;
