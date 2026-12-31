---
id: agent.subagents
title: 子代理
summary: Agent 的默认能力继承、可选模板、动态修改与用户锁定、嵌套两层和资源。
anchors:
  - server/lib/agent/tools/team-status.ts
  - server/lib/agent/tools/task.ts
  - server/lib/agent/tools/__tests__/task.test.ts
  - server/lib/agent/tools/task.txt
  - server/services/agent-capabilities.ts
  - server/lib/validators/agent-capabilities.ts
  - shared/agent-capabilities.ts
  - server/routes/narrators.ts
  - frontend/lib/api/narrators.ts
  - frontend/components/narrator/header/AgentCapabilitiesModal.tsx
  - server/services/agent-message-task-view.ts
  - server/services/agent-runtime/dispatch-receipts.ts
  - server/services/agent-runtime/stop-requests.ts
  - shared/agent-message-tasks.ts
  - server/services/agent-steps.ts
  - server/services/task-source/steps.ts
  - server/lib/agent/tools/steps-name.ts
  - server/lib/agent/tools/steps.ts
  - shared/agent-steps.ts
  - frontend/components/narrator/background/useAgentSteps.ts
  - frontend/components/narrator/background/AgentStepsSection.tsx
  - server/services/subagent-runner.ts
  - server/services/subagent-launch-admission.ts
  - server/services/subagent-resources.ts
  - server/services/subagent-lifecycle.ts
  - server/services/custom-subagent-service.ts
  - server/services/delegation-depth.ts
  - server/services/agent-runtime/policy.ts
  - server/lib/agent/fork-narrator-depth.ts
  - frontend/hooks/useCustomSubagents.ts
  - server/lib/validators/subagent-models.ts
  - server/routes/custom-subagents.ts
  - server/services/agent-resource-caps.ts
  - server/services/legacy-delegation-materializer.ts
  - server/services/narrator-runtime-registration.ts
  - server/services/nested-subagent-routing.ts
  - server/services/subagent-activity.ts
  - server/services/subagent-alias.ts
  - server/services/subagent-communication-policy.ts
  - server/services/narrator-communication.ts
  - server/routes/narrator-communication.ts
  - server/services/narrator-communication/store.ts
  - server/services/narrator-communication/access.ts
  - server/services/narrator-communication/predicates.ts
  - server/services/narrator-communication/service.ts
  - server/services/narrator-communication/reader.ts
  - server/services/narrator-communication/postgres.ts
  - server/services/narrator-communication/initialize.ts
  - server/services/narrator-communication/index.ts
  - shared/narrator-communication.ts
  - server/services/subagent-execution-boundary.ts
  - server/services/subagent-executor.ts
  - server/services/subagent-extract.ts
  - server/services/subagent-file-changes.ts
  - server/services/subagent-knowledge-injection.ts
  - server/services/subagent-label.ts
  - server/services/subagent-model-switch.ts
  - server/services/subagent-model.ts
  - server/services/subagent-nested.ts
  - server/services/subagent-team.ts
  - server/services/subagent-terminals.ts
  - server/services/subagent-tools.ts
  - shared/subagent-model-policy.ts
  - shared/subagent-nested.ts
  - shared/subagent-result-text.ts
  - shared/subagent-tool-summary.ts
  - server/lib/runtime-source.ts
  - shared/model-inheritance.ts
keywords:
  - Agent 工具
  - 子代理
  - subagent_type
  - general
  - worker
  - explore
  - plan
  - review
  - search
  - compileDelegationPolicy
  - DELEGATED_DENY
  - MAX_DELEGATION_DEPTH
  - SUBAGENT.md
  - custom subagent
  - /api/custom-subagents
  - policy_source_narrator_id
  - runtime registration
  - __parent__
  - subagent_status_changed
  - subagent_nested_changed
  - FORK_NARRATOR_MAX_DEPTH
status: draft
verified_at: 05bc0a7bc36eb56ad83ffd8f7d20430b44bc6058
---
# 子代理

`Agent({ title: "…", task: "…" })` 即可创建独立子会话（`type="subagent"`），经 `parentNarratorId` 挂在父叙述者下。默认继承父级可委派的能力。没选过 Git 提交身份时，提交署名跟随父会话（见 [分支与引用查询](../git/refs.md)）。模板可选，调整能力无需重新创建会话。

## 关键规则
- 默认上限包含读写（含 StructSed）、Bash、Terminal、Browser、Agent 以及未被禁止的 MCP；不含 Canvas，要画由主会话来，自定义模板点名 Canvas 的仍有；父级、用户和项目的限制实时取交集。子代理不能直接提问、批准计划或切工作目录；`Watch` 不能等待别的代理。显式 `template`（兼容旧 `subagent_type`）按原预设或用户定义初始化提示词、工具和模型偏好。未指定时保留原模型池键（普通 `general`，新建或认领已有团队工作项均为 `worker`），但不以这个键限制工具。
- 创建或 `Agent({ update: 别名或ID, capabilities: { write: true } })` 都可指定 `write/terminal/browser/delegate`（布尔或 `inherit`）。`readOnly: true` 是禁止写入的简写，同时启用严格 Git 只读 shell、禁终端与委派、浏览器只可查看；`deny` 可列 `Write/Terminal/Browser/Agent`。更新只改所列项，不启动新会话。直接父级须持有 `steer`、仍有 Agent 能力且为策略来源；不同工作区从只读转写入需人操作。授权在事务中比较执行设备和按该设备语法规范化的目录，工作区修订号只供各自会话校验。
- `GET/PATCH /api/narrators/:id/agent-capabilities` 通过会话读写 ACL，返回本地选择、锁、实际可用能力及只读状态。用户可逐项锁定或解除，代理请求碰锁则整批拒绝。`agent-capabilities.ts` 在 traits 锁下只替换本地委派声明；老会话只接管匹配的已知模板（`policy.ts:isStampedTemplate`，比较时忽略模板后来增减的默认工具，会话保留创建时的工具表；再增减默认工具要登记到 `TEMPLATE_CHANGED_TOOLS`），不明限制及其他声明不能被覆盖；旧自定义会话加独立限制层，单独锁定不改工具集。后续模型请求重读，收紧时按策略来源链重判受影响的待批，执行前再校验。
- 嵌套深度：`MAX_DELEGATION_DEPTH = 2`——主叙述者为 0 层，其子代理 1 层，再下一层 helper 为 2 层，2 层的子代理不能启动或控制其他代理。创建时给能力上限打深度戳（`withDelegationDepth`，深度达上限时同时去掉 spawn/await 能力和对应工具）；兜底校验不信任戳，`delegation-depth.ts:delegationDepthOf` 沿 `parent_narrator_id` 向上数 `subagent` 类型的层数，环或过深的链直接报错。
- ForkNarrator 是另一条递归通道：fork 链最多 8 层祖先（`FORK_NARRATOR_MAX_DEPTH`），沿父链遍历有步数上限，每步在读 Worker 上查一行（`worker-required`，30s 超时）（`fork-narrator-depth.ts:narratorForkDepth`）。
- 自定义子代理：`~/.narrafork/subagents/<name>/SUBAGENT.md`，YAML 文件头加 markdown 正文（读写走 `lib/frontmatter.ts`，其他格式的文件头会被跳过并记日志）；字段含描述、`toolAccess`（`readOnly` / `general` / `custom`）、自定义工具列表、默认模型（空串表示继承父级）、提示词（`custom-subagent-service.ts`）。
- Agent 工具参数：创建时必填 `title`（会话标题，由派活的模型起；漏填或只有空白时不创建，报错提示补上再调，且在审批之前就退回（`validateBeforePermission`）。更新、归档、恢复不带它。schema 不能按操作标必填，所以由校验把关，说明写在字段描述和 `task.txt` 里）；可选 `template`、`model`、`reasoning_effort`、`workdir`、`alias`（会话内唯一，缺省由标题生成）、`task`（任务正文；办结用 `Send({ resolve: 原任务消息ID, message: "结果" })`）或 `prompt`（普通初始消息）、`isolation: "worktree"`（仅团队协调者，为工作项建分支与 worktree）。
- `description` 已退役，传了就报错并指向 `title`。旧调用的记录不改写：显示标题的地方（工具卡、子代理活动、时间线、执行日志、回忆、外部 API、网关）都先读 `title`，没有再读 `description`。
- 本机委派：`task.ts` 把 `deviceId: "local"` 与解析好的 `cwd` 一起传给 `runSubagent`。本机目录直接用准入后的 `cwd`，不另外写设备目录映射；即使创建重试时父会话已把默认设备改到远程，子代理仍在本机执行。
- 远程设备上的会话：子代理的目录属于那台设备。`execution/subagent-directory.ts:resolveRemoteSubagentDirectory` 以会话后端绑定的设备目录为基准、按设备的路径语法解析 `workdir`（与 Bash 的 `workdir` 相同），设备目录未知时要求绝对路径，设备不可用时报错而不回退本机。`runSubagent` 的 `device` 把设备目录和父会话的本机目录一起写进子代理的 `workspaceDirectories`，并以该设备为子代理的 `defaultDeviceId`；没有这份记录时子代理会落到设备默认目录，Windows 服务器还会把 `/srv/app` 解析成 `C:/srv/app`。团队工作项的 worktree 在服务器本机：协调者的会话在远程设备上时，工人以服务器（`local`）为默认设备、在该 worktree 里运行；会话不许在服务器执行（`allowLocalExecution` 为 false）时，`Agent` 拒绝建立或进入工作项。审批同样按设备目录比较，见[审批流程](../security/tool-permissions/flow.md)。
- `Agent` 把宿主提供的定时来源及执行主体传给 `runSubagent`，登记在子代理运行绑定中。委派不会新增 Recall 权限；已准入的定时跨会话读取仍检查任务创建者及父会话受众，见 [定时任务](../automation/scheduled.md)。
- 委派血缘来自 `ToolContext.turnId` / `rootTurnId`，不是模型入参：`task.ts` 将其作为 `parentTurnId` / `rootTurnId` 传给 `runSubagent` 和 `createSubagent`。创建行用内部 `codex-lineage:` trait 保存 `sessionId`（根 session/cache，依次取父 lineage.sessionId、父通用缓存键、父 `apiConversationId`）、直接父 thread/turn、根 turn 与 agent path；子代理不再写 `prompt-cache-key:` trait，那个通用缓存键只用于 full-prefix aside。`codexLineage` 只由 Codex 模式投影，非 Codex provider 不把它变成上游身份。子代理的 `stickySessionKey` 仍是自己的 narratorId，`stickySessionSeed` 只从直接父会话开始。内部 traits 不下发前端，运行时如何恢复见[调度与执行](../narrator/runtime/orchestrator.md)。
- 资源回收（`subagent-resources.ts`）：子代理被归档或删除时，关闭它创建的所有运行中终端和启动的浏览器会话；一次运行结束且没有待处理工作（helper 仍在工作、或已排队的输入）时，关闭此刻打开的浏览器会话，终端保留（dev server、REPL 可跨轮使用）。主叙述者不受影响，所有函数尽力而为、不抛错；单次最多关闭 50 个终端。
- `subagent-lifecycle.ts:interruptAndArchiveSubagent`：先取消运行再标记归档，不抛错，保证删除历史不会因副作用失败。
- 与子代理通信用 Send；它的最终回复留在自己的会话，只有派单没回单就停下时才由系统转给派活的会话。收到任务的会话要主动发回单。单独的 Agent 启动回执只返回标识和会话链接，不能用 Watch 等它的结果。
- 派单没有回单就停下（`agent-runtime/dispatch-receipts.ts`、`stop-requests.ts`，测试 `dispatch-receipts.test.ts`、`tests/server/services/agent-runtime/pg-stop-requests.test.ts`）：
  - 收到派单的会话自然结束一轮就让它空闲，不提醒，因为它可能在等别人的成果。`run.ts:reportDispatchesAtRunEnd` 调 `reportUndeliveredDispatches`，替它向派活的会话提一个「停下请求」，内容是它的最后回复（最多 2000 字），并唤醒对方。
  - 停下请求就是一条反方向的消息任务（`agent_message_tasks`，与通知同一事务写入，ID 以 `stopreq-` 开头），没有新表。通知让派活的一方按最后回复判断：没做完就催它做完，做完了就要回单，在等东西就备好再给。它用 `Send({ resolve: 请求ID, message })` 办结，会话随之继续。普通的 `Send` 不办结它，回执里会提一句请求还开着。
  - 请求没办结前，会话再停下不再通知，所以「再等等」不会引出一轮又一轮通知。只有可能是新进展时才换一条新的请求（`ASKED`）：它读到了第三个会话的消息；或者读到派活方的消息后调用过干活的工具（`Send`、`Steps`、`Watch`、`TeamStatus` 不算）。人和它聊天不算。没有次数上限。
  - 同一派活方的多个派单合成一个请求，一对会话最多开着一个。收回请求的情形：派单全部回单；派活方还没读到请求就又发来消息（会话会接着跑，再停时重新提）。任一端归档后，开着的请求不出现在列表和上下文里（`agent-message-task-view.ts:readView`）。
  - 请求不是派活方的欠账：它停下时不因此提醒、不再反向提请求，也不影响步骤清空；`awaitsOwnDispatch` 不把它当成在等的派单。
  - 自己还在等的不通知：派给别人的单可能还会回（对方在跑，或还没说停下）、后台任务在跑、有人要回答的问题没答、收件箱里有输入、计划模式。
  - 出错和超时发「没有交付」并唤醒派活的会话，每读一条代理消息后最多一次。人为停止的只留一条被动通知，不唤醒。被插入的消息打断不算结束。
  - 派单本身不关闭，之后仍可回单。超过 7 天的派单和已归档会话派的单不管。
  - 定时任务的一次运行也是派单，但派单人是人，没有谁会来叫醒会话，所以 `remindOfScheduledRuns` 仍在空闲前提醒一次；结束时不发通知，而是写进运行记录（`settleScheduledRuns`，见[定时任务](../automation/scheduled.md)）。
  - 通知都是收件箱里的 `task_notice`，去重键（`dispatch-reminder:` / `dispatch-request:` / `dispatch-undelivered:` / `dispatch-stopped:`）加上开着的请求就是「处理过」的唯一记录，启动时不扫描。`noticeKind` 用 `bash`，因为启动恢复会作废残留的 `agent` 通知。
- 任务树（「大纲系统」开关 `outline.replaceSpec` 打开时，见[动态 Spec](../narrator/spec.md)的「被大纲系统替换时」）：派单和父子会话就是层级，另外不存树。每个子代理在自己那一层用 `Steps` 列步骤，父会话直接读得到，不用抄进自己的任务。
  - 读的地方：`TeamStatus` 的代理行（`steps=2/4 | at="…"`，含下一层助手）、停下请求和「没有交付」通知（停在哪一步）、`GET /api/narrators/:id/agent-steps`（读权限同会话本身）给后台任务面板。变化经 `agent_steps_changed` 推给自己、父会话和根会话的页面。
  - 步骤都做完不等于交付，交付只看回单。回单被接受后，若不再欠别的回单，步骤随之清空（`clearStepsAfterReceipt`），目标不动。
- 消息任务读取（`agent-message-task-view.ts`，`GET /api/narrators/:id/message-tasks`）：`agent_message_tasks` 里本会话发出或收到的 `Send({task})`，新到旧、每页 20 条游标分页。列表只给 1024 字预览，`textTruncated` 标出被截断的条目；给模型的上下文另走 `buildAgentMessageTaskContext`（180 字、16 条），不带这个字段。界面见[会话外框](../frontend/narrator-ui/session-chrome.md)的后台任务面板。
- `workdir` 是团队里一个还没有工作者的工作项的 worktree 时（符号链接、Windows/macOS 上大小写不同但指向同一目录的写法也算，`workItemAtWorktree` 用 dev/inode 核对），子代理成为它的工作者，并在记录的 worktree 路径里跑；这一项的依赖（`dependsOn`）没合并也照样开始（依赖只是提醒）。子代理建好后在 `runSubagent` 的 `onCreated` 钩子里记为工作者；钩子抛错（别的工作者先记上）时这次调用失败，子代理在运行前被归档，见[工作项](../collaboration/teams/work-items.md)。
- 普通 Send 的可达性单独由通讯森林和精确 peer 决定：同一通讯根下的主代理、子代理和二级助手可互发；不同组只有两个精确端点的 peer 可达，不沿 peer 传递。每次重连分配新关系 ID，断连按此身份且以任一实际可管理端点发起，不另维护固定代际。名单和投影有展示上限，精确 ID 的授权不依赖截断名单；名称、别名和 ID 前缀在同一授权通讯查询中先匹配再限量，不从截断展示目录或旧任务别名旁路解析。Watch、Stop、TeamStatus 的原控制/读取范围不因此扩大。ContextBrief 的每个目标（含 `parent`/`main` 与祖先）都要过同一可达性加读权限检查（`narrator-communication/access.ts:assertCommunicationReadAuthorizedTx`、`postgres.ts:assertCommunicationReadAuthorizedPg`，策略上限按 ContextBrief/ContextAsk 判），所以拆组后的子代理读不到原父会话，见[上下文与压缩](../narrator/context.md)。
- “移出通讯组”仅清所选节点的通讯父边，后代仍随该节点组成一组；恢复只接回持久保存的原通讯父边。controller、policy source、ACL root 与工作项保持不变。普通 Send(parent)、TeamStatus.send/broadcast 都受普通消息最终准入 gate 约束，结束一轮不会重建 peer 或自动投递结果。
- 子代理出生同事务写通讯节点；普通 fork 创建独立通讯根。旧数据初始化只补缺失节点，显式 NULL 不再推导为继承；坏链/环/超深拒绝域授权。发送时重新读取源会话持久执行身份和当前权限，不能借消息作者覆盖接收会话身份。收件方是团队协调者、源会话又不在该团队树里时，源的执行身份还须对团队项目有写权限（`narrator-communication/service.ts:assertCommunicationEndpointAuthorized` 的 SQLite 分支在事务校验后调 `teams/coordinator-drive-access.ts:assertAgentMayMessageTeamCoordinator`，否则 403 `TEAM_COORDINATOR_PROJECT_WRITE_REQUIRED`）：消息会唤醒协调者，只读项目成员不能经自己会话的 peer 让它合入；协调者自己的子代理和工作者不受影响，其他收件方只多一次主键探测。通讯读取（`narrator-communication/reader.ts` 的拓扑读取与按名称/别名解析的目标读取、`search/communication-candidates.ts` 的候选搜索）在查询前后比对访问代数与重新计算的授权 guard。进程级代数只由 auth/ACL/归档删除/trait-layer/integration 事件推进；`narrator:execution_principal_changed`（每次运行开始都会发）只给它点名的会话打递增戳（`getCommunicationPrincipalEpoch`，最多 4096 个，满了清空并推进进程级代数），读取只看源会话自己的戳——候选谓词在 SQL 里实时求值，guard 的 `authorizationKey` 已含源会话注册。比对有变化只说明这次快照未经确认：丢弃并按当前状态重读，共 `COMMUNICATION_READ_ATTEMPTS`（3）次，仍在变才以 `COMMUNICATION_ACCESS_CHANGED` 失败（测试：`narrator-communication-races.test.ts`）。
- `isolation: "worktree"` 可带 `base`（P3a，这一项的基线，不带 `isolation` 给 `base` 直接报错），规则见[工作项](../collaboration/teams/work-items.md)；结果说明里写分支从哪开出（基线、12 位提交与提交时间），起点不拉取；本地基线落后于 `origin/<b>` 时同一句里说明并建议用 `base: origin/<b>`。
- 开始团队工作项时（`isolation: "worktree"` 或工作项的 `workdir`），`task.ts` 取一段工人开工说明（`teams/team-work-briefing.ts`：其他未结束工作项与它们改动的顶层路径、独占路径与持有者，≤2 KB，读失败就不附），作为 `runSubagent` 的 `appendix` 接在第一条消息的提示与任务之后；任务正文（`messageTask`）不含它，见[重叠与独占路径](../collaboration/teams/overlap.md)。
- `isolation: "worktree"` 建的工作项分支名取标题的 ASCII 单词；标题里没有（中文标题）时改用 `description` 的英文单词作 `branchHint`（`task.ts`），规则见[工作项](../collaboration/teams/work-items.md)。

## 从哪读起
- `server/lib/agent/tools/task.ts`：工具入口与参数。
- `server/services/subagent-runner.ts`：从模板创建叙述者、登记与调用方的关系，并交给统一的 run 服务启动（执行本身在 `agent-runtime/run.ts`）。
- `server/services/subagent-launch-admission.ts`：全进程同时最多 8 个子代理处在启动阶段（`SUBAGENT_LAUNCH_CONCURRENCY`），其余排队等到调用方取消为止；已启动的子代理运行不受限。
- `server/services/agent-runtime/policy.ts`：模板与能力上限。
- 测试：`server/services/__tests__/subagent-*.test.ts`、`tools/__tests__/agent-team-worktree.test.ts`
- 模型来源与池：`subagent-model.ts` 与 `server/lib/runtime-source.ts` 决定子代理的模型和能力来自谁（显式存储的 `policy_source_narrator_id` 列与运行时登记，不靠父子关系推断），「跟随父级模型」用 `__parent__` 标记（`shared/model-inheritance.ts`），模型池与固定推理档位的形状在 `shared/subagent-model-policy.ts`、校验在 `lib/validators/subagent-models.ts`，运行中改模型走 `subagent-model-switch.ts`。新一轮运行开始时，子代理的模型和父级当前不是同一个提供商就按新建规则重选（`reselectSubagentModelForNewRun`）；三种情况不重选：点「继续」接着被中断的那一轮（`StartNarratorRunRequest.resumesTurn`）；用户在模型选择器里手动选过模型；主代理用 `Send` 的 `model` 明确换过模型，且当前模型池仍允许它（用户收窄模型池后会重选）。手动选择记为子代理的 `model-picked` trait，主代理的选择记为 `model-assigned`，两者最多有一个，由 `narratorService.updateModel(…, { pickedBy: "user" | "delegator" })` 和模型在同一事务里写入，重启后仍有效；主代理重复指定用户选的同一个模型不改记号，换成别的模型时改记为 `model-assigned`；改回「跟随父级模型」或自动重选时清除。创建时用 Agent 工具的 `model` 指定的模型不带记号，之后的运行仍可能重选。斜杠命令的模型覆盖只保到下一次运行。登记的读写在 `narrator-runtime-registration.ts`（内部服务，没有路由，模型输入碰不到），旧委派在启动后补登记（`legacy-delegation-materializer.ts`）。
- 资源上限（`agent-resource-caps.ts`）：每个子代理最多 3 个运行中终端、2 个浏览器会话，一棵团队树最多 6 个，进程内由代理启动的浏览器会话最多 20 个。
- 池引用经 `parseModelSelection` 校验；[旧聚合授权迁移](../data/migrations.md)保留原固定成员边界，不能仅因同款就扩大到未来来源。
- `resolveSubagentModelForRun` 对 `__parent__` 先走继承与模型池授权，再交 `resolveSessionModel` 返回已获准引用、具体模型及可选的选路决策。[请求边界重选来源](../narrator/runtime/orchestrator.md)不会把跟随改为固定，也不改变池固定强度的优先级。
- 嵌套层的展示与路由：第一层子代理卡片最多列 5 个下级（`shared/subagent-nested.ts`，`subagent-nested.ts`），嵌套子代理的事件还要送到 ACL 根的页面（`nested-subagent-routing.ts`）。
- 活动的投影：启动卡返回子会话链接，不内联子会话的结论。活动汇总在 `subagent-activity.ts`，别名与对人/模型的标签在 `subagent-alias.ts`、`subagent-label.ts`。别名占用及原团队控制/观察选择使用这个父会话里仍可寻址的成员（`idle` / `working` / `waiting`，`addressableTeamMembersWhere`）；普通 Send 仍按上述通讯域和执行权限解析，已授权的归档精确 ID 只产生逐收件人失败，不形成投递。已归档且不在该集合里的别名不再被选中，也不占名，没有时间截止。候选名（基名、`基名-2`…）用 `narrators.title_slug`、`alias_selector` 和进行中的任务行做索引等值查询，按不同的值去重，重复标题填不满条数上限，不扫描历史，也不再因兄弟行数抛错。整批候选只发 4 次读：三个选择器列合成一条 UNION、进行中任务、按 id 的任务行，以及每个候选各取最新一行（`idx_bg_tasks_parent_alias`）再 UNION ALL 成一条，不再每个候选单独读。归档和取消归档只在调用者自己的子代理里解析：归档点可寻址成员，不跟旧的后台任务别名；取消归档只点已归档候选。精确 id 优先，同名多于一个就报错。选择器查询先按归档或可寻址状态过滤，再取有限行，所以活着的同名成员不会把已归档的挤出窗口。取消归档后 `reconcileRestoredSubagentAlias` 只给真正的团队成员重新登记（主会话分叉虽有 parent，也不写子代理别名）：活着的占用者留原名，恢复的那个拿空闲后缀，同一笔写入改掉它拥有的 agent 任务别名。TeamStatus `get_task` 的精确任务 id 仍指向那一行。别名在这个占用者有任务时丢掉其他已归档的 agent 任务，再按创建时间取最新一行，所以较新的 Bash 或传输盖过恢复的 agent，较新的归档 agent 不能盖过它。投递里恰有一个成员的持久别名或完整 id 等于选择器时，它压过别人的标题 slug。显式 `@handle` 可明确选择 handle；裸 handle 与标题、标题 slug 和 ID 前缀同级；若它与另一会话的活动或持久别名相撞，也须拒绝，不能让排名把该冲突挤出限量结果。无 handle 冲突时保留别名对标题的优先级，同一 ID 同时匹配多个属性不算跨会话歧义。跨会话歧义必须要求精确 ID，不能任意选首行。导入子代理和提取主会话同事务保存实际标题的 `title_slug`，无需启动回填即可按 slug 解析。Send 的自动放行用同一次解析，审批对象和送达对象是同一个。TeamStatus 的 file_changes 用历史查找：精确 id 能点到已归档成员，名字被复用时不猜，只在汇报团队里查。ContextBrief 也按名字匹配活着和已归档的成员，但只在通过读授权的候选里计数。团队外或不可读的精确 id 与不存在的会话同一句回复，不带标题。孙代理的别名留在它自己的父上。`registerTaskAlias` 把标题当别名来源并 slug 化；`restoreTaskAlias` 按原样恢复已持久化的别名，只在本进程内别的 id 已占用时才加后缀，Watch 重启挂接用它。`title_slug` 由写入和 `alias-selector-backfill.ts` 保持与 JS 的 `slugifyTaskAlias` 一致；`shared/agent-reference.ts` 是消息里 `#nf-agent=` 链接的封闭 URL 形状与排版常量。
- 执行段与文件改动：子代理一次逻辑运行的执行段回执在 `subagent-execution-boundary.ts`，文件改动的有界元数据投影在 `subagent-file-changes.ts`（只有当前执行段内已落定的 v2 结果算精确行，旧 `file_attributions` 只是累计搅动量），团队级改动追踪在 `subagent-team.ts`，终端在 `subagent-terminals.ts`（列表上限 100）。
- 其他：`subagent-extract.ts` 把子代理会话提取为独立的主叙述者（不是已移除的克隆，也不是普通 fork：它复制整段对话、不带主会话的规则和分享；从某条消息分叉子代理见[分叉](../narrator/fork.md)）；`subagent-knowledge-injection.ts` 对子代理收到的文本做被动知识注入；`subagent-tools.ts` 按运行时策略过滤工具与 MCP 工具；`subagent-executor.ts` 只剩重试恢复的展示广播；自定义子代理的 REST 在 `routes/custom-subagents.ts`（`/api/custom-subagents`，列表/读取/创建/更新/删除），前端 `useCustomSubagents.ts`。

## 改它时
- 加一种模板：在 `agent-runtime/policy.ts:compileDelegationPolicy` 里定义能力上限，核对无模板启动和旧预设的区别、`editDelegationPolicy` 与上限合并；改深度要同时看 `MAX_DELEGATION_DEPTH`、创建时的深度戳与 `delegation-depth.ts` 的兜底校验，三者必须一致，且不能信任戳。
- 加一个新的子代理资源（终端、浏览器之外）：回收放进 `subagent-resources.ts`（归档/删除与一次运行结束两个时点），上限放 `agent-resource-caps.ts`；回收函数必须尽力而为不抛错。
- 子代理的文件改动与回退有守卫测试：`subagent-file-changes-outlets.guard.test.ts`、`subagent-revert-coverage.guard.test.ts`，新增写文件出口要登记，否则会失败。
- 改 Agent 工具参数要同步 `tools/task.ts`、自定义子代理校验与前端；嵌套相关看 `subagent-nesting.integration.test.ts`；模型跟随看 `subagent-model-follow-parent.test.ts`、`subagent-pool-reasoning-effort.test.ts`。

## 相关
- [工具体系](tools/index.md)
- [Agent Loop](loop.md)
