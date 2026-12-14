import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/check-change-scope.mjs", import.meta.url));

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
