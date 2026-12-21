---
id: collaboration.teams.work-items
title: 工作项
summary: 工作项状态机、Team 工具、worktree 端口、ready 的知识检查、检查提醒、合并判定与清理。
anchors:
  - server/services/teams/work-items.ts
  - server/services/teams/work-item-ports.ts
  - server/services/teams/team-git.ts
  - server/services/teams/team-knowledge.ts
  - server/services/teams/work-item-dependencies.ts
  - server/services/teams/work-item-base.ts
  - server/lib/agent/tools/team.ts
  - server/lib/agent/tools/__tests__/agent-team-worktree.test.ts
  - server/services/teams/__tests__/work-item-lifecycle.test.ts
  - server/services/teams/__tests__/work-item-branch-name.test.ts
  - server/services/teams/__tests__/work-item-knowledge.test.ts
  - server/services/teams/__tests__/team-checkin-brief.test.ts
  - server/services/teams/__tests__/work-item-dependencies.test.ts
keywords:
  - team_work_items
  - team_work_events
  - work.create
  - work.review
  - work.ready
  - work.list
  - work.merged
  - reportMerged
  - TEAM_WORK_ITEM_NOT_IN_BASE
  - detectedBy agent
  - latestPullRequestLinks
  - TEAM_WORK_ITEM_CHANGED
  - TEAM_WORK_ITEM_DIRTY
  - TEAM_WORK_ITEM_HEAD_MOVED
  - TEAM_WORK_ITEM_HEAD_UNAVAILABLE
  - checkKnowledge
  - warnings.knowledge
  - 知识检查
  - TEAM_WORK_ITEM_STATES
  - attachWorker
  - settleIsolatedWorkItem
  - recordWorkEvent
  - confirmedLoss
  - team.checkin
  - work.returned
  - 要求修改
  - Team 工具
  - Agent isolation worktree
  - team_work_item_dependencies
  - dependsOn
  - work.update
  - work.base_changed
  - TEAM_BASE_BRANCH_UNRESOLVED
  - work.dependencies_changed
  - work.unblocked
  - TEAM_WORK_ITEM_NOT_QUEUED
  - TEAM_WORK_ITEM_NOT_STARTED
  - settleFailedStart
  - TEAM_WORK_ITEM_DEPENDENCY_CYCLE
  - TEAM_WORK_ITEM_DEPENDENCY_NOT_FOUND
  - TEAM_WORK_ITEM_DEPENDENCY_GRAPH_TOO_LARGE
  - confirmUnblocks
  - unblockCandidates
  - dependencyPending
  - startFrom
  - team_unblocked
  - 依赖
  - 依赖提醒
status: draft
verified_at: 1f5ef6a8b3d73b7dfb23d3e6561ce3e0231bc841
---
# 工作项

工作项（`team_work_items`）是团队里的一个交付单位：一条分支、一个 worktree、一个状态。协调者经 `Team` 工具推进它，服务端记录和校验。合回基线（P1a 起）由代理用 git/gh 自己做：成员在对话里或用团队面板的「合并」按钮请协调者合并，协调者（或这一项的工人）合并后用 `work.merged` 记一笔，服务端只核对与记录（见下文「代理合并」与[合并工作项与基线配置](merge.md)）。服务端自己的合并与 PR 代码已在 P1b 删除。

## 关键规则
状态与创建（`teams/work-items.ts`）：
- 状态：queued / in_progress / in_review / ready / merged / cancelled（`shared/project-teams.ts:TEAM_WORK_ITEM_STATES`）。
- 看板五列：queued、in_progress、review（含 in_review 与 ready）、done（merged）、cancelled。
- `work.create`：
  - 先经现有 narrator worktree 创建通道建分支 `team/<slug>-<id 哈希 8 位>` 与 worktree，从基线此刻指向的提交开出（`team-work-start.ts:teamBaseStartPoint`，传那个提交；服务端不拉取，`origin/<b>` 就是上次 fetch 到的；见[合并工作项与基线配置](merge.md)），`work.created` 记 `startFrom` 与 `startCommit`，结果回显起点提交与其提交时间（`startedFrom`），起点是落后于 `origin/<b>` 的本地 `<b>` 时另带 `originAhead` 提示（见[合并工作项与基线配置](merge.md)）；行的 `base_ref` 是这一项的基线：默认团队基线，协调者可用 `base` 另指（见下文「自己的基线」）；
  - slug 只取 ASCII 单词（`workBranchSlug`：NFKD 去重音、全角折半，其余文字不音译，最多 40 字符），先取协调者给的 `branchHint`，再取标题，都没有就是 `work`；全 ASCII 是为了过 `gitBranchName`、worktree 服务的 ref 检查和 `git check-ref-format`，哈希保证唯一。`Agent({ isolation })` 的标题没有 ASCII 单词时用 description 当 hint。已有分支不改名；
  - 再写行与 `work.created` 事件，初始 `queued`。行指向的 worktree 资源按这次创建请求找（属主是团队、设备 `local`、`create_request_id` 为 `team-<项 id>`，`recordedWorktree`），找不到才按端口回报的路径原样比较，所以回报路径与登记路径写法不同（Windows 上 Git 的 `D:/a/b` 与原生 `D:\a\b`、末尾分隔符）也不会报 `TEAM_WORKTREE_UNRECORDED`；`work.created` 的 `worktree` 与之后的 git 读都用登记的写法；
  - 接管没记上的 worktree（`orphanWorktreeFor`）：建之前先看本团队有没有就绪满 1 分钟、由 `team-<id>` 请求建出、却没有任何工作项指向的 worktree 资源（最多看最近 20 个）；若它正是这次新建会得到的样子：检出的就是这个 id 加上这次的标题（与 `branchHint`）算出的分支（`team-git.ts:checkedOutBranch`，别的分支或游离 HEAD 指着同一提交都不算），HEAD 就是这次的起点提交，且没有未提交改动，就不再建，直接用旧 id、旧分支与那个资源写行，`work.created` 带 `adopted: true`；与新建相比只差项 id（保留旧 id，分支名里的哈希才对得上）。用来收回旧版本在 Windows 上报 `TEAM_WORKTREE_UNRECORDED` 后留下的 worktree：同一标题再建一次就接上，不再多留一个；标题算出的分支不同、基线已移动、分支上有了提交或改动，就照常新建。
- `Agent({ isolation: "worktree" })` 建的是 kind=`isolated` 的项，初始 `in_progress`。子代理结束或启动失败时，`settleItem` 只以创建人身份处理该项：基线必须可解析，HEAD 仍是从 `work.created` 读出的起点，基线外提交为零，没有未提交改动，分支、工作项、登记世代及创建请求均匹配，才可走统一删除通道。仅此项可豁免未结束检查，依赖最多是本项已停下的工人；有额外确认或不满足自动删除条件则保留，不强删。`settlingItemId` 随绑定的版本写进退役记录。正常完成和崩溃对账共用 `finishRetirement`：仅对版本仍精确匹配且原关联已清空的隔离项，由 `finishIsolatedWorkItemRetirement` 在删除退役记录的同一事务里取消工作项、释放独占路径锁并写 `work.cleanup` 与 `work.cancelled`；任何一步失败都保留待收尾记录，不重复删除 Git 工作树。
- 自己的基线（P3a，`teams/work-item-base.ts`）：`work.create` 与 `Agent({ isolation: "worktree" })` 可带 `base`（`Agent` 不带 `isolation` 时给 `base` 直接报错）。只收分支（`parseItemBase`）：本地分支、`origin/<分支>` 或别的工作项的 `team/…` 分支；`refs/heads/X` 读作 `X`，`refs/remotes/origin/X` 读作 `origin/X`；`origin/X` 永远是 origin 的分支，名字本身以 `origin/` 开头的本地分支（`refs/heads/origin/X`）400，选择器也不列；`HEAD`、`FETCH_HEAD` 等 `*_HEAD`、40/64 位提交 id、`refs/tags/…` 与其它 ref 400。与团队基线不同时按完整 ref（`refs/heads/<b>` 或 `refs/remotes/origin/<b>`，`itemBaseRef`）在项目仓库 `resolveCommit`，所以同名的 tag 顶替不了分支；解析不出 409 `TEAM_BASE_BRANCH_UNRESOLVED`（`origin/*` 的消息提示先 `git fetch origin`），不建 worktree。写入 `base_ref`；`work.created` 记 `ownBase`（`base` 与团队基线不同才算自己的）。有自己基线的项从那条分支此刻的提交开出（`ownBaseStartPoint`，从不拉取，由协调者先 fetch），与用团队基线的项一样。
  - 叠放：基线是本团队另一项的分支（`workItemOnBranch`，只认 `team/` 前缀）且那一项没结束、本项不是 isolated 时，自动把那一项加进 `dependsOn`（照样查上限与环），这次 `work.dependencies_changed` 记 `autoAdded`（协调者之后给出的整组里留着它，哪怕与已存的相同，也记一条 `claimOnly` 的 `work.dependencies_changed` 把它变成协调者自己的；`recordUnblocked` 判「上次依赖变更」时跳过 `claimOnly`），`work.created` 记 `stackedOn`。被叠的项合并时（`markMerged` 同事务 `itemsStackedOn`：本团队 `base_ref` 是它分支的、没结束的项，最多 20），说明里另列这些项（不管它们还在等什么依赖，isolated 的也列），每项给出 `work.update { item, base: <它合进的分支> }` 再让工人 `git merge` 的指令；已在「不再等待」列表里的只列一次（`deliverUnblockedNotes` 的 `stacked`）。
  - `work.update`（`updateWorkItem`）可同时带 `dependsOn` 与 `base`，全有或全无：先在事务外解析基线（git），再在一个事务里写依赖与基线，基线被拒时依赖不变。改基线对任何没结束的项都能做，只改记录（不动 worktree），同时清掉存的改动路径（`changed_paths_*`）并让项目的重叠索引失效，记 `work.base_changed`（`from/to/ownBase/startFrom/stackedOn?`；`startFrom` 是此后的比较起点，就是新基线本身，`compareRefFor` 读最近一条 `work.created`/`work.base_changed` 的 `startFrom`，所以从 `origin/release` 改到本地 `release` 后不再和落后的 origin 比），结果让协调者把 `git merge --no-ff <新基线>` 交给工人；已结束 409 `TEAM_WORK_ITEM_FINISHED`，基线是自己的分支 400，相同不记。指向别的项分支同样自动加依赖（已开始的项也加，这是它唯一加依赖的路），成环 409 `TEAM_WORK_ITEM_DEPENDENCY_CYCLE`。离开叠放的分支时去掉那次叠放自动加的依赖（`stackingDependencyOf`：只有依赖最近一次变更就是那次带 `autoAdded` 的写入才算；协调者自己列的、或之后重新整组设置过的都不去掉；同一请求带了 `dependsOn` 就以它为准）。团队默认基线只由人在团队设置里改。所有比较（diff、改动路径、ready、祖先检测、合并核对）本来就读 `item.baseRef ?? team.baseBranch`。后台一轮在改基线期间：存改动路径时带列出时的 `base_ref` 作条件（`storeChangedPaths` 的 `expectedBaseRef`），祖先检测把 `base_ref` 与状态、head、`updated_at` 一起读成快照，与列出时不同就本轮跳过，`markMerged` 在事务里再核对 `base_ref`（`expectedBaseRef`），不会拿旧基线判定新版本已合并。
- 第一层子代理经 `attachWorker` 记为工作者，queued 的项随之开始。开始 queued 项的只有协调者自己的 `Agent({ workdir: <它的 worktree> })`（`tools/task.ts` 用 `workItemAtWorktree` 找到还没有工作者的项后在创建钩子里 `attachWorker`；查找先比原样写法和它的真实路径（`realpath`，最多等 2 秒），在文件名不分大小写的平台（Windows、macOS，`platform-path.ts:caseInsensitiveFileNames`）再按折叠大小写的键从本团队的进行中项（最多 500 项）里筛出候选，候选还必须和所给路径是磁盘上同一个目录（`stat` 的 dev 与 inode 相同，最多等 2 秒，拿不准就不算；那两个平台也可能有区分大小写的卷，只差大小写的另一个目录不能被当成这个 worktree），Linux 仍区分大小写；找到后工人在记录的 worktree 路径里跑），没有调度器，也没有任何自动开始。同一个工作者再记一次什么都不变；已有别的工作者（并发的另一次调用先记上）时 409 `TEAM_WORK_ITEM_CHANGED`。创建钩子里的拒绝让这次 `Agent` 调用失败：`subagent-runner.ts` 把还没运行的子代理归档（`archiveUnstartedSubagent`），`task.ts` 再调 `settleFailedStart`；后者不碰已由别的工作者持有的项（不退回队列、不清理 worktree），所以被拒的一方既不会留下没人记录、仍在 worktree 里干活的子代理，也不会动赢的一方的项。

依赖（D，`teams/work-item-dependencies.ts`，表 `team_work_item_dependencies`，迁移 SQLite 0266、PG 0083）：
- 依赖只是**提醒**，不是开始的闸（Q2）：一项列出它要等哪些同团队的项**合并**，随时都可以开始。表的主键 `(item_id, depends_on_item_id)`，另有 `(depends_on_item_id, item_id)` 与 `team_id` 索引；两端都外键到 `team_work_items` 并级联删除，`team_id` 外键到团队（级联）；`check item_id <> depends_on_item_id`。同团队不靠复合外键（PG 转译器不支持复合目标），由服务判定。
- 设置：`Team` 的 `work.create` 与 `work.update` 带 `dependsOn`（工作项 id，不收标题），整组替换（`[]` 清空），最多 `TEAM_WORK_DEPENDENCIES_MAX` = 20（多了 400），重复去掉。只能在项 queued 且没有工作者时改（否则 409 `TEAM_WORK_ITEM_NOT_QUEUED`）；改了（`changed`）就在事务后发 `team:communication_changed` 刷新团队面板。`checkDependencies` 只查四件事：存在、是本团队的项（别的团队的、不存在的都是 404 `TEAM_WORK_ITEM_DEPENDENCY_NOT_FOUND`，不说属于谁）、不是自己、不成环（409 `TEAM_WORK_ITEM_DEPENDENCY_CYCLE`，`details.cycle` 是环路）。另外 `work.create` 不给 kind=`isolated` 的项带 `dependsOn`（400 `VALIDATION_ERROR`：这种项建了就开始，没有可等的；`Agent({ isolation })` 也不传依赖）。已取消的目标、从别的基线建出的目标都能写（跨基线的依赖合并后，工人合进后续项自己的基线也要等那次改动进入那条基线才带得来，提醒里会写明；`base` 是从哪里开分支，`dependsOn` 是谁合并后提醒我，两回事）。查环是从新目标沿已有边广度优先，每层一次 `IN` 索引读，最多访问 500 项，超了 409 `TEAM_WORK_ITEM_DEPENDENCY_GRAPH_TOO_LARGE`。`work.create` 在建 worktree 之前就查，被拒不留 worktree；写入与 `work.dependencies_changed` 事件（`dependsOn/added/removed`）同事务，事务内再查一次。`work.update` 还按「状态 + `updated_at`」条件更新项。
- 什么算还在等：`shared/project-teams.ts:dependencyPending`——除了已结束（`merged`、`cancelled`）的状态都算。`ready` 还在等（分支还没进基线）；已取消的永远不会合并，所以不再等它（面板上划掉显示）。`work.list` 与工具返回的项带 `dependsOn`（id）与 `blockedBy`（还在等的 id，`pendingDependencies`，只作信息），整页一次读（`readDependencies`）。
- 开始：`Agent({ workdir })` 与 `attachWorker` 都不看依赖，未合并的依赖不挡开始，也没有错误码。
- 提醒：`merged` 的唯一写入者 `markMerged` 在同一事务里挑候选（`unblockCandidates`：按反向索引读依赖它、还没结束的项（queued 或已开始，状态在查询里过滤，再取最多 200，超出时记一条警告日志，超出的这次不提醒），留下依赖都不再等的）。事务后 `confirmUnblocks`（同步，不跑 git）逐个在各自的短事务里复读（某一项失败只记日志并跳过，已记下的照样提醒）（还没结束、自上次依赖变更后没记过 `work.unblocked`）后写 `work.unblocked`（system，`detail: { mergedItem, dependsOn }`），同时记下它是否已开始（有工作者或已离开 queued），所以两次合并同时发生也只记一次，依赖改过（`work.dependencies_changed`）后才可能再提醒。记下了任何一项就再发一次 `team:communication_changed` 刷新面板，然后给协调者投**一条**说明列出这次合并放出的全部项（`deliverUnblockedNotes`，来源 `team_unblocked`，`wakeIfIdle`；`createdBy`/执行主体是其中第一项的创建人；按协调者会话的语言，`lib/prompts/team-lead.ts:unblockedNote`：首行「「X」已合并到 <基线>（id）：依赖它的这些工作项不再等待任何依赖」，每项一行，分开「未开工」与「进行中，建议让工人把基线合进来」，最多列 20 项、多的说「另有 N 项」。基线取项的 `base_ref`，为空时取团队当前基线，`unblockCandidates` 在合并事务里一并读出；后续项与合并项的基线不是同一分支（`differentBase`，`origin/main` 与 `main` 算同一条，任一边未知算相同）时，那一行写明它基于哪条基线、合进它自己的基线带不来这次合并、要等这次改动进入那条基线才拿得到，不给合基线的建议（不跑 git 核对可达）。同一基线的项每行带它自己的合基线命令（`team-lead.ts:mergeBaseCommand`：引用写全名 `refs/heads/<b>` / `refs/remotes/origin/<b>`，同名 tag 不会被选中；`--no-ff`，没有自己提交的分支也得到合并提交；引用从不截断，放不下时整行丢掉并计入「另有 N 项」（项行合计上限 8000 字）；引用取 `mergeFrom`，`team-work-start.ts:itemMergeRef`：按这一项的比较基线取，不按合并项的；`git merge --no-ff <基线>`，`origin/<b>` 则 `git fetch origin` 再 `git merge --no-ff origin/<b>`），末尾按需给两类各一句下一步：未开工的在派工人的简报最前面写上先在 worktree 里用合并提交把基线合进来，进行中的需要时让工人这样合，都不 rebase。标题经 `team-coordinator-notes.ts:oneLine` 压成一行，最多 80 字，与重叠提醒相同）。投递经 check-in 的生命周期排空跟踪，失败只记日志，事件照样成立。测试接缝 `setUnblockDeliveryForTests`。合并在哪条 ref（本地基线或 origin）都一样提醒，不再用 git 复核可达；已取消一个依赖不触发提醒（只有合并触发）。不会自动开始。
- 基线：worktree 在 `work.create` 时就从基线当时的提交建出（不拉取），所以依赖合并前建的项分支是旧基线。不挪动建 worktree 的时机：说明和提示词让协调者把「先用合并提交把基线合进来」放在工人简报最前面（P6a 删了 `work.sync`，合基线只由工人在项的 worktree 里用 git 做）。
- `work.cancel` 的结果读依赖它、还没结束的项（`unfinishedDependentsOf`：最多 20，状态在查询里过滤）：仍在排队的列在 `dependents`，提示它们不再等它、看是否还需要它的改动并按需用 `work.update` 处理；其中（含已开始的）因此不再等任何依赖的列在 `waitingForNothing`，下一步文案点名它们（标题与 id），并说明取消不发提醒、只有合并才发。
- 人不能在团队面板上改依赖（这一轮只读展示，见[团队面板与审批](page.md)）。

评审与就绪：
- `work.review` 与 `work.ready` 只收已开始的项：queued 或没有工作者时 409 `TEAM_WORK_ITEM_NOT_STARTED`（否则一次评审会把 queued 项挪出队列，而它还没有工作者）。工作者会话被删（外键置空）的项要先用 `Agent({ workdir })` 派一个新工作者。
- `work.review`（P2 起只是建议性记录）：不改状态，不影响 ready / merged；只更新 `reviewRounds`、`lastReview`，ready 以外的项还更新 `headSha`（ready 项的 `headSha` 是 ready 时钉住的提交，祖先检测靠它，不能被评审改掉）。事件详情记 `round`、`verdict`、`findings`（问题数）、`reviewer`、`head`、`state`（记录时的状态；P2 之前的旧事件是 `from`/`to`，照常显示），以及可选的 `summary`（评审意见原文，trim 后为空不存，最多 `TEAM_REVIEW_SUMMARY_MAX_LENGTH`=1000 字，超出 `recordReview` 抛 ValidationError、工具 schema 先拒；1000 字每字转义成 6 字节也在 8KB 详情上限内），工作项面板按轮显示它（见[团队面板与审批](page.md)）。
- `work.ready` 不要求评审（P2 去掉了 `TEAM_WORK_ITEM_NOT_REVIEWED`）；P2 之前被评审留在 `in_review` 的旧项可以直接 ready。硬门槛只剩：worktree 无未提交改动（否则 409 `TEAM_WORK_ITEM_DIRTY`）、钉住的 head（`HEAD_UNAVAILABLE`/`HEAD_MOVED`）。独占路径不再在 ready 时拿锁（写时锁，见[重叠与独占路径](overlap.md)）。返回 `{ item, commitsSinceReview, warnings }`，`warnings` 为 null 或 `{ knowledge }`。
- `work.ready` 事件除 `head`、`changedPathCount` 外还记 `mergeBase` 与 `diffStat`（钉住 head 时的 `+/-` 与文件数，best-effort，读不出为 null），已合并的项（head 已在基线里）靠它们在团队面板上显示大小和改动文件（代理报告合并时 `work.merged` 记的 `mergeBase` 优先，见下文代理合并）。
- 人要求修改（P6a 起）：服务端没有退回动作（`returnWorkItem`、退回路由、`TEAM_WORK_ITEM_NOT_RETURNABLE` 都删了），团队面板的「要求修改」只以那个人的身份给协调者发一条普通消息（见[团队面板与审批](page.md)），不改状态、不记事件；协调者转给工人，修好后再 `work.ready`。P6a 前的 `work.returned` 旧事件（actor 为那个人，带理由）照样读：评审轮次与动态里显示为人退回的一轮。
- 评审之后的新提交不拦，只在结果里计数。
- DIRTY 之后钉住一个 head 提交（读不出：409 `TEAM_WORK_ITEM_HEAD_UNAVAILABLE`）。知识检查、改动路径（尽力读一次，读不出不拒绝）、评审后提交计数都按它读，记录的 `headSha` 与 `work.ready` 事件的 `head` 也是它。按别的提交读出的改动路径算读不出。
- 知识检查排在钉住 head 之后（`teams/team-knowledge.ts:checkKnowledge`，只给提醒），见下一节。
- 写行前最后一次 await 再读 HEAD，不等于钉住的提交（工作者期间又提交了，或读不出）就 409 `TEAM_WORK_ITEM_HEAD_MOVED`，什么都不记；之后到事务结束是同步的。没有知识树的仓库也一样。

`work.ready` 的知识检查（`teams/team-knowledge.ts:checkKnowledge`，规则本身在 `shared/knowledge-tree.ts`，与 `scripts/knowledge.ts` 同一份；P2 起只提醒、不拒绝，从不抛错）：
- 先按确切路径查钉住的提交里的 `knowledge/index.md`（`team-git.ts:treeEntry`，`ls-tree` 不带 `-r`），不是普通文件 blob（模式 100644/100755）就整个跳过，不列 `knowledge/`；所以没有标记的大 `knowledge/` 不会撞列表上限。
- 改动路径：合并基（基线提交与钉住的 head）→ head 的 `diff --name-status --no-renames`，改名两边都算；状态 `A` 的算新增，改名的新路径也是（`team-git.ts:branchFileChanges`）。
- 节点是钉住的提交里 `knowledge/` 下除 `README.md` 外的 `.md` 普通文件（模式 100644/100755，符号链接与子模块不读）。`treeBlobs`（`ls-tree -r -l`）列出 blob id 与大小，个数与字节上限按列出的大小在读任何内容之前判定；再经 `readBlob`（`cat-file blob`，16 个并发，读到大小 +1 字节即停，长度不符即失败）从 git 对象读，不读 worktree 文件。没有节点头部的文件跳过。
- 某节点的锚点命中改动路径、而节点文件本身不在改动路径里，就要更新；改了节点文件就算，哪怕只改 `verified_at`。
- 分支新增的源文件（`server/`、`frontend/`、`shared/` 下的 `.ts/.tsx/.go`，排除测试等，同工具）没有任何节点锚定，就是缺口；只看新增，不看修改。宽锚点也算覆盖（`coverage` 不算）。
- 有要更新的节点或缺口：照样标为 ready，结果带 `warnings.knowledge`，结构为 `head`、`mergeBase`、`nodes`（最多 20 个，每个 `{ file, files, moreFiles }`，`files` 最多 10 个）、`moreNodes`、`uncovered`（最多 20 个）、`moreUncovered`（`KnowledgeStaleDetails`）。`Team` 工具的 `note` 让协调者把工人派回去更新节点（或核对后只改 `verified_at`）、给新文件加锚点、提交后再 ready 一次。
- 检查跑不了时既不提醒也不拒绝（`{ checked: false, unavailable }`，只记一条 info 日志），绝不当成「没有缺口」。情形：
  - 基线解析不出或与分支无共同历史；
  - git 失败（含节点 blob 读不出），或 diff 列表超 1MB、`ls-tree` 列表超 512KB；
  - 节点文件超 2000 个或合计超 8MiB（按列出的大小，读之前判定，消息点名越线的文件）；
  - 节点 blob 是 Git LFS 指针（以 `version https://git-lfs.github.com/spec/v1` 开头）：读不到真实锚点，不运行仓库过滤器去还原，直接判失败；
  - （改动 + 新增路径数）×（目录与 glob 锚点数）超过 25 万次匹配（同步匹配，上限按不明显阻塞事件循环取）。
- 测试直接调 `checkKnowledge` 断言跑不了时的原因（`work-item-knowledge.test.ts`）。

代理合并（P1a，`work-items.ts:reportMerged`）：
- `Team({ action: "work.merged", item, commit?, pr? })`，只有团队协调者（`requireCoordinatedTeam`，别的会话 403 `TEAM_COORDINATOR_REQUIRED`），任何未结束状态都可以（queued / in_progress / in_review / ready）；已结束的 409。
- `commit` 是 7–64 位十六进制（否则 400），缺省为分支尖端 `refs/heads/<分支>`；`pr` 是正整数、`#17`/`17`，或不超过 300 字、不带凭据的 http(s) 链接（从 `/pull/<n>` 取编号），只记录。
- 服务端在项目仓库（`projects.git_path`，没有就用工作项 worktree）用只读 `team-git.ts`（60s 超时、1MB 上限，不在事务里）解析提交，依次看它是不是 `refs/heads/<基线>`、`refs/remotes/origin/<基线>` 的祖先（`isAncestor`，先做浅克隆/grafts 检查）。都不是（或提交在仓库里解析不出）：409 `TEAM_WORK_ITEM_NOT_IN_BASE`，消息让代理先在项目仓库 `git fetch origin`，squash 合并就传 squash 出来的提交。提交是工作项创建时分支就已有的（`work.created` 的 `head` 的祖先或它本身，`itemStartHead`；没记录就不查）也是同一个 409：没有自己提交的分支尖端、写错的工作项 id、基线本身都「在基线里」，但不是这一项的工作。服务端不拉取、不跑 gh。
- 通过后 `markMerged`（head 记分支尖端，base 记命中的 ref 的提交），事件 `work.merged` 详情 `{ detectedBy: "agent", commit, baseRef, mergeBase?, pr?, url? }`。`mergeBase` 是比较点（`landedMergeBase`，写入前、事务外、git 有界）：在最多 4 个候选里取最新的那个，它们都代表「基线里已有的东西」。候选：`landing`——按落地方式推出：`commit` 不含尖端（squash/rebase）取二者的 merge-base；尖端经 merge 落地，在 `commit`（是尖端时用命中的基线 ref）的第一父链上找带进尖端的提交（`team-git.ts:firstParentLanding`），取尖端与它第一父（落地前的基线）的 merge-base；快进推不出。`ready`——最新 `work.ready` 的 `mergeBase`，仅当它的 head 就是尖端。`start`——`itemStartHead`。`sync`——最新 `work.sync` 的 `baseSha`（P6a 前的旧事件，之后不再写）。选法：丢掉不是尖端祖先（或就是尖端）的；某个候选让其余都是它的祖先就选它（`merge-base --is-ancestor` 两两比较，最多十几次）；互不包含时（本地基线与 origin 已分叉）取 landing——它是按实际落地目标核实出来的——landing 推不出才取 ready；一个都没有就不记。`start`、`sync` 只是下界：代理用 git 把基线合进分支不会留下记录，所以只由它们胜出时，还要尖端自它以来没从第一父链之外带进提交（`takesInSince`：`rev-list --count tip --not X` 与加 `--first-parent` 的计数相等；合进 X 本身不算），否则不记。已知局限：先把工作分支快进到更新的基线、再做第一个提交，然后快进落地或合进落后的基线，又没有同尖端的 ready 快照——没有任何记录能看出那次快进，起点仍会胜出，抽屉会把起点到新基线之间的改动算进来；有同尖端 ready 快照、或在已含新基线的基线上 merge/squash 落地时不受影响。推不出或读 git 失败就不记，抽屉回退到 ready 快照，没有就不显示文件——不把别人改的文件算成这一项的。抽屉的文件列表、大小和单文件 diff：`team-work-view.ts:readyFacts` 先看带 `head` + `mergeBase` 的最新 `work.merged`，再看 `work.ready`。读 git 期间项变了：409 `TEAM_WORK_ITEM_CHANGED`；但若这期间后台祖先检测已把它记为 merged，就直接返回那个 merged 项，不报错。`pr` 的编号从 1 起（`#0` 400）。
- 有意放宽：squash 提交只核对「在基线里」，证明不了内容就是这一项的。
- `work.list` 的未结束项与团队状态行带服务端以前为它开过的最新 PR（`latestPullRequestLinks`：每项一次有上限的 `(work_item_id, created_at)` 索引读，最新 20 条 `work.pr_opened`/`work.pr_closed`，取最新一条有效的 `work.pr_opened`，再按仓库 + 编号看它之后有没有更新的 `work.pr_closed`（PR 在 GitHub 上关闭或改了目标）——关了就不给，之后记过重新打开的照给；最多 30 项，只收 http(s)、≤300 字；这些事件 P1b 起不再写，只读旧行），协调者用 gh 接着处理那个 PR。

清理、并发：
- 合基线（P6a 删了 `work.sync`）：服务端不在工作项分支上合并，也不再给合并指令；由工人在项的 worktree 里用合并提交把基线合进来（`git merge --no-ff <基线>`，`origin/<b>` 基线先 `git fetch origin`），不用 rebase。P6a 前的 `work.sync` 旧事件照样显示，`landedMergeBase` 仍读它们的 `baseSha` 作比较点候选。
- 服务端从不删分支、不自己跑 `git worktree`：创建与清理都走现有 worktree 服务（`work-item-ports.ts`）。
- `cleanup` 只处理本团队已合并或已取消的工作项，永远保留分支。`resolveTeamCleanupTarget` 从 `item` 查本团队的项目、工作项版本和本机 ready 登记，核对协调者与创建请求 `team-<itemId>`，不信任工具输入的路径。`matchesCleanupTarget` 要求 Git 实际检出的完整分支就是记录中的 `refs/heads/<branchName>`，缺失、游离或换到同提交的其他分支均不允许 Team 清理。工具异步解析执行人后先用授权票据的 `assertTeamTarget` 核对最初快照，`assertTeamCleanupTarget` 再在锁中复核工作项、工作者、登记世代与路径；撤登记后只接受原工作项版本的外键已被置空，不在结果写入时清掉后来新绑的关联。
- 授权由执行上下文传到 `work-item-ports.ts`，把审批的计划摘要与 `assertFinalExecutionPermission` 连同目标复核交给[统一删除通道](../../git/worktrees.md)。强制清理必须是本人授权，`confirmedLoss` 的 HEAD、未提交数、仅游离 HEAD 可达的提交数和 `digest` 都要与当前计划一致；有忽略项或隐藏修改须由人去界面检查，不能用 `force` 跳过。模型只收到必要的结果与计数，不转发计划里的其他会话信息或忽略文件名。
- 更新是乐观并发：按「状态 + `updated_at`」条件更新，对不上就 409 `TEAM_WORK_ITEM_CHANGED`。
- 进入 merged/cancelled 时（`updateItem`）同事务释放该项工人持有的独占路径锁（`releasePathLocksOfFinishedWork`，记 `lock.released`、原因 `work_finished`）；工人在团队里还有别的未完成项时不释放。
- `merged` 有两个来源（P1b 删了服务端的本地合并与 PR 合并；旧事件的 `detectedBy: "local_merge"` / `"pull_request"` 照样显示），都经同一个写入者 `markMerged`（事务内核对状态、head、`updated_at`、团队活跃，同事务释放工人的独占路径锁并挑出依赖它、待提醒的项，之后不可逆；默认只收 ready，`anyLiveState` 时任何未结束状态都收）：
  - 代理合并（`reportMerged`，`Team` 的 `work.merged`，`detectedBy: "agent"`，actor 为协调者，见下文「代理合并」）；
  - 祖先检测（`markMergedByAncestry`，`detectedBy: "ancestry"`，system；`ready` 项的记录 head 已在本地基线或 `refs/remotes/origin/<基线>` 内，squash/rebase 合并检测不到）。
- 基线或起点为 `origin/<基线>` 的项（起点见 `work.created` 的 `startFrom`；P3b 前 `workStart: remote` 开出的旧项）在 ready 的知识检查、评审后提交数与改动路径里按 `refs/remotes/origin/<基线>` 比较（`team-work-start.ts:compareRefFor`）。隔离项收尾用 `itemMergeRef` + `itemBaseRef` 解析完整基线 ref，读不出则保留，不以 HEAD 代替基线。

事件与 check-in：
- 每次状态变更、评审、清理、check-in 都追加一行 `team_work_events`（`recordWorkEvent`）。actor 为 person / agent / system，详情上限 8KB。
- check-in 是一个团队只保留一个的定时唤醒（5 分钟到 1 天），记为 `team.checkin` 事件，重启与取消归档时重新装填。
- 服务端读 git 只经 `teams/team-git.ts`：禁用 hook、fsmonitor、外部 diff/textconv、写 index，读上限沿用 `gitService`（60s、1MB；`readBlob` 按 blob 大小限输出）。`changedPaths`、`branchFileChanges`、`treeEntry`、`treeBlobs`、`readBlob`、`mergeBase`、`numstat`（`diff --numstat --no-relative -z`，路径总是相对仓库根，512KB 上限，超出标 `truncated`）、`fileDiff`（单个从仓库根算起的字面路径 `:(top,literal)` 的 `diff -U3 --no-relative`，git 在子目录里跑也一样，经 `stdoutStream` 读到上限 +1 字节即停）只读提交与对象，不读工作区；前两者可传入钉住的提交。团队面板的大小、工作项详情与 diff 都经它们（`team-work-view.ts`）。同一文件的 `isGitWorkTree`（10s 超时）供建团队和 `resolve-directory` 判断项目目录是否 git 工作树。

`Team` 工具（`server/lib/agent/tools/team.ts`，仅 team trait 会话提供）：
- 动作：work.list/create/update/review/ready/merged/cancel、brief、checkin、cleanup、lock.assign/release/status（P6a 删了 `work.sync` 与 `decision`，传入按未知动作返回工具错误 `INVALID_ARGUMENT`，并在 `nextAction` 说改用什么（让工人 git merge --no-ff 基线 / 写进汇报）；旧的 `team.decision`、`work.sync` 事件照样显示）；`work.list` 最多 30 项，未结束的项在工人合基线用的 ref 与显示的基线不同时带 `mergeFrom`（如 P3b 前从 origin 开出的旧项为 `origin/<b>`；每项至多一次索引读事件）。`work.update` 改依赖（`dependsOn`）和/或基线（`base`），一次写入，两者都没给 400 `INVALID_ARGUMENT`，是写动作；`work.merged` 是记账动作。
- 工具描述与协调者提示词（`lib/prompts/team-lead.ts` 中英文）写了 ready 的条件与 `warnings.knowledge`、评审是建议、`work.merged` 的用法；提示词还让协调者在仓库有 `knowledge/` 时，在工作者简报里要求完成前跑 `bun scripts/knowledge.ts affected` 并更新列出的节点。团队的每个子代理（两层）在自己的提示词后都有一段固定的「团队工作规则」（范围、测试与知识树、git 安全、合并、评审的阻塞定义），团队简报有内容时跟在后面（`getTeamBriefSection`，见[协调者](coordinator.md)）。
- 权限逐动作判定（`narrator-permission.ts`）：`cleanup` 不走团队记账的放行分支，而和 `RemoveWorktree` 共用删除策略。硬拒绝优先；协调者有绕过或精确的完整授权且工作树空闲、无损失时可直接执行。否则按模式要求本人审批或拒绝；`force` 不能自动批准。

## 从哪读起
- `teams/work-items.ts`：生命周期、check-in、合并判定。
- `teams/work-item-ports.ts`：与 worktree 服务的端口；`teams/team-git.ts`：只读 git。
- `teams/team-knowledge.ts`：ready 的知识检查与它的上限。
- `teams/work-item-dependencies.ts`：依赖的读写、查环、合并后的提醒（候选、只记一次、一条说明）。
- 测试：`work-item-lifecycle.test.ts`、`work-item-knowledge.test.ts`、`team-checkin-brief.test.ts`、`work-item-dependencies.test.ts`（设置/清空、各拒绝码、已取消与跨基线的目标能写、依赖未合并照样开工、未开始的项不能评审或就绪、刷新事件、一次合并一条说明并列出进行中的项、只记一次与依赖变更后再提醒、某一项记录失败不丢其余项的提醒、不被已结束的项挤掉、已取消的依赖不再等且 `work.cancel` 点名因此不再等的项）；`tools/__tests__/agent-team-worktree.test.ts` 覆盖 Agent 进依赖未合并的项照样开工（含 worktree 的另一种写法：符号链接、大小写）和创建钩子里被拒的记录（别的工作者先记上；查完后才加的依赖不拒）；其中 「P3a: a work item's own base」 钉着 `base` 的解析与拒绝（`HEAD`、`FETCH_HEAD`、提交 id、tag、别的 ref；`refs/heads/` 读作分支并能叠放）、团队从 origin 开始时仅本地有的分支作基线照样建、叠在别的项分支上的起点与自动依赖（isolated 不加依赖）、合并说明列出所有叠在它分支上的项（含 isolated 与还在等别的依赖的，只列一次）、`work.update` 改基线（只改记录、已开始也能改、成环/自身分支/已结束的拒绝、与 `dependsOn` 同时给时全有或全无、离开叠放分支只去掉自动加的依赖）；同一文件的「P6a: removed Team actions」钉着 `work.sync`、`decision` 按未知动作拒绝（`nextAction` 说改用什么，别的未知动作没有）、不写事件、不动分支，工具描述只说用合并提交合基线；`work-item-dependencies.test.ts` 还钉着混合 `main` / `origin/main` 与 P3b 前从 origin 开出的依赖项各拿到自己的命令、`work.list` 只在不同于显示的基线时带 `mergeFrom`；`team-work-start.test.ts` 钉着合并只在本地基线、团队从 origin 开始时也提醒，以及代理 squash 合并的提醒。

## 改它时
- 加一个 `Team` 工具动作：`shared/project-teams.ts:TEAM_TOOL_ACTIONS`、`tools/team.ts` 的参数与分发、`narrator-permission.ts` 的逐动作分类（`isTeamReadAction`/`isTeamCleanupCall`，漏了会被当成写动作或绕过批准）、`team-status.ts` 与前端 `team-page-model.ts` 里对事件种类的文案。
- 加工作项状态或事件种类：`TEAM_WORK_ITEM_STATES`/`TeamWorkEventKind`、表上的 check 约束（SQLite 与 `drizzle-postgres` 两边，`team-tables-contract.test.ts` 会失败）、看板列映射 `TEAM_BOARD_COLUMN_STATES`。
- 加 ready 的前置条件：保持顺序（DIRTY → 钉住 head → 知识检查（只提醒）→ 复核 HEAD），新读的 git 都按钉住的 head 读，同步 `tools/team.ts` 的工具描述与 `team-lead.ts` 中英文提示词。
- 改知识检查的判定（锚点、源文件规则）改 `shared/knowledge-tree.ts`，工具与 ready 一起变；`tests/shared/knowledge-tree.test.ts`、`tests/scripts/knowledge.test.ts`、`work-item-knowledge.test.ts` 会拦。检查跑不了时只能不提醒，不能报「没有缺口」。
- 加别的写 `merged` 的路径：经 `markMerged`（它同事务挑候选 `unblockCandidates`，事务后 `confirmUnblocks` 记事件并投递说明），不要另写，否则依赖它的项等不到提醒。
- 依赖规则（什么算还在等）只在 `shared/project-teams.ts:dependencyPending`，前端行文案与抽屉（`pendingDependencies`）、`blockedBy` 与服务端提醒共用。不要再加开始的闸：依赖只是提醒（Q2）。
- 不变量：服务端不在工作项的 worktree 里写 git、`work.merged` 只读核对不写任何 ref、不删分支、不直接跑 `git worktree`；worktree 里的读只经 `team-git.ts`，服务端不跑写 git 或网络 git（拉取交给协调者）；状态更新必须带「状态 + `updated_at`」条件。

## 相关
- [团队与成员](records.md)：删除团队前对未收尾工作项的检查。
- [协调者](coordinator.md)：`team_status` 行里的工作项摘要。
- [仓库知识树](../../kb/repo-knowledge.md)：ready 检查所依据的节点与锚点约定。
