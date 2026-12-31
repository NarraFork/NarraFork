---
id: agent.providers.codex
title: Codex
summary: Codex 提供商：请求身份头、Responses WebSocket 传输、额度故障转移的重建重试、账号分组、图片生成错误、设置页区块。
anchors:
  - server/lib/agent/codex-provider.ts
  - server/lib/agent/codex-websocket.ts
  - server/lib/agent/codex-errors.ts
  - server/lib/agent/codex-request.ts
  - server/services/codex-image-generation-fix.ts
  - server/lib/codex-groups.ts
  - server/services/codex-account-groups.ts
  - shared/codex-groups.ts
  - shared/codex-image-generation-error.ts
  - frontend/components/providers/CodexSection.tsx
  - frontend/components/providers/CodexGroupsPanel.tsx
  - frontend/components/providers/CodexGroupSection.tsx
  - frontend/components/providers/CodexGroupAccountsSelect.tsx
  - frontend/components/providers/codex-browser-auth-state.ts
keywords:
  - CodexProvider
  - Codex WebSocket
  - useWebSocket
  - useWebSearch
  - useImageGeneration
  - settings.codex
  - x-codex-window-id
  - x-codex-routing-hint
  - x-codex-installation-id
  - CodexRebuildHistoryRetryError
  - Responses WebSocket
  - 图片生成错误
  - 浏览器授权
  - codex-websocket
  - settings.codex.groups
  - Codex 账号分组
status: draft
verified_at: ad239d84a582cd76d099627e43c369f2fde1c6fd
---
# Codex

Codex 是内置来源之一（`provider.ts` 的 codex 来源），适配器为 `CodexProvider`，走 OpenAI Responses 线协议；账号、额度与换号在 [凭证池与存储](../credentials.md)。

## 关键规则
- 配置：`useWebSocket` 缺省 true，`useWebSearch`、`useImageGeneration` 缺省 true，取自 `settings.codex`（`provider.ts` 的 codex 来源）。
- 账号分组（`settings.codex.groups`，规则在 `lib/codex-groups.ts`）：额外分组是一个模型前缀加一份账号 id，与内置 `codex` 共用一个 `CodexManager`、登录、代理、指纹和各项开关，只是能用的账号不同。每个账号只属于一个组，没列入任何额外分组的属于 `codex`；没有额外分组时行为与原来一致。前缀建好后不可改，已不是分组的前缀匹配不到任何账号，绝不退回别组。
  - 选账号、换号、自愈、额度概览共用 `codexAccountScope(settings, prefix)`；按分组数组引用刷新归属表，因此增删移组要替换数组。取号等令牌刷新后再绑定，HTTP 每次派发（包括 SSE 回退、参数重试）和 WS 握手/重发前复查归属，固定凭证重放不能换号；移组拦截不记凭证失败。粘性键含分组前缀。
  - 判断“是不是内置 Codex”用 `isCodexPrefix` / `codexRouteName`，不要直接比 `"codex"`。`api_requests.provider` 记分组前缀，账号累计用量仍记在 `codex` 名下。
  - 增删改走 `/api/codex/groups*`（`services/codex-account-groups.ts`），立即生效，不进设置草稿；删组时清除对应默认模型等设置，删除账号同时从分组移除。旧会话只存模型前缀，删除 `codex-N` 会推进 `settings.codex.nextGroupNumber`，留空自动分配不再回填旧号；管理员显式指定空闲前缀仍可复用，旧引用也会随之生效。
- 传输：WebSocket 传输在 `codex-websocket.ts`；`useWebSocket` 关闭时走 HTTP。
- [上传耗时](../usage.md)只计 `dispatchRequest` 中 `connection.send(frame.text)` 到发送成功的时间，按实际发送的全量或增量帧计，不含建连、帧构造和等待响应，计时器不挂到复用连接上。
- 错误归类（`classifyCodexError`）：上游策略违规（`cyber_policy` 等）和辅助请求被模型拒绝（`refusal`）都是对内容的判定，不计凭证失败，也不换号；只有额度耗尽才换号，其余走到归类这一步的错误计一次失败。
- WebSocket 工具结果与 OpenAI Responses 共用 `expandResponsesToolResults`：先连续回答本批全部 `function_call`，再发送图片及来源标记，不维护另一套图片交错顺序（`codex-provider.ts`）。
- WebSocket 续接判定（`previous_response_id`）比较逐项签名：每项签名是 `{"item":<项 JSON>}` 的 sha256，直接取请求体编码器的元素片段（`encode.items`），同一请求的帧编码复用这些片段；签名按项对象和片段文本做弱引用记忆，文本不同就重算（`codex-websocket.ts`）。
- 原生 Codex、兼容 Codex 的 WebSocket 及 HTTP 请求共用 `buildResponsesInput`。危险反思的运行时通知附在 `input` 末尾，不更改父请求的前缀、工具声明或缓存身份，见 [适配器与历史构造](adapters.md)。
- 请求身份：`createCodexRequestIdentity` 的 session id 依次取 `codexSessionId` → `codexLineage.sessionId` → `promptCacheKey` → 当前 `conversationId`，header `session-id` 使用该值，`thread-id` 与窗口 id 仍由当前 conversation 派生；body `client_metadata` 另带 installation id。`applyCodexStableRequestFields` 不再有独立 cache override，`prompt_cache_key` 始终写 identity.sessionId；普通 Responses 则独立使用通用 `promptCacheKey`，所以子代理 aside 可在 Codex 用根键、在普通 Responses 用子线程键。side 的 body `session_id` 是自身 conversation，其他形态与 session id 相同。`mergeExtraHeaders` 对 `originator` 也按大小写不敏感唯一化并保留 operator 值，`originator` 再取合并 operator `extraHeaders` 后的最终 fingerprint 并同步进 body；受管 session/thread/window/turn/lineage 头在 extra/dynamic headers 后按同一身份重排，originator、Authorization、User-Agent 与无关 operator 头不被这一步改写。
- Turn metadata：有 `turnId` 时生成仅含身份/血缘的最小 JSON（ASCII、最长 4096，不含 workspace/sandbox/git/timestamp），无 `turnId` 的 utility 请求不带它。HTTP 的 body `client_metadata` 与直接 header 都带这份 metadata；生产 WS 在发送 upgrade 前移除 `x-codex-turn-metadata`，逐轮权威值只在每个 `response.create.client_metadata`，不会冻结在握手里。
- Codex 的 HTTP 和 WS 请求体都透传 `service_tier`。官方域名上，`applyCodexRoutingHint` 以最终请求体生成 `x-codex-routing-hint: model=<模型>`，加速时附加 `;tier=priority` 或 `;tier=ultrafast`。中转域名不自动添加；WS 切换档位导致握手头变化，按下述规则重新连接。
- WS 在收到明确拒绝 `service_tier` 的 400 错误帧或关闭原因时，若还没有输出，移除本次请求的档位并重建签名、握手头和连接，完整重发一次。关闭原因若被 123 字节限制截断，仍须同时保有 400 与明确的参数拒绝证据（`truncatedTierRejection`）。已有输出、策略拒绝或已去掉档位时不再因此重试。
- WS 连接复用：CachedSession 对移除逐轮 metadata 后的实际握手头做规范化（名字小写、条目排序）并比较；名字大小写或顺序变化不算变化，session/thread、subagent/parent、originator、Authorization、User-Agent、operator extra header 等任一值变化都会丢弃旧 `previous_response_id` 链并重连，同时清除 `turnState`。只换 `turnId` 时连接继续复用，但上一轮的 `turnState` 不复用；只有同轮且握手身份不变的重连才保留它；借宿主键的 side promote 后因 session id 变为自身而重连。
- HTTP 路由状态由轮次对象持有，同轮反思不重复消费父轮首请求的 reset。凭证池签发的 Agent Identity 断言刷新时间戳不切换路由；凭据、运行时、任务、密钥或自定义授权变化仍隔离。
- 会话树：子代理创建时把根 session/cache 写入内部 `codex-lineage.sessionId`，不再写通用 `prompt-cache-key:` trait；请求用根 `session-id` + 自己的 `thread-id`，标 `x-openai-subagent: collab_spawn`、`x-codex-parent-thread-id` 和父/根 turn，并借直接父 narrator 的初始凭证 seed。full-prefix aside 分开保存通用实际缓存键与 Codex 根 sessionId：Codex 的 header `session-id` / 缓存键取 side lineage.sessionId，body `client_metadata.session_id` 保留自己的会话、`thread-id` 独立，turn metadata 标 `thread_source: tui_side_chat` 和 `forked_from_thread_id`；普通 Responses 只用通用键，所以子代理的二级 aside 可分别使用 Codex 根键与子线程键。普通 fork/promote 清除借来的 cache 与 lineage，非 Codex provider 不投影这份 lineage。
- 旧版旁问缺少 lineage 时根据 `isAskInPassing` 识别 side，保留自己的 body session，不从借用的缓存键猜测父线程。
- [缓存前缀重放](../cached-prefix-fork.md)按 side 线程发送，不是 in-turn reflection。HTTP 与 WebSocket 的 `session-id` 和 `prompt_cache_key` 都由源请求的缓存身份派生，不能只改 body 里的缓存键。`client_metadata.session_id`、thread、turn 和传输连接独立。重放原请求实际发送的工具声明，用 `tool_choice: "none"` 禁止调用；内置 Codex 通过 `acquirePinnedContext` 固定凭证，不改变父会话亲和性。
- Turn 与 reflection：每次 `agentLoop` 只生成一个 `turnId`，重试、后续请求和 in-turn reflection 复用；reflection 不新建 turn、不标 subagent。`executePersistedToolAfterReflections` 也在 reflection 前确定恢复 turn/root。busy reflection 的 ephemeral WS 仍隔离本地 response chain，不改变线上身份。HTTP/NUG 保持 `store:false`、完整 history、无 `previous_response_id`；内置 WS 仍按原严格前缀规则续链。
- 错误归类与额度故障转移的外层重试错误 `CodexRebuildHistoryRetryError` 在 `codex-errors.ts`；换账号的选择在 [凭证池与存储](../credentials.md)。
- 图片生成失败：错误形状在 `shared/codex-image-generation-error.ts`，服务端修复动作在 `services/codex-image-generation-fix.ts`。
- 前端：`CodexSection` 的模型页签用[供应商共用列表](settings-ui.md)合并内置与手动模型，按 `codex:<id>` 打开详情或测试；浏览器授权的状态机在 `codex-browser-auth-state.ts`。
- 模型在 `auto:` 路由里属于订阅制来源，见 [模型目录与来源](../model-catalog/sourcing.md)。

## 从哪读起
- `server/lib/agent/codex-provider.ts`：适配器主体。
- `server/lib/agent/codex-websocket.ts`：WebSocket 传输与恢复。
- 测试：`agent/__tests__/codex-*.test.ts`（`codex-provider`、`codex-request`、`codex-websocket*`、`codex-http-turn-state`、`codex-provider-policy-violation`）。

## 改它时
- 改 Codex WebSocket：看 `codex-websocket.test.ts`、`codex-websocket-handshake.test.ts`、`codex-websocket-recovery.test.ts`。
- 改工具结果与图片的顺序：`codex-provider.test.ts` 与 `native-media-provider.test.ts` 守着并行输出连续和图片归因。
- 改请求身份头：`codex-request.test.ts` 守着窗口 id、turn/lineage 的最小投影和 ASCII 上限；`codex-chat-parity.test.ts`、`codex-provider-request-identity.test.ts` 分别覆盖 HTTP 与默认 WS 的 subagent/side 形态；`nug-codex-request-identity.test.ts` 覆盖真实 NUG 委托。
- 改错误归类或换号重试：`codex-provider.test.ts`、`codex-provider-policy-violation.test.ts`；换账号逻辑在凭证池节点。
- 改图片生成开关或错误：同步 `shared/codex-image-generation-error.ts` 与服务端修复，再看 `image-generation*.test.ts`。
- 改账号分组：`services/codex-account-groups.test.ts` 守着跨刷新、WS 回退与重发时的隔离、组内换号和删除重建。
- 新增 Codex 设置项：`settings.codex`、`provider.ts` 的来源构造与 `CodexSection` 一起改。

## 相关
- [模型提供商](index.md)
- [适配器与历史构造](adapters.md)
- [凭证池与存储](../credentials.md)
