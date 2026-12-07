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
