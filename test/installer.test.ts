import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ALL_AGENT_TARGETS, getInstallStatus, installAgents, uninstallAgents } from "../src/installer.ts";

async function sandbox(t: TestContext) {
  const homeDir = await mkdtemp(join(tmpdir(), "orange-peel-installer-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  return { homeDir, codexHome: join(homeDir, ".codex"), piAgentDir: join(homeDir, ".pi", "agent") };
}

async function readJson(path: string) {
  return JSON.parse(await readFile(path, "utf8"));
}

const begin = "<!-- orange-peel:begin -->";
const end = "<!-- orange-peel:end -->";
const oldGuidance = `${begin}\nOld instructions.\n${end}\n`;

test("auto-detects existing agents and skips the rest", async (t) => {
  const env = await sandbox(t);
  const claudePath = join(env.homeDir, ".claude.json");
  await writeFile(claudePath, '{"preferences":{"enabled":true}}');
  await mkdir(join(env.homeDir, ".cursor"));
  const { results, command, args } = await installAgents(env);
  assert.equal(command, "orange-peel-mcp");
  assert.deepEqual(args, []);
  assert.deepEqual(results.map(({ target, detected, status }) => [target, detected, status]), [
    ["claude", true, "installed"], ["codex", false, "skipped"],
    ["cursor", true, "installed"], ["pi", false, "skipped"],
  ]);
  assert.deepEqual(await readJson(claudePath), {
    preferences: { enabled: true },
    mcpServers: { "orange-peel": { type: "stdio", command, args } },
  });
  assert.deepEqual(await readJson(join(env.homeDir, ".cursor", "mcp.json")), {
    mcpServers: { "orange-peel": { command, args } },
  });
  assert.deepEqual((await readdir(env.homeDir)).sort(), [".claude.json", ".cursor"]);
});

test("explicit targets create their roots and identical re-install does not replace files", async (t) => {
  const env = await sandbox(t);
  const options = {
    ...env, targets: [...ALL_AGENT_TARGETS], withGuidance: true,
    defaultCommand: "/default", command: '/custom/"mcp"', defaultArgs: ["default"], args: ["--line\n", "\\path", "\x7f"],
  };
  const first = await installAgents(options);
  assert.equal(first.command, options.command);
  assert.deepEqual(first.args, options.args);
  assert.deepEqual(first.results.map((result) => result.detected), [false, false, false, false]);
  assert.deepEqual(first.results.map((result) => result.status), Array(4).fill("installed"));
  assert.deepEqual(first.results.map((result) => result.guidanceStatus), ["added", "added", undefined, undefined]);
  const codexConfig = join(env.codexHome, "config.toml");
  assert.equal(await readFile(codexConfig, "utf8"),
    '[mcp_servers.orange-peel]\ncommand = "/custom/\\"mcp\\""\nargs = ["--line\\n", "\\\\path", "\\u007f"]\n');
  const guidancePath = join(env.codexHome, "AGENTS.md");
  const markdown = await readFile(guidancePath, "utf8");
  assert.equal(markdown.split("\n").length, 6);
  assert.ok(markdown.startsWith(begin));
  assert.ok(markdown.endsWith(`${end}\n`));
  for (const tool of ["index_change_scope", "index_health", "index_routes"]) assert.ok(markdown.includes(tool));
  const paths = first.results.flatMap(({ configPath, guidancePath }) => guidancePath ? [configPath, guidancePath] : [configPath]);
  const inodes = await Promise.all(paths.map(async (path) => (await stat(path)).ino));
  const second = await installAgents(options);
  assert.deepEqual(second.results.map((result) => result.status), Array(4).fill("unchanged"));
  assert.deepEqual(second.results.slice(0, 2).map((result) => result.guidanceStatus), ["unchanged", "unchanged"]);
  assert.deepEqual(await Promise.all(paths.map(async (path) => (await stat(path)).ino)), inodes);
  const updated = await installAgents({ ...env, targets: ["pi"], defaultCommand: "custom", defaultArgs: ["fallback"] });
  assert.equal(updated.results[0].status, "updated");
  assert.deepEqual(await readJson(join(env.piAgentDir, "mcp.json")), {
    mcpServers: { "orange-peel": { command: "custom", args: ["fallback"] } },
  });
});

test("updates quoted TOML and fenced guidance while preserving unrelated content", async (t) => {
  const env = await sandbox(t);
  await mkdir(env.codexHome);
  const configPath = join(env.codexHome, "config.toml");
  const guidancePath = join(env.codexHome, "AGENTS.md");
  const prefix = 'description = """\r\n[mcp_servers.orange-peel]\r\ninside a string\r\n"""\r\n';
  const owned = '[mcp_servers . "orange-peel"] # header note\r\ncommand = "old" # command note\r\nargs = [\r\n  "old", # argument note\r\n]\r\n';
  const suffix = '# keep this comment\r\n[mcp_servers.other]\r\ncommand = "other # still a string"\r\n[[other.tables]]\r\nname = "first"';
  const comments = '# header note\r\n# command note\r\n  # argument note\r\n';
  await writeFile(configPath, prefix + owned + suffix);
  await writeFile(guidancePath, `Before\n\n${oldGuidance}\nAfter`);
  const { results: [updated] } = await installAgents({ ...env, targets: ["codex"], withGuidance: true });
  assert.equal(updated.status, "updated");
  assert.equal(updated.guidanceStatus, "updated");
  assert.equal(await readFile(configPath, "utf8"), prefix +
    '[mcp_servers.orange-peel]\r\ncommand = "orange-peel-mcp"\r\nargs = []\r\n' + comments + suffix);
  const { results: [removed] } = await uninstallAgents({ ...env, targets: ["codex"] });
  assert.equal(removed.status, "removed");
  assert.equal(removed.guidanceStatus, "removed");
  assert.equal(await readFile(configPath, "utf8"), prefix + comments + suffix);
  assert.equal(await readFile(guidancePath, "utf8"), "Before\n\n\nAfter");
  assert.equal((await uninstallAgents({ ...env, targets: ["codex"] })).results[0].status, "unchanged");
});

test("uninstall removes only the orange-peel JSON entry and the guidance block", async (t) => {
  const env = await sandbox(t);
  await mkdir(join(env.homeDir, ".claude"));
  const configPath = join(env.homeDir, ".claude.json");
  const guidancePath = join(env.homeDir, ".claude", "CLAUDE.md");
  const other = { preferences: { list: [false] }, mcpServers: { other: { command: "other" } } };
  await writeFile(configPath, JSON.stringify({ ...other, mcpServers: { ...other.mcpServers, "orange-peel": null } }));
  await writeFile(guidancePath, `my notes\n${oldGuidance}more notes\n`);
  const { results } = await uninstallAgents(env);
  assert.equal(results[0].status, "removed");
  assert.equal(results[0].guidanceStatus, "removed");
  assert.deepEqual(await readJson(configPath), other);
  assert.equal(await readFile(guidancePath, "utf8"), "my notes\nmore notes\n");
});

test("dry-run previews creation, updates, and removals without writing", async (t) => {
  const env = await sandbox(t);
  const options = { ...env, targets: [...ALL_AGENT_TARGETS], withGuidance: true };
  const preview = await installAgents({ ...options, dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.ok(preview.results.every(({ status }) => status === "installed"));
  assert.deepEqual(await readdir(env.homeDir), []);
  await installAgents(options);
  const paths = preview.results.flatMap(({ configPath, guidancePath }) => guidancePath ? [configPath, guidancePath] : [configPath]);
  const snapshot = () => Promise.all(paths.map(async (path) => {
    const { ino, mtimeMs } = await stat(path);
    return [ino, mtimeMs, await readFile(path, "utf8")];
  }));
  const before = await snapshot();
  assert.ok((await installAgents({ ...options, dryRun: true, command: "updated" })).results.every(({ status }) => status === "updated"));
  const removal = await uninstallAgents({ ...options, dryRun: true });
  assert.ok(removal.results.every(({ status }) => status === "removed"));
  assert.deepEqual(removal.results.slice(0, 2).map(({ guidanceStatus }) => guidanceStatus), ["removed", "removed"]);
  assert.deepEqual(await snapshot(), before);
});

test("invalid JSON and non-object server maps are never overwritten", async (t) => {
  const env = await sandbox(t);
  await mkdir(join(env.homeDir, ".cursor"));
  const path = join(env.homeDir, ".cursor", "mcp.json");
  for (const [text, message] of [["{ invalid", /Invalid JSON/], ['{"mcpServers":[]}', /mcpServers/]] as const) {
    await writeFile(path, text);
    for (const run of [installAgents, uninstallAgents]) {
      const result = (await run({ ...env, targets: ["cursor"] })).results[0];
      assert.equal(result.status, "error");
      assert.match(result.message ?? "", message);
      assert.equal(await readFile(path, "utf8"), text);
    }
  }
});

test("uninstall cleans guidance even if the config cannot be parsed", async (t) => {
  const env = await sandbox(t);
  const configPath = join(env.homeDir, ".claude.json");
  const guidancePath = join(env.homeDir, ".claude", "CLAUDE.md");
  await mkdir(join(env.homeDir, ".claude"));
  await writeFile(configPath, "invalid");
  await writeFile(guidancePath, `my notes\n${oldGuidance}`);
  const { results: [claude] } = await uninstallAgents(env);
  assert.equal(claude.status, "error");
  assert.match(claude.message ?? "", /Invalid JSON/);
  assert.equal(claude.guidanceStatus, "removed");
  assert.equal(await readFile(guidancePath, "utf8"), "my notes\n");
  assert.equal(await readFile(configPath, "utf8"), "invalid");
});

test("status reports paths, detection, configuration and guidance independently", async (t) => {
  const env = await sandbox(t);
  const custom = { ...env, codexHome: join(env.homeDir, "custom-codex"), piAgentDir: join(env.homeDir, "custom-pi") };
  await mkdir(join(env.homeDir, ".claude"));
  await writeFile(join(env.homeDir, ".claude", "CLAUDE.md"), oldGuidance);
  await installAgents({ ...custom, targets: ["codex", "pi"] });
  await mkdir(join(env.homeDir, ".cursor"));
  await writeFile(join(env.homeDir, ".cursor", "mcp.json"), "invalid");
  const { agents } = await getInstallStatus(custom);
  assert.deepEqual(agents, [
    { target: "claude", configPath: join(env.homeDir, ".claude.json"), detected: true, configured: false, guidanceConfigured: true },
    { target: "codex", configPath: join(custom.codexHome, "config.toml"), detected: true, configured: true, guidanceConfigured: false },
    { target: "cursor", configPath: join(env.homeDir, ".cursor", "mcp.json"), detected: true, configured: false },
    { target: "pi", configPath: join(custom.piAgentDir, "mcp.json"), detected: true, configured: true },
  ]);
  await uninstallAgents({ ...custom, targets: ["claude", "codex", "pi"] });
  assert.ok((await getInstallStatus(custom)).agents.every(({ configured, guidanceConfigured }) => !configured && !guidanceConfigured));
});
