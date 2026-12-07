import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { frontendRoutes, frontendScripts } from "../src/frontend-frameworks.ts";
import type { FileEntry } from "../src/types.ts";

type Route = Awaited<ReturnType<typeof frontendRoutes>>[number];

function entry(file: string, exports: string[] = []): FileEntry {
  return {
    path: file, folder: path.posix.dirname(file), language: "TypeScript",
    mtimeMs: 0, size: 0, imports: [], resolvedImports: [], exports,
  };
}

async function fixture(t: TestContext, sources: Record<string, string>, extra: FileEntry[] = []) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-frameworks-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [relative, source] of Object.entries(sources)) {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, source);
  }
  const files = new Map<string, FileEntry>();
  for (const relative of Object.keys(sources)) {
    if (path.posix.basename(relative) === "package.json") continue;
    files.set(relative, entry(relative));
  }
  for (const item of extra) files.set(item.path, item);
  return { root, files: [...files.values()] };
}

const summary = (routes: Route[]) =>
  routes.map(route => [route.framework, route.kind, route.route, route.file].join(" "));

const page = "export default function Page() {\n  return null;\n}\n";

test("Next.js App Router maps pages, route groups, dynamic segments, and route handlers", async t => {
  const { root, files } = await fixture(t, {
    "package.json": JSON.stringify({ dependencies: { next: "15.1.0" } }),
    "app/page.tsx": page,
    "app/layout.tsx": page,
    "app/(marketing)/about/page.tsx": page,
    "app/blog/[slug]/page.tsx": page,
    "app/blog/[slug]/not-found.tsx": page,
    "app/docs/[...parts]/page.tsx": page,
    "app/_private/page.tsx": page,
    "app/@modal/login/page.tsx": page,
    "app/api/health/route.ts": [
      "const handler = async () => Response.json({ ok: true });",
      "",
      "export async function GET() {",
      "  return handler();",
      "}",
      "",
      "export const POST = async () => handler();",
      "",
    ].join("\n"),
  });
  const routes = await frontendRoutes(root, files);
  assert.deepEqual(summary(routes), [
    "Next.js page / app/page.tsx",
    "Next.js page /about app/(marketing)/about/page.tsx",
    "Next.js api /api/health app/api/health/route.ts",
    "Next.js page /blog/[slug] app/blog/[slug]/page.tsx",
    "Next.js page /docs/[...parts] app/docs/[...parts]/page.tsx",
  ]);
  const api = routes.find(route => route.route === "/api/health");
  assert.deepEqual(api?.methods, ["GET", "POST"]);
  assert.equal(api?.line, 3);
  assert.equal(routes.find(route => route.route === "/")?.line, 1);
});

test("route handlers report methods from aliased re-exports and from indexed exports", async t => {
  const { root, files } = await fixture(t, {
    "package.json": JSON.stringify({ dependencies: { next: "15.1.0" } }),
    "app/api/trpc/[trpc]/route.ts": [
      'import { fetchRequestHandler } from "@trpc/server/adapters/fetch";',
      'import { appRouter } from "~/server/api/root";',
      "const handler = (request: Request) =>",
      '  fetchRequestHandler({ endpoint: "/api/trpc", req: request, router: appRouter });',
      "export { handler as GET, handler as POST };",
      "",
    ].join("\n"),
    "app/api/upload/route.ts": "// methods are known from the indexer only\n",
  }, [entry("app/api/upload/route.ts", ["PUT", "PATCH"])]);
  const routes = await frontendRoutes(root, files);
  const trpc = routes.find(route => route.route === "/api/trpc/[trpc]");
  assert.deepEqual(trpc?.methods, ["GET", "POST"]);
  assert.equal(trpc?.line, 5);
  assert.deepEqual(routes.find(route => route.route === "/api/upload")?.methods, ["PUT", "PATCH"]);
});

test("Next.js Pages Router excludes reserved files and marks API routes", async t => {
  const { root, files } = await fixture(t, {
    "web/package.json": JSON.stringify({ devDependencies: { next: "14.2.0" } }),
    "web/pages/index.tsx": page,
    "web/pages/about.tsx": page,
    "web/pages/blog/[slug].tsx": page,
    "web/pages/api/hello.ts": page,
    "web/pages/_app.tsx": page,
    "web/pages/_document.tsx": page,
    "web/pages/about.test.tsx": page,
    "web/pages/__tests__/helper.ts": page,
    "web/components/pages/notes.tsx": page,
  });
  const routes = await frontendRoutes(root, files);
  assert.deepEqual(summary(routes), [
    "Next.js page / web/pages/index.tsx",
    "Next.js page /about web/pages/about.tsx",
    "Next.js api /api/hello web/pages/api/hello.ts",
    "Next.js page /blog/[slug] web/pages/blog/[slug].tsx",
  ]);
  assert.equal(routes.find(route => route.route === "/")?.line, 1);
});

test("monorepos split routes by the nearest project that declares each framework", async t => {
  const { root, files } = await fixture(t, {
    "package.json": JSON.stringify({ private: true, workspaces: ["apps/*"], dependencies: { next: "15.1.0" } }),
    "apps/web/package.json": JSON.stringify({ name: "web" }),
    "apps/web/pages/index.tsx": page,
    "apps/web/components/pages/notes.tsx": page,
    "apps/site/package.json": JSON.stringify({ name: "site", devDependencies: { "@sveltejs/kit": "2.5.0" } }),
    "apps/site/src/routes/+page.svelte": "<h1>home</h1>\n",
    "apps/docs/package.json": JSON.stringify({ name: "docs", dependencies: { nuxt: "3.13.0" } }),
    "apps/docs/app/pages/index.vue": "<template><div>docs</div></template>\n",
  });
  assert.deepEqual(summary(await frontendRoutes(root, files)), [
    "Next.js page / apps/web/pages/index.tsx",
    "Nuxt page / apps/docs/app/pages/index.vue",
    "SvelteKit page / apps/site/src/routes/+page.svelte",
  ]);
});

test("Nuxt maps pages, Nuxt 2 dynamic segments, and server routes", async t => {
  const { root, files } = await fixture(t, {
    "package.json": JSON.stringify({ dependencies: { nuxt: "3.13.0" } }),
    "pages/index.vue": "<template><div>home</div></template>\n",
    "pages/about.vue": "<template><div>about</div></template>\n",
    "pages/users/[id].vue": "<template><div>user</div></template>\n",
    "pages/users/_legacy.vue": "<template><div>legacy</div></template>\n",
    "pages/users/index.test.ts": "export const value = 1;\n",
    "app/pages/settings.vue": "<template><div>settings</div></template>\n",
    "server/api/health.ts": "export default defineEventHandler(() => ({ ok: true }));\n",
    "server/api/users/[id].get.ts": "export default defineEventHandler(() => ({ id: 1 }));\n",
    "server/routes/status.ts": "export default defineEventHandler(() => 'ok');\n",
  });
  const routes = await frontendRoutes(root, files);
  assert.deepEqual(summary(routes), [
    "Nuxt page / pages/index.vue",
    "Nuxt page /about pages/about.vue",
    "Nuxt api /api/health server/api/health.ts",
    "Nuxt api /api/users/[id] server/api/users/[id].get.ts",
    "Nuxt page /settings app/pages/settings.vue",
    "Nuxt api /status server/routes/status.ts",
    "Nuxt page /users/[id] pages/users/[id].vue",
    "Nuxt page /users/[legacy] pages/users/_legacy.vue",
  ]);
  assert.deepEqual(routes.find(route => route.route === "/api/users/[id]")?.methods, ["GET"]);
});

test("SvelteKit maps +page and +server files and ignores layouts and errors", async t => {
  const { root, files } = await fixture(t, {
    "package.json": JSON.stringify({ devDependencies: { "@sveltejs/kit": "2.5.0" } }),
    "src/routes/+page.svelte": "<h1>home</h1>\n",
    "src/routes/+page.ts": "export const load = () => ({});\n",
    "src/routes/orders/+page.ts": "export const load = () => ({});\n",
    "src/routes/settings/+page.server.ts": "export const load = () => ({});\n",
    "src/routes/+layout.svelte": "<slot />\n",
    "src/routes/+error.svelte": "<p>error</p>\n",
    "src/routes/(app)/dashboard/+page.svelte": "<h1>dash</h1>\n",
    "src/routes/blog/[slug]/+page.svelte": "<h1>post</h1>\n",
    "src/routes/docs/[[...path]]/+page.svelte": "<h1>docs</h1>\n",
    "src/routes/api/items/+server.ts": [
      "export const GET = async () => new Response(null);",
      "",
      "export async function POST() {",
      "  return new Response(null);",
      "}",
      "",
      "export { GET as HEAD };",
      "",
    ].join("\n"),
  });
  const routes = await frontendRoutes(root, files);
  assert.deepEqual(summary(routes), [
    "SvelteKit page / src/routes/+page.svelte",
    "SvelteKit api /api/items src/routes/api/items/+server.ts",
    "SvelteKit page /blog/[slug] src/routes/blog/[slug]/+page.svelte",
    "SvelteKit page /dashboard src/routes/(app)/dashboard/+page.svelte",
    "SvelteKit page /docs/[[...path]] src/routes/docs/[[...path]]/+page.svelte",
  ]);
  const api = routes.find(route => route.kind === "api");
  assert.deepEqual(api?.methods, ["GET", "POST", "HEAD"]);
  assert.equal(api?.line, 1);
});

test("route directories without framework evidence produce no routes", async t => {
  const bare = await fixture(t, {
    "pages/index.tsx": page,
    "app/dashboard/page.tsx": page,
  });
  assert.deepEqual(await frontendRoutes(bare.root, bare.files), []);
  const unrelated = await fixture(t, {
    "package.json": JSON.stringify({ name: "service", dependencies: { express: "4.19.2" } }),
    "pages/index.tsx": page,
  });
  assert.deepEqual(await frontendRoutes(unrelated.root, unrelated.files), []);
});

test("a framework config file is evidence when the manifest has no dependency", async t => {
  const { root, files } = await fixture(t, {
    "package.json": JSON.stringify({ name: "site" }),
    "nuxt.config.ts": "export default defineNuxtConfig({});\n",
    "pages/index.vue": "<template><div>home</div></template>\n",
  });
  assert.deepEqual(summary(await frontendRoutes(root, files)), ["Nuxt page / pages/index.vue"]);
});

test("frontendScripts keeps script bodies and line numbers of a component", () => {
  const source = [
    "<template>",
    "  <p>visible text</p>",
    "</template>",
    "",
    '<script setup lang="ts" generic="T extends Record<string, number>">',
    "const answer: number = 42;",
    "</script>",
    "",
  ].join("\n");
  const scripts = frontendScripts(source);
  assert.equal(scripts.split("\n").length, source.split("\n").length);
  assert.equal(scripts.split("\n").indexOf("const answer: number = 42;"), 5);
  assert.equal(scripts.includes("visible text"), false);
  assert.equal(scripts.includes("generic="), false);
});

test("frontendScripts joins module and instance scripts and skips commented markup", () => {
  const source = [
    "<!-- <script>ignored()</script> -->",
    "<script context=\"module\">",
    "  export const prerender = true;",
    "</script>",
    "",
    "<h1>Hello</h1>",
    "",
    "<script lang=\"ts\">",
    "  let count = 0;",
    "</script>",
    "",
  ].join("\n");
  const scripts = frontendScripts(source);
  assert.equal(scripts.includes("export const prerender = true;"), true);
  assert.equal(scripts.includes("let count = 0;"), true);
  assert.equal(scripts.includes("ignored()"), false);
  assert.equal(scripts.includes("Hello"), false);
  assert.equal(scripts.split("\n").length, source.split("\n").length);
});

test("frontendScripts passes scripts through and drops components without scripts", () => {
  const plain = "const html = '<div>hi</div>';\n";
  assert.equal(frontendScripts(plain), plain);
  const component = "<template>\n  <div>only template</div>\n</template>\n";
  assert.equal(frontendScripts(component), "");
  const unterminated = "<script>\nconst value = 1;\n";
  assert.equal(frontendScripts(unterminated).includes("const value = 1;"), true);
});

test("a svelte.config file alone does not imply SvelteKit", async t => {
  const plainSvelte = await fixture(t, {
    "package.json": JSON.stringify({ name: "site" }),
    "svelte.config.js": "export default { preprocess: vitePreprocess() };\n",
    "src/routes/+page.svelte": "<h1>home</h1>\n",
  });
  assert.deepEqual(await frontendRoutes(plainSvelte.root, plainSvelte.files), []);
  const kit = await fixture(t, {
    "package.json": JSON.stringify({ name: "kit-site" }),
    "svelte.config.js": 'import { vitePreprocess } from "@sveltejs/kit/vite";\n',
    "src/routes/+page.svelte": "<h1>home</h1>\n",
  });
  assert.deepEqual(summary(await frontendRoutes(kit.root, kit.files)), ["SvelteKit page / src/routes/+page.svelte"]);
});

test("symbolic links are skipped for route files, manifests, and configs", async t => {
  const route = await fixture(t, {
    "package.json": JSON.stringify({ dependencies: { next: "15.1.0" } }),
    "app/page.tsx": page,
  }, [entry("app/about/page.tsx")]);
  await mkdir(path.join(route.root, "app", "about"), { recursive: true });
  await symlink("../page.tsx", path.join(route.root, "app", "about", "page.tsx"));
  assert.deepEqual(summary(await frontendRoutes(route.root, route.files)), ["Next.js page / app/page.tsx"]);

  const manifest = await fixture(t, {
    "manifest.json": JSON.stringify({ dependencies: { next: "15.1.0" } }),
    "pages/index.tsx": page,
  });
  await symlink(path.join(manifest.root, "manifest.json"), path.join(manifest.root, "package.json"));
  assert.deepEqual(await frontendRoutes(manifest.root, manifest.files), []);

  const config = await fixture(t, {
    "package.json": JSON.stringify({ name: "site" }),
    "kit.config.js": 'import adapter from "@sveltejs/adapter-node";\n',
    "src/routes/+page.svelte": "<h1>home</h1>\n",
  });
  await symlink(path.join(config.root, "kit.config.js"), path.join(config.root, "svelte.config.js"));
  assert.deepEqual(await frontendRoutes(config.root, config.files), []);
});
