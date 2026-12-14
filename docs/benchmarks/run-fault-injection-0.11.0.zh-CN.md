# 真实故障与 affected 推荐验证（v0.11.0，离线）

评测基线：`e3a4052`（docs: 记录首批影响分析合并验证与适用边界）
脚本与结果提交：`fdf671b`（test(bench): add offline fault-injection eval for affected recommendations）
本报告文件在其后的独立提交中入库，其 SHA 见 `git log -1 --format=%H`。

## 1. 目标与范围

回答一个具体问题：**本仓库的 affected 推荐测试集合（`orange-peel affected`）在真实源码变更导致真实测试失败时，能不能既不漏掉失败文件、又显著缩小执行范围？**

- 仅新增 `docs/benchmarks/` 下的可复跑离线评测脚本、固定案例与中文报告。
- 每个案例都在**隔离临时副本**中运行：不修改本仓库源码，不安装依赖（`node_modules`/.git/dist/.pi 不复制），不调用任何模型或网络。
- 失败判定取自 `node --test` 的**真实退出码**，按测试文件逐个执行，得到全量测试的实际失败文件集合。

## 2. 预先固定的案例与评分

案例与评分规则写在 `docs/benchmarks/fault-injection-cases.json`（先入库再出数，规则不随结果调整）：

| 口径 | 定义 |
| --- | --- |
| recall | `|全量失败文件 ∩ 推荐集合| / |全量失败文件|`；全量失败为 0 时记 `null` 并判定 inconclusive |
| reduction | `1 - |推荐集合| / 测试文件总数`（本次总数 30） |
| missed | 全量失败文件 − 推荐集合（漏选，漏选即必须回退全量） |
| overSelected | 推荐集合 − 全量失败文件（多选，浪费执行但不丢信号） |
| 回退规则 | `inputStatus ≠ indexed`、或存在漏选、或推荐集为空 → 必须回退全量 |

故障案例（4 个真实源码回归）：

| ID | 注入点 | 变更语义 |
| --- | --- | --- |
| F1 | `src/flow.ts` | 最短路径 `maxDepth` 判定 `>=` 改 `>`（深度上限差一） |
| F2 | `src/health.ts` | `isTestFile` 不再把 `test` 目录识别为测试目录 |
| F3 | `src/symbol-ranges.ts` | 语言映射丢掉 `svelte` |
| F4 | `docs/benchmarks/run-ablation.mjs` | `normPath` 不再去掉尾部斜杠（非 src 的脚本文件） |

独立编码任务对照（1 个真实历史任务）：**T1** = `eb728af`「反向影响分析穿透测试 helper 继续遍历」的 src 部分。前置态取 `9efc913:src/change-impact.ts` + `e3a4052:test/affected-cli.test.ts`（合并后的判定测试），修复态取 `e3a4052:src/change-impact.ts`。验收要求：修复前全量必须真实失败（红线），修复后推荐子集全绿**且**全量 30/30 全绿。

> 说明：T1 最初用 `eb728af:test/affected-cli.test.ts` 作为判定测试，但该 blob 早于 `9efc913` 引入的 `inputStatus` 字段，自身就是过期断言（修复后仍失败）。这是夹具选择错误，已改为合并后版本；改动发生在首次出数之后，未改动任何评分规则。

## 3. 结果（`fault-injection-results.json`）

| 案例 | 全量失败文件 | 推荐集合 | recall | reduction | missed | 需回退 | 判定 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F1 flow 深度差一 | `test/flow.test.ts`（1/30 失败） | 4 个 | 1.0 | 86.67% | 无 | 否 | pass |
| F2 test 目录识别 | 无（30/30 全绿） | 14 个 | null | 53.33% | 无 | 否 | inconclusive |
| F3 svelte 语言丢失 | `test/symbol-ranges.test.ts` | 1 个 | 1.0 | 96.67% | 无 | 否 | pass |
| F4 run-ablation normPath | `test/ablation-runner.test.ts` | 1 个 | 1.0 | 96.67% | 无 | 否 | fail（预期被推翻，见下） |

读法：

- **F1**：唯一真实失败文件被选中；另选 3 个未失败文件（`folder-pagination`/`go`/`mcp`）是可接受的过度选择，仍省掉 26 个文件。
- **F2 是覆盖缺口，不是工具缺陷**：注入后全量 30 个测试全部通过，说明当前测试**没有**锁住 `isTestFile` 的 `test` 目录识别。此时推荐了 14 个文件，但没有可判定的失败信号，因此记 inconclusive，不能算通过。
- **F3/F4 精确命中**：推荐集合与全量失败集合完全一致，无多选。
- **F4 的失败来自预注册预期被数据推翻**：我原本假设非 src 的 `docs/**/*.mjs` 不在索引内、应触发回退；实测 `inputStatus = indexed` 且推荐精确命中，工具表现好于预期。按“预期不回退”判定记 fail，并在此如实保留，不改写规则。

## 4. 独立编码任务全量验收对照（T1）

| 环节 | 观测 |
| --- | --- |
| 前置态全量 | 30 个文件中 `test/affected-cli.test.ts` 失败（红线成立，任务真实生效） |
| 推荐集合 | 7/30（reduction 76.67%），`inputStatus = indexed` |
| 红线是否被推荐集合覆盖 | **未覆盖**：漏选 `test/affected-cli.test.ts` |
| 应用修复后跑推荐子集 | 7/7 全绿 |
| 应用修复后跑全量 | 30/30 全绿 |
| 判定 | **fail**（`subsetCoveredRedLine = false`） |

这是本次最重要的负面证据：**子集全绿并不等于验收通过**。根因是 `test/affected-cli.test.ts` 用 `execFileSync` 以子进程方式调用 `scripts/check-change-scope.mjs`，静态 import 图上没有任何边连到 `src/change-impact.ts`，所以推荐集合看不到它。也就是说，凡是“通过子进程 / CLI 冒烟 / 动态加载”间接验证的测试，静态影响分析都存在系统性盲区，必须回退全量，或由人工/规则补充“改动 X 必跑 CLI 冒烟测试”。

## 5. 收益与回退结论（不夸大）

- 在能被静态 import 图覆盖的故障（F1/F3/F4）上，recall = 1.0，执行面缩减 86.67%–96.67%，无漏选。
- 收益边界明确：**仅当失败能在静态依赖图上解释时成立**。F4 表明非 `src/` 的 JS 脚本同样可被索引覆盖。
- 必须回退全量的两类真实情况：① 推荐集合存在 missed（T1 的子进程耦合案例）；② `inputStatus ≠ indexed` 或推荐集为空（本次 4 个案例都未触发，属已记录但未被证据支持的路径）。
- F2 说明“全绿”也可能是覆盖缺口，affected 无法替代测试充分性本身。

## 6. 复跑方式

```bash
node docs/benchmarks/run-fault-injection.mjs        # 约 33 秒，写出 fault-injection-results.json
node --test test/fault-injection.test.ts            # 案例/评分自洽性检查（离线，<1 秒）
```

脚本行为：建立 5 个 `/tmp` 临时副本（1 个 baseline 绿线校验 + 4 个故障案例）以及 1 个编码任务副本，任务结束即删除；对每个副本先跑全量（逐文件退出码），再调用公开 CLI `scripts/check-change-scope.mjs affected --json` 取推荐集合，最后按 §2 规则打分。

## 7. 限制

- 故障为人工注入的点状回归（真实文件、真实测试、真实执行），不等价于线上事故的复合成因。
- 判定粒度为测试文件，不区分文件内单个用例；推荐集合使用 CLI 默认 `depth = ∞`，未评测 `--depth` 限制下的召回。
- 样本量小（4 故障 + 1 任务，共 30 个测试文件），只对本仓库成立，不能外推到其他项目规模。
- 未覆盖：索引过期（`refresh` 边界）、并发编辑、CI 分片、跨语言测试发现。
- T1 的夹具修正（§2 说明）发生在首次出数之后，虽未改评分规则，但属于过程披露项。
