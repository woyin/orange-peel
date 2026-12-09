#!/usr/bin/env node
import { accessSync, constants, existsSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const installer = new URL("../dist/src/installer.js", import.meta.url);
const { ALL_AGENT_TARGETS, getInstallStatus, installAgents, uninstallAgents } = await import(
  existsSync(installer) ? installer.href : "../src/installer.ts"
);

const usage = `Usage: orange-peel <install|uninstall|status> [options]

  -t, --target <csv>  Select claude,codex,cursor,pi
      --dry-run       Preview changes without writing files
      --with-guidance  Add trust-deterministic guidance for Claude Code and Codex
      --command <cmd> Override the MCP command for install
      --json          Print the report as JSON
  -h, --help          Show help`;

function resolveCommand(override) {
  if (override !== undefined) return { command: override, args: [] };

  const command = "orange-peel-mcp";
  const names = process.platform === "win32" ? [command, `${command}.cmd`, `${command}.exe`] : [command];
  for (const directory of process.env.PATH?.split(path.delimiter) ?? []) {
    for (const name of names) {
      const executable = path.resolve(directory, name);
      try {
        accessSync(executable, constants.X_OK);
        if (statSync(executable).isFile()) return { command, args: [] };
      } catch {
        // Continue looking in PATH.
      }
    }
  }

  return {
    command: process.execPath,
    args: [path.resolve(import.meta.dirname, "../dist/mcp.js")],
  };
}

function printReport(action, report, json) {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (action === "status") {
    for (const agent of report.agents) {
      const status = agent.configured ? "configured" : agent.detected ? "not configured" : "not detected";
      const guidance = agent.guidanceConfigured ? ", guidance configured" : "";
      console.log(`${agent.target}: ${status}${guidance} (${agent.configPath})`);
    }
    return;
  }

  if (report.dryRun) console.log(`Dry run: ${action}`);
  if (action === "install") console.log(`MCP command: ${[report.command, ...report.args].join(" ")}`);
  if (report.results.length === 0) console.log("No agent targets found.");
  for (const result of report.results) {
    const location = result.configPath ? ` (${result.configPath})` : "";
    const detail = result.message ?? result.error;
    console.log(`${result.target}: ${result.status}${location}${detail ? ` — ${detail}` : ""}`);
  }
}

async function main([action, ...args]) {
  if (action === "--help" || action === "-h") {
    console.log(usage);
    return 0;
  }

  let values;
  let targets;
  try {
    if (!["install", "uninstall", "status"].includes(action)) {
      throw new Error(action ? `Unknown subcommand: ${action}` : "Missing subcommand");
    }
    ({ values } = parseArgs({
      args,
      options: {
        target: { type: "string", short: "t" },
        "dry-run": { type: "boolean" },
        "with-guidance": { type: "boolean" },
        command: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }));
    if (values.target !== undefined) {
      targets = [...new Set(values.target.split(",").map((target) => target.trim()))];
      const unknownTarget = targets.find((target) => !ALL_AGENT_TARGETS.includes(target));
      if (unknownTarget !== undefined) throw new Error(`Unknown target: ${JSON.stringify(unknownTarget)}`);
    }
    if (values.command !== undefined && !values.command.trim()) throw new Error("MCP command cannot be empty");
  } catch (error) {
    console.error(`${error.message}\n\n${usage}`);
    return 2;
  }

  if (values.help) {
    console.log(usage);
    return 0;
  }

  const options = { targets, dryRun: values["dry-run"] };
  let report;
  switch (action) {
    case "install":
      report = await installAgents({ ...options, withGuidance: values["with-guidance"], ...resolveCommand(values.command) });
      break;
    case "uninstall":
      report = await uninstallAgents(options);
      break;
    case "status": {
      const { agents } = await getInstallStatus();
      report = { agents: targets ? agents.filter((agent) => targets.includes(agent.target)) : agents };
      break;
    }
  }
  printReport(action, report, values.json);
  return report.results?.some((result) => result.status === "error") ? 1 : 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`orange-peel: ${error.message}`);
  process.exitCode = 1;
}
