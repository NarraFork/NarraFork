---
id: agent.tools.shell
title: 命令与终端工具
summary: Bash、后台任务、Watch、Stop、Terminal 工具（Await 已退役）。
anchors:
  - server/routes/narrator-manual-resources.ts
  - server/lib/agent/tools/bash.ts
  - server/lib/agent/tools/await.ts
  - server/lib/agent/tools/terminal.ts
  - server/lib/agent/tools/watch.ts
  - server/lib/agent/tools/stop.ts
  - server/services/background-bash-lifecycle.ts
  - server/services/watch-observation.ts
  - server/lib/agent/bash-analyze.ts
  - server/lib/agent/package-runners.ts
  - server/lib/agent/shell.ts
  - server/lib/agent/tools/pipeline.ts
  - server/lib/agent/tools/terminal-escapes.ts
  - server/services/await-agent-resolution.ts
  - server/services/background-bash-result.ts
  - server/services/background-occupancy-index.ts
  - server/services/background-occupancy-startup.ts
  - server/services/background-occupancy-store.ts
  - server/services/background-task-service.ts
  - server/services/bg-completion-queue.ts
  - server/services/manual-background-task.ts
  - server/services/stop-task-policy.ts
  - server/services/terminal-watch-constants.ts
  - server/services/context-brief-constants.ts
  - server/services/terminal-watch-service.ts
  - server/services/watch-service.ts
  - server/services/watch-restart.ts
  - server/services/watch-source.ts
  - shared/background-task-list.ts
  - shared/watch-command.ts
keywords:
  - Bash
  - run_in_background
  - background_kind
  - Watch
  - Stop
  - Terminal
  - Await 已退役
  - 后台任务
  - background_tasks
  - notify_on
  - TeamStatus
  - StartPipeline
  - ExtractPipeline
  - bash-analyze
  - processTerminalEscapes
  - terminal watch
  - [watch]
status: draft
verified_at: 073ede5ce611953b153c4e4acc524f2f6526c108
---
# 命令与终端工具

执行命令有两条路：Bash（一次性命令，可转后台）和 Terminal（持久交互式 PTY）。等待结果的方式不是阻塞，而是 Watch 观察 + 邮箱通知；旧的 Await 已退役。

## 关键规则
- Bash 在所有平台都叫 `Bash`（`tool-name.ts`）。前台默认超时 120000ms，上限 86,400,000ms；后台默认 5 小时，传 0 表示无墙钟限制（`bash.ts:resolveBashTimeoutMs`）。内存中输出上限 10MB，实时输出推送限 100000 字符、约每 250ms 一次（`bash.ts` 顶部常量）。超时由工具自己计时：前台命令到点不结束，转到后台接着跑，工具返回任务名和到此为止输出的末尾（`bash.ts` 的 `expire` → `detach`）；转不过去时（评审会话 `readOnlyGitShell`、正在关停、没有 `currentToolUseId`）才结束。不论自动还是用户手动转过去，从那时起按后台的默认上限（5 小时，从启动算起）计时，到点结束。前台命令把能延长到的上限（`MAX_TIMEOUT_MS`，24 小时）作为 `ExecParams.timeoutMs` 交给后端，远端设备据此放宽 `exec.start` 的执行器期限，不会被 `devices.rpcTimeoutMs`（默认 120 秒）提前杀掉，运行中延长超时或转到后台也不受执行器期限限制（`executor-backend.ts:remoteExecDeadlineMs`）。代价是 Bash 的停止指令若丢失而连接还在，命令最多跑到 24 小时；断线时执行器会立即停止它。
- 按名字运行的包（`server/lib/agent/package-runners.ts`）：`analyzeShellCommand` 从命令所在目录逐级往上查目标机器的 `node_modules`，没装的写进 `BashAnalysis.packageDownloads`，并取消免审批和只读结论。写了版本号、带不认识的开关、目录看不出来或读不到目标机器，都按没装处理。直接调用 `analyzeBashCommand` 不做这项检查，权限判断必须用 `analyzeShellCommand`，远程设备要传 `pathExists`。没装时的处理见[反思门](../../security/tool-permissions/reflection.md)。
- 并行：同一轮里 Bash 默认串行，仅 `parallel: true` 且未设 `strict_serial` 才能与同组并发（`shared/tool-parallel-groups.ts:isBashParallelOptIn`）。
- 后台：`run_in_background: true`；`background_kind` 为 `task`（默认，构建/测试）或 `service`（dev/preview/watch 服务，必须配合后台运行；service 不关闭超时，非请求的退出——即使退出码 0——算失败）。取消用 `Stop({type:"bash", id})`，Bash 只负责启动。运行中可更新超时（`updateBashTimeout`，钳到 1000ms 以上）。
- 后台 Bash 在远程设备上：执行器支持 `session.exec.v1` 时命令跑在执行器的持久会话里，断线和 NarraFork 重启都不会停止它，重启后按 `background_tasks.executor_session_json` 重新附着（task 和 service 都是）；细节见 [设备与远程执行](../../remote/devices.md)。本地在本机执行器可用时（`workspace.localExecutor`，Linux/macOS）也一样：task 和 service 都跑在它的 exec 会话里、按同一列重新附着（端点 `local-executor`，见[本地执行器](../../executor/local-executor.md)）；执行器不可用时只有 `service` 能跨重启（`durable-service.ts`）。工具给后端的 `backgroundSession` 带 `bind`（打开前先把会话写进任务行）和 `unbind`（执行器明确拒绝、改走别的路径时撤销绑定，`background-task-service.ts:unbindExecutorSession`）。
- `BackgroundBashLifecycle` 管后台 Bash 的收集器与终态写入：`stop()` 后拒绝新准入；`preserveProcesses` 时已启动进程被保留，尚在准备阶段的任务仍需把任务行结算；`preserveTask` 让单个任务（执行器会话里的远端命令）不论关机方式都只脱离、不写终态（`services/background-bash-lifecycle.ts`）。
- Await：工具已退役，执行器（`tool-executor.ts`）与 `tools/await.ts` 都只返回「Await is retired」错误，提示改用 Watch；它不在 `tools/index.ts` 的注册清单中，`listRunningAwaits` 恒返回空。`services/await-agent-resolution.ts` 仍被 `narrator-messages.ts` 引用，用于解析历史里仍在运行的 `Await({type:"agent"})` 调用的目标（只服务旧数据，不要给新功能用）。解析时跳过已归档叙述者，其别名不再链到那次调用。
- Watch：只观察 terminal 或本会话的后台 Bash 任务；匹配文本、完成或超时通过邮箱送达。默认超时 600000ms，最大 86,400,000ms（`watch-observation.ts`）。超时只结束观察，不停止目标；已结束的 Bash 任务立即返回保存的结果；`start_at` 只用于 terminal。Watch 不读取子会话回复，旧 agent 观察也不在重启后续接。
- Stop：只取消本叙述者拥有的后台 bash 或 agent，不能停服务器或任意 PID；取消前重新校验 OAuth 工具能力。
- TeamStatus `get_task`（`background-task-service.ts:readTaskSnapshot`）按精确任务 id 返回那一行。别名在当前可寻址成员有 agent 任务时丢掉其他已归档的 agent 任务，再按创建时间取最新一行：较新的 Bash 或传输盖过这个 agent，只有归档历史时才返回它。
- 后台任务服务（`background-task-service.ts`，很大）：后台 Bash、Watch 观察行和子代理共用 `background_tasks` 表，`BackgroundTaskEffectiveStatus` 还会按叙述者状态派生 `continued` / `child_running`；任务列表是游标分页加增量推送（默认页 30、上限 50，首页进行中任务按「工作」与「服务」各最多 200 条并带 `activeTruncated`，列表行的 `output` 有字符上限），不再整表轮询（`shared/background-task-list.ts`）。占用索引只读小列、不含消息/输出/标题（`background-occupancy-index.ts`、`-store.ts`），启动时初始化且关停中的进程不被辅助恢复拖住（`background-occupancy-startup.ts`）。
- 占用通知分两层（`background-occupancy-store.ts:OccupancyNotification`）：`affectedParentIds` 保留本批次及旧/新祖先的宽影响范围；任务列表只消费 `listChangedParentIds`，比较工作/服务/总活跃计数、直接任务/legacy 行成员和有限展示字段（含 runtime 存活、子任务计数与错误标记），不把所有叙述者状态变化都当列表失效。列表所有者自身 `working ↔ waiting` 不变更其列表；作为直接 agent 行的子会话状态变化仍会通知其父。冷历史行无法证明旧值相等时保守通知；维护读取失败保留变更前基线与未知行标记，成功重放后才发布并清理（`background-occupancy-index.ts:listSnapshot`、`changedOccupancyListParents`）。
- 后台 Bash 结果：输出超过 5120 字节溢出到磁盘、预览 1024 字节、采集上限 10MB，写盘超时 2s（`background-bash-result.ts`）；后台 agent 完成通知只是显示格式与调度提示，持久意图在结果事务里，由 `agent-runtime/publication.ts` 转入唯一邮箱（`bg-completion-queue.ts`）。
- 用户手动起的后台命令（`manual-background-task.ts`）：代理环境变量只转发主机后缀和全局通配规则，不把精确的正则/URL/端口豁免放宽成更宽的主机名豁免；经 `resolveBackend` 选后端，并受最终更新的互斥控制。
- Stop 的授权以被跟踪的任务为准，而不是入参里的 `device` 或会话目录：先解别名，任务必须存在、属于本叙述者、类型相符（`stop-task-policy.ts:resolveOwnedStopTask`）。
- Watch 的实现：`watch-service.ts:watchTask` 注册观察，终端观察是一条后台 `bash` 任务（复用任务行、TeamStatus 列表、Stop 取消、完成通知），匹配渲染后的终端文本而不是原始 PTY 字节，起点是 xterm marker，输出只把观察标脏、最多每 250ms 读一次文本；终态为 `completed` / `timeout` / `failed` / `cancelled`（`terminal-watch-service.ts`）；同一被观察条件只有一个等待者，多个观察共享（`watch-source.ts`）；Watch 行的命令前缀 `[watch]`、`[terminal watch]` 让服务端拒绝把它们当 Watch 目标、任务面板默认过滤（`shared/watch-command.ts`、`terminal-watch-constants.ts`）。
- Watch 的重启恢复：重启时遗留的 running Watch 行，只有同时满足以下条件才保留并重新挂接，否则以重启通知结束（`watch-restart.ts:restartResumableWatch`）：
  - 无 `pattern`（只观察生命周期），或者是 terminal 文本观察；bash 文本观察看不到停机期间的输出，仍结束为 interrupted。terminal 文本观察能否真的挂接，还要看终端快照里有没有存下它的起点（见下）。
  - 命令里有 `timeoutMs`。
  - bash / agent 目标有 `runId` 绑定；terminal 目标自带绑定（重启不复用终端 id）。
  - 原始截止时间（`createdAt + timeoutMs`）尚未过。
- 重新挂接的流程（`background-task-service.ts:resumeDeferredWatches`、`watch-service.ts:resumeWatchAfterRestart`）：
  - 截止时间沿用原绝对时间，只给剩余时长；重复 Watch 延长的截止时间由 `extendWatchDeadline` 写回运行中行的 `timeout`。
  - 授权身份取行上持久化的 `principal_json`（登记者 `userId`）；没有记录（旧行或格式不对）则不挂接，按 interrupted 结束；不借用后来协作者的策略。
  - bash：目标任务必须仍 running、属于同一叙述者、`logicalRunId` 与 runId 一致。
  - agent：叙述者 `logicalRunId` 一致、仍是团队成员、快照状态为 running。
  - terminal：先等 `terminalService.whenStartupRecoverySettled()`，在后台挂接，不拖慢叙述者恢复；终端已退出或已脱离，由 Watch 自己报告。
  - terminal 文本观察：只在执行器会话终端上能续接。登记时 `saveDurableAnchor` 把起点（读取游标）交给缓冲（`BufferManager.setDurableAnchor`）并立刻落盘一次；之后每次快照都带上它，关停时 `release` 保留它。存的是匹配器在那次快照时的检查点（`WatchFrameMatcher.checkpoint`：起点在起点行文本里的偏移 `skip`，以及仍当作旧输出的出现次数 `excluded`），不存输入：echo 起点在回显被找到之前没有检查点，这段时间不落盘，所以不回显的输入（密码）不会进快照。重启后 `resumeExecutorSession` 取回快照里的起点（`takeRestoredAnchors` → `registerRestoredWatchAnchors`），在 Watch 挂接前把续读的输出整个暂存（`holdOutputWhile`）；`resumeTerminalWatch` 用 `claimRestoredWatchAnchor` 取到同一行、同一模式的起点，用检查点续上匹配器（`createWatchFrameMatcher(pattern, start, checkpoint)`），从起点那一行重扫——停机前打印但还没检查过的输出也算，起点前的旧文本和已消失又重现之外的旧出现不算——然后 `finishRestoredWatchAnchor` 放行暂存输出。暂存输出写回前先检查一次文本 Watch，之后每写回约 1000 行（`HELD_OUTPUT_CHECK_ROWS`）再检查一次，所以超过 scrollback 的续读也不会把匹配挤掉；续读里的缺口、执行器重启和退出照常由活着的 Watch 处理。没人认领的起点在全部终端 Watch 挂接完后由 `closeRestoredWatchAnchors` 丢弃（之后恢复的终端不再保留），最晚 `RESTORED_WATCH_CLAIM_TIMEOUT_MS`（60 秒）也会放行。没有存下起点（dtach 终端、登记后还没来得及落盘、登记后终端改过布局）时按 interrupted 结束。
  - 挂接复用原行 id 与精确句柄（`restoreTaskAlias`）；重复遗留行并入先挂接的观察时，只有持有活观察的那一行算挂接成功。
  - 挂接失败：行被标为失败并带 `TERMINAL_WATCH_RESTART_NOTICE`（只声称 Watch 没有停止目标，重启本身可能已停止）。这类重启结算的失败通知是被动的：留在收件箱、不唤醒闲置的父叙述者（见[发布](../../narrator/runtime/publication.md)）。
- 没有续接的 running 后台 Bash 行（Watch 与已结算的服务之外）记为 failed、不重跑，输出是通用的「结果未知，命令未重跑」；命令前缀为 `[context-brief]` 的 ContextBrief 行改用 `CONTEXT_BRIEF_RESTART_NOTICE`（简报只读，目标没有变化，可再请求一次；`context-brief-constants.ts`）。SQLite 与 PG 两条恢复路径用同一段文本（`recoverStaleTaskPages`）。
- Terminal（可选工具）：动作 `create` / `rename` / `read` / `write` / `list`。`read` 默认增量，只给上次读/写之后的新输出，`last_n_lines` 覆盖增量；`write` 的 `notify_on` 在发送前先建立 Watch 并排除输入回显。终端是不受逐行检查的 shell，是否可用由会话权限模式整体决定。Terminal 不做一次性命令。终端行的查找（按 id、再按名字先 running 后 exited）、访问检查、`list` 与 Watch 的状态读取都在读 Worker 上（`terminal.ts:resolveTerminalId`/`assertTerminalAccess`/`listTerminals`，`worker-required`、30s 超时），Worker 不可用时该动作失败。
- Terminal 的输入转义：模型把回车写成字面 `\n`、控制键写成 `\x03`，`terminal-escapes.ts:processTerminalEscapes` 转成发给 PTY 的字节。
- `tools/pipeline.ts` 的 `StartPipeline` / `ExtractPipeline`（可选工具）：开启后，后续可能很长的工具输出按短别名（p1、p2…）捕获，模型只收到 ≤100 字符预览；`ExtractPipeline` 用受限的类 shell 规则（`from`、`cat`、`grep`、`head`、`tail`、`sort`、`uniq`、`cut`）反复查询同一批捕获，连续若干次未使用的工具调用后捕获自动清除。规则引擎见 [Agent Loop](../loop.md) 的流水线一条。
- Bash 命令的自动放行判断由 `bash-analyze.ts` 完成：用 tree-sitter bash 语法解析出子命令与文件路径，再按白名单加危险模式检测决定。杀进程树见 `shell.ts:killTree`（Unix 先对进程组发 SIGTERM，稍后升级 SIGKILL；Windows 用 taskkill 兜底）。

## 从哪读起
- `server/lib/agent/tools/bash.ts:bashTool`
- `server/lib/agent/tools/watch.ts`、`server/services/watch-observation.ts`
- `server/lib/agent/tools/terminal.ts`
- 测试：`tools/__tests__/bash-stop-teamstatus.test.ts`、`bash-workspace-activity.test.ts`；`agent/__tests__/bash-analyze.test.ts`、`execution-timeout.test.ts`

## 改它时
- 改 Bash 超时或输出上限：`bash.ts` 顶部常量、`resolveBashTimeoutMs`、`background-bash-result.ts` 的采集上限（注释要求与 `MAX_OUTPUT_BYTES` 一致）要一起改；工具描述里写的上限与代码不一致时以代码为准并顺手改描述。
- 改 Bash 并行规则：单一来源是 `shared/tool-parallel-groups.ts`（`tool-execution-groups.test.ts`）。
- 改自动放行（`bash-analyze.ts`）会影响权限判定，跑 `agent/__tests__/bash-analyze.test.ts`，并看 [工具调用审批](../../security/tool-permissions/index.md)。
- 新增后台任务种类要同步任务列表分页与占用索引（`shared/background-task-list.ts`、`background-occupancy-*.ts`），列表读取不得带出消息或输出大字段。
- 改重启恢复：`watch-restart.ts` 的资格判断、`background-task-service.ts` 的扫描与 `resumeDeferredWatches`、`watch-service.ts:resumeWatchAfterRestart` 要一起看；终端文本观察还牵涉 `terminal-watch-service.ts` 的起点登记/认领、`buffer-manager.ts` 的快照锚点和 `terminal-service.ts:resumeExecutorSession` 的暂存，测试在 `terminal-watch.test.ts`（"continue after a restart"）；`closeRestoredWatchAnchors` 必须在后台终端挂接全部结束后才调，早调会丢掉还没认领的起点；登记者新增写入点要传 `principal`（`background_tasks.principal_json`）。`terminalLifecycleReader`（`terminal-watch-service.ts`）由 Terminal 工具和重启挂接共用。
- Watch/Stop 新增目标类型要同时改 `watch-observation.ts` 的校验、`stop-task-policy.ts` 的授权与 `shared/watch-command.ts` 的前缀过滤；Watch 观察超时只结束观察，不停止目标。
- 测试：`tools/__tests__/bash-stop-teamstatus.test.ts`、`bash-workspace-activity.test.ts`、`terminal-watch-tool.test.ts`、`pipeline*.test.ts`，`agent/__tests__/execution-timeout.test.ts`。

## 相关
- [执行后端](../execution.md)
- [工具体系](index.md)
