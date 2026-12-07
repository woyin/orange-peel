import assert from "node:assert/strict";
import test from "node:test";
import { findFrameworkRoutes } from "../src/framework-routes.ts";
import type { FrameworkRoute } from "../src/types.ts";

const routes: FrameworkRoute[] = [
  { framework: "Go net/http", route: "/api/time-logs/{$}", file: "time_logs.go", kind: "api", methods: ["POST"] },
  { framework: "Go net/http", route: "/api/sprints/{id}/{tail...}", file: "sprints.go", kind: "api" },
  { framework: "Next.js", route: "/posts/[id]", file: "app/posts/[id]/page.tsx", kind: "page" },
  { framework: "Next.js", route: "/posts/recent", file: "app/posts/recent/page.tsx", kind: "page" },
  { framework: "FastAPI", route: "/posts/{id}", file: "posts.py", line: 7, methods: ["POST"], kind: "api" },
  { framework: "Nuxt", route: "/teams/team-[name]", file: "pages/teams/team-[name].vue", kind: "page" },
  { framework: "SvelteKit", route: "/search/[...filters]", file: "src/routes/search/[...filters]/+page.svelte", kind: "page" },
  { framework: "Django", route: "/objects/<int:id>", file: "objects.py", kind: "api" },
  { framework: "Django", route: "/files/<path:resource>", file: "urls.py", kind: "api" },
  { framework: "Next.js", route: "/docs/[[...slug]]", file: "app/docs/[[...slug]]/page.tsx", kind: "page" },
];

test("route matching orders exact paths first, filters methods and handles catch-alls", () => {
  assert.deepEqual(findFrameworkRoutes(routes, "/posts/recent/?q=1", "get").map(route => route.route), ["/posts/recent", "/posts/[id]"]);
  assert.deepEqual(findFrameworkRoutes(routes, "/posts/42", "POST").map(route => route.file), ["posts.py"]);
  assert.deepEqual(findFrameworkRoutes(routes, "/files/a/b").map(route => route.file), ["urls.py"]);
  assert.deepEqual(findFrameworkRoutes(routes, "/files"), []);
  assert.deepEqual(findFrameworkRoutes(routes, "/objects/42").map(route => route.file), ["objects.py"]);
  assert.deepEqual(findFrameworkRoutes(routes, "/objects/abc"), []);
  assert.deepEqual(findFrameworkRoutes(routes, "/teams/team-core").map(route => route.route), ["/teams/team-[name]"]);
  assert.deepEqual(findFrameworkRoutes(routes, "/search").map(route => route.route), ["/search/[...filters]"]);
  assert.deepEqual(findFrameworkRoutes(routes, "/docs").map(route => route.route), ["/docs/[[...slug]]"]);
  assert.deepEqual(findFrameworkRoutes(routes, "/api/time-logs/?q=1", "POST").map(item => item.file), ["time_logs.go"]);
  assert.deepEqual(findFrameworkRoutes(routes, "/api/time-logs", "POST"), []);
  assert.deepEqual(findFrameworkRoutes(routes, "/api/time-logs/extra", "POST"), []);
  assert.deepEqual(findFrameworkRoutes(routes, "/api/sprints/42/a/b").map(item => item.file), ["sprints.go"]);
  assert.throws(() => findFrameworkRoutes(routes, "https://example.com/docs"), /project URL path/);
});
