---
id: engineering.build
title: 构建与打包
summary: Vite 前端构建、生成嵌入模块、bun --compile 跨平台可执行文件与目标平台列表、内置插件与远程前端构建。
anchors:
  - scripts/build-cross-platform.ts
  - scripts/lib/build-materials.ts
  - scripts/lib/build-profile.ts
  - scripts/lib/compiled-build.ts
  - tests/scripts/build-profile.test.ts
  - tests/scripts/build-runtime.test.ts
  - scripts/build-runtime.ts
  - scripts/lib/runtime-compiler.ts
  - server/lib/embedded-frontend.ts
  - server/lib/executor-binary-gzip.ts
  - server/lib/embedded-frontend.compiled.test.ts
  - server/lib/local-executor/build.ts
  - server/lib/local-executor/binary.ts
  - server/lib/local-executor/__tests__/binary.test.ts
  - server/lib/local-executor/__tests__/embedded.compiled.test.ts
  - server/main.ts
  - scripts/generate-builtin-plugins.ts
  - scripts/build-remote-frontend.ts
  - frontend/vite.config.ts
  - frontend/vite.remote.config.ts
  - frontend/build/
  - shared/build-repository.ts
keywords:
  - bun run build
  - bun run build:remote
  - build:cross
  - build:runtime
  - bun build --compile
  - --splitting
  - --trim
  - --bytecode
  - embeddedGzipAssets
  - compiledBuildArguments
  - vite build
  - embedded-frontend.ts
  - embedded-migrations-data
  - build-info.ts
  - embedded-changelog.ts
  - embedded-licenses.ts
  - embedded-builtin-plugins
  - embedded-executor
  - local executor
  - generate-builtin-plugins
  - PLATFORMS
  - --platform
  - --skip-frontend
  - resolveBuildProfile
  - diagnostic
  - vite.remote.config.ts
  - remote-boundaries.ts
  - COMPILED_WORKER_ENTRIES
  - __NARRAFORK_BUILD_REPOSITORY__
  - BUILD_GITHUB_REPOSITORY
status: draft
verified_at: 543f951a03f235d6829c4366b923e11e7a87346f
---
# 构建与打包

发布物是 `bun build --compile` 产出的单文件可执行程序，里面内嵌前端、迁移、更新日志、许可证清单和内置插件；所以这些东西都要先被“生成成 TS 模块”再编译。

## 关键规则
- `bun run build`：删除旧的 `server/generated/embedded-frontend.ts`，用 `frontend/vite.config.ts` 构建前端到 `dist/frontend/`，再跑 `scripts/generate-builtin-plugins.ts`（把内置插件包文本嵌入生成模块；编译后的二进制没有源码目录，只能靠内联）。Vite 同时生成路由树（`routeTree.gen.ts`）并通过 `vite-plugin-pwa` 的 injectManifest 构建 `src-sw.ts`。
- `frontend/vite.config.ts:publicRootAssets` 只发布 `frontend/public/` 顶层普通文件，不递归复制本地遗留目录。本地后端构建也只读取顶层文件；嵌入完整前端时，`scripts/lib/build-materials.ts:assetsUnder` 只递归 `assets/`、`plugin-runtime/`、`shiki/`，新增输出目录时同步检查收集范围和 `tests/scripts/build-runtime.test.ts`。
- `@tanstack/router-utils` 的 Vite 调试日志只用 `diffWords`。根 `overrides` 把它依赖的 `diff` 指向 `frontend/build/router-log-diff`，由 Bun 或 Node 的原生差异接口生成日志。它不是应用的 diff 接口，升级路由工具时要核对调用面。
- `scripts/lib/build-materials.ts:collectBuildModules` 在 `server/generated/` 下生成：`embedded-frontend.ts`、`embedded-migrations-data.ts`、`embedded-postgres-migrations-data.ts`、`build-info.ts`、`embedded-changelog.ts`、`embedded-licenses.ts`、`embedded-builtin-plugins.ts`、`embedded-executor.ts`（默认 `embeddedExecutor = null`，`renderEmbeddedExecutor`）。有上限：前端资产 ≤20000 个文件、单文件 ≤64MB、总计 ≤512MB。许可证清单有 error 级问题时直接抛错中断构建（见[第三方许可](licenses.md)）。
- 内嵌前端分两张表：`embeddedAssets`（原样）和 `embeddedGzipAssets`（gzip）。`build-materials.ts:renderEmbeddedAssets` 只压缩子目录里能小一成以上的文件，顶层文件不压，因为首页、清单和图标要由服务端读取或改写。读取一律经 `server/lib/embedded-frontend.ts`（`embeddedAssetResponse` 按 `Accept-Encoding` 直接发 gzip 或流式解压，`embeddedAssetStream` 取原文），不要直接用生成模块里的路径。`Accept-Encoding` 明确指定的 gzip 权重优先于通配符，与顺序无关。压缩后的字节在本机构建里只走内存，跨平台构建写到 `server/generated/frontend-packed/`。
- `scripts/build-cross-platform.ts`：先构建前端（`--skip-frontend` 跳过）、下载 `@parcel/watcher` 各平台原生件、生成上述模块，再对每个目标**串行**执行 `bun build ./server/index.ts --target <bun-target> --outfile dist/narrafork-<版本>-<平台>`（因为共享的 `build-info.ts` 要逐平台写入 `platform`）；编译后每个平台在独立 worker 线程里做后处理（`post-process-worker.ts`：签名、SHA-512、zstd 补丁、`latest.yml` 元数据）。worker 入口随 `compiledWorkerBuildEntrypoints()` 一起传给编译器。
- 目标平台表（`PLATFORMS`）：darwin-arm64、darwin-x64、linux-x64、linux-x64-baseline、linux-arm64、win-x64、win-x64-baseline、win-arm64；`--platform=` 可选其一。`platformId` 须与 `update-service.ts:getPlatform()` 的返回值一致。macOS 目标在 `--release-ci` 下要求原生 macOS 运行器；Windows 目标加 `--windows-hide-console`。
- `scripts/lib/compiled-build.ts` 是两条编译路径的共用配置：本机 `Bun.build` 用 `splitting: true` 和 `compile.trim: true`，通过 `executablePath: process.execPath` 固定宿主 Bun；跨平台 `compiledBuildArguments` 生成 `--compile --splitting --trim --bytecode --format=esm --bytecode-depth=0` 并合入档位参数，外层另传 `--target`。字节码只编译各模块顶层（`bytecodeDepth: 0`），更深只会加大安装包和补丁。两者均不启用 AOT。代码块内嵌，不额外分发 JS；编译失败不会移除选项重试。
- 构建档位（`scripts/lib/build-profile.ts:resolveBuildProfile`）：默认 `release`（`--minify --keep-names`：保留函数名，CPU profile 与[主线程阻塞分析](../platform/main-thread-profiler.md)的采样栈才是源码函数名）；只有版本号是 `x.y.z-alpha…` 预发布版本，且 `CI`、`GITHUB_ACTIONS`、`NF_BUILD_RELEASE_CONTEXT` 都未启用时才用 `diagnostic`（`--keep-names --sourcemap --minify-syntax --minify-whitespace`）。
- `shared/build-repository.ts:BUILD_GITHUB_REPOSITORY` 是编译期注入的仓库标识（`--define=__NARRAFORK_BUILD_REPOSITORY__`），更新源默认值和 helper 分发都读它；来源优先级由 `scripts/lib/build-repository.ts` 决定（测试称：显式 > 受信 CI > 源码 origin > 官方归档兼容）。
- `bun run build:runtime`（`scripts/build-runtime.ts`）只构建本地冻结运行时给 `bun run start` 用，不启动应用、不迁移数据库、不复用旧产物；`--frontend` 要求 `dist/frontend/index.html` 已存在。
- 远程访问前端是另一套构建：`frontend/vite.remote.config.ts`（输出 `dist/frontend-remote`，不含原生配置、路由插件、PWA 和插件宿主），`bun run build:remote` 用 `scripts/build-remote-frontend.ts` 产出带清单的 artifact；`frontend/build/remote-boundaries.ts` 规定哪些模块在远程构建中被替换。
- Canvas 远程构建替换 `GenUICard.tsx`、`GenUiRequestCard.tsx`、`PreviewHost.tsx` 及 `PreviewWindow.tsx`（含 `UiPreviewDockPanel`）。`PreviewHost` 和子会话的 `PreviewDockBridge` 只透传 `children`，不得连会话本身也替换为不支持提示。

- 本地执行器程序（通用执行器第二期，`server/lib/local-executor/`）：`binary.ts:resolveLocalExecutorBinary` 给出本机能用的执行器程序。编译后的二进制从 `@server/generated/embedded-executor` 取（按 SHA-256 校验后拷到 `~/.narrafork/cache/executor/embedded-<sha前16位>/`，副本被改过就重新拷），为 null 或平台不符就报不可用；源码运行时只为当前平台用 `go build` 构建（`build.ts:buildExecutor`，参数同发布的执行器：CGO 关、`-trimpath`、固定 BuildTime），缓存键是 `executorSourceDigest`（`go.mod`、`go.sum`、非测试 `.go` 文件和嵌进程序的 `.js` 文件的路径与内容，加平台）再加链接进程序的版本号，源码和版本不变就直接复用；并发调用共用一次构建。没有 Go、没有源码都返回带原因的 unavailable，调用方照旧走原来的终端与后台命令路径；Windows 上同样构建与使用。拉起与连接见[本地执行器](../executor/local-executor.md)。`bun run start` 的本地运行时（`runtime-compiler.ts:localExecutorModule`）有 Go 时把宿主构建嵌进去，没有就嵌 null 并打警告。Bun 只打包应用 import 图里用到的生成模块，所以 `server/main.ts` 启动时动态 import `binary.ts` 并记一行 `describeLocalExecutorAvailability`（不拷贝、不构建），去掉它嵌进去的程序会被静默丢掉（`__tests__/embedded.compiled.test.ts` 编一个真二进制验证取出的字节，并守着这处 import）；内嵌文件在 `$bunfs` 里，只能读出来再写，`copyFile` 读不到；跨平台构建（`scripts/build-cross-platform.ts` Step 5b）为所选目标里每个 Go 平台（Linux、macOS、Windows）各构建一次执行器（`build-materials.ts:embeddedExecutorPlatform`：baseline 复用 amd64，没有对应构建的目标返回 null），输出到 `server/generated/executor-binaries/<goos>-<goarch>/`，版本取执行器组件版本、commit 取 NarraFork 提交；编每个目标前把该目标自己的 `embedded-executor.ts` 写进去。没有 Go 或构建失败（如 Go 版本低于 `executor/go.mod` 的要求）时 `--release-ci` 直接失败，本地构建打警告、该平台嵌 null；`release.yml` 的构建任务因此装 Go 1.26.12，与 `helpers-release.yml` 发布执行器用的一致（`release-ci-workflow.test.ts` 守着两边相同）。

## 从哪读起
- `package.json:scripts` 里 `build*` 条目。
- `scripts/build-cross-platform.ts`：主流程，按 Step 注释读。
- `scripts/lib/build-materials.ts`：嵌入模块清单。
- `frontend/vite.config.ts`：前端构建、PWA、自定义插件。

## 改它时
- 新增独立 Worker 入口：登记到 `server/lib/compiled-worker.ts:COMPILED_WORKER_ENTRIES`（`build-cross-platform.ts` 与 `scripts/lib/runtime-compiler.ts` 都展开 `compiledWorkerBuildEntrypoints()`，不要在构建脚本里手写路径）。`server/lib/compiled-worker.guard.test.ts` 逐项核对入口与 `entryOwners`、唯一性和文件是否存在。复用可执行文件分派的子进程不是独立编译入口，例如 Git 差异计算走 `changelists --internal-diff-worker`。
- 新增需要内嵌进二进制的资源：在 `scripts/lib/build-materials.ts:collectBuildModules` 加一个生成模块，注意上面的文件数/体积上限；`server/generated/` 是生成物（静态检查忽略）。
- 新增发布目标平台：`PLATFORMS` 的 `platformId` 必须与 `update-service.ts:getPlatform()` 一致，平台 id 还出现在 `scripts/lib/ci-release-types.ts`、`scripts/lib/github-release.ts`、`scripts/lib/stable-baseline-patch.ts` 和 `tests/scripts/ci-build-native.test.ts`、`github-release.test.ts`、`release-ci-smoke.test.ts` 等，要一起核对。
- 改共享编译参数时跑 `tests/scripts/build-runtime.test.ts`（离线单文件、懒加载、Worker、插件/FFI 和 Git 子进程）和 `tests/scripts/build-profile.test.ts`（CLI 诊断档的源码行号和 CPU 采样）。
- 改构建档位判定要动 `scripts/lib/build-profile.ts`，测试 `tests/scripts/build-profile.test.ts`、`build-alpha.test.ts`；`shared/build-repository.ts` 是编译期常量（`--define=__NARRAFORK_BUILD_REPOSITORY__`），只来自构建脚本，运行时代码不得读环境或用户仓库推断（`tests/scripts/build-repository.test.ts`）。
- 远程访问前端：新增被远程构建替换的模块，登记到 `frontend/build/remote-boundaries.ts:REMOTE_MODULE_REPLACEMENTS`（按解析后的源文件身份替换）；`frontend/remote/plugin-boundary.test.tsx` 检查会话待办模块替换及占位，完整依赖图仍需实际跑 `bun run build:remote`（制品校验见 `tests/scripts/remote-frontend-artifact.test.ts`）。

## 相关
- [发布与更新](release.md)
- [第三方许可](licenses.md)
- [前端](../frontend/index.md)
