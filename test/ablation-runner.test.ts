import assert from "node:assert/strict";
import test from "node:test";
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
