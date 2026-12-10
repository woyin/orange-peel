import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { INSTALLER_GUIDANCE_LINES, MCP_SERVER_INSTRUCTIONS, TOOL_DESCRIPTIONS, TOOL_NAMES } from "../src/tool-specs.ts";

test("Pi extension and MCP server bind every tool to single-source TOOL_DESCRIPTIONS", async () => {
  const [indexSrc, mcpSrc] = await Promise.all([
    readFile(new URL("../index.ts", import.meta.url), "utf8"),
    readFile(new URL("../mcp.ts", import.meta.url), "utf8"),
  ]);
  for (const name of TOOL_NAMES) {
    assert.ok(indexSrc.includes(`description: TOOL_DESCRIPTIONS.${name}`), `index.ts missing TOOL_DESCRIPTIONS.${name}`);
    assert.ok(mcpSrc.includes(`description: TOOL_DESCRIPTIONS.${name}`), `mcp.ts missing TOOL_DESCRIPTIONS.${name}`);
  }
});

test("embedded agent-facing text stays within strict byte budgets and has no marketing fluff", () => {
  const totalDescBytes = Object.values(TOOL_DESCRIPTIONS).reduce((sum, d) => sum + Buffer.byteLength(d, "utf8"), 0);
  assert.ok(totalDescBytes <= 1050, `TOOL_DESCRIPTIONS total ${totalDescBytes}B exceeds 1050B budget`);
  for (const [name, desc] of Object.entries(TOOL_DESCRIPTIONS)) {
    assert.doesNotMatch(desc, /0-token|\(default\b/i, `${name} description contains fluff or restated default`);
  }
  assert.ok(Buffer.byteLength(MCP_SERVER_INSTRUCTIONS, "utf8") <= 220, "MCP_SERVER_INSTRUCTIONS exceeds 220B budget");
  const guidanceBytes = Buffer.byteLength(INSTALLER_GUIDANCE_LINES.join("\n"), "utf8");
  assert.ok(guidanceBytes <= 220, `INSTALLER_GUIDANCE_LINES ${guidanceBytes}B exceeds 220B budget`);
});

test("build-mcp.mjs includes every runtime src/*.ts module", async () => {
  const [buildSrc, entries] = await Promise.all([
    readFile(new URL("../scripts/build-mcp.mjs", import.meta.url), "utf8"),
    readdir(new URL("../src/", import.meta.url)),
  ]);
  const runtimeModules = entries
    .filter(name => name.endsWith(".ts") && name !== "types.ts")
    .map(name => `src/${name.slice(0, -3)}`)
    .sort();
  for (const mod of runtimeModules) {
    assert.ok(buildSrc.includes(`"${mod}"`), `scripts/build-mcp.mjs is missing runtime module "${mod}"`);
  }
});
