import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { findFrameworkRoutes } from "../src/framework-routes.ts";
import { goRoutes } from "../src/go-routes.ts";
import type { FileEntry } from "../src/types.ts";

function entry(file: string, overrides: Partial<FileEntry> = {}): FileEntry {
  const folder = path.posix.dirname(file);
  return {
    path: file,
    folder: folder === "." ? "." : folder,
    language: "Go",
    mtimeMs: 1,
    size: 1,
    imports: [],
    resolvedImports: [],
    exports: [],
    ...overrides,
  };
}

async function project(t: TestContext, sources: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-go-routes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(sources)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  return root;
}

const lines = (...values: string[]) => values.join("\n");
const summary = (routes: Awaited<ReturnType<typeof goRoutes>>) =>
  routes.map(route => [route.framework, route.route, route.file, route.line, route.methods?.join(","), route.kind]);

test("discovers RDTools-style ServeMux routes, including {$} and {tail...}", async t => {
  const root = await project(t, {
    "internal/api/analytics.go": lines(
      "package api",
      'import "net/http"',
      "",
      "func (s *Server) RegisterAnalyticsRoutes(mux *http.ServeMux) {",
      '    mux.HandleFunc("GET /api/v1/analytics/projects/{project_id}/overview", s.analyticsOverview)',
      '    mux.HandleFunc("POST /api/v1/analytics/projects/{project_id}/ai-insights", s.analyticsOverview)',
      "}",
    ),
    "internal/api/time_logs.go": lines(
      "package api",
      'import "net/http"',
      "",
      "func (s *Server) RegisterTimeLogRoutes(mux *http.ServeMux) {",
      '    mux.HandleFunc("POST /api/v1/time-logs/{$}", s.createTimeLog)',
      '    mux.HandleFunc("GET /api/v1/time-logs/{$}", s.listTimeLogs)',
      '    mux.HandleFunc("GET /api/v1/time-logs/summary", s.summarizeTimeLogs)',
      '    mux.HandleFunc("PUT /api/v1/time-logs/{log_id}", s.updateTimeLog)',
      '    mux.HandleFunc("DELETE /api/v1/time-logs/{log_id}", s.deleteTimeLog)',
      "}",
    ),
    "internal/api/schedule_apply.go": lines(
      "package api",
      'import "net/http"',
      "",
      "func (s *Server) RegisterScheduleRoutes(mux *http.ServeMux) {",
      '    mux.HandleFunc("POST /api/v1/ai/suggest-schedule", s.suggestSchedule)',
      "    // The read route is mounted as a subtree on purpose.",
      '    mux.HandleFunc("GET /api/v1/sprints/{sprintID}/{tail...}", s.getScheduleSuggestion)',
      '    mux.HandleFunc("POST /api/v1/sprints/{sprintID}/schedule-suggestions/{suggestionID}/apply", s.applyScheduleSuggestion)',
      '    mux.HandleFunc("POST /api/v1/sprints/{sprintID}/schedule-suggestions/{suggestionID}/feedback", s.submitScheduleAdoptionFeedback)',
      '    mux.HandleFunc("GET /api/v1/sprints/{sprintID}/schedule-suggestions/{suggestionID}/feedback", s.readScheduleAdoptionFeedback)',
      "}",
    ),
  });
  const files = [
    entry("internal/api/analytics.go"),
    entry("internal/api/time_logs.go"),
    entry("internal/api/schedule_apply.go"),
  ];
  const routes = await goRoutes(root, files);

  assert.deepEqual(summary(routes.filter(route => route.file.endsWith("analytics.go"))), [
    ["Go", "/api/v1/analytics/projects/{project_id}/overview", "internal/api/analytics.go", 5, "GET", "api"],
    ["Go", "/api/v1/analytics/projects/{project_id}/ai-insights", "internal/api/analytics.go", 6, "POST", "api"],
  ]);
  assert.deepEqual(summary(routes.filter(route => route.file.endsWith("time_logs.go"))), [
    ["Go", "/api/v1/time-logs/{$}", "internal/api/time_logs.go", 5, "POST", "api"],
    ["Go", "/api/v1/time-logs/{$}", "internal/api/time_logs.go", 6, "GET", "api"],
    ["Go", "/api/v1/time-logs/summary", "internal/api/time_logs.go", 7, "GET", "api"],
    ["Go", "/api/v1/time-logs/{log_id}", "internal/api/time_logs.go", 8, "PUT", "api"],
    ["Go", "/api/v1/time-logs/{log_id}", "internal/api/time_logs.go", 9, "DELETE", "api"],
  ]);
  const schedule = routes.filter(route => route.file.endsWith("schedule_apply.go"));
  assert.equal(schedule.length, 5);
  assert.deepEqual(schedule.map(route => route.route), [
    "/api/v1/ai/suggest-schedule",
    "/api/v1/sprints/{sprintID}/{tail...}",
    "/api/v1/sprints/{sprintID}/schedule-suggestions/{suggestionID}/apply",
    "/api/v1/sprints/{sprintID}/schedule-suggestions/{suggestionID}/feedback",
    "/api/v1/sprints/{sprintID}/schedule-suggestions/{suggestionID}/feedback",
  ]);

  // The indexed URL cases must resolve through the shared route matcher.
  assert.deepEqual(findFrameworkRoutes(routes, "/api/v1/analytics/projects/42/overview", "GET")
    .map(route => route.file), ["internal/api/analytics.go"]);
  assert.deepEqual(findFrameworkRoutes(routes, "/api/v1/time-logs/", "GET")
    .map(route => [route.file, route.methods?.join(",")]), [["internal/api/time_logs.go", "GET"]]);
  assert.deepEqual(findFrameworkRoutes(routes, "/api/v1/time-logs/", "POST")
    .map(route => [route.file, route.methods?.join(",")]), [["internal/api/time_logs.go", "POST"]]);
  assert.deepEqual(findFrameworkRoutes(routes, "/api/v1/time-logs", "POST"), []);
});

test("resolves local constants, concatenation, http method constants, and Handle calls", async t => {
  const root = await project(t, {
    "app/routes.go": lines(
      "package app",
      'import "net/http"',
      "",
      "type Server struct{}",
      "",
      "func (s *Server) Routes(mux *http.ServeMux) {",
      '    const base = "/api/v1/items"',
      '    mux.HandleFunc("GET "+base+"/{$}", s.list)',
      '    mux.Handle("POST "+base, s.create)',
      '    mux.HandleFunc(http.MethodDelete+" "+base+"/{id}", s.remove)',
      "}",
      "",
      "func (s *Server) list(w http.ResponseWriter, r *http.Request) {}",
      "func (s *Server) create(w http.ResponseWriter, r *http.Request) {}",
      "func (s *Server) remove(w http.ResponseWriter, r *http.Request) {}",
    ),
  });
  const routes = await goRoutes(root, [entry("app/routes.go")]);
  assert.deepEqual(summary(routes), [
    ["Go", "/api/v1/items/{$}", "app/routes.go", 8, "GET", "api"],
    ["Go", "/api/v1/items", "app/routes.go", 9, "POST", "api"],
    ["Go", "/api/v1/items/{id}", "app/routes.go", 10, "DELETE", "api"],
  ]);
});

test("preserves the root {$} anchor, supports new(http.ServeMux), and skips unresolved patterns", async t => {
  const root = await project(t, {
    "cmd/server/main.go": lines(
      "package main",
      'import "net/http"',
      "",
      "func handler(w http.ResponseWriter, r *http.Request) {}",
      "",
      "func main() {",
      "    mux := new(http.ServeMux)",
      '    mux.HandleFunc("GET /{$}", handler)',
      '    mux.HandleFunc("GET /api/v1/team/{$}", handler)',
      "    suffix := dynamicSuffix()",
      '    mux.HandleFunc("GET /api/"+suffix, handler)',
      '    http.HandleFunc("GET /default", handler)',
      "}",
    ),
  });
  const routes = await goRoutes(root, [entry("cmd/server/main.go")]);
  assert.deepEqual(summary(routes), [
    ["Go", "/{$}", "cmd/server/main.go", 8, "GET", "api"],
    ["Go", "/api/v1/team/{$}", "cmd/server/main.go", 9, "GET", "api"],
    ["Go", "/default", "cmd/server/main.go", 12, "GET", "api"],
  ]);
});

test("resolves grouped Go declarations through the final entry and nested expressions", async t => {
  const root = await project(t, {
    "app/routes.go": lines(
      "package app",
      'import "net/http"',
      'const ( prefix = `/api`; separator = "/"; leaf = ("items") )',
      'var ( pattern = http.MethodGet + " " + (prefix + separator + leaf) )',
      'func routes(mux *http.ServeMux) {',
      '    mux.HandleFunc(pattern, handler)',
      '    mux.HandleFunc("GET " + prefix + /* exact pattern */ "/other", handler)',
      '}',
    ),
  });
  assert.deepEqual(summary(await goRoutes(root, [entry("app/routes.go")])), [
    ["Go", "/api/items", "app/routes.go", 6, "GET", "api"],
    ["Go", "/api/other", "app/routes.go", 7, "GET", "api"],
  ]);
});

test("ignores untyped routers, comments, string contents, and test files", async t => {
  const root = await project(t, {
    "app/routes.go": lines(
      "package app",
      "",
      "type customRouter struct{}",
      "func (customRouter) HandleFunc(pattern string, handler func()) {}",
      "",
      "func routes(router customRouter) {",
      '    router.HandleFunc("GET /not-a-mux", nil)',
      "    // mux.HandleFunc(\"GET /commented\", nil)",
      '    text := "mux.HandleFunc(\\"GET /inside-string\\", nil)"',
      "    _ = text",
      "}",
    ),
    "app/routes_test.go": lines(
      "package app",
      'import "net/http"',
      "func testRoutes(mux *http.ServeMux) {",
      '    mux.HandleFunc("GET /test-only", nil)',
      "}",
    ),
  });
  const routes = await goRoutes(root, [entry("app/routes.go"), entry("app/routes_test.go")]);
  assert.deepEqual(routes, []);
});

test("does not follow symlinked files or directories and ignores unsafe entry paths", async t => {
  const root = await project(t, {
    "real/main.go": lines(
      "package main",
      'import "net/http"',
      "func routes(mux *http.ServeMux) {",
      '    mux.HandleFunc("GET /real", nil)',
      "}",
    ),
    "outside/secret.go": lines(
      "package secret",
      'import "net/http"',
      "func routes(mux *http.ServeMux) {",
      '    mux.HandleFunc("GET /secret", nil)',
      "}",
    ),
  });
  await symlink(path.join(root, "real/main.go"), path.join(root, "app-link.go"));
  await mkdir(path.join(root, "linked"), { recursive: true });
  await symlink(path.join(root, "outside"), path.join(root, "linked/outside"));

  const routes = await goRoutes(root, [
    entry("app-link.go"),
    entry("linked/outside/secret.go"),
    entry("real/main.go"),
    entry(path.join(root, "real/main.go")),
    entry("../outside/secret.go"),
  ]);
  assert.deepEqual(routes.map(route => route.route), ["/real"]);
});
