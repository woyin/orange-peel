# Orange Peel 开发路线图

1.0.0 已在本地 main 完成集成，见[验收记录](docs/development/verification.md)。表中各版本表示开发批次，未逐个发版。性能数据来自合成仓库，真实故障评测有两项未达到预设判定。测试推荐用于安排优先级，发布时仍运行全量测试。

| 里程碑 | 开发范围 | 验收条件 |
| --- | --- | --- |
| v0.8.2 | R01 穿透测试辅助模块，R02 统一测试分类，R03–R05 报告输入缺失、取消静默截断、增加可选严格模式，R06–R08 验证 Git 边界、文档和发布包 | 覆盖辅助模块循环、最短路径、深度限制、超过一万条候选、删除与重命名。默认文本输出保持兼容，缺失输入可触发全量回退 |
| v0.8.3 | Q01–Q08 自动化质量检查 | Node 22.18 和 24 分别验证源码、类型、构建产物、隔离安装、CLI 退出码和 MCP 握手。保存性能基线 |
| v0.9.0 | G01–G09 合并 Git 基线与工作区的变更影响 | 用临时仓库验证删除、重命名、导出与依赖变化、新增循环、暂存和未跟踪文件。基线不可用时明确报告，保持工作区不变 |
| v0.9.1 | E01–E07 为文件与测试展示影响路径 | 每条路径可追溯到导入证据，区分静态解析、候选和未解析引用。JSON 与文本对齐，截断可见 |
| v0.10.0 | P01–P08 复用反向图和循环信息，优化批量分析与刷新 | 在固定万文件仓库比较 1、10、100 个变更的耗时与内存。批量和逐个分析的集合与最短距离一致 |
| v0.11.0 | PR 摘要、CI 集成和真实任务评测 | 用全量执行作为对照，公开失败测试召回率、漏选案例、测试缩减率和回退比例。独立比较编码任务成功率 |
| v1.0.0 | 稳定接口和发布流程 | 固定 CLI、JSON、MCP 契约，验证缓存迁移、目标平台安装和已知限制 |

## D1–D10 验收状态与已知局限

12 个模型工具已在本地接线：`index_overview`、`index_folder`、`index_deps`、`index_flow`、`index_change_scope`、`index_routes`、`index_refs`、`index_health`、`index_refresh`、`index_impact`、`index_search`、`index_history`。后三个分别基于 `src/agent-impact.ts`、`src/agent-search.ts`、`src/agent-history.ts`。`index_change_scope` 的 `detail` 取 `summary`/`standard`/`full`（默认 `full`）；`impactOffset`/`impactNextOffset` 与 `offset`/`nextOffset` 独立分页，分页结果带 16 位十六进制 `snapshot`，索引漂移后需从 0 重新分页。Pi 的 `ORANGE_PEEL_CONTEXT` 取 `off`/`guidance`/`map`/`full`，默认 `full`；`off` 不读盘刷新地图。下表为本地验收状态，不代表发布，也不声称评测收益。

| 项 | 验收状态 | 已知局限 |
| --- | --- | --- |
| D1 索引新鲜度 | Pi 查询前刷新缓存索引；`index_change_scope` 校验命中文件 `mtime`/`size`（及 `ctime`），漂移自动增量重扫一次 | 只校验已索引文件；读取失败或仍漂移时通过 `staleFiles` 显式报告 |
| D2 分页与截断 | `impactOffset` 独立分页覆盖生产、传递、目录、测试与 `moduleOnly` 列表，越界返回空页，非法值报错；漂移后 `snapshot` 变化 | 漂移后旧偏移可能错位，必须从 0 重新分页 |
| D3 证据分类 | `detail=summary/standard/full`；紧凑输出固定报告 `limits.runtime="not-provided"`、`limits.execution="not-run"` | 仅静态索引与源码扫描证据；运行时覆盖需显式提供且可能过期 |
| D4 能力开放给 Agent | 提供 `index_impact`、`index_search`、`index_history`，复用现有分析逻辑 | 仅基于静态索引；不执行测试或任意命令；清单路径限制在仓库内 |
| D5 整个 Git Diff 一次分析 | `index_impact` 支持 `paths` 或 `base`（基线与工作区对比） | 需要完整 Git 历史；动态引用、子进程测试等静态图外关系仍可能漏选 |
| D6 上下文模式 | Pi 支持 `ORANGE_PEEL_CONTEXT=off/guidance/map/full`，默认 `full` | 尚未做有效对照实验，不宣称节省 Token；默认保持 `full` |
| D7 Skills 验证流程 | [skills/orange-peel-verify/SKILL.md](skills/orange-peel-verify/SKILL.md) 与 `scripts/verify-impact.mjs` 整理 `index_impact` 结果和显式机器回执 | 不执行测试；陈旧、截断、首轮或快照不匹配的回执只报未验证，不宣称通过 |
| D8 端到端评测 | 已具备预注册[协议](docs/benchmarks/agent-e2e-protocol.zh-CN.md)、机器评分器、可回放 fixtures 与 [D8 pilot 执行桥](docs/benchmarks/run-agent-pilot.mjs) | [两道真实模型试跑](docs/benchmarks/agent-pilot-results.zh-CN.md)已完成。尚未运行 60 题正式盲评，无法判断收益 |
| D9 自然语言定位与混合检索 | `index_search` 做本地词法检索（路径、符号、注释、字符串加权并补充相关依赖） | 无向量或嵌入；受扫描文件数与源码预算限制，无评测收益结论 |
| D10 Git 历史隐式影响 | `index_history` 提供可选共同修改相关性（`base` 默认 `HEAD`，`limit` 默认 50、上限 200） | 相关性非因果（`causal: false`）；排除 merge 与超过 20 个文件的提交；Git 输出与超时有上限 |

## 每批验收

先在独立工作树复现，再修复并保留回归用例。CLI 优先加载已存在的 dist，因此源码变更后先运行 `node scripts/build-mcp.mjs`，再运行 `node --test test/affected-cli.test.ts test/diff-impact.test.ts` 和 `npm test`。独立复核差异，合并后重建并重跑。测试推荐只覆盖可解析的静态依赖，无法判断时保留全量测试。修改索引或 scope 后按 [skills/orange-peel-verify/SKILL.md](skills/orange-peel-verify/SKILL.md) 核对 `index_impact` 输出与机器回执，再保留完整测试。
