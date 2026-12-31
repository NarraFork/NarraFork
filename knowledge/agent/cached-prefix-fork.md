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
  - additionalMessages
  - projectedTools
  - textOnly
  - lastMessageId
  - 缓存前缀
  - 主模型压缩
status: draft
verified_at: ad239d84a582cd76d099627e43c369f2fde1c6fd
---
# 缓存前缀分叉

`loop.ts` 在主模型请求开始时记住实际请求、适配器、提供商与凭证。公共层把新指令作为普通 `user` 文本追加到 `additionalMessages`，排在原请求的历史、工具结果、当前文本与媒体之后。适配器只负责按协议序列化，网关透传，不要求提供商声明分叉能力。使用方有 [ModelTrace](modeltrace.md) 的 `--fork`、[主模型压缩](../flows/compaction.md)和 ContextBrief 的 primary_cached 模式（见[上下文与压缩](../narrator/context.md)）。

## 关键规则
- 存储：`hotSafe("agent.prefix-replay")`，每个叙述者一条，最多 64 条；不复用旧适配器留下的快照，反思循环的请求不记录。
- 锚点额外字段（`rememberCachedPrefixAnchor` 的 `source` 参数，来自 `LoopTranscript.lastHostRow()` 与 `config.contextSummary`）：
  - `lastMessageId`：前缀投影自的最后一条持久化消息；`null` 表示前缀里没有持久化消息，`undefined` 只出现在旧锚点上。
  - `lastMessageSeq`：仅供参考；压缩标记插在边界处会顺延后面的 seq，所以不拿它比对。
  - `contextSummary`：系统提示所基于的压缩摘要，空串归一为 `null`。锚点的 `params` 还保留 `compactContinuation`，使 Anthropic 重放只剩摘要的前缀时，仍在缓存断点和 `additionalMessages` 之前补同一条续接消息。
  - `promptTokens` / `contextWindow`：用量到达后由 `noteCachedPrefixAnchorUsage` 补上，锚点已被替换则忽略。
- `buildCachedPrefixForkParams` 用独立 `transportSessionKey` 设置 `conversationId`、`turnId` 和 `rootTurnId`。通用 `promptCacheKey` 保留父请求显式键或原会话 ID。Codex 新建 `side` 血缘，直接来源是父线程，`session-id` 与 `prompt_cache_key` 共同沿用父请求的缓存路由（子代理取根 session），不继承父 turn、子代理标记或连接。仅复用 body 缓存键而更换请求头会让 NUG Codex 丢失长前缀命中。`replay` 固定凭证并校验，凭证变化时阻止发送，不切换账号。
- `textOnly` 要求只返回文本，不运行工具。Codex 在 `onRequestStart` 用 `projectedTools` 保存含原生工具的实际声明，重放不重新注入，使用 `tool_choice: "none"`；网关拒绝该限制时不能删除它再重试。若仍收到工具、搜索或生图调用，拒绝部分文本，不作为摘要或简报。缓存键相同不代表命中，实际缓存读取以上游用量为准。
- `runCachedPrefixFork` 为重放单独计[上传耗时](usage.md)，不继承锚点请求的发送时间；在第一段思考或正文到达时冻结，与本次分叉的 TTFT 终点一致。
- 可用性 `isCachedPrefixAnchorUsable(anchor, expect)`：必须有上述必需字段（`hasCachedPrefixAnchorFields`）、凭证仍有效；`expect.model` / `provider` 严格相等；`expect` 带了 `contextSummary` 键（即使为 null）时，锚点摘要必须一致。
- 取尾部 `selectMessagesAfterCachedPrefix(anchor, history)`：按 `lastMessageId` 定位，不按时间或 seq；id 为 null 返回整段历史，找不到或缺字段返回 null（调用方回退）。
- 失效：上游会话重置统一走 `narrator-session-state.ts:resetActiveUpstreamSession`，它先 `forgetCachedPrefixAnchor`（叙述者不活跃也执行）；消息编辑/删除、压缩摘要编辑等写入点也各自遗忘。
- ContextBrief 自己按目标当前模型/提供商/摘要组 `expect` 调 `isCachedPrefixAnchorUsable`，以 `selectMessagesAfterCachedPrefix` 取尾部，把锚点传给 `runCachedPrefixFork`（`narratorId` 填调用方，用于计费）。
- ModelTrace 仍用 `requireCachedPrefixAnchor`，要求有源会话且连接和凭证仍有效，不要求持久化历史位置。

## 从哪读起
- `cached-prefix-fork.ts`：类型、存储、`buildCachedPrefixForkParams`、`runCachedPrefixFork`（记 `api_requests`）、`tryCachedPrefixFork`。
- 锚点最多留 64 个会话，会话空闲也不释放，所以它带的 `validateCredential` 不能捕获请求本身：`credential-report.ts` 在单独的函数里建它，请求记录结束时（`request-dump.ts` 的 `finish`）也放掉正文全文。否则每个锚点会把那次请求的正文多留一份。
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
