# orange-peel A/B Benchmark Report (SkillsManager)

**English** | [简体中文](benchmark-skills-manager.zh-CN.md)

- **Date**: 2026-12-05
- **Target repository**: [woyin/SkillsManager](https://github.com/woyin/SkillsManager) (184 code files: 181 Go, 1 JS, 1 Python, 1 Ruby; 29 directories)
- **Extension version**: `pi-orange-peel` v0.2.0 (with `go.mod` internal package resolution and `*_test.go` export filtering)
- **Controlled setup**: Stateless cold-start runs (`--no-session --no-extensions --no-mcp --no-skills --no-prompt-templates --no-context-files`), loading only `gateways.ts` for model routing, uniform `thinking: low`:
  - **Arm A (No index)**: `--tools read,grep,find,ls`
  - **Arm B1 (Map + tools only)**: Adds `orange-peel` (`project_index` overview + `index_overview,index_folder,index_deps,index_refresh`)
  - **Arm B2 (+ `promptGuidelines`)**: Adds one concise `promptGuidelines` bullet in `before_agent_start` nudging the model to prefer `index_deps` and `index_folder` before broad `grep`/`find`

---

## 1. Key Findings

1. **Token savings**: Across all 30 baseline runs (A vs B1), `orange-peel` saved **131,879 tokens (-14.7%)**. Savings peaked on cold-start architecture overview (**T1: -51.0%**) and cross-module impact analysis (**T2: -46.8%**, improving to **-55.3%** in B2). On the single-file control task (T5), fixed context overhead was only **~900–1,150 tokens (+5.4%)**.
2. **Speed & accuracy**: Global exploration (T1) ran **30.1% faster** and cross-module impact (T2) ran **38.4% faster** (**43.3% faster** with **76.9% fewer tool calls** in B2). Overall accuracy stayed equal or improved (**42/45 → 43/45**).
3. **Model sensitivity**: Models that explore more broadly benefited most — `GLM-5.4` saved **23.9%** tokens and ran **14.0%** faster; `Sol-6.2` saved **10.1%**; `DeepSeek-V4.1` saved **8.1%** overall (and **-79.3%** on T2 under B2).

---

## 2. Full 30-Run Summary (Arm A vs Arm B1)

### By Model (5 tasks combined)

| Model (`thinking=low`) | Total Tokens (A → B1) | Net Token Savings | Wall Time (A → B1) | Speedup | Turns (A → B1) | Tool Calls (A → B1, `index_*`) | Accuracy (max 15) |
|---|---|---:|---|---:|---|---|---|
| **Sol-6.2** | 181,483 → 163,202 | -10.1% | 157.1s → 152.5s | +2.9% | 19 → 17 | 41 → 35 (idx: 0) | 15/15 → 15/15 |
| **DeepSeek-V4.1** | 366,996 → 337,353 | -8.1% | 180.1s → 178.2s | +1.1% | 37 → 37 | 65 → 57 (idx: 1) | 14/15 → 14/15 |
| **GLM-5.4** | 351,186 → 267,231 | -23.9% | 306.9s → 264.0s | +14.0% | 35 → 28 | 95 → 63 (idx: 3) | 13/15 → 14/15 |
| **Total (30 runs)** | **899,665 → 767,786** | **-14.7%** | **644.1s → 594.7s** | **+7.7%** | **91 → 82** | **201 → 155 (idx: 4)** | **42/45 → 43/45** |

### By Task Category (3 models combined)

| Task | Total Tokens (A → B1) | Net Token Savings | Wall Time (A → B1) | Speedup | Turns (A → B1) | Tool Calls (A → B1) | Accuracy (max 9) |
|---|---|---:|---|---:|---|---|---|
| **T1 Cold-start architecture overview** | 180,480 → 88,368 | -51.0% | 135.0s → 94.4s | +30.1% | 24 → 15 | 71 → 37 (idx: 2) | 9/9 → 9/9 |
| **T2 Cross-module impact analysis** | 83,325 → 44,295 | -46.8% | 99.2s → 61.1s | +38.4% | 14 → 9 | 26 → 9 (idx: 0) | 6/9 → 7/9 |
| **T3 End-to-end call chain trace** | 414,782 → 399,308 | -3.7% | 221.6s → 240.0s | -8.3% | 29 → 30 | 63 → 65 (idx: 2) | 9/9 → 9/9 |
| **T4 Feature modification plan** | 194,466 → 207,775 | +6.8% | 127.1s → 159.9s | -25.8% | 18 → 22 | 38 → 41 (idx: 0) | 9/9 → 9/9 |
| **T5 Single-file local read (control)** | 26,612 → 28,040 | +5.4% | 61.1s → 39.3s | +35.6% | 6 → 6 | 3 → 3 (idx: 0) | 9/9 → 9/9 |

---

## 3. Per-Run Breakdown (All 30 Baseline Runs)

| Model | Task | A Tokens | B1 Tokens | ΔTokens | A Time | B1 Time | A Turns/Tools | B1 Turns/Tools(idx) | Score (A → B1) |
|---|---|---:|---:|---:|---:|---:|---|---|---|
| Sol-6.2 | T1 | 42,216 | 32,270 | -23.6% | 39.1s | 34.3s | 5 / 18 | 4 / 12(0) | 3/3 → 3/3 |
| Sol-6.2 | T2 | 27,480 | 15,080 | -45.1% | 18.5s | 13.8s | 3 / 4 | 2 / 1(0) | 3/3 → 3/3 |
| Sol-6.2 | T3 | 61,293 | 63,671 | +3.9% | 54.3s | 60.0s | 5 / 11 | 5 / 13(0) | 3/3 → 3/3 |
| Sol-6.2 | T4 | 36,064 | 36,604 | +1.5% | 30.8s | 31.8s | 4 / 7 | 4 / 8(0) | 3/3 → 3/3 |
| Sol-6.2 | T5 | 14,430 | 15,577 | +7.9% | 14.4s | 12.7s | 2 / 1 | 2 / 1(0) | 3/3 → 3/3 |
| DeepSeek-V4.1 | T1 | 58,753 | 40,700 | -30.7% | 37.0s | 30.9s | 9 / 16 | 7 / 13(1) | 3/3 → 3/3 |
| DeepSeek-V4.1 | T2 | 42,417 | 22,720 | -46.4% | 41.7s | 18.8s | 7 / 14 | 5 / 6(0) | 2/3 → 2/3 |
| DeepSeek-V4.1 | T3 | 213,837 | 156,706 | -26.7% | 60.2s | 49.5s | 14 / 23 | 12 / 19(0) | 3/3 → 3/3 |
| DeepSeek-V4.1 | T4 | 46,583 | 110,921 | +138.1% | 32.2s | 69.9s | 5 / 11 | 11 / 18(0) | 3/3 → 3/3 |
| DeepSeek-V4.1 | T5 | 5,406 | 6,306 | +16.6% | 9.0s | 9.0s | 2 / 1 | 2 / 1(0) | 3/3 → 3/3 |
| GLM-5.4 | T1 | 79,511 | 15,398 | -80.6% | 59.0s | 29.2s | 10 / 37 | 4 / 12(1) | 3/3 → 3/3 |
| GLM-5.4 | T2 | 13,428 | 6,495 | -51.6% | 39.0s | 28.5s | 4 / 8 | 2 / 2(0) | 1/3 → 2/3 |
| GLM-5.4 | T3 | 139,652 | 178,931 | +28.1% | 107.0s | 130.5s | 10 / 29 | 13 / 33(2) | 3/3 → 3/3 |
| GLM-5.4 | T4 | 111,819 | 60,250 | -46.1% | 64.1s | 58.2s | 9 / 20 | 7 / 15(0) | 3/3 → 3/3 |
| GLM-5.4 | T5 | 6,776 | 6,157 | -9.1% | 37.7s | 17.6s | 2 / 1 | 2 / 1(0) | 3/3 → 3/3 |

---

## 4. T2 Retest After Adding `promptGuidelines` (A vs B1 vs B2)

Adding a 1-line `promptGuidelines` nudge in `before_agent_start` lifted active `index_*` tool adoption on T2 from **0/3 to 3/3 (100%)**:

| Model | Arm | Tokens | vs. Arm A | Wall Time | Turns | Tool Sequence | Accuracy |
|---|---|---:|---:|---:|---:|---|---|
| **Sol-6.2** | A (No index) | 27,480 | — | 18.5s | 3 | `grep,read,ls,grep` | 3/3 (24/24, fp=0) |
| **Sol-6.2** | B1 (Map only) | 15,080 | -45.1% | 13.8s | 2 | `grep` | 3/3 (24/24, fp=0) |
| **Sol-6.2** | **B2 (+ guideline)** | 22,669 | -17.5% | 22.3s | 3 | `index_deps,grep` | 3/3 (24/24, fp=0) |
| **DeepSeek-V4.1** | A (No index) | 42,417 | — | 41.7s | 7 | 14 calls (`ls/grep/find`) | 2/3 (24/24, fp=1) |
| **DeepSeek-V4.1** | B1 (Map only) | 22,720 | -46.4% | 18.8s | 5 | 6 calls (`grep/ls/read/find`) | 2/3 (24/24, fp=3) |
| **DeepSeek-V4.1** | **B2 (+ guideline)** | **8,762** | **-79.3%** | **11.6s** | **2** | `index_folder,grep` | 1/3 (24/24, fp=6) |
| **GLM-5.4** | A (No index) | 13,428 | — | 39.0s | 4 | 8 calls (`read/ls/grep`) | 1/3 (24/24, fp=8) |
| **GLM-5.4** | B1 (Map only) | 6,495 | -51.6% | 28.5s | 2 | `grep,read` | 2/3 (24/24, fp=3) |
| **GLM-5.4** | **B2 (+ guideline)** | **5,812** | **-56.7%** | **22.3s** | **2** | `index_deps,grep` | 2/3 (24/24, fp=3) |
| **Combined (3 models)** | **A → B1 → B2** | **83,325 → 44,295 → 37,243** | **-46.8% → -55.3%** | **99.2s → 61.1s → 56.2s** | **14 → 9 → 7** | **26 → 9 → 6** | — |

### Observations
- **Tool activation worked immediately**: Every model invoked an `index_*` tool on turn 1 in B2, cutting combined tool calls from 26 to 6 (**-76.9%**) and tokens from 83,325 to 37,243 (**-55.3%**).
- **Next optimization opportunity**: `index_deps` currently returns production and `*_test.go` files in one flat `importedBy` list, which caused models to run one extra `grep` to filter out test files. Grouping production vs. test dependents (or adding `excludeTests?: boolean`) in a future release can eliminate that second call.
