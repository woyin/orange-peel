# Change-Scope & Multi-Hop Impact Benchmark Report

This report evaluates the enhanced `index_change_scope` (symbol-level snippets + alias resolution + multi-hop transitive blast radius, impacted tests, Tarjan SCC cycle risk, and MCP `readOnlyHint` annotations) against both a no-extension baseline and `v0.6.0`.

## 1. Multi-Hop Blast Radius & Cycle Risk (6 Languages × 3 Agents, 54 Runs)

Three arms — **No ext** → **`v0.6.0`** → **Enhanced `index_change_scope`** — across six public repositories (`zustand` TS, `flask` Python, `fastify` JS, `macrozheng/mall` Java Spring Boot multi-module, `gin` Go, `ripgrep` Rust multi-crate) and three coding agents (**Pi**, **Claude Code**, **Codex CLI**), all at `low` reasoning effort.

Prompts and exact grading expectations: [docs/benchmarks/change-scope-impact-cases.json](benchmarks/change-scope-impact-cases.json).

### Aggregate Results (18 runs per arm, 72 graded checks per arm)

| Metric | No ext | `v0.6.0` | Enhanced | vs No ext | vs `v0.6.0` |
|---|---:|---:|---:|---:|---:|
| Checks passed (perfect runs) | 64/72 (13/18) | 53/72 (11/18) | **72/72 (18/18)** | +8 (+5 runs) | +19 (+7 runs) |
| Total tool calls | 112 | 147 | **21** | **-81.3%** | **-85.7%** |
| Search / Shell / Read calls | 100 | 27 | **2** | **-98.0%** | **-92.6%** |
| Context tokens (incl. cache) | 1,326,085 | 1,237,548 | **691,583** | **-47.8%** | **-44.1%** |
| Wall time (s) | 483.27 | 409.55 | **246.33** | **-49.0%** | **-39.9%** |
| Claude Code cost (USD) | $0.3322 | $0.2950 | **$0.2670** | **-19.6%** | **-9.5%** |

### Breakdown by Agent (6 languages per arm)

| Agent | Arm | Checks (perfect) | Tool calls | Search / Shell | Context tokens | Wall time (s) |
|---|---|---:|---:|---:|---:|---:|
| **Pi** (native extension) | No ext | 22/24 (5/6) | 53 | 53 | 232,724 | 172.09 |
| **Pi** (native extension) | `v0.6.0` | 22/24 (5/6) | 70 | 15 | 206,032 | 174.46 |
| **Pi** (native extension) | **Enhanced** | **24/24 (6/6)** | **9 (-83.0% / -87.1%)** | **2** | **107,850 (-53.7% / -47.7%)** | **99.88 (-42.0% / -42.7%)** |
| **Claude Code** (MCP) | No ext | 22/24 (4/6) | 26 | 26 | 254,759 | 70.62 |
| **Claude Code** (MCP) | `v0.6.0` | 23/24 (5/6) | 38 | 2 | 249,850 | 51.94 |
| **Claude Code** (MCP) | **Enhanced** | **24/24 (6/6)** | **6 (-76.9% / -84.2%)** | **0** | **162,004 (-36.4% / -35.2%)** | **26.01 (-63.2% / -49.9%)** |
| **Codex CLI** (MCP) | No ext | 20/24 (4/6) | 33 | 21 | 838,602 | 240.55 |
| **Codex CLI** (MCP) | `v0.6.0` | 8/24 (1/6) | 39 | 10 | 781,666 | 183.15 |
| **Codex CLI** (MCP) | **Enhanced** | **24/24 (6/6)** | **6 (-81.8% / -84.6%)** | **0** | **421,729 (-49.7% / -46.0%)** | **120.43 (-49.9% / -34.2%)** |

Notes:
- **Claude Code & Codex CLI** achieved **12/12 one-shot perfect runs** (1 `index_change_scope` call, 0 shell/search calls, 100% score) across all 6 languages.
- **Codex CLI `v0.6.0` compatibility fix**: `v0.6.0` MCP tools lacked `annotations: { readOnlyHint: true, ... }`, causing Codex CLI in non-interactive mode (`approval_policy=never`) to reject MCP calls. Adding standard read-only MCP annotations resolved this completely.
- **Deepest cross-crate example (`ripgrep` `crates/matcher/src/lib.rs`)**: neither No ext nor `v0.6.0` achieved 4/4 on any of the three agents (Pi took 23–25 calls for 2/4; Claude 6–17 calls for 3/4; Codex 7–8 calls for 2/4). With the enhanced tool, all three agents scored **4/4 in 1 call with 0 searches**, cutting time by 64%–75% and context tokens by 52%–76%.

## 2. Unforced Symbol-Level Scope A/B (40 Runs on Pi)

On 10 symbol-scope tasks across `fastify`, `flask`, and `gin` (8 aliasing / default-export rename / high-frequency symbol cases + 2 standard unique-symbol regression cases, 2 repeats per task, no prompt forcing tool usage):

| Metric | Without `index_change_scope` | With enhanced `index_change_scope` | Delta |
|---|---:|---:|---:|
| Perfect tasks | 19/20 | **20/20** | +1 |
| Total tool calls | 56 | **28** | **-50.0%** |
| `grep` / `find` calls | 35 | **7** | **-80.0%** |
| `read` calls | 5 | **1** | **-80.0%** |
| Context tokens (incl. cache) | 441,283 | **350,577** | **-20.6%** |
| Wall time (s) | 307.32 | **240.42** | **-21.8%** |

In 20/20 runs the agent voluntarily selected `index_change_scope`, and 15/20 finished accurately in a single tool call.

## 3. Zero-Hint MCP Instructions & `affected` CLI (v0.7.0)

- **Zero-hint MCP `initialize.instructions`** (12 runs across `zustand`, `flask`, `ripgrep` on Claude Code & Codex CLI with no mention of `orange-peel` in the prompt): tool calls **13 → 10 (-23.1%)**, context tokens **403,473 → 382,624 (-5.2%)**, wall time **93.2s → 88.8s (-4.7%)**; Claude Code achieved 3/3 one-shot runs.
- **`orange-peel-scope affected` CLI** (5 real repos): `orange-peel` 22 → 7 tests (**-68.2%**, 292ms), `zustand` 14 → 2 (**-85.7%**, 138ms), `fastify` 183 → 77 (**-57.9%**, 200ms), `gin` 39 → 4 (**-89.7%**, 221ms), `ripgrep` 5 → 2 (**-60.0%**, 232ms).
- **Per-file staleness check**: 3.51ms hot-path on `zustand`; detects disk drift and auto-refreshes once before surfacing `staleFiles` / `staleWarning`.

## 4. Dependency Flow & Cross-Tier API Tracing (v0.8.0, 12 Zero-Hint Runs)

Comparing `v0.7.1` → `v0.8.0` on Pi and Claude Code across `fastify` (`fastify.js → lib/validation.js`), `flask` (`src/flask/__init__.py → src/flask/sansio/scaffold.py`, 3 shortest paths), and a full-stack Express + React app (`POST /api/orders/:id/cancel`):

- **Total (6 tasks/arm)**: score **12/12 → 12/12**, tool calls **12 → 7 (-41.7%)**, searches **2 → 1 (-50.0%)**, wall time **68.3s → 57.4s (-16.0%)**.
- **`index_flow`**: 4/4 one-shot runs (1 tool call, 0 searches, **-50%** calls); local latency **1.3–16.8 ms**.
- **Cross-tier `index_routes`**: Pi dropped to **1 call / 0 `grep`** (11.2s → 9.4s); Claude Code wall time dropped **11.1s → 5.3s (-52.3%)**.
- **`orange-peel-scope impact --markdown`**: **120.9 ms** on `orange-peel` (`src/health.ts` + `src/flow.ts`).
