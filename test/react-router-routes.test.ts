import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { reactRouterRoutes } from "../src/react-router-routes.ts";
import type { FileEntry } from "../src/types.ts";

function entry(file: string): FileEntry {
  return {
    path: file,
    folder: path.posix.dirname(file),
    language: "TypeScript",
    mtimeMs: 0,
    size: 0,
    imports: [],
    resolvedImports: [],
    exports: [],
  };
}

async function fixture(t: TestContext, sources: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-react-router-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [relative, source] of Object.entries(sources)) {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, source);
  }
  return { root, files: Object.keys(sources).map(entry) };
}

const summary = (routes: Awaited<ReturnType<typeof reactRouterRoutes>>) =>
  routes.map(route => [route.framework, route.kind, route.route, route.file].join(" "));

const page = "export default function Page() {\n  return null;\n}\n";

test("React Router v7 config helpers produce index, nested, layout, prefix, and lazy routes", async t => {
  const { root, files } = await fixture(t, {
    "app/routes.ts": [
      'import { type RouteConfig, index, layout, route, prefix } from "@react-router/dev/routes";',
      "",
      "export default [",
      '  index("routes/home.tsx"),',
      '  layout("routes/layout.tsx", [',
      '    route("dashboard", "routes/dashboard.tsx", [',
      '      index("routes/dashboard-home.tsx"),',
      '      route("settings", "routes/settings.tsx"),',
      "    ]),",
      "  ]),",
      '  prefix("admin", [',
      '    route("users/:id", "routes/admin-user.tsx"),',
      "  ]),",
      "  {",
      '    path: "lazy",',
      '    lazy: () => import("./routes/lazy"),',
      "  },",
      "  {",
      "    index: true,",
      '    lazy: async () => import("./routes/lazy-index.tsx"),',
      "  },",
      "] satisfies RouteConfig;",
      "",
    ].join("\n"),
    "app/routes/home.tsx": page,
    "app/routes/layout.tsx": page,
    "app/routes/dashboard.tsx": page,
    "app/routes/dashboard-home.tsx": page,
    "app/routes/settings.tsx": page,
    "app/routes/admin-user.tsx": page,
    "app/routes/lazy.tsx": page,
    "app/routes/lazy-index.tsx": page,
  });
  const routes = await reactRouterRoutes(root, files);
  assert.deepEqual(summary(routes), [
    "React Router page / app/routes/home.tsx",
    "React Router page / app/routes/lazy-index.tsx",
    "React Router page /admin/users/:id app/routes/admin-user.tsx",
    "React Router page /dashboard app/routes/dashboard-home.tsx",
    "React Router page /dashboard app/routes/dashboard.tsx",
    "React Router page /dashboard/settings app/routes/settings.tsx",
    "React Router page /lazy app/routes/lazy.tsx",
  ]);
  assert.equal(routes.find(route => route.file === "app/routes/home.tsx")?.line, 4);
  assert.equal(routes.find(route => route.file === "app/routes/lazy-index.tsx")?.line, 18);
});

test("React Router accepts aliased, namespace, variable, spread, and named-default exports", async t => {
  const { root, files } = await fixture(t, {
    "app/routes.ts": [
      'import * as rr from "@react-router/dev/routes";',
      'import { route as r } from "@react-router/dev/routes";',
      "",
      'const about = r("about", "routes/about.tsx");',
      "const docs = [",
      '  rr.index("routes/docs-home.tsx"),',
      '  rr.route(":slug", "routes/docs-page.tsx"),',
      "];",
      'const extra = [rr.route("contact", "routes/contact.tsx")];',
      'const routes = [rr.index("routes/home.tsx"), about, rr.route("docs", "routes/docs.tsx", docs), ...extra];',
      "",
      "export { routes as default };",
      "",
    ].join("\n"),
    "app/routes/home.tsx": page,
    "app/routes/about.tsx": page,
    "app/routes/docs.tsx": page,
    "app/routes/docs-home.tsx": page,
    "app/routes/docs-page.tsx": page,
    "app/routes/contact.tsx": page,
  });
  assert.deepEqual(summary(await reactRouterRoutes(root, files)), [
    "React Router page / app/routes/home.tsx",
    "React Router page /about app/routes/about.tsx",
    "React Router page /contact app/routes/contact.tsx",
    "React Router page /docs app/routes/docs-home.tsx",
    "React Router page /docs app/routes/docs.tsx",
    "React Router page /docs/:slug app/routes/docs-page.tsx",
  ]);
});

test("React Router rejects path traversal in route files but keeps safe declarations", async t => {
  const { root, files } = await fixture(t, {
    "app/routes.ts": [
      'import { index, route } from "@react-router/dev/routes";',
      "",
      "const routes = [",
      '  index("routes/home.tsx"),',
      '  route("escape", "../../outside.tsx"),',
      '  route("absolute", "/tmp/absolute.tsx"),',
      "] satisfies RouteConfig;",
      "",
      "export default routes;",
      "",
    ].join("\n"),
    "app/routes/home.tsx": page,
  });
  assert.deepEqual(summary(await reactRouterRoutes(root, files)), [
    "React Router page / app/routes/home.tsx",
  ]);
});

test("React Router ignores symlinked configs, data-mode route modules, and weak evidence", async t => {
  const { root, files } = await fixture(t, {
    "app/routes.ts": 'import { index } from "@react-router/dev/routes";\nexport default [index("routes/home.tsx")];\n',
    "app/routes/home.tsx": page,
    "src/routes/config.ts": [
      'import type { unstable_RSCRouteConfig as RSCRouteConfig } from "react-router";',
      "export function routes() {",
      '  return [{ id: "home", index: true, lazy: () => import("./home/route") }] satisfies RSCRouteConfig;',
      "}",
      "",
    ].join("\n"),
    "src/routes/home/route.tsx": page,
  });
  const outside = await mkdtemp(path.join(tmpdir(), "orange-peel-react-router-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "routes.ts"),
    'import { index } from "@react-router/dev/routes";\nexport default [index("outside.tsx")];\n');
  await rm(path.join(root, "app/routes.ts"));
  await symlink(path.join(outside, "routes.ts"), path.join(root, "app/routes.ts"));
  assert.deepEqual(await reactRouterRoutes(root, files), []);
});

test("React Router evaluates static config exports and preserves route order and locations", async t => {
  const { root, files } = await fixture(t, {
    "app/routes.ts": [
      'import unused, { type RouteConfig, route as namedRoute } from "@react-router/dev/routes";',
      'const { index: home, relative } = require("@react-router/dev/routes");',
      'const rr = require("@react-router/dev/routes");',
      'const cycle = cycle;',
      'const base = { path: "original", file: "./pages/explicit?raw#fragment" };',
      'const nested = () => rr.route("child", "pages/child.tsx");',
      'export default function config() {',
      '  return [',
      '    relative("//docs//", [home("pages/home"), nested(), cycle]),',
      '    { ...base, path: "edited", lazy: () => import("./pages/ignored") },',
      '    { path: "ignored", index: 1, file: "pages/index.tsx", children: [namedRoute("sibling", "pages/sibling.tsx")] },',
      '    { path: "group", index: false, children: [{ path: "lazy", lazy: () => wrap(import("./pages/lazy")) }] },',
      '    { meta: "ignored" }, unused(),',
      '  ];',
      '}',
    ].join("\n"),
    "app/pages/home/index.tsx": page,
    "app/pages/explicit.tsx": page,
    "app/pages/explicit.ts": page,
  });
  assert.deepEqual(await reactRouterRoutes(root, files), [
    { framework: "React Router", kind: "page", route: "/", file: "app/pages/index.tsx", line: 11 },
    { framework: "React Router", kind: "page", route: "/docs", file: "app/pages/home/index.tsx", line: 9 },
    { framework: "React Router", kind: "page", route: "/docs/child", file: "app/pages/child.tsx", line: 6 },
    { framework: "React Router", kind: "page", route: "/edited", file: "app/pages/explicit.tsx", line: 10 },
    { framework: "React Router", kind: "page", route: "/group/lazy", file: "app/pages/lazy", line: 12 },
    { framework: "React Router", kind: "page", route: "/sibling", file: "app/pages/sibling.tsx", line: 11 },
  ]);
});

test("React Router retains truthiness and lazy file discovery for static route objects", async t => {
  const { root, files } = await fixture(t, {
    "app/routes.ts": [
      'import "@react-router/dev/routes";',
      'const wrapped = ({ path: "parent", children: [',
      '  { path: "ignored", index: "yes", file: "string.tsx" },',
      '  { path: "zero", index: 0, file: "zero.tsx" },',
      '  { path: "null", index: null, file: "null.tsx" },',
      '  { path: "unknown", index: runtime, file: "unknown.tsx" },',
      '  { path: "ignored", index: {}, file: "object.tsx" },',
      '  { path: "empty", index: "", file: "empty.tsx" },',
      '  { path: "array", lazy: () => [placeholder, import("array.tsx")] },',
      '  { path: "member", lazy: () => import("member.tsx").default },',
      '  { path: "object", lazy: () => ({ loader: import("payload.tsx") }) },',
      '  { path: "spread", lazy: () => [...import("spread.tsx")] },',
      '  { path: "dynamic", lazy: () => import(runtime) },',
      '  { path: "plain" },',
      '] });',
      'export default wrapped;',
    ].join("\n"),
  });
  assert.deepEqual(summary(await reactRouterRoutes(root, files)), [
    "React Router page /parent app/object.tsx",
    "React Router page /parent app/string.tsx",
    "React Router page /parent/array app/array.tsx",
    "React Router page /parent/empty app/empty.tsx",
    "React Router page /parent/member app/member.tsx",
    "React Router page /parent/null app/null.tsx",
    "React Router page /parent/object app/payload.tsx",
    "React Router page /parent/spread app/spread.tsx",
    "React Router page /parent/unknown app/unknown.tsx",
    "React Router page /parent/zero app/zero.tsx",
  ]);
});

test("React Router handles escaped and template strings in typed config declarations", async t => {
  const { root, files } = await fixture(t, {
    "app/typed.ts": [
      '#!/usr/bin/env node',
      'import * as rr from "@react-router/dev/routes";',
      '/* rr.route("commented", "page.tsx") */',
      'export const pages = [',
      '  rr?.route(`template`, "./pages/\\u0061\\x62"),',
      '  (rr.route("escape\\/child", "pages/other")) as Route,',
      '  rr.route("dynamic", `pages/${name}`),',
      '];',
      'export default pages;',
    ].join("\n"),
    "app/pages/ab.tsx": page,
    "app/pages/other/index.js": page,
  });
  files[0].imports.push("@react-router/dev/routes");
  assert.deepEqual(await reactRouterRoutes(root, files), [
    { framework: "React Router", kind: "page", route: "/escape/child", file: "app/pages/other/index.js", line: 6 },
    { framework: "React Router", kind: "page", route: "/template", file: "app/pages/ab.tsx", line: 5 },
  ]);
});

test("React Router resolves lazy imports wrapped in callbacks and skips unresolved object values", async t => {
  const { root, files } = await fixture(t, {
    "app/routes.ts": [
      'import "@react-router/dev/routes";',
      'export default [',
      '  { path: "callback", lazy: () => wrap(() => import("pages/callback")) },',
      '  { path: "object", lazy: () => wrap({ fallback: runtime, loader: () => import("pages/object") }) },',
      '  { lazy: () => import("pages/home") },',
      '];',
    ].join("\n"),
    "app/pages/callback.tsx": page,
    "app/pages/object.tsx": page,
    "app/pages/home.tsx": page,
  });
  assert.deepEqual(summary(await reactRouterRoutes(root, files)), [
    "React Router page / app/pages/home.tsx",
    "React Router page /callback app/pages/callback.tsx",
    "React Router page /object app/pages/object.tsx",
  ]);
});

test("React Router keeps file-only routes and children-only groups under their parent", async t => {
  const { root, files } = await fixture(t, {
    "app/routes.ts": [
      'import { route } from "@react-router/dev/routes";',
      'export default [route("docs", "pages/docs.tsx", [',
      '  { ...runtimeOptions, file: "pages/home.tsx" },',
      '  { children: [{ path: "guide", file: "pages/guide.tsx" }] },',
      '  { path: "ignored", index: true, file: "pages/index.tsx" },',
      '])];',
    ].join("\n"),
  });
  assert.deepEqual(await reactRouterRoutes(root, files), [
    { framework: "React Router", kind: "page", route: "/docs", file: "app/pages/docs.tsx", line: 2 },
    { framework: "React Router", kind: "page", route: "/docs", file: "app/pages/home.tsx", line: 3 },
    { framework: "React Router", kind: "page", route: "/docs", file: "app/pages/index.tsx", line: 5 },
    { framework: "React Router", kind: "page", route: "/docs/guide", file: "app/pages/guide.tsx", line: 4 },
  ]);
});

test("React Router leaves runtime flags unresolved and ignores non-framework helper calls", async t => {
  const { root, files } = await fixture(t, {
    "app/routes.ts": [
      'import * as rr from "@react-router/dev/routes";',
      'const local = { route: customRoute };',
      'export default [rr.route("docs", "pages/docs.tsx", [',
      '  local.route("extra", "pages/extra.tsx"),',
      '  { path: "call", index: isEnabled(), file: "pages/call.tsx" },',
      '  { path: "member", index: options.isIndex, file: "pages/member.tsx" },',
      '  { path: "dynamic", index: `${flag}`, file: "pages/dynamic.tsx" },',
      '  { path: "unsupported", index: rr.configure(), file: "pages/unsupported.tsx" },',
      '])];',
    ].join("\n"),
  });
  assert.deepEqual(summary(await reactRouterRoutes(root, files)), [
    "React Router page /docs app/pages/docs.tsx",
    "React Router page /docs/call app/pages/call.tsx",
    "React Router page /docs/dynamic app/pages/dynamic.tsx",
    "React Router page /docs/member app/pages/member.tsx",
    "React Router page /docs/unsupported app/pages/unsupported.tsx",
  ]);
});

test("React Router resolves supported extensions in a stable fallback order", async t => {
  const extensions = [".tsx", ".ts", ".jsx", ".js", ".mdx", ".mjs", ".cjs", ".mts", ".cts"];
  const expected = new Map<string, string>([
    ["exact", "pages/exact"],
    ["preferred", "pages/preferred.tsx"],
    ["dotted", "pages/dotted.md"],
  ]);
  const entries: [string, string][] = [
    ["app/pages/exact.tsx", page], ["app/pages/preferred.ts", page], ["app/pages/dotted.md.tsx", page],
  ];
  for (const [i, extension] of extensions.entries()) {
    expected.set(`file${i}`, `pages/file${i}${extension}`);
    if (i < 5) expected.set(`dir${i}`, `pages/dir${i}/index${extension}`);
  }
  const declarations = [...expected].map(([name, target]) => {
    if (name === "dotted") return 'route("dotted", "pages/dotted.md#anchor")';
    entries.push([`app/${target}`, page]);
    return `route("${name}", "pages/${name}")`;
  });
  const { root, files } = await fixture(t, {
    "app/routes.ts": 'import { route } from "@react-router/dev/routes";\nexport default [' +
      [...declarations, 'route("empty", "#anchor")', 'route("versioned", "pages/v1.2/about")'].join(", ") + "];",
    ...Object.fromEntries(entries),
    "app/pages/v1.2/about.tsx": page,
  });
  expected.set("versioned", "pages/v1.2/about.tsx");
  const routes = await reactRouterRoutes(root, files);
  assert.equal(routes.length, expected.size);
  assert.deepEqual(new Map(routes.map(({ route, file }) => [route.slice(1), file])),
    new Map([...expected].map(([route, file]) => [route, `app/${file}`])));
});

test("React Router skips absent configs and modules without a default route export", async t => {
  const { root, files } = await fixture(t, {
    "app/routes.ts": 'import { route } from "@react-router/dev/routes";\nexport const examples = [route("unused", "unused.tsx")];',
  });
  files.push(entry("removed/routes.ts"));
  assert.deepEqual(await reactRouterRoutes(root, files), []);
});

test("React Router ignores type-only helpers and resolves static import expressions", async t => {
  const { root, files } = await fixture(t, {
    "app/routes.ts": [
      'import type { index as typeIndex } from "@react-router/dev/routes";',
      'import { index, route } from "@react-router/dev/routes";',
      'const file = "pages/about";',
      'export default [typeIndex("ignored.tsx"), index(), route("about", import(file)), route("ignored", import(runtime))];',
    ].join("\n"),
    "app/pages/about.ts": page,
  });
  assert.deepEqual(await reactRouterRoutes(root, files), [
    { framework: "React Router", kind: "page", route: "/about", file: "app/pages/about.ts", line: 4 },
  ]);
});
