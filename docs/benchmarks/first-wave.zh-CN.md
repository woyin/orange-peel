# F2 与 F4 补充验证｜首轮反馈和全量回退

保留 [1.0 原结果](fault-injection-v1.json) 和[原判定](fault-injection-cases.json)。这次是看到原结果后的探索性实验。两跳深度来自 F2 的已知依赖分布，不能当作独立验证过的最优参数。

## 首轮实际执行了什么

在临时副本注入故障，调用当前版本 `affected --strict --json --depth 2`，将候选和真实测试文件清单取交集。首轮实际执行选中的文件，随后独立执行全套测试逐文件比对。遇到未索引输入、空输入或没有可执行候选时，评测脚本运行全套测试。CLI 本身仅输出候选和退出码。

| 案例 | 默认候选 | 两跳首轮执行 | 首轮发现全量失败 | 说明 |
| --- | ---: | ---: | ---: | --- |
| F1 深度边界 | 13/34 | 5/34 | 1/1 | 命中 |
| F2 测试目录分类 | 21/34 | 16/34 | 1/1 | 失败在第二跳，另 5 个候选在第三跳 |
| F3 Svelte 识别 | 7/34 | 7/34 | 1/1 | 命中 |
| F4 路径归一化 | 1/34 | 1/34 | 1/1 | 直接导入，无需回退 |
| T1 历史回放 | 10/30 | 4/30 | 0/1 | 首轮全绿，实际漏掉 `test/affected-cli.test.ts` |

F2 默认缩减率为 38.24%，仍低于原标准 50%。两跳首轮相对全量少执行 52.94% 的测试文件，相对默认候选少 5 个。由于另行跑了全量，这不是 CI 节省率。未测量实际时间收益。

F4 原判定要求回退。`test/ablation-runner.test.ts` 直接导入 `docs/benchmarks/run-ablation.mjs`，后者被索引，工具选中了唯一失败文件。保留原判定失败。另用未索引的 `package.json` 做对照，严格模式返回 1 和 `partial`，评测脚本执行全量 34 个文件，全部通过。该对照验证了回退机制，未向清单中注入故障。

## 同次改动的测试能发现哪些失败

新运行的 `--pilot` 在 `changedTestBaseline` 中对比同次改动的测试与默认推荐。历史任务使用 `baseCommit` 到 `fixCommit` 的 Git 差异，注入任务使用实际编辑文件。两组都与可执行测试文件清单取交集，并按同一次全量运行的失败文件计分。

| 字段 | 含义 |
|---|---|
| `changedTests`、`changedHits` | 同次改动的测试及其中失败的文件 |
| `additionalTests`、`additionalHits` | 默认推荐额外选中的未修改测试及其中失败的文件 |
| `missedByBoth` | 两种方法都漏掉的失败文件 |

这组数据衡量额外覆盖，不能据此推算节省的时间。旧版归档保留原始字段。`firstWave` 仍记录两跳首轮的实际运行结果。

## 复跑

使用有完整 Git 历史的检出目录。`--pilot` 为评测参数，默认产品行为保持不变。`firstWave.missed` 是实际全量测试后才能观察的漏选，不能作为首轮运行前的自动判断依据。

```sh
npm run build
node docs/benchmarks/run-fault-injection.mjs --pilot --out /tmp/orange-pilot.json
```

[补充实验数据](first-wave-results.json) · [管理层试点建议](../pilot-brief.zh-CN.md)
