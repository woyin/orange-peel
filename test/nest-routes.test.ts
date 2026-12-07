import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { nestRoutes } from "../src/nest-routes.ts";
import type { FileEntry } from "../src/types.ts";

function entry(file: string, overrides: Partial<FileEntry> = {}): FileEntry {
  const folder = path.posix.dirname(file);
  return {
    path: file,
    folder: folder === "." ? "." : folder,
    language: "TypeScript",
    mtimeMs: 1,
    size: 1,
    imports: [],
    resolvedImports: [],
    exports: [],
    ...overrides,
  };
}

async function project(t: TestContext, sources: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-nest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(sources)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  return root;
}

const lines = (...values: string[]) => values.join("\n");

test("discovers a controller prefix and HTTP method decorators with line numbers", async t => {
  const root = await project(t, {
    "src/cats/cats.controller.ts": lines(
      "import { Controller, Get, Post } from '@nestjs/common';",
      "",
      "@Controller('cats')",
      "export class CatsController {",
      "  @Post()",
      "  create() {}",
      "",
      "  @Get()",
      "  findAll() {}",
      "",
      "  @Get(':id')",
      "  findOne() {}",
      "}",
    ),
  });
  const routes = await nestRoutes(root, [entry("src/cats/cats.controller.ts", { imports: ["@nestjs/common"] })]);
  assert.deepEqual(routes, [
    { framework: "NestJS", route: "/cats", file: "src/cats/cats.controller.ts", line: 5, methods: ["POST"], kind: "api" },
    { framework: "NestJS", route: "/cats", file: "src/cats/cats.controller.ts", line: 8, methods: ["GET"], kind: "api" },
    { framework: "NestJS", route: "/cats/:id", file: "src/cats/cats.controller.ts", line: 11, methods: ["GET"], kind: "api" },
  ]);
});

test("resolves static prefixes, path arrays, @All, @Sse, and ignores comments and strings", async t => {
  const root = await project(t, {
    "src/users.controller.ts": lines(
      "const API = 'api';",
      "const USERS = API + '/users';",
      "",
      "// @Controller('commented')",
      "/* @Get('blocked') */",
      "const decoy = '@Controller(\"string\")';",
      "",
      "@Controller({ path: USERS })",
      "export class UsersController {",
      "  @Get(['', 'all'])",
      "  list() {}",
      "",
      "  @All(':id')",
      "  any() {}",
      "",
      "  @Sse('events')",
      "  events() {}",
      "}",
      "",
      "@Controller('legacy')",
      "export default class LegacyController {",
      "  @Delete(':id')",
      "  remove() {}",
      "}",
    ),
  });
  const routes = await nestRoutes(root, [entry("src/users.controller.ts")]);
  assert.deepEqual(routes.map(route => [route.route, route.methods?.join(","), route.line]), [
    ["/api/users", "GET", 10],
    ["/api/users/all", "GET", 10],
    ["/api/users/:id", undefined, 13],
    ["/api/users/events", "GET", 16],
    ["/legacy/:id", "DELETE", 22],
  ]);
});

test("supports forward static constants, controller arrays, and every HTTP decorator", async t => {
  const root = await project(t, {
    "src/items.controller.ts": lines(
      "const BASE = VERSION + '/items';",
      "const VERSION = 'v1';",
      "",
      "@Controller(['first', BASE])",
      "class ItemsController {",
      "  @Get()",
      "  list() {}",
      "",
      "  @Post()",
      "  create() {}",
      "",
      "  @Put(':id')",
      "  replace() {}",
      "",
      "  @Patch(':id')",
      "  update() {}",
      "",
      "  @Delete(':id')",
      "  remove() {}",
      "",
      "  @Options()",
      "  options() {}",
      "",
      "  @Head()",
      "  head() {}",
      "}",
    ),
  });
  const routes = await nestRoutes(root, [entry("src/items.controller.ts")]);
  assert.deepEqual(routes.map(route => [route.route, route.methods?.join(",")]), [
    ["/first", "GET"],
    ["/v1/items", "GET"],
    ["/first", "POST"],
    ["/v1/items", "POST"],
    ["/first/:id", "PUT"],
    ["/v1/items/:id", "PUT"],
    ["/first/:id", "PATCH"],
    ["/v1/items/:id", "PATCH"],
    ["/first/:id", "DELETE"],
    ["/v1/items/:id", "DELETE"],
    ["/first", "OPTIONS"],
    ["/v1/items", "OPTIONS"],
    ["/first", "HEAD"],
    ["/v1/items", "HEAD"],
  ]);
});

test("skips dynamic prefixes and reads only ordinary files inside the root", async t => {
  const outside = await mkdtemp(path.join(tmpdir(), "orange-peel-nest-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "escaped.controller.ts"), lines(
    "@Controller('escaped')",
    "class EscapedController { @Get() read() {} }",
  ));
  await mkdir(path.join(outside, "nested"));
  await writeFile(path.join(outside, "nested", "deep.controller.ts"), lines(
    "@Controller('deep')",
    "class DeepController { @Get() read() {} }",
  ));

  const root = await project(t, {
    "src/inside.controller.ts": lines(
      "@Controller('inside')",
      "export class InsideController {",
      "  @Get()",
      "  read() {}",
      "}",
    ),
    "src/dynamic.controller.ts": lines(
      "const PREFIX = process.env.PREFIX;",
      "@Controller(PREFIX)",
      "class DynamicController {",
      "  @Get('runtime')",
      "  read() {}",
      "}",
      "",
      "@Controller('known')",
      "class KnownController {",
      "  @Get()",
      "  read() {}",
      "}",
    ),
  });
  await symlink(path.join(outside, "escaped.controller.ts"), path.join(root, "src", "linked.controller.ts"));
  await symlink(path.join(outside, "nested"), path.join(root, "linked-dir"));

  const routes = await nestRoutes(root, [
    entry("src/inside.controller.ts"),
    entry("src/dynamic.controller.ts"),
    entry("src/linked.controller.ts"),
    entry("linked-dir/deep.controller.ts"),
    entry("../escaped.controller.ts"),
    entry(path.join(outside, "escaped.controller.ts")),
  ]);
  assert.deepEqual(routes.map(route => [route.route, route.file]), [
    ["/known", "src/dynamic.controller.ts"],
    ["/inside", "src/inside.controller.ts"],
  ]);
});

test("allows other class decorators between @Controller and class", async t => {
  const root = await project(t, {
    "src/guarded.controller.ts": lines(
      "@Controller('guarded')",
      "@UseGuards(Guard)",
      "export class GuardedController {",
      "  @Get()",
      "  read() {}",
      "}",
    ),
  });
  const routes = await nestRoutes(root, [entry("src/guarded.controller.ts")]);
  assert.deepEqual(routes.map(route => [route.route, route.methods?.join(","), route.line]), [
    ["/guarded", "GET", 4],
  ]);
});

test("only decorators directly on the controller class body become routes", async t => {
  const root = await project(t, {
    "src/nested.controller.ts": lines(
      "@Controller('outer')",
      "class OuterController {",
      "  method() {",
      "    const fake = '@Get(\"/fake\")';",
      "    // @Post('/also-fake')",
      "  }",
      "",
      "  @Get('/real')",
      "  real() {}",
      "",
      "  @Controller('inner')",
      "  nested = class Inner {",
      "    @Get('/inner')",
      "    inner() {}",
      "  };",
      "}",
    ),
  });
  const routes = await nestRoutes(root, [entry("src/nested.controller.ts")]);
  assert.deepEqual(routes.map(route => [route.route, route.line]), [["/outer/real", 8]]);
});
