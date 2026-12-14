import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/check-change-scope.mjs", import.meta.url));

async function fixture(t: { after: (cleanup: () => Promise<void>) => void }) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-scope-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (args: string[], input?: string) => execFileSync(process.execPath, [script, ...args], {
    cwd: root, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"],
  });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  return { root, run, git, write: (file: string, text: string) => writeFile(path.join(root, file), text) };
}

test("affected distinguishes missing inputs from no matches across deletion and rename", async t => {
  const { root, run, git, write } = await fixture(t);
  await write("old.ts", "export const a = 1;\n");
  await write("removed.ts", "export const b = 1;\n");
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Scope Test", "-c", "user.email=scope@example.test", "commit", "-qm", "base");
  git("mv", "old.ts", "new.ts");
  await rm(path.join(root, "removed.ts"));
  const paths = git("diff", "--no-renames", "--name-only", "HEAD").toString();
  const report = JSON.parse(run(["affected", "--stdin", "--json"], paths));
  assert.deepEqual(report.missingFiles, ["old.ts", "removed.ts"]);
  assert.equal(report.inputStatus, "partial");
  assert.equal(run(["affected", "-q", "--strict", "new.ts"]), "");
  assert.throws(() => run(["affected", "--strict", "--stdin", "--json"], paths), {
    status: 1, stdout: `${JSON.stringify(report, null, 2)}\n`,
  });
  assert.throws(() => run(["affected", "-q", "--strict", "old.ts"]), { status: 1, stdout: "" });
  assert.equal(JSON.parse(run(["affected", "--json", "--stdin"], "")).inputStatus, "empty");
});

test("check enforces symbol approvals within a changed file", async t => {
  const { root, run, git, write } = await fixture(t);
  const source = "export function ABC() {\n  return 1;\n}\n\nexport function XYZ() {\n  return 2;\n}\n";
  await write("a.ts", source);
  git("init", "-q");
  git("add", "a.ts");
  git("-c", "user.name=Scope Test", "-c", "user.email=scope@example.test", "commit", "-qm", "baseline");
  await write("snapshot.json", run(["snapshot"]));
  const check = (...approved: string[]) => run(["check", path.join(root, "snapshot.json"), "snapshot.json", ...approved]);
  const report = { changed: ["a.ts", "snapshot.json"], outOfScope: [] };

  await write("a.ts", source.replace("return 1", "return 3"));
  assert.deepEqual(JSON.parse(check("a.ts#ABC")), report);

  await write("a.ts", source.replace("return 2", "return 4"));
  assert.throws(() => check("a.ts#ABC"), {
    status: 1,
    stdout: `${JSON.stringify({
      ...report,
      symbolViolations: [{ file: "a.ts", line: 6, allowedSymbols: ["ABC"], reason: "outside-symbol" }],
    }, null, 2)}\n`,
  });
  assert.deepEqual(JSON.parse(check("a.ts#ABC", "a.ts#XYZ")), report);
  assert.deepEqual(JSON.parse(check("a.ts#ABC", "a.ts")), report);
  for (const entry of ["a.ts#", "a.ts#A B", "a.ts#ABC#XYZ", "../a.ts#ABC"]) {
    assert.throws(() => check(entry), { status: 2 });
  }
});

test("impact formats reports from positional files, stdin, and Git", async t => {
  const { run, git, write } = await fixture(t);
  await write("a.ts", "export const a = 1;\n");
  await write("a.test.ts", 'import "./a.ts";\n');

  const report = JSON.parse(run(["impact", "--json", "a.ts"]));
  assert.deepEqual(report.changedFiles, ["a.ts"]);
  assert.deepEqual(report.impactedTests, [{ path: "a.test.ts", hop: 1 }]);
  assert.deepEqual(JSON.parse(run(["impact", "-j", "--stdin", "missing.ts"], "a.ts\r\n\r\n")), {
    ...report, missingFiles: ["missing.ts"],
  });
  const markdown = run(["impact", "--markdown", "a.ts"]);
  assert.match(markdown, /^## Change impact\n/);
  assert.match(markdown, /a\.test\.ts/);
  assert.equal(run(["impact", "-m", "--stdin"], "a.ts\n"), markdown);
  assert.deepEqual(JSON.parse(run(["impact", "-j", "--stdin"], "")).changedFiles, []);

  git("init", "-q");
  git("add", "a.ts", "a.test.ts");
  git("-c", "user.name=Scope Test", "-c", "user.email=scope@example.test", "commit", "-qm", "baseline");
  git("branch", "baseline");
  await write("a.ts", "export const a = 2;\n");
  assert.equal(run(["impact"]), markdown);
  git("-c", "user.name=Scope Test", "-c", "user.email=scope@example.test", "commit", "-qam", "update");
  assert.deepEqual(JSON.parse(run(["impact", "--json", "--base", "baseline"])), report);
});
