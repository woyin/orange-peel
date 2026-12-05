# Changelog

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
