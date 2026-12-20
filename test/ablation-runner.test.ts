import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  formatAblationMarkdown,
  gradeExpectations,
  normPath,
  parseJsonAnswer,
  parsePiJsonl,
  sameSet,
} from "../docs/benchmarks/run-ablation.mjs";

test("normPath trims whitespace, relative prefixes, and trailing slashes", () => {
  assert.equal(normPath("  ././src/file.ts/// \n"), "src/file.ts");
  assert.equal(normPath("/src/"), "/src");
  assert.equal(normPath(false), false);
});

test("sameSet compares unique normalized paths without regard to order", () => {
  assert.equal(sameSet(["./b/", "a", "b"], [" a/ ", "b"]), true);
  assert.equal(sameSet([], []), true);
  assert.equal(sameSet(["a"], ["a", "b"]), false);
  assert.equal(sameSet(["a"], ["b"]), false);
  assert.equal(sameSet([false], ["false"]), false);
  assert.equal(sameSet("a", ["a"]), false);
});

test("parseJsonAnswer accepts one bare or fenced object", () => {
  const answer = { file: "src/{name}.ts", metadata: { active: false } };
  const json = JSON.stringify(answer);
  assert.deepEqual(parseJsonAnswer(`  ${json}\n`), answer);
  assert.deepEqual(parseJsonAnswer(`\n\`\`\`JSON\r\n${json}\r\n\`\`\`\n`), answer);
  for (const text of ["", "null", "true", "[]", "[{}]", "{} {}", "{oops}", "```json\n{}", "```json\n{}\n```\n```json\n{}\n```"]) {
    assert.equal(parseJsonAnswer(text), null, text);
  }
});

test("gradeExpectations grades strict scalars, normalized paths, and sets by field", () => {
  const expected = {
    file: { type: "exact", value: "./src/main.ts/", normalizePath: true },
    files: { type: "set", values: ["src/main.ts", "src/helper.ts"] },
    lang: { type: "oneOf", values: ["js", "ts"] },
    entry: { type: "oneOf", values: ["./main.ts", "./index.ts"], normalizePath: true },
    count: { type: "exact", value: 1 },
    flag: { type: "oneOf", values: [false, 0], normalizePath: true },
    label: { type: "exact", value: "main" },
    inherited: { type: "exact", value: true },
  };
  const answer = Object.assign(Object.create({ inherited: true }), {
    file: "src/main.ts", files: [" ./src/helper.ts/ ", "src/main.ts"], lang: "ts", entry: "index.ts/",
    count: "1", flag: false, label: " main ", extra: "ignored",
  });
  assert.deepEqual(gradeExpectations(answer, expected), {
    passed: 5, total: 8,
    fields: { file: true, files: true, lang: true, entry: true, count: false, flag: true, label: false, inherited: false },
  });
  assert.deepEqual(gradeExpectations(null, { files: { type: "set", values: [] } }), {
    passed: 0, total: 1, fields: { files: false },
  });
});

test("parsePiJsonl counts Pi events once and extracts the final assistant text", () => {
  const tools = ["grep", "find", "ls", "read", "index_health"];
  const intermediate = {
    role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2 },
    content: [{ type: "text", text: "Checking files" }],
  };
  const final = {
    role: "assistant", stopReason: "stop", usage: { input: 20, output: 7, cacheRead: 11 },
    content: [{ type: "text", text: '{"ok":' }, { type: "thinking", thinking: "hidden" }, { type: "text", text: "true}" }],
  };
  const events = [
    { type: "message_end", message: intermediate },
    ...tools.map(toolName => ({ type: "tool_execution_start", toolName, args: { path: "." } })),
    { type: "tool_execution_update", partialResult: { content: [{ type: "text", text: "partial" }] } },
    { type: "tool_execution_end", result: { content: [{ type: "text", text: "found" }, { type: "image", data: "abcd" }] } },
    { type: "tool_execution_end", isError: true, result: { content: [{ type: "text", text: "oops" }] } },
    { type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "found" }] } },
    { type: "turn_end", message: intermediate },
    { type: "message_end", message: final },
    { type: "turn_end", message: final },
  ];
  const stdout = ["unstructured log", "", ...events.map(event => JSON.stringify(event)), ""].join("\r\n");
  assert.deepEqual(parsePiJsonl(stdout), {
    turns: 2, toolCalls: tools.map(tool => ({ tool, args: { path: "." } })),
    toolCount: 5, searchCount: 2, lsCount: 1, readCount: 1, indexCount: 1, toolTextChars: 9,
    inputTokens: 30, outputTokens: 12, cacheReadTokens: 14, totalContextTokens: 46, finalText: '{"ok":true}',
  });
  assert.equal(parsePiJsonl(JSON.stringify(events[0])).finalText, "");
});

test("formatAblationMarkdown sums cases per repo and across repos in arm order", () => {
  const metrics = (value: number) => ({
    score: value, toolCount: value * 2, searchCount: value * 3, toolTextChars: value * 4,
    totalContextTokens: value * 5, elapsedSec: value / 10,
  });
  const result = (repo: string, start: number) => ({
    repo, noExt: metrics(start), baseline: metrics(start + 1), candidate: metrics(start + 2),
  });
  assert.equal(formatAblationMarkdown([result("repo|a", 1), result("repo-b", 2), result("repo|a", 3)]), [
    "No ext → Baseline → Candidate",
    "",
    "| Repo | score | toolCount | searchCount | toolTextChars | totalContextTokens | elapsedSec |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    "| repo\\|a | 4 → 6 → 8 | 8 → 12 → 16 | 12 → 18 → 24 | 16 → 24 → 32 | 20 → 30 → 40 | 0.40 → 0.60 → 0.80 |",
    "| repo-b | 2 → 3 → 4 | 4 → 6 → 8 | 6 → 9 → 12 | 8 → 12 → 16 | 10 → 15 → 20 | 0.20 → 0.30 → 0.40 |",
    "| Total | 6 → 9 → 12 | 12 → 18 → 24 | 18 → 27 → 36 | 24 → 36 → 48 | 30 → 45 → 60 | 0.60 → 0.90 → 1.20 |",
  ].join("\n"));
});

const RUNNER = fileURLToPath(new URL("../docs/benchmarks/run-ablation.mjs", import.meta.url));

const FAKE_PI_SOURCE = String.raw`#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, readdirSync } = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const outputPath = process.env.FAKE_PI_OUTPUT;
const partialPath = process.env.FAKE_PI_PARTIAL;
const outputDir = outputPath ? path.dirname(outputPath) : "";
const files = outputDir && existsSync(outputDir) ? readdirSync(outputDir).sort() : [];
const partialExists = Boolean(partialPath && existsSync(partialPath));
const record = {
  args,
  cwd: process.cwd(),
  files,
  finalExists: Boolean(outputPath && existsSync(outputPath)),
  partialExists,
  partial: partialExists ? JSON.parse(readFileSync(partialPath, "utf8")) : null,
};
appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify(record) + "\n");
const invocation = readFileSync(process.env.FAKE_PI_LOG, "utf8").trim().split("\n").filter(Boolean).length;
if (process.env.FAKE_PI_KILL_ON === String(invocation)) {
  process.kill(process.ppid, "SIGKILL");
  process.exit(0);
}
const answer = process.env.FAKE_PI_ANSWER || JSON.stringify({ answer: "ok" });
process.stdout.write(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    stopReason: "stop",
    usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 },
    content: [{ type: "text", text: answer }],
  },
}) + "\n");
`;

async function makeFixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-ablation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  const repoA = path.join(root, "repo-a");
  const repoB = path.join(root, "repo-b");
  await Promise.all([
    mkdir(bin, { recursive: true }),
    mkdir(repoA, { recursive: true }),
    mkdir(repoB, { recursive: true }),
  ]);
  const fakePi = path.join(bin, "pi");
  await writeFile(fakePi, FAKE_PI_SOURCE, { mode: 0o755 });
  await chmod(fakePi, 0o755);
  const baseExt = path.join(root, "base-ext.ts");
  const baselineExt = path.join(root, "baseline-ext.ts");
  const candidateExt = path.join(root, "candidate-ext.ts");
  await Promise.all([baseExt, baselineExt, candidateExt].map(file => writeFile(file, "// fake extension\n")));
  const outputPath = path.join(root, "out", "results.json");
  const partialPath = `${outputPath}.partial`;
  const logPath = path.join(root, "pi-calls.jsonl");
  const config = {
    model: "fake/test-model",
    baselineExt,
    candidateExt,
    baseExtensions: [baseExt],
    thinking: "low",
    outputPath,
    cases: [
      { id: "case-a", repo: "repo-a", cwd: repoA, prompt: "Return only one JSON object.", expected: { answer: { type: "exact", value: "ok" } } },
      { id: "case-b", repo: "repo-b", cwd: repoB, prompt: "Return only one JSON object.", expected: { answer: { type: "exact", value: "ok" } } },
    ],
  };
  const env = () => ({
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    FAKE_PI_LOG: logPath,
    FAKE_PI_OUTPUT: outputPath,
    FAKE_PI_PARTIAL: partialPath,
  });
  const writeConfig = async (value: unknown) => {
    const file = path.join(root, "config.json");
    await writeFile(file, JSON.stringify(value, null, 2) + "\n");
    return file;
  };
  return { root, outputPath, partialPath, logPath, config, env, writeConfig };
}

function runNode(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(resolve => {
    const child = spawn(process.execPath, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.once("error", error => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, stdout, stderr: stderr + String(error) });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

async function readCalls(logPath: string) {
  try {
    return (await readFile(logPath, "utf8")).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

test("run-ablation validates the complete config and grading before spawning pi", async t => {
  const fixture = await makeFixture(t);
  const variants: Array<[string, (config: any) => void]> = [
    ["missing repo", config => { delete config.cases[1].repo; }],
    ["missing repo directory", config => { config.cases[1].cwd = path.join(fixture.root, "missing-repo"); }],
    ["invalid expectation", config => { config.cases[0].expected.answer = { type: "unknown" }; }],
    ["missing exact value", config => { delete config.cases[1].expected.answer.value; }],
    ["invalid set", config => { config.cases[1].expected.answer = { type: "set", values: [1] }; }],
    ["invalid output", config => { config.outputPath = fixture.root; }],
    ["missing extension", config => { config.baselineExt = path.join(fixture.root, "missing.ts"); }],
  ];
  for (const [name, mutate] of variants) {
    await rm(path.dirname(fixture.outputPath), { recursive: true, force: true });
    await rm(fixture.logPath, { force: true });
    const config = structuredClone(fixture.config);
    mutate(config);
    const result = await runNode([RUNNER, await fixture.writeConfig(config)], { cwd: fixture.root, env: fixture.env() });
    assert.notEqual(result.code, 0, name);
    assert.deepEqual(await readCalls(fixture.logPath), [], `${name}: no pi invocation is allowed`);
    await assert.rejects(readFile(fixture.outputPath, "utf8"), undefined, `${name}: final output must not exist`);
    await assert.rejects(readFile(fixture.partialPath, "utf8"), undefined, `${name}: partial output must not exist`);
  }
});

test("run-ablation persists {config, results} per arm and removes the partial on success", async t => {
  const fixture = await makeFixture(t);
  const result = await runNode([RUNNER, await fixture.writeConfig(fixture.config)], { cwd: fixture.root, env: fixture.env() });
  assert.equal(result.code, 0, result.stderr);
  const calls = await readCalls(fixture.logPath);
  assert.equal(calls.length, 6);
  for (const [index, call] of calls.entries()) {
    assert.equal(call.finalExists, false, `call ${index + 1}: final output must wait for every arm`);
    if (index === 0) {
      assert.equal(call.partialExists, false, "no partial exists before the first arm finishes");
      continue;
    }
    assert.equal(call.partialExists, true, `call ${index + 1}: the previous arm must be persisted`);
    assert.deepEqual(call.partial.config, fixture.config, `call ${index + 1}: partial config`);
    assert.ok(Array.isArray(call.partial.results), `call ${index + 1}: partial results array`);
  }
  const beforeSecondCase = calls[3].partial;
  assert.ok(beforeSecondCase.results.length >= 1, "the first case must be present before the second case starts");
  assert.match(JSON.stringify(beforeSecondCase.results), /"noExt"/);
  assert.ok(calls[0].args.includes("read,grep,find,ls"), "the native tool arm must stay comparable");
  assert.ok(!calls[0].args.includes(fixture.config.baselineExt));
  assert.ok(!calls[0].args.includes(fixture.config.candidateExt));
  assert.ok(calls[1].args.includes(fixture.config.baselineExt));
  assert.ok(calls[2].args.includes(fixture.config.candidateExt));
  const finalText = await readFile(fixture.outputPath, "utf8");
  assert.ok(finalText.endsWith("\n"));
  const final = JSON.parse(finalText);
  assert.deepEqual(Object.keys(final), ["config", "results"]);
  assert.deepEqual(final.config, fixture.config);
  assert.equal(final.results.length, 2);
  for (const [index, caseConfig] of fixture.config.cases.entries()) {
    const row = final.results[index];
    assert.equal(row.id, caseConfig.id);
    assert.equal(row.repo, caseConfig.repo);
    assert.deepEqual(row.expected, caseConfig.expected);
    for (const arm of ["noExt", "baseline", "candidate"]) {
      assert.equal(row[arm].score, 1, `${caseConfig.id} ${arm} score`);
      assert.equal(row[arm].code, 0, `${caseConfig.id} ${arm} exit code`);
      assert.equal(row[arm].grade.passed, 1, `${caseConfig.id} ${arm} grade`);
      assert.equal(row[arm].answer.answer, "ok", `${caseConfig.id} ${arm} answer`);
    }
  }
  assert.equal(result.stdout, formatAblationMarkdown(final.results) + "\n");
  await assert.rejects(readFile(fixture.partialPath, "utf8"), undefined, "the partial is removed after success");
  assert.deepEqual(await readdir(path.dirname(fixture.outputPath)), ["results.json"]);
});

test("run-ablation keeps the per-arm partial when the run is interrupted", async t => {
  const fixture = await makeFixture(t);
  const result = await runNode([RUNNER, await fixture.writeConfig(fixture.config)], {
    cwd: fixture.root,
    env: { ...fixture.env(), FAKE_PI_KILL_ON: "2" },
  });
  assert.notEqual(result.code, 0);
  const partial = JSON.parse(await readFile(fixture.partialPath, "utf8"));
  assert.deepEqual(partial.config, fixture.config);
  assert.equal(partial.results.length, 1);
  assert.equal(partial.results[0].noExt.score, 1);
  assert.equal(Object.hasOwn(partial.results[0], "baseline"), false);
  const retry = await runNode([RUNNER, await fixture.writeConfig(fixture.config)], { cwd: fixture.root, env: fixture.env() });
  assert.notEqual(retry.code, 0);
  assert.deepEqual(JSON.parse(await readFile(fixture.partialPath, "utf8")), partial);
  await assert.rejects(readFile(fixture.outputPath, "utf8"), undefined, "the final output must not exist after an interruption");
});
