---
id: collaboration.teams.merge
title: 合并工作项与基线配置
summary: 合并由代理用 git/gh 完成、服务端只核对与记录（`work.merged`），面板的「合并」只给协调者发消息；服务端以前开过的 PR 链接如何交给协调者；新工作项从基线现在的提交开出，服务端不拉取。
anchors:
  - server/services/teams/team-work-start.ts
  - server/services/teams/__tests__/team-work-start.test.ts
keywords:
  - work.merged
  - 请协调者合并
  - MergeRequestButton
  - TEAM_WORK_ITEM_NOT_READY
  - work.merge_requested
  - work.merge_failed
  - work.merge_prepared
  - work.pr_opened
  - work.pr_closed
  - local_merge
  - pull_request
  - latestPullRequestLinks
  - team_merge
  - workStart
  - teamBaseStartPoint
  - startedFrom
  - compareRefFor
  - itemMergeRef
  - mergeFrom
  - baseBranchOf
  - GIT_TOO_OLD_FOR_PARTIAL_CLONE
status: draft
verified_at: 992f23f0410429e007e9eb023156a10d8aa7c00b
---
# 合并工作项与基线配置

**P1a 起合并交给代理。** 成员在对话里，或点团队面板的「合并」（`TeamMergeRequest.tsx`，「等你处理」卡片与抽屉底栏，见[团队面板与审批](page.md)），请协调者合并；协调者（或这一项的工人）按提示词在工作项 worktree 里用合并提交把基线合进来（走 PR 时 `git fetch origin` 后 `git merge --no-ff origin/<基线>`——fetch 不移动本地基线；本地合并时 `git merge --no-ff <基线>`）、解冲突、跑检查、提交；先选路径：没有远端或人要求本地合并就走本地合并；否则用 `git ls-remote --exit-code origin refs/heads/<基线>` 查确切分支（0 有、2 没有、其他就问人），有时用 `git fetch origin +refs/heads/<基线>:refs/remotes/origin/<基线>` 刷新跟踪 ref（refspec 可能不含它；报告合并前同样刷新），有且 origin 在 GitHub 上时 `git push -u origin <分支>` → `gh pr create --base <基线>` → 看检查 → `gh pr merge`；没有远端、origin 确认没有该基线（不自己推上去），或人要求本地合并时，只有基线所在检出干净且就在基线上才在那里 `git merge --no-ff <分支>`，否则停下问人；最后 `Team({ action: "work.merged", item, commit?, pr? })`，服务端核对提交在本地基线或 `origin/<基线>` 里后经 `markMerged` 记下（`detectedBy: "agent"`，见[工作项](work-items.md)「代理合并」）。安全规则在协调者与工人提示词里（不碰任何人未提交的内容、不 stash/reset、不强推、不删分支、合并前检出必须干净），强推与删分支另有通用危险判定兜底。

服务端不合并、不推送、不开 PR、不拉取（P1b 删掉了以前的服务端合并：本地合并与「在该目录中快进」、走 GitHub 的「发起 PR / 合并 PR」、它们的路由、内存任务表与守卫、私有 ref 与后台清理、gh 探测与「确认 GitHub 仓库」；P3b 删掉了起点模式 `workStart`、开工前从 origin 拉取、origin 托管判定，连同 `team-git-write.ts`、`team-hosting.ts` 和其中的远端改写与凭据隔离）。服务端只做三件事：核对并记下代理报告的合并（`reportMerged`）、后台祖先检测（`team-overlap.ts:mergeIfLanded`，`detectedBy: "ancestry"`）补记没报告的合并，以及新工作项的起点（下文）。两条都经 `markMerged`（唯一写 `merged` 的地方，见[工作项](work-items.md)）。

## 关键规则
旧事件照样读（没有新列，也不改旧行）：
- 以前的服务端合并与 PR 写过的事件种类（`work.merge_requested`、`work.merge_failed`、`work.merge_prepared`、`work.pr_pushed`、`work.pr_opened`、`work.pr_checks`、`work.pr_closed`、`work.pr_queued`，`work.merged` 的 `detectedBy: "local_merge"` / `"pull_request"`）留在 `shared/project-teams.ts` 的事件种类里，活动流（`team-page-model.ts:eventNote`）与两种语言的 `teams.eventNote.*`、事件标签照样显示；不再有代码写它们。注入来源 `team_merge`（以前的合并通知）同样只为旧消息留着标签。以前服务端准备好、却没快进的合并会在用户仓库留下私有 ref `refs/narrafork/team-merges/<itemId>`，现在不再有维护任务清理它；不需要时可手动删除：`git for-each-ref --format='%(refname)' refs/narrafork/team-merges/ | xargs -r -n1 git update-ref -d`。
- 服务端以前为某项开过、仍开着的 PR：`work.list` 的未结束项（`pullRequest {pr, url}`）与团队状态行（` — PR <链接>`）带它的链接（`work-items.ts:latestPullRequestLinks`）：每项一次有上限的索引读（最新 20 条 `work.pr_opened`/`work.pr_closed`），取最新一条有效的 `work.pr_opened`，同仓库同编号更新的 `work.pr_closed` 表示已关（之后又开的照算）；只给 http(s) 链接。协调者用 gh 接着处理它。不再按 origin 现在指向的仓库过滤（不读 hosting）。
- 设置里删掉的键照收不报 400，收下即丢（保留一版，下一版从校验器删）：团队的 `settings.coordinatorLimits`（见[协调者](coordinator.md)）、`mergeNeedsPerson`、`workStart`（`shared/project-teams.ts:TEAM_REMOVED_SETTINGS`；校验器接受任何值后丢掉，读团队时不返回存着的旧值，下一次写设置时从存储里删掉，`team-service.ts:withoutRemovedSettings`/`applySettingsPatch`；一次写入若只是删掉这些旧键，可见设置没变，不记 `team.settings` 事件，事件里的 `settings` 也只在可见设置变了时带）；项目的 `chapterSettings.teams.github`（以前确认的 GitHub 仓库）与 `teams.workStart`（以前的项目默认起点）项目 PATCH 收下后丢掉，合并后的设置里也不留（`routes/projects.ts:withoutRemovedTeamsKeys`），前端也从不回发。

基线与新工作的起点（`team-work-start.ts`）：
- 基线分支按团队存（`project_teams.base_branch`），新团队取项目 `projects.default_branch`（项目设置页「工作区与容器」组的「团队默认设置」可改），再缺省 `main`；它可以是本地分支，也可以是 `origin/<b>`。工作项也可以有自己的基线（见[工作项](work-items.md)）。
- 新工作项从基线**现在指向的提交**开出（`teamBaseStartPoint`：在项目仓库按名字解析团队基线；自己的基线按全名 `work-item-base.ts:ownBaseStartPoint`），以这个 SHA 建 worktree（不给分支设上游）。服务端不拉取：`origin/<b>` 就是项目仓库上次 fetch 到的样子，要最新由协调者先 `git fetch`（提示词这样写）。解析不出 409 `TEAM_BASE_BRANCH_UNRESOLVED`（`origin/*` 时提示先 fetch）。`work.created` 记 `startFrom`（基线）与 `startCommit`；`work.create` 结果带 `startedFrom {base, commit（12 位）, committedAt}`，`Agent({ isolation })` 的结果说明里也写，协调者能看出起点旧不旧（提交时间读 `team-git.ts:commitTime`：`cat-file commit` 取 committer 行，不跑任何程序）。
- 本地基线落后 origin 的提示（`originAheadOf`）：本地分支只有有人更新它时才动，fetch 不动它，所以走 GitHub PR 的团队若基线是本地 `main`，会一直从旧提交开出。不做迁移、不改起点，只提示：起点是本地分支 `<b>`（叠在别的项分支上的不查）、`refs/remotes/origin/<b>` 存在且起点提交是它的真祖先时，`work.create` 结果多一个 `originAhead {ref: "origin/<b>", commit（12 位）, committedAt, note}`，note 一句话说这一项从落后于 `origin/<b>` 的本地 `<b>` 开出、要从 origin 开出就用 `base: origin/<b>`（创建时给或 `work.update`）；`Agent({ isolation })` 的说明里同样带一句。只做一次 rev-parse、一次 `merge-base --is-ancestor`（前有 `assertTrueHistory`）和一次提交头读取，都走 team-git 的超时与输出上限；检查任何失败都只是不带提示，不影响创建。
- 把基线合进项的分支（P6a 删了 `work.sync` 与 `itemSyncStartPoint`）：由工人在项的 worktree 里用合并提交做（`git merge --no-ff <基线>`；`origin/<b>` 基线先 `git fetch origin` 再 `git merge --no-ff origin/<b>`），不 rebase、不强推；协调者提示词、`Team` 工具描述与依赖提醒（`team-lead.ts:unblockedNote`）都这样写。工人合的 ref 按比较基线的同一规则取（`team-work-start.ts:itemMergeRef`，不跑 git；`compareRefFor` 用它再看 `refs/remotes/origin/<b>` 能否解析）：基线是 `origin/<b>`、或 P3b 前从 `origin/<b>` 开出的旧项（基线 `<b>`、`startFrom: origin/<b>`）合 `origin/<b>`（先 fetch），否则合基线本身，免得把另一边独有的提交算成这一项的。依赖提醒逐项给出各自的命令（`main` 与 `origin/main` 在提醒里算同一基线，但各合各的 ref），`work.list` 在这个 ref 与显示的基线不同时带 `mergeFrom`。服务端不给合并指令、不记事件；P6a 前的 `work.sync` 旧事件照样显示。
- 比较基线（`compareRefFor`：知识检查、评审后提交数、改动路径、大小、diff、重叠、隔离项清理）：基线是 `origin/<b>` 的项、或起点是 `origin/<b>` 的项（P3b 之前 `workStart: remote` 开出的旧项：`startFrom: origin/<基线>`，取最近一条 `work.created` 或 P3a 的 `work.base_changed`），按 `refs/remotes/origin/<b>` 比较（解析得到时）；祖先检测本地基线与它都看；本地基线仍是本地合并（代理的 `git merge`）的目标。改基线（`work.update`）后 `startFrom` 就是新基线。

## 从哪读起
- 合并的提示词：`server/lib/prompts/team-lead.ts`（协调者与工人的「Merging」段），记录：`work-items.ts:reportMerged`。
- `team-work-start.ts`：起点（`teamBaseStartPoint`、`assertStartNotReplaced`）、origin 领先提示（`originAheadOf`）、比较基线（`compareRefFor`、`baseBranchOf`）与工人合基线用的 ref（`itemMergeRef`）。
- 测试：`team-work-start.test.ts`（真实仓库：从本地基线与 `refs/remotes/origin/<b>` 开出都不拉取、起点回显、本地基线落后 origin 时的提示（相等、分叉、origin 基线、没有 origin 分支时不带）、旧 `workStart` 收下即丢且只删旧键时不记 `team.settings`、从 origin 开出的旧项的比较与落地）、`project-teams-work.test.ts`（旧合并与 PR 路由 404、PATCH 丢掉 `teams.github`/`teams.workStart`）。

## 改它时
- 合并的做法改在提示词里，不加服务端合并；新的写 git 与网络 git（拉取、推送）不进服务端，交给代理。

## 相关
- [工作项](work-items.md)：状态机、`markMerged` 唯一写入者、代理合并（`work.merged`）。
- [团队面板与审批](page.md)：「合并」按钮与抽屉。
- [重叠与独占路径](overlap.md)：祖先检测 `mergeIfLanded`。
- [外部进程加固](../../security/hardening.md)：团队 git 的执行加固。
- 历史可信：每次祖先判断（`isAncestor`：`mergeIfLanded`、`reportMerged` 的核对）前先 `assertTrueHistory`——浅克隆或有 `info/grafts` 就拒绝，`TEAM_GIT_HISTORY_ALTERED`（`mergeIfLanded` 不记已合并）。替换引用由团队 git 的 `GIT_NO_REPLACE_OBJECTS=1`（`TRUE_HISTORY_ENV`）忽略；团队也不在被替换的历史上建东西：新建工作项前（起点，`assertStartNotReplaced`）`assertNoReplacedHistory`（`team-git.ts`）若发现某个 `refs/replace/<oid>` 替换了起点历史里的提交、或它文件里的树/blob，就拒绝 `TEAM_GIT_REPLACED_HISTORY`；与之无关的替换不影响。没有替换引用时只是一次 `for-each-ref`；超过 20 个或文件列表超上限则直接拒绝。
