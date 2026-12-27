---
id: narrator.messages.blocks
title: 块存储
summary: narrator_blocks 块信封、块同步队列与回填。
anchors:
  - server/services/narrator-block-*.ts
  - server/services/narrator-body-*.ts
  - server/lib/narrator-bodies.ts
  - server/lib/narrator-body-length.ts
  - server/lib/db-worker/block-backfill-query.ts
  - server/services/__tests__/narrator-block-page.test.ts
  - frontend/lib/block-protocol.ts
  - frontend/lib/block-protocol.test.ts
  - shared/narrator-blocks/
keywords:
  - narrator_blocks
  - narrator_block_sync_queue
  - narrator_block_index_changes
  - narrator_block_backfill
  - narrator_block_assets
  - body_format
  - bodyRevision
  - narratorBlocks.write
  - narratorBlocks.read
  - narratorBlocks.compactJson
  - 块协议
  - 块格式信封
  - rows-only
  - syncEnvelope
  - syncTail
  - sealEnvelopeNow
  - settleStepText
  - patchReasoningState
  - flushQueuedSince
  - runSweep
  - fillBodies
  - insertEnvelope
  - writeEnvelopeBody
  - decodeBlockPage
  - assembledBodyLengthSql
  - rowsOnlyColumn
  - projectionVerdict
  - compact_pending
status: draft
verified_at: 99a93604e22d567a8a76b3410c32d644a720d0b4
---
# 块存储

信封（`narrator_messages` 行）的另一种存法：`body_format=2` 时，正文拆成 `narrator_blocks` 里的块行，`content_json` 只是投影；`body_format=1` 是旧式整体 JSON。读写正文的代码因此要同时认两种格式。

## 关键规则
- `narrator_blocks`：kind 为 input/output/reasoning/tool/context，phase 为 open/done/aborted/failed（`schema.ts:narratorBlocks`）。一个非 assistant 信封只有一个块（input 或 context），assistant 步骤里每个 provider item 一个块；`ordinal` 在条目打开时分配，可有空洞但不重排；`aborted` 只能用于 output/reasoning，input 必为 done；tool 块有 `wireId`（线上调用 id），其余没有。
- 一个信封的块行与 `content_json` 由 `narrator-block-sync.ts:syncEnvelope` 保持一致，行 id 在重写中保持稳定。同步模式 `streaming` / `sealed` / `keep`。
- 新信封格式：`newEnvelopeFormat()` 在 `settings.narratorBlocks.write` 关闭或没有块表时返回 1，否则启动同步扫描并返回 2。`rowsOnlyWrites()` 仅在 SQLite 且 `compactJson`、`write`、`read` 都开时为真，此时新块格式正文只存在块行里（rows-only）。
- 同步队列已核对实现：触发器把块格式信封的变更写入 `narrator_block_sync_queue`；写事务开头 `syncQueueMark()` 取队列最大 rowid，结束前 `flushQueuedSince(mark)` 同步并删除此后新入队的条目（`narrator-block-sync.ts`，`seq-floor-tx.ts:dbTransactionWithSeqFloor` 调用）；定时 `runSweep` → `drainQueue` 在限时预算内清其余积压。触发器本身的 SQL 未逐条核对。
- 检查点只写变化的块（P3f，设计文档同名节）：块格式（SQLite）的流式检查点不写 `content_text` / `context_chars_json`，第一个检查点把 `context_chars_json` 置 NULL 作为"平文欠着封口"的标记；`sealEnvelopeNow`（`patchStepMeta`、`sealStepBlocks`）调 `settleStepText` 补写两列并刷新上下文字符缓存，清扫对 30 秒无检查点仍欠着的消息兜底，启动恢复对仍有 `open` 块的消息与 `running` 回合的最后一条 assistant 消息补写。检查点只改了最后一项且块行确定就是改写前的正文（只存块行、事务开始时不在同步队列、无退役行）时，`syncEnvelope` 走 `syncTail` 只规划并写最后一个块；同样条件下封口是一条原地 `UPDATE`；按 id 的推理翻译走 `patchReasoningState` 只改那一行的 `state`。读最新一条 assistant 平文的读者（`getLatestAssistantTextAndId`、标题用的 `getRecentMessages` / `getEarliestMessages`）按 `STEP_TEXT_OWED_SQL` 把欠着的消息也选进来，并从正文取平文；其余情况回到完整路径；`blockSyncFastPaths.enabled = false` 关掉全部捷径（等价性测试 `narrator-block-sync-tail.test.ts`）。
- 搜索索引：块行因正文或工具账本变化时，`narrator-block-index.ts:queueBlockIndex` 在写事务内往 `narrator_block_index_changes` 记一行（块被删由触发器记；重新打开或清除用 `hideBlockIndex`，处理前就不再被搜到），由索引 Worker 按当时的块行算文本，写进独立的索引文件，见[全文搜索](../../data/search.md)。旧表 `narrator_block_index_queue` 只剩 0.11 及以前的版本会写，由触发器转记。
- 后台任务（`narrator-block-backfill.ts`，进度存 `narrator_block_backfill`，可暂停，仅 SQLite）：`convert` 给旧信封补块行并最后把它置为格式 2，`verify` 校验块行能还原存储内容并记入诊断，`reindex` 等索引文件填满（填的活由索引 Worker 干），三者按此顺序；`clear`（三者完成且开关生效时自动启动，跑完不再每次启动重扫）丢弃已验证信封的 `content_json` 投影，`restore` 把投影写回，供回滚。留下投影的写入（开关关闭期间的写入、`convert` 的产物、`restore`）在同一事务里用 `narrator-block-sync.ts:oweProjectionClear` 把 `clear` 重新打开并退回游标，新增这类写入也要调它。`verify`/`clear` 找候选没有索引，worker 按 1000 个 rowid 一段查，用完片预算就停（`block-backfill-query.ts:projectionCandidates`）。读由 worker 完成，主线程只在信封自读取后未变时才应用。
- 只存行信封的列由 `narrator-bodies.ts:rowsOnlyColumn` 决定：一般为 `[]`；compact 标记留 `[{type, status, attempts:[{status}]}]` 存根，恰是 `compact_pending` 生成列读取的路径，使生成列、启动恢复与 fork 排除不用改 schema；只有保留期栅栏（`keepsProjection`）保留完整投影。
- 由同步队列从列建行的信封（`insertEnvelopeQueued` 批量复制、revert 预编译改写、快照导入）在 `syncQueuedEnvelope` 建好行后，同一事务里经 `dropSyncedProjection` 变为只存行；判断与 `clear` 共用 `block-backfill-query.ts:projectionVerdict` 和 `DROP_PROJECTION_SQL`（推进 `state_revision`，不 bump、不入队）。内联校验每个同步轮次最多 `INLINE_VERIFY_BYTES`（256 KiB），超出的经 `narrator-block-backfill.ts:deferProjectionClear` 让 `clear` 作业在 db-worker 里校验。
- 读写正文统一走 `narrator-body-reads.ts`（`fillBodies`）与 `narrator-body-writes.ts`（`insertEnvelope`、`writeEnvelopeBody`），不要直接读 `content_json`。
- 服务端正文长度与来源判定：`lib/narrator-bodies.ts` 判断块存储是否可用并给出读取 SQL，`lib/narrator-body-length.ts:assembledBodyLengthSql` 在 SQL 里度量块格式信封的长度。
- 页输出：`narrator-block-page.ts`（`toBlockPage`、`toEnvelopes`）产出块协议 v2 的页；前端 `lib/block-protocol.ts`（`decodeBlockPage` / `decodeBlockMessage` / `decodeBlockFrame`）把页和 WS 帧还原成文档行。
- `block-protocol.ts:rowsOf` 按消息 ID、块 ID 和出现顺序消费块，不能跨信封借用同名块。`decodeBlockPage` 对 `protocol: 2` 的 REST 页严格检查：缺引用块、块的 `elements` 不是数组或还有未被引用的块，整页报错；不能把残缺行交给历史恢复当成完整正文（`block-protocol.test.ts`）。
- 有界历史读取从当前块行组装正文时，同一 Worker 事务附带 `displayLayout`（块 id、顺序、元素数、修订等）；转 v2 时直接消费，不再在主线程二次读取，客户端不收到重复布局。排队中的兼容写入保留原同步路径；超限无正文行跳过块同步与布局读取。

## 从哪读起
- `server/db/schema.ts`：`narratorBlocks` 及其约束、`narratorBlockSyncQueue`、`narratorBlockIndexQueue`、`narratorBlockAssets`、`narratorBlockBackfill`。
- `narrator-block-sync.ts:syncEnvelope`、`narrator-block-page.ts:toBlockPage`、`narrator-block-targets.ts`（按块定位删除/编辑目标，`MAX_BLOCK_DELETE_ELEMENTS` = 4096）。
- 测试：`narrator-block-page.test.ts`、`narrator-block-storage.test.ts`、`narrator-block-backfill.test.ts`、`narrator-block-scans.test.ts`、`narrator-body-writes.test.ts`。

## 改它时
- 读写 `content_json` 正文：必须走 `narrator-body-reads.ts` / `narrator-body-writes.ts`；`narrator-body-access.guard.test.ts` 与前端 `lib/narrator-body-access.guard.test.ts` 按文件计数访问点：服务端要求登记的计数与现状一致，前端要求计数只降不升。
- 新增块 kind 或改块格式：同改 `shared/narrator-blocks/`、`frontend/lib/block-protocol.ts` 的解码与 `narrator-block-sync.ts` 的同步，并留意 `schema.ts` 里的 CHECK 约束（kind/phase/subtype 等）；`narrator-block-page.test.ts` 覆盖页输出。
- 块的 payload/state 拆分由 `shared/narrator-blocks/storage.ts` 的 `STATE_KEYS` 决定；压缩标记的 `contextPercentBefore` / `contextPercentAfter` 属于 state（只是卡片标签，模型不读），改它们走 `patchEnvelopeState`，不触发正文同步。改 `STATE_KEYS` 后，已有行在回填时会因键序不同被重新同步一次（有 warn 日志）。
- 改同步队列或扫描：`narrator-block-sync-cost.test.ts`、`narrator-block-state.test.ts` 覆盖成本与状态；写事务仍须带 `syncQueueMark` / `flushQueuedSince`。
- 改检查点、封口或 `planEnvelopeBlocks` 的规划：`narrator-block-sync-tail.test.ts` 要求捷径与完整路径写出逐行相同的结果；`syncTail` 的前提（前面的块元素引用不变、key 不变）若因 codec 改动不再成立，要同步收紧它的检查。
- 改回填/投影任务：`narrator-block-backfill.test.ts`、`narrator-projection-jobs.test.ts`；读必须留在 worker，主线程只做短事务写。
- 改只存行的列或 compact 标记的存根：`narrator-rows-only.test.ts` 逐形状比对存根与完整投影的 `compact_pending`；改 `compact_pending` 生成列本身需要迁移。
- 改块表结构：按 CLAUDE.md 先改 `schema.ts` 再生成迁移，并同步 `data-portability.ts`。

## 相关
- [消息存储](index.md)
- [消息与引用](refs-paging.md)
- [工具调用记录](tool-calls.md)
