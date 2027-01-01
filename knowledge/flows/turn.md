---
id: flows.turn
title: 一轮对话
summary: 用户消息进入、排队、组装上下文、请求模型、流式输出、落库、广播到前端。
anchors:
  - server/routes/narrators.ts
  - server/routes/__tests__/narrators-message-admission.test.ts
  - server/services/gen-ui/input-request.ts
  - server/services/__tests__/gen-ui-input-request.test.ts
  - server/services/narrator-session.ts
  - server/services/agent-runtime/run.ts
  - server/services/agent-runtime/orchestrator.ts
  - server/services/agent-runtime/history.ts
  - server/services/narrator-executor.ts
  - server/lib/agent/loop.ts
  - server/services/narrator-event-handler.ts
  - server/websocket/narrator-ws.ts
  - frontend/lib/narrator-ws-manager.ts
  - frontend/hooks/useNarratorWS.ts
  - shared/progress-phase.ts
keywords:
  - 发送消息
  - 消息排队
  - queueMode
  - buffer_set
  - user_message
  - stream_event
  - POST /api/narrators/:id/messages
  - 流式输出
status: draft
verified_at: ad239d84a582cd76d099627e43c369f2fde1c6fd
---
# 一轮对话

从用户在输入框按下发送，到模型回复落库并出现在界面上的完整路径。工具执行、压缩、子代理各是这条路径上的分支，分别见各自的流程节点。

## 路径
1. HTTP 入口：`POST /api/narrators/:id/messages` 解析正文、附件、命令（路由的通用门先要求会话写权限；团队协调者另要项目写权限，否则 403 `TEAM_COORDINATOR_PROJECT_WRITE_REQUIRED`，WebSocket 的 `buffer_message` 同样；中断和撤回自己的排队消息不受此限，见[团队与成员](../collaboration/teams/records.md)）；`/new` 命令且叙述者空闲时直接建新叙述者并返回 201（`server/routes/narrators.ts`，`narratorRoutes.post("/:id/messages")`）。见 [会话生命周期](../narrator/lifecycle/index.md)。
2. 准入：调 `narrator-session.ts:acceptUserMessage`，在 `withNarratorStartAdmission` 内先把输入写进缓冲邮箱 `enqueueBufferedMessage`（满则 `ValidationError("Message queue is full")`）。见 [收件箱与唤醒](../narrator/runtime/mailbox.md)。
3. 分支，忙（运行中或有压缩在跑）：
   - `queueMode = interrupt` → `requestUrgentBufferedGuidance`；
   - `queueMode = tool` → `requestBufferedMessageSoftStop`；
   - `queueMode = turn`（默认）→ 只排队；
   - 三者都广播 `buffer_set`，HTTP 返回 202 `{ buffered: true }`；正常收尾后由 `run.ts:afterRunRelease` → `wakeInboxIfEligible` 唤醒消费；错误收尾保留队列，不自动重试。
   - 定时运行之后，真实的新人工 `turn` / `interrupt` 另起逻辑运行，不沿用旧任务来源；`tool` 指导及异步问题答案仍沿原续跑路径。
4. 分支，空闲且未被 `queueOnly` 压住：`tryClaimExecution` → `ensureNarrator` → `claimInboxHead` 认领刚入队的那条 → `feedMessageUnlocked`；HTTP 返回 201 带用户消息。
5. 落库用户消息：`feedMessageUnlocked` 经 `persistClaimedUserInput` 写 `narrator_messages` 与引用行，广播 `user_message`，把状态置 `working`，首轮设临时标题。见 [消息存储](../narrator/messages/index.md)。
6. 起运行：`runAgentLoop` → `agent-runtime/run.ts:startNarratorRun` 取得执行所有权（`tryClaimExecution(id, "run")`，已有所有者则 `started: false`），建 `RunControl`，进入 `executeRun`。见 [调度与执行](../narrator/runtime/orchestrator.md)。
7. 登记运行：`executeRun` 读取运行来源、确定执行主体，`prepareLogicalRun` 登记逻辑运行与交付目标（子代理才有交付目标，见 [子代理委派](subagent.md)）。[定时任务](../automation/scheduled.md) 经内部 `sendMessage` 提交任务 ID；该 ID 先进入收件箱的宿主执行意图；有旧运行时留在队首，待它释放后才创建新绑定，不从普通消息正文或来源标签推导。
8. 进入编排：`orchestrator.ts:runAgentLoopUnlocked` 每个 pass 先 `buildSystemPrompt`（契约 + 动态段 + 压缩摘要）再 `history.ts:buildRuntimeHistory` 取模型历史（最近压缩点之后）；有真实用户文本时先做知识库被动注入并持久化为 sys 行再重建历史。见 [提示词与注入](../narrator/prompts.md)、[模型历史](../narrator/runtime/model-history.md)。
9. 请求模型：`narrator-executor.ts:executeAgentLoop` 调 `agentLoop`，循环里构造请求历史、流式解析、重试。每次循环调用生成一个 `turnId`（`rootTurnId` 缺省同它），重试、工具后续请求与 in-turn reflection 复用；两者随 `ChatParams` 交给适配器，也经 `ToolContext` 供 Agent 委派血缘使用。见 [Agent Loop](../agent/loop.md)、[模型提供商](../agent/providers/index.md)。
   - `auto:` 在请求边界按[选路规则](../agent/model-catalog/sourcing.md)解析或刷新；只有主请求实际开始才记录[本次来源与原因](../agent/model-catalog/catalog.md)，预检、反思与菜单预测都不算。`api_request_start` 携带的快照在请求结束时进入[用量明细](../agent/usage.md)，一次请求开始不代表已保存回复。
   - 传输层分开记录本地发送和网关接收，循环遇到首个有效事件即冻结（排队通知也算）。`api_request_end` 将 `ttftMs` 与可选 `uploadMs`、`gatewayReceiveMs` 传给[使用记录](../agent/usage.md)，不以首段正文或前端显示时间代替。
   - 危险反思是嵌套请求，复用父请求的历史和工具声明。审查通知仅随本次请求发送；内部 `done` 上的结构化文本决策由 `runReflectionLoop` 消费，不写回父会话。
10. 消费事件：`executeAgentLoop` 对每个事件调 `narrator-event-handler.ts:processEvent`：`stream_text` 等只广播；`block_complete`、`assistant_message`、`tool_result` 落库后再广播。落库失败：`block_complete` / `assistant_message` 抛 `CriticalEventPersistenceError` 中止，`tool_result` 则广播 `warning` 继续。`executeAgentLoop` 等 `processEvent` 返回才取下一个事件，所以落库在 `withDbRetry` 里重试锁冲突的整个预算期间，循环停在这里等；预算用尽或遇到未重试的原始锁错误时，`CriticalEventPersistenceError` 的文字以 `DbBusyError` 的目录句子结尾并照搬它的 `messageCode`（`DB_BUSY`，探针知道谁占锁时是 `DB_BUSY_HELD_*` 并带秒数和占用者，见[主线程性能规则](../platform/main-thread.md)），`warning` 的文字是 `DB_BUSY` 的 catalog_error 串，编排器收尾时把原始锁错误也换成 `DbBusyError`，所以界面显示本地化文案而不是 "database is locked"。运行照旧停止，不重放这一轮。
11. 广播：`dualBroadcast` → `narrator-ws.ts:broadcastToNarrator` 发给订阅了该叙述者的 WebSocket 连接，同时向事件总线发 `narrator:message_broadcast`。见 [HTTP 与 WebSocket](../platform/http-ws.md)、[事件总线](../platform/event-bus.md)。
12. 前端接收：`narratorWSManager` 单连接分发 → `useNarratorWS` 按 `type`（`message`、`user_message`、`stream_event`、`permission_request` 等）调回调更新面板。见 [数据获取与实时同步](../frontend/data-flow.md)。
   - 原生[消息列表](../frontend/narrator-ui/message-list.md)初订和重连都等本订阅的 `streaming_snapshot`，再经 REST 核对窗口，补回断线期间的缺口。流式快照本身不证明历史完整。
   - 旧式 WS 补拉仍由持有消息快照的订阅整批应用后一起确认游标和版本。
13. 分支，模型本轮带 tool_use：转 [一次工具调用](tool-call.md)，工具结果回到步骤 9 的下一轮；无 tool_use 则 `done`。
14. 分支，上下文占用超阈值：转 [一次上下文压缩](compaction.md)。
15. 分支，请求出错：`executeAgentLoop` 把结果归类（上下文超长、可重试错误、余额不足、模型不可用、中断、最大轮数），orchestrator 据此调 `handleContextOverflow` / `handleTransientError` 或收尾。见 [中断与恢复](../narrator/recovery.md)。
   - 请求体过大时先结算已启动的工具，再省略较早的媒体。已经完成或保留助手步骤时从历史续接，不重新附加用户输入。见[调度与执行](../narrator/runtime/orchestrator.md)。
   - 永久性请求体拒绝在 [Agent Loop](../agent/loop.md) 即终止：SSE `invalid_state` 和 HTTP `error` 均携带原始错误说明及诊断，`executeAgentLoop` 置 `hasError`，不交给外层重试。
   - 已被既有规则准入的新 pass（例如工作区重放、held 运行接收明确输入）才会在模型调用前清旧 `hadError`、`terminalStatus` 与 `finalText`；须仍存活、持有当前 owner、未取消，并成功写回 `working`（`unlessArchived`）。后续成功不继承旧错误；后续再失败则保留这一次的错误。
   - 轮后 `injection-drain` 仅在 `hadError` 为 false 时消费注入并续跑；失败前排队的 Watch/agent 通知不是恢复授权。没有获准的新 pass 时保留失败终态；取消与 held 的停止规则不因错误清理而改变。
16. 收尾：`run.ts:finishRun` 汇总终态、（子代理）提交交付结果、`settleStatus` 把叙述者置回 `idle`（`substatus` 为 `unread` / `error` / `interrupted` / `timeout`），释放所有权后 `afterRunRelease` 仅在允许时检查排队输入并唤醒下一轮；真实失败不自动唤醒。

- 画布普通文字：`X-NarraFork-Canvas` 只接受目标与 URL 会话一致的链接，不解释为命令。路由预检后，SQLite 写入事务和 PG 队列的每次重试都按真实账号、目标会话与当前可见画布再次鉴权；来源取通过校验的发布记录，不能用请求正文或链接里的会话号替代。带 `clientSubmissionId` 的重放指纹包含去掉导航参数的画布定位符，不能与手输或另一画布混用。`requestId` 绑定的答复经[独立问题路径](../narrator/questions-plan.md)回原提问会话。
- 消息落库、重试和重启重放共用[入队时冻结的来源](../narrator/runtime/mailbox.md)，正文不拼接来源文字。用户气泡在真实作者旁显示「来自画布」，模型在 [sender 标记](../narrator/prompts.md)读取渠道，均不因此获得任何权限。

## 改它时
- 加一种新的输入来源（像 IM、定时任务）：要走步骤 2 的缓冲邮箱与步骤 4 的认领，不要绕过 `acceptUserMessage` 直接起 `runAgentLoop`；同时看 `sendMessage` 的 `origin` 归属参数。
- 加一种新的 `AgentEvent`：`loop.ts` 产出、`narrator-event-handler.ts:processEvent` 的 `switch` 加分支、`server/websocket/narrator-ws-types.ts` 的消息类型、`useNarratorWS.ts` 的 `switch`、以及它的界面落点一起改；`executeAgentLoop` 若要据此终止或归类也要加。
- 改"什么算一次终态"：`executeAgentLoop` 的结果字段、`orchestrator.ts` 的分支、`run.ts:finishRun` 三处要对齐。
- 改发给模型的内容：步骤 8 的 `buildSystemPrompt` 与 `buildRuntimeHistory`；循环内另有 `history-build.ts:buildAdapterHistory` 的仅供模型的投影，别在两处各改一半。
- 改排队语义：`queueMode` 的三个分支在 `acceptUserMessage`，消费端在 `inbox.ts` / `prepareQueuedRunInput`，前端的 `buffer_set` 展示一起看。

## 相关
- [会话运行时](../narrator/runtime/index.md)
- [一次工具调用](tool-call.md)
- [一次上下文压缩](compaction.md)
- 「未核实」：步骤 8 中知识库被动注入之外，orchestrator 在每个 pass 里还有多少类 sys 行注入（工作区变更通知等）没有逐一列出。
