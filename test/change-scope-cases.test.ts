import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { suggestChangeScope } from "../src/change-scope.ts";
import { ProjectIndexer } from "../src/indexer.ts";

const cases = [
  {
    task: "Localized change: adjust expression parsing in parseModule",
    selector: { path: "src/react-router-config.ts", symbol: "parseModule" },
    expectedVerify: ["src/react-router-routes.ts"],
    maxScopeFiles: 2,
  },
  {
    task: "Shared module: change folder rendering in formatFolder",
    selector: { path: "src/formatter.ts", symbol: "formatFolder" },
    expectedVerify: ["index.ts", "mcp.ts", "test/folder-pagination.test.ts", "test/go.test.ts", "test/indexer.test.ts"],
    maxScopeFiles: 6,
  },
  {
    task: "Public contract: change the request handler returned by createMcpHandler",
    selector: { path: "mcp.ts", symbol: "createMcpHandler" },
    expectedVerify: ["test/folder-pagination.test.ts", "test/go.test.ts", "test/mcp.test.ts"],
    maxScopeFiles: 4,
  },
];

test("change scope for repository tasks", async t => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), "orange-scope-cases-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const root = fileURLToPath(new URL("..", import.meta.url));
  const indexer = new ProjectIndexer(root, { cachePath: path.join(cacheDir, "index.json") });

  for (const { task, selector, expectedVerify, maxScopeFiles } of cases) {
    await t.test(task, async () => {
      const result = await suggestChangeScope(indexer, selector);
      assert.equal(result.status, "matched");
      assert.ok(result.candidateCount + result.importerCount <= maxScopeFiles, `Expected at most ${maxScopeFiles} files in scope`);
      assert.deepEqual(result.candidates.map(item => item.path), [selector.path]);
      assert.deepEqual(result.verify.map(item => item.path).sort(), expectedVerify);
    });
  }
});
