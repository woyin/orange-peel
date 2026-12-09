import { realpath } from "node:fs/promises";
import path from "node:path";
import { isTestFile } from "./health.ts";
import type { ProjectIndexer } from "./indexer.ts";
import { readRouteSource } from "./route-source.ts";

export interface RouteClientMatch {
  file: string;
  line: number;
  kind: "http" | "navigation";
  method?: string;
  rawUrl: string;
  snippet: string;
}

interface Token {
  text: string;
  line: number;
  literal?: string;
  templatePath?: string;
  end?: number;
}

const maxSize = 512 * 1024;
const verbs = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const httpClients = new Set(["axios", "ky", "api", "http", "client", "request"]);
const linkTags = new Set(["Link", "NavLink", "NuxtLink", "RouterLink"]);
const closing = new Map([["(", ")"], ["[", "]"], ["{", "}"]]);

function tokenize(source: string): Token[] {
  const lexeme = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|<!--[\s\S]*?(?:-->|$)|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|[\w$]+|[^]/y;
  let offset = 0;
  let line = 1;

  function next(): Token | undefined {
    while (offset < source.length) {
      lexeme.lastIndex = offset;
      const text = lexeme.exec(source)![0];
      const start = offset;
      const token = { text, line };
      offset += text.length;
      line += text.match(/\r\n|[\r\n]/g)?.length ?? 0;
      if (/^(?:\s|\/\/|\/\*|<!--)/.test(text)) continue;
      if (text === "`") {
        let templatePath = "";
        let partStart = offset;
        while (offset < source.length) {
          const char = source[offset++];
          if (char === "`") {
            templatePath += source.slice(partStart, offset - 1);
            return { text: source.slice(start, offset), line: token.line, literal: source.slice(start + 1, offset - 1), templatePath };
          }
          if (char === "\n" || (char === "\r" && source[offset] !== "\n")) line++;
          if (char === "\\" && source[offset] !== "\r" && source[offset] !== "\n") offset++;
          if (char === "$" && source[offset] === "{") {
            templatePath += source.slice(partStart, offset - 1) + ":param";
            offset++;
            let depth = 1;
            while (depth) {
              const inner = next();
              if (!inner) return undefined;
              if (inner.text === "{") depth++;
              if (inner.text === "}") depth--;
            }
            partStart = offset;
          }
        }
        return undefined;
      }
      if (text.length >= 2 && (text[0] === '"' || text[0] === "'")) {
        return { ...token, literal: text.slice(1, -1) };
      }
      return token;
    }
  }

  const tokens: Token[] = [];
  const groups: Token[] = [];
  for (let token = next(); token; token = next()) {
    if (closing.has(token.text)) groups.push(token);
    if (closing.get(groups.at(-1)?.text ?? "") === token.text) groups.pop()!.end = tokens.length;
    tokens.push(token);
  }
  return tokens;
}

function objectProperties(tokens: Token[], start: number): Map<string, Token | undefined> {
  const properties = new Map<string, Token | undefined>();
  if (tokens[start]?.text !== "{") return properties;
  const end = tokens[start].end ?? start;
  let first = start + 1;
  for (let i = first; i <= end; i++) {
    if (i === end || tokens[i].text === ",") {
      if (tokens[first + 1]?.text === ":") {
        const key = tokens[first].literal ?? tokens[first].text;
        const value = first + 2 === i - 1 ? tokens[first + 2] : undefined;
        properties.set(key, value);
      }
      first = i + 1;
      continue;
    }
    i = tokens[i].end ?? i;
  }
  return properties;
}

function linkUrl(tokens: Token[], start: number): Token | undefined {
  const tag = tokens[start].text;
  let url: Token | undefined;
  for (let i = start + 1; i < tokens.length; i++) {
    const attr = tokens[i];
    if (attr.text === ">") return url;
    if (attr.text === "<" || attr.text === ";") return undefined;
    if (attr.text === "to" || (tag === "Link" && attr.text === "href")) {
      const value = tokens[i + 2];
      if (tokens[i + 1]?.text === "=" && tokens[i - 1]?.text !== ":") {
        if (value?.literal !== undefined) url = value;
        if (value?.text === "{" && value.end === i + 4) url = tokens[i + 3];
      }
    }
    i = attr.end ?? i;
  }
}

function segments(url: string): string[] | undefined {
  const pathname = url.replace(/^https?:\/\/[^/?#]+/i, "").split(/[?#]/, 1)[0] || (url.match(/^https?:\/\//i) ? "/" : "");
  if (!pathname.startsWith("/") || pathname.startsWith("//")) return undefined;
  return pathname.slice(1).split("/");
}

const param = /^(?::[^/]+|\{[^{}]+\}|\[[^\[\]]+\]|<[^<>]+>|\*)$/;

function* scan(source: string, file: string, route: string[], method: string | undefined): Iterable<RouteClientMatch> {
  const tokens = tokenize(source);
  const lines = source.split(/\r\n|[\r\n]/);
  const seen = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const { text: name, line } = tokens[i];
    let url: Token | undefined;
    let kind: RouteClientMatch["kind"] = "http";
    let verb: string | undefined;
    if (name === "<" && linkTags.has(tokens[i + 1]?.text)) {
      kind = "navigation";
      url = linkUrl(tokens, i + 1);
    } else if (tokens[i - 1]?.text !== ".") {
      let argument = i + 2;
      const action = tokens[i + 2]?.text;
      if (tokens[i + 1]?.text === "." && tokens[i + 3]?.text === "(") {
        argument = i + 4;
        if (httpClients.has(name) && verbs.has(action)) verb = action.toUpperCase();
        else if (name === "router" && (action === "push" || action === "replace")) kind = "navigation";
        else continue;
      } else if (tokens[i + 1]?.text === "(") {
        if (name === "navigate") kind = "navigation";
        else if (name !== "fetch" && name !== "$fetch" && name !== "axios") continue;
      } else continue;

      if (name === "axios" && tokens[argument]?.text === "{" && !verb) {
        const options = objectProperties(tokens, argument);
        url = options.get("url");
        verb = options.has("method") ? options.get("method")?.literal?.toUpperCase() : "GET";
      } else if ([",", ")"].includes(tokens[argument + 1]?.text)) {
        if (name === "axios" && !verb) continue;
        url = tokens[argument];
        if (name === "fetch" || name === "$fetch") {
          const optionsStart = tokens[argument + 1].text === "," ? argument + 2 : -1;
          const options = objectProperties(tokens, optionsStart);
          verb = options.has("method") ? options.get("method")?.literal?.toUpperCase() : "GET";
        }
      }
    }

    if (url?.literal === undefined || (method !== undefined && method !== (kind === "navigation" ? "GET" : verb))) continue;
    const rawUrl = url.literal;
    const client = segments(url.templatePath ?? rawUrl);
    if (client?.length !== route.length || !route.every((part, index) => part === client[index] || param.test(part) || param.test(client[index]))) continue;
    const key = `${line}\0${rawUrl}`;
    if (seen.has(key)) continue;
    seen.add(key);
    yield { file, line, kind, ...(verb === undefined ? {} : { method: verb }), rawUrl, snippet: lines[line - 1].trim().slice(0, 140) };
  }
}

export async function findRouteClients(
  indexer: ProjectIndexer,
  routePattern: string,
  method?: string,
  limit?: number,
): Promise<RouteClientMatch[]> {
  const route = segments(routePattern);
  const cap = Math.floor(limit ?? 25);
  if (!route || cap <= 0) return [];
  const files = Object.values(indexer.getCache().files)
    .filter(file => file.size <= maxSize && /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte)$/i.test(file.path) && !isTestFile(file.path))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (!files.length) return [];
  const base = await realpath(indexer.root);
  const directories = new Map<string, Promise<boolean>>();
  const matches: RouteClientMatch[] = [];
  for (const file of files) {
    const source = await readRouteSource(base, path.resolve(base, file.path), directories);
    if (source === undefined || Buffer.byteLength(source) > maxSize) continue;
    for (const match of scan(source, file.path, route, method?.toUpperCase())) {
      matches.push(match);
      if (matches.length >= cap) return matches;
    }
  }
  return matches;
}
