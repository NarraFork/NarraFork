---
id: collaboration.teams.records
title: 团队与成员
summary: 团队即协调者会话：创建、把已有会话升级为团队、解散并保留会话、名称、访问控制与成员、生命周期、IM 拒绝。
anchors:
  - server/services/teams/team-conversion.ts
  - server/routes/__tests__/project-teams-upgrade.test.ts
  - server/services/teams/team-base-branches.ts
  - server/routes/__tests__/project-teams-branches.test.ts
  - frontend/hooks/useProjectBaseBranches.ts
  - frontend/hooks/useNarratorBaseBranches.ts
  - server/services/teams/team-members.ts
  - server/services/teams/team-membership.ts
  - server/services/teams/coordinator-drive-access.ts
  - server/routes/__tests__/narrators-team-coordinator-write.test.ts
  - server/services/teams/team-session-memo.ts
  - server/services/teams/team-records.ts
  - server/db/schema.ts
  - server/lib/validators/project-teams.ts
  - server/services/teams/__tests__/team-tables-contract.test.ts
  - server/services/teams/__tests__/team-status-members.test.ts
  - frontend/components/narrator/CreateTeamFromDirectory.tsx
  - frontend/components/narrator/create-narrator-team.ts
  - frontend/components/narrator/create-narrator-team.test.ts
  - frontend/components/narrator/create-team-start.browser-fixture.tsx
  - frontend/components/narrator/create-team-start.browser.test.ts
  - shared/project-team-draft.ts
  - frontend/components/teams/team-draft.ts
  - frontend/components/teams/team-draft.test.ts
  - server/services/teams/__tests__/team-repo.fixture.ts
keywords:
  - 团队成员
  - onlooker
  - 旁观者
  - loadTeamForAccess
  - createTeam
  - TEAM_ARCHIVED
  - PROJECT_ARCHIVED
  - TEAM_MEMBERS_LIST_LIMIT
  - teamIdOfNarrator
  - canDriveTeamCoordinator
  - isOwnQueuedInput
  - assertAgentMayMessageTeamCoordinator
  - TEAM_COORDINATOR_PROJECT_WRITE_REQUIRED
  - TeamCoordinatorProjectWriteError
  - assertTeamRemovable
  - deleteTeamOfNarratorInTransaction
  - startTeamStatusSync
  - reconcileImportedTeamTraits
  - teamWorktreePathsForNarrator
  - 归档团队
  - 以团队开始
  - start as a team
  - CreateTeamFromDirectory
  - teamStartEligibility
  - TEAM_PROJECT_NOT_GIT
  - TEAM_BASE_BRANCH_UNRESOLVED
  - assertTeamProjectUsable
  - TEAM_PROJECT_CHANGED
  - other-repository
  - managesInTransaction
  - teamConversionTestHooks
  - checkTeamDraft
  - teamBaseBranchSchema
  - 升级为团队
  - 解散团队
  - fromNarratorId
  - upgradeSessionToTeam
  - disbandTeam
  - /teams/:teamId/disband
  - TEAM_ALREADY
  - TEAM_SESSION_KIND_UNSUPPORTED
  - TEAM_SESSION_ARCHIVED
  - TEAM_SESSION_OTHER_PROJECT
  - TEAM_NAME_INVALID
  - TEAM_HAS_LIVE_WORK
  - team_upgrade
  - team_disband
status: draft
verified_at: f5628c2f02cfe9e06be996d9c27c41c37f302f47
---
# 团队与成员

团队没有独立的身份体系：团队 id 就是协调者的叙述者 id，团队名是其标题，成员关系完全由协调者的叙述者 ACL 决定。

## 关键规则
身份、访问与成员：
- 访问只看协调者的叙述者 ACL：读即读团队（onlooker），写即成员。
  - 无读权限：404。
  - 只读者改动：403（`teams/team-service.ts:loadTeamForAccess`）。
- 驱动协调者另要项目写权限（`teams/coordinator-drive-access.ts:canDriveTeamCoordinator`，与 `canWriteProject` 同一规则；管理员、项目 owner、项目写/管理授权通过）。协调者会在项目仓库里合入、移动基线，所以只读项目成员即使有协调者写授权，也不能让它以人的名义跑一轮：403 `TEAM_COORDINATOR_PROJECT_WRITE_REQUIRED`（`lib/errors.ts:TeamCoordinatorProjectWriteError`，带同名 `messageCode`，中英文在 `errors.json`）。
  - 覆盖：`/api/narrators/:id`、`/:id/*` 的所有写请求（发消息、排队与改排队、清空队列、重试、继续、编辑重发、恢复、回答提问、改设置、回滚等；`routes/narrators.ts` 的通用门和两个 buffer 预处理中间件）；`/permissions/:requestId/*` 的决定与开始评审（入口与 `prepareDecision` 的复查；`reflect-plan` 的结论几分钟后才落地，落地前的 `assertStillAllowed` 除会话写权限外也复查项目写权限，期间被降为项目只读则结论丢弃、请求仍挂起）；WebSocket 的写帧与 `permission_decision`（`narrator-ws.ts:authorizeNarratorFrame`，静默丢弃；`authorizeNarratorId` 本身仍只看会话 ACL，推理翻译等其他调用方不受影响）；退回工作项（`team-work-view.ts:returnWorkItemAsPerson`，`canReturn` 同样要求）；GenUI 表单回答与 kit 批准（`routes/gen-ui.ts` 挂在通用门之前，`authorize(c, id, "drive")` 自己调）；团队外会话经通讯 peer 用 Send 发给协调者的消息（按源会话的执行身份判，`narrator-communication/service.ts` → `assertAgentMayMessageTeamCoordinator`；协调者自己的子代理与工作者照常）。
  - 放行（只让协调者少做事，有会话写授权即可）：本人的草稿与已读、中断、归档与取消归档（`COORDINATOR_UNGATED_WRITE_SUBPATHS`：`draft`、`draft/restore`、`mark-read`、`interrupt`、`archive`、`unarchive`；归档对话框先中断再归档，两半都放行才不会停住却没归档，也与团队路由的归档一致，取消归档只回到 idle、不开始一轮）；只停自动评审或其倒计时、把请求留给人的动作（`COORDINATOR_UNGATED_DECISION_ACTIONS`：`/permissions/:requestId/` 后的 `disarm-question-reflection`、`stop-question-reflection`、`stop-reflection`、`stop-plan-reflection`、`stop-task-reflection`，整段精确匹配；approve/deny/plan/defer/reflect-question/reflect-plan 照旧拦）；撤回自己排队、尚未发送的那一条（HTTP `DELETE /:id/buffer/:mid` 经 `withdrawsOwnQueuedInput`，WebSocket `remove_buffer`；都调 `coordinator-drive-access.ts:isOwnQueuedInput`，按排队消息的 `createdBy` 判本人，只在项目写判定失败后才读有上限的队列）。别人的、没记发送者的、以及清空整个队列（HTTP `DELETE /:id/buffer`、WebSocket `cancel_buffer`）仍拒绝。放行名单按 `/:id/` 之后的整段子路径精确匹配（尾斜杠、大小写、更深的子路径都不算），撤回只认 `buffer/<一段 id>`，id 解码失败按拒绝处理（不是 500）；队列项的 id 与 `createdBy` 写入后不变，判定与删除之间不会换成别人的。
  - 只看协调者本身（`project_teams` 主键探测连项目一行，非协调者到此为止；管理员不读库）：工作者子代理、普通会话不受影响；服务端注入（`team_status`、通知、合并说明）不经过这里。
  - 不在这里：终端、Git 面板、文件与编辑器写入是人自己动手，不是让协调者跑一轮，仍只看叙述者写权限（Git 写操作另按会话的 `contextProjectId` 取项目写权限）；团队面板的改简介与设置（`PATCH` 团队的 `brief`/`settings`，以及原样重写当前基线）、归档与取消归档不唤醒协调者，仍只看协调者写授权；但改基线（`baseBranch` 与存的不同）会改变此后协调者合进哪里、工作项从哪开出，所以另要项目写权限（`team-service.ts:updateTeam` 调 `assertCanDriveTeamCoordinator`，同一个 403 `TEAM_COORDINATOR_PROJECT_WRITE_REQUIRED`，在 git 检查和任何写入之前，同一请求里的简介也不写）。原样重写当前基线时根本不写 `baseBranch` 列（只写与快照不同的基线），所以并发中别人刚改的基线不会被没有项目写权限的请求盖回去。External API v1 只能驱动 OAuth 预配的会话（这类会话不能升级为团队）；IM/webhook 网关对团队会话 409 `TEAM_SESSION_NOT_FROM_IM`；Bot 与定时任务会话不能升级为团队（`team-conversion.ts:EXCLUDED_KIND_TRAITS`）；插件的 `narrafork.narrator.send_message` 是管理员安装的宿主能力，按插件调用范围授权，不在此门内。
  - 前端：`GET /narrators/:id/ui-summary` 多一个 `teamProjectReadOnly`（能写会话但驱动不了这个协调者），会话页把输入框换成只读提示 `composerReadOnlyTeamProject`，协调者运行中时提示旁有输入框同一个「停止」按钮（见[输入框与交互](../../frontend/narrator-ui/composer.md)）。
- 创建要求项目写权限；项目必须有 git 仓库目录（`gitPath`）。
- 已归档项目不能新建团队（409 `PROJECT_ARCHIVED`）。
- 新团队在写任何东西之前做两项 git 检查（`team-service.ts:assertTeamProjectUsable`，异步 git，在同步事务之外），`createTeam` 与「升级为团队」（下文）都调它：
  - 项目目录必须是本地 git 工作树（`team-git.ts:isGitWorkTree`，`rev-parse --is-inside-work-tree`，禁用仓库配置里的程序，10s 超时；目录不存在、bare 仓库、失败都算否），否则 409 `TEAM_PROJECT_NOT_GIT`。项目可以关联任意已有文件夹，所以只有 `gitPath` 不够。
  - 基线分支（给定的，或项目 `defaultBranch`，再缺省 `main`）必须解析到提交（`teamGit(gitPath).resolveCommit`，即工作项建 worktree 时用的同一个 `rev-parse --verify ...^{commit}`），否则 409 `TEAM_BASE_BRANCH_UNRESOLVED`，消息里带分支名；git 读不成单个修订的项目默认值同样按这个码拒绝。
  - 测试：`projects-resolve-directory.test.ts`（拒绝后叙述者与团队行数不变）；其他团队测试用 `__tests__/team-repo.fixture.ts:initTeamRepo` 给项目目录建真实仓库。
- 协调者的 cwd 永远是项目的 `gitPath`，不是用户选的子目录（`createTeam`）。
- 团队列表 `GET /api/projects/:projectId/teams`（`listProjectTeamsQuerySchema`：`status`、`limit` ≤100、`cursor`）；带 `counts=true` 时每页最多 24 个团队，每个团队多一个 `card`（项目页团队卡片的数字，`team-board.ts:readTeamCards`，见[项目页](../project-pages.md)）。
- 改基线分支（`PATCH …/teams/:teamId`，`updateTeam`）要项目写权限（见上文驱动协调者的项目写门），再同样先过 `assertTeamProjectUsable`（事务外的异步 git，`team-git` 的超时），解析不到 → 409 `TEAM_BASE_BRANCH_UNRESOLVED`，原基线不变；事务内项目 `gitPath` 变了 → 409 `TEAM_PROJECT_CHANGED`。只改简报或设置不跑 git。团队设置对话框（徽标弹层打开）把拒绝写在基线分支字段上（`TeamSettingsModal.tsx:settingsErrorKey`，中英文）；项目写权限的拒绝不在其中，按通用错误显示 `errors.json` 里这个码的文案。改基线的项目写门测试在 `project-teams-members.test.ts`（只读项目成员改简介、原样重写基线、归档与取消归档照常，改基线 403 且同请求的简介不写，项目写者可改；原样重写不覆盖并发改动；评审开始后被降为项目只读，协调者计划的评审结论被丢弃）。
- 设置（`TeamSettings`，`validators/project-teams.ts:teamSettingsSchema`，严格、≤16KB）可带 `workStart`（`remote` / `local`）：新工作项从 `origin/<基线>` 还是本地基线开始。创建时整份给；`PATCH` 只给要改的键（`teamSettingsPatchSchema`，`null` 删掉一个键），事务里与已存的合并（`team-service.ts:applySettingsPatch`），两个人同时改不同的键不会互相覆盖；设置对话框只发 `workStart`（`workStartPatch`）。旧的 `coordinatorLimits`（P5 删除）任意形状都收下，在创建和 `PATCH` 的解析结果里丢掉，不存也不报 400；库里以前存下的，下一次写设置时 `applySettingsPatch` 一并删掉。团队详情另带 `workStartDefault`（团队不设时的值：项目默认，否则按 origin 是否在 GitHub；还没读出时 null），见[合并工作项与基线配置](merge.md)。

两个创建入口，都调同一条 `POST /api/projects/:projectId/teams`，字段都来自 `components/teams/TeamCreateFields.tsx`（名称、基线分支、说明；「升级为团队」的对话框也用它，见[团队面板](page.md)）：
- 名称、基线分支、说明的 Zod 规则只有一份，在 `shared/project-team-draft.ts`（`teamNameSchema`、`teamBaseBranchSchema`、`teamBriefSchema`，`gitBranchName` 也在这里，`validators/common.ts` 转出）；路由校验器 `validators/project-teams.ts` 与前端 `teams/team-draft.ts:checkTeamDraft` 都用它。`useTeamDraft().submit()` 在草稿不合规时返回 null 并在对应字段显示错误，两个入口都因此不发请求。
- 基线分支选择器（P3a，`components/teams/TeamBaseBranchField.tsx`）：新团队、以团队开始、升级为团队与团队设置的基线字段始终是同一个 Mantine `Autocomplete`（可自由输入，按名称过滤，最多显示 200 项（`filterBaseOptions` 的上限），本地分支在前、当前检出的那条领头并标「当前」，再列 `origin/*`；别的 remote、`origin/HEAD` 与团队路由会拒的名字不列；`team-draft.ts:baseBranchChoices`）。有会话的入口（升级、团队设置）用会话工作区的 `useGitBranches`（`hooks/useNarratorBaseBranches.ts`）；没有会话的入口（新团队、以团队开始）用 `GET /api/projects/:projectId/teams/branches`（项目写权限，与建团队、升级、改基线同一门槛，只读成员 404；PG 上与其它团队路由一样 503；`teams/team-base-branches.ts:readTeamBaseBranches` 经 `team-git.ts:listBaseBranchRefs` 读，走团队 git 的同一道闸与加固环境（不惰性拉取、无传输），只回本地与 `origin/*` 分支名和提交时间；同一项目同时只跑一次，期间的请求等那一次；路由层 15s 超时，非 git、git 失败、超时都回 200 `{ available: false, reason }` 不报错；`hooks/useProjectBaseBranches.ts`）。列不出、报错或 20s 内没答复（`BASE_BRANCHES_DEADLINE_MS`）就不给选项并提示直接输入（`projectBranchesState`/`narratorBranchesState`），输入框本身不换，正在输入的不受影响。默认值在有人输入前跟着建议走（`useTeamDraft({ suggestedBaseBranch })`，`draftBaseBranch`）：新团队取项目 `defaultBranch`（不合规则时 `main`），否则 `main`；升级取会话检出的当前分支（`upgradeDefaultBase`：游离、不合规则、`team/…` 或 `nf/…` 时改取项目默认分支，再缺省 `main`；列不出时留空）。升级时没人动过的建议不发送（`buildUpgradePayload` 看 `baseBranchTyped`），由服务端按同样规则且带上它才知道的事实（托管 worktree、origin 上有没有）决定；有人输入或选过的照发。本地分支名以 `origin/` 开头的不列（会被读成 origin 的分支）。
- 项目页的「新团队」弹窗（`frontend/components/teams/CreateTeamModal.tsx`，页头按钮和团队卡片末尾的虚线卡都打开它，见[项目页](../project-pages.md)）。
- 新建会话弹窗的「会话 / 以团队开始」切换（`narrator/CreateNarratorModal.tsx`）：
  - 选目录与建会话完全一样；`create-narrator-team.ts:useTeamStartEligibility` 防抖 300ms 后用 `resolve-directory`（`create: false`，见[项目](../projects.md)）查目录，不写库。
  - 选项始终可见；不可用时禁用并写明原因（`teamStartEligibility`），每个原因一行：
    - 远程执行设备 → `remoteDevice`；
    - 未选目录 → `chooseDirectory`；
    - 正在检查、答复对应的目录已改、答复形状不对 → `checking`；
    - 查询 503（PG） → `postgres`；其他查询失败 → `lookupFailed`；
    - `not_directory` → `notDirectory`；
    - `not_git` → `notGit`（读不到的项目也是这个答复，弹窗无从区分，文案保持"不在 git 仓库"）；
    - 项目已归档 → `archived`；
    - 项目 `gitWorkTree` 不为 true → `projectNotGit`；
    - 只读 → `readOnly`。
  - 选中后右侧换成懒加载的 `CreateTeamFromDirectory.tsx`：提交时先在客户端按共享规则校验草稿（不合规就不发任何请求，也就不会为它建项目），再 `resolve-directory`（`create: true`，没有项目的仓库此时才建项目），再按结果复判一次，然后建团队，关闭弹窗并打开协调者的会话页 `/narrators/$teamId?team=open`（`team-session-link.ts:teamSessionLocation`）（调用方给了 `onTeamCreated` 时改为回调，浏览器测试夹具用它）。
  - 客户端校验之后团队路由仍可能失败（如 `TEAM_BASE_BRANCH_UNRESOLVED`）；这时已建的项目留下，与在该目录开一个会话的结果相同。
- 协调者叙述者与团队行在同一事务内创建，基线分支默认取项目 `defaultBranch`，再缺省 `main`（`createTeam`）；自动建的项目 `defaultBranch` 取仓库检出的分支（见[项目](../projects.md)）。
- 没有独立的团队成员表。成员列表由四路拼出：协调者 owner、协调者上的显式授权、协调者最近 500 条消息里的发言者、以及（协调者属于项目且受众为 project/public 时）项目 owner 与授权。
  - 逐个按叙述者 ACL 批量判定，上限 `TEAM_MEMBERS_LIST_LIMIT` = 100，`more` 标记被截断。
  - 授权与撤销走普通叙述者分享服务，不在这里（`teams/team-members.ts`）。
  - 团队状态行只用这份列表的名字与计数写一行（最多 12 个名字，所有者/旁观者加注，不写发言时间；见[协调者](coordinator.md)），发言不会触发新的一行。`lastSpokeAt` 仍由 `readTeamMembers` 算出，团队面板的成员列表用它（状态行不读）。
- 哪个会话属于团队：协调者本身，或 ACL 根是协调者的子代理（`team-membership.ts:teamIdOfNarrator`）。同一判断决定提示词里的团队段：`teamBriefForSession` 对协调者返回团队简报（拼在协调者职责之后，没有简报时为 null），对团队子代理转给 `teamBriefForSubagent`（返回简报，没有简报时为空串，仍拿到固定的团队工作规则），对别的会话返回 null（见[协调者](coordinator.md)）。解散后协调者不再拿到简报。
- `team-session-memo.ts` 缓存这个判断（IM 网关用）：叙述者删除时删掉这一项；升级、解散、数据导入/清空之后整体清空（`forgetTeamSessions()`）。
- 团队自己的 worktree 内写文件和委派不需要人批准（`teamWorktreePathsForNarrator`）。上限 64 个，超出退回询问人；`.git` 控制目录除外。由 `narrator-permission.ts` 使用。

把已有会话升级为团队（`teams/team-conversion.ts:upgradeSessionToTeam`，`POST /api/projects/:projectId/teams` 带 `fromNarratorId`）：
- 请求体有 `fromNarratorId` 就走单独的严格 schema（`upgradeProjectTeamSchema`：`name?`、`baseBranch?`、`brief?`、`settings?`），带 `visibility`/`writeAudience` 或未知字段 → 400。受众不变，只能经分享路由改。
- 谁能升级：项目写权限（路由）+ 会话 owner 或管理员（`canManageNarratorAcl`）。读不到会话 → 404；能读但不是 owner/管理员 → 403。
- 拒绝，依次检查：
  - 项目已归档 → 409 `PROJECT_ARCHIVED`；项目没有 `gitPath` → 400。
  - 会话的主项目（`contextProjectId`，否则项目索引的 primary 链接）不是这个项目 → 409 `TEAM_SESSION_OTHER_PROJECT`；事务内还拒绝工作目录被索引到别的项目（`source: "cwd"` 链接指向别处）的会话，同一个码。
  - 已有 `team` trait 或团队行 → 409 `TEAM_ALREADY`。
  - 不是 primary（子代理）、带 `bot`/`knowledge-steward`/`setup`/`modeltrace`/`ask-in-passing`/`scheduled` trait、有 `scheduledTaskId`、ModelTrace 舱（`modeltraceKey`/`hiddenFromLists`）、OAuth 会话（有快照，或 `resolveOAuthNarratorRuntimePolicy` 非空或读失败）→ 409 `TEAM_SESSION_KIND_UNSUPPORTED`，`details.reason` 写原因。
  - 能力上限不让它派子代理（`isRuntimeToolAllowed(policy, "Agent")` 为假）→ 同一个码，`reason: "cannot-start-subagents"`。
  - 已归档 → 409 `TEAM_SESSION_ARCHIVED`。
  - `working`/`waiting` 或持有执行权 → 409 `NARRATOR_EXECUTION_BUSY`。
  - 工作目录不是本机 Git 检出（`workspaceContextService.get` 读不到、设备不是 local、没有 `git.workspaceKey`）→ 409 `TEAM_WORKSPACE_UNAVAILABLE`；项目的任何检出都行，包括 linked worktree。事务内工作区 revision 变了也回这个码。
  - 工作目录的仓库不是项目的仓库 → 409 `TEAM_WORKSPACE_UNAVAILABLE`，`details.reason: "other-repository"`（`prepareUpgrade`）：项目索引按路径前缀匹配，项目目录下的嵌套仓库或没登记的 submodule 会被当成本项目，工作项却会从别的仓库开分支。比较的是仓库身份（`probeLocalGitWorkspace(gitPath)` 的公共 git 目录经 `gitWorkspaceIdentity`，对上工作区的 `git.repositoryKey`），不是检出根，所以 linked worktree 仍可升级。工作目录被索引到别的项目时先回 `TEAM_SESSION_OTHER_PROJECT`（事务外先查一次 `workingDirectoryElsewhere`）。
  - 没给 `name` 而标题为空或超过 120 → 400 `TEAM_NAME_INVALID`。
  - 项目的两项 git 检查（与 `createTeam` 同一个 `assertTeamProjectUsable`，基线分支取给定的（人选的照收，不查 origin：起点模式为 `remote` 时由开工时的 fetch 取它，取不到就在建工作项时以开工自己的错误失败）、会话工作目录检出的分支（P3a，`checkoutBranchOf`：`symbolic-ref --short HEAD`，有界的 git 探测，须在项目仓库解析为 `refs/heads/<分支>`；游离、解析不了、团队起点模式（给的设置、项目默认或按 hosting，`resolveWorkStart`）为 `remote` 而 origin 没有它（`refs/remotes/origin/<分支>`）、是工作项分支 `team/…`、或工作目录在 narrator worktree 服务建的 worktree 里（`inManagedWorktree`：工作目录的真实路径及其上级按 `(device_id, worktree_path)` 唯一索引查 `narrator_worktree_resources`）就跳过）、项目 `defaultBranch`、再缺省 `main`）→ 409 `TEAM_PROJECT_NOT_GIT` / `TEAM_BASE_BRANCH_UNRESOLVED`。排在会话检查之后（别的项目的会话先得到 `TEAM_SESSION_OTHER_PROJECT`）、工作区检查之前。
- 写入：`narratorTraitsLock` 内一个同步事务，重读会话与项目、重查上面的拒绝；owner/管理员也按重读的行再判一次（`managesInTransaction`，同 `canManageNarratorAcl` 对 primary 的规则），事务外检查之后所有权被转走 → 403，什么都不写（git 检查不在事务里重跑：项目的 `gitPath`，或基线取自项目 `defaultBranch` 时的 `defaultBranch`，与检查时不同 → 409 `TEAM_PROJECT_CHANGED`），然后追加 `team` trait、把 `contextProjectId` 钉成这个项目、改名时写标题、插团队行、记 `team.created` 事件（`detail: { baseBranch, fromSession: true }`）。插行失败则 trait 也不写。
- 提交后：`forgetTeamSessions()`；广播 `custom_traits_changed`（改名时加 `title_updated` 与 `narrator:title_updated`）；重算项目链接；`announceTeamChange` 通知最近标签页持有者（见访问控制）；写一条 `team_upgrade` 说明（`schedule: "none"`，不唤醒，人发下一条消息才开始第一轮协调；这条说明不算对话末尾，发送按钮不会因它变成「继续」，`team_disband` 同理，见[恢复](../../narrator/recovery.md)）；`replace_tools` epoch 上写重建基线的 `tool_loaded` 通知（`tool-loading-service.ts:requestToolDeclarationRebaseline`），下一次请求开新 epoch 声明 `Team`。已经派出的子代理随 ACL 根立即算进团队。
- 测试接缝 `teamConversionTestHooks.beforeTransaction`：事务外检查都做完、拿锁之前调用，测试用它在两次检查之间改行（如转移所有权）；生产不设。
- 说明与重建基线通知都不是谁的回合：重试会保留它们，「继续」与重试目标都跳过它们（见[中断与恢复](../../narrator/recovery.md)）。
- 说明的消息 id 由（会话、种类、团队行 `createdAt`）派生，写过就不再写；正文给出团队名、谁升级的、实际工作目录以及它是否在主检出里（`lib/prompts/team-lead.ts:teamUpgradeNote`）。

解散团队、保留会话（`disbandTeam`，`POST /api/projects/:projectId/teams/:teamId/disband`）：
- 谁能解散：项目写权限 + 会话 owner 或管理员。读不到 → 404；能写不能管 → 403。
- 拒绝：协调者已归档 → 409 `TEAM_ARCHIVED`（先取消归档）；`working`/`waiting` 或持有执行权 → 409 `NARRATOR_EXECUTION_BUSY`；还有未收尾或仍记录 worktree 的工作项 → 409 `TEAM_HAS_LIVE_WORK`。
- 写入：`narratorTraitsLock` 内一个事务，先按重读的协调者行再判 owner/管理员（`managesInTransaction`，否则 403），再 `deleteTeamOfNarratorInTransaction` 删团队行（工作项与事件级联删除），去掉 `team` trait。标题、受众、消息和钉住的 `contextProjectId` 都不动。
- 提交后：`forgetTeamSessions()`、`forgetTeamStatus`、`cancelCheckin`；广播 `custom_traits_changed` 与 `announceTeamChange`；写一条 `team_disband` 说明（同样的确定 id 规则）；`removeTabFromAllUsers("team", id)` 移除所有人侧栏里的团队标签（会话自己的标签保留，失败只记日志）。`Team` 工具由运行时的卸载对账从下一次请求里去掉，不需要重建基线。

生命周期：
- 归档协调者即归档团队，`project_teams.status` 镜像协调者状态（`startTeamStatusSync`）；已归档团队不能改（409 `TEAM_ARCHIVED`）。
- 团队归档时同事务释放它持有的独占路径锁（`syncTeamStatus` → `releasePathLocksOfTeamTx`，原因 `team_archived`）；解散删除团队行时锁行随外键级联删除（见[重叠与独占路径](overlap.md)）。
- 删除协调者前检查（`teams/team-records.ts:assertTeamRemovable`）：
  - 还有「未收尾，或已收尾但仍记录着 worktree」的工作项就拒绝；
  - 否则在同一事务内连带删除团队行（`deleteTeamOfNarratorInTransaction`）。
- 团队行 RESTRICT 叙述者与项目删除，删团队级联删工作项与事件（`team-tables-contract.test.ts`）。
- 侧栏的团队标签（`team:<id>`）跟着生命周期走：归档时 `startTeamStatusSync` 从所有持有者的侧栏移除（取消归档不放回），删除协调者或解散团队时一并移除，失去协调者读权限的持有者也会被移除（见[最近标签页](../recent-tabs.md)）。
- 数据导入/导出：四张团队表（含工作项依赖）不导出，导入后会话的 `team` trait 以本机有没有团队行为准（`data-portability.ts:reconcileImportedTeamTraits`）。
- IM 网关永远不能驱动团队会话，也不能做团队树里的批准决定。

## 从哪读起
- `server/services/teams/team-service.ts`：团队创建、读取、访问判定（本节点的入口，锚在总览）。
- `team-members.ts`：成员拼装；`team-membership.ts`：会话归属；`team-records.ts`：删除前检查；`coordinator-drive-access.ts`：驱动协调者的项目写门。
- `server/lib/validators/project-teams.ts`：团队路由的 Zod 校验（`mergeNeedsPerson` 仍收、没人读；`coordinatorLimits` 收下即丢；旧设置照样通过）。
- `server/db/schema.ts`：`project_teams`、`team_work_items`、`team_work_item_dependencies`、`team_work_events` 四张表。

## 改它时
- 动团队的表：`server/db/schema.ts` 与 `postgres-schema.ts` 同步，再按流程生成 SQLite 与 PG 迁移；`team-tables-contract.test.ts` 在两边对同一组约束，漏一边会失败。
- 它们不在数据导出清单里：保持 `reconcileImportedTeamTraits` 与清空会话时先删团队表的顺序（团队行 RESTRICT 叙述者删除）。
- 不要加团队成员表；成员判定变化要同步 `team-members.ts` 的拼装来源与 `team-status-members.test.ts`。
- 改团队路由入参：`validators/project-teams.ts` 与前端 `lib/api/teams.ts` 一起改；两个创建入口共用 `TeamCreateFields.tsx`，新字段加在那里。人填的字段规则改在 `shared/project-team-draft.ts`，不要在前端另写一份正则（`team-draft.test.ts` 用路由校验器对照）。
- `createTeam` 的 git 检查必须在 `narratorService.create` 之前；新增从零创建团队的入口也只能经 `createTeam`。「升级为团队」（`team-conversion.ts:upgradeSessionToTeam`）是另一条路径，不经过 `createTeam`，但调同一个 `assertTeamProjectUsable`；新增别的建团队路径同样要调它，并在事务里复核检查所依据的项目字段。`project-teams-upgrade.test.ts` 覆盖两个拒绝码（不写 trait、团队行、事件和说明）与 `TEAM_PROJECT_CHANGED`，以及 submodule 会话被拒、linked worktree 通过、检查后所有权转移时升级/解散都 403；重试跨过升级/解散保留说明与通知、重试后的模型输入里原提示只出现一次（`buildRuntimeHistory`）、「继续」看过说明。
- 新建会话弹窗的团队部分：`CreateNarratorModal` 的测试大量 `mock.module` 了 `@mantine/core`、`@tanstack/react-query`、`@tanstack/react-router`，弹窗静态导入链里只能用这些 mock 已提供的导出；所以 `create-narrator-team.ts` 不导入路由与 `useTeams`，用到路由的 `CreateTeamFromDirectory.tsx` 懒加载。测试：`create-narrator-team.test.ts`（各原因）、`create-team-start.browser.test.ts`（Chromium，真实路由）。
- 改升级/解散：`team` trait 与团队行必须在同一事务、同一 `narratorTraitsLock` 下一起变；提交后清 `team-session-memo` 的缓存；`project-teams-upgrade.test.ts` 覆盖每个拒绝码、事务原子性、并发 trait 写入、说明只写一次与「升级→解散→再升级」。
- IM 网关不得驱动团队会话（见 [IM 网关](../gateway.md)）。
- 新增能让协调者以人的名义开始一轮的入口（HTTP、WebSocket、团队动作）：除叙述者写权限外调 `canDriveTeamCoordinator` / `assertCanDriveTeamCoordinator`；`narrators-team-coordinator-write.test.ts` 覆盖只读项目成员被拒、写者/owner/管理员通过、普通会话与工作者不受影响、草稿与已读与中断、归档与取消归档、停止自动评审放行（批准、延后、让 AI 回答或评审仍拒绝）、只能撤回自己的排队消息（HTTP 与 WebSocket，别人的与清空队列仍拒绝，变形路径与坏转义仍 403）、GenUI 表单与 kit 批准、经通讯 peer 的 Send、ui-summary 与 WebSocket 同一规则。新入口若不经 `narratorRoutes` 的通用门（挂在它之前的路由、非 `/api/narrators/:id` 的路径、Agent 间消息），要自己调。只让协调者少做事的新入口可加进放行名单，判不了是否本人的保持拦截。

## 相关
- [工作项](work-items.md)：删除前检查依据的「未收尾」定义。
- [团队面板与审批](page.md)：成员列表的前端展示。
