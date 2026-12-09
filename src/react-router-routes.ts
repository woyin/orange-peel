import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { helperModule, parseModule, type Expr, type ModuleInfo } from "./react-router-config.ts";
import type { FileEntry, FrameworkRoute } from "./types.ts";

const posix = path.posix;
const framework = "React Router";
const scriptExtensions = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts", ".mdx"]);
const configBasename = /^routes\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/;

type Value =
  | { type: "string"; value: string }
  | { type: "number"; value: number }
  | { type: "boolean"; value: boolean }
  | { type: "null" }
  | { type: "array"; items: Value[] }
  | { type: "object"; properties: Map<string, Value>; line: number }
  | { type: "routes"; nodes: RouteNode[] }
  | { type: "function"; body: Expr }
  | { type: "namespace"; module: string }
  | { type: "helper"; module: string; name: string }
  | { type: "unknown" };

type RouteNode = {
  path?: string;
  file?: string;
  kind: "page" | "index" | "layout" | "group";
  children: RouteNode[];
  line: number;
};

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Repository-relative path, or undefined for absolute paths, traversal, or backslashes. */
function relativePath(file: string): string | undefined {
  if (path.isAbsolute(file) || /^[A-Za-z]:[\\/]/.test(file)) return;
  let value = file.replace(/\\/g, "/");
  while (value.startsWith("./")) value = value.slice(2);
  value = value.replace(/^\/+/, "");
  if (!value || value.split("/").includes("..")) return;
  const normalized = posix.normalize(value);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return;
  return normalized;
}

function stringValue(value: Value | undefined): string | undefined {
  return value?.type === "string" ? value.value : undefined;
}

function truthy(value: Value | undefined): boolean {
  if (!value) return false;
  if (value.type === "boolean") return value.value;
  if (value.type === "number") return value.value !== 0;
  if (value.type === "string") return value.value.length > 0;
  if (value.type === "null" || value.type === "unknown") return false;
  return true;
}

function findImport(expression: Expr): string | undefined {
  switch (expression.kind) {
    case "import": {
      const specifier = expression.specifier;
      return specifier.kind === "string" ? specifier.value : undefined;
    }
    case "call": {
      for (const candidate of [expression.callee, ...expression.args]) {
        const found = findImport(candidate);
        if (found) return found;
      }
      return;
    }
    case "member":
      return findImport(expression.object);
    case "function":
      return findImport(expression.body);
    case "array": {
      for (const item of expression.items) {
        const found = findImport(item);
        if (found) return found;
      }
      return;
    }
    case "spread":
      return findImport(expression.value);
    case "object": {
      for (const entry of expression.entries) {
        const found = findImport(entry.value);
        if (found) return found;
      }
      return;
    }
    default:
      return;
  }
}

function extensionCandidates(base: string): string[] {
  const candidates = [base];
  if (!/\.[^/.]+$/.test(base)) {
    for (const extension of [".tsx", ".ts", ".jsx", ".js", ".mdx", ".mjs", ".cjs", ".mts", ".cts"]) {
      candidates.push(base + extension);
    }
    for (const extension of [".tsx", ".ts", ".jsx", ".js", ".mdx"]) candidates.push(posix.join(base, `index${extension}`));
  }
  return candidates;
}

function resolveRouteFile(specifier: string | undefined, configPath: string, known: Set<string>): string | undefined {
  if (!specifier || specifier.includes("\\") || specifier.startsWith("/")) return;
  const clean = specifier.replace(/[?#].*$/, "");
  if (!clean) return;
  const base = posix.normalize(posix.join(posix.dirname(configPath), clean));
  if (base === ".." || base.startsWith("../")) return;
  for (const candidate of extensionCandidates(base)) {
    if (known.has(candidate)) return candidate;
  }
  // The config is still a declaration: report a safe relative path even if the index is stale.
  return base;
}

function joinRoutePath(parent: string, child: string | undefined): string {
  if (child === undefined || child === "") return parent;
  const parts = [...parent.split("/"), ...child.split("/")].filter(Boolean);
  return parts.length ? `/${parts.join("/")}` : "/";
}

function normalizeRoutePath(route: string): string {
  const value = `/${route.split("/").filter(Boolean).join("/")}`;
  return value === "/" ? value : value.replace(/\/+$/, "");
}

class RouteConfigEvaluator {
  private readonly module: ModuleInfo;
  private readonly configPath: string;
  private readonly known: Set<string>;
  private readonly cache = new Map<Expr, Value>();
  private readonly visiting = new Set<Expr>();

  constructor(module: ModuleInfo, configPath: string, known: Set<string>) {
    this.module = module;
    this.configPath = configPath;
    this.known = known;
  }

  evaluate(expression: Expr): Value {
    const cached = this.cache.get(expression);
    if (cached) return cached;
    // An identifier can refer back to its own declaration through another binding.
    if (this.visiting.has(expression)) return { type: "unknown" };
    this.visiting.add(expression);
    const value = this.resolve(expression);
    this.visiting.delete(expression);
    this.cache.set(expression, value);
    return value;
  }

  private resolve(expression: Expr): Value {
    switch (expression.kind) {
      case "string": return { type: "string", value: expression.value };
      case "number": return { type: "number", value: expression.value };
      case "boolean": return { type: "boolean", value: expression.value };
      case "null": return { type: "null" };
      case "id": return this.resolveBinding(expression.name);
      case "array": {
        const items: Value[] = [];
        for (const item of expression.items) {
          const value = this.evaluate(item);
          if (value.type === "array") items.push(...value.items);
          else items.push(value);
        }
        return { type: "array", items };
      }
      case "spread": return this.evaluate(expression.value);
      case "object": return this.resolveObject(expression);
      case "member": {
        const object = this.evaluate(expression.object);
        return object.type === "namespace"
          ? { type: "helper", module: object.module, name: expression.property }
          : { type: "unknown" };
      }
      case "function": return { type: "function", body: expression.body };
      case "import": {
        const specifier = this.evaluate(expression.specifier);
        return specifier.type === "string" ? specifier : { type: "unknown" };
      }
      case "call": {
        const callee = this.evaluate(expression.callee);
        if (callee.type === "helper") return this.resolveHelper(callee.name, expression);
        if (callee.type === "function") return this.evaluate(callee.body);
        return { type: "unknown" };
      }
      default: return { type: "unknown" };
    }
  }

  private resolveBinding(name: string): Value {
    const binding = this.module.bindings.get(name);
    if (binding?.imported === "*") return { type: "namespace", module: binding.module };
    if (binding) return { type: "helper", module: binding.module, name: binding.imported };
    const variable = this.module.variables.get(name);
    return variable ? this.evaluate(variable) : { type: "unknown" };
  }

  private resolveObject(expression: Extract<Expr, { kind: "object" }>): Value {
    const properties = new Map<string, Value>();
    for (const entry of expression.entries) {
      const value = this.evaluate(entry.value);
      if (entry.key !== undefined) {
        properties.set(entry.key, value);
      } else if (value.type === "object") {
        for (const [key, item] of value.properties) properties.set(key, item);
      }
    }
    const lazy = properties.get("lazy");
    const importPath = lazy?.type === "function" ? findImport(lazy.body) : undefined;
    if (importPath) properties.set("__lazyFile", { type: "string", value: importPath });
    return { type: "object", properties, line: expression.line };
  }

  private resolveHelper(name: string, { args, line }: Extract<Expr, { kind: "call" }>): Value {
    const arg = (index: number) => args[index] ? this.evaluate(args[index]) : undefined;
    const file = (index: number) => resolveRouteFile(stringValue(arg(index)), this.configPath, this.known);
    const children = (index: number) => this.toNodes(arg(index));
    let node: RouteNode;
    switch (name) {
      case "index":
      case "layout":
        node = { kind: name, file: file(0), children: children(1), line };
        break;
      case "route":
        node = { kind: "page", path: stringValue(arg(0)), file: file(1), children: children(2), line };
        break;
      case "prefix":
      case "relative":
        node = { kind: "group", path: stringValue(arg(0)), children: children(1), line };
        break;
      default:
        return { type: "unknown" };
    }
    return { type: "routes", nodes: [node] };
  }

  toNodes(value: Value | undefined): RouteNode[] {
    if (!value) return [];
    if (value.type === "routes") return value.nodes;
    if (value.type === "array") return value.items.flatMap(item => this.toNodes(item));
    if (value.type !== "object") return [];

    const { properties, line } = value;
    if (!["path", "file", "lazy", "index", "children"].some(key => properties.has(key))) return [];
    const explicitFile = stringValue(properties.get("file"));
    const lazyImport = stringValue(properties.get("__lazyFile"));
    const file = resolveRouteFile(explicitFile ?? lazyImport, this.configPath, this.known);
    const children = this.toNodes(properties.get("children"));
    const kind = truthy(properties.get("index")) ? "index" : file ? "page" : "group";
    return [{ kind, path: stringValue(properties.get("path")), file, children, line }];
  }
}

function flatten(nodes: RouteNode[], parent: string, output: FrameworkRoute[]): void {
  for (const node of nodes) {
    const routePath = node.kind === "index" || node.kind === "layout"
      ? parent
      : joinRoutePath(parent, node.path);
    if (node.file && (node.kind === "index" || node.kind === "page")) {
      output.push({
        framework, route: normalizeRoutePath(routePath), file: node.file, line: node.line, kind: "page",
      });
    }
    flatten(node.children, routePath, output);
  }
}

function routesFromConfig(source: string, configPath: string, known: Set<string>): FrameworkRoute[] {
  const module = parseModule(source);
  if (!module.defaultExport) return [];
  const evaluator = new RouteConfigEvaluator(module, configPath, known);
  let value = evaluator.evaluate(module.defaultExport);
  if (value.type === "function") value = evaluator.evaluate(value.body);
  const output: FrameworkRoute[] = [];
  flatten(evaluator.toNodes(value), "", output);
  return output;
}

async function canonicalRoot(root: string): Promise<string | undefined> {
  try {
    return await realpath(path.resolve(root));
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
}

/** Reads an ordinary in-root regular file. Symbolic links are skipped. */
async function readConfig(root: string, file: string): Promise<string | undefined> {
  if (path.isAbsolute(file) || file.includes("\\") || file.split("/").includes("..")) return;
  const absolute = path.resolve(root, file);
  if (!inside(root, absolute)) return;
  try {
    if (!(await lstat(absolute)).isFile()) return;
    const real = await realpath(absolute);
    if (!inside(root, real)) return;
    return await readFile(real, "utf8");
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
}

/**
 * React Router v7 framework-mode routes from the app/routes.ts config.
 * Understands the @react-router/dev/routes helpers for index, nested, layout,
 * prefix, relative and lazy entries. Runtime-computed route configs are skipped.
 */
export async function reactRouterRoutes(root: string, files: FileEntry[]): Promise<FrameworkRoute[]> {
  const base = await canonicalRoot(root);
  if (!base) return [];
  const known = new Set<string>();
  const configs = new Set<string>();
  for (const entry of files) {
    const relative = relativePath(entry.path);
    if (!relative) continue;
    known.add(relative);
    if (configBasename.test(posix.basename(relative)) ||
        entry.imports?.includes(helperModule)) {
      const extension = posix.extname(relative);
      if (scriptExtensions.has(extension)) configs.add(relative);
    }
  }
  const routes: FrameworkRoute[] = [];
  for (const config of [...configs].sort()) {
    const source = await readConfig(base, config);
    if (source === undefined || !source.includes(helperModule)) continue;
    routes.push(...routesFromConfig(source, config, known));
  }
  const unique = new Map<string, FrameworkRoute>();
  for (const route of routes) {
    unique.set([route.framework, route.kind, route.route, route.file, route.line ?? 0].join("|"), route);
  }
  return [...unique.values()].sort((a, b) =>
    a.route.localeCompare(b.route) || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
}
