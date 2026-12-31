# orange-peel

[English](README.md) | **简体中文**

`orange-peel` 给编程 Agent 一张项目地图，让它少翻目录，按需查依赖、路由和改动影响范围。它以 [Pi](https://github.com/badlogic/pi-mono) 扩展运行，也内置零运行时依赖的标准 stdio MCP 服务 `orange-peel-mcp`，可供 Cursor、TRAE、Qoder、WorkBuddy、Claude Code、Codex CLI、OpenCode 等任意支持 MCP 的 Coding Agent 共用；确定性索引只读源码，建索引和更新均消耗 0 Token。

[管理层试点建议](docs/pilot-brief.zh-CN.md) · [试点执行方案](docs/pilot-plan.zh-CN.md) · [测试推荐的实测与边界](docs/benchmarks/first-wave.zh-CN.md)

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

Pi 会话上下文由 `ORANGE_PEEL_CONTEXT` 控制：

| 取值 | 行为 |
| --- | --- |
| `off` | 不注入项目地图和工具引导，地图不读盘刷新。 |
| `guidance` | 只注入现有工具引导。 |
| `map` | 只注入项目地图。 |
| `full`（默认） | 同时注入项目地图和工具引导。 |

### 任意支持 MCP 的 Coding Agent（Cursor、TRAE、Qoder、WorkBuddy、Claude Code、Codex CLI、OpenCode 等）

`orange-peel-mcp` 是标准零依赖 stdio MCP 服务（需要 Node.js 22.18+），与 Pi 扩展共用同一套索引引擎和 `.pi/cache/project-index.json` 缓存。所有工具均支持可选 `cwd` 参数，即使客户端未在目标仓库目录下启动也能直接指定项目根目录。

全局安装后，为检测到的 Claude Code、Codex、Cursor 和 Pi 配置 MCP。

```bash
npm install -g pi-orange-peel
orange-peel install --with-guidance
# 查看状态或卸载配置
orange-peel status
orange-peel uninstall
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

> 用 `index_overview` 看项目结构，`index_folder` 看陌生目录，`index_deps` 查改动影响，`index_routes` 找路由，`index_refs` 查 Go 符号，`index_health` 查循环依赖和热点；用 `index_impact` 查一批改动路径或 Git 基线的影响，用 `index_search` 做本地词法查找，用 `index_history` 查可选的 Git 共同修改证据；直接信任其确定性输出，不要再写 Shell 脚本重复统计；已知标识符直接搜索或读文件。

建议将 `.pi/cache/` 加入 Git 全局忽略文件 `~/.gitignore_global`，避免提交本地索引缓存。

## 比较一次改动的影响

在 Git 仓库根目录运行。下面用分支与 `main` 的共同祖先作为基线，也可以把 `--base` 换成具体提交。

```sh
base=$(git merge-base main HEAD)
orange-peel-scope impact --baseline --base "$base" --explain --markdown
orange-peel-scope impact --baseline --base "$base" --explain --json
```

`--baseline` 在临时目录重建旧索引，同时分析当前已暂存、未暂存和未跟踪的非忽略文件。删除文件时先查 `baseline.impactedTests`，再查 `worktree.impactedTests`。已删除或改名的测试可能只有旧路径。`changeSet` 记录路径变化，`changes` 列出导出、依赖边与新增循环成员。Git 能识别的改名按新旧路径配对。此模式不能与文件参数或 `--stdin` 混用，基线不可用时返回 2。默认 `impact` 仍只按当前索引分析。

`--explain` 给两个版本分别增加 `evidence`。`paths` 从引用方指向改动文件，`resolved` 表示可解析的静态导入，`candidate` 包括 Go 包级关系、相对脚本 URL 和条件导入的回退路径。`unresolved` 列出检查路径中未解析的相对导入。双快照模式还会列出其他文件中原先可解析、现在失效的相对导入，便于定位删除或改名后未更新的调用方。`skipped` 给出输入未索引的原因。解释最多展示 500 个路径节点和 50 个未解析引用，超限时 `truncated` 为真。`--limit` 默认每组 30 项，最多 500 项。`--depth` 限制生产文件和测试列表，目录及风险仍按完整图统计。

升级到 1.0 后，首次刷新自动重建旧缓存。CLI 和 MCP 可单独安装，Pi 扩展由宿主提供 TypeBox。索引无需调用模型，返回给模型的内容仍占用上下文。请保留全量测试作为发布验收，特别是涉及动态加载、改名或配置变化时。

## 工具与命令

### 12 个模型工具（Pi 与 MCP 共用）

| 工具 | 何时使用 |
|---|---|
| `index_overview` | 初到仓库时查看语言分布、主要目录、导出符号和跨目录依赖。 |
| `index_folder` | 查看目录内的文件、导出和依赖。默认 ≤4,000 字符，有生产文件时折叠测试文件。用 `offset`、`limit` 分页，`maxChars` 控制长度，`includeTests` 展开测试。 |
| `index_deps` | 查询单个文件或 Go 包目录的正向依赖 `imports` 与反向引用 `importedBy`。 |
| `index_flow` | 在本地追踪 `from → to`（文件路径或导出符号）的最短静态依赖链及每跳导入片段，支持反向自动探测。 |
| `index_change_scope` | 一次调用返回修改目标源码片段、直接符号调用方、多跳传递影响面、关联测试集以及文件/目录循环风险。 |
| `index_routes` | 按 URL 路径和可选的 HTTP 方法查后端/页面路由声明，并一并返回前端 HTTP/跳转调用方（`fetch`、`axios`、`router.push`、`<Link>`）。 |
| `index_refs` | 查 Go 符号声明、引用候选和接口实现候选。 |
| `index_health` | 查文件和目录的循环依赖、文件和 Go 包的高扇入热点，以及大文件（默认 ≥800 行）。 |
| `index_refresh` | 增量刷新索引，或传入 `force` 全量重建。 |
| `index_impact` | 按 `paths` 或 Git `base` 查询多跳影响和测试候选（基于 `src/agent-impact.ts`）。支持 `explain`、`symbolWave`、`limit`（默认 30，上限 200）以及可选的 `testList`/`coverageMap`/`coverageFunction`；返回 `counts`、`truncated` 和 `inputStatus`。只读，不执行测试或命令。 |
| `index_search` | 在索引内的路径、符号、注释和字符串中做本地词法检索（`query`，`limit` 默认 10、上限 50），基于 `src/agent-search.ts`。返回带证据的排序文件命中及相关导入，不调用嵌入或模型。 |
| `index_history` | 对单个仓库相对 `path` 查询可选的 Git 共同修改相关性（`base` 默认 `HEAD`，`limit` 默认 50、上限 200），基于 `src/agent-history.ts`。返回共同修改次数、比例和提交证据；仅为相关性（`causal: false`），排除 merge 与超过 20 个文件的提交。 |

### 修改范围

由 Agent 从任务中提取精确路径、已索引的符号或静态 URL。例如，用 `{"symbol":"expressRoutes"}` 或 `{"path":"src/vanilla/shallow.ts"}` 调用 `index_change_scope`。命中唯一目标时，工具会返回声明与直接调用/引用的源码片段（支持 JS/TS/Python/Rust 别名、默认导出重命名、`tsconfig` 路径别名以及 Go/Java 同包引用），将仅导入模块但未引用目标符号的文件分流到 `moduleOnly`，并附带 `impact` 多跳影响面简报：传递受影响生产文件及跳数、受影响目录、直接与传递关联的测试集，以及基于 Tarjan 强连通分量的文件/目录循环依赖风险。若命中多个文件，可补充 `path` 等条件缩小范围，并用 `offset`（`nextOffset`）和 `impactLimit`（默认 20，上限 200）控制输出长度。返回源码片段前，`index_change_scope` 会校验命中文件的磁盘新鲜度（`mtime`/`size`），发现漂移自动增量重扫一次并在异常时返回 `staleFiles`。所有只读 MCP 工具均已补齐 `readOnlyHint` 标注，并在 MCP `initialize` 握手时自动下发精简 `instructions`。工具复用现有索引，模型调用为零。`detail` 可取 `summary`、`standard` 或 `full`（默认 `full`）：`full` 保持现有输出；`standard` 保留证据字符串和影响面列表，省略路由调用方片段；`summary` 只保留总数、偏移和分页游标，省略证据字符串与影响面条目。紧凑输出固定包含 `limits.runtime` = `not-provided` 与 `limits.execution` = `not-run`。`offset`/`nextOffset` 分页候选与引用；`impactOffset`/`impactNextOffset` 独立分页影响面与 `moduleOnly` 列表（负数或非整数报错，越界返回显式空页）。分页影响面结果带 16 位十六进制 `snapshot`，翻页间保持稳定，索引漂移后会变化；`snapshot` 变化时应从 0 重新分页。

安装 orange-peel 后，在目标 Git worktree 中执行以下命令。也可以在源码目录运行 `node scripts/check-change-scope.mjs`，参数相同。

```sh
scope_snapshot=$(mktemp)
orange-peel-scope snapshot > "$scope_snapshot"
# 编辑并测试获准修改的文件（支持文件路径或 file#symbol 函数级白名单）。
orange-peel-scope check "$scope_snapshot" src/express-routes.ts#expressRoutes test/express-routes.test.ts

# 按静态依赖推荐测试候选，或一键生成可贴进 PR 的 Markdown 风险简报：
git diff --no-renames --name-only HEAD | orange-peel-scope affected --stdin --quiet --strict
orange-peel-scope impact --base HEAD --markdown
```

`affected --json --test-list tests.json` 接受测试框架发现的文件清单，格式为非空 JSON 数组，每一项为已索引的项目相对路径。依赖遍历完成后，`runnableTests` 列出清单中的候选，`unlistedCandidates` 列出未在清单中的候选。清单遗漏的真实测试也可能出现在后者中。

在可信基线目录运行 `node "$OP/scripts/refresh-coverage.mjs" tests.json snapshot.json -- node --test`，`OP` 为安装目录。采集成功后，使用 `affected --json --test-list tests.json --coverage-map snapshot.json --coverage-function 函数名 文件路径` 优先运行命中该函数的测试。过期时 `coverageOrder` 回退到完整清单。

加上 `--coverage-map map.json` 可补充动态依赖。`coverageOrder` 合并改动测试、运行时命中和静态可运行候选，与 `firstWave` 独立。输入不完整时返回整个测试清单。请保留全量验证。详见 [V8 采集示例和 Express 实测](docs/benchmarks/runtime-coverage.zh-CN.md)。

确认测试和构建都不依赖指定文档后，可用 `affected --strict --json --ignore-doc readme.md`。每个 `--ignore-doc` 指定一个区分大小写的 `.md` 相对路径，不支持通配符。`ignoredDocs` 列出实际排除项，`inputFiles` 和 `inputStatus` 仅描述剩余输入。全部排除时状态为 `empty`，退出码为 0。其他未索引文件仍触发严格回退。请单独保留文档检查。

`affected --json --symbol-wave` 另列 `firstWave` 路径，完整的 `affectedTests` 仍保留。对单个已索引的 Java 生产文件，如果测试候选超过 30 个且有直接测试，首轮保留全部一跳测试，间接测试延后。多输入、无直接测试或输入不完整时不做这项缩减。Agent 可设 `symbolWave: true`，调整 `limit` 只影响展示。首轮通过仍需验证剩余候选。

对直接导入纯具名重导出模块的 JS/TS 测试尝试延后无关符号，支持简单别名和以分号结尾的语句。遇到通配导出、运行时代码、无法解析的关系或部分输入未索引时保留候选。不能与 `--depth` 同用。模块副作用仍可能影响测试，请继续运行完整测试，首轮仅用于安排执行顺序。

`affected --explain` 为每个候选附加最短依赖链（`via`，从改动文件到测试），默认输出保持不变。`affected --json` 的 `inputStatus` 为 `indexed`（输入均已索引）、`partial`（存在未索引路径，见 `missingFiles`）或 `empty`（无输入）。`--strict` 遇到未索引路径时仍输出已知候选，并以状态码 1 退出，建议回退到全量测试。命令执行错误返回 2。`--no-renames` 保留旧路径，以便发现删除和重命名。Git 示例不含未跟踪文件。已索引仅表示输入存在，动态引用仍可能漏选，测试目录中的辅助模块也可能列为候选。

使用 `file#symbol` 时，检查以任务快照中的工作树内容为基准。快照会为已有改动的可识别源码保存逐行 SHA-256 摘要，不保存源码正文。请将快照保存在仓库外并在检查后删除。新建的未跟踪文件按全部行检查。删除文件、符号链接、只有暂存状态变化而无可比文本、旧快照缺少必要摘要等情况会返回 `2`。逐行摘要仅覆盖不含 NUL、至多 512 KiB 且不超过 20,000 行的文件。文件级审批仍可用于这些路径。符号边界按当前源码静态推断，建议同时审阅 Git 差异。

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

## 验证工作流（D7）

[skills/orange-peel-verify/SKILL.md](skills/orange-peel-verify/SKILL.md) 是仓库内可选的验证技能，把真实 `index_impact` JSON 和明确提供的机器测试回执整理成可核对的验证报告。它区分静态命中、历史命中、当前执行、未验证项和回退，遇到陈旧、截断或仅有首轮通过的回执时拒绝宣称全部通过，校验影响结果 `snapshot` 与回执快照绑定，且绝不执行测试脚本。配套工具为 `scripts/verify-impact.mjs`。无论报告结论如何，发布前仍需运行完整测试套件。

## D1–D10 验收状态与已知局限

以下为本地集成状态，不代表已发布，也不声称评测收益。完整验收状态记录在 [ROADMAP.zh-CN.md](ROADMAP.zh-CN.md)。

| 项 | 验收状态 | 已知局限 |
| --- | --- | --- |
| D1 索引新鲜度 | Pi 查询前刷新缓存索引；scope 校验 `mtime`/`size`（含 `ctime`），漂移自动增量重扫一次 | 只校验已索引文件；读取失败或仍漂移时通过 `staleFiles` 报告 |
| D2 分页与截断 | `impactOffset`/`impactNextOffset` 与 `offset` 独立分页生产、传递、目录、测试和 `moduleOnly` 列表；索引漂移后 `snapshot` 变化 | 漂移后旧偏移可能错位，需从 0 重新分页 |
| D3 证据分类 | `detail=summary/standard/full`；紧凑输出报告 `limits.runtime: "not-provided"`、`limits.execution: "not-run"` | 仅静态索引与源码扫描证据；运行时覆盖需显式提供且可能过期 |
| D4 能力开放给 Agent | `index_impact`、`index_search`、`index_history` 分别基于 `src/agent-impact.ts`、`src/agent-search.ts`、`src/agent-history.ts` | 仅基于静态索引；不执行测试或任意命令；清单路径限制在仓库内 |
| D5 整个 Git Diff 一次分析 | `index_impact` 支持 `paths` 或 `base`（基线与工作区对比） | 需要完整 Git 历史；动态引用与子进程测试等静态图外关系仍可能漏选 |
| D6 上下文模式 | Pi 支持 `ORANGE_PEEL_CONTEXT=off/guidance/map/full`，默认 `full`；`off` 不读盘刷新地图 | 尚未做有效对照实验，不宣称节省 Token；默认保持 `full` |
| D7 Skills 验证流程 | [skills/orange-peel-verify/SKILL.md](skills/orange-peel-verify/SKILL.md) 与 `scripts/verify-impact.mjs` 归并 `index_impact` 与显式机器回执 | 不执行测试；陈旧、截断、首轮或快照不匹配的回执只报未验证 |
| D8 端到端评测 | 已具备预注册[协议](docs/benchmarks/agent-e2e-protocol.zh-CN.md)、机器评分器、可回放 fixtures 与 [pilot 执行桥](docs/benchmarks/run-agent-pilot.mjs) | [两道真实模型试跑](docs/benchmarks/agent-pilot-results.zh-CN.md)已完成。尚未运行 60 题正式盲评，无法判断收益 |
| D9 自然语言定位与混合检索 | `index_search` 本地词法检索（路径、符号、注释、字符串加权并补充相关依赖） | 无向量或嵌入；受扫描文件数与源码预算限制；无评测收益结论 |
| D10 Git 历史隐式影响 | `index_history` 提供可选共同修改相关性（`base` 默认 `HEAD`，`limit` 默认 50、上限 200） | 相关性非因果（`causal: false`）；排除 merge 与超过 20 个文件的提交；Git 输出与超时有上限 |

## 支持范围与边界

| 维度 | 支持范围 | 已知边界或跳过规则 |
|---|---|---|
| 语言 | TS/JS、Vue、Svelte、Go、Python、Rust、Java、Kotlin、C/C++、C#、Swift、PHP、Ruby | 依赖、路由和符号的解析深度见下方各项。 |
| JS/TS 内部依赖 | 相对路径、`tsconfig.json` / `jsconfig.json` 的 `paths` 和 `baseUrl`、`package.json#imports`、npm/pnpm 工作区 | `imports` 解析静态相对目标。工作区包的条件导出须指向同一个已索引文件。 |
| 其他内部依赖 | Python 的 `pyproject.toml`、`src/` 布局和相对导入。Vue/Nuxt 与 Svelte/SvelteKit 的组件脚本及常用框架别名。Rust 本地模块和 Cargo 路径依赖。Java 包和类。Go 最近的 `go.mod` | Java 显式导入须能定位到唯一的源文件。Go 的反向引用按包统计，跳过 `go.work` 和 `replace`。 |
| Web 路由 | Next.js、Nuxt、SvelteKit、React Router、Express、NestJS、FastAPI、Django、Spring MVC、Go `net/http` | 按静态声明和文件约定查候选。运行时动态拼接、自定义框架配置、中间件和重写超出范围。 |
| Go 符号 | `index_refs` 查声明、引用和接口实现候选，返回源码位置 | 基于源码语法。接口实现按方法名匹配，构建标签、签名匹配和跨包内嵌超出范围。 |
| 安全跳过规则 | 扫描支持语言的常规文件 | 跳过 `node_modules`、`.git`、`dist`、`build`、`.next`、`target`、`vendor`、`.pi` 等目录、符号链接及 >512 KiB 的文件。 |
| 静态分析边界 | 基于源码语法与静态导入关系推断影响范围 | 子进程测试（如启动编译后二进制的集成测试）、运行时动态拼接路径、反射与依赖注入、条件编译裁剪、符号级重导出后的别名调用不在静态图内。推荐集合可能包含测试夹具等辅助模块，建议结合 `affected --explain` 核对依赖链后再决定是否跳过全量测试。 |

## 公开开源仓库实测结果

[四批评测汇总与 696 条逐次记录](docs/benchmarks/results.zh-CN.md) · [真实故障回放与 Java 首轮调度](docs/benchmarks/oss-native.zh-CN.md)。各批任务和基线不同，报告保留了退步结果和未采用的方案。

[六个开源项目的 96 次配对评测](docs/benchmarks/oss-paired.zh-CN.md)覆盖 Flask、Cobra、Day.js、Zustand、ripgrep 和 Gson，列出分项目退步及两版都漏选的三处测试。可复用[双轮配对脚本](docs/benchmarks/run-oss.mjs)和[三臂消融脚本](docs/benchmarks/run-ablation.mjs)。

消融评测脚本会在调用 Pi 前检查全部用例，并将每组完成的结果保存到 `<outputPath>.partial`。中断后请保留该文件，另选输出路径重新运行。成功汇总后，中间文件会改名为指定的 JSON 文件。并发评测请使用不同的输出路径。

| 评测专题 | 覆盖范围 | 核心结果 | 完整报告与用例 |
|---|---|---|---|
| **依赖链 `index_flow` 与前后端跨层追踪**（v0.8.0） | `fastify`、`flask` 与全栈 Express/React（Pi & Claude Code，12 次） | `index_flow` **100% 一步命中**（调用 **-50%**）；跨层 `index_routes` 使 Pi 调用 **-50%**（0 `grep`）、Claude 耗时 **-52%** | [完整报告](docs/benchmark-change-scope.zh-CN.md) |
| **多跳改动影响面与循环风险**（v0.7.0） | 6 语言 × 3 Agent（Pi、Claude Code、Codex CLI），共 54 次 | 准确率 **72/72（100%）**（无扩展 64/72、v0.6.0 53/72）；工具调用 **-81.3% / -85.7%**，Token **-47.8% / -44.1%**，耗时 **-49.0% / -39.9%** | [完整报告](docs/benchmark-change-scope.zh-CN.md) · [用例集](docs/benchmarks/change-scope-impact-cases.json) |
| **符号级范围、零提示 MCP 与 `affected` CLI**（v0.7.0） | 40 次无强迫符号 A/B + 12 次零提示 MCP + 5 仓 CLI 实测 | 符号范围调用 **-50.0%**；零提示 MCP 调用 **-23.1%**；`affected` 耗时 **138–292 ms**，跳过 **57.9%–89.7%** 无关测试 | [完整报告](docs/benchmark-change-scope.zh-CN.md) |
| **架构健康体检与 Spring Boot 多模块**（v0.6.0） | `fastify`、`gin`、`flask`、`macrozheng/mall`（Pi、Codex、Claude） | 架构体检调用 **-93.6%**、Token **-66.0%**、耗时 **-75.2%**；Spring Boot 524 文件建索引 **138 ms** | [完整报告](docs/benchmark-health-and-navigation.zh-CN.md) · [用例集](docs/benchmarks/health-and-springboot-cases.json) |
| **多语言冷启动与小仓开销控制** | 5 个多语言仓库 + 4 个小型扁平库 + `SkillsManager` 30 轮对照 | 冷启动 `ls` **-100%**、搜索 **-43.8%**、Token **-16.7%**（`SkillsManager` 最高省 **55%**）；小仓保持中性 | [冷启动与小仓](docs/benchmark-health-and-navigation.zh-CN.md) · [SkillsManager](docs/benchmark-skills-manager.zh-CN.md) |

> **MCP 接入建议**：优先全局安装 `npm install -g pi-orange-peel` 并配置 `"command": "orange-peel-mcp"` 以避免 `npx` 启动超时。已内置标准 `readOnlyHint` 标注与 `initialize.instructions`；对带 Bash 权限的客户端（如 Codex CLI），在 `AGENTS.md` 中补充“信任 `orange-peel` 确定性结果”可进一步减少 Shell 复核。

## 迁移：清理旧版侵入式索引

如果仓库中有 `project-multilevel-index` 生成的索引文件或 `Input/Output/Pos` 文件头，先在 Pi 运行 `/index-clean-legacy` 预览，确认后运行 `/index-clean-legacy --apply`。

也可从本仓库运行独立脚本。去掉 `--apply` 即可预览，加 `--include-configs` 可一并清理已知的旧配置。

```bash
node scripts/clean-legacy-index.mjs /path/to/project --apply
```

## 开发与测试

使用 Node.js 22.18 或 24 在仓库根目录运行下列检查。`verify` 依次检查 TypeScript、构建、全套测试和 npm 包离线安装。Pi 扩展需满足宿主自己的 Node.js 要求，使用 `pi -e ./index.ts` 从源码加载。

```bash
npm ci --ignore-scripts
npm run verify
```

## 致谢

多级项目索引的设计受 `Claudate/project-multilevel-index` 启发。 [原项目](https://github.com/Claudate/project-multilevel-index)

## 许可证

[MIT](LICENSE)
