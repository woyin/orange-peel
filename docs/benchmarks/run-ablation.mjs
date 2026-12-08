import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function normPath(value) {
  return typeof value === "string" ? value.trim().replace(/^(?:\.\/)+|\/+$/g, "") : value;
}

export function sameSet(actual, expected) {
  if (![actual, expected].every(values => Array.isArray(values) && values.every(value => typeof value === "string"))) {
    return false;
  }
  const actualSet = new Set(actual.map(normPath));
  const expectedSet = new Set(expected.map(normPath));
  return actualSet.size === expectedSet.size && [...actualSet].every(value => expectedSet.has(value));
}

export function parseJsonAnswer(text) {
  if (typeof text !== "string") return null;
  try {
    const trimmed = text.trim();
    const fence = trimmed.match(/^```json[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```$/i);
    const answer = JSON.parse(fence ? fence[1] : trimmed);
    return answer !== null && typeof answer === "object" && !Array.isArray(answer) ? answer : null;
  } catch {
    return null;
  }
}

export function gradeExpectations(answer, expected) {
  const fields = Object.fromEntries(Object.entries(expected).map(([key, spec]) => {
    if (answer == null || !Object.hasOwn(answer, key)) return [key, false];
    const actual = answer[key];
    const matches = value => spec.normalizePath ? normPath(actual) === normPath(value) : actual === value;
    switch (spec.type) {
      case "exact": return [key, matches(spec.value)];
      case "set": return [key, sameSet(actual, spec.values)];
      case "oneOf": return [key, spec.values.some(matches)];
      default: throw new Error(`Unknown expectation type for ${key}: ${spec.type}`);
    }
  }));
  const grades = Object.values(fields);
  return { passed: grades.filter(Boolean).length, total: grades.length, fields };
}

function messageText(content = []) {
  return content.filter(item => item.type === "text").map(item => item.text).join("");
}

export function parsePiJsonl(stdout) {
  const stats = {
    turns: 0, toolCalls: [], toolCount: 0, searchCount: 0, lsCount: 0, readCount: 0, indexCount: 0,
    toolTextChars: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalContextTokens: 0,
    finalText: "",
  };
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === "tool_execution_start") {
      const { toolName: tool, args } = event;
      stats.toolCalls.push({ tool, args });
      stats.toolCount++;
      if (tool === "grep" || tool === "find") stats.searchCount++;
      if (tool === "ls") stats.lsCount++;
      if (tool === "read") stats.readCount++;
      if (tool.startsWith("index_")) stats.indexCount++;
    }
    if (event?.type === "tool_execution_end") {
      stats.toolTextChars += messageText(event.result?.content).length;
    }
    const message = event?.message;
    if (event?.type !== "message_end" || message?.role !== "assistant") continue;
    stats.turns++;
    const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = message.usage ?? {};
    stats.inputTokens += input;
    stats.outputTokens += output;
    stats.cacheReadTokens += cacheRead;
    // Context counts all input tokens, including cache reads and writes.
    stats.totalContextTokens += input + cacheRead + cacheWrite;
    if (message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === undefined) {
      stats.finalText = messageText(message.content);
    }
  }
  return stats;
}

const armNames = ["noExt", "baseline", "candidate"];
const metricNames = ["score", "toolCount", "searchCount", "toolTextChars", "totalContextTokens", "elapsedSec"];

// Results contain one entry per case, with metrics under each arm name.
export function formatAblationMarkdown(results) {
  const repositories = new Map();
  const emptyTotals = () => armNames.map(() => metricNames.map(() => 0));
  const total = emptyTotals();
  for (const result of results) {
    if (!repositories.has(result.repo)) repositories.set(result.repo, emptyTotals());
    const repo = repositories.get(result.repo);
    for (const [armIndex, arm] of armNames.entries()) {
      for (const [metricIndex, metric] of metricNames.entries()) {
        const value = result[arm][metric];
        repo[armIndex][metricIndex] += value;
        total[armIndex][metricIndex] += value;
      }
    }
  }
  const heading = ["Repo", ...metricNames];
  const separator = ["---", ...metricNames.map(() => "---:")];
  const rows = [...repositories, ["Total", total]].map(([repo, values]) => [
    repo.replaceAll("|", "\\|").replace(/[\r\n]+/g, " "),
    ...metricNames.map((metric, i) => values.map(arm => (
      metric === "elapsedSec" ? arm[i].toFixed(2) : arm[i]
    )).join(" → ")),
  ]);
  return ["No ext → Baseline → Candidate", "", ...[heading, separator, ...rows].map(row => (
    `| ${row.join(" | ")} |`
  ))].join("\n");
}

const coreTools = "read,grep,find,ls";
const indexTools = `${coreTools},index_overview,index_folder,index_deps,index_routes,index_refs,index_health`;

export function resolveBaseExtensions(config) {
  const list = [];
  if (typeof config?.gatewaysExt === "string" && config.gatewaysExt.trim()) list.push(config.gatewaysExt);
  if (Array.isArray(config?.baseExtensions)) {
    for (const ext of config.baseExtensions) {
      if (typeof ext === "string" && ext.trim()) list.push(ext);
    }
  }
  return [...new Set(list.map(ext => path.resolve(ext)))];
}

async function runArm(config, benchmarkCase, arm) {
  const { cwd, prompt, expected } = benchmarkCase;
  const tools = arm === "noExt" ? coreTools : config[`${arm}Tools`] ?? indexTools;
  const args = ["-p", "--mode", "json", "--no-session", "--no-extensions", "--no-skills", "--no-mcp",
    "--no-context-files", "--model", config.model, "--tools", Array.isArray(tools) ? tools.join(",") : tools];
  for (const ext of resolveBaseExtensions(config)) args.push("--extension", ext);
  if (config.thinking !== undefined) args.push("--thinking", config.thinking);
  if (arm !== "noExt") args.push("--extension", path.resolve(config[`${arm}Ext`]));
  args.push(prompt);

  const start = performance.now();
  const child = spawn("pi", args, { cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000, killSignal: "SIGKILL" });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const { code, signal, error } = await new Promise(resolve => {
    let spawnError;
    child.once("error", err => { spawnError = err.message; });
    child.once("close", (code, signal) => resolve({ code, signal, error: spawnError }));
  });
  const elapsedSec = (performance.now() - start) / 1000;
  const stats = parsePiJsonl(stdout);
  const answer = parseJsonAnswer(stats.finalText);
  const grade = gradeExpectations(code === 0 ? answer : null, expected);
  return { ...stats, elapsedSec, code, signal, error, stderr, answer, grade, score: grade.passed };
}

async function main(configFile) {
  const config = JSON.parse(await readFile(configFile, "utf8"));
  const results = [];
  for (const benchmarkCase of config.cases) {
    const result = { ...benchmarkCase };
    for (const arm of armNames) result[arm] = await runArm(config, benchmarkCase, arm);
    results.push(result);
  }
  const markdown = formatAblationMarkdown(results);
  const outputPath = path.resolve(config.outputPath);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, JSON.stringify({ config, results }, null, 2) + "\n");
  console.log(markdown);
  if (results.some(result => armNames.some(arm => result[arm].code !== 0))) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 3) {
    console.error("Usage: node run-ablation.mjs <config.json>");
    process.exitCode = 2;
  } else {
    await main(process.argv[2]);
  }
}
