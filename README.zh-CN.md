# orange-peel

[English](README.md) | **简体中文**

`orange-peel` 给编程 Agent 一张项目地图，让它少翻目录，按需查依赖、路由和改动影响范围。它以 [Pi](https://github.com/badlogic/pi-mono) 扩展运行，也内置零运行时依赖的标准 stdio MCP 服务 `orange-peel-mcp`，可供 Cursor、TRAE、Qoder、WorkBuddy、Claude Code、Codex CLI、OpenCode 等任意支持 MCP 的 Coding Agent 共用；确定性索引只读源码，建索引和更新均消耗 0 Token。

## 装完后，Agent 能看到什么

### Pi 会话自带项目地图

Agent 开始工作时就能看到已索引文件数、语言分布、主要目录的导出和跨目录依赖。下方节选自 `pallets/flask`，`→` 从导入方指向被导入方。

```text
<project_index>
Project index · 83 files · 21 folders
Languages: Python 83
src/ · 24 files · exports: App, AppContext, AppGroup, Blueprint, BlueprintSetupState
tests/ · 41 files · exports: AppError, AsyncMethodView, AsyncView, BlueprintError, FakePath
tests → src/flask
…
</project_index>
```

### 按需检查架构健康

调用 `index_health` 可直接看文件和目录的循环依赖、被多处导入的文件以及大文件。下方节选自 [pallets/flask](https://github.com/pallets/flask)。

```text
Project health · 35 production files (83 total) · 20 file cycles · 5 folder cycles · 4 large files (>=800 lines)
File cycles:
  src/flask/app.py → src/flask/cli.py → src/flask/app.py
  …
Folder cycles:
  src/flask → src/flask/json → src/flask
  …
High fan-in hotspots:
  src/flask/globals.py — 17 importers (12 prod)
  …
Large files (>=800 lines):
  src/flask/app.py — 1686 lines (Python)
  …
```

## 为什么选 orange-peel

- **零源码改动**。索引只读源码，适合直接用于现有仓库。
- **0 Token 索引维护**。本地确定性解析，增量更新 `.pi/cache/project-index.json`。缓存可以删除重建，交给 Agent 阅读的地图和查询结果仍计入上下文。
- **零运行时依赖**。MCP Server 只用 Node.js 内置模块，Pi 扩展复用 Pi 提供的运行环境。
- **有界输出，按需查询**。Pi 地图最多 1,000 字符，目录详情按页返回，小而扁平的仓库只需附带地图。

## 快速开始

### Pi

```bash
# 全局安装
pi install npm:pi-orange-peel

# 仅在当前项目安装
pi install -l npm:pi-orange-peel

# 临时试用
pi -e npm:pi-orange-peel

# 从 GitHub 安装
pi install git:github.com/woyin/orange-peel
```

已有 Pi 会话可运行 `/reload` 加载扩展。

### 任意支持 MCP 的 Coding Agent（Cursor、TRAE、Qoder、WorkBuddy、Claude Code、Codex CLI、OpenCode 等）

`orange-peel-mcp` 是标准零依赖 stdio MCP 服务（需要 Node.js 22.18+），与 Pi 扩展共用同一套索引引擎和 `.pi/cache/project-index.json` 缓存。所有工具均支持可选 `cwd` 参数，即使客户端未在目标仓库目录下启动也能直接指定项目根目录。

建议先全局安装，避免 `npx` 首次联网解析触发 MCP 客户端启动超时：

```bash
npm install -g pi-orange-peel
```

**通用标准 MCP JSON**（适用于 Cursor、TRAE、Qoder、WorkBuddy、Windsurf、Cline 等）

```json
{
  "mcpServers": {
    "orange-peel": {
      "command": "orange-peel-mcp"
    }
  }
}
```

**Claude Code** 全局注册服务：

```bash
claude mcp add -s user orange-peel -- orange-peel-mcp
```

**Codex CLI** 全局注册服务：

```bash
codex mcp add orange-peel -- orange-peel-mcp
```

**OpenCode** 将以下配置合并到 `opencode.json`：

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

*（如需免安装临时运行，可将命令替换为 `npx -y -p pi-orange-peel orange-peel-mcp`，但首次冷启动可能受网络影响触发超时。）*

在客户端读取的 `AGENTS.md` 或 `CLAUDE.md` 中加一行引导，让模型直接信任确定性结果、不再用 Shell 脚本重复统计：

> 用 `index_overview` 看项目结构，`index_folder` 看陌生目录，`index_deps` 查改动影响，`index_routes` 找路由，`index_refs` 查 Go 符号，`index_health` 查循环依赖和热点；直接信任其确定性输出，不要再写 Shell 脚本重复统计；已知标识符直接搜索或读文件。

建议将 `.pi/cache/` 加入 Git 全局忽略文件 `~/.gitignore_global`，避免提交本地索引缓存。

## 工具与命令

### 8 个模型工具（Pi 与 MCP 共用）

| 工具 | 何时使用 |
|---|---|
| `index_overview` | 初到仓库时查看语言分布、主要目录、导出符号和跨目录依赖。 |
| `index_folder` | 查看目录内的文件、导出和依赖。默认 ≤4,000 字符，有生产文件时折叠测试文件。用 `offset`、`limit` 分页，`maxChars` 控制长度，`includeTests` 展开测试。 |
| `index_deps` | 查询单个文件或 Go 包目录的正向依赖 `imports` 与反向引用 `importedBy`。 |
| `index_change_scope` | 一次 0-token 调用返回修改目标源码片段、直接符号调用方、多跳传递影响面、关联测试集以及文件/目录循环风险。 |
| `index_routes` | 按 URL 路径和可选的 HTTP 方法查页面或 API 路由候选。 |
| `index_refs` | 查 Go 符号声明、引用候选和接口实现候选。 |
| `index_health` | 查文件和目录的循环依赖、文件和 Go 包的高扇入热点，以及大文件（默认 ≥800 行）。 |
| `index_refresh` | 增量刷新索引，或传入 `force` 全量重建。 |

### 修改范围

由 Agent 从任务中提取精确路径、已索引的符号或静态 URL。例如，用 `{"symbol":"expressRoutes"}` 或 `{"path":"src/vanilla/shallow.ts"}` 调用 `index_change_scope`。命中唯一目标时，工具会返回声明与直接调用/引用的源码片段（支持 JS/TS/Python/Rust 别名、默认导出重命名、`tsconfig` 路径别名以及 Go/Java 同包引用），将仅导入模块但未引用目标符号的文件分流到 `moduleOnly`，并附带 `impact` 多跳影响面简报：传递受影响生产文件及跳数、受影响目录、直接与传递关联的测试集，以及基于 Tarjan 强连通分量的文件/目录循环依赖风险。若命中多个文件，可补充 `path` 等条件缩小范围，并用 `offset`（`nextOffset`）和 `impactLimit`（默认 20，上限 200）控制输出长度。所有只读 MCP 工具均已补齐标准 `readOnlyHint` 标注，兼容 Codex CLI 非交互模式。工具复用现有索引，模型调用为零。

安装 orange-peel 后，在目标 Git worktree 中执行以下命令。也可以在源码目录运行 `node scripts/check-change-scope.mjs`，参数相同。

```sh
scope_snapshot=$(mktemp)
orange-peel-scope snapshot > "$scope_snapshot"
# 编辑并测试获准修改的文件。
orange-peel-scope check "$scope_snapshot" src/express-routes.ts test/express-routes.test.ts
```

检查在同一 worktree 和同一 `HEAD` 上比较已暂存、未暂存及未跟踪的改动。任务开始前已有且保持原样的改动会被排除。重命名按新旧两个路径检查。退出码 `1` 表示存在越界路径，`2` 表示无法执行检查。检查覆盖 Git 可见的文件变化，要求路径使用 UTF-8，且 worktree 中没有未合并冲突、变动的子模块或未跟踪的嵌套 Git 仓库。

### 5 个 Pi 斜杠命令

| 命令 | 用途 |
|---|---|
| `/index-refresh [--force]` | 增量刷新索引。加 `--force` 重新分析所有符合条件的文件。 |
| `/index-status` | 查看文件数、目录数和缓存路径。 |
| `/index-health` | 在 Pi 中查看架构健康报告。 |
| `/index-export [path]` | 导出带 Mermaid 目录依赖图的 Markdown，默认写入 `PROJECT_INDEX.md`，目标须为新文件。 |
| `/index-clean-legacy [--apply] [--include-configs]` | 预览旧版索引清理。加 `--apply` 执行，可加 `--include-configs` 一并清理旧配置。 |

对小而扁平的仓库（<45 个文件、≤4 个目录、≤3 条跨目录依赖），Pi 只附带项目地图，省去额外的工具提示词。

## 支持范围与边界

| 维度 | 支持范围 | 已知边界或跳过规则 |
|---|---|---|
| 语言 | TS/JS、Vue、Svelte、Go、Python、Rust、Java、Kotlin、C/C++、C#、Swift、PHP、Ruby | 依赖、路由和符号的解析深度见下方各项。 |
| JS/TS 内部依赖 | 相对路径、`tsconfig.json` / `jsconfig.json` 的 `paths` 和 `baseUrl`、`package.json#imports`、npm/pnpm 工作区 | `imports` 解析静态相对目标。工作区包的条件导出须指向同一个已索引文件。 |
| 其他内部依赖 | Python 的 `pyproject.toml`、`src/` 布局和相对导入。Vue/Nuxt 与 Svelte/SvelteKit 的组件脚本及常用框架别名。Rust 本地模块和 Cargo 路径依赖。Java 包和类。Go 最近的 `go.mod` | Java 显式导入须能定位到唯一的源文件。Go 的反向引用按包统计，跳过 `go.work` 和 `replace`。 |
| Web 路由 | Next.js、Nuxt、SvelteKit、React Router、Express、NestJS、FastAPI、Django、Spring MVC、Go `net/http` | 按静态声明和文件约定查候选。运行时动态拼接、自定义框架配置、中间件和重写超出范围。 |
| Go 符号 | `index_refs` 查声明、引用和接口实现候选，返回源码位置 | 基于源码语法。接口实现按方法名匹配，构建标签、签名匹配和跨包内嵌超出范围。 |
| 安全跳过规则 | 扫描支持语言的常规文件 | 跳过 `node_modules`、`.git`、`dist`、`build`、`.next`、`target`、`vendor`、`.pi` 等目录、符号链接及 >512 KiB 的文件。 |

## 公开开源仓库实测结果

下列对照使用公开仓库。复跑三组对照需要提供源码快照、题目、评分条件和模型配置。仓库公开了通用脚本，原始运行配置未随这三组汇总数据一并发布。 [三臂消融评测脚本](docs/benchmarks/run-ablation.mjs)

### 1. 架构健康体检（`fastify`、`gin`、`flask`）

三组依次为 **无扩展 → v0.5.0 → v0.6.0**。百分比为 v0.6.0 相对 v0.5.0 的变化。

| 指标 | 无扩展 | v0.5.0 | v0.6.0 |
|---|---:|---:|---:|
| 总得分 | 9/10 | 9/10 | **10/10** |
| 工具调用 | 37 | 47 | **3（-93.6%）** |
| 搜索 | 18 | 10 | **0（-100%）** |
| 工具返回字符数 | 62,032 | 47,551 | **1,938（-95.9%）** |
| 上下文 Token | 132,455 | 129,791 | **44,156（-66.0%）** |
| 耗时 | 83.0s | 87.9s | **21.8s（-75.2%）** |

#### MCP 客户端实测（Codex CLI 与 Claude Code）

在相同的 3 个开源仓库（`fastify`、`gin`、`flask`）上，使用零冷启动的 `orange-peel-mcp` 配合“直接信任确定性结果”提示词，逐仓对比 **无 MCP → 启用 `orange-peel` MCP**：

**Codex CLI**（`gpt-6.2-sol`，`reasoning_effort=low`）

| 仓库 | 得分 | MCP / Shell 调用 | 耗时 | 输出 Token | 总 Token（含缓存） |
|---|---:|---|---:|---:|---:|
| `fastify`（JS/TS，300 文件） | 2/3 → **3/3** | 0/3 → **1/0** | 23.3s → **16.3s（-29.9%）** | 523 → **124（-76.3%）** | 94,993 → **68,802（-27.6%）** |
| `gin`（Go，99 文件） | 3/3 → **3/3** | 0/3 → **1/0** | 25.4s → **12.0s（-52.7%）** | 535 → **113（-78.9%）** | 93,642 → **68,837（-26.5%）** |
| `flask`（Python，83 文件） | 4/4 → **4/4** | 0/2 → **1/0** | 21.2s → **14.2s（-33.1%）** | 590 → **155（-73.7%）** | 70,793 → **68,929（-2.6%）** |
| **3 仓库合计** | **9/10 → 10/10** | **0/8 → 3/0** | **69.9s → 42.5s（-39.1%）** | **1,648 → 392（-76.2%）** | **259,428 → 206,568（-20.4%）** |

**Claude Code**（`claude-sonnet-5-5`）

| 仓库 | 得分 | MCP / Bash 调用 | 耗时 | 输出 Token | 费用（USD） |
|---|---:|---|---:|---:|---:|
| `fastify`（JS/TS，300 文件） | 1/3 → **3/3** | 0/3 → **1/0** | 16.1s → **6.9s（-57.4%）** | 1,565 → **379（-75.8%）** | $0.1019 → **$0.0831** |
| `gin`（Go，99 文件） | 3/3 → **3/3** | 0/3 → **1/0** | 17.3s → **5.8s（-66.4%）** | 1,057 → **265（-74.9%）** | $0.1007 → **$0.0815** |
| `flask`（Python，83 文件） | 4/4 → **4/4** | 0/1 → **1/0** | 10.5s → **6.1s（-41.9%）** | 1,220 → **283（-76.8%）** | $0.0907 → **$0.0838** |
| **3 仓库合计** | **8/10 → 10/10** | **0/7 → 3/0** | **43.9s → 18.8s（-57.2%）** | **3,842 → 927（-75.9%）** | **$0.2933 → $0.2484（-15.3%）** |

> **MCP 接入最佳实践**（Codex 与 Claude Code 实测验证）：
> 1. **避免 `npx` 冷启动超时**：优先全局安装 `npm install -g pi-orange-peel` 并直接配置 `"command": "orange-peel-mcp"`。实测 `npx` 首次联网解析容易触发 MCP 客户端启动超时，导致首轮静默丢工具。
> 2. **避免 Bash 重复复核**：自带 Bash 权限的 Agent（Codex / Claude Code）默认习惯再写 Shell/Python 脚本二次统计，在 `AGENTS.md` / `CLAUDE.md` 或任务提示里写明“直接信任 `orange-peel` 确定性输出”后，可稳定落到 1 次 MCP、0 次 Shell。

#### 企业级多模块 Spring Boot 实测（`macrozheng/mall`，524 个 Java 文件，6 个 Maven 模块）

本地 0-token 建索引耗时 **138 ms**。在同一题中同时要求定位 `POST /product/create` 的 Spring Controller、排查目录级循环依赖、找出全仓生产扇入最高文件与最大文件，在 Pi、Codex CLI 与 Claude Code 上对比 **无 `orange-peel` → 启用 `orange-peel`**：

| 客户端 · 模型 | 得分 | 工具调用（总 / 索引 / 搜索或 Shell） | 上下文 Token（含缓存） | 输出 Token | 耗时 |
|---|---:|---|---:|---:|---:|
| **Pi · `gpt-6.2-sol` (low)** | 4/4 → **4/4** | 15 (0/12) → **2 (2/0)** | 78,638 → **15,440（-80.4%）** | 730 → **172（-76.4%）** | 42.5s → **11.6s（-72.8%）** |
| **Pi · `DeepSeek-V4.1` (low)** | 4/4 → **4/4** | 9 (0/8) → **2 (2/0)** | 25,141 → **15,336（-39.0%）** | 336 → **171（-49.1%）** | 20.8s → **12.6s（-39.2%）** |
| **Pi · `gemini-4-neon` (low)** | 4/4 → **4/4** | 18 (0/11) → **2 (2/0)** | 54,515 → **8,854（-83.8%）** | 2,471 → **392（-84.1%）** | 52.7s → **17.4s（-67.0%）** |
| **Pi · `GLM-5.4` (low)** | 4/4 → **4/4** | 36 (0/34) → **3 (2/0)** | 234,328 → **10,105（-95.7%）** | 7,643 → **400（-94.8%）** | 113.3s → **16.8s（-85.2%）** |
| **Codex CLI · `gpt-6.2-sol` (low)** | 4/4 → **4/4** | 2 (0/2) → **2 (2/0)** | 71,239 → **70,029（-1.7%）** | 513 → **227（-55.8%）** | 24.7s → **19.5s（-20.7%）** |
| **Claude Code · `claude-sonnet-5-5`** | 4/4 → **4/4** | 3 (0/3) → **3 (2/0)** | 114,444 → **84,359（-26.3%）** | 1,135 → **491（-56.7%）** | 14.8s → **9.3s（-36.8%）** |

*（Claude Code 费用由 $0.1000 降至 $0.0905；全部 6 组有效运行均精准调用 `index_routes` + `index_health`，盲搜与 Shell 脚本调用归零。）*

**跨模块改动影响面评估**（重构 `JwtTokenUtil.java` 前，评估受影响的 Maven 模块、全部直接引用它的 Java 文件以及是否触及目录级循环依赖）：

| 客户端 · 模型 | 得分 | 工具调用（总 / 索引 / 搜索或 Shell） | 上下文 Token（含缓存） | 输出 Token | 耗时 |
|---|---:|---|---:|---:|---:|
| **Pi · `gpt-6.2-sol` (low)** | 3/3 → **3/3** | 6 (0/4) → **3 (1/2)** | 26,891 → **15,240（-43.3%）** | 335 → **271（-19.1%）** | 20.5s → **17.3s（-15.4%）** |
| **Codex CLI · `gpt-6.2-sol` (low)** | 3/3 → **3/3** | 3 (0/3) → **2 (2/0)** | 98,371 → **69,712（-29.1%）** | 685 → **305（-55.5%）** | 29.7s → **19.2s（-35.5%）** |
| **Claude Code · `claude-sonnet-5-5`** | 3/3 → **3/3** | 3 (0/3) → **3 (2/0)** | 110,696 → **85,033（-23.2%）** | 736 → **542（-26.4%）** | 15.3s → **10.1s（-34.0%）** |

上述 5 道架构体检、路由定位与跨模块改动影响面任务的完整原题与评分标准见：[docs/benchmarks/health-and-springboot-cases.json](docs/benchmarks/health-and-springboot-cases.json)。

### 2. 多跳改动影响面与循环风险（6 语言 × 3 Agent，54 次运行）

在 `zustand`（TS）、`flask`（Python）、`fastify`（JS）、`macrozheng/mall`（Java Spring Boot 多模块）、`gin`（Go）和 `ripgrep`（Rust 多 crate）上，使用 **Pi**、**Claude Code**、**Codex CLI**（均为 `low` 思考强度）进行三臂消融（每臂 18 次运行、72 个检查点）：

| 指标 | 无扩展 | `v0.6.0` | 增强版 `index_change_scope` | 相比无扩展 | 相比 `v0.6.0` |
|---|---:|---:|---:|---:|---:|
| 检查点通过（满分题） | 64/72（13/18） | 53/72（11/18） | **72/72（18/18）** | +8（+5 题） | +19（+7 题） |
| 工具调用总数 | 112 | 147 | **21** | **-81.3%** | **-85.7%** |
| 搜索 / Shell / 读文件 | 100 | 27 | **2** | **-98.0%** | **-92.6%** |
| 上下文 Token（含缓存） | 1,326,085 | 1,237,548 | **691,583** | **-47.8%** | **-44.1%** |
| 累计耗时 | 483.3s | 409.6s | **246.3s** | **-49.0%** | **-39.9%** |

Claude Code 与 Codex CLI 在 6 种语言上全部实现 **12/12 次一击命中**（1 次工具调用、0 次搜索/Shell、100% 满分）。完整分 Agent 数据、40 次符号级无强迫 A/B 与复现用例见：[变更范围与多跳影响面完整评测报告](docs/benchmark-change-scope.zh-CN.md) · [评测用例集](docs/benchmarks/change-scope-impact-cases.json)。

### 3. 多语言冷启动与跨模块导航（5 个仓库）

在 `woyin/SkillsManager`、`vue3-realworld`、`ripgrep`、`spring-petclinic` 和 `full-stack-fastapi-template` 测试架构理解、路由和反向依赖定位。每仓每组运行一次独立冷启动会话，题目不给文件路径。

| 指标 | 无扩展 → 启用 `orange-peel` |
|---|---:|
| 总得分 | 15/15 → 15/15 |
| `ls` 调用 | 8 → 0（-100%） |
| 源码搜索 | 16 → 9（-43.8%） |
| 上下文 Token | 138,803 → 115,595（-16.7%） |
| 耗时 | 109.0s → 95.8s（-12.1%） |

单独在 SkillsManager 的 3 模型对照中，冷启动任务节省 51% Token，跨模块影响面任务在补充工具引导后节省约 55% Token。 [SkillsManager 30 轮 3 模型完整对照报告](docs/benchmark-skills-manager.zh-CN.md)

### 4. 小型扁平库开销控制（4 个仓库）

有界分页把四仓合计工具输出从较旧版的 56,838 字符降到 7,080 字符（-87.5%）。配合自适应引导，这批小库的总上下文用量和耗时与无扩展组接近。

| 仓库 | 上下文 Token（无扩展 → 启用） | 耗时（无扩展 → 启用） |
|---|---:|---:|
| `spf13/cobra` | 21,380 → 22,064 | 20.2s → 19.3s |
| `encode/httpx` | 22,256 → 14,668 | 20.2s → 15.4s |
| `pmndrs/zustand` | 13,845 → 15,157 | 15.7s → 17.4s |
| `pallets/click` | 20,673 → 29,564 | 19.8s → 24.1s |
| **合计** | **78,154 → 81,453** | **75.9s → 76.2s** |

多目录仓库的首次结构探索、跨模块影响分析和架构体检最容易受益。单文件深读仍以源码阅读为主，小库的 Token 用量和耗时随任务与模型而变。

## 迁移：清理旧版侵入式索引

如果仓库中有 `project-multilevel-index` 生成的索引文件或 `Input/Output/Pos` 文件头，先在 Pi 运行 `/index-clean-legacy` 预览，确认后运行 `/index-clean-legacy --apply`。

也可从本仓库运行独立脚本。去掉 `--apply` 即可预览，加 `--include-configs` 可一并清理已知的旧配置。

```bash
node scripts/clean-legacy-index.mjs /path/to/project --apply
```

## 开发与测试

在仓库根目录使用 Node.js 24+ 运行测试。用 `pi -e ./index.ts` 从源码临时加载扩展。

```bash
npm test
```

## 致谢

多级项目索引的设计受 `Claudate/project-multilevel-index` 启发。 [原项目](https://github.com/Claudate/project-multilevel-index)

## 许可证

[MIT](LICENSE)
