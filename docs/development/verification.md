# 开发验收记录

## 1.0.0 本地集成

发布源码提交 `4ca6bea`。从干净工作树分别执行 `npm ci --ignore-scripts` 和 `npm run verify`。Node 22.18.0、24.15.0 在 macOS arm64 均通过严格类型检查、构建、216 项测试和离线安装，零失败、零跳过。验证了三个命令入口、退出码 0/1/2、删除文件的旧版影响链、MCP 版本、9 个工具名称与实际查询。GitHub Actions 配置了 Ubuntu 双版本、Windows 安装包检查和 PR 摘要，远程运行结果待验证。缓存从格式 5 自动重建到 6。

### 影响分析和测试选择

- `impact --baseline --explain` 使用当前工作区和 Git 提交两份索引。临时仓库覆盖删除、改名、暂存、未暂存、未跟踪、别名配置、超限文件、导出和依赖变化、未修改文件加入新循环。默认报告保持原有键集合。
- 相对脚本 URL 和条件导入按候选处理。用独立生成的 6 个正例和 4 个负例比较 `c3ddd7a` 与新版，正例命中从 2 到 6，负例均为 0 次误选。这组数据只衡量字面量匹配。
- [旧版结果](../benchmarks/fault-injection-results.json)与[1.0 复测](../benchmarks/fault-injection-v1.json)保留相同评分。T1 在 `e3a4052` 历史树复现旧故障，原版 7 个推荐漏掉了唯一失败文件。新版推荐 10/30，覆盖 `test/affected-cli.test.ts`。修复前全量 29/30，修复后子集 10/10、全量 30/30。
- F1–F4 在当前 34 个测试文件中各触发一个失败，4 个全部被推荐。F1、F3 达标。F2 缩减 38.24%，低于 50% 门槛。F4 正确命中被索引的脚本测试，未触发预设的回退，按原规则记为失败。样本不能证明任意项目都没有漏选。

复跑需有完整 Git 历史和 tar。先运行 `npm run build`，再运行 `node docs/benchmarks/run-fault-injection.mjs --out /tmp/orange-fault.json`。真实 Agent 编码成功率未做大规模对照。

### 性能

Node 24.15.0、Apple M4。`node docs/benchmarks/disk-index.mjs --json` 在 10,000 个小文件、400 个目录、9,999 条边上通过 21 项检查。单次冷建 367 ms，无变化刷新 68 ms，单文件全量刷新 98 ms，`updateFile` 45.6 ms，并发 8 次刷新合并后 62.4 ms，重载 39.2 ms，采样峰值 194.5 MiB。详见[磁盘基准](../benchmarks/disk-index.zh-CN.md)。

`node --expose-gc scripts/benchmark-impact.mjs --files=10000 --runs=3` 使用单独的内存合成图。逐目标重建与按批建图的计数、跳数校验和、最大深度和循环命中一致。变更 1、10、100 个文件时，耗时分别从 25.9、191.4、1780.3 ms 降至 25.7、56.8、336.7 ms。此数字不含磁盘建索引和 Git 快照开销。

## R01–R08 首批可靠性修订

在 Node 24.15.0、npm 11.12.1 下，基线 `f666168` 通过 187 项测试。`eb728af` 修复辅助模块导致的遍历中断，`9efc913` 统一索引、目录展示和影响分析的测试分类，取消候选汇总上限，并增加输入状态和可选严格模式。独立审查未发现阻断合并的回归。

| 核查对象 | 结果 |
| --- | --- |
| 辅助模块、最短路径和循环 | 修复前只有第一跳，修复后可找到第二跳和第三跳的测试，深度限制生效 |
| 大量直接引用 | 修复前 10,000 / 10,001，修复后 10,001 / 10,001 |
| 临时 Git 仓库删除及重命名 | `git diff --no-renames --name-only HEAD` 保留旧路径，缺失输入可识别，严格模式退出 1 |
| 集成工作树的 npm 包 | `npm pack` 后在临时目录使用 `npm install --offline --legacy-peer-deps` 安装。实际 CLI 输出两跳测试，严格模式对缺失路径退出 1。stdio MCP 握手成功，列出 9 个工具 |
| 本地 main 合并 `0487631` | 重建后目标测试 12/12，全量 190/190，无跳过，`git diff --check` 通过 |

可用 `node scripts/build-mcp.mjs` 重建，再运行 `node --test test/affected-cli.test.ts test/diff-impact.test.ts test/scope-cli-v080.test.ts` 和 `npm test`。

本轮未发布，包版本仍为 0.8.1。辅助模块保留为候选。严格模式对任何未索引输入均返回 1，包括文档。已索引不代表动态依赖完整。删除和重命名只验证旧路径缺失提示，恢复旧依赖需要后续 Git 基线分析。Node 22 和默认 peer 依赖安装尚未验证。
