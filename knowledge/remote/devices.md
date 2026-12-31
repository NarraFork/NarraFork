---
id: remote.devices
title: 设备与远程执行
summary: 设备注册与连接、设备上的执行器（executor）、文件传输。
anchors:
  - server/services/device-service.ts
  - server/services/device-connection-service.ts
  - server/services/device-upgrade-service.ts
  - server/lib/device-rpc-not-sent.ts
  - server/services/executor-backend.ts
  - server/services/device-transfer-service.ts
  - server/services/device-transfer-task-store.ts
  - server/routes/devices.ts
  - server/routes/executor-bootstrap.ts
  - server/lib/executor-binary-gzip.ts
  - server/lib/agent/execution/device-auth.ts
  - server/lib/agent/execution/rpc-types.ts
  - executor/cmd/
  - executor/go.mod
  - executor/internal/session/
  - executor/internal/protocol/
  - shared/executor-protocol/
  - scripts/generate-executor-protocol.ts
  - executor/internal/config/
  - executor/internal/transport/listen.go
  - executor/internal/transport/listen_unix.go
  - executor/internal/transport/listen_windows.go
  - executor/internal/handlers/session.go
  - executor/internal/handlers/session_unix.go
  - executor/internal/handlers/session_windows.go
  - executor/internal/handlers/pty_windows.go
  - executor/internal/handlers/shell.go
  - executor/internal/winproc/
  - executor/internal/handlers/session_kill_linux.go
  - executor/internal/handlers/session_kill_other.go
  - executor/internal/handlers/session_kill_darwin.go
  - executor/internal/handlers/session_kill_unix_test.go
  - executor/internal/transport/session_test.go
  - server/services/executor-session-cleanup.ts
  - server/services/remote-session-exec.ts
  - frontend/components/settings/DevicePathRulesEditor.tsx
  - frontend/components/settings/ExecutorInstallModal.tsx
  - frontend/components/settings/executor-install-command.ts
  - frontend/lib/api/devices.ts
  - frontend/lib/device-config.ts
  - frontend/lib/device-install-url.ts
  - frontend/routes/settings/devices.tsx
  - server/lib/agent/tools/transfer-file.ts
  - server/lib/agent/tools/transfer-progress.ts
  - server/lib/device-url.ts
  - server/lib/executor-binaries.ts
  - server/lib/executor-bootstrap-ticket.ts
  - server/lib/executor-enrollment-policy.ts
  - server/lib/executor-install-ca.ts
  - server/lib/executor-install-script.ts
  - server/lib/helper-binaries.ts
  - server/lib/helper-binary-platform.ts
  - server/lib/helper-distribution-runtime.ts
  - server/lib/validators/devices.ts
  - shared/executor-path-rules.ts
  - shared/executor-manifest.ts
  - shared/executor.ts
  - shared/helper-distribution.ts
  - shared/windows-pe.ts
keywords:
  - supervise
  - supervisor.json
  - upgrade-request
  - held by the previous executor
  - 远程设备
  - 设备
  - executor
  - remote-executor（旧名）
  - 执行器
  - rdev_
  - remote_devices
  - device_transfer_tasks
  - /api/devices
  - /api/executor
  - /ws/device
  - connectionMode
  - directUrl
  - DeviceScopeError
  - DEVICE_OFFLINE
  - DEVICE_SCOPE_FORBIDDEN
  - DEVICE_PTY_UNAVAILABLE
  - DEVICE_PLATFORM_UNSUPPORTED
  - DEVICE_EXECUTOR_UPGRADE_REQUIRED
  - TransferFile
  - 路径规则
  - 安装脚本
  - executor-bootstrap
  - devices.allowPlaintextEnrollmentOnPrivateNetwork
  - pty.ready-stream.v1
  - session.durable.v1
  - session.exec.v1
  - executor_session_json
  - session.attach
  - SIGUSR2
  - upgrade_in_place
  - 升级远端执行器
  - 一键升级
  - executor.upgrade.v1
  - upgrade.json
status: draft
verified_at: 5f35be28921f6f2c51894ee92f1544b190bc52b8
---
# 设备与远程执行

让叙述者的文件与命令工具在另一台机器上执行：该机器运行 Go 写的执行器（源码在 `executor/`，和本地执行器是同一个程序），与服务端建立 WebSocket，服务端经 RPC 调它。设备记录在 `remote_devices` 表。

设备页底部还有管理员可见的"本机任务在哪里运行"卡片（`ExecutorRoutesSection`）：管理的是本机执行器的按能力路由，不是远程设备，细节见 [[remote.local-executor]]。

## 关键规则
- 两种连接方向（`remote_devices.connectionMode`）：`reverse`（默认，执行器拨入服务端 `/ws/device`）和 `direct`（服务端拨向 `directUrl`，断线按 2s 起翻倍、上限 60s 退避重拨，`device-connection-service.ts`）。两种方向共用同一套 RPC 逻辑（`DeviceTransport`）。
- 重连宽限（`device-connection-service.ts:isDeviceReconnecting`，`DEVICE_RECONNECT_GRACE_MS` = 2 分钟）：内存里记每台设备最后在线的时刻（断开时记下；启动时在把残留的 `online` 行改回 `offline` 之前读一遍，当时还是 `online` 的按启动时刻算，其余按 `lastSeenAt`）。离线不到 2 分钟算「正在重连」，这段时间 SwitchDevice/TransferFile 不写卸载通知（见[工具体系](../agent/tools/index.md)）。启动时那次置离线跳过读期间已经拨进来的设备。
- 令牌：`rdev_` 加随机串，库里只存 SHA-256（`tokenHash`），明文只在创建或轮换时返回一次（`device-service.ts:generateDeviceToken`、`rotateDeviceToken`）。设置页的轮换和安装弹窗里的「签发一把可输入的密钥」都会断开设备，先确认再执行；明文显示期间点外面或按 Esc 不会关掉弹窗。
- 握手：服务端与执行器各出 32 字节 nonce，互相发 HMAC 证明（key 由 tokenHash 派生，transcript 含 role），`device-auth.ts` 与 Go 侧共用格式；握手超时 10s；协议版本 `DEVICE_PROTOCOL_VERSION = 1`。`DeviceScopeError` 的码（`device-service.ts:DeviceScopeErrorCode`）：`DEVICE_SCOPE_FORBIDDEN`（`device-service.ts` 的授权检查：设备是别人私有的，或项目范围不匹配，403）；其余在 `terminal-service.ts` 创建远程终端时抛：`DEVICE_OFFLINE`（设备未连接）、`DEVICE_PTY_UNAVAILABLE`（能力未声明 `pty`）、`DEVICE_PLATFORM_UNSUPPORTED`（Windows 设备暂不支持交互终端）、`DEVICE_EXECUTOR_UPGRADE_REQUIRED`（缺 `pty.ready-stream.v1` 特性）。
- 可用性有两条轴：项目轴（`scope: global|project`，project 设备要求项目精确匹配）和用户轴（`ownerScope: private|shared`，private 只有创建者可用）（`isDeviceAuthorized`）。设备管理（改名、轮换、吊销）仅限管理员或创建者（`canManageDevice`）；列表接口对非管理员只返回自己注册的设备。
- direct 模式也可以监听 Unix socket：`--listen unix:/绝对路径`（`config.go:ListenUnixPath`/`validateUnixListen`，Windows 不支持，TLS 不适用，令牌和设备号照样必填）。`transport/listen_unix.go:listenUnix` 要求 socket 所在目录是本用户拥有、无组/他人权限的真目录（不存在就建成 0700，已存在但权限宽的拒绝，不替用户改），socket 设为 0600；路径上已有 socket 时先连一下：只有连接被拒（ECONNREFUSED，确实无人监听）才删掉重建；有人应答、或因其他原因连不上（比如活着的数据报 socket 回 EPROTOTYPE、权限、超时）都拒绝启动，不是 socket 的文件也拒绝。`unix:` 后面不是绝对路径时仍按 TCP 的 host:port 解析（如主机名叫 unix 的 `unix:7900`）。之上仍是同一个 HTTP/WS 服务和 HMAC 握手（`listen.go:Server.Run`）。TCP 监听可加 `--listen-file <绝对路径>`（只用于无 TLS 的 TCP，不能配 unix 或 TLS，必须同时有 `--listen`）：绑定后把实际地址和 pid 写进去（配合 `127.0.0.1:0`），正常退出时删掉仍是自己写的那份；Windows 上的本地执行器靠它连接。供本机 NarraFork 连接本地执行器用（第二期，见[本地执行器](../executor/local-executor.md)）。连接表以端点 ID 为键：设备用行 ID，本地执行器用保留 ID `local-executor`，没有设备行，握手凭据由它的 supervisor 给出（`device-connection-service.ts:startLocalExecutorDial`）。Windows 升级期间还有一个保留 ID `local-executor-predecessor`（排空中的前任执行器）：发给 `local-executor`、`params.sessionId` 在前任持有名单里的调用改发给它（`routeLocalExecutorCall`、`setLocalExecutorPredecessorSessions`；名单变化发 `device:session_routes`，`sessionEndpointOf` 告诉调用方某会话实际由哪条连接服务）。远程设备在 `supervise` 下升级时同样有前任：反连 hello 带 `draining: true` 的连接登记在 `<设备 ID>~draining`（`remotePredecessorConnectionId`）下，与设备连接并存而不替换它，也不改设备在库里的在线状态；登记后立即向它要 `session.list`，列出的会话之后的调用直接发给它（每台设备最多记 `MAX_REMOTE_PREDECESSOR_ROUTES` 条、ID 不超过 256 字符，超出的不记，调用仍靠设备的 "held" 回答转过去）；没列到的，设备回 "session held by the previous executor"（`HELD_BY_PREDECESSOR_ERROR`）时 `sendRpc` 把这次调用转给前任并记住这条路由（调用方传的连接代数属于设备连接，转发时不带）；前任此时没连着就按离线失败（`DeviceOfflineError`，不记路由，下次仍先问设备，前任走了设备就回 not found）。前任断开时忘掉它的全部路由并发 `device:session_routes`，于是等待中的读者回头再问设备；`disconnectDevice`（吊销）同时断开前任。直连（server 拨执行器）的 hello 不按 draining 处理：`supervise` 不监听。受管执行器启动时槽位已有排空标记（被重新拉起服务记录里的会话）就在第一次 hello 前把 `Client` 设为排空，免得这一次短暂的连接被当成设备的当前连接、挤掉新执行器（`main.go`）。
- 执行器协议只定义一次（全部方法族，不只 `session.*`）：`shared/executor-protocol/`（Zod schema，按模块登记进 `executorProtocolRegistry`）。TS 类型用 `z.infer`，`rpc-types.ts` 只是再导出；执行器的 Go 结构体、特性/频道/方法常量由 `scripts/generate-executor-protocol.ts`（`bun run executor:protocol`）经 JSON Schema 生成到 `executor/internal/protocol/*_gen.go` 并 gofmt。可选的整数生成为指针（区分"没给"和 0），`meta({ goType })` 指定 Go 类型（如退出码用 `int`）；可为 null 的字段生成 `protocol.Nullable[T]`（区分没给、null 和有值）；Go 端 `session.*`/`executor.*` 的 handler 用 `protocol.Decode` 把请求解进生成类型（未知字段忽略，类型不对报 `invalid params`），`session.Info`、`AttachResult` 就是生成类型的别名；其余方法族用 `protocol.DecodeParams` 读进生成类型，规则和以前的宽松读取一样（类型不对当作没给、浮点截断、坏元素跳过），原本严格的检查仍读原始参数。CI 的 executor 工作流跑 `--check`，生成文件过期就失败。以后迁到 Go 的部分也按模块加在这里。
- RPC 方法集由 `shared/executor-protocol` 各模块的方法表定义（`rpc-types.ts:RpcMethod` 就是它们的并集）：`system.ping`、`fs.*`、`glob`、`grep`、`exec.start`、`git.*`、`pty.*`、`session.*`、`executor.*`、`editor.*`、`transfer.*`。执行器通过握手上报 features，服务端按 `deviceHasFeature` 判断某能力是否可用；只有 `pty.open` 和 `session.attach` 能以长连方式调用（`device-connection-service.ts:LONG_LIVED_RPC_METHODS`，不计超时和短 RPC 并发），单设备长连 RPC 上限 256。
- `session.open { freshEnv }`：PTY 和 exec 都认，以最小环境为底、`env` 叠在上面（调用方给的是完整环境，本机 NarraFork 终端用它，执行器启动时的旧变量不会漏进新 shell）；不带时 `env` 叠在执行器自己的环境上。
- `SessionInfo.pid`：会话进程运行时报告它在执行器所在机器上的 pid（`manager.go:PIDReporter`，退出后不报）。
- 持久会话（特性 `session.durable.v1`，执行器在支持 PTY 且未 `--disable-shell` 时声明，`cmd/narrafork-executor/main.go`）：会话管理器在执行器进程里只有一份，所有连接共用（`handlers.go:ConnectionScoped` 传同一个指针），会话不随请求或连接结束，只在 `session.kill` 或执行器退出（`Manager.Shutdown`）时结束。
  - `session.kill` 停止整个 PTY 会话（shell 是会话首进程，会话 ID 即其 pid）：Linux 扫 `/proc/<pid>/stat` 杀掉同一会话里的所有进程，包括交互 shell 为 `cmd &` 作业建的独立进程组（`session_kill_linux.go`）；macOS 在发信号前用 sysctl `kern.proc.all` 收集同一会话（内核给出会话时）和全部后代进程，先给 shell 进程组发 SIGHUP，500ms 后 SIGKILL 进程组和收集到的、启动时间没变的进程，因此另起进程组又忽略 SIGHUP 的作业（`nohup cmd &`）也会停（`session_kill_darwin.go`，exec 会话同样）；其他 Unix 先给 shell 进程组发 SIGHUP（交互 shell 会转发给作业），500ms 后 SIGKILL 进程组（`session_kill_other.go`）。自行 `setsid` 的进程已离开终端，不处理。
  - `session.kill { release: true }`：退出记录下来时就把会话从登记表删掉，已退出的会话立即删掉，不会和单独的 `session.release` 竞争（`manager.go:Kill`）。
  - 输出日志的序号等于字节偏移，每会话保留最近 4 MiB；PTY 读线程只追加，不等待读者；读者落后到被淘汰时收到 `session.gap {from,to}`（`internal/session/journal.go`）。
  - `session.attach { since }` 依次发 `session.gap`（可选）、连续的 `session.data`、`session.exit {exitCode,endSeq}`；`since` 超过末尾报错；取消只脱离。
  - `session.write` 在每会话最近 256 个 `writeId` 内去重；会话总数上限 64，已退出的会话 24 小时后自动释放；进程退出后输出最多再排空 2 秒（`internal/session/manager.go:DefaultLimits`）。
  - Windows 同样声明（`session_windows.go`，底层 `internal/winproc`）：PTY 会话跑在 ConPTY 伪控制台上（`CreatePseudoConsole`），exec 会话的 stdin 是 `NUL`、stdout/stderr 写进同一个只有命令持有写端的管道（只继承这两个句柄，带 `CREATE_NO_WINDOW` 拿一个无窗口的独立控制台）。每个进程以挂起状态创建、放进自己的 Job 对象再恢复，所以它启动的一切（另开窗口的、自己换了控制台的）都在 Job 里：`session.kill` 和超时用 `TerminateJobObject` 停掉整个 Job（退出码 1）；Job 运行期间带 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`：执行器异常退出时它启动的一切随之结束，不会留下重启后的执行器（只能把会话报为 lost）够不着的进程；进程自然退出后先清掉这个标志再关 Job 句柄，不杀剩下的后代（与 Unix 自然退出不杀后台作业一致），之后的 kill 什么也不停。超时只在 Job 是被停掉而进程尚未自行退出时记为 `timedOut`。ConPTY 在进程退出前不会结束输出：`Wait` 拿到退出码后关闭伪控制台，读到最后一帧后输出才结束。管道读取在独立 goroutine 里，`Close` 让被阻塞的读立即返回，并用 `CancelIoEx` 取消挂起的管道读（反复取消直到读 goroutine 停下），所以持有写端却不写的后代不会让 goroutine 和管道句柄一直留着，也不会被停掉。环境块按名字不区分大小写去重（后者为准）、排序，缺 `SYSTEMROOT` 时补上（`winproc_windows.go:environmentBlock`）；`freshEnv` 在 Windows 上保留系统、用户目录、临时目录等基础变量（`shell.go:windowsBaseVars`）；没给 `cmd` 的终端跑 `powershell.exe -NoLogo`（`shell.go:interactiveShell`）。旧的 `pty.open` 也走 ConPTY（`pty_windows.go`），所以 Windows 执行器声明 `pty`。没有原地 exec：会话不能交接（`SessionAdopter` 只占位）。NarraFork 侧仍拒绝在 Windows 设备上开交互终端（见上面的 `DEVICE_PLATFORM_UNSUPPORTED`），远端后台 Bash 随特性走会话。
  - 磁盘记录（特性 `session.journal.disk.v1`，`internal/session/store.go`）：每个会话在 `<stateDir>/<设备名>-<注册哈希>/sessions/<id>/` 下有 `meta.json`（原子替换）和按序号命名、每段 ≤1 MiB 的输出分段，只保留最近 4 MiB；分段在切换时 fsync，不逐次 fsync。执行器启动时 `Manager.UseStore` 读回：已退出的照常可读，仍在运行的恢复为 `lost`（attach 先回放已记录输出，结果带 `lost: true`；读者位置超过记录末尾时直接结束），发现时间写回 `meta.json`；释放/TTL/`kill { release }` 删除目录。写盘失败不影响会话：之后不再记输出，但退出事实照记，`meta.json` 标 `outputIncomplete`，`info.storageError` 报告，恢复后 attach 结果带 `outputIncomplete`（读者位置超过记录末尾时直接返回保存的退出），NarraFork 显示"部分输出缺失"；启动时单个记录写不回不影响其他会话恢复。目录默认按平台约定（`config.DefaultStateDir`），`--state-dir` / `NARRAFORK_EXECUTOR_STATE_DIR` / `stateDir` 覆盖；子目录按注册（服务器地址、监听地址、设备名的哈希）区分，同账户下不同服务器的同名设备也互不恢复（`main.go:sessionStateDir`）；系统级 systemd 单元用 `StateDirectory=`，未配置 `stateDir` 时执行器用 `$STATE_DIRECTORY`（`executor-install-script.ts`、`deploy/narrafork-executor.service`）；不可用时只记日志、退回内存。状态目录由 `NewDiskStore` 加排他锁（`.lock`，`store_lock_unix.go`/`store_lock_windows.go`），同一目录只给一个执行器进程；第二个拿不到锁得到 `ErrStoreInUse`，在监听之前退出（`main.go:useSessionStore`），不会把第一个还在运行的会话标成 lost，也不会抢走它的监听；其他存储失败仍退回内存。本机执行器还能原地换程序并接管会话（`executor.reexec`，见[本地执行器](../executor/local-executor.md)）；会话进程按 pid 收割（先 `waitid(WNOWAIT)` 再 `wait4`），不经 `exec.Cmd.Wait`。
  - `session.open { kind: "exec" }`（特性 `session.exec.v1`，与上面同时声明）：不带终端的命令：默认用登录 shell 的 `-c` 运行 `command`；声明 `session.exec.exact.v1` 的执行器在带 `cmd` 时照这个 argv 运行、带 `exactEnv` 时环境只用 `env`（本机执行器由 NarraFork 算好 shell、参数与环境，`shell.go:commandEnvWith`）；stdout 和 stderr 写进同一个只有命令持有写端的管道，stdin 是 `/dev/null`（`session.write` 报错）；命令是新会话首进程（setsid），`session.kill` 直接 SIGKILL（Linux 杀整个会话，含换了进程组的子孙；其他 Unix 杀命令的进程组；不先发可被捕获的 SIGHUP，`killExecSession`）；`timeoutMs` 由执行器自己计时并停止命令，不论有没有人附着，并在退出结果（attach 结果与 `session.info`）里带 `timedOut: true`（`session_unix.go:startExecProcess`、`manager.go:DeadlineReporter`）。
  - `session.kill` 碰上还在启动（已占位、进程未起）的会话时不回 "session not found"，而是记下，进程一起来就停（带 `release` 时随后释放，`manager.go:Kill`/`Open`）。占位发生在任何可能阻塞的工作之前：工作目录（路径守卫、慢挂载）在占位之后、启动函数里才解析（`session.go:resolveSessionCwd`），解析失败照样报错并释放 ID，所以打开迟迟没回答时补发的停止不会被当成"不存在"丢掉。占位期间 `session.info` 和带 `reportStarting` 的重复 `session.open` 都回 "session is still starting"（`manager.go:ErrStarting`；不带它的重复 open 照旧回 "already exists"，供只认这个答复的旧版 NarraFork 接管并照常清理，`session.go:openReporting`），不是 "not found"：NarraFork 在恢复窗口内隔 200ms 再问（`remote-session.ts:isStillStarting`），进程起来后才接管，不会接管一个还没有进程的会话。停止比打开先到（打开还在路上，比如在随后断开的旧连接上、处理器还没占位）时，`session.kill` 照旧回 "session not found"（NarraFork 据此删掉停止记录），但给这个 ID 留墓碑：之后迟到的 `session.open` 回 "session was stopped before it started"（`manager.go:ErrStopped`），不启动进程；墓碑 10 分钟过期、最多 1024 个，满了挤掉最旧的，只记合法 ID，只在内存里（原地 exec 时正在进行的 open 本来就会被拒或随旧进程消失）。NarraFork 的会话 ID 从不复用（`nf-term-<新 terminalId>`、`nf-bash-<taskId>`），所以墓碑只会挡住那个被放弃的打开。
- 远端后台 Bash 走执行器会话（设备同时声明 `session.durable.v1` 和 `session.exec.v1` 时，`executor-backend.ts:startBackgroundSession`；否则仍走随请求结束的 `exec.start`）。`exec.start` 的执行器期限由 `executor-backend.ts:remoteExecDeadlineMs` 按命令自己的预算算：前台用 Bash 工具能延长到的上限 24 小时（`ExecParams.timeoutMs`，运行中延长或转后台都在这个范围内），后台用 `backgroundSession.timeoutMs`，再加 `REMOTE_EXEC_DEADLINE_GRACE_MS`（5 秒），不低于 `devices.rpcTimeoutMs`（默认 120 秒）；不限时的后台命令取计时器能表示的最长期限（约 24.8 天）；没给预算的调用方仍用 `rpcTimeoutMs`。RPC 期限比执行器多 10 秒。真正的期限由 Bash 工具自己计时并结束命令，执行器的只是兜底，不能先于它触发。两边共用 `remote-session-exec.ts:startBackgroundExecSession`（绑定、打开、启动未知时写清理记录），本地后台命令在本机执行器上走同一条（端点 `local-executor`，见[执行后端](../agent/execution.md)）：
  - 会话 ID 固定为 `nf-bash-<taskId>`；打开前先把 `{deviceId, sessionId, timeoutMs, startedAt}` 写进 `background_tasks.executor_session_json`（`background-task-service.ts:bindExecutorSession`），打开的回复丢失或超时（`sendRpc` 超时报 `DeviceRpcTimeoutError`，执行器回的错误报 `DeviceRpcError`；超时撤销请求并不撤销执行器已开始的工作，所以和断线一样按"可能已启动"处理，`isUnansweredCall`）时**不重发**（执行器若中途重启，重发会把命令再跑一遍）：等设备回来用 `session.info` 对账，存在就接管，不存在就报"启动未确认"（`remote-session.ts:confirmExecOpen`）；除确定没启动（`isDefiniteRefusal`）外的启动失败都立即投递停止（`startBackgroundExecSession` → `stopExecutorSession`：先写记录再发 `session.kill { release }`，执行器还在启动这个会话时也会记下、进程一起来就停），不等下次重连。PTY 会话的打开超时同样按回复丢失重试，"already exists" 即接管；恢复窗口（`openTimeoutMs`）从第一次没得到回答时才开始算，重试的 RPC 超时以窗口剩余时间为限。
  - 句柄 `remote-session-exec.ts:RemoteSessionExecHandle` 复用 `terminal/remote-session.ts` 的续读（`onBytes` 原样交出字节）；断线只脱离，上线后从已读位置续读；缺口或会话丢失时 `outputIncomplete()` 为真，并在输出里写一行提示。
  - 停止与释放都经共享的持久清理记录（`executor-session-cleanup.ts`，与远程终端共用 `executor_session_cleanups`；发送前看的是服务该会话的那条连接是否在线（`sessionEndpointOf`），一条送不出去不挡同批其他的；重试与对账只要设备自己或它的前任有一条连着就进行（`servingConnectionIds`），所以升级中只有前任连着时也能停掉它持有的会话；远程设备的前任连上或断开（`device:session_routes`）、本地前任上线时也重新对账）：`kill()` 先写记录再停止读取，不等设备确认，但 `session.kill` 要等 open 有了结果才发；自然结束时由 `monitorBackgroundBash` 在任务终态写入成功后调用 `afterTerminalCommitted()` 才释放。
  - 超时以执行器为准：句柄有 `timedOut()` 时，`monitorBackgroundBash` 自己的计时延后 `EXECUTOR_DEADLINE_GRACE_MS`（30 秒）兜底，执行器报 `timedOut` 就按超时结束并保留输出；重启后接管已过期限的任务也先等执行器的结论，按时完成的仍算完成。
  - NarraFork 关机（包括不保留进程的 SIGTERM）只脱离：`registerShutdownDetach` 登记的任务在 `stopBashCollectors` 里调 `detachForShutdown()`、`BackgroundBashLifecycle.preserveTask`，不停止命令也不写终态，行保持 running，下次启动重新附着；显式 Stop 仍会停止。
  - 重启时 `recoverStaleTaskPages` 对带 `executor_session_json` 的 running bash 行（task 和 service 都算）重新附着（`recoverExecutorSessionTask`），从序号 0 重放执行器仍保留的输出，剩余超时按 `startedAt + timeoutMs` 计算；设备不在线也接管并等待；执行器已没有该会话时任务以失败结束并说明原因。
- 执行器二进制分发是来源绑定的：`server/lib/executor-binaries.ts` 取清单并校验，`helper-binaries.ts` / `helper-distribution-runtime.ts` 负责下载缓存（同一套也分发 ripgrep 等 CLI 辅助程序），`shared/helper-distribution.ts` 定义目录与组件版本，`shared/executor-manifest.ts` 校验清单；Windows 二进制用 `shared/windows-pe.ts` 校验 PE 架构。
- 路径守卫规则：`remote_devices` 里存的是期望规则，真正的执行在执行器本机配置里，目的是服务端被攻破也不能扩大执行器权限（schema 注释；`PUT /:id/path-rules` 只是下发期望值）。
- 安装：`POST /api/devices/:id/install-script` 生成一次性短期 ticket 的安装命令（平台为 `linux/darwin/windows` × `amd64/arm64`，`shared/executor.ts:EXECUTOR_PLATFORMS`；ticket 机制见「改它时」）；公开路由 `/api/executor/{install,download,enroll}/:platform` 凭 ticket 工作；`enroll` 兑换 ticket 时轮换设备密钥（旧密钥立即失效），并先检查传输是否安全再消耗 ticket。检查的是生成命令时写进 ticket 的地址（`executor-bootstrap-ticket.ts` 的 `enrollmentOrigin`），用兑换那一刻的设置判断，不看请求到达时的协议、`Host` 或 `X-Forwarded-*`：反代没传头、不在受信任列表里都不影响 https 命令；没有 `enrollmentOrigin` 的 ticket（手动输入密钥的脚本）换不到密钥。传输检查三种结果（`executor-enrollment-policy.ts:evaluateEnrollmentTransport`）：https 或回环地址，放行；私网 http，仅当 `settings.devices.allowPlaintextEnrollmentOnPrivateNetwork` 为真才放行（默认 false）；公网 http，永远拒绝。`download` 在请求的 `Accept-Encoding` 接受 gzip 时发 gzip 压缩版（约 9 MB 压到 3.6 MB；`executor-binary-gzip.ts:ensureExecutorGzip` 第一次用时在 helper 缓存里二进制旁边用 zlib 流生成 `<文件>.<摘要前 16 位>.gz`，压缩在线程池里做，写完再改名；生成失败就发原文件），回 `Content-Encoding: gzip` 和 `Vary: Accept-Encoding`，`X-Executor-SHA256` 仍是解压后的摘要。安装脚本里 curl 带 zlib（`curl -V` 里有 libz）时加 `--compressed`（Unix 两条 curl 路径；Windows 只有自定义 CA 那条用 curl.exe 的路径，默认的 `Invoke-WebRequest` 和 wget 照旧不压缩），解压后照常校验摘要；`enroll` 不压缩。换密钥失败时脚本显示响应里 `error` 的文字（只留可打印 ASCII，最多 500 字符，不打印响应原文，因为里面可能有密钥）；没有 `error` 就提示是前面的反代或防火墙答的。BusyBox wget 拿不到错误正文，只能提示去看服务端日志。https 命令的 curl 换密钥时不跟随到 http 的跳转。
- 一键升级（设置页「升级」，`POST /api/devices/:id/upgrade`，管理员或注册者；`device-upgrade-service.ts`）：服务端沿用设备现有的连接把程序发过去，反连、直连都行，设备不需要地址或凭据。流程：`executor.upgradeBegin`（版本、SHA-256、大小；设备答 `ready` 或 `blocker`）→ 取发布的二进制、压成 gzip（`ensureExecutorGzip`）→ 按 512 KiB 一块依次 `executor.upgradeChunk`（带 offset，不是接着的就报错）→ `executor.upgradeCommit`（设备解压、核对大小和摘要、切换，回复先于切换）→ 等设备以新版本连回来（最多 90 秒）。回复可能随连接一起断掉，所以"已发出但没答复"不算失败，只看连回来的版本。进度只在内存里，列表接口 `GET /api/devices` 每台设备带 `upgrade`，页面在进行中时每秒取一次；重复点击并入进行中的那次。只升不降（`shared/executor.ts:isExecutorUpgradeAvailable`）。设备没有特性 `executor.upgrade.v1`（太旧）或答了 `blocker` 时，页面打开安装命令弹窗并说明原因。
  - 特性由所有设备执行器声明，本机执行器（Unix socket 或 `--listen-file`）不声明；能不能换由 `upgrade.go:newUpgradeReceiver` 判断：`shell_disabled`（禁用了 shell 就不许换程序，否则服务端等于又能执行任意命令）、`not_supervised`（Windows 上没有 `supervise`）、`no_handover`（会话不能交接，或密钥来自 stdin）、`not_writable`。
  - Linux/macOS（`stored_upgrade.go`）：程序存进登记目录的 `program/`，不覆盖已安装的文件——系统级安装的服务账户写不了 `/usr/local/bin`（`ProtectSystem=full`）。先跑 `--handoff-version` 核对能接管，再写 `program/upgrade.json`（程序名、摘要、它升级的那份已安装程序的摘要），然后按 `executor.reexec` 的流程原地 exec。服务重启时起来的是已安装的程序，它在读完配置后先 exec 存着的那份（`runStoredUpgrade`）；exec 时经环境变量 `NARRAFORK_EXECUTOR_INSTALLED` 告诉新程序已安装的路径，新程序读完就删掉，不传给会话。已安装的文件换过（不管新旧）摘要就对不上，存着的那份作废：手动安装的总是优先，SIGUSR2 也按这个规则选程序（`storedUpgrades.current`）。
  - 启动失败自动退回：新程序跑满 1 分钟（`settleAfter`）才算能用，在那之前停了 3 次（`maxUnsettledStarts`）就换回它顶替的那份。Linux/macOS 由已安装的程序判断（`giveUpFailing`）：`upgrade.json` 的 `unsettledStarts` 记次数，`previous` 是上一份能用的（没有就回到已安装的程序），新程序跑满时间后自己清零（`settle`）。Windows 由 supervisor 判断（`supervisor.goBack`）：`upgrade-request` 的内容是被改名让开的旧程序路径，记进 `supervisor.json` 的 `previous`/`failedStarts`；安装脚本写的请求是空的，不退回；supervisor 自己不随升级换代，要重启服务后才是带这项能力的版本。能运行但连不上服务端的不算失败，不会退回。
  - Windows 与任何由 `supervise` 运行的执行器（`supervised_upgrade.go`）：和安装脚本同一套做法，运行中的程序改名为 `<名>.<时间>.old.exe`，新程序放到原路径，写 `upgrade-request`，所以旧版 supervisor 也认。前任还在排空时回 `queued: true`，页面显示排队，设备以新版本连上后算成功。失败就把原程序放回去。
- 用安装命令升级远端执行器：重跑安装命令。Linux 上脚本装好新程序后，若服务在运行、单元文件（自带 supervisor 则是控制脚本）没变、且没有在进程启动之后改过的 drop-in 或 drop-in 目录（`launch_settings_changed` 比较 `DropInPaths` 的 mtime 与 `ExecMainStartTimestamp`，读不到启动时间也算改过；exec 保留原进程的环境与资源限制，这些只有重启才生效），就调 `upgrade_in_place`：给执行器主进程发 `SIGUSR2`，执行器 exec 自己程序路径上现在的文件、交接会话（`cmd/narrafork-executor/upgrade_signal_unix.go`，与 `executor.reexec` 同一个 `newReexec`；路径在启动时用 `os.Executable()` 记下），重新读取配置和密钥；脚本最多等 15 秒看 `/proc/<pid>/exe` 变成新文件（`runs_installed_program`）（安装前它已指向该文件则不发信号），没换成就 `systemctl restart` / `narrafork-executor-ctl restart`。不能交接时执行器只记日志不退出；0.9.9 之前的执行器会被 SIGUSR2 结束，随后照旧重启。macOS（launchd）同样：plist 没变且 `launchctl list com.narrafork.executor` 报出 PID 时发信号，因为没有 /proc，`runs_installed_program` 改比较 lsof 列出的进程 txt 文件 inode 与已安装文件的 inode（`stat -f %i`），没换成就卸载再加载。Windows（`executor-install-script.ts:buildWindowsScript`）：反连安装的服务（system）或计划任务（user）跑 `narrafork-executor supervise --program <程序> --config … --token-file …`（下一条），前提是下载并校验过的新程序回答 `--supervise-version`（`Test-NfSupervise`；旧程序因未知参数失败，就照旧直接跑执行器）；直连安装不用 supervise（它不监听）。重跑安装时，若服务/计划任务正在运行、命令行与这次要注册的完全相同、配置目录里已有 `supervisor.json`、且现有配置的 `serverUrl`/`deviceRef` 与这次要写的相同并且没有 `listenAddr`/`stateDir`（`Test-NfSameRegistration`：执行器的状态目录由这几项决定，运行中的 supervisor 只认启动时那个，换了就要重启；读不了现有配置也算不同），就不停它：把运行中的程序改名让开（`<名>.<时间>.old.exe`，正在运行的映像可以改名），新程序放到原路径，写好（可能已轮换的）密钥和配置后在配置目录写 `upgrade-request`，最多等 60 秒看 `supervisor.json`：请求已被取走且当前槽进程的 `programSha256` 等于新程序的摘要，或报 `pendingUpgrade`（前一次升级的前任还在排空，这次排在它后面），算成功，不重新注册；没等到就删掉请求、停掉服务/计划任务，照旧重新注册并启动（会结束会话）。改名或复制失败就放回原程序、走同样的重启。其余情况（首次安装、从直接跑执行器迁移、命令行或注册目标变了、没在运行）都是停掉、替换、重新注册并启动；每次安装开头删掉不再运行的 `.old.exe`。
- `narrafork-executor supervise --program <绝对路径> <执行器参数…>`（`cmd/narrafork-executor/supervise.go`，SCM 启动时同样作为服务运行；`narrafork-executor --supervise-version` 打印它面向安装脚本的协议版本 `superviseVersion`，安装脚本据此判断程序有没有 supervise）：在两个槽位里运行 `--program` 指向的程序，加 `--slot 0|1`，其余参数原样传给执行器（`--config` 必填，`--listen` 不支持：两个执行器不能监听同一地址，只用反连；密钥必须用 `--token-file` 给，stdin 只能读一次而每个执行器要自己读）。槽位各有自己的会话记录目录（登记目录下 `sessions` 与 `sessions-1`；不受 supervise 管的执行器用 `sessions`，所以改成受管不丢记录，`slots.go`），配置目录里有 `supervisor.json`（各槽进程的 pid、创建时间、程序 SHA-256、是否排空、当前接新工作的槽、`pendingUpgrade`、`lastError`）、`supervisor.lock`（每个安装只一个 supervisor；登记目录里另有一把同名锁，同一设备、同一状态目录的另一个配置目录起的 supervisor 也被拒绝，不会接管并在停止时杀掉别人的执行器；配置目录就是登记目录时只锁一次（`sameDir`），同一文件锁两次会失败）、`supervisor.log` 和各槽的 `executor-<n>.log`。当前槽的执行器退出就重启（10 分钟内最多 5 次）。升级：安装方在配置目录写 `upgrade-request`，supervisor 往当前槽的排空标记（登记目录下 `drain-<n>`）写 `requested`；受管执行器每秒看一次标记，看到就排空（同 `executor.drain`：不接新会话，持有的照常服务，全部释放后退出），并用 `Client.Drain` 断开重连，之后每次 hello 带 `draining: true`，再把标记改成 `draining` 加上它持有的会话 ID（每行一个，包括没写成记录的会话）确认，之后排空期间每秒按仍持有的会话改写这份列表（释放或过期的会话不再算它持有的）；supervisor 等到确认（或 15 秒）才在另一槽启动新程序，所以旧执行器下一次连接已经声明排空，不会挤掉新执行器的连接。标记先写、升级请求后删，标记就是交接进行中的持久记录：supervisor 中途重启时当前槽有标记就接着交接（`load`），不会让已不接新会话的执行器继续当当前的。新执行器对另一槽标记里列出的或记录里有的会话 ID（`peerHolds`） 回 "session held by the previous executor"（`handlers/session.go:ErrHeldByPredecessor`，open 也拒绝，以免同一会话跑两份；排空中的执行器自己不这样回），区别于表示丢失的 "session not found"。排空的执行器提前停了（崩溃、重启机器）而它的槽里还有会话记录时，supervisor 用当前程序在那个槽重新起一个，标记已在，所以一启动就排空、服务记录里的会话直到释放（最多 3 次，`maxRevivals`）；槽里没有记录了就删掉标记。前任还在排空时再收到升级请求就记 `pendingUpgrade`、等它退出再做（同时最多两代）。supervisor 重启后按 `supervisor.json` 的 pid 和创建时间接着跟踪还在跑的执行器；受管执行器拿到槽位的记录锁后还把自己的 pid 和创建时间写进登记目录的 `worker-<n>.json`，supervisor 起了新执行器、没来得及记下就停了时，重启后靠它认出这个执行器（当前槽有标记而另一槽已有在跑、未排空的执行器，说明交接已完成，直接把那一槽当当前的），不会往被锁住的槽里再起一个；起进程后立即写状态，缩小这个窗口。停止 supervisor（服务）会停掉它的执行器。反连每次握手前重读密钥文件（`config.ReloadToken`），所以排空中的执行器在重装轮换密钥后照样能重连。
- 文件传输：控制面走 `transfer.*` RPC，数据面走二进制块帧，按偏移流式读写、写 `.part` 文件、可暂停/恢复/取消；任务持久化在 `device_transfer_tasks`，服务重启时进行中的任务被标记为暂停（`TRANSFER_RESTART_PAUSE_NOTICE`）。单文件按 chunk 续传（`.nfpart` + `.nfmeta`）；目录任务另把已完成文件追加到 `~/.narrafork/device-transfer-checkpoints/<taskId>.ndjson`，恢复时跳过它们（下载核对本地文件 size+mtime，上传核对本地源 size+mtime 并对远端做一次 `transfer.stat`），任务完成或取消时删除。下载发送端按接收端 `transfer.ack` 控制未确认窗口（`downloadAckWindow`，32 块），接收端写盘后才 ack。上传只在任务（可恢复）或远端已有 `.nfmeta`（先 `transfer.stat` 探测）时预读整文件 sha256 作 `contentIdentity`；其余一次性上传边发边按块顺序算 sha256、在 `transfer.complete` 提交，源文件只读一遍（`OrderedChunkHasher`）。目录任务同时最多 4 个文件在飞（`DIRECTORY_FILE_CONCURRENCY`），首个文件失败会中止同批其余传输；目录进度由 `createDirectoryProgress` 把已完成文件和飞行中文件相加。路由 `/:id/transfer-tasks*`。

## 从哪读起
- `server/services/device-connection-service.ts`：连接、握手、`sendRpc`。发送前就拒绝的调用（离线、连接代数不符、缺特性、并发上限、写帧失败）在错误上做标记（`lib/device-rpc-not-sent.ts:markRpcNotSent`），调用方用 `wasRpcNotSent` 把它们和飞行中被断开打断的调用分开（两者都可能是 `DeviceOfflineError`）：前者设备不可能做过，后者可能做过。
- `server/services/executor-backend.ts`（`ExecutorBackend`，原 `device-remote-backend.ts` 的 `RemoteBackend`）：把工具调用翻译成 RPC，对任何执行器端点都一样；`device-connection-service.ts:executorBackendFor(端点 ID)` 按连接的 hello 造它，设备的经 `setExecutorBackendResolver` 接入 `lib/agent/execution/registry.ts`（本地执行器端点返回 null）。
- `ExecutorBackend.readLines` 分开协商 `fs.read.lines.v1` 和 `fs.read.encoding.v1`：只支持前者时，开启旧编码探测也能读取大文件后段的单字节换行文本。服务端探测、宽字符文件和更旧设备的限制见[执行后端](../agent/execution.md)。
- `executor/internal/rpc`、`internal/handlers`：Go 侧分发与各方法实现；`executor/README.md` 是安装说明（线索，未逐条核实）。
- `server/routes/devices.ts`：管理 API。
- `server/lib/agent/tools/transfer-file.ts`：`TransferFile` 工具（可后台运行，重启后可恢复）；`transfer-progress.ts` 是进度与完成摘要的纯格式化。
- 前端：`frontend/routes/settings/devices.tsx`；`ExecutorInstallModal.tsx` + `executor-install-command.ts` 生成安装命令（默认基址取浏览器当前 origin，可改，`lib/device-install-url.ts`）；`DevicePathRulesEditor.tsx` 编辑路径规则（`shared/executor-path-rules.ts`：有序 allow/deny 目录前缀，最后一条匹配者生效）；`lib/device-config.ts`、`lib/api/devices.ts`。
- `server/lib/device-url.ts:isSecureDirectDeviceUrl`：direct 模式的 `directUrl` 只接受 `wss:`，或回环 IP 字面量（127.x / ::1）的 `ws:`（`device-service.ts` 创建时检查）；`executor-install-ca.ts` 处理安装脚本带的 CA 证书（只读公钥证书路径）。

## 改它时
- 改远端后台 Bash 的会话路径：`executor-backend.ts:startBackgroundSession`、`remote-session-exec.ts`、`bash.ts:monitorBackgroundBash` 的 `afterTerminalCommitted` 调用点、`background-task-service.ts:recoverExecutorSessionTask` 要一起看；测试 `services/__tests__/background-bash-executor-session.test.ts`、`terminal/remote-session.test.ts`、Go 侧 `session_exec_unix_test.go`。不变量：会话先绑定到任务行再打开；释放只发生在终态写入之后；停止意图先落库。
- 改某个方法的参数或结果：只改 `shared/executor-protocol/` 里对应的模块（如 `session.ts`、`fs.ts`），跑 `bun run executor:protocol` 重新生成 Go，再改两侧用到新字段的代码；不要手改 `*_gen.go`。新加的字段默认可选（旧执行器/旧 NarraFork 不会发），新类型要登记进 `index.ts` 的模块列表，否则生成器报"registered but not in any module"。测试 `tests/scripts/generate-executor-protocol.test.ts`、`tests/scripts/executor-protocol-coverage.test.ts`、Go 侧 `internal/protocol/protocol_test.go`。
- 加一个 RPC 方法：在 `shared/executor-protocol/` 对应模块的方法表里登记并重新生成，再改 Go 侧 `executor/internal/rpc`（用生成的 `protocol.Method…`）、`internal/handlers`；新能力要有 `features` 字符串并在服务端用 `deviceHasFeature` 门控，旧执行器才会得到 `DEVICE_EXECUTOR_UPGRADE_REQUIRED` 而不是直接失败（远程终端的 `pty.ready-stream.v1` 是例子，见 `terminal-service.ts`）。
- 改握手或 HMAC 转写格式：`device-auth.ts` 与 Go 侧必须同时改，并升 `DEVICE_PROTOCOL_VERSION`；`server/services/__tests__/device-connection-auth.test.ts`、`device-rpc-lifecycle.test.ts` 会拦。
- 改一键升级：协议在 `shared/executor-protocol/executor.ts`；测试 `device-upgrade-service.test.ts`、Go 侧 `upgrade_test.go`、`upgrade_integration_test.go`（真编译出几个版本，走一遍连接、重启、手动安装）。不能破：禁用 shell 时不收、也不启动存着的程序；手动安装的程序优先；先核对摘要和能否接管，再动磁盘上在用的东西。
- 改授权规则：`isDeviceAuthorized` / `canManageDevice`，对应测试 `device-authorization.test.ts`、`device-session-visibility.test.ts`、`routes/__tests__/device-non-admin-authorization.test.ts`。
- 改安装流程：`executor-bootstrap.ts`、`executor-bootstrap-ticket.ts`（ticket 有效 10 分钟、同时最多 200 张、`script`/`binary`/`token` 三种动作分别计次，`token` 只能兑换一次）、`executor-enrollment-policy.ts`；测试 `routes/__tests__/executor-bootstrap.test.ts`、`executor-enroll.test.ts`、`device-install-script-url.test.ts`、`server/lib/__tests__/executor-bootstrap-ticket.test.ts`、`executor-enrollment-policy.test.ts`、`executor-install-script.test.ts`、`executor-install-enroll-reply.test.ts`（真跑 sh 和 PowerShell 的换密钥那一段）、`tests/executor-bootstrap-e2e.test.ts`。
- 改文件传输：`transfer.*` RPC、`device-transfer-service.ts`、`device-transfer-task-store.ts`、`TransferFile` 工具要一起看；下载的 `transfer.ack` 是发送端流控窗口（执行器最多让 `downloadAckWindow` 个块未确认，接收端写盘后才 ack），别把它当纯进度通知删掉；测试 `device-transfer-paths.test.ts`、`device-transfer-tasks.test.ts`、`tools/__tests__/transfer-progress.test.ts`、`tests/server/services/device-transfer-*.test.ts`、Go 侧 `transfer_ack_test.go`。
- 不能破：令牌明文只在创建/轮换时返回一次（库里只有 SHA-256）；路径守卫的真正执行在执行器本机，服务端只下发期望值；安装时 `enroll` 先检查传输安全再消耗 ticket。Go 侧另有 `.github/workflows/executor.yml` 跑执行器测试。

## 相关
- [远程访问](remote-access.md)：浏览器远程访问本服务，与本节点（服务端访问设备）方向相反。
