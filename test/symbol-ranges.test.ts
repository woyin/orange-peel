import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkSymbolScopeViolations,
  findSymbolRanges,
  parseUnifiedDiffChangedLines,
} from "../src/symbol-ranges.ts";

function expectRanges(language: string, source: string, name: string, expected: [number, number][]) {
  assert.deepEqual(findSymbolRanges(source, language, name), expected.map(([startLine, endLine]) => ({ name, startLine, endLine })));
}

test("JS family finds functions and ignores declaration text and braces in literals and comments", () => {
  const source = [
    '// function ABC() {',
    'const text = "function ABC() {";',
    'export async function ABC(value = { n: 1 }) {',
    '  const text = "escaped \\" }" + \'}\' + `a {',
    'function ABC() {}',
    '`;',
    '  /* } */ if (value) { return "{"; } // }',
    '}',
    'function ABCMore() { return 0; }',
    'function ABC() {}',
  ].join("\n");
  for (const language of ["JavaScript", "TypeScript", "Vue", "Svelte"]) {
    expectRanges(language, source, "ABC", [[3, 8], [10, 10]]);
  }
});

test("TypeScript finds arrow functions, function expressions, classes and class methods", () => {
  const source = [
    'const square = (x: number) => x * x;',
    'let square = x => x * x',
    'var square = async (x = { n: 2 }) => {',
    '  return x.n;',
    '};',
    'const square = async function (x: number) {',
    '  return x * x;',
    '};',
    'class Example {',
    '  async square(x: number): Promise<number> {',
    '    return this.square(x);',
    '  }',
    '}',
    'const text = square(2);',
  ].join("\n");
  expectRanges("TypeScript", source, "square", [[1, 1], [2, 2], [3, 5], [6, 8], [10, 12]]);
  expectRanges("TypeScript", source, "Example", [[9, 13]]);
  expectRanges("TypeScript", source, "missing", []);
});

test("Python uses indentation across blank lines, comments and multiline signatures", () => {
  const source = [
    'class Example(Base):',
    '    async def run(',
    '        self, value,',
    '    ):',
    '        if value:',
    '            return value',
    '',
    '# comment at column zero',
    '        return None',
    '    def other(self):',
    '        pass',
    'def run(): return 3',
  ].join("\n");
  expectRanges("Python", source, "run", [[2, 9], [12, 12]]);
  expectRanges("Python", source, "Example", [[1, 11]]);
});

test("Go finds receiver methods, functions and named types", () => {
  const source = [
    'type Runner interface {',
    '    Run() string',
    '}',
    'type Worker struct { name string }',
    'func (w *Worker) Run() string {',
    '    // }',
    '    return `raw }` + "}"',
    '}',
    'func Run() {}',
  ].join("\n");
  expectRanges("Go", source, "Run", [[5, 8], [9, 9]]);
  expectRanges("Go", source, "Runner", [[1, 3]]);
  expectRanges("Go", source, "Worker", [[4, 4]]);
});

test("Rust finds public functions, types, and impl blocks", () => {
  const source = [
    'pub(crate) async fn run() {',
    '    /* nested /* } */ } */',
    '    let message = "}";',
    '}',
    'pub struct Worker {}',
    'impl Worker {',
    '    pub fn run(&self) {}',
    '}',
    'pub trait Runnable { fn run(&self); }',
    'pub enum State { Ready }',
  ].join("\n");
  expectRanges("Rust", source, "run", [[1, 4], [7, 7]]);
  expectRanges("Rust", source, "Worker", [[5, 5], [6, 8]]);
  expectRanges("Rust", source, "Runnable", [[9, 9]]);
  expectRanges("Rust", source, "State", [[10, 10]]);
});

test("Java finds methods, overloads, and class-like declarations", () => {
  const source = [
    'public class Example {',
    '  public void run() throws Exception {',
    '    run("}");',
    '  }',
    '  private void run(String value) {}',
    '}',
    'interface Runner { default void run() {} }',
    'enum State { READY }',
    'record Point(int x, int y) {}',
  ].join("\n");
  expectRanges("Java", source, "run", [[2, 4], [5, 5], [7, 7]]);
  for (const [name, start, end] of [["Example", 1, 6], ["Runner", 7, 7], ["State", 8, 8], ["Point", 9, 9]] as const) {
    expectRanges("Java", source, name, [[start, end]]);
  }
});

test("diff parser deduplicates and sorts ranges, handles deletions and distinguishes hunk content from headers", () => {
  const diff = [
    'diff --git a/a.ts b/a.ts',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1 +0,0 @@',
    '-first',
    '@@ -5 +4,2 @@',
    '--- a/not-a-header',
    '+++ b/not-a-header',
    '+more',
    '@@ -6 +5,0 @@',
    '-old',
    '@@ -8 +7 @@',
    '-old',
    '+new',
    'diff --git a/a.ts b/a.ts',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -3,0 +2 @@',
    '+another change',
    'diff --git "a/a\\t\\303\\251.ts" "b/a\\t\\303\\251.ts"',
    '--- /dev/null',
    '+++ "b/a\\t\\303\\251.ts"',
    '@@ -0,0 +1,2 @@',
    '+first',
    '+second',
    'diff --git a/deleted.ts b/deleted.ts',
    '--- a/deleted.ts',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-first',
    '-second',
  ].join("\n");
  assert.deepEqual(parseUnifiedDiffChangedLines(diff), new Map([
    ["a.ts", [1, 2, 4, 5, 7]], ["a\té.ts", [1, 2]], ["deleted.ts", [1]],
  ]));
  assert.deepEqual(parseUnifiedDiffChangedLines(""), new Map());
  assert.deepEqual(parseUnifiedDiffChangedLines("+++ b/a.ts\n@@ -1 +1 @@\n@@ -5 +5 @@"),
    new Map([["a.ts", [1, 5]]]));
});

// Serve as the on-disk source for the scope test without creating a third file.
function ABC() {
  return "inside";
}

function XYZ() {
  return "outside";
}

test("scope checks accept ABC edits and report XYZ edits in the same file", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const file = path.relative(root, fileURLToPath(import.meta.url));
  const source = await readFile(path.join(root, file), "utf8");
  const lineOf = (fn: () => string) => source.split("\n").findIndex(line => line === `function ${fn.name}() {`) + 2;
  const allowedSymbols = ["ABC"];
  const allowed = new Map([[file, allowedSymbols], ["unchanged.ts", ["missing"]]]);
  const diff = (line: number, deletion = false) => `--- a/${file}\n+++ b/${file}\n@@ -${line} +${line}${deletion ? ",0" : ""} @@\n-old\n${deletion ? "" : "+new\n"}`;
  assert.deepEqual(await checkSymbolScopeViolations(root, diff(lineOf(ABC)), allowed), []);
  assert.deepEqual(await checkSymbolScopeViolations(root, diff(lineOf(ABC), true), allowed), []);
  for (const deletion of [false, true]) {
    assert.deepEqual(await checkSymbolScopeViolations(root, diff(lineOf(XYZ), deletion), allowed), [
      { file, line: lineOf(XYZ), allowedSymbols, reason: "outside-symbol" },
    ]);
  }
  const missing = ["missing"];
  assert.deepEqual(await checkSymbolScopeViolations(root, diff(lineOf(ABC)), new Map([[file, missing]])), [
    { file, line: lineOf(ABC), allowedSymbols: missing, reason: "symbol-not-found" },
    { file, line: lineOf(ABC), allowedSymbols: missing, reason: "outside-symbol" },
  ]);
});
