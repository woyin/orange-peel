# 符号首轮评测与 ky 历史回放

## 故障诊断

`node docs/benchmarks/run-fault-injection.mjs --pilot --out /tmp/orange-pilot.json` 沿用预注册判定。F1、F3 通过，F2、F4 仍失败。

- F2 改动 `src/health.ts`。`isTestFile` 参与索引、路由过滤和影响分析。文件图还会沿同模块的其他导出传播。`affected --explain src/health.ts` 可见经索引器和 CLI 到达的多条路径。推荐 21/34，两个失败文件均命中，缩减 38.24%，低于 50%。两跳能缩到 16 个，但同一评测中的 T1 两跳漏选 `test/affected-cli.test.ts`，因此保留完整深度。
- F4 的脚本已索引，直接导入它的 `test/ablation-runner.test.ts` 是唯一推荐和唯一失败。历史条件要求回退。新增契约测试独立验证已索引脚本和未索引的 `package.json`，后者在严格模式返回 1，评测回退后 34/34 通过。

## 可选首轮

`affected --json --symbol-wave` 增加 `firstWave`，不删减 `affectedTests`。仅识别直接导入纯具名重导出模块的简单 JS/TS 语句。按完整图检查其他路径。副作用、动态依赖仍有风险，必须保留全量测试。含别名和多路径的构造样本由 6 个候选缩到首轮 5 个。对照既有故障失败清单，ky 首轮 39 个命中 6/6，Express 首轮 88 个命中 1/1。两组均未缩小，未重跑外部全量测试。

## 历史 PR 回放

本项目 GitHub 查询未返回 PR。使用 `sindresorhus/ky` 返回的 100 个已合并 PR，按 `mergedAt` 排序取最近 20 个（2026-03-25 至 2026-09-05）。检出各合并提交，以第一父提交为基线。运行以下命令，耗时合计包含两次本地 CLI 调用，排除检出。输入为合并产生的差异，可能与原 PR 分支有区别。

```sh
orange-peel-scope impact --baseline --base HEAD^1 --explain --markdown
git diff --no-renames --name-only HEAD^1 HEAD | orange-peel-scope affected --stdin --strict --explain --json --symbol-wave
```

按 `test/` 直属 `.ts` 文件计数，排除 `helpers/`，未用 AVA 实际执行数校准。20 个快照共 337 个测试文件次。完整候选和符号首轮均覆盖 302 个，其中包含全部 30 个改动测试文件次。15 个快照含未索引 `readme.md`，严格模式下按全量计，预计需跑 317 个，缩减 5.93%。其中 16 个节省来自仅修改测试的 #850。符号首轮在本组额外缩减为零。报告耗时中位数 194.5 ms，合计 4.174 秒。

历史回放没有人工分组、全量失败清单或 CI 账单，无法推断失败召回、时间节省或成本。暂不推广为合并门禁。

### D1 指定 Markdown 路径的对照回放

在下表相同 20 个提交上给 `affected` 增加 `--ignore-doc readme.md`，其他参数保持一致。原命令 JSON 与历史记录逐项相同，新增参数前后 `affectedTests` 完全一致。15 个涉及 `readme.md` 的快照中，在 `source`、`test`、`package.json` 和 `.github/workflows` 未检出显式的 `readme` 引用。动态读取仍可能存在。

| 指标 | 默认严格模式 | 显式排除 readme.md |
|---|---:|---:|
| 回退次数 | 15/20 | 0/20 |
| 预计执行文件次 | 317/337 | 302/337 |
| 预计缩减率 | 5.93% | 10.39% |
| 已修改测试覆盖 | 30/30 | 30/30 |

唯一产生执行差异的文件为 `test/with-page.ts`。对每个原先回退的合并提交单独解包，在同一套本地 ky 依赖下运行 `ava --no-cache test/with-page.ts`，15 个快照各通过 2 项。未重装各历史版本依赖或运行历史全量 CI。这些结果只验证新增排除项，不能据此推算实际 CI 时间或全量失败召回率。下表的回退列沿用原始严格模式。

| PR | 合并提交 | 变更文件 | 改动测试 | 首轮/总数 | 需回退 | 本地毫秒 |
|---|---|---:|---:|---:|---|---:|
| [#842](https://github.com/sindresorhus/ky/pull/842) | eaf0b80b23 | 15 | 4 | 15/16 | 是 | 272 |
| [#845](https://github.com/sindresorhus/ky/pull/845) | 1e38ff424d | 4 | 1 | 15/16 | 是 | 343 |
| [#846](https://github.com/sindresorhus/ky/pull/846) | bb8412ee37 | 4 | 1 | 15/16 | 是 | 210 |
| [#847](https://github.com/sindresorhus/ky/pull/847) | 1d15eb6d33 | 4 | 1 | 16/17 | 是 | 189 |
| [#849](https://github.com/sindresorhus/ky/pull/849) | 3713ce8d4b | 5 | 2 | 16/17 | 是 | 176 |
| [#848](https://github.com/sindresorhus/ky/pull/848) | c20d7c78da | 7 | 3 | 16/17 | 是 | 182 |
| [#850](https://github.com/sindresorhus/ky/pull/850) | b324279a02 | 1 | 1 | 1/17 | 否 | 195 |
| [#852](https://github.com/sindresorhus/ky/pull/852) | 6d12e2d02d | 2 | 0 | 16/17 | 是 | 187 |
| [#854](https://github.com/sindresorhus/ky/pull/854) | 1b8e1ff777 | 4 | 1 | 16/17 | 是 | 183 |
| [#853](https://github.com/sindresorhus/ky/pull/853) | a376fc45eb | 4 | 0 | 16/17 | 是 | 184 |
| [#858](https://github.com/sindresorhus/ky/pull/858) | 29719915cf | 2 | 1 | 16/17 | 否 | 194 |
| [#861](https://github.com/sindresorhus/ky/pull/861) | 346f8986f9 | 2 | 1 | 16/17 | 否 | 193 |
| [#870](https://github.com/sindresorhus/ky/pull/870) | b101251560 | 2 | 0 | 16/17 | 是 | 215 |
| [#873](https://github.com/sindresorhus/ky/pull/873) | 6edddd986f | 10 | 4 | 16/17 | 是 | 197 |
| [#867](https://github.com/sindresorhus/ky/pull/867) | 06375efbac | 2 | 1 | 16/17 | 否 | 208 |
| [#874](https://github.com/sindresorhus/ky/pull/874) | 3419113b48 | 9 | 2 | 16/17 | 是 | 231 |
| [#877](https://github.com/sindresorhus/ky/pull/877) | 294fe63be5 | 5 | 2 | 16/17 | 是 | 194 |
| [#880](https://github.com/sindresorhus/ky/pull/880) | 0bda554d44 | 4 | 1 | 16/17 | 是 | 188 |
| [#881](https://github.com/sindresorhus/ky/pull/881) | 99644d0169 | 5 | 2 | 16/17 | 是 | 222 |
| [#883](https://github.com/sindresorhus/ky/pull/883) | e68ea7ad30 | 3 | 2 | 16/17 | 否 | 211 |
