---
id: collaboration.teams.page
title: 团队面板与审批
summary: 协调者会话页上的团队（dock 面板、手机抽屉、徽标弹层、团队模式）、所有入口与旧团队页 URL 的重定向、就地审批与退回、谁批的记录、暂停全部。
anchors:
  - server/services/teams/team-board.ts
  - server/services/teams/team-decisions.ts
  - server/services/teams/team-work-view.ts
  - server/routes/__tests__/project-teams-work.test.ts
  - server/routes/__tests__/project-teams-conversation-events.test.ts
  - frontend/components/teams/
  - frontend/lib/recent-tabs-owner.ts
  - frontend/hooks/useTeams.ts
  - frontend/lib/api/teams.ts
  - frontend/routes/projects/$projectId_.teams.$teamId.tsx
  - frontend/lib/team-session-link.ts
  - frontend/routes/narrators/$narratorId.tsx
  - frontend/components/narrator/header/NarratorTeamBadge.tsx
  - frontend/components/narrator/panels/tool-placement.ts
keywords:
  - TeamSessionProvider
  - TeamSessionRuntime
  - TeamSessionPanels
  - teamSessionTarget
  - team-attention
  - team-work
  - team-activity
  - team-item
  - ndock-team-
  - resolveTeamPanelPlacement
  - removeTeamPanels
  - openTeamPanels
  - readyItemCount
  - team=open
  - teamSessionLocation
  - teamSessionHref
  - teamArrival
  - teamUpgradeLocation
  - 团队页
  - 旧团队链接
  - team-session-unavailable
  - TeamBadgePopoverContent
  - TeamWorkItemView
  - 团队面板
  - TeamAttention
  - TeamWorkList
  - TeamWorkDrawer
  - TeamActivity
  - TeamStart
  - useTeamConversationModeValue
  - TEAM_CONVERSATION_EVENT_KINDS
  - 分隔线
  - reviewHeadColumns
  - 评审意见
  - TEAM_REVIEW_SUMMARIES_TOTAL_CHARS
  - TeamSettingsModal
  - TeamDisbandDialog
  - team-page-model
  - 等你处理
  - 需要你
  - 等成员处理
  - 工作项抽屉
  - 退回
  - work.returned
  - work-stats
  - pauseOrder
  - 全部暂停
  - UpgradeToTeamModal
  - teamOnlooker
  - narrator_access_changed
  - project_access_changed
  - /teams/:teamId/board
  - /teams/:teamId/approvals
  - /teams/:teamId/work/:itemId
  - permission_decided_by
  - answerForm
  - queuedLine
  - DependencySections
  - 被依赖
  - TeamMerge
  - MergeButton
  - MergeOutcome
  - MergeRequestButton
  - mergeRequestMessage
  - useMessageCoordinator
  - 请协调者合并
status: draft
verified_at: db39c51fd4170e3d89f6115c36ec0ef6d6f45b49
---
# 团队面板与审批

一个团队就是它的协调者会话：团队独有的界面——「等你处理」（人要做的决定，就地操作）、按「对人有意义的顺序」排的工作列表、动态、工作项详情、团队模式的对话——都是协调者会话页 `/narrators/$narratorId` 上的 dock 面板（桌面）和抽屉（手机），由头部的团队徽标弹层打开，用户可以随意排布。没有单独的团队页了：旧的 `/projects/$projectId/teams/$teamId` 只做重定向。

## 关键规则
读模型与路由（`teams/team-board.ts`、`teams/team-work-view.ts`、`server/routes/project-teams.ts`）：
- 路由挂在 `/api/projects/:projectId/teams...`：列表/创建/详情/修改/归档/取消归档、`summary`、`board`（每列每页 50）、`events`、`approvals`、`members`、`running`，以及重设计（R）加的 `work-stats`、`work/:itemId`、`work/:itemId/diff`、`work/:itemId/return`，以及合并（M）的 `work/:itemId/merge` 与 `work/:itemId/merge/fast-forward`（见[合并工作项与基线配置](merge.md)），和 PR（G）的 `work/:itemId/pr/merge` 与 `work/:itemId/pr/refresh`（见 [GitHub PR 流程](pull-requests.md)）。
- 每条读都是带 LIMIT 的主键/索引读。看板项多一个 `activity`：工作者在 working/waiting 时它最近一次工具调用（`(narrator_id, created_at)` 索引一行，输入取 4KB 前缀，预览 ≤120 字）。摘要多 `readyItemCount`（只给成员，旁观者 null；`teamReadyItemCount`，与侧栏团队标签同一函数；会话页徽标的计数）、`coordinatorMessageCount`（判起步状态）、`coordinatorStopReason`（判「已暂停」）、运行中会话（最多 20 个）各自的 `activity`（每个一次索引探测，行的「在做什么」随摘要刷新而不必重读看板）、`heldWorktreeCount`（已结束但仍记录 worktree 的项，数到 51 为止）和 `mergeActivity {busy, revision}`（`team-merge.ts:teamMergeActivity`：不写事件却改变卡片的合并动静——本团队在跑的合并任务及其阶段（扫任务表，表里只有在跑的）、按 id 前 100 个 ready 项缓存的 PR 读取（`(team_id, state, id)` 一次覆盖索引范围读加每项一次 map 查找，`team-pr-state.ts:prStatusRevision`）、项目缓存的 hosting（`team-hosting.ts:hostingRevision`，主键读一次，不触发读取）；`revision` 是它们的哈希，缓存项各自存的是「卡片显示的内容」的哈希（PR：编号/状态/错误/是否在读；hosting：读出的值），所以同样的结果再读一次不变；`busy` 是在跑的任务加在读的 PR 数（只算有人要的读：后台一轮不标在读，见 [GitHub PR 流程](pull-requests.md)）。不跑 gh、git，不读大字段）。
- 待批列表每项多 `parentId`（子代理的上级，用来把助手的调用挂到工作者的工作项上）、计划的 `preview` 是计划首行标题（`planTitle`），提问在输入前缀能完整解析、只有一个问题且选项 1–6 个时带 `answerForm`（答案键 = 规范化后的 header，同时是标题；`description` 是完整提问；选项是完整标题，即发给模型的答案值，从不截断，页面只截显示；`optionDescriptions` 是每个选项的说明；同 `shared/ask-user-question-shape.ts`，与会话里的 `AskUserQuestionBanner` 一致），供就地回答。`questions` 预览也按规范化形状取（`description`，没有就标题；旧形状的 `question` 正文同样读得到）。审批接口不再算「最近的决定」（`recent`）：谁批的在动态里。
- `board?column=review&state=ready`：只读 review 列里的 ready 项（同一 `(team_id, state, id)` 索引、同样 LIMIT 与游标、同样的读者权限；`state` 只接受 `ready`、只能配 `review`，否则 400，`teamBoardQuerySchema`）。review 列按创建时间从旧到新，评审中的项也在里面，一页 50 条可能读不到较新的 ready 项；「等你处理」（会话页面板）对成员另读这一段（`useTeamReadyItems`，键在 board 前缀下，随看板一起失效），与看板行合并（`team-page-model.ts:withReadyItems`），否则徽标按 `readyItemCount` 算进去的项在面板里会缺。
- D：看板卡片（`readTeamBoardColumn`、`readBoardItem`、`readReadyItems`）多 `dependsOn: { id, title, state }[]`，整页一次 `IN` 读（`team-board.ts:withDependencies`），没有依赖时是空数组。
- M：`readTeamBoardColumn` 与 `readReadyItems` 的 ready 卡片多 `merge`（模式、任务阶段、最新结果、能否合并与禁用原因；GitHub 模式另带 `pr`：PR 号、链接、状态、CI、评审、能否「合并 PR」与原因；`team-board.ts:withMerge`，不跑 git 也不跑 gh，见[合并](merge.md)）。
- `work-stats?ids=`（读者可读，最多 50 个，逗号分隔）：每项 `+/-`、文件数、二进制数、`truncated`。活的项在其 worktree 里按 HEAD 与基线的合并基 `diff --numstat` 读；已结束或 worktree 没了的项用最近一次 `work.ready` 事件记下的 `head` 与 `mergeBase`，在项目仓库（协调者 cwd）里读；都没有就是 null。结果按项缓存 20 秒、项的 `updated_at` 一变就重读，最多 200 条，每条只留总数和前 300 个文件，同一请求并发 4 个。前端按 50 个一组分批请求，每一行都有大小；没有改动（+0 −0 且 0 个文件）时不显示。
- `events` 可带 `kinds`（逗号列表，只接受 `TEAM_CONVERSATION_EVENT_KINDS` 这五种，否则 400）与 `since`（ISO 时间，含边界的下限），供对话的分隔线用：仍是 LIMIT 与游标分页、读者可读、陌生人 404；此时每条的 `detail` 只留 `TEAM_CONVERSATION_DETAIL_KEYS`（verdict、round、pr、detectedBy、reopened），不读退回理由，长评审用 `reviewHeadColumns` 的头 96 字保住结论。几种事件逐种读：每种一次 `(team_id, kind, created_at, id)` 索引（`idx_team_work_events_team_kind_created`）上的有序查找，各取 `limit + 1` 行再按时间合并（`IN` 列表会让 SQLite 选时间索引再逐行过滤，稀有种类会扫遍历史）。`since` 在校验时规整成 `toISOString()` 的 UTC 形式（库里按文本比较），不存在的日期 400。不带这两个参数时读法不变。前端（`team-conversation.ts`）在列表报告的最旧已加载消息有更早历史时以它为 `since`，否则不设；最多自动读 4 页；查询键在 `teamKeys.activity` 之下，摘要的 `lastEventId` 一变就随动态一起重取（`project-teams-conversation-events.test.ts`）。
- 项目级的 `GET/PUT/DELETE /api/projects/:projectId/team-github`（确认的 GitHub 仓库，见 [GitHub PR 流程](pull-requests.md)）也在 `project-teams.ts`。
- `work/:itemId`（读者可读）：卡片、基线、领先几个提交（`rev-list --count`）、大小、改动文件（最多 300，`filesMore`）、能否读 diff、评审轮次（`work.review` 与 `work.returned` 事件）、这一项最近 100 条事件（详情 ≤2304 字才带）、`canReturn`（成员且有项目写权限、团队活跃、状态 in_review/ready）、依赖它的项 `dependents`（最多 50，`dependentsMore`），ready 项另带 `merge`（`team-merge.ts:mergeViewOf`）。不带 diff 正文。
- 评审意见（`work.review` 详情里的 `summary`，见[工作项](work-items.md)）：每轮的 `summary` 随轮次返回，读者能读抽屉就能读到，陌生人与抽屉一样 404。详情超过 2304 字的 review 行，分页查询只带头 96 字（`team-board.ts:reviewHeadColumns`：`case`/`substr`，不用 JSON 函数；`reviewHeadDetail` 从 `{"round":N,"verdict":…,"findings":N` 取轮次、结论、问题数），意见原文再按主键逐行读（`readReviewDetailText`，每行最多 8192 字即详情字节上限），从最新往前，攒够 6000 字意见或读满 `TEAM_REVIEW_DETAILS_READ_CHARS`=36000 字详情就停（`team-work-view.ts:itemEvents`）；没读的更早长评审只留轮次、结论、问题数，标 `summaryClipped`。`eventDetail` 解析后留下轮次、结论、问题数与 `summary`。一次抽屉读最多发 `TEAM_REVIEW_SUMMARIES_TOTAL_CHARS`=6000 字意见：从最新一轮往前，装不下的那轮截断，更早的不带，都标 `summaryClipped`（`team-work-view.ts:capReviewSummaries`）；时间线里的 review 事件去掉 `summary`，不重复发。动态（`events`）不读长详情：超过 2304 字的 review 事件照旧 `detailOmitted`。
- `work/:itemId/diff?path=`：路径按字面、从仓库根算（`:(top,literal)`，`*.txt` 就是那个文件，不是通配；已结束的项在协调者工作目录里读，它可能是子目录），只读合并基 → head 的改动，没改过的路径 diff 为空即 404；`diff -U3` 经 `stdoutStream` 读到 64KB+1 字节即停，`truncated` 标出。
- git 只经 `teams/team-git.ts`（`mergeBase`、`numstat`、`fileDiff`；代理报告合并时还有 `firstParentLanding`、`takesInSince`，见[工作项](work-items.md)）：全部只读提交，60s 超时、输出有上限。

退回（`work/:itemId/return`，`teams/work-items.ts:returnWorkItem`，`team-work-view.ts:returnWorkItemAsPerson`）：
- 成员才能退回（旁观者 403、陌生人 404）；退回会唤醒协调者转达理由，所以还要项目写权限（只读项目成员 403 `TEAM_COORDINATOR_PROJECT_WRITE_REQUIRED`，见[团队与成员](records.md)），理由必填（trim 后 1–2000 字，严格 schema），只有 in_review / ready 能退回（否则 409 `TEAM_WORK_ITEM_NOT_RETURNABLE`），已归档 409 `TEAM_ARCHIVED`。
- 记为这个人的一轮 blocker 评审：状态回 in_progress、`reviewRounds+1`、`lastReview = blocker`（P2 起再 ready 不需要评审，由协调者按风险决定），写 `work.returned` 事件（`detail.reason/round/from/to/worker`；理由多引号或换行时序列化后可能超过 2304 字的详情预览，所以动态和抽屉对 `work.returned` 另读一份有上限的完整详情（`substr`，理由上限×6+1024 字，不用 JSON 函数以保持方言可移植）再解析出理由与轮次，`team-board.ts:returnedReasonColumns`/`eventDetail`，理由永远可读）；不碰独占路径锁（旧的 `work.exclusive_released` 事件只照旧显示）。
- 服务端不给工作者发消息、不碰分支：事务后给协调者写一条 `team_return` 注入（`lib/prompts/team-lead.ts:returnedNote`，按退回人的语言，`wakeIfIdle`），由协调者把理由转给工作者，与转达评审 blocker 是同一条路。投递失败只记日志，退回照样成立（`delivered: false`，前端提示去对话里告诉协调者）。测试接缝 `setReturnDeliveryForTests`。
- 合并（P1a）：卡片与抽屉底栏只有一个「合并」（`TeamMergeRequest.tsx:MergeRequestButton`）。点击直接把一句本地化的请求（`team-page-model.ts:mergeRequestMessage` 给键与值：`teams.page.askMerge.message`「请把「{{title}}」（{{itemId}}，分支 {{branch}}）合并到 {{base}}。」，没有分支时 `messageNoBranch`；标题压成一行、最多 200 字）作为当前用户的消息发给协调者（`useTeams.ts:useMessageCoordinator` → `api.sendNarratorMessage`，普通消息路由，发送者标记是这个人，协调者忙时排队；不经输入框、不加新路由）；成功轻提示「合并请求已发给协调者」，失败红色提示带原因。协调者合并并用 `work.merged` 记下（见[合并工作项与基线配置](merge.md)）。只读的人看不到：卡片只给成员，抽屉底栏要 `canReturn`（成员且有项目写权限、团队活跃、in_review/ready）；按钮本身还要项目写权限（`useProjects.ts:useProject` 的 `canWrite`，与旧合并路由 `requireProjectWriteForMerge`、服务端 `canReturn` 同一条规则 `canWriteProject`），项目还没读到、读失败或没传 `projectId` 都不显示——抽屉里这一检查与底栏条件重合，卡片上它是唯一的前端门。持有协调者写授权但项目只读的成员既看不到「合并」也退回不了（抽屉底栏不显示，退回路由 403；卡片上的「退回」不按项目写权限隐藏，点开的抽屉没有底栏）。按钮发出的消息走普通消息路由，经驱动协调者的项目写门（`coordinator-drive-access.ts`，见[团队与成员](records.md)）：项目写者照常发送，只读项目成员在对话里直接请协调者合并也是 403 `TEAM_COORDINATOR_PROJECT_WRITE_REQUIRED`，所以能以人的名义到达协调者的请求都来自有项目写权限的人，提示词无须另加「只按有写权限的成员的请求合并」。服务端的合并、PR、快进按钮与结果（`TeamMerge.tsx`）不再渲染，抽屉打开也不再调 `pr/refresh`；旧的合并结果（冲突）仍可让退回理由预填。

谁批的（`teams/team-decisions.ts`）：
- 任何成员都可对团队树里的待决调用批准/拒绝/回答，经普通 HTTP 路由与 WebSocket 帧；决定前再按调用所属会话检查写权限（子代理取协调者的访问）。协调者自己的待决调用另要项目写权限（决定会让它继续这一轮）：只读项目成员 HTTP 403 `TEAM_COORDINATOR_PROJECT_WRITE_REQUIRED`、WebSocket 帧被丢弃；工作者的调用照旧。
- 工具调用行只记「人批的」（`permission_decided_by = 'user'`），具体是谁另记为团队事件，`actor_id` 为该用户。
- best-effort：决定之后、事务之外写，写失败只记日志，决定仍生效。
- 不在团队里的调用不处理；PG 上不记录。IM 网关永远不能做这种决定。

前端通讯与访问：
- RecentTabs 的统一访问作用域（`lib/recent-tabs-owner.ts`）在当前认证连接收到 `narrator_access_changed`、`project_access_changed` 后失效旧页并重取授权元数据，同时刷新 `teamOnlooker`。该标记让只读旁观者不收「等待」提醒；不再另设团队专用失效监听器（见[通知与注意力](../notifications.md)、[最近标签页](../recent-tabs.md)）。
- 协调者自己的通讯面板（dock 面板和手机抽屉，`dock/panels.tsx:CommunicationDockPanel`、`MobileToolPanelHost.tsx`）在团队就是这个会话时用 team scope，徽标弹层的「通讯拓扑」打开的就是它；成员与旁观者都可查看，复用普通会话的图组件；dock 里点会话在 dock 里打开（`openSubagentPanel`），手机上关抽屉再跳会话页（`communication-hosts.test.tsx`）。团队身份仍按协调者/ACL root，通讯拆组不改变工作项、worktree、审批、全部暂停或自动报告；一支团队可同时包含多个互不自由互发的通讯框。
- 拓扑不复用团队摘要的轮询：团队记录/工作项/worker 绑定在外层事务提交后发 ids-only dirty，图经单 narrator socket 的 snapshot/delta 更新。图框显示真实团队名，节点只显示图标和会话名；拓扑注释仅携带团队 ID/名称与详情所需工作项标题，不再推导角色标签。外部团队详情仍单独鉴权，只读旁观者不能拖动改关系。跨团队精确 peer 不授予成员、控制或 worktree 权限。

入口与旧链接（`frontend/lib/team-session-link.ts`）：
- 团队的去处只有一个：`teamSessionLocation(teamId, projectId)` = `/narrators/$teamId?team=open&project=<projectId>`（`teamSessionHref` 是同一地址的字符串，`teamSessionPath` 是不带查询的路径）。`team=open` 让会话页铺开团队列（见下「协调者会话页上的团队」），`project` 只给读不到协调者时的兜底用。
- 走它的入口：项目页团队卡片和「新建团队」之后（`routes/projects/$projectId.tsx:openTeam`）、项目页「等你处理」的团队来源（`ProjectAttention.tsx`）、新建会话弹窗的「以团队开始」（`CreateTeamFromDirectory.tsx`）、会话溢出菜单的「升级为团队」之后（`NarratorPanel.tsx`，留在同一会话；`useUpgradeToTeam` 等会话重读出 `team` trait 才算成功，`?team=open` 因此能找到团队，`team-upgrade.test.tsx`；`teamUpgradeLocation`：在该会话自己的页面上用 `replace`，历史里只有一条这个会话，Back 离开它，且把团队参数并入当前 search、保留 hash，去掉参数后仍是原来的地址（搜索命中的 `find=`、`#msg-…` 不丢）；从工作区等其他宿主升级时 `push` 普通团队链接，Back 回到宿主）、协调者页以外的团队徽标链接、侧栏团队标签的点击、Enter 与「在窗口中打开」（`recent-tabs-utils.ts:recentTabHref`、`window/panel-window.ts:recentTabWindowHref`，窗口里是完整应用的会话页，聊天窗口没有团队面板）。`team-session-link.test.ts` 扫描前端源码，拦住任何再写旧团队页路由或手拼 `/projects/${…}/teams/${…}` 页面路径的地方（`lib/api` 的接口路径除外）。
- 旧 URL：`routes/projects/$projectId_.teams.$teamId.tsx` 只有 `beforeLoad`，`throw redirect({...teamSessionLocation(teamId, projectId), replace: true})`；不发请求、不渲染，`replace` 让 Back 不会回到它再被重定向。权限、归档、存在与否都由会话页自己判断：团队访问本来就只看协调者的 ACL，重定向不放宽也不收紧。
- 兜底：会话页读协调者出错时，带 `?team=open` 就显示 `data-testid="team-session-unavailable"`：403/404（以及读不到数据）说「这个团队不存在，或你没有权限查看」，其他错误说「团队加载失败」，下面一个按钮回 `/projects/<project>`（没有 `project` 时去 `/projects`）；文案在 `narrators` 命名空间的 `teamRoute.*`（`routes/narrators/$narratorId.tsx`）。没有 `?team=open` 时仍是原来的 `legacyRoute.*` 提示。
- 带 `?team=open` 进来算访问团队、不算访问会话：会话页对这个会话（按 `narratorId` 记一次）不登记会话标签，和旧团队页一样；否则点一次团队标签就会多出一个协调者会话标签，并让只固定了团队的人成为协调者提醒的接收人。去掉参数时（`dropTeamOpenRequest`）同一个 replace 在该历史项的 state 上记 `teamArrival: <协调者 id>`（`teamArrivalState`，类型在 `lib/history-entry.ts:AppHistoryState`），`isTeamArrival` 看 `?team=open` 或这个标记，所以刷新这一项、或 Back 回到它，仍算访问团队；另起的导航到该会话（新历史项，state 为空）不带标记，照常登记。团队访问只在读到的会话仍有 `team` trait 时才不登记：从团队链接进来后团队被解散（trait 实时消失，或解散后刷新），访问的就是留下来的会话，照常登记会话标签；会话读到之前什么都不登记，所以不会在不知道 trait 时抢先登记。
- 服务端不生成团队页链接；协调者的提示词、Team 工具说明、合并/退回/PR 注入和 PR 正文的落款都说「团队面板」（`lib/prompts/team-lead.ts`、`agent/tools/team.ts`、`teams/team-merge-pr.ts`）。

前端组件（`frontend/components/teams/`，会话页面板与项目页共用）：
- `TeamAttention.tsx`「等你处理」：只给成员，没有就不显示，琥珀色是唯一的高饱和色。条目（`attentionEntries`）先是待决调用（按提出顺序），再是 ready 项（按更新时间）。工具调用：谁、命令或路径、拒绝/批准；提问：标题、完整提问、各选项的说明（灰字，截成两行）、选项按钮和「自己写…」（`answerForm`）；提问超过 600 字或某个选项说明超过 300 字时不在卡片上一键回答（`fitsInPlace`），和多问题、多选一样点「回答」开对话框，经 human-attention 详情读取完整表单（`AskUserQuestionBanner`）；计划：标题、「看计划」（同样经详情读计划正文）与「批准」；规则请求：去会话里处理；卡片上的会话/工作项名点开提问的会话，有 `decisionReason` 时显示成一行灰字；列表有 `more` 或 `unscanned` 时底部说明还有没列出的并可打开协调者会话；可合并：+/-、文件数、评审结论（通过绿色；最新一轮是阻塞时红色「需修改」；未评审时灰色「未评审」，都只是信息）、分支 → 基线、查看改动/退回/合并（`MergeRequestButton`，发给卡片所属团队的协调者——项目页上按卡片来源的团队）。团队已归档时（`coordinatorStatus === "archived"`，`attentionEntries` 的 `archived`）不出可合并卡片：发消息会让协调者会话自动取消归档、团队重新活跃。工作列表里 ready 行的文案按最新评审：通过「可以合并 · 评审通过（第 N 轮）」、阻塞「可以合并 · 第 N 轮评审要求修改」、没评审「可以合并 · 未评审」（`rowLine`，P2 起 ready 不再意味着评审通过）。多于 3 条折成「还有 N 条」；悬停卡片高亮工作面板里对应的工作项；`phone` 时卡片横向滑动并显示「1 / N」（项目页的手机布局；会话页的抽屉用竖排卡片）。
- `TeamWorkList.tsx`「工作」（`workGroups`）：需要你（等人决定或可合并；旁观者看不到调用，用工作者的 waiting 状态代替，标题叫「等成员处理」）、进行中（先 in_progress 后排队）、评审 · 就绪，已完成和已取消折叠成数量，展开才读那一列；每行状态点、标题、标记（`itemMarks`：已结束但仍保留 worktree）、一行在做什么（`rowLine`，活动取摘要里的 `liveActivity`，工具名经 `teams.page.row.tools.*` 译成动词；旁观者看到等待中的工作者时，按其最近一次工具调用写「等批准 X / 等回答」，不知道时写「等人处理」）、+/-。没有工作项时是虚线说明；全部结束时（`teamPageMode.wrapUp`）顶部建议归档或解散，已完成默认展开；还有已结束项保留 worktree 时不提供解散（服务端会以 `TEAM_HAS_LIVE_WORK` 拒绝），改为说明让协调者清理（每次清理都要人批准）或先归档。
- 依赖（D）：排队的行按 `team-page-model.ts:queuedLine` 写——等一两项时点名「排队 · 等「A」合并」/「排队 · 等「A」「B」合并」，更多时「排队 · 等 N 项合并」（只算还在等的依赖，`pendingDependencies`：已合并与已取消的不算；依赖只是提醒，不挡开始）。抽屉在字段下面有「依赖」（每项状态徽标，标题点开那一项，已取消的划掉；这一项没结束且还有在等的依赖时一行 `team-dependency-note`：排队的项「等这些工作项合并。只是提醒：这一项可以提前开始……」，已开始的项「这些工作项合并时，协调者会收到提醒……可以同步这一项的基线」）与「被依赖」（`TeamWorkDrawer.tsx:DependencySections`，`onOpenItem` 打开那一项的面板或抽屉）。人不能在这里改依赖。动态里 `work.dependencies_changed`（「依赖 N 项」/「不再依赖其他工作项」：事件只记 id，不知道当时哪些已合并，所以不说「等 N 项合并」）与 `work.unblocked`（标签「不再等待依赖」，详情「依赖都已合并或取消」）有自己的文案。
- `TeamActivity.tsx`「动态」：安静的按时间列表（时间、谁、什么、哪一项、说明），标题与说明用 `eventLabelKey`/`eventNote`，未知种类显示 `teams.event.other`，种类名只在 tooltip 里；`work.returned` 的说明是理由原文。
- `TeamWorkDrawer.tsx`：标题与结论徽标、分支 → 基线与领先提交数、工作者会话链接、改动文件（展开某个文件才读它的 diff）、评审记录（人退回的那轮带理由；评审者的轮次带意见原文 `ReviewFindings`：灰字、保留换行、截成 3 行，实际溢出时才给「展开 / 收起」，先按 `findingsNeedToggle` 估、渲染后按 `scrollHeight` 改正；被总量截断时加一行说明）、这一项的时间线；底栏（`canReturn` 时）退回 / 合并（`MergeRequestButton`，说明是 `teams.page.drawer.barNote`），退回就地展开成必填理由（服务端以前的合并结果是冲突时预填冲突文件，`conflictReasonFiles`），拒绝码 `TEAM_WORK_ITEM_NOT_RETURNABLE` / `TEAM_WORK_ITEM_CHANGED` / `TEAM_ARCHIVED` 有自己的中英文（`returnErrorKey`）。时间线与评审记录里协调者签作「协调者」（`isCoordinator`），不用团队名。
- `TeamStart.tsx` 起步状态（没有工作项且协调者还没有消息、未归档；只给成员，只读成员看到一行 `TeamReadOnlyStart`）：工作面板的空状态，一句话、一行说明、3 个示例，点击经 `lib/composer-append-queue.ts` 填入协调者的输入框。
- 固定到侧栏：徽标弹层有 `PinToSidebarButton`（`team-page-model.ts:teamPinTitle`：团队未载入、非 active 或协调者已归档就不给）；侧栏团队标签显示协调者状态和成员的待批数加可合并数（`team-board.ts:teamPendingApprovalCount`、`teamReadyItemCount`），见[最近标签页](../recent-tabs.md)。
- 项目页（R2，见[项目页](../project-pages.md)）复用这里的读模型和组件：待决调用的扫描是 `team-board.ts:scanPendingCalls`（团队树用 `visiblePendingCalls`，项目用根会话链接范围加每页一次的 `acceptPage`），预览用 `pendingApprovalsOf`，团队卡片的数字用 `readTeamCards`（经读 worker，已结束项每种数到 1000）（经读 worker；已结束项每种数到 1000）；「等你处理」用同一个 `TeamAttention`，条目可带 `source`（团队名或会话与所有者），`onOpenTeam`、`onDecided(entry)`、`flush`、`inPage`、`beyondKeys` 只给项目页用。工具调用卡片和行的文案按工具（`team-page-model.ts:toolVerb`：Edit/Write/MultiEdit/NotebookEdit 编辑文件、Bash 运行命令、Read 读取文件、WebFetch 访问网页，其余「使用 X」），键在 `teams.page.attention.toolVerbs.*`、`workerAsksAction` 与 `teams.page.row.waitingTools.*`。
- 「升级为团队」的入口是会话溢出菜单（见[会话外框](../../frontend/narrator-ui/session-chrome.md)），对话框 `UpgradeToTeamModal.tsx` 用与新建团队相同的 `TeamCreateFields`/`useTeamDraft`；菜单项只给 `team-upgrade-eligibility.ts:canOfferTeamUpgrade` 为真的会话。
- `team-page-model.ts` 是纯规则：等你处理与「还有 N 条」、分组、状态句、起步/收尾、行文案、退回理由、diff 行分类、轮询退避（`summaryPollDelay`：`mergeActivity.busy` 时保持 4s，否则 `nextPollDelay`）、看板签名（`boardSignature`：`workItemsSignature` 即 `lastEventId` 与各列计数，加 `mergeActivity.revision`）、套接字推送合并（400ms 去抖、最长 2s）、暂停顺序。
- `hooks/useTeams.ts`：摘要在叙述者 socket 的相关帧上合并重取，同时带退避轮询（变化后 4s，翻倍到 60s，标签页隐藏时暂停；有合并任务或 PR 读取在跑时一直 4s，两者都有上限：任务 10 分钟期限、读取有 gh 超时，读不到状态时 `busy` 归零照常退避）；看板与「等你处理」（`boardSignature` 变了才重取：`lastEventId`、各列计数或 `mergeActivity.revision`；看板查询本身不轮询。`work-stats` 与 diff（服务端跑 git）只随工作项变化（`workItemsSignature`：`lastEventId` 与各列计数）一起失效，只有 `mergeActivity` 变时只再读抽屉（`teamKeys.workItems`，它的合并状态））、动态、审批各自按变化重取。合并任务成功结束、PR 读到状态（非转变）、hosting 读完都不写事件，只有 `mergeActivity` 让卡片跟上——否则「发起 PR」后 `work.pr_opened` 触发的那次看板读取看到的是任务还在跑（opening、PR 状态刚被 forget），卡片会一直转圈加「检查中…」直到刷新页面（原 `team-pull-request.browser.test.ts` 钉这个，P1a 起按钮没了，换成 `team-merge-request.browser.test.ts`）。`useDecideApproval` 批准时可带 `answers`；`useApprovalDetail` 读 `permission:<id>` 的 human-attention 详情。`lib/api/teams.ts` 是客户端。

协调者会话页上的团队（`frontend/components/teams/TeamSessionProvider.tsx` 等）：
- 门控 `team-session-context.ts:teamSessionTarget`：不是 Remote Access 构建、不是子代理（`variant` 以 `subagent:` 开头）、有 `team` trait、有 `contextProjectId`（建团和升级都把它钉成团队的项目），团队 id 就是会话 id。会话路由（`routes/narrators/$narratorId.tsx`）对每个会话都挂 `TeamSessionProvider`，非协调者 `target` 为 null，所以升级/解散时树形不变、对话不重挂；没有 target 时不读任何东西、不加载任何团队代码。
- 读取在懒加载的兄弟组件 `TeamSessionRuntime.tsx` 里：只此一处调 `useTeamSummary`（socket 订阅、退避轮询和失效都只一份，分隔线靠它的 `lastEventId` 保持实时）、`useTeam`、`useTeamConversationModeValue`，结果发布给 provider，provider 提供 `TeamSessionContext`（项目、团队 id、悬停高亮的外部 store，整页稳定）、`TeamSessionStateContext`（摘要与团队记录）和团队模式。provider 不调用 `useTranslation`：会话页不预载 `projects` 命名空间，挂起会挂起整页；`useTeamConversationModeValue` 用 `useSuspense: false`，命名空间加载完之前返回 null（`team-session.test.tsx` 核对页面不挂起、摘要只读一次）。
- 团队模式（只在协调者自己的会话页）：`TeamSessionRuntime` 用 `team-conversation.ts:useTeamConversationModeValue` 算出的值经 provider 作为 `TeamConversationModeContext` 提供（`team-conversation.test.ts` 核对只有 `TeamSessionProvider` 提供它；会话路由的 provider 按 `narratorId` 加 key，换团队即新对话；占位数据只沿用同一团队的上一页 `sameTeamPlaceholder`，已报告的窗口也按团队区分，别的团队的分隔线不会闪进来；上下文带 `narratorId`，列表只在协调者自己的顶层列表上启用，dock 里的子代理面板不受影响）。协调者连续的同一动作 `Team` 调用折成一行芯片「建立工作项 ×7」（动作名与动态的事件文案同一张表，`@shared/team-tool-actions`；点开是普通工具卡片；运行中、等权限的调用照常是卡片；失败或超时的带红色标记，取消/拒绝/中止的带灰色标记），几种团队事件作为细分隔线插在对话里它们的时间处：「10:31 · 「修复导出 CSV 时区错误」评审通过」（`dividerOf`：`work.review` 通过/要求修改、`work.returned`、`work.merged`（经 PR 时写 PR 号，`detectedBy: "agent"` 且带 `pr` 也一样）、`work.pr_opened`（`reopened` 时写「重新打开」）、`work.merge_failed`；时间是本地 `HH:mm`，不是今天时带 `MM-DD`，跨午夜时由定时器重算）。分组与高度见[消息列表](../../frontend/narrator-ui/message-list.md)。其他会话、工作区和窗口都不提供，消息区与以前一致。
- 面板（`dock/panels.tsx` 里的 `Team*DockPanel` 外壳，内容是懒加载的 `TeamSessionPanels.tsx`）：外壳是 `TeamPanelFrame`，不用 `ToolPanelShell`，没有自己的标题行——标签已经给出标题、计数和关闭（团队面板不拆到别的表面，标题行只会重复标签）。`team-attention`「等你处理 (N)」（`TeamAttention` 的 `inPage` + `hideTitle`，没有时一行「没有等你处理的事」，旁观者另一行说明；卡片按面板自己的宽度排：`TeamSessionPanels.tsx:useOwnWidth` 用 `ResizeObserver` 量，`TeamAttention.tsx:attentionCardLayout` 在 < 640px（`TEAM_ATTENTION_ROW_MIN_WIDTH`）时给 `stacked`——正文占满宽度、按钮在下面一行、不显示图标，和手机的叠放一样；≥ 640px 时按钮在正文旁边；量宽在绘制前完成，所以按内容收高看到的是叠放后的高度）、`team-work`「工作 (N)」（状态句 + `TeamWorkList`；起步状态时成员看到内联的 `TeamStart`，旁观者 `TeamReadOnlyStart`；收尾卡片的归档/解散照旧）、`team-activity`「动态」、`team-item`（`TeamWorkDrawer.tsx:TeamWorkItemView`，标签名是工作项标题）。每个外壳用 `useDockviewPanelVisible` 把 `visible` 传给内容，看不见的标签不读：三列看板（等你处理与工作共用查询键）、待批（成员且可见）、可见行的大小（开放项与已结束项分两次读，开放项的键与等你处理相同）、动态、工作项与它的 PR 刷新。悬停卡片经外部 store 高亮工作行，不重渲染对话。会话已不是团队时面板只显示一行「这个会话不再是团队」和关闭按钮。
- 布局见[面板与布局](../../frontend/panels.md)：首次打开（没有保存的布局）或带 `?team=open` 时铺默认列——右侧一列，上「等你处理」（按内容高度，最多 40%），下「工作 | 动态」两个标签、工作在前；之后用户随意排布，按会话保存。`?team=open` 处理后用 `replace` 去掉（并在该项 state 上记 `teamArrival`，见上「入口与旧链接」）；手机上没有 dock，会话读到后直接去掉（读不到时留着，兜底要用它和 `project`）。
- 徽标（`header/NarratorTeamBadge.tsx`）：`TeamSessionContext` 的团队就是这个会话时是弹层触发器，`data-mode="popover"`；成员有等待项时写「团队 · N」并标成琥珀色，N = `pendingApprovalCount + readyItemCount`（摘要的两个字段都只给成员，与侧栏团队标签同一口径，`teamWaitingCount`），宽度按「团队 · 99+」预留。弹层（懒加载）：团队名、状态句（工作/等你处理面板读过看板和待批时用同一算法，否则只按摘要算）、成员头像（打开时才读成员）、打开或聚焦等你处理/工作/动态/通讯拓扑（桌面 `dock.openToolPanel`，手机 `setMobileToolPanel`）、运行中的会话（最多 20 个，超出 +N；列表在自己的框里滚动，`RUNNING_LIST_MAX_HEIGHT`，下面的操作行始终可见；弹层封顶 70dvh、超出时整体滚动；桌面 `openSubagentPanel`，手机跳会话页）、固定到侧栏、全部暂停（成员；已归档时只在还有在跑的会话时）、团队设置（成员且未归档）、解散团队（成员）、项目页。弹层里的对话框（成员、暂停确认、设置、解散）挂在弹层外（`TeamBadgeDialogs`），否则点对话框算点在弹层外，会连对话框一起关掉。解散成功后会话保留，trait 消失，`NarratorDock` 关掉所有团队面板。其他宿主（工作区等）徽标是指向协调者会话页的链接（`teamSessionLocation`，带 `?team=open`）。
- 手机：`MobileToolPanelHost` 多三种抽屉（`team-attention`/`team-work`/`team-activity`，`TeamSessionPanels.tsx:TeamMobilePanel`），只在打开时挂载；等你处理用竖排卡片；工作项仍是全宽 `TeamWorkDrawer`，叠在团队抽屉上；Back 一次关掉叠着的抽屉、留在会话页（应用里打开的遮罩共用一个同 URL 历史项，`lib/history-state.ts:pushHistorySentinel`，`useMobileDrawerHistory`）。头部放不下徽标时（320px 手机上 `showTitleBadge` 为 false），溢出菜单多一项「团队 · N」（`NarratorTeamMenuLabel`），打开 `TeamOverviewDrawer`：同一份弹层内容放在抽屉里。读取团队失败（摘要和团队记录都没读到过：已不存在、无权、项目对不上、暂时出错，或 503 团队不可用）时，四种面板和弹层都只显示一行（`TeamLoadFailed`，503 说明服务器不支持团队，其余带「重试」，重读摘要和团队记录），`NarratorDock` 也不铺默认列：默认列和 `?team=open` 都等摘要读到才铺（`TeamLoadWatcher` 只报告两个布尔值，不随每次轮询重渲染 dock）。
- 已完成/已取消列展开后、工作项里展开的文件 diff 也按可见性读（`TeamWorkList` 的 `enabled`，`useTeamWorkDiff` 的 `enabled`）。工作项标签的标题是内容，保存布局前去掉（和大纲面板一样），面板读到工作项后重新命名。团队面板不能弹成独立窗口（`window/panel-window.ts` 拒绝 `team-*`）。
- 普通会话零成本：`team-session.test.tsx` 核对路由、面板注册表、徽标、手机宿主和 provider 都不静态导入团队界面与 `useTeams`；`narrator-switch-budget.browser.test.ts` 禁止普通会话读 `/api/projects/*/teams`，并有面板全关时的协调者用例（只许摘要、团队记录、分隔线事件）。

## 从哪读起
- `team-board.ts`：看板、动态、审批的读模型；`team-work-view.ts`：大小、抽屉、diff、退回入口；`team-decisions.ts`：决定记录。
- `frontend/lib/team-session-link.ts`（入口）与 `routes/projects/$projectId_.teams.$teamId.tsx`（旧 URL 的重定向）；组件 `TeamAttention.tsx`、`TeamWorkList.tsx`、`TeamWorkDrawer.tsx`、`TeamActivity.tsx`。
- 会话页：`TeamSessionProvider.tsx` → `TeamSessionRuntime.tsx`、`team-session-context.ts`；内容 `TeamSessionPanels.tsx`；dock 外壳在 `narrator/dock/panels.tsx`；共享的状态句、头像、暂停确认在 `team-session-ui.tsx`。测试 `team-session.test.tsx`、`narrator/panels/team-placement.test.ts`、`team-dock.browser.test.ts`（Chromium + 生产构建 `dist/frontend`，先 `bun run build`）。
- 测试：`team-page-model.test.ts`、`team-page-components.test.tsx`（含依赖行文案、`DependencySections`、动态）、`team-session-link.test.ts`（入口与重定向路由、团队访问标记、升级的 replace/push）、`team-dock.browser.test.ts`（另有旧 URL 重定向后 Back 回到来处、协调者不存在或读不到时的兜底、侧栏团队标签打开会话页并高亮且不登记会话标签、刷新后仍不登记，从团队链接进入后解散则登记会话标签（实时与刷新后），在会话自己的页面上升级后 Back 离开该会话、Forward 回来仍带 `find` 与消息 hash）、`server/routes/__tests__/project-teams-work.test.ts`。

## 改它时
- 看板列与状态：`TEAM_BOARD_COLUMN_STATES`、`team-board.ts` 与 `team-page-model.ts:workGroups` 一起改；页大小保持 50。
- 加事件种类：`team-page-model.ts` 的文案、`en` 与 `zh-CN` 的 `teams.event.*`（`team-page-model.test.ts` 核对）。
- 新增审批类型：`teamApprovalKind`（`shared/project-teams.ts`）、`TeamAttention.tsx` 的卡片与 `rowLine`。
- 新读接口必须带 LIMIT、走索引，并保持 SQLite 专用；git 读必须有超时与输出上限，diff 正文只在抽屉里按文件读。
- 改「合并」按钮：`TeamMergeRequest.tsx`、`team-page-model.ts:mergeRequestMessage` 与 en / zh-CN 的 `teams.page.askMerge.*`（`team-merge-request.test.tsx` 点按钮核对发出的文字与提示，`team-page-components.test.tsx` 核对卡片与抽屉，`team-merge-request.browser.test.ts` 在真实 Chromium 里点卡片、核对协调者收到这条消息且没有起服务端合并任务）。`TeamMerge.tsx` 与 `mergeControl`、`pullRequestControl` 已没有面板渲染，只剩组件测试，P1b 删除（下面两条 G 也一样）。
- 确认 GitHub 仓库（G）：摘要的 `github {target, pinned, canConfirm}`；没确认时管理员点「发起 PR」先弹确认框（`githubConfirmation`，「将推送到 … 并在那里开 PR」），确认（`useSetTeamGithub`，`PUT …/team-github`）后接着发起；非管理员禁用（`github_unconfirmed`）；origin 指向别处时禁用（`github_target_changed`）并给项目设置的链接。按钮写着 `owner/repo`（`pullRequestRepo`）。抽屉只在 `pr.canRefresh` 时读 PR。看板与卡片的 head 是缩写的，PR 的 head 按前缀比较（`team-pr-state.ts:sameHead`）。
- PR 的按钮与标签（G）：只认仓库（`pr.repository`）与确认的（没确认时 origin 的）一致的 PR（`currentPullRequest`），换了仓库后旧仓库的 PR 不算，按钮回到「发起 PR」，抽屉也不为它读取。`team-page-model.ts:mergeControl` 在 GitHub 模式下给「发起 PR」（无 PR、或已合并）/「更新 PR」（PR 上不是 ready 的 head）/「重新发起 PR」（已关闭），PR 正好是 ready 的 head 时返回 null，由 `pullRequestControl` 给「查看 PR #N」（只用 http(s) 链接，`safeHref`）、标签（CI：通过 / N 项失败 / N 项进行中 / 无检查；评审：需要评审 / 已批准 / 要求修改；有冲突 / 落后于基线 / 被阻止 / 草稿；已加入合并队列；检查中）与「合并 PR」（只在 `canMergePr`，即 CLEAN、HAS_HOOKS、UNSTABLE；仓库允许多种方式时旁边一个菜单，默认的排第一；禁用时 tooltip 说 `prBlocker` 或整项的禁用原因）。抽屉打开、有 PR 且是成员时调一次 `pr/refresh`（`useRefreshPullRequest`），`pr.refreshing` 时与任务在跑时一样每 1.5 秒重读；失败的检查列在 `MergeOutcome` 上方（带链接）；底栏说明在 GitHub 模式换成 `barNotePr`。
- 加一种团队面板：`panel-kind.ts`（`PanelKind`、`PANEL_COMPONENT`、`PANEL_DEFAULT_TITLE`）、`dock-panel-types.ts`（组件/标题表，单例还要进 `NARRATOR_TOOL_PANEL_TYPES`）、`dock/panels.tsx` 的注册表、`tool-placement.ts:resolveTeamPanelPlacement`、`TEAM_PANEL_KINDS`（手机抽屉）；不要加进 `NARRATOR_TOOLBAR_IDS`，入口是徽标弹层。面板内容必须按可见性读，`team-session.test.tsx` 按源码核对每个 dock 外壳都把 `visible` 传下去。
- 会话页的团队界面只能懒加载：`team-session.test.tsx` 拦住路由、面板注册表、徽标、手机宿主和 provider 静态导入 `TeamSessionPanels`、`TeamSessionRuntime`、`useTeams`、`team-page-*`。
- 改待批计数的规则：会话页徽标与侧栏团队标签是 `pendingApprovalCount + readyItemCount`（`teamWaitingCount`）；项目页 `ProjectTeamCards` 的 `data-testid="project-team-card"` 是每个团队一张。
- 加一个通往团队的入口：用 `team-session-link.ts:teamSessionLocation`（或 `teamSessionHref`），不要写旧的团队页路由——`team-session-link.test.ts` 会拦；旧 URL 的重定向路由永久保留。

## 相关
- [团队与成员](records.md)：成员列表的来源。
- [工作项](work-items.md)：状态机、`work.returned` 与只读 git。
- [协调者](coordinator.md)：活动里的超限事件与状态行。
