import type { FrameworkRoute } from "./types.ts";

function segments(path: string): string[] {
  return path.split("/").slice(1).filter(Boolean);
}

// Filesystem routes and framework decorators spell the same URL parameters differently.
function pattern(segment: string, framework: string): { type: "static" | "parameter" | "rest"; optional?: boolean; accepts?: RegExp } {
  if (/^\{[A-Za-z_]\w*\.\.\.\}$/.test(segment)) return { type: "rest", optional: true };
  if (/^(?:\[\[\.\.\.[^\]]+\]\]|\[\.\.\.[^\]]+\]|\*[^/]*|<path:[^>]+>|\{[^}]+:\s*path\}|\{\*[^}]+\}|:[^()]+\(\.\*\)[*?]?|:[^()]+[*+])$/.test(segment)) {
    const frameworkRest = /^(?:Nuxt|SvelteKit)$/.test(framework) && segment.startsWith("[...");
    return { type: "rest", optional: frameworkRest || /^(?:\[\[|\*)|(?:\(\.\*\)[*?]?|\*)$/.test(segment) };
  }
  if (/^(?:\[\[?[^\]]+\]\]?|<[^>]+>|\{[^}]+\}|:[^/]+)$/.test(segment)) {
    const converter = segment.match(/^<(int|slug|uuid):[^>]+>$/)?.[1];
    const accepts = converter === "int" ? /^\d+$/ : converter === "slug" ? /^[a-zA-Z0-9_-]+$/ :
      converter === "uuid" ? /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/ : undefined;
    return { type: "parameter", optional: /^\[\[|\?$/.test(segment), accepts };
  }
  const tokens = [...segment.matchAll(/\[\[\w+\]\]|\[[\w=]+\]|\{\w+\}/g)];
  if (tokens.length) {
    const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const fragments = ["^"];
    let start = 0;
    for (const token of tokens) {
      fragments.push(escape(segment.slice(start, token.index)), token[0].startsWith("[[") ? ".*" : ".+");
      start = token.index + token[0].length;
    }
    fragments.push(escape(segment.slice(start)), "$");
    return { type: "parameter", accepts: new RegExp(fragments.join("")) };
  }
  return { type: "static" };
}

function match(route: FrameworkRoute, url: string): number | undefined {
  if (route.route === url) return 0;
  const exactSlash = route.route.endsWith("/{$}");
  if (exactSlash && !url.endsWith("/")) return;
  const routePath = exactSlash ? route.route.slice(0, -3) : route.route;
  const expected = segments(routePath);
  const actual = segments(url);
  let states = new Map([[0, 0]]);
  for (const segment of expected) {
    const { type, optional, accepts } = pattern(segment, route.framework);
    const next = new Map<number, number>();
    const add = (index: number, score: number) => next.set(index, Math.min(next.get(index) ?? Infinity, score));
    for (const [index, score] of states) {
      if (type === "static") {
        if (segment === actual[index]) add(index + 1, score);
      } else if (type === "parameter") {
        if (optional) add(index, score + 2);
        if (index < actual.length && (!accepts || accepts.test(actual[index]))) add(index + 1, score + 1);
      } else {
        for (let end = index + (optional ? 0 : 1); end <= actual.length; end++) {
          add(end, score + 3 + end - index);
        }
      }
    }
    if (!next.size) return;
    states = next;
  }
  return states.get(actual.length);
}

export function findFrameworkRoutes(routes: FrameworkRoute[], query: string, method?: string): FrameworkRoute[] {
  if (!query.startsWith("/") || query.startsWith("//")) throw new Error("Use a project URL path beginning with '/'.");
  const verb = method?.trim().toUpperCase();
  const url = query.trim().replace(/[#?].*$/, "") || "/";
  const matches = routes.flatMap(route => {
    const methods = route.methods ?? (route.kind === "page" ? ["GET", "HEAD"] : undefined);
    if (verb && methods?.length && !methods.includes(verb)) return [];
    const score = match(route, url);
    return score === undefined ? [] : [{ route, score }];
  });
  return matches.sort((a, b) => a.score - b.score || a.route.framework.localeCompare(b.route.framework) ||
    a.route.file.localeCompare(b.route.file) || (a.route.line ?? 0) - (b.route.line ?? 0)).map(({ route }) => route);
}
