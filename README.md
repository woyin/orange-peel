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
| `index_folder` | List files, exports, and internal/external imports inside one folder (use `.` for project root). |
| `index_deps` | Query `imports`, `importedBy`, or `both` for a file or Go package directory. |
| `index_refresh` | Trigger an incremental or full re-index. |

On `before_agent_start`, `orange-peel` also populates `systemPromptOptions.sections.project_index` (≤1000 chars) and adds a concise `promptGuidelines` rule nudging the model to prefer `index_deps` and `index_folder` before broad `grep`/`find`.

## Static Analysis Scope

- **Languages**: TypeScript/JavaScript, Go, Python, Rust, Java, Kotlin, C/C++, C#, Swift, PHP, Ruby (with comment & string-literal stripping to avoid false matches).
- **Internal dependency resolution (`resolvedImports` & `importedBy`)**:
  - JavaScript/TypeScript relative paths (including `.js` → `.ts`/`.tsx` and `/index.*` resolution).
  - Go internal packages resolved via `go.mod` module prefix (supports querying `index_deps` by either file path or Go package directory).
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

## Benchmark Highlights

Evaluated via a 30-run controlled A/B benchmark across 3 models (`Sol-6.2`, `DeepSeek-V4.1`, `GLM-5.4`, `thinking: low`) on a real 184-file Go repository (`SkillsManager`):

- **Overall net token savings**: **-14.7%** across all 5 task categories (**-23.9%** on `GLM-5.4`, **-10.1%** on `Sol-6.2`, **-8.1%** on `DeepSeek-V4.1`).
- **Cold-start architecture overview (T1)**: **-51.0% tokens**, **-30.1% latency**, **-47.9% tool calls**.
- **Cross-module impact analysis (T2, with `promptGuidelines`)**: **-55.3% tokens**, **-43.3% latency**, **-76.9% tool calls** (100% `index_*` tool adoption across all 3 models).
- **Single-file local control task (T5)**: Only ~900–1,150 tokens fixed context overhead.

Full methodology and per-run data: [docs/benchmark-skills-manager.md](docs/benchmark-skills-manager.md).

## Testing

```bash
npm test
```

Requires Node.js 24+ (native TypeScript execution and `node:module` `registerHooks`).

## License

[MIT](LICENSE)
