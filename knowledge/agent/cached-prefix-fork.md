---
id: agent.cached-prefix-fork
title: 缓存前缀分叉
summary: 按叙述者记住主模型最近一次上游请求的冻结前缀，供 ModelTrace 与主模型压缩重放以命中提示缓存。
anchors:
  - server/lib/agent/cached-prefix-fork.ts
keywords:
  - CachedPrefixForkAnchor
  - rememberCachedPrefixAnchor
  - getUsableCachedPrefixAnchor
  - isCachedPrefixAnchorUsable
  - selectMessagesAfterCachedPrefix
  - noteCachedPrefixAnchorUsage
  - forgetCachedPrefixAnchor
  - runCachedPrefixFork
  - diagnosticFork
  - lastMessageId
  - 缓存前缀
  - 主模型压缩
status: draft
verified_at: 1895cb5abc3f6e3e8688a0d9ef0969054d3264e6
---
# 缓存前缀分叉

`loop.ts` 每次主模型请求开始时，把冻结的请求参数、适配器、提供商与凭证记成一个「锚点」；之后用 `diagnosticFork` 把同一前缀加一段后缀，经独立的 `transportSessionKey` 重放，命中提示缓存，又不改动父会话的上游状态。目前的使用方是 [ModelTrace](modeltrace.md) 的 `--fork`、[主模型压缩](../flows/compaction.md)和 ContextBrief 的 primary_cached 模式（`context-ask-service.ts`，见[上下文与压缩](../narrator/context.md)）。

## 关键规则
- 存储：`hotSafe("modeltrace.requests")`，每个叙述者一条，最多 64 条（沿用旧键，热重载保留锚点）；反思循环的请求不记录。
- 锚点额外字段（`rememberCachedPrefixAnchor` 的 `source` 参数，来自 `LoopTranscript.lastHostRow()` 与 `config.contextSummary`）：
  - `lastMessageId`：前缀投影自的最后一条持久化消息；`null` 表示前缀里没有持久化消息，`undefined` 只出现在旧锚点上。
  - `lastMessageSeq`：仅供参考；压缩标记插在边界处会顺延后面的 seq，所以不拿它比对。
  - `contextSummary`：系统提示所基于的压缩摘要，空串归一为 `null`。
  - `promptTokens` / `contextWindow`：用量到达后由 `noteCachedPrefixAnchorUsage` 补上，锚点已被替换则忽略。
- 锚点保留请求的 `promptCacheKey`（顺便提问借用宿主会话的缓存键时才有，见[分叉与前缀快照](../narrator/fork.md)），重放时沿用同一个键。
- `diagnosticFork` 是独立的辅助 turn，不是父请求的 in-turn reflection：`buildCachedPrefixForkParams` 把 `codexSessionId`、`turnId`、`rootTurnId` 都置为本次 `transportSessionKey`，并清除 `codexLineage`。Codex 的 header `session-id` / `thread-id` 与 body `client_metadata.session_id` / `thread_id` 因而都是诊断自己的传输 id，只有 `prompt_cache_key` 沿用父请求的有效缓存键。Codex 优先使用锚点另存的 `codexPromptCacheKey`，普通 Responses 仍用 `promptCacheKey ?? conversationId`；父会话的凭证亲和字段仍保留，用独立传输会话重放借来的缓存前缀。
- 可用性 `isCachedPrefixAnchorUsable(anchor, expect)`：必须有上述必需字段（`hasCachedPrefixAnchorFields`）、凭证仍有效；`expect.model` / `provider` 严格相等；`expect` 带了 `contextSummary` 键（即使为 null）时，锚点摘要必须一致。
- 取尾部 `selectMessagesAfterCachedPrefix(anchor, history)`：按 `lastMessageId` 定位，不按时间或 seq；id 为 null 返回整段历史，找不到或缺字段返回 null（调用方回退）。
- 失效：上游会话重置统一走 `narrator-session-state.ts:resetActiveUpstreamSession`，它先 `forgetCachedPrefixAnchor`（叙述者不活跃也执行）；消息编辑/删除、压缩摘要编辑等写入点也各自遗忘。
- ContextBrief 自己按目标当前模型/提供商/摘要组 `expect` 调 `isCachedPrefixAnchorUsable`，以 `selectMessagesAfterCachedPrefix` 取尾部，把锚点传给 `runCachedPrefixFork`（`narratorId` 填调用方，用于计费）。
- ModelTrace 仍用 `requireCachedPrefixAnchor`，只要求凭证未变，旧锚点照常可用，行为不受新字段影响。

## 从哪读起
- `cached-prefix-fork.ts`：类型、存储、`buildCachedPrefixForkParams`、`runCachedPrefixFork`（记 `api_requests`）、`tryCachedPrefixFork`。
- `loop.ts` 的 `onRequestStart` 与用量处理；`modeltrace-request.ts` 是旧名的薄包装。
- 测试：`server/lib/agent/__tests__/cached-prefix-fork.test.ts`、`loop-modeltrace-request.test.ts`。

## 改它时
- 新增锚点消费方：用 `getUsableCachedPrefixAnchor` 并传当前 model/provider/contextSummary，别直接用 `getCachedPrefixAnchor`；用 `lastMessageId` 取尾部，不要按时间。
- 新增会改变「模型看到的历史」的写入路径：确保经过 `resetActiveUpstreamSession` 或显式 `forgetCachedPrefixAnchor`。
- 改锚点字段要同时看 `loop-transcript.ts:lastHostRow`（跳过 `loop-row-` 行）和 orchestrator/narrator-session 里 `contextSummary` 的传递。

## 相关
- [Agent Loop](loop.md)
- [模型鉴别（ModelTrace）](modeltrace.md)
- [一次上下文压缩](../flows/compaction.md)
