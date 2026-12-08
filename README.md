# orange-peel

**English** | [简体中文](README.zh-CN.md)

A non-intrusive, deterministic multi-level project index and dependency map extension for [Pi](https://github.com/badlogic/pi-mono). Peel away the surface noise and give coding agents an instant structural map without touching your source files.

## Why orange-peel

Traditional AI index systems inject self-referential comment headers into every source file and commit generated `FOLDER_INDEX.md` files into Git, causing noisy diffs, stale docs, and extra LLM hook costs.

`orange-peel` takes a modern, non-intrusive approach:

- **Zero source mutation**: Never writes comment headers or modifies business code.
- **0-token incremental maintenance**: Runs deterministically inside the Pi process on `session_start` and after successful `write`/`edit` tool calls.
- **Externalized atomic cache**: Persists index data to `<cwd>/.pi/cache/project-index.json` using atomic temp-file writes; delete anytime to rebuild.
- **Zero runtime dependencies**: Uses only Node.js built-ins and Pi's bundled TypeBox runtime.
- **Compact context + on-demand tools**: Injects a bounded (≤1000 chars) top-level repository map into `before_agent_start` and exposes targeted query tools so the agent fetches details only when needed.

## Installation

### Option 1: Install from npm (Recommended)

```bash
# Global (all projects)
pi install npm:pi-orange-peel

# Project-local (writes to .pi/settings.json)
pi install -l npm:pi-orange-peel
```

Or install directly from GitHub:

```bash
pi install git:github.com/woyin/orange-peel
```

### Option 2: Try Without Installing

```bash
pi -e npm:pi-orange-peel
```

### Option 3: Local Development / Manual Copy

- Global: copy to `~/.pi/agent/extensions/orange-peel/`
- Project-local: copy to `.pi/extensions/orange-peel/`
- Single-run local test: `pi -e ./index.ts`

Run `/reload` inside an existing Pi session to load updates, or `pi update --extensions` to upgrade an installed npm/git package.

> Tip: Add `.pi/cache/` to your global `~/.gitignore_global` so local index caches are never committed.

### Option 4: Use via MCP in Claude Code, Codex CLI, and OpenCode

`pi-orange-peel` ships a zero-dependency stdio MCP server (`orange-peel-mcp`) that shares the exact same indexing engine and `.pi/cache/project-index.json` cache across all agents:

- **Claude Code**:
  ```bash
  claude mcp add orange-peel -- npx -y -p pi-orange-peel orange-peel-mcp
  ```
- **Codex CLI** (`~/.codex/config.toml`):
  ```toml
  [mcp_servers.orange-peel]
  command = "npx"
  args = ["-y", "-p", "pi-orange-peel", "orange-peel-mcp"]
  ```
- **OpenCode** (`opencode.json`):
  ```json
  {
    "mcp": {
      "orange-peel": {
        "type": "local",
        "command": ["npx", "-y", "-p", "pi-orange-peel", "orange-peel-mcp"]
      }
    }
  }
  ```

> Tip for Claude Code / Codex / OpenCode: Add one line to your global `AGENTS.md` / `CLAUDE.md` so the agent actively uses the MCP tools:  
> `When index_overview, index_folder, or index_deps tools are available, prefer them for project orientation, directory exports, and file/package dependency lookup before broad grep/find.`

## Commands & Tools

### Slash Commands

| Command | Description |
|---|---|
| `/index-refresh [--force]` | Incrementally refresh the project index (`--force` reanalyzes all eligible files). |
| `/index-status` | Show indexed file count, folder count, and cache file location. |
| `/index-export [path]` | Export a human-readable `PROJECT_INDEX.md` with a Mermaid folder dependency graph (refuses to overwrite existing files). |
| `/index-clean-legacy [--apply] [--include-configs]` | Scan and remove legacy intrusive `PROJECT_INDEX.md`, `FOLDER_INDEX.md`, and top-of-file self-referential headers (dry-run by default). |

### LLM Tools

| Tool | Purpose |
|---|---|
| `index_overview` | Compact project summary: language breakdown, top-level folders, key exports, and folder-to-folder dependency edges. |
| `index_folder` | Bounded, paginated summary of a folder's production files, exports, and internal/external imports (default ≤4000 chars, tests collapsed; supports `offset`, `limit`, `maxChars`, `includeTests`). |
| `index_deps` | Query `imports`, `importedBy`, or `both` for a file or Go package directory. |
| `index_routes` | Find page or API route candidates by URL path and optional HTTP method. |
| `index_refs` | Find Go symbol declarations and candidate references or interface implementations. |
| `index_refresh` | Trigger an incremental or full re-index. |

On `before_agent_start`, `orange-peel` populates `systemPromptOptions.sections.project_index` (≤1000 chars). For multi-folder or dependency-rich repositories, it also adds a tailored `promptGuidelines` rule (including `index_refs` only in Go repos and reminding the model to use `grep`/`read` directly for known identifiers); small flat repositories (<45 files, ≤4 folders, ≤3 cross-folder edges) receive the map alone to avoid unnecessary tool overhead.

## Static Analysis Scope

- **Languages**: TypeScript/JavaScript, Vue, Svelte, Go, Python, Rust, Java, Kotlin, C/C++, C#, Swift, PHP, Ruby (with comment & string-literal stripping to avoid false matches).
- **Internal dependency resolution (`resolvedImports` & `importedBy`)**:
  - JavaScript/TypeScript relative paths (including `.js` → `.ts`/`.tsx` and `/index.*` resolution).
  - The closest `tsconfig.json` or `jsconfig.json` supplies `paths` and `baseUrl`. The index follows local JSON `extends` and static config subpaths in declared workspace packages. Path aliases support exact keys and one wildcard.
  - Node `package.json#imports` resolves explicit relative string targets in the closest package scope, including wildcard keys. Conditional and external targets remain unresolved.
  - npm and pnpm workspace packages resolve by name. The index reads npm workspace declarations or the `packages` block in `pnpm-workspace.yaml`, and follows static package `exports` or legacy entry points. Conditional exports resolve when the indexed targets converge on one file.
  - Python resolves explicit relative imports and absolute imports within the closest `pyproject.toml` scope. It supports flat layouts, `src/`, and a static setuptools root `package-dir` mapping. An absolute `from` import can also link a matching local submodule.
  - Vue and Svelte component scripts contribute JS/TS imports. The index also recognizes default Nuxt source aliases and the SvelteKit `$lib/` alias.
  - Rust resolves local modules and imports from Cargo path dependencies. Java links explicit imports to unique indexed classes by package and name.
  - Go package imports resolve within the nearest `go.mod`, including modules under the project root. For a Go file, `importedBy` lists files that import its package. Cross-module paths configured by `go.work` or `replace` are outside this scope.
- **Web routes**. Call `index_routes` with `{"path":"/api/items/42","method":"GET"}` to find route candidates for Next.js, Nuxt, SvelteKit, React Router, Express, NestJS, FastAPI, Django, Spring MVC, and Go `net/http`. Results link to handler or declaration files and show line numbers when available. Filesystem conventions and literal declarations drive the search. Routes assembled at runtime, custom framework configuration, middleware and rewrites are outside this scope.
- **Go symbols**. `index_folder` lists Go declarations, including unexported names. Call `index_refs` with a Go file or package directory in `path` and a declaration name in `symbol`. For example, `{"path":"backend/internal/store","symbol":"Save","receiver":"Store"}` searches for method references. Pass `"kind":"implementations"` with an interface name to find candidate types in the same module. Results include source locations and mark test references.
  - Reference search uses source syntax. Local shadowing and method names shared by unrelated types can produce extra matches. Indirect method calls may be missed. Implementation candidates match method names. Build tags, signatures, Go method-set rules, and embeds from other packages are outside this scope.
- **Test-file export filtering**: Overview summaries prioritize production exports and filter out Go `Test*`/`Benchmark*`/`Example*`/`Fuzz*` symbols.
- **Safety skips**: Ignores common dependency/build directories (`node_modules`, `.git`, `dist`, `build`, `.next`, `target`, `vendor`, `.pi`, etc.), symlinks, and files larger than 512 KiB.

## Cleaning Legacy Intrusive Indexes

If a repository previously used `project-multilevel-index` (static `PROJECT_INDEX.md` / `FOLDER_INDEX.md` and `Input/Output/Pos` file headers), you can clean it safely via either:

- **Inside Pi**: Run `/index-clean-legacy` (dry-run preview), then `/index-clean-legacy --apply` (add `--include-configs` to also remove legacy plugin configs).
- **Standalone CLI script** (zero dependencies, dry-run by default):

```bash
# 1. Preview what will be removed (read-only)
node scripts/clean-legacy-index.mjs /path/to/your-project

# 2. Apply cleanup (preserves shebangs, <?php, and human-written doc comments above Input:)
node scripts/clean-legacy-index.mjs /path/to/your-project --apply

# 3. Also remove known legacy plugin/rule configs
node scripts/clean-legacy-index.mjs /path/to/your-project --apply --include-configs
```

## Benchmark Results

### Bounded `index_folder` & adaptive guideline (4-repo 3-arm check)

Evaluated with `codex/gpt-6.2-sol` (`thinking: low`) across four public repositories (`spf13/cobra`, `encode/httpx`, `pmndrs/zustand`, `pallets/click`), comparing **No extension** vs **Previous `main`** vs **Bounded `index_folder` + adaptive guideline**:

| Repository | Top folder output (old → new) | Adaptive guideline | Tool chars (No ext → Old → New) | Context tokens (No ext → Old → New) | Wall time (No ext → Old → New) |
|---|---:|---|---:|---:|---:|
| `spf13/cobra` (Go, 36 files) | 30,728 → **3,838** (-88%) | Skipped (flat) | 2,768 → 35,724 → **1,914** | 21,380 → 38,250 → **22,064** | 20.2s → 21.8s → **19.3s** |
| `encode/httpx` (Python, 60 files) | 7,035 → **3,818** (-46%) | Enabled | 3,868 → 9,008 → **877** | 22,256 → 25,899 → **14,668** | 20.2s → 21.0s → **15.4s** |
| `pmndrs/zustand` (TS, 52 files) | 1,791 → **1,151** (-36%) | Enabled | 1,534 → 3,492 → **1,721** | 13,845 → 23,453 → **15,157** | 15.7s → 24.6s → **17.4s** |
| `pallets/click` (Python, 91 files) | 7,066 → **3,626** (-49%) | Enabled | 2,406 → 8,614 → **2,568** | 20,673 → 16,671 → 29,564 | 19.8s → 17.5s → 24.1s |
| **Total (4 repos)** | **46,620 → 12,433 (-73%)** | — | **10,576 → 56,838 → 7,080 (-87.5% vs old)** | **78,154 → 104,273 → 81,453 (-21.9% vs old)** | **75.9s → 84.9s → 76.2s (-10.2% vs old)** |

Compared with previous `main`, bounded folder output and adaptive guidelines cut tool output by **87.5%**, context tokens by **21.9%**, and wall time by **10.2%**, eliminating small-repo overhead while preserving strong gains on larger multi-folder repos (in a companion 5-language check across `SkillsManager`, `vue3-realworld`, `ripgrep`, `spring-petclinic`, and `full-stack-fastapi-template`, deterministic `orange-peel` cut `ls` calls from 8 to 0, source searches from 16 to 9, context tokens by **-16.7%**, and wall time by **-12.1%** vs no extension). Single-run session timings carry normal model variance; folder output reductions are deterministic.

### RDTools Go navigation in 0.4.0

In six Pi sessions against the same RDTools snapshot, `0.4.0` answered 9 of 9 questions correctly, compared with 8 of 9 for `0.3.9`. Median source searches fell from 5 to 2, and median session time fell from 37.12 s to 22.92 s. These results cover one model and three Go navigation tasks. See the [methodology and all six runs](docs/benchmark-rdtools-0.4.0.zh-CN.md) (Chinese).

### TypeScript, JavaScript, Rust, and Java in 0.4.0

Across 24 Pi sessions on date-fns, Express, ripgrep, and Gson, `0.3.9` and `0.4.0` each answered 36 of 36 questions correctly. A separate file-by-file comparison found identical imports, resolved dependencies, and exports across 2,029 indexed files. See the [methodology and all 24 runs](docs/benchmark-language-projects-0.4.0.zh-CN.md) (Chinese).

### Framework and dependency navigation in the development preview

Across 54 paired Pi sessions on nine pinned public snapshots, the original `0.4.0` installation and the development preview each answered 81 of 81 questions correctly. Median source searches fell from 2 to 1 per session and from 1.5 to 0 across the six routing projects. Median session time went from 14.68 s to 13.81 s, with mixed tool-call results across pairs. Direct MCP checks found all 12 tested routes and all 10 tested dependencies in both directions. See [the methodology and all 54 runs](docs/benchmark-frameworks-preview.zh-CN.md) (Chinese).

### NestJS, Express, React Router, and Go routes

In 24 Pi sessions, both previews answered 36 of 36 questions correctly. Median source searches stayed at 1 per session overall. On RDTools they fell from 6 to 4. The packaged MCP directly located all 8 tested new routes, and the packaged indexer passed all 5 no-match checks. See [the methodology and all 24 runs](docs/benchmark-routing-round2.zh-CN.md) (Chinese).

### SkillsManager benchmark

Evaluated via a **30-run controlled A/B benchmark** across 3 models (`Sol-6.2`, `DeepSeek-V4.1`, `GLM-5.4`, `thinking: low`) on the real open-source Go repository [woyin/SkillsManager](https://github.com/woyin/SkillsManager) (**184 code files, 181 Go files, 29 directories**).

All runs used stateless cold-start sessions (`--no-session --no-extensions --no-mcp --no-skills --no-context-files`) so the **only** variable between Arm A (no index) and Arm B (`orange-peel`) was this extension.

### 1. By Model (5 tasks combined, A → B1)

| Model (`thinking=low`) | Total Tokens (A → B1) | Net Token Savings | Wall Time (A → B1) | Speedup | Tool Calls (A → B1) | Accuracy |
|---|---|---:|---|---:|---|---|
| **Sol-6.2** | 181,483 → 163,202 | **-10.1%** | 157.1s → 152.5s | +2.9% | 41 → 35 | 15/15 → 15/15 |
| **DeepSeek-V4.1** | 366,996 → 337,353 | **-8.1%** | 180.1s → 178.2s | +1.1% | 65 → 57 | 14/15 → 14/15 |
| **GLM-5.4** | 351,186 → 267,231 | **-23.9%** | 306.9s → 264.0s | **+14.0%** | 95 → 63 | 13/15 → **14/15** |
| **Total (30 runs)** | **899,665 → 767,786** | **-14.7%** | **644.1s → 594.7s** | **+7.7%** | **201 → 155** | **42/45 → 43/45** |

### 2. By Task Category (3 models combined, A → B1)

| Task | Total Tokens (A → B1) | Net Token Savings | Wall Time (A → B1) | Speedup | Turns (A → B1) | Tool Calls (A → B1) |
|---|---|---:|---|---:|---|---|
| **T1 Cold-start architecture overview** | 180,480 → 88,368 | **-51.0%** | 135.0s → 94.4s | **+30.1%** | 24 → 15 | 71 → 37 |
| **T2 Cross-module impact analysis** | 83,325 → 44,295 | **-46.8%** | 99.2s → 61.1s | **+38.4%** | 14 → 9 | 26 → 9 |
| **T3 End-to-end call chain trace** | 414,782 → 399,308 | -3.7% | 221.6s → 240.0s | -8.3% | 29 → 30 | 63 → 65 |
| **T4 Feature modification plan** | 194,466 → 207,775 | +6.8% | 127.1s → 159.9s | -25.8% | 18 → 22 | 38 → 41 |
| **T5 Single-file local read (control)** | 26,612 → 28,040 | +5.4% | 61.1s → 39.3s | +35.6% | 6 → 6 | 3 → 3 |

### 3. Effect of `promptGuidelines` on Cross-Module Impact (T2: A → B1 → B2)

Adding a concise 1-line `promptGuidelines` nudge in `before_agent_start` raised active `index_*` tool adoption on T2 from **0/3 to 3/3 (100%)**:

| Arm (3 models combined) | Total Tokens | vs. Arm A | Wall Time | Turns | Tool Calls |
|---|---:|---:|---:|---:|---:|
| **A (No index)** | 83,325 | — | 99.2s | 14 | 26 |
| **B1 (Map + tools only)** | 44,295 | -46.8% | 61.1s | 9 | 9 (0 `index_*`) |
| **B2 (+ `promptGuidelines`)** | **37,243** | **-55.3%** | **56.2s** | **7** | **6 (3 `index_*`)** |

> **Honest takeaway**: `orange-peel` shines on cold-start orientation (T1, **-51% tokens**) and cross-module impact analysis (T2, **-55% tokens / -77% tool calls**), while adding only ~900–1,150 tokens of fixed overhead on single-file reads (T5). On deep line-by-line reading tasks (T3/T4), source `read` dominates and results are roughly neutral.

Full methodology, exact prompts, and all 33 per-run records: [docs/benchmark-skills-manager.md](docs/benchmark-skills-manager.md).

## Testing

```bash
npm test
```

Requires Node.js 24+ (native TypeScript execution and `node:module` `registerHooks`).

## Credits & Inspiration

Inspired by [Claudate/project-multilevel-index](https://github.com/Claudate/project-multilevel-index) (MIT License) and its multi-level project indexing concept. `orange-peel` reimagines that idea for modern coding agents in Pi with zero source mutation, deterministic 0-token incremental caching, and built-in migration tooling (`/index-clean-legacy` and `scripts/clean-legacy-index.mjs`) for repositories transitioning away from static index files and file-header comments.

## License

[MIT](LICENSE)
