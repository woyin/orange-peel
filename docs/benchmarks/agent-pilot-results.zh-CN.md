# DeepSeek 试跑记录

本次使用 Node 24.15.0 和 DeepSeek V4.1 Flash，通过 `run-agent-pilot.mjs` 检查补丁回收和独立测试。运行器与分析实现位于提交 `6ab925e`。每次单独创建工作目录。下表保留第一次淘汰。

| 题目 | Pi 配置 | 补丁验收 | 隐藏测试 | 可见测试 |
|---|---|---|---|---|
| `fixture-typescript-01` | 常规扩展环境，修复子进程输入处理之前 | E6，Fabric 在任务外写入 `.pi/fabric/mcp-cache.json` 和 `.pi/fabric/mesh/state.json` | 未执行 | 未执行 |
| `fixture-javascript-01` | 仅网关与提示转换扩展 | 通过 | 3/3 | 2/2 |
| `fixture-typescript-01` 重新试跑 | 同上并显式加载仓库 `index.ts`，临时 Git 的 `.git/info/exclude` 仅追加 `/.pi/cache/project-index.json` | 通过，变更一个文件，未改可见测试 | 3/3 | 2/2 |

最后一次的补丁 SHA-256 为 `c2e132b618978838a00e1f270fdad81a166572f43cc9645c418aaeff6eb3456e`。隐藏测试摘要为 `802ac307e355aec8c2a176fc06f05a8fcdfaceaebc642e6101fac8598e2a44ed`。

这两道合成题只检验运行链路。运行时沿用宿主 HOME 供模型认证，未强制断网。配置和题目有差异，未采集工具实际调用归因，不能比较配置优劣。重跑不替代原失败。所有记录均为 `pilot_only`，不进入[正式盲评](agent-e2e-protocol.zh-CN.md)。正式实验还需要独立未见任务、隔离环境和六组配对执行记录。
