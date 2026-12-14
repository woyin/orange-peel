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
