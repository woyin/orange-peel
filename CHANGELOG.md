# Changelog

## [Unreleased]

- Add `index_impact`, `index_search` and `index_history` to Pi and MCP, with compact output and impact pagination.
- Detect Go and Java package-local references and Rust inline tests. Prioritize direct tests for large single-file Java changes with `symbolWave`.
- Add bounded JS/TS declaration maps for lookup requests and an optional verification skill.
- Publish [paired benchmark results](docs/benchmarks/results.zh-CN.md) and [native failure replays](docs/benchmarks/oss-native.zh-CN.md).

## [1.1.1] - 2026-12-29

### Performance

- Cache framework route discovery and reverse-import lookups per index snapshot, skip redundant layout reloads on regular file updates, parallelize directory walking, and add a 32 MB byte budget to source cache eviction (`src/indexer.ts`).
- Pre-filter NestJS, Express, and frontend route client scans, batch `findRouteClients` file reads, and replace per-character `split("")` masking allocations with slice-based assembly (`src/express-routes.ts`, `src/nest-routes.ts`, `src/api-clients.ts`, `src/analyzer.ts`).
- Batch `analyzeHealth` line counting with file-size lower-bound pruning and parent boundary check caching (`src/health.ts`).
- Cache `ImpactGraph` by `files` snapshot identity and switch `findAffectedTestsWithGraph` to a single multi-source BFS (`src/change-impact.ts`, `src/affected-tests.ts`).

### Fixed

- Canonicalize release paths on Windows for runtime coverage collection.

## [1.1.0] - 2026-12-20

### Added

- Add `affected --test-list` to distinguish runnable tests from helper modules while retaining complete dependency candidates.
- Add optional `--coverage-map` and `--coverage-function` support for runtime consumers and function-prioritized test ordering.
- Add `refresh-coverage.mjs` for isolated V8 collection, SHA-256 drift detection, atomic snapshot publication, and failed-run preservation.
- Add explicit Markdown exclusions with `--ignore-doc` while keeping strict fallback for other unindexed inputs.
- Add `--symbol-wave` for conservative named-re-export scheduling.

### Verification

- 240 automated tests pass.
- Typecheck, build, offline package installation, CLI and MCP verification pass.
- Express runtime coverage collection now forces localhost proxy bypass for test subprocesses. The three previously observed failures passed 20/20 independent collection runs after the fix.

### Release status

This is the stable 1.1.0 release. Runtime coverage options require a trusted baseline snapshot and remain optional.

## [1.0.1] - 2026-12-15

- Include `docs/` in the published npm package so the README Report and Cases relative links resolve on npm/CDN. No runtime changes.

## [1.0.0] - 2026-12-14

- Compare a Git baseline with the working tree using `impact --baseline --base <ref>`. Reports cover removed and renamed paths, changed exports, dependency edges and new cycle members.
- Add `impact --explain` for shortest import chains, candidate edges, unresolved relative imports, skipped inputs and truncation indicators.
- Traverse test helpers and recognize literal script URLs and conditional source fallback candidates. Remove the 10,000-test cutoff. `affected --strict` returns 1 for unindexed inputs and `--json` includes `inputStatus`.
- Reuse dependency and cycle data within each batch. Coalesce queued refresh requests. Cache format 6 rebuilds previous indexes on refresh.
- Make Pi peers optional for standalone CLI and MCP installations. Verify packaged entry points, supported Node versions and the nine MCP tool names.

## [0.8.1] - 2026-12-10

### Changed
- **Single-source tool specs & pruned agent prompts** (`src/tool-specs.ts`): unified Pi (`index.ts`) and MCP (`mcp.ts`) tool descriptions, moved defaults/bounds (`default`, `maximum: 200`, `pattern: "^/"`) into TypeBox and JSON Schema, and trimmed total embedded agent-facing text by 60% (4,829 B → 1,929 B) while preserving 100% accuracy and reducing context tokens across multi-repo benchmarks.

### Added
- **Agent-text & build-manifest lint tests** (`test/agent-text-lint.test.ts`): enforce Pi/MCP description parity, schema-over-prose defaults, prompt byte budgets, and `scripts/build-mcp.mjs` runtime module completeness.

## [0.8.0] - 2026-12-09

### Added
- **Cross-tier API ↔ Frontend caller tracing** (`src/api-clients.ts`): statically matches frontend HTTP calls (`fetch`, `axios`, `$fetch`, `ky`, generic client helpers) and navigation (`router.push`, `<Link>`) against backend route patterns (`:id`, `{id}`, `[id]`, `${id}`); surfaced in `index_routes` (`Frontend callers:`) and `index_change_scope` (`routeClients`).
- **Symbol/function-level scope guard** (`src/symbol-ranges.ts`): `orange-peel-scope check` now accepts `path#symbol` allowlist entries across JS/TS, Python, Go, Rust, and Java, verifying `git diff -U0` changed lines stay inside approved symbol ranges and reporting `symbolViolations`.
- **Dependency flow tracing (`index_flow`)** (`src/flow.ts`): 0-token shortest dependency path tracing from `from` to `to` (file paths or exported symbols) with per-hop import snippets and automatic reverse-direction fallback in both Pi and MCP.
- **Git diff PR impact brief (`orange-peel-scope impact`)** (`src/diff-impact.ts`): aggregates multi-hop production blast radius, affected folders, cycle risk, and hop-ordered impacted tests across changed files (`--stdin`, `--base <ref>`, `--markdown`, `--json`, `--depth`).

## [0.7.1] - 2026-12-09

### Added
- **`orange-peel install / status / uninstall` CLI** for Claude Code, Codex, Cursor, and Pi, with dry-run previews and optional Claude Code and Codex guidance (`src/installer.ts`, `scripts/orange-peel-cli.mjs`).

### Fixed
- Emit `dist/src/installer.js` and `dist/src/affected-tests.js` in `prepack` so global npm installs work cleanly inside `node_modules` under Node 22/24.

## [0.7.0] - 2026-12-09

### Added
- **Enhanced `index_change_scope`**: symbol-level declaration and caller source snippets across JS/TS, Python, Go, Rust, and Java (resolving aliases, default-export renames, `tsconfig` paths, and Go/Java same-package references), `moduleOnly` separation, multi-hop transitive production blast radius, affected folders, directly & transitively impacted tests with hop counts, and Tarjan SCC file/folder cycle risk (`src/scope-symbols.ts`, `src/change-impact.ts`).
- **`orange-peel-scope affected` CLI**: maps changed files (positional args or `--stdin`) to the minimal impacted test set with `--quiet`, `--json`, and `--depth` options (`src/affected-tests.ts`, `scripts/check-change-scope.mjs`).
- **MCP `initialize.instructions` & `readOnlyHint`**: standard read-only annotations on all read-only MCP tools (fixes Codex CLI non-interactive approval blocks) and concise server-level `instructions` returned on MCP handshake (`mcp.ts`).
- **Per-file staleness detection**: lightweight `lstat` drift check in `index_change_scope` with automatic single-retry incremental refresh and explicit `staleFiles` / `staleWarning` reporting (`src/change-scope.ts`).

## [0.6.0] - 2026-12-08

- Add `index_health` in Pi and MCP and `/index-health` in Pi for deterministic, 0-token architecture health checks. Detect file and folder dependency cycles with Tarjan strongly connected components, filter self-loops, and display up to five shortest cycles per category. Report high fan-in hotspots for files and Go packages with separate production and test importer accounting, and flag files with at least 800 lines by default.
- Add the reusable 3-arm ablation benchmark runner `docs/benchmarks/run-ablation.mjs` and unit tests in `test/ablation-runner.test.ts` and `test/health.test.ts`.

## [0.5.0] - 2026-12-08

- Resolve JS/TS imports through nested configs, workspace config inheritance, and npm/pnpm package entry points.
- Resolve local Python absolute imports in flat and `src/` layouts. The index cache records Python `from` imports and layout manifests.
- Index Vue and Svelte component scripts, Rust/Cargo local modules and dependencies, and Java package imports.
- Add `index_routes` for static Next.js, Nuxt, SvelteKit, FastAPI, Django, and Spring MVC route candidates in Pi and MCP.
- Extend static route lookup to NestJS controllers, Express mounts and handlers, React Router configuration helpers, and Go `net/http` ServeMux.
- Bound and paginate `index_folder` output (`offset`, `limit`, `maxChars`, `includeTests`, collapsed test summaries, deduplicated/capped Go symbols and exports) and adapt `promptGuidelines` to repository complexity in Pi and MCP.

## [0.4.0]

- Resolve Go package dependencies from nested `go.mod` files.
- Index exported and unexported Go declarations, and add syntax-based `index_refs` to Pi and MCP.
- Rebuild older project index caches on refresh.

## [0.3.9] - 2026-12-05

- 跳过未变化索引的依赖重算和缓存写入。
- 修复 npm 安装后的 MCP 命令入口，并从包元数据读取版本。
- 支持 TypeScript 路径别名、Node 包内导入和 Python 显式相对导入。
- 识别 CommonJS 静态导出和 Python 静态 `__all__`，并在刷新时重建旧版本缓存。

## [0.3.0] - 2026-12-05

- Add zero-dependency stdio MCP server (`mcp.ts`, exposed via `bin.orange-peel-mcp`) sharing the same indexing engine and `.pi/cache/project-index.json` cache across Claude Code, Codex CLI, and OpenCode.
- Add MCP unit and stdio end-to-end tests (`test/mcp.test.ts`).
- Update bilingual `README.md` and `README.zh-CN.md` with MCP setup guides for Claude Code, Codex CLI, and OpenCode.

## [0.2.1] - 2026-12-05

- Embed full 30-run SkillsManager A/B benchmark tables and repository link in bilingual `README.md` / `README.zh-CN.md`.
- Split benchmark report into bilingual `docs/benchmark-skills-manager.md` (EN) and `docs/benchmark-skills-manager.zh-CN.md` (zh-CN).
- Add Credits & Inspiration section referencing `Claudate/project-multilevel-index`.
- Normalize `repository.url` in `package.json`.

## [0.2.0] - 2026-12-05

- Add Go internal package dependency resolution via `go.mod` module prefix (supports querying `index_deps` by file path or Go package directory).
- Filter/down-rank test file exports (including Go `Test*`/`Benchmark*`/`Example*`/`Fuzz*` symbols) in folder overviews.
- Add `/index-clean-legacy` slash command and standalone `scripts/clean-legacy-index.mjs` script to safely remove legacy intrusive `PROJECT_INDEX.md`, `FOLDER_INDEX.md`, and self-referential top headers while preserving leading doc comments, shebangs, and `<?php`.
- Add concise `promptGuidelines` in `before_agent_start` to nudge agents toward `index_deps` and `index_folder`.
- Add bilingual `README.md` (English) and `README.zh-CN.md` (Simplified Chinese) plus SkillsManager 30-run A/B benchmark report.

## [0.1.0] - 2026-12-05

- Initial non-intrusive, deterministic multi-level project index and dependency map extension for Pi.
- Register `index_overview`, `index_folder`, `index_deps`, and `index_refresh` tools and `/index-refresh`, `/index-status`, `/index-export` commands.
- Externalize incremental atomic cache to `.pi/cache/project-index.json` with 0-token updates on `session_start` and `tool_result` (`write`/`edit`).
