---
id: agent.providers.adapters
title: 适配器与历史构造
summary: provider.ts 的适配器接口与解析、Anthropic / OpenAI / Gemini 适配器、历史与图片构造、逐模型协议切换、上游拒绝降级、快速模式。
anchors:
  - server/lib/agent/anthropic-provider.ts
  - server/lib/agent/openai-provider.ts
  - server/lib/agent/gemini-provider.ts
  - server/lib/agent/gemini-interactions-provider.ts
  - server/lib/agent/backup-address.ts
  - server/lib/agent/__tests__/codex-http-turn-state.test.ts
  - server/lib/agent/__tests__/provider-tool-input-stream.test.ts
  - server/lib/agent/stream-completion.ts
  - server/lib/agent/gemini-media-files.ts
  - server/lib/agent/gemini-tool-schema.ts
  - server/lib/agent/native-media.ts
  - server/lib/agent/attachment-projection.ts
  - server/lib/agent/projection/
  - server/lib/agent/__tests__/omitted-media.test.ts
  - shared/agent-protocol/
  - shared/tool-result-images.ts
  - server/lib/agent/protocol-override.ts
  - server/lib/settings/provider.ts#resolveModelProtocol
  - server/lib/agent/switchable-protocols.ts
  - server/lib/agent/provider-transport.ts
  - server/lib/agent/reasoning-mandatory-fallback.ts
  - server/lib/agent/index.ts
  - server/lib/agent/reasoning-source.ts
  - server/lib/agent/reasoning-summary-fallback.ts
  - server/lib/agent/response-body.ts
  - server/lib/agent/response-format.ts
  - server/lib/agent/structured-output-fallback.ts
  - server/lib/agent/tool-schema-compat.ts
  - server/lib/agent/unsupported-parameter-fallback.ts
  - server/lib/agent/user-content-order.ts
  - shared/reasoning-credentials.ts
  - shared/reasoning-effort-support.ts
  - shared/reasoning-effort.ts
  - server/lib/fast-mode.ts
  - shared/fast-mode.ts
  - server/lib/model-fast-mode.ts
  - server/lib/provider-availability-error.ts
  - server/lib/fingerprint.ts
  - server/lib/user-agent.ts
  - server/lib/__tests__/user-agent-fingerprint.test.ts
  - frontend/hooks/useFastModeUpdates.ts
  - frontend/hooks/useFastModeUpdates.test.ts
keywords:
  - 备用地址
  - backupBaseUrls
  - ProviderAdapter
  - buildHistory
  - formatTools
  - injectSystemPrompt
  - AnthropicProvider
  - OpenAIProvider
  - GeminiProvider
  - GeminiInteractionsProvider
  - apiMode
  - responsesApi
  - geminiTransport
  - toolResultImages
  - NonJsonResponseError
  - switchableModelProtocols
  - fastModeOverride
  - ultrafast
  - service_tier
  - reasoning is mandatory
  - 协议覆盖
  - 结构化输出降级
  - refusal
  - 工具 schema 展平
  - 原生媒体
  - 快速模式
status: draft
verified_at: ad239d84a582cd76d099627e43c369f2fde1c6fd
---
# 适配器与历史构造

每个提供商实现 `ProviderAdapter`（`server/lib/agent/provider.ts`）：`formatTools`、`buildHistory`（DB 行转为该协议的历史）、`injectSystemPrompt`、流式 `chat`（产出 `ParsedStreamEvent`）、`generate`，以及可选的图片生成、工具加载目标等。循环只面向这个接口。本节讲通用的三大协议适配器与它们共享的历史构造、协议切换、降级；Codex 与网关类各有单独节点。

## 关键规则
- 备用地址：自定义 API 供应商可填 `backupBaseUrls`（同一家服务、同样的路径结构、同一个密钥，最多 5 个）。四个适配器的 `pfetch` 和各路由刷新模型列表都经 `backup-address.ts:fetchWithBackupAddresses`，没填备用地址时直接发送。只有连不上才换下一个：没有 HTTP 响应，或网关回 502、504、521 至 523、530（与[自动选源](../model-catalog/sourcing.md)的判断相同）；其他回答来自服务本身，照常返回。不走代理时先试 TCP 连接，5 秒不通就跳过，请求不会发给它。换到的地址用 10 分钟，之后再从主地址试起；状态只在内存里。全部连不上时报最后一个地址的错误，这时自动选源才把这个来源计为连不上。Responses WebSocket 不使用备用地址。
- Codex HTTP 的 `x-codex-turn-state`：`OpenAIProvider.pfetch` 在备用地址选择后才按实际请求 URL 附加令牌。同一轮每个地址只记最终返回给调用方的响应里的首个有效令牌，含触发去参数重试的 400；切换地址不带走令牌，切回原地址可复用。聊天的工具续写共享这份状态，辅助生成只在本次调用重试时共享，见 `codex-http-turn-state.test.ts`。
- 适配器族：`AnthropicProvider`；`OpenAIProvider`（`apiMode` 为 responses / completions / codex，缺省 responses，旧的 `responsesApi:false` 映射为 completions）；`GeminiProvider` 与 `GeminiInteractionsProvider`（`createGeminiProvider` 按 `geminiTransport === "interactions"` 选择）。
- 四种 HTTP 聊天适配器仅在模型请求的 `pfetch` 外使用 `withHttpUploadTiming`，以异步上下文限定采样范围、以请求对象配对原生发送事件，不替换请求体或改变重试策略。可选响应头 `X-NarraFork-Request-Receive-Ms` 提供独立的[网关接收读数](../usage.md)，不是等待响应的时间。
- `ChatParams.additionalMessages` 是在历史、工具结果和当前输入之后追加的普通用户文本。OpenAI 在 `messages` / `input` 末尾追加，Anthropic 在原缓存断点之后追加文本块，Gemini 两套协议分别追加 `contents` / `user_input`。`textOnly` 与工具声明分开：不允许将禁用执行的 `tool_choice: "none"` 作为可选参数剥离重试。见[缓存前缀分叉](../cached-prefix-fork.md)。
- Anthropic 从历史提取顶层 `system` 并清理空消息后，若对话为空且有压缩摘要对应的 `compactContinuation`，在计费和缓存断点前补一条 user 续接。追加分叉后缀后 `messages` 仍为空则在本地报 `invalid_request_body`，不序列化也不发请求。HTTP 400 不探测 `/v1` 备用路径；SSE 的通用 `error.type: "error"` 不能覆盖网关给出的具体原因。共享错误诊断单独保留 `category`，使 [Agent Loop](../loop.md) 能区分明确的 `bad_request` 与只报 400 的不透明错误。
- `parseErrorDiagnostics` 读取 `retryable`、`resumable` 时依次检查 `diagnostics`、响应顶层、`error`、`diagnostics.error`；显式 `false` 不会被后面的字段覆盖。
- Gemini、Anthropic 和 Chat Completions 纯文本辅助请求必须收到正常结束帧（如 `finish_reason: stop`、`[DONE]` 或 `message_stop`），只有部分文本就到 EOF 时报告 `silentDisconnect`，不接受半截摘要。`isToolCallStopReason` 统一识别 `tool_use`、`tool_calls`、`function_call` 和 `requires_action`。
- OpenAI 的拒绝（Responses 的 `response.refusal.delta/.done` 与 `type: "refusal"` 内容段，Chat 的 `delta.refusal` / `message.refusal`）是模型自己写的回答：HTTP 与 Codex WebSocket 都作为普通文本事件发出，附 `stopReason: "refusal"`；增量为主，完成快照只补缺，单次响应上限 64K 字符。主循环照常落成助手文本并正常结束。标题、摘要、结构化输出、前缀重放等辅助请求则报 `refusal` 错误（不可重试，错误里不带拒绝原文，带已收到的用量），也不据此判定中转站不支持结构化输出。Anthropic 的 `stop_reason: refusal` 没有原文可显示，仍是 `invalidState`。
- 流式工具参数的两种中转站差异：
  - Anthropic（`parseAnthropicEvent`）：`content_block_start` 里的非空 `input` 只在没有任何增量文本时使用，由 `content_block_stop` 或 `tool_use` / `end_turn` 等正常停止原因以 `finalInput` 交付。被截断、拒绝或直接 EOF 时保持未完成，也不另报错误，由 [Agent Loop](../loop.md) 撤回工具卡并提醒模型。
  - Chat Completions（`parseSSELine`）：按 `index` 累积，每个调用只认第一个 `id` 和名字。按下标顺序向循环公布身份，前项补齐后立即补发暂存的参数，不等所有参数或流结束；已公布的调用独立传递参数增量。结束时仍缺名字的只带 `id` 交给循环按无名工具处理，缺 `id` 的记日志后丢弃，被挡住的具名调用随停止事件交付完整参数。
- `settings/provider.ts:resolveEffectiveModel` 先展开用途引用，`auto:` 按[同款模型的自动来源](../model-catalog/sourcing.md)选路；固定选择保留整个上游 ID（包括渠道）。旧聚合不再是可执行的提供商或模型，历史值只在[迁移边界](../../data/migrations.md)解释。
- `resolveModelProtocol` 按完整 `provider:model` 查协议，兼容旧的 `agent.modelProtocolOverrides` 优先于 `agent.modelProtocols`。界面只编辑一个值；[单条保存](../../platform/settings.md)会移除该键的旧覆盖。与连接本身协议不符时换一族适配器并沿用代理等连接字段；构造失败则记录警告并回退到提供商默认适配器。
- Codex 的聊天及辅助请求经 `resolveCodexRequestReasoningEffort`：未指定时取[实际来源的默认强度](../model-catalog/catalog.md)，再按 Codex 渠道能力约束。固定强度或已声明档位表时，省略强度不等于请求关闭；仅未声明档位且非固定时保留旧的 `none` 兜底。
- 历史构造差异：共享的模型侧投影在 `projection/`（存储行解码、图片字节预取、可见块与顺序，另见 `history-build.ts`）；各适配器的 `buildHistory` 再做自己的线格式。历史里的工具名在投影阶段按提供商共享字母表规范化：存储行可能持有当前声明之外的名称（集成自带的 `agy:update_steps`、旧提供商遗留的名称），原样重放会让提供商拒绝整个请求且无法靠重试恢复，重写只作用于模型侧，调用与结果按 id 配对不受影响（`projection/turns.ts`）。
- Responses 历史里的思考（`openai-provider.ts:serializeResponsesReasoning`）：没有凭据的模型（DeepSeek、GLM 等），同一来源发来的 `reasoning_text` 和 `summary_text` 各按原样作为 reasoning 项回传。退成助手正文会让模型把思考当成回答的一部分，之后接着往正文里写。仍退成正文的有：换过来源的、旧数据里没标记或 `mixed` 又没有分段快照的（各家认的字段不同，不猜），以及 OpenAI 官方域名和 Codex WebSocket 上没有密文的摘要。设置把所有自定义 Responses 供应商存成 `codex` 模式，别拿 `apiMode` 判断是不是官方 Codex。
- 请求体过大后不再发送的图片和音视频：`projection/omitted-media.ts` 只从宿主写的 `media_omitted` 行读出 id，投影时不读这些字节，并在原位置附上说明（怎么再看一眼、模型是否收到过）；用户图片仍占编号。决定只存在对话里，重启、分叉、换模型后的请求都沿用，且每次字节相同，不会反复打断缓存。存储的历史和界面里的图片不变。新增会重放媒体的位置时，要同时在投影和 `listProjectedMedia` 里处理。测试见 `omitted-media.test.ts`。
- Anthropic 的 `/v1` 路径回退不处理 400 和 413：两者拒绝的是请求本身，不是路径。
- 工具结果里的图片：OpenAI Chat Completions 按 `toolResultImages` 配置 `off`（默认）/ `inline` / `separate` 三种形状（`shared/tool-result-images.ts`，`openai-provider.ts` 的 `expandChatToolResults`）。
- Responses 工具结果统一经 `expandResponsesToolResults` 展开：先连续输出本批全部 `function_call_output`，再追加图片和原生媒体 user 项；并行图片附带来源 `call_id`，避免兼容上游把被 user 图片消息打断的调用判为缺失输出（`openai-provider.ts`）。
- `openai-provider.ts:buildResponsesInput` 会把常规 system / developer 指令提到前缀。危险反思例外：仅当宿主传入 `ChatParams.dangerReflection`，在历史转换完成后用受限字符集的请求号和本地化固定模板追加一条 developer 消息。不能从正文推断反思，也不能将待审参数或补充背景加入该消息。Chat Completions 不追加。
- 原生媒体（音视频等）：适配器不支持时，`projectUnsupportedNativeMediaForModel` 在历史里降级并产生警告；`rejectNativeMedia` 对不支持的协议直接抛错，提示选择 Gemini 等（`native-media.ts`）。
- 工具加载策略依赖适配器报告的线协议（`toolLoadingTarget`），见 [工具体系](../tools/index.md)。
- 逐模型协议切换：可选协议集合由 `switchable-protocols.ts:switchableModelProtocols` 给出，每个分支一行：
  - tokendance：取目录里该模型声明支持的协议。
  - CommandCode：除 `gemini-compatible` 外的全部协议。
  - 自定义的 Anthropic / OpenAI / Gemini 连接：全部协议。
  - 其他（NUG 按网关渠道路由、Codex 与插件提供商只有一种线协议）：空，不可切换。
  - 换适配器时代理、指纹、额外头、官方 API 标志留在连接上；选中协议与连接原适配器一致时不重建（`protocol-override.ts`）。
- 上游拒绝时的降级，都是进程内、重启即忘（故意不落盘，避免上游已放开后仍被压制）：
  - 拒绝 `reasoningEffort: "none"`（"Reasoning is mandatory"）：按提供商和模型记住该限制，后续不再发送这个偏好。普通辅助请求可以去掉偏好再试一次；当[上下文压缩](../../flows/compaction.md)自己管理重试时，只记录能力并抛出第一次拒绝，由压缩层决定是否换模或动用剩余额度，不在适配器内补发。
  - 拒绝某个请求字段（如 `max_output_tokens`）：学到后剥掉该字段重试，记忆表有上限（`unsupported-parameter-fallback.ts`）。Chat Completions 的输出上限有两个字段名：官方域名发 `max_completion_tokens`，其他网关发 `max_tokens`（`openai-provider.ts:chatLimitField`）；上游明说改用另一个时换字段名重试并记住，换了仍被拒才去掉上限，不让请求失败。
  - 拒收回传的思考摘要（见上）：收到 400、422 或点名 reasoning 项的错误时，把这些摘要改成助手正文重试一次；重试被接受才按模型记住（`reasoning-summary-fallback.ts`）。
  - 中转站忽略或拒绝 JSON-Schema 输出约束：按模型记住并降级，原生结构化输出仍是首选（`structured-output-fallback.ts`）。
  - 顶层联合类型的工具 schema 在提供商边界处展平，嵌套组合保持；展平会丢失属性间关联，不支持的约束只留诊断不猜测（`tool-schema-compat.ts`）；Gemini 另有 schema 清洗（`gemini-tool-schema.ts`）。
- 响应体：非 JSON 响应（如 2xx 下的 HTML 挑战页）抛 `NonJsonResponseError`，JSON 上限 2MB、预览 4000 字符（`response-body.ts`）；用户内容里图片占位符 `[image #N: name]` 之后紧跟对应图片（`user-content-order.ts`）。
- Anthropic 请求的 3 字符归因指纹在 `server/lib/fingerprint.ts`，UA 与 originator 在 `user-agent.ts`。
- Codex 出站 UA 的前后两处版本由 `CODEX_CLI_VERSION` 统一生成；该值只用于请求标识，不会安装或更新本机 CLI。
- `ChatParams.turnId` / `rootTurnId` / `codexLineage` / `codexSessionId` 由 Codex 模式读取（含 NUG 的 Codex 委托）：`OpenAIProvider` 与 `CodexProvider` 用 `CodexRequestIdentity` 统一构造身份，包括前缀重放在内，HTTP 的 `session-id` 与 body 的 `prompt_cache_key` 都取该身份的 sessionId，不在发送前单独改写；生产 WS 的逐轮 turn metadata 只放在 `response.create.client_metadata`，连接级 headers 另用于复用判断。非 Codex Responses、Anthropic 与 Gemini 不投影 Codex lineage/session override；普通 Responses 的通用 `promptCacheKey` 与 Codex identity.sessionId 分开，二级 aside 因而可以分别使用子线程键和 Codex 根键。
- `useFastModeUpdates` 收到快速模式偏好提示或连接建立时，刷新会话详情与用户偏好的 `ui`、`detail` 投影，不连带重读同一缓存前缀下的最近标签分页。标签增量和重连由[最近标签页](../../collaboration/recent-tabs.md)独立处理。
- 速度偏好由 `narrators.fastModeOverride` 决定（见[会话外观与状态](../../narrator/lifecycle/session-surface.md)）。每次请求按实际渠道检查 `fastModeTierForRequest`，包括 Auto 换源与重试。非 Codex、协议已切离 Codex、关闭或所选档位不支持时省略 `service_tier`，不擅自改成另一加速档位。
- `codexFastModeTiers`：`supports_service_tier: false` 禁用；显式 `service_tiers` 按 ID 识别 `priority`（也接受 `fast`）与 `ultrafast`，空数组表示都不支持。未声明时保持原有 priority，只有模型卡列出 `input_cost_per_token_ultrafast` 或 `output_cost_per_token_ultrafast` 数值时才推定支持极速。这不是账号可用性保证。
- 引用模型却解析不出提供商时（PROVIDER_NOT_FOUND / PROVIDER_UNAVAILABLE / PROVIDER_CONFIG_INVALID）是不可重试的注册表错误，与瞬时上游失败区分（`provider-availability-error.ts`）。读回已存的报错文本时用更严格的 `isStoredProviderUnavailableError`，它决定换模型后报错是否清掉，新增这类报错的措辞时要一起改。

## 从哪读起
- `server/lib/agent/provider.ts`：接口与适配器工厂（来源注册与解析见 [模型提供商](index.md)）。
- `server/lib/agent/projection/`：所有适配器共用的历史第一段投影，各适配器的 `buildHistory` 只做线格式。
- `shared/agent-protocol/`：协议层与宿主共享的类型与诊断（插件也可复用，不得依赖 `server/`）。
- 测试：`agent/__tests__/` 下 `anthropic-*`、`openai-*`、`gemini-provider`、`protocol-override`、`*-fallback`、`provider-images`、`native-media-provider`、`tool-name-replay`。

## 改它时
- 改某个适配器的 `buildHistory` 或线格式：先对照 `projection/` 的共享投影，按提供商对应的 `*-provider-history.test.ts`、`provider-images.test.ts`、`provider-content-boundaries.test.ts` 回归。
- 新增上游拒绝降级时沿用「进程内记忆、不落盘、有上限」的写法，别把学到的限制写进设置；对应加 `*-fallback.test.ts`。
- 改可切换协议集合：同步 `switchable-protocols.ts` 与 `protocol-override.ts`，由 `protocol-override.test.ts` 守着；前端选择器 `ModelProtocolSelect` 见 [模型目录与来源](../model-catalog/sourcing.md)。
- 改工具 schema 展平或结构化输出降级：`tool-schema-compat.test.ts`、`structured-output-fallback.test.ts`、`response-format-providers.test.ts`、`provider-tool-schema.test.ts`。
- 改 OpenAI 拒绝的解析：`openai-refusal.test.ts` 用本机上游走完三种传输的整个循环。
- 改流式工具参数的累积或交付：`provider-tool-input-stream.test.ts`；截断后的恢复另见 `loop-provider-invalid-state.test.ts`。
- 改原生媒体降级：`native-media-provider.test.ts`、`loop-native-media.test.ts`。
- 改 Responses 思考的回传：`openai-provider-history.test.ts` 管每种来源和格式的线格式，`reasoning-summary-replay.test.ts` 用本机上游走拒收与重试。
- 改 Responses 工具结果与图片的顺序：当前请求、历史重放和 Codex WebSocket 共用 `native-media-provider.test.ts` 与 `codex-provider.test.ts` 的并行图片用例。
- `shared/agent-protocol/` 不得引入 `server/` 依赖，插件会复用它。

## 相关
- [模型提供商](index.md)
- [Codex](codex.md)
- [网关类提供商](gateways.md)
