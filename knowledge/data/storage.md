---
id: data.storage
title: 存储管理与清理
summary: 存储统计、数据库清理、VACUUM 维护窗口。
anchors:
  - server/routes/storage.ts
  - server/services/storage-service.ts
  - server/services/storage-scan-job.ts
  - server/services/storage/
  - server/services/database-cleanup-service.ts
  - server/services/database-cleanup-utils.ts
  - server/lib/db-worker/storage-cleanup-plan-query.ts
  - server/services/session-cleanup-job.ts
  - frontend/components/settings/SessionCleanupCard.tsx
  - server/services/storage-history-service.ts
  - server/db/backend/sqlite-maintenance.ts
  - frontend/components/settings/BlockBackfillCard.tsx
  - frontend/components/settings/DatabaseIntegrityCard.tsx
  - shared/database-integrity.ts
  - frontend/components/settings/DiskSafetyCard.tsx
  - frontend/lib/disk-safety-form.ts
  - frontend/components/settings/StorageRetentionSection.tsx
  - frontend/components/settings/StorageSection.tsx
  - frontend/routes/admin/storage.tsx
  - frontend/routes/settings/storage.tsx
  - server/routes/storage-history.ts
  - server/services/legacy-request-dump-cleanup.ts
  - server/services/storage-history-mutations.ts
  - server/services/storage-history-runtime.ts
  - server/lib/db-worker/storage-history-query.ts
  - server/lib/canvas-question-sql.ts
  - server/lib/db-worker/__tests__/module-boundary.test.ts
  - server/lib/db-worker/__tests__/storage-history-query.test.ts
  - server/services/__tests__/database-cleanup-workers.test.ts
  - server/services/storage-scan-queries.ts
  - shared/storage-categories.ts
  - shared/storage-retention.ts
  - server/db/legacy-request-storage.ts
keywords:
  - 存储空间
  - 存储统计
  - 数据库清理
  - VACUUM
  - /api/storage
  - /api/storage/scan/start
  - /api/storage/database/vacuum
  - /api/storage/database/history
  - DATABASE_VACUUM_UNSUPPORTED
  - storageRetention
  - toolCallPayloads
  - messageHistory
  - output_cleared
  - 保留天数
  - 自动清理
  - StorageSection
  - BlockBackfillCard
  - /settings/storage
  - 磁盘空间保护
  - /api/storage/disk-space
  - /admin/storage
  - invalidateStorageCache
status: draft
verified_at: 99a93604e22d567a8a76b3410c32d644a720d0b4
---
# 存储管理与清理

管理员在设置页查看各类数据占用、预览并清理历史会话和工具调用载荷、手动回收数据库空间；导入导出和清空在「数据迁移」页，完整性检查和锁诊断在「维护与诊断」页。全部是 admin 路由（`requireAdmin`），挂在 `/api/storage`。

## 关键规则
- `DatabaseIntegrityCard` 是独立于占用统计的 SQLite 完整性检查。仅管理员手动 `POST /database/integrity/start`（`mode: quick|full`），`GET /database/integrity/status` 查看当前或本进程最近的结果，`POST /database/integrity/cancel` 按 `id` 取消。打开页面只读状态，运行期间每 2 秒刷新，离开页面不停止检查。两种模式都读全库且不限时；PG 状态为 `unsupported`、写请求 501。损坏标记与离线修复见[实例锁、完整性与重启恢复](../platform/instance-recovery.md)。
- 修复标记无效时卡片显示 `verify`，建议完整检查而非恢复备份。数据库卷可用空间不足以保留 WAL 余量时停止检查，报告无法判断而非损坏。
- 页顶的「磁盘空间保护」卡（`DiskSafetyCard.tsx`）改 `settings.diskSafety` 的 `mode`、`warningFreeMb`、`blockFreeMb`，保存只提交改过的字段，立即生效。校验在 `frontend/lib/disk-safety-form.ts:resolveDiskSafetyDraft`：拒绝值不低于 `criticalFreeMb`（更低时服务端照样拒绝），提醒值不低于拒绝值；当前模式用不到的阈值不显示、不校验、不提交。服务端 schema 只管单个字段的范围，不管两者大小。剩余空间来自 `GET /disk-space`：用磁盘保护自己的探针（有缓存和时限的异步 `statfs`）量数据目录所在卷，保护关闭时也能读；读不到返回 `space: null`，不返回 0。探针和拦截规则见[文件写入](../files/write-queue.md)。
- 扫描按类别独立作业：`database`、`uploads`、`chatAttachments`、`shares`、`worktrees`、`treeSnapshots`、`requestRecordings`、`savedRequestRecordings`、`dormantIgnored`、`containers`（`shared/storage-categories.ts`）。每类有自己的槽和 abort；同类已在跑时返回当前状态而不叠加（`storage-scan-job.ts`）。路由 `/scan/start`、`/scan/status`、`/scan/cancel`。start/cancel 的 `categories` 收名字（`routes/storage.ts:parseStorageScanSelection`）：本服务器没有的类别（旧页面发来的已删类别，如 P5 删掉的 `coordinatorOutputs`）被丢掉，只剩这类名字时什么都不启动也不取消（不会变成「全部」）；格式不对仍 400。
- 数据库体积测量走 `DatabaseStoragePort`：SQLite 由 worker 执行分片扫描；后端不能测量就拒绝（`DatabaseStorageUnsupportedError`），不返回零值（`storage/database-storage-port.ts`、`storage/store.ts`）。
- SQLite 的 `database` 类别总量是整组文件：主库及其 `-wal`/`-shm`，加上主库旁前缀快照库 `narrafork-prefix-snapshots.db` 和搜索索引库 `narrafork-search-index.db` 各自的三个文件（`storage/sqlite-database-storage.ts`）。这两个库只用异步 `stat` 量大小，放在明细的 `prefixSnapshotStore`、`searchIndexStore` 里，不做 dbstat，也不计入 `categories`/`objectBytes`/`freelistBytes`（那些只描述主库）（`database-cleanup-service.ts:scanDatabaseBreakdown`）。前端在类别卡片的文件行后加「搜索索引 …」「前缀快照 …」，并在内容分布里各列一行（`StorageSection.tsx`）。清理前后的体积对比仍只算主库。
- 数据库清理目标只有三种：`archivedSessions`、`staleSessions`（默认 90 天）、`toolCallPayloads`（默认 180 天）。`/database/preview` 先预览，`/database/cleanup` 启动作业才执行（`database-cleanup-service.ts`）。
- 会话清理有阻断原因：运行中的终端、后台任务、非归档/非陈旧状态、近期活动、团队仍有活跃工作项（`database-cleanup-utils.ts:DatabaseCleanupBlockedReasonCode`）。
- 会话清理的预览和存储统计里的可清理数量，都在读 Worker 里读全部未删除会话并算出计划（`lib/db-worker/storage-cleanup-plan-query.ts`），只把完整的计数、会话 ID 和最多 10 条样本传回主线程，所以不随会话总数设上限。
- 预览分两步：页面先带 `statistics: false` 请求，立即得到准确的会话数和样本；再请求一次统计占用大小与消息等数量（最多 120 秒），没统计完也能确认清理。统计失败、超时或 ID（要删的会话加样本，含后代）超过 200,000 个时带 `statisticsUnavailable`，页面不显示这些数值。关掉对话框会取消统计。
- 会话清理是进程内的后台作业（`session-cleanup-job.ts`，同时只有一个）：`POST /database/cleanup` 返回 202 与 `{ started, job }`，已有作业在跑时 `started` 为 false 并返回那个作业；`GET /database/session-cleanup` 查进度或最近结果，`POST /database/session-cleanup/cancel` 在删完当前会话后停止。离开页面不影响它，回来由 `SessionCleanupCard` 接着显示。状态不落库：服务器重启后作业消失，已删的会话保持删除，剩下的可以重新清理。执行时在主连接上重新算计划，删每个会话前再复核一次。
- `toolCallPayloads` 走 `storage-history-service`：预览缓存 5 分钟（`PREVIEW_TTL_MS`），执行是异步作业（`/database/cleanup` 返回 202 与 job），而不是在请求里同步删。
- `POST /api/storage/database/vacuum` 是显式的服务级维护窗口：同步执行，期间普通 HTTP/WS/Agent 活动可能暂停。`vacuumDatabase` 在进程内维护锁下先暂停 token 重算与 model-history worker、排空读 worker 池、暂停 WAL 检查点线程，截断式 checkpoint，再 VACUUM，之后恢复。后端不支持回收时抛 501 `DATABASE_VACUUM_UNSUPPORTED`。
- 变更类操作之后调用 `storageService.invalidateStorageCache()`。
- 存储页不删工作树，只提示到会话的 Git 栏里删除（见[工作树](../git/worktrees.md)）；`/cleanup` 仍接受旧页面发来的 `worktrees`，什么都不做并返回 0。
- 孤儿上传目录清理（`storage-service.ts:cleanupOrphanedUploads`）：会话 ID 与“哪些会话的消息引用了图片”都在读 Worker 上按 ID 分页读取（每页 256，`worker-required`）；引用判断在 SQL 里做（`storage/upload-reference-predicate.ts:uploadReferencePredicate`，SQLite 用 json1、PG 用 jsonb），只有 owner ID 越过 Worker 边界。删目录前再按主键查一次会话是否存在（`narratorExistsNow`），分页读之后新建的会话保留目录。
- 聊天附件清理（`storage-service.ts:cleanupOrphanedChatAttachments`）：过期草稿的删除语句自带草稿条件（`message_id IS NULL` 且超期），读之后被消息认领的草稿不删，只删实际删掉的行对应的文件；房间目录删除前按主键复查房间（`chatRoomExistsNow`）；没有行的附件文件若仍在发布中（`isChatAttachmentPublishing`）或删除前查到已入库（`chatAttachmentRecordedNow`）则保留。
- 历史保留策略（`/api/storage/database/history`：`jobs`、`preview`、`cleanup`、`cancel`，请求体上限 8192 字节）有两个目标 `toolCallPayloads` 与 `messageHistory`（`shared/storage-retention.ts`），规则存 `settings.storageRetention.<target>`（`retentionDays` 1..36500 或 null，`autoCleanup` 默认关，没开时天数不删除任何内容）；设置变化会立即触发一次清理，所以 `StorageRetentionSection` 在打开自动清理或把天数改短时先确认，附上 `preview` 的数量，数不出来也能确认；`storage-history-runtime.ts:startStorageHistoryRetention` 启动自动清理并在设置变化时重新对账；实际改写在 `storage-history-mutations.ts`，不删除 refs 和执行回执，`Write/Edit/StructSed/GenUI` 的输入不被清除，因为旧版首次触碰文件的重建还要用（`retainsStorageReplayInput`）。
- 工具结果在旁表 `narrator_tool_outputs`（见[工具调用记录](../narrator/messages/tool-calls.md)）：数据库清理的「清空工具载荷」删旁表行、置空账本输入并把 `output_cleared` 置回 0；单条历史清理把清理标记写进旁表行。服务内部载荷清理的大小统计与预览样本通过 `toolOutputBytesSql` 取大小；候选按 rowid 每页最多 128 条，写事务按主键复核清理条件。
- 两套清理的候选与写入都保护未回答的 Canvas 请求创建凭证和当前展示证据。`canvas-question-sql.ts` 通过 `artifacts.tool_call_id` 与 `narrator_questions.canvas_id` 找当前展示；无资源绑定的旧请求用 `canvas_tool_call_id`。保留策略也跳过这些调用所在的消息。已答或已撤回不再阻止清理。
- 工具调用被清理的状态是显式列 `narrator_tool_calls.output_cleared`：`storage-history-mutations.ts` 在写入 `clearedToolOutput()` 标记的同时置 1，其它写结果的路径（结果落库、中断、重启恢复、重跑重置）和 `database-cleanup-service.ts` 的整列清空都把它置回 0，所以它始终等于「结果是清理标记」。读者一律用 `shared/narrator-blocks/retention.ts:clearedToolOutputSql()`（返回这一列），不探测结果内容；候选扫描（`lib/db-worker/storage-history-query.ts`）用它排除已清理的行。列出现前就清理过的旧行由删结果列的迁移（SQLite 0285、PG 0102）按旧列补标；`ensureColumns` 补列时执行 `TOOL_OUTPUT_CLEARED_BACKFILL_SQL`，按旁表行补标（见[表结构](schema.md)）。旧归档没有这一列时，导入按归档结果推导（`data-portability.ts:DERIVED_IMPORT_COLUMNS`）；有这一列时，导入写完旁表行后仍按结果把清理标记的调用补成 1（`copyImportedToolOutputs`），因为读者只信这一列，归档里过期的 0 会让工具详情露出清理时保留的输入。
- 旧的 `/database/preview`、`/database/cleanup` 在 `target=toolCallPayloads` 时转入同一套历史作业（`routes/storage.ts`），所以旧客户端也不会同步删。
- 区块回填：`GET /blocks/backfill`、`POST /blocks/backfill/pause`、`POST /blocks/projection`；前端 `BlockBackfillCard` 只在回填进行时显示。
- 启动时 `main.ts` 后台调用 `removeLegacyRequestDumpDirs`，删旧版遗留的 `request-dumps`、`malformed-request-dumps`、`token-repair-jobs` 目录（只用异步 fs）。
- 历史请求转储（迁移 0207 延后改写时保留的）单独由 `/database/legacy-request-dumps/clear` 清理。

## 从哪读起
- `server/routes/storage.ts`：全部端点。
- `server/services/database-cleanup-service.ts`：预览、执行、`vacuumDatabase`。
- `server/services/storage-service.ts`：非数据库类别的扫描与缓存。
- `server/db/backend/sqlite-maintenance.ts`：checkpoint / VACUUM 的 SQLite 实现。
- 前端：`frontend/components/settings/StorageSection.tsx`（路由 `/settings/storage`、`/admin/storage`）、`StorageRetentionSection.tsx`（保留策略）、`TableRetentionSection.tsx`（后台清理窗口，见[只增表的保留清理](table-retention.md)）、`BlockBackfillCard.tsx`；数据导入导出的卡片见 [数据导入导出](portability.md)。
- `server/services/storage-history-service.ts`、`storage-history-runtime.ts`、`storage-history-mutations.ts`：保留策略的作业、运行时与改写。

## 改它时
- 加一个扫描类别：`shared/storage-categories.ts`（类别键）→ `storage-service.ts` / `storage-scan-job.ts`（槽与 abort）→ 前端 `StorageSection.tsx` 展示；数据库内的分类在 `storage-scan-queries.ts` 的 `DATABASE_STORAGE_CATEGORY_KEYS`，那个模块只能被 worker 导入，不能碰 `server/db/index.ts`（文件头说明）。
- 加一个数据库清理目标：`database-cleanup-service.ts` + `database-cleanup-utils.ts` 的阻断原因码 + `routes/storage.ts` 的 zod schema；测试在 `database-cleanup-utils.test.ts`、`database-cleanup-teams.test.ts`、`database-cleanup-workers.test.ts`。
- 加保留策略目标：`shared/storage-retention.ts:STORAGE_RETENTION_TARGETS`、`settings.storageRetention.*`（`lib/settings/defaults.ts` 与 `index.ts` 的 patch schema）、`storage-history-service.ts`；测试 `routes/__tests__/storage-history.test.ts`、`settings-storage-retention.test.ts`、`storage-history-service.test.ts`、`storage-history-mutations.test.ts`。
- 任何会改变存储占用的变更之后调用 `storageService.invalidateStorageCache()`；全库扫描、清理和 VACUUM 都不能放到普通请求路径里（主线程规则）。
- PG 后端下统计与 VACUUM 必须保持明确拒绝（`DatabaseStorageUnsupportedError` / 501），不要改成返回 0。

## 相关
- [PostgreSQL 后端](postgres.md)：PG 下统计与 VACUUM 的行为。
- [数据导入导出](portability.md)
- [只增表的保留清理](table-retention.md)：系统表（审计、OAuth 凭证、运行记录、已删会话遗留行）的自动保留，窗口是单独的 `settings.tableRetention`，不经这里的历史保留策略。
