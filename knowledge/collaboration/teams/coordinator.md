---
id: collaboration.teams.coordinator
title: 协调者
summary: 协调者的软限制、保存的输出、团队状态行、团队简报与提示词。
anchors:
  - server/services/teams/coordinator-limits.ts
  - server/services/teams/coordinator-outputs.ts
  - server/services/teams/coordinator-maintenance.ts
  - server/services/teams/team-status.ts
  - server/lib/coordinator-outputs-path.ts
  - server/lib/prompts/team-coordinator-notes.ts
  - server/services/teams/__tests__/coordinator-limits.test.ts
  - server/services/teams/__tests__/coordinator-outputs.test.ts
  - server/services/teams/__tests__/team-status.test.ts
keywords:
  - team_status
  - TEAM_STATUS_SOURCE
  - TEAM_STATUS_LIMITS
  - DEFAULT_COORDINATOR_LIMITS
  - coordinator.overrun
  - coordinator-outputs
  - COORDINATOR_OUTPUT_LIMITS
  - 软限制
  - 团队状态
  - 团队简介
  - brief
  - teamStatus
  - getCoordinatorBriefSection
  - teamBriefForSession
  - sweepOrphanCoordinatorOutputs
status: draft
verified_at: 8f9f537042640fe64ee8c964cc48cb5c63cecc42
---
# 协调者

协调者是带 `team` trait 的主叙述者，只统筹、不亲手大量读写。本节点讲对它的软约束、超大输出的落盘、以及注入它历史的团队状态行。

## 关键规则
软限制（`coordinator-limits.ts`）：
- 默认值：编辑行数 30、新文件 60、每轮文件数 3、读 300 行、搜索 100 行、Bash 输出 8KB（`DEFAULT_COORDINATOR_LIMITS`，可被团队设置覆盖）。
- 超出只给结果追加提醒行并写 `coordinator.overrun.*` 事件，不拒绝；提醒文案在 `lib/prompts/team-coordinator-notes.ts`；标题和名字进提醒前都过同文件的 `oneLine`（压成一行、最多 80 字，重叠提醒与解锁说明共用）。
- 每次运行的记账有上界：记住的不同改动文件 500 个、超限事件行 100 条，之后提醒继续但不再写行（`COORDINATOR_LIMIT_BOUNDS`）。
- 只对协调者本身（主叙述者且有 team trait）生效，子代理不受影响。
- 提示词（`lib/prompts/team-lead.ts`）不写这些数值，也不再说「不会被截断」（P2 删掉了这句与实际截断矛盾的话）：改成可执行的规则——一次最多读两百行左右（不是限制值）、搜索先缩小范围、看输出用 tail/grep 或交给子代理；超出建议值时结果里有提醒行、大的输出只显示头尾、全文在结果给出的文件里；自己只做收口（看状态、拆分派活、看汇报与 diff 摘要、成员要求的合并所需的几条 git/gh 命令）；不在工作目录里改文件、切分支、stash、reset 或留下合并状态，唯一例外是检出干净且在基线上的本地合并。截断本身（头尾 + 落盘）这次没删（P5）。

保存的输出（`coordinator-outputs.ts`、`lib/coordinator-outputs-path.ts`）：
- 读/搜索/Bash 的超大输出整份存到 `~/.narrafork/coordinator-outputs/<narratorId>/`，内容哈希命名、按部分分块。
- 每个协调者 200MB，旧文件先淘汰；单部分约 9 万字符，超过 64 部分的文本不保存，改为返回全文。
- 路径助手只做路径判断：读自己保存的输出被自动允许，别的叙述者的目录没有这种待遇。
- 叙述者删除时一并清掉其保存输出与内存记账；团队解散（会话保留）时同样清掉（`team-conversion.ts:disbandTeam`）；启动时后台分批扫掉已无叙述者的目录（`coordinator-maintenance.ts`）。

团队状态（`team-status.ts`）：
- 系统在运行开始、压缩/清空上下文后、长运行的工具边界（至少相隔 10 分钟且文本有变）把一行 `team_status` 系统行写进协调者历史，不进系统提示词；文本与上一行相同（同一压缩段内）就不写。
- 由已有会话升级来的协调者没有上一次记录，下一次运行开始就写第一行；解散后不再写（没有团队行）。
- 文本确定、≤6KB。内容：头（团队名、基线）、本周超限计数、待批准调用、工作项（基线与团队基线不同的项带 ` — 基线 <分支>`，`refs/heads/` 去掉；未结束的项有服务端以前开过的 PR 时，行尾带 ` — PR <链接>`，`latestPullRequestLinks`）、成员一行（「团队里的人（成员 M，旁观者 O）：名字…」，最多 12 个名字，放不下时少列名字并写「另有 N 人」；协调者的写受众是 project/public 时行尾加一句（「对项目有写权限的人也都是成员」/「任何登录的人也都可以说话」）；不写发言时间）、重叠、独占路径与持有者（独立一段，未指定的写「未指定持有者」，`pathLockStatusFor`）、最近决策。团队简报（P4 起）不在状态行里。
- 同一行带一个 `teamStatus` 侧车体（`shared/sidecar-body.ts:SideCarTeamStatusBody`，`team-status.ts:teamStatusBody`）：各状态未结束工作项数、已结束数、待批准数、重叠数、人数、基线；`boundTeamStatusBody` 限 200 字节；计数与文本同一上限（`TEAM_STATUS_COUNT_CAP` = 1000，体里最多存 1001，文本与折叠行都写「1000+」，`teamStatusCountText`）；体的状态集合是工作项状态去掉已结束的（`sidecar-body.test.ts` 核对）。模型只看 `modelText`，体只给前端画折叠行（见[消息列表](../../frontend/narrator-ui/message-list.md)）；体存在消息内容 JSON 里，不涉及库表与导入导出。

协调者的团队简报（`team-lead.ts:getCoordinatorBriefSection`）：
- 团队简报有内容时，`runtimeBasePrompt` 把「团队简报」标题 + 简报文本拼在协调者职责之后（协调者提示词里说简报就在这里）。`team-membership.ts:teamBriefForSession` 对协调者读 `project_teams.brief`，对团队子代理转给 `teamBriefForSubagent`，别的会话为 null。
- 改简报会改变系统提示词（下一次请求重建前缀），但团队状态行的写入不改提示词。

团队子代理的提示词段（`team-lead.ts:getTeamBriefSection`，`orchestrator.ts:runtimeBasePrompt` 拼在子代理自己的提示词之后）：
- 团队的每个子代理（两层，`team-membership.ts:teamBriefForSubagent` 按 ACL 根判断）都有一段固定的「团队工作规则」：只做简报的范围、不顺手重构或加没人要求的抽象/配置/兼容层/防御代码、范围外的发现写进汇报；在工作项 worktree 里只改那里、完成前全部提交、跑相关测试，仓库有 `knowledge/index.md` 时跑 `bun scripts/knowledge.ts affected` 并更新节点；被要求合基线或合并时用合并提交、只在被要求时推送/开 PR/合 PR；不碰别人未提交的内容、不直接推基线、不强推、不删分支；评审时阻塞只限错误结果、数据丢失、安全问题、明显回归。
- 团队简报有内容时跟在规则后面（「团队简报」标题）；`teamBriefForSubagent` 对团队子代理返回简报文本（没有简报时为空串，只给规则），对别的会话返回 null（没有这一段）。文本确定，提示词缓存不受影响。

## 从哪读起
- `coordinator-limits.ts`：超限判定与提醒；`coordinator-outputs.ts`：存取与淘汰；`coordinator-maintenance.ts`：生命周期清理。
- `team-status.ts`：`renderTeamStatus` 渲染、`teamStatusBody` 计数体、`writeTeamStatusAtPass`/`AtBoundary` 写入时机。
- 测试：`coordinator-limits.test.ts`、`coordinator-outputs.test.ts`、`team-status.test.ts`。

## 改它时
- 加一种超限类型：`coordinator-limits.ts`、`shared/project-teams.ts` 的事件种类、提醒文案（`team-coordinator-notes.ts` 中英文）、`team-status.ts` 本周计数。
- 改状态行内容：保持确定性与 6KB 上限，`team-status.test.ts` 会拦；成员行在 `team-status-members.test.ts`；前端对事件种类的文案在 `team-page-model.ts`。
- 改计数体：`shared/sidecar-body.ts` 的 `boundTeamStatusBody`（≤200 字节，`sidecar-body.test.ts`）与前端折叠行的摘要（`shared/pretext-layout/team-status-notice.ts`）一起改。
- 保存输出的目录必须经 `coordinatorOutputsDir`（校验 narrator id）；不要在别处拼路径。

## 相关
- [工作项](work-items.md)、[重叠与独占路径](overlap.md)：状态行里的数据来源。
- [团队面板与审批](page.md)：超限事件在活动里的展示。
