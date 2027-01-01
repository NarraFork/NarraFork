---
id: platform.main-thread
title: 主线程性能规则
summary: SQLite、JSON、同步 IO 都在主线程；列表不读大字段、游标分页、子进程限流、WebSocket 节流。
anchors:
  - server/routes/admin.ts#read-fanout
  - server/lib/validators/diagnostics.ts
  - server/lib/db-worker/pool.ts
  - server/lib/db-worker/read-budget.ts
  - server/lib/db-worker/read-diagnostics.ts
  - server/lib/db-worker/sql-diagnostics.ts
  - server/services/cpu-profiler.ts
  - server/db/connection.ts
  - server/lib/event-loop-monitor.ts
  - server/lib/spawn.ts
  - server/websocket/git-workspace-ws.ts
  - server/lib/read-fanout-diagnostics.ts
  - server/lib/read-file-capped.ts
  - server/lib/sql-trace.ts
  - server/routes/diagnostics.ts
  - server/lib/db-resilience.ts
  - server/lib/db-busy.ts
  - server/lib/db-worker/failure.ts
  - server/db/write-lock-probe.ts
  - server/db/write-lock-probe-runtime.ts
  - server/db/write-lock-probe.test.ts
  - server/db/write-lock-probe-runtime.test.ts
  - server/db/retry-attempt-wait.ts
  - server/db/retry-attempt-wait.test.ts
  - server/services/database-lock-diagnostics.ts
  - server/services/database-lock-diagnostics.test.ts
  - shared/database-lock-diagnostics.ts
  - frontend/components/settings/DatabaseLockDiagnosticsCard.tsx
  - server/lib/__tests__/db-retry-policy.test.ts
  - server/lib/__tests__/db-busy.test.ts
  - server/lib/event-loop-monitor.test.ts
  - server/services/__tests__/cpu-profiler.test.ts
  - server/lib/read-fanout-diagnostics.test.ts
  - server/db/planner-statistics.ts
  - server/db/planner-statistics.test.ts
  - server/db/wal-checkpointer.ts
  - server/db/wal-checkpointer-worker.ts
  - server/db/wal-checkpoint-loop.ts
  - server/db/wal-checkpointer-protocol.ts
  - server/db/wal-checkpoint-subprocess.ts
  - server/db/wal-checkpointer.test.ts
keywords:
  - 主线程阻塞
  - busy_timeout
  - withDbRetry
  - DbBusyError
  - DB_BUSY
  - database is locked
  - recordDbLockError
  - Database lock error outside retry
  - Database write lock held by another connection
  - runAtDbSite
  - trackDbWriter
  - withRunDbRetry
  - RUN_DB_RETRY_POLICY
  - RETRY_ATTEMPT_BUSY_TIMEOUT_MS
  - DB_BUSY_HELD_BY_PROGRAMS
  - DB_BUSY_HELD_OUTSIDE
  - DB_BUSY_HELD_IN_PROCESS
  - 数据库锁诊断
  - /api/storage/database/lock-diagnostics
  - safeSpawn
  - DEFAULT_MAX_OUTPUT_BYTES
  - startEventLoopMonitor
  - /api/diagnostics/cpu-profile
  - NF_SQL_TRACE
  - sql:report
  - readFileCapped
  - 背压
  - getBufferedAmount
  - MAX_ORDINARY_BODY_BYTES
  - /api/storage/database/vacuum
status: draft
verified_at: 482f36a446696b67451929271e50157699cc3d61
---
# 主线程性能规则

HTTP/WS、`bun:sqlite`、JSON 序列化与同步 IO 共用一个 JS 线程，任何长同步工作都表现为全部请求无响应。这页记录代码里为此设下的约束和观测手段；规则来源之一是 CLAUDE.md，这里只列在实现中能看到的部分。

## 关键规则
- SQLite 锁等待很短：主库连接 `busy_timeout = 250`（毫秒），注释写明理由是同步执行会卡住整个服务（`server/db/connection.ts`，`sqlite-backend-baseline.test.ts` 钉住 250）。若干辅助库更短（`git-changelist-store.ts` 与 `git-staging-worker.ts` 为 20ms，`tool-input-stream-source-worker.ts` 为 0）。前缀快照 worker 写的是主库旁的独立文件（`db/prefix-snapshot-store.ts`），不再和主线程抢主库写锁；搜索的块索引也在独立文件里（`db/search-index-store.ts`），索引 worker 在主库只做删变化行这样的小事务。主库写事务默认 `BEGIN IMMEDIATE`（`server/db/immediate-transactions.ts`），锁冲突在 BEGIN 时等 `busy_timeout`，不会在读完再写时直接以 `SQLITE_BUSY_SNAPSHOT` 失败；历史聚合的只读事务调用点显式传 `{ behavior: "deferred" }`（`narrator-messages.ts` 的 `resolveAggregateScopeTx`、`loadAggregateRefMessagesTx` 与一致性复核），不拿写锁。
- 锁冲突的应用层重试是 `withDbRetry`（`lib/db-resilience.ts`）：只重试锁错误，判定看 `db-worker/failure.ts:sqliteLockCode`——`SQLITE_BUSY*`/`SQLITE_LOCKED*`，沿 `cause` 链最多 4 层找，所以 Drizzle 0.45 包成 `Failed query: …` 的错误也算；带非锁 code 的错误即使文字里有 locked 也不重试；`retryLegacyMessages`（默认开）时，整条链都没有 code 而文字是 "database is locked" 之类的才算。重试间隔是带抖动的指数退避（`nextDbRetryDelay`：上限 `min(1000, 25·2^(n-1))` ms，实际取上限的一半到全部），限制是时间预算而不是次数：下一次等待会超过 `budgetMs`（默认 8000ms，`DEFAULT_DB_RETRY_POLICY`）就停；等待用的是主线程计时器，可能被同步 SQLite 调用拖晚，醒来时已过预算就不再开新尝试，直接停（日志带 `lateWakeMs`）；可选 `maxAttempts` 另加次数上限（生产里只有模型历史 worker 读 `model_history_read` 传 3）。停下时抛 `DbBusyError`（`lib/db-busy.ts`，`AppError` 子类，503，`code`/`messageCode` 均为 `DB_BUSY`，`message` 是目录英文句子，原始错误只在 `cause`）；非锁错误原样立即抛出。每次尝试在 `runInDbRetryScope` 里跑（AsyncLocalStorage）。日志 `Database operation retrying` / `Database operation gave up on lock contention` 带 operation（只收 `[a-zA-Z0-9_.:-]` 标签）、attempt、code、elapsedMs、budgetMs、delayMs，不带驱动文本。测试可用 `setDbRetryDefaultsForTests` 换时钟和策略（`db-retry-policy.test.ts`）。
- 未走重试的锁错误有计数和限流日志（`lib/db-busy.ts:recordDbLockError`）：`immediate-transactions.ts` 的两个安装器（原生 `conn.transaction(fn)()` 和 Drizzle `db.transaction`）在事务抛错时记一次（来源 `transaction`，等待时间为事务开始到失败），全局 HTTP 处理器（`http`）、编排器收尾（`agent_loop`）、事件落库（`event_persistence`）和工具执行（`tool`，`toolErrorText`）在遇到仍是原始锁错误时也记；没有事务的自动提交语句只有走到这些边界才会被计数；工具结果里这类错误显示 `DB_BUSY` 的句子，不显示驱动文本，并且只认带 SQLite code 的错误（命令、远程设备、MCP 报的 "database is locked" 可能说的是它们自己的库）；读 Worker 报的锁错误由 `db-worker/pool.ts` 记为 `read`，调用点是读任务的来源标签（如 `auth.session`）。WAL 下别的连接正常写入不会挡住读，所以 `read` 出现说明整个文件被锁、有连接在做 WAL 恢复，或库没有处在 WAL。处在 `withDbRetry` 尝试里的、非锁的、已被内层记过的（按错误对象及其 `cause` 链去重）都跳过。按（来源、调用点、code）累计，调用点取栈里第一个不属于驱动/Drizzle/重试/事务包装的 `server/…` 或 `shared/…` 帧（`dbCallSiteFromStack`，取不到为 `unknown`），最多 256 个键；每个键第一次和之后每 60 秒最多一次记 `Database lock error outside retry`（source、site、code、attempt=1、waitMs、count、suppressedSinceLastLog），`getDbLockErrorStats()` 可读累计值（数据库锁诊断接口会带上它）。`.deferred()`/`.immediate()`/`.exclusive()` 显式变体不经过这层。
- 发布版是压缩构建、没有 source map，栈里取不到 `server/…` 帧，调用点会是 `unknown`。补救有两层：`runAtDbSite(name, fn)`（`lib/db-busy.ts`，AsyncLocalStorage）给一段同步代码起固定名字，在它里面发生的未重试锁错误按这个名字记（块同步清扫用 `narrator-block-sync:sweep`；`runAtomicWrite` 的每一段用自己的 `label`，如 `outbox.transferNext`）；仍是 `unknown` 时日志多一个 `frames`，是编译产物里最多 6 个 `文件名:行:列`（`dbBundleFramesFromStack`，只认 `$bunfs`/`~BUN` 下的帧，不带本机路径），要用同一提交带 source map 的构建对回源码。
- 谁占着写锁（`db/write-lock-probe.ts`）：主线程的锁错误一定是别的连接拿着写锁。`withDbRetry` 每次锁失败、`recordDbLockError` 每次计数都调 `noticeDbLockContention(operation)`；服务端在后台维护启动时（`sqlite-lifecycle.ts` 的 `startBackgroundUpkeep`，和 WAL 检查点线程同一开关）装上探针（`write-lock-probe-runtime.ts`）。探针同一时间只跑一个，结束后冷却 60 秒；每 25ms 在主连接上把 `busy_timeout` 临时设 0、试一次 `BEGIN IMMEDIATE`，拿到就立刻 `ROLLBACK`（不写任何东西），连接在事务里就跳过这次；最多采样 30 秒。结束记一条 `Database write lock held by another connection`：outcome（released/still_held）、heldMs（从第一个锁错误到锁空出来）、samples、triggers（最多 8 个操作名）、inProcessWriters、holder、pid。holder 为 `outside_this_process` 表示期间进程内没有别的写连接在忙，锁在别的程序或进程手里（第二个实例、sqlite3、备份/同步/杀毒软件）；进程内另一连接上的写者用 `trackDbWriter(name)` 在主线程登记忙碌区间（token 重算 worker 的 `apply`、统计刷新 `planner-statistics`）。WAL 检查点线程除了刷新统计只做 PASSIVE，不拿写锁；只读连接只有在没关就结束时才会拿写锁（见下一句），都不登记。有一种进程内占锁探针认不出来：Worker 线程带着没关的连接（只读的也算）结束时，Bun 会对这条连接上的每个库（含 ATTACH 的）做 TRUNCATE 检查点，全程拿着写锁，所以要先关连接（见 [Worker 隔离](workers.md)）；没按时关掉的，终止期间以 `<名字>:exit` 登记。第一次采样锁就是空的只记 debug；没有连接或采样本身出错记 `Database write lock probe ended without a result`。
- 探针看到锁被占、期间进程内没有写者在忙（`outside_this_process`）时，Linux/macOS 上再跑一次 `lsof -F pc` 看哪些进程开着库文件和它的 `-wal`/`-shm`（3 秒超时、64 KB 输出上限，只取 pid 和命令名，不带参数，不含本进程，最多 16 个），结果放进那条日志的 `otherProcesses`（`found`+processes / `unavailable` / Windows 上 `not_supported`）。探针当前或最近一次的结论（`snapshot()`）通过 `setDbLockHolderSnapshotProvider` 挂到 `lib/db-busy.ts:dbLockHolderSnapshot`；`withDbRetry` 放弃时的 `Database operation gave up on lock contention` 日志带上它（`lockHolder`），一条日志就能看出是谁占着锁。
- 重试的锁等待（`db/retry-attempt-wait.ts`）：第 2 次起的每次尝试，其同步部分在主连接上用 `busy_timeout = 20`（`RETRY_ATTEMPT_BUSY_TIMEOUT_MS`）跑，跑完立刻改回原值（`withDbRetry` 里的 `startDbRetryAttempt`，经 `lib/db-busy.ts:shortenDbWaitForRetryAttempt`）。第一次尝试仍等满 250ms，短锁照样一次就过；之后的等待交给异步退避，锁占满 30 秒时主线程不再每次尝试都卡 250ms。只覆盖 `fn` 第一个 `await` 之前的同步部分，`await` 之后别的代码用的是原值；所以 `withRunDbRetry` 的 `write` 必须自己执行语句（`.run()`/`.all()`/`.get()`/`db.transaction`），交回一个 Drizzle 查询构建器（`QueryPromise`，被 await 时才执行）会错过短等待，测试里直接抛 `TypeError`，生产只记 `Run-path write passed as a query builder` 照常执行。和探针一起在后台维护启动时装上（`installRetryAttemptWait`），Worker 线程没有主连接，不受影响。
- 放弃时告诉用户谁占着锁：`withDbRetry` 放弃前调 `describeDbLockHolder()`（`lib/db-busy.ts`，探针运行时经 `setDbLockVerdictProvider` 提供，`write-lock-probe-runtime.ts:lockVerdict`）：只认探针采到了这次重试的锁：探针正在采样就按当时看到的算（期间有进程内写者为 `in_process_writer`，否则 `outside_this_process`）；已结束的报告只有在这次重试开始后才结束、且结束时锁仍被占（`still_held`）才用，锁已空出（`released`）的报告说的是更早那把锁，冷却期里后来那把没被采样，此时不给结论；`outside_this_process` 时列出开着库文件的其他进程，正在采样时现跑一次 `lsof`（最多 3 秒）。结论决定 `DbBusyError` 的文案：`DB_BUSY_HELD_BY_PROGRAMS`（秒数和进程名、pid）、`DB_BUSY_HELD_OUTSIDE`（列不出进程）、`DB_BUSY_HELD_IN_PROCESS`（后台写者名）；探针没看到锁被占就还是 `DB_BUSY`。`code` 一律是 `DB_BUSY`（503），只有 `messageCode` 和参数不同；`CriticalEventPersistenceError` 照搬它的 `messageCode`/`messageParams`，会话里的错误也显示这句。每次放弃另记进最近 20 条（`recordDbBusyGiveUp`）。
- 数据库锁诊断：管理员接口 `GET /api/storage/database/lock-diagnostics`（`routes/diagnostics.ts`，`services/database-lock-diagnostics.ts`，类型在 `shared/database-lock-diagnostics.ts`）返回版本、平台、pid、两档锁等待（PostgreSQL 为 null）、探针当前或最近的结论、最近 20 次放弃和未重试锁错误统计（`getDbLockErrorStats`），这些都在内存里；另外当场取三项能分清原因的事实：主连接的 journal 模式（不是 `wal` 时读写会互相锁住）、WAL 大小、此刻打开着数据库的其他程序（`lsof`，Windows 不支持）。都不需要锁，路由用 `requireDiagnosticsAdmin`，所以锁库时也能打开。设置 > 维护与诊断的“数据库锁诊断”卡片（`DatabaseLockDiagnosticsCard.tsx`）显示放弃次数和最近一次的占锁者，另外单列没有重试就失败的次数和最近 5 处（有名字显示名字，`unknown` 显示来源），两样都没有才说没有操作失败；“复制诊断信息”把卡片已加载的 JSON 直接复制到剪贴板（先发请求再写剪贴板会丢掉点击授权，Safari 会拒绝），“刷新”重新拉取，供用户贴进反馈；几个 `DB_BUSY_HELD_*` 文案都指向这里。
- 会话等着的写入用 `withRunDbRetry(label, write)`（`lib/db-resilience.ts`）：预算 `RUN_DB_RETRY_POLICY` 30 秒（普通写 8 秒），因为会话本来就停在这次写入上，放弃就会以 `DB_BUSY` 结束整个会话。`write` 必须是一个完整单元（一个事务或一条自动提交语句），失败的尝试什么都没写，重跑不会重复已提交的写入；两条必须一起成功的语句先合进一个事务再包。会话路径上用它的有：内容块写完后的版本号+活跃时间（`bumpNarratorMessageVersions`，原来是两条裸语句，块已存好却会因锁冲突断掉会话）、父会话版本号、用量 `updateMessageUsage`、COW、`reorderStepToolBlocks`、`patchStepMeta`、丢弃尝试的收敛和 `retireDiscardedStep`、`updateStats`、`claimToolCallExecution`、EnterPlanMode 提交、清 compact 摘要、`lastStopReason`、收件箱认领 `claimInboxHead`、运行登记 CAS 和 `registerRunPrincipal`、对话标识认领、`restrictCrossRecallForTurn`、工具调用的输入与执行位置（`persistPermissionResolvedInput`、`updateToolCallExecutionTarget`/`Plan`）、后台命令的登记（`background-task.create`）、执行器会话绑定和结束（`background-task.commitTerminalTask`，放弃的话任务会一直显示运行中、会话也收不到通知）；第三个参数 `{ signal }` 让用户停止会话时立刻结束等待，登记后台命令在等过锁之后还会重查一次执行许可；停止会话（`interruptNarrator`）的首次写入仍在中止之前执行，遇锁时先中止、在后台继续写，没写完前唤醒检查看 `unsavedStops`；`appendPersistedMessage`、`appendBlockToMessage`、`updateToolCallResult` 用 `withDbRetry` 加 `policy: runDbRetryPolicy()`。`setDbRetryDefaultsForTests` 给的 policy 同样替换会话预算。
- 大范围读走 Worker：`readQuery` 把查询交给只读 Worker 池，并有行数/字节预算（`server/db/worker-read.ts`、`lib/db-worker/read-budget.ts`、`protocol.ts` 的 `SELECT_ROWS_MAX_*`），详见 [Worker 隔离](workers.md)；派发时数据库身份的路径解析按 `db-worker/database-identity.ts` 缓存，只在探针和恢复边界重新核实文件系统，普通读任务不跑同步 realpath。
- 日志写入不在调用栈上同步落盘：主线程 `logger` 批量异步追加，只有 error 与退出时同步刷（`lib/logger.ts:LogFileSink`）。文件监听在 parcel 子进程里，主线程只收去抖后的路径批次（`services/workspace-change-source.ts`）。
- WAL 检查点不在主线程：主连接 `wal_autocheckpoint = 0`，否则 SQLite 会在跨过 1000 页的那次提交里同步做检查点。后台检查点线程（`db/wal-checkpointer-worker.ts`，主线程侧 `db/wal-checkpointer.ts`）开自己的只读连接，每秒读一次 `PRAGMA data_version`；有新提交且 WAL 自上次检查点长了 4 MiB，或距上次检查点满 10 秒，就跑一次 PASSIVE（`db/wal-checkpoint-loop.ts`）。所有连接设 `journal_size_limit = 64 MiB`，WAL 重新开始后第一次提交把文件截回这个大小。兜底：线程不健康（没有句柄或心跳超过 60 秒）且 WAL ≥ 128 MiB 时，每 15 秒最多拉起一个短命子进程（`server/index.ts` 按 `--narrafork-wal-checkpoint` 分流到 `db/wal-checkpoint-subprocess.ts`）跑一次 PASSIVE，同一时刻只有一个，2 分钟没结束就杀掉；主线程只 stat WAL 文件和拉起子进程，从不自己做检查点。子进程不依赖 Worker 线程，所以线程起不来时 WAL 也有上界。线程崩溃后按 1 秒到 5 分钟指数退避重启。测试环境（`NARRAFORK_TEST=1`）不开这个线程，主连接保留自动检查点（`db/index.ts`）。
- 查询计划的统计（`sqlite_stat1`）不在主线程刷新，也不用 `PRAGMA optimize`：它把所有要分析的表放在一次写事务里，而 SQLite 3.54 不管 `analysis_limit` 多小都会数完每个索引，冷缓存下全程占着写锁读磁盘。`db/planner-statistics.ts` 在 WAL 检查点线程上跑：先用 `PRAGMA optimize(0x10003)` 只列出要分析的表，再逐个索引先不拿锁读一遍（进页缓存），然后只对这一个索引 `ANALYZE`，每步之间停 25ms。启动 30 秒后一次、之后每 30 分钟一次（`requestPlannerStatistics`）；线程没起来就跳过并记警告，不回主线程。有变化时主连接跑 `ANALYZE sqlite_schema`（只重新加载统计），读线程池用 `retireDbReadWorkers` 换新线程，因为连接只在读结构时加载统计。单次写锁 ≥ 100ms 或失败记警告。例外：管理员清理数据库后的压缩（`services/database-cleanup-service.ts`）仍在主连接上跑 `PRAGMA optimize`。
- `quick_check`/`integrity_check` 不随服务启动。管理员手动发起后在只读子进程执行，HTTP 只返回任务状态；扫描不设时限，可按 ID 取消。另有显式离线修复模式，会在服务启动前同步复核（见[实例锁、完整性与重启恢复](instance-recovery.md)）。
- 子进程统一走 `safeSpawn`：默认输出上限 `DEFAULT_MAX_OUTPUT_BYTES`（10 MiB，stdout/stderr 可分别设预算），可设硬超时、看门狗和 AbortSignal，终止原因记录在 `terminationReason`；`stdin` 可传一段字节，写完即关（`server/lib/spawn.ts`）。
- `stdoutStream.onChunk` 可以异步消费：`consumeStdout` 等本块完成才读取下一块，超时、看门狗或取消可解除等待；消费方自行检查取消信号并限制块内的并发与内存。
- WebSocket 背压：部分通道在 `getBufferedAmount()` 超阈值时关闭连接让客户端重连并重新快照，而不是继续堆积（`git-workspace-ws.ts` 256KiB、`outline-page-ws.ts`、`oauth-connection-registry.ts`，关闭码 1013）。叙述者流式输出的合并节流在 `narrator-ws.ts`，本页未逐项核实。
- 请求体：普通请求 128MiB 上限（见 [HTTP 路由与 WebSocket](http-ws.md)）。
- 观测：`startEventLoopMonitor` 每 50ms 采样延迟，滞后 ≥ 1s 时（30s 节流）记警告并附带当时在途请求；保留最近 256 个停顿区间（`lib/event-loop-monitor.ts`），每个 ≥50ms 的停顿同步交给 `setEventLoopStallListener` 设的监听者（主线程阻塞分析）。管理员可调用 `POST /api/diagnostics/cpu-profile` 抓 CPU profile（默认 15s、上限 30s，同一时刻仅一个，`services/cpu-profiler.ts`、`routes/diagnostics.ts`）；主线程阻塞分析的采样器在跑时，这一段从它的采样流里切出。
- 谁卡住了主线程：默认关闭的常开采样加全入口计时，卡顿时自动记下调用栈、入口、会话和主线程 SQLite 语句，见[主线程阻塞分析](main-thread-profiler.md)。
- SQL 追踪：`NF_SQL_TRACE=summary|full`（或主线程阻塞分析在启动时已开、调过 `instrumentConnectionsForObserver`，此时只把每条语句的耗时交给 `setSqlStatementObserver` 的观察者，不写文件）时每条经 `instrumentSqliteConnection` 包装的语句按所属跨度（HTTP/WS/agent/tool/worker/job）计时，写 `~/.narrafork/sql-trace/*.ndjson`，不记录绑定参数，缓冲有上限、超限丢弃并计数；`bun run sql:report` 汇总；`dev-all.ts` 默认给后端设 `summary`（`lib/sql-trace.ts`、`app.ts` 的请求跨度）。
- 读 Worker 扇出观测：`readFanoutHttpMiddleware` 挂在 `/api/*` 上，仅在采集激活（`startReadFanoutCapture`，默认 30 秒）时按路由模板和 WS 消息类型归类读请求；不保留绑定参数和调用方标签，路径只取已注册的路由模板、不用真实 URL（`lib/read-fanout-diagnostics.ts`）。采集由管理员接口触发：`POST /api/admin/diagnostics/read-fanout/start`（`durationMs` 为 1–60000 的整数，默认 30000，否则 400；已有采集在进行时 409）与 `POST /api/admin/diagnostics/read-fanout/stop`（需 `captureId`），两者都要求管理员、响应 `Cache-Control: no-store`（`routes/admin.ts`）。
- 有上限的文件读取：`readFileCapped(path, maxBytes)` 只分配并读取上限字节，按 UTF-8 边界截断不留替换字符，不存在返回 `null`（`lib/read-file-capped.ts`）；项目指令文件 `MAX_PROJECT_INSTRUCTIONS_BYTES = 200_000`，调用方有 `instruction-file-cache.ts` 和 `routes/fs.ts`。
- 管理员确认的 VACUUM 是受控维护窗口，走单独路由 `POST /api/storage/database/vacuum`（`routes/storage.ts`），不是普通 CRUD 路径。

## 从哪读起
- `server/db/connection.ts`：连接与 PRAGMA。
- `server/lib/spawn.ts`：子进程限流。
- `server/lib/event-loop-monitor.ts`、`server/services/cpu-profiler.ts`：诊断。

## 改它时
- 新增长耗时能力前先定输入/输出字节上限、超时、取消和分页方式（CLAUDE.md 的要求）；子进程一律走 `safeSpawn` 并设输出预算，不要自行收集完整 stdout 再截断（相关测试：`server/lib/spawn-stream.test.ts`、`spawn-kill.test.ts`）。
- 新增高频 WebSocket 输出：参照 `git-workspace-ws.ts` 的 `getBufferedAmount` 阈值 + 关闭码 1013 做背压，不要每个 chunk 广播累计字符串。
- 新增长时间读事务（尤其在事务里 `await`）会让检查点追不上、WAL 一直长：在快照里只做同步读，跨 `await` 前先结束事务；model-history worker 的 SQLite 分支因此不在事务内等父线程 ACK。
- 调整 SQLite 锁等待：`connection.ts` 的 `busy_timeout` 不要提到秒级，冲突用应用层 `withDbRetry`；注意辅助库各有自己的值。降低主库的 250ms 要先确认没有 `withDbRetry` 保护的写路径（大多数写）能承受更快失败。
- 改重试策略或锁判定：`db-retry-policy.test.ts`（注入时钟的退避/预算/Drizzle 包装/真实两连接争用）、`db-resilience-error-code.test.ts`、`db-busy.test.ts`；`detached-tool-result.test.ts` 用 `setDbRetryDefaultsForTests` 把预算耗尽跑成瞬时。 改写锁探针：`db/write-lock-probe.test.ts`（真实文件两连接，不依赖应用模块，可单独跑）、`db/write-lock-probe-runtime.test.ts`（lsof 查询）；会话写入预算：`db-retry-policy.test.ts` 的 "writes an agent run waits on"；重试的锁等待：`db/retry-attempt-wait.test.ts` 和 `db-retry-policy.test.ts` 的 "lock waits of retry attempts"；放弃时的文案：`db-busy.test.ts`、`write-lock-probe-runtime.test.ts` 的 `lockVerdict`；诊断卡片：`StorageRetentionSection.test.tsx` 的 "database lock diagnostics"。
- 改诊断入口：`diagnostics.test.ts`（路由）、`cpu-profiler.test.ts`、`event-loop-monitor.test.ts`；`/api/diagnostics/cpu-profile` 在 `http-dispatcher.ts` 里被特判为关闭 Bun 请求超时，路径变了要同步。
- Worker 失败不得回退主线程的守卫见 [Worker 隔离](workers.md)。

## 相关
- [Worker 隔离](workers.md)
- [启动与进程](boot.md)
