---
id: flows.compaction
title: 一次上下文压缩
summary: 什么时候触发、压缩消息怎么插入、之后的请求从哪开始读。
anchors:
  - server/services/narrator-compact.ts
  - server/services/narrator-persistence.ts
  - server/services/narrator-refs-backfill.ts
  - server/services/narrator-session.ts
  - server/services/narrator-session-state.ts#resetActiveUpstreamSession
  - server/services/agent-runtime/orchestrator.ts
  - server/services/agent-runtime/model-history-query.ts
  - server/services/compact-queue-drain.ts
  - server/services/narrator-recovery.ts
  - server/lib/settings/provider.ts
  - server/routes/narrators.ts
  - server/services/narrator-context.ts
keywords:
  - 压缩
  - compact
  - compactStart
  - autoCompactKeepPairs
  - compact_done
  - compact_failed
  - 压缩标记
  - 自动压缩
  - 上下文超长
  - compactUsePrimaryModel
  - 主模型压缩
  - generatePrimaryModelCompactSummary
status: draft
verified_at: 543f951a03f235d6829c4366b923e11e7a87346f
---
# 一次上下文压缩

把较早的对话换成一份摘要，让之后的请求只带"压缩点之后的消息 + 摘要"。旧消息不删除，只是模型看不到了。

## 路径
1. 触发，四个来源：
   - 用户手动：`POST /api/narrators/:id/compact`（`routes/narrators.ts`），已有压缩在跑返回 409 `compact_in_progress`，否则 fire-and-forget 调 `runCustomCompact`；
   - 轮内用量：`narrator-event-handler.ts` 按当前有效窗口同时计算占比和 `compactStart`。上游明确给出的窗口优先。`onContextUsage` 收到的占比达到阈值且没有压缩锁时，调用 `triggerMidTurnCompact` 启动后台压缩。
   - 一轮结束后：若用量仍然有效且没有压缩锁，`orchestrator.ts` 按此时的窗口重算上次占比与阈值。达到阈值且找到边界才调用 `runCustomCompact`。这样在最后一次用量上报后调大窗口也不会误压缩。
   - 错误恢复：上下文超长时 `narrator-recovery.ts:handleContextOverflow` 做紧急压缩（见[中断与恢复](../narrator/recovery.md)）。只返回推理而没有正文时，按当前窗口判断是否超过 95%，超过才用 `onReasoningOnlyHighContext` 做阻塞压缩。
2. 前一次压缩的结果还没被循环应用时（`hasPendingHistoryCompact` 或 `isCompactDone`），用量触发被跳过，避免对即将缩小的上下文再压一次。
3. 选边界：`narratorService.getCompactBoundaryMessage(narratorId, getAutoCompactKeepPairs())` 找出保留最近若干对消息之外的压缩边界（保留对数限制在 1–25）；找不到边界就不压缩。手动压缩可带 `beforeMessageId`。
4. 加锁：`compactLocks` 每个叙述者一把；已有压缩时 blocking 请求等待它并把后台升级为 blocking，`triggerMidTurnCompact` 直接跳过。见 [上下文与压缩](../narrator/context.md)。
5. 插入标记：`persistCompactingMessage` 在边界处插入一条状态为 compacting 的 system 标记消息，设置 `compacting` 子状态，广播 `message`（标记消息，重试时为 `message_updated`）与 `compacting`，界面显示压缩中。标记落在历史中间（边界处，后续 `seq` 顺延）。若断线错过广播：
   - 原生[消息列表](../frontend/narrator-ui/message-list.md)按当前窗口的可见引用清单恢复，不只取旧尾之后的消息。
   - 旧式 WS 追赶检测到锚点之下插入的新行时发 `full_reload`（`narrator-messages.ts:hasRowInsertedBelowAnchor`）。
6. 生成摘要，两条路：
   - 主模型（`resolveCompactUsePrimaryModel(narrator.compactUsePrimaryModelOverride)` 为真、调用方未指定模型、且 `currentPrimaryCompactAnchor` 找到可用锚点）：`narratorContext.generatePrimaryModelCompactSummary` 复用主模型请求，追加一条含尾部增量、边界与压缩指令的普通用户消息（按 `lastMessageId` 取增量，见[缓存前缀分叉](../agent/cached-prefix-fork.md)）。空闲会话按锚点提供商解析当前模型。手动与自动压缩都校验模型、凭证和 `contextSummary`，不要求提供商额外声明能力。独立传输会话不继承父 turn 或 lineage，保留原缓存键。
   - 带边界时，边界之前的尾部消息进 `<recent_messages_after_cached_prefix>` 被总结，边界及之后进 `<kept_verbatim_after_compaction>` 并要求不重复总结（与 `getMessagesBefore` 一致：边界消息本身保留）；边界不在历史里或前缀已越过边界则回退。
   - 已知用量和窗口时，扣除锚点输入、后缀及 512 token 余量；剩余不足 2048 时回退，否则按剩余、16384 和原输出限制三者最小值请求。缺少估算时仍尝试发送；超长错误、校验错误、不可重试错误立即回退，可重试错误最多 `PRIMARY_COMPACT_MAX_ATTEMPTS`（2）次，预算独立，不占 `compactMaxRetries`；停滞直接中止本次请求以便回退。用户换模则放弃主模型路径。
   - 回退或未启用：`narratorContext.generateCompactSummary` 用摘要模型（`settings.agent.summaryModel` 或调用方指定）读"上次压缩以来"的模型历史。两条路的流式输出都由 watchdog 监控；超时或停滞判失败。
   - 两条路在摘要请求前都保存会话用量基准。`captureCompactBasis` 配对同一纯文本请求的实测输入 token 和字符数；主模型路径还可返回摘要正文 token，不把思考算入摘要。压缩后按会话当前模型的窗口计算百分比，不沿用请求快照中的旧窗口。自动模型的窗口估算不等于一次实际发出的请求。
7. 分支，成功：在叙述者的变更准入内 `finalizeCompactingMessage` 一个事务里把该引用置 `isCompact = 1`，经 `writeNarratorContextBlobsSync` 把摘要写进侧表 `narrator_context_blobs`（见[表结构](../data/schema.md)），清 `apiConversationId` 与上下文用量快照；随后重置上游会话、标记"历史压缩待应用"，广播 `message_updated`（带压缩后占用估算）与 `compact_done`。标记与摘要状态冲突时报 `COMPACT_FINALIZE_CONFLICT`。
   - 压缩后占用按[上下文构成](../narrator/context.md)的实时数字统计重算：常驻系统提示、工具定义、新摘要及保留历史（包括后台压缩期间新增的消息）。不能拿仍在运行的旧请求的冻结分段或摘要请求自己的占用百分比当结果。区段压缩同样在隐藏原文、写入区段摘要后测量。
8. 分支，失败 / 取消 / 超时：标记被定为 failed（带原因）或还原，广播 `compact_failed`，`contextSummary` 不变。
9. 之后的请求怎么读：`model-history-query.ts` 查最近一个 `is_compact = 1` 的 `seq` 作为游标，只读 `seq` 大于它、未被分段压缩隐藏、非 `disp` 的消息；摘要不在消息里，而是随 `contextSummary` 进入 `buildSystemPrompt`。SQLite 读取在分页间检查取消，取消后不采用部分历史。见 [模型历史](../narrator/runtime/model-history.md)、[提示词与注入](../narrator/prompts.md)。
10. 运行中的循环：下一次请求前，`rebuildRequestHistory` / `onBeforeTurn` 钩子重建历史与系统提示词（并 `clearActiveHistoryCompactPending`）；本轮已发出的请求不受影响。
   - `orchestrator.ts` 的 `compact-restart` 只续接未完成的 pass，不补写用户输入。若压缩后只剩系统提示中的摘要，`agentLoop` 提供本地化的 `compactContinuation`，由 [Anthropic 适配器](../agent/providers/adapters.md) 在投影为空时补一条仅用于请求的 user 续接，不改变持久历史。
11. 排队消息：压缩期间用户输入只入队；每次压缩退出（成功、失败、取消、超时）都调 `drainQueuedMessagesAfterCompact` 重查队列并唤醒，见 [一轮对话](turn.md) 的排队分支。
12. 撤回或编辑：`DELETE /:id/compact/:messageId` 只删本叙述者对该标记的引用；编辑摘要后 `refreshCompactContextPercentAfter` 重新测占用。压缩前后占用（`contextPercentBefore/After`）经 `narrator-persistence.ts:setCompactContextPercent` 以块 state 补丁写入，不改正文版本、不进同步队列。压缩、计划压缩、撤回/回退、清除上下文都经 `resetActiveUpstreamSession`，它统一遗忘缓存前缀锚点和[实际请求来源](../agent/model-catalog/catalog.md)，对活动会话还会清除上次提供商、作废旧请求的迟到观测，下一次 auto 重新选源。

## 清除上下文与懒继承历史

- `clearContextBefore` 不调用摘要模型，而是在目标消息前插入空压缩标记并顺延本会话之后的 refs.seq；这不应改变已有 fork 的原消息身份和历史顺序。
- 整段操作使用现有 narrator work-admission。写事务外先确保目标引用已覆盖，并为受 seq 移动影响的 lazy 子树准备原前缀；事务内重查目标 seq、当前本地继承边界与 lazy 子依赖，再插入标记和移动序号。
- 准备失败或期间依赖变化时明确失败，不留下部分标记/序号移动；子 fork 不继承父会话后来插入的清除标记或新消息。对应准备/复核沿用 `narrator-refs-backfill.ts`，不让 Recall 读路径代为物化历史。

## 改它时
- 改触发条件：`shared/context-thresholds.ts:compactStartForWindow` 负责轮内和轮后分档。纯推理重试单独比较 `REASONING_ONLY_COMPACT_THRESHOLD`。回归看 `agent-runtime-orchestrator-contract.test.ts`、`loop-settings-next-request.test.ts` 和步骤 2 的重复压缩保护。
- 改"压缩点之后读什么"：`model-history-query.ts` 的游标与 `narrator-messages.ts` 的 `lastCompactRow` 系列查询、消息分页要保持同一语义（压缩点 = `isCompact = 1` 的最大 seq）。
- 展示合并不改变模型压缩语义：`ExitPlanMode` 与对应的 plan compact 可在首次同批展示时合并，不能因为后续翻页或补拉收到标记而撤掉已展示的工具卡。
- 新增一种压缩：参照 `runSegmentCompact` / `runPlanCompact`，要同时处理锁、标记状态、watchdog、退出时排空队列、分叉对摘要的继承（[分叉](../narrator/fork.md)）。
- 改主模型压缩：回退条件都在 `narrator-context.ts:generatePrimaryModelCompactSummary`（返回 null 即回退），预算与停滞处理在 `narrator-compact.ts:generateLiveCompactSummary`；测试 `narrator-compact-primary-model.test.ts`、`narrator-compact-primary-model-flow.test.ts`。
- 改标记的状态或字段：`persistCompactingMessage` / `finalizeCompactingMessage`、前端压缩标记组件、撤回与编辑路由、数据导出兼容一起看。

## 相关
- [上下文与压缩](../narrator/context.md)
- [一轮对话](turn.md)
- [消息存储](../narrator/messages/index.md)
- 「未核实」：步骤 6 中摘要模型请求的具体重试层次与 watchdog 时限数值；步骤 10 中钩子在每个请求前被调用的确切条件（只确认了 `rebuildRequestHistory` 在 `buildContextManagementHooks` 里清待应用标记）。
