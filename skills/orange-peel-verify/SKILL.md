---
name: orange-peel-verify
description: "把真实 index_impact/index_change_scope JSON 与明确提供的机器测试回执整理成只读核对报告，区分静态命中、历史命中、当前执行、未验证和回退。用于 blast-radius、interrogate、plan-precheck、run-refactor、why 的最终验证环节，拒绝用陈旧、截断或仅首轮(firstWave)通过宣称全部通过。"
---

# Orange Peel Verify

只读核对：整理真实 `index_impact` JSON 与外部测试机器明确提供的回执，产出核对报告。**本技能和校验脚本绝不执行测试、脚本或 Shell 命令**，也不修改任何源码。

## 三步

### 1. 固定快照并收集输入

- 取真实影响 JSON（工具返回原样保存，不改写）：`index_change_scope`（含 `impact.impactedTests`、`snapshot`、`staleFiles`、`impactTruncated`、`status`）或 `index_impact`/`queryImpact`（含 `affectedTests`、`firstWave`、`truncated`、`commit`、`inputStatus`、`missingFiles`）。不要伪造或手工改写 JSON。
- 固定工作区快照：`orange-peel-scope snapshot > /tmp/op-snap.json`，再运行 `node scripts/verify-impact.mjs --snapshot-id /tmp/op-snap.json` 打印规范快照 id。
- 明确提供机器回执（由外部测试运行器写入 JSON，长日志放 `/tmp`）：

```json
{
  "snapshot": { "id": "<上一步打印的 snapshot id>", "head": "<git commit>" },
  "runs": [
    { "test": "test/a.test.ts", "status": "passed", "command": "node --test test/a.test.ts", "complete": true, "truncated": false }
  ]
}
```

`runs[]` 也可用 `tests: [...]` 一次列多个；`status` 为 `passed|failed|skipped|error`（或给 `exitCode`）。`command` 仅作展示，**永远不会被执行**。没有回执就如实留空，不要补造。

### 2. 只读核对

```sh
node scripts/verify-impact.mjs \
  --impact /tmp/op-impact.json \
  --receipts /tmp/op-receipts.json \
  --snapshot /tmp/op-snap.json \
  --workflow run-refactor \
  --out /tmp/op-verify-report.json
```

- 可选 `--history /tmp/op-history.json`（`queryHistory` 输出）；历史命中始终 `causal: false`，不算当前执行。
- 多任务重复 `--impact`，每个 JSON 可带 `taskId`、`writes`、`dependencies`（或 `tasks[]`）。
- 退出码：`0` 仅当 `verdict=all-passed`（仅 `static.requiredTests` 候选，见第 3 步）；`1` 报告已生成但不是候选全部通过；`2` 输入/用法错误。

### 3. 按报告判定与呈现

- **只有 `verdict=all-passed`（退出码 0）才能说“候选测试全部通过”，且必须带上候选范围**：`all-passed` 只覆盖 `static.requiredTests`（报告 `scope.candidateTestsOnly=true`、`scope.requiredCount`），绝不可简写成“全部通过”“全套通过”。其余情况直接引用 `reasons`：`stale`、`snapshot-mismatch`、`snapshot-unbound`、`truncated`、`fallback`、`unverified`、`failed`、`historical-only`。
- 逐段呈现，禁止合并口径：

| 报告段 | 含义 | 绝不能当成 |
| --- | --- | --- |
| `static.requiredTests` / `static.firstWave` | 静态图命中的必需测试与首轮子集 | 执行通过 |
| `historical.hits` | Git 共变历史命中（相关性） | 当前影响或测试通过 |
| `executed.passed` / `executed.failed` | 绑定同一快照、完整、未截断的回执 | 全量/全套通过；最多只是候选 `requiredTests` 通过 |
| `unverified` | 无回执/快照不符/截断/仅首轮 | 已通过 |
| `fallback.active` | 输入缺失或选择回退，需跑全量列表 | 子集通过即可 |

## 拒绝宣称全部通过（含“全套/全部测试”）

即使 `verdict=all-passed`，也只能说候选范围通过：

- **候选不等于全套**：`all-passed` 只证明 `static.requiredTests` 全部有绑定通过回执；候选之外的测试从未被本报告观察（`scope.candidateTestsOnly=true`、`scope.requiredCount`）。禁止省略候选范围、禁止说“全套通过”“全部测试通过”“测试都过了”。
- **回执外测试不进结论**：`executed.passed` 里候选之外的通过记录（多跑的其他测试）不扩大结论范围。

任一条成立，`verdict` 就不是 `all-passed`：

- **陈旧**：`staleFiles`/`stale` 非空，或回执快照 `id`/`head` 与影响 JSON 的 `snapshot`/`commit` 或 `--snapshot` 不一致（`stale`/`snapshot-mismatch`）。
- **截断**：`truncated`、`truncatedFields`、`impactTruncated.*`、`impact.truncated.*`、`nextOffset`/`impactNextOffset`，或回执 `truncated`/`outputTruncated`/`complete:false`（`truncated`）。
- **首轮通过**：只有 `firstWave` 子集有通过回执、其余 `requiredTests` 无回执（`first-wave-only` + `missing-receipt`）。
- **快照未绑定**：没有 `snapshot`/`commit` 也未提供 `--snapshot`，或回执缺少绑定字段（`snapshot-unbound`）。
- **缺少回执**（`missing-receipt`）、**有失败回执**（`failed`）、**回退生效**（`fallback`）、**没有可验证的目标测试**（`no-affected-tests`）。
- **仅历史**（`why` 工作流恒不为 `all-passed`，最高 `historical-only`）。

快照绑定规则：回执的 `snapshot.id` 必须命中任一已提供来源（影响 JSON 的 `snapshot` token 或 `--snapshot` 算出的 `snapshotId`），`head` 必须命中任一已提供来源（影响 JSON 的 `commit`/`head` 或 `--snapshot.head`）。这些来源描述的是不同事物，按“或”匹配、不互相比对：`index_change_scope` 的 `snapshot` 是索引状态 token（文件元数据哈希），`--snapshot` 的 id 是 `{root,head,files,lines}` 整份快照的哈希，base 模式影响 JSON 的 `commit` 是 diff baseline（可不同于 HEAD）。因此同时提供分页 scope JSON 与真实 CLI `orange-peel-scope snapshot` 文件不是冲突。只有多个 impact 之间的 token 或 head 互相冲突才判 `snapshot-mismatch`；工作区 git 变动由 `staleFiles`/`stale` 或重新取快照导致 id/head 变化来暴露（判 `stale`）。

## 工作流适配

| `--workflow` | 核对重点 |
| --- | --- |
| `blast-radius` | 每个安全事实要么有绑定通过的当前执行回执，要么保持 `unverified`；静态图不是证明。 |
| `interrogate` | 只采信重跑问题命令得到的回执；未复现的发现丢弃，不用历史/静态命中充数。 |
| `plan-precheck` | 只读静态核对；没有回执时只能是 `unverified`，不能给 PASS。 |
| `run-refactor` | 对比基线与变更后的完整、绑定快照的回执；不完整/截断不算通过。 |
| `why` | 只解释历史意图；历史命中永不作为执行证据，`verdict` 不超过 `historical-only`。 |

## 多任务冲突分列

报告固定分成两个独立字段，不要混写：

- `multiTask.writeConflicts`：两个及以上任务写入同一路径（并行写冲突，必须串行或隔离工作树）。
- `multiTask.sharedDependencies`：两个及以上任务共同依赖的同一模块/文件（共享依赖风险）。

## 边界

- 本流程只读；不执行测试脚本、不运行 `receipts.runs[].command`、不改用户全局目录。
- 静态/历史命中、截断列表、旧快照都不证明当前行为；动态加载、运行时顺序、外部契约需另行提供真实运行证据。
- 正反例见 `test/verify-impact.test.ts`（真实 `queryImpact`/`queryScope` JSON、真实 `orange-peel-scope snapshot` CLI 快照、分页与 base 模式快照绑定、工作区变动后的快照 id 漂移、陈旧、截断、仅首轮、回退、快照不匹配、未绑定、历史分列、多任务分列、候选范围口径、不执行命令）。
