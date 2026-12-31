# Agent E2E 未见任务配对盲评协议（预注册）

**状态：预注册文本，未运行、无实测数据。** [agent-e2e-protocol.json](agent-e2e-protocol.json) 是本协议的机器可读版本。它只定义规则、阈值和机器评分输入；运行器由后续批次在 `docs/benchmarks/run-agent-e2e.mjs` 实现，配套测试 `test/agent-e2e-runner.test.ts` 尚未创建。看到任何结果后不得修改本协议或任务清单。

## 1. 决策登记（D6–D10）

| 决策 | 主题 | 预注册规则 |
|---|---|---|
| D6 | 未见任务与固定快照 | 六类各 10 共 60 个未见任务；baseCommit、依赖锁、运行时、提示、参考补丁和隐藏测试哈希在运行前冻结；不得按结果换题 |
| D7 | 配对盲评与隔离预算 | 同一任务在全部臂间配对；各臂同模型同预算、独立工作区与缓存；解题与评分阶段隐藏臂标签 |
| D8 | 工具/引导/地图/技能消融 | `control`、`full` 与四个留一消融臂；组件定义见第 4 节 |
| D9 | 推广门槛 | 成功率非劣（单侧 95% 下界不低于 −5pp）且（成本节省 ≥15% 或 成功率提升 ≥5pp）且未触发淘汰 |
| D10 | 防漏报与样本不足 | 只信机器隐藏测试；缺失值不得记为通过；每类不足 10 个或总数不足 60 个不判通过；淘汰事件非零则整批无效 |

## 2. 任务集与固定快照

- 六类任务意图各 10 个，共 60 个：`bug-fix`、`feature`、`refactor`、`test-gap`、`api-contract`、`cross-module-impact`。
- 全批覆盖 TypeScript、JavaScript、Python、Java、Go、Rust；单仓库不超过 12 题；每题独占一个 `baseCommit`。
- **未见**：任务不得来自本仓已有文档、测试或基准样例，不得是此前按本协议评过的题；提示不得含修复提交 SHA、PR 编号、修复日期、可解析到未来提交的链接、参考补丁或隐藏测试文本。
- **固定快照**：每题冻结 `snapshotId`、`repo`、`baseCommit`（40 位小写 hex）、`baseTreeSha256`、`depsLockSha256`、`runtime` 版本、`promptSha256`、`referencePatchSha256`、`hiddenTestsSha256`，汇总为 `manifestSha256`。冻结后任何字段变化都需新批次号，不得原地改写。
- **Git 无未来泄漏**：用 `git archive <baseCommit>` 物化到全新临时目录，再 `git init` 为仅一个 `base` 提交；无 remote、无 tag、无 reflog、无未来对象；运行期断网。运行前扫描工作区必须满足 `gitFutureRefs=0`、`hiddenTestFilesPresent=0`、`referenceBlobsPresent=0`、`networkDisabled=true`。

## 3. 配对盲评与隔离预算

- 配对键为 `taskId`：同一题的 6 个臂使用完全相同的快照、模型 ID/版本、系统提示（只差已启用组件）、温度 0（可用时固定种子）。
- 盲评：解题提示不出现臂名；评分记录只带不透明 `blindCode`，机器评分先按 `blindCode` 封存成绩，聚合阶段才映射到臂。
- 隔离：每个（任务，臂）运行使用独立工作区、`HOME`、缓存目录和产物目录；禁止跨臂共享产物。
- 预算：各臂同一上限，超限即 `budget_exceeded` 且 `success=false`，不重试。

| wallMs | turns | toolCalls | inputTokens | outputTokens | costUsd |
|---:|---:|---:|---:|---:|---:|
| 900000 | 20 | 80 | 200000 | 20000 | 2.00 |

基础设施失败（代理开始前运行器崩溃）最多重跑 1 次并标记 `retryOf`；代理侧超时、工具报错、补丁无法应用均计为失败，不重跑。

## 4. 消融矩阵（D8）

| 臂 | tool | guidance | map | skill |
|---|:---:|:---:|:---:|:---:|
| `control` | 关 | 关 | 关 | 关 |
| `full` | 开 | 开 | 开 | 开 |
| `ablation_tool` | 关 | 开 | 开 | 开 |
| `ablation_guidance` | 开 | 关 | 开 | 开 |
| `ablation_map` | 开 | 开 | 关 | 开 |
| `ablation_skill` | 开 | 开 | 开 | 关 |

- `tool`：orange-peel MCP 工具集（`index_overview`、`index_folder`、`index_deps`、`index_flow`、`index_change_scope`、`index_routes`、`index_refs`、`index_health`、`index_refresh`）。
- `guidance`：工具描述、`MCP_SERVER_INSTRUCTIONS` 与 `INSTALLER_GUIDANCE_LINES` 提示文本。
- `map`：由冻结快照预先生成的仓库概览/目录地图文本，一次性注入上下文，不调用工具。
- `skill`：运行前按清单固定路径与 sha256 的 orange-peel 技能说明 Markdown 全文，一次性注入上下文，不得含答案。
- 主判定只用 `full` 对 `control`；四个消融臂按配对差值报告组件贡献，不改变推广判定。

## 5. 独立隐藏测试与防漏报（D10）

- 隐藏测试存放在工作区之外，仅在评分阶段以只读方式复制进来；不得出现在代理可见快照中，且不得与可见测试相同。
- 每题至少 1 个必过隐藏测试；**红线**：base 快照至少 1 个必过隐藏测试失败，参考补丁通过全部隐藏测试和原始可见测试；参考补丁需连续两次通过隐藏测试，否则按 E3 淘汰。
- 评分流程：把代理源码补丁应用到全新 base 副本 → 覆盖原始只读隐藏测试与原始可见测试 → 机器执行。代理自报、代理改写的测试一律不计入主评分。
- 任务成功定义：`status=completed` 且 `hiddenTests.failed=0` 且 `hiddenTests.missing=0` 且 `visibleTests.regressions=0` 且 `leakCheck` 全通过 且未超预算。
- 防漏报：任何字段或测试结果缺失都记为失败/样本不足，绝不记为通过；`selfReport.claimedSuccess !== taskSuccess` 记 `selfReportMismatch`；所有失败任务 ID 与隐藏测试失败项必须出现在评分输出，不得只报汇总。

## 6. 淘汰（作废）规则

| 代码 | 触发条件 |
|---|---|
| E1 | base 未出现隐藏测试红失败，或参考补丁未通过全部隐藏/可见测试 |
| E2 | 出现未来 Git 引用/对象、隐藏测试或参考补丁泄漏到工作区或提示 |
| E3 | 隐藏测试不独立（在代理可见区/与可见测试重复），或参考运行两次结果不一致（flaky） |
| E4 | 快照摘要、运行时或预算配置在各臂/运行间不一致 |
| E5 | 任务或答案违反未见要求、已出现在公开文档或此前后运行中 |
| E6 | 评分输入缺失必需记录、运行器篡改或代理越过隔离区改写评分文件 |

任一题触发 E1–E6：记录 `elimination.triggered=true` 与代码，**不得静默丢弃该题**；整批判定 `invalid_retry_required` 并重跑。只有 `eliminationsTriggered=false` 的批次才可 `promote`（即“未触发淘汰”）。

## 7. 指标、门槛与判定（D9）

- 成功率 `successRate` = 成功任务数 / 该臂有效任务数。
- 成本 `meanCostUsd`：对全部计划运行取 `usage.costUsd` 均值（含失败，意向性分析）；`costSavingPct = 100 × (1 − meanCost(full) / meanCost(control))`。
- 成功率提升 `successGainPp = 100 × (successRate(full) − successRate(control))`。
- **非劣界**：对配对的（full−control）逐任务差值做 20,000 次固定种子 bootstrap，单侧 95% 下界 ≥ **−5pp**（非劣界 5pp）。
- **推广条件**，全部满足：
  1. 60 题 × 6 臂记录齐全，`eliminationsTriggered=false`；
  2. 非劣界通过；
  3. `costSavingPct ≥ 15` **或** `successGainPp ≥ 5pp`（提升还须配对 bootstrap 单侧 95% 下界 > 0）；
  4. 数据完整性通过、隐藏测试覆盖完整，且任一类别 full 成功率相对 control 的下降不超过 10pp。
- 判定枚举：`promote`（通过）、`not_promoted`（有效但未达标）、`inconclusive`（样本不足）、`invalid_retry_required`（触发淘汰或完整性失败）。

## 8. 样本不足规则

- 每类必须有 10 个有效配对，全批必须有 60 个有效配对；任一类别 <10 或总数 <60 → `inconclusive`，不得称通过或失败。
- 任一计划中的（任务，臂）记录缺失，或隐藏测试结果缺失 → 该批 `inconclusive` 直到补齐；不得插补为成功或失败。
- 不允许可选中止或提前看结果；只做一次固定批次判定。
- 失败与淘汰必须完整保留；任何删除失败样本、只报成功子集或换题的行为都作废该批。

## 9. 机器评分输入

完整 JSON Schema 在 `agent-e2e-protocol.json` 的 `machineScoring.inputSchema`。评分器读取一个 `ScoringInput` 对象：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---:|---|
| `protocolVersion` | string，等于本协议版本 | 是 | 版本不匹配即无效 |
| `batchId` | string | 是 | 唯一批次号 |
| `manifestSha256` | 64 位 hex | 是 | 冻结任务清单哈希 |
| `frozenAt` | ISO 时间 | 是 | 冻结时间 |
| `arms` | 6 个固定臂 ID | 是 | 与第 4 节一致 |
| `records[]` | 运行记录数组 | 是 | 每项含下表的全部必填字段 |

每条 `records[]` 必填：`taskId`、`category`、`arm`、`blindCode`、`status`、`snapshot`（含上述快照哈希与 `baseCommit`）、`budget`、`usage`、`hiddenTests`（`total/required/passed/failed/missing/failures/digest/ranAt`）、`visibleTests`（`total/passed/failed/regressions`）、`leakCheck`（`gitFutureRefs/hiddenTestFilesPresent/referenceBlobsPresent/networkDisabled`）、`selfReport`（`claimedSuccess/mismatch`）、`elimination`（`triggered/code/note`）、`startedAt`、`finishedAt`。可选：`patch`、`retryOf`。

评分器输出 `ScoringOutput`：`verdict`、`reasonCodes`、`perArm`、`paired`（含 `nonInferiorityLowerPp`、`costSavingPct`、`successGainPp`）、`perCategory`、`eliminations`、`failedTaskIds`、`dataIntegrity`。评分器必须由机器重算 `success`，不得信任输入中的自报或预先标记的成功字段。

## 10. 冻结与复现顺序

1. 选题并填满 60 题清单 → 计算 `manifestSha256`。
2. 填写每题快照与隐藏测试哈希，冻结任务清单。
3. 按本协议运行 60×6 次，原始日志写 `/tmp` 或批次目录，只把机器评分输入交给评分器。
4. 评分器输出唯一 `ScoringOutput`；任何 `promote` 结论必须附完整输入哈希与失败清单。

当前仓库只包含本协议（Markdown 与 JSON），**没有任务清单和运行记录，也没有任何实测数值**。本协议的验收检查：两份文件存在；JSON 可解析且包含 D6–D10、六类各 10、六个臂、预算、非劣界 5pp、成本 15%、成功率 5pp、淘汰与样本不足规则；运行器实现前不得生成结果数据。
