import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

const repository = path.resolve(import.meta.dirname, "..");

function isolatedCli(t: TestContext) {
  const home = mkdtempSync(path.join(tmpdir(), "orange-peel-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const codexHome = path.join(home, ".codex");
  const emptyPath = path.join(home, "bin");
  mkdirSync(emptyPath);

  return (...args: string[]) => spawnSync(process.execPath, ["scripts/orange-peel-cli.mjs", ...args], {
    cwd: repository,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: codexHome,
      PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent"),
      PATH: emptyPath,
    },
  });
}

function jsonReport(result: ReturnType<ReturnType<typeof isolatedCli>>) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test("CLI installs, reports, and uninstalls Claude Code and Codex configuration", (t) => {
  const run = isolatedCli(t);
  const targets = "claude,codex";
  const installed = jsonReport(run("install", "--target", targets, "--with-guidance", "--json"));
  assert.equal(installed.action, "install");
  assert.equal(installed.command, process.execPath);
  assert.deepEqual(installed.args, [path.join(repository, "dist", "mcp.js")]);

  const before = jsonReport(run("status", "--json"));
  assert.deepEqual(before.agents.filter((agent: { configured: boolean }) => agent.configured).map((agent: { target: string }) => agent.target).sort(), ["claude", "codex"]);
  assert.deepEqual(before.agents.filter((agent: { guidanceConfigured?: boolean }) => agent.guidanceConfigured).map((agent: { target: string }) => agent.target).sort(), ["claude", "codex"]);

  const uninstalled = jsonReport(run("uninstall", "--target", targets, "--json"));
  assert.equal(uninstalled.action, "uninstall");
  const after = jsonReport(run("status", "--json"));
  assert.ok(after.agents.every((agent: { configured: boolean; guidanceConfigured?: boolean }) => !agent.configured && !agent.guidanceConfigured));
});

test("CLI rejects unknown targets with exit code 2", (t) => {
  const result = isolatedCli(t)("install", "--target", "nope");
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /Unknown target:.*nope/);
});
