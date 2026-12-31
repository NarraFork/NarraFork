---
id: security.tool-permissions.flow
title: 审批流程
summary: 权限模式、判定顺序、待批请求的挂起与持久化、批准与拒绝入口（HTTP 与 WebSocket）、受保护路径、OAuth 硬上限。
anchors:
  - server/services/narrator-permission.ts
  - server/services/human-attention-service.ts#livePermission
  - server/services/__tests__/human-attention-service.test.ts
  - server/services/tool-final-start-authorization.ts
  - server/services/__tests__/team-permission.test.ts
  - server/services/__tests__/team-path-lock-permission.test.ts
  - server/services/tool-final-start-authorization.test.ts
  - server/services/__tests__/personal-input-provenance.test.ts
  - server/lib/agent/tools/model-routing-actions.ts
  - server/lib/settings/model-routing-grants.ts
  - server/lib/agent/tool-executor.ts
  - server/lib/agent/tools/__tests__/model-routing.test.ts
  - server/lib/permission-modes.ts
  - server/routes/narrators.ts
  - server/lib/fs-secret-paths.ts
  - server/lib/__tests__/fs-secret-paths.test.ts
  - server/scripts/approve-all.ts
  - frontend/hooks/usePermissions.ts
keywords:
  - /api/narrators/permissions/:requestId/approve
  - bun run approve
  - handlePermission
  - resolvePermissionDecision
  - ModelRouting
  - _personalInputUserId
  - resolveEffectiveRelaxedPlan
  - effectiveMode
  - ALWAYS_ASK_TOOLS
  - freezePermissionExecutionContext
  - prepareDecision
  - assertStillAllowed
  - permissionDecidedBy
  - permissionDecisionReason
  - pending_permission
  - permission_request
  - permission_resolved
  - runtimeConstraint
  - recheckFinalToolExecutionPermission
  - isSecretPlatformPath
  - isSecretUserPath
  - /api/narrators/permissions/:requestId/deny
  - /api/narrators/permissions/:requestId/plan
  - /api/narrators/permissions/:requestId/defer
  - /api/narrators/permissions/:requestId/reflect-plan
  - planReflectionAvailable
  - 待批权限
  - 应急批准
status: draft
verified_at: d3e62a1c76e76f4df2bb5fc2c0328e8c53f0b001
---
# 审批流程

Agent 每次调用工具前都经过 `narrator-permission.ts:handlePermission`：先由纯函数 `resolvePermissionDecision` 判出 allow / deny / ask / fatal，需要人决定时挂起，等用户经路由或 WebSocket 审批。这是应用层护栏，不是操作系统沙箱（`RequestPermissionRule` 工具的描述里也这样声明）。

## 关键规则
- `RemoveWorktree` 的 `preview:true` 是只读预览。实际删除与 `Team cleanup` 共用 `worktreeDeletion`，仅交互式本机主会话可申请。先检查调用者写权限、只读、计划（包括宽松计划）、评审、外部 OAuth、受保护路径、目录黑名单和独占路径锁。Team 目标由 `teamCleanupContext` 解析工作项，不信任输入路径；两种工具都检查整个子树。
- 通过硬边界后，`handlePermission` 异步取得 `prepareWorktreeRemovalDecision` 的只读计划，不在仓库锁内等人。只有服务器证明 `autoEligible` 且处于 `bypassPermissions` 或者有指向目标本身或其受管目录的 `full` 规则时才能自动批准。普通读写、宽泛祖先规则和 `acceptEdits` 不够；其余可操作计划询问本人（`dontAsk` 则拒绝），强制清理不能自动批准。阻塞计划不询问。
- `worktreeReceipts` 只把一次性授权绑定在本次 `allow` 对象上；计划、主体、输入、工作区修订、调用尝试及 Team 工作项不能替换。策略重算不处理待批删除；反思、代理、缓存、进程重启与旧的审批行不能代批。最终校验重读策略、权限和实际路径，成功才将模式、路径、摘要交给工具；退役服务在锁内重新核对计划并调用同步权限复核。
- 权限模式存在 `narrators.permission_mode`：`default`、`acceptEdits`、`bypassPermissions`、`readOnly`、`dontAsk`（`server/db/schema.ts`）。
- plan 是叙述者的 trait，不是模式：严格计划模式下有效模式降为 `readOnly`；开启宽松计划（`relaxedPlan`）则沿用原模式；`bypassPermissions` 强制宽松计划（`lib/permission-modes.ts:resolveEffectiveRelaxedPlan`，`resolvePermissionDecision` 里的 `effectiveMode`）。
- 判定顺序（`resolvePermissionDecision`）：参数/路径规格错误 → 灾难性 Bash 直接 `fatal` → 受保护路径与评审边界 deny → 独占路径写时锁 deny（不看模式，`resolveTeamPathLockDeny`，锁状态由 `loadTeamPathLocksForCall` 先异步预取；执行前复核再读一次，见[重叠与独占路径](../../collaboration/teams/overlap.md)）→ 命令黑名单 → 目录黑名单（优先于白名单）→ 评审只读 Bash 上限 → `.git` 内部写入复核 → 各模式。
- Send 在同团队里按权限等级自动放行前，`shouldAutoAllowSendWithinScope` 用和投递相同的 `resolveSubagentTargets` 解析目标。别名改派后，被比较等级的成员就是将被送达的成员。
- 各模式的一般处理：`bypassPermissions` 放行；`dontAsk` 拒绝所有需要询问的；`readOnly` 拒绝写；`acceptEdits` 自动放行编辑类。
- [ModelRouting](../../agent/tools/admin.md) 在通用白名单和模式放行前按 `isModelRoutingReadAction` 单独判定；管理员检查独立于这一步。
  - `list/get/explain/history/preview` 按只读处理；只有 `isModelRoutingWriteAction` 明列的 `set/reset/undo` 有资格使用[本人持久授权](../../platform/settings.md)。未知动作不能借授权放行。
  - 外部 OAuth 运行禁止写；计划（含宽松计划）、评审只读、`readOnly`、`dontAsk` 下同样拒绝写。其余模式默认询问一次，`bypassPermissions` 本身也不能跳过。
  - `tool-executor.ts` 只为非 Bot、非子代理、非定时任务、非反思，且最近一条输入由执行人本人在应用内给出的运行传实际 `modelRoutingActorId`。`handlePermission` 确认是无父级的普通主会话、有本次调用绑定且不是审批恢复，再检查该执行人自己的授权与管理员角色。其他管理员的授权不能借用。重算待批请求时清除这个身份提示，事后打开授权不会替人回答已经弹出的审批。
  - “本人输入”看 `ActiveNarrator._personalInputUserId`，不看执行身份：代理唤醒和 IM 消息也以该账号运行。应用内发送（含 `/goal`）、继续、重试、编辑消息、回答异步提问会设置它；恢复续跑、IM、插件、画布表单、被别人改过的排队消息不会。运行中取用代理消息或任务通知即清除，本人的新消息可再次设置。来源不明时照常弹审批，不报错（`personal-input-provenance.test.ts`）。
  - 个人预授权放行会记 `decidedBy=auto` 和原因；内存回执绑定批准对象、实际执行人、`grantId`、调用 ID 与尝试号。最终启动与设置锁内同步复核，撤权后重新授权也不能沿用旧回执。本人逐次批准不依赖这份预授权；两条路径都要过管理员、会话权限与运行时能力检查（`tool-final-start-authorization.test.ts`）。
- `ExitPlanMode`、`AskUserQuestion` 始终询问（`ALWAYS_ASK_TOOLS`）；异步提问和只撤回的提问不需要审批。
- 路由类工具必须带冻结的执行目标上下文，缺失或校验失败即 deny（`handlePermission` 的 `freezePermissionExecutionContext` 段）；工具调用记录有歧义或缺失也 deny。
- 执行前复核（`recheckFinalToolExecutionPermission`）：`finalPermissionSnapshot` 校验本次调用与已落库的批准，取得最新合并规则。账本行记录的输入必须与即将执行的输入逐字段一致，否则拒绝；比较时忽略 `__geminiThoughtSignature` 等只存在账本里的元数据（`recordedArguments`，与 `changedInputColumns` 共用），执行输入自己带了这些键时照常比较。编译直接用这份规则，不再独立加载；异步判定完成及工具主体开始前，`assertStillCurrent` 同步重读，对比会话、调用、内部 Read 和 OAuth 凭据、规则与审批相关设置。设置保存次数不参与比较；目录或命令规则变化会拒绝，WebFetch、Notification 等还核对各自的权限设置。`Stop` 不做路径策略编译，仍复核权限快照和适用的任务控制授权。
- `Agent` 不是路由类工具，没有冻结上下文。会话在远程设备上时，`loadSubagentDecision` 从会话的工作区上下文取设备目录，按设备语法算出子代理将用的目录（`execution/subagent-directory.ts:subagentDecisionDirectory`，与工具本身同一算法），判定和审批提示都比这对目录；目录无法确定时按「不同目录」处理。首次判定与启动前复核（`recheckFinalToolExecutionPermission`）取同一结果。workdir 是协调者所在团队某个未认领工作项的 worktree 时（`unclaimedTeamWorktree`，与 `task.ts` 用同一 `workItemAtWorktree` 匹配，会跟随符号链接），worker 会在服务器上那个登记的 worktree 里启动，所以不论会话在本地还是远程，判定都改比登记的 worktree 路径而不是 workdir 的写法，并且整条判定（团队 worktree 放行、目录白名单、服务器目录比较）按服务器规则走。
- 计划提醒和审批共用 `isReadOnlyAgentLaunch`，按显式写入能力、只读简写和兼容预设判定；`update`、归档和隔离工作项创建都不是只读启动。`Agent` 更新还需独立的控制鉴权与用户锁检查，不能通过先只读委派到别的目录再授权写入跳过工作区准入。
- 权限请求记录在 `narrator_tool_calls`（含 `permissionDecidedBy`、`permissionDecisionReason`），不另设表。挂起（pending）、AskUserQuestion 参数无效的拒绝与规则申请只在输入与账本行已记录的不同时才重写 `inputJson` / `inputChars`（`narrator-permission.ts:changedInputColumns`，比较时忽略 `__geminiThoughtSignature` 等只存在账本里的元数据）；相同时保留原值与这些元数据。执行前的 `persistPermissionResolvedInput` 仍是无条件写入。叙述者被中止时，待批请求按 `permissionDecidedBy: "aborted"` 记失败并 deny。
- 挂起中的请求没有整体超时：`handlePermission` 末段的 Promise 只由用户决定、策略重算或叙述者中止解除；代码注释说明等待是持久的，检查点会把它存成 `pending_permission` 续接，替换进程后按存下的输入重新提供。CLAUDE.md 里“5 分钟超时”不适用于普通权限请求；5 分钟 TTL 只属于危险确认令牌和规则申请，见 [反思门](reflection.md)、[规则与执行策略](rules.md)，问题反思的倒计时也在反思门里。
- 受保护路径：`lib/fs-secret-paths.ts:isSecretPlatformPath`（NarraFork 数据目录里的密钥、私有请求录制，以及 `narrafork.db*`、前缀快照文件 `narrafork-prefix-snapshots.db*` 与搜索索引文件 `narrafork-search-index.db*` 等）在判定里直接 deny；`isSecretUserPath` 另拒绝用户主目录下的 `.ssh`、`.aws`、`.gnupg`、`.kube`。两者都同时按字面路径与真实路径（符号链接解析后）判断；调用频繁的 Git 授权传 `privateRootsMaxAgeMs`，最多复用 5 秒前查到的私有目录真实位置（只会晚一点发现某个目录刚被换成指向外面的链接），文件读取、分享和工具判定不复用；同一份名单也被 `routes/fs.ts` 与 git 工作区访问等复用。
- OAuth 任务有运行时权限约束，作为硬上限，不继承宽松计划（`handlePermission` 的 `runtimeConstraint`，`recheckFinalToolExecutionPermission` 在执行前最后复核），约束来源见 [OAuth 服务端](../oauth-api/oauth-server.md)。

## 审批入口
- [会话待办栏](../../narrator/questions-plan.md)不是新的审批接口。`sessionPage` 只查当前会话的 `pending` 工具行，逐项对照 `livePermission` 的实际会话、工具行 ID、`toolUseId` 和工具名。父会话收到子代理广播不等于拥有审批，已中止的普通审批、正在自动作答的问卷和没有活跃请求的历史行都不列入。同步提问、计划审批和已交还人的反思同属阻塞项；`requestId` 用于决定，`toolCallId` 用于定位原调用，两者不一定相同。
- HTTP：`POST /api/narrators/permissions/:requestId/{approve,deny,plan,defer,reflect-question,reflect-plan}`；每次决定前都要求对所属叙述者有 write 权限，并在决定时再校验一次（`routes/narrators.ts:prepareDecision`、`assertStillAllowed`）；所属叙述者是团队协调者时两处都另要项目写权限（403 `TEAM_COORDINATOR_PROJECT_WRITE_REQUIRED`，WebSocket 的 `permission_decision` 同样按 `canDriveTeamCoordinator` 丢弃，见[团队与成员](../../collaboration/teams/records.md)）。
- `reflect-plan`：对已挂起的 `ExitPlanMode` 按需启动计划反思，立即返回 `started: true`，不可用时 409；审查结论经 `resolvePermission` 以 `decidedBy: "reflection"` 落到该请求，生效前再复查发起人写权限，协调者的请求还复查项目写权限（见 [反思门](reflection.md)、[团队与成员](../../collaboration/teams/records.md)）。停止自动评审或倒计时的 `stop-*-reflection`、`disarm-question-reflection` 不做决定，协调者上只要会话写权限。`GET /:id/permissions` 对 `ExitPlanMode` 请求附带 `planReflectionAvailable`。
- approve/deny 路由与 WebSocket 的决定入口（`websocket/narrator-ws.ts`）最终都调用 `resolvePermissionOrDangerReflection(requestId, "allow"|"deny", opts)`：请求挂在待决权限表里就按普通审批解除，挂在危险反思表里则解除反思（反思分支见 [反思门](reflection.md)）。
- 旧页面尝试接管已结束的危险反思时，`abortPersistedDangerReflectionWithoutRuntime` 按落库结果重新广播，保留原始原因和检查失败标记；只有仍是 `running` / `awaiting_user` 的无主请求才改成 `aborted`。
- 前端：`hooks/usePermissions.ts` 用 query key `["permissions", narratorId]` 读待审批列表，不轮询；注释称靠 `permission_request` / `permission_resolved` 事件触发失效，`useNarratorPanelWS.ts` 的危险反思开始回调确实会对该 key 调用 `invalidateQueries`，其他事件是否逐一覆盖未核实。
- 原文普通批准、拒绝与任务中心共用受保护的 HTTP 审批路径，保留反馈、修改计划和压缩参数；同一页面按请求 ID 同步互斥。启动计划反思不是批准，大纲计划仍走有 `seenSeq` 的独立决定端点。客户端锁不替代服务端权限核实。
- `server/scripts/approve-all.ts`（`bun run approve [--watch]`）：前端不可用时的应急脚本。它经 `openDatabase` 往库里写一条管理员会话（只存令牌哈希，300 秒过期，本轮结束时吊销，连接用完即关；它要和运行中的服务一起用，所以不拿实例锁），读出 `narrator_tool_calls` 里待审批的请求，再用该令牌逐个调 `POST /api/narrators/permissions/:id/approve`。它借管理员身份批准所有请求，只用于应急。

## 从哪读起
- `server/services/narrator-permission.ts:resolvePermissionDecision`（纯判定）与 `handlePermission`（挂起、持久化、广播）；文件很大，按函数名搜索。
- `server/routes/narrators.ts` 里 `permissions/:requestId/*` 一组路由。
- 测试：`server/services/__tests__/narrator-permission-confirm.test.ts`、`team-permission.test.ts`。

- `ComputerUse` 由管理员的一个持久开关代替审批：打开后各模式直接放行（只读、严格计划、评审只能看），也不进入危险反思；关闭时调用挂起并显示开关，普通批准不能放行，只有打开开关才会（`releaseComputerUseRequests`）。见[桌面控制](../../agent/tools/computer-use.md)。
- `Canvas` 的上限、只读豁免、待审批撤权与执行路由都给 `isGenUiReadAction` 传完整入参。`show`、`render` 带交接标识写回原产物按写操作判定。`Artifact` 同样走这几处，由 `isArtifactReadAction` 判断：`read` 和 `list` 是读取，`save` 和 `update` 是写操作；`read` 的 `path` 是快照内路径，只有 `save` 的 `path` 才当作真实文件路径判定。最终启动授权把会话、计划和审查上限通过 `genUiPreviewOnly` 传递给工具；只读展示跳过产物发布。写入前及切换指针的事务内再次确认执行权限。

## 改它时
- 加一个权限模式：`server/db/schema.ts` 的 `permission_mode` 枚举、`lib/permission-modes.ts`、`resolvePermissionDecision` 的各模式分支、前端模式选择与 i18n 都要改；测试 `lib/__tests__/permission-modes.test.ts`、`services/__tests__/narrator-permission-confirm.test.ts`。
- 加一个会改变工具执行权限的新入口：必须经 `handlePermission`；执行前最后复核（`recheckFinalToolExecutionPermission`）也要覆盖；测试 `services/tool-final-start-authorization.test.ts`、`permission-recovery-gate.test.ts`。
- 新增审批路由：要先 `prepareDecision` 校验叙述者 write 权限，并在派发前 `assertStillAllowed`，不要只在入口校验一次。
- 改受保护路径名单：`lib/__tests__/fs-secret-paths.test.ts`；`routes/fs.ts` 与 git 工作区访问共用这份名单，要一起看。
- 不变量：灾难性 Bash 恒 `fatal`；受保护路径与评审边界先于白名单；OAuth 运行时约束是硬上限。

## 相关
- [工具调用审批](index.md)
- [访问控制](../acl.md)
