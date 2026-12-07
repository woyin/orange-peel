# NestJS、Express、React Router 与 Go 路由评测

上一轮开发预览包 → 本轮预览包，模型答对 **36/36 → 36/36**。四类新路由在打包 MCP 服务中命中 **8/8** 条正例，通过 **5/5** 条无匹配反例。
6/12 个新版会话调用了 `index_routes`。每轮源码搜索中位数 1 → 1 次，耗时中位数 12.11 → 10.94 秒。12 对里，5 对搜索减少，4 对持平，3 对增加。各项目和各指标的配对差异见下表。

## 条件和固定快照

- 基线为上一轮框架评测的开发预览包，已包含 `index_routes`。两组工具名单相同。记录包入口、源码树和题集的 SHA-256。
- 使用 Pi 1.8.0、Node 24.14.1 和 `group/deepseek-v4-1-flash`。实现子进程和评测会话都用独立 Pi 命令显式指定 `--thinking medium`。
- 每项目三题，每版跑三个独立会话。每对交替起始版本，不同项目并行。两组按项目使用内容相同的源码副本，首轮索引为空，后续复用本组索引。
- Go 首轮试跑后修正了 `{$}` 保留问题。正文只计入修正包的六个 RDTools 会话。其他三项目沿用初始预览包结果。两个预览包的源码差异仅在 Go 解析器，机器记录保留初始 Go 组。
- 每题要求的 JSON 字段均正确才计 1 分。布尔值和路径分别评分。源码搜索统计 `grep` 与 `find`。耗时为会话进程启动到退出，包含模型服务及并行负载。正式计入的 24 个会话没有模型服务重试。

| 项目 | 评测范围 | 固定提交 |
| --- | --- | --- |
| NestJS Cats sample | `sample/01-cats-app` | [`910b0c709bd0c599589ae946d1b27cc906ec62b8`](https://github.com/nestjs/nest/tree/910b0c709bd0c599589ae946d1b27cc906ec62b8) |
| Express route-separation | `.` | [`cd7d4397c398a3f3ecadeaf9ef6ac1377bd414c4`](https://github.com/expressjs/express/tree/cd7d4397c398a3f3ecadeaf9ef6ac1377bd414c4) |
| React Router framework playground | `playground/framework` | [`841342556282fb20f62083de94ed1cedd97b290b`](https://github.com/remix-run/react-router/tree/841342556282fb20f62083de94ed1cedd97b290b) |
| RDTools backend-go | `backend-go` | [`045e48518b27253584896669da64b1a5f353789c`](https://github.com/woyin/RDTools/tree/045e48518b27253584896669da64b1a5f353789c) |

## Pi 会话 A/B

各列按基线 → 新版。搜索、工具调用、文本字符数和耗时为每轮中位数。最后一列为调用 `index_routes` 的会话数。

| 项目 | 正确答案 | 源码搜索 | 工具调用 | 工具文本字符数 | 耗时（秒） | 路由工具会话 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| NestJS Cats sample | 9/9 → 9/9 | 1 → 1 | 5 → 4 | 1829 → 2082 | 13.21 → 9.06 | 3 → 2 |
| Express route-separation | 9/9 → 9/9 | 1 → 1 | 5 → 5 | 2617 → 2612 | 10.36 → 10.44 | 0 → 0 |
| React Router framework playground | 9/9 → 9/9 | 0 → 1 | 7 → 6 | 932 → 948 | 9.63 → 7.88 | 2 → 2 |
| RDTools backend-go | 9/9 → 9/9 | 6 → 4 | 10 → 7 | 16174 → 12751 | 21.33 → 16.52 | 1 → 2 |
| 合计 | 36/36 → 36/36 | 1 → 1 | 6 → 5.5 | 2605.5 → 2604 | 12.11 → 10.94 | 6 → 6 |

| 题型 | 基线 | 新版 |
| --- | ---: | ---: |
| 路由定位 | 15/15 | 15/15 |
| 源码追踪 | 9/9 | 9/9 |
| 路由反例 | 12/12 | 12/12 |

| 每对新版减基线 | 减少 | 持平 | 增加 | 差值中位数 |
| --- | ---: | ---: | ---: | ---: |
| 源码搜索 | 5 | 4 | 3 | 0 |
| 工具调用 | 5 | 5 | 2 | 0 |
| 耗时（秒） | 9 | 0 | 3 | -1.05 |
| 工具文本字符数 | 7 | 0 | 5 | -18.5 |

RDTools 在修正后的三对会话里，源码搜索中位数从 6 次降到 4 次，工具调用从 10 次降到 7 次，耗时从 21.33 秒降到 16.52 秒。总体搜索中位数两组都是 1 次。Express 两组都未调用索引，安装包直接验收支持其新增能力。样本覆盖一个模型、四个项目和一组固定题。反例按指定范围和显式注册评分。

## 安装包直接验收

用两版打包后的索引器比对相同源码，预览包的正例另通过安装后的 MCP 标准输入输出验证。基线没有命中这 8 条新路由。另复查了上一轮的 Next.js `GET /api/trpc/post.all`。

| 项目 | HTTP 查询 | 预期源码文件 |
| --- | --- | --- |
| NestJS Cats sample | `GET /cats/42` | `src/cats/cats.controller.ts` |
| NestJS Cats sample | `POST /cats` | `src/cats/cats.controller.ts` |
| NestJS Cats sample | `DELETE /cats/42` | 无匹配 |
| Express route-separation | `PUT /user/1/edit` | `examples/route-separation/user.js` |
| Express route-separation | `GET /posts` | `examples/route-separation/post.js` |
| Express route-separation | `DELETE /posts` | 无匹配 |
| React Router framework playground | `GET /products/42` | `app/routes/product.tsx` |
| React Router framework playground | `GET /` | `app/routes/_index.tsx` |
| React Router framework playground | `GET /product/42` | 无匹配 |
| RDTools backend-go | `GET /api/v1/analytics/projects/5bfe0ca5-0691-4d87-82c5-4327020607dd/overview` | `backend-go/internal/api/analytics.go` |
| RDTools backend-go | `POST /api/v1/time-logs/` | `backend-go/internal/api/time_logs.go` |
| RDTools backend-go | `POST /api/v1/time-logs` | 无匹配 |
| RDTools backend-go | `DELETE /api/v1/analytics/projects/5bfe0ca5-0691-4d87-82c5-4327020607dd/overview` | 无匹配 |

NestJS 覆盖静态 Controller 和方法装饰器。Express 支持静态挂载和本地处理器引用。React Router 覆盖静态配置辅助函数，`flatRoutes()` 及运行时路径超出范围。Go 覆盖 `net/http` ServeMux 的静态注册，结果指向注册文件。chi、Gin 及运行时生成的路由超出本轮范围。

## 24 轮明细

| 项目 | 顺序 | 版本 | 答对 | 搜索 | 工具 | 工具文本字符数 | 耗时（秒） | 路由调用 | 备注 |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| NestJS Cats sample | 1 | 基线 | 3/3 | 1 | 5 | 2873 | 14.02 | 1 | — |
| NestJS Cats sample | 2 | 新版 | 3/3 | 1 | 6 | 2082 | 13.82 | 1 | — |
| NestJS Cats sample | 3 | 新版 | 3/3 | 1 | 3 | 1236 | 7.36 | 1 | — |
| NestJS Cats sample | 4 | 基线 | 3/3 | 1 | 6 | 1586 | 13.21 | 2 | — |
| NestJS Cats sample | 5 | 基线 | 3/3 | 2 | 4 | 1829 | 8.80 | 1 | — |
| NestJS Cats sample | 6 | 新版 | 3/3 | 1 | 4 | 2647 | 9.06 | 0 | — |
| Express route-separation | 1 | 新版 | 3/3 | 1 | 5 | 3428 | 11.44 | 0 | — |
| Express route-separation | 2 | 基线 | 3/3 | 0 | 5 | 2594 | 10.36 | 0 | — |
| Express route-separation | 3 | 基线 | 3/3 | 1 | 5 | 2617 | 11.01 | 0 | — |
| Express route-separation | 4 | 新版 | 3/3 | 0 | 5 | 2596 | 10.44 | 0 | — |
| Express route-separation | 5 | 新版 | 3/3 | 1 | 6 | 2612 | 8.21 | 0 | — |
| Express route-separation | 6 | 基线 | 3/3 | 1 | 6 | 2628 | 4.70 | 0 | — |
| React Router framework playground | 1 | 基线 | 3/3 | 1 | 6 | 986 | 13.29 | 1 | — |
| React Router framework playground | 2 | 新版 | 3/3 | 0 | 6 | 439 | 11.43 | 2 | — |
| React Router framework playground | 3 | 新版 | 3/3 | 1 | 6 | 1074 | 7.88 | 2 | — |
| React Router framework playground | 4 | 基线 | 3/3 | 0 | 7 | 667 | 9.41 | 2 | — |
| React Router framework playground | 5 | 基线 | 3/3 | 0 | 7 | 932 | 9.63 | 0 | — |
| React Router framework playground | 6 | 新版 | 3/3 | 1 | 5 | 948 | 4.55 | 0 | — |
| RDTools backend-go | 1 | 新版 | 3/3 | 1 | 5 | 5577 | 15.46 | 2 | — |
| RDTools backend-go | 2 | 基线 | 3/3 | 9 | 11 | 29443 | 27.29 | 0 | — |
| RDTools backend-go | 3 | 基线 | 3/3 | 6 | 7 | 9443 | 19.11 | 0 | — |
| RDTools backend-go | 4 | 新版 | 3/3 | 4 | 9 | 34749 | 18.80 | 2 | — |
| RDTools backend-go | 5 | 新版 | 3/3 | 5 | 7 | 12751 | 16.52 | 0 | — |
| RDTools backend-go | 6 | 基线 | 3/3 | 5 | 10 | 16174 | 21.33 | 2 | — |

## 复现

下载上表提交。除 RDTools 外，工作目录按表中子目录设置。RDTools 用 `git archive <提交> backend-go`，解包后以 `backend-go` 的父目录为根。以题集 ID 为键、源码根绝对路径为值，准备快照映射 JSON。

```bash
ORANGE_PEEL_AB_MODEL=group/deepseek-v4-1-flash \
ORANGE_PEEL_AB_THINKING=medium ORANGE_PEEL_AB_BASELINE_ROUTES=1 \
  node docs/benchmarks/run-framework-preview.mjs /path/to/snapshots.json \
  /path/to/baseline-package /path/to/new-package /path/to/gateways.ts \
  /path/to/new-output-dir docs/benchmarks/routing-round2-cases.json
```

设置 `ORANGE_PEEL_AB_PROJECT=rdtools` 可单独复跑 Go 组。 [题目与评分键](benchmarks/routing-round2-cases.json) · [包指纹、源数据和逐轮答案](benchmarks/routing-round2-results.json)
