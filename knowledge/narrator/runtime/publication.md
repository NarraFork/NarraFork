---
id: narrator.runtime.publication
title: 输出发布
summary: publication、outbox、runtime-write：运行结果怎么持久化并对外发布。
anchors:
  - server/services/agent-runtime/publication.ts
  - server/services/agent-runtime/publication-outbox.ts
  - server/services/agent-runtime/publication-delivery-loop.ts
  - server/services/agent-runtime/publication-delivery-loop.test.ts
  - server/services/agent-runtime/publication-key.ts
  - server/services/agent-runtime/publication-result.ts
  - server/services/agent-runtime/publication-reader.ts
  - server/services/agent-runtime/runtime-write.ts
  - server/services/agent-runtime/postgres-runtime-publication.ts
  - server/services/agent-runtime/read-conflict.ts
keywords:
  - runtime_publication_outbox
  - runtimePublication
  - getRuntimePublicationService
  - runAtomicWrite
  - WriteConflictError
  - RUNTIME_READ_CONFLICT
  - publication-result
  - Await 消费
  - 终态通知
  - 发布槽位
  - source_after
status: draft
verified_at: 08c8a8e823a0141eb2c4cb31b096d8ddaad05a8d
---
# 输出发布

一个有投递目标的运行（后台 agent、bash 任务）结束时，终态不直接塞进接收方，而是先落进 outbox（`runtime_publication_outbox`），再按序转成接收方收件箱里的 `task_notice`。共享件归属：`runtime-write.ts`（原子写缝）与 `read-conflict.ts` 锚在这里，mailbox 与 outbox 都经 `runAtomicWrite`。

## 关键规则
- 身份：`PublicationRun = {producerKind(agent|bash), taskId, logicalRunId, recipientId}`；去重键为 `["publication", 种类, taskId, logicalRunId, 事件, 接收方]`（`publication-key.ts`）。事件为 started/completed/failed/timed_out/cancelled。
- outbox 行的 `dedupe_key` 每次写入都由行自己的五列推出（插入时生成，`commitIntent` 把 `event_kind` 与 `dedupe_key` 一起改），但这一列没有索引、表也不清理。所以按运行查 outbox 一律用这五列走唯一索引 `idx_runtime_outbox_event`：SQLite 用 `publication-outbox.ts:publicationOutboxEventWhere`（`startRun` 写 `source_after`、`persistResult` 读结果起点、`hasPendingSource` 探测），PG 用 `postgres-runtime-publication.ts` 里的 `outboxEventWhere`；收件箱 `narrator_buffered_messages` 仍按 `(narrator_id, dedupe_key)` 查，那里有索引。测试 `agent-runtime-publication-outbox.test.ts` 断言查询计划用了该索引。
- 槽位：启动时 `reserveRunSlots` 预留 `terminal`（有 started 通知则再加 `started`）；终态提交时占用预留槽并删掉 started 槽。没有可用的预留槽时：接收方仍存在则抛 `Publication requires a startup reservation`；接收方已删除（非 started 事件）则按 `duplicate` 处理。
- 槽位上限：每接收方 1000、全局 10000；超出返回 `full`，`reserve` 抛 `Task publication capacity is full`。
- 提交结果：`committed`；`duplicate`（收件箱已有同键、槽位已不是 reserved、终态已被 Await 消费，或接收方已删除）。
- 已被 Await 消费的终态：删除 outbox 中的终态行，把收件箱里同键通知置 `cancelled`，原因为 `Terminal result consumed by Await`；回执主键是四元组（种类、任务、运行、接收方）。该取消是良性跳过，其他 claim 错误照常失败（`mailbox-shared.ts:isAwaitedTerminalConsumption`）。
- 被动标记：outbox 列 `passive`（默认 false，SQLite 迁移 0277、PG 0094），由 `PublicationIntent.passive` 写入；转移时写进通知元数据 `passive: true`，`notifyTransfer` 与开始/取消通知一样不唤醒。只有重启结算的失败带它（`background-task-service.ts` 的重启扫描、`resumeDeferredWatches`，PG 的 `recoverStaleTask` 对 bash 行）：那是环境事件，不是叙述者需要立刻处理的结果，唤醒闲置叙述者只会白花一轮。持久服务在重启期间自己退出的通知仍唤醒（真实结果）。
- 转移（`transferNext`）：取接收方同种类 pending 中 `arrivalSeq` 最小者；接收方已删除则置 failed（`Recipient permanently deleted`）；收件箱通知容量满返回 `full`；否则写入 `task_notice` 并删 outbox 行。
- 接收方已删除的行（failed、pending，以及生产者也已不在的 reserved/started）没有别的删除路径（`collectFailed`、`failRecipient` 没有调用方），由 SQLite 的后台保留作业在闲置 1 天后清掉（见[只增表的保留清理](../../data/table-retention.md)）。
- 投递调度（`schedule`）：两个后端共用 `publication-delivery-loop.ts:createPublicationDeliveryLoop`。定时器每次处理一页（100 行），页非空且重试次数 < 5 则继续，退避 `min(50·2^retry, 1000)` ms；失败只记警告并重试。
- 同一时刻只有一次扫描：读页要等 Worker 或网络，扫描期间来的 `schedule()` 合并成扫描结束后立即再扫一次。读页之后才提交的意图靠这一次送达，不能丢掉这个请求；`stop()` 后正在跑的扫描照常结束，不再开新的，剩下的行留在 outbox 等下次启动。
- 待投递页的查询只编译一次：SQLite 用 `readQueryTemplate`（传 `db` 作 source），PG 用 Drizzle 的 `prepare`；首页用空字符串作游标，两页共用一条语句。
- 结果快照：终态文本存为消息 `publication-result:<logicalRunId>`（`disp` 角色），预览上限 12000 字符、64KB；`sourceResultRef` 指向实际助手消息或 `background_task:...`；读取按精确运行，不读 actor 的最新结果。解码体积上限 128KB，输出 12000 字符并附截断标记（`publication-result.ts`）。
- 原子写：SQLite 段必须同步，返回 Promise 会回滚并抛错；唯一约束冲突统一成 `WriteConflictError`，PG 的 40001/40P01/55P03 原样抛出由整段重试处理（`runtime-write.ts`）。
SQLite 段以 `BEGIN IMMEDIATE` 开启：段内先读再写，DEFERRED 时首次写要升级读快照，若 Worker 连接（前缀快照、token 重算）恰在其间提交，SQLite 立刻报 `database is locked`（`SQLITE_BUSY_SNAPSHOT`，不走 busy 等待）；IMMEDIATE 在 BEGIN 就拿写锁、按连接的短 busy_timeout 等待。嵌套在外层事务里时是 savepoint。
- 门面：`getRuntimePublicationService()` 按绑定的后端返回 PG 门面或 SQLite 异步包装；PG 未绑定队列时抛错，不回退 SQLite。`isRuntimePublicationUnavailableError` 仅把"未接线"视为可忽略。
- 读冲突：运行时注册、属主、策略来源任一变了抛 409 `RUNTIME_READ_CONFLICT`（`read-conflict.ts`）；同一文件的 `retryReadConflict` 供创建子代理和登记别名有限重试，并记录变化的字段。
- 重启回收的身份校验：`recoverStaleTask` 可带 `expected`（重启扫描时看到的行）；PostgreSQL 的终态 CAS 此时还要求 type、父叙述者、子代理、逻辑运行、工具调用、执行尝试号（及给出时的 backgroundKind、command）与扫描时一致，否则不动该行（`postgres-runtime-publication.ts:staleTaskIdentityMatches`，对应 SQLite 的 `assertRestartTask`）。不带 `expected` 时只校验 `status=running`。
- 旧版兼容：legacy 准入用 SQLite `rowid`（PG 用 `insert_seq`）与启动时捕获的边界判断"先于协议"的任务。

## 从哪读起
- `publication.ts:createRuntimePublicationService`（`startRun`、`persistResult`、`schedule`）、`getRuntimePublicationService`。
- `publication-outbox.ts:createPublicationOutbox`；`run.ts:finishRun` 是主要调用方。
- 测试：`publication-result.test.ts`、`awaited-terminal.test.ts`、`service-cancel.test.ts`、各 `*.pg.test.ts`。

## 改它时
- 发布操作两个后端各一份：`publication.ts` 与 `postgres-runtime-publication.ts`，事务内原语来自 `postgres-runtime-queue.ts`；改规则要两边同步。
- 新增事件种类要同时改 `PublicationEvent`、`publicationEvent()`、`commitIntent` 的校验与 `publicationEventFromDedupeKey`。
- 不要按 `dedupe_key` 查 outbox（全表扫描）；要么用上面的五列条件，要么先加索引（需要迁移）。改写 outbox 行的 `event_kind` 时必须同时改 `dedupe_key`，否则五列查询与去重键不再一致。
- `publication.ts`、`publication-outbox.ts`、`publication-reader.ts` 登记在 `server/db/sqlite-dialect-inventory.guard.test.ts`，新增方言用法须同步。

## 相关
- [收件箱与唤醒](mailbox.md)
- [调度与执行](orchestrator.md)
