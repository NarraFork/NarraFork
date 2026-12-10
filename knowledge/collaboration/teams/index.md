---
id: collaboration.teams
title: 团队
summary: 协调者 + 子代理树、工作项、跨团队重叠、协调者会话页上的团队面板、多人使用。
anchors:
  - server/routes/project-teams.ts
  - shared/project-teams.ts
  - shared/team-trait.ts
  - server/services/teams/team-service.ts
keywords:
  - project_teams
  - /api/projects/:projectId/teams
  - POSTGRES_UNSUPPORTED
  - TEAM_TRAIT
  - 项目团队
  - requireSqliteProjectMutation
  - TeamStatus
status: draft
verified_at: db39c51fd4170e3d89f6115c36ec0ef6d6f45b49
---
# 团队

项目团队 = 一个带 `team` trait（`TEAM_TRAIT`，与 `hasTeamTrait` 一起在无依赖叶子 `shared/team-trait.ts`，`shared/project-teams.ts` 转出；DB 读 worker 只能引这个叶子）的协调者叙述者 + 它在 `project_teams` 表里的一行。协调者自己只做统筹，具体工作由它派出的子代理完成；每个工作项对应一条分支和一个 worktree，由（按风险、建议性的）评审、同步、合并判定推进到收尾。协调者的会话页把这一切放在团队面板里给多人看和批（没有单独的团队页，旧 URL 只重定向到会话页）。

仅 SQLite：`/api/projects/:projectId/teams*`、`team-github`、`team-overlaps`、`path-locks`、`path-locks/*` 在 PostgreSQL 上经 `requireSqliteProjectMutation` 返回 503 `POSTGRES_UNSUPPORTED`（`server/routes/project-teams.ts` 文件顶部的六个 `use`），`teams/branches`（P3a 基线选择器的分支列表，项目写权限，见[团队与成员](records.md)）也一样。

注意：`server/lib/agent/tools/team-status.ts` 的 `TeamStatus` 工具与项目团队无关，它查询的是当前会话的子代理和后台 bash 任务（见子代理节点）；团队的 `team_status` 是写进协调者历史的系统行，见协调者子节点。

## 几部分怎么配合
1. 先有团队：创建时同事务建协调者叙述者和 `project_teams` 行；也可以把已有的空闲会话升级为团队（同事务加 `team` trait 和团队行），或解散团队、保留会话（同事务删团队行和 trait）；成员不另存，全部取自协调者的叙述者 ACL（团队与成员）。
2. 协调者用 `Team` 工具建工作项；工作项有自己的分支与 worktree（从 `origin/<基线>` 或本地基线开出，按团队与项目的起点设置），子代理（工作者）在里面干活，经 `ready` 走到可合并（评审按风险、只是建议，不是门槛；知识树过期只提醒）；成员在对话里或点团队面板的「合并」请协调者合并，协调者（或工人）用 git/gh 合并（origin 在 GitHub 上时推送、发起并合并 PR；否则只在干净且在基线上的检出里本地合并），再用 `Team` 的 `work.merged` 记下，服务端只核对提交在基线里；分支落进基线后也会被祖先检测认出（工作项、合并）。服务端自己的合并与 PR 流程（P1a 之前）代码还在、已无入口，P1b 删除。工作项可以依赖同团队的其他工作项（`dependsOn`，最多 `TEAM_WORK_DEPENDENCIES_MAX`=20）：只是提醒，不挡开工；已结束（合并或取消）的依赖不再等（`shared/project-teams.ts:dependencyPending`），某次合并后有项不再等任何依赖时，协调者收到一条 `team_unblocked` 说明列出它们，分开未开工与进行中的（工作项）。
3. 活动工作项的改动路径被后台定期刷新，跨团队比较重叠；项目设了独占路径时，每条是一把写时锁：协调者用 `Team` 的 `lock.assign` 指定持有者（叙述者），权限引擎在写入时拒绝非持有者的文件写（重叠与独占路径）。
4. 协调者被软限制约束，超大输出落盘，`team_status` 行把团队全貌注入它的历史（协调者）。
5. 团队面板（「等你处理」就地批准/回答/验收、工作列表与动态、工作项面板与退回；徽标弹层里的状态句、成员、「全部暂停」）由团队读模型和前端提供，是协调者自己会话页上的 dock 面板（手机上是抽屉，入口是头部团队徽标的弹层）；所有通往团队的入口都打开这个会话页（`?team=open`）；任何成员可批团队树里的待决调用（团队面板与审批）。
6. 团队可以固定到侧栏（`team:<id>` 标签，显示协调者状态与待批数）；归档、删除或失去读权限时标签被移除（团队与成员、[最近标签页](../recent-tabs.md)）。

## 读哪个子节点
- 谁能看、谁算成员、创建/升级/解散/归档/删除、数据导入怎么处理团队行 → [团队与成员](records.md)。
- 工作项状态、`Team` 工具动作、`work.sync`、cleanup、check-in → [工作项](work-items.md)。
- 代理合并与 `work.merged`、（退役中的）合并到基线与在检出目录中快进、`TEAM_WORK_ITEM_MERGING`、基线分支与新工作的起点（`workStart`）、origin 在哪 → [合并工作项与基线配置](merge.md)、[工作项](work-items.md)。
- （退役中的）服务端发起 PR、合并 PR、gh、`work.pr_*` 事件 → [GitHub PR 流程](pull-requests.md)。
- 改动路径、重叠提醒、独占路径写时锁（`team_path_locks`、`lock.*`、`TEAM_PATH_LOCK_HELD`、写入拦截、自动与强制释放） → [重叠与独占路径](overlap.md)。
- 协调者超限提醒、`coordinator-outputs/`、`team_status` 行 → [协调者](coordinator.md)。
- 入口与旧 URL 的重定向、会话页上的团队面板与徽标弹层、等你处理、工作列表、抽屉与退回、动态、审批、谁批的、暂停全部、前端组件与轮询 → [团队面板与审批](page.md)。

## 从哪读起
- `server/routes/project-teams.ts`：所有团队路由，每条都先过 SQLite 守卫；读模型在 `teams/team-board.ts`。
- `server/services/teams/team-service.ts`：团队创建与读取，`loadTeamForAccess` 是访问判定入口。
- `shared/project-teams.ts`：状态、上限、事件种类、`Team` 动作表，前后端共用。
- 测试目录 `server/services/teams/__tests__/`，其中 `team-tables-contract.test.ts` 在 SQLite 与 PG 上对同一组约束。
- `shared/project-teams.ts` 也定义 `TEAM_TRAIT` 与 `hasTeamTrait`（服务端 `narrator-utils.ts` 原样转出，前端会话头部的团队标记靠它），以及事件种类的运行时列表 `TEAM_LEVEL_EVENT_KINDS`、`TEAM_WORK_EVENT_KINDS`、`TEAM_OVERLAP_EVENT_KINDS`、`TEAM_PERSON_DECISION_EVENT_KINDS`（对应类型由它们推出），动态面板据此给每种事件配文案。

## 改它时
- 团队四张表（`project_teams`、`team_work_items`、`team_work_item_dependencies`、`team_work_events`）改动要同步 SQLite 与 PG schema，细节见团队与成员、工作项。
- 新增团队写路由：沿用 `project-teams.ts` 顶部的 `requireSqliteProjectMutation`，再做 `loadTeamForAccess` 访问判定（升级与解散在 `teams/team-conversion.ts`，另要求会话 owner 或管理员）。
- 不变量：成员关系永远取自协调者的叙述者 ACL，不要加团队成员表；合并由代理做，服务端的 `work.merged` 只读核对、不写任何 ref（退役中的服务端合并只在对象库里算合并、按快进移动未被检出的基线，绝不碰任何工作区；推送永不强推，gh 永不在仓库里跑）；不删分支、不直接跑 `git worktree`；所有团队读取必须带 LIMIT 并且 SQLite 专用；IM 网关不得驱动团队会话（见 [IM 网关](../gateway.md)）。

## 相关
- [项目](../projects.md)
- [聊天与站内消息](../chat.md)
- [IM 网关](../gateway.md)：团队会话不能从 IM 驱动。
- [通知与注意力](../notifications.md)：团队的「等待成员」提醒。
- [大纲](../../kb/outline.md)：任务来源（`task-source`）与任务看板的锚点已移到大纲节点。

## 下面有什么

- [团队与成员](records.md)：团队即协调者会话：创建、名称、访问控制与成员、生命周期、IM 拒绝。
- [工作项](work-items.md)：工作项状态机、Team 工具、worktree 端口、检查提醒、合并判定与清理。
- [合并工作项与基线配置](merge.md)：代理合并（P1a）、退役中的服务端合并（本地合并、准备与快进、冲突退回）、守卫、origin 在哪、新工作从 origin 还是本地基线开始。
- [GitHub PR 流程](pull-requests.md)：退役中的服务端 PR 流程（推送、发起与合并 PR，gh 的隔离，状态读取与转变事件），以及它开过的 PR 链接如何交给协调者。
- [重叠与独占路径（写时锁）](overlap.md)：工作项的改动路径、跨团队重叠提醒；独占路径是写时锁：每条一把锁、持有者是叙述者，写入时拦截，自动与强制释放。
- [协调者](coordinator.md)：协调者的软限制、保存的输出、团队状态行与提示词。
- [团队面板与审批](page.md)：协调者会话页上的团队（dock 面板、手机抽屉、徽标弹层、团队模式）、所有入口与旧团队页 URL 的重定向、就地审批与退回、谁批的记录、暂停全部。
