---
id: narrator.runtime.orchestrator
title: 调度与执行
summary: orchestrator、run、transition、ownership：一次运行从开始到结束的状态与边界。
anchors:
  - server/services/agent-runtime/orchestrator.ts
  - server/services/agent-runtime/run.ts
  - server/services/agent-runtime/transition.ts
  - server/services/agent-runtime/ownership.ts
  - server/services/agent-runtime/input.ts
  - server/services/agent-runtime/context.ts
  - server/services/agent-runtime/policy.ts
  - server/services/agent-runtime/checkpoint-stop.ts
  - server/services/agent-runtime/plan-approval-restart.ts
  - server/services/agent-runtime/auto-forced-switch.ts
  - server/services/agent-runtime/model-availability-wait.ts
  - server/services/agent-runtime/inherited-model.ts
  - server/services/auto-sticky-source.ts
  - server/services/narrator-session.ts#applyRuntimeModel
  - server/services/narrator-session-state.ts#prepareRuntimeModelObservation
  - server/services/__tests__/agent-runtime-model-inheritance.test.ts
  - server/services/agent-runtime/prepare-prefix-request.ts
  - server/services/agent-runtime/finalization-reads.ts
  - server/services/agent-runtime/prompt-characters.ts
  - server/services/request-too-large-recovery.ts
  - server/services/turn-continuation-decisions.ts
  - server/services/turn-continuation-registry.ts
  - server/services/__tests__/agent-runtime-orchestrator-contract.test.ts
  - server/services/__tests__/narrator-interrupt-task-guard.test.ts
  - server/services/__tests__/request-rebuild-parity.integration.test.ts
  - server/services/__tests__/terminal-watch-real-wake.integration.test.ts
  - server/services/__tests__/run-registration-identity.test.ts
keywords:
  - startNarratorRun
  - runAgentLoopUnlocked
  - RunControl
  - ExecutionOwner
  - NARRATOR_EXECUTION_BUSY
  - controlRun
  - detach
  - takeover
  - 接管
  - 配额等待
  - 请求体过大
  - media_omitted
  - auto 自动切换
  - 跟随父会话模型
  - RuntimePolicy
status: draft
verified_at: f48eb7fcb
---
# 调度与执行

一次运行从 `startNarratorRun` 进入，由 `ownership.ts` 保证同一叙述者同一时刻只有一个执行者，`orchestrator.ts` 跑模型回合，`transition.ts` 决定失败后怎么恢复。共享件归属：`context.ts`、`policy.ts`、`input.ts`、`finalization-reads.ts` 只被本节点使用，故锚在这里；`limits.ts` 归[收件箱与唤醒](mailbox.md)。

## 关键规则
- 所有权：`tryClaimExecution` 是同步 CAS，已有 owner 返回 null；owner 的 `release()` 只在自己仍是当前 owner 时生效，晚到的收尾不能释放新执行（`ownership.ts`）。种类只有 `run` 与 `tool-replay`。
- 启动结果：`startNarratorRun` 在 `acceptingRuns` 为 false 时返回 `notStartedReason: "admission_closed"`；owner 已被占返回 `"owned"`。`stopNarratorRunAdmission` 同时冻结检查点停止准入（`run.ts`）。
- 起跑日志：每次真正起跑写一行 info「Run started」，`entry` 是请求里的 `RunEntry`（`message`、`queued_message`、`continue`、`recovery`、`restart_recovery`、`update_recovery`、`tool_reexecution`、`retry`、`edit`、`spec_continuation`、`injection`、`question_answer`、`inbox_wake`、`subagent_start`；没给是 `unspecified`），另带 `inboxWake`、`recovered`、空文本标记；没起跑写 debug「Run not started」。`entry` 只用于日志，没有代码按它分支。`narrator-session.ts` 的每个 `runAgentLoop` 入口、`subagent-runner.ts` 和重启/更新恢复都填它，一轮没有可见输入时靠这行查是谁起的。
- 收件箱门槛：`run.inboxWake` 为真时，第一次排空收件箱（`drainAndPersistPendingInjections`）没交出任何输入就不发模型请求，写 info「Run stopped before its model request: no unread input」后结束（`orchestrator.ts:runAgentLoopUnlocked`）。
- 执行主体：优先 `req.principal`，其次 `binding.principal`，再次会话的当前用户或注册的主体；仍为 undefined 则不启动并记警告（`executeRun`）。定时派发通过[收件箱](mailbox.md)另起运行，在 `binding.scheduledTaskId` 记录服务端任务来源；宿主自动续跑、恢复及定时委派保留绑定，主会话中独立的新交互不会继承此前的定时来源。模型不能从输入字段伪造任务来源；精确回放按[恢复规则](../recovery.md)判断。
- 定时回合在请求模型前，用 `startTurnForRuntime` 持久化宿主提供的 `$scheduledRun` 来源；缺少逻辑运行 ID 或回合来源未能落库时停止，不执行模型。该记录用于精确回放，不从历史文本还原。
- `beforeQuestionModelInput` 在模型收到实际异步答复前复核未采用回执的主体/定时来源；混合或无法验证时 CAS 写入同一逻辑运行、更新 live 绑定并记录精确回合，只禁止跨会话 Recall。持久化失败不发请求；回合重入、委派和工具重放保留限制。
- 工具执行中收到的长答复，邮箱仅保留短通知和原消息指针。历史重建后按原消息 ID 从 `questionModelReceipts` 更新本轮回执候选，避免短通知被去重后漏认全文；是否真正消费仍看送给模型的输入，不能用落库成功代替。
- 定时运行遇到真正的新人工 `turn` 或 `interrupt` 队首，返回 `separateHumanInput`；`executeRun` 结束旧逻辑运行并允许收件箱另起运行，不复用旧权限。`tool` 指导和异步问题答案是原运行的延续，不触发此分支。
- 取消与期限：`RunControl.cancel` 是整次运行的取消；调用方信号只取消其精确调用；`deadlineAt` 为绝对期限，到期置 `timedOut` 并取消，恢复与 detach 不重置。
- 控制动作（`controlRun`）：
  - `stop`：停当前回合；有 hold 则运行保持，无 hold 则同时取消整次运行；`run.wake` 存在（停靠中）返回 false。
  - `cancel`：取消运行并唤醒停靠；无 run 返回 false。
  - `detach`：仅在有前台等待者、有投递目标且尚未 `finalizing` 时成功，把前台调用方交回、运行继续成任务。
  - `hold`：接管，加 `taken_over` 子状态；`finalizing` 时返回 false。
  - `release`：运行中则标记已释放并唤醒；已结束则起一个有界 owner 投递保留的结果。
- 终态：`finishRun` 先置 `finalizing`；事件类型按顺序判定：超时 `timed_out`、错误 `failed`、中断 `cancelled`、否则 `completed`；被中断（`interrupted`）时不计为错误，超时则同时记为错误。
- 真实运行收尾通知：`executeRun` 等循环 finalizer 清除 `_loopRunning` 并提交最终 `lastStopReason`，仅在 `owner.release()` 成功且不是 checkpoint stop 时发 `notifyAgentInboxChanged`，然后才进入 `afterRunRelease`。错误/用户中断即使禁止自动唤醒也仍通知界面；通知不是允许自动恢复的许可。`afterRunRelease` 仍受运行准入与 `allowInboxWake/_resumeBufferedAfterLoop` 限制（`agent-runtime-orchestrator-contract.test.ts` 覆盖 normal/error/user_interrupt 的释放时序）。
- 回合失败恢复（`transition.ts:selectRuntimeRecovery`，纯函数），按顺序：
  - 中止 → `aborted`；欠费 → `payment`；模型不可用 → `model-unavailable`；上下文溢出 → `overflow`；请求体过大 → `request-too-large`。
  - 无状态模型的可重试错误 → `retry-exhausted`（提供方循环已重试过，外层不再重放）。
  - 有状态模型的可重试错误或 Codex 静默断开 → `backoff`；`bypassRetryLimit` 时 maxRetries 为 -1。
  - 其余 → `completed`。
- 失败状态按 pass 结算：`onErrorCleanup` 可提前置 `hadError` 并记录 `terminalStatus`；只有既有续跑规则已准入的新 pass（例如工作区重放、held 运行接收明确输入）到达模型调用前，才可清旧 `hadError`、`terminalStatus`、`finalText`。先检查 `active.alive`、当前 owner 与未取消的请求信号，成功写 `working`（`unlessArchived`）后再次检查；归档拒绝写入则中断，不清旧状态。新 pass 成功后不遗留旧诊断；新 pass 失败则按其自身错误收尾（`orchestrator.ts:runAgentLoopUnlocked`）。
- 每个 pass 开始时重读的叙述者配置（模型、权限模式、覆盖项等）和前缀构建读的行都按列投影（`orchestrator.ts:PASS_NARRATOR_COLUMNS`、`PREFIX_NARRATOR_COLUMNS`，经 `narratorService.getColumns`），不读整行大列；不缓存，改配置后下一次请求即生效。轮后自动压缩用上次的占用快照按当前有效窗口重算，不能直接将之前的百分比与新窗口的阈值比较。见[一次上下文压缩](../../flows/compaction.md)。运行的 `finally` 把请求期间留在内存的上下文用量快照写库一次（`flushNarratorContextUsage`，见[上下文与压缩](../context.md)）。
- 能力上限的刷新比 pass 更细：`refreshToolLoading` 在每次准备请求前缀（含重建）时，经工具变更队列重读当前 traits、来源链与禁用项。`config` 的 getter 使用同次请求的工具视图。子代理新获准的内置工具经 `grantedBuiltins` 参与声明，不能追加时才重开基线。
- 组装 `AgentConfig` 时，orchestrator 从 `freshNarrator.traits` 恢复 `codexLineage` 与 `promptCacheKey`：子代理根 session/cache 在 `codexLineage.sessionId`，通用 `promptCacheKey` 经 `narratorPromptCacheKey` 读取，来自 full-prefix aside 的 `prompt-cache-key:` trait，记录源在当前 provider 的实际缓存键；普通子代理即使遗留旧通用 trait 也会忽略它，新建子代理不再写后者，二级 aside 的普通 Responses 子线程键与 Codex 根键因此可以不同。`rootTurnId` 取血缘里的根 turn（缺省由 loop 等于本次 turnId）；`stickySessionSeed` 对子代理取直接 `parentNarratorId`，对顺便提问取 `askInPassingGroupId`，而 `stickySessionKey` 仍是当前 narratorId。血缘 trait 不下发前端，且只有 Codex 模式投影到线上，见 [Codex](../../agent/providers/codex.md)。
- 轮后的 `injection-drain` 只在 `hadError` 为 false 时排空注入并续跑；失败前排队的 Watch/agent 通知不能自行授权恢复。没有获准的新 pass 时，真实失败保留错误终态，`allowInboxWake` 为 false，排队输入保留。错误清理不扩大续跑来源，也不改变取消、held 本地 Stop 与整次运行取消的区别。
- 请求体过大：`request-too-large-recovery.ts` 按同一套投影列出这次请求真正带上的图片和音视频，从最旧的开始换到剩下不超过一半，写一行 `media_omitted` 提示后立即重发，仍被拒就再来一轮。模型看过的先换；从没送达的（例如用户刚发的图）只在没有更旧的可换时才动，一次运行最多换 8 轮（`MAX_UNDELIVERED_MEDIA_OMISSIONS`），避免模型反复读同一个传不过去的文件。没有可换的就以 `request_body_too_large` 结束。发送前不做体积预算。
- 重发时，本次 pass 已完成过助手步骤（`completedAssistantTurn`）或 `finalizeOrCleanupPartialMessage` 保留了流式步骤，就只从历史续接，不另附原输入。否则保留未落库的当前输入，避免首次请求被拒后丢失提示。见 `request-rebuild-parity.integration.test.ts`、`agent-runtime-orchestrator-contract.test.ts`。
- 预算：上下文溢出重试 2 次（`MAX_CONTEXT_OVERFLOW_RETRIES`），回合中断重试 3 次，配额等待每次运行 3 次，`auto:` 源切换每次运行 3 次（`MAX_AUTO_SWITCHES_PER_RUN`）。
- 常规选源：`resolveSessionModel` 从 `resolveEffectiveModel` 同一次解析拿到具体值和[自动选路决策](../../agent/model-catalog/sourcing.md)。激活时 `lastServedProvider` 只取最近压缩点之后本会话自己的 assistant 回复，返回完整 `供应商:模型`（消息没存模型时只有供应商）；预选结果不作为沿用依据，强制切换的目标除外。
  - `getRuntimeSettingsOverride` 在请求边界先等待继承解析。普通选择遇设置修订变化，或上次 auto 请求已经发出、历史已重置时，`applyRuntimeModel` 重算来源与实际思考强度；重试也在此列。当前来源（`_lastRequestBinding`）不能服务而换走时，计入本次运行的 `auto:` 切换次数；到上限后不再换，照常发出请求，由等待或报错处理。规则或设置修订引起的换源不计。
  - `prepareRuntimeModelObservation` 冻结本次选择、模型、提供商、设置修订和决策。只有所有权仍有效、会话存活且历史代际与实际请求匹配时，`onProviderRequestStart` 才更新沿用依据与[运行摘要](../../agent/model-catalog/catalog.md)；未发出请求不算观测。
- 配额耗尽后的强制切换另见 `auto-forced-switch.ts`：等待不超过 15 分钟则等，否则尝试另一个能服务同模型的来源；`<前缀>:<模型>` 不切换。判断对象是实际失败的完整绑定（`config.model`，同一轮里可能已换过源），同一网关的另一渠道也算别的来源；它仍能服务时普通错误不切换。连续连不上的来源不算能服务（见[自动选源](../../agent/model-catalog/sourcing.md)）：循环内重试发现有别的来源可去时不再等退避，直接换源重试。
- 计划批准：响应仍在流式时只标记，等响应落定再压缩并中止；响应落定前结束则丢弃批准（`plan-approval-restart.ts`）。
- 检查点停止：`CheckpointStop` 是进程内释放，不是取消也不是终态；orchestrator 遇到时不写终态，保留待重启接手（`checkpoint-stop.ts`、`orchestrator.ts` 收尾分支）。
- 跟随父会话模型：每次更新用代际作废旧解析，请求边界 `settle` 一次后清除错误（`inherited-model.ts`）。
- `prompt-characters.ts:countRuntimeSystemCharacters`：未在生产代码中找到调用方（未核实是否仍需要）。

## 从哪读起
- `run.ts:startNarratorRun`、`executeRun`、`finishRun`、`controlRun`。
- `orchestrator.ts:runAgentLoopUnlocked`（回合循环与收尾）、`runtimeBasePrompt`。
- `transition.ts` 与同目录 `*.test.ts`（`plan-approval-restart`、`auto-forced-switch`）。

## 改它时
- 新增一种失败恢复：先在 `transition.ts` 的 `RuntimeRecoveryTransition` 与 `settleRuntimeRecovery` 加分支，再在 orchestrator 对应的 `[continuation-source: …]` 处理，并同步 `turn-continuation-registry.ts` 的来源。
- 改失败后的 pass 边界：同时看 `agent-runtime-orchestrator-contract.test.ts` 的合法重放、空成功输出、二次失败、归档竞争与 held 明确输入用例，以及 `terminal-watch-real-wake.integration.test.ts` 的 Watch/agent 通知在失败前排队与失败后送达用例；不能靠清错误锁存让异步通知变成恢复授权。
- 改绝对期限或运行绑定：`run-registration-identity.test.ts` 的 A2 等模型 pass 真正开始后触发运行实际调度的 deadline 回调，不以准备阶段必须在短墙钟预算内结束为前提；M3 另外覆盖启动时已经到期、不执行模型的路径。
- 中断测试（`narrator-interrupt-task-guard.test.ts`）在发下一条消息前等 `isLoopRunning` 为假且状态为 `idle`。中断清理先写 `idle`，再写任务提醒，二者都可能早于 `executeRun` 释放执行权。
- 新增控制动作：改 `RunControlAction` 与 `controlRunUnlocked`，注意 `finalizing` 与 `detaching` 的竞争约定。
- `ownership.ts` 末尾会改写旧热重载遗留的 Map/Set；改字段名前先看 `adoptLegacyMap`。

## 相关
- [收件箱与唤醒](mailbox.md)
- [输出发布](publication.md)
- [模型历史](model-history.md)
- [会话生命周期](../lifecycle/index.md)
