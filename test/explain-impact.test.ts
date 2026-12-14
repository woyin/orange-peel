import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/check-change-scope.mjs", import.meta.url));

test("impact --explain shows shortest import evidence, missing inputs and unresolved local imports", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "orange-explain-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync(process.execPath, [cli, "impact", ...args, "base.ts", "gone.ts"], { cwd, encoding: "utf8" });
  await writeFile(path.join(cwd, "base.ts"), 'import "./absent";\nimport "node:path";');
  await writeFile(path.join(cwd, "adapter.ts"), 'export * from "./base.js";');
  await writeFile(path.join(cwd, "app.test.ts"), 'import "./adapter";');
  await writeFile(path.join(cwd, "other.ts"), 'import "./base";');
  const result = JSON.parse(run("--explain", "-j"));
  assert.deepEqual(result.missingFiles, ["gone.ts"]);
  assert.deepEqual(result.evidence.unresolved, [{ file: "base.ts", specifier: "./absent" }]);
  const trace = result.evidence.paths.find((item: { target: string }) => item.target === "app.test.ts");
  assert.deepEqual(trace.chain, ["app.test.ts", "adapter.ts", "base.ts"]);
  assert.deepEqual(trace.edges, [{ kind: "resolved", specifier: "./adapter" }, { kind: "resolved", specifier: "./base.js" }]);
  assert.equal(result.evidence.truncated, false);
  assert.equal(JSON.parse(run("-j", "--explain", "--limit", "1")).evidence.truncated, true);
  assert.equal(JSON.parse(run("-j")).evidence, undefined);
  const text = run("--explain");
  for (const name of ["app.test.ts", "adapter.ts", "./base.js", "./absent", "gone.ts"]) assert.ok(text.includes(name));
});
