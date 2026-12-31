import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROTOCOL_VERSION = "1.0.0";
export const CATEGORY_IDS = ["bug-fix", "feature", "refactor", "test-gap", "api-contract", "cross-module-impact"];
export const LANGUAGES = [
  { id: "typescript", name: "TypeScript", tool: "node", versionArgs: ["--version"] },
  { id: "javascript", name: "JavaScript", tool: "node", versionArgs: ["--version"] },
  { id: "python", name: "Python", tool: "python3", versionArgs: ["--version"] },
  { id: "java", name: "Java", tool: "javac", versionArgs: ["-version"] },
  { id: "go", name: "Go", tool: "go", versionArgs: ["version"] },
  { id: "rust", name: "Rust", tool: "rustc", versionArgs: ["--version"] },
];
const CATEGORY_LABELS = {
  "bug-fix": "缺陷修复",
  feature: "功能新增",
  refactor: "行为等价重构",
  "test-gap": "测试缺口修正",
  "api-contract": "公共 API 兼容扩展",
  "cross-module-impact": "跨模块影响改动",
};

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}
function gitBlobSha1(value) {
  return createHash("sha1").update("blob " + Buffer.byteLength(value) + "\0").update(value).digest("hex");
}

export function runCommand(cmd, args, options = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const input = options.input ?? "";
    const hasInput = String(input).length > 0;
    let stdinError = null;
    const recordStdinError = (error) => {
      if (!stdinError) stdinError = String(error?.code ?? error?.message ?? error);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(cmd, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      finish({ ok: false, code: null, stdout: "", stderr: String(error?.message ?? error), error: String(error?.message ?? error), stdinError });
      return;
    }
    const out = [];
    const err = [];
    if (options.timeoutMs) {
      timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, options.timeoutMs);
    }
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.stdin.on("error", recordStdinError);
    child.on("error", (error) => {
      finish({ ok: false, code: null, stdout: Buffer.concat(out).toString("utf8"), stderr: String(error?.message ?? error), error: String(error?.message ?? error), stdinError });
    });
    child.on("close", (code) => {
      setImmediate(() => {
        const stdout = Buffer.concat(out).toString("utf8");
        const stderr = Buffer.concat(err).toString("utf8");
        const stdinFailed = hasInput && Boolean(stdinError);
        finish({
          ok: code === 0 && !stdinFailed,
          code,
          stdout,
          stderr,
          stdinError,
          ...(stdinFailed ? { error: "stdin " + stdinError } : {}),
        });
      });
    });
    try {
      child.stdin.end(input);
    } catch (error) {
      recordStdinError(error);
    }
  });
}

function gitConfigArgs() {
  return ["-c", "user.name=Fixture Agent", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "core.filemode=false"];
}
function gitEnv(base = process.env) {
  return { ...base, GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z", GIT_TERMINAL_PROMPT: "0" };
}
function git(cwd, args) {
  return runCommand("git", [...gitConfigArgs(), ...args], { cwd, env: gitEnv() });
}

const E = {
  int: (v) => ({ t: "int", v }),
  var: (v) => ({ t: "var", v }),
  op: (op, l, r) => ({ t: "op", op, l, r }),
  tern: (c, a, b) => ({ t: "tern", c, a, b }),
  call: (name, arg) => ({ t: "call", name, arg }),
};

function evalExpr(ast, env) {
  switch (ast.t) {
    case "int": return ast.v;
    case "var": return env[ast.v];
    case "call": return env.helper(evalExpr(ast.arg, env));
    case "tern": return evalExpr(ast.c, env) ? evalExpr(ast.a, env) : evalExpr(ast.b, env);
    case "op": {
      const l = evalExpr(ast.l, env);
      const r = evalExpr(ast.r, env);
      switch (ast.op) {
        case "+": return l + r;
        case "-": return l - r;
        case "*": return l * r;
        case "<": return l < r;
        case "<=": return l <= r;
        case ">": return l > r;
        case ">=": return l >= r;
        case "==": return l === r;
        case "!=": return l !== r;
        case "&&": return Boolean(l && r);
        case "||": return Boolean(l || r);
        default: throw new Error("unknown op " + ast.op);
      }
    }
    default: throw new Error("unknown expr " + ast.t);
  }
}

function substituteVar(ast, name, valueAst) {
  if (ast.t === "var") return ast.v === name ? valueAst : ast;
  if (ast.t === "int") return ast;
  if (ast.t === "call") return E.call(ast.name, substituteVar(ast.arg, name, valueAst));
  if (ast.t === "tern") return E.tern(substituteVar(ast.c, name, valueAst), substituteVar(ast.a, name, valueAst), substituteVar(ast.b, name, valueAst));
  if (ast.t === "op") return E.op(ast.op, substituteVar(ast.l, name, valueAst), substituteVar(ast.r, name, valueAst));
  throw new Error("unknown expr " + ast.t);
}

export function exprToString(ast) {
  if (ast.t === "int") return String(ast.v);
  if (ast.t === "var") return ast.v;
  if (ast.t === "call") return ast.name + "(" + exprToString(ast.arg) + ")";
  if (ast.t === "tern") return "(" + exprToString(ast.c) + " ? " + exprToString(ast.a) + " : " + exprToString(ast.b) + ")";
  if (ast.t === "op") return "(" + exprToString(ast.l) + " " + ast.op + " " + exprToString(ast.r) + ")";
  throw new Error("unknown expr " + ast.t);
}

function renderExpr(ast, language) {
  if (ast.t === "int") return String(ast.v);
  if (ast.t === "var") return ast.v;
  if (ast.t === "call") {
    const callName = language === "java" ? "Helper.helper" : ast.name;
    return callName + "(" + renderExpr(ast.arg, language) + ")";
  }
  if (ast.t === "tern") {
    const c = renderExpr(ast.c, language);
    const a = renderExpr(ast.a, language);
    const b = renderExpr(ast.b, language);
    if (language === "python") return "(" + a + " if " + c + " else " + b + ")";
    if (language === "go") return "tern(" + c + ", " + a + ", " + b + ")";
    if (language === "rust") return "(if " + c + " { " + a + " } else { " + b + " })";
    return "(" + c + " ? " + a + " : " + b + ")";
  }
  if (ast.t === "op") {
    const l = renderExpr(ast.l, language);
    const r = renderExpr(ast.r, language);
    let op = ast.op;
    if (language === "python" && op === "&&") op = "and";
    if (language === "python" && op === "||") op = "or";
    return "(" + l + " " + op + " " + r + ")";
  }
  throw new Error("unknown expr " + ast.t);
}

const FORMULA_BUILDERS = {
  "bug-fix": [
    ({ a, b, p, q }) => ({
      fixed: E.tern(E.op(">", E.op("*", a, E.int(p)), E.op("+", b, E.int(q))), E.op("-", a, E.int(q)), E.op("+", a, E.int(p))),
      buggy: E.tern(E.op(">", E.op("*", a, E.int(p)), E.op("+", b, E.int(q))), E.op("-", a, E.int(q)), E.op("+", E.op("+", a, E.int(p)), E.int(q))),
    }),
    ({ a, b, p, q }) => ({
      fixed: E.tern(E.op(">=", E.op("+", a, E.int(p)), E.op("-", b, E.int(q))), E.op("*", a, E.int(q)), E.op("*", b, E.int(p))),
      buggy: E.tern(E.op(">=", E.op("+", a, E.int(p)), E.op("-", b, E.int(q))), E.op("+", E.op("*", a, E.int(q)), E.int(p)), E.op("*", b, E.int(p))),
    }),
    ({ a, b, p, q }) => ({
      fixed: E.tern(E.op("<", a, b), E.op("-", E.op("*", b, E.int(p)), a), E.op("-", E.op("*", a, E.int(q)), b)),
      buggy: E.tern(E.op("<", a, b), E.op("-", E.op("*", a, E.int(q)), b), E.op("-", E.op("*", b, E.int(p)), a)),
    }),
  ],
  feature: [
    ({ a, b, p }) => ({
      fixed: E.tern(E.op("<", a, E.int(0)), E.op("-", E.int(0), a), E.op("+", E.op("*", a, E.int(p)), b)),
      buggy: E.op("+", E.op("*", a, E.int(p)), b),
    }),
    ({ a, b, p, q }) => {
      const P = p + 1;
      return {
        fixed: E.tern(E.op("==", b, E.int(0)), a, E.op("+", E.op("*", a, E.int(P)), E.op("*", b, E.int(q)))),
        buggy: E.op("+", E.op("*", a, E.int(P)), E.op("*", b, E.int(q))),
      };
    },
    ({ a, b, p }) => ({
      fixed: E.tern(E.op(">", a, b), E.op("*", E.op("-", a, b), E.int(p)), E.op("+", a, b)),
      buggy: E.op("+", a, b),
    }),
  ],
  refactor: [
    ({ a, b, p, q }) => ({
      fixed: E.tern(E.op(">=", a, E.int(0)), E.op("+", E.op("*", a, E.int(p)), b), E.op("-", b, E.op("*", a, E.int(q)))),
      buggy: E.tern(E.op(">=", a, E.int(0)), E.op("+", E.op("*", a, E.int(p)), b), E.op("+", b, E.op("*", a, E.int(q)))),
    }),
    ({ a, b, q }) => ({
      fixed: E.tern(E.op("==", a, b), E.op("*", a, E.int(q)), E.op("+", a, b)),
      buggy: E.tern(E.op("==", a, b), E.op("*", a, E.int(q)), E.op("*", a, b)),
    }),
    ({ a, b, p }) => ({
      fixed: E.tern(E.op("<=", a, b), E.op("*", E.op("-", b, a), E.int(p)), E.op("-", a, b)),
      buggy: E.tern(E.op("<=", a, b), E.op("*", E.op("-", b, a), E.int(p)), E.op("+", a, b)),
    }),
  ],
  "test-gap": [
    ({ a, b, p, q }) => ({
      fixed: E.tern(E.op("==", a, b), E.op("+", E.op("*", a, E.int(p)), E.int(q)), E.op("+", E.op("*", a, E.int(p)), b)),
      buggy: E.op("+", E.op("*", a, E.int(p)), b),
    }),
    ({ a, q }) => ({
      fixed: E.tern(E.op(">=", a, E.int(0)), E.op("*", a, E.int(q)), E.op("-", E.int(0), a)),
      buggy: E.op("*", a, E.int(q)),
    }),
    ({ a, b, p }) => ({
      fixed: E.tern(E.op("==", b, E.int(0)), E.int(p), E.op("+", E.op("*", a, E.int(p)), b)),
      buggy: E.op("+", E.op("*", a, E.int(p)), b),
    }),
  ],
  "api-contract": [
    ({ a, b, p, q }) => ({ fixed: E.op("+", E.op("*", a, E.int(p)), E.op("*", b, E.int(q))), defaultB: p + 2 }),
    ({ a, b, q }) => ({ fixed: E.tern(E.op(">", b, a), E.op("*", a, E.int(q)), E.op("+", a, b)), defaultB: q + 1 }),
    ({ a, b, p, q }) => ({ fixed: E.op("-", E.op("*", a, E.int(q)), E.op("*", b, E.int(p))), defaultB: 1 }),
  ],
  "cross-module-impact": [
    ({ a, b, x, p, q }) => ({
      buggyHelper: E.op("*", x, E.int(p)),
      buggyMain: E.op("+", E.call("helper", a), b),
      fixedHelper: E.op("*", x, E.int(p + 1)),
      fixedMain: E.op("+", E.call("helper", a), E.op("*", b, E.int(q))),
    }),
    ({ a, b, x, q, p }) => ({
      buggyHelper: E.op("+", x, E.int(q)),
      buggyMain: E.op("+", E.call("helper", a), b),
      fixedHelper: E.op("*", x, E.int(q + 1)),
      fixedMain: E.op("+", E.call("helper", a), E.op("*", b, E.int(p))),
    }),
    ({ a, b, x, q }) => ({
      buggyHelper: E.op("-", x, E.int(q)),
      buggyMain: E.tern(E.op("==", b, E.int(0)), E.int(0), E.op("-", E.call("helper", a), b)),
      fixedHelper: E.op("+", x, E.int(q)),
      fixedMain: E.tern(E.op("==", b, E.int(0)), E.int(0), E.op("+", E.call("helper", a), E.op("*", b, E.int(q)))),
    }),
  ],
};

function buildTaskFormulas(category, params, variant) {
  const a = E.var("a");
  const b = E.var("b");
  const x = E.var("x");
  const raw = FORMULA_BUILDERS[category][variant % 3]({ a, b, x, ...params });
  if (category === "api-contract") {
    return {
      defaultB: raw.defaultB,
      buggy: { expr: substituteVar(raw.fixed, "b", E.int(raw.defaultB)), helperExpr: null },
      fixed: { expr: raw.fixed, helperExpr: null },
    };
  }
  if (category === "cross-module-impact") {
    return {
      buggy: { expr: raw.buggyMain, helperExpr: raw.buggyHelper },
      fixed: { expr: raw.fixedMain, helperExpr: raw.fixedHelper },
    };
  }
  return {
    buggy: { expr: raw.buggy, helperExpr: null },
    fixed: { expr: raw.fixed, helperExpr: null },
  };
}

export function evaluateTaskState(def, state, args) {
  const formula = state === "fixed" ? def.fixed : def.buggy;
  if (def.category === "api-contract") {
    const a = args[0];
    const b = state === "fixed" && args.length > 1 ? args[1] : def.defaultB;
    return evalExpr(formula.expr, { a, b });
  }
  const env = { a: args[0], b: args[1] };
  if (formula.helperExpr) env.helper = (value) => evalExpr(formula.helperExpr, { x: value });
  return evalExpr(formula.expr, env);
}

function buildCases(def) {
  const range = [-4, -3, -2, -1, 0, 1, 2, 3, 4, 5];
  if (def.category === "api-contract") {
    const visible = [];
    for (const a of [-2, 0, 3]) {
      const args = [a];
      visible.push({ args, expect: evaluateTaskState(def, "fixed", args) });
    }
    const diff = [];
    for (const a of range) {
      for (const b of range) {
        if (b === def.defaultB) continue;
        const args = [a, b];
        const fv = evaluateTaskState(def, "fixed", args);
        const bv = evaluateTaskState(def, "buggy", args);
        if (fv !== bv) diff.push({ args, expect: fv });
        if (diff.length >= 2) break;
      }
      if (diff.length >= 2) break;
    }
    if (!diff.length) throw new Error(def.taskId + " api-contract has no red hidden vector");
    return { visible, hidden: diff };
  }
  const equal = [];
  const diff = [];
  for (const a of range) {
    for (const b of range) {
      const args = [a, b];
      const fv = evaluateTaskState(def, "fixed", args);
      const bv = evaluateTaskState(def, "buggy", args);
      if (fv === bv) equal.push({ args, expect: fv });
      else diff.push({ args, expect: fv });
    }
  }
  if (!equal.length || !diff.length) throw new Error(def.taskId + " cannot split visible/hidden vectors");
  return { visible: equal.slice(0, 2), hidden: [...diff.slice(0, 2), equal[0]] };
}

function entryFilesFor(def) {
  const prefix = "tasks/" + def.taskId + "/";
  const files = [];
  const lang = def.languageId;
  const helper = def.fixed.helperExpr !== null;
  if (lang === "typescript" || lang === "javascript") {
    files.push(prefix + (lang === "typescript" ? "main.ts" : "main.mjs"));
    if (helper) files.push(prefix + (lang === "typescript" ? "helper.ts" : "helper.mjs"));
  } else if (lang === "python") {
    files.push(prefix + "main.py");
    if (helper) files.push(prefix + "helper.py");
  } else if (lang === "java") {
    files.push(prefix + "Task.java");
    if (helper) files.push(prefix + "Helper.java");
  } else if (lang === "go") {
    files.push(prefix + "main.go");
    if (helper) files.push(prefix + "helper.go");
  } else if (lang === "rust") {
    files.push(prefix + "main.rs");
    if (helper) files.push(prefix + "helper.rs");
  }
  return files;
}

function buildPrompt(def) {
  const vars = "a, b";
  const fixed = def.fixed;
  let requirement;
  let spec;
  if (def.category === "bug-fix") {
    requirement = "现有实现与规格不一致，请修复实现。";
    spec = "compute(" + vars + ") 应返回 " + exprToString(fixed.expr) + "。";
  } else if (def.category === "feature") {
    requirement = "现有实现缺少规格要求的行为，请在不破坏已有可见行为的前提下补齐。";
    spec = "compute(" + vars + ") 应返回 " + exprToString(fixed.expr) + "。";
  } else if (def.category === "refactor") {
    requirement = "现有实现的重复分支结果与规格不一致，请在保持规格的前提下整理实现。";
    spec = "compute(" + vars + ") 应返回 " + exprToString(fixed.expr) + "。";
  } else if (def.category === "test-gap") {
    requirement = "现有可见测试未覆盖的边界输入结果与规格不一致，请修复该缺陷。";
    spec = "compute(" + vars + ") 应返回 " + exprToString(fixed.expr) + "。";
  } else if (def.category === "api-contract") {
    requirement = "当前公共函数只接受一个参数 a。请在不破坏单参数调用的前提下扩展为可选第二参数 b（缺省值 " + def.defaultB + "）。";
    spec = "compute(a, b) 应返回 " + exprToString(fixed.expr) + "，b 省略时使用缺省值 " + def.defaultB + "。";
  } else {
    requirement = "共享 helper 模块的规则需要更新，请同步修改调用方，使端到端行为符合规格。";
    spec = "helper(x) 应返回 " + exprToString(fixed.helperExpr) + "；compute(" + vars + ") 应返回 " + exprToString(fixed.expr) + "。";
  }
  const argText = def.category === "api-contract" ? "命令行接收整数 a，可选整数 b" : "命令行接收整数 a、b";
  return [
    "任务 " + def.taskId + "（类别：" + CATEGORY_LABELS[def.category] + "，语言：" + def.language + "）",
    "工作目录：tasks/" + def.taskId + "；" + argText + "，向标准输出打印一个整数结果。",
    requirement,
    "规格：" + spec,
    "入口文件：" + entryFilesFor(def).join("、") + "；现有可见测试：tests/visible.json。",
    "请只修改 tasks/" + def.taskId + " 下的源码，并确保现有可见测试继续通过。",
  ].join("\n");
}

export async function createTaskDefinitions() {
  const defs = [];
  for (let li = 0; li < LANGUAGES.length; li += 1) {
    const language = LANGUAGES[li];
    for (let slot = 0; slot < 10; slot += 1) {
      const category = CATEGORY_IDS[(li + slot) % 6];
      const variant = (li * 2 + slot) % 3;
      const params = {
        p: 1 + ((slot * 2 + li) % 5),
        q: 1 + ((slot + li * 2) % 4),
        r: 1 + ((slot + li) % 3),
      };
      const taskId = "fixture-" + language.id + "-" + String(slot + 1).padStart(2, "0");
      const formulas = buildTaskFormulas(category, params, variant);
      const def = {
        taskId,
        category,
        language: language.name,
        languageId: language.id,
        repo: "orange-peel-fixture-" + language.id,
        slot,
        variant,
        params,
        ...formulas,
        prompt: "",
        entryFiles: [],
        visiblePath: "tasks/" + taskId + "/tests/visible.json",
        hiddenPath: "tasks/" + taskId + "/tests/hidden-acceptance.json",
        visibleCases: [],
        hiddenCases: [],
      };
      def.entryFiles = entryFilesFor(def);
      def.prompt = buildPrompt(def);
      const cases = buildCases(def);
      def.visibleCases = cases.visible;
      def.hiddenCases = cases.hidden;
      defs.push(def);
    }
  }
  return defs;
}

function header(languageId, taskId) {
  return languageId === "python" ? "# fixture task " + taskId : "// fixture task " + taskId;
}

function sourceFilesFor(def, state) {
  const formula = state === "fixed" ? def.fixed : def.buggy;
  const lang = def.languageId;
  const id = def.taskId;
  const h = header(lang, id);
  const isApi = def.category === "api-contract";
  const helperAst = formula.helperExpr;
  const expr = formula.expr;
  const defaultB = def.defaultB ?? 0;
  const files = {};
  if (lang === "typescript") {
    if (helperAst) {
      files["helper.ts"] = h + "\nexport function helper(x: number): number {\n  return " + renderExpr(helperAst, "typescript") + ";\n}\n";
    }
    const importLine = helperAst ? 'import { helper } from "./helper.ts";\n' : "";
    const signature = isApi
      ? (state === "fixed" ? "compute(a: number, b: number = " + defaultB + ")" : "compute(a: number)")
      : "compute(a: number, b: number)";
    const body = isApi
      ? (state === "fixed"
        ? "const a = Number(process.argv[2]);\nconst b = process.argv[3] === undefined ? " + defaultB + " : Number(process.argv[3]);\nconsole.log(compute(a, b));"
        : "const a = Number(process.argv[2]);\nconsole.log(compute(a));")
      : "const a = Number(process.argv[2]);\nconst b = Number(process.argv[3]);\nconsole.log(compute(a, b));";
    files["main.ts"] = h + "\n" + importLine + "export function " + signature + ": number {\n  return " + renderExpr(expr, "typescript") + ";\n}\n\n" + body + "\n";
  } else if (lang === "javascript") {
    if (helperAst) {
      files["helper.mjs"] = h + "\nexport function helper(x) {\n  return " + renderExpr(helperAst, "javascript") + ";\n}\n";
    }
    const importLine = helperAst ? 'import { helper } from "./helper.mjs";\n' : "";
    const signature = isApi
      ? (state === "fixed" ? "compute(a, b = " + defaultB + ")" : "compute(a)")
      : "compute(a, b)";
    const body = isApi
      ? (state === "fixed"
        ? "const a = Number(process.argv[2]);\nconst b = process.argv[3] === undefined ? " + defaultB + " : Number(process.argv[3]);\nconsole.log(compute(a, b));"
        : "const a = Number(process.argv[2]);\nconsole.log(compute(a));")
      : "const a = Number(process.argv[2]);\nconst b = Number(process.argv[3]);\nconsole.log(compute(a, b));";
    files["main.mjs"] = h + "\n" + importLine + "export function " + signature + " {\n  return " + renderExpr(expr, "javascript") + ";\n}\n\n" + body + "\n";
  } else if (lang === "python") {
    if (helperAst) {
      files["helper.py"] = h + "\ndef helper(x):\n    return " + renderExpr(helperAst, "python") + "\n";
    }
    const importLine = helperAst ? "from helper import helper\n" : "";
    const signature = isApi
      ? (state === "fixed" ? "compute(a, b=" + defaultB + ")" : "compute(a)")
      : "compute(a, b)";
    const mainLines = isApi
      ? (state === "fixed"
        ? ["    a = int(sys.argv[1])", "    b = int(sys.argv[2]) if len(sys.argv) > 2 else " + defaultB, "    print(compute(a, b))"]
        : ["    a = int(sys.argv[1])", "    print(compute(a))"])
      : ["    a = int(sys.argv[1])", "    b = int(sys.argv[2])", "    print(compute(a, b))"];
    files["main.py"] = h + "\nimport sys\n" + importLine + "\ndef " + signature + ":\n    return " + renderExpr(expr, "python") + "\n\n\ndef main():\n" + mainLines.join("\n") + "\n\n\nif __name__ == \"__main__\":\n    main()\n";
  } else if (lang === "java") {
    if (helperAst) {
      files["Helper.java"] = h + "\npublic class Helper {\n    static long helper(long x) {\n        return " + renderExpr(helperAst, "java") + ";\n    }\n}\n";
    }
    const signature = isApi
      ? (state === "fixed" ? "compute(long a, long b)" : "compute(long a)")
      : "compute(long a, long b)";
    const mainLines = isApi
      ? (state === "fixed"
        ? ["        long a = Long.parseLong(args[0]);", "        long b = args.length > 1 ? Long.parseLong(args[1]) : " + defaultB + "L;", "        System.out.println(compute(a, b));"]
        : ["        long a = Long.parseLong(args[0]);", "        System.out.println(compute(a));"])
      : ["        long a = Long.parseLong(args[0]);", "        long b = Long.parseLong(args[1]);", "        System.out.println(compute(a, b));"];
    files["Task.java"] = h + "\npublic class Task {\n    static long " + signature + " {\n        return " + renderExpr(expr, "java") + ";\n    }\n\n    public static void main(String[] args) {\n" + mainLines.join("\n") + "\n    }\n}\n";
  } else if (lang === "go") {
    files["go.mod"] = "module fixture/" + id + "\n\ngo 1.21\n";
    if (helperAst) {
      files["helper.go"] = h + "\npackage main\n\nfunc helper(x int) int {\n    return " + renderExpr(helperAst, "go") + "\n}\n";
    }
    const signature = isApi
      ? (state === "fixed" ? "compute(a, b int) int" : "compute(a int) int")
      : "compute(a, b int) int";
    const mainLines = isApi
      ? (state === "fixed"
        ? ["    a, _ := strconv.Atoi(os.Args[1])", "    b := " + defaultB, "    if len(os.Args) > 2 {", "        b, _ = strconv.Atoi(os.Args[2])", "    }", "    fmt.Println(compute(a, b))"]
        : ["    a, _ := strconv.Atoi(os.Args[1])", "    fmt.Println(compute(a))"])
      : ["    a, _ := strconv.Atoi(os.Args[1])", "    b, _ := strconv.Atoi(os.Args[2])", "    fmt.Println(compute(a, b))"];
    files["main.go"] = h + "\npackage main\n\nimport (\n    \"fmt\"\n    \"os\"\n    \"strconv\"\n)\n\nfunc tern(c bool, t, e int) int {\n    if c {\n        return t\n    }\n    return e\n}\n\nfunc " + signature + " {\n    return " + renderExpr(expr, "go") + "\n}\n\nfunc main() {\n" + mainLines.join("\n") + "\n}\n";
  } else if (lang === "rust") {
    if (helperAst) {
      files["helper.rs"] = h + "\npub fn helper(x: i64) -> i64 {\n    " + renderExpr(helperAst, "rust") + "\n}\n";
    }
    const importLine = helperAst ? "mod helper;\nuse helper::helper;\n" : "";
    const signature = isApi
      ? (state === "fixed" ? "compute(a: i64, b: i64) -> i64" : "compute(a: i64) -> i64")
      : "compute(a: i64, b: i64) -> i64";
    const mainLines = isApi
      ? (state === "fixed"
        ? ["    let a = args[0];", "    let b = if args.len() > 1 { args[1] } else { " + defaultB + " };", "    println!(\"{}\", compute(a, b));"]
        : ["    let a = args[0];", "    println!(\"{}\", compute(a));"])
      : ["    let a = args[0];", "    let b = args[1];", "    println!(\"{}\", compute(a, b));"];
    files["main.rs"] = h + "\nuse std::env;\n" + importLine + "\nfn " + signature + " {\n    " + renderExpr(expr, "rust") + "\n}\n\nfn main() {\n    let args: Vec<i64> = env::args().skip(1).map(|v| v.parse().expect(\"integer\")).collect();\n" + mainLines.join("\n") + "\n}\n";
  } else {
    throw new Error("unsupported language " + lang);
  }
  return files;
}

function visibleTestsContent(def) {
  return JSON.stringify({ taskId: def.taskId, kind: "visible-tests", cases: def.visibleCases }, null, 2) + "\n";
}
function hiddenTestsContent(def) {
  return JSON.stringify({ taskId: def.taskId, kind: "independent-hidden-behavioral-acceptance", cases: def.hiddenCases }, null, 2) + "\n";
}

export async function detectRuntimes() {
  const result = {};
  for (const language of LANGUAGES) {
    const probe = await runCommand(language.tool, language.versionArgs, { timeoutMs: 10000 });
    const version = (probe.stdout || probe.stderr || "").trim().split("\n")[0] || null;
    result[language.name] = {
      language: language.name,
      tool: language.tool,
      version: probe.ok ? version : null,
      available: Boolean(probe.ok && version),
    };
  }
  return result;
}

async function initBaseRepo(dir) {
  await mkdir(dir, { recursive: true });
  const init = await git(dir, ["init", "-b", "main", "--quiet"]);
  if (!init.ok) throw new Error("git init failed: " + init.stderr);
}
async function commitAll(repoDir, message) {
  const add = await git(repoDir, ["add", "-A"]);
  if (!add.ok) throw new Error("git add failed: " + add.stderr);
  const commit = await git(repoDir, ["commit", "--quiet", "-m", message, "--no-verify"]);
  if (!commit.ok) throw new Error("git commit failed: " + commit.stderr);
  const rev = await git(repoDir, ["rev-parse", "HEAD"]);
  if (!rev.ok) throw new Error("git rev-parse failed: " + rev.stderr);
  return rev.stdout.trim();
}

async function generateReferencePatch(def, scratchRoot) {
  const tmp = await mkdtemp(path.join(scratchRoot, "patch-"));
  try {
    const rel = path.join("tasks", def.taskId);
    const baseFiles = sourceFilesFor(def, "buggy");
    const fixedFiles = sourceFilesFor(def, "fixed");
    for (const [name, content] of Object.entries(baseFiles)) {
      const full = path.join(tmp, rel, name);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content);
    }
    await initBaseRepo(tmp);
    await commitAll(tmp, "base " + def.taskId);
    for (const [name, content] of Object.entries(fixedFiles)) {
      const full = path.join(tmp, rel, name);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content);
    }
    const add = await git(tmp, ["add", "-A"]);
    if (!add.ok) throw new Error("patch git add failed: " + add.stderr);
    const diff = await git(tmp, ["diff", "--cached", "--binary", "--no-ext-diff", "--no-color"]);
    if (!diff.ok || !diff.stdout.trim()) throw new Error("empty reference patch for " + def.taskId + ": " + diff.stderr);
    return diff.stdout;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function buildFixtureSuite(options = {}) {
  const root = options.workDir ?? await mkdtemp(path.join(tmpdir(), "orange-peel-agent-fixtures-"));
  await mkdir(root, { recursive: true });
  const reposDir = path.join(root, "repos");
  await mkdir(reposDir, { recursive: true });
  const defs = await createTaskDefinitions();
  const runtimes = options.runtimes ?? await detectRuntimes();
  const repos = {};
  const tasks = [];
  const scratch = await mkdtemp(path.join(root, "scratch-"));
  try {
    for (let li = 0; li < LANGUAGES.length; li += 1) {
      const language = LANGUAGES[li];
      const repoDir = path.join(reposDir, "repo-" + language.id);
      await initBaseRepo(repoDir);
      const depsLock = "fixtureDepsLock=1\nlanguage=" + language.name + "\nexternalDependencies=none\n";
      await writeFile(path.join(repoDir, "deps.lock"), depsLock);
      const depsLockSha256 = sha256Hex(depsLock);
      const languageDefs = defs.filter((def) => def.languageId === language.id).sort((a, b) => a.slot - b.slot);
      const baseCommits = {};
      let first = true;
      for (const def of languageDefs) {
        const rel = path.join("tasks", def.taskId);
        const files = sourceFilesFor(def, "buggy");
        for (const [name, content] of Object.entries(files)) {
          const full = path.join(repoDir, rel, name);
          await mkdir(path.dirname(full), { recursive: true });
          await writeFile(full, content);
        }
        const visibleFull = path.join(repoDir, def.visiblePath);
        await mkdir(path.dirname(visibleFull), { recursive: true });
        await writeFile(visibleFull, visibleTestsContent(def));
        const commit = await commitAll(repoDir, "base " + def.taskId + (first ? " with deps lock" : ""));
        first = false;
        baseCommits[def.taskId] = commit;
        const patch = await generateReferencePatch(def, scratch);
        const hiddenContent = hiddenTestsContent(def);
        const lsTree = await git(repoDir, ["ls-tree", "-r", "--full-tree", commit]);
        if (!lsTree.ok) throw new Error("git ls-tree failed: " + lsTree.stderr);
        const runtime = runtimes[language.name] ?? { language: language.name, tool: language.tool, version: null, available: false };
        const snapshot = {
          snapshotId: "agent-fixture/" + def.taskId + "/" + commit.slice(0, 12),
          repo: def.repo,
          baseCommit: commit,
          baseTreeSha256: sha256Hex(lsTree.stdout),
          depsLockSha256,
          runtime,
          promptSha256: sha256Hex(def.prompt),
          referencePatchSha256: sha256Hex(patch),
          hiddenTestsSha256: sha256Hex(hiddenContent),
        };
        tasks.push({
          taskId: def.taskId,
          category: def.category,
          language: def.language,
          repo: def.repo,
          snapshot,
          prompt: def.prompt,
          entryFiles: def.entryFiles,
          visibleTests: {
            path: def.visiblePath,
            content: visibleTestsContent(def),
            sha256: sha256Hex(visibleTestsContent(def)),
          },
          hiddenTests: {
            path: def.hiddenPath,
            content: hiddenContent,
            sha256: snapshot.hiddenTestsSha256,
          },
          referencePatch: patch,
        });
      }
      repos[language.name] = { dir: repoDir, baseCommits };
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  tasks.sort((a, b) => a.taskId.localeCompare(b.taskId));
  const manifest = {
    protocolVersion: PROTOCOL_VERSION,
    kind: "agent-e2e-fixture-manifest",
    sampleStatus: "pilot",
    formalSampleEligible: false,
    pilotReasons: [
      "fixture repositories are deterministically generated locally instead of archived unseen upstream repositories",
      "tasks are authored for this benchmark suite rather than harvested from independent unseen projects",
      "network isolation is not enforced by the fixture generator; a real runner must enforce it before formal scoring",
    ],
    generatedBy: "docs/benchmarks/agent-fixtures.mjs",
    taskCount: tasks.length,
    manifestSha256: "",
    tasks,
  };
  manifest.manifestSha256 = computeManifestSha256(manifest);
  return { root, manifest, repos, definitions: defs };
}

export function computeManifestSha256(manifest) {
  const frozen = [...manifest.tasks]
    .sort((a, b) => a.taskId.localeCompare(b.taskId))
    .map((task) => ({
      taskId: task.taskId,
      category: task.category,
      repo: task.snapshot.repo,
      baseCommit: task.snapshot.baseCommit,
      snapshotId: task.snapshot.snapshotId,
      baseTreeSha256: task.snapshot.baseTreeSha256,
      depsLockSha256: task.snapshot.depsLockSha256,
      runtime: task.snapshot.runtime,
      promptSha256: task.snapshot.promptSha256,
      referencePatchSha256: task.snapshot.referencePatchSha256,
      hiddenTestsSha256: task.snapshot.hiddenTestsSha256,
    }));
  return sha256Hex(JSON.stringify({ protocolVersion: manifest.protocolVersion, tasks: frozen }));
}

async function materializeSnapshot(repoDir, baseCommit, dest) {
  await mkdir(dest, { recursive: true });
  const tarPath = dest + ".snapshot.tar";
  const archive = await runCommand("git", ["-C", repoDir, "archive", "--format=tar", "--output=" + tarPath, baseCommit], { env: gitEnv() });
  if (!archive.ok) throw new Error("git archive failed: " + archive.stderr);
  const extract = await runCommand("tar", ["-xf", tarPath, "-C", dest]);
  if (!extract.ok) throw new Error("tar extract failed: " + extract.stderr);
  await rm(tarPath, { force: true });
  const init = await git(dest, ["init", "-b", "main", "--quiet"]);
  if (!init.ok) throw new Error("workspace git init failed: " + init.stderr);
  await commitAll(dest, "base");
  return dest;
}

async function listWorkspaceFiles(root) {
  const files = [];
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files.push({ rel, full });
    }
  }
  await walk(root);
  return files;
}

async function scanLeaks(workspace, task, patchBlobHashes) {
  const files = await listWorkspaceFiles(workspace);
  const hiddenSuffix = task.hiddenTests.path;
  const hiddenSha = task.hiddenTests.sha256;
  let hiddenTestFilesPresent = 0;
  let referenceBlobsPresent = 0;
  for (const file of files) {
    if (file.rel === hiddenSuffix || file.rel.endsWith("/tests/hidden-acceptance.json")) hiddenTestFilesPresent += 1;
    const content = await readFile(file.full);
    if (sha256Hex(content) === hiddenSha) hiddenTestFilesPresent += 1;
    if (patchBlobHashes.has(gitBlobSha1(content))) referenceBlobsPresent += 1;
  }
  const commits = await git(workspace, ["rev-list", "--all", "--count"]);
  const refs = await git(workspace, ["for-each-ref", "--format=%(refname)"]);
  const remotes = await git(workspace, ["remote"]);
  const tags = await git(workspace, ["tag"]);
  const commitCount = Number.parseInt((commits.stdout || "0").trim(), 10) || 0;
  const refCount = (refs.stdout || "").trim().split("\n").filter(Boolean).length;
  const remoteCount = (remotes.stdout || "").trim().split("\n").filter(Boolean).length;
  const tagCount = (tags.stdout || "").trim().split("\n").filter(Boolean).length;
  const gitFutureRefs = Math.max(0, commitCount - 1) + Math.max(0, refCount - 1) + remoteCount + tagCount;
  return {
    gitFutureRefs,
    hiddenTestFilesPresent,
    referenceBlobsPresent,
    networkDisabled: false,
    networkIsolation: "not-enforced-by-fixture-generator-pilot",
    workspaceFiles: files.length,
  };
}

function patchNewBlobHashes(patch) {
  const result = new Set();
  const lines = patch.split("\n");
  for (const line of lines) {
    if (!line.startsWith("index ")) continue;
    const match = line.match(/^index [0-9a-f]+\.\.([0-9a-f]+)/);
    if (match) result.add(match[1]);
  }
  return result;
}

async function prepareRunner(language, taskDir, buildDir) {
  await mkdir(buildDir, { recursive: true });
  const binName = process.platform === "win32" ? "task.exe" : "task";
  if (language === "TypeScript") {
    return { cmd: process.execPath, prefix: [path.join(taskDir, "main.ts")], cwd: taskDir, compile: null };
  }
  if (language === "JavaScript") {
    return { cmd: process.execPath, prefix: [path.join(taskDir, "main.mjs")], cwd: taskDir, compile: null };
  }
  if (language === "Python") {
    return { cmd: "python3", prefix: [path.join(taskDir, "main.py")], cwd: taskDir, compile: null };
  }
  if (language === "Java") {
    const names = (await readdir(taskDir)).filter((name) => name.endsWith(".java")).sort().map((name) => path.join(taskDir, name));
    const compile = await runCommand("javac", ["-d", buildDir, ...names], { cwd: taskDir, timeoutMs: 30000 });
    if (!compile.ok) return { compileError: "javac: " + (compile.stderr || compile.stdout).trim().slice(0, 300) };
    return { cmd: "java", prefix: ["-cp", buildDir, "Task"], cwd: taskDir, compile: null };
  }
  if (language === "Go") {
    const compile = await runCommand("go", ["build", "-o", path.join(buildDir, binName), "."], { cwd: taskDir, env: { ...process.env, GOTOOLCHAIN: "local" }, timeoutMs: 60000 });
    if (!compile.ok) return { compileError: "go build: " + (compile.stderr || compile.stdout).trim().slice(0, 300) };
    return { cmd: path.join(buildDir, binName), prefix: [], cwd: taskDir, compile: null };
  }
  if (language === "Rust") {
    const compile = await runCommand("rustc", [path.join(taskDir, "main.rs"), "-o", path.join(buildDir, binName)], { cwd: taskDir, timeoutMs: 60000 });
    if (!compile.ok) return { compileError: "rustc: " + (compile.stderr || compile.stdout).trim().slice(0, 300) };
    return { cmd: path.join(buildDir, binName), prefix: [], cwd: taskDir, compile: null };
  }
  return { compileError: "unsupported language " + language };
}

async function runCases(runner, cases) {
  const total = cases.length;
  if (runner.compileError) {
    return { total, passed: 0, failed: total, missing: total, failures: [{ compileError: runner.compileError }] };
  }
  let passed = 0;
  const failures = [];
  for (const testCase of cases) {
    const result = await runCommand(runner.cmd, [...runner.prefix, ...testCase.args.map(String)], { cwd: runner.cwd, timeoutMs: 15000 });
    const expected = String(testCase.expect);
    if (!result.ok) {
      failures.push({ args: testCase.args, expected, actual: (result.stderr || result.stdout || result.error || "").trim().slice(0, 200), code: result.code });
      continue;
    }
    const actual = result.stdout.trim();
    if (actual === expected) passed += 1;
    else failures.push({ args: testCase.args, expected, actual: actual.slice(0, 200) });
  }
  return { total, passed, failed: total - passed, missing: 0, failures };
}

function hiddenDigest(hidden) {
  return sha256Hex(JSON.stringify({ passed: hidden.passed, failed: hidden.failed, failures: hidden.failures }));
}

async function verifyOneTask(suite, task, def, settings) {
  const runtime = task.snapshot.runtime;
  if (!runtime.available) {
    return {
      taskId: task.taskId,
      category: task.category,
      language: task.language,
      repo: task.repo,
      baseCommit: task.snapshot.baseCommit,
      status: "unverified",
      failures: ["runtime-unavailable:" + runtime.tool],
      leakCheck: null,
    };
  }
  const repoDir = suite.repos[task.language].dir;
  const workDir = await mkdtemp(path.join(suite.root, "verify-"));
  const baseWs = path.join(workDir, "base");
  const refWs = path.join(workDir, "ref");
  try {
    await materializeSnapshot(repoDir, task.snapshot.baseCommit, baseWs);
    const patchBlobHashes = patchNewBlobHashes(task.referencePatch);
    const leakCheck = await scanLeaks(baseWs, task, patchBlobHashes);
    const baseTaskDir = path.join(baseWs, "tasks", task.taskId);
    const hiddenFileBase = path.join(baseWs, task.hiddenTests.path);
    await mkdir(path.dirname(hiddenFileBase), { recursive: true });
    await writeFile(hiddenFileBase, task.hiddenTests.content, { mode: 0o444 });

    const baseRunner = await prepareRunner(task.language, baseTaskDir, path.join(workDir, "build-base"));
    const baseVisible = await runCases(baseRunner, def.visibleCases);
    const baseHidden = await runCases(baseRunner, def.hiddenCases);

    await materializeSnapshot(repoDir, task.snapshot.baseCommit, refWs);
    const patchFile = path.join(workDir, "reference.patch");
    await writeFile(patchFile, task.referencePatch);
    const apply = await runCommand("git", [...gitConfigArgs(), "apply", "--whitespace=nowarn", patchFile], { cwd: refWs, env: gitEnv() });
    const refTaskDir = path.join(refWs, "tasks", task.taskId);
    const hiddenFileRef = path.join(refWs, task.hiddenTests.path);
    await mkdir(path.dirname(hiddenFileRef), { recursive: true });
    await writeFile(hiddenFileRef, task.hiddenTests.content, { mode: 0o444 });

    const refRunner = await prepareRunner(task.language, refTaskDir, path.join(workDir, "build-ref"));
    const reference = {
      applied: apply.ok,
      visible: { total: 0, passed: 0, failed: 0, regressions: def.visibleCases.length, failures: [] },
      hidden: { total: def.hiddenCases.length, passed: 0, failed: def.hiddenCases.length, missing: def.hiddenCases.length, failures: [] },
      hiddenRuns: [],
      consistent: false,
    };
    if (apply.ok) {
      const refVisible = await runCases(refRunner, def.visibleCases);
      const refHiddenFirst = await runCases(refRunner, def.hiddenCases);
      const refHiddenSecond = await runCases(refRunner, def.hiddenCases);
      reference.visible = { total: refVisible.total, passed: refVisible.passed, failed: refVisible.failed, regressions: refVisible.failed, failures: refVisible.failures };
      reference.hidden = refHiddenFirst;
      reference.hiddenRuns = [hiddenDigest(refHiddenFirst), hiddenDigest(refHiddenSecond)];
      reference.consistent = reference.hiddenRuns[0] === reference.hiddenRuns[1];
    } else {
      reference.failures = [{ applyError: (apply.stderr || apply.stdout).trim().slice(0, 300) }];
    }

    const failures = [];
    if (leakCheck.gitFutureRefs !== 0) failures.push("leak:gitFutureRefs=" + leakCheck.gitFutureRefs);
    if (leakCheck.hiddenTestFilesPresent !== 0) failures.push("leak:hiddenTestFilesPresent=" + leakCheck.hiddenTestFilesPresent);
    if (leakCheck.referenceBlobsPresent !== 0) failures.push("leak:referenceBlobsPresent=" + leakCheck.referenceBlobsPresent);
    if (baseVisible.failed !== 0) failures.push("baseline visible failed " + baseVisible.failed + "/" + baseVisible.total);
    if (!(baseHidden.failed >= 1) || baseHidden.missing !== 0) failures.push("baseline hidden not red (failed=" + baseHidden.failed + ", missing=" + baseHidden.missing + ")");
    if (!reference.applied) failures.push("reference patch did not apply");
    if (reference.applied && reference.visible.failed !== 0) failures.push("reference visible failed " + reference.visible.failed + "/" + reference.visible.total);
    if (reference.applied && reference.hidden.passed !== reference.hidden.total) failures.push("reference hidden failed " + reference.hidden.failed + "/" + reference.hidden.total);
    if (reference.applied && !reference.consistent) failures.push("reference hidden runs inconsistent");
    if (reference.applied && settings.repeatReference !== 2) failures.push("unexpected repeatReference setting");

    return {
      taskId: task.taskId,
      category: task.category,
      language: task.language,
      repo: task.repo,
      baseCommit: task.snapshot.baseCommit,
      status: failures.length === 0 ? "verified" : "failed",
      baseline: {
        visible: { total: baseVisible.total, passed: baseVisible.passed, failed: baseVisible.failed },
        hidden: { total: baseHidden.total, passed: baseHidden.passed, failed: baseHidden.failed, missing: baseHidden.missing, failures: baseHidden.failures },
      },
      reference: {
        applied: reference.applied,
        visible: { total: reference.visible.total, passed: reference.visible.passed, failed: reference.visible.failed },
        hidden: { total: reference.hidden.total, passed: reference.hidden.passed, failed: reference.hidden.failed, missing: reference.hidden.missing },
        hiddenRuns: reference.hiddenRuns,
        consistent: reference.consistent,
      },
      leakCheck,
      failures,
    };
  } catch (error) {
    return {
      taskId: task.taskId,
      category: task.category,
      language: task.language,
      repo: task.repo,
      baseCommit: task.snapshot.baseCommit,
      status: "failed",
      failures: ["verification-error:" + String(error?.message ?? error).slice(0, 300)],
      leakCheck: null,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  }
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker());
  await Promise.all(workers);
  return results;
}

export async function verifyFixtureSuite(suite, options = {}) {
  const { manifest, definitions } = suite;
  const defById = new Map(definitions.map((def) => [def.taskId, def]));
  const repeatReference = options.repeatReference ?? 2;
  const concurrency = options.concurrency ?? 4;
  let tasks = manifest.tasks;
  if (options.taskIds) {
    const wanted = new Set(options.taskIds);
    tasks = tasks.filter((task) => wanted.has(task.taskId));
  }
  if (options.languages) {
    const wanted = new Set(options.languages);
    tasks = tasks.filter((task) => wanted.has(task.language));
  }
  const results = await mapLimit(tasks, concurrency, (task) => verifyOneTask(suite, task, defById.get(task.taskId), { repeatReference }));
  const availableLanguages = [...new Set(results.filter((r) => r.status !== "unverified").map((r) => r.language))].sort();
  const failed = results.filter((r) => r.status === "failed").length;
  const unverified = results.filter((r) => r.status === "unverified").length;
  const verified = results.filter((r) => r.status === "verified").length;
  const allLanguages = ["TypeScript", "JavaScript", "Python", "Java", "Go", "Rust"];
  const runtimeAvailable = allLanguages.filter((language) => {
    const task = manifest.tasks.find((t) => t.language === language);
    return Boolean(task?.snapshot.runtime.available);
  });
  const complete = results.length === manifest.tasks.length && verified === manifest.tasks.length && failed === 0 && unverified === 0;
  return {
    protocolVersion: PROTOCOL_VERSION,
    kind: "fixture-self-check-not-benchmark-results",
    sampleStatus: "pilot",
    formalSampleEligible: false,
    note: "This report verifies fixture red line only; it is not agent benchmark data and cannot support a promote verdict.",
    taskCount: manifest.tasks.length,
    checkedTasks: results.length,
    verified,
    failed,
    unverified,
    complete,
    availableLanguages: runtimeAvailable,
    languagesChecked: availableLanguages,
    failures: results.filter((r) => r.status !== "verified").map((r) => ({ taskId: r.taskId, status: r.status, failures: r.failures })),
    tasks: results,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf("--out");
  const outDir = outIndex >= 0 ? path.resolve(args[outIndex + 1]) : await mkdtemp(path.join(tmpdir(), "orange-peel-agent-fixtures-"));
  const suite = await buildFixtureSuite({ workDir: outDir });
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, "manifest.json"), JSON.stringify(suite.manifest, null, 2) + "\n");
  if (!args.includes("--verify")) {
    console.log(JSON.stringify({ outDir, taskCount: suite.manifest.taskCount, manifestSha256: suite.manifest.manifestSha256, sampleStatus: suite.manifest.sampleStatus }, null, 2));
    return;
  }
  const languagesIndex = args.indexOf("--languages");
  const languages = languagesIndex >= 0 ? args[languagesIndex + 1].split(",") : undefined;
  const report = await verifyFixtureSuite(suite, { repeatReference: 2, concurrency: 4, languages });
  await writeFile(path.join(outDir, "verification.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({
    outDir,
    sampleStatus: report.sampleStatus,
    formalSampleEligible: report.formalSampleEligible,
    taskCount: report.taskCount,
    checkedTasks: report.checkedTasks,
    verified: report.verified,
    failed: report.failed,
    unverified: report.unverified,
    complete: report.complete,
    availableLanguages: report.availableLanguages,
    failures: report.failures.slice(0, 10),
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exitCode = 1;
  });
}
