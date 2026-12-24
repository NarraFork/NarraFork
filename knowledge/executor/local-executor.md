---
id: remote.local-executor
title: 本地执行器
summary: 本机的 Go 执行器：怎么拉起、复用和重启，经 Unix socket（Windows 上是本机回环 TCP + listen.json）连接，作为执行端点供会话代码使用。
anchors:
  - server/lib/local-executor/supervisor.ts
  - server/lib/local-executor/systemd-scope.ts
  - server/lib/local-executor/__tests__/systemd-scope.test.ts
  - server/lib/local-executor/endpoint.ts
  - server/lib/local-executor/availability.ts
  - server/lib/local-executor/routes.ts
  - server/lib/local-executor/__tests__/routes.test.ts
  - shared/executor-routes.ts
  - frontend/components/settings/ExecutorRoutesSection.tsx
  - frontend/components/settings/ExecutorRoutesSection.test.tsx
  - server/lib/agent/execution/__tests__/backend-consistency.executor.integration.ts
  - server/services/__tests__/background-bash-local-executor.integration.ts
  - server/lib/local-executor/__tests__/supervisor.test.ts
  - server/lib/local-executor/__tests__/supervisor.integration.ts
  - server/services/__tests__/device-connection-local.test.ts
  - executor/internal/session/store_lock_unix.go
  - executor/internal/session/store_lock_windows.go
  - executor/internal/session/handoff.go
  - executor/internal/session/handoff_exec_unix.go
  - executor/internal/session/handoff_exec_other.go
  - executor/internal/handlers/fdreader_unix.go
  - executor/internal/handlers/readable_*.go
  - executor/internal/handlers/childwait_*.go
  - executor/internal/handlers/reexec.go
  - executor/internal/handlers/reexec_test.go
  - executor/internal/handlers/proxy_env_test.go
  - executor/internal/handlers/handoff_*_test.go
  - executor/internal/handlers/handoff_unix_test.go
  - executor/cmd/narrafork-executor/reexec.go
  - executor/cmd/narrafork-executor/detach*.go
  - executor/internal/handlers/proc_windows.go
  - executor/internal/handlers/proc_windows_test.go
  - executor/internal/transport/listen.go
  - executor/cmd/narrafork-executor/reexec_test.go
  - shared/executor-protocol/executor.ts
keywords:
  - 本地执行器
  - local executor
  - local-executor
  - LOCAL_EXECUTOR_ENDPOINT_ID
  - 执行端点
  - executor.sock
  - listen.json
  - listen-file
  - detach
  - CREATE_BREAKAWAY_FROM_JOB
  - ws+unix
  - ErrStoreInUse
  - executor.reexec
  - executor.drain
  - executor.drain.v1
  - local-executor-predecessor
  - LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID
  - 并行接替
  - listen-1.json
  - state-1
  - device:session_routes
  - refreshPredecessor
  - executor.reexec.v1
  - 原地升级
  - handoff
  - NARRAFORK_EXECUTOR_HANDOFF
status: draft
verified_at: 6dea7166d698d4e79989ffd3419d537eb724ddd5
---
# 本地执行器

通用执行器第二期（`docs/GENERAL_EXECUTOR-DESIGN.md` §9）：NarraFork 在本机跑一个执行器进程，让本地终端和后台命令也用第一期的持久会话，取代了 dtach（新终端不再用 dtach，见[终端运行时](../platform/terminal.md)）。这里讲它怎么启停与连接；程序本身从哪来见[构建与打包](../engineering/build.md)。本地终端（见[终端运行时](../platform/terminal.md)）和本地后台 Bash（见[执行后端](../agent/execution.md)）都走它；启动时只重连以前拉起过的执行器，第一次需要时才拉起。

## 关键规则
- 它是一个执行端点，不是设备：连接表（`device-connection-service.ts`）以端点 ID 为键，设备用行 ID，本地执行器用保留 ID `local-executor`（`endpoint.ts:LOCAL_EXECUTOR_ENDPOINT_ID`，设备 ID 是 21 位 nanoid，不会撞）。`sendRpc`、`isDeviceOnline`、`device:status` 事件对它照常可用，第一期的会话代码（`terminal/remote-session.ts`、`executor-session-cleanup.ts`）不用改；但不写 `remote_devices`、不进设备列表，`setExecutorBackendResolver` 对它返回 null，所以 agent 工具不能指定它（`resolveBackend` 抛 `ExecutionTargetError`）。
- 连接复用 direct 模式的拨号与 nonce/HMAC 握手（`startLocalExecutorDial`，地址 `ws+unix://<socket>:/ws/device`；Windows 上是 `ws://<listen.json 里的地址>/ws/device`）：凭据来自 supervisor（`LocalExecutorCredential`：deviceRef `local` 与令牌的 SHA-256），不查设备行、不过 OAuth 策略；`reconcileDirectDials` 不停它的拨号，`startDirectDial` 拒绝这个 ID。
- 目录 `<NARRAFORK_HOME>/executor/`（0700，必须属于本用户，`ensurePrivateDir`）：`executor.sock`、`token`（`nfl_` 开头、0600，建一次后保留，格式不对就换，`ensureLocalExecutorToken`）、`state/`（执行器的会话记录）、`executor.log`（启动新进程时超过 8 MiB 就清空）、`process.json`（本侧拉起的 pid 与程序摘要）。socket 路径超过 103 字节（sun_path）直接报不可用（Windows 不用 socket，不查）。Windows 上目录权限靠用户目录本身的 ACL（0700/0600 只影响只读位），令牌照样只在本用户目录里。
- `LocalExecutorSupervisor.ensure()`：先拨号等 1.5 秒，以前的 NarraFork 拉起的执行器还活着就复用；连不上时**只有** socket 探测结果是不存在或被拒（ENOENT / ECONNREFUSED）才拉起新的，有东西应答却认证不过、或探测报别的错，都报不可用，不再拉第二个（`probeLocalExecutorSocket`）。并发调用共用一次尝试。
- 拉起：`--listen unix:<sock> --token-file <token> --device local --state-dir <state> --cwd <home>`，`detached`（setsid）、输出进日志、`unref`，比 NarraFork 活得久。setsid 离不开 cgroup，而停止或重启 systemd 服务会杀掉整个 cgroup，所以拉起前看 `/proc/self/cgroup`（`systemd-scope.ts:systemdUnitOf`；有 `name=systemd` 行取它，否则取 `0::`；路径上最内层的单元是 `.service` 才算，所以委派服务自己的子组（`DelegateSubgroup=`，`…/narrafork.service/app`）仍算这个服务；登录会话、终端窗口的 `.scope` 和 `user@<uid>.service` 本身不算）：在用户单元里（路径经过 `user@<uid>.service`），先读 `systemd-run --version`，再用同一组参数跑一次 `systemd-run --user --scope --quiet --collect … -- true` 试探（各 5 秒）；254 起 systemd-run 能展开命令里的 `${VAR}`，所以这些版本加 `--expand-environment=no`，执行器路径和参数原样传（数据目录里可能有 `$`），更早的版本不认这个参数、也不展开，不加，能用就把执行器命令接在 `systemd-run --user --scope … --` 后面启动（`launchPrefix`），它进同一用户管理器下自己的临时 scope，systemd-run exec 成执行器，pid 不变；试探失败或没有 systemd-run 就照旧启动并警告一次。在系统单元里移不出去（用户管理器可能不在，移出系统 cgroup 需要特权），照旧启动，日志提示一次改 `KillMode=process` 或改用用户单元。非 Linux、不在服务里都不处理；结论每个进程只算一次。等 socket 应答再拨号，上线后子进程仍在才写 `process.json`（找到 socket 被占而退出的那个不记）。NarraFork 从不停止它。
- Windows（`platform === "win32"`）：没有 Unix socket 可用，执行器用 `--listen 127.0.0.1:0 --listen-file <dir>/listen.json` 监听一个自己挑的回环端口，监听后把 `{address, pid}` 原子写进 `listen.json`（`transport/listen.go:writeListenFile`，正常退出时若文件还是自己写的就删掉）；只有加到状态目录锁之后才监听，所以拿不到锁就退出的第二个执行器不会改写它。NarraFork 侧 `resolveUrl` 读它得到拨号地址（`readListenRecord` 只认 `127.0.0.1`/`[::1]` 加端口、正整数 pid，别的都当没有）；探测（`probeLocalExecutorListenFile`）在没有记录、记录里的进程已不在（端口可能已被别人占了）、连接被拒时都算"不存在"，可以拉起。复用时先按记录拨号，没有记录就直接探测、拉起；拉起后等探测应答，再重新读地址拨号，一直读不到就报不可用（不拨旧地址）。别的本机用户能连上这个端口，但过不了 HMAC 握手。
- Windows 上的拉起经执行器自己的 `detach` 子命令（`cmd/narrafork-executor/detach*.go`）：`<executor> detach --log <log> -- <参数>` 用 `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB` 启动自身（无控制台、自己的进程组、离开 NarraFork 所在的 Job，NarraFork 所在 Job 带 kill-on-close 时也不跟着被杀），输出追加进日志、输入为 NUL，打印 `{"pid","breakaway"}` 后立即退出；所在 Job 不允许脱离（`ERROR_ACCESS_DENIED`）就不脱离地启动，`breakaway: false`，NarraFork 记一条警告（执行器会随那个 Job 结束）。执行器因此没有自己的控制台，它的处理器起的子进程（git、rg 等）和 `killProcessGroup` 清理进程树用的 `taskkill /T /F /PID` 都经 `internal/handlers/proc_windows.go:configureProcAttr` 带 `CREATE_NO_WINDOW` 启动；不带的话 Windows 给每个控制台子进程新建一个控制台，2026-12 在 CI 上量到 Windows x64 起一个 git 要约 480 毫秒，读一次 Git 状态 1.7 秒，带上后降到约 150 毫秒。supervisor 等 launcher 退出（15 秒超时）取 pid，`hasExited` 用 `process.kill(pid, 0)` 判断。原地升级（`executor.reexec`）Windows 不支持，改为并行接替（见下）；对方连 `executor.drain.v1` 也没有（之前版本的执行器）时 `upgradeIfStale` 报 unsupported，程序保持到执行器退出，在那之前新 NarraFork 要的特性它没有时，`localExecutorEndpointWithin` 返回 null，工作走原路径。
- 各平台一样启用（没有按平台的开关）：Windows 上本地终端开在执行器的 ConPTY 会话里、后台命令跑在它的 exec 会话里（Git Bash、PowerShell；只剩 cmd.exe 可用时仍直接启动），命令行与环境和直连路径相同（NarraFork 算好 argv 与完整环境，见[执行后端](../agent/execution.md)）。NarraFork 退出时按 Job 结束子进程（`windows-child-job.ts:terminateWindowsChildren`），脱离了 Job 的执行器不在其中；没能脱离时它随 NarraFork 的 Job 一起结束，下次再拉起。
- 掉线 3 秒仍未回来就重新 `ensure()`；10 分钟内最多拉起 3 次，超过报不可用并指向日志。`stop()` 只停止本侧的重连和看护，执行器照跑。
- 让位（`executor.drain`，特性 `executor.drain.v1`，所有平台上有持久会话的执行器都声明，`cmd/narrafork-executor/main.go`、`internal/session/manager.go:Drain`）：执行器从此拒绝新会话（`session.open` 对新 ID 返回 `ErrDraining`，已持有的 ID 照旧回 `ErrExists`），继续服务已持有的会话，回复持有的会话 ID；所有会话都被释放或退出后过了 `ExitedTTL`（排空期间每分钟清一次）就结束进程，不丢任何还能读到的输出。用于 Windows 上让新程序的执行器接手新工作（Windows 不能原地 exec，见并行接替）。
- 并行接替（Windows，`LocalExecutorSupervisor.succeed`）：程序过期、对方没有 `executor.reexec.v1` 而有 `executor.drain.v1` 时，先在另一个槽位拉起新程序（两个槽位：0 是 `listen.json`/`state/`/`executor.log`，1 是 `listen-1.json`/`state-1/`/`executor-1.log`，`localExecutorSlotPaths`；状态目录各自独立，两个执行器不会争同一把锁、也不会读对方的记录）。目标槽位里已有一个记录没写到的执行器（上次接替在记录前中断留下的，从没接过工作）就先结束它（`stopOrphanIn`）。新执行器监听后**先写 `process.json`**（新 pid、`slot`、`predecessor`：旧 pid、槽位、会话为空；`replaceProcessRecord`，写失败就结束新进程、旧的照用，不排空），再对旧执行器调 `executor.drain`。拒绝排空就结束新进程、恢复原记录（declined）；回复随连接丢了先按空名单处理。随后把持有的会话 ID 交给连接服务路由（`setLocalExecutorPredecessorSessions`，同时发 `device:session_routes`）、用保留 ID `local-executor-predecessor` 拨旧执行器，再断开本地端点、改拨新执行器。连接服务里，发给 `local-executor` 且 `params.sessionId` 在名单里的调用改发给前任（`routeLocalExecutorCall`），前任离线时就报离线，而不是落到新执行器上被当成未知会话（即丢失）；会话行里的端点仍是 `local-executor`，不用改。`remote-session` 按实际服务这个会话的连接判断在线（`sessionEndpointOf`），收到 `device:session_routes` 或那条连接上线时唤醒等待者；连接丢失而端点仍算在线时停 250ms 再重试，不空转。前任每次连上都再调一次 `executor.drain`（幂等）问它现在持有什么（`refreshPredecessor`），按回答更新路由和记录——补上丢失的回复、重启、或接替在排空前中断的情况。每次开始拨前任、以及它的连接断开后，每隔几秒看进程还在不在（连上就停；还没握手就死掉的前任不会发任何状态事件，所以拨号时就开始看）；不在了且它槽位的状态目录里已没有会话记录（`hasSessionRecords`：只数会话目录，存储根下的 `.lock` 文件正常退出后也会留着、不算；排空的执行器释放一个删一个，空了才退出）就清掉路由、断开拨号、从 `process.json` 去掉 `predecessor`，再检查一次升级；还有记录说明它提前停了（崩溃或被杀），就用当前程序在它的槽位重新拉起一个（最多 3 次，`MAX_PREDECESSOR_REVIVALS`），它读回记录（运行中的标成 lost、已退出的照常可读），连上后同样排空，回放完、释放后退出。`executor-session-cleanup` 在前任上线时也补投本地端点的停止意图。同时最多两代：前任还没退出时再次升级报 deferred。重启后的 NarraFork 按 `process.json` 的 `slot` 用对应槽位；有 `predecessor` 时先按记录路由，它还在跑就拨它并在 5 秒内问清持有的会话再拨当前执行器（`connectPredecessor`），已不在就按上面同样的规则重启或忘掉。
- 原地升级（NarraFork 侧，`LocalExecutorSupervisor.upgradeIfStale`）：复用一个已在运行的执行器后在后台检查——`process.json` 记着它跑的程序文件的 SHA-256（`programSha256`，拉起时写），和本 NarraFork 的程序不同、且对方声明 `executor.reexec.v1` 就调 `executor.reexec`；等它断开（5 秒内没断开就算没执行），等新程序监听后立即重连（不等拨号退避），回来了才把新摘要、`upgradedAt` 写回记录。被拒（例如有会话暂停不了）就原样继续跑；对方不支持（升级功能之前的执行器）就保持原程序直到它退出。只在"已接受 reexec 到重连"这段时间不把断线当成执行器退出（`execInProgress`），检查程序期间的真实断线照常处理，升级没回来也按退出恢复。`ensure()` 只在本 supervisor 自己拨的连接在线时直接返回。
- 拉起执行器时给它启动 NarraFork 时的代理环境变量（`supervisor.ts:executorEnv` → `envWithAmbientProxy`；本进程自己的副本已被清空），这样在执行器里跑的 Git push/fetch 和进程内一样走用户的代理。已在运行、由旧版本拉起的执行器（重启 NarraFork 会复用它，Unix 上的原地升级 `executor.reexec` 也沿用它原来的环境）由连接补上：本地执行器声明 `executor.proxy-env.v1`（监听 Unix socket 或带 `--listen-file` 时，`main.go`），NarraFork 每次连上它（`device:status` online）就发 `executor.proxyEnv { vars }`（`supervisor.ts:sendProxyEnv`，取 `proxyEnvForSubprocess` 里那八个代理变量），执行器用 `os.Setenv`/`Unsetenv` 换掉自己环境里的这八个变量（`handlers/reexec.go:ExecutorProxyEnv`，别的名字和带换行的值一律拒绝），之后它起的 git 和会话都继承；远端设备上的执行器不声明，保持自己的设置。
- 用不用它先看路由表 `routes.ts`（`EXECUTOR_ROUTES`，每项能力一行：阶段 S0–S4、需要的特性、失败后能否改走进程内；能力名列表在 `shared/executor-routes.ts`，表的键必须正好是这些；`localExecutorEndpointFor(能力)`）。判断顺序：S4 只走执行器，不可用就报错（`LocalExecutorRouteUnavailableError`，503 `LOCAL_EXECUTOR_UNAVAILABLE`）；按能力的设置 `workspace.executorRoutes.<能力>`（`auto` 默认 / `executor` / `inProcess`，改了下次调用就生效、不用重启；`PATCH /api/settings` 只改补丁里列出的能力，`auto` 删掉该项，其余保持，见 `shared/executor-routes.ts:mergeExecutorRouteSettings`，所以两个管理员改不同能力不会互相覆盖）选了 `inProcess`、或能力还在 S0 → 进程内（S0 选 `executor` 也不算数）；总开关 `workspace.localExecutor` 关掉 → S4 以下全部进程内；选了 `executor`（S1 起）→ 只走执行器，不可用或缺特性就报错，不悄悄回退；`auto` 时 S1 进程内，S2、S3 执行器能接就走执行器，否则进程内并记一次回退。现在终端（`terminal`）、后台命令（`exec.background`）和本机 Git（`git.workspace`，见 [[git.workspace-watch]]）是 S2。可用性由 `availability.ts:localExecutorAvailability(features)` 判断：总开关开（默认开；测试预加载关掉，并在每个测试后恢复）、`ensure()` 在 3 秒内就绪、且声明调用方要的特性，才返回端点 ID；否则返回原因（`disabled` / `unavailable` / `missingFeature`），调用方走原路径（终端 dtach/直连，后台命令本进程，本机 Git 进程内），更慢的启动在后台继续供以后用。不可用只记一次日志。答过一次不可用（含 3 秒内没就绪）后 15 秒内（`LOCAL_EXECUTOR_RETRY_AFTER_MS`），执行器仍没连上（`supervisor.isReady()`）就直接答不可用、不再等，免得 Git 状态这类频繁调用每次都等一个刚起不来的执行器；期间连上了就立刻用（热重载保留下来的旧 supervisor 没有 `isReady` 时按没连上算，窗口过后照常再问）。
- 回退计数（`recordExecutorFallback`）：每次本可以走执行器却在进程内跑了，按能力和原因（`unavailable` / `missingFeature` / `refused` / `timeout`）计数，只在进程内存里、重启清零；同一种首次记一条日志，之后最多十分钟一条并带上中间次数。总开关关掉不算回退。后台命令被执行器明确拒绝后改在本进程跑也记一次 `refused`（选了 `executor` 时不改跑，直接报错）。管理员在设置的设备页"本机任务在哪里运行"卡片（`ExecutorRoutesSection`，`GET /api/settings/executor-routes`）里看到每项能力的阶段、选择和回退次数，并能改总开关和每项选择；S0 和 S4 的行不能选。
- 启动时 `main.ts` 调 `resumeLocalExecutorIfStarted()`：有 `process.json` 才 `ensure()`，从没拉起过就什么也不做。
- 执行器侧：会话状态目录由 `session.NewDiskStore` 加排他锁（`.lock`，Unix `flock`、Windows `LockFileEx`），进程退出或 `Close` 才释放；第二个进程拿不到锁得到 `ErrStoreInUse`，在监听之前就退出（`main.go:useSessionStore`），既不会读进第一个进程的记录、把它还在运行的会话标成 `lost`，也不会趁第一个还在恢复记录时抢走监听、变成一个没有记录的服务端；磁盘不可用等其他失败仍只记警告、会话留在内存。

## 原地升级（执行器侧）
- `executor.reexec { program, sha256 }`（特性 `executor.reexec.v1`）：执行器把自己的程序原地换成 `program`（execve，pid 不变），运行中的会话交给新程序接着跑，进程仍是它的子进程、退出码照样拿得到。只在 Linux/macOS、监听 Unix socket（本机 NarraFork）且会话记录在盘上时声明（`main.go`）；远端设备由安装器升级，不提供。
- 先检查程序：绝对路径、可执行的普通文件、SHA-256 相符，且 `program --handoff-version` 输出与本版相同的交接格式号（`reexec.go:checkReexecProgram`）；都过了才冻结会话，回复后 200ms 再 exec，exec 失败就恢复原状继续跑。
- 冻结（`session/handoff.go:PrepareHandoff`）：拒绝新会话；每个运行中会话的写入先挂住（持有 `writeMu` 到 exec 或放弃交接，否则之后才应用的输入不在交出去的 writeId 名单里，重试时会被再打一遍；拿锁最多等 5 秒，终端程序不读输入、写入卡在内核队列时就放弃升级而不是一直等）；拿住收割闸门（`reapGate`，正在记录的退出先写完，之后退出的进程不在这一代收割，留给新程序收割并记录退出码）；每个运行中会话的读者在两次读之间停下（`fdReader`：先等可读——Linux 用 poll，macOS 用 select（poll 不支持 PTY）——加唤醒管道，暂停时不再读，没读的字节留在内核里），已读的都已写进日志和磁盘。会话要能暂停（`Pauser`）、能不收割地等退出（`ExitWaiter`）；读者停下之后再核对盘上记录到了日志末尾（`recordedUpToJournalEnd`：没写失败、记录末尾等于 journal 末尾，最后一块写失败只有这时才看得到），任何一个不满足就整体不升级。失败时所有碰过的会话都回滚，包括暂停超时（5 秒）的那个：它的读者之后才停下时发现已恢复，接着读。
- 交接内容（`HandoffState`，版本 1）：每个会话的 id、类型、pid、输出描述符号、exec 会话的截止时间、最近应用的 writeId（新程序据此继续去重），写到状态目录旁的 `handoff.json`（0600，fsync），经环境变量 `NARRAFORK_EXECUTOR_HANDOFF` 告诉新程序；exec 前清掉这些描述符的 close-on-exec（`ExecWithHandoff`）。状态目录的锁、监听 socket、连接在 exec 时由内核关掉，新程序重新加锁、重新监听（旧 socket 无人应答，会被替换），NarraFork 断线重连。
- 新程序启动（`TakeHandoff` → `UseStoreAdopting`）：读完即删 `handoff.json`；交接名单里、盘上记录仍在运行的会话被接管——日志从盘上读回后继续写（新分段从当前末尾开始），描述符重新设 close-on-exec，进程按 pid 等待；冻结期间已经退出的由新程序收割，退出码照常；exec 前已记下退出的只按记录恢复并关掉描述符（`Discard`）；记录没了或读不出、接管失败、整个状态目录不可用时，`Abandon` 停掉它整个会话（它仍是本进程没收割的子进程，pid 不会指向别的进程）、关描述符、收割，不留跑在外面、没法取消的进程；接管失败的记录报 `lost`。
- 会话进程不再经 `exec.Cmd.Wait` 收割，而是按 pid：`waitid(WNOWAIT)` 等到退出（不收割，macOS 上直接调系统调用）→ 拿闸门 → `wait4` 收割（`session_unix.go:child`）。收割后不再发信号（pid 可能被复用）。

## 从哪读起
- `server/lib/local-executor/supervisor.ts`：目录、令牌、探测、拉起、看护。
- `server/services/device-connection-service.ts`：`startLocalExecutorDial`、`registerLocalConnection`、`publishConnection`。
- `executor/internal/session/store.go`：`NewDiskStore` 的锁。

## 改它时
- 单元测试 `supervisor.test.ts`（注入假进程、假 socket）和 `device-connection-local.test.ts`（Unix socket 上的假执行器走真握手）在常规测试里跑；`supervisor.integration.ts` 用源码构建的真执行器跑拉起、会话、重启后复用、被杀后重拉，需要 Go，所以不叫 `*.test.ts`，由 executor 工作流显式运行（`bun test ./server/lib/local-executor/__tests__/supervisor.integration.ts`，Linux 上和 Windows 原生任务里各跑一次；原地升级那条只在 Unix 跑；并行接替那两条（正常排空、前任被杀后在原槽位重启并回放）在所有平台跑，非 Windows 上隐藏 `executor.reexec.v1`、用 Windows 的监听方式模拟）；Windows 原生任务另跑 `transport` 的 `ListenFile` 测试和 `cmd/narrafork-executor` 的 `WindowsDetach` 测试（辅助进程把自己放进 kill-on-close 的 Job 后经 `detach` 拉起执行器再退出，检查执行器仍在监听；Job 不许脱离时报告 `breakaway: false`）；`background-bash-local-executor.integration.ts`（同一工作流）跑本地后台命令的环境与退出码、停止、重启后重新附着；其中原地升级用同一份源码链接两个版本号得到两个不同程序，检查 pid 不变、新版本应答、两个会话输出完整、退出码照常。
- 测试里在同一进程重开同一个状态目录模拟重启，要先 `exitProcess`（关掉前一个 store 的锁），见 `store_test.go`。
- 交接测试（`handoff_unix_test.go`：同进程里用第二个管理器接管同一批描述符和 pid；`handoff_exec_unix_test.go`：测试二进制真的 exec 成自己）检查每个字节恰好一次、退出码、冻结期间的退出、截止时间、放弃交接后恢复。测试名都以 `Handoff` 开头，executor 工作流的 macOS 原生任务按这个名字跑它们。
- 改交接内容的格式要升 `session.HandoffVersion`：旧程序会拒绝 exec 进格式不同的新程序。

## 相关
- [设备与远程执行](../remote/devices.md)
- [构建与打包](../engineering/build.md)
