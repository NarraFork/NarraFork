---
id: platform.workers
title: Worker 隔离
summary: 哪些工作放 Worker/子进程，Worker 故障时不得回退主线程的规则。
anchors:
  - server/lib/worker-runtime/
  - server/lib/diff-worker/client.ts
  - server/lib/diff-worker/compute.ts
  - server/lib/diff-worker/protocol.ts
  - server/lib/diff-worker/worker.ts
  - server/lib/diff-worker/client.test.ts
  - server/lib/diff-worker/worker.compiled.test.ts
  - server/lib/db-worker/pool.ts
  - server/lib/db-worker/database-identity.ts
  - server/lib/db-worker/scheduling.ts
  - server/lib/db-worker/read-scope.ts
  - server/lib/db-worker/worker-entry.ts
  - server/lib/db-worker/protocol.ts
  - server/lib/db-worker/domain-protocol.ts
  - server/lib/db-worker/domain-task-registry.ts
  - server/lib/fs-scan-worker/
  - server/db/worker-read.ts
  - server/lib/fs-scan-worker/__tests__/client-failures.test.ts
  - server/db/worker-read-adapter.ts
  - server/lib/compiled-worker.ts
  - server/lib/compiled-worker.test.ts
  - server/lib/compiled-worker.compiled.test.ts
  - server/lib/compiled-worker.bun.test.ts
  - server/lib/attachment-digest.ts
  - server/lib/attachment-digest-worker.ts
  - server/services/artifacts-codec.ts
  - server/services/artifacts-codec-worker.ts
  - server/services/artifacts-codec.test.ts
  - server/services/artifacts-payload.ts
  - server/lib/db-reader-readiness.ts
  - server/lib/db-reader-startup.ts
  - server/lib/compiled-worker.guard.test.ts
  - server/lib/worker-entry-settings.guard.test.ts
  - tests/worker-main-thread-fallback.guard.test.ts
  - server/lib/__tests__/db-reader-readiness.test.ts
  - server/lib/__tests__/db-reader-startup.test.ts
keywords:
  - WorkerPool
  - WorkerHandle
  - TaskQueue
  - TASK_QUEUE_FULL
  - WorkersUnavailableError
  - DB_READ_UNSUPPORTED
  - DB_READERS_UNAVAILABLE
  - DB_READERS_TIMEOUT
  - DATABASE_READ_UNAVAILABLE
  - NARRAFORK_DB_WORKER
  - NARRAFORK_DB_WORKER_CONCURRENCY
  - NARRAFORK_DB_WORKER_MAX_QUEUED
  - DB_READ_TASK_OVERLOADED
  - readQuery
  - FsScanWorkerUnavailableError
  - COMPILED_WORKER_ENTRIES
  - inlineFallback
  - Worker 隔离不可降级
status: draft
verified_at: 482f36a446696b67451929271e50157699cc3d61
---
# Worker 隔离

重活（数据库读、目录扫描、编译、diff 等）交给 Worker 线程或子进程；任务一旦交给 Worker，Worker 出故障时任务失败，不会回到主线程重跑。

## 关键规则
- 共享运行时 `server/lib/worker-runtime/`：`WorkerHandle` 管资源所有权，`close()` 幂等，成功关闭意味着真正观察到退出，活着的线程登记在 `liveWorkerThreads()` 供[内存诊断](memory-diagnostics.md)列出（`lifecycle.ts`）；`TaskQueue` 做有界准入（总数/字节/每键配额，`short`/`normal` 两类；带键的等待者按最久没轮到的组先放行，不带键的作为一组参与轮转，队首不带键时保持先进先出；没有活动也没有排队的组会被忘掉，再回来时排在刚轮到的组前面、在等得更久的组后面，所以来回进出的组插不了队；`laneCapacity` 给命名通道设同时运行上限，通道满了这类任务在原队列里等，其他任务照常放行；通道里的任务单独轮转，同一个组的普通任务不占它在通道里的轮次），队列满、超时、关闭分别以 `TASK_QUEUE_FULL/TIMEOUT/CLOSED` 拒绝（`queue.ts`）；`WorkerPool` 在队列之上做 Worker 复用（默认空闲 60 秒）、取消与耗时统计（`pool.ts`）；`retireIdle()` 只停空闲线程并等到真实退出，不关闭准入（测试用来清理复用的线程）。`retireAll()` 还把忙碌线程标为过期：空闲的立即停，忙碌的在任务结束后停、不再借出，准入照常（池跨热重载存活时，用它丢掉加载了旧代码的线程）。
- 复用约定（`reuse: true` 的池）：只有干净完成的任务把线程还回池；适配器在任何错误、协议违规、取消或超时后把 `closed` 置真，`WorkerPool` 随即退役该线程并等待退出。空闲线程 `unref()`，运行时 `ref()`，不让空闲池拖住进程退出。按此复用的有：模型历史（空闲 60 秒）、编辑器文档任务、附件摘要、分享 HTML 预览、本地 glob、历史 Write 参数流（各 30 秒）。编辑器 `raw-seal`（借用 FD）仍用 `fresh` 独占线程；gen-ui 编译（隔离不可信输入）与 git 暂存列表仍为每任务一个线程。
- 数据库域流（`composerDocument`、`toolDetailSnapshot`）经 `runTrackedPooledStreamTask` 借用 `pool` 画像的可复用读线程：所有帧 ACK 且快照已释放、终止回复的字节数与块数也和已收到的一致（`onResult` 在读线程结算前校验）才还回池；任何错误回复（含 `SQLITE_BUSY` 这类普通 SQLite 错误）、终止回复不符、取消或超时都退役该线程，`released` 只等待被退役线程的真实退出（`db-worker/pool.ts`、`worker-read.ts:consumeReadDomainTask`）。
- 主读池准入（`db-worker/scheduling.ts:readSchedulingConfig`）：固定留 1 个读线程给短读（认证读、`readerProbe`），其余都给普通读。排队按截止时间等待：`readQuery` 默认 30 秒、池任务默认 120 秒，到时抛 `DbReadTaskTimeoutError`；个数上限默认 1024（`NARRAFORK_DB_WORKER_MAX_QUEUED` 可设 0–1024，四分之一留给短读），只是内存兜底，真正的约束是 8 MiB/6 MiB 的排队字节预算。上限 64 时，一次同时启动很多子代理的突发会立刻得到 `DB_READ_TASK_OVERLOADED`（"Database read worker queue is full"），而这些读几毫秒就能排完。
- 主读池公平性：叙述者工作（`withNarratorWorkAdmission`）把读放进 `narrator:<根会话>` 读范围（`db-worker/read-scope.ts`），同一个团队的父子会话共用一个范围；主池按范围轮转，每个范围最多排 256 个（不超过总上限），超出只拒这个团队。页面请求和后台读不带范围。已知的长读（回忆、历史分页、显示分页、块回填切片、分块与领域流读，见 `scheduling.ts:isLongReadTask`）走主池里的 `long` 通道，最多同时占“普通线程数 − 1”个线程（至少 1 个）；它们和其他读在同一个队列里排队，总数、字节和每个范围的上限都照算；存储扫描不算长读，它按普通线程数分片是有意的。
- 整表统计用独立的 `scans` 画像（`runScanReadTask`，`readQuery` 的 `scan: true`）：自己的 1 个读线程，最多排 64 个，不占主读池的线程和队列；`readQuery` 用语句和参数作 `dedupeKey`，同时到达的相同统计共用一次执行。现在只有用量统计用它（`services/usage-history-service.ts`）。
- 数据库读：`readQuery`（`server/db/worker-read.ts`）把 Drizzle 查询交给 `lib/db-worker/` 的只读池执行。注释与实现一致：任务派发之后失败就向上抛，不会在主连接上重跑同一查询。
- 读数据库身份的解析（`server/lib/db-worker/database-identity.ts`）：`getReadDatabaseIdentity` 用 `realpathSync.native` 把库路径规范到同一身份，解析结果按路径缓存，普通读任务派发不再每次走同步文件 IO；`assertDbReadersReady` 探针传 `{ refresh: true }` 重新核实，`resumeReadDatabase` 先刷新上一代再清空缓存，所以符号链接被换目标后下一次查找会重新解析；`peekReadDatabaseIdentity` 仍是纯状态查询，不碰文件系统。
- 每个读线程都各有一份代码和 SQLite 页缓存，所以要保持轻：入口的模块图不能带 npm 包（`module-boundary.test.ts` 检查；要校验的数据作为文本带回主线程校验，如 `execution-policy-query.ts` 的 `registrations`），页缓存上限 4 MB（主连接是 16 MB）。在 Bun 1.5 源码运行下，一个刚启动的读线程约占 6 MiB。
- 热路径上形状固定的查询用 `readQueryTemplate`：每个连接只编译一次，之后只填参数；第二个参数 `source` 给定时连查询对象也不再重建，数据库可能换掉的调用点（如 `narrator-acl.ts`）不要给。PG 与主连接上的读仍走 `readQuery`。
- 派发前才判断「兼容」：内存库、事务内（需要看到未提交数据）等来源在 `executionPolicy: "compatible"` 下仍用主连接；`"worker-required"` 遇到这些来源直接抛 `DB_READ_UNSUPPORTED`（`worker-read.ts:inlineReason/requireSupported`）。需要隔离的调用点应使用 `worker-required`，如 `http-dispatcher.ts` 的 WS 升级读用户。
- Worker 池被禁用（`NARRAFORK_DB_WORKER=off`、并发为 0、池正在关闭/升级）时 `workersDisabled` 给出原因，调用方得到 `WorkersUnavailableError`；多个服务用它拒绝而非本地执行（如 `services/narrator-messages.ts`、`tool-edit-preview.ts`）。默认并发为 CPU 数夹在 2–8（`DB_READ_DEFAULT_MAX_CONCURRENCY`），可由 `NARRAFORK_DB_WORKER_CONCURRENCY` 覆盖（`db-worker/pool.ts:getConfiguredConcurrency`）。
- 读线程启动失败：普通读最多等一个线程启动 30 秒（`DB_WORKER_POOL_READY_TIMEOUT_MS`，不超过这次读自己的截止时间）。启动超时说明机器或主线程正忙，只让这一次读失败，不计入停用；只有线程真的起不来（入口缺失、启动时抛错或退出）连续两次，才以 `worker_unavailable` 停用主池的普通读，由就绪门重新探测时恢复，恢复不等健康的线程退出。有空闲的已就绪线程时先用它，不在空槽位里另起新线程（`worker-runtime/pool.ts:availableCell`）。
- 目录扫描：`lib/fs-scan-worker/client.ts` 并发 4、就绪超时 5 秒、总超时 15 分钟；Worker 不可用时抛 `FsScanWorkerUnavailableError` 并进入 5 秒冷却，冷却内的请求同样失败，绝不在服务线程遍历目录。编译产物会依次尝试候选入口，但已派发的扫描不会换入口重放。测试 `client-failures.test.ts` 覆盖创建失败、运行失败、冷却、取消、队列满。
- 读 Worker 就绪门（`lib/db-reader-readiness.ts`）：认证读只走短读 Worker 池、不回主线程，所以启动时探测池一次（超时 30 秒，失败码 `DB_READERS_UNAVAILABLE`/`DB_READERS_TIMEOUT`）；之后 `requiresDatabaseReaders` 判定的路径（`/api`、`/ws`，但 `/api/health`、`/api/gracefully_shutdown` 和少数只读的品牌/许可证 GET 除外）在池不可用时返回 503 `DATABASE_READ_UNAVAILABLE` + `Retry-After: 5`，而不是让每个请求各自失败；PostgreSQL 后端恒为 `not-required`（`http-dispatcher.ts`）。`createDatabaseReaderStartup`（`db-reader-startup.ts`）在就绪前每 5 秒重试，就绪后才执行 `initialize`（`main.ts` 把数据库启动任务挂在它上面）。
- `/api/health` 带出 `databaseReaders` 状态，读者不可用时返回 503 且 `status: "not_ready"`，所以监控能区分“进程活着”和“读池坏了”（`http-dispatcher.ts`）。
- 编译产物里的 Worker：入口必须登记在 `COMPILED_WORKER_ENTRIES`（相对 `server/`，以注册表和显式 owner 清单为准），构建脚本展开它作为额外入口；`new Worker` 的路径不会被打包器跟踪，漏登记就进不了二进制。`compiledWorkerSpecifiers` 只对 `./<路径>.js`、`./server/<路径>.js`、`./<文件名>.js` 三个虚拟路径按序用 `existsSync` 查找，把首个命中的候选提前，不枚举嵌入文件。小型编译图和完整应用的根可能不同，不能仅凭主入口推断。未命中时仍按原顺序尝试；连接层按原生接口和候选列表缓存成功入口，启动失败须确认退出后才换候选。源码运行只有相对 `import.meta.url` 的一个候选；Windows 的 `~BUN` 虚拟根在探测和 Node Worker 构造时都用正斜杠字符串而不是 URL（`lib/compiled-worker.ts`）。
- Worker 入口不得加载设置单例 `server/lib/settings/index.ts`（静态或动态 import 都不行）：它在所在线程里建数据目录、读 settings.json 并可能回写迁移、建提供商密钥库，曾让引入它的一次性 Worker 启动要 120–145 ms、约 22 MB，且每个 Worker 各持一份服务端不会更新的设置副本。Worker 需要的值由父线程放进任务或 `workerData` 传入（如磁盘安全阈值 `diskSafety`）；共享模块里只有纯计算的部分要拆出来给 Worker 用（`local-path-identity.ts`、`revert-selection-completeness.ts`）。守卫 `server/lib/worker-entry-settings.guard.test.ts` 对 `COMPILED_WORKER_ENTRIES` 逐个 `Bun.build` 求依赖图（含动态 import，包外置），碰到设置模块就报出整条 import 链。
- 模型选项专用 Worker 也登记在编译入口，owner 为 `lib/model-options.ts`：只在菜单实际需求时构建紧凑代际索引，批传输/ACK 背压与队列/时间/字节预算见[来源组与模型列表](../agent/model-catalog/sourcing.md)，创建/运行/预算失败不得回主线程重新计算。
- 持有主库连接的 Worker（只读连接、ATTACH 主库的、只开 `query_only` 的都算），用 `closeConnectionBeforeExit`（`server/lib/worker-runtime/close-connection.ts`）结束：先让它关掉连接并等回执或自行退出，最多 2 秒，再终止。否则 Bun 在线程退出时做 TRUNCATE 检查点，拿着主库写锁直到拷贝和 fsync 完成，主线程的写入会报 `database is locked`。只读连接写不了数据页，但一样拿锁；SQLite 在 Windows 上会把被拒绝的写入重试十次，共约 1.4 秒，锁一直不放。Worker 里要用 `close(true)` 关：`close()` 之后只要还有一条没 finalize 的 `prepare()` 语句，连接就留到线程退出。没按时关掉连接的 Worker 在终止期间以 `<名字>:exit` 出现在写锁诊断里。数据库读池、模型历史 worker（都是空闲 60 秒退出）、前缀快照 worker（空闲 30 秒）和搜索索引 worker（空闲 60 秒）都走这里；token 重算 worker 用自己的 `close` 请求关；WAL 检查点线程只在 VACUUM 和关闭前后终止，那时本来就要做 TRUNCATE。由 `close-connection.test.ts`、`reader-exit-lock.test.ts`、`model-history-lifecycle.test.ts`、`narrator-prefix-snapshots.lifecycle.test.ts` 和 `block-index-worker.test.ts` 钉着。
- WAL 检查点线程（`db/wal-checkpointer-worker.ts`）是常驻单 Worker，不走 `TaskQueue`/`WorkerPool`（编译入口守卫里有豁免）。它挂掉时也不回主线程：WAL ≥ 128 MiB 时由一个短命子进程跑一次 PASSIVE 兜底（有超时、同一时刻一个），详见[主线程性能规则](main-thread.md)。这个线程也负责定期刷新查询计划的统计；线程没起来时这次刷新跳过。
- SQLite 手动完整性检查使用单独的只读子进程。扫描本身不设截止时间，按任务 ID 取消或关服时才要求提前退出，必须确认退出后才能接新任务；输出超限则中止并报告无法判断。见[实例锁、完整性与重启恢复](instance-recovery.md)。
- 守卫测试 `tests/worker-main-thread-fallback.guard.test.ts` 用 AST 扫描 `server/frontend/shared/scripts` 等目录（跳过测试文件）：已退役的 `inlineFallback` 等标识不得回到生产代码；Worker 客户端不得 import 或调用重活实现；ORM Worker 错误路径不得执行原查询；大纲 Worker 的 catch 里不得调用 `inlineValues`；脑图冷缓存只用占位而不在 UI 线程测量；Monaco 在暴露编辑器服务前装上严格失败边界；并检查 CLAUDE.md 里该规则的措辞仍在。
- Recall 的 PG 原始 TEXT 正文/工具 JSON 使用 `db-worker/recall-pg-projection-client.ts` 隔离投影，不在服务线程解析大 JSON，也不通过 jsonb 转换丢失 codec 可保存的转义字符。准入限制并发 2、排队 0，先准入再读有界源；取消/超时若 SQL 尚未结束，配额持续保留到 SQL settle 与 Worker exit 都确认，故障不在主线程重算。该读路径不改变现有 PG 写入/生成列表达式的字符约束。 SQLite 侧 Recall 的会话、原文、工具页、`recallToolCallList` 与 `recallOverview` 都是 `domain-protocol.ts` 登记的 worker-required 领域读（入参在协议里逐字段校验）；PG 侧凡是带 `recall_summary_input` 的查询（会话工具摘要、`list_tool_calls`、overview 的提问/提交锚点）都经该投影 Worker 解析工具输入。
- 默认交流视图复用 `recallConversation` 领域读，内部 `dialogue` 只接受布尔值，方向和工具字段选择使用与工具入口相同的 `RECALL_DIRECTIONS`、`RECALL_TOOL_PARTS`；有界扫描即使未找到发言也返回可续读边界。关联引用原文通过原有 `recallMessage` 端口读取，不在主线程解码消息正文。
- 服务端共用差异池（`lib/diff-worker/client.ts`）：[知识库](../kb/knowledge-base.md)的展示与合并、[StructSed、Write/Edit](../agent/tools/file-tools.md) 与文件写入行数统计使用同一惰性 `WorkerPool`。并发 2，排队最多 16 项、32 MiB（UTF-16 估计加固定开销），单任务文本最多 400 万字符，回复 JSON 最多 16 MiB；空闲 30 秒回收。排队、启动与计算共用最长 5 秒的截止时间；取消或超时先通知调用方并请求停线程，实际退出前仍占名额，不能再借出。`diffWorkerStats()` 给出池状态与上次完成任务的分段耗时。`NARRAFORK_DISABLE_DIFF_WORKER=1` 禁用新任务；创建、启动、计算或协议失败不在主线程重算。`main.ts` 关服时关闭准入、终止任务并等退出。
- [产物](../collaboration/sharing.md)编解码池（`services/artifacts-codec.ts`）负责快照 JSON 编码、组件包按字节摘要拆分和校验重组、内容与源码清单解析和画布 HTTP JSON 投影，先按闭合结构校验，再按分享策略检查私有组件库。按用户或已校验链接在提交给池前最多等 3 秒，至多 8 个等待者；池并发 2、内部队列最多 4 个任务且不超过 64 MiB，单任务含排队与启动最多 10 秒，线程空闲 30 秒回收；失败、超时或关停不在主线程解析重试。`artifacts-codec.test.ts` 注入创建、运行、超时和关闭后的拒绝。
- 其他使用 `WorkerPool` 的地方：gen-ui 编译、git 行统计、大纲文本编辑、编辑器文档任务、前缀快照、历史重写、token 重算等（`grep WorkerPool server`）。
- 其他隔离形态：只读完整性探测与快照构建用独立子进程，在 `server/index.ts` 中于 `./main` 之前分流；启动状态页用 Worker 线程。
- 发送附件的稳定 SHA256 由 `attachment-digest-worker.ts` 计算，客户端限制并发、排队、字节、超时和取消；上传 stage 保存摘要以便已消费后的提交对账。Worker 创建、就绪、执行、退出、禁用或超时失败均明确失败，不在 HTTP 主线程重算；入口也登记到编译清单并有真实编译产物测试。

## 从哪读起
- `server/lib/worker-runtime/pool.ts`、`queue.ts`、`lifecycle.ts`：通用运行时。
- `server/db/worker-read.ts` 与 `server/lib/db-worker/pool.ts`：数据库读路径。
- `server/lib/fs-scan-worker/client.ts`：「失败即失败」的客户端范例及其测试。

## 改它时
- 新增 Worker：入口文件登记进 `COMPILED_WORKER_ENTRIES`，spawn 走 `compiledWorkerSpecifiers` 与 `WorkerHandle`（原生构造器只允许在 Handle 内）；`server/lib/compiled-worker.guard.test.ts` 逐名比对入口注册表与独立的 owner 覆盖清单，并验证唯一性、条目文件存在、构建脚本展开注册表及不得在别处直接构造 Worker；不以易在并行合并时过时的固定数字替代逐项覆盖。
- 新增 Worker 客户端：失败要明确抛错或进入冷却，不得在 catch 里调用原任务实现；`tests/worker-main-thread-fallback.guard.test.ts` 会扫描并拦下退役的回退标识；还要像 `fs-scan-worker/__tests__/client-failures.test.ts` 那样补创建/运行/超时/禁用的故障注入测试，并断言原任务没在主线程跑（CLAUDE.md 要求）。
- 新增数据库读任务：走 `readQuery` 或 `lib/db-worker/` 的域任务注册；需要隔离的调用点传 `executionPolicy: "worker-required"`；不要在 `worker-read-adapter.ts` 之外碰 Drizzle 私有字段。
- 改读池就绪逻辑：`db-reader-readiness.test.ts`、`db-reader-startup.test.ts`；`requiresDatabaseReaders` 的放行名单变动要同步 `http-dispatcher.ts` 的行为。改数据库读身份解析：`server/lib/db-worker/__tests__/database-identity.test.ts`（一次解析、`refresh` 重新解析、恢复后重解析别名）和 `reader-lifecycle.test.ts`（读任务派发不解析路径）。

## 相关
- [主线程性能规则](main-thread.md)
- [启动与进程](boot.md)
- [HTTP 路由与 WebSocket](http-ws.md)：读池不可用时的 503。
