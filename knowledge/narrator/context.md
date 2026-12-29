---
id: narrator.context
title: 上下文与压缩
summary: 上下文如何组成、压缩如何插入标记、上下文占用统计。
anchors:
  - server/services/narrator-context.ts
  - server/services/narrator-context-composition.ts
  - server/services/narrator-compact.ts
  - server/services/compact-live-state.ts
  - server/services/compact-queue-drain.ts
  - server/services/context-composition-history.ts
  - server/services/context-ask-service.ts
  - server/services/__tests__/compact-timeout-failure.test.ts
  - server/services/__tests__/compact-queue-drain.test.ts
  - frontend/components/settings/SummaryModelPickerHost.tsx
  - frontend/components/settings/SummaryModelPickerModal.tsx
  - frontend/lib/api/context-composition.ts
  - frontend/lib/compact-live-stream.ts
  - server/lib/agent/input-characters.ts
  - server/lib/agent/__tests__/input-characters.test.ts
  - server/lib/agent/__tests__/provider-input-characters.test.ts
  - server/lib/__tests__/context-usage-snapshot.test.ts
  - server/services/__tests__/narrator-context-composition.test.ts
  - server/lib/agent/tools/context-ask.ts
  - server/services/context-brief-constants.ts
  - server/lib/context-characters.ts
  - server/lib/context-usage-snapshot.ts
  - server/services/context-composition-projection.ts
  - server/services/context-display-refiners.ts
  - server/services/context-numeric-cache.ts
  - shared/compact-message.ts
  - shared/compact-settings.ts
  - shared/context-composition.ts
  - shared/context-thresholds.ts
  - shared/context-usage.ts
  - server/services/narrator-conversation-identity.ts
  - server/services/narrator-history-token-estimate.ts
  - server/lib/agent/request-context-window.ts
  - server/lib/agent/__tests__/loop-context-configured-window.test.ts
keywords:
  - 压缩
  - compact
  - ContextAsk
  - ContextBrief
  - context_brief
  - primary_cached
  - summary_model
  - contextSummary
  - COMPACT_IN_PROGRESS
  - CONTEXT_COMPOSITION_UNAVAILABLE
  - /api/narrators/:id/compact
  - /api/narrators/:id/context-composition
  - /api/narrators/:id/compact/:messageId/live
  - /api/narrators/:id/segment-compact
  - context_usage
  - settings.agent.contextThresholds
  - settings.agent.summaryModel
  - settings.agent.compactMaxRetries
  - 摘要模型
  - 上下文占用
  - 工具占比
  - api_conversation_id
  - model_history_revision
status: draft
verified_at: 816b6f59b
---
# 上下文与压缩

模型看到的历史 = 最近一个压缩点之后的消息 + 压缩摘要。压缩不改写旧消息，而是在对话里插入一条 system 压缩标记消息（`narrator_message_refs.isCompact = 1`），旧消息对人仍可见。

## 关键规则
- 三种压缩：整段历史压缩 `runCustomCompact`（模式 blocking / background）、对选定消息的分段压缩 `runSegmentCompact`、由计划批准触发的 `runPlanCompact`（`narrator-compact.ts`）。
- 每个叙述者同一时刻只有一把压缩锁 `compactLocks`：已有压缩在跑时，blocking 请求会等待它，并把后台压缩升级为 blocking；`triggerMidTurnCompact` 遇到锁直接跳过（避免第二个 `[Compacting]` 标记）。
- 压缩标记有 compacting / compacted / failed 状态。单次请求停滞时，`createCompactWatchdog` 可以先中止本次请求，让已选替换模型或剩余自动重试额度接手；整次操作到达 30 分钟总时限仍然失败。用户取消普通压缩会还原或移除标记，不启动新请求。
- `agent.compactMaxRetries` 独立于普通 API 的重试设置：默认 1，0 关闭自动重试，-1 表示不按次数限制，正整数是整次压缩可消耗的自动重试次数。用户显式换模不占用自动额度；摘要请求的重试与分块规则见[一次上下文压缩](../flows/compaction.md)。
- 计划压缩：`narrator-persistence.ts:persistPlanMessage` 的实现里设置 `isCompact: 1`、`apiConversationId: null`，并把 `contextSummary` 写进侧表 `narrator_context_blobs`（已核对），之后重置上游会话（`runPlanCompact`）。
- 压缩期间叙述者可能是空闲的但不能起新一轮（会基于即将被替换的历史运行），所以用户输入进队列；每次压缩退出（成功、失败、取消、超时）都要重查队列并唤醒（`compact-queue-drain.ts:drainQueuedMessagesAfterCompact`，测试 `compact-exit-drains-queue.test.ts`）。
- 撤回压缩：`DELETE /:id/compact/:messageId` → `narrator-messages.ts:deleteCompactMessage`，只删本叙述者对该标记的引用（分叉兄弟保留自己的视图），正在进行（compacting）的压缩须先取消，否则 409 `COMPACT_IN_PROGRESS`。
- 压缩流式进度：`compact-live-state.ts` 在内存中按消息分别缓存思考与输出两个通道的前 200k 字符，每个增量不超过 32k 字符；多个查看器的队列独立。
- 摘要生成：`narrator-context.ts:narratorContext.generateContextSummary` 取“上次压缩以来”的模型历史，已有 `contextSummary` 时一并带入，避免更早的内容丢失；compressed 分叉用同一个摘要（见 [分叉](fork.md)）。
- 上下文占用统计：`narrator-context-composition.ts:getNarratorContextComposition` 按类别（system / summary / tools / 历史各段）汇总字符数，`freezeNarratorContextComposition` 在每次请求时冻结输入字符计数（pins 立即发布）。用量快照（`context_usage_snapshot_json`）在请求期间只留在内存：冻结和流中的 `context_usage` 事件经 `noteNarratorContextUsage` 更新内存里的那份，`getNarratorContextComposition` 优先读它；请求结束（`api_request_end`，`storeNarratorContextUsage` 写最终快照，没有快照时 `flushNarratorContextUsage`）或一次运行结束（orchestrator 的 `finally`）才写库一次，写进侧表 `narrator_context_blobs`（经 `narrator-context-blobs.ts:writeNarratorContextBlobsQuery`，SQLite 与 PG 同一套语句），不写宽表 `narrators`（见[表结构](../data/schema.md)）。历史读取在 `context-composition-history.ts` 中分批并让出事件循环（`CONTEXT_COMPOSITION_LIMITS`：批 64、切片 4ms、响应 256KiB），单次扫描最多 4096 段；PG 后端不可用时返回 503 `CONTEXT_COMPOSITION_UNAVAILABLE`。
- 主模型压缩：`settings.agent.compactUsePrimaryModel`（默认 false）可被会话的 `compactUsePrimaryModelOverride`（inherit/on/off）覆盖；开启后用主模型缓存前缀分叉生成摘要，锚点不可用、越界、预估剩余输出空间不足 2048 token 或两次可重试失败后回退摘要模型（`narrator-context.ts:generatePrimaryModelCompactSummary`，细节见[一次上下文压缩](../flows/compaction.md)）。
- ContextBrief（旧名 ContextAsk）的执行在 `context-ask-service.ts:contextAskService.ask`，`mode` 默认 `auto`：先试 primary_cached，再回退摘要模型。
  - primary_cached 复用目标的[缓存前缀分叉](../agent/cached-prefix-fork.md)：锚点要对得上目标当前模型、提供商（活跃会话取内存值，否则解析持久化模型）与 `contextSummary`（`isCachedPrefixAnchorUsable`）；用 `selectMessagesAfterCachedPrefix` 在有界快照里只取锚点 `lastMessageId` 之后的消息拼进只读、禁止调工具的后缀，返回 null（那条消息已被压缩、回退或超出快照）就不用前缀。
  - primary_cached 还要求调用方的执行主体和计费用户都对目标有写和读权限，与 ModelTrace 重放同一锚点的规则相同（`modeltrace-service.ts:requireReadWriteAccess`）；只有读权限时只读持久化消息，走摘要模型。没有单独的凭证归属检查，ModelTrace 也没有。
  - primary_cached 经 `runCachedPrefixFork` 发出：`api_requests` 记在调用方叙述者名下、`kind=context_brief`，独立的 `context-brief:` 传输键，输出上限 8192 token（锚点自身上限更低时取低者），返回空文本视为不可用。
  - 并发：本进程内同一目标最多 1 个、同一调用方最多 2 个 primary_cached 在跑；超出不排队，直接走摘要模型（`tryAcquirePrimarySlot`）。
  - 时限：primary_cached 一次 180 秒（`CONTEXT_BRIEF_PRIMARY_TIMEOUT_MS`），超时在 auto 下回退；摘要模型 120 秒加每波并发 map 120 秒，最多 420 秒（`summaryTimeoutFor`）；超时抛 `ContextBriefTimeoutError`。
  - 显式 `mode: primary_cached`：前缀不可用、权限不足或超出并发时报错，不回退；`mode: summary_model` 不碰前缀。
  - 摘要模型：对历史做分块 map/reduce，并发上限 4、输出上限 16000 字符、历史最多 `CONTEXT_ASK_HISTORY_MESSAGE_LIMIT`=400 条，`api_requests` 的 `kind` 也是 `context_brief`。

- 触发阈值：按模型上下文窗口分档——大于 `LARGE_CONTEXT_BOUNDARY`（600000）为 large，否则 standard；阈值取 `settings.agent.contextThresholds[tier]`，缺省 `DEFAULT_CONTEXT_THRESHOLDS`（standard 95%、large 75%）（`lib/settings/provider.ts:getContextThresholds`、`shared/context-thresholds.ts`）。`context_usage` 事件把 `compactStart` 发给前端，并调用 `hooks.onContextUsage`；两者都按收到事件时已保存的窗口算（`narrator-event-handler.ts:inCurrentWindow`），请求进行中调大窗口不会再因旧百分比触发压缩，`api_requests` 里那次请求的记录仍留它自己的窗口；真正的触发判断在 `narrator-session.ts:buildContextManagementHooks`（测试 `context-usage-compact-guard.test.ts` 注入固定阈值）。
- 占用的来源优先级（`loop.ts` 每次请求）：provider 报了正的 promptTokens 时，占用 = promptTokens ÷ 本地生效窗口（`usage.contextWindow` 优先，否则 `getModelContextWindow`，含用户对来源/模型的覆盖），`source: "usage"`；网关的 `contextUsageEvent` 百分比是按网关自己的窗口算的，只在这次请求没有实测 token 时才用，并且压到请求结束（`finishRequest`）才发出，避免先到的网关百分比立刻触发压缩；两者都没有才用字符估算（`chars × 0.3`）。上游自己报窗口的（Antigravity、部分插件）用 `contextWindowReported` 标记，本地窗口设置对它不生效。网关百分比换算成 token 时乘的是本地窗口，只是估计（测试 `loop-context-configured-window.test.ts`、`loop-context-occupancy.test.ts`）。
- 占用快照有硬上限：序列化超过 16 KiB（`CONTEXT_USAGE_SNAPSHOT_MAX_BYTES`）或输入构成与总量对不上就整体丢弃，读时同样校验（`context-usage-snapshot.ts:boundedContextSnapshot`）；构成分段最多 2048 段，各段字符数之和必须恰好等于总量，否则整组作废（`shared/context-usage.ts:readInputCompositionSegments`）；字符数一律是 UTF-16 `length`，不是 token 或字节（`lib/context-characters.ts`）。类别固定为 system / summary / toolDefinition / user / assistant / reasoning / toolCall / toolResult / attachment / other（`shared/context-composition.ts`）。`context-numeric-cache.ts` 只缓存数值（最多 32 个 actor、8 MiB），从不保留正文。
- 工具明细：`input-characters.ts` 在计数最终请求时，按连续片段累计同名工具的字符数。定义包括中途加载的工具和 Gemini 分组声明；调用结果按协议工具名或请求内的调用 ID 配对，不按返回顺序猜测。共享包装字符、无法关联的结果仍计入所属类别。
- 只有请求 pin 的 `segments_json` 携带可选 `tools: [{ name, chars }]`，不含参数、结果正文或调用 ID，不进用量快照与类别总计。`shared/context-usage.ts:readSegmentTools` 限制名称为最多 64 个标识符字符，明细合计不超过所属片段，整份明细预算 112 KiB；缺失或非法明细不影响原有分类。旧 pin 和没有明细的历史统计不补读正文。
- 上下文变化摘要：`context_update` 行写入时可注册 refiner，用上一行与当前值生成“变了什么”的读者摘要（`context-display-refiners.ts:registerContextDisplayRefiner`）。
- 压缩状态消息：`status` 为 compacting / compacted / failed；最多保留 10 条历史尝试记录、每条错误文本最多 2000 字符。该历史长度不是重试次数上限。复用旧标记重试时，详情从当前尝试开始计时。
- 普通、分段标记从等待首段起即可打开详情。`GET /api/narrators/:id/compact/:messageId/live` 用 `streamVersion`、`outputOffset` 和 `thinkingOffset` 续接 SSE。失败请求的草稿会回退，手动换模重跑时清空旧草稿；分段摘要被编辑时只改摘要，保留生成模型。
- 对话身份：`narrators.api_conversation_id` 由 `claimConversationIdentity` 以 `model_history_revision` 做乐观比对后写入，比对失败报 409 `CONVERSATION_IDENTITY_CHANGED`；须在叙述者变更准入内、任何 provider 请求之前完成，不轮换前缀纪元（`narrator-conversation-identity.ts`）。
  - 比对失败的含义是「这份请求是在一次历史/身份写入之前准备的」，处理是重新准备而不是让这一轮报错：`preparePrefixRequest` 捕获后调用 `adoptRequestIdentity`（`adoptPersistedConversationIdentity`：把库里当前的身份采纳为本会话的写回基线并置 `_resetUpstreamSessionOnNextRequest`，等同协作写入方调用的 `resetActiveUpstreamSession`），再重读历史并重新认领，最多 `CONVERSATION_IDENTITY_REPREPARE_ATTEMPTS`（3）次。叙述者上的重置标记只在 loop 启动时读取，所以轮内重建（`narrator-session.ts:rebuildHistoryForCurrentContext`）发生过采纳时，在返回的 replacement 上带 `resetUpstreamSession: true`，由 `applyHistoryReplacement` 让下一次请求开新的上游会话；每次请求前的 `beforeProviderRequest` 失败时返回 `{ reprepare }`，`loop.ts` 用 `rebuildRequestHistory` 在新的上游会话上重建请求再准入，最多 3 次，没有重建钩子（反思等）或仍失败才抛出。认领本身照旧拒绝发送写入前准备的请求；被替换掉的会话对象（`activeNarrators` 已非本对象）采纳也会拒绝。
- 压缩后的占用估计：普通和区段压缩在请求摘要前用 `captureCompactBasis` 保存会话的数字基准。`compactBasis` 优先用运行中、其次用已落库的 `source: "usage"` 快照，以同一次请求的 `occupiedTokens / inputCharacters.totalChars` 得到系数；没有实测配对时每字符按 0.3 token 估算。
- 最终请求有原生媒体时，`countInputCharacters` 标出 `hasMedia`；输入 token 包含媒体开销，字符数却不含媒体字节，不能把该请求当作文本换算基准。快照不带此标志时沿用原有文本口径。
- 压缩标记的 `turnUsageJson.compact_basis` 保存换算系数及常驻字符数，符合重测条件的摘要编辑复用它，不复用旧正文的精确 token。窗口按当前会话模型重查；设置版本变化后不用旧运行模型，[窗口估算](../agent/model-catalog/catalog.md)不等于真实请求观测。
- 历史导入可能没有字符统计。只对保留历史中分段为空的可见 user / assistant 消息，每批按主键在读 Worker 核对原计数列是否为 NULL；缺失就不发布残缺估计。已记录的空分段仍是有效零值。
- `estimateNarratorBuildHistoryTokens` 用 `liveCharacters` 读取最新压缩点之后的字符统计，而非上次请求冻结的分段。系统提示（不含旧摘要）、工具定义、当前摘要和保留历史各算一次；不重建模型请求，不读图片字节。扫描截断不发布部分估计。估算只用于展示，预算 10 秒（编辑摘要后 5 秒）。
- 主模型压缩只用能分离出的正文输出 token 替换新摘要本身的换算值，追加的紧急提示仍按字符计。`primarySummaryTokens` 对 OpenAI 协议扣除已知推理数，Gemini 的候选正文数不再扣；推理消耗无法分离时按字符估算。摘要请求的输入占用不作压缩后百分比。
- 摘要模型不可用：轻量 runtime 设置接口的 `summaryModelAvailable === false` 且已配置摘要模型时，管理员会看到摘要模型选择弹窗；非管理员或向导未完成时不弹（`frontend/components/settings/SummaryModelPickerHost.tsx`、`SummaryModelPickerModal.tsx`）。
- `ContextBrief` 工具（`lib/agent/tools/context-ask.ts`；旧名 `ContextAsk` 的历史卡片和策略名单照常识别）：异步、只读，不给目标发消息、不唤醒、不中断、不改它的上下文。最多 8 个问题、每个 ≤ 2000 字符、合计 ≤ 8000 字符，不传问题则给状态简报。
  - `contextAskService.startAsync` 建一条命令前缀为 `[context-brief]` 的后台 Bash 任务（`context-brief-constants.ts`），立刻返回任务别名；结果作为任务通知进调用方收件箱，Stop 可取消。
  - 整次硬上限 600 秒（`CONTEXT_BRIEF_MAX_TIMEOUT_MS`）；任何超时都用 `markTimedOut` 记为 timeout，其他错误记 failed。服务重启时还在跑的简报记 failed，带只读、未重跑的说明（`CONTEXT_BRIEF_RESTART_NOTICE`）。
  - 目标解析在 `agent-communication.ts:resolveContextBriefTarget`：子代理可用 `parent`/`main`（及 `@parent`/`@main`）指直接父会话或根主会话；也可按精确 id、名字、别名点子代理、同队成员（含已归档）、自己的助手和显式 peer。
  - 不论哪条路径，结果都要过 `assertCommunicationReadAuthorized`（SQLite 与 PG）：通讯森林同根或精确 peer、调用方执行主体对目标有读权限、策略上限允许 ContextBrief/ContextAsk、目标不是外部授权会话。被用户拆出通讯组的子代理因此读不到原父会话和祖先，撤掉读授权的 peer 也读不到。
  - 名字只在通过读授权的候选里计数，多于一个报歧义且只列可读候选，超过 32 个候选直接要求精确 id。不能简报自己；不可读与不存在的目标同一句回复，不带标题。

## 从哪读起
- `server/services/narrator-compact.ts:runCustomCompact`：主压缩流程与锁。
- `server/services/narrator-context-composition.ts`：占用统计入口。
- 测试：`narrator-compact-watchdog.test.ts`、`compact-queue-drain.test.ts`、`context-usage-compact-guard.test.ts`。

## 改它时
- 新增上下文类别：同改 `shared/context-composition.ts` 的 `CONTEXT_CATEGORIES`、`lib/context-characters.ts` / `lib/agent/input-characters.ts` 的分类计数与前端占用图；分段字符和必须等于总量，否则快照被丢弃。
- 改压缩触发或状态：`shared/compact-message.ts`（前后端共用）、`narrator-compact.ts`、`compact-queue-drain.ts` 一起看；`compact-timeout-failure.test.ts`、`compact-queue-drain.test.ts`、`compact-exit-drains-queue.test.ts`、`context-usage-compact-guard.test.ts` 会拦。
- 改压缩阈值默认值：只在 `shared/context-thresholds.ts`，设置页与后端共用同一份。
- 新增压缩退出路径：必须重查队列并唤醒（`drainQueuedMessagesAfterCompact`），否则用户输入会卡在队列里。

## 相关
- [消息存储](messages/index.md)
- [分叉与前缀快照](fork.md)
- [提示词与注入](prompts.md)
