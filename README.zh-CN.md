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
- **轻量上下文 + 按需查询**：在 `before_agent_start` 注入不超过 1000 字符的顶层项目地图，并开放 4 个按需工具，避免把全量索引塞进上下文。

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

> 提示：在 Claude Code / Codex / OpenCode 中，可在全局 `AGENTS.md` / `CLAUDE.md` 增加一行引导，让模型优先调用 MCP 索引工具：  
> `When index_overview, index_folder, or index_deps tools are available, prefer them for project orientation, directory exports, and file/package dependency lookup before broad grep/find.`

## 命令与工具

### 斜杠命令

| 命令 | 说明 |
|---|---|
| `/index-refresh [--force]` | 增量刷新项目索引；加 `--force` 可重新分析所有符合条件的文件。 |
| `/index-status` | 显示已索引文件数、目录数与缓存路径。 |
| `/index-export [path]` | 导出含 Mermaid 目录依赖图的 `PROJECT_INDEX.md`（目标文件必须尚不存在，避免误覆盖）。 |
| `/index-clean-legacy [--apply] [--include-configs]` | 扫描并清理旧版侵入式 `PROJECT_INDEX.md`、`FOLDER_INDEX.md` 与源码顶部自指文件头（默认只读预览）。 |

### 模型工具

| 工具 | 用途 |
|---|---|
| `index_overview` | 查看项目全局概览、语言分布、顶层目录、主要导出符号与目录级依赖边。 |
| `index_folder` | 查看指定目录下的文件、导出符号与内外依赖（根目录传 `.`）。 |
| `index_deps` | 查询单文件或 Go 包目录的正向依赖（`imports`）与反向引用（`importedBy`）。 |
| `index_refresh` | 触发增量或全量刷新。 |

扩展还会在 `before_agent_start` 时填充 `systemPromptOptions.sections.project_index`（≤1000 字符），并注入 1 条简短的 `promptGuidelines`，引导模型在查依赖/影响面与目录导出时优先使用 `index_deps` 和 `index_folder`。

## 静态分析范围

- **支持语言**：TypeScript/JavaScript、Go、Python、Rust、Java、Kotlin、C/C++、C#、Swift、PHP、Ruby（内置注释与字符串字面量剥离，避免误匹配）。
- **内部依赖解析（`resolvedImports` 与 `importedBy`）**：
  - JavaScript/TypeScript 相对路径（支持 `.js` → `.ts`/`.tsx` 映射与 `/index.*` 解析）。
  - 根目录 `tsconfig.json` 的 `paths` 别名支持精确匹配、单个通配符、按顺序尝试多个目标和可选的 `baseUrl`。配置继承和嵌套配置留待后续支持。
  - Node `package.json#imports` 支持最近包作用域内的相对字符串目标和通配符。条件目标和外部目标保持未解析状态。
  - Python 显式相对导入可以解析到唯一的 `.py` 文件或包的 `__init__.py`。
  - 基于 `go.mod` 模块前缀的 Go 内部包路径（支持按 Go 文件路径或包目录查询反向引用）。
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

在真实开源 Go 仓库 [woyin/SkillsManager](https://github.com/woyin/SkillsManager)（**184 个代码文件、其中 181 个 Go 文件、29 个目录**，欢迎自行拉取复现与评审）上，使用 3 款模型（`Sol-6.2`、`DeepSeek-V4.1`、`GLM-5.4`，统一 `thinking: low`）完成了 **30 轮严格控变量 A/B 对比测试**。

所有运行均采用无状态冷启动（`--no-session --no-extensions --no-mcp --no-skills --no-context-files`），确保 A 组（无索引）与 B 组（`orange-peel`）之间**唯一变量就是本扩展**。

### 1. 按模型汇总（5 题合计，A → B1）

| 模型（`thinking=low`） | 总 Token（A → B1） | Token 净省 | 总耗时（A → B1） | 提速 | 工具调用（A → B1） | 准确率 |
|---|---|---:|---|---:|---|---|
| **Sol-6.2** | 181,483 → 163,202 | **-10.1%** | 157.1s → 152.5s | +2.9% | 41 → 35 | 15/15 → 15/15 |
| **DeepSeek-V4.1** | 366,996 → 337,353 | **-8.1%** | 180.1s → 178.2s | +1.1% | 65 → 57 | 14/15 → 14/15 |
| **GLM-5.4** | 351,186 → 267,231 | **-23.9%** | 306.9s → 264.0s | **+14.0%** | 95 → 63 | 13/15 → **14/15** |
| **全量合计（30 轮）** | **899,665 → 767,786** | **-14.7%** | **644.1s → 594.7s** | **+7.7%** | **201 → 155** | **42/45 → 43/45** |

### 2. 按任务类型汇总（3 模型合计，A → B1）

| 题号与场景 | 总 Token（A → B1） | Token 净省 | 总耗时（A → B1） | 提速 | 轮数（A → B1） | 工具调用（A → B1） |
|---|---|---:|---|---:|---|---|
| **T1 冷启动架构理解** | 180,480 → 88,368 | **-51.0%** | 135.0s → 94.4s | **+30.1%** | 24 → 15 | 71 → 37 |
| **T2 跨模块影响面分析** | 83,325 → 44,295 | **-46.8%** | 99.2s → 61.1s | **+38.4%** | 14 → 9 | 26 → 9 |
| **T3 端到端调用链定位** | 414,782 → 399,308 | -3.7% | 221.6s → 240.0s | -8.3% | 29 → 30 | 63 → 65 |
| **T4 功能修改方案设计** | 194,466 → 207,775 | +6.8% | 127.1s → 159.9s | -25.8% | 18 → 22 | 38 → 41 |
| **T5 单文件局部题（对照）** | 26,612 → 28,040 | +5.4% | 61.1s → 39.3s | +35.6% | 6 → 6 | 3 → 3 |

### 3. 加入 `promptGuidelines` 后的 T2 复测（A → B1 → B2）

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
