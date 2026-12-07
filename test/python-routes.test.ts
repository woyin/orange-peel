import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pythonRoutes } from "../src/python-routes.ts";
import type { FileEntry } from "../src/types.ts";

function entry(file: string, overrides: Partial<FileEntry> = {}): FileEntry {
  const folder = path.posix.dirname(file);
  return {
    path: file,
    folder: folder === "." ? "." : folder,
    language: "Python",
    mtimeMs: 1,
    size: 1,
    imports: [],
    resolvedImports: [],
    exports: [],
    ...overrides,
  };
}

async function project(t: TestContext, sources: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-routes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(sources)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  return root;
}

const lines = (...values: string[]) => values.join("\n");

test("discovers FastAPI app decorators with static methods", async t => {
  const root = await project(t, {
    "app/main.py": lines(
      "from fastapi import FastAPI",
      "",
      "app = FastAPI()",
      "",
      '@app.get("/")',
      "def index():",
      "    return {}",
      "",
      '@app.post("/items/", status_code=201)',
      "def create():",
      "    return {}",
      "",
      '@app.delete("/items/{item_id}")',
      "def remove(item_id: int):",
      "    return {}",
    ),
  });
  const routes = await pythonRoutes(root, [entry("app/main.py", { imports: ["fastapi"] })]);
  assert.deepEqual(routes.map(route => [route.framework, route.route, route.methods?.join(","), route.kind, route.line]), [
    ["FastAPI", "/", "GET", "api", 5],
    ["FastAPI", "/items/", "POST", "api", 9],
    ["FastAPI", "/items/{item_id}", "DELETE", "api", 13],
  ]);
});

test("applies APIRouter prefixes and include_router mounts across files", async t => {
  const root = await project(t, {
    "app/main.py": lines(
      "from fastapi import FastAPI",
      "from app.routers import users",
      "",
      "app = FastAPI()",
      'app.include_router(users.router, prefix="/v1")',
      'app.include_router(users.router, prefix="/v2")',
    ),
    "app/routers/users.py": lines(
      "from fastapi import APIRouter",
      "",
      'router = APIRouter(prefix="/users")',
      "",
      '@router.get("/{user_id}")',
      "def read_user(user_id: int):",
      "    return {}",
    ),
  });
  const routes = await pythonRoutes(root, [
    entry("app/main.py", { imports: ["fastapi", "app.routers"], resolvedImports: ["app/routers/users.py"] }),
    entry("app/routers/users.py", { imports: ["fastapi", "app.routers"] }),
  ]);
  assert.deepEqual(routes.map(route => [route.route, route.methods?.join(","), route.kind, route.file]), [
    ["/v1/users/{user_id}", "GET", "api", "app/routers/users.py"],
    ["/v2/users/{user_id}", "GET", "api", "app/routers/users.py"],
  ]);
});

test("follows nested include_router mounts and api_route methods", async t => {
  const root = await project(t, {
    "app/main.py": lines(
      "from fastapi import FastAPI",
      "from app.api import api",
      "",
      "app = FastAPI()",
      'app.include_router(api.router, prefix="/api")',
    ),
    "app/api/__init__.py": lines(
      "from fastapi import APIRouter",
      "from app.api import users",
      "",
      "router = APIRouter()",
      'router.include_router(users.router, prefix="/users")',
    ),
    "app/api/users.py": lines(
      "from fastapi import APIRouter",
      "",
      'router = APIRouter(prefix="/v1/")',
      "",
      '@router.get("/list")',
      '@router.api_route("/list", methods=["GET", "POST"])',
      "def list_users():",
      "    return []",
    ),
  });
  const routes = await pythonRoutes(root, [
    entry("app/main.py", { imports: ["fastapi", "app.api"], resolvedImports: ["app/api/__init__.py"] }),
    entry("app/api/__init__.py", { imports: ["fastapi"], resolvedImports: ["app/api/users.py"] }),
    entry("app/api/users.py", { imports: ["fastapi"] }),
  ]);
  assert.deepEqual(routes.map(route => [route.route, route.methods?.join(",")]), [
    ["/api/users/v1/list", "GET"],
    ["/api/users/v1/list", "GET,POST"],
  ]);
});

test("discovers Django path patterns and include chains", async t => {
  const root = await project(t, {
    "config/urls.py": lines(
      "from django.contrib import admin",
      "from django.urls import include, path",
      "",
      "urlpatterns = [",
      '    path("admin/", admin.site.urls),',
      '    path("blog/", include("blog.urls")),',
      "]",
    ),
    "blog/urls.py": lines(
      "from django.urls import path",
      "from blog import views",
      "",
      "urlpatterns = [",
      '    path("", views.index, name="index"),',
      '    path("<int:post_id>/", views.detail, name="detail"),',
      "]",
    ),
  });
  const routes = await pythonRoutes(root, [
    entry("config/urls.py", { imports: ["django.urls", "django.contrib"], resolvedImports: ["blog/urls.py"] }),
    entry("blog/urls.py", { imports: ["django.urls", "blog"] }),
  ]);
  assert.deepEqual(routes.map(route => [route.framework, route.route, route.kind, route.file, route.line]), [
    ["Django", "/blog/", "page", "blog/urls.py", 5],
    ["Django", "/blog/<int:post_id>/", "page", "blog/urls.py", 6],
  ]);
});

test("marks Django rest_framework and api-package views as api routes", async t => {
  const root = await project(t, {
    "api/urls.py": lines(
      "from django.urls import path",
      "from rest_framework import viewsets",
      "from api.views import UserViewSet",
      "",
      "urlpatterns = [",
      '    path("users/", UserViewSet.as_view({"get": "list", "post": "create"})),',
      '    path("plain/", SomeView.as_view()),',
      "]",
    ),
    "web/urls.py": lines(
      "from django.urls import path",
      "from api.views import status",
      "",
      "urlpatterns = [",
      '    path("status/", status),',
      "]",
    ),
  });
  const routes = await pythonRoutes(root, [
    entry("api/urls.py", { imports: ["django.urls", "rest_framework"] }),
    entry("web/urls.py", { imports: ["django.urls", "api.views"] }),
  ]);
  assert.deepEqual(routes.map(route => [route.route, route.kind]), [
    ["/users/", "api"],
    ["/plain/", "api"],
    ["/status/", "api"],
  ]);
});

test("ignores comments, docstrings, unknown routers and dynamic prefixes", async t => {
  const root = await project(t, {
    "app/main.py": lines(
      "from fastapi import FastAPI",
      "",
      "app = FastAPI()",
      "",
      '"""The docs mention:',
      '@app.get("/ghost")',
      '"""',
      "",
      'note = "@app.get(\\"/string\\")"',
      "",
      '# @app.get("/commented")',
      "",
      '@app.get("/real")',
      "def real():",
      "    return {}",
    ),
    "app/dynamic.py": lines(
      "from fastapi import APIRouter",
      "from app import settings",
      "",
      "router = APIRouter(prefix=settings.PREFIX)",
      "",
      '@router.get("/items")',
      "def items():",
      "    return []",
      "",
      '@cache.get("/unknown-router")',
      "def other():",
      "    return []",
      "",
      "@app.get(provided_path)",
      "def provided():",
      "    return []",
    ),
    "app/django_free.py": lines(
      "from django.urls import path",
      "from app import views",
      "",
      'path("ghost/", views.index)',
    ),
  });
  const routes = await pythonRoutes(root, [
    entry("app/main.py", { imports: ["fastapi"] }),
    entry("app/dynamic.py", { imports: ["fastapi", "app.settings"] }),
    entry("app/django_free.py", { imports: ["django.urls"] }),
  ]);
  assert.deepEqual(routes.map(route => [route.file, route.route].join(":")), ["app/main.py:/real"]);
});

test("skips unreadable files and non-Python entries", async t => {
  const root = await project(t, { "app/main.py": 'from fastapi import FastAPI\n\napp = FastAPI()\n\n@app.get("/ok")\ndef ok():\n    return {}\n' });
  const routes = await pythonRoutes(root, [
    entry("app/missing.py"),
    entry("app/main.py", { imports: ["fastapi"] }),
    entry("notes.txt", { language: "Text" }),
  ]);
  assert.deepEqual(routes.map(route => route.route), ["/ok"]);
});

test("handles the FastAPI full-stack template shape with settings prefixes", async t => {
  const root = await project(t, {
    "app/main.py": lines(
      "from fastapi import FastAPI",
      "from app.api.main import api_router",
      "from app.core.config import settings",
      "",
      "app = FastAPI(title=settings.PROJECT_NAME)",
      "app.include_router(api_router, prefix=settings.API_V1_STR)",
    ),
    "app/core/config.py": lines(
      "from pydantic_settings import BaseSettings",
      "",
      "class Settings(BaseSettings):",
      '    API_V1_STR: str = "/api/v1"',
      "",
      "settings = Settings()",
    ),
    "app/api/main.py": lines(
      "from fastapi import APIRouter",
      "from app.api.routes import items, users",
      "",
      "api_router = APIRouter()",
      'api_router.include_router(users.router, prefix="/users", tags=["users"])',
      'api_router.include_router(items.router, prefix="/items", tags=["items"])',
    ),
    "app/api/routes/users.py": lines(
      "from fastapi import APIRouter",
      "",
      "router = APIRouter()",
      "",
      '@router.get("/me")',
      "def read_me():",
      "    return {}",
    ),
    "app/api/routes/items.py": lines(
      "from fastapi import APIRouter",
      "",
      "router = APIRouter()",
      "",
      '@router.get("/")',
      "def read_items():",
      "    return []",
    ),
  });
  const routes = await pythonRoutes(root, [
    entry("app/main.py", {
      imports: ["fastapi", "app.api.main", "app.core.config"],
      resolvedImports: ["app/api/main.py", "app/core/config.py"],
    }),
    entry("app/core/config.py", { imports: ["pydantic_settings"] }),
    entry("app/api/main.py", {
      imports: ["fastapi", "app.api.routes"],
      resolvedImports: ["app/api/routes/__init__.py", "app/api/routes/items.py", "app/api/routes/users.py"],
    }),
    entry("app/api/routes/users.py", { imports: ["fastapi"] }),
    entry("app/api/routes/items.py", { imports: ["fastapi"] }),
  ]);
  assert.deepEqual(routes.map(route => [route.route, route.methods?.join(","), route.file]), [
    ["/api/v1/items/", "GET", "app/api/routes/items.py"],
    ["/api/v1/users/me", "GET", "app/api/routes/users.py"],
  ]);
});

test("reports FastAPI routers imported by name, as the full-stack template does", async t => {
  const root = await project(t, {
    "app/main.py": lines(
      "from fastapi import FastAPI",
      "from app.api.routes.users import router as users_router",
      "from app.core.config import settings",
      "",
      "app = FastAPI()",
      'app.include_router(users_router, prefix="/users")',
      "app.include_router(settings_router, prefix=settings.API_V1_STR)",
      "",
      '@users_router.get("/extra")',
      "def extra():",
      "    return {}",
    ),
    "app/api/routes/users.py": lines(
      "from fastapi import APIRouter",
      "",
      "router = APIRouter()",
      "",
      '@router.get("/me")',
      "def read_me():",
      "    return {}",
    ),
    "app/core/config.py": lines(
      "class Settings:",
      '    API_V1_STR: str = "/api/v1"  # versioned base path',
      "",
      "settings = Settings()",
      "settings_router = APIRouter()",
      "",
      '@settings_router.get("/health")',
      "def health():",
      "    return {}",
    ),
  });
  const routes = await pythonRoutes(root, [
    entry("app/main.py", {
      imports: ["fastapi", "app.api.routes.users", "app.core.config"],
      resolvedImports: ["app/api/routes/users.py", "app/core/config.py"],
    }),
    entry("app/api/routes/users.py", { imports: ["fastapi"] }),
    entry("app/core/config.py", { imports: ["fastapi"] }),
  ]);
  assert.deepEqual(routes.map(route => [route.route, route.file]), [
    ["/users/me", "app/api/routes/users.py"],
    ["/api/v1/health", "app/core/config.py"],
    ["/users/extra", "app/main.py"],
  ]);
});

test("reads many files in batches without dropping routes", async t => {
  const sources: Record<string, string> = {};
  const files: FileEntry[] = [];
  for (let index = 0; index < 30; index++) {
    const file = `app/routes/r${index}.py`;
    sources[file] = lines(
      "from fastapi import FastAPI",
      "",
      "app = FastAPI()",
      "",
      `@app.get("/r${index}")`,
      "def handler():",
      "    return {}",
    );
    files.push(entry(file, { imports: ["fastapi"] }));
  }
  const root = await project(t, sources);
  const routes = await pythonRoutes(root, files);
  assert.equal(routes.length, 30);
  assert.deepEqual(routes.map(route => route.route).sort(), Array.from({ length: 30 }, (_, index) => `/r${index}`).sort());
});

test("does not follow symlinked files or directories", async t => {
  const root = await project(t, {
    "real/main.py": lines(
      "from fastapi import FastAPI",
      "",
      "app = FastAPI()",
      "",
      '@app.get("/real")',
      "def real():",
      "    return {}",
    ),
    "outside/secret.py": lines(
      "from fastapi import FastAPI",
      "",
      "app = FastAPI()",
      "",
      '@app.get("/secret")',
      "def secret():",
      "    return {}",
    ),
  });
  await symlink(path.join(root, "real/main.py"), path.join(root, "app-link.py"));
  await mkdir(path.join(root, "linked"), { recursive: true });
  await symlink(path.join(root, "outside"), path.join(root, "linked/outside"));

  const routes = await pythonRoutes(root, [
    entry("app-link.py", { imports: ["fastapi"] }),
    entry("linked/outside/secret.py", { imports: ["fastapi"] }),
    entry("real/main.py", { imports: ["fastapi"] }),
  ]);
  assert.deepEqual(routes.map(route => route.route), ["/real"]);
});

test("ignores absolute and parent-relative entry paths", async t => {
  const root = await project(t, {
    "app/main.py": lines(
      "from fastapi import FastAPI",
      "",
      "app = FastAPI()",
      "",
      '@app.get("/ok")',
      "def ok():",
      "    return {}",
    ),
  });
  const routes = await pythonRoutes(root, [
    entry(path.join(root, "app/main.py")),
    entry("../app/main.py"),
    entry("app/main.py", { imports: ["fastapi"] }),
  ]);
  assert.deepEqual(routes.map(route => route.route), ["/ok"]);
});

test("reports non-ENOENT read failures instead of hiding them", async t => {
  const root = await project(t, { "app/main.py": 'from fastapi import FastAPI\n' });
  await assert.rejects(pythonRoutes(root, [entry("app/main.py\u0000.py")]));
});

test("normalizes prefixes and paths without changing declared trailing slashes", async t => {
  const root = await project(t, {
    "app/main.py": lines(
      "from fastapi import FastAPI, APIRouter",
      "",
      "app = FastAPI()",
      'router = APIRouter(prefix="/api/")',
      "",
      '@app.get("")',
      "def root():",
      "    return {}",
      "",
      '@router.get("/items/")',
      "def items():",
      "    return []",
      "",
      "@router.get(\"/items/{item_id}\")",
      "def item(item_id: int):",
      "    return {}",
    ),
  });
  const routes = await pythonRoutes(root, [entry("app/main.py", { imports: ["fastapi"] })]);
  assert.deepEqual(routes.map(route => route.route), ["/", "/api/items/", "/api/items/{item_id}"]);
});
