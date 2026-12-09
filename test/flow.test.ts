import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { formatFlow, traceFlow } from "../src/flow.ts";
import { ProjectIndexer } from "../src/indexer.ts";

async function fixture(t: TestContext, files: Record<string, string>): Promise<ProjectIndexer> {
  const root = await mkdtemp(path.join(tmpdir(), "orange-flow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(Object.entries(files).map(async ([file, source]) => {
    const location = path.join(root, file);
    await mkdir(path.dirname(location), { recursive: true });
    await writeFile(location, source);
  }));
  return new ProjectIndexer(root);
}

test("traces a direct file edge with the actual import line", async t => {
  const importLine = 'const leaf = require("./leaf.js");';
  const indexer = await fixture(t, {
    "start.ts": `// import "./leaf.js";\nimport "./leaf-extra.js";\n${importLine}\n`,
    "leaf.ts": "export const Leaf = 1;\n",
    "leaf-extra.ts": "export const Extra = 2;\n",
  });
  const result = await traceFlow(indexer, { from: "./start.ts", to: "./leaf.ts" });
  assert.deepEqual(result, {
    from: "start.ts", to: "leaf.ts", direction: "forward", found: true, shortestHops: 1,
    paths: [{ hops: [{ file: "start.ts" }, { file: "leaf.ts", via: importLine }] }],
  });
  assert.match(formatFlow(result), /1 hop · 1 path/);
  assert.ok(formatFlow(result).includes(importLine));
});

test("returns only shortest paths with stable ordering and respects path and depth limits", async t => {
  const indexer = await fixture(t, {
    "start.ts": 'import "./c";\nimport "./b";\nimport "./a";\n',
    "a.ts": 'import "./end";\nimport "./start";\n',
    "b.ts": 'import "./end";\n',
    "c.ts": 'import "./d";\n',
    "d.ts": 'import "./end";\n',
    "end.ts": "export const End = 1;\n",
  });
  const args = { from: "start.ts", to: "end.ts" };
  const result = await traceFlow(indexer, args);
  assert.equal(result.shortestHops, 2);
  assert.deepEqual(result.paths.map(({ hops }) => hops.map(hop => hop.file)), [
    ["start.ts", "a.ts", "end.ts"], ["start.ts", "b.ts", "end.ts"],
  ]);
  assert.deepEqual(result.paths[0].hops.map(hop => hop.via), [undefined, 'import "./a";', 'import "./end";']);
  assert.deepEqual((await traceFlow(indexer, { ...args, maxPaths: 1 })).paths, result.paths.slice(0, 1));
  assert.equal((await traceFlow(indexer, { ...args, maxDepth: 1 })).found, false);
});

test("resolves exact exported symbols and reports ambiguous and missing endpoints", async t => {
  const indexer = await fixture(t, {
    "start.ts": 'export { Leaf as Alias } from "./target";\nexport const Start = 0;\nexport const Twice = 0;\n',
    "target.ts": "export const Leaf = 1;\nexport const Twice = 1;\n",
  });
  const result = await traceFlow(indexer, { from: "Start", to: "Leaf" });
  assert.equal(result.from, "start.ts");
  assert.equal(result.to, "target.ts");
  assert.equal(result.paths[0].hops[1].via, 'export { Leaf as Alias } from "./target";');
  await assert.rejects(traceFlow(indexer, { from: "Start", to: "Twice" }), /Ambiguous.*Twice.*start\.ts, target\.ts/);
  await assert.rejects(traceFlow(indexer, { from: "start", to: "target.ts" }), /not found.*start/);
  assert.equal((await traceFlow(indexer, { from: "Start", to: "Start", maxDepth: 0 })).shortestHops, 0);
});

test("finds the reverse dependency and reports it in actual import order", async t => {
  const indexer = await fixture(t, {
    "caller.ts": 'import "./leaf";\nexport const Caller = 0;\n',
    "leaf.ts": "export const Leaf = 1;\n",
  });
  const result = await traceFlow(indexer, { from: "Leaf", to: "Caller" });
  assert.equal(result.found, true);
  assert.equal(result.direction, "reverse");
  assert.equal(result.shortestHops, 1);
  assert.match(result.note!, /Reverse dependency: caller\.ts depends on leaf\.ts/);
  assert.deepEqual(result.paths[0].hops, [{ file: "caller.ts" }, { file: "leaf.ts", via: 'import "./leaf";' }]);
  assert.ok(formatFlow(result).includes(result.note!));
});

test("reports disconnected files", async t => {
  const indexer = await fixture(t, { "a.ts": "export const A = 1;\n", "b.ts": "export const B = 2;\n" });
  const result = await traceFlow(indexer, { from: "a.ts", to: "b.ts" });
  assert.equal(result.found, false);
  assert.equal(result.direction, "none");
  assert.equal(result.shortestHops, 0);
  assert.deepEqual(result.paths, []);
  assert.match(formatFlow(result), /No import path in either direction within 10 hops/);
});

test("expands a Go package edge to each Go file in the package folder", async t => {
  const indexer = await fixture(t, {
    "go.mod": "module example.org/flow\n",
    "cmd/main.go": 'package main\nimport (\n\t"fmt"\n\tr "example.org/flow/lib"\n)\nfunc main() { fmt.Println(r.Alpha()) }\n',
    "lib/alpha.go": "package lib\nfunc Alpha() int { return 1 }\n",
    "lib/beta.go": "package lib\nfunc Beta() int { return 2 }\n",
    "lib/other.ts": "export const Other = 3;\n",
  });
  for (const [symbol, file] of [["Alpha", "lib/alpha.go"], ["Beta", "lib/beta.go"]]) {
    const result = await traceFlow(indexer, { from: "cmd/main.go", to: symbol });
    assert.equal(result.shortestHops, 1);
    assert.deepEqual(result.paths[0].hops, [{ file: "cmd/main.go" }, { file, via: 'r "example.org/flow/lib"' }]);
  }
  assert.equal((await traceFlow(indexer, { from: "cmd/main.go", to: "Other" })).found, false);
});

test("caps the number of paths and snippet length", async t => {
  const branches = Array.from({ length: 11 }, (_, i) => `branch${i}`);
  const indexer = await fixture(t, {
    "start.ts": branches.map(name => `import "./${name}"; // ${"x".repeat(150)}`).join("\n"),
    ...Object.fromEntries(branches.map(name => [`${name}.ts`, 'import "./end";\n'])),
    "end.ts": "export const End = 1;\n",
  });
  const args = { from: "start.ts", to: "end.ts" };
  assert.equal((await traceFlow(indexer, args)).paths.length, 3);
  const result = await traceFlow(indexer, { ...args, maxPaths: 100 });
  assert.equal(result.paths.length, 10);
  assert.equal(result.paths[0].hops[1].via?.length, 120);
});
