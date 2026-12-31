import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { analyzeGo, analyzeSource } from "../src/analyzer.ts";
import { formatDeps, formatFolder, formatOverview, formatRefs } from "../src/formatter.ts";
import { ProjectIndexer } from "../src/indexer.ts";
import { createMcpHandler } from "../mcp.ts";

const sources = {
  "app/go.mod": "module example.com/svc\n\ngo 1.24\n",
  "app/internal/store/store.go": [
    "package store",
    "",
    "import (",
    "\t\"context\"",
    "\t\"errors\"",
    ")",
    "",
    "// Store keeps projects.",
    "type Store struct{ projects int }",
    "",
    "func New() *Store { return &Store{} }",
    "func (s *Store) Notify(ctx context.Context, id string) { notifyHelper(id) }",
    "func notifyHelper(id string) bool { _ = id; return limit > 0 }",
    "func Map[T any](items []T) []T { return items }",
    "",
    "var Err = errors.New(\"failed\")",
    "const limit = 3",
  ].join("\n"),
  "app/internal/store/notify_test.go": [
    "package store",
    "",
    "func TestNotify(t *testing.T) {",
    "\ts := New()",
    "\ts.Notify(nil, \"p1\")",
    "\tnotifyHelper(\"p1\")",
    "\t_ = Map[int](nil)",
    "}",
  ].join("\n"),
  "app/internal/store/store_test.go": 'package store_test\n\nimport "example.com/svc/internal/store"\n\nvar sink = store.New()\nvar _ = store.Err\n',
  "app/internal/api/handler.go": 'package api\n\nimport store2 "example.com/svc/internal/store"\n\nfunc handle() { _ = store2.New(); _ = store2.Err }\n',
  "app/internal/api/alias.go": 'package api\n\nimport . "example.com/svc/internal/store"\n\nfunc init() { _ = New() }\n',
  "app/internal/api/call.go": [
    "package api",
    "",
    "import (",
    "\t\"context\"",
    "\"example.com/svc/internal/store\"",
    ")",
    "",
    "// store.Notify is not a call: it is a comment.",
    "const note = \"store.New() inside a string\"",
    "",
    "func call(ctx context.Context) {",
    "\ts := store.New()",
    "\ts.Notify(ctx, \"p1\")",
    "}",
  ].join("\n"),
  "app/internal/model/model.go": [
    "package model",
    "",
    "type Reader interface {",
    "\tRead(p []byte) (int, error)",
    "\tClose() error",
    "}",
    "",
    "type File struct{}",
    "",
    "func (f *File) Read(p []byte) (int, error) { return 0, nil }",
    "func (f *File) Close() error { return nil }",
    "",
    "type Wrapped struct {",
    "\t*File",
    "}",
    "",
    "func (w Wrapped) Extra() {}",
    "",
    "type Partial struct{}",
    "",
    "func (p Partial) Read(p2 []byte) (int, error) { return 0, nil }",
    "",
    "type (",
    "\tReaderEx interface {",
    "\t\tReader",
    "\t\tSeek() (int64, error)",
    "\t}",
    "\tAlias = File",
    ")",
  ].join("\n"),
  "app/tools/go.mod": "module example.com/tools\n",
  "app/tools/main.go": 'package main\n\nimport "example.com/tools/util"\n\nfunc main() { util.Run() }\n',
  "app/tools/util/util.go": "package util\n\nfunc Run() {}\n",
  "app/README.md": "# svc\n",
};

function lineOf(file: string, text: string): number {
  const offset = sources[file as keyof typeof sources].indexOf(text);
  assert.ok(offset >= 0, `${file} contains ${text}`);
  return sources[file as keyof typeof sources].slice(0, offset).split("\n").length;
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-go-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (file: string, source: string) => {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, source);
  };
  for (const [file, source] of Object.entries(sources)) await put(file, source);
  return { root, put, indexer: new ProjectIndexer(root) };
}

test("nested go.mod files resolve Go packages and reverse dependencies", async t => {
  const { indexer } = await fixture(t);
  await indexer.refresh();
  const storeFile = indexer.getCache().files["app/internal/store/store.go"];
  assert.equal(storeFile.package, "store");

  const importers = ["app/internal/api/alias.go", "app/internal/api/call.go", "app/internal/api/handler.go", "app/internal/store/store_test.go"];
  assert.deepEqual(indexer.getDependencies("app/internal/store/store.go", "importedBy").importedBy, importers);
  assert.deepEqual(indexer.getDependencies("app/internal/store", "importedBy").importedBy, importers);
  assert.deepEqual(indexer.getDependencies("app/tools/main.go", "imports").resolvedImports, ["app/tools/util"]);
  assert.deepEqual(indexer.getDependencies("app/internal/api/call.go", "imports").resolvedImports, ["app/internal/store"]);
  assert.deepEqual(indexer.getFolders().find(folder => folder.path === "app/internal/api")!.internalDeps, ["app/internal/store"]);
  assert.match(formatOverview(indexer), /app\/internal\/api → app\/internal\/store/);
  assert.match(formatDeps(indexer, "app/internal/store/store.go", "importedBy"), /Imported by: app\/internal\/api \(3 files: alias\.go/);
  assert.match(formatDeps(indexer, "app/internal/store/store.go", "imports"), /Package: app\/internal\/store \(store\)/);

  const reloaded = new ProjectIndexer(indexer.root);
  await reloaded.loadCache();
  assert.deepEqual(reloaded.getDependencies("app/internal/store", "importedBy").importedBy, importers);
});

test("Go symbols record functions, methods, types, variables, and constants", () => {
  const info = analyzeGo(sources["app/internal/store/store.go"]);
  assert.equal(info.package, "store");
  assert.deepEqual(info.symbols, [
    { name: "Store", kind: "type", line: lineOf("app/internal/store/store.go", "type Store struct") },
    { name: "New", kind: "func", line: lineOf("app/internal/store/store.go", "func New()") },
    { name: "Notify", kind: "method", line: lineOf("app/internal/store/store.go", "func (s *Store) Notify"), receiver: "Store" },
    { name: "notifyHelper", kind: "func", line: lineOf("app/internal/store/store.go", "func notifyHelper") },
    { name: "Map", kind: "func", line: lineOf("app/internal/store/store.go", "func Map[T any]") },
    { name: "Err", kind: "var", line: lineOf("app/internal/store/store.go", "var Err") },
    { name: "limit", kind: "const", line: lineOf("app/internal/store/store.go", "const limit") },
  ]);
  assert.deepEqual(analyzeGo(sources["app/internal/model/model.go"]).symbols.filter(symbol => symbol.kind === "type"), [
    { name: "Reader", kind: "type", line: lineOf("app/internal/model/model.go", "type Reader interface"), methods: ["Read", "Close"] },
    { name: "File", kind: "type", line: lineOf("app/internal/model/model.go", "type File struct") },
    { name: "Wrapped", kind: "type", line: lineOf("app/internal/model/model.go", "type Wrapped struct"), embeds: ["File"] },
    { name: "Partial", kind: "type", line: lineOf("app/internal/model/model.go", "type Partial struct") },
    { name: "ReaderEx", kind: "type", line: lineOf("app/internal/model/model.go", "ReaderEx interface"), methods: ["Seek"], embeds: ["Reader"] },
    { name: "Alias", kind: "type", line: lineOf("app/internal/model/model.go", "Alias = File") },
  ]);
  assert.deepEqual(analyzeGo(sources["app/internal/api/handler.go"]).importAliases, { store2: "example.com/svc/internal/store" });
  assert.deepEqual(analyzeGo(sources["app/internal/api/alias.go"]).importAliases, { ".": "example.com/svc/internal/store" });
  assert.deepEqual(analyzeGo(sources["app/internal/api/call.go"]).importAliases, {});
  assert.deepEqual(analyzeGo([
    "package x",
    "const text = `func Fake() {}`",
    "// type Ghost struct{}",
    "type (",
    "\tA struct{}",
    "\tB int",
    ")",
    "var (",
    "\tone = 1",
    "\ttwo",
    ")",
    "func (l *List[T]) Push(v T) {}",
  ].join("\n")).symbols.map(symbol => `${symbol.kind}:${symbol.name}${symbol.receiver ? `@${symbol.receiver}` : ""}`),
  ["const:text", "type:A", "type:B", "var:one", "var:two", "method:Push@List"]);
  assert.deepEqual(analyzeSource(sources["app/internal/store/store.go"], "Go"), {
    imports: ["context", "errors"], exports: ["Err", "Map", "New", "Notify", "Store"],
  });
});

test("Go grouped declarations preserve line numbers and ignore literals and nested declarations", () => {
  const lines = [
    "package example",
    'import explicit "example.com/first"',
    "import (",
    "  . `example.com/dot`",
    '  _ "example.com/side-effect"',
    '  "example.com/implicit"',
    ")",
    "const (",
    "  Note = `raw text",
    "var Fake = 1",
    "func Fake() {([",
    "`",
    "  AfterNote = 2",
    ")",
    "var (",
    "  Factory = func() int {",
    "    var nested = 1",
    "    return nested",
    "  }",
    "  Next = 0",
    ")",
    "type (",
    "  Reader interface {",
    "    Parent",
    "    qualified.External",
    "    Read() error",
    "  }",
    "  Store struct {",
    "    *Local",
    "    qualified.External",
    '    Name string `json:"}"`',
    "  }",
    ")",
    "func (s *Store) Read() error { return nil }",
  ];
  const expected = {
    package: "example",
    importAliases: { explicit: "example.com/first", ".": "example.com/dot", _: "example.com/side-effect" },
    symbols: [
      { name: "Note", kind: "const", line: 9 },
      { name: "AfterNote", kind: "const", line: 13 },
      { name: "Factory", kind: "var", line: 16 },
      { name: "Next", kind: "var", line: 20 },
      { name: "Reader", kind: "type", line: 23, methods: ["Read"], embeds: ["Parent"] },
      { name: "Store", kind: "type", line: 28, embeds: ["Local"] },
      { name: "Read", kind: "method", line: 34, receiver: "Store" },
    ],
  };
  assert.deepEqual(analyzeGo(lines.join("\n")), expected);
  // The existing bare-member matcher leaves the carriage return in CRLF lines.
  const crlfSymbols = expected.symbols.map(({ embeds, ...symbol }) => symbol);
  assert.deepEqual(analyzeGo(lines.join("\r\n")), { ...expected, symbols: crlfSymbols });
});

test("Go indexes the name of an unfinished type without guessing its members", () => {
  const source = "\npackage draft\ntype Reader interface {\n  Read() error\n";
  assert.deepEqual(analyzeGo(source), {
    package: "draft",
    importAliases: {},
    symbols: [{ name: "Reader", kind: "type", line: 3 }],
  });
  assert.deepEqual(analyzeGo(""), { importAliases: {}, symbols: [] });
});

test("index_refs finds same-package, qualified, dot-imported, and method references", async t => {
  const { indexer } = await fixture(t);
  await indexer.refresh();
  const store = "app/internal/store/store.go";
  const sites = (result: Awaited<ReturnType<ProjectIndexer["getReferences"]>>, file: string) =>
    result.references.filter(ref => ref.path === file).map(ref => `${ref.line}:${ref.how}`);

  const helper = await indexer.getReferences(store, "notifyHelper");
  assert.deepEqual(helper.definitions, [{ path: store, line: lineOf(store, "func notifyHelper"), kind: "func" }]);
  assert.deepEqual(sites(helper, store), [`${lineOf(store, "{ notifyHelper(id) }")}:same-package`]);
  assert.deepEqual(sites(helper, "app/internal/store/notify_test.go"), [`${lineOf("app/internal/store/notify_test.go", "notifyHelper(\"p1\")")}:same-package`]);
  assert.equal(helper.references.length, 2);

  const created = await indexer.getReferences("app/internal/store", "New");
  assert.deepEqual(sites(created, "app/internal/store/notify_test.go"), [`${lineOf("app/internal/store/notify_test.go", "s := New()")}:same-package`]);
  assert.deepEqual(sites(created, "app/internal/api/handler.go"), [`${lineOf("app/internal/api/handler.go", "store2.New()")}:qualified`]);
  assert.deepEqual(sites(created, "app/internal/api/alias.go"), [`${lineOf("app/internal/api/alias.go", "_ = New()")}:dot-import`]);
  assert.deepEqual(sites(created, "app/internal/api/call.go"), [`${lineOf("app/internal/api/call.go", "s := store.New()")}:qualified`]);
  assert.deepEqual(sites(created, "app/internal/store/store_test.go"), [`${lineOf("app/internal/store/store_test.go", "store.New()")}:qualified`]);
  assert.equal(created.references.length, 5);
  assert.match(formatRefs(created), new RegExp(`${store.replace(/[.]/g, "\\.")}:${lineOf(store, "func New()")}.*New \\(func\\)`));
  assert.match(formatRefs(created), /handler\.go:\d+: .*store2\.New\(\)/);

  const notify = await indexer.getReferences(store, "Notify");
  assert.deepEqual(notify.definitions, [{ path: store, line: lineOf(store, "func (s *Store) Notify"), kind: "method", receiver: "Store" }]);
  assert.deepEqual(sites(notify, "app/internal/store/notify_test.go"), [`${lineOf("app/internal/store/notify_test.go", "s.Notify(nil")}:same-package`]);
  assert.deepEqual(sites(notify, "app/internal/api/call.go"), [`${lineOf("app/internal/api/call.go", "s.Notify(ctx")}:method-name`]);
  assert.equal(notify.references.length, 2);
  assert.ok(notify.notes.some(note => /receiver/.test(note)));

  const narrowed = await indexer.getReferences(store, "Notify", { receiver: "Store" });
  assert.equal(narrowed.references.length, 2);
  const none = await indexer.getReferences(store, "Missing");
  assert.deepEqual(none.definitions, []);
  assert.deepEqual(none.references, []);
  assert.match(formatRefs(none), /No symbol Missing/);
  assert.match(formatFolder(indexer, "app/internal/store"), /Symbols: Store\.Notify, notifyHelper, limit/);
});

test("index_refs lists interface implementations including embedded types", async t => {
  const { indexer } = await fixture(t);
  await indexer.refresh();
  const model = "app/internal/model/model.go";
  const result = await indexer.getReferences(model, "Reader", { kind: "implementations" });
  assert.deepEqual(result.implementations.map(item => `${item.type}@${item.path}:${item.line}`), [
    `File@${model}:${lineOf(model, "type File struct")}`,
    `Wrapped@${model}:${lineOf(model, "type Wrapped struct")}`,
    `ReaderEx@${model}:${lineOf(model, "ReaderEx interface")}`,
  ]);
  assert.ok(result.notes.some(note => /signature/i.test(note)));
  assert.match(formatRefs(result), /Wrapped/);
  const notInterface = await indexer.getReferences(model, "File", { kind: "implementations" });
  assert.deepEqual(notInterface.implementations, []);
  assert.match(notInterface.notes[0], /not an interface/);
});

test("module and symbol data refresh when a nested go.mod changes", async t => {
  const { put, indexer } = await fixture(t);
  await indexer.refresh();
  await put("app/go.mod", "module example.com/renamed\n");
  assert.equal(await indexer.updateFile(path.join(indexer.root, "app/go.mod")), true);
  assert.deepEqual(indexer.getDependencies("app/internal/api/call.go", "imports").resolvedImports, []);
  assert.deepEqual((await indexer.getReferences("app/internal/store/store.go", "New")).references.map(ref => ref.how), ["same-package"]);
  await put("app/go.mod", sources["app/go.mod"]);
  await indexer.updateFile(path.join(indexer.root, "app/go.mod"));
  assert.equal((await indexer.getReferences("app/internal/store/store.go", "New")).references.length, 5);
  await put("app/internal/store/store.go", sources["app/internal/store/store.go"].replace("func New() *Store", "func Open() *Store"));
  await indexer.updateFile(path.join(indexer.root, "app/internal/store/store.go"));
  assert.deepEqual((await indexer.getReferences("app/internal/store/store.go", "New")).definitions, []);
  assert.equal((await indexer.getReferences("app/internal/store/store.go", "Open")).definitions[0]?.kind, "func");
});

test("Go module roots resolve symbols and stop at a nested module boundary", async t => {
  const { put, indexer } = await fixture(t);
  await put("go.mod", "module example.org/root\n");
  await put("root.go", "package root\nfunc Open() {}\n");
  await put("cmd/main.go", 'package main\nimport "example.org/root"\nimport "example.org/root/app/internal/store"\nfunc main() { root.Open() }\n');
  await indexer.refresh();
  assert.deepEqual(indexer.getDependencies("cmd/main.go", "imports").resolvedImports, ["."]);
  const result = await indexer.getReferences("root.go", "Open");
  assert.equal(result.package?.importPath, "example.org/root");
  assert.deepEqual(result.references.map(ref => ref.path), ["cmd/main.go"]);
});

test("methods are found in sibling importer files and implementation locations point to declarations", async t => {
  const { put, indexer } = await fixture(t);
  await put("app/internal/api/sibling.go", 'package api\nfunc sibling() {\n  var localOnly = 1\n  _ = localOnly\n  obj.Notify(nil, "id")\n}\n');
  await put("app/internal/model/a_methods.go", 'package model\nfunc (*Other) Read(p []byte) (int, error) { return 0, nil }\nfunc (*Other) Close() error { return nil }\n');
  await put("app/internal/model/z_types.go", 'package model\ntype Other struct{}\n');
  await indexer.refresh();
  const refs = await indexer.getReferences("app/internal/store/store.go", "Notify");
  assert.ok(refs.references.some(ref => ref.path === "app/internal/api/sibling.go" && ref.how === "method-name"));
  assert.ok(!(await indexer.getReferences("app/internal/api", "localOnly")).definitions.length);
  const result = await indexer.getReferences("app/internal/model", "Reader", { kind: "implementations" });
  assert.deepEqual(result.implementations.find(item => item.type === "Other"), {
    path: "app/internal/model/z_types.go", line: 2, type: "Other",
  });
});

test("MCP server exposes index_refs", async t => {
  const { root } = await fixture(t);
  const handle = createMcpHandler(root);
  const list = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual((list?.result as { tools: Array<{ name: string }> }).tools.map(tool => tool.name),
    ["index_overview", "index_folder", "index_deps", "index_flow", "index_change_scope", "index_routes", "index_refs", "index_health", "index_refresh", "index_impact", "index_search", "index_history"]);
  const call = await handle({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "index_refs", arguments: { path: "app/internal/model/model.go", symbol: "Reader", kind: "implementations" } },
  });
  assert.match((call?.result as { content: Array<{ text: string }> }).content[0].text, /Wrapped/);
});
