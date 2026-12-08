# orange-peel

[English](README.md) | **简体中文**

面向 [Pi](https://github.com/badlogic/pi-mono) 的非侵入式项目多级索引与依赖地图扩展：剥开表层噪音，不改动任何业务源码，让 Coding Agent 快速看清项目结构。

## 为什么做 orange-peel

传统的 AI 索引方案通常会在每个源码文件顶部写入自指注释，并把大量 `FOLDER_INDEX.md` 提交进 Git，容易导致 diff 污染、文档过期以及每次编辑都消耗额外 LLM Hook Token。

`orange-peel` 采用现代、非侵入式架构：

- **零源码侵入**：只读源码，绝不向业务文件写入注释头或修改任何代码。
- **0-token 确定性维护**：在 Pi 进程内直接解析，在 `session_start` 以及每次成功的 `write` / `edit` 工具调用后自动增量更新。
- **缓存外置与原子写入**：索引持久化至 `<cwd>/.pi/cache/project-index.json`（临时文件原子替换），可随时删除重建。
- **零外部运行时依赖**：仅使用 Node.js 内置模块与 Pi 自带的 TypeBox 运行时。
- **轻量上下文 + 按需查询**：在 `before_agent_start` 注入不超过 1000 字符的顶层项目地图，并开放 7 个按需工具，避免把全量索引塞进上下文。

## 安装与加载

### 方式 1：从 npm 安装（推荐）

```bash
# 全局安装（所有项目生效）
pi install npm:pi-orange-peel

# 仅当前项目安装（写入 .pi/settings.json）
pi install -l npm:pi-orange-peel
```

或直接从 GitHub 安装：

```bash
pi install git:github.com/woyin/orange-peel
```

### 方式 2：免安装临时试用

```bash
pi -e npm:pi-orange-peel
```

### 方式 3：本地开发 / 手动复制

- 全局：复制到 `~/.pi/agent/extensions/orange-peel/`
- 项目级：复制到 `.pi/extensions/orange-peel/`
- 本地源码单次测试：`pi -e ./index.ts`

已有会话中执行 `/reload` 生效；通过 npm/git 安装后可用 `pi update --extensions` 升级版本。

> 建议将 `.pi/cache/` 加入全局 `~/.gitignore_global`，避免本地索引缓存进入版本库。

### 方式 4：通过 MCP 接入 Claude Code、Codex CLI 与 OpenCode

`pi-orange-peel` 内置零依赖 stdio MCP Server（`orange-peel-mcp`），与 Pi 扩展共享同一套核心引擎和 `.pi/cache/project-index.json` 缓存，一套包四端通用：

- **Claude Code**：
  ```bash
  claude mcp add orange-peel -- npx -y -p pi-orange-peel orange-peel-mcp
  ```
- **Codex CLI**（`~/.codex/config.toml`）：
  ```toml
  [mcp_servers.orange-peel]
  command = "npx"
  args = ["-y", "-p", "pi-orange-peel", "orange-peel-mcp"]
  ```
- **OpenCode**（`opencode.json`）：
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

> 提示：在 Claude Code / Codex / OpenCode 中，可在全局 `AGENTS.md` / `CLAUDE.md` 增加一行引导，让模型在合适场景调用 MCP 索引工具：  
> `Prefer index_deps for reverse impact (importedBy), index_routes for web routing, index_refs for Go symbol references, and index_folder for unfamiliar directory exports. Use index_health to audit architecture for circular dependencies, fan-in hotspots, and large files. Use grep/read directly for known identifiers.`

## 命令与工具

### 斜杠命令

| 命令 | 说明 |
|---|---|
| `/index-refresh [--force]` | 增量刷新项目索引；加 `--force` 可重新分析所有符合条件的文件。 |
| `/index-status` | 显示已索引文件数、目录数与缓存路径。 |
| `/index-export [path]` | 导出含 Mermaid 目录依赖图的 `PROJECT_INDEX.md`（目标文件必须尚不存在，避免误覆盖）。 |
| `/index-clean-legacy [--apply] [--include-configs]` | 扫描并清理旧版侵入式 `PROJECT_INDEX.md`、`FOLDER_INDEX.md` 与源码顶部自指文件头（默认只读预览）。 |
| `/index-health` | 在 Pi 中显示循环依赖、高扇入热点和大文件。 |

### 模型工具（Pi 和 MCP）

| 工具 | 用途 |
|---|---|
| `index_overview` | 查看项目全局概览、语言分布、顶层目录、主要导出符号与目录级依赖边。 |
| `index_folder` | 有界分页查看指定目录的生产文件、导出符号与内外依赖（默认 ≤4000 字符、折叠测试文件；支持 `offset`、`limit`、`maxChars`、`includeTests`）。 |
| `index_deps` | 查询单文件或 Go 包目录的正向依赖（`imports`）与反向引用（`importedBy`）。 |
| `index_routes` | 按 URL 路径和可选的 HTTP 方法查找页面或 API 路由候选。 |
| `index_refs` | 查找 Go 符号的声明、候选引用或接口实现候选。 |
| `index_health` | 无需调用模型即可检查文件和目录的循环依赖、文件和 Go 包的高扇入热点，以及大文件（默认至少 800 行）。 |
| `index_refresh` | 触发增量或全量刷新。 |

扩展会在 `before_agent_start` 时填充 `systemPromptOptions.sections.project_index`（≤1000 字符）。对于多目录或依赖复杂的仓库，还会按技术栈动态注入 `promptGuidelines`（仅 Go 仓库提示 `index_refs`，并明确已知标识符优先直用 `grep`/`read`）；对于小而扁平的仓库（<45 文件、≤4 目录、≤3 条跨目录边），仅注入项目地图而不强推重工具，避免额外开销。

## 静态分析范围

- **支持语言**：TypeScript/JavaScript、Vue、Svelte、Go、Python、Rust、Java、Kotlin、C/C++、C#、Swift、PHP、Ruby（内置注释与字符串字面量剥离，避免误匹配）。
- **内部依赖解析（`resolvedImports` 与 `importedBy`）**：
  - JavaScript/TypeScript 相对路径（支持 `.js` → `.ts`/`.tsx` 映射与 `/index.*` 解析）。
  - 使用最近的 `tsconfig.json` 或 `jsconfig.json` 解析 `paths` 和 `baseUrl`。支持仓库内 JSON 配置继承和已声明工作区包中的静态配置子路径。别名支持精确匹配和单个通配符。
  - Node `package.json#imports` 支持最近包作用域内的相对字符串目标和通配符。条件目标和外部目标保持未解析状态。
  - 按包名解析 npm 和 pnpm 工作区。读取 npm 工作区声明或 `pnpm-workspace.yaml` 的 `packages` 块，并解析静态 `exports` 或传统入口。当条件出口指向同一个已索引文件时，记录该依赖。
  - Python 支持显式相对导入和最近 `pyproject.toml` 范围内的绝对导入。覆盖平铺布局、`src/` 和 setuptools 的静态根目录 `package-dir` 配置。绝对 `from` 导入也可关联同名的本地子模块。
  - Vue 和 Svelte 从组件的脚本块提取 JS/TS 导入。支持 Nuxt 默认源码别名和 SvelteKit 的 `$lib/` 别名。
  - Rust 解析本地模块和 Cargo 路径依赖。Java 根据包名和类型名将显式导入关联到唯一的已索引源文件。
  - Go 包导入按最近的 `go.mod` 解析，支持模块位于仓库子目录。对 Go 文件使用 `importedBy` 时，结果列出导入该文件所属包的文件。暂不解析通过 `go.work` 或 `replace` 配置的跨模块导入。
- **Web 路由**。调用 `index_routes`，传入 `{"path":"/api/items/42","method":"GET"}`，可查找 Next.js、Nuxt、SvelteKit、React Router、Express、NestJS、FastAPI、Django、Spring MVC 和 Go `net/http` 的路由候选。结果包含处理器或声明文件，有来源行号时一并返回。查询基于文件命名约定和静态声明。运行时拼接的路由、自定义框架配置、中间件和重写规则超出范围。
- **Go 符号**。`index_folder` 列出 Go 声明，包含未导出名称。调用 `index_refs` 时，用 `path` 指定 Go 文件或包目录，用 `symbol` 指定声明名称。比如 `{"path":"backend/internal/store","symbol":"Save","receiver":"Store"}` 用于查方法引用。查询接口时传入 `"kind":"implementations"`，可查找同一模块中的候选类型。结果包含源码位置，并标明测试引用。
  - 引用查询基于源码语法。局部同名变量和不同类型上的同名方法可能产生额外匹配，间接的方法调用可能漏报。接口实现候选按方法名匹配。构建标签、方法签名、Go 方法集规则和跨包内嵌类型超出分析范围。
- **测试文件符号过滤**：目录概览优先展示生产代码导出符号，并过滤 Go 测试文件中的 `Test*`/`Benchmark*`/`Example*`/`Fuzz*` 符号。
- **安全跳过规则**：自动跳过常见依赖与构建目录（`node_modules`、`.git`、`dist`、`build`、`.next`、`target`、`vendor`、`.pi` 等）、符号链接以及大于 512 KiB 的文件。

## 清理旧版侵入式索引

如果旧项目曾使用 `project-multilevel-index` 生成过静态 `PROJECT_INDEX.md` / `FOLDER_INDEX.md` 和源码顶部 `Input/Output/Pos` 注释，可通过以下任一方式安全清理：

- **在 Pi 内直接清理**：运行 `/index-clean-legacy`（预览），确认后运行 `/index-clean-legacy --apply`（如需同时删除旧插件配置文件，追加 `--include-configs`）。
- **使用附带的独立脚本**（零依赖，默认只读预览）：

```bash
# 1. 预览将被清理的文件与头部数量（不修改任何文件）
node scripts/clean-legacy-index.mjs /path/to/your-project

# 2. 执行清理（自动保留 shebang、<?php 以及 Input: 之前的人工包/文件注释）
node scripts/clean-legacy-index.mjs /path/to/your-project --apply

# 3. 如需连同已知旧插件/规则配置文件一起删除
node scripts/clean-legacy-index.mjs /path/to/your-project --apply --include-configs
```

## A/B 对比实测数据

### v0.6.0 架构健康检查基准测试（`fastify`、`gin`、`flask`）

各列按 **无扩展 → v0.5.0 → v0.6.0** 排列。降幅以 v0.5.0 为基准。

| 仓库 | 得分 | 工具调用 | 搜索 | 工具返回字符数 | 上下文 Token | 耗时 |
|---|---:|---:|---:|---:|---:|---:|
| `fastify`（JS/TS，300 个文件） | 2/3 → 2/3 → 3/3 | 13 → 20 → 1 | 5 → 5 → 0 | 26,384 → 23,788 → 793 | 39,902 → 55,095 → 14,785 | 27.9s → 34.1s → 7.6s |
| `gin`（Go，99 个文件） | 3/3 → 3/3 → 3/3 | 12 → 12 → 1 | 5 → 4 → 0 | 11,326 → 12,758 → 629 | 33,350 → 37,246 → 14,679 | 25.1s → 27.3s → 6.4s |
| `flask`（Python，83 个文件） | 4/4 → 4/4 → 4/4 | 12 → 15 → 1 | 8 → 1 → 0 | 24,322 → 11,005 → 516 | 59,203 → 37,450 → 14,692 | 30.0s → 26.6s → 7.8s |
| **3 个仓库合计** | **9/10 → 9/10 → 10/10** | **37 → 47 → 3 (-93.6%)** | **18 → 10 → 0 (-100%)** | **62,032 → 47,551 → 1,938 (-95.9%)** | **132,455 → 129,791 → 44,156 (-66.0%)** | **83.0s → 87.9s → 21.8s (-75.2%)** |

可使用 [三组消融评测脚本](docs/benchmarks/run-ablation.mjs) 运行同类对照。

### v0.5.0：`index_folder` 有界分页与自适应引导实测（4 仓库三臂对照）

使用 `codex/gpt-6.2-sol`（`thinking: low`）在 4 个公开开源仓库（`spf13/cobra`、`encode/httpx`、`pmndrs/zustand`、`pallets/click`）上对比 **无扩展**、**0.5.0 前旧版** 与 **v0.5.0**（每仓每组 1 次独立冷启动会话，题目不给任何文件路径提示）：

| 仓库 | 主目录输出体积（旧 → v0.5） | 自适应引导 | 工具返回字符数（无扩展 → 旧 → v0.5） | 总上下文 Token（无扩展 → 旧 → v0.5） | 耗时（无扩展 → 旧 → v0.5） |
|---|---:|---|---:|---:|---:|
| `spf13/cobra`（Go，36 文件） | 30,728 → **3,838**（-88%） | 跳过（扁平小仓） | 2,768 → 35,724 → **1,914** | 21,380 → 38,250 → **22,064** | 20.2s → 21.8s → **19.3s** |
| `encode/httpx`（Python，60 文件） | 7,035 → **3,818**（-46%） | 启用 | 3,868 → 9,008 → **877** | 22,256 → 25,899 → **14,668** | 20.2s → 21.0s → **15.4s** |
| `pmndrs/zustand`（TS，52 文件） | 1,791 → **1,151**（-36%） | 启用 | 1,534 → 3,492 → **1,721** | 13,845 → 23,453 → **15,157** | 15.7s → 24.6s → **17.4s** |
| `pallets/click`（Python，91 文件） | 7,066 → **3,626**（-49%） | 启用 | 2,406 → 8,614 → **2,568** | 20,673 → 16,671 → 29,564 | 19.8s → 17.5s → 24.1s |
| **4 仓库合计** | **46,620 → 12,433（-73%）** | — | **10,576 → 56,838 → 7,080（较旧版 -87.5%）** | **78,154 → 104,273 → 81,453（较旧版 -21.9%）** | **75.9s → 84.9s → 76.2s（较旧版 -10.2%）** |

### 5 语言「启用 vs 不启用 `orange-peel`」对照

使用 `codex/gpt-6.2-sol`（`thinking: low`，每仓每组 1 次独立冷启动会话，测无文件路径提示的冷启动架构、路由与反向依赖任务）：

| 仓库（语言，文件数） | 正确率 | `ls` 探索 | 源码搜索（`grep`/`find`） | 总上下文 Token（无扩展 → 启用） | 耗时（无扩展 → 启用） |
|---|---:|---:|---:|---:|---:|
| `SkillsManager`（Go，185） | 3/3 → 3/3 | 1 → **0** | 3 → 3 | 29,482 → **24,433**（-17.1%） | 20.4s → **19.5s** |
| `vue3-realworld`（Vue/TS，92） | 3/3 → 3/3 | 5 → **0** | 4 → **1** | 31,032 → **24,471**（-21.1%） | 27.3s → **19.3s** |
| `ripgrep`（Rust，99） | 3/3 → 3/3 | 1 → **0** | 6 → **3** | 26,081 → 26,525（+1.7%） | 19.3s → **19.2s** |
| `spring-petclinic`（Java，50） | 3/3 → 3/3 | 0 → 0 | 1 → 1 | 21,025 → 25,260（+20.1%） | 19.5s → 22.0s |
| `full-stack-fastapi-template`（Python/TS，152） | 3/3 → 3/3 | 1 → **0** | 2 → **1** | 31,183 → **14,906**（-52.2%） | 22.5s → **15.8s** |
| **5 仓库合计** | **15/15 → 15/15** | **8 → 0（-100%）** | **16 → 9（-43.8%）** | **138,803 → 115,595（-16.7%）** | **109.0s → 95.8s（-12.1%）** |

> **实测总结**：`orange-peel` 在中大型、多目录、跨模块依赖密集的仓库上收益最清晰（总上下文 Token 降 17%–52%，`ls` 探索归零，盲搜近乎减半）。配合 v0.5.0 的 `index_folder` 有界分页（工具输出较旧版 -87.5%）与自适应引导，小型扁平库基本与无扩展打平、不再拖后腿。单轮会话指标存在正常模型随机波动，目录体积降幅为确定性结果。

### RDTools 的 Go 代码定位评测（0.4.0）

六轮 Pi 会话使用同一份 RDTools 源码。`0.4.0` 答对 9/9，`0.3.9` 答对 8/9。每轮源码搜索次数中位数从 5 次降到 2 次，总耗时中位数从 37.12 秒降到 22.92 秒。结果覆盖一个模型和三道 Go 代码定位题。[方法与六轮明细](docs/benchmark-rdtools-0.4.0.zh-CN.md)

### TS、JS、Rust 和 Java 项目对照（0.4.0）

在 date-fns、Express、ripgrep 和 Gson 上运行了 24 轮 Pi 会话。`0.3.9` 和 `0.4.0` 均答对 36/36。另对 2,029 个索引文件逐一比较，两版提取的导入、已解析依赖和导出完全一致。 [方法与 24 轮明细](docs/benchmark-language-projects-0.4.0.zh-CN.md)

### 开发预览版的框架路由与依赖定位

在九份固定开源快照上完成 54 个 Pi 会话。原 `0.4.0` 安装包与开发预览包都答对 81/81。每轮源码搜索中位数从 2 次降到 1 次，六个路由项目从 1.5 次降到 0 次。会话耗时中位数从 14.68 秒降到 13.81 秒，配对内的工具调用次数有增有减。打包 MCP 查到全部 12 条测试路由和 10 条指定双向依赖。 [评测方法与 54 轮明细](docs/benchmark-frameworks-preview.zh-CN.md)

### NestJS、Express、React Router 与 Go 路由

24 个 Pi 会话中，两版都答对 36/36。总体每轮搜索中位数均为 1 次，RDTools 从 6 次降到 4 次。打包 MCP 查到全部 8 条新增路由，打包索引器通过 5 条无匹配反例。 [评测方法与 24 轮明细](docs/benchmark-routing-round2.zh-CN.md)

### SkillsManager 评测

在真实开源 Go 仓库 [woyin/SkillsManager](https://github.com/woyin/SkillsManager)（**184 个代码文件、其中 181 个 Go 文件、29 个目录**，欢迎自行拉取复现与评审）上，使用 3 款模型（`Sol-6.2`、`DeepSeek-V4.1`、`GLM-5.4`，统一 `thinking: low`）完成了 **30 轮严格控变量 A/B 对比测试**。

所有运行均采用无状态冷启动（`--no-session --no-extensions --no-mcp --no-skills --no-context-files`），确保 A 组（无索引）与 B 组（`orange-peel`）之间**唯一变量就是本扩展**。

#### 1. 按模型汇总（5 题合计，A → B1）

| 模型（`thinking=low`） | 总 Token（A → B1） | Token 净省 | 总耗时（A → B1） | 提速 | 工具调用（A → B1） | 准确率 |
|---|---|---:|---|---:|---|---|
| **Sol-6.2** | 181,483 → 163,202 | **-10.1%** | 157.1s → 152.5s | +2.9% | 41 → 35 | 15/15 → 15/15 |
| **DeepSeek-V4.1** | 366,996 → 337,353 | **-8.1%** | 180.1s → 178.2s | +1.1% | 65 → 57 | 14/15 → 14/15 |
| **GLM-5.4** | 351,186 → 267,231 | **-23.9%** | 306.9s → 264.0s | **+14.0%** | 95 → 63 | 13/15 → **14/15** |
| **全量合计（30 轮）** | **899,665 → 767,786** | **-14.7%** | **644.1s → 594.7s** | **+7.7%** | **201 → 155** | **42/45 → 43/45** |

#### 2. 按任务类型汇总（3 模型合计，A → B1）

| 题号与场景 | 总 Token（A → B1） | Token 净省 | 总耗时（A → B1） | 提速 | 轮数（A → B1） | 工具调用（A → B1） |
|---|---|---:|---|---:|---|---|
| **T1 冷启动架构理解** | 180,480 → 88,368 | **-51.0%** | 135.0s → 94.4s | **+30.1%** | 24 → 15 | 71 → 37 |
| **T2 跨模块影响面分析** | 83,325 → 44,295 | **-46.8%** | 99.2s → 61.1s | **+38.4%** | 14 → 9 | 26 → 9 |
| **T3 端到端调用链定位** | 414,782 → 399,308 | -3.7% | 221.6s → 240.0s | -8.3% | 29 → 30 | 63 → 65 |
| **T4 功能修改方案设计** | 194,466 → 207,775 | +6.8% | 127.1s → 159.9s | -25.8% | 18 → 22 | 38 → 41 |
| **T5 单文件局部题（对照）** | 26,612 → 28,040 | +5.4% | 61.1s → 39.3s | +35.6% | 6 → 6 | 3 → 3 |

#### 3. 加入 `promptGuidelines` 后的 T2 复测（A → B1 → B2）

在 `before_agent_start` 补充 1 条极简引导规则后，3 款模型在 T2 中对 `index_*` 工具的主动调用率从 **0/3 提升至 3/3（100%）**：

| 组别（3 模型合计） | 总 Token | 相比 A 组 | 总耗时 | 轮数 | 工具调用 |
|---|---:|---:|---:|---:|---:|
| **A（无索引）** | 83,325 | — | 99.2s | 14 | 26 |
| **B1（仅地图 + 工具）** | 44,295 | -46.8% | 61.1s | 9 | 9（0 次 `index_*`） |
| **B2（+ `promptGuidelines`）** | **37,243** | **-55.3%** | **56.2s** | **7** | **6（3 次 `index_*`）** |

> **实测结论**：`orange-peel` 在**冷启动全局认知（T1，省 51% Token）**与**跨模块影响面分析（T2，省 55% Token、少 77% 工具调用）**上收益显著；在单文件局部深读（T5）中仅带来约 900–1,150 tokens 的极低固定开销；而在需要逐行通读多文件正文的深读任务（T3/T4）中，收益基本持平。

完整方法论、测试 Prompt 与全部 33 轮明细数据见：[docs/benchmark-skills-manager.zh-CN.md](docs/benchmark-skills-manager.zh-CN.md)。

## 测试

```bash
npm test
```

需要 Node.js 24+（支持直接运行 TypeScript 与 `node:module` 中的 `registerHooks`）。

## 致谢与灵感来源

本项目受 [Claudate/project-multilevel-index](https://github.com/Claudate/project-multilevel-index)（MIT 许可证）的多级项目索引理念启发。`orange-peel` 面向现代 Coding Agent（Pi）将该思路重构为零源码侵入、确定性 0-token 维护的外置缓存扩展，并提供 `/index-clean-legacy` 与 `scripts/clean-legacy-index.mjs` 帮助已使用过旧版静态索引与文件头注释的项目平滑迁移。

## 许可证

[MIT](LICENSE)
