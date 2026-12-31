---
id: data.schema
title: 表结构与 Drizzle
summary: schema.ts、relations、主键与 ID 约定。
anchors:
  - server/services/narrator-context-blobs.ts
  - server/services/narrator-context-blobs-backfill.ts
  - server/services/narrator-runtime-counters.ts
  - server/services/narrator-activity-touch.ts
  - server/services/narrator-activity-stamp.ts
  - server/db/offline-connection.ts
  - server/db/schema.ts
  - scripts/generate-postgres-schema.ts
  - server/db/postgres-schema.ts
  - scripts/lib/__tests__/check-postgres-schema-parity.test.ts
  - server/db/relations.ts
  - server/db/index.ts
  - server/db/ensure-columns.ts
  - server/db/connection.ts
  - server/lib/id.ts
  - server/db/type-level-claims.probe.ts
  - server/db/alias-selector-backfill.ts
  - server/db/immediate-transactions.ts
  - server/db/statement-reuse.ts
  - server/db/sql-text-builder.ts
keywords:
  - narrator_runtime
  - schema.ts
  - sqliteTable
  - relations.ts
  - generateId
  - generateShortId
  - nanoid
  - ensureColumns
  - openDatabase
  - busy_timeout
  - WAL
  - foreign_keys
  - postgres-schema.ts
  - tablesFilter
  - db 句柄
  - bun:sqlite
status: draft
verified_at: ad239d84a582cd76d099627e43c369f2fde1c6fd
---
# 表结构与 Drizzle

SQLite 表结构的唯一来源是 `server/db/schema.ts`（Drizzle `sqliteTable`，目前 161 张表）；关系在 `relations.ts`；`db/index.ts` 把两者交给 `drizzle({ client, schema })`，导出 `db`（Drizzle）和 `sqlite`（原生 `bun:sqlite` 句柄）。

## 关键规则
- 主键是文本：多数表 `id: text("id").primaryKey()`，值来自 `server/lib/id.ts:generateId`（nanoid，默认 21 字符）；`generateShortId` 默认 8 字符。部分关联表用复合主键（`primaryKey({ columns: [...] })`）。
- `api_requests.upload_ms` 与 `gateway_receive_ms` 分别是[本地发送、网关接收耗时](../agent/usage.md)。两项都可为空，旧快照导入时保留 NULL，不能由 `ttft_ms` 与 `decode_ms` 推导。
- `narrator_questions` 按 origin 区分普通问卷与 `input_request`。新表单有 `assigned_user_id`、`assignment_version`（默认 1）、`submission_id`，原工具调用唯一索引仍负责防重放。[管理员 ZIP](portability.md) 只对本次新增的本人普通会话按已核实的待答定义重建责任关系，不复制执行凭据，也不凭历史工具 ID 恢复。清理调用时按外键级联。
- FTS5 虚拟表不在 Drizzle schema 里，由 `fts.ts` 单独管理；`drizzle.config.ts` 用 `tablesFilter: ["!*_fts*"]` 把它们排除出迁移生成。
- 可写主库连接只能经 `connection.ts:openDatabase` 打开：设置 WAL、`synchronous=NORMAL`、`foreign_keys=ON`、`busy_timeout=250`（刻意很短，锁冲突交给应用层重试）、`wal_autocheckpoint=1000`、`journal_size_limit=64 MiB`（生产主连接随后由 WAL 检查点线程改成 0，见[主线程性能规则](../platform/main-thread.md)），并在测试进程里拒绝打开真实 `~/.narrafork` 库（主库和旁边的前缀快照、搜索索引文件都算，`assertNotRealDatabaseInTests`）。
- 服务进程之外写主库的运维工具（`db/migrate.ts`、`server/scripts/repair-plugin-authority.ts`）经 `db/offline-connection.ts:openOfflineDatabase` 打开：先拿数据目录的实例锁（`lib/instance-lock.ts:acquireInstanceLock`，与服务启动时同一把），活着的服务持锁时抛 `LiveServiceHoldsDatabaseError` 拒绝写，写的期间服务也起不来，进程退出时释放；陈旧锁照服务启动的规则清掉，`NARRAFORK_FORCE_UNLOCK=1` 可强行接管。`server/scripts/approve-all.ts` 是运行中服务的 HTTP 客户端，不拿锁，它每轮只经 `openDatabase` 写一条短期 `auth_sessions` 行并立即关闭连接。
- 主库写事务默认 `BEGIN IMMEDIATE`（`immediate-transactions.ts`）：`openDatabase` 给原生连接装上，`index.ts:createMainDb` 给 Drizzle 句柄装上。原因是延迟事务先读后写时，只要别的连接在中间提交过，第一次写就直接报 `SQLITE_BUSY_SNAPSHOT`，`busy_timeout` 管不到；IMMEDIATE 在 BEGIN 时拿写锁，冲突在那里走 busy handler。只读又想要普通快照的事务可显式用 `.deferred()` 或 `{ behavior: "deferred" }`；嵌套事务照旧是 SAVEPOINT。默认调用（原生 `conn.transaction(fn)()`、Drizzle `db.transaction`）抛出的锁错误不在 `withDbRetry` 尝试里时会被计数并记限流日志（`lib/db-busy.ts:recordDbLockError`，见[主线程性能规则](../platform/main-thread.md)），然后原样抛出。
- 主连接上的 Drizzle 复用编译好的语句（`statement-reuse.ts:withStatementReuse`，由 `index.ts:createMainDb` 装上）：同一句 SQL 在一个连接上只编译一次，超过 `STATEMENT_CACHE_SIZE` 句时淘汰最久没用的。只复用语句，不缓存结果行；表结构变化后 SQLite 会自己重新编译。`db.session.client` 和 `$client` 仍是真实连接，读工作线程靠它们取文件路径。共用的语句不能用 `iterate()` 边读边交错执行。测试要看主连接执行了哪些 SQL 时用 `tests/sql-spy.ts:spyOnSql`，只盯 `prepare` 会漏掉 Drizzle 的查询。
- Drizzle 拼 SQL 文本用的是 `sql-text-builder.ts` 的实现（`index.ts` 加载时由 `installSqlTextBuilder` 换掉 `SQL.prototype.buildQueryFromSourceParams`），输出和 Drizzle 自带的逐字相同，只省掉重复的类判断和逐层拷贝。升级 `drizzle-orm` 时要对照它的 `sql/sql.js` 检查这个函数有没有变，由 `sql-text-builder.test.ts` 两边对跑钉着。
- `ensure-columns.ts:ensureColumns` 在迁移后按 schema 补缺失列，兜底迁移历史与实际库分叉的情况。补列时只写默认值；某列的迁移若还要为旧行推导数据，就把同一条语句登记进 `BACKFILL_ON_ADD`，补列后紧接着执行一次（目前是 `narrator_tool_calls.output_cleared` 的 `TOOL_OUTPUT_CLEARED_BACKFILL_SQL`），失败只记日志不阻塞启动。
- 改 schema 必须同步 `data-portability`（`SNAPSHOT_TABLES` / `copyTable` / `clearData`），见 [数据导入导出](portability.md)。
- 本机工作树退役表 `narrator_worktree_retirements` 按 `operation_id` 唯一标识一次操作，`(device_id, worktree_path)` 唯一。`phase` 为 `prepared` / `dispatching` / `git_removed`，`recovery_json` 记录原登记、团队项关联版本、需自动收尾的隔离工作项 ID、端口与布局；它和检出身份证据 `evidence` 合计不得大于 256 KiB。不设会随原登记或团队项删除的外键，不保存授权；事务撤登记、恢复及冲突处理见 [会话 worktree](../git/worktrees.md)。
- `narrators.title_slug` 存 `slugifyTaskAlias(title)`，`alias_selector` 存持久化的 `subagent-alias:`。两列可空；空字符串表示已检查且没有值。旧行由 `alias-selector-backfill.ts` 在启动时补上。导入时插入和覆盖的行按当前 title 与 traits 重算，其余 NULL 行再补。
- `narrators` 上的 `*_override` 三态列（如 `compact_use_primary_model_override`，NOT NULL 默认 `inherit`）表示会话对实例设置的覆盖；新增这类列要带默认值，旧快照导入时才不会失败。
- `narrator_communication_nodes` 单独记录通讯父节点、原始父节点和版本，不改写会话的历史父节点或生命周期控制者；`narrator_communication_peers` 以规范排序的端点对记录一条精确的双向联系，不传递可达性，也不授予 ACL。
- PG 的 `server/db/postgres-schema.ts` 是由 `scripts/generate-postgres-schema.ts` 从本文件转译出的生成物，用同一可执行文件的 `bun fmt` 格式化声明，覆盖清单保留严格 JSON；生成文件不可手改；`scripts/check-postgres-schema-parity.ts` 检查两边一致。增删列时同步更新 `check-postgres-schema-parity.test.ts` 的总列数及对应表断言。
- 迁移文件不手写，流程见 [迁移](migrations.md)。
- `type-level-claims.probe.ts` 是一份纯类型层面的反例（异步回调能通过 `=> T` / `=> void` 的包装签名），配合 `transaction-atomicity-contract.test.ts` 说明类型系统挡不住事务回调里的 async，该约束靠 `transaction-atomicity-contract.test.ts` 守。

## 加一个字段的步骤
1. 改 `server/db/schema.ts`（SQLite 是唯一来源，见上文；关系变化再改 `relations.ts`）。不要手改 `drizzle/`，见 [迁移](migrations.md)。
2. 运行 `bun run db:generate` 生成 SQLite 增量迁移，再 `bun run db:migrate`（流程与资产检查见 [迁移](migrations.md)）。
3. 重新生成 PG schema：`bun scripts/generate-postgres-schema.ts`，再 `bun run db:generate:pg --name <name>` 生成 PG 增量迁移；`scripts/check-postgres-schema-parity.ts` 检查两边一致（见 [PostgreSQL 后端](postgres.md)）。
4. 核对数据导入导出（见 [数据导入导出](portability.md)）：
   - 新表：加进 `snapshot-protocol.ts:SNAPSHOT_TABLES`，并在 `applyImport` 补 `copyTable`。
   - `copyTable` 按两库列交集拷贝：旧快照缺的新列导入后取默认值，快照里多出的列会丢。默认值语义不对、要从同一行其它列推出的列，登记进 `data-portability.ts:DERIVED_IMPORT_COLUMNS`。
   - 迁移要给旧行补数据（回填）时，同一条语句也登记进 `ensure-columns.ts:BACKFILL_ON_ADD`。
   - 新增 NOT NULL 且无默认值的列：旧快照缺该列，导入会失败；要给默认值，或拒绝旧版本快照。
   - 需要清空的数据：在 `clearData` 处理。

## 从哪读起
- `server/db/schema.ts`：全部表。文件头注释列了改 schema 时的导入导出检查项。
- `server/db/relations.ts`：Drizzle relations（只覆盖部分表）。
- `server/db/index.ts`：启动序列与后端选择（SQLite 或 PG）。
- `server/db/connection.ts`、`ensure-columns.ts`：连接参数与补列。

- `artifacts.id` 是交付文件和画布的永久 ID，`resource_key` 是发布位置的唯一查找键，`revision` 定位快照，`source_hash` 标识实际内容。`owner_user_id` 有独立索引，引用 `users.id ON DELETE SET NULL`。脱离来源后原所有者被删除时产物变成无主，`creator_id` 是历史署名，不能用它补齐。`kit_hash` 是可空的本机组件包引用（索引 `idx_artifacts_kit_hash`），不接受归档指定本机包。`narrator_questions.canvas_id` 的部分唯一索引限制每个画布只有一条 open；旧 `canvas_tool_call_id` 仍作历史来源证据，不能将它或提问调用的 `tool_call_id` 当作永久画布 ID。

## 改它时
- 加表或加列：只改 `schema.ts`，其余按上面「加一个字段的步骤」；迁移文件、`postgres-schema.ts` 都是生成物，不手改。
- 加表还要同步导入导出：`SNAPSHOT_TABLES`、`applyImport` 的 `copyTable`、`clearData`（`data-portability.test.ts` 等会拦住缺漏的一部分，不是全部）。
- 加外键：子列要有以它开头的索引（单列或复合索引的首列都行），否则删父行时 SQLite 对每个被删行全表扫描子表。已有更长的索引以同样的列开头时，不要再加只含前缀列的索引，它不服务任何新查询、只多一份写入；唯一索引、以及靠 `INDEXED BY … ORDER BY rowid` 按单列索引的 rowid 顺序翻页的索引（如 `idx_toolcalls_message`、`idx_question_events_question_rowid`）除外。文件历史表（`scripts/lib/file-history-repair-data-schema.ts:HISTORY_COLUMNS` 里的表）不能加部分索引，离线修复工具会拒绝。
- `server/db/__tests__/sqlite-backend-baseline.test.ts` 要求 schema 模块导出的表都是 SQLite 方言、迁移 journal 的 dialect 是 sqlite；schema 里混进别的方言的表定义会失败。
- 新写 SQLite 专有 SQL（`json_extract`、`MATCH`、`INSERT OR REPLACE`、PRAGMA 等）时，`server/db/sqlite-dialect-inventory.guard.test.ts` 会报出未登记的文件和能力；要么移植，要么在其 `DIALECT_INVENTORY` 登记。
- `tests/sqlite-template.ts:sqliteTemplateKey` 对 `drizzle/*.sql`、journal 和 `server/db/`、`server/db/backend/` 下非测试 `.ts` 取哈希来缓存测试库模板：改这些文件会自动重建模板，不需要手动清理。
- 不能破：SQLite 事务回调必须同步——`bun:sqlite` 的 `transaction(fn)` 在 `fn` 返回（即第一个 `await`）时就提交，async 回调会让后续写入落在事务外（`transaction-atomicity-contract.test.ts` 的契约，类型检查拦不住，见上）；`openDatabase` 的 `busy_timeout=250`（见 CLAUDE.md 主线程规则）；写事务默认 IMMEDIATE（`immediate-transactions.test.ts` 用两个连接复现读后写竞态来守），以及测试进程拒绝打开真实 `~/.narrafork` 库。
- `maintenance_jobs`：非块存储的一次性后台数据任务的游标（`job` 主键、`cursor`、`complete`）。本地维护状态，不进导出快照。目前有 `tool_output_cleared` 和 `narrator_context_blobs_v2`。
- 运行期计数窄表 `narrator_runtime`（`narrator_id` 主键，外键级联删除）：`model_history_revision` 由模型历史触发器（合同 v7）upsert，只在这里，没有窄行读作 0；`next_seq`、`message_version`、`message_count` 只在这里（SQLite 0281、PG 0098 先把宽表旧值回填进窄行再删列），三列可空，NULL 或没有窄行都读作 0。都是为了追加消息、流式写块时不重写宽表 `narrators` 的整行。宽表的旧列 `model_history_revision` 已随合同 v7 删除（SQLite 0282、PG 0099：先把非 0 旧值补进缺的窄行，已有窄行是当前值、保留；SQLite 还要先删 v6 触发器，因为触发器点名的列删不掉）。写一律走 `narrator-runtime-counters.ts` 的 upsert（`INSERT … SELECT … FROM narrators … ON CONFLICT DO UPDATE SET col = 由 COALESCE(窄行, 0) 算出的值`，PG 先 `FOR NO KEY UPDATE` 锁 narrators 行，与模型历史触发器同序），读一律 `COALESCE(窄行, 0)`（Drizzle 用 `messageVersionOf`/`messageCountOf`/`nextSeqOf`，原生 SQL 用 `messageVersionSql` 等）。不进导出快照（本地缓存键），导出时把窄行值写进快照 `narrators` 的同名列；清会话数据和清理墓碑会话时一并删。`updated_at` 和状态仍在 `narrators` 上，因为列表分页索引 `idx_narrators_variant_list` 要用。
- `narrators.updated_at` 的活动类写入限频：写块、工具结果、收件引用变化、投递回执这些只表示“有动静”的事件，走 `narrator-activity-touch.ts` 的 `touchNarratorActivitySync`（PG 侧共用 `narrator-activity-stamp.ts` 的条件），只有存的值比现在早 30 秒（`NARRATOR_ACTIVITY_TOUCH_WINDOW_MS`）以上才写，窗口内是空操作，也不会把值往回改。状态、标题、模型、设置、上下文这类真正改了会话本身的写入照旧精确写 `updated_at`。读方只把它当粗略活动时间（列表和搜索排序、带 id 兜底的游标、“最近 N 天”筛选），所以最多 30 秒的滞后不影响结果。
- 叙述者的大字段（系统提示词、上下文用量快照、字符缓存、上下文摘要）在侧表 `narrator_context_blobs`（`narrator_id` 主键，外键级联删除），不在宽表 `narrators` 上，免得每次计数/状态 UPDATE 都重写它们。`narrators` 上的同名旧列保留（删列会重建整表），TypeScript 名改为 `legacySystemPrompt` / `legacyContextUsageSnapshotJson` / `legacyContextCharCacheJson` / `legacyContextSummary`，只有 `services/narrator-context-blobs.ts` 和它的后台迁移碰它们。读：有侧行就用侧行（哪怕是 NULL，按侧行是否存在做 CASE，不用 COALESCE），没有才回退旧列；例外是摘要，读 `COALESCE(侧行摘要, 旧列摘要)`，因为摘要搬过来前建的侧行（0276 起）摘要是 NULL；对外的叙述者字段名与取值不变。关系查询（`db.query.narrators…`，含读 Worker）里 extras 的 `mapWith` 会被 Drizzle 重新别名时丢掉，JSON 字段要过 `decodeNarratorBlobJson`。写（调用方事务内）：先 `INSERT … SELECT … ON CONFLICT DO NOTHING` 用旧列值建侧行，再把旧列摘要补进摘要为 NULL 的侧行，再改给定字段，再把仍非空的旧列置 NULL。所有写摘要的地方（计划压缩、压缩定稿、清上下文、删压缩块、改压缩摘要、清边界摘要、分叉、子代理提取、会话导入）都走这套写法。创建、分叉、子代理、提取、网关和 ModelTrace 建叙述者都在同一事务写侧行。SQLite 的存量由 `narrator-context-blobs-backfill.ts` 后台按 rowid 每片 32 行搬（每 tick 50ms，游标在 `maintenance_jobs`，导入旧归档后重置）；PostgreSQL 在迁移 0093（摘要在 0095，排在 v5 触发器之后，不递增修订号）的自定义 SQL 里一次搬完。后台任务键为 `narrator_context_blobs_v2`，摘要搬过来后重新扫一遍。注意：搬完后旧版本程序只看得到空的旧列。

## 相关
- [迁移](migrations.md)
- [PostgreSQL 后端](postgres.md)
- [全文搜索](search.md)
