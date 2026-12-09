import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { expressRoutes } from "../src/express-routes.ts";
import type { FileEntry } from "../src/types.ts";

function entry(file: string, overrides: Partial<FileEntry> = {}): FileEntry {
  const folder = path.posix.dirname(file);
  return {
    path: file,
    folder: folder === "." ? "." : folder,
    language: file.endsWith(".ts") ? "TypeScript" : "JavaScript",
    mtimeMs: 1,
    size: 1,
    imports: [],
    resolvedImports: [],
    exports: [],
    ...overrides,
  };
}

async function project(t: TestContext, sources: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-express-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(sources)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  return root;
}

const lines = (...values: string[]) => values.join("\n");
const byRoute = (routes: Awaited<ReturnType<typeof expressRoutes>>, route: string) =>
  routes.find(item => item.route === route);

test("discovers literal Express app routes and ignores comments and strings", async t => {
  const root = await project(t, {
    "index.js": lines(
      "'use strict'",
      "const express = require('express')",
      "const app = express()",
      "// app.get('/commented', function (req, res) {})",
      "const example = \"app.get('/in-string', function (req, res) {})\"",
      "app.get('/one', function (req, res) {})",
      "app.post('/two/:id', auth, function (req, res) {})",
      "app.all('/all', handler)",
      "app.route('/book')",
      "  .get(function (req, res) {})",
      "  .post(function (req, res) {})",
      "app.delete('/gone', remove)",
      "function remove(req, res) {}",
    ),
  });
  const routes = await expressRoutes(root, [entry("index.js")]);

  assert.deepEqual(routes.map(route => [route.route, route.methods?.join(",") ?? "*"]), [
    ["/one", "GET"],
    ["/two/:id", "POST"],
    ["/all", "*"],
    ["/book", "GET"],
    ["/book", "POST"],
    ["/gone", "DELETE"],
  ]);
  assert.equal(byRoute(routes, "/one")?.framework, "Express");
  assert.equal(byRoute(routes, "/one")?.kind, "api");
  assert.equal(byRoute(routes, "/one")?.line, 6);
  assert.equal(byRoute(routes, "/gone")?.file, "index.js");
  assert.equal(byRoute(routes, "/gone")?.line, 13);
  assert.equal(routes.some(route => route.route === "/commented" || route.route === "/in-string"), false);
});

test("Express preserves route locations after regexes, division and multiline templates", async t => {
  const root = await project(t, {
    "index.js": lines(
      "const express = require('express');",
      "const app = express();",
      "const router = express.Router();",
      String.raw`const pattern = /app.get('\/hidden', handler)[/]\//;`,
      "const ratio = (12 / 3) / 2;",
      "const template = `first line",
      "app.get('/hidden-template', handler)",
      "last line`;",
      "/* app.get('/hidden-comment', handler); */",
      "app.get(['/items', '/items/:id'], [auth, handler]);",
      "app.route('/entry').get(handler).post();",
      "app.use(['/v1', '/v2'], router);",
      "router.get('/nested', handler);",
      "function handler(req, res) {}",
    ),
  });
  const routes = await expressRoutes(root, [entry("index.js")]);
  assert.deepEqual(routes.map(({ route, file, line, methods }) => [route, file, line, methods]), [
    ["/entry", "index.js", 11, ["POST"]],
    ["/entry", "index.js", 14, ["GET"]],
    ["/items", "index.js", 14, ["GET"]],
    ["/items/:id", "index.js", 14, ["GET"]],
    ["/v1/nested", "index.js", 14, ["GET"]],
    ["/v2/nested", "index.js", 14, ["GET"]],
  ]);
});

test("mounts CommonJS routers and resolves handler object properties to their functions", async t => {
  const root = await project(t, {
    "index.js": lines(
      "'use strict'",
      "var express = require('../..')",
      "var app = express()",
      "var site = require('./site')",
      "var user = require('./user')",
      "app.get('/', site.index)",
      "app.get('/users', user.list)",
      "app.all('/user/:id{/:op}', user.load)",
      "app.get('/user/:id/view', user.view)",
      "app.put('/user/:id/edit', user.update)",
      "app.use('/api/v1', require('./controllers/api_v1'))",
      "app.get('/inline', require('./handlers').inline)",
    ),
    "site.js": lines(
      "'use strict'",
      "exports.index = function (req, res) {",
      "  res.render('index')",
      "}",
    ),
    "user.js": lines(
      "'use strict'",
      "exports.list = function (req, res) {",
      "  res.render('users')",
      "}",
      "exports.load = function (req, res, next) {",
      "  next()",
      "}",
      "exports.view = function (req, res) {",
      "  res.render('view')",
      "}",
      "exports.update = function (req, res) {",
      "  res.render('edit')",
      "}",
    ),
    "controllers/api_v1.js": lines(
      "var express = require('../../../..')",
      "var router = express.Router()",
      "router.get('/', function (req, res) {})",
      "router.get('/users', function (req, res) {})",
      "module.exports = router",
    ),
    "handlers.js": lines(
      "exports.inline = function (req, res) {}",
    ),
  });
  const routes = await expressRoutes(root, [
    entry("index.js", { resolvedImports: ["site.js", "user.js", "controllers/api_v1.js", "handlers.js"] }),
    entry("site.js"), entry("user.js"), entry("controllers/api_v1.js"), entry("handlers.js"),
  ]);

  assert.deepEqual(
    [byRoute(routes, "/")?.file, byRoute(routes, "/")?.line],
    ["site.js", 2],
  );
  assert.deepEqual(
    [byRoute(routes, "/users")?.file, byRoute(routes, "/users")?.line, byRoute(routes, "/users")?.methods],
    ["user.js", 2, ["GET"]],
  );
  assert.deepEqual(
    [byRoute(routes, "/user/:id{/:op}")?.file, byRoute(routes, "/user/:id{/:op}")?.line, byRoute(routes, "/user/:id{/:op}")?.methods],
    ["user.js", 5, undefined],
  );
  assert.deepEqual(
    [byRoute(routes, "/user/:id/view")?.file, byRoute(routes, "/user/:id/view")?.line],
    ["user.js", 8],
  );
  assert.deepEqual(
    [byRoute(routes, "/user/:id/edit")?.file, byRoute(routes, "/user/:id/edit")?.line, byRoute(routes, "/user/:id/edit")?.methods],
    ["user.js", 11, ["PUT"]],
  );
  assert.deepEqual(
    [byRoute(routes, "/api/v1/")?.file, byRoute(routes, "/api/v1/")?.line],
    ["controllers/api_v1.js", 3],
  );
  assert.deepEqual(
    [byRoute(routes, "/api/v1/users")?.file, byRoute(routes, "/api/v1/users")?.line],
    ["controllers/api_v1.js", 4],
  );
  assert.deepEqual(
    [byRoute(routes, "/inline")?.file, byRoute(routes, "/inline")?.line],
    ["handlers.js", 1],
  );
});

test("recognizes Express router constructors from mixed imports and require forms", async t => {
  const source = lines(
    "import factory, { Router as createRouter } from 'express';",
    "import * as Express from 'express';",
    "const { Router: createCommonJsRouter } = require('express');",
    "const memberRouter = require('express').Router;",
    "const app = factory();",
    "const esm = createRouter();",
    "const namespace = Express.Router();",
    "const commonJs = createCommonJsRouter();",
    "const member = memberRouter();",
    "app.use('/esm', esm);",
    "app.use('/namespace', namespace);",
    "app.use('/common-js', commonJs);",
    "app.use('/member', member);",
    "esm.get('/', (req, res) => {});",
    "namespace.get('/', (req, res) => {});",
    "commonJs.get('/', (req, res) => {});",
    "member.get('/', (req, res) => {});",
  );
  const root = await project(t, { "app.js": source });
  const routes = await expressRoutes(root, [entry("app.js")]);
  assert.deepEqual(routes.map(route => [route.route, route.file, route.line]).sort(), [
    ["/common-js/", "app.js", 16],
    ["/esm/", "app.js", 14],
    ["/member/", "app.js", 17],
    ["/namespace/", "app.js", 15],
  ]);
});

test("reports CommonJS object export locations when a line is available", async t => {
  const sources = {
    "app.js": lines(
      "const express = require('express');",
      "const handlers = require('./handlers');",
      "const app = express();",
      "app.get('/short', handlers.short);",
      "app.get('/alias', handlers.alias);",
      "app.get('/method', handlers.method);",
      "app.get('/inline', handlers.inline);",
    ),
    "handlers.js": lines(
      "function short(req, res) {}",
      "function actual(req, res) {}",
      "module.exports = {",
      "short,",
      "alias: actual,",
      "method(req, res) {},",
      "inline: (req, res) => {},",
      "};",
    ),
  };
  const root = await project(t, sources);
  const routes = await expressRoutes(root, Object.keys(sources).map(file => entry(file)));
  assert.deepEqual(["short", "alias", "method", "inline"].map(name => {
    const route = byRoute(routes, `/${name}`);
    return [route?.route, route?.file, route?.line, route?.methods];
  }), [
    ["/short", "handlers.js", 1, ["GET"]],
    ["/alias", "handlers.js", undefined, ["GET"]],
    ["/method", "handlers.js", 6, ["GET"]],
    ["/inline", "handlers.js", undefined, ["GET"]],
  ]);
});

test("mounts ESM named and default routers, including nested routers", async t => {
  const root = await project(t, {
    "app.js": lines(
      "import express from 'express'",
      "import { users } from './routes/users.js'",
      "import books from './routes/books.js'",
      "const app = express()",
      "app.use('/api/users', users)",
      "app.use('/api/books', books)",
      "app.get('/health', health)",
      "function health(req, res) {}",
    ),
    "routes/users.js": lines(
      "import { Router } from 'express'",
      "import { show } from '../handlers.js'",
      "import pets from './pets.js'",
      "export const users = Router()",
      "users.get('/:id', show)",
      "users.post('/', function (req, res) {})",
      "users.use('/:id/pets', pets)",
    ),
    "routes/pets.js": lines(
      "import { Router } from 'express'",
      "const pets = Router()",
      "pets.get('/', function (req, res) {})",
      "export default pets",
    ),
    "routes/books.js": lines(
      "import { Router } from 'express'",
      "const books = Router()",
      "books.get('/', function (req, res) {})",
      "export default books",
    ),
    "handlers.js": lines(
      "export function show(req, res) {}",
    ),
  });
  const routes = await expressRoutes(root, [
    entry("app.js"), entry("routes/users.js"), entry("routes/pets.js"),
    entry("routes/books.js"), entry("handlers.js"),
  ]);

  assert.deepEqual(
    [byRoute(routes, "/health")?.file, byRoute(routes, "/health")?.line],
    ["app.js", 8],
  );
  assert.deepEqual(
    [byRoute(routes, "/api/users/:id")?.file, byRoute(routes, "/api/users/:id")?.line],
    ["handlers.js", 1],
  );
  assert.deepEqual(
    [byRoute(routes, "/api/users/")?.file, byRoute(routes, "/api/users/")?.methods],
    ["routes/users.js", ["POST"]],
  );
  assert.deepEqual(
    [byRoute(routes, "/api/users/:id/pets/")?.file, byRoute(routes, "/api/users/:id/pets/")?.methods],
    ["routes/pets.js", ["GET"]],
  );
  assert.deepEqual(
    [byRoute(routes, "/api/books/")?.file, byRoute(routes, "/api/books/")?.methods],
    ["routes/books.js", ["GET"]],
  );
});

test("does not follow symlinks or entry paths outside the indexed root", async t => {
  const root = await project(t, {
    "real/main.js": lines(
      "const express = require('express')",
      "const app = express()",
      "app.get('/real', function (req, res) {})",
    ),
    "outside/secret.js": lines(
      "const express = require('express')",
      "const app = express()",
      "app.get('/secret', function (req, res) {})",
    ),
  });
  await symlink(path.join(root, "real/main.js"), path.join(root, "app-link.js"));
  await mkdir(path.join(root, "linked"), { recursive: true });
  await symlink(path.join(root, "outside"), path.join(root, "linked/outside"));

  const routes = await expressRoutes(root, [
    entry("app-link.js"),
    entry("linked/outside/secret.js"),
    entry(path.join(root, "real/main.js")),
    entry("../real/main.js"),
    entry("real/main.js"),
  ]);
  assert.deepEqual(routes.map(route => route.route), ["/real"]);
});

test("skips stale entries alongside readable Express sources in the same scan", async t => {
  const root = await project(t, {
    "src/index.js": lines("const express = require('express');", "const app = express();", "app.get('/live', handler);"),
    "src/empty.js": "",
    "file.js": "",
  });
  const files = ["src/index.js", "src/removed.js", "src/empty.js", "missing/a.js", "missing/b.js", "file.js/nested.js"];
  const routes = await expressRoutes(root, files.map(file => entry(file)));
  assert.deepEqual(routes.map(({ route, file }) => [route, file]), [["/live", "src/index.js"]]);
});

test("reports non-ENOENT read failures instead of hiding them", async t => {
  const root = await project(t, { "main.js": "const express = require('express')\n" });
  await assert.rejects(expressRoutes(root, [entry("main.js\u0000.js")]));
});

test("does not invent routes from custom route maps or generated route tables", async t => {
  const root = await project(t, {
    "route-map.js": lines(
      "var express = require('express')",
      "var app = express()",
      "app.map = function (a, route) {",
      "  route = route || ''",
      "  for (var key in a) {",
      "    if (typeof a[key] === 'object') app.map(a[key], route + key)",
      "    else if (typeof a[key] === 'function') app[key](route, a[key])",
      "  }",
      "}",
      "app.map({ '/users': { get: users.list, delete: users.delete } })",
    ),
    "boot.js": lines(
      "var express = require('express')",
      "module.exports = function (parent) {",
      "  var app = express()",
      "  var method = 'get'",
      "  var url = '/generated'",
      "  app[method](url, function (req, res) {})",
      "  parent.use(app)",
      "}",
    ),
  });
  assert.deepEqual(await expressRoutes(root, [entry("route-map.js"), entry("boot.js")]), []);
});
