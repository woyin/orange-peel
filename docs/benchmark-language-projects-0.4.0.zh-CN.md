# orange-peel 0.4.0 的四语言开源项目对照评测

`0.3.9` 和 `0.4.0` 在 24 个 Pi 会话中各答对 36/36。两版每轮源码搜索和工具调用次数的总体中位数相同。2,029 个索引文件的导入、已解析依赖和导出也完全一致。

## 项目与固定版本

| 语言 | 项目 | 版本标签 | 提交 |
|---|---|---|---|
| TypeScript | [date-fns](https://github.com/date-fns/date-fns/tree/313b902b9a72c64501074db9bc2b9897d2db5140) | `v4.1.0` | `313b902b9a72c64501074db9bc2b9897d2db5140` |
| JavaScript | [Express](https://github.com/expressjs/express/tree/cd7d4397c398a3f3ecadeaf9ef6ac1377bd414c4) | `v5.1.0` | `cd7d4397c398a3f3ecadeaf9ef6ac1377bd414c4` |
| Rust | [ripgrep](https://github.com/BurntSushi/ripgrep/tree/4649aa9700619f94cf9c66876e9549d83420e16c) | `14.1.1` | `4649aa9700619f94cf9c66876e9549d83420e16c` |
| Java | [Gson](https://github.com/google/gson/tree/828a97be0f8d58108b140b77df8dc76b657f4a87) | `gson-parent-2.11.0` | `828a97be0f8d58108b140b77df8dc76b657f4a87` |

## 测试条件

- 评测日期为 2026-12-07。使用 Pi、`codex/gpt-6.2-sol`，思考级别为 `low`。
- 每个项目、每个版本各跑 3 个独立会话。两版用同一份源码、相同题目和基础工具 `read`、`grep`、`find`、`ls`，并加载各版本的 orange-peel 工具。
- 四个项目并行。同一项目内顺序执行，date-fns 和 ripgrep 的顺序为旧、新、新、旧、旧、新，Express 和 Gson 顺序相反。各版本在后续轮次复用自己的索引缓存。
- 每个项目由一个子代理只读核对源码答案，再由主会话确认判分依据。每道题独立判分，同题要求的字段均正确才得 1 分。
- Express 和 Gson 各有一轮 `0.4.0` 因模型服务访问验证错误而中断。这两次尝试已排除，各补跑一次。补跑沿用对应版本已生成的索引缓存。
- 搜索次数统计 `grep` 和 `find`。工具文本量统计工具返回的文本字符数。耗时从 Pi 启动到进程退出，包含模型服务、并行负载和工具耗时。

## 会话结果

表中按 `0.3.9 → 0.4.0` 列出。搜索、调用次数、字符数和耗时均为每轮中位数。合计行把每版的 12 轮作为一组计算。

| 项目 | 正确答案 | 源码搜索 | 工具调用 | 工具文本字符数 | 耗时（秒） | 使用索引的会话 |
|---|---:|---:|---:|---:|---:|---:|
| date-fns | 9/9 → 9/9 | 1 → 1 | 4 → 4 | 5,971 → 5,971 | 19.80 → 23.28 | 3/3 → 3/3 |
| Express | 9/9 → 9/9 | 1 → 1 | 3 → 3 | 2,412 → 2,241 | 17.16 → 13.83 | 3/3 → 2/3 |
| ripgrep | 9/9 → 9/9 | 1 → 1 | 3 → 2 | 1,600 → 1,565 | 17.46 → 14.11 | 2/3 → 0/3 |
| Gson | 9/9 → 9/9 | 2 → 2 | 3 → 2 | 2,366 → 2,236 | 16.37 → 13.23 | 0/3 → 0/3 |
| 合计 | 36/36 → 36/36 | 1 → 1 | 3 → 3 | 2,423.5 → 2,238.5 | 17.59 → 14.61 | 8/12 → 5/12 |

新版在 Express、ripgrep 和 Gson 的会话中位耗时较短，在 date-fns 较长。Rust 的新版会话和 Java 的两版会话都没有调用索引工具，因此这些项目的耗时变化无法归因于扩展。结果只覆盖一个模型、每种语言一个项目和每组三轮。

## 逐文件索引对照

用两版打包后的索引器重新扫描同一批快照，按路径比较每个文件的导入说明符、已解析内部依赖和导出符号。

| 项目 | 索引文件数（每版） | 有差异的文件数 |
|---|---:|---:|
| date-fns | 1,539 | 0 |
| Express | 142 | 0 |
| ripgrep | 99 | 0 |
| Gson | 249 | 0 |

- 两版都正确返回 date-fns 的 28 个直接导入方，包含 `src/_lib/normalizeInterval/index.ts` 对同一目标使用的另一种相对路径。
- 两版都正确返回 Express `lib/` 内的两个直接导入方 `lib/application.js` 和 `lib/response.js`。全仓库的反向依赖还包含五个测试文件。
- 两版对选定的 Rust 和 Java 文件均未生成内部反向依赖边。它们可提取这两种语言的声明与导入说明符，内部依赖解析未覆盖这两种语言。

## 题目

每轮要求代理只读调查，并使用仓库相对路径，以一个 JSON 对象作答。

### date-fns

1. 在 src 内，哪些生产 .ts 文件直接 import 了 _lib/normalizeDates/index.ts？排除名为 test.ts、*.test.ts、*.spec.ts 的文件。完整相对路径数组 importers。
2. differenceInCalendarDays 的实现和同目录测试文件各在哪里？用 implementation、test 字段给路径。
3. differenceInCalendarDays 调用 normalizeDates 时，给了哪些参数？用 arguments 数组按源码顺序给表达式。

### Express

1. lib 中哪些 .js 文件直接 require('./utils') 或 require('./utils.js')？完整相对路径数组 importers。
2. normalizeType 从哪个文件导出？用 export_path 字段给路径。
3. lib/response.js 从 utils 取出 normalizeType 后，给出一处真正调用它的外层函数名或 res 方法名。用 response_caller 字段。

### ripgrep

1. crates/globset 的库根文件是什么？用 lib_root 字段给路径。
2. Glob 和 GlobSetBuilder 各在哪个文件声明？用 glob_path、builder_path 字段给路径。
3. GlobMatcher 从库根经哪个模块重导出？用 matcher_module 和 matcher_path 给模块名与实际声明路径。

### Gson

1. TypeAdapterFactory 接口声明在哪个 Java 文件？用 interface_path 字段给路径。
2. GsonBuilder.registerTypeAdapterFactory 将工厂写进哪个字段？用 builder_path、factory_field 给文件和字段名。
3. GsonBuilder.create 构造 Gson 时，直接注册的工厂是按注册顺序还是逆序？用 ordering（forward 或 reverse）、ordering_path、ordering_call 字段给顺序、代码文件和执行重排的调用。

## 24 轮明细

[逐轮答案、评分、两次中断和逐文件索引对照](benchmarks/language-projects-0.4.0-results.json)

| 项目 | 组内顺序 | 版本 | 正确答案 | 源码搜索 | 工具调用 | 工具文本字符数 | 耗时（秒） | 使用索引 | 备注 |
|---|---:|---|---:|---:|---:|---:|---:|---|---|
| date-fns | 1 | 0.3.9 | 3/3 | 1 | 4 | 5,971 | 24.52 | 是 | — |
| date-fns | 2 | 0.4.0 | 3/3 | 1 | 4 | 7,588 | 24.16 | 是 | — |
| date-fns | 3 | 0.4.0 | 3/3 | 1 | 4 | 4,061 | 23.28 | 是 | — |
| date-fns | 4 | 0.3.9 | 3/3 | 0 | 3 | 4,045 | 19.77 | 是 | — |
| date-fns | 5 | 0.3.9 | 3/3 | 1 | 4 | 5,971 | 19.80 | 是 | — |
| date-fns | 6 | 0.4.0 | 3/3 | 1 | 4 | 5,971 | 22.55 | 是 | — |
| Express | 1 | 0.4.0 | 3/3 | 1 | 3 | 2,330 | 13.83 | 是 | 补跑 |
| Express | 2 | 0.3.9 | 3/3 | 1 | 3 | 2,435 | 17.16 | 是 | — |
| Express | 3 | 0.3.9 | 3/3 | 1 | 4 | 2,412 | 19.14 | 是 | — |
| Express | 4 | 0.4.0 | 3/3 | 1 | 3 | 1,648 | 13.24 | 是 | — |
| Express | 5 | 0.4.0 | 3/3 | 1 | 3 | 2,241 | 17.95 | 否 | — |
| Express | 6 | 0.3.9 | 3/3 | 1 | 3 | 2,269 | 15.56 | 是 | — |
| ripgrep | 1 | 0.3.9 | 3/3 | 1 | 2 | 1,565 | 13.71 | 否 | — |
| ripgrep | 2 | 0.4.0 | 3/3 | 1 | 2 | 1,565 | 14.11 | 否 | — |
| ripgrep | 3 | 0.4.0 | 3/3 | 1 | 2 | 1,770 | 13.18 | 否 | — |
| ripgrep | 4 | 0.3.9 | 3/3 | 1 | 3 | 1,600 | 17.73 | 是 | — |
| ripgrep | 5 | 0.3.9 | 3/3 | 1 | 3 | 3,685 | 17.46 | 是 | — |
| ripgrep | 6 | 0.4.0 | 3/3 | 1 | 2 | 735 | 16.21 | 否 | — |
| Gson | 1 | 0.4.0 | 3/3 | 2 | 2 | 3,853 | 13.23 | 否 | 补跑 |
| Gson | 2 | 0.3.9 | 3/3 | 2 | 4 | 2,574 | 20.43 | 否 | — |
| Gson | 3 | 0.3.9 | 3/3 | 2 | 3 | 1,724 | 16.37 | 否 | — |
| Gson | 4 | 0.4.0 | 3/3 | 3 | 3 | 2,236 | 15.10 | 否 | — |
| Gson | 5 | 0.4.0 | 3/3 | 1 | 1 | 1,636 | 10.54 | 否 | — |
| Gson | 6 | 0.3.9 | 3/3 | 2 | 2 | 2,366 | 12.25 | 否 | — |
