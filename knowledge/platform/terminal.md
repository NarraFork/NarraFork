---
id: platform.terminal
title: 终端运行时
summary: PTY 抽象（Bun.Terminal / bun-pty）、本机执行器会话、遗留 dtach 终端、终端生命周期。
anchors:
  - server/services/terminal-view-service.ts
  - server/terminal/
  - server/routes/terminals.ts
  - server/services/terminal-service.ts
  - server/websocket/terminal-ws.ts
  - frontend/hooks/useTerminals.ts
  - server/services/narrator-ui-summary.ts
  - frontend/hooks/useNarratorUiSummary.ts
  - frontend/lib/api/terminals.ts
  - frontend/routes/admin/terminals.tsx
  - frontend/routes/settings/terminals.tsx
  - server/lib/validators/terminals.ts
  - server/services/__tests__/terminal-startup-recovery.test.ts
  - server/services/__tests__/terminal-worktree-cleanup.test.ts
  - server/websocket/__tests__/terminal-session-revalidation.test.ts
  - server/services/__tests__/terminal-executor-session.test.ts
  - frontend/components/terminal/TerminalTabBar.tsx
keywords:
  - 终端
  - /ws/terminal
  - /api/terminals
  - TerminalRuntime
  - Bun.Terminal
  - bun-pty
  - dtach
  - BufferManager
  - scrollback
  - recoverOnStartup
  - shutdownAll
  - terminalWsMessageSchema
  - pty.ready-stream.v1
  - session.durable.v1
  - executor_session_id
  - executor_session_cleanups
  - streamSeq
  - 孤儿终端
  - /api/admin/terminals
status: draft
verified_at: 1f5ef6a8b3d73b7dfb23d3e6561ce3e0231bc841
---
# 终端运行时

交互式终端：服务端持有 PTY，经 `/ws/terminal` 与浏览器双向传输，滚动缓冲落盘，在执行器会话里（本机执行器或远程设备）可跨服务重启存活；更早版本建的 dtach 终端仍能重新接上直到结束，新终端不再用 dtach。

## 关键规则
- 统一接口 `TerminalRuntime`（`write/resize/close/kill/pid/exited/ready?`），`terminal-service` 不直接碰平台 PTY API（`server/terminal/runtime.ts`）。
- 创建时的后端选择顺序（`services/terminal-service.ts` 创建函数）：带 `deviceId` 走远程设备（需设备支持 `pty.ready-stream.v1`，先完成全部授权/能力检查再产生副作用）——设备还声明 `session.durable.v1` 时走执行器会话（`remote-session.ts:spawnRemoteSession`），否则走旧的 `pty.open`（`runtime-remote.ts`）；本地终端先试本机执行器（设置 `workspace.localExecutor` 默认开，各平台都试：`local-executor/routes.ts:localExecutorEndpointFor("terminal")` 经 `availability.ts:localExecutorAvailability` 动态加载 supervisor 并 `ensure()`，最多等 3 秒，就绪且声明 `session.durable.v1` 才用，否则这一个终端不用、后台继续启动供之后的终端用），会话在执行器里打开（登录 shell、本地 cwd、`envWithAmbientProxy` 的完整环境去掉未定义项，Windows 上每个名字只留一份（`localShellEnv` → `win-env.ts:windowsSpawnEnvironment`），带 `freshEnv` 取代执行器自己的环境，后者可能是更早的 NarraFork 启动时的），打开失败就记一次回退（`recordExecutorFallback`，回复丢失算 `timeout`，其余 `refused`）并带 `avoidLocalExecutor` 重新走后面的路径；路由在建缓冲、生成 ID 之前判断，所以设置 `workspace.executorRoutes.terminal = "executor"` 时执行器不可用或拒绝打开都直接报 503（`LocalExecutorRouteUnavailableError`），不留下缓冲或定时器，也不改用直连；否则直连（不跨重启；不再新建 dtach 终端）——win32 用 `bun-pty`（`runtime-pty.ts:spawnPortablePty`），Unix 用 `Bun.Terminal`（`runtime-bun.ts`），`Bun.Terminal` 创建失败时回退到 `bun-pty`。
- 执行器会话终端：会话 ID 固定为 `nf-term-<终端id>`（`remote-session.ts:terminalSessionId`），存进 `terminals.executor_session_id`（旧 `pty.open` 远程终端、dtach 和直连终端为 NULL）。本机执行器的终端 `device_id` 为 NULL：有会话 ID 没有设备即本机执行器（`executorEndpointOf`），清理记录里写它的端点 ID `local-executor`。只有本机执行器的终端才把执行器报告的会话 pid（`SessionInfo.pid`，`trackPid` 时取自 open 结果、每次重新附着前的 `session.info`，放在 `sessionPid`）当作 shell pid 给进程列表（`localSessionPid`）；设备上的 pid 在本机没有意义，远程会话不取。shell 属于执行器进程，不随连接或 NarraFork 进程结束：
  - 设备断线（`DeviceOfflineError` / `DeviceConnectionChangedError`）时运行时等 `device:status` 上线事件，再以已消费的字节数 `session.attach { since }` 续读；其他错误（会话不存在、执行器缺特性、序号越界）和 `device:revoked` 结束终端。
  - 输入按顺序逐条发送，每条带固定 `writeId`，断线重发由执行器去重；设备不在时排队，上限 1 MiB，超出的输入丢弃并记警告。
  - 停止和释放执行器会话不是运行时的事（运行时的 `kill()` 只停止读取），由 `terminal-service` 从持久记录做：终端关闭（`kill`）时在拆除缓冲、标记已退出之前，shell 自然退出（`monitorShellExit`）时在最终缓冲和退出码落盘之后，往 `executor_session_cleanups`（`device_id`+`session_id`）写一行，再发 `session.kill { release: true }`；执行器确认或回复 "session not found" 才删这行，其他错误（离线、断线、缺特性）保留。每次 `device:status` 上线按设备分页（每页 100）重试；设备在线期间若还有没送达的（读 Worker 拒绝、RPC 超时等临时失败），按 0.5 秒、5 秒、30 秒、之后每 2 分钟退避重试，确实掉线（不在线）才停、再上线重新开始；旧连接迟到的 offline 事件不取消重试（`EXECUTOR_CLEANUP_RETRY_MS`）。这张表与终端行无关，删终端行、重启、设备离线都不会丢掉停止。这套记录与重试在 `services/executor-session-cleanup.ts`，远端后台 Bash 也用它。
  - 在线判断按实际服务这个会话的连接（Windows 升级期间前任持有的会话由 `local-executor-predecessor` 服务，`deviceConnections.sessionEndpointOf`）；等待者在那条连接上线或收到 `device:session_routes` 时唤醒。端点算在线、请求却因连接丢失失败时（如前任还没连上），写入、resize 和读循环都停 250ms 再试（`remote-session.ts:CONNECTION_RETRY_MS`），不空转。
  - 执行器重启过（`session.journal.disk.v1`）：attach 先回放它记录在磁盘上的输出，结果带 `lost: true` 时终端里显示一行"executor restarted while this was running"并结束（`remote-session.ts`，`LOST_REASON`）；带 `outputIncomplete` 时显示"部分输出缺失"。两种提示之前都先调 `onRestartInterrupted` → `interruptTextWatchesForRestart`，期间输出暂存（与缺口同一套 `holdOutputWhile`），所以提示文字不会让文本 Watch 误匹配。
  - 新建时 `session.open` 的回复因断线丢失：等设备回来（最多 15 秒）重发，执行器回 "already exists" 就接管；仍不确定时创建失败并写清理记录（`RemoteSessionOpenUnknownError`）。
  - 执行器报告的缺口（`session.gap`）：先调 `interruptTextWatchesForGap`，期间这个终端后续输出（含缺口提示）暂存在 `heldOutput`，所以提示和缺口后的输出不会参与缺口前的匹配；暂存期间又来的缺口或重启中断排进同一队列，等它之前的输出写回缓冲后才处理；暂存输出写回时按约 1000 行分批（`outputPieces` / `splitOutputBytes`：在 `remote-session.ts` 随文本一起交来的完整 UTF-8 字节上切，只切在换行之后或起始字节之前，每段单独解码与整段一致，且每段都带自己确切的 `streamSeq`，所以任何时刻存的快照都与位置一致），有文本 Watch 时每批之后先检查一次（`checkTextWatchesNow`）；然后在终端里显示一行"N bytes of output were not retained"，不静默跳过。暂存期间 shell 退出时，`monitorShellExit` 先等暂存输出写回缓冲（`drainHeldOutput`）再落盘；`kill` 删除缓冲时丢弃暂存。
- `BufferManager.append(data, streamSeq?)`：带编号的来源（执行器会话）在 xterm 解析完一批后记下位置，落盘快照写 `streamSeq`，`loadFromDisk` 读回为 `restoredStreamSeq`；不带编号的来源不写这个字段（`buffer-manager.ts`）。关机时立刻存（暂存里还没写回的输出留在续读里，由恢复后的 Watch 检查）。
- 快照锚点（只在带编号的缓冲上）：`setDurableAnchor(id, cursor, data)` 让读取游标随每次快照存下来（`anchors`：起点行号与该行文本、观察末行、`prefixUnknown`、`data()` 在那次保存时返回的 JSON；起点行已滚出 scrollback 时存 `null`，恢复成"起点已丢失"）。游标还带着旧布局的帧、登记后改过布局、`data()` 返回 undefined 或超过 `MAX_DURABLE_ANCHOR_DATA_CHARS` 时不存；最多 `MAX_DURABLE_ANCHORS` 个。锚点是 normal 屏的行，全屏程序占着 alternate 屏时照样保存，并记下序列化里 normal 部分的长度（`anchorsAt`）。`loadFromDisk` 回放到 normal 部分结束（没有 `anchorsAt` 就是全部）、在新输出之前按行号重建游标，再回放 alternate 屏；行文本对不上就丢弃；`takeRestoredAnchors` 只交出一次，没人用的随缓冲释放。用途是终端文本 Watch 跨重启续接（见 [命令与终端工具](../agent/tools/shell.md)）。
- 执行器会话终端恢复时如果快照带锚点，`resumeExecutorSession` 通过 `remote-session.ts` 的 `readReady` 等待 Watch 重新挂接后才请求输出；终端登记与 `runtime.ready` 不等待它，避免 Watch 启动反过来等待终端恢复造成死锁。所有带序号且有文本 Watch 的输出（包括无缺口的快速回放）仍经同一有界队列：先检查初始快照，再分批检查输出，不能只等注册后让快速回放滚掉匹配。
- 暂存预算由 `server/terminal/held-output.ts` 管理：单终端 1 MiB／1024 项，全局 8 MiB／8192 项，字符串按 UTF-16 长度、原始字节和每项固定开销计费；排队、正在处理及已授予的容量预留都记账，控制回调也受限制。拒收时仅保留一个小型容量需求，不保存 payload；原始字节复制为精确大小，队列按游标出队。全局容量按 FIFO 预留，局部满的终端不阻塞无关终端。
- 背压反馈来自 `onData`／`onGap`／`onRestartInterrupted` 的 `{ retryAfter }`：该次输出／控制尚未被接纳，执行器读取立即取消当前 attach，忽略旧 attach 迟到帧，不推进拒收字节或 UTF-8 carry；容量释放后以最后已接纳序号续读。单次准入最多 32 KiB，只有逻辑流开头省略 BOM，分块及续读边界不得吞字符。执行器已经丢失的输出仍明确报告缺口并中断文本 Watch；背压不杀 shell。关闭、删除、关机先停止读取，再释放队列及预留；正常退出先排空、落盘，再释放会话。
- 遗留 dtach 终端（`terminals.dtach_socket` 非空，更早版本建的）：不再新建，也不再安装或检测 dtach 依赖；还活着的照常重新 attach、查 shell pid、关闭，直到结束（`legacyDtach`）。只有重新 attach 需要 dtach 可执行文件；关闭、查进程、列出与停止孤儿 socket 只看行上的 `dtach_socket`、socket 文件和进程表；关闭未 attach 的会话要确认它已停止才标记已退出，没停住就报错、行保持 `running`。`running` 的行不算孤儿：`listOrphanSockets` 不列，`killOrphanSocket` 拒绝（409 `TERMINAL_RUNNING`），所以运行时清理不会停掉启动时保留下来的会话；关闭任何未 attach 的终端都删除它保存的输出。不自动杀掉它们——里面可能跑着 NarraFork 自己（`bun run start:dev`）。`dtachService.isAvailable()` 只在遇到这种行时才查（win32 恒为 false），会话以 `terminal-<id>.sock` 存放，服务端只持有 attach 进程（`terminal/dtach-service.ts`）。管理页列出的孤儿 socket 只能停止，不能"恢复并连入"；启动时也不再按 socket 把已退出的行复活。
- 关闭服务时（`shutdownAll`）：dtach 终端保存缓冲、关闭 attach 进程但不杀会话，数据库状态保持 `running`；执行器会话终端保存带 `streamSeq` 的缓冲、停止读取但不杀会话，状态同样保持 `running`；直连终端和旧 `pty.open` 远程终端被杀并标记已退出（退出码 -1）。启动时 `recoverOnStartup`：
  - 有 `deviceId` 且有 `executor_session_id` 的 `running` 行：从快照的 `restoredStreamSeq` 续读（`resumeExecutorSession`）；快照没有这个字段时丢弃快照、从 0 重放设备保留的输出；设备不在线也照样恢复为已附着，等设备上线。
  - 带 dtach socket 的遗留行：探测 socket 与进程判断死活（不看本进程找不找得到 dtach），活着就重新 attach；活着但本进程没有 dtach 可执行文件时保留 `running` 不 attach，留给以后的启动或订阅；探测失败也保留状态而不是删除；其余（直连终端、旧 `pty.open` 远程终端）标记已退出（`terminal-service.ts`、`dtach-recovery-probe.ts`）。`terminalService.whenStartupRecoverySettled()` 在最近一次启动恢复结束（成败皆算，无恢复则立即）后 resolve；`watch-service.ts` 靠它在终端恢复完成后再重新挂接终端 Watch。
- 因此「生命周期绑定服务器进程」只对直连终端和旧 `pty.open` 远程终端成立；执行器会话终端（和遗留 dtach 终端）可存活于重启。
- 滚动缓冲由 `BufferManager` 维护（默认 80x24、scrollback 5000 行），周期性落盘，订阅时以 `scrollback` 消息回放（回放链路失败——attach 被拒、终端消失、读取已关闭——只记 debug 日志、不回放，不成为未处理拒绝：`terminal-ws.ts:subscribeToTerminal`），并有读取游标/布局快照的数量与字节上限（`terminal/buffer-manager.ts` 顶部常量如 `MAX_BUFFER_READ_CURSORS`、`MAX_LAYOUT_SNAPSHOT_BYTES`）。
- WebSocket 协议：客户端 `subscribe/unsubscribe/input/resize/create/kill/rename`，服务端 `output/exit/error/scrollback/bufferState/created/killed/renamed`，消息体经 `terminalWsMessageSchema` 校验，订阅和创建都要通过 `terminal-access` 的权限判断（`websocket/terminal-ws.ts`）。
- 谁能使用某个终端（跟随叙述者 ACL、独立终端只属创建者与管理员）由 `terminal-access.ts` 判断，规则见 [访问控制](../security/acl.md)。
- 终端的 REST 管理在 `routes/terminals.ts`（列表、树、创建、改名、删除、进程列表、视图状态）。
- 关闭标签前只在有命令还在跑时询问：`GET /api/terminals/:id/processes` 给每个进程标 `job`（`dtach-service.ts:ProcessSnapshot.isShellJob`），`TerminalTabBar.tsx` 只看它，不数进程、不认进程名。依据是 shell 作业控制：提示符下启动的命令（前台或 `&`）有自己的进程组、在同一个终端上；插件常驻的助手进程留在 shell 的进程组，或有自己的终端/会话；启动文件里用 `&` 拉起的后台作业靠启动时间（shell 启动后 3 秒内）排除。没有控制终端时没有作业控制，任何子孙进程都算。Windows 没有进程组：走 PowerShell 时任何子孙进程都算，有 Git Bash 时它的 `ps` 不支持这些列，进程列表为空、不询问。
- `terminal-service.ts` 的数据库读取都经读 Worker（`readQuery`，`worker-required`），Worker 不可用时这些调用直接失败，不回退主线程；写入仍在主线程。
- 本机终端从启动 PTY 前到终端行写入完成一直持有 `withWorkspaceAdmission`，不能与正在退役的目录重叠。工作树预检和 `cleanupForWorktree` 共用 `terminalsForWorktree`：登记终端按资源 ID 匹配，其他终端只查本机，按 id 分页扫描（每页 500、最多 40 页），不会关闭远程同名目录的 shell。扫不完报 409 `WORKTREE_REMOVAL_TERMINAL_SCAN_INCOMPLETE`；关闭前数量与预检不符时，报 `WORKTREE_REMOVAL_CHANGED` 而不关闭任何终端。见 [会话 worktree](../git/worktrees.md)。
- 用户终端的 shell 环境会恢复被 NarraFork 清空的环境代理变量（`envWithAmbientProxy`）。

- 前端：`useCanOpenTerminals` 复用会话 ui-summary 的 `canWrite`，不为首屏额外读 `/access`；未知/失败不允许打开。`useNarratorTerminals` 只有真实可见、document 可见且写权限已知为 true 才拉实体，key 包含 narrator/user/token，AbortSignal 贯通（单次 512 KiB，30 秒 stale/60 秒 GC）；`useTreeTerminals` 仍为详情树按需读取。ui-summary 与 WS `terminal_count_changed`、普通终端实体列表统一排除 `worktreeResourceId` 非空的资源终端。管理员页 `/settings/terminals`（`routes/settings/terminals.tsx`）管理全部终端与孤儿 dtach socket（`/api/admin/terminals/*`：列表、终止、批量终止、`kill-orphan`），`/admin/terminals` 只是重定向到它。

## 从哪读起
- `server/services/terminal-service.ts`：创建、恢复、关闭、清理。
- `server/terminal/runtime*.ts`、`remote-session.ts`、`dtach-service.ts`：各后端。
- `server/websocket/terminal-ws.ts`：浏览器通道。

## 改它时
- 新增 WS 消息类型：`validators/websocket.ts` 的 `terminalWsMessageSchema`、`websocket/terminal-ws.ts` 的分派、前端终端组件；`terminal-session-revalidation.test.ts` 钉着会话变化后连接的复核。
- 新增 PTY 后端：实现 `TerminalRuntime`，并在 `terminal-service.ts` 的创建顺序里决定位置；远程设备要先过授权/能力检查再有副作用（`runtime-remote.test.ts`）。
- 改 dtach 恢复或关闭语义：`dtach-recovery-probe.test.ts`、`services/__tests__/terminal-startup-recovery.test.ts`；不变量：dtach 终端关闭服务时不杀会话、DB 状态保持 `running`，恢复探测失败保留状态而不是删除。
- 改缓冲：`buffer-manager.test.ts`（含 "durable read anchors"）；快照锚点的行号依赖快照按行原样恢复 normal 缓冲，改序列化方式要重新验证；订阅回放的读取游标和布局快照有数量/字节上限，别去掉。`streamSeq` 只能记 xterm 已解析的位置，否则重启续读会重复或漏掉输出。
- 删除叙述者（`narrator-service.ts:remove`）在同一事务里给它带执行器会话的终端行写停止记录（`executor_session_cleanups`，端点为设备或 `local-executor`）再删行，提交后 `terminalService.releaseDeletedTerminals` 停止读取并删缓冲、逐个 `stopExecutorSession`；执行器不在线时记录保留到它回来。
- 改本机执行器终端：`terminal-executor-session.test.ts` 的 local 分组（创建、恢复、不可用与打开失败时回退、只走执行器时报错且不留缓冲、设置关闭、pid）；用真执行器的端到端在 `terminal-local-executor.integration.ts`（需要 Go，由 executor 工作流显式运行）。测试 preload 把 `workspace.localExecutor` 关掉，免得普通测试拉起真执行器进程。
- 改关闭前的询问：`server/terminal/shell-jobs.test.ts`（真 bash／zsh，几种方式起的助手进程不算、旁边的命令算；没装 zsh 时跳过 zsh 用例）。
- 改执行器会话终端：`remote-session.test.ts`（断线续读、输入只执行一次、缺口先于提示、打开回复丢失后接管）、`terminal-executor-session.test.ts`（启动续读、关闭只脱离、离线停止的持久化与重试、退出先落盘再释放、缺口暂存输出在退出前写回、关闭先记停止再标记退出、创建分支）；不变量：执行器会话只在本地最终状态落盘后才释放，清理记录只在执行器确认后删除。协议两端要和 `executor/internal/session/` 一致，见 [设备与远程执行](../remote/devices.md)。
- 新增终端 REST 路由要经 `terminal-access.ts` 判断权限，不要只看登录。

## 相关
- [访问控制](../security/acl.md)：终端访问控制。
- [HTTP 路由与 WebSocket](http-ws.md)
- [启动与进程](boot.md)
