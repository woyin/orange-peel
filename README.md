# orange-peel

**English** | [简体中文](README.zh-CN.md)

Give your coding agent a project map and tools to find dependencies, routes, and architecture hotspots. Indexing is deterministic, uses 0 model tokens, and leaves source files untouched.
Use it as a [Pi](https://github.com/badlogic/pi-mono) extension or run the zero-dependency `orange-peel-mcp` stdio server in any MCP-compatible coding agent (Cursor, TRAE, Qoder, WorkBuddy, Windsurf, Cline, Claude Code, Codex CLI, OpenCode, and more).

## What Your Agent Actually Sees

Pi gives the agent a compact map automatically at the start of a session. This excerpt from orange-peel itself shows what the agent gets before opening a source file.

```text
Project index · 39 files · 5 folders
Languages: JavaScript 4, TypeScript 35
./ · 2 files · exports: createMcpHandler, default
scripts/ · 2 files · exports: cleanLegacyIndex, stripLegacyHeaders
src/ · 15 files · exports: FileEntry, FolderFormatOptions, FolderSummary, FrameworkRoute, GoInfo
. → scripts
. → src
```

MCP clients can request the same map with `index_overview`. In either setup, `index_health` gives the agent concrete paths to inspect. The excerpt below comes from [pallets/flask](https://github.com/pallets/flask).

```text
Project health · 35 production files (83 total) · 20 file cycles · 5 folder cycles · 4 large files (>=800 lines)
File cycles:
  src/flask/app.py → src/flask/cli.py → src/flask/app.py
Folder cycles:
  src/flask → src/flask/json → src/flask
High fan-in hotspots:
  src/flask/globals.py — 17 importers (12 prod)
  src/flask/helpers.py — 10 importers (9 prod)
Large files (>=800 lines):
  src/flask/app.py — 1686 lines (Python)
```

## Why orange-peel

- **Zero source edits.** The index lives outside your source files.
- **0-token deterministic indexing.** Reuse the incremental cache at `.pi/cache/project-index.json`.
- **Zero runtime dependencies.** The MCP server uses Node.js built-ins. The Pi extension uses Pi's bundled tooling.
- **Bounded, on-demand output.** Start with a compact map and fetch folder details page by page when needed.

## Quick Start

### Pi

Choose one command, then open Pi from your repository root.

```bash
# Install globally
pi install npm:pi-orange-peel

# Install for the current project
pi install -l npm:pi-orange-peel

# Try once
pi -e npm:pi-orange-peel

# Install from GitHub
pi install git:github.com/woyin/orange-peel
```

Use `/index-status` to check the index and its cache location.

### Any MCP-Compatible Coding Agent (Cursor, TRAE, Qoder, WorkBuddy, Claude Code, Codex CLI, OpenCode, …)

`orange-peel-mcp` is a standard zero-dependency stdio MCP server (requires Node.js 22.18+). It shares the same indexing engine and `.pi/cache/project-index.json` cache as the Pi extension. Every tool also accepts an optional `cwd` parameter if your client launches MCP servers outside the workspace root.

Install globally first so MCP clients start instantly without `npx` cold-start timeouts:

```bash
npm install -g pi-orange-peel
```

**Standard MCP JSON** (Cursor, TRAE, Qoder, WorkBuddy, Windsurf, Cline, etc.)

```json
{
  "mcpServers": {
    "orange-peel": {
      "command": "orange-peel-mcp"
    }
  }
}
```

**Claude Code**

```bash
claude mcp add -s user orange-peel -- orange-peel-mcp
```

**Codex CLI**

```bash
codex mcp add orange-peel -- orange-peel-mcp
```

**OpenCode** · `opencode.json`

```json
{
  "mcp": {
    "orange-peel": {
      "type": "local",
      "command": ["orange-peel-mcp"]
    }
  }
}
```

*(If you prefer not to install globally, you can substitute `npx -y -p pi-orange-peel orange-peel-mcp`, though the first run may hit MCP startup timeouts on slower networks.)*

Add one line to `AGENTS.md` or `CLAUDE.md` so MCP clients invoke the tools directly and avoid redundant shell recounting:

> Use `index_overview` to orient yourself, `index_folder` for unfamiliar directories, `index_deps` for reverse dependencies, `index_routes` for URL paths, `index_refs` for Go symbols, and `index_health` for architecture audits. Trust its deterministic output without re-running shell scripts to recount; use `grep`/`read` directly for known identifiers.

Add `.pi/cache/` to `~/.gitignore_global` if you use it as your global Git excludes file.

## Tools & Commands

### Eight Tools for Pi and MCP

| Tool | Use it to |
| --- | --- |
| `index_overview` | See languages, top-level folders and exports, and dependency edges between folders. |
| `index_folder` | Browse files, exports, and imports in one folder. The default page targets ≤4,000 characters and collapses tests when production files are present. Continue with `offset`. |
| `index_deps` | Find imports or importers of a file or Go package. Use `importedBy` to check the impact of a change. |
| `index_change_scope` | Locate change targets with source snippets, multi-hop transitive blast radius, impacted tests, and file/folder cycle risk in one 0-token call. |
| `index_routes` | Match a URL path and optional HTTP method to candidate route declarations. |
| `index_refs` | Find Go declarations, reference candidates, and interface implementation candidates. |
| `index_health` | Find file and folder cycles, files and Go packages with many importers, and large files (800+ lines by default). |
| `index_refresh` | Refresh the index incrementally or force a full rescan. |

### Change scope

Have the agent extract an exact path, indexed symbol, or static URL from the task. For example, call `index_change_scope` with `{"symbol":"expressRoutes"}` or `{"path":"src/vanilla/shallow.ts"}`. For a unique match, the tool returns declaration and direct reference source snippets (resolving JS/TS/Python/Rust aliases, default-export renames, `tsconfig` paths, and Go/Java same-package references), separates import-only files into `moduleOnly`, and attaches an `impact` brief with multi-hop transitive production blast radius, affected folders, directly and transitively impacted tests (with hop counts), and Tarjan SCC file/folder cycle risk. With multiple matches, pass another selector such as `path` to narrow the result; use `offset` (`nextOffset`) and `impactLimit` (default 20, max 200) to bound output. All read-only MCP tools include standard `readOnlyHint` annotations so non-interactive clients such as Codex CLI execute them without approval blocks. The tool uses the existing index and makes zero model calls.

After installing orange-peel, run these commands in the target Git worktree. From a source checkout, you can also run `node scripts/check-change-scope.mjs` with the same arguments.

```sh
scope_snapshot=$(mktemp)
orange-peel-scope snapshot > "$scope_snapshot"
# Edit and test the approved files.
orange-peel-scope check "$scope_snapshot" src/express-routes.ts test/express-routes.test.ts
```

The check compares staged, unstaged, and untracked changes against the snapshot in the same worktree at the same `HEAD`. Unchanged pre-existing edits are excluded. Renames count as two paths. Exit status `1` means the check found paths outside the approved list, and `2` means the check could not run. It covers Git-visible file changes and currently requires a checkout with UTF-8 paths, no unresolved conflicts or changed submodules, and no untracked nested Git repositories. Run it after editing to review the file scope.

### Five Pi Slash Commands

| Command | Use it to |
| --- | --- |
| `/index-refresh [--force]` | Refresh the index. Pass `--force` to rescan every eligible file. |
| `/index-status` | Show indexed file and folder counts and the cache path. |
| `/index-health` | Show dependency cycles, fan-in hotspots, and large files. |
| `/index-export [path]` | Write a Markdown report with a Mermaid dependency graph. Defaults to `PROJECT_INDEX.md` and refuses to overwrite an existing file. |
| `/index-clean-legacy [--apply] [--include-configs]` | Preview legacy index cleanup. Pass `--apply` to remove the listed artifacts. |

Small, flat repositories (<45 files, ≤4 folders, and ≤3 cross-folder edges) get the compact map without extra prompt rules.

## Supported Scope & Boundaries

| Area | Supported | Out of scope / Notes |
| --- | --- | --- |
| Languages | TS/JS, Vue, Svelte, Go, Python, Rust, Java, Kotlin, C/C++, C#, Swift, PHP, Ruby | Static source analysis. Dependency and route resolution vary by language. |
| Internal dependencies | JS/TS relative imports, `tsconfig.json`/`jsconfig.json` paths, `package.json#imports`, npm/pnpm workspaces. Python relative imports and `pyproject.toml` layouts including `src/`. Vue/Nuxt and Svelte/SvelteKit imports. Rust local modules and Cargo path dependencies. Java package/class imports. Go imports within the nearest `go.mod`. | Resolution uses static configuration. Go `go.work` and `replace` are out of scope. |
| Web routes | Next.js, Nuxt, SvelteKit, React Router, Express, NestJS, FastAPI, Django, Spring MVC, Go `net/http` | Filesystem and literal declarations. Runtime-assembled routes, middleware, and rewrites are out of scope. |
| Go symbols | `index_refs` finds declarations, references, and interface implementation candidates. | Syntax-based. Build tags, signatures, and cross-package embeds are out of scope. |
| Safety skips | Scans eligible regular source files. | Skips `node_modules`, `.git`, `dist`, `build`, `.next`, `target`, `vendor`, `.pi`, symlinks, and files >512 KiB. |

## Public Open-Source Benchmarks

The reusable runner compares isolated Pi sessions. Run `node docs/benchmarks/run-ablation.mjs <config.json>` with local checkouts of the public repositories, your model settings, and task prompts with expected answers. The runner ships without the exact configurations for the three tables below, and model runs can vary. [Benchmark runner](docs/benchmarks/run-ablation.mjs)

### 1. Architecture Health Audit

Each cell follows **No ext → v0.5.0 → v0.6.0**. Percent changes compare v0.6.0 with v0.5.0.

| Repository | Score | Tool calls | Searches | Tool chars | Context tokens | Time |
|---|---:|---:|---:|---:|---:|---:|
| `fastify` (JS/TS, 300 files) | 2/3 → 2/3 → 3/3 | 13 → 20 → 1 | 5 → 5 → 0 | 26,384 → 23,788 → 793 | 39,902 → 55,095 → 14,785 | 27.9s → 34.1s → 7.6s |
| `gin` (Go, 99 files) | 3/3 → 3/3 → 3/3 | 12 → 12 → 1 | 5 → 4 → 0 | 11,326 → 12,758 → 629 | 33,350 → 37,246 → 14,679 | 25.1s → 27.3s → 6.4s |
| `flask` (Python, 83 files) | 4/4 → 4/4 → 4/4 | 12 → 15 → 1 | 8 → 1 → 0 | 24,322 → 11,005 → 516 | 59,203 → 37,450 → 14,692 | 30.0s → 26.6s → 7.8s |
| **Total (3 repos)** | **9/10 → 9/10 → 10/10** | **37 → 47 → 3 (-93.6%)** | **18 → 10 → 0 (-100%)** | **62,032 → 47,551 → 1,938 (-95.9%)** | **132,455 → 129,791 → 44,156 (-66.0%)** | **83.0s → 87.9s → 21.8s (-75.2%)** |

#### MCP Client Verification (Codex CLI & Claude Code)

Same 3-repository health audit (`fastify`, `gin`, `flask`) run via stdio MCP with zero-cold-start `orange-peel-mcp` and explicit trust-deterministic guidance (**No MCP → `orange-peel` MCP**):

**Codex CLI** (`gpt-6.2-sol`, `reasoning_effort=low`)

| Repository | Score | MCP / Shell calls | Wall time | Output tokens | Total tokens (incl. cache) |
|---|---:|---|---:|---:|---:|
| `fastify` (JS/TS, 300 files) | 2/3 → **3/3** | 0/3 → **1/0** | 23.3s → **16.3s (-29.9%)** | 523 → **124 (-76.3%)** | 94,993 → **68,802 (-27.6%)** |
| `gin` (Go, 99 files) | 3/3 → **3/3** | 0/3 → **1/0** | 25.4s → **12.0s (-52.7%)** | 535 → **113 (-78.9%)** | 93,642 → **68,837 (-26.5%)** |
| `flask` (Python, 83 files) | 4/4 → **4/4** | 0/2 → **1/0** | 21.2s → **14.2s (-33.1%)** | 590 → **155 (-73.7%)** | 70,793 → **68,929 (-2.6%)** |
| **Total (3 repos)** | **9/10 → 10/10** | **0/8 → 3/0** | **69.9s → 42.5s (-39.1%)** | **1,648 → 392 (-76.2%)** | **259,428 → 206,568 (-20.4%)** |

**Claude Code** (`claude-sonnet-5-5`)

| Repository | Score | MCP / Bash calls | Wall time | Output tokens | Cost (USD) |
|---|---:|---|---:|---:|---:|
| `fastify` (JS/TS, 300 files) | 1/3 → **3/3** | 0/3 → **1/0** | 16.1s → **6.9s (-57.4%)** | 1,565 → **379 (-75.8%)** | $0.1019 → **$0.0831** |
| `gin` (Go, 99 files) | 3/3 → **3/3** | 0/3 → **1/0** | 17.3s → **5.8s (-66.4%)** | 1,057 → **265 (-74.9%)** | $0.1007 → **$0.0815** |
| `flask` (Python, 83 files) | 4/4 → **4/4** | 0/1 → **1/0** | 10.5s → **6.1s (-41.9%)** | 1,220 → **283 (-76.8%)** | $0.0907 → **$0.0838** |
| **Total (3 repos)** | **8/10 → 10/10** | **0/7 → 3/0** | **43.9s → 18.8s (-57.2%)** | **3,842 → 927 (-75.9%)** | **$0.2933 → $0.2484 (-15.3%)** |

> **MCP Best Practices** (verified on both clients):
> 1. **Avoid `npx` cold-start timeouts**: Install globally (`npm install -g pi-orange-peel`) and configure `"command": "orange-peel-mcp"`. On first run, `npx` network resolution can exceed MCP client startup timeouts and silently drop the server on turn 1.
> 2. **Prevent redundant Bash recounting**: Bash-capable MCP agents often re-run shell/Python scripts to verify MCP output unless told to trust `orange-peel`'s deterministic results in `AGENTS.md` / `CLAUDE.md` or the task prompt.

#### Enterprise Multi-Module Spring Boot (`macrozheng/mall`, 524 Java files, 6 Maven modules)

0-token local indexing completed in **138 ms**. Combined Spring MVC route (`POST /product/create`) + architecture health audit (folder cycles, top fan-in Java file, largest file), comparing **Without `orange-peel` → With `orange-peel`** across Pi, Codex CLI, and Claude Code:

| Client · Model | Score | Tool calls (Total / Index / Search or Shell) | Context tokens (incl. cache) | Output tokens | Wall time |
|---|---:|---|---:|---:|---:|
| **Pi · `gpt-6.2-sol` (low)** | 4/4 → **4/4** | 15 (0/12) → **2 (2/0)** | 78,638 → **15,440 (-80.4%)** | 730 → **172 (-76.4%)** | 42.5s → **11.6s (-72.8%)** |
| **Pi · `DeepSeek-V4.1` (low)** | 4/4 → **4/4** | 9 (0/8) → **2 (2/0)** | 25,141 → **15,336 (-39.0%)** | 336 → **171 (-49.1%)** | 20.8s → **12.6s (-39.2%)** |
| **Pi · `gemini-4-neon` (low)** | 4/4 → **4/4** | 18 (0/11) → **2 (2/0)** | 54,515 → **8,854 (-83.8%)** | 2,471 → **392 (-84.1%)** | 52.7s → **17.4s (-67.0%)** |
| **Pi · `GLM-5.4` (low)** | 4/4 → **4/4** | 36 (0/34) → **3 (2/0)** | 234,328 → **10,105 (-95.7%)** | 7,643 → **400 (-94.8%)** | 113.3s → **16.8s (-85.2%)** |
| **Codex CLI · `gpt-6.2-sol` (low)** | 4/4 → **4/4** | 2 (0/2) → **2 (2/0)** | 71,239 → **70,029 (-1.7%)** | 513 → **227 (-55.8%)** | 24.7s → **19.5s (-20.7%)** |
| **Claude Code · `claude-sonnet-5-5`** | 4/4 → **4/4** | 3 (0/3) → **3 (2/0)** | 114,444 → **84,359 (-26.3%)** | 1,135 → **491 (-56.7%)** | 14.8s → **9.3s (-36.8%)** |

*(Claude Code cost dropped from $0.1000 to $0.0905; all 6 runs called `index_routes` + `index_health` with 0 blind searches and 0 shell scripts.)*

**Cross-module refactoring impact** (`JwtTokenUtil.java` — find all affected Maven modules, all direct Java importers, and whether any importer sits inside a folder dependency cycle):

| Client · Model | Score | Tool calls (Total / Index / Search or Shell) | Context tokens (incl. cache) | Output tokens | Wall time |
|---|---:|---|---:|---:|---:|
| **Pi · `gpt-6.2-sol` (low)** | 3/3 → **3/3** | 6 (0/4) → **3 (1/2)** | 26,891 → **15,240 (-43.3%)** | 335 → **271 (-19.1%)** | 20.5s → **17.3s (-15.4%)** |
| **Codex CLI · `gpt-6.2-sol` (low)** | 3/3 → **3/3** | 3 (0/3) → **2 (2/0)** | 98,371 → **69,712 (-29.1%)** | 685 → **305 (-55.5%)** | 29.7s → **19.2s (-35.5%)** |
| **Claude Code · `claude-sonnet-5-5`** | 3/3 → **3/3** | 3 (0/3) → **3 (2/0)** | 110,696 → **85,033 (-23.2%)** | 736 → **542 (-26.4%)** | 15.3s → **10.1s (-34.0%)** |

Exact prompts and grading specs for all five health, route, and change-impact tasks above: [docs/benchmarks/health-and-springboot-cases.json](docs/benchmarks/health-and-springboot-cases.json).

### 2. Multi-Hop Change Impact & Cycle Risk (6 Languages × 3 Agents, 54 Runs)

Evaluated across `zustand` (TS), `flask` (Python), `fastify` (JS), `macrozheng/mall` (Java Spring Boot multi-module), `gin` (Go), and `ripgrep` (Rust multi-crate) on **Pi**, **Claude Code**, and **Codex CLI** (`low` reasoning effort). Each arm runs 18 tasks (72 graded checks):

| Metric | No ext | `v0.6.0` | Enhanced `index_change_scope` | vs No ext | vs `v0.6.0` |
|---|---:|---:|---:|---:|---:|
| Checks passed (perfect runs) | 64/72 (13/18) | 53/72 (11/18) | **72/72 (18/18)** | +8 (+5 runs) | +19 (+7 runs) |
| Total tool calls | 112 | 147 | **21** | **-81.3%** | **-85.7%** |
| Search / Shell / Read calls | 100 | 27 | **2** | **-98.0%** | **-92.6%** |
| Context tokens (incl. cache) | 1,326,085 | 1,237,548 | **691,583** | **-47.8%** | **-44.1%** |
| Wall time | 483.3s | 409.6s | **246.3s** | **-49.0%** | **-39.9%** |

Claude Code and Codex CLI achieved **12/12 one-shot perfect runs** (1 tool call, 0 shell/search calls). Full per-agent breakdown, 40-run unforced symbol-scope A/B, and exact grading cases: [Change-Scope & Multi-Hop Impact Report](docs/benchmark-change-scope.md) · [Benchmark cases](docs/benchmarks/change-scope-impact-cases.json).

### 3. Multi-Language Cold-Start Navigation

Each cell follows **No ext → orange-peel**. Tasks covered architecture, routes, or reverse dependencies without file-path hints.

| Repository (Language, Files) | Accuracy | `ls` calls | Source searches (`grep`/`find`) | Context tokens (No ext → `orange-peel`) | Wall time (No ext → `orange-peel`) |
|---|---:|---:|---:|---:|---:|
| `woyin/SkillsManager` (Go, 185) | 3/3 → 3/3 | 1 → **0** | 3 → 3 | 29,482 → **24,433** (-17.1%) | 20.4s → **19.5s** |
| `vue3-realworld` (Vue/TS, 92) | 3/3 → 3/3 | 5 → **0** | 4 → **1** | 31,032 → **24,471** (-21.1%) | 27.3s → **19.3s** |
| `ripgrep` (Rust, 99) | 3/3 → 3/3 | 1 → **0** | 6 → **3** | 26,081 → 26,525 (+1.7%) | 19.3s → **19.2s** |
| `spring-petclinic` (Java, 50) | 3/3 → 3/3 | 0 → 0 | 1 → 1 | 21,025 → 25,260 (+20.1%) | 19.5s → 22.0s |
| `full-stack-fastapi-template` (Python/TS, 152) | 3/3 → 3/3 | 1 → **0** | 2 → **1** | 31,183 → **14,906** (-52.2%) | 22.5s → **15.8s** |
| **Total (5 repos)** | **15/15 → 15/15** | **8 → 0 (-100%)** | **16 → 9 (-43.8%)** | **138,803 → 115,595 (-16.7%)** | **109.0s → 95.8s (-12.1%)** |

A separate 30-run, three-model study on `woyin/SkillsManager` measured 51% fewer tokens for cold-start overviews and 55% fewer for cross-module impact analysis with the tool-use guidance enabled. [Methodology and run data](docs/benchmark-skills-manager.md)

### 4. Small / Flat Repository Overhead Check

The bounded folder responses and adaptive guidance reduced aggregate tool text by 87.5% versus pre-0.5. Context tokens and wall time stayed close to the no-extension baseline.

| Repository | Folder output (pre-0.5 → bounded) | Context tokens (no ext → bounded) | Wall time (no ext → bounded) |
| --- | ---: | ---: | ---: |
| `spf13/cobra` | 30,728 → 3,838 | 21,380 → 22,064 | 20.2s → 19.3s |
| `encode/httpx` | 7,035 → 3,818 | 22,256 → 14,668 | 20.2s → 15.4s |
| `pmndrs/zustand` | 1,791 → 1,151 | 13,845 → 15,157 | 15.7s → 17.4s |
| `pallets/click` | 7,066 → 3,626 | 20,673 → 29,564 | 19.8s → 24.1s |
| **Total (4 repos)** | **46,620 → 12,433** | **78,154 → 81,453** | **75.9s → 76.2s** |

**Honest takeaway.** The largest gains came from architecture audits and cold-start navigation across modules. Small, flat repositories stayed roughly neutral in total time and context use.

## Cleaning Legacy Intrusive Indexes

The opt-in cleaner removes old `PROJECT_INDEX.md` and `FOLDER_INDEX.md` artifacts and legacy `Input/Output/Pos` source headers. In Pi, preview with `/index-clean-legacy`, then run `/index-clean-legacy --apply` to make the listed changes.

From an orange-peel checkout, use the standalone cleaner with the same preview and apply workflow.

```bash
node scripts/clean-legacy-index.mjs /path/to/project
node scripts/clean-legacy-index.mjs /path/to/project --apply
```

Add `--include-configs` to either form to include known legacy plugin and rule configuration files.

## Testing

Run the test suite from an orange-peel checkout with Node.js 24+.

```bash
npm test
```

## Credits

Inspired by [Claudate/project-multilevel-index](https://github.com/Claudate/project-multilevel-index) (MIT).

## License

[MIT](LICENSE)
