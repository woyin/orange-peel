import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { analyzeGo } from "../src/analyzer.ts";
import { goLocalEdges, goLocalNames } from "../src/go-local.ts";
import type { FileEntry } from "../src/types.ts";

type LocalEntry = FileEntry & { localNames?: string[] };

function entry(path: string, options: {
  packageName: string;
  symbols?: FileEntry["symbols"];
  localNames?: string[];
}): LocalEntry {
  return {
    path,
    folder: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".",
    language: "Go",
    mtimeMs: 0,
    size: 0,
    imports: [],
    resolvedImports: [],
    exports: [],
    package: options.packageName,
    ...(options.symbols ? { symbols: options.symbols } : {}),
    ...(options.localNames ? { localNames: options.localNames } : {}),
  };
}

test("goLocalNames drops comments, literals, imports, declarations, selectors and locals", () => {
  const source = [
    "package demo",
    "",
    "import (",
    '\t"fmt"',
    '\talias "example.com/pkg"',
    ")",
    "",
    "// CommentOnly must not leak",
    "type Local struct{ Field int }",
    "",
    "func (c *Local) Method(arg int) error {",
    '\ttext := "StringOnly"',
    "\traw := `RawStringOnly`",
    "\truneValue := 'R'",
    "\t_, _ = text, raw",
    "\t_ = runeValue",
    "\ttotal := compute(arg) + sharedState",
    "\tfor _, item := range incoming {",
    "\t\ttotal += item",
    "\t}",
    "\tfmt.Println(alias.Member, total)",
    "\treturn ExportedError",
    "}",
  ].join("\n");
  assert.deepEqual(goLocalNames(source), ["ExportedError", "compute", "incoming", "sharedState"]);
});

test("goLocalNames keeps receiver, parameter and embedded types and drops method names", () => {
  const source = [
    "package demo",
    "",
    "type Reader interface {",
    "\tRead(p []byte) (int, error)",
    "\tClose() error",
    "}",
    "",
    "type Box struct {",
    "\tField int",
    "\tInner",
    "}",
    "",
    "func (b *Box) Open(src Source) error {",
    "\treturn helper(src)",
    "}",
  ].join("\n");
  assert.deepEqual(goLocalNames(source), ["Inner", "Source", "helper"]);
});

test("goLocalEdges links same-folder same-package references and applies exclusions", () => {
  const files: Record<string, LocalEntry> = {
    "src/args_test.go": entry("src/args_test.go", {
      packageName: "cobra",
      localNames: ["NoArgs", "Execute", "PositionalArgs"],
      symbols: [{ name: "getCommand", kind: "func", line: 1 }],
    }),
    "src/args.go": entry("src/args.go", {
      packageName: "cobra",
      symbols: [
        { name: "NoArgs", kind: "func", line: 1 },
        { name: "PositionalArgs", kind: "type", line: 2 },
      ],
    }),
    "src/command.go": entry("src/command.go", {
      packageName: "cobra",
      symbols: [{ name: "Command", kind: "type", line: 1 }],
    }),
    "src/method.go": entry("src/method.go", {
      packageName: "cobra",
      symbols: [{ name: "Execute", kind: "method", line: 3, receiver: "Command" }],
      localNames: ["NoArgs"],
    }),
    "src/multi_test.go": entry("src/multi_test.go", {
      packageName: "cobra",
      localNames: ["Beta", "Alpha"],
    }),
    "src/beta.go": entry("src/beta.go", {
      packageName: "cobra",
      symbols: [{ name: "Beta", kind: "func", line: 1 }],
    }),
    "src/alpha.go": entry("src/alpha.go", {
      packageName: "cobra",
      symbols: [{ name: "Alpha", kind: "const", line: 1 }],
    }),
    "src/helper_test.go": entry("src/helper_test.go", {
      packageName: "cobra",
      symbols: [{ name: "TestHelper", kind: "func", line: 1 }],
    }),
    "src/prod.go": entry("src/prod.go", {
      packageName: "cobra",
      localNames: ["TestHelper"],
    }),
    "src/self.go": entry("src/self.go", {
      packageName: "cobra",
      localNames: ["SelfSymbol"],
      symbols: [{ name: "SelfSymbol", kind: "func", line: 1 }],
    }),
    "other/args_test.go": entry("other/args_test.go", {
      packageName: "cobra",
      localNames: ["NoArgs"],
    }),
    "src/external_test.go": entry("src/external_test.go", {
      packageName: "cobra_test",
      localNames: ["NoArgs"],
    }),
    "src/legacy.go": entry("src/legacy.go", {
      packageName: "cobra",
      symbols: [{ name: "Legacy", kind: "func", line: 1 }],
    }),
  };
  const edges = goLocalEdges(files);
  assert.deepEqual(edges.get("src/args_test.go"), ["src/args.go"]);
  assert.deepEqual(edges.get("src/multi_test.go"), ["src/alpha.go", "src/beta.go"]);
  assert.deepEqual(edges.get("src/method.go"), ["src/args.go"]);
  assert.equal(edges.has("src/prod.go"), false);
  assert.equal(edges.has("src/self.go"), false);
  assert.equal(edges.has("other/args_test.go"), false);
  assert.equal(edges.has("src/external_test.go"), false);
  assert.equal(edges.has("src/legacy.go"), false);
  assert.equal(edges.has("src/helper_test.go"), false);
});

const cobraRoot = "/tmp/op-oss.nq3hrW9c/cobra";

test("cobra args_test.go -> args.go", { skip: !existsSync(cobraRoot) }, () => {
  const build = (name: string): LocalEntry => {
    const source = readFileSync(cobraRoot + "/" + name, "utf8");
    const analysis = analyzeGo(source);
    return {
      ...entry(name, { packageName: analysis.package ?? "cobra", symbols: analysis.symbols }),
      localNames: goLocalNames(source),
    };
  };
  const files: Record<string, LocalEntry> = {
    "args.go": build("args.go"),
    "args_test.go": build("args_test.go"),
  };
  const edges = goLocalEdges(files);
  assert.ok(edges.get("args_test.go")?.includes("args.go"));
  assert.equal(edges.has("args.go"), false);
});
