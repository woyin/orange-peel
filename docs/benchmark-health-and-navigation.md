# Architecture Health, Spring Boot & Navigation Benchmarks

Detailed tables for the architecture health audits, MCP client verification, enterprise Spring Boot evaluation, multi-language cold-start navigation, and flat-repository overhead checks.

Reusable ablation runner: [docs/benchmarks/run-ablation.mjs](benchmarks/run-ablation.mjs) · Health & Spring Boot cases: [docs/benchmarks/health-and-springboot-cases.json](benchmarks/health-and-springboot-cases.json).

## 1. Architecture Health Audit (`fastify`, `gin`, `flask`)

Each cell follows **No ext → v0.5.0 → v0.6.0**. Percent changes compare v0.6.0 with v0.5.0.

| Repository | Score | Tool calls | Searches | Tool chars | Context tokens | Time |
|---|---:|---:|---:|---:|---:|---:|
| `fastify` (JS/TS, 300 files) | 2/3 → 2/3 → 3/3 | 13 → 20 → 1 | 5 → 5 → 0 | 26,384 → 23,788 → 793 | 39,902 → 55,095 → 14,785 | 27.9s → 34.1s → 7.6s |
| `gin` (Go, 99 files) | 3/3 → 3/3 → 3/3 | 12 → 12 → 1 | 5 → 4 → 0 | 11,326 → 12,758 → 629 | 33,350 → 37,246 → 14,679 | 25.1s → 27.3s → 6.4s |
| `flask` (Python, 83 files) | 4/4 → 4/4 → 4/4 | 12 → 15 → 1 | 8 → 1 → 0 | 24,322 → 11,005 → 516 | 59,203 → 37,450 → 14,692 | 30.0s → 26.6s → 7.8s |
| **Total (3 repos)** | **9/10 → 9/10 → 10/10** | **37 → 47 → 3 (-93.6%)** | **18 → 10 → 0 (-100%)** | **62,032 → 47,551 → 1,938 (-95.9%)** | **132,455 → 129,791 → 44,156 (-66.0%)** | **83.0s → 87.9s → 21.8s (-75.2%)** |

### MCP Client Verification (Codex CLI & Claude Code)

Same 3-repository health audit via stdio MCP (**No MCP → `orange-peel` MCP**):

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

### Enterprise Multi-Module Spring Boot (`macrozheng/mall`, 524 Java files, 6 Maven modules)

0-token local indexing completed in **138 ms**. Combined Spring MVC route (`POST /product/create`) + architecture health audit (**Without `orange-peel` → With `orange-peel`**):

| Client · Model | Score | Tool calls (Total / Index / Search or Shell) | Context tokens (incl. cache) | Output tokens | Wall time |
|---|---:|---|---:|---:|---:|
| **Pi · `gpt-6.2-sol` (low)** | 4/4 → **4/4** | 15 (0/12) → **2 (2/0)** | 78,638 → **15,440 (-80.4%)** | 730 → **172 (-76.4%)** | 42.5s → **11.6s (-72.8%)** |
| **Pi · `DeepSeek-V4.1` (low)** | 4/4 → **4/4** | 9 (0/8) → **2 (2/0)** | 25,141 → **15,336 (-39.0%)** | 336 → **171 (-49.1%)** | 20.8s → **12.6s (-39.2%)** |
| **Pi · `gemini-4-neon` (low)** | 4/4 → **4/4** | 18 (0/11) → **2 (2/0)** | 54,515 → **8,854 (-83.8%)** | 2,471 → **392 (-84.1%)** | 52.7s → **17.4s (-67.0%)** |
| **Pi · `GLM-5.4` (low)** | 4/4 → **4/4** | 36 (0/34) → **3 (2/0)** | 234,328 → **10,105 (-95.7%)** | 7,643 → **400 (-94.8%)** | 113.3s → **16.8s (-85.2%)** |
| **Codex CLI · `gpt-6.2-sol` (low)** | 4/4 → **4/4** | 2 (0/2) → **2 (2/0)** | 71,239 → **70,029 (-1.7%)** | 513 → **227 (-55.8%)** | 24.7s → **19.5s (-20.7%)** |
| **Claude Code · `claude-sonnet-5-5`** | 4/4 → **4/4** | 3 (0/3) → **3 (2/0)** | 114,444 → **84,359 (-26.3%)** | 1,135 → **491 (-56.7%)** | 14.8s → **9.3s (-36.8%)** |

## 2. Multi-Language Cold-Start Navigation (5 Repos)

| Repository (Language, Files) | Accuracy | `ls` calls | Source searches (`grep`/`find`) | Context tokens (No ext → `orange-peel`) | Wall time (No ext → `orange-peel`) |
|---|---:|---:|---:|---:|---:|
| `woyin/SkillsManager` (Go, 185) | 3/3 → 3/3 | 1 → **0** | 3 → 3 | 29,482 → **24,433** (-17.1%) | 20.4s → **19.5s** |
| `vue3-realworld` (Vue/TS, 92) | 3/3 → 3/3 | 5 → **0** | 4 → **1** | 31,032 → **24,471** (-21.1%) | 27.3s → **19.3s** |
| `ripgrep` (Rust, 99) | 3/3 → 3/3 | 1 → **0** | 6 → **3** | 26,081 → 26,525 (+1.7%) | 19.3s → **19.2s** |
| `spring-petclinic` (Java, 50) | 3/3 → 3/3 | 0 → 0 | 1 → 1 | 21,025 → 25,260 (+20.1%) | 19.5s → 22.0s |
| `full-stack-fastapi-template` (Python/TS, 152) | 3/3 → 3/3 | 1 → **0** | 2 → **1** | 31,183 → **14,906** (-52.2%) | 22.5s → **15.8s** |
| **Total (5 repos)** | **15/15 → 15/15** | **8 → 0 (-100%)** | **16 → 9 (-43.8%)** | **138,803 → 115,595 (-16.7%)** | **109.0s → 95.8s (-12.1%)** |

## 3. Small / Flat Repository Overhead Check (4 Repos)

| Repository | Folder output (pre-0.5 → bounded) | Context tokens (no ext → bounded) | Wall time (no ext → bounded) |
| --- | ---: | ---: | ---: |
| `spf13/cobra` | 30,728 → 3,838 | 21,380 → 22,064 | 20.2s → 19.3s |
| `encode/httpx` | 7,035 → 3,818 | 22,256 → 14,668 | 20.2s → 15.4s |
| `pmndrs/zustand` | 1,791 → 1,151 | 13,845 → 15,157 | 15.7s → 17.4s |
| `pallets/click` | 7,066 → 3,626 | 20,673 → 29,564 | 19.8s → 24.1s |
| **Total (4 repos)** | **46,620 → 12,433** | **78,154 → 81,453** | **75.9s → 76.2s** |
