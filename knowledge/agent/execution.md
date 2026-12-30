---
id: agent.execution
title: 执行后端
summary: 工具在哪执行：本地、远程设备；路径语义。
anchors:
  - server/lib/agent/execution/
  - server/lib/agent/tool-executor.ts
  - server/services/device-connection-service.ts
  - server/lib/tool-execution-target-projection.ts
  - server/lib/tool-execution-plan-storage.ts
  - server/services/execution-plan-compaction.ts
keywords:
  - ExecutionBackend
  - executionBackend
  - 远程设备
  - authorizedDevices
  - 设备注入
  - 设备执行
  - device 参数
  - withDeviceParam
  - ExecutionTargetError
  - REMOTE_DEVICE_UNAVAILABLE
  - REMOTE_DEVICE_UNAUTHORIZED
  - ToolExecutionTarget
  - 路径语义
  - TargetPathSemantics
  - durable service
  - background-services
  - executionTargetsJson
  - SwitchDevice
status: draft
verified_at: 543f951a03f235d6829c4366b923e11e7a87346f
---
# 执行后端

文件与命令类工具（Read/Write/Edit/Glob/Grep/Bash/StructView 等）不直接调用 `fs`，而是经 `ExecutionBackend` 接口：一组原子原语（文件字节读写、按行取原始字节 `readLines`、stat、mkdirp、listDir、glob、grep、`execCommand`、git status/diff）。复杂逻辑（Edit 的替换器链、Read 的分页和上限、Bash 的看门狗）留在 TypeScript 工具层，后端只做 IO 与执行（`backend.ts` 头注释与接口）。

## 关键规则
- 两种后端：`localBackend`（服务器本机，id 为 `"local"`）和远程设备后端（`kind: "remote"`，带 `deviceId`、`defaultCwd`、平台信息）。远程后端由 `device-connection-service.ts` 通过 `setExecutorBackendResolver` 注入。
- 选择顺序：调用显式 `device` > 会话默认设备（SwitchDevice 或全局默认）> local（`registry.ts:resolveBackend`）。**远程目标未知或离线时抛 `ExecutionTargetError`（`REMOTE_DEVICE_UNAVAILABLE`），绝不回退到本机执行**；不在叙述者授权设备列表内抛 `ExecutionTargetAuthorizationError`（`REMOTE_DEVICE_UNAUTHORIZED`）。本地执行器的端点 `local-executor` 不是设备：设备连接层的解析器对它返回 null，工具不能把它当执行目标（见[本地执行器](../executor/local-executor.md)）。
- 授权与注入是两件事：`assertAuthorizedExecutionDevice` 用 `config.authorizedDevices`（授权全集）判定，缺省回退 `availableDevices`；`availableDevices` 只是注入给模型看的窄集合（默认只有 global 设备，见 `device-injection-trait.ts`）。项目设备可以是一个会话的默认执行目标而不在注入集里，路由检查必须用授权集，否则第一次工具调用就会被拒（`orchestrator.ts` 同时传两者；恢复路径同理）。
- 工具通过 `tool-backend.ts:getToolBackend(ctx, device)` 拿后端。执行器注入的 `ctx.resolveBackend` 优先；否则若上下文有冻结的执行目标，则调用不得改成别的设备，试图改写直接报错。
- 执行器还从宿主 `AgentConfig` 把 `turnId` / `rootTurnId` 复制到 `ToolContext`，不读取模型工具入参；`Agent` 将它们作为 `parentTurnId` / `rootTurnId` 交给 `runSubagent`，用于持久化委派血缘，见[子代理](subagents.md)。
- 执行目标冻结：权限审批前，`tool-executor.ts` 解析并持久化 `ToolExecutionTarget`（设备、后端类型、cwd、路径风格、词法/规范路径、运行时代次等）；重放时若这些字段与已批准的不一致，会给出漂移说明（`describeExecutionTargetDrift`），`selectionSource` 仅用于审计，不算安全属性。
- 按行读取（`ExecutionBackend.readLines`）：边读边数行，只留下要的几行，内存取决于结果而不是文件大小或起始行；返回未解码的字节，行就是按 `\n` 切开的结果（文件以换行结尾时，最后还有一个空行）。`maxBytes` 截断时 `truncated` 为真，最后一行可能不完整；`maxLineBytes` 只留每行开头，被截短的行和它们的原长在 `cutLines` 里。取够之后，5MB 以内的文件会继续数到末尾并给出 `totalLines`；更大的文件提前停下，`totalLines` 缺失表示后面还有内容。旧执行器没有 `fs.read.lines.v1`：`executor-backend.ts:readLinesFromPrefix` 用一次 `fs.read` 取文件开头最多 5MB 再切行，要的行在这之后就报错并提示升级执行器。支持 `fs.read.lines.v1` 但没有 `fs.read.encoding.v1` 时，开编码探测先取最多 16 KiB，单字节换行仍用 `fs.readLines` 取任意行；只有已读完的小文件和必须先转码的 UTF-16/32 才在服务端按前缀切行。本机和支持编码探测的执行器在文件开头最多 5 MiB 中判断编码，统计样本不超过 16 KiB；UTF-16/32 先转成 UTF-8 再切行（`scanEncodedLineRange` 用流式 `TextDecoder` 保留跨块 UTF-16 代理对），其余字节原样返回。`readFileBytes` 也接受 `detectEncoding`，但只有支持 `fs.read.encoding.v1` 的执行器会给出 `encoding`，没有就由调用方自己判断。
- 远程目标的路径身份：路由时读一次，权限判定与同一输入的再解析复用它，省往返；等人批准、钩子和更新准入都可能拖很久，所以主体开始前由 `tool-executor.ts:lookUpRemoteTarget` 再读一次，最终复核用这次的结果和已批准的目标比对，漂移就拒绝。等待之前读到的身份不能传给最终复核：远程 Grep、Glob 和列目录在设备上没有别的路径核对。这次读到的元数据经 `ctx.executionStat` 给 Read、StructView 复用；Write、Edit、StructSed 必须在写队列里自己再 stat，否则会漏掉等待期间出现的文件，历史也会记成新建。
- `Team cleanup` 不通过设备参数路由。权限服务用工作项的实际登记路径构建本机 `ExecutionTargetContext`，与 `RemoveWorktree` 一样按本机作用域的规则校验；两者只从最终票据获得 `worktreeRemovalAuthorization`，见[审批流程](../security/tool-permissions/flow.md)。
- 所有文件/命令工具的 schema 经 `withDeviceParam` 增加可选 `device` 字段；可选设备列表与会话默认放在提示词上下文里，不写进 schema（`device-schema.ts`）。
- 路径语义：`TargetPathSemantics` 按目标的路径风格（`posix` / `windows` / `spec`）做纯词法操作（resolve、dirname、relative、contains、identityKey 等），与 NarraFork 宿主 OS 无关；Windows 风格比较不区分大小写。规范文件系统身份另由后端的 `resolvePathIdentity` 解析；本机实现（含 Bun 在 POSIX 上处理反斜杠文件名的逐段解析）在 `local-path-identity.ts`，不依赖后端与设置模块，git 当前基线 Worker 直接用它。工具应用 `backend.paths` 或 `path-resolve.ts` 的包装，不自行写宿主路径逻辑。
- 远程后端的默认工作目录：`toolBaseCwd` 取设备默认目录；`bindSessionWorkspaceCwd` 只在上下文属于同一设备且路径对该设备是绝对路径时，才把会话自己的目录绑到后端上，避免 Windows 上下文的路径变成 POSIX 设备的基准目录。
- 设备认证：服务器与执行器用基于设备令牌 SHA-256 的 HMAC 互证，转写串含版本、deviceRef、双方 nonce 与角色，nonce 为 32 字节 base64url，比较用 `timingSafeEqual`（`device-auth.ts`）。
- 独占创建（`exclusive-create.ts`）：路径 ≤32768 字节、目录深度 ≤128、内容 ≤2,000,000 字节、总期限 30s，校验先于任何文件系统访问。
- 本地后台命令（`local-backend.ts:execCommand` 收到 `backgroundSession`；cmd.exe 除外，Node 把它的命令行原样传入，执行器会逐个参数加引号，不是同一条命令）：先问路由表 `local-executor/routes.ts:localExecutorEndpointFor("exec.background")`（最多等 3 秒），本机执行器就绪且声明 `session.exec.exact.v1` 就经 `remote-session-exec.ts:startBackgroundExecSession` 在它的 exec 会话里跑——argv 由这里算好，与本进程直接启动时相同（`executorShellArgv`：`shell -c`，`freshShellEnv` 时 `shell -l -c`；Windows 上 Git Bash 为 `--login -c`，PowerShell 为 `-NonInteractive -Command`，非 fresh 时加 `-NoProfile`），环境整份传过去（Windows 上名字不分大小写，先按 Node spawn 的规则每个名字只留一份——键排序后取第一个，`win-env.ts:windowsSpawnEnvironment`——否则执行器会随机留一个；`exactEnv`：只用这一份，执行器不补自己的变量，也不补 `LANG`/`TERM` 等默认值，与本进程直接启动时一样）。还没声明这个特性的执行器（更早的 NarraFork 拉起、尚未原地升级）会忽略这两个字段，所以不用它，`openSession` 也把这个特性列为必需。只有确定没启动（`remote-session.ts:isDefiniteRefusal`：执行器回了错误 `DeviceRpcError`，或连接缺必需特性、根本没发出 `DeviceCapabilityError`）才调 `unbind` 撤销绑定、往下走原路径；其他失败（超时、断线后对账不上的 `RemoteSessionOpenUnknownError` 等）或已中止都原样抛出，保留绑定和停止意图，不换路径再跑一遍。
- 本机 `glob` 在有界 Worker 池里扫描（`local-backend.ts:glob`），线程复用、空闲 30 秒；扫描失败、取消或超时的线程退役，不回主线程重扫。
- 持久后台服务（`durable-service.ts`）：Unix 本机的 `background_kind: "service"` 把输出写到追加日志，包装 shell 记录退出码，清单记录 pid 与进程启动令牌，使计划内重启后新进程可核实并接管同一进程；落在 `<NARRAFORK_HOME>/background-services/<taskId>/`，终态后清理；Windows 不支持，回退普通管道执行；本机执行器接下后台命令时不走这条。
- 设备 RPC 的连接帧、各方法的参数、结果和特性名都定义在 `shared/executor-protocol/`，`rpc-types.ts` 与 `git-workspace-rpc.ts`（另有 Git 工作区调用的超时和字节上限）只是再导出，Go 侧由它生成，见 [设备与远程执行](../remote/devices.md)。

## 从哪读起
- `server/lib/agent/execution/backend.ts`：接口。
- `registry.ts`、`tool-backend.ts`：选择规则。
- `local-backend.ts`：本机实现。
- `subagent-directory.ts`：远程会话里 Agent 子代理在设备上的目录（设备语法，不用宿主 `node:path`），以及审批比较用的同一对目录（`subagentDecisionDirectory`）。
- 测试：`execution/__tests__/registry.test.ts`、`path-semantics.test.ts`、`device-auth.test.ts`、`durable-service.test.ts`、`subagent-directory.test.ts`
- 一致性用例（设计 §7.1）：`execution/__tests__/backend-consistency.cases.ts` 里的 fs、搜索、命令用例不认实现，`backend-consistency.local.test.ts` 在主 CI 里对 `LocalBackend` 跑，`backend-consistency.executor.integration.ts` 在 executor 工作流里对源码构建的本机执行器（经 `executorBackendFor(LOCAL_EXECUTOR_ENDPOINT_ID)` 拿到的 `ExecutorBackend`）跑。已知差异写在用例里：杀掉命令后 `ExecutorBackend` 的 `exited` 以 RPC aborted 拒绝、`LocalBackend` 正常返回；`conditionalWriteFileBytes` 只有 `ExecutorBackend` 有，暂无用例。`readLines` 的扫描有两份实现，TS 的 `line-range.ts:scanLineRange` 和 Go 的 `fs_read_lines.go:scanLineRange`，由这组用例保证结果相同。Windows 上执行器的前台命令一律用 PowerShell，`LocalBackend` 会自己挑 shell（找得到 Git Bash 就用它），所以用例按 `shell` 选 POSIX 或 PowerShell 写法。新增能力或改动后端行为时，先往这里加用例。
- `server/lib/tool-execution-target-projection.ts`：工具调用记录的执行目标有两份（结构化的 `executionTargetsJson` 计划，和更早的平铺列 `executionDeviceId`/`executionCwd`…），`toolCallWithExecutionTargets` 是把它们还原成 API 形状（`ApiExecutionTarget`）的唯一入口，按叙述者的消息视图与全局执行日志都走它，`selectionSource` 取 `explicit` / `session_default` / `local_default`。
- `server/lib/tool-execution-plan-storage.ts`：`execution_targets_json` 里平铺列能原样描述的目标（主目标）存成标记字符串 `"row"`，计划的 kind、primaryKey、各端点的 key 和 operation 照存，写入方（`updateToolCallExecutionTarget` / `updateToolCallExecutionPlan`）用 `compactStoredExecutionTargets` 与同一次写入的平铺列比较，只有值里每个目标都和平铺列完全相同时才整体换成标记，只要还有一个别的目标（多端点计划的副目标）就整值原样存；读取方先用同一行的平铺列 `expandStoredExecutionTargets` 还原再解析（`toolCallWithExecutionTargets`、`reconstructToolExecutionTargets`、冻结比较都已这样做）。所以读这一列时必须同时读平铺列。没有这个模块的旧版本把标记当成“没有目标”，而且只在一个目标对象都不剩时才回落到平铺列，所以必须整值压缩：压缩后的值里没有目标对象，旧版本（降级或导入归档）读到的就是平铺列描述的同一个主目标。早于这一格式的行由 `server/services/execution-plan-compaction.ts` 在后台按 rowid 分片改写成精简格式（仅 SQLite，进度存在 `maintenance_jobs`，每行只在存的文本没被并发改过时才写；导入旧归档后从头再走一遍）。这一列不在任何触发器的监视列里，改写不会推进模型历史 revision，也不会排块同步。
- 设备侧：`server/services/device-connection-service.ts` 把远程设备注册成后端并注入解析器；设备令牌互证见 `device-auth.ts`。

## 改它时
- 加一个文件/命令类工具：参数 schema 用 `withDeviceParam` 加 `device`，经 `getToolBackend(ctx, device)` 取后端，路径一律走 `backend.paths` 或 `path-resolve.ts`，不要直接 `fs` 或用宿主路径函数；后端新增原语要在 `backend.ts` 接口、`local-backend.ts` 与远程后端（`device-connection-service.ts` 与设备 RPC 类型 `rpc-types.ts`）同时实现。
- 远程目标未知或离线必须抛 `ExecutionTargetError`，不得回退本机（`execution/__tests__/registry.test.ts` 守着选择顺序）；路径语义改动跑 `path-semantics.test.ts`，设备认证改动跑 `device-auth.test.ts`，持久服务改动跑 `durable-service.test.ts`。
- 改执行授权：`tool-executor.ts:assertAuthorizedExecutionDevice` 与 `loop.ts` 的冻结目标恢复都走 `authorizedDevices`；`availableDevices` 是注入集，不能当成授权来源。`__tests__/tool-executor.test.ts` 覆盖“项目默认设备未注入仍可执行”和“授权集缺设备即拒绝”。
- 执行目标冻结发生在权限审批之前（`tool-executor.ts`）：新增会影响执行位置的字段要纳入 `ToolExecutionTarget` 与 `describeExecutionTargetDrift`，否则重放时发现不了漂移。
- `selectionSource` 只用于审计，不能当安全属性使用。

## 相关
- [文件工具](tools/file-tools.md)
- [命令与终端工具](tools/shell.md)
