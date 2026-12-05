import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { cleanLegacyIndex, stripLegacyHeaders } from "../scripts/clean-legacy-index.mjs";

test("stripLegacyHeaders removes repeated JS/TS headers and preserves shebang", () => {
  const input = `#!/usr/bin/env node
/**
 * Input: commander
 * Output: None
 * Pos: CLI
 *
 * 🔄 Self-reference: When this file changes, update this header
 */

/**
 * Input: commander
 * Output: None
 * Pos: CLI
 *
 * 🔄 Self-reference: When this file changes, update this header
 */

import { Command } from "commander";
`;
  const result = stripLegacyHeaders(input);
  assert.equal(result.changed, true);
  assert.equal(result.removedCount, 2);
  assert.equal(result.content, `#!/usr/bin/env node\nimport { Command } from "commander";\n`);
});

test("stripLegacyHeaders preserves leading Go package docs and removes only the legacy trailer", () => {
  const goWithSelfRef = `// Package web provides the dashboard.
//
// Input: net/http
// Output: Handler
// Pos: API layer
//
// 本注释在文件修改时自动更新，同时触发 FOLDER_INDEX 和 PROJECT_INDEX 更新
package web
`;
  const r1 = stripLegacyHeaders(goWithSelfRef);
  assert.equal(r1.changed, true);
  assert.equal(r1.removedCount, 1);
  assert.equal(r1.content, `// Package web provides the dashboard.\npackage web\n`);

  const goWithoutSelfRef = `// Package lockfile manages lock files.
//
// Input: os
// Output: Manager
// Pos: business layer
package lockfile
`;
  const r2 = stripLegacyHeaders(goWithoutSelfRef);
  assert.equal(r2.changed, true);
  assert.equal(r2.content, `// Package lockfile manages lock files.\npackage lockfile\n`);
});

test("stripLegacyHeaders handles Python, Rust, Go, PHP, and preserves normal comments", () => {
  const py = `"""
Input: os
Output: main
Pos: script

🔄 Self-reference: When this file changes, update this header
"""

def main():
    pass
`;
  assert.equal(stripLegacyHeaders(py).content, "def main():\n    pass\n");

  const rust = `//! Input: std
//! Output: run
//! Pos: core
//!
//! 🔄 自指声明：一旦我变化，更新我

pub fn run() {}
`;
  assert.equal(stripLegacyHeaders(rust).content, "pub fn run() {}\n");

  const php = `<?php
/**
 * Input: None
 * Output: App
 * Pos: entry
 *
 * 🔄 Self-reference: When this file changes, update this header
 */

class App {}
`;
  assert.equal(stripLegacyHeaders(php).content, "<?php\nclass App {}\n");

  const normal = `/**
 * Normal file docstring without self-reference markers.
 */
export const ok = true;
`;
  const normalResult = stripLegacyHeaders(normal);
  assert.equal(normalResult.changed, false);
  assert.equal(normalResult.content, normal);
});

test("cleanLegacyIndex supports dry-run and apply modes safely", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "orange-peel-clean-"));
  try {
    await mkdir(path.join(dir, "src"), { recursive: true });
    await mkdir(path.join(dir, ".claude"), { recursive: true });
    await writeFile(path.join(dir, "PROJECT_INDEX.md"), "# Index\n");
    await writeFile(path.join(dir, "src/FOLDER_INDEX.md"), "## src\n");
    await writeFile(path.join(dir, ".claude/locale-config.json"), '{"language":"zh-CN"}\n');
    await writeFile(
      path.join(dir, "src/app.ts"),
      `/**
 * Input: ./util
 * Output: start
 * Pos: entry
 *
 * 🔄 Self-reference: When this file changes, update this header
 */

export function start() {}
`,
    );

    const dry = await cleanLegacyIndex(dir, { apply: false });
    assert.deepEqual(dry.indexFiles, ["PROJECT_INDEX.md", "src/FOLDER_INDEX.md"]);
    assert.deepEqual(dry.headerFiles, [{ path: "src/app.ts", removedCount: 1 }]);
    assert.deepEqual(dry.configFiles, [".claude/locale-config.json"]);
    assert.match(await readFile(path.join(dir, "src/app.ts"), "utf8"), /Self-reference/);

    await cleanLegacyIndex(dir, { apply: true, includeConfigs: true });
    assert.equal(await readFile(path.join(dir, "src/app.ts"), "utf8"), "export function start() {}\n");
    await assert.rejects(readFile(path.join(dir, "PROJECT_INDEX.md"), "utf8"));
    await assert.rejects(readFile(path.join(dir, "src/FOLDER_INDEX.md"), "utf8"));
    await assert.rejects(readFile(path.join(dir, ".claude/locale-config.json"), "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
