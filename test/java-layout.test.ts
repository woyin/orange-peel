import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { javaAnalysis, javaResolver, springRoutes } from "../src/java-layout.ts";
import type { FileEntry, FrameworkRoute } from "../src/types.ts";

function types(source: string): string[] {
  return [...source.matchAll(/\b(?:class|interface|enum|record)\s+([A-Z][\w$]*)/g)].map(match => match[1]);
}

function entry(file: string, source = "", extra: Partial<FileEntry> = {}): FileEntry {
  const analysis = javaAnalysis(source);
  const exports = extra.exports ?? types(source);
  return {
    path: file,
    folder: path.posix.dirname(file),
    language: "Java",
    mtimeMs: 0,
    size: source.length,
    imports: analysis.imports,
    resolvedImports: [],
    exports,
    ...(analysis.package === undefined ? {} : { package: analysis.package }),
    ...extra,
  };
}

function lineOf(source: string, marker: string): number {
  const index = source.indexOf(marker);
  assert.ok(index >= 0, "source contains " + marker);
  return source.slice(0, index).split("\n").length;
}

test("javaAnalysis reads package and import statements past comments and literals", () => {
  const source = [
    "/* import fake.Block; */",
    "package com.example.web;",
    "",
    "import java.util.List;",
    "import static java.util.Collections.emptyList;",
    "import com.example.model.*;",
    "import static com.example.Util.parse;",
    "",
    "// import com.example.commented.Skip;",
    "class Sample {",
    '  static final String TEXT = "import com.example.strings.Skip;";',
    '  char quote = \'"\';',
    "}",
  ].join("\n");
  assert.deepEqual(javaAnalysis(source), {
    imports: ["com.example.Util.parse", "com.example.model.*", "java.util.Collections.emptyList", "java.util.List"],
    package: "com.example.web",
  });
  assert.deepEqual(javaAnalysis([
    "class Block {",
    '  String text = """',
    "    package fake.block;",
    "    import fake.Block;",
    '    """;',
    "}",
  ].join("\n")), { imports: [] });
  assert.deepEqual(javaAnalysis('class A { String s = "\\" import fake.X;"; }'), { imports: [] });
  assert.deepEqual(javaAnalysis("package only.one;\nimport a.b.C;"), { imports: ["a.b.C"], package: "only.one" });
});

test("javaResolver follows fully qualified types, nested classes, and static members", () => {
  const order = entry("service/src/main/java/com/ex/app/Order.java", "package com.ex.app;\npublic class Order {}\n");
  const misc = entry("service/src/main/java/com/ex/app/Misc.java", "package com.ex.app;\nclass Misc {}\nclass Support {}\n");
  const util = entry("service/src/main/java/com/ex/util/Util.java", "package com.ex.util;\npublic class Util { public static int parse() { return 0; } }\n");
  const main = entry("service/src/main/java/com/ex/app/Main.java", "package com.ex.app;\npublic class Main {}\n");
  const resolve = javaResolver([order, misc, util, main]);

  assert.deepEqual(resolve(main, "com.ex.app.Order"), [order.path]);
  assert.deepEqual(resolve(main, "com.ex.app.Order.Line"), [order.path]);
  assert.deepEqual(resolve(main, "com.ex.app.Support"), [misc.path]);
  assert.deepEqual(resolve(main, "com.ex.util.Util.parse"), [util.path]);
  assert.deepEqual(resolve(main, "com.ex.util.Util.*"), [util.path]);
  assert.deepEqual(resolve(main, "com.ex.app.*"), [misc.path, order.path]);
  assert.deepEqual(resolve(main, "import static com.ex.util.Util.parse;"), [util.path]);
  assert.deepEqual(resolve(main, "java.util.List"), []);
  assert.deepEqual(resolve(main, "com.ex.app.Missing"), []);
  assert.deepEqual(resolve(order, "com.ex.app.Order"), []);

  const loose = entry("plain/Thing.java", "class Thing {}\n");
  assert.equal(loose.package, undefined);
  assert.deepEqual(javaResolver([loose])(main, "plain.Thing"), []);
});

test("javaResolver prefers the importer's module and source set", () => {
  const userA = entry("mod-a/src/main/java/com/ex/model/User.java", "package com.ex.model;\npublic class User {}\n");
  const userB = entry("mod-b/src/main/java/com/ex/model/User.java", "package com.ex.model;\npublic class User {}\n");
  const userApp = entry("app/src/main/java/com/ex/model/User.java", "package com.ex.model;\npublic class User {}\n");
  const userAppTest = entry("app/src/test/java/com/ex/model/User.java", "package com.ex.model;\npublic class User {}\n");
  const api = entry("app/src/main/java/com/ex/web/Api.java", "package com.ex.web;\npublic class Api {}\n");
  const apiTest = entry("app/src/test/java/com/ex/web/ApiTest.java", "package com.ex.web;\npublic class ApiTest {}\n");
  const solo = entry("solo/src/main/java/com/ex/web/Solo.java", "package com.ex.web;\npublic class Solo {}\n");
  const thing = entry("lib/src/main/java/com/ex/only/Thing.java", "package com.ex.only;\npublic class Thing {}\n");
  const resolve = javaResolver([userA, userB, userApp, userAppTest, api, apiTest, solo, thing]);

  assert.deepEqual(resolve(api, "com.ex.model.User"), [userApp.path]);
  assert.deepEqual(resolve(apiTest, "com.ex.model.User"), [userAppTest.path]);
  assert.deepEqual(resolve(solo, "com.ex.model.User"), []);
  assert.deepEqual(resolve(solo, "com.ex.only.Thing"), [thing.path]);
  assert.deepEqual(resolve(api, "com.ex.only.Thing"), [thing.path]);
  assert.deepEqual(resolve(solo, "com.ex.model.*"), []);
});

const springSources = {
  "web/src/main/java/com/ex/web/OrderController.java": [
    "package com.ex.web;",
    "",
    "import java.util.List;",
    "import org.springframework.web.bind.annotation.*;",
    "",
    "@RestController",
    '@RequestMapping("/api/orders")',
    "public class OrderController {",
    '    private static final String IGNORED = "@PostMapping(\\"/nope\\")";',
    "",
    '    // @GetMapping("/nope")',
    "    @GetMapping",
    "    public List<String> list() { return List.of(); }",
    "",
    '    @GetMapping("/{id}")',
    "    public String get() { return null; }",
    "",
    '    @PostMapping(path = "/{id}/note")',
    "    public String note() { return null; }",
    "",
    '    @RequestMapping(value = {"/a", "/b"}, method = RequestMethod.PUT)',
    "    public String both() { return null; }",
    "",
    '    @DeleteMapping(value = "/{id}")',
    "    public String remove() { return null; }",
    "}",
  ].join("\n"),
  "web/src/main/java/com/ex/web/PageController.java": [
    "package com.ex.web;",
    "",
    "import org.springframework.stereotype.Controller;",
    "import org.springframework.web.bind.annotation.GetMapping;",
    "import org.springframework.web.bind.annotation.RequestMapping;",
    "",
    "@Controller",
    '@RequestMapping("/pages")',
    "public class PageController {",
    '    @GetMapping("/index")',
    '    public String index() { return "index"; }',
    "}",
  ].join("\n"),
  "web/src/main/java/com/ex/web/PlainService.java": [
    "package com.ex.web;",
    "",
    "import org.springframework.web.bind.annotation.GetMapping;",
    "",
    "public class PlainService {",
    '    @GetMapping("/not-a-route")',
    "    public String hidden() { return null; }",
    "}",
  ].join("\n"),
  "web/src/main/java/com/ex/web/MixedController.java": [
    "package com.ex.web;",
    "",
    "import org.springframework.web.bind.annotation.*;",
    "",
    "@RestController",
    '@RequestMapping({"/v1", "/v2"})',
    "public class MixedController {",
    '    @GetMapping("/ping")',
    "    public String ping() { return null; }",
    "",
    "    public static class Nested {",
    '        @GetMapping("/nested")',
    "        public String nested() { return null; }",
    "    }",
    "",
    '    @RequestMapping("/any")',
    "    public String any() { return null; }",
    "}",
  ].join("\n"),
  "web/src/main/java/com/ex/web/LegacyController.java": [
    "package com.ex.web;",
    "",
    "import org.springframework.web.bind.annotation.RequestMapping;",
    "import org.springframework.web.bind.annotation.RequestMethod;",
    "import org.springframework.web.bind.annotation.RestController;",
    "",
    "@RestController",
    '@RequestMapping(value = "/legacy", method = RequestMethod.GET)',
    "public class LegacyController {",
    '    @RequestMapping("/x")',
    "    public String x() { return null; }",
    "}",
  ].join("\n"),
  "web/src/main/java/com/ex/web/RawController.java": [
    "package com.ex.web;",
    "",
    "@RestController",
    'public class RawController {',
    '    @GetMapping("/raw")',
    "    public String raw() { return null; }",
    "}",
  ].join("\n"),
};

const SPRING = (route: string, file: string, line: number, kind: "api" | "page", methods?: string[]): FrameworkRoute =>
  ({ framework: "Spring", route, file, line, ...(methods === undefined ? {} : { methods }), kind });

async function springFixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-java-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files: FileEntry[] = [];
  for (const [file, source] of Object.entries(springSources)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, source);
    files.push(entry(file, source));
  }
  return { root, files };
}

test("springRoutes reports method, class prefix, and static HTTP mappings", async t => {
  const { root, files } = await springFixture(t);
  const routes = await springRoutes(root, files);
  const of = (file: string) => routes.filter(route => route.file === file);
  const orders = "web/src/main/java/com/ex/web/OrderController.java";
  const orderSource = springSources[orders as keyof typeof springSources];

  assert.deepEqual(of(orders), [
    SPRING("/api/orders", orders, lineOf(orderSource, "@GetMapping\n"), "api", ["GET"]),
    SPRING("/api/orders/{id}", orders, lineOf(orderSource, '@GetMapping("/{id}")'), "api", ["GET"]),
    SPRING("/api/orders/{id}/note", orders, lineOf(orderSource, "@PostMapping(path"), "api", ["POST"]),
    SPRING("/api/orders/a", orders, lineOf(orderSource, "@RequestMapping(value"), "api", ["PUT"]),
    SPRING("/api/orders/b", orders, lineOf(orderSource, "@RequestMapping(value"), "api", ["PUT"]),
    SPRING("/api/orders/{id}", orders, lineOf(orderSource, "@DeleteMapping"), "api", ["DELETE"]),
  ]);

  const pages = "web/src/main/java/com/ex/web/PageController.java";
  const pageSource = springSources[pages as keyof typeof springSources];
  assert.deepEqual(of(pages), [
    SPRING("/pages/index", pages, lineOf(pageSource, '@GetMapping("/index")'), "page", ["GET"]),
  ]);

  const mixed = "web/src/main/java/com/ex/web/MixedController.java";
  const mixedSource = springSources[mixed as keyof typeof springSources];
  assert.deepEqual(of(mixed), [
    SPRING("/v1/ping", mixed, lineOf(mixedSource, '@GetMapping("/ping")'), "api", ["GET"]),
    SPRING("/v2/ping", mixed, lineOf(mixedSource, '@GetMapping("/ping")'), "api", ["GET"]),
    SPRING("/v1/any", mixed, lineOf(mixedSource, '@RequestMapping("/any")'), "api"),
    SPRING("/v2/any", mixed, lineOf(mixedSource, '@RequestMapping("/any")'), "api"),
  ]);

  const legacy = "web/src/main/java/com/ex/web/LegacyController.java";
  const legacySource = springSources[legacy as keyof typeof springSources];
  assert.deepEqual(of(legacy), [
    SPRING("/legacy/x", legacy, lineOf(legacySource, '@RequestMapping("/x")'), "api", ["GET"]),
  ]);

  assert.deepEqual(of("web/src/main/java/com/ex/web/PlainService.java"), []);
  assert.deepEqual(of("web/src/main/java/com/ex/web/RawController.java"), []);
  assert.equal(routes.length, 12);
  assert.deepEqual(routes.map(route => route.file), [...routes.map(route => route.file)].sort());
});

test("springRoutes handles response bodies, multi-method mappings, interface controllers, and root paths", async t => {
  const sources = {
    "web/src/main/java/com/ex/web/Api.java": [
      "package com.ex.web;",
      "",
      "import org.springframework.web.bind.annotation.GetMapping;",
      "import org.springframework.web.bind.annotation.RequestMapping;",
      "import org.springframework.web.bind.annotation.RestController;",
      "",
      "@RestController",
      '@RequestMapping("/iface")',
      "public interface Api {",
      '    @GetMapping("/ping")',
      "    String ping();",
      "}",
    ].join("\n"),
    "web/src/main/java/com/ex/web/CompactController.java": [
      "package com.ex.web;",
      "",
      "import org.springframework.stereotype.Controller;",
      "import org.springframework.web.bind.annotation.*;",
      "",
      "@Controller",
      "@ResponseBody",
      '@RequestMapping("/api/")',
      "public class CompactController {",
      '    @org.springframework.web.bind.annotation.GetMapping({"/one", "/two/"})',
      "    public String many() { return null; }",
      "",
      '    @RequestMapping(method = {RequestMethod.GET, RequestMethod.POST}, value = "/multi")',
      "    public String multi() { return null; }",
      "",
      '    @GetMapping("")',
      "    public String root() { return null; }",
      "}",
    ].join("\n"),
  };
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-java-spring-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files: FileEntry[] = [];
  for (const [file, source] of Object.entries(sources)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, source);
    files.push(entry(file, source));
  }
  const routes = await springRoutes(root, files);
  const api = "web/src/main/java/com/ex/web/Api.java";
  const compact = "web/src/main/java/com/ex/web/CompactController.java";
  const compactSource = sources[compact as keyof typeof sources];

  assert.deepEqual(routes.filter(route => route.file === api), [
    SPRING("/iface/ping", api, lineOf(sources[api as keyof typeof sources], '@GetMapping("/ping")'), "api", ["GET"]),
  ]);
  assert.deepEqual(routes.filter(route => route.file === compact), [
    SPRING("/api/one", compact, lineOf(compactSource, "@org.springframework"), "api", ["GET"]),
    SPRING("/api/two", compact, lineOf(compactSource, "@org.springframework"), "api", ["GET"]),
    SPRING("/api/multi", compact, lineOf(compactSource, "@RequestMapping(method"), "api", ["GET", "POST"]),
    SPRING("/api", compact, lineOf(compactSource, '@GetMapping("")'), "api", ["GET"]),
  ]);
});

test("springRoutes skips symlinked files and symlinked ancestors", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-java-links-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = springSources["web/src/main/java/com/ex/web/PageController.java"];
  const controller = "web/src/main/java/com/ex/web/PageController.java";
  const absolute = path.join(root, controller);
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, source);
  const files = [entry(controller, source)];

  // A symlinked file beside the real one, a symlinked ancestor directory, and a file link that escapes the root.
  await symlink("PageController.java", path.join(root, "web/src/main/java/com/ex/web/AliasController.java"));
  files.push(entry("web/src/main/java/com/ex/web/AliasController.java", source));
  await symlink("web", path.join(root, "linked"));
  files.push(entry("linked/src/main/java/com/ex/web/PageController.java", source));
  const outside = await mkdtemp(path.join(tmpdir(), "orange-peel-java-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const outsideFile = path.join(outside, "PageController.java");
  await writeFile(outsideFile, source);
  await symlink(outsideFile, path.join(root, "web/src/main/java/com/ex/web/EscapeController.java"));
  files.push(entry("web/src/main/java/com/ex/web/EscapeController.java", source));

  const routes = await springRoutes(root, files);
  assert.deepEqual(routes.map(route => route.file), [controller]);
  assert.deepEqual(routes.map(route => route.route), ["/pages/index"]);
});

test("springRoutes ignores files that are missing from disk", async t => {
  const { root } = await springFixture(t);
  const ghost = entry("web/src/main/java/com/ex/web/Ghost.java", springSources["web/src/main/java/com/ex/web/PageController.java"]);
  assert.deepEqual(await springRoutes(root, [ghost]), []);
});
