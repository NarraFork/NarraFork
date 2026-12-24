---
id: narrator.lifecycle.run-control
title: 运行与停止
summary: 创建会话、启动一次运行、停止与中断、归档与删除；narrator-service 各部分的分工。
anchors:
  - server/services/narrator-control.ts
  - server/services/narrator-archive.ts
  - server/services/narrator-session-state.ts
  - server/services/narrator-event-handler.ts
  - server/services/narrator-subagent.ts
  - server/services/narrator-purge.ts
  - server/db/schema.ts
  - server/lib/narrator-utils.ts
  - frontend/hooks/useNarrator.ts
  - frontend/hooks/useNarratorReadable.ts
  - frontend/lib/agent-reference-store.ts
  - frontend/lib/api/narrators.ts
  - frontend/routes/narrators/
  - frontend/types/narrator.ts
keywords:
  - acceptUserMessage
  - feedMessageUnlocked
  - ensureNarrator
  - activeNarrators
  - narratorCreationLocks
  - withNarratorStartAdmission
  - enqueueBufferedMessage
  - claimInboxHead
  - queueMode
  - Message queue is full
  - prepareNarratorCreation
  - publishNarratorCreated
  - executeAgentLoop
  - processEvent
  - block_complete
  - persistContentCheckpoint
  - CriticalEventPersistenceError
  - reportUnsettledRunLoopError
  - authorizeAgentControl
  - finalizeInterruptedRun
  - keepIdleError
  - transitionNarratorArchiveGroup
  - isAskInPassing
  - archivedWithNarratorId
  - narrator:status_changed
status: draft
verified_at: e172e541789f2cf90631a05a27a11d030e499fff
---
# 运行与停止

创建、状态写入在 `narrator-service`，运行一轮在 `narrator-session`，单次 agent loop 的事件消费在 `narrator-executor` 与 `narrator-event-handler`；叙述者间控制在 `narrator-control`，归档在 `narrator-archive`。

## 关键规则
- `narrator-session-state.ts` 区分活动会话的预选决策 `_autoRoute` 和最近一次真实请求的提供商 `_lastRequestProvider`；`resetActiveUpstreamSession` 清掉[来源观测](../../agent/model-catalog/catalog.md)，递增活动会话的请求代际，使旧回调不能恢复已清除的来源。
- `POST /api/narrators`：侧栏继承项目设备提交 `deviceProjectId`；若同时给出 `contextProjectId`，两者必须一致。路由对有效项目校验写权限、解析设备并把项目存为会话上下文，供运行时解析同一设备；只有显式 `contextProjectId` 选择项目页可见性默认值，单传设备项目不自动公开会话（`tests/server/routes/narrator-create-device.test.ts`）。
- 创建：`narratorService.create` 先 `prepareNarratorCreation` 组装行（校验 handle、项目、工作区、traits，`kind` 为 knowledge/setup/bot 时预装对应工具/提示词），再由 `createPreparedNarratorInTransaction` 在同一事务里同步断言并插入，提交后 `publishNarratorCreated` 做事件副作用（`narrator-service.ts`）。
- 运行入口 `narrator-session.ts:acceptUserMessage`：先在 `withNarratorStartAdmission`（按叙述者串行）内把输入写进缓冲邮箱 `enqueueBufferedMessage`（满则 `ValidationError("Message queue is full")`）；空闲则 `claimInboxHead` 认领并 `feedMessageUnlocked` 立即起跑，忙则按 `queueMode`（turn / tool / interrupt）排队、软停或紧急插入。
- `feedMessageUnlocked` 把状态置为 `working`（`updateStatus(..., "working", { setTurnStart })`），`ensureNarrator` 懒创建内存中的 `ActiveNarrator`（`activeNarrators` 表），同一叙述者的重建用 `narratorCreationLocks` 去重。
- `BufferedExecutionIntent.scheduledTaskId` 由宿主设置，定时输入排队期间保留此身份并要求新运行；它不作为旧运行的新 pass 被认领，也不取自普通消息或模型。见[收件箱与唤醒](../runtime/mailbox.md)。
- 人点的重试与继续：`retryLastMessage`（历史步骤 `rewindHistoryForRetry`：找人的最后一条消息、删其后的输出但保留宿主写的非回合行，再起循环）与 `continueNarrator`；它们怎么判定目标与末尾输入见[中断与恢复](../recovery.md)。
- 一轮执行：`runAgentLoop` → `narrator-executor.ts:executeAgentLoop`，它把 `agentLoop` 事件交给 `narrator-event-handler.ts:processEvent` 落库/广播，并把结果归类（上下文超长、可重试错误、余额不足、模型不可用、中断、最大轮数等）返回给 session 层决定重试、压缩或收尾。`executeAgentLoop` 的调用点在 `agent-runtime/orchestrator.ts:runAgentLoopUnlocked`，位于 `while (active.alive && owner.isCurrent())` 循环内（已核对）；子代理是否只跑一次、走不走这条路径：未核实。
- 运行失败兜底：仍处 working/waiting 的叙述者被置回 `idle` 并带 `substatus: ["error"]`（`reportUnsettledRunLoopError`）。
- 中断收尾：`narrator-session.ts:finalizeInterruptedRun` 调 `updateStatus(..., "idle", { substatus: ["interrupted"], unlessArchived: true, keepIdleError: true })`；已是 `idle` 且带 `error` 的会话保持原样，不改成 interrupted。跳过与写入都以 `updateStatus` 自己在读 Worker 上的观测为准，再在事务里 `assertNarratorRead` 复核，期间被并发改动则抛 `RuntimeReadConflictError` 而不覆盖（`narrator-persistence.ts`；`finalizeInterruptedRun` 只记 warn）。
- 文本/推理块的落库点是 `block_complete`，不是流式增量：`processEvent` 的 `stream_text` 分支只更新内存快照并广播 `stream_event`；`block_complete` 分支先 `openStep` 保证存在部分消息，再经 `persistContentCheckpoint`（调用 `narratorStore.writeStepItem`）写入 text / reasoning 块。`executeAgentLoop` 里“文本块不在流式期间增量落库、只在内存里等到回合末”的注释已过时，以此为准。
- 中断后的排空：`config.signal` 已 abort 时，executor 仍继续处理 `tool_result`、`block_complete`、`error` 三类事件，其余事件丢弃（`executeAgentLoop`）；`block_complete` / `assistant_message` 处理抛错则升级为 `CriticalEventPersistenceError` 中止循环，其他事件只记日志（`tool_result` 失败另向前端发 `warning`）。原因是锁冲突（`DbBusyError` 或原始锁错误）时，这个错误照搬 `DbBusyError` 的 `messageCode`（`DB_BUSY` 或写明占锁者的 `DB_BUSY_HELD_*`）和参数、文字是目录句子，`warning` 也改发 `DB_BUSY` 的 catalog_error 串（`narrator-event-handler.ts`、`narrator-executor.ts`，`narrator-executor.test.ts` 的 database lock contention 用例）。
- 删除（`narrator-service.ts:remove`）是墓碑：一个短事务停掉为它运行的东西（终端行、后台任务、缓冲输入、网关映射、团队、通讯关系、工作区面板），把主会话分叉脱钩、子代理先一并删除，清掉唯一键（handle、modeltrace_key、oauth_provision_key），写 `narrators.deleted_at` 后返回；随后发 `narrator:deleted`。子会话与策略依赖都按 id 游标分页处理、不设 1000 个上限：子代理递归删除，存活分叉在墓碑事务里用一条按父 id 的 UPDATE 全部脱钩（不再用 `inArray` id 列表），事务里只复核没有存活的子代理子会话（有则 `RuntimeReadConflictError`）；策略依赖冻结跳过已墓碑者，活依赖分页冻结。跑在执行器会话里的终端，停止记录在同一事务里写入、提交后送达，shell 不会在行删掉后无人管理（见[终端运行时](../../platform/terminal.md)）。
- 墓碑之后对所有读者都不存在：ACL（`canReadNarrator`/`canWriteNarrator`/`judgeNarratorAccessBatch`，管理员也拒绝）、列表谓词 `narratorReadableWhere`（管理员只剩墓碑过滤）、原始 SQL 可读片段、搜索范围、`getById`/`getColumns`/`getByHandle`/`listNamed`。所以不能再打开、分叉、订阅或收消息。
- 历史由 `narrator-purge.ts` 在后台删：每个事务最多 250 行且超过 50ms 即停（至少推进一步），之后暂停 3 倍耗时；顺序为：继承其 ref 的活会话先物化（`materializeChildrenOf` 按 id 游标分页遍历，单个读者完成即断开链接，每页预算用尽则重试继续；单次 purge 最多 10000 页）→ 自己的 ref → 自己的 `api_requests` → 自己拥有的消息（还有别人读的移交给读者，优先活会话，工具行一起移、不带执行权；没人读的连工具行、块一起删）→ 其余子表 → 最后一个小事务删行。子会话先清；每步都只处理剩下的行，所以重启后从启动扫描（`recoverNarratorPurge`）和每 10 分钟的重扫接着做。测试里不自动跑，用 `drainNarratorPurge`。
- 控制：叙述者对另一叙述者的 stop / steer / archive 必须持有目标登记的 controller 授权，且调用方上限允许编排、未到最大委派深度、其执行用户当前对目标有写权限（用户行经读 Worker `worker-required` 读取，读失败则调用报错、不放行）；用户正接管（run hold）时 stop/archive 被拒（`narrator-control.ts:authorizeAgentControl`）。人通过 HTTP 的操作走普通写 ACL，不经此处。
- 归档不改变会话的工作目录，也不释放它对目录的保护。[删除工作树](../../git/worktrees.md)会按依赖会话的 ID、目录和工作区修订核对，实际迁出后才能撤销登记。
- 归档：`narrator-archive.ts:transitionNarratorArchiveGroup` 对父会话和满足条件的“顺带提问”子会话（`isAskInPassing`，最多 200 个，超出报错）成组切换 `archived` / `idle`。先做运行时取消（`prepareNarratorArchive`），再在单个事务内改状态，仅提交后才发 `narrator:status_changed` 和 WS `status_change`；归档子会话记 `archivedWithNarratorId`，只有它们会随父会话一起恢复。恢复提交后 `reconcileRestoredSubagentAlias` 只给真正的团队成员登记空闲别名（主会话分叉有 parent 也不写），已占用的名字留给当前的活成员，同一笔写入更新它拥有的 agent 任务别名。
- 上游会话重置：`narrator-session-state.ts:resetActiveUpstreamSession` 是压缩、计划压缩、撤回/回退、清除上下文的汇合点；它先遗忘该叙述者的缓存前缀锚点（叙述者不活跃也执行），再给活跃会话置下次请求开新上游会话，见[缓存前缀分叉](../../agent/cached-prefix-fork.md)。
- 所属项目、权限等不在此展开，见各自节点。
- `TEAM_TRAIT` 定义在无依赖的叶子模块 `shared/team-trait.ts`，`narrator-utils.ts` 与 `shared/project-teams.ts` 都原样转出，`isTeamNarrator` 的判断不变。`narrator-utils.ts` 在 DB 读 worker 的模块图里，不能改从 `shared/project-teams.ts` 导入（`db-worker/__tests__/module-boundary.test.ts` 的白名单只收这个叶子）。

## 从哪读起
- `server/services/narrator-service.ts:narratorService`（CRUD 与状态）、`prepareNarratorCreation`。
- `server/services/narrator-session.ts:acceptUserMessage`、`feedMessageUnlocked`、`ensureNarrator`。
- `server/services/narrator-executor.ts:executeAgentLoop`。
- `narrator-session-state.ts`：`ActiveNarrator` 与缓冲邮箱/待决权限等内存状态类型；`withNarratorWorkAdmission` 还把这次工作的数据库读放进根会话的读范围，让一个团队的读在读池里和别的团队轮流（见 [Worker 隔离](../../platform/workers.md)）；`narrator-subagent.ts` 只是子代理模块（alias/team/executor/runner/tools）的再导出桶。
- 前端：`hooks/useNarrator.ts`（列表/分页/详情及文件树状态、回退预览等 hooks）、`lib/api/narrators.ts`（API 客户端）、`routes/narrators/`（`$narratorId`、`archived`、`index`、`workspace`）、`types/narrator.ts`（待决权限与异步提问类型）、`lib/agent-reference-store.ts`（按 WS 订阅的 agent 引用状态 unknown/unavailable/ready）、`hooks/useNarratorReadable.ts`（能否打开某会话，沿用 `useNarrator` 的请求与缓存）。
- 会话路由可按 ID 并行预加载历史尾页；详情可用并确定进入会话界面（而非 Bot 聊天页）后，才启用徽标和终端权限共用的 `ui-summary`，避免首连取消尚无消费者的读取。权限未知仍不开放终端。
- 测试：`server/services/__tests__/narrator-session-loop.test.ts`、`narrator-executor.test.ts`。

- 删除会话不删除产物。`narrator-purge.ts` 在终删前按来源和根索引分批断开产物，断根时固化最后的所有者（允许无主）。当前展示永久消失时撤回依赖它的未答画布问题；有同一资源的新展示或已经作答时不撤回。转让所有权不能更新墓碑。

## 改它时
- 新增 `narrators.status` 取值：`server/db/schema.ts` 枚举、`frontend/types/narrator.ts`、状态广播与前端筛选都要同步；改 schema 另须按 CLAUDE.md 生成迁移并核对 `data-portability` 导入导出。
- 新增 HTTP 控制面（stop/steer/archive 等）：人走普通写 ACL，agent 间调用必须经 `narrator-control.ts:authorizeAgentControl`，不要绕过 controller 授权。
- 改落库时机（`processEvent` 的 `block_complete` 分支）：`narrator-history-writers.guard.test.ts` 要求只有登记过的模块能直接写历史表，事件流的写入须经 store；`narrator-interrupt-task-guard.test.ts` 与 `streamed-content-publication.test.ts` 覆盖中断后的内容保留与发布。
- 改归档：归档事件只在事务提交后发；改成组范围（`isAskInPassing`、200 上限）时同看恢复逻辑 `archivedWithNarratorId`。
- 其他：先读 `narrator-session-loop.test.ts`、`narrator-executor.test.ts`。

## 相关
- [会话生命周期](index.md)
- [消息存储](../messages/index.md)
- [中断与恢复](../recovery.md)
