---
id: executor
title: 执行器
summary: Go 写的执行器程序：本机的本地执行器和设备上的执行器是同一个程序；入口、协议与特性协商、版本与发布。
anchors:
  - executor/cmd/narrafork-executor/main.go
  - executor/internal/charset/detect.go
  - scripts/generate-charset-tables.ts
  - executor/internal/handlers/fs.go
  - executor/internal/handlers/fs_read_lines.go
  - executor/internal/handlers/glob.go
  - executor/internal/handlers/glob_test.go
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
verified_at: 5f35be28921f6f2c51894ee92f1544b190bc52b8
---
# 执行器

`executor/` 下的 Go 程序 `narrafork-executor`，管真实进程、终端、文件与 Git 原语。同一个程序有两种用法，代码不分家：

- 本地执行器：内嵌在 NarraFork 可执行文件里（源码运行时现场 `go build`），由服务端在本机拉起，作为执行端点 `local-executor` 供会话代码使用，见[本地执行器](local-executor.md)。
- 设备上的执行器：装在另一台机器上，注册成设备，让叙述者的工具在那里执行，见[设备与远程执行](../remote/devices.md)。

这个目录以前叫 `remote-executor/`，Go module 以前是 `github.com/narrafork/remote-executor`；发版脚本读旧 tag 时两种布局都认（`component-release-inputs.ts:EXECUTOR_SOURCE_LAYOUTS`）。

## 关键规则
- 入口 `cmd/narrafork-executor/main.go`：`--version`、`--handoff-version`（原地升级前对方查交接格式号）、`--supervise-version`（Windows 安装器注册 `supervise` 前查）只打印就退出；`supervise` 在两个槽位里轮流跑执行器，让 Windows 设备升级时不断会话；`detach` 是 Windows 上本地执行器脱离 NarraFork 所在 Job 的启动器；`code-mode` 从标准输入读一段脚本来跑，跑完就退出，见[脚本进程](../agent/code-mode.md)；其余参数走普通运行（Windows 上若由服务控制管理器启动，交给服务分派）。
- 协议版本两边各写一份：Go `internal/rpc/protocol.go:ProtocolVersion`，TS `server/lib/agent/execution/rpc-types.ts:DEVICE_PROTOCOL_VERSION`，当前都是 1，`shared/component-versions.json` 的 `executor.protocolVersion` 也是 1。注释要求两边同步、破坏性改动时升版本；两处都必须是数字字面量，发版脚本（`component-release-inputs.ts`）直接从源码读它们，`tests/scripts/executor-protocol-coverage.test.ts` 也检查这一点；未核实有测试比对两边的值。
- 新功能靠特性名协商，不升协议版本：执行器在 hello 的 `capabilities.features` 里列出自己支持的特性（`main.go` 里按平台、是否开编辑器、是否有盘上会话记录追加），服务端按设备用 `device-service.ts:deviceHasFeature` 查，本机用 `availability.ts:localExecutorEndpointWithin(features)` 查；缺特性时调用方走旧方法或提示升级。
- 有上限的文件读取共用 `handlers/fs.go:guardedRead`（超时、路径守卫、同一文件的写队列、打开后核对身份、读完再核对一次），`fs.read` 和 `fs.readLines` 只提供中间那段读法。结果放 base64，大小固定是原始字节的 4/3；服务端对设备连接的单帧上限是 `devices.maxRpcBytes` 的 1.4 倍（`ws-handler.ts`），超过会断开整条连接，所以不要把文件内容直接放进 JSON 字符串，转义后可能涨到 6 倍。
- `glob`（`handlers/glob.go:globWalk`）按层走目录：每批最多 64 个目录，由最多 8 个 goroutine 同时列。匹配项按目录排队顺序逐条合并，第一条放不进结果数或字节预算时就标记截断，取消并等并发任务退出，不等整批列完。截断的结果和同时间文件的顺序不随调度变化。每个目录打开后解析一次真实路径并核对规则，其中的普通文件和目录直接按名字核对，链接和特殊条目仍逐个解析；链接目录不进入。搜索途中消失的子目录跳过；能到达但读不了的目录让整次搜索报错，除非结果先到上限。
- 编码判断在 `internal/charset`：`Detect` 是服务端所用 npm 包 chardet 的 Go 移植，两边必须给出相同结果，否则读和写会用不同的编码。先验证 UTF-8 并区分七位 ISO-2022-JP 的 JIS 切换序列，再按需用最多 16 KiB 做统计识别（`analysisSample` 会跳过长纯 ASCII 文件头）。`testdata/detect.json` 同时约束两边（Go 的 `charset_test.go`、服务端的 `encoding-detection.test.ts`）；字符表 `tables_gen.go` 由 `scripts/generate-charset-tables.ts` 从已安装的 chardet 生成，升级 chardet 后要重新生成。
- 共享协议定义：`shared/executor-protocol/` 用 Zod 定义，模块按 `index.ts:executorProtocolModules` 的顺序生成 Go 代码到 `executor/internal/protocol/*_gen.go`（`bun run executor:protocol`，即 `scripts/generate-executor-protocol.ts`，需要 gofmt）。模块有 `codemode`（脚本进程的帧，走标准输入输出，不属于设备连接）、`connection`、`session`、`executor`、`exec`（含 `system.ping`）、`fs`、`search`（glob/grep）、`git`、`pty`、`transfer`、`editor`，执行器的每个方法、特性名和流频道都在这里登记：方法名生成 `protocol.Method…`，特性名生成 `protocol.Feature…`，参数和结果生成结构体。`rpc/dispatch.go` 和 `main.go` 只用这些常量，`rpc-types.ts` 只把类型和特性名再导出（旧名字保留），`RpcMethod` 由共享定义推出；`tests/scripts/executor-protocol-coverage.test.ts` 拦住在别处再手写特性名、方法名或载荷类型。`editor` 模块只登记方法名和特性名，载荷类型仍在 `shared/editor-provider-contracts.ts`（Go 侧镜像 `rpc/editor_contracts.go`，用共享 golden 样例核对）。连接帧（直连模式的三步认证、hello、hello_ack、请求、流、结果、取消、ping/pong）在 `connection` 模块登记，帧的 `type` 生成 `protocol.Frame…` 常量；`internal/rpc/protocol.go` 只把生成类型起别名（`rpc.HelloFrame = protocol.HelloFrame` 等），`rpc-types.ts` 以旧名字（`DeviceHelloFrame`、`RpcResultFrame` 等）再导出，`RpcRequestFrame` 的 `method` 在 TS 侧收窄成 `RpcMethod`。hello 里补齐必有特性、去掉不该声明的特性由 `rpc.AdvertisedCapabilities` 做，在 `transport/client.go:hello` 发出前调用（以前是 `Capabilities` 的 `MarshalJSON`），只解码不发出的 hello 不受影响。生成器把 `ok`、`os` 写成 `OK`、`OS`，所以能力字段是 `Capabilities.PTY`。`session.*` 和 `executor.*` 用严格的 `protocol.Decode`；其余方法族（exec、fs、search、git、pty、transfer）用 `protocol.DecodeParams` 把参数读进生成类型，沿用旧的宽松规则：类型不对当作没给、浮点截断成整数、数组和 map 里类型不对的元素跳过、未知字段忽略；它返回实际写入的顶层字段（`Assigned`），处理器据此给 schema 里必填但旧代码有默认值的数字（如 grep 的 `maxBytes`、PTY 的 `cols`/`rows`、传输的 `chunkSize`）保留默认值。原本就严格的检查（`fs.read` 的 `offset`、`fs.write` 的 `exclusive`、独占创建的 `timeoutMs` 和 `dataB64`、条件写的 `expectedDataB64` 是否存在、`git.workspace` 的 `files`）仍直接读原始参数，报错不变。可为 null 的字段生成 `protocol.Nullable[T]`（`Present`/`Value`），能区分没给、null 和有值；可选的写成 `omitzero`（没给就不发），必填的没值时发 `null`。`editor` 的读写仍按 `rpc/editor_contracts.go` 严格解码。边界测试在 `internal/handlers/params_decode_test.go` 和 `internal/protocol/nullable_test.go`。
- 版本：执行器有自己的组件版本，钉在 `shared/component-versions.json` 的 `executor.version`，发布走 `executor-vX.Y.Z` tag 和辅助发布工作流（`helpers-release.yml`）。应用发版时按这个钉住的 tag 比对执行器的构建输入（源文件、`go.mod`/`go.sum`、module 路径等），不一致就报 "Executor build inputs changed"（`component-release-inputs.ts:compareExecutorRecipeIdentity`），所以改了执行器要先升钉住的版本、先发执行器，再发应用。

## 从哪读起
- `executor/cmd/narrafork-executor/main.go`：参数、特性列表、会话存储。
- `executor/internal/rpc/protocol.go`：协议版本、连接帧的别名、hello 声明的能力（`AdvertisedCapabilities`）。
- `shared/executor-protocol/index.ts`：共享协议模块。

## 改它时
- 加一个 RPC：先在 `shared/executor-protocol/` 对应模块的方法表里登记（名字、Go 名、参数/结果 schema，类型放进模块的 `types`），`bun run executor:protocol` 重新生成，再写 Go 处理器（`dispatch.go` 用生成的 `protocol.Method…`）和服务端调用方；executor 工作流跑 `generate-executor-protocol.ts --check`，生成文件过期会失败。
- 新能力加一个特性名，不升 `ProtocolVersion`；旧执行器没有这个特性时服务端要有去处。
- 主 CI 不装 Go：Go 测试、vet、交叉编译，以及要真执行器的 `*.integration.ts`，都在 `.github/workflows/executor.yml` 里跑（其中两组一致性用例：`backend-consistency.executor.integration.ts` 管文件、搜索、命令，`git-workspace-consistency.executor.integration.ts` 管本机 Git，后者还在日志里打印状态读取的延迟对比）。

## 下面有什么
- [本地执行器](local-executor.md)：本机的 Go 执行器，经 Unix socket（Windows 上是本机回环）连接，作为执行端点（不是设备）供会话代码使用。

## 相关
- [设备与远程执行](../remote/devices.md)
- [执行后端](../agent/execution.md)
- [程序化工具调用](../agent/code-mode.md)
- [构建与打包](../engineering/build.md)
