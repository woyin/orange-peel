import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { javaAnalysis, javaLocalEdges, javaLocalNames } from "../src/java-layout.ts";
import type { FileEntry } from "../src/types.ts";

type LocalEntry = FileEntry & { localNames?: string[] };

function types(source: string): string[] {
  return [...source.matchAll(/\b(?:class|interface|enum|record)\s+([A-Z][\w$]*)/g)].map(match => match[1]);
}

function entry(file: string, source = "", extra: Partial<LocalEntry> = {}): LocalEntry {
  const analysis = javaAnalysis(source);
  const exports = extra.exports ?? types(source);
  const localNames = extra.localNames ?? javaLocalNames(source);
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
    localNames,
  };
}

test("javaLocalNames masks comments, literals, conflicting imports, and other-package qualifiers", () => {
  const source = [
    "package com.ex;",
    "import com.other.Target;",
    "import com.ex.Local;",
    "import static com.other.Helper.make;",
    "",
    "class Sample {",
    "  // Commented",
    "  /* Blocked */",
    '  int value = "Target Local Commented".length();',
    "  Target imported;",
    "  Local samePackageImport;",
    "  com.other.Other qualified;",
    "  com.ex.Local qualifiedLocal;",
    "  Support helper;",
    "}",
  ].join("\n");
  assert.deepEqual(javaLocalNames(source), ["Local", "Support"]);
  const analysis = javaAnalysis(source);
  assert.deepEqual(analysis.localNames, ["Local", "Support"]);
  assert.deepEqual(Object.keys(analysis), ["imports", "package"]);
  assert.deepEqual(javaLocalNames("class A { String s = \"\\\" import fake.X;\"; }"), ["String"]);
});

test("javaLocalEdges links tests to production same-package non-public top-level classes", () => {
  const service = "app/src/main/java/com/ex/Service.java";
  const hidden = "app/src/main/java/com/ex/Hidden.java";
  const serviceTest = "app/src/test/java/com/ex/ServiceTest.java";
  const files: Record<string, LocalEntry> = {
    [service]: entry(service, "package com.ex;\npublic class Service {}\n"),
    // "exports" stays empty to prove the file-name fallback covers non-public top-level classes.
    [hidden]: entry(hidden, "package com.ex;\nclass Hidden {}\n", { exports: [] }),
    [serviceTest]: entry(serviceTest, "package com.ex;\nclass ServiceTest { Hidden hidden; Service service; }\n"),
  };
  const edges = javaLocalEdges(files);
  assert.deepEqual(edges.get(serviceTest), [hidden, service]);
  assert.deepEqual(edges.get(service), []);
  assert.deepEqual(edges.get(hidden), []);
});

test("javaLocalEdges respects modules, source sets, flat layouts, and duplicate names", () => {
  const aShared = "a/src/main/java/com/ex/Shared.java";
  const aTest = "a/src/test/java/com/ex/SharedTest.java";
  const bShared = "b/src/main/java/com/ex/Shared.java";
  const bTest = "b/src/test/java/com/ex/SharedTest.java";
  const flat = "com/ex/Flat.java";
  const flatTest = "com/ex/FlatTest.java";
  const dup = "a/src/main/java/com/ex/Dup.java";
  const otherDup = "a/src/main/java/com/ex/Other.java";
  const dupUser = "a/src/main/java/com/ex/DupUser.java";
  const mainOverlap = "a/src/main/java/com/ex/Overlap.java";
  const testOverlap = "a/src/test/java/com/ex/Overlap.java";
  const overlapTestUser = "a/src/test/java/com/ex/OverlapTestUser.java";
  const overlapMainUser = "a/src/main/java/com/ex/OverlapMainUser.java";
  const testOnly = "a/src/test/java/com/ex/TestOnly.java";
  const mainOnlyUser = "a/src/main/java/com/ex/MainOnlyUser.java";
  const files: Record<string, LocalEntry> = {
    [aShared]: entry(aShared, "package com.ex;\npublic class Shared {}\n"),
    [aTest]: entry(aTest, "package com.ex;\nclass SharedTest { Shared shared; }\n"),
    [bShared]: entry(bShared, "package com.ex;\npublic class Shared {}\n"),
    [bTest]: entry(bTest, "package com.ex;\nclass SharedTest { Shared shared; }\n"),
    [flat]: entry(flat, "package com.ex;\nclass Flat {}\n"),
    [flatTest]: entry(flatTest, "package com.ex;\nclass FlatTest { Flat flat; }\n"),
    [dup]: entry(dup, "package com.ex;\npublic class Dup {}\n"),
    [otherDup]: entry(otherDup, "package com.ex;\nclass Dup {}\nclass Other {}\n"),
    [dupUser]: entry(dupUser, "package com.ex;\nclass DupUser { Dup dup; }\n"),
    [mainOverlap]: entry(mainOverlap, "package com.ex;\npublic class Overlap {}\n"),
    [testOverlap]: entry(testOverlap, "package com.ex;\nclass Overlap {}\n"),
    [overlapTestUser]: entry(overlapTestUser, "package com.ex;\nclass OverlapTestUser { Overlap overlap; }\n"),
    [overlapMainUser]: entry(overlapMainUser, "package com.ex;\nclass OverlapMainUser { Overlap overlap; }\n"),
    [testOnly]: entry(testOnly, "package com.ex;\nclass TestOnly {}\n"),
    [mainOnlyUser]: entry(mainOnlyUser, "package com.ex;\nclass MainOnlyUser { TestOnly value; }\n"),
  };
  const edges = javaLocalEdges(files);
  assert.deepEqual(edges.get(aTest), [aShared]);
  assert.deepEqual(edges.get(bTest), [bShared]);
  assert.deepEqual(edges.get(flatTest), [flat]);
  assert.deepEqual(edges.get(dupUser), []);
  assert.deepEqual(edges.get(overlapTestUser), [testOverlap]);
  assert.deepEqual(edges.get(overlapMainUser), [mainOverlap]);
  assert.deepEqual(edges.get(mainOnlyUser), []);
});

test("javaLocalEdges rejects import conflicts, qualified externals, comments, and literals", () => {
  const dir = "p/src/main/java/com/ex";
  const local = dir + "/Local.java";
  const use = dir + "/Use.java";
  const qualified = dir + "/Qualified.java";
  const commentOnly = dir + "/CommentOnly.java";
  const wildcard = dir + "/Wildcard.java";
  const ownQualified = dir + "/OwnQualified.java";
  const files: Record<string, LocalEntry> = {
    [local]: entry(local, "package com.ex;\npublic class Local {}\n"),
    [use]: entry(use, "package com.ex;\nimport com.other.Local;\npublic class Use { Local value; }\n"),
    [qualified]: entry(qualified, "package com.ex;\npublic class Qualified { com.other.Local value; }\n"),
    [commentOnly]: entry(commentOnly, "package com.ex;\npublic class CommentOnly {\n  // Local\n  int value = 0;\n  String text = \"Local\";\n}\n"),
    [wildcard]: entry(wildcard, "package com.ex;\nimport com.other.*;\npublic class Wildcard { Local value; }\n"),
    [ownQualified]: entry(ownQualified, "package com.ex;\npublic class OwnQualified { com.ex.Local value; }\n"),
  };
  const edges = javaLocalEdges(files);
  assert.deepEqual(edges.get(use), []);
  assert.deepEqual(edges.get(qualified), []);
  assert.deepEqual(edges.get(commentOnly), []);
  assert.deepEqual(edges.get(wildcard), [local]);
  assert.deepEqual(edges.get(ownQualified), [local]);
});

test("javaLocalEdges resolves Gson FieldNamingPolicyTest to FieldNamingPolicy", async t => {
  const root = "/tmp/op-oss.nq3hrW9c/gson";
  if (!existsSync(root)) {
    t.skip("fixed Gson source is not available");
    return;
  }
  const files: Record<string, LocalEntry> = {};
  const walk = async (folder: string): Promise<void> => {
    for (const item of await readdir(path.join(root, folder), { withFileTypes: true })) {
      const relative = folder ? path.posix.join(folder, item.name) : item.name;
      if (item.isDirectory()) await walk(relative);
      else if (item.isFile() && item.name.endsWith(".java")) {
        const source = await readFile(path.join(root, relative), "utf8");
        files[relative] = entry(relative, source);
      }
    }
  };
  await walk("");
  const edges = javaLocalEdges(files);
  const testPath = "gson/src/test/java/com/google/gson/FieldNamingPolicyTest.java";
  const mainPath = "gson/src/main/java/com/google/gson/FieldNamingPolicy.java";
  const crossPackageTest = "gson/src/test/java/com/google/gson/functional/FieldNamingTest.java";
  assert.deepEqual(edges.get(testPath), [mainPath]);
  assert.ok(!(edges.get(testPath) ?? []).includes(crossPackageTest));
});
