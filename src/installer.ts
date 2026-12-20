import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { INSTALLER_GUIDANCE_LINES } from "./tool-specs.ts";

export type AgentTarget = "claude" | "codex" | "cursor" | "pi";
export const ALL_AGENT_TARGETS: readonly AgentTarget[] = ["claude", "codex", "cursor", "pi"];

export interface InstallerEnv {
  homeDir?: string;
  codexHome?: string;
  piAgentDir?: string;
  defaultCommand?: string;
  defaultArgs?: string[];
}

export interface InstallOptions extends InstallerEnv {
  targets?: AgentTarget[];
  dryRun?: boolean;
  withGuidance?: boolean;
  command?: string;
  args?: string[];
}

export interface UninstallOptions extends InstallerEnv {
  targets?: AgentTarget[];
  dryRun?: boolean;
}

export interface AgentActionResult {
  target: AgentTarget;
  configPath: string;
  detected: boolean;
  status: "installed" | "updated" | "unchanged" | "removed" | "skipped" | "error";
  guidancePath?: string;
  guidanceStatus?: "added" | "updated" | "unchanged" | "removed" | "skipped";
  message?: string;
}

export interface InstallReport {
  action: "install" | "uninstall";
  dryRun: boolean;
  command?: string;
  args?: string[];
  results: AgentActionResult[];
}

export interface AgentStatusEntry {
  target: AgentTarget;
  configPath: string;
  detected: boolean;
  configured: boolean;
  guidanceConfigured?: boolean;
}

export interface StatusReport {
  agents: AgentStatusEntry[];
}

type AgentPaths = Pick<AgentActionResult, "target" | "configPath" | "guidancePath"> & {
  detectionPaths: string[];
};
type Server = { command: string; args: string[] };
type TextChange = { present: boolean; next?: string };

const serverName = "orange-peel";
const guidanceBegin = "<!-- orange-peel:begin -->";
const guidanceEnd = "<!-- orange-peel:end -->";
const guidance = [guidanceBegin, ...INSTALLER_GUIDANCE_LINES, guidanceEnd];

function agentPaths(options: InstallerEnv): Record<AgentTarget, AgentPaths> {
  const home = options.homeDir ?? homedir();
  const claude = join(home, ".claude");
  const claudeConfig = join(home, ".claude.json");
  const codex = options.codexHome ?? process.env.CODEX_HOME ?? join(home, ".codex");
  const cursor = join(home, ".cursor");
  const pi = options.piAgentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(home, ".pi", "agent");
  return {
    claude: { target: "claude", configPath: claudeConfig, guidancePath: join(claude, "CLAUDE.md"), detectionPaths: [claudeConfig, claude] },
    codex: { target: "codex", configPath: join(codex, "config.toml"), guidancePath: join(codex, "AGENTS.md"), detectionPaths: [codex] },
    cursor: { target: "cursor", configPath: join(cursor, "mcp.json"), detectionPaths: [cursor] },
    pi: { target: "pi", configPath: join(pi, "mcp.json"), detectionPaths: [pi] },
  };
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function fileInfo(path: string) {
  return lstat(path).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return undefined;
  });
}

async function isDetected(paths: Pick<AgentPaths, "detectionPaths">): Promise<boolean> {
  for (const path of paths.detectionPaths) {
    if (await fileInfo(path)) return true;
  }
  return false;
}

async function readText(path: string): Promise<string | undefined> {
  const info = await fileInfo(path);
  if (!info) return undefined;
  if (!info.isFile()) throw new Error(`Expected a regular file at ${path}`);
  return readFile(path, "utf8");
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const info = await fileInfo(path);
  if (info && !info.isFile()) throw new Error(`Expected a regular file at ${path}`);
  const parent = dirname(path);
  await mkdir(parent, { recursive: true });
  const temporary = join(parent, `.orange-peel-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, text, { flag: "wx", mode: info ? info.mode & 0o777 : 0o600 });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jsonChange(text: string | undefined, target: AgentTarget, server?: Server): TextChange {
  let config: unknown;
  try {
    config = text === undefined ? {} : JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON: ${(error as Error).message}`);
  }
  if (!isObject(config)) throw new Error("Expected a JSON object at the config root");
  const servers = Object.hasOwn(config, "mcpServers") ? config.mcpServers : {};
  if (!isObject(servers)) throw new Error("Expected mcpServers to be a JSON object");
  const present = Object.hasOwn(servers, serverName);
  if (server) {
    const entry = target === "claude" ? { type: "stdio", ...server } : server;
    if (present && isDeepStrictEqual(servers[serverName], entry)) return { present };
    servers[serverName] = entry;
    config.mcpServers = servers;
  } else {
    if (!present) return { present };
    delete servers[serverName];
  }
  return { present, next: `${JSON.stringify(config, null, 2)}\n` };
}

function lines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function newline(text: string): string {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function appendBlock(text: string, block: string, eol: string): string {
  return block ? text + (text && !text.endsWith("\n") ? eol : "") + block : text;
}

function tomlString(value: string): string {
  if (/\p{Surrogate}/u.test(value)) throw new Error("TOML strings require valid Unicode");
  return JSON.stringify(value).replace(/\x7f/g, "\\u007f");
}

interface TomlScanState {
  quote: string;
  depth: number;
  comment: number;
}

function scanTomlLine(line: string, table: boolean, state: TomlScanState): void {
  const { quote: initialQuote } = state;
  let quote = initialQuote;
  let depth = state.depth;
  let comment = -1;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote) {
      if (char === "\\" && quote[0] === '"') i++;
      else if (line.startsWith(quote, i)) {
        i += quote.length - 1;
        // A multiline closing delimiter can include one or two extra quotes.
        if (quote.length === 3) while (line[i + 1] === char) i++;
        quote = "";
      }
    } else if (char === "#") {
      comment = i;
      break;
    } else if (char === '"' || char === "'") {
      quote = line.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
      i += quote.length - 1;
    } else if (!table && (char === "[" || char === "]")) {
      depth += char === "[" ? 1 : -1;
    }
  }
  state.quote = quote;
  state.depth = depth;
  state.comment = comment;
}

function ownedTomlBlock(server: Server | undefined, eol: string): string {
  if (!server) return "";
  return [
    "[mcp_servers.orange-peel]",
    `command = ${tomlString(server.command)}`,
    `args = [${server.args.map(tomlString).join(", ")}]`,
  ].join(eol) + eol;
}

// Recognize table headers only outside strings and multiline values.
function tomlChange(text: string, server?: Server): TextChange {
  const eol = newline(text);
  const block = ownedTomlBlock(server, eol);
  const header = /^\s*\[/;
  const ownedHeader = /^\s*\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:orange-peel|"orange-peel"|'orange-peel')\s*\]\s*$/;
  const state: TomlScanState = { quote: "", depth: 0, comment: -1 };
  let owned = false;
  let present = false;
  const output: string[] = [];
  for (const line of lines(text)) {
    const table = !state.quote && state.depth === 0 && header.test(line);
    scanTomlLine(line, table, state);
    const comment = state.comment;
    if (table) {
      owned = ownedHeader.test(comment < 0 ? line : line.slice(0, comment));
      if (owned && !present) {
        output.push(block);
        present = true;
      }
    }
    if (!owned) output.push(line);
    else if (comment >= 0) output.push(line.slice(0, line.search(/\S/)) + line.slice(comment));
    else if (!state.quote && !line.trim()) output.push(line);
  }
  if (state.quote || state.depth !== 0) throw new Error("Unterminated string or array in TOML config");
  const next = present ? output.join("") : appendBlock(text, block, eol);
  return { present, next: next === text ? undefined : next };
}

function guidanceChange(text: string, install: boolean): TextChange {
  const eol = newline(text);
  const block = install ? guidance.join(eol) + eol : "";
  let inside = false;
  let present = false;
  const output: string[] = [];
  for (const line of lines(text)) {
    const marker = line.trim();
    if (marker === guidanceBegin) {
      if (inside) throw new Error("Nested orange-peel guidance markers");
      inside = true;
    } else if (marker === guidanceEnd) {
      if (!inside) throw new Error("Unmatched orange-peel guidance end marker");
      if (!present) output.push(block);
      present = true;
      inside = false;
    } else if (!inside) {
      output.push(line);
    }
  }
  if (inside) throw new Error("Unmatched orange-peel guidance begin marker");
  const next = present ? output.join("") : appendBlock(text, block, eol);
  return { present, next: next === text ? undefined : next };
}

async function run(action: InstallReport["action"], options: InstallOptions): Promise<InstallReport> {
  const dryRun = options.dryRun ?? false;
  const server = action === "install" ? {
    command: options.command ?? options.defaultCommand ?? "orange-peel-mcp",
    args: [...(options.args ?? options.defaultArgs ?? [])],
  } : undefined;
  const paths = agentPaths(options);
  const explicit = Boolean(options.targets?.length);
  const results: AgentActionResult[] = [];
  for (const target of new Set(explicit ? options.targets : ALL_AGENT_TARGETS)) {
    const { configPath, guidancePath } = paths[target];
    const result: AgentActionResult = { target, configPath, detected: false, status: "skipped" };
    results.push(result);
    try {
      result.detected = await isDetected(paths[target]);
      if (!explicit && !result.detected) continue;
      const editGuidance = guidancePath && (!server || options.withGuidance);
      const [config, markdown] = await Promise.allSettled([
        readText(configPath).then((text) => (
          target === "codex" ? tomlChange(text ?? "", server) : jsonChange(text, target, server)
        )),
        editGuidance ? readText(guidancePath).then((text) => guidanceChange(text ?? "", Boolean(server))) : undefined,
      ]);
      if (server) {
        if (config.status === "rejected") throw config.reason;
        if (markdown.status === "rejected") throw markdown.reason;
      }
      const writes = await Promise.allSettled([
        (async () => {
          if (config.status === "rejected") throw config.reason;
          const { present, next } = config.value;
          if (next !== undefined && !dryRun) await writeAtomic(configPath, next);
          result.status = next === undefined ? "unchanged" : server ? present ? "updated" : "installed" : "removed";
        })(),
        (async () => {
          if (markdown.status === "rejected") throw markdown.reason;
          if (!guidancePath || !markdown.value) return;
          const { present, next } = markdown.value;
          result.guidancePath = guidancePath;
          if (next !== undefined && !dryRun) await writeAtomic(guidancePath, next);
          result.guidanceStatus = server
            ? next === undefined ? "unchanged" : present ? "updated" : "added"
            : present ? "removed" : "skipped";
        })(),
      ]);
      const errors = writes.flatMap((write) => write.status === "rejected" ? [(write.reason as Error).message] : []);
      if (errors.length) throw new Error(errors.join("\n"));
    } catch (error) {
      result.status = "error";
      result.message = (error as Error).message;
    }
  }
  return { action, dryRun, ...server, results };
}

export async function installAgents(options: InstallOptions = {}): Promise<InstallReport> {
  return run("install", options);
}

export async function uninstallAgents(options: UninstallOptions = {}): Promise<InstallReport> {
  return run("uninstall", options);
}

export async function getInstallStatus(options: InstallerEnv = {}): Promise<StatusReport> {
  const paths = agentPaths(options);
  const agents = await Promise.all(ALL_AGENT_TARGETS.map(async (target): Promise<AgentStatusEntry> => {
    const agent = paths[target];
    const { configPath, guidancePath } = agent;
    const detected = await isDetected(agent);
    const entry: AgentStatusEntry = { target, configPath, detected, configured: false };
    try {
      const text = await readText(configPath);
      entry.configured = target === "codex" ? tomlChange(text ?? "").present : jsonChange(text, target).present;
    } catch {
      // An unreadable or invalid config cannot confirm that the server is configured.
    }
    if (guidancePath) {
      entry.guidanceConfigured = false;
      try {
        entry.guidanceConfigured = guidanceChange(await readText(guidancePath) ?? "", false).present;
      } catch {
        // Unreadable Markdown and unmatched markers cannot confirm a guidance block.
      }
    }
    return entry;
  }));
  return { agents };
}
