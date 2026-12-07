import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ProjectIndexer } from "../src/indexer.ts";

async function fixture(t: TestContext, sources: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (relative: string, source: string) => {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, source);
  };
  for (const [relative, source] of Object.entries(sources)) await put(relative, source);
  const indexer = new ProjectIndexer(root);
  await indexer.refresh();
  return { root, put, indexer };
}

const resolved = (indexer: ProjectIndexer, file: string) => indexer.getDependencies(file, "imports").resolvedImports;

test("nearest JS/TS configs inherit local aliases and refresh after a base config edit", async t => {
  const { root, put, indexer } = await fixture(t, {
    "tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./root/*"]}}}',
    "config/aliases.json": '{"compilerOptions":{"baseUrl":"../shared","paths":{"@/*":["./*"]}}}',
    "apps/web/tsconfig.json": '{"extends":"../../config/aliases"}',
    "apps/web/src/page.tsx": 'import "@/view.js";',
    "root/view.ts": "", "shared/view.ts": "", "shared/next/view.ts": "",
    "another/main.ts": 'import "@/view.js";',
  });
  assert.deepEqual(resolved(indexer, "apps/web/src/page.tsx"), ["shared/view.ts"]);
  assert.deepEqual(resolved(indexer, "another/main.ts"), ["root/view.ts"]);
  await put("config/aliases.json", '{"compilerOptions":{"baseUrl":"../shared/next","paths":{"@/*":["./*"]}}}');
  assert.equal(await indexer.updateFile("config/aliases.json"), true);
  assert.deepEqual(resolved(indexer, "apps/web/src/page.tsx"), ["shared/next/view.ts"]);
  const reopened = new ProjectIndexer(root);
  await reopened.loadCache();
  assert.deepEqual(reopened.getDependencies("shared/next/view.ts", "importedBy").importedBy, ["apps/web/src/page.tsx"]);
});

test("workspace packages resolve only declared public entry points", async t => {
  const { put, indexer } = await fixture(t, {
    "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n  - 'packages/*'\n  - '!packages/archive'\n",
    "apps/web/package.json": '{"name":"web"}',
    "apps/web/main.js": 'import "@example/ui"; import "@example/ui/icons/home"; import "@example/ui/private"; import "@example/archive";',
    "packages/ui/package.json": '{"name":"@example/ui","exports":{".":{"import":"./src/index.js","types":"./dist/index.d.ts"},"./icons/*":"./src/icons/*.js","./private":null}}',
    "packages/ui/src/index.ts": "", "packages/ui/src/icons/home.ts": "", "packages/ui/private.ts": "", "packages/ui/src/new.ts": "",
    "packages/archive/package.json": '{"name":"@example/archive","main":"./main.js"}',
    "packages/archive/main.js": "",
  });
  assert.deepEqual(resolved(indexer, "apps/web/main.js"), ["packages/ui/src/icons/home.ts", "packages/ui/src/index.ts"]);
  await put("packages/ui/package.json", '{"name":"@example/ui","exports":"./src/new.js"}');
  await indexer.updateFile("packages/ui/package.json");
  assert.deepEqual(resolved(indexer, "apps/web/main.js"), ["packages/ui/src/new.ts"]);
  await put("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n");
  assert.equal(await indexer.updateFile("pnpm-workspace.yaml"), true);
  assert.deepEqual(resolved(indexer, "apps/web/main.js"), []);
});

test("npm workspace config packages can provide inherited aliases across cache reloads", async t => {
  const { root, put, indexer } = await fixture(t, {
    "package.json": '{"workspaces":{"packages":["apps/*","tooling/*","packages/*"]}}',
    "tooling/config/package.json": '{"name":"@example/tsconfig"}',
    "tooling/config/base.json": '{"compilerOptions":{"paths":{"#shared":["../../shared/answer.ts"]}}}',
    "apps/client/jsconfig.json": '{"extends":"@example/tsconfig/base.json"}',
    "apps/client/main.js": 'import "#shared"; import "@example/dual";',
    "shared/answer.ts": "", "shared/replacement.ts": "",
    "packages/dual/package.json": '{"name":"@example/dual","exports":{"import":"./one.js","require":"./two.cjs"}}',
    "packages/dual/one.js": "", "packages/dual/two.cjs": "",
  });
  assert.deepEqual(resolved(indexer, "apps/client/main.js"), ["shared/answer.ts"]);
  const reloaded = new ProjectIndexer(root);
  await reloaded.loadCache();
  assert.deepEqual(resolved(reloaded, "apps/client/main.js"), ["shared/answer.ts"]);
  await put("tooling/config/base.json", '{"compilerOptions":{"paths":{"#shared":["../../shared/replacement.ts"]}}}');
  assert.equal(await reloaded.updateFile("tooling/config/base.json"), true);
  assert.deepEqual(resolved(reloaded, "apps/client/main.js"), ["shared/replacement.ts"]);
});

test("Python resolves flat and src-layout packages within the owning pyproject", async t => {
  const { put, indexer } = await fixture(t, {
    "service/pyproject.toml": '[project]\nname = "example-service"\n',
    "service/src/myapp/__init__.py": "", "service/src/myapp/models.py": "",
    "service/tests/test_routes.py": 'from myapp import models\nfrom myapp.models import User\nimport other.routes\nimport json\n',
    "other/pyproject.toml": '[project]\nname = "other-service"\n',
    "other/other/__init__.py": "", "other/other/routes.py": "",
    "other/tests/test_routes.py": 'import other.routes\n',
  });
  assert.deepEqual(resolved(indexer, "service/tests/test_routes.py"), ["service/src/myapp/__init__.py", "service/src/myapp/models.py"]);
  assert.deepEqual(resolved(indexer, "other/tests/test_routes.py"), ["other/other/routes.py"]);
  await put("service/pyproject.toml", '[tool.setuptools.package-dir]\n"" = "python"\n');
  await put("service/python/myapp/models.py", "");
  assert.equal(await indexer.updateFile("service/pyproject.toml"), true);
  assert.deepEqual(resolved(indexer, "service/tests/test_routes.py"), ["service/python/myapp/models.py"]);
});
