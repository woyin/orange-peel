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

Control session context with `ORANGE_PEEL_CONTEXT`:

| Value | Behavior |
| --- | --- |
| `off` | Inject neither the project map nor tool guidance; skips disk refresh for the map. |
| `guidance` | Inject the existing tool guidance only. |
| `map` | Inject the project map only. |
| `full` (default) | Inject both the project map and tool guidance. |

### Any MCP-Compatible Coding Agent (Cursor, TRAE, Qoder, WorkBuddy, Claude Code, Codex CLI, OpenCode, …)

`orange-peel-mcp` is a standard zero-dependency stdio MCP server (requires Node.js 22.18+). It shares the same indexing engine and `.pi/cache/project-index.json` cache as the Pi extension. Every tool also accepts an optional `cwd` parameter if your client launches MCP servers outside the workspace root.

Install globally and configure detected agents (Claude Code, Codex, Cursor, and Pi):

```bash
npm install -g pi-orange-peel
orange-peel install --with-guidance
# Check status or uninstall:
orange-peel status
orange-peel uninstall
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

> Use `index_overview` to orient yourself, `index_folder` for unfamiliar directories, `index_deps` for reverse dependencies, `index_routes` for URL paths, `index_refs` for Go symbols, and `index_health` for architecture audits. Use `index_impact` for a changed path set or Git base, `index_search` for local lexical lookup, and `index_history` for optional Git co-change evidence. Trust its deterministic output without re-running shell scripts to recount; use `grep`/`read` directly for known identifiers.

Add `.pi/cache/` to `~/.gitignore_global` if you use it as your global Git excludes file.

## Review change impact

Run at the Git root. Compare against a merge base or supply a commit to `--base`.

```sh
base=$(git merge-base main HEAD)
orange-peel-scope impact --baseline --base "$base" --explain --markdown
orange-peel-scope impact --baseline --base "$base" --explain --json
```

`--baseline` indexes a temporary copy of the old tree and the current worktree. It includes staged, unstaged and non-ignored untracked changes. Check both `baseline.impactedTests` and `worktree.impactedTests` for deletions. Old test paths may have changed or disappeared. `changeSet` lists path changes and `changes` reports export, dependency and cycle membership deltas. Git-detected renames are paired. An unavailable base or combining this mode with paths or `--stdin` exits with 2. Plain `impact` retains worktree-only analysis.

`--explain` adds `evidence` to each report. `paths` run from importer to changed file. `resolved` identifies a static import and `candidate` includes package-level Go matches, relative script URLs and conditional import fallbacks. `unresolved` covers relative imports in inspected files. With `--baseline`, the worktree report also includes relative imports in other files that resolved in the baseline but no longer resolve, including stale callers after deletions and renames. `skipped` explains unindexed inputs. Evidence is capped at 500 path nodes and 50 unresolved references. Check `truncated`. `--limit` defaults to 30 per list and caps at 500. `--depth` filters production and test lists. Folder and risk metrics cover all depths.

Version 1 rebuilds older caches on the next refresh. CLI and MCP install without Pi. The extension uses TypeBox supplied by Pi. Keep full-suite release checks, particularly for dynamic loading, renames and configuration changes.

## Tools & Commands

### Twelve Tools for Pi and MCP

| Tool | Use it to |
| --- | --- |
| `index_overview` | See languages, top-level folders and exports, and dependency edges between folders. |
| `index_folder` | Browse files, exports, and imports in one folder. The default page targets ≤4,000 characters and collapses tests when production files are present. Continue with `offset`. |
| `index_deps` | Find imports or importers of a file or Go package. Use `importedBy` to check the impact of a change. |
| `index_flow` | Trace shortest static dependency paths (`from` → `to`, file or symbol) with per-hop import snippets and reverse-direction fallback. |
| `index_change_scope` | Locate change targets with source snippets, multi-hop transitive blast radius, impacted tests, and file/folder cycle risk in one local query. Tool output consumes context tokens. |
| `index_routes` | Match a URL path and optional HTTP method to backend/page route declarations AND frontend HTTP/navigation callers (`fetch`, `axios`, `router.push`, `<Link>`). |
| `index_refs` | Find Go declarations, reference candidates, and interface implementation candidates. |
| `index_health` | Find file and folder cycles, files and Go packages with many importers, and large files (800+ lines by default). |
| `index_refresh` | Refresh the index incrementally or force a full rescan. |
| `index_impact` | Query multi-hop impact and test candidates for `paths` or a Git `base` (`src/agent-impact.ts`). Supports `explain`, `symbolWave`, `limit` (default 30, max 200) and optional `testList`/`coverageMap`/`coverageFunction`; returns `counts`, `truncated` and `inputStatus`. Read-only; never runs tests or commands. |
| `index_search` | Local lexical search over indexed paths, symbols, comments and strings (`query`, `limit` default 10, max 50), backed by `src/agent-search.ts`. Returns scored file hits with evidence and related imports; no embeddings or model calls. |
| `index_history` | Optional Git co-change correlation for one repository-relative `path` (`base` default `HEAD`, `limit` default 50, max 200), backed by `src/agent-history.ts`. Reports counts, ratios and commit evidence; correlation only (`causal: false`), excluding merges and commits touching more than 20 files. |

### Change scope

Have the agent extract an exact path, indexed symbol, or static URL from the task. For example, call `index_change_scope` with `{"symbol":"expressRoutes"}` or `{"path":"src/vanilla/shallow.ts"}`. For a unique match, the tool returns declaration and direct reference source snippets (resolving JS/TS/Python/Rust aliases, default-export renames, `tsconfig` paths, and Go/Java same-package references), separates import-only files into `moduleOnly`, and attaches an `impact` brief with multi-hop transitive production blast radius, affected folders, directly and transitively impacted tests (with hop counts), and Tarjan SCC file/folder cycle risk. With multiple matches, pass another selector such as `path` to narrow the result; use `offset` (`nextOffset`) and `impactLimit` (default 20, max 200) to bound output. Before returning snippets, `index_change_scope` verifies file freshness (`mtime`/`size`) and auto-refreshes once if disk drift occurs, surfacing `staleFiles` if a file remains unreadable. All read-only MCP tools declare `readOnlyHint` annotations, and MCP `initialize` returns concise `instructions` automatically. The tool uses the existing index and makes zero model calls. Pass `detail` as `summary`, `standard`, or `full` (default `full`): `full` keeps the existing output; `standard` keeps evidence strings and impact lists while omitting route-client snippets; `summary` keeps totals, offsets and cursors only, omitting evidence strings and impact item lists. Compact details include `limits.runtime` = `not-provided` and `limits.execution` = `not-run`. `offset`/`nextOffset` paginate candidates and references; `impactOffset`/`impactNextOffset` paginate the impact and `moduleOnly` lists independently (negative or non-integer values are rejected; pages past the end are explicit empty pages). Paged impact output includes a 16-hex `snapshot` that stays stable across pages and changes when the index drifts, so restart pagination from offset 0 if `snapshot` changes.

After installing orange-peel, run these commands in the target Git worktree. From a source checkout, you can also run `node scripts/check-change-scope.mjs` with the same arguments.

```sh
scope_snapshot=$(mktemp)
orange-peel-scope snapshot > "$scope_snapshot"
# Edit and test the approved files (supports file paths or file#symbol for function-level guard).
orange-peel-scope check "$scope_snapshot" src/express-routes.ts#expressRoutes test/express-routes.test.ts

# List test candidates from static dependencies or generate a PR-ready Markdown risk brief:
git diff --no-renames --name-only HEAD | orange-peel-scope affected --stdin --quiet --strict
orange-peel-scope impact --base HEAD --markdown
```

`affected --json --test-list tests.json` accepts a non-empty JSON array of indexed project-relative test paths from your runner. It partitions `affectedTests` into `runnableTests` and `unlistedCandidates` after graph traversal. Keep the full list current. Missing entries may be real tests.

From a trusted baseline, run `node "$OP/scripts/refresh-coverage.mjs" tests.json snapshot.json -- node --test` with `OP` set to the installation directory. Use `affected --json --test-list tests.json --coverage-map snapshot.json --coverage-function name file` to prioritize function hits. Stale snapshots return the full runner list in `coverageOrder`.

Add `--coverage-map map.json` to include runtime consumers. The map associates each test path with an array of project-relative files loaded in a baseline run. `coverageOrder` combines changed tests, `coverageHits` and static runnable candidates. It is independent of `firstWave`. For partial input it returns the runner list. `unmeasuredTests` identifies missing measurements. Keep the full suite for validation. See the [V8 collection example and Express results (Chinese)](docs/benchmarks/runtime-coverage.zh-CN.md).

Use `affected --strict --json --ignore-doc readme.md` only after checking that tests and builds do not consume that document. Repeat `--ignore-doc` for each exact, case-sensitive relative `.md` path. JSON lists matched paths in `ignoredDocs`. `inputFiles` and `inputStatus` describe the remaining inputs. If all inputs were excluded, the status is `empty` and the command exits 0. Other unindexed paths still trigger strict fallback. Keep documentation checks running separately.

`affected --json --symbol-wave` adds a `firstWave` list of paths alongside the complete `affectedTests`. For a single indexed Java production file with more than 30 candidates and at least one direct test, the first wave lists all one-hop tests. Indirect tests still need verification. Multiple inputs, partial inputs or no direct tests disable this Java rule. Agents can request `symbolWave: true`. Changing `limit` affects pagination only.

It may defer JS/TS tests that directly import unrelated names through a pure named re-export module. It recognizes simple aliases and semicolon-terminated statements. Wildcard exports, executable barrel code, unknown relationships and partial input keep candidates in the wave. Incompatible with `--depth`. Module side effects can still affect deferred tests. Use this for scheduling and keep the full suite.

`affected --explain` adds the shortest dependency chain (`via`, from the changed file to the test) to each candidate while leaving the default output unchanged. `affected --json` reports `inputStatus` as `indexed` (all inputs indexed), `partial` (see `missingFiles`), or `empty` (no inputs). With `--strict`, missing inputs still yield known candidates and exit code 1. Fall back to the full suite in that case. Command errors exit with 2. `--no-renames` exposes old paths for deletions and renames. This Git example excludes untracked files. Indexed inputs do not guarantee full coverage. Dynamic references may be missed and test helpers may appear as candidates.

For `file#symbol`, the baseline is the working tree at snapshot time. Snapshots include per-line SHA-256 digests for already modified source files, without source text. Keep snapshots outside the repository and delete them after checking. New untracked files are checked line by line. Deleted files, symlinks, staging-only changes without comparable text, and older snapshots missing required digests return `2`. Line digests cover recognized sources up to 512 KiB and 20,000 lines without NUL bytes. File-level approvals remain available. Review the Git diff as well, since symbol boundaries are inferred from the current source.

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

## Verification Workflow (D7)

[skills/orange-peel-verify/SKILL.md](skills/orange-peel-verify/SKILL.md) is an optional repository-local skill that turns `index_impact` JSON plus explicitly provided machine test receipts into a reviewable verification report. It separates static and history hits, current execution, unverified items and fallback; refuses to report everything passed when inputs are stale, truncated or only a first wave; checks that the impact `snapshot` matches the receipt's snapshot; and never executes test scripts. The companion helper is `scripts/verify-impact.mjs`. Run the full test suite before release regardless of the report.

## D1–D10 Acceptance Status and Known Limitations

These are local integration statuses, not a published release, and no benchmark gains are claimed. Detailed acceptance status is recorded in [ROADMAP.zh-CN.md](ROADMAP.zh-CN.md) (Chinese).

| Item | Acceptance status | Known limitation |
| --- | --- | --- |
| D1 Index freshness | Pi refreshes before cached queries; scope checks `mtime`/`size` (plus `ctime`) and auto-refreshes once on drift | Checks indexed files only; unreadable or still-drifting files are reported in `staleFiles` |
| D2 Pagination and truncation | `impactOffset`/`impactNextOffset` paginate production, transitive, folder, test and `moduleOnly` lists independently of `offset`; `snapshot` changes after index drift | After drift old offsets may shift, so restart from offset 0 |
| D3 Evidence classification | `detail=summary/standard/full`; compact output reports `limits.runtime: "not-provided"` and `limits.execution: "not-run"` | Static index and source-scan evidence only; runtime coverage must be supplied and can be stale |
| D4 Expose CLI capabilities to agents | `index_impact`, `index_search`, `index_history` backed by `src/agent-impact.ts`, `src/agent-search.ts`, `src/agent-history.ts` | Static index only; never runs tests or arbitrary commands; manifest paths must stay inside the repository |
| D5 Whole Git diff in one call | `index_impact` accepts `paths` or `base` (baseline vs worktree) | Needs complete Git history; dynamic references and subprocess tests outside the static graph can still be missed |
| D6 Context modes | Pi `ORANGE_PEEL_CONTEXT=off/guidance/map/full`, default `full`; `off` skips map disk refresh | No controlled experiment yet, so no token-saving claim; default stays `full` |
| D7 Skills verification | [skills/orange-peel-verify/SKILL.md](skills/orange-peel-verify/SKILL.md) and `scripts/verify-impact.mjs` combine `index_impact` with explicit machine receipts | Does not execute tests; stale, truncated, first-wave or snapshot-mismatched receipts stay unverified |
| D8 End-to-end evaluation | Pre-registered [protocol](docs/benchmarks/agent-e2e-protocol.zh-CN.md), machine scorer, replayable fixtures and [pilot bridge](docs/benchmarks/run-agent-pilot.mjs) exist | [Two real-model pilot tasks](docs/benchmarks/agent-pilot-results.zh-CN.md) exercised the runner. The formal 60-task study is pending. No efficacy claim. |
| D9 Lexical search | `index_search` performs local lexical search (path, symbol, comment and string weights plus related imports) | No vectors or embeddings; scan and source budgets apply; no measured gain |
| D10 Git co-change | `index_history` offers optional co-change correlation (`base` default `HEAD`, `limit` default 50, max 200) | Correlation, not causality (`causal: false`); merges and commits touching >20 files are excluded; bounded Git output/time |

## Supported Scope & Boundaries

| Area | Supported | Out of scope / Notes |
| --- | --- | --- |
| Languages | TS/JS, Vue, Svelte, Go, Python, Rust, Java, Kotlin, C/C++, C#, Swift, PHP, Ruby | Static source analysis. Dependency and route resolution vary by language. |
| Internal dependencies | JS/TS relative imports, `tsconfig.json`/`jsconfig.json` paths, `package.json#imports`, npm/pnpm workspaces. Python relative imports and `pyproject.toml` layouts including `src/`. Vue/Nuxt and Svelte/SvelteKit imports. Rust local modules and Cargo path dependencies. Java package/class imports. Go imports within the nearest `go.mod`. | Resolution uses static configuration. Go `go.work` and `replace` are out of scope. |
| Web routes | Next.js, Nuxt, SvelteKit, React Router, Express, NestJS, FastAPI, Django, Spring MVC, Go `net/http` | Filesystem and literal declarations. Runtime-assembled routes, middleware, and rewrites are out of scope. |
| Go symbols | `index_refs` finds declarations, references, and interface implementation candidates. | Syntax-based. Build tags, signatures, and cross-package embeds are out of scope. |
| Safety skips | Scans eligible regular source files. | Skips `node_modules`, `.git`, `dist`, `build`, `.next`, `target`, `vendor`, `.pi`, symlinks, and files >512 KiB. |
| Static analysis limits | Infers impact from syntax and static imports. | Subprocess tests (for example integration tests that run a built binary), runtime-constructed paths, reflection and dependency injection, conditional compilation, and aliased re-exports are outside the static graph. Candidate sets may include test fixtures; review `affected --explain` chains before skipping the full suite. |

## Public Open-Source Benchmarks

[Benchmark summary and all 696 run records (Chinese)](docs/benchmarks/results.zh-CN.md) · [Native test failures and Java first-wave scheduling](docs/benchmarks/oss-native.zh-CN.md). These studies compare revisions on different workloads. They include regressions and rejected experiments.

The [six-project paired study](docs/benchmarks/oss-paired.zh-CN.md) covers 96 runs on Flask, Cobra, Day.js, Zustand, ripgrep and Gson. It reports per-project regressions and three known test references missed by both revisions. See the [paired runner](docs/benchmarks/run-oss.mjs) and the [three-arm ablation runner](docs/benchmarks/run-ablation.mjs).

The ablation runner checks all cases before invoking Pi and saves each completed arm to `<outputPath>.partial`. After interruption, keep that file and choose a new output path. Successful completion promotes the partial file to the requested JSON path. Use a separate path for each concurrent run.

| Benchmark | Scope | Headline Result | Full Report & Cases |
|---|---|---|---|
| **Dependency flow & cross-tier API tracing** (v0.8.0) | `fastify`, `flask`, full-stack Express/React (Pi & Claude Code, 12 runs) | `index_flow` **100% one-shot** (**-50%** calls); cross-tier `index_routes` cuts Pi calls **-50%** (0 `grep`) & Claude time **-52%** | [Report](docs/benchmark-change-scope.md) |
| **Multi-hop change impact & cycle risk** (v0.7.0) | 6 languages × 3 agents (Pi, Claude Code, Codex CLI), 54 runs | **72/72 (100%)** vs 64/72 no-ext / 53/72 v0.6.0; tool calls **-81.3% / -85.7%**, context tokens **-47.8% / -44.1%**, wall time **-49.0% / -39.9%** | [Report](docs/benchmark-change-scope.md) · [Cases](docs/benchmarks/change-scope-impact-cases.json) |
| **Symbol scope, zero-hint MCP & `affected` CLI** (v0.7.0) | 40 unforced symbol runs + 12 zero-hint MCP runs + 5-repo CLI test selection | Symbol tool calls **-50.0%**; zero-hint MCP calls **-23.1%**; `affected` skips **57.9%–89.7%** of unrelated tests in **138–292 ms** | [Report](docs/benchmark-change-scope.md) |
| **Architecture health & Spring Boot** (v0.6.0) | `fastify`, `gin`, `flask`, `macrozheng/mall` (Pi, Codex CLI, Claude Code) | Health audit calls **-93.6%**, tokens **-66.0%**, wall time **-75.2%**; Spring Boot indexing in **138 ms** | [Report](docs/benchmark-health-and-navigation.md) · [Cases](docs/benchmarks/health-and-springboot-cases.json) |
| **Cold-start navigation & small-repo check** | 5 multi-language repos + 4 small flat repos + 30-run `SkillsManager` study | Cold-start `ls` **-100%**, searches **-43.8%**, tokens **-16.7%** (up to **-55%** on `SkillsManager`); small flat repos stay neutral | [Health & Nav](docs/benchmark-health-and-navigation.md) · [SkillsManager](docs/benchmark-skills-manager.md) |

> **MCP tip**: Install globally (`npm install -g pi-orange-peel`) and configure `"command": "orange-peel-mcp"` to avoid `npx` startup timeouts. Standard `readOnlyHint` annotations and `initialize.instructions` are built in; for Bash-capable clients like Codex CLI, reinforcing "trust `orange-peel` deterministic results" in `AGENTS.md` further prevents redundant shell recounting.

## Cleaning Legacy Intrusive Indexes

The opt-in cleaner removes old `PROJECT_INDEX.md` and `FOLDER_INDEX.md` artifacts and legacy `Input/Output/Pos` source headers. In Pi, preview with `/index-clean-legacy`, then run `/index-clean-legacy --apply` to make the listed changes.

From an orange-peel checkout, use the standalone cleaner with the same preview and apply workflow.

```bash
node scripts/clean-legacy-index.mjs /path/to/project
node scripts/clean-legacy-index.mjs /path/to/project --apply
```

Add `--include-configs` to either form to include known legacy plugin and rule configuration files.

## Testing

Use Node.js 22.18 or 24. Verification checks TypeScript, builds the server, runs the suite and installs the tarball offline. The Pi extension also needs a compatible Pi host and its own supported Node version.

```bash
npm ci --ignore-scripts
npm run verify
```

## Credits

Inspired by [Claudate/project-multilevel-index](https://github.com/Claudate/project-multilevel-index) (MIT).

## License

[MIT](LICENSE)
