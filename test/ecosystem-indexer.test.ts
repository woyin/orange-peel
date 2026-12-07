import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ProjectIndexer } from "../src/indexer.ts";

async function project(t: TestContext, sources: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-ecosystem-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (relative: string, text: string) => {
    const absolute = path.join(root, relative);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, text);
  };
  await Promise.all(Object.entries(sources).map(([name, text]) => put(name, text)));
  const indexer = new ProjectIndexer(root);
  await indexer.refresh();
  return { root, indexer, put };
}

function assertEdge(indexer: ProjectIndexer, from: string, to: string) {
  assert.ok(indexer.getDependencies(from, "imports").resolvedImports.includes(to), `${from} did not resolve ${to}`);
  assert.ok(indexer.getDependencies(to, "importedBy").importedBy.includes(from), `${to} is missing reverse reference ${from}`);
}

test("Nuxt and SvelteKit component scripts index both sides of local imports", async t => {
  const { indexer, put } = await project(t, {
    "nuxt/package.json": '{"dependencies":{"nuxt":"^4"}}',
    "nuxt/app/pages/index.vue": '<template><p>Index</p></template>\n<script setup lang="ts">\nimport Card from "~/components/Card.vue";\n</script>',
    "nuxt/app/components/Card.vue": "<template><p>Card</p></template>",
    "nuxt/app/components/Panel.vue": "<template><p>Panel</p></template>",
    "kit/package.json": '{"devDependencies":{"@sveltejs/kit":"^2"}}',
    "kit/src/routes/+page.svelte": '<script>import Card from "$lib/Card.svelte";</script>\n<p>Home</p>',
    "kit/src/lib/Card.svelte": "<p>Card</p>",
  });
  assertEdge(indexer, "nuxt/app/pages/index.vue", "nuxt/app/components/Card.vue");
  assertEdge(indexer, "kit/src/routes/+page.svelte", "kit/src/lib/Card.svelte");
  await put("nuxt/app/pages/index.vue", '<script setup>import Panel from "../components/Panel.vue";</script>');
  await indexer.updateFile("nuxt/app/pages/index.vue");
  assertEdge(indexer, "nuxt/app/pages/index.vue", "nuxt/app/components/Panel.vue");
  assert.deepEqual(indexer.getDependencies("nuxt/app/components/Card.vue", "importedBy").importedBy, []);
});

test("Rust and Java import edges survive cache reload and Cargo manifest edits", async t => {
  const { root, indexer, put } = await project(t, {
    "Cargo.toml": '[workspace]\nmembers = ["app", "support"]\n',
    "app/Cargo.toml": '[package]\nname = "app"\n[dependencies]\nshared = { path = "../support", package = "support" }\n',
    "app/src/main.rs": "mod local;\nuse shared::helper::run;\nfn main() { run(); }\n",
    "app/src/local.rs": "pub fn local() {}\n",
    "support/Cargo.toml": '[package]\nname = "support"\n',
    "support/src/lib.rs": "pub mod helper;\n",
    "support/src/helper.rs": "pub fn run() {}\n",
    "domain/src/main/java/demo/model/Item.java": "package demo.model;\npublic class Item {}\n",
    "service/src/main/java/demo/web/ItemController.java": "package demo.web;\nimport demo.model.Item;\npublic class ItemController {}\n",
  });
  const assertImports = (target: ProjectIndexer) => {
    assertEdge(target, "app/src/main.rs", "app/src/local.rs");
    assertEdge(target, "app/src/main.rs", "support/src/helper.rs");
    assertEdge(target, "service/src/main/java/demo/web/ItemController.java", "domain/src/main/java/demo/model/Item.java");
  };
  assertImports(indexer);
  const reopened = new ProjectIndexer(root);
  await reopened.loadCache();
  assertImports(reopened);
  await put("app/Cargo.toml", '[package]\nname = "app"\n');
  await reopened.updateFile("app/Cargo.toml");
  assert.ok(!reopened.getDependencies("app/src/main.rs", "imports").resolvedImports.includes("support/src/helper.rs"));
});
