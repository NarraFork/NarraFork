---
id: executor
title: 执行器
summary: Go 写的执行器程序：本机的本地执行器和设备上的执行器是同一个程序；入口、协议与特性协商、版本与发布。
anchors:
  - executor/cmd/narrafork-executor/main.go
  - executor/internal/rpc/protocol.go
  - executor/Makefile
  - server/lib/agent/execution/rpc-types.ts
  - shared/executor-protocol/index.ts
  - scripts/generate-executor-protocol.ts
  - shared/component-versions.json
  - scripts/lib/component-release-inputs.ts
  - .github/workflows/executor.yml
keywords:
  - executor
  - narrafork-executor
  - remote-executor（旧名）
  - 执行器
  - ProtocolVersion
  - DEVICE_PROTOCOL_VERSION
  - capabilities.features
  - deviceHasFeature
  - executor:protocol
  - component-versions.json
  - executor-v
status: draft
verified_at: de66f0547d4b084298073214ea2fcb09d846d50e
---
# 执行器

`executor/` 下的 Go 程序 `narrafork-executor`，管真实进程、终端、文件与 Git 原语。同一个程序有两种用法，代码不分家：

- 本地执行器：内嵌在 NarraFork 可执行文件里（源码运行时现场 `go build`），由服务端在本机拉起，作为执行端点 `local-executor` 供会话代码使用，见[本地执行器](local-executor.md)。
- 设备上的执行器：装在另一台机器上，注册成设备，让叙述者的工具在那里执行，见[设备与远程执行](../remote/devices.md)。

这个目录以前叫 `remote-executor/`，Go module 以前是 `github.com/narrafork/remote-executor`；发版脚本读旧 tag 时两种布局都认（`component-release-inputs.ts:EXECUTOR_SOURCE_LAYOUTS`）。

## 关键规则
- 入口 `cmd/narrafork-executor/main.go`：`--version`、`--handoff-version`（原地升级前对方查交接格式号）、`--supervise-version`（Windows 安装器注册 `supervise` 前查）只打印就退出；`supervise` 在两个槽位里轮流跑执行器，让 Windows 设备升级时不断会话；`detach` 是 Windows 上本地执行器脱离 NarraFork 所在 Job 的启动器；其余参数走普通运行（Windows 上若由服务控制管理器启动，交给服务分派）。
- 协议版本两边各写一份：Go `internal/rpc/protocol.go:ProtocolVersion`，TS `server/lib/agent/execution/rpc-types.ts:DEVICE_PROTOCOL_VERSION`，当前都是 1，`shared/component-versions.json` 的 `executor.protocolVersion` 也是 1。注释要求两边同步、破坏性改动时升版本；未核实有测试比对两边的值。
- 新功能靠特性名协商，不升协议版本：执行器在 hello 的 `capabilities.features` 里列出自己支持的特性（`main.go` 里按平台、是否开编辑器、是否有盘上会话记录追加），服务端按设备用 `device-service.ts:deviceHasFeature` 查，本机用 `availability.ts:localExecutorEndpointWithin(features)` 查；缺特性时调用方走旧方法或提示升级。
- 共享协议定义：`shared/executor-protocol/` 用 Zod 定义，模块按 `index.ts:executorProtocolModules` 的顺序生成 Go 代码到 `executor/internal/protocol/*_gen.go`（`bun run executor:protocol`，即 `scripts/generate-executor-protocol.ts`，需要 gofmt）。现在只有 `session` 和 `executor` 两个模块；连接层的帧（hello、请求、流、结果、取消）在 `internal/rpc/protocol.go` 里手写，其余方法的参数和结果由各处理器（`internal/handlers/`）自己定义，对着 `rpc-types.ts` 手工保持一致。
- 版本：执行器有自己的组件版本，钉在 `shared/component-versions.json` 的 `executor.version`，发布走 `executor-vX.Y.Z` tag 和辅助发布工作流（`helpers-release.yml`）。应用发版时按这个钉住的 tag 比对执行器的构建输入（源文件、`go.mod`/`go.sum`、module 路径等），不一致就报 "Executor build inputs changed"（`component-release-inputs.ts:compareExecutorRecipeIdentity`），所以改了执行器要先升钉住的版本、先发执行器，再发应用。

## 从哪读起
- `executor/cmd/narrafork-executor/main.go`：参数、特性列表、会话存储。
- `executor/internal/rpc/protocol.go`：线协议类型。
- `shared/executor-protocol/index.ts`：共享协议模块。

## 改它时
- 加一个 RPC：Go 处理器、`rpc-types.ts` 和服务端调用方一起改；能放进 `shared/executor-protocol/` 的放进去并重新生成，executor 工作流跑 `generate-executor-protocol.ts --check`，生成文件过期会失败。
- 新能力加一个特性名，不升 `ProtocolVersion`；旧执行器没有这个特性时服务端要有去处。
- 主 CI 不装 Go：Go 测试、vet、交叉编译，以及要真执行器的 `*.integration.ts`，都在 `.github/workflows/executor.yml` 里跑。

## 下面有什么
- [本地执行器](local-executor.md)：本机的 Go 执行器，经 Unix socket（Windows 上是本机回环）连接，作为执行端点（不是设备）供会话代码使用。

## 相关
- [设备与远程执行](../remote/devices.md)
- [执行后端](../agent/execution.md)
- [构建与打包](../engineering/build.md)
