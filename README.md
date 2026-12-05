# orange-peel

面向 Pi 的非侵入式项目多级索引与依赖地图扩展：剥开表层，快速看清项目结构。

扩展在 Pi 会话启动时增量扫描项目，并在成功的 `write` 或 `edit` 操作后自动更新对应文件。扩展只读取源码，绝不改写业务文件。索引缓存位于项目的 `.pi/cache/project-index.json`，可随时删除并重建。

## 安装与加载

### 方式 1：作为 Pi Git 包安装（推荐）

在 `~/.pi/agent/settings.json` 的 `packages` 中添加：

```json
{
  "packages": [
    "git:github.com/woyin/orange-peel"
  ]
}
```

### 方式 2：复制到全局或项目扩展目录

- 全局（所有项目生效）：`~/.pi/agent/extensions/orange-peel/`
- 项目级（仅当前项目生效）：`.pi/extensions/orange-peel/`

放置后在 Pi 中执行 `/reload`。

### 方式 3：临时试用

```bash
pi -e ./index.ts
```

Pi 运行时已提供 TypeBox，扩展无需安装外部运行时依赖。

## 命令与工具

### 斜杠命令
- `/index-refresh`：增量刷新索引。加 `--force` 可重新分析所有符合条件的文件。
- `/index-status`：显示已索引文件数、目录数和缓存位置。
- `/index-export [path]`：导出包含 Mermaid 目录依赖图的 `PROJECT_INDEX.md`（目标文件必须尚不存在，避免误覆盖）。
- `/index-clean-legacy [--apply] [--include-configs]`：扫描并清理旧版侵入式 `PROJECT_INDEX.md`、`FOLDER_INDEX.md` 与源码顶部自指文件头（默认只读预览；加 `--apply` 执行清理并自动刷新索引，加 `--include-configs` 同时删除旧插件配置文件）。

### 模型工具
- `index_overview`：查看项目全局概览、语言分布、顶层目录与目录级依赖边。
- `index_folder`：查看指定目录下的文件、导出符号与内外依赖。
- `index_deps`：查询单文件的正向依赖（`imports`）与反向引用（`importedBy`）。
- `index_refresh`：触发增量或全量刷新。

扩展还会在 `before_agent_start` 时将不超过 1000 个字符的项目概览注入 Pi 系统提示的 `project_index` 段落。

## 静态分析范围

- 支持常见导入与导出语法提取（TypeScript/JavaScript、Python、Go、Rust、Java/Kotlin、C/C++、C#、Swift、PHP、Ruby）。
- 内部依赖解析（`resolvedImports` 与 `importedBy`）支持 JavaScript/TypeScript 相对路径，以及基于 `go.mod` 的 Go 内部包路径（同时支持按包目录查询反向依赖）；目录概览会自动排除/降权 `*_test.go` 等测试文件符号。
- 自动跳过常见依赖、构建与工具目录（如 `node_modules`、`.git`、`dist`、`.pi` 等）、符号链接以及大于 512 KiB 的文件。

## 清理旧版侵入式索引

如果目标项目曾使用 `project-multilevel-index` 生成过静态索引文件和源码头部注释，可以直接在 Pi 中运行 `/index-clean-legacy`（默认预览，确认后运行 `/index-clean-legacy --apply`），也可以在终端使用附带的独立脚本安全清理（同样默认为只读预览模式）：

```bash
# 1. 预览将被清理的静态索引、顶部自指文件头与旧配置文件
node scripts/clean-legacy-index.mjs /path/to/your-project

# 2. 确认无误后执行清理（如需同时删除旧规则/配置文件，追加 --include-configs）
node scripts/clean-legacy-index.mjs /path/to/your-project --apply
```

## 测试

```bash
npm test
```

测试使用支持直接运行 TypeScript 和 `node:module` 中 `registerHooks` 的 Node.js 版本（如 Node.js 24+）。
