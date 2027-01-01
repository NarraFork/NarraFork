---
id: narrator.messages.refs-paging
title: 消息与引用
summary: narrator_messages 与 narrator_message_refs：seq 分配、游标分页、压缩点、时间线。
anchors:
  - server/services/narrator-refs/
  - server/services/narrator-runtime-counters.ts
  - server/services/narrator-persistence.ts
  - server/services/narrator-display-page-reader.ts
  - server/routes/narrators.ts#narratorRoutes
  - server/services/narrator-messages.ts#getPretextDocumentPage
  - server/services/narrator-window.ts
  - server/services/__tests__/narrator-window.test.ts
  - shared/narrator-window.ts
  - frontend/lib/api/narrators.ts#getPretextWindowManifest
  - frontend/components/narrator/vlist/pretext-window-recovery.ts
  - server/lib/db-worker/display-page-*.ts
  - server/lib/db-worker/display-window.ts
  - server/lib/db-worker/postgres-display-page-query.ts
  - server/services/narrator-history-detail.ts
  - shared/history-display.ts
  - server/services/narrator-message-count.ts
  - server/services/narrator-status-version.ts
  - server/services/__tests__/narrator-persistence-background-attention.test.ts
  - server/services/narrator-turns.ts
  - server/services/__tests__/narrator-block-storage.test.ts
  - server/services/narrator-turn-timing.ts
  - server/services/narrator-timeline.ts
  - server/services/narrator-rounds.ts
  - server/services/narrator-export.ts
  - server/services/__tests__/narrator-export.test.ts
  - server/routes/narrator-timeline.ts
  - server/routes/narrator-rounds.ts
  - server/lib/validators/narrator-timeline.ts
  - server/lib/validators/narrator-rounds.ts
  - server/scripts/benchmark-narrator-history.ts
  - server/services/__tests__/narrator-messages-history.test.ts
  - frontend/lib/api/narrator-timeline.ts
  - frontend/lib/api/narrator-rounds.ts
  - shared/export-turn-range.ts
  - shared/message-origin.ts
  - frontend/components/narrator/message/MessageOriginBadge.tsx
  - frontend/components/narrator/vlist/vlist-user-bubble-header.test.tsx
  - shared/narrator-timeline.ts
  - shared/narrator-rounds.ts
keywords:
  - narrator_turns
  - PRETEXT_DOCUMENT_CHANGED
  - DISPLAY_PAGE_READER_UNAVAILABLE
  - DISPLAY_PAGE_READER_BUSY
  - DISPLAY_PAGE_LIMITS
  - /api/narrators/:id/export
  - /api/narrators/:id/export-turns
  - /api/narrators/:id/timeline
  - /api/narrators/:id/timeline/turns
  - /api/narrators/:id/rounds
  - 会话导出
  - 时间线
  - 轮次导航
  - 消息数
  - originLabel
  - MessageOrigin
  - beforeSeq
  - afterSeq
  - throughSeq
  - /api/narrators/:id/pretext-document?manifest=1
  - getPretextWindowManifest
  - windowDisplayKey
  - DISPLAY_PAGE_REFERENCES_CHANGED
  - 窗口清单
  - segmentCompactId
  - injectionConsumedAt
  - claimNextRefSeq
  - dbTransactionWithSeqFloor
  - narrators.nextSeq
  - getNarratorMessageRefsPort
  - admittedMutation
  - partitionTimeline
  - listNarratorRounds
  - listNarratorRoundPreviews
  - round_previews_request
  - resolveLazyLineage
status: draft
verified_at: 482f36a446696b67451929271e50157699cc3d61
---
# 消息与引用

`narrator_messages`（消息本体）与 `narrator_message_refs`（叙述者按序引用）的读写规则：`seq` 分配、游标分页、压缩点，以及建立在它们上面的回合行、时间线、导出和消息数。

## 关键规则
- `narrator_messages`：`role` 为 user/assistant/system/sys/disp；`contentJson` 存 content blocks，`parentToolUseId` 把子代理消息挂到工具调用下，`bodyRevision` 在模型可见内容变化时事务内递增；`bodyFormat` 为 1（旧式整体 JSON）或 2（块格式，见[块存储](blocks.md)）（`server/db/schema.ts:narratorMessages`）。
- `narrator_message_refs`：叙述者与消息的 junction，`(narratorId, messageId)` 唯一，`seq` 定序，`isCompact=1` 标记压缩点，`segmentCompactId` 指向隐藏该引用的分段压缩摘要，`injectionConsumedAt` 记录注入何时被收件循环采纳。
- `seq` 由 `narrator_runtime.next_seq`（NULL 或无窄行读作 0）单调分配：`narrator-refs/seq-store.ts:claimNextRefSeq` 用窄行 upsert 自增并返回旧值，PG 版先锁 narrators 行，所以同一叙述者的认领仍然串行；写事务应经 `seq-floor-tx.ts:dbTransactionWithSeqFloor`，先把计数抬到不低于现有最高 seq，且只在事务提交后才把叙述者标记为已修复（回滚不会留下假标记）。
- 分页以 `refs.seq` 为游标：默认取尾页，`beforeSeq` 取更旧一页，`afterSeq` 升序取更新部分；查 `limit+1` 判断是否还有更多，普通单页上限 100（`narrator-messages.ts:getPretextDocumentPage`）。已被分段压缩隐藏的引用（`segmentCompactId` 非空）不进入页。固定版本读遇到版本变化抛 `PRETEXT_DOCUMENT_CHANGED`（409）；未固定时复核候选引用窗口，移动后在共享时限内有限重试。首屏尾页（未传 `beforeSeq`/`afterSeq`）顺带附带 `rounds` 初始索引，避免冷启动多一次 HTTP 请求。
- 私有 `beforeSeq` 可同时传 `historyLod=1|2` 和 `visibleRows=1..512`。`readCompactHistoryWindow` 单次请求最多候选 500 条，按实际准入的连续后缀向前读，每批至多 100 条；L1 按轮估算，L2 连续工具和推理仅计可见尾部，跨批不重置。达到行目标、耗尽、8 批或 Worker 投影累计达到 2 MiB 后不再开新批。共享取消、10 秒时限与版本校验。不改变行内容，预算或估算可能使实际高度小于目标，仍以返回的 `minSeq`、`hasPrev` 续读。
- 恢复清单：私有 `GET /api/narrators/:id/pretext-document?manifest=1` 只接受 `afterSeq`、`throughSeq`、`limit` 作为附加参数。读取前后校验当前会话读权限，响应 `no-store`。`requireSqliteNarratorSurface` 仍在路由前拒绝 PostgreSQL（503 `POSTGRES_UNSUPPORTED`），服务层的 PG 异步查询不代表 HTTP 已开放。`readPostgresWindow` 只接收 `BunSQLDatabase`，用具名异步段执行只读事务，按剩余时限设置事务内 `statement_timeout`；SQLite 仍走 `worker-required`。
- `narrator-window.ts:getPretextWindowManifest` 经 `readQuery` 读取当前会话已物化、未被分段压缩隐藏且符合 `ownTurnSql` 的引用，不按作者筛选，也不为清单回填祖先。范围是 `(afterSeq, throughSeq]`，左界默认 -1，未传右界则取可见尾（空为 -1）。按 `seq` 升序，最多 500 条，`limit+1` 判断范围内的 `hasNext`；页面边界同序号无法续读或本会话回合落点变化时拒绝确认。单次读取共用 10 秒时限和取消信号。
- 清单不带正文，列出 `id/seq`、正文与状态修订及复用候选。仅受限的单个已封口输入或输出块可附 `displayKey`（含块身份、修订和展示元数据）；有工具账本、待同步块或无法核对的用量等则不复用。客户端还要核验缓存对象，见[消息列表](../../frontend/narrator-ui/message-list.md)。固定上界只限定范围，`messageVersion` 不保证各页来自同一快照。
- 压缩点：查询“最近 compact”用 `isCompact = 1` 的最大 seq（`narrator-messages.ts` 内 `lastCompactRow` 系列查询）；后续上下文只从该点之后加载，见 [上下文与压缩](../context.md)。
- 变更类方法（删除消息/块、更新压缩摘要、dismiss 各类提示）在 `narratorMessageQueries` 中统一包了 `admittedMutation`（`narrator-messages.ts` 末尾）。
- 引用存储有 SQLite 与 PostgreSQL 两种实现：`narrator-refs/store.ts:getNarratorMessageRefsPort` 在绑定了 PG 端口时返回它，否则为 `undefined` 走 SQLite 路径（`assertSqliteNarratorOperation` 在 PG 下拒绝仅 SQLite 的操作）。
- 写入层：生产者经 `narrator-store.ts:narratorStore`（`appendInput`、`appendNotice`、`openStep`、`writeStepItem`、`appendStep`、`settleTool`、`patchState` 等）写模型可见的历史，每个操作一个事务；它转调 `narrator-persistence.ts:narratorPersistence`（实现所在，体量很大）。
- 展示页读取：`narrator-display-page-reader.ts:readNarratorDisplayMessages` 只走 worker（SQLite 路径或 PG 端口），不可用时报 `DISPLAY_PAGE_READER_UNAVAILABLE`（503，“不允许主线程原始 JSON 回退”），并发 2、排队上限 32，满则 `DISPLAY_PAGE_READER_BUSY`（503）；单次最多 10000 行、原始 16 MiB、输出 4 MiB、10 秒（`DISPLAY_PAGE_LIMITS`，`lib/db-worker/display-page-protocol.ts`）。
- 历史窗口和断线补拉开启 `boundedHistory`，每次 Worker 投影输出至多 1 MiB。`display-page-tool-io.ts` 在 SQL 内按字段固定上限取工具输入/输出，输出只读 `narrator_tool_outputs`，在子查询内对原列计量，对超限值只解码安全文本前缀或标记。正文、块身份及清理墓碑在同一读取快照处理，模型历史不使用此投影。
- 仅顶层历史窗口传 `historyAnchor`，`DisplayWindow` 从锚点按元数据估算输出成本（目标 512 KiB，窗口输入上限 2 MiB）向两侧取连续引用后才读正文，尾页保最新、向后保最早、定位保目标。预算不足只缩页，不调单条预览；实际首尾 seq 与 `hasPrev/hasNext` 共同驱动续页，不能从短页推断到底。内联关系和 WS 补拉不接受残缺的批次。
- 只有 SQLite 的延迟分叉会做祖先探测，包括降序空窗口及已读到本地最早行的 `hasPrev` 判断。服务层的空尾页仍返回版本号、空消息和空游标；不因此绕过 PostgreSQL 的叙述者 HTTP 准入门。`ExitPlanMode` 保留在传输页，和后续计划标记的合并只发生在同批首次展示。
- 形状或聚合预算不足、正文无效时，`readHistoryWindow` 在同一截止时间内缩小窗口。单条仍失败才重验可见顶层引用，返回带真实 id、seq、角色、origin 和修订的 `historyFallback`（避免系统注入被误当新用户回合）；权限、归属变化、Worker 故障和取消不作占位。私有 `GET /api/narrators/:id/history-detail/:messageId` 以正文/状态修订校验，按字符取纯文本，按账本主键游标取工具列表。
- 消息数：展示值来自精确引用数，详情数单个叙述者，列表只数当前页的 id（一条分组查询）；`message_count`（窄行 `narrator_runtime.message_count`，NULL 读作 0）只是只增不减的上界，仅供 `sortBy=messageCount` 排序，不回填，更不能冒充 UI 精确计数（`narrator-message-count.ts`）。`readNarratorMessageRefCountSnapshot` 用 worker-required 的单 SQL 同时观察 `{version,count}`；精确版本缓存最多 256 个会话，旧的 number 返回 API 仍保留。
- 状态帧计数（`narrator-status-version.ts:committedNarratorStatusPatch`）：提交投影内部取 `messageVersion`，不取上界 `messageCount` 列；按会话 id + 提交版本合并在途精确计数，settled 即删除在途项。只有 worker 快照版本与提交版本相等才附可选 `messageCount`；缺行、版本错配或读取失败省略字段，保留客户端原值，禁止回退主线程计数或上界列。完整 status/substatus 与 panel 快照共用此发布路径，list 快照不新增计数；内部 `messageVersion` 不进入状态帧。`messageVersion` 和 `messageCount` 都在窄表 `narrator_runtime` 上：普通追加消息只 upsert 窄行，不重写 `narrators` 行；改版本的写入点用 `bumpMessageVersionSync`/`bumpMessageVersionPg`，读用 `messageVersionOf`（`narrator-runtime-counters.ts`）。
- 回合行：每次 run 一行 `narrator_turns`，开始时插入 `running`，结束时更新为 completed / interrupted / failed；步数、工具调用、用量只在内存累积，运行期间写入的信封带 `turn_id`（`narrator-turns.ts`）。启动时 `runningTurnEnvelopes` 先给块存储恢复列出各 `running` 回合的最后一条 assistant 消息（补写崩溃时欠着的平文，P3f），之后 `recoverInterruptedTurns` 才把回合关为 interrupted。回合暂停时长以 `turn_paused_ms:` / `turn_pause_started_ms:` 前缀的 substatus 标签记录（`narrator-turn-timing.ts`）。
- 定时回合的来源不同于模型用量：`startTurnForRuntime` 写 `narrator_turns.usage_json.$scheduledRun`（任务 ID、逻辑运行 ID、执行用户），并在同一事务内关联本会话尚未归属的触发输入；`endTurnForRuntime` 写入用量时保留来源。SQLite 用本地同步短写事务；PostgreSQL 通过类型明确的 PG 连接委托命名异步事务段。精确来源读取在 SQLite 走读 Worker、在 PostgreSQL 走异步查询。
- 模型采用混合或未验证的异步答复时，回合另记服务端 `$crossRecallRestricted`，保留回执与会话内 Recall；跨会话 Recall 限制随原回合重放，不能通过委派绕过。
- 精确回放经原助手消息的 `turn_id` 查同会话回合，不从序号窗口或最新注册运行借身份。`narrator-block-storage.test.ts` 覆盖 SQLite Worker 路径及相邻消息、其他会话不能命中；见[中断与恢复](../recovery.md)。
- 时间线（只读）：`GET /api/narrators/:id/timeline/turns`（最新在前，`before` 为 startedAt 游标，单页最多 50 回合）与 `GET /:id/timeline?turnId=`（缺省取最新回合）；每个 agent 每回合一条连续泳道，分段数上限 2000，每源行数 2000，泳道 16，每泳道子代理 20，深度 2；工具/模型耗时行走 worker 池，按 `(narrator_id, created_at)` 键集分页；大输入（> 16 KiB）不解析摘要。读权限在路由自带的闸门里检查（`narrator-timeline.ts`、`routes/narrator-timeline.ts`、`shared/narrator-timeline.ts:partitionTimeline`）。
- 轮次索引（只读）：`GET /api/narrators/:id/rounds?beforeSeq=&limit=`（单页默认 200、上限 500，返回按 `seq` 升序）。路由自带 PostgreSQL 准入门（`requireSqliteNarratorSurface`）与读权限检查；轮首判据是 `role='user'`、`origin` 为空或 `user`（子代理另认 `assistant`）、非压缩点、非可选工具的加载 / 卸载通知，与前端 `isRoundHeadMessage` 一致。通知由 `/load`、`/unload`、ToolSearch 写成不带 `origin` 的 user 行：块格式按 `narrator_blocks.subtype` 认，旧格式按冻结的固定文案认且要求没有 `created_by`。查询全走 `readQuery` worker 池，绝不读 `content_json`/`turn_usage_json`（原话 / 回复缩略只取 `content_text` 的有界前缀。块格式步骤的 `content_text` 在封口时才写，进行中的回复缩略随之滞后（P3f）。首屏索引仍按 `ROUND_USER_TEXT_MAX_CHARS`=80 / `ROUND_REPLY_PREVIEW_MAX_CHARS`=120 字截断。原话开头含 `> [quote] ` 时 SQL 最多预读 1024 字并额外探测 1 字，区分被截断的后续引用头与完整字面量；短索引与按需长预览都在折叠空白前去掉引用块，优先展示用户正文，无正文或读到引用中途时回退到不含跳转锚点的引用标签），回复扫描按 `seq DESC` 游标分批且设 `MAX_ROUND_REPLY_ROWS_SCANNED=5000` 硬上限与超时/取消（`narrator-rounds.ts`、`routes/narrator-rounds.ts`、`shared/narrator-rounds.ts`）。
- 摘要卡长文本（只读）：`/ws/narrator` 上的 `round_previews_request`（`narratorId`、`requestId`、`fromSeq`、`toSeq`）→ `round_previews` / `round_previews_error`。按轮首 `seq` 范围最多取 `ROUND_PREVIEW_WINDOW_MAX_ROUNDS`=64 轮，原话 / 回复截到 `ROUND_PREVIEW_USER_TEXT_MAX_CHARS`=200 / `ROUND_PREVIEW_REPLY_MAX_CHARS`=240 字，复用索引的判据与回复扫描、不查压缩边界（`narrator-rounds.ts:listNarratorRoundPreviews`）。读权限走 `authorizeNarratorFrame`（帧在 `NARRATOR_FRAME_READ_TYPES`，无权静默丢弃）；PostgreSQL 后端、读失败、每连接在途超过 `ROUND_PREVIEWS_MAX_IN_FLIGHT`=4 都回错误帧；公开分享连接直接回错误帧（`websocket/round-previews-ws.ts`）。
- 导出：`GET /api/narrators/:id/export`（Markdown 或 JSON，可选回合范围）流式分页输出，每页一条带索引的范围查询，字节预算由 SQL 强制；懒分叉的祖先历史用 `resolveLazyLineage` 联合读取，不触发回填写；每处截断都在输出里标注，JSON 以 `"complete": true` 收尾，没有它就是不完整（`narrator-export.ts`、`narrators.ts` 的 `/export`、`/export-turns`）。
- Markdown/JSON 对 Canvas 表单答复复用[公开投影](../../collaboration/sharing.md)。轮次预览与截断的子消息可能丢失原生标记，Worker 须在截取前查消息关联或受限的注入块（兼容旧列和仅存块行）；只返回静态提示，不透露答复长度。
- 消息来源：`MessageOrigin` 为 user / system / assistant，`originLabel` 存 `sourceKey` 或 `sourceKey:detail` 的稳定机器标记（如 `autoContinuation`、`forkNarrator`、`agentMessage`），前端渲染时再走 i18n（`shared/message-origin.ts`）。普通画布消息仍保留 `user` 作者，`originLabel` 为 `canvas:v1:<来源会话 ID>:<永久画布 ID 或空>`；`MessageOriginBadge` 直接显示渠道，详情显示来源。公开分享和普通 JSON 导出只保留 `canvas`，不带两个 ID；SQLite 迁移包导入同样把该来源降为仅展示的 `canvas`，不当作本机已验证的 sender。
- 基准脚本 `server/scripts/benchmark-narrator-history.ts` 对历史查询跑 EXPLAIN 与计时，不是运行时代码。

## 从哪读起
- `server/services/narrator-refs/port.ts`：引用端口的操作集（append、insertBefore、copyRefs、page）。
- `server/services/narrator-messages.ts:narratorMessageQueries`：全部消息读写入口。
- 前端：`lib/api/narrator-timeline.ts` 是时间线客户端，`lib/api/narrator-rounds.ts` 是轮次索引客户端。
- 测试：`narrator-messages-history.test.ts`、`narrator-refs/__tests__/seq-store-contract.test.ts`、`store-selection.test.ts`、`narrator-timeline.test.ts`、`narrator-rounds.test.ts`、`narrator-rounds-no-large-fields.test.ts`、`narrator-export.test.ts`。

- `narrator-messages.ts` 补子代理历史卡片时保留原始模型值，未固定强度则从配置目标取默认值，`auto:` 用对应模型 ID，不为每张卡重跑选路。无法解析的旧值不阻止打开历史；跟随父模型只读上次继承决策。
- 子代理所有者解析（`narrator-messages.ts:resolveAggregateScopeTx`）：页面与断线补拉的有效 Agent/Task 调用按 origin 收进 `(origin_id, parent_narrator_id, tool_use_id)` 的 `owner_scope` 值表 CTE，只用一个相关 `EXISTS` 校验作者引用；SQLite 下 `JOIN narrators` 固定 `INDEXED BY idx_narrators_origin_tool_call`。历史聚合读取的只读事务调用点（`resolveAggregateScopeTx`、`loadAggregateRefMessagesTx` 及一致性复核）传 `{ behavior: "deferred" }`，不为读拿主库写锁。

## 改它时
- 动历史表的写入：只能经 `narratorStore` / `narratorPersistence`；新增直接写这些表的模块会被 `narrator-history-writers.guard.test.ts` 拦下（要登记为受审计的写入者）。
- 新增引用写入路径：必须在 `dbTransactionWithSeqFloor` 内并经 `claimNextRefSeq` 分配 seq；`seq-store-contract.test.ts` 约束 SQLite 与 PG 实现行为一致，`store-selection.test.ts` 覆盖端口选择。
- 新增变更类方法：包 `admittedMutation`。
- 改分页或压缩点查询：`narrator-messages-history.test.ts` 覆盖；保持 `limit+1` 判断，不要先 `COUNT(*)`。
- 改历史展示字段或可见性：同步清单的 SQL 投影、`shared/narrator-window.ts:windowDisplayKey` 与客户端复用条件；不能证明一致时重读。`narrator-window.test.ts` 覆盖稀疏引用、读权限复核、展示元数据变更与读池故障。
- 新增列表/导出/时间线类读取：必须有字节与行数上限并走 worker；展示页读取不得回退主线程（`DISPLAY_PAGE_READER_UNAVAILABLE`）。
- 改状态帧消息计数：`narrator-persistence-background-attention.test.ts` 覆盖同版本 singleflight、settled 后重试、不同版本隔离、错配/Worker 故障省略字段及不上界列 fallback；计数必须与观测版本同行，不能拿新计数冒充旧提交。
- 加新的消息来源标记：只存机器标记，文案放前端 i18n。

## 相关
- [消息存储](index.md)
- [上下文与压缩](../context.md)
- [分叉与前缀快照](../fork.md)
