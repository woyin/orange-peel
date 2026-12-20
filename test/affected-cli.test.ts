import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/check-change-scope.mjs", import.meta.url));

test("runtime coverage adds dynamic consumers and retains static and unmeasured candidates", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const collector = fileURLToPath(new URL("../scripts/v8-test-map.mjs", import.meta.url));
  const tests = ["dynamic.test.cjs", "static.test.cjs", "other.test.cjs", "unknown.test.cjs"];
  const sources = {
    "lib.cjs": "module.exports = 42;",
    "dynamic.test.cjs": 'const name = "lib"; require("./" + name + ".cjs");',
    "static.test.cjs": 'if (process.env.ORANGE_UNTAKEN_BRANCH) require("./lib.cjs");',
    "other.test.cjs": "void 0;",
    "unknown.test.cjs": 'require("./lib.cjs");',
    "list.json": JSON.stringify(tests),
  };
  for (const [file, text] of Object.entries(sources)) await writeFile(path.join(root, file), text);
  for (const file of tests.slice(0, 3)) execFileSync(process.execPath, [file], {
    cwd: root, env: { ...process.env, NODE_V8_COVERAGE: path.join(root, "v8", file), ORANGE_UNTAKEN_BRANCH: "" },
  });
  const map = execFileSync(process.execPath, [collector, "list.json", "v8"], { cwd: root, encoding: "utf8" });
  await writeFile(path.join(root, "map.json"), map);
  const run = (...args: string[]) => spawnSync(process.execPath, [script, "affected", "--json", "--coverage-map", "map.json", ...args],
    { cwd: root, encoding: "utf8" });
  const list = ["--test-list", "list.json"];
  const r = run(...list, "lib.cjs");
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(r.stdout);
  assert.deepEqual(result.runnableTests, [tests[1], tests[3]]);
  assert.deepEqual(result.coverageHits, [tests[0]]);
  assert.deepEqual(result.coverageOrder, [tests[0], tests[3], tests[1]]);
  assert.deepEqual(result.unmeasuredTests, [tests[3]]);
  assert.equal(run("lib.cjs").status, 2);
  const partial = run(...list, "--strict", "lib.cjs", "gone.ts");
  assert.equal(partial.status, 1);
  assert.deepEqual(JSON.parse(partial.stdout).coverageOrder, tests);
  // Coverage ties preserve static hop order even when the runner lists files in reverse.
  await writeFile(path.join(root, "list.json"), JSON.stringify([...tests].reverse()));
  await writeFile(path.join(root, "map.json"), JSON.stringify({ [tests[1]]: ["lib.cjs"], [tests[3]]: ["lib.cjs"] }));
  assert.deepEqual(JSON.parse(run(...list, "lib.cjs").stdout).coverageOrder, result.runnableTests);
  await writeFile(path.join(root, "map.json"), JSON.stringify({ "bad.test.cjs": ["lib.cjs"] }));
  assert.equal(run(...list, "lib.cjs").status, 2);
});

test("runner list separates helpers without cutting dependency paths", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-runner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "test/helpers"), { recursive: true });
  const sources = {
    "test/helpers/base.js": "export const x = 1;",
    "test/fixture.js": 'export {x} from "./helpers/base.js";',
    "test/helpers/real.js": 'import {x} from "../fixture.js";',
    "test/other.js": "export {};",
    "tests.json": JSON.stringify(["./test/helpers/real.js", "test/other.js"]),
  };
  for (const [file, text] of Object.entries(sources)) await writeFile(path.join(root, file), text);
  const run = (...args: string[]) => spawnSync(process.execPath, [script, "affected", "--test-list", "tests.json", ...args],
    { cwd: root, encoding: "utf8" });
  const input = "test/helpers/base.js";
  const output = run("--json", "--symbol-wave", "--explain", input);
  assert.equal(output.status, 0, output.stderr);
  const result = JSON.parse(output.stdout);
  assert.deepEqual(result.runnableTests, ["test/helpers/real.js"]);
  assert.deepEqual(result.unlistedCandidates, [input, "test/fixture.js"]);
  assert.deepEqual(result.affectedTests.at(-1).via, [input, "test/fixture.js", "test/helpers/real.js"]);
  assert.equal(run(input).status, 2);
  assert.equal(run("--json", "--strict", input, "missing.ts").status, 1);
  for (const bad of [[], ["../bad.js"], ["/bad.js"], [1], {}, ["test/missing.js"]]) {
    await writeFile(path.join(root, "tests.json"), JSON.stringify(bad));
    assert.equal(run("--json", input).status, 2);
  }
});

test("explicit Markdown exclusions never hide other strict input failures", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-docs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "base.ts"), "export const x = 1;");
  await writeFile(path.join(root, "x.test.ts"), 'import "./base.ts";');
  const run = (input: string, ...args: string[]) => spawnSync(process.execPath,
    [script, "affected", "--strict", "--stdin", ...args], { cwd: root, encoding: "utf8", input });
  const mixed = "base.ts\n./readme.md\n";
  const original = run(mixed, "--json");
  assert.equal(original.status, 1);
  assert.deepEqual(JSON.parse(original.stdout).missingFiles, ["readme.md"]);
  const flags = ["--json", "--symbol-wave", "--ignore-doc", "readme.md", "--ignore-doc", "docs/guide.md"];
  const result = run(mixed, ...flags);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    inputFiles: ["base.ts"], inputStatus: "indexed", missingFiles: [], ignoredDocs: ["readme.md"],
    affectedTests: [{ path: "x.test.ts", hop: 1 }], firstWave: ["x.test.ts"],
  });
  const docs = run("readme.md\ndocs/guide.md\nreadme.md", ...flags);
  assert.equal(docs.status, 0);
  assert.equal(JSON.parse(docs.stdout).inputStatus, "empty");
  assert.deepEqual(JSON.parse(docs.stdout).ignoredDocs, ["docs/guide.md", "readme.md"]);
  const unsafe = run(mixed + "package.json\nmissing.ts\nother.md\nREADME.md\ndocs/guide.mdx", ...flags);
  assert.equal(unsafe.status, 1);
  assert.deepEqual(JSON.parse(unsafe.stdout).missingFiles, ["README.md", "docs/guide.mdx", "missing.ts", "other.md", "package.json"]);
  for (const file of ["package.json", "base.ts", "../readme.md", "*.md", "/readme.md"]) {
    assert.equal(run(mixed, "--json", "--ignore-doc", file).status, 2);
  }
  assert.equal(run(mixed, "--ignore-doc", "readme.md").status, 2);
});

test("symbol wave defers only disjoint named imports and preserves full candidates", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-wave-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources = {
    "a.ts": "export const a = 1;",
    "b.ts": "export const b = 2;",
    "index.ts": 'export { a as left } from "./a.ts";\nexport { b } from "./b.ts";',
    "hit.test.ts": 'import { left as x } from "./index.ts"; console.log(x);',
    "later.test.ts": 'import test from "node:test";\nimport { b as y } from "./index.ts"; test("b", () => y);',
    "both.test.ts": 'import { b } from "./index.ts"; import "./a.ts";',
    "all.test.ts": 'import * as lib from "./index.ts";',
    "again.test.ts": 'import { b } from "./index.ts"; import { left } from "./index.ts";',
    "other.ts": 'import "./a.ts";',
    "alternate.test.ts": 'import { b } from "./index.ts"; import "./other.ts";',
  };
  for (const [file, text] of Object.entries(sources)) await writeFile(path.join(root, file), text);
  const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [script, "affected", "--json", ...args], { cwd: root, encoding: "utf8" }));
  assert.throws(() => run("--symbol-wave", "--depth", "1", "a.ts"), { status: 2 });
  const baseline = run("a.ts");
  const wave = run("--symbol-wave", "a.ts");
  assert.equal(baseline.affectedTests.length, 6);
  assert.deepEqual(wave.affectedTests, baseline.affectedTests);
  const paths = baseline.affectedTests.map(item => item.path);
  assert.deepEqual(wave.firstWave, paths.filter(file => file !== "later.test.ts"));
  for (const inputs of [["a.ts", "b.ts"], ["a.ts", "missing.ts"], ["index.ts"]]) {
    const result = run("--symbol-wave", ...inputs);
    assert.deepEqual(result.firstWave, result.affectedTests.map(item => item.path));
  }
  for (const extra of ['export * from "./b.ts";', 'console.log(1);']) {
    await writeFile(path.join(root, "index.ts"), sources["index.ts"] + extra);
    assert.deepEqual(run("--symbol-wave", "a.ts").firstWave, paths);
  }
});

test("affected finds direct and transitive tests and keeps the shortest hop", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-affected-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "src"));
  await mkdir(path.join(root, "test"));
  const sources = {
    "src/base.ts": "export const base = 1;\n",
    "src/mid.ts": 'export { base } from "./base.ts";\n',
    "test/direct.test.ts": 'import "../src/base.ts";\n',
    "test/transitive.test.ts": 'import "../src/mid.ts";\n',
    "test/unrelated.test.ts": "export {};\n",
  };
  await Promise.all(Object.entries(sources).map(([file, source]) => writeFile(path.join(root, file), source)));
  const run = (args: string[], input?: string) => execFileSync(process.execPath, [script, "affected", ...args], {
    cwd: root, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"],
  });

  assert.equal(run(["src/base.ts"]), "test/direct.test.ts (hop 1)\ntest/transitive.test.ts (hop 2)\n");
  assert.deepEqual(JSON.parse(run(["--json", "--stdin", "./src\\base.ts", "test/direct.test.ts"],
    "src/base.ts\r\n\r\nmissing.ts\r\nsrc/mid.ts\r\n")), {
    inputFiles: ["missing.ts", "src/base.ts", "src/mid.ts", "test/direct.test.ts"],
    inputStatus: "partial",
    missingFiles: ["missing.ts"],
    affectedTests: [
      { path: "test/direct.test.ts", hop: 0 },
      { path: "test/transitive.test.ts", hop: 1 },
    ],
  });
  assert.equal(run(["--quiet", "--depth", "1", "--stdin"], "src/base.ts\n"), "test/direct.test.ts\n");
  assert.equal(run(["-q", "missing.ts"]), "");

  // --explain adds the shortest importer chain without changing the default output.
  const explained = JSON.parse(run(["--json", "--explain", "src/base.ts"]));
  assert.deepEqual(explained.affectedTests, [
    { path: "test/direct.test.ts", hop: 1, via: ["src/base.ts", "test/direct.test.ts"] },
    { path: "test/transitive.test.ts", hop: 2, via: ["src/base.ts", "src/mid.ts", "test/transitive.test.ts"] },
  ]);
  assert.equal(run(["--explain", "src/base.ts"]),
    "test/direct.test.ts (hop 1) via src/base.ts -> test/direct.test.ts\n" +
    "test/transitive.test.ts (hop 2) via src/base.ts -> src/mid.ts -> test/transitive.test.ts\n");
  assert.equal(run(["src/base.ts"]), "test/direct.test.ts (hop 1)\ntest/transitive.test.ts (hop 2)\n");
  assert.deepEqual(JSON.parse(run(["--json", "src/base.ts"])).affectedTests.map((item: { path: string }) => item.path),
    ["test/direct.test.ts", "test/transitive.test.ts"]);

  for (const args of [["--depth"], ["--depth", "0"], ["-d", "1.5"], ["-d", "-2"], ["--unknown"]]) {
    assert.throws(() => run(args), { status: 2 });
  }
});


test("affected crosses test helper modules without counting them as production", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-affected-helpers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "src"));
  await mkdir(path.join(root, "tests/helpers"), { recursive: true });
  const sources = {
    "src/base.ts": "export const base = 1;\n",
    "src/entry.ts": 'import { base } from "./base.ts";\nexport const entry = base;\n',
    "src/unrelated.ts": "export const unrelated = 0;\n",
    "tests/helpers/fixture.ts": 'import { base } from "../../src/base.ts";\nexport const fixture = base;\n',
    "tests/helpers/alt.ts": 'import { fixture } from "./fixture.ts";\nexport const alt = fixture;\n',
    "tests/helpers/deep.ts": 'import { fixture } from "./fixture.ts";\nexport const deep = fixture;\n',
    "tests/helpers/cycle-a.ts": 'import { base } from "../../src/base.ts";\nimport { cycleB } from "./cycle-b.ts";\nexport const cycleA = base + cycleB;\n',
    "tests/helpers/cycle-b.ts": 'import { cycleA } from "./cycle-a.ts";\nexport const cycleB = 2;\n',
    "tests/helpers/unrelated.ts": "export const helper = 0;\n",
    "tests/payment.test.ts": 'import { fixture } from "./helpers/fixture.ts";\nimport { alt } from "./helpers/alt.ts";\nexport const paid = fixture + alt;\n',
    "tests/deep.test.ts": 'import { deep } from "./helpers/deep.ts";\nexport const ok = deep;\n',
    "tests/cycle.test.ts": 'import { cycleA } from "./helpers/cycle-a.ts";\nexport const ok = cycleA;\n',
    "tests/short.test.ts": 'import { base } from "../src/base.ts";\nexport const ok = base;\n',
    "tests/unrelated.test.ts": 'import { helper } from "./helpers/unrelated.ts";\nexport const ok = helper;\n',
  };
  await Promise.all(Object.entries(sources).map(([file, source]) => writeFile(path.join(root, file), source)));
  const run = (args: string[]) => execFileSync(process.execPath, [script, ...args], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });

  // Shortest hop wins (payment.test.ts imports fixture.ts and alt.ts), the helper cycle terminates,
  // and files outside the reverse graph stay out.
  const expected = [
    "tests/helpers/cycle-a.ts (hop 1)",
    "tests/helpers/fixture.ts (hop 1)",
    "tests/short.test.ts (hop 1)",
    "tests/cycle.test.ts (hop 2)",
    "tests/helpers/alt.ts (hop 2)",
    "tests/helpers/cycle-b.ts (hop 2)",
    "tests/helpers/deep.ts (hop 2)",
    "tests/payment.test.ts (hop 2)",
    "tests/deep.test.ts (hop 3)",
  ];
  assert.equal(run(["affected", "src/base.ts"]), `${expected.join("\n")}\n`);
  assert.equal(run(["affected", "--depth", "1", "src/base.ts"]), `${expected.slice(0, 3).join("\n")}\n`);

  // Traversal may pass through test helpers, but tests never become production dependencies.
  const impact = JSON.parse(run(["impact", "--json", "src/base.ts"]));
  assert.deepEqual(impact.directProduction, ["src/entry.ts"]);
  assert.deepEqual(impact.transitiveProduction, [{ path: "src/entry.ts", hop: 1 }]);
  assert.deepEqual(impact.impactedTests.map((item: { path: string }) => item.path),
    expected.map(line => line.slice(0, line.indexOf(" (hop"))));
});
