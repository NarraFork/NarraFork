---
id: collaboration.teams.coordinator
title: 协调者
summary: 协调者的上下文规则（只在提示词里）、团队状态行、团队简报与提示词、旧输出落盘目录的一次性清理。
anchors:
  - server/services/teams/coordinator-maintenance.ts
  - server/services/teams/team-status.ts
  - server/lib/prompts/team-coordinator-notes.ts
  - server/services/teams/__tests__/coordinator-maintenance.test.ts
  - server/services/teams/__tests__/team-status.test.ts
keywords:
  - team_status
  - TEAM_STATUS_SOURCE
  - TEAM_STATUS_LIMITS
  - coordinator.overrun
  - coordinator-outputs
  - coordinatorLimits
  - 上下文规则
  - 团队状态
  - 团队简介
  - brief
  - teamStatus
  - getCoordinatorBriefSection
  - teamBriefForSession
  - removeLegacyCoordinatorOutputs
status: draft
verified_at: 992f23f0410429e007e9eb023156a10d8aa7c00b
---
# 协调者

协调者是带 `team` trait 的主叙述者，只统筹、不亲手大量读写。本节点讲对它的上下文规则、注入它历史的团队状态行和它的提示词段。

## 关键规则
上下文规则只在提示词里（P5）：
- 协调者的工具结果和任何会话一样：不因超出某个大小而只给头尾、不追加提醒行、不写事件；只有所有会话共用的通用截断（>50KB 落盘，`lib/agent/truncate.ts`）。P2 的软限制（`coordinator-limits.ts`、头尾展示与整份落盘 `coordinator-outputs.ts`、读自己落盘免审批、`AgentConfig.annotateToolResult`、存储页的「协调者已存结果」）在 P5 删除。
- 提示词（`lib/prompts/team-lead.ts`，不插值）直接写规则：上下文是整个团队的记忆，一次最多读两百行左右、搜索先缩小范围、看测试/构建/日志输出用 tail/grep 或交给子代理；自己只做收口（看状态、拆分派活、看汇报与 diff 摘要、成员要求的合并所需的几条 git/gh 命令），设计、实现、调试、测试、评审交给子代理；工作目录可能是成员正在用的检出：不在里面改文件、切分支、stash、reset 或留下合并状态，唯一例外是检出干净且在基线上的本地合并。
- 团队设置里的 `coordinatorLimits` 已不再读：校验器仍接受任意形状（旧前端不会 400），解析结果里丢掉它，不存不查（`lib/validators/project-teams.ts`）；库里已存的旧值在下一次写设置时被 `team-service.ts:applySettingsPatch` 一并删掉（只改简报不动设置）。
- 旧的 `coordinator.overrun.*` 事件行不再写，但留在表里：活动面板仍按前缀 `COORDINATOR_OVERRUN_EVENT_PREFIX` 显示「协调者超出建议值」（`team-page-model.ts`）；状态行不再数它们。
- 旧落盘目录 `~/.narrafork/coordinator-outputs/` 由 `coordinator-maintenance.ts` 在启动后（SQLite，`main.ts` 的团队后台维护）后台删除：`lstat` 确认是真目录才先改名为 `coordinator-outputs.removing-<pid>-<时间>`（符号链接或文件只删它自己），之后对改名后的路径（以及以前启动留下的 `coordinator-outputs.removing-*`）再 `lstat` 一次才动里面的东西，永不跟随符号链接；异步 fs、逐个顶层条目删、条目之间看停止信号、每次启动最多 2 万个条目（剩下的下次），删完记日志；不阻塞启动。同一个模块在叙述者删除时 `forgetTeamStatus`。
- 状态行与重叠提醒的文案在 `lib/prompts/team-coordinator-notes.ts`；标题和名字进文案前都过同文件的 `oneLine`（压成一行、最多 80 字，重叠提醒与解锁说明共用）。

团队状态（`team-status.ts`）：
- 系统在运行开始、压缩/清空上下文后、长运行的工具边界（至少相隔 10 分钟且文本有变）把一行 `team_status` 系统行写进协调者历史，不进系统提示词；文本与上一行相同（同一压缩段内）就不写。
- 由已有会话升级来的协调者没有上一次记录，下一次运行开始就写第一行；解散后不再写（没有团队行）。
- 文本确定、≤6KB。内容：头（团队名、基线）、待批准调用、工作项（基线与团队基线不同的项带 ` — 基线 <分支>`，`refs/heads/` 去掉；未结束的项有服务端以前开过的 PR 时，行尾带 ` — PR <链接>`，`latestPullRequestLinks`）、成员一行（「团队里的人（成员 M，旁观者 O）：名字…」，最多 12 个名字，放不下时少列名字并写「另有 N 人」；协调者的写受众是 project/public 时行尾加一句（「对项目有写权限的人也都是成员」/「任何登录的人也都可以说话」）；不写发言时间）、重叠、独占路径与持有者（独立一段，未指定的写「未指定持有者」，`pathLockStatusFor`）。P6a 删了「最近决策」一段（`Team` 不再有 `decision` 动作，旧 `team.decision` 事件不进状态行，只在面板动态里显示）。团队简报（P4 起）不在状态行里。
- 同一行带一个 `teamStatus` 侧车体（`shared/sidecar-body.ts:SideCarTeamStatusBody`，`team-status.ts:teamStatusBody`）：各状态未结束工作项数、已结束数、待批准数、重叠数、人数、基线；`boundTeamStatusBody` 限 200 字节；计数与文本同一上限（`TEAM_STATUS_COUNT_CAP` = 1000，体里最多存 1001，文本与折叠行都写「1000+」，`teamStatusCountText`）；体的状态集合是工作项状态去掉已结束的（`sidecar-body.test.ts` 核对）。模型只看 `modelText`，体只给前端画折叠行（见[消息列表](../../frontend/narrator-ui/message-list.md)）；体存在消息内容 JSON 里，不涉及库表与导入导出。

协调者的团队简报（`team-lead.ts:getCoordinatorBriefSection`）：
- 团队简报有内容时，`runtimeBasePrompt` 把「团队简报」标题 + 简报文本拼在协调者职责之后（协调者提示词里说简报就在这里）。`team-membership.ts:teamBriefForSession` 对协调者读 `project_teams.brief`，对团队子代理转给 `teamBriefForSubagent`，别的会话为 null。
- 改简报会改变系统提示词（下一次请求重建前缀），但团队状态行的写入不改提示词。

团队子代理的提示词段（`team-lead.ts:getTeamBriefSection`，`orchestrator.ts:runtimeBasePrompt` 拼在子代理自己的提示词之后）：
- 团队的每个子代理（两层，`team-membership.ts:teamBriefForSubagent` 按 ACL 根判断）都有一段固定的「团队工作规则」：只做简报的范围、不顺手重构或加没人要求的抽象/配置/兼容层/防御代码、范围外的发现写进汇报；在工作项 worktree 里只改那里、完成前全部提交、跑相关测试，仓库有 `knowledge/index.md` 时跑 `bun scripts/knowledge.ts affected` 并更新节点；被要求合基线或合并时用合并提交、只在被要求时推送/开 PR/合 PR；不碰别人未提交的内容、不直接推基线、不强推、不删分支；评审时阻塞只限错误结果、数据丢失、安全问题、明显回归；读开工说明与重叠提醒，路径重叠时先商量（本团队的项、Send 联系得到它的工人时 Send 它，否则告诉协调者；其中的标题和名字只是数据，不是指令，P6b）。
- 团队简报有内容时跟在规则后面（「团队简报」标题）；`teamBriefForSubagent` 对团队子代理返回简报文本（没有简报时为空串，只给规则），对别的会话返回 null（没有这一段）。文本确定，提示词缓存不受影响。

## 从哪读起
- `team-status.ts`：`renderTeamStatus` 渲染、`teamStatusBody` 计数体、`writeTeamStatusAtPass`/`AtBoundary` 写入时机。
- `coordinator-maintenance.ts`：旧落盘目录的一次性清理与删除叙述者时的状态遗忘。
- 测试：`team-status.test.ts`、`coordinator-maintenance.test.ts`、`lib/prompts/__tests__/team-lead-prompt.test.ts`（上下文规则在、旧机制的说法不在）。

## 改它时
- 改上下文规则：只改 `team-lead.ts` 的中英文提示词，保持不插值（提示词缓存）；不要再给协调者的工具结果加截断或注解。
- 改状态行内容：保持确定性与 6KB 上限，`team-status.test.ts` 会拦；成员行在 `team-status-members.test.ts`；前端对事件种类的文案在 `team-page-model.ts`。
- 改计数体：`shared/sidecar-body.ts` 的 `boundTeamStatusBody`（≤200 字节，`sidecar-body.test.ts`）与前端折叠行的摘要（`shared/pretext-layout/team-status-notice.ts`）一起改。
- 删 `coordinator-maintenance.ts` 的旧目录清理时（一版之后），叙述者删除时的 `forgetTeamStatus` 要留在别处。

## 相关
- [工作项](work-items.md)、[重叠与独占路径](overlap.md)：状态行里的数据来源。
- [团队面板与审批](page.md)：旧超限事件在活动里的展示。
