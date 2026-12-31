---
id: automation.scheduled
title: 定时任务
summary: 定时任务的存储、触发与运行记录。
anchors:
  - server/services/scheduled-task-service.ts
  - server/services/scheduled-task-scheduler.ts
  - server/services/scheduled-task-runs.ts
  - server/services/scheduled-task-queue.ts
  - server/services/scheduled-task-notify.ts
  - server/services/scheduled-task-cleanup.ts
  - server/services/__tests__/scheduled-recall.test.ts
  - server/services/__tests__/scheduled-recall-provenance.test.ts
  - server/services/__tests__/scheduled-task-startup-recovery.test.ts
  - server/services/__tests__/scheduled-task-owner.test.ts
  - server/services/__tests__/scheduled-task-runs.test.ts
  - server/services/__tests__/scheduled-task-notify.test.ts
  - server/services/__tests__/scheduled-task-limits.test.ts
  - server/services/__tests__/scheduled-task-existing.test.ts
  - server/services/execution-device-target.ts
  - server/routes/scheduled-tasks.ts
  - server/db/schema.ts
  - frontend/hooks/useScheduledTasks.ts
  - frontend/lib/api/scheduled-tasks.ts
  - frontend/lib/cron-presets.ts
  - frontend/components/scheduled-tasks/ScheduleText.tsx
  - frontend/routes/scheduled-tasks/$taskId.tsx
  - frontend/routes/scheduled-tasks/index.tsx
  - server/lib/cron.ts
  - server/lib/validators/scheduled-tasks.ts
  - shared/scheduled-task-cleanup.ts
  - shared/scheduled-task-limits.ts
  - shared/scheduled-task-run-context.ts
  - shared/scheduled-task-run.ts
keywords:
  - /api/scheduled-tasks
  - scheduled_tasks
  - scheduled_task_runs
  - cron
  - cleanupPolicy
  - narratorMode
  - permissionMode
  - circuit breaker
  - 断路器
  - ScheduledTask 工具
  - runContext
  - deviceId
  - 执行设备
  - 定时
status: draft
verified_at: 51c3236fd20f4b7304148b541e8ca216982c9e6e
---
# 定时任务

按 cron 表达式周期性地，或在一个指定时间只做一次地，启动（或复用）一个叙述者并注入提示词，无人值守运行。任务存在 `scheduled_tasks` 表，每次运行写一行 `scheduled_task_runs`。

## 关键规则
- 存储：cron（5 或 6 段；只做一次的任务存 `2027-01-03T07:00:00` 这样的时间）、`runsLeft`/`endsOn`（见下条）、可选 IANA 时区（空则服务器本地时间）、`prompt`/`systemPrompt`/`model`、`permissionMode`（默认 `bypassPermissions`）、`runContext`（`standalone | project`）、`deviceId`（空 = 本服务器）、`narratorMode`（`new | reuse | existing`）、`cleanupPolicy`（默认 `{mode:"none"}`）、`lastStatus`（最近一次运行的状态）（`schema.ts:scheduledTasks`）。
- 自动结束（`shared/scheduled-task-limits.ts`、`cron.ts:nextScheduledRun`、`afterDueTime`）：`runsLeft` 是还会到点几次，空为不限；`endsOn` 是最后一天，按任务自己的时区算，含当天；只做一次就是 `runsLeft=1`。到点就用掉一次，跳过的也算，「立即运行」不算。没有下一次了就写成 `runsLeft=0`、停用、`nextRunAt` 置空：`runsLeft=0` 即「已结束」，不另设状态列。
  - 已结束的任务不能直接重新启用，改了时间、次数或最后一天才会重新开始（`nextRunsLeft`、`requireNextRun`）；仍可「立即运行」。在限制内一次都轮不到的，创建和修改时直接报错。
- 调度器每 30s 轮询一次到期任务（`enabled` 且 `nextRunAt <= now`），并发触发各任务；上一轮未结束、已停止或关机围栏生效时跳过本轮（`scheduled-task-scheduler.ts:tick`）。`stopScheduledTaskScheduler` 是 async：等启动恢复和进行中的 tick 结束。
- 任务读取（`get`、`list`、`listRuns`、`principalForTask`、`launchNarrator` 查项目）走读 Worker（`readQuery`，`worker-required`，不回退主线程）；`listDue` 按 id keyset 分页（每页 100），`recoverOnStartup` 每页 200（`collectKeysetRows`）。
- 启动时只重新计算下次触发时间，不补跑错过的任务（`recoverOnStartup`）。表达式解析不了的启用任务会记成 `failed` 并写明原因，不会一声不响地停跑。只做一次的任务例外：保留原定时间交给 `runTask`，晚了 10 分钟以内照常运行，更晚就记一条「跳过」、写明错过了并通知，不补跑（`ONCE_LATE_MS`）。
- 解析用 croner 11。10 版接受上限越界但步进没落到越界值的范围（`0 1-24/2 * * *`），11 版会拒绝；`cron.ts:clampSteppedRanges` 在解析前把上限收到字段最大值，触发时间不变，库里的表达式保持原样。
- `runTask` 按任务 id 加锁；自动运行先在一条写里认领：`UPDATE ... SET nextRunAt=下次, runsLeft=剩余 WHERE enabled=1 AND next_run_at<=now AND runs_left=读到的值`，没认领到行（期间被禁用或改了计划）就直接返回、不记运行（`runTask`）。
- 手动运行不认领、不改 `nextRunAt`；运行结束写结果时也不再写 `nextRunAt`，运行中做的编辑不会被覆盖（`runTask`）。
- `update` 只在 cron、时区、次数、最后一天或 `enabled` 变了时才写 `nextRunAt`，否则不写，避免拿 Worker 读到的旧值盖掉运行的认领（`update`）。
- 一次运行就是计划派给会话的一张单，`scheduled_task_runs` 那一行即派单本身（`scheduled-task-runs.ts`；`agent_message_tasks` 的派单人只能是会话，人没有收件箱，所以不用它）。状态（`shared/scheduled-task-run.ts`）：`running` 已派出、还没回单；`delivered` 会话用 `Send({resolve: 运行 ID, message})` 交回，正文存 `result`（截到 4000 字）；`undelivered` 会话停下了没交；`failed` 发不出去或会话出错；`skipped` 没派出去，`error` 写原因；`success` 只剩旧行，意思是「已派出」。
  - 行在发提示词之前写入，模型从消息任务段读到运行 ID（`scheduledRunContext`，有未交的运行时才出现），提示词正文不变。不依赖大纲开关。
  - 没回单时先提醒一次再记 `undelivered`，提醒只给定时任务，会话之间的派单不提醒（见[子代理](../agent/subagents.md)）。等后台任务、等自己派出去的活、等人回答时保持 `running`。迟到的回单仍会把 `undelivered`/`failed` 改成 `delivered`。
  - 崩溃或会话被删时没有运行结束可依，调度器每轮看未结束的运行（部分索引 `idx_scheduled_task_runs_open`），连续两轮都没动静才记 `undelivered`（`settleQuietRuns`），所以启动时不扫描。
  - 同一任务同时只有一次运行，`new` 模式也一样：上一次还在动就把这次记 `skipped`，已经不动了就先结束它再派（`skipWhilePreviousRunGoes`）。只剩后台任务在跑的，最多等 24 小时。
  - `lastStatus` 只由 `recordScheduledRun`、`settleScheduledRun` 跟着最近一次没被跳过的运行更新。
- 任务新建的会话把[异步提问的反思](../narrator/questions-plan.md)打开（`questionReflectionOverride: "on"`），没人回答时自己继续。
- 目标叙述者已在运行则记 `skipped`；project 模式缺 projectId、项目不存在或创建者不能写也是 `skipped`，并暂停任务（`launchNarrator`）。
- 交给已有的会话（`narratorMode="existing"`，会话存在 `reuseNarratorId`，接口里叫 `narratorId`）：用会话自己的目录、模型和权限，任务上的运行环境、设备、模型、清理策略都不起作用。选的时候按保存者和创建者两个身份各验一次可写（`assertChosenSession`）；运行时会话没了、归档了或不可写，就暂停任务并通知，不换别的会话（`chosenSessionProblem`）。改成别的方式会清掉 `reuseNarratorId`，免得接着「复用」人选的会话。
- 会话正忙就排队，`reuse` 和 `existing` 一样（`queueForSession`）：提示词经 `acceptUserMessage` 进会话的收件箱，等这一轮结束后自己开一轮，不打断。这时运行是 `running` 但没有 `startedAt`，`error` 写着在排队；会话取走时 `startScheduledRun` 补上 `startedAt`。没开始的不算会话欠的活，不会被提醒回单（`openScheduledRuns`）。
  - 没开始的运行按任务现在的样子来（`syncQueuedRuns`）：停用、删除、换会话就撤回，运行记「跳过」，不通知也不计入连续失败；改了提示词，排着的那条跟着换。能不能开始由运行记录说了算：会话取到一条定时提示词时，这次运行若已不在（`isScheduledRunOpen`），就丢掉、不开始。不看任务的 `enabled`：最后一次运行排队时任务已经结束，停用的任务也能「立即运行」。
  - 排了 24 小时还没轮到（会话空闲，前面压着人的消息），按「没有交付」结束并通知，不会一直占着让后面的都跳过。
  - 排队时又到点就跳过。排队的消息被人删掉，运行按「没有交付」结束。服务崩溃后空闲的会话不会自己接着处理队列，下一次 tick 会叫醒它；前面排着人自己的消息时不叫（`startLeftInQueue`）。
- 断路器：连续 5 次 `failed` 或 `undelivered` 就暂停任务（`enabled=false`），原因写进 `lastError`。次数从运行记录里数，从最近一次 `delivered` 之后算起，跳过的不算；每满 5 次才触发，所以重新启用后又有 5 次（`scheduled-task-runs.ts:pausesTask`、`pauseAfterBadRuns`，和结束运行在同一个事务里）。
- 重试也没用的原因第一次就暂停并通知，不等 5 次：没有选项目、项目不存在、创建者不能写这个项目（`cannotRun`）。设备离线这类会自己好的仍只记 `skipped`。
- 没有创建者的任务（账号已删除）到点不运行，暂停并通知管理员。谁重新启用它，任务就归谁、以谁的身份运行（`update` 里 `turnedOn` 那一段）；有创建者的任务启用不换人。
- 通知（`scheduled-task-notify.ts`）：运行结束或任务暂停时 `scheduled-task-runs.ts` 发 `scheduled_task:run_ended` 事件，由通知扇出接收。每次结束都进创建者的通知中心，同一任务合并成一条；钉钉、飞书只在没有交付、失败、暂停时发，不看 `notifyOnDone`、`notifyOnWaiting`。只是跳过的不通知。迟到的回单再通知一次。见[通知与注意力](../collaboration/notifications.md)。
- 运行身份是创建者，按其当前角色实时判定权限；无创建者则按最小权限（`principalForTask`）。reuse 模式只在叙述者对该身份可写且未归档时复用，否则新建；existing 模式从不新建。派发通过[持久收件箱](../narrator/runtime/mailbox.md)携带宿主任务 ID，由新运行登记为受信绑定，随 Agent 委派与恢复传递，不把提示词或会话标签当作数据授权。异步提问的空闲唤醒从原提问工具调用复核任务和主体（见[提问与计划模式](../narrator/questions-plan.md)），不借答复者或最新运行的身份。
- 无人值守回顾：Recall 缺省 `auto`（首轮经 `ToolSearch` 加载），项目或全局的可选工具设置可改为 `resident`（直接调用）或 `manual`（不提示）；都不覆盖禁用、能力上限及审批。任务配置确保目标是创建者持有且未分享的私有会话；能写共享会话不等于能在其中保存跨会话证据。用 `Recall.list_conversations` 按标题和创建时间查找并逐页续读，再按返回的 `narrator_id` 读取；内置子代理权限不变，未配置 Recall 的子代理由私有父会话提供必要证据。
- PostgreSQL 的队列回执、精确回合来源和 Recall 权限/发现查询有独立支持；这不代表 PostgreSQL 上已支持完整调度运行，调度服务与编排器仍有 SQLite 同步写入路径。
- 运行设备：`device_id` 为空表示本服务器（与 `narrators.default_device_id` 同约定，写入时 `"local"` 归一为 null）。保存时按“生效目标是否变化”校验，而不是按提交字段：编辑器每次提交整份表单，若按字段存在就校验，设备离线后连改 prompt 都存不下来。变化时先按保存者身份校验项目写权限（`assertTaskProjectWritable`），再由 `resolveTaskRunTarget` 校验设备对**保存者与创建者都**可见且在线（运行时以创建者身份解析设备，只对保存者可见的机器会让每次运行都被跳过），远端还要求 `cwd` 是该设备上的绝对目录并通过设备侧 stat（目录只 stat 一次）；校验逻辑与新建会话共用 `execution-device-target.ts`（`resolveCreationDevice`、`resolveRemoteCreationCwd`）。请求里的设备 slug 会归一成规范 id 再存储：连接注册表按 id 打开设备，存 slug 会让之后的每次运行都像“设备离线”。`update` 用实际操作者（`actorUserId`，来自路由或工具调用者）而不是创建者做这些校验，避免非 owner 编辑时借用创建者的设备/项目权限。
- 运行时重新解析设备：不存在或离线一律记 `skipped`（不是 `failed`，否则会被断路器暂停任务）；远端缺目录、路径语法不符或目录已消失同样 `skipped`。远端不会回落到本服务器 home 或项目目录。reuse 记住的叙述者在“设备不同”或“同一设备上会话目录与任务目录不同”时都不复用（比较的是运行时解析后的目录，远端 stat 可能把符号链接换成真实目标；用配置原串比较会让每次运行都新建会话），新建并把 `reuseNarratorId` 换成新会话（工具路由按会话工作区解析相对路径，复用旧目录会跑错地方）；`update` 改设备也会直接清空 `reuseNarratorId`。
- 前端：表单先选设备再选目录，目录控件复用新建会话的 `DeviceDirectoryModal`/`deviceSelectData`/`useWorkspaceDevices`（本地仍用 `DirectoryPicker`）；`REMOTE_BUILD` 下不提供设备选择。列表与详情页显示执行器名称。
- 详情页的「结果」列：交付的显示回单，没交付、失败、跳过的显示原因，进行中的显示会话的进度，还在排队的显示在排队（`GET /narrators/:id/tasks/current`）。运行结束没有事件，页面上有进行中的运行时每 5 秒问一次（`RUNNING_POLL_MS`）。
- 运行历史按 `createdAt` 游标分页（`LIMIT n+1`，不做 COUNT）；列表最多 500 条（`listRuns`、`LIST_MAX`）。
- 运行历史有保留：每个任务最新 1000 条和 30 天内的一定保留，两者之外的由后台保留作业分片删除（见[只增表的保留清理](../data/table-retention.md)）。这与 `cleanupPolicy` 无关，后者删的是任务产出的叙述者。
- 清理策略是任务级、需显式开启的破坏性保留；每次运行结束后尝试清理，失败只告警（`scheduled-task-cleanup.ts`，每次扫描根上限 `TASK_CLEANUP_ROOT_LIMIT=10`）。
- 路由 `/api/scheduled-tasks`：列表、读取、创建、更新、`/toggle`、`/run`、`/runs`、`/cleanup`、删除。
- 任务归创建者和管理员管理：读取、修改、启停、运行、看历史、清理和删除，HTTP 路由与 `ScheduledTask` 工具都先过 `scheduledTaskService.getManaged`（不符 403，不存在 404），列表按 `list(principal)` 过滤；没有创建者的任务只有管理员能管。工具按驱动本回合的用户判断，角色现查（`principalForUser`）。`get`、`update`、`delete` 等服务方法本身不检查，给调度器和已经判过的调用方用。测试 `scheduled-task-owner.test.ts`。

- 前端：`useScheduledTasks.ts` 与 `lib/api/scheduled-tasks.ts` 调 `/api/scheduled-tasks`；列表页与 `$taskId` 详情页在 `frontend/routes/scheduled-tasks/`；`cron-presets.ts` 把“只做一次/每 N 分钟/每小时/每天/每周/自定义”与 cron 互转（`presetToCron`、`cronToPreset`）。
- 运行上下文：`shared/scheduled-task-run-context.ts:normalizeRunContext` 把非 `standalone` 的旧值（含已移除的 `chapter`）一律当 `project`。
- 叙述者也能通过 `ScheduledTask` 工具（`server/lib/agent/tools/scheduled-task.ts`，归 [流程与协作工具](../agent/tools/workflow.md)）管理任务。

## 从哪读起
- `server/services/scheduled-task-service.ts`：`scheduledTaskService`（CRUD、`runTask`、`launchNarrator`）。
- `server/services/scheduled-task-scheduler.ts`：轮询器。
- `server/services/scheduled-task-cleanup.ts`：任务产出叙述者的保留与清理。
- `server/services/execution-device-target.ts`：创建设备与远端目录校验，HTTP 创建路由与定时任务共用。

- `scheduled-task-service.ts` 在创建与更新任务时使用 `normalizeAutoModelValueForSave` 核对[模型选择](../agent/model-catalog/index.md)；已有任务中的旧聚合引用由[启动迁移](../data/migrations.md)处理。

## 改它时
- 加任务字段：`schema.ts:scheduledTasks` → `bun run db:generate`，`validators/scheduled-tasks.ts`、`routes/scheduled-tasks.ts`、前端 `lib/api/scheduled-tasks.ts` 与创建/详情页一起改；表要进数据导入导出时看 `data-portability.ts`（是否包含这两张表：未核实）。
- 改调度节奏（30s 轮询）、断路器阈值（5 次）或启动恢复：`scheduled-task-scheduler.ts`、`scheduled-task-service.ts`；`scheduled-task-principal.test.ts`、`scheduled-task-cleanup.test.ts`、`scheduled-task-list-cap.test.ts` 会断言身份判定、清理和列表上限。
- 改运行设备或目录语义：`scheduled-task-service.ts` 的 `resolveTaskRunTarget`/`launchNarrator` 与 `execution-device-target.ts` 一起改（HTTP 创建会话共用后者）；`scheduled-task-device.test.ts` 断言“设备离线/不存在/目录失效 → skipped 且不建会话”、slug 存规范 id、离线设备仍可改无关字段、按编辑者身份校验、reuse 跨设备或跨目录不复用。别把设备不可用改成 `failed`，也别把“按字段存在”改成校验条件。
- 不变量：错过的任务启动时不补跑；`runTask` 按任务 id 加锁；自动运行必须靠认领写判定是否执行；运行的状态只经 `scheduled-task-runs.ts` 改；清理策略默认 `none`；新增的读写入口都要先过 `getManaged` 或带 principal 的 `list`。

## 相关
- 插件有自己的调度（`server/services/plugin-scheduler.ts`），见[插件系统](plugins/index.md)；不要与这里混淆。
