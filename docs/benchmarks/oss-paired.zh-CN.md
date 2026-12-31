# 六个开源项目上的双轮配对评测

`8e0843e` 与 `8e635bb` 各完成 48 次，均通过 48 次任务判分。新版总 Token 从 568,696 降到 528,236（−7.1%），工具调用从 114 次降到 99 次（−13.2%），各次 Agent 进程耗时之和从 498.71 秒降到 432.38 秒（−13.3%）。在 24 道题中按题合并两轮，14 道少用了 Token，16 道更快。三个项目的 Token 上升，收益随工作负载变化。

[固定题目与上游提交](oss-cases.json) · [96 条回执](oss-paired.csv) · [运行器](run-oss.mjs)

## 同一模型在不同仓库的表现

每行每版 8 次。变化按各版总量计算，负值表示减少。所有 Token 均含缓存读写、输入和输出，不能直接换算为费用。

| 项目 | 类型 | 对照 Token | 新版 Token | Token 变化 | 调用变化 | 耗时变化 |
|---|---|---:|---:|---:|---:|---:|
| [Flask](https://github.com/pallets/flask) | Python Web 框架 | 69,822 | 79,326 | +13.6% | +7.7% | +0.1% |
| [Cobra](https://github.com/spf13/cobra) | Go 命令行框架 | 83,925 | 84,983 | +1.3% | +10.5% | −5.0% |
| [Day.js](https://github.com/iamkun/dayjs) | JavaScript 日期库 | 97,811 | 80,076 | −18.1% | −27.8% | −15.7% |
| [Zustand](https://github.com/pmndrs/zustand) | TypeScript 状态管理 | 71,134 | 87,197 | +22.6% | +28.6% | +9.2% |
| [ripgrep](https://github.com/BurntSushi/ripgrep) | Rust 搜索工具 | 125,354 | 101,489 | −19.0% | −31.0% | −21.8% |
| [Gson](https://github.com/google/gson) | Java JSON 库 | 120,650 | 95,165 | −21.1% | −38.1% | −25.8% |

首轮与反序轮分别少用 4.4% 和 9.9% Token。对照版两次超过 30 秒的请求都来自 Gson 第一题。保留这些结果计算主指标，若同时剔除两版该题两轮，耗时降幅仍有 7.8%，Token 降幅为 4.9%。Zustand 反序轮第一题中，新版在 `index_impact` 后又调用三次 `index_deps`，单次消耗 14,225 Token，对照为 6,847。该现象只能解释部分差异。

| 任务 | 每版运行 | Token 变化 | 调用变化 | 耗时变化 |
|---|---:|---:|---:|---:|
| 静态影响分析 | 24 | −4.2% | −26.2% | −16.4% |
| 行为定位 | 12 | +2.8% | +10.5% | −1.1% |
| 单行回归修复 | 12 | −15.7% | −2.9% | −12.5% |

影响分析仅用一次 `index_impact` 完成的次数从 13/24 增到 17/24。这里限制了 Shell 等工具，任务与[本仓库试验](compact-agent.zh-CN.md)不同，不能把两次结果合并或直接据此推断版本间的额外收益。

## 独立核对测试覆盖

每仓第一道影响题预先从上游源码挑选一处直接使用目标功能的测试。两版 CLI 都只覆盖 3/6。下表中的行号对应固定快照。这是定向抽查，不能推算全库召回率。

| 项目 | 已人工核对的调用位置 | 静态候选包含该文件 |
|---|---|---|
| Flask | `tests/test_templating.py:18` | 是 |
| Cobra | `args_test.go:222` 调用同包 `MinimumNArgs` | 否 |
| Day.js | `test/plugin/isBetween.test.js:16` | 是 |
| Zustand | `tests/shallow.test.tsx:45` | 是 |
| ripgrep | `crates/cli/src/escape.rs:142` 内嵌测试调用 `unescape` | 否，候选为空 |
| Gson | `gson/src/test/java/com/google/gson/FieldNamingPolicyTest.java:47` 调用同包静态方法 | 否 |

因此静态候选集合一致性只能评估 Agent 如何使用工具。Go、Java 同包引用可能没有显式导入，Rust 内嵌测试也没有独立文件。发布仍应跑完整测试。

## 方法与复跑

每仓两道多文件影响分析、一道函数或语句定位、一道单行回归修复，共 24 道题。每题两版各做两次，第二轮交换版本顺序。首轮开始后增补反序轮，属探索性对照。每轮最多四对并行，两轮部分重叠。运行时间为各次进程墙钟时间，包含启动和网络等待，不含独立评分。每版 48 次并非 48 个独立样本。

- 固定模型 DeepSeek V4.1 Flash，Pi `low`，上下文 `full`。每次新建临时工作区，使用 `git archive`，忽略符号链接。提供只读工具和索引工具，仅修复题额外提供 `edit`。不安装上游依赖、不运行上游测试。宿主 HOME 与模型服务可用，不是离线沙箱。
- 静态题对比两版 `affected --strict --json` 一致的测试路径集合，拒绝漏报、多报和重复。定位题要求文件和声明行号同时正确。修复题先注入单行错误，要求修复后文件路径及内容摘要恢复上游状态，仅忽略生成的索引缓存。等价但文本不同的修复也会被判错。
- 运行器核对模型、进程完成状态、索引缓存与用量。缺失或重复记录阻止配对汇总，普通错答保留。原始工作区随运行结束清理。CSV 中版本为短 SHA，按回执完成顺序排列。

在包含这两个历史提交、已安装开发依赖的 Orange Peel Git 工作区中运行。需要 Node 24、Git、tar 和 Pi。实测的两个用户扩展位于 `~/.pi/agent/extensions/`，文件名为 `gateways.ts` 和 `antigravity-preamble.ts`。请将 `MODEL` 设置为本机 Pi 的完整提供商和模型 ID。`--check` 不调用模型。以下脚本按固定提交下载公开源码。

```sh
set -eu
D=$(mktemp -d)
R=docs/benchmarks/run-oss.mjs
node -e 'for(const {repo,sha} of require("./docs/benchmarks/oss-cases.json")) console.log(repo,sha)' | while read -r repo sha; do
  dir="$D/${repo##*/}"
  git init -q "$dir"
  git -C "$dir" fetch -q --depth 1 "https://github.com/$repo.git" "$sha"
done
node "$R" "$D" --check
node "$R" "$D" "$MODEL" "$D/ab.json"
node "$R" "$D" "$MODEL" "$D/ba.json" --reverse
node "$R" --compare "$D/ab.json" "$D/ba.json"
```
