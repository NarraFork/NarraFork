---
id: agent.loop
title: Agent Loop
summary: 一轮请求如何构造历史、流式处理、工具调用与重试。
anchors:
  - server/lib/agent/loop.ts
  - server/lib/agent/__tests__/loop-service-tier.test.ts
  - server/lib/agent/pending-plan-reflection.ts
  - server/lib/agent/history-build.ts
  - server/lib/agent/pipeline-rules.ts
  - server/lib/agent/pipeline-state.ts
  - server/lib/agent/loop-transcript.ts
  - server/lib/agent/tool-executor.ts
  - server/lib/agent/tool-execution-groups.ts
  - server/lib/agent/error-handling.ts
  - frontend/components/settings/AgentSection.tsx
  - server/lib/agent/abortable-sleep.ts
  - server/lib/agent/citation-stream.ts
  - server/lib/agent/diagnostic-fetch.ts
  - server/lib/agent/error-diagnostics.ts
  - server/lib/agent/execution-timeout.ts
  - server/lib/agent/generate-first-token-timeout.ts
  - server/lib/agent/malformed-request.ts
  - server/lib/agent/output-content.ts
  - server/lib/agent/retry-after.ts
  - server/lib/agent/stream-progress.ts
  - server/lib/agent/stream-wakeups.ts
  - server/lib/agent/strip-citation-markers.ts
  - server/lib/agent/tool-input-stream.ts
  - server/lib/agent/tool-use-id-dedup.ts
  - server/lib/agent/truncate.ts
  - server/lib/agent/types.ts
  - server/lib/stream-timeout.ts
  - server/services/reasoning-translation-activity.ts
  - server/services/reasoning-translation-runtime.ts
  - server/services/reasoning-translation-scheduler.ts
  - shared/stream-timeout.ts
  - shared/citations.ts
keywords:
  - agentLoop
  - AgentEvent
  - 最大轮数
  - maxTurns
  - 重试
  - chatRetryCount
  - isRetryableError
  - 空响应
  - MAX_MALFORMED_REPLAYS
  - 反思循环
  - runReflectionLoop
  - 历史构造
  - buildAdapterHistory
  - LoopTranscript
  - 流水线
  - Pipeline
  - StreamStallPhase
  - tool_use id 去重
  - retry-after
  - 首 token 超时
  - tool-output 截断
status: draft
verified_at: ad239d84a582cd76d099627e43c369f2fde1c6fd
---
# Agent Loop

叙述者的一次响应由 `agentLoop`（异步生成器，产出 `AgentEvent`）驱动：按轮（turn）向模型发请求、流式解析、执行工具，直到模型不再调用工具或达到上限。它不负责持久化，持久化由宿主根据产出的事件完成。

## 关键规则
- `tool-executor.ts` 构造通用工具钩子参数时在截断之前保护 Canvas 的 `request`：前后钩子收到动作名而不见表单，后钩子不传该动作的创建回执。`Question` 的前后钩子入参只给路由字段，后钩子收到的结果先按结构移除表单记录、答案与备注，再截取前 2000 个字符。既有审批、前钩子的阻断权和模型实际收到的工具结果不变。
- 轮数上限取 `min(config.maxTurns ?? settings.agent.maxTurns, 搜索执行域剩余轮数)`，默认设置为 1000（`loop.ts:agentLoopInMetadataSnapshot`、`settings/defaults.ts`）。外层 `turnLoop` 每轮先检查 abort 和 guidance 信号。
- 运行中改的模型、思考强度、速度和模型参数都从下一个请求起生效，不打断当前请求：模型与强度经 `config.getRuntimeSettingsOverride`，速度经 `resolveServiceTier`，窗口等模型参数经[请求快照](model-catalog/catalog.md)刷新。快照在首次尝试前变了，这次尝试会重建历史再发。
- 上下文占用：实测 `promptTokens` 除以请求窗口，优先于网关的 `contextUsagePercentage`。没有实测时，`finishRequest` 才发网关百分比。上游自报窗口也用于字符估算。纯推理重试前按当前有效窗口判断是否压缩，不改写刚结束的请求快照。见[上下文与压缩](../narrator/context.md)。
- 每个请求的历史都由 `history-build.ts:buildAdapterHistory` 构造：先对行做仅供模型的投影（AskUserQuestion、计划正文替换为路径引用、剥离引用标记、文件引用展开、原生媒体投影、发送者标注、tool_use id 去重、工具加载投影），都在内存副本上，数据库行不变；再交给适配器的 `buildHistory`。投影之间会按约 8ms 让出事件循环。
- 没有宿主的循环（反思、搜索探测）用 `loop-transcript.ts:LoopTranscript` 在内存里维护同样形状的行，请求同样走 `buildAdapterHistory`，没有第二套构造方式。
- 工具调用分组：同一轮内的 tool_use 按提供商顺序分组，连续的并行安全工具并发，其余各自成组形成串行屏障（`shared/tool-parallel-groups.ts:groupToolExecutions`）。Bash 默认串行，仅 `parallel: true` 且无 `strict_serial` 才可并行；Agent 之后的 Watch/Send、Send 之后的 Watch 开新组。流式过程中可以提前启动已成形的调用（`tool-execution-groups.ts:selectStreamingToolExecutions`），参数流没有形成合法输入的调用不会被执行（`loop.ts:shouldEagerExecuteTool`）。
- 模型请求边界先由 `beforeQuestionModelInput` 对投影后的异步答复执行权限检查（失败阻止请求），再调用尽力而为的采用回调；不能用写入历史或已物化回执代替实际供给。
- Turn 身份：每次 `agentLoop` 入口生成一个 `turnId`（或沿用 `config.turnId`），`rootTurnId` 缺省等于它，并写回 config；同一调用的重试、工具后续请求与 `runReflectionLoop` 的嵌套循环复用这两个值。每个 `ChatParams` 还透传 `config.codexLineage`。
- 恢复工具调用不经过 `agentLoop` 入口：`executePersistedToolAfterReflections` 在 reflection 或 Agent 委派之前，先为 recovered config 确定 `turnId`（沿用或新生成）与 `rootTurnId`（config → `codexLineage.rootTurnId` → 本次 turnId），因此恢复 reflection 复用恢复 turn，嵌套委派仍保留原根 turn。
- 工具执行器把宿主配置中的 `scheduledTaskId`、`turnId` / `rootTurnId` 传给 `ToolContext`；这些值不来自模型参数，也不替代权限判断（`tool-executor.ts:executeToolUntraced`）。
- 权限请求在循环内串行化（`permissionTail`），避免并发的权限弹窗和危险反思互相竞争；返回 `dangerReflection` 的结果会进入 `resolveDangerReflectionDecision`。其余结果原样传递，不要复制或重新构造：工作树删除的授权凭证绑定在原始 `allow` 对象上。
- `runReflectionLoop` 以嵌套 `agentLoop` 跑危险操作、计划和任务反思，`maxTurns` 被钳在 1–2，复用父请求历史、系统提示和完整工具声明以保持缓存前缀。反思工具的执行白名单独立于声明。`dangerReflectionGate` 仅在危险反思带请求号及确切的两个决策工具时生成宿主标记，供 [Responses 适配器](providers/adapters.md) 在请求末尾声明门状态；该标记不写回父会话。门的提问只能作为最后一条 `role: "user"` 输入追加（换个位置就破坏前缀），所以提示词必须自己声明“这条输入由运行时注入、不是用户消息”，否则对齐较强的模型会把门当成普通聊天内容而拒绝决策。反思里调用其他工具一律被 `tool-executor.ts` 拒绝，拒绝文案要求它停止核实、直接用决策工具做本轮决定。
- 反思读到的行：父请求的行（`requestRows`），后接发起被审调用的那一步助手回复（`gateRows` → `loop-transcript.ts:withGatedStep`）。循环要等一步的工具都跑完才把这一步写进 transcript，所以没有这一步时审查者看不到它被要求审的调用，会以“会话里没有发起记录”为由拒绝。这一步里已出结果的调用带真实结果，被审的调用与尚未结束的调用带占位结果（`gatedCallPlaceholder`），每个 tool_use 都有回应，反思提示词才能作为下一条输入。重启恢复路径（`executePersistedToolAfterReflections`）用宿主从数据库重建的历史：那一步在其中，但被审的调用仍是未结束状态，未结束的调用不会投影给模型，所以先在副本上用同一个占位结果把它结掉（`loop-transcript.ts:withOpenCallSettled`），已结束的调用不动。
- 普通危险反思最多两轮，第二轮统一附带同一请求号的纠错提醒；权限规则申请限一轮。`parseDangerReflectionTextFallback` 仅在无工具的完整答复结束时解析，随内部 `done` 传给观察者，不从诊断文本或中间轮次取授权。无有效决策时 `resolveDangerReflectionDecision` 按检查失败拒绝执行，用户接管除外。
- 危险决策不在流中提前执行。`hasDangerDecisionConflict` 在通用工具去重前核对调用编号、名称、参数和停止原因，整包与分片重复上报同一决定只执行一次。收齐单轮响应后再排除未完成分片和冲突决策；其他反思的提前执行行为不变。原生调用、文本兜底与清理都绑定到同一挂起对象，旧检查不得影响同号的下一次请求。
- 重试（`loop.ts` 的 `chatRetryCount` 循环）：仅无状态提供商在循环内重试同一次 `provider.chat()`；有状态模型（`usesStatefulModel`）或本轮已有图片生成时 `getMaxChatRetries()` 为 0，由外层运行时重放。重试次数来自 `config.maxTransientRetries`（-1 表示无限），退避上限默认 20s。是否可重试由 `error-handling.ts:isRetryableError` 判定：策略违规（policy violation）与 TokenDance 恢复动作一律不重试，排在自定义重试规则之前。
- 自定义输出重试规则（`match: "output"`）：`error-handling.ts:matchOutputRetryRule` 用 `keyword` 对 `outputContent.finalizeText().text` 去除内部引用后的可见文本做大小写不敏感子串匹配，已有原生搜索事件时不重放；`matchesCustomRetryRules` 跳过 output 规则，避免它把 API 错误判成可重试。命中仅在非反思循环、无错误事件、`completionLimitMessage == null`、无半截工具输入且 `canReplayInPlace()`（无工具调用/已执行副作用/生图）时生效：发 `retrying`，`abandonAttemptForReplay(message, { retireEmptyStep: true })` 发出带 `retireEmptyStep` 的 `attempt_discarded` 丢弃这次回复，再 `queueLoopNotice("output_rule_retry", { keyword })` + `flushLoopInjections()` 写入侧车提示行，并把交付的 part 移入当前轮 `currentInputParts`；宿主提供 `rebuildRequestHistory` 时同时 `applyHistoryReplacement` 让新注入行进入请求历史，然后退避重试。`retireEmptyStep` 让宿主在写提示前经 `narratorStore.retireDiscardedStep` 删除已空的 partial assistant 行并清空 `partialMessageId`（保留仍有内容/已执行工具的步骤走普通截断），使持久化顺序保持用户输入 → 侧车提示 → 重新生成的回复。上限 `MAX_OUTPUT_RULE_RETRIES`（3），`outputRuleRetryCount` 仅在成功 turn 后复位，切换模型共享本步预算；用尽后再命中会丢弃回复并发出 `invalid_state`（reason `output_rule_exhausted`，前端 `error-localization.ts` 映射 `outputRuleExhausted`）。侧车文案键为 `noticeOutputRuleRetry`（`shared/sidecar-body.ts`、`lib/sidecar-templates.ts`、`lib/i18n.ts`、`useVListLabels.ts`）。
- 空响应：默认最多重放 3 次；上游已确认服务过的 `usage_only` / `stop_without_content` 只重放 1 次（`loop.ts:maxEmptyResponseRetriesFor`）。OpenAI 协议的拒绝原文算正文，不走这里。
- HTTP 400 默认不进入普通重试。无状态请求收到不透明的 `REQUEST_BODY_INVALID` 或 `Improperly formed request.` 时，即使 HTTP 或 SSE 诊断状态为 400，也可在没有可见输出和已启动工具时专门重放最多 2 次（`MAX_MALFORMED_REPLAYS`）。`isPermanentBadRequest` 在此路径只按明确拒绝（`bad_request`、`invalid_request_body` 或 `retryable: false`）否决重放；可续传故障也不原地重放。重放被拒或额度用尽均不再进入普通重试，即使命中自定义规则且上限为 -1。上下文溢出和输出上限仍走各自的处理路径。回归见 `loop-provider-invalid-state.test.ts`。
- 请求体过大：`error-handling.ts:isRequestTooLargeError` 认 HTTP 413 和各家已知措辞（`request_too_large`、`request body too large` 等）；上下文溢出、欠费、拒答，或文案谈的是 token 时都不算。流内 `invalidState` 和抛错两条路径都先用 `drainStartedEarlyToolResults` 等已启动的工具并交付 `tool_result`，不启动排队中的调用，再结束请求并发 `request_too_large`；不原样重放。换掉旧媒体后重发由[调度与执行](../narrator/runtime/orchestrator.md)负责。回归见 `error-handling.test.ts`、`loop-provider-invalid-state.test.ts`、`request-rebuild-parity.integration.test.ts`。
- 按需计划反思：`executeToolAfterReflections` 在 ExitPlanMode 走「本次不反思」分支（且非反思循环内）时，把 `createPendingPlanReflectionRunner` 生成的运行器按 narrator + tool_use 注册到 `pending-plan-reflection.ts`，审批等待结束即注销（闭包持有本轮 `config`/`rows`）。
- 运行器 `runPendingExitPlanReflection`：只用审批卡已解析的输入；无法形成决策时交回人工（`handOverExitPlanReflection`），不 fail-closed 驳回；等待先被人工决定或本轮中止时，`discardExitPlanReflection` 丢弃合成 gate、不落库覆盖真实记录；登记的 gate 带 `onDemand: true`，审查过程不写 `narrator_tool_calls` 行（那一行仍是人的待批审批），结论只经 `resolvePermission` 落到该行，详见[反思门](../security/tool-permissions/reflection.md)。
- 请求准入（`config.beforeProviderRequest`）：每次实际 provider 请求（含重试）前调用，抛错即不发送；返回 `{ reprepare }` 表示这份请求准备于一次并发历史写入之前，循环以 `rebuildRequestHistory` 重建并强制新上游会话后再问，最多 `MAX_ADMISSION_REPREPARES`（3）次，无重建钩子或用尽则抛出 `reprepare`（编排器放的是原始身份冲突错误）。任何重建的 replacement 带 `resetUpstreamSession` 时，`applyHistoryReplacement` 同样强制新上游会话（来源见[上下文与压缩](../narrator/context.md)的对话身份）。
- 请求观测与准入分开：适配器 `onRequestStart` 调 `markRequestStarted`，每次真实尝试只向 `config.onProviderRequestStart` 报一次有效提供商和模型，不等延迟派发的 `api_request_start` 事件。回调返回观测时，连同本次 `startedAt` 冻结成 `modelRoute`，由 `api_request_start` 交给[请求记账](usage.md)，下次尝试重新采集。预检与反思不记，回调异常只警告，不阻断请求；见 `loop-service-tier.test.ts` 和[调度与执行](../narrator/runtime/orchestrator.md)。
- `ttftMs` 从 `markRequestStarted` 到首个 `isMeaningfulStreamEvent`（含网关排队通知），不是首个可见文字；`decodeMs` 从首个可落库内容算到结束。每个 `requestId` 分别累计[本地发送和网关接收耗时](usage.md)，首次记 TTFT 时冻结，不把后续重连算入。主循环和反思的 `api_request_end` 都传 `uploadMs` 和 `gatewayReceiveMs`。
- 缓存前缀锚点：非反思循环的每次请求在 `onRequestStart` 里 `rememberCachedPrefixAnchor`，优先用 `info.projectedTools` 保存适配器最终声明，附带 `transcript.lastHostRow()`（最后一条宿主行的 id/seq，跳过 `loop-row-` 前缀的内存行）与 `config.contextSummary`；用量到达后 `noteCachedPrefixAnchorUsage` 补 promptTokens/contextWindow。`applyHistoryReplacement` 带新系统提示时同步替换 `config.contextSummary`。见[缓存前缀分叉](cached-prefix-fork.md)。
- `config.promptCacheKey` 原样进请求参数（`promptCacheKey`），只有借用宿主缓存键的 full-prefix aside 会设，子代理根 session/cache 改由 `codexLineage.sessionId` 携带，见[分叉与前缀快照](../narrator/fork.md)；`config.stickySessionSeed` 同理进 `stickySessionSeed`，让凭证池先试直接父会话（子代理）或显示宿主（aside）的账号。
- 辅助 AI 调用（摘要、标题、反思等）的重试次数被硬限在 10（`error-handling.ts:getAuxiliaryMaxRetries`）。
- 流水线（Pipeline）：`pipeline-rules.ts` 校验并执行对工具输出的类 shell 管道规则，规则 4096 字符、最多 16 条命令、执行预算 250ms、输出 50000 字符；`pipeline-state.ts` 保存每个叙述者的捕获（最多 64 条），有控制工具集合 `isPipelineControlTool`。

## 从哪读起
- `server/lib/agent/loop.ts:agentLoop`：入口；`turnLoop` 在 `agentLoopInMetadataSnapshot` 内。
- `server/lib/agent/tool-executor.ts:executeTool`：单个工具调用的准入、权限、执行目标冻结（`freezeToolExecutionTarget`）与结果截断。
- `server/lib/agent/history-build.ts`、`loop-transcript.ts`：历史构造。
- `server/lib/agent/__tests__/loop-*.test.ts`：按行为拆分的循环测试（重试、空响应、反思、并行预检、工具结算等）。
- 流式与超时：`stream-progress.ts` 记录一次流式尝试的传输层进度，只用于说明卡在哪个阶段（`no_response_headers` / `headers_only` / `heartbeat_only` / `unparsed_data`），心跳不会延长任何计时器；`stream-timeout.ts`（实现在 `shared/stream-timeout.ts`）给读取加空闲超时与字节预算；`generate-first-token-timeout.ts` 只限制等首个输出的时间，不限整个生成；`stream-wakeups.ts:interleaveWakeups` 让循环在提供商事件之间也能处理中途启动的工具的结算。
- 流内容整理：`output-content.ts` 按车道累积输出（原生标识只在请求内有效，`outputIndex` 只是顺序）；`tool-input-stream.ts` 按 UTF-16 偏移增量解码工具入参字段；`citation-stream.ts` / `strip-citation-markers.ts` 与 `shared/citations.ts` 处理助手文本的来源引用（结构化注释与旧的文本标记两种来源，送模型前剥离旧标记）；`tool-use-id-dedup.ts` 保证历史里 tool_use id 唯一且字符集合法（`^[a-zA-Z0-9_-]+$`，跨提供商重放不被拒）。
- 重试相关：`retry-after.ts` 解析 `retry-after-ms`、`retry-after`、`ratelimit-reset`、`x-ratelimit-reset*` 等时间提示，只回答「何时可重试」，不判断是否瞬时；`abortable-sleep.ts` 是所有退避共用的可中断睡眠；`malformed-request.ts` 识别上游不透明的「请求畸形」并生成结构摘要；`error-diagnostics.ts` 与 `diagnostic-fetch.ts` 提供有界的错误诊断与连接密钥脱敏；`execution-timeout.ts` 里 0/缺省表示无墙钟期限，显式期限分块调度（单个 setTimeout 有 32 位上限）。
- 工具输出截断：`truncate.ts` 默认最多 2000 行 / 50KB，超出的完整输出落到临时目录 `narrafork-tool-output`，并有启动清理。
- 类型：`types.ts` 是 `AgentEvent`、`ApiError`、`ToolContext` 等宿主侧类型的汇集（协议部分的定义在 `shared/agent-protocol/types.ts`）。设置页 `frontend/components/settings/AgentSection.tsx` 编辑 `settings.agent` 的最大轮数等项。
- `server/services/reasoning-translation-*.ts`：按「可见性目标」调度的推理翻译（`translateDemand` 调用 `summaryGenerate`，经 publish 回调推补丁，由 `narrator-ws.ts` 与 `narrator-event-handler.ts` 使用）；不属于循环本身，归属未核实。

## 改它时
- 加一种 `AgentEvent`：改 `types.ts` 的联合类型，再在宿主的 `narrator-event-handler.ts:processEvent` 与 WebSocket/前端消费处处理；循环不负责持久化，只产出事件。
- 改重试规则：错误判定在 `error-handling.ts:isRetryableError`，策略违规与 TokenDance 恢复动作必须排在自定义重试规则之前；输出重试规则由 `matchOutputRetryRule` + `loop.ts` 的 `chatRetryLoop` 输出规则块消费（用 `attempt_discarded` 丢弃回复，经 `output_rule_retry` 侧车提示重试）；退避走 `abortable-sleep.ts`；畸形请求重放里宣告的 `delayMs` 与实际睡眠只算一次、共用同一个值。测试：`loop-output-retry-rule.test.ts`、`error-handling.test.ts`。
- 改历史投影要同时看 `history-build.ts` 与各适配器的 `buildHistory`；`loop-transcript.ts` 的内存行必须与数据库行同形，不要另造一套历史构造。
- 工具并行规则的单一来源是 `shared/tool-parallel-groups.ts`，改它要跑 `tool-execution-groups.test.ts` 与 `loop-*` 并行预检测试。
- 任何新增的主线程长耗时（压缩、哈希、大 JSON 序列化）按仓库规则放工作线程，且工作线程失败不得回退主线程（`tests/worker-main-thread-fallback.guard.test.ts` 扫描遗留的回退标识）。
- 测试：`agent/__tests__/loop-*.test.ts`、`tool-execution-groups.test.ts`、`tool-use-id-dedup.test.ts`、`error-handling.test.ts`、`retry-after.test.ts`。

## 相关
- [模型提供商](providers/index.md)
- [工具体系](tools/index.md)
- [执行后端](execution.md)
- [会话运行时](../narrator/runtime/index.md)：循环之外的运行调度、收件箱、发布与模型历史
