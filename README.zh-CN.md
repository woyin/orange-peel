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

## A/B 对比实测亮点

在真实 184 文件 Go 仓库（`SkillsManager`）上，使用 3 款模型（`Sol-6.2`、`DeepSeek-V4.1`、`GLM-5.4`，`thinking: low`）执行全量 30 轮严格控变量 A/B 对比测试：

- **总体 Token 净收益**：5 类任务合计节省 **14.7%**（`GLM-5.4` 省 **23.9%**、`Sol-6.2` 省 **10.1%**、`DeepSeek-V4.1` 省 **8.1%**）。
- **冷启动架构理解（T1）**：Token 省 **51.0%**，耗时降 **30.1%**，工具调用减少 **47.9%**。
- **跨模块影响面分析（T2，启用 `promptGuidelines`）**：Token 省 **55.3%**，耗时降 **43.3%**，工具调用减少 **76.9%**（3 款模型 `index_*` 主动调用率达 100%）。
- **单文件局部对照题（T5）**：固定上下文开销仅约 900–1,150 tokens。

完整测试方案与逐轮数据见：[docs/benchmark-skills-manager.md](docs/benchmark-skills-manager.md)。

## 测试

```bash
npm test
```

需要 Node.js 24+（支持直接运行 TypeScript 与 `node:module` 中的 `registerHooks`）。

## 许可证

[MIT](LICENSE)
