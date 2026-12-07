# 框架路由与依赖定位验收

本次验收比较本机原 `0.4.0` 安装包与同版本号的开发预览包。预览包通过 `npm pack` 生成并安装到独立目录。验收依据是固定提交中的源码文件与声明。查询通过打包 MCP 服务的标准输入输出完成。另通过 Pi SDK 加载预览扩展，实测 Next.js 路由和共享组件的反向依赖查询。

## 结果

- 六个框架的 **12/12** 条测试路由都返回了预期文件。
- 原安装包查到 **1/10** 条指定正向依赖。预览包查到 **10/10**，并从依赖目标查回了全部 10 个来源文件。
- Pi 会话 A/B 对照补测了模型答题质量、搜索次数、工具调用和耗时。


## Pi 会话 A/B 对照

九个项目共完成 **54 个独立 Pi 会话**，每版答对 **81/81**。预览版的每轮源码搜索中位数从 **2 次降至 1 次**。在 27 个配对中，17 对减少搜索，7 对持平，3 对增加。

### 测试条件

- 2026-12-07，Pi 1.8.0，Node 24.14.1，使用同一个 `codex/gpt-6.2-sol` 模型，思考级别为 `low`。每个项目三道题。每版在每个项目上运行三个独立会话。三位子代理按源码独立核对评分答案。
- 两个安装包的内部版本号都是 `0.4.0`。原版为扩展前的本机安装包，预览为 `npm pack` 的安装产物。两个包的入口和源码树 SHA-256 见机器结果。
- 每个项目复制成内容相同的两份工作目录。按固定 GitHub 提交重新下载并逐文件比对，九份样本与正式运行的源目录内容一致，排除索引缓存和 Git 元数据。每版首轮使用空索引缓存，随后两轮复用各自缓存。
- 每项目顺序执行三对原版和预览会话。按项目交替起始版本，每对交替前后顺序。项目之间最多四组并行。Pi 每次从独立无状态进程启动。两组使用同一提示、基础工具和模型。预览组额外允许 `index_routes`。
- 最终输出为 JSON。每题需答对全部指定字段才得 1 分。路径接受前导 `./`，数组按无序列表比对。答错或格式错误保留为得分结果。SvelteKit 预览版第 2 轮首次请求收到模型访问验证错误，排除该次并按原题补跑一次，共 55 次尝试。
- 源码搜索统计 `grep` 和 `find`。工具调用含读文件、搜索和索引。工具文本量以工具返回的文本字符计。耗时为进程启动至退出的墙钟时间，包含模型服务及并行负载。

[逐题评分键](benchmarks/framework-preview-cases.json) · [会话数据、模型用量和包指纹](benchmarks/framework-preview-results.json)

### 各项目结果

表中按原版 → 预览列出，搜索、调用、字符数和耗时以每轮中位数汇总。索引两列为使用工具的会话数。

| 项目 | 答对 | 源码搜索 | 工具调用 | 工具文本字符数 | 耗时（秒） | 用索引 | 预览用路由工具 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| create-t3-turbo | 9/9 → 9/9 | 3 → 0 | 8 → 3 | 4,000 → 1,033 | 18.86 → 13.34 | 3 → 3 | 3 |
| Nuxt Examples | 9/9 → 9/9 | 1 → 1 | 3 → 4 | 322 → 532 | 13.56 → 12.54 | 0 → 3 | 3 |
| SvelteKit RealWorld | 9/9 → 9/9 | 2 → 1 | 2 → 3 | 593 → 231 | 12.88 → 10.87 | 0 → 3 | 3 |
| Full Stack FastAPI Template | 9/9 → 9/9 | 2 → 1 | 4 → 5 | 2,128 → 1,632 | 16.39 → 13.65 | 0 → 3 | 3 |
| Lithium | 9/9 → 9/9 | 0 → 0 | 3 → 4 | 790 → 1,412 | 11.51 → 16.39 | 0 → 3 | 3 |
| Spring Petclinic | 9/9 → 9/9 | 1 → 0 | 2 → 3 | 7,251 → 897 | 15.05 → 14.19 | 0 → 3 | 3 |
| Hugging Face Hub | 9/9 → 9/9 | 2 → 2 | 4 → 3 | 765 → 2,093 | 17.36 → 12.53 | 3 → 0 | 0 |
| ripgrep | 9/9 → 9/9 | 2 → 2 | 4 → 4 | 538 → 685 | 12.59 → 12.42 | 0 → 1 | 0 |
| Gson | 9/9 → 9/9 | 3 → 1 | 4 → 2 | 1,553 → 2,236 | 15.74 → 20.38 | 3 → 2 | 0 |
| 合计 | 81/81 → 81/81 | 2 → 1 | 4 → 3 | 790 → 897 | 14.68 → 13.81 | 9 → 21 | 18 |

预览版在六个路由项目的 18 个会话均使用了 `index_routes`。这一组的搜索中位数从 1.5 次降到 0 次，工具调用中位数从 3 次升到 4 次。Hugging Face Hub、ripgrep、Gson 的 9 个预览会话里，只有 2 个调用了 `index_deps`，搜索中位数两版均为 2 次。这组三个项目的解析收益主要由直接的索引验收支持。

| 题型 | 原版 | 预览 |
| --- | ---: | ---: |
| URL 路由 | 33/33 | 33/33 |
| 依赖与源码定位 | 39/39 | 39/39 |
| 源码细节 | 9/9 | 9/9 |

### 27 对会话的差值

每对以预览值减原版值。该差值的中位数和两组中位数之差衡量的量不同。例如，总体工具调用的中位数由 4 到 3，但在配对内有 14 对增加、10 对减少。每轮输入 Token 中位数为 8,285 → 8,025，输出 Token 中位数都是 194。模型返回的缓存 Token 另存于会话数据中。

| 指标 | 减少 | 持平 | 增加 | 差值中位数 |
| --- | ---: | ---: | ---: | ---: |
| 源码搜索 | 17 | 7 | 3 | -1 |
| 工具调用 | 10 | 3 | 14 | 1 |
| 工具返回字符数 | 16 | 0 | 11 | -347 |
| 耗时（秒） | 18 | 0 | 9 | -0.6 |
| 答对题数 | 0 | 27 | 0 | 0 |

本轮结果支持减少源码搜索。耗时受模型服务延迟影响，项目间也有分化。结果覆盖一个模型、每项目三个配对及这套预先固定的导航题。

### 54 轮明细

| 项目 | 组内顺序 | 版本 | 答对 | 源码搜索 | 工具调用 | 工具文本字符数 | 耗时（秒） | 用索引 | 路由调用 | 依赖调用 | 备注 |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | --- |
| create-t3-turbo | 1 | 原版 | 3/3 | 3 | 8 | 3,512 | 18.86 | 是 | 0 | 2 | — |
| create-t3-turbo | 2 | 预览 | 3/3 | 0 | 3 | 961 | 12.74 | 是 | 1 | 2 | — |
| create-t3-turbo | 3 | 预览 | 3/3 | 0 | 4 | 2,383 | 13.34 | 是 | 1 | 2 | — |
| create-t3-turbo | 4 | 原版 | 3/3 | 3 | 9 | 4,077 | 19.36 | 是 | 0 | 2 | — |
| create-t3-turbo | 5 | 原版 | 3/3 | 2 | 8 | 4,000 | 17.41 | 是 | 0 | 2 | — |
| create-t3-turbo | 6 | 预览 | 3/3 | 0 | 3 | 1,033 | 14.60 | 是 | 1 | 2 | — |
| Nuxt Examples | 1 | 预览 | 3/3 | 1 | 4 | 345 | 12.54 | 是 | 3 | 0 | — |
| Nuxt Examples | 2 | 原版 | 3/3 | 4 | 7 | 614 | 23.69 | 否 | 0 | 0 | — |
| Nuxt Examples | 3 | 原版 | 3/3 | 1 | 3 | 322 | 13.56 | 否 | 0 | 0 | — |
| Nuxt Examples | 4 | 预览 | 3/3 | 1 | 7 | 836 | 15.55 | 是 | 3 | 0 | — |
| Nuxt Examples | 5 | 预览 | 3/3 | 0 | 4 | 532 | 10.73 | 是 | 3 | 0 | — |
| Nuxt Examples | 6 | 原版 | 3/3 | 1 | 3 | 322 | 10.75 | 否 | 0 | 0 | — |
| SvelteKit RealWorld | 1 | 原版 | 3/3 | 2 | 3 | 777 | 12.88 | 否 | 0 | 0 | — |
| SvelteKit RealWorld | 2 | 预览 | 3/3 | 1 | 4 | 281 | 16.89 | 是 | 2 | 1 | 补跑 |
| SvelteKit RealWorld | 3 | 预览 | 3/3 | 1 | 3 | 231 | 10.67 | 是 | 2 | 0 | — |
| SvelteKit RealWorld | 4 | 原版 | 3/3 | 2 | 2 | 593 | 12.91 | 否 | 0 | 0 | — |
| SvelteKit RealWorld | 5 | 原版 | 3/3 | 2 | 2 | 593 | 12.33 | 否 | 0 | 0 | — |
| SvelteKit RealWorld | 6 | 预览 | 3/3 | 1 | 3 | 231 | 10.87 | 是 | 2 | 0 | — |
| Full Stack FastAPI Template | 1 | 预览 | 3/3 | 3 | 6 | 804 | 18.29 | 是 | 2 | 1 | — |
| Full Stack FastAPI Template | 2 | 原版 | 3/3 | 1 | 2 | 1,776 | 11.96 | 否 | 0 | 0 | — |
| Full Stack FastAPI Template | 3 | 原版 | 3/3 | 2 | 4 | 2,128 | 16.39 | 否 | 0 | 0 | — |
| Full Stack FastAPI Template | 4 | 预览 | 3/3 | 1 | 5 | 1,632 | 13.42 | 是 | 2 | 0 | — |
| Full Stack FastAPI Template | 5 | 预览 | 3/3 | 1 | 5 | 1,632 | 13.65 | 是 | 2 | 0 | — |
| Full Stack FastAPI Template | 6 | 原版 | 3/3 | 2 | 4 | 2,315 | 17.89 | 否 | 0 | 0 | — |
| Lithium | 1 | 原版 | 3/3 | 0 | 3 | 790 | 11.16 | 否 | 0 | 0 | — |
| Lithium | 2 | 预览 | 3/3 | 0 | 4 | 1,412 | 16.39 | 是 | 1 | 0 | — |
| Lithium | 3 | 预览 | 3/3 | 0 | 5 | 1,800 | 16.52 | 是 | 1 | 0 | — |
| Lithium | 4 | 原版 | 3/3 | 0 | 3 | 790 | 11.51 | 否 | 0 | 0 | — |
| Lithium | 5 | 原版 | 3/3 | 0 | 3 | 790 | 12.56 | 否 | 0 | 0 | — |
| Lithium | 6 | 预览 | 3/3 | 0 | 3 | 443 | 12.34 | 是 | 1 | 0 | — |
| Spring Petclinic | 1 | 预览 | 3/3 | 0 | 3 | 897 | 16.70 | 是 | 2 | 0 | — |
| Spring Petclinic | 2 | 原版 | 3/3 | 1 | 2 | 7,251 | 15.92 | 否 | 0 | 0 | — |
| Spring Petclinic | 3 | 原版 | 3/3 | 1 | 2 | 5,696 | 14.55 | 否 | 0 | 0 | — |
| Spring Petclinic | 4 | 预览 | 3/3 | 0 | 3 | 897 | 14.19 | 是 | 2 | 0 | — |
| Spring Petclinic | 5 | 预览 | 3/3 | 0 | 3 | 861 | 13.81 | 是 | 2 | 0 | — |
| Spring Petclinic | 6 | 原版 | 3/3 | 1 | 2 | 7,255 | 15.05 | 否 | 0 | 0 | — |
| Hugging Face Hub | 1 | 原版 | 3/3 | 3 | 4 | 694 | 16.62 | 是 | 0 | 1 | — |
| Hugging Face Hub | 2 | 预览 | 3/3 | 2 | 3 | 2,093 | 12.18 | 否 | 0 | 0 | — |
| Hugging Face Hub | 3 | 预览 | 3/3 | 2 | 3 | 2,093 | 15.09 | 否 | 0 | 0 | — |
| Hugging Face Hub | 4 | 原版 | 3/3 | 2 | 4 | 765 | 17.84 | 是 | 0 | 1 | — |
| Hugging Face Hub | 5 | 原版 | 3/3 | 1 | 4 | 2,046 | 17.36 | 是 | 0 | 1 | — |
| Hugging Face Hub | 6 | 预览 | 3/3 | 2 | 3 | 2,093 | 12.53 | 否 | 0 | 0 | — |
| ripgrep | 1 | 预览 | 3/3 | 2 | 4 | 2,410 | 14.08 | 是 | 0 | 0 | — |
| ripgrep | 2 | 原版 | 3/3 | 2 | 4 | 538 | 14.68 | 否 | 0 | 0 | — |
| ripgrep | 3 | 原版 | 3/3 | 3 | 4 | 476 | 12.59 | 否 | 0 | 0 | — |
| ripgrep | 4 | 预览 | 3/3 | 2 | 4 | 340 | 12.21 | 否 | 0 | 0 | — |
| ripgrep | 5 | 预览 | 3/3 | 3 | 5 | 685 | 12.42 | 否 | 0 | 0 | — |
| ripgrep | 6 | 原版 | 3/3 | 2 | 4 | 680 | 11.19 | 否 | 0 | 0 | — |
| Gson | 1 | 原版 | 3/3 | 3 | 4 | 1,553 | 18.19 | 是 | 0 | 1 | — |
| Gson | 2 | 预览 | 3/3 | 1 | 2 | 2,236 | 20.38 | 是 | 0 | 1 | — |
| Gson | 3 | 预览 | 3/3 | 3 | 3 | 484 | 14.11 | 否 | 0 | 0 | — |
| Gson | 4 | 原版 | 3/3 | 3 | 4 | 1,494 | 15.74 | 是 | 0 | 1 | — |
| Gson | 5 | 原版 | 3/3 | 2 | 3 | 1,554 | 14.51 | 是 | 0 | 1 | — |
| Gson | 6 | 预览 | 3/3 | 1 | 2 | 7,301 | 21.13 | 是 | 0 | 1 | — |

## 逐文件索引对照

同一份源码分别由两个打包索引器扫描。比较文件集合、导入说明符、已解析内部依赖和导出符号。另复查历史对照的 [date-fns](https://github.com/date-fns/date-fns/tree/313b902b9a72c64501074db9bc2b9897d2db5140) 与 [Express](https://github.com/expressjs/express/tree/cd7d4397c398a3f3ecadeaf9ef6ac1377bd414c4)。两项目的 1,681 个索引文件在三个字段上完全一致。

| 项目 | 索引文件数 | 既有文件中依赖变化数 | 新增边 | 移除边 | 导入变化数 | 导出变化数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| create-t3-turbo | 77 → 77 | 44 | 87 | 0 | 0 | 0 |
| Nuxt Examples | 1 → 10 | 0 | 0 | 0 | 0 | 0 |
| SvelteKit RealWorld | 18 → 42 | 10 | 30 | 0 | 0 | 0 |
| Full Stack FastAPI Template | 44 → 44 | 27 | 94 | 0 | 0 | 0 |
| Lithium | 24 → 24 | 0 | 0 | 0 | 0 | 0 |
| Spring Petclinic | 50 → 50 | 13 | 24 | 0 | 0 | 0 |
| Hugging Face Hub | 212 → 212 | 110 | 313 | 0 | 0 | 0 |
| ripgrep | 99 → 99 | 64 | 221 | 0 | 85 | 0 |
| Gson | 249 → 249 | 186 | 978 | 0 | 13 | 0 |
| date-fns | 1539 → 1539 | 0 | 0 | 0 | 0 | 0 |
| Express | 142 → 142 | 0 | 0 | 0 | 0 | 0 |

九个评测项目比原版新增 33 个组件文件和 1,747 条边，已有边均保留。两位子代理对每个有新增边的项目抽 3 条，用 `SHA-256(项目 ID + NUL + 来源路径 + NUL + 目标路径)` 的排序取前三条。21 条中，20 条对应显式导入、重导出或模块声明。另 1 条指向 FastAPI 的空 `__init__.py`。Python 导入子模块时会加载这个父包。按声明定位的口径，这条边不是用户要找的实现，可能增加一次跳转。抽查无法估计全量准确率。 [21 条边及源码锚点](benchmarks/framework-preview-edge-audit.json)

## 源码快照

| 项目 | 索引根目录 | 索引文件数 | 固定提交 |
| --- | --- | ---: | --- |
| create-t3-turbo | `.` | 77 | [8f945b7bb3bfb3ca8358d48b1ff0214079bc11ee](https://github.com/t3-oss/create-t3-turbo/tree/8f945b7bb3bfb3ca8358d48b1ff0214079bc11ee) |
| Hugging Face Hub | `.` | 212 | [9255af95b4feeffc217a255cbd108c76b574e380](https://github.com/huggingface/huggingface_hub/tree/9255af95b4feeffc217a255cbd108c76b574e380) |
| ripgrep | `.` | 99 | [4649aa9700619f94cf9c66876e9549d83420e16c](https://github.com/BurntSushi/ripgrep/tree/4649aa9700619f94cf9c66876e9549d83420e16c) |
| Gson | `.` | 249 | [828a97be0f8d58108b140b77df8dc76b657f4a87](https://github.com/google/gson/tree/828a97be0f8d58108b140b77df8dc76b657f4a87) |
| Nuxt Examples | `examples/routing/pages` | 10 | [991fac66bbff2e332024b20fc87d637cbc11f868](https://github.com/nuxt/examples/tree/991fac66bbff2e332024b20fc87d637cbc11f868) |
| SvelteKit RealWorld | `.` | 42 | [df796708040f5200ec572b28ab7f88ecee5794dd](https://github.com/sveltejs/realworld/tree/df796708040f5200ec572b28ab7f88ecee5794dd) |
| Full Stack FastAPI Template | `backend` | 44 | [84c5a9e11a9e58262599e3d772f5386924e02ca7](https://github.com/fastapi/full-stack-fastapi-template/tree/84c5a9e11a9e58262599e3d772f5386924e02ca7) |
| Lithium | `.` | 24 | [063b54bd740750d5a46e2ede6c207eb93bd6e667](https://github.com/wsvincent/lithium/tree/063b54bd740750d5a46e2ede6c207eb93bd6e667) |
| Spring Petclinic | `.` | 50 | [1a87d2987d2cb7bd4247859db286b068cad1c40c](https://github.com/spring-projects/spring-petclinic/tree/1a87d2987d2cb7bd4247859db286b068cad1c40c) |

## 路由查询

用 `index_routes` 传入 URL 路径和 HTTP 方法。带行号的结果指向相应声明。Django 返回 `urls.py` 中的声明位置，依赖查询可继续定位到视图模块。

| 项目 | 查询 | 返回的文件 |
| --- | --- | --- |
| create-t3-turbo | `GET /` | `apps/nextjs/src/app/page.tsx:11` |
| create-t3-turbo | `GET /api/trpc/post.all` | `apps/nextjs/src/app/api/trpc/[trpc]/route.ts:19` |
| Nuxt Examples | `GET /about` | `pages/about.vue` |
| Nuxt Examples | `GET /parent/static-123` | `pages/parent/static-[id].vue` |
| SvelteKit RealWorld | `GET /article/a-verified-article` | `src/routes/article/[slug]/+page.svelte` |
| SvelteKit RealWorld | `GET /profile/@reader` | `src/routes/profile/@[user]/+page.svelte` |
| Full Stack FastAPI Template | `GET /api/v1/users/me` | `app/api/routes/users.py:124` |
| Full Stack FastAPI Template | `POST /api/v1/users/signup` | `app/api/routes/users.py:146` |
| Lithium | `GET /about/` | `pages/urls.py:7` |
| Lithium | `GET /` | `pages/urls.py:6` |
| Spring Petclinic | `GET /owners/42` | `src/main/java/org/springframework/samples/petclinic/owner/OwnerController.java:178` |
| Spring Petclinic | `POST /owners/42/edit` | `src/main/java/org/springframework/samples/petclinic/owner/OwnerController.java:153` |

## 依赖查询

用 `index_deps` 从来源文件查 `imports`，从目标文件查 `importedBy`。预览包的每一行都通过双向核对。

| 项目 | 来源 | 目标 | 原安装包的正向依赖 |
| --- | --- | --- | --- |
| create-t3-turbo | `apps/nextjs/src/app/layout.tsx` | `packages/ui/src/theme.tsx` | 无 |
| create-t3-turbo | `apps/tanstack-start/src/routes/index.tsx` | `apps/tanstack-start/src/component/auth-showcase.tsx` | 无 |
| Hugging Face Hub | `tests/test_auth.py` | `src/huggingface_hub/constants.py` | 无 |
| ripgrep | `crates/globset/src/lib.rs` | `crates/globset/src/glob.rs` | 无 |
| ripgrep | `crates/searcher/src/lib.rs` | `crates/searcher/src/lines.rs` | 无 |
| Gson | `gson/src/main/java/com/google/gson/GsonBuilder.java` | `gson/src/main/java/com/google/gson/internal/Excluder.java` | 无 |
| Gson | `gson/src/main/java/com/google/gson/GsonBuilder.java` | `gson/src/main/java/com/google/gson/reflect/TypeToken.java` | 无 |
| SvelteKit RealWorld | `src/routes/article/[slug]/+page.svelte` | `src/routes/article/[slug]/ArticleMeta.svelte` | 无 |
| Full Stack FastAPI Template | `app/main.py` | `app/api/main.py` | 无 |
| Lithium | `pages/urls.py` | `pages/views.py` | 有 |

## 复核命令

从题目文件的 `repo` 和 `sha` 下载各快照，在 `subdir` 所指目录建立评测根。准备一份以题目 `id` 为键、以对应源码根绝对路径为值的 JSON。准备两个扩展包目录及配置同一模型服务的 Pi provider 扩展。以下命令生成新的输出目录，其中包含每轮 JSONL、答案、工具调用和评分记录。

```bash
node docs/benchmarks/run-framework-preview.mjs \
  /path/to/snapshots.json /path/to/baseline-package /path/to/preview-package \
  /path/to/gateways.ts /path/to/new-output-dir
```

在 orange-peel 目录中运行 `npm test` 和 `npm pack`。在固定源码快照中启动打包后的 MCP 服务，例如 `node /path/to/dist/mcp.js --cwd /path/to/project`。通过标准输入发送单行 JSON-RPC，替换参数即可复核上面的条目。

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"index_routes","arguments":{"path":"/api/v1/users/me","method":"GET"}}}
```

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"index_deps","arguments":{"path":"app/main.py","direction":"imports"}}}
```
