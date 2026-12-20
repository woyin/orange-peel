# 测试清单与运行时覆盖

## 采集并刷新

在可信项目根目录将测试框架发现的全部测试文件写入 `tests.json`。使用非空 JSON 数组，路径相对于项目根目录，例如 `["test/app.router.js", "test/acceptance/mvc.js"]`。查询时清单中的每个文件都必须已索引。`OP` 指向 Orange Peel 仓库或安装目录。

```sh
# Express 示例。在已知正常的版本执行，失败时停止使用本次结果。
set -eu
node "$OP/scripts/refresh-coverage.mjs" tests.json snapshot.json -- \
  node_modules/.bin/mocha --require test/support/env --reporter dot

# 在待分析版本查询。函数名按 V8 记录精确匹配。
orange-peel-scope affected --strict --json --test-list tests.json \
  --coverage-map snapshot.json --coverage-function acceptParams lib/utils.js
```

只在显式刷新时运行测试。命令依次将每个测试文件的绝对路径追加到运行器参数末尾，使用独立的 `NODE_V8_COVERAGE` 目录。请在 CI 中设置超时，避免并发写同一目标。每次按整份清单重建，不合并历史条目。完整采集成功后才发布，新建目标必须不存在，已有目标必须是版本化快照。若测试失败、没有加载对应测试、检测到源码变化或输出冲突，退出码为 2。单次发布使用同目录临时文件。运行器本身的文件写入不受此机制保护。

## 查询字段与边界

- `runnableTests` 是静态候选与运行器清单的交集。`unlistedCandidates` 保留未列入清单的候选，其中可能包含辅助模块、夹具或遗漏的真实测试。清单划分在遍历之后执行。
- `coverageHits` 补充实际执行过改动文件的测试。指定单个输入文件和 `--coverage-function` 后，`functionHits` 按 V8 函数名命中，可能包含 `exports.` 前缀。同文件同名函数合并，匿名函数、转译和源码映射可能影响结果。函数名无匹配时保持文件级排序。
- `coverageOrder` 依次合并直接改动的测试、函数命中、文件命中、未测量的静态候选和其余可运行候选。同等命中保留静态顺序。`unmeasuredTests` 列出未测量的测试。部分输入未索引时返回完整清单，严格模式仍退出 1。`firstWave` 与该排序独立。
- `coverageStatus` 为 `fresh` 表示本次检查未发现漂移。检查项包括 Node 版本、测试集合、索引源码集合、已索引及已覆盖文件摘要，以及根目录 `package.json`、`package-lock.json`、`npm-shrinkwrap.json`、`pnpm-lock.yaml`、`yarn.lock`、`bun.lock`、`tsconfig.json`。允许本次指定的已有非测试源码内容变化。环境变量、外部依赖实际内容和未索引资源可能不在检查范围。`stale` 会列出 `coverageDrift`、清空覆盖命中并回退到完整清单。请定期刷新并保留全量 CI。

## 兼容旧版文件映射

若已在干净基线上按测试文件独立采集 V8 数据，可以继续转换旧格式。每个目录对应一个测试文件的相对路径。转换命令只读报告。

```sh
set -eu
out=$(mktemp -d)
node -e 'for (const test of require("./tests.json")) console.log(test)' > "$out/tests.txt"
while IFS= read -r file; do
  NODE_V8_COVERAGE="$out/v8/$file" node_modules/.bin/mocha --require test/support/env "$file" </dev/null
done < "$out/tests.txt"
node "$OP/scripts/v8-test-map.mjs" tests.json "$out/v8" > "$out/map.json"
orange-peel-scope affected --strict --json --test-list tests.json \
  --coverage-map "$out/map.json" examples/mvc/controllers/main/index.js
```

旧映射形如 `{"test/acceptance/mvc.js":["examples/mvc/controllers/main/index.js"]}`，也可由其他框架导出。状态为 `unverified`，不能用于函数级查询。V8 工具仅采集项目内执行过的文件，排除 `node_modules`，不做源码映射。缺少有效测试记录时旧转换器跳过该项。

## Express 对照实验

Express 提交 `43fca52d28a422c8be48fd489cbd4f2d6152bab6`。将 `mocha --require test/support/env --reporter json --dry-run test/ test/acceptance/` 的 `tests[].file` 去重并转成相对路径，共 89 个文件。基线逐文件独立执行，故障版本沿用相同依赖。

| 改动 | 静态结果 | 清单或覆盖结果 |
|---|---|---|
| `test/support/utils.js` | 11 个候选 | 10 个可运行测试，辅助模块本身单列 |
| `lib/utils.js` | 88 个可运行候选 | 88 个文件级命中 |
| `examples/mvc/controllers/main/index.js` | 无候选 | 补出 `test/acceptance/mvc.js` |

MVC 的 `lib/boot.js` 通过 `require(file)` 加载控制器。隔离副本中将重定向从 `/users` 改为 `/pets`，MVC 基线 12/12 通过，注入后 11/12 通过，失败为 Location 断言。逐文件全量运行另有一次 `test/app.router.js` URL 重写失败，在两版各重跑三次均通过。首次观察到的失败文件命中 1/2，已确认的注入故障命中 1/1。此前 PATCH 样本的历史断言涉及 PURGE，未稳定复现。

刷新期间曾观察到 `test/res.send.js`、`test/req.query.js` 和 `test/express.text.js` 失败。根因是覆盖采集子进程未显式设置本机 `NO_PROXY`，部分 `127.0.0.1` 请求被浏览器控制服务接管，响应中出现 Antigravity HTML。刷新器现在为每个测试子进程强制加入 `localhost`、`127.0.0.1` 和 `::1` 的 `NO_PROXY`，三个原失败文件已独立采集 20/20 次通过。完整 Express 套件仍可能有其他上游测试时序问题，不能把它们归因于此修复。
