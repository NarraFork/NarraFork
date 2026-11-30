---
id: remote.local-executor
title: 本地执行器
summary: 本机的 Go 执行器：怎么拉起、复用和重启，经 Unix socket 连接，作为执行端点供会话代码使用。
anchors:
  - server/lib/local-executor/supervisor.ts
  - server/lib/local-executor/endpoint.ts
  - server/lib/local-executor/__tests__/supervisor.test.ts
  - server/lib/local-executor/__tests__/supervisor.integration.ts
  - server/services/__tests__/device-connection-local.test.ts
  - remote-executor/internal/session/store_lock_unix.go
  - remote-executor/internal/session/store_lock_windows.go
keywords:
  - 本地执行器
  - local executor
  - local-executor
  - LOCAL_EXECUTOR_ENDPOINT_ID
  - 执行端点
  - executor.sock
  - ws+unix
  - ErrStoreInUse
status: draft
verified_at: f25f06621e8425c5828c8a0657d941686cb742ee
---
# 本地执行器

通用执行器第二期（`docs/GENERAL_EXECUTOR-DESIGN.md` §9）：NarraFork 在本机跑一个执行器进程，让本地终端和后台命令也用第一期的持久会话，取代 dtach。这里讲它怎么启停与连接；程序本身从哪来见[构建与打包](../engineering/build.md)。目前还没有调用方（本地终端、后台 Bash 在后续分片接入），启动时只重连以前拉起过的执行器。

## 关键规则
- 它是一个执行端点，不是设备：连接表（`device-connection-service.ts`）以端点 ID 为键，设备用行 ID，本地执行器用保留 ID `local-executor`（`endpoint.ts:LOCAL_EXECUTOR_ENDPOINT_ID`，设备 ID 是 21 位 nanoid，不会撞）。`sendRpc`、`isDeviceOnline`、`device:status` 事件对它照常可用，第一期的会话代码（`terminal/remote-session.ts`、`executor-session-cleanup.ts`）不用改；但不写 `remote_devices`、不进设备列表，`setRemoteBackendResolver` 对它返回 null，所以 agent 工具不能指定它（`resolveBackend` 抛 `ExecutionTargetError`）。
- 连接复用 direct 模式的拨号与 nonce/HMAC 握手（`startLocalExecutorDial`，地址 `ws+unix://<socket>:/ws/device`）：凭据来自 supervisor（`LocalExecutorCredential`：deviceRef `local` 与令牌的 SHA-256），不查设备行、不过 OAuth 策略；`reconcileDirectDials` 不停它的拨号，`startDirectDial` 拒绝这个 ID。
- 目录 `<NARRAFORK_HOME>/executor/`（0700，必须属于本用户，`ensurePrivateDir`）：`executor.sock`、`token`（`nfl_` 开头、0600，建一次后保留，格式不对就换，`ensureLocalExecutorToken`）、`state/`（执行器的会话记录）、`executor.log`（启动新进程时超过 8 MiB 就清空）、`process.json`（本侧拉起的 pid 与程序摘要）。socket 路径超过 103 字节（sun_path）或在 Windows 上直接报不可用。
- `LocalExecutorSupervisor.ensure()`：先拨号等 1.5 秒，以前的 NarraFork 拉起的执行器还活着就复用；连不上时**只有** socket 探测结果是不存在或被拒（ENOENT / ECONNREFUSED）才拉起新的，有东西应答却认证不过、或探测报别的错，都报不可用，不再拉第二个（`probeLocalExecutorSocket`）。并发调用共用一次尝试。
- 拉起：`--listen unix:<sock> --token-file <token> --device local --state-dir <state> --cwd <home>`，`detached`（setsid）、输出进日志、`unref`，比 NarraFork 活得久；等 socket 应答再拨号，上线后子进程仍在才写 `process.json`（找到 socket 被占而退出的那个不记）。NarraFork 从不停止它。
- 掉线 3 秒仍未回来就重新 `ensure()`；10 分钟内最多拉起 3 次，超过报不可用并指向日志。`stop()` 只停止本侧的重连和看护，执行器照跑。
- 启动时 `main.ts` 调 `resumeLocalExecutorIfStarted()`：有 `process.json` 才 `ensure()`，从没拉起过就什么也不做。
- 执行器侧：会话状态目录由 `session.NewDiskStore` 加排他锁（`.lock`，Unix `flock`、Windows `LockFileEx`），进程退出或 `Close` 才释放；第二个进程拿不到锁得到 `ErrStoreInUse`，在监听之前就退出（`main.go:useSessionStore`），既不会读进第一个进程的记录、把它还在运行的会话标成 `lost`，也不会趁第一个还在恢复记录时抢走监听、变成一个没有记录的服务端；磁盘不可用等其他失败仍只记警告、会话留在内存。

## 从哪读起
- `server/lib/local-executor/supervisor.ts`：目录、令牌、探测、拉起、看护。
- `server/services/device-connection-service.ts`：`startLocalExecutorDial`、`registerLocalConnection`、`publishConnection`。
- `remote-executor/internal/session/store.go`：`NewDiskStore` 的锁。

## 改它时
- 单元测试 `supervisor.test.ts`（注入假进程、假 socket）和 `device-connection-local.test.ts`（Unix socket 上的假执行器走真握手）在常规测试里跑；`supervisor.integration.ts` 用源码构建的真执行器跑拉起、会话、重启后复用、被杀后重拉，需要 Go，所以不叫 `*.test.ts`，由 remote-executor 工作流显式运行（`bun test ./server/lib/local-executor/__tests__/supervisor.integration.ts`）。
- 测试里在同一进程重开同一个状态目录模拟重启，要先 `exitProcess`（关掉前一个 store 的锁），见 `store_test.go`。

## 相关
- [设备与远程执行](devices.md)
- [构建与打包](../engineering/build.md)
