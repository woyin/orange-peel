import { mkdir, readFile, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

const root = new URL("../", import.meta.url);
await mkdir(new URL("dist/src/", root), { recursive: true });
for (const file of [
  "mcp", "src/indexer", "src/analyzer", "src/formatter", "src/health", "src/project-layout",
  "src/framework-routes", "src/frontend-frameworks", "src/python-routes", "src/rust-layout", "src/java-layout",
  "src/express-routes", "src/go-routes", "src/go-local", "src/nest-routes", "src/route-source",
  "src/react-router-routes", "src/react-router-config", "src/change-scope", "src/change-impact", "src/scope-symbols", "src/affected-tests", "src/symbol-wave", "src/installer",
  "src/impact-evidence", "src/api-clients", "src/symbol-ranges", "src/flow", "src/diff-impact", "src/tool-specs",
  "src/agent-impact", "src/agent-search", "src/agent-history",
]) {
  const source = await readFile(new URL(`${file}.ts`, root), "utf8");
  const output = stripTypeScriptTypes(source).replace(/^(import .* from "\.\.?\/[^"\n]+)\.ts";/gm, '$1.js";');
  await writeFile(new URL(`dist/${file}.js`, root), output, { mode: file === "mcp" ? 0o755 : 0o644 });
}
