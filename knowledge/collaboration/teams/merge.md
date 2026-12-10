---
id: collaboration.teams.merge
title: 合并工作项与基线配置
summary: 合并由代理用 git/gh 完成、服务端只核对与记录（P1a，`work.merged`）；退役中的服务端合并（本地合并、准备好等人快进、origin 在 GitHub 上时走 PR）；origin 在哪（含 gh 探测）；新工作项从 origin/<基线> 还是本地基线开始。
anchors:
  - server/services/teams/team-merge.ts
  - server/services/teams/team-merge-guard.ts
  - server/services/teams/team-git-write.ts
  - server/services/teams/team-hosting.ts
  - server/services/teams/team-work-start.ts
  - frontend/components/teams/TeamMerge.tsx
  - server/services/teams/__tests__/team-merge-local.test.ts
  - server/services/teams/__tests__/team-git-write.test.ts
  - server/services/teams/__tests__/team-work-start.test.ts
keywords:
  - work.merged
  - 请协调者合并
  - MergeRequestButton
  - 合并到
  - 在该目录中快进
  - 重新准备
  - work/:itemId/merge
  - work/:itemId/merge/fast-forward
  - work.merge_requested
  - work.merge_failed
  - work.merge_prepared
  - local_merge
  - refs/narrafork/team-merges
  - TEAM_WORK_ITEM_MERGING
  - TEAM_WORK_ITEM_NOT_READY
  - TEAM_WORK_ITEM_WORKER_RUNNING
  - TEAM_WORK_ITEM_HEAD_UNAVAILABLE
  - gh_missing
  - gh_logged_out
  - gh_no_permission
  - TEAM_MERGE_BASE_REMOTE
  - TEAM_MERGE_BASE_MOVED
  - TEAM_MERGE_NOT_PREPARED
  - TEAM_MERGE_STALE
  - TEAM_MERGE_CHECKOUT_BLOCKED
  - TEAM_MERGE_CHECKOUT_BUSY
  - TEAM_MERGE_FAST_FORWARD_REFUSED
  - TEAM_MERGE_GIT_TOO_OLD
  - TEAM_MERGE_IDENTITY_UNKNOWN
  - TEAM_WORK_START_UNAVAILABLE
  - team_merge
  - workStart
  - workStartDefault
  - merge-tree
  - GitHub Enterprise
  - TEAM_MERGE_FAST_FORWARD_INCOMPLETE
  - TEAM_MERGE_HOSTING_UNKNOWN
  - TEAM_MERGE_TIMEOUT
  - TEAM_REMOTE_CONFIG_UNSAFE
  - fastForwardFailure
  - compareRefFor
  - baseBranchOf
  - assertTipStill
  - GIT_TOO_OLD_FOR_PARTIAL_CLONE
status: draft
verified_at: db39c51fd4170e3d89f6115c36ec0ef6d6f45b49
---
# 合并工作项与基线配置

**P1a 起合并交给代理。** 成员在对话里，或点团队面板的「合并」（`TeamMergeRequest.tsx`，「等你处理」卡片与抽屉底栏，见[团队面板与审批](page.md)），请协调者合并；协调者（或这一项的工人）按提示词在工作项 worktree 里用合并提交把基线合进来（走 PR 时 `git fetch origin` 后 `git merge origin/<基线>`——fetch 不移动本地基线；本地合并时 `git merge <基线>`）、解冲突、跑检查、提交；origin 在 GitHub 上时 `git push -u origin <分支>` → `gh pr create --base <基线>` → 看检查 → `gh pr merge`；没有远端或人要求本地合并时，只有基线所在检出干净且就在基线上才在那里 `git merge --no-ff <分支>`，否则停下问人；最后 `Team({ action: "work.merged", item, commit?, pr? })`，服务端核对提交在本地基线或 `origin/<基线>` 里后经 `markMerged` 记下（`detectedBy: "agent"`，见[工作项](work-items.md)「代理合并」）。安全规则在协调者与工人提示词里（不碰任何人未提交的内容、不 stash/reset、不强推、不删分支、合并前检出必须干净），强推与删分支另有通用危险判定兜底。

下文的服务端合并（路由、任务表、本地合并、快进、`TeamMerge.tsx`）在 P1a 里没有删，但面板上已没有入口、没有正常路径调用它；P1b 删除。祖先检测（`team-overlap.ts:mergeIfLanded`）照旧。基线与起点模式（本节末）不受影响。

（P1a 之前）可合并（`ready`）的工作项由成员在团队面板上点「合并到 {{base}}」合回基线。硬约束：不妨碍任何人的工作——不切分支、不碰任何工作区和 index、不在任何检出里留下合并或冲突状态、不对被检出的基线 `update-ref`、不拿任何锁挡别的会话。origin 在 GitHub 上时同一个按钮走 PR 流程（推送分支、发起并在 GitHub 上合并 PR），见 [GitHub PR 流程](pull-requests.md)；gh 不可用时禁用并说明原因，绝不退回本地合并。

## 关键规则
请求（`server/routes/project-teams.ts`，`team-work-view.ts:requestMergeAsPerson`/`requestFastForwardAsPerson`，`team-merge.ts`）：
- `POST …/work/:itemId/merge` 与 `…/merge/fast-forward`：权限同退回（`loadTeamForAccess(…, "write")`，旁观者 403、陌生人 404），另要项目写权限（`routes/project-teams.ts:requireProjectWriteForMerge`：只读项目成员即使有协调者写授权也 403；`canMerge` 同样按项目写权限算，`team-merge.ts:canMergeInProject`）；只做便宜的检查，记 `work.merge_requested`（`detail.job` = `merge` / `fast_forward`），202 返回 `{ itemId, job, phase: "queued" }`。
- 请求就拒的情形（409）：团队归档 `TEAM_ARCHIVED`；不是 ready `TEAM_WORK_ITEM_NOT_READY`；已有任务在跑 `TEAM_WORK_ITEM_MERGING`；工作者 working/waiting `TEAM_WORK_ITEM_WORKER_RUNNING`；缓存的 hosting 是 GitHub 时不做本地合并，改起 PR 任务（gh 不可用时 409 `TEAM_PR_GH_*` / `TEAM_PR_REPO_ARCHIVED`，见 PR 节点）；本地合并时基线像远程跟踪分支（`origin/`、`remotes/`、`refs/remotes/` 开头）`TEAM_MERGE_BASE_REMOTE`；快进时最近结果不是 prepared `TEAM_MERGE_NOT_PREPARED`。
- 任务表在内存（`hotSafe`）：阶段 queued → checking → merging → updating（合并）或 fast_forwarding（快进）。每项一个任务（`team-merge-guard.ts:claimMerging`），每项目一把 `AsyncMutex` 串行（只挡同项目的合并），git 各有超时。总期限 10 分钟（`setMergeDeadlineForTests`）：到点只是 abort 任务的 `AbortSignal`——git 子进程随之被杀，任务在步骤之间、动任何 ref 之前检查它——等任务真的停下后才放守卫和锁，记 `TEAM_MERGE_TIMEOUT`；`fetch . M:refs/heads/<基线>` 之后不再中途放弃，已落地的照常记下。不在任何 SQLite 事务里跑 git。
- 守卫：任务持有期间，退回、协调者的 review / ready / sync / cancel 都 409 `TEAM_WORK_ITEM_MERGING`（`work-items.ts` 各入口 `assertNotMerging`），后台祖先检测跳过它（`team-overlap.ts:mergeIfLanded`）。重启后守卫随任务消失，不留状态列。

本地合并（`runMerge`，git 都经 `team-git-write.ts`，在项目 `gitPath` 里跑）：
- 分支尖端在动基线之前、记下合并之前各再查一次（`assertTipStill`，快进同样）：worker 在这期间的提交让任务失败（`TEAM_WORK_ITEM_HEAD_MOVED`），不动基线；基线已动了也不标合并（祖先检测也要尖端在基线里才认）。测试接缝 `setMergeStepHookForTests`。
- 先复核：团队活跃、项 ready、有记录的分支与 head（否则 `TEAM_WORK_ITEM_HEAD_UNAVAILABLE`）、工作者没在跑、hosting 读得出（`unknown` → `TEAM_MERGE_HOSTING_UNKNOWN`，绝不当作非 GitHub；请求时 hosting 还没读出、任务里读到 GitHub 的，转去 PR 流程，`runMerge` 开头）、git ≥ 2.38（`TEAM_MERGE_GIT_TOO_OLD`）、`refs/heads/<基线>` 存在、分支尖端仍是 ready 时的 head（否则 `TEAM_WORK_ITEM_HEAD_MOVED`）。不重跑知识检查。
- OLD = 基线；head 已在 OLD 里就直接记合并（`alreadyInBase: true`，`mergeCommit: null`）。
- `merge-tree --write-tree -z --name-only --no-messages OLD head`（120s、1MB）：冲突 → `work.merge_failed {code: "conflict", conflicts ≤50, more}`，给协调者 `mergeConflictNote`，什么都没写。
- `commit-tree T -p OLD -p head`（永远是合并提交，消息 `Merge team work item: <标题> (<分支>)`）：身份取点击者的 NarraFork git 身份（`resolveUserGitIdentityEnv`），没有就用主机 system/global 的 `user.*`（`author.*`/`committer.*` 优先，`hostIdentity`），从不用仓库自己配的；都没有 → `TEAM_MERGE_IDENTITY_UNKNOWN`。只有主机的 `commit.gpgsign` 为真才带 `-S`；签名相关键（`gpg.*program`、`gpg.format`、`gpg.ssh.defaultKeyCommand`、`user.signingKey`）仓库自己配的改回主机值或 git 默认值（`signingConfig`）。
- `update-ref refs/narrafork/team-merges/<id> M <读到的旧值或空>` 存住 M（不进 `git branch`，防 gc）。
- `git fetch --no-write-fetch-head --no-tags --no-recurse-submodules --no-auto-maintenance . M:refs/heads/<基线>`：
  - 成功：复核基线 = M（或包含 M），`markMergedByLocalMerge` 记 `work.merged {detectedBy: "local_merge", mergeCommit}`（actor 为点击者，同事务挑出依赖它、待提醒的项），删私有 ref，给协调者 `mergedNote`；
  - 非快进（基线在算的时候动了）：从 OLD 重来一次，再不行 `TEAM_MERGE_BASE_MOVED`；
  - 基线在某个 worktree 被检出（git 拒绝）：记 `work.merge_prepared {mergeCommit, baseSha: OLD, checkedOutAt, head}`，不通知协调者，那个检出原样不动。
- 失败统一记 `work.merge_failed {code, message, job}`（不是 `AppError` 的记 `TEAM_MERGE_FAILED`）；结果事件的时间戳严格晚于请求事件，`readMergeOutcome` 按时间取最新一条（最多看 20 条）：快进的请求与失败不覆盖 prepared，最新的快进失败挂在 prepared 上（`fastForwardFailure {code, message, files, blocker}`），按钮与命令仍在、可以再试。

「在该目录中快进」（`runFastForward`）：
- 私有 ref 仍是 prepared 的 M；基线已含 M（人自己跑了命令）就直接记合并（`fastForwarded: "outside"`）。
- 检出前提（`team-git-write.ts:inspectCheckout`，只读）：检出与项目仓库是同一个公共 git 目录（`rev-parse --git-common-dir`，否则 `other_repository`；抽屉提供快进前也查）、HEAD 在基线上（`not_on_base`）、基线仍是 OLD（否则 `TEAM_MERGE_STALE`，要「重新准备」）、没有进行中的 merge/rebase/cherry-pick/revert/bisect、没有 `index.lock`、检出自己的 local/worktree 配置里没有 filter、`core.hooksPath` 与 `core.worktree`，且 git 的工作区（`rev-parse --show-toplevel`）就是这个目录（`local_config`，只给命令）；不满足 → `TEAM_MERGE_CHECKOUT_BLOCKED`（`detail.blocker`）。那个目录（不含其 `.worktrees/`）里有 working/waiting 或运行时忙的会话、或有后台任务 → `TEAM_MERGE_CHECKOUT_BUSY`；开着的 NarraFork 终端只提醒。这些检查都在下一步的锁里、紧挨着合并做。 会话检查（`checkoutActivity`）先按状态索引读 working/waiting 的会话再按目录筛，加上运行时登记为忙的会话、以及目录下任何会话的后台任务（目录读走读 worker）；任一扫描到上限就算没查完，同样拒绝。
- 在 `worktreeLock.tryAcquire(目录, 500ms)` 里：合并前再确认 HEAD 仍在基线上、分支尖端仍是记录的 head，并紧挨着命令重读检出自己的配置——filter、hooks 目录或 `core.worktree` 一出现就拒绝（`kind: "unsafe"` → `TEAM_MERGE_CHECKOUT_BLOCKED`/`local_config`；不清空 filter，那会让 LFS 之类检出错误），它自己的 diff 驱动清空；然后 `git merge --ff-only --no-edit --no-autostash --no-verify-signatures --no-overwrite-ignore --no-stat <私有 ref>`，命令级覆盖 `merge.autoStash=false`、`merge.verifySignatures=false`、`submodule.recurse=false`、所有 hook 关掉、fsmonitor、外部 diff、自动维护关掉、签名程序只用主机的；主机自己的 filter 照常。被忽略的本地文件永不被同名的跟踪文件覆盖。拿不到锁 `GIT_WORKSPACE_BUSY`；git 拒绝 → `TEAM_MERGE_FAST_FORWARD_REFUSED`，列出文件，什么都没改。合并后核对：没有未合并条目、没有新 stash、HEAD 仍在基线上且正是 M，否则 `TEAM_MERGE_FAST_FORWARD_INCOMPLETE`。成功后记 `work.merged {fastForwarded: "checkout", checkedOutAt}`。
- 抽屉另给可复制的命令 `git -C <目录> merge --ff-only refs/narrafork/team-merges/<id>`（`fastForwardCommand`，路径按需单引号）；人自己跑后祖先检测会标为已合并。

崩溃与清理：
- 基线已动、合并没记下：后台祖先检测（`mergeIfLanded`）或下一次请求（head 已在基线里）补记。
- 私有 ref：每个任务结束后清本项目的、启动 30 秒后清所有有团队的项目的（`pruneStaleMergeRefs`，最多 200 个项目，`main.ts` 的 `startTeamDatabaseMaintenance("merge")`）：项不存在或不再 ready、且不在合并中的就按读到的值删。列出是流式读、一页 1000 个（`listPrivateRefs`，不因字节上限失败），一次最多 20 页；删除每批 200 个走一次 `update-ref --stdin -z` 事务，整批被拒时逐个删。

读模型（`mergeSummaryOf`、`mergeViewOf`）：
- 看板卡片（`team-board.ts:withMerge`，含项目页的 `readReadyItems`）的 ready 项带 `merge: {mode, phase, job, outcome, canMerge, disabledReason}`：不跑 git，读任务表、一条最新结果事件、缓存的 hosting 与 git 版本。任务表（内存，只有在跑的任务）的开始、换阶段、结束，以及 hosting 读完，都不写事件：团队摘要的 `mergeActivity`（`teamMergeActivity`，见[团队面板](page.md)）把它们算进看板签名，前端据此重读卡片，任务在跑时摘要保持 4 秒一轮。
- 抽屉 `work/:itemId` 的 ready 项带 `merge`（再加 `detail` 与 prepared 时的 `fastForward: {available, blocker, runningSessions, terminals, command, files, filesMore}`，检出检查缓存 15 秒）。`files` 是快进会写进那个检出的文件（prepared 的 `baseSha` → M，`numstat`，最多 300，含上游改动，不是评审 diff），确认框列的就是它。`command` 只在检出在基线上时给，有两种写法（`fastForwardCommand`）：sh/Git Bash 的 `[ "$(git --no-replace-objects -C <目录> symbolic-ref --quiet HEAD)" = refs/heads/<基线> ] && git --no-replace-objects -C <目录> merge --ff-only --no-autostash --no-overwrite-ignore <M>`，和 PowerShell 的 `if ((git --no-replace-objects -C '<目录>' symbolic-ref --quiet HEAD) -ceq 'refs/heads/<基线>') { … } else { Write-Error … }`；都比较完整 ref（同名 tag 不会让它跳过），路径各按自己的规则加引号（sh 单引号、`'\''`；PowerShell 单引号串里 `'` 和 U+2018–U+201B 四个排印引号都会结束字符串，所以每个都双写）；路径含换行、NUL 等控制字符或 U+2028/2029 时不给命令，`inspectCheckout` 返回 `unsafe_path`，也不在这里快进；`preferred` 按服务端平台（Windows 先给 PowerShell），抽屉里可以切换；`not_on_base`、`other_repository`、`altered_history`、`stale`、`unreadable`、`unsafe_path` 时为 null，只显示原因。
- 禁用原因按序：`not_ready`、`team_archived`、`merging`、`worker_running`、`checking`（hosting 还在读，或读失败为 `unknown`）；GitHub 模式再看 gh（`ghDisabledReason`：`gh_missing`、`gh_logged_out`、`gh_no_permission`、`gh_repo_archived`、`gh_unavailable`，还没探测为 `checking`），本地模式再看 `base_remote`、`git_too_old`；`canMerge` 还要求调用者是成员且有项目写权限。GitHub 模式的摘要另带 `pr`（`team-pr-state.ts:pullRequestSummary`，只读事件与缓存，不跑 gh）。

基线与新工作的起点（W，`team-work-start.ts`、`team-hosting.ts`）：
- 基线分支按团队存（`project_teams.base_branch`），新团队取项目 `projects.default_branch`（项目设置页「工作区与容器」组的「团队默认设置」可改），再缺省 `main`。
- 起点模式（`TeamWorkStart`）：团队 `settings.workStart`（团队设置里改），否则项目 `chapter_settings.teams.workStart`，否则 origin 在 github.com 上为 `remote`、其余为 `local`。`TeamDetail.workStartDefault` 是团队不设时的值（hosting 未读出时 null）。没有新列。
- `remote`：`git fetch … <origin 的 URL> +refs/heads/<基线>:refs/remotes/origin/<基线>`（`fetchBaseFromOrigin`：按 origin 的 URL 本身拉、不按名字——有几个 `remote.origin.url` 时与 `git fetch origin` 一样取第一个，检查都对它做；URL 按下面「改写只有一条规则」解析，裸名字（没有 `/`、`\`、`:` 与协议，如 `up`）改写后仍是裸名字的按 `./up` 传，仍是相对仓库的路径，不会被当作远程昵称去读 `.git/remotes/`、`.git/branches/` 或同名的 remote；按 URL 拉不读 `remote.origin.*`，所以主机（system/global，从不取仓库的）的 `remote.origin.proxy`、`remote.origin.proxyAuthMethod` 经命令级配置（环境变量，不进 argv）带成 `http.proxy`/`http.proxyAuthMethod` 及针对这个 URL 的 `http.<URL>.*`（压过主机的 `http.<url>.proxy`，与 remote 自己的设置一样）；其他 `remote.origin.*` 不带：`fetch`、`tagOpt`、`prune*`、`uploadpack` 本来就被覆盖，`vcs` 拒绝，`serverOption`、`followRemoteHEAD` 对这次拉取不适用（`fetchSource`）；URL 里的登录拆掉（`splitUrlCredentials`），密码只经环境交给命令级凭据助手（`credentialFromEnvironment`），永不进 git 或 `git-remote-https` 的 argv；ssh/git 等 URL 带密码直接失败；仓库自己的 `url.*.insteadOf` 前缀命中这个 URL（带或不带登录）、或有以它为名的 `remote.<URL>.*`，拒绝 `TEAM_REMOTE_CONFIG_UNSAFE`。只动这一条 refspec：`--refmap=` 不让配置的 `remote.origin.fetch` 映射跟着动、`--no-prune`/`--no-prune-tags` 与 prune 配置关掉，`--upload-pack=git-upload-pack` 写在命令行上；120s），同一仓库与基线同时只跑一次（`fetchOnce`），再以读到的提交建 worktree（传 SHA，不给分支设上游）；拉取失败但远程跟踪 ref 在就用它（事件 `fetched: false`），没有就 409 `TEAM_WORK_START_UNAVAILABLE`，绝不悄悄改用本地基线。`work.created` 记 `startFrom`。 基线写成 `origin/<b>` 或 `refs/remotes/origin/<b>` 的团队（`baseBranchOf`）：`remote` 拉 `<b>` 到 `refs/remotes/origin/<b>`、标签 `origin/<b>`，`local` 按它的提交原样用，本地合并照旧拒绝（`TEAM_MERGE_BASE_REMOTE`）。
- 拉取的凭证与传输只听主机（`networkOverrides`，用 `--show-scope` 读）：凭证助手一旦仓库配了就整表重置再按顺序加回主机的；仓库的其他 `credential.*`、`core.askPass` 取主机值或空（`protectProtocol`、`sanitizePrompt` 取主机值或 true）；`http.*.extraHeader` 同凭证助手：整表重置再加回主机的；仓库的 `http.*` 取主机值，否则 `sslVerify` 为 true、代理为服务端环境的、`extraHeader`/`cookieFile` 为空、`saveCookies` 为 false，其余（如 `sslCAInfo`）拒绝；仓库的 `remote.origin.vcs`、`core.gitProxy`（先匹配的生效，命令级盖不住）、改写 origin URL 的仓库 `url.*.insteadOf` 也拒绝（`TEAM_REMOTE_CONFIG_UNSAFE`，当作拉取失败）。传输只许 https/http/ssh/git/本地路径，`ext::` 永远不许；`remote.origin.uploadpack` 固定、`core.gitProxy` 置空。ssh：服务端环境里运维设的 `GIT_SSH_COMMAND` 优先，只设了 `GIT_SSH` 时把它加引号作为 `GIT_SSH_COMMAND` 传下去，否则主机的 `core.sshCommand`，否则 `ssh -o BatchMode=yes`（`sshSettings`）。
- 起点为 `origin/<基线>` 的项按 `refs/remotes/origin/<基线>` 比较（起点取最近一条 `work.created` 或 P3a 的 `work.base_changed` 的 `startFrom`，改过基线就按新基线；`compareRefFor`：知识检查、评审后提交数、改动路径、大小、diff、重叠、隔离项清理），祖先检测本地基线与它都看；本地基线仍是本地合并的目标。
- `work.sync` 同样按起点模式取要合进来的基线（`origin/<基线>` 或本地基线），指令里写的就是它。
- hosting：origin 从原始配置读（`team-git-write.ts:originTarget`，`--show-scope`）：配置的 `remote.origin.url` 只套主机（system/global）的 `pushInsteadOf`，没有匹配再套 `insteadOf`（最长前缀）；配了 `remote.origin.pushurl`、origin 有多个 URL、或仓库/worktree 自己的 `insteadOf`/`pushInsteadOf` 前缀命中 origin 的 URL，都拒绝 `TEAM_REMOTE_CONFIG_UNSAFE`，hosting 为 `unsafe`（模式按 `checking`，禁用原因 `remote_config_unsafe`，本地合并同样拒绝；60 秒后再读）。不用 git 的 `get-url --push`（它会套仓库自己的 pushurl 与改写）。`resolved` 就是推送时交给 git 的确切参数，与推送、拉取一致。「改写只有一条规则」（`resolveRemoteArgument`，拉取与推送共用）：NarraFork 自己对配置的 `remote.origin.url`（登录在内）做 git 对命名 remote 做的那一次改写（`remote.c:alias_all_urls`：推送先取主机最长匹配的 `pushInsteadOf`，没有再取 `insteadOf`；拉取只取 `insteadOf`；只用 system/global 的规则，仓库/worktree 自己的规则一命中就拒绝），再拆掉登录、裸名字改成 `./<名字>`，得到交给 git 的确切参数；git 不得再改写它——主机规则又命中它时先试保留用户名的形式（`https://user@host/…`，登录里有用户名时），仍命中就拒绝 `TEAM_REMOTE_CONFIG_UNSAFE` 并说明。所以 git 连的就是这个参数：按它设的 `http.<参数>.proxy` 是最具体的匹配，`originTarget().resolved`（PR 的确认比对）也正是它。与 git 一致的细节：显式为空的前缀（`insteadOf =`）匹配任何 URL（最短的匹配；仓库自己的空规则同样拒绝），等长前缀按 `url.<基>` 段首次出现的顺序取第一个（`inGitOrder`）。已知局限：URL 用空用户名带密码（`https://:TOKEN@host/…`）、主机又有规则命中去掉登录后的 URL 时会拒绝——`https://@host/…` 虽然躲得开规则，git 却不会向凭据助手要密码。解析不出可用参数（如主机把别名改写成带密码的 ssh URL）时 hosting 为 `unsafe`，绝不当作非 GitHub。拒绝的消息与键都去掉 URL 里的登录（`UnsafeRemoteConfigError` 构造时 `redactUserinfo`），hosting 的 `unsafe` 带上这句已去敏的话（`message`），409 与 `work.merge_failed` 都用它，并区分是仓库自己的配置还是主机的。仓库自己的改写命中去掉登录后的 URL 同样拒绝。解析 scp / ssh / https（去掉 userinfo，不记日志），主机小写，路径必须正好 owner/repo。github.com（含 www 与 ssh.github.com）按名字算 GitHub；别的主机只有 gh 认识它（`gh auth status --hostname H --json hosts` 列出它，登录与否）才算 GitHub Enterprise，没有 gh 就是其他主机（`resolveHosting`）；老版本 gh 不认 `--json` 时改读 `gh auth status --hostname H` 的文本（`readAuthStatusText`，见 [GitHub PR 流程](pull-requests.md)）。GitHub 再探 gh（`probeGhAccess`：`Bun.which`、`gh --version` 5 秒、`gh auth status` 登录成功、`gh repo view host/owner/repo --json viewerPermission,…` 要 WRITE/MAINTAIN/ADMIN 且未归档），结果放在 hosting 的 `gh` 里，带仓库允许的合并方式（默认的排第一）。读失败是 `unknown`（合并按 `checking` 禁用，绝不退到本地合并；起点默认按本地）。缓存按仓库：成功 5 分钟；失败、或 GitHub 但 gh 用不了，60 秒（主机上 `gh auth login` 后很快生效）；单飞，请求只读缓存（`peekHosting`）。测试接缝 `setHostingSourceForTests`、`setGhProbeForTests`。

前端（`TeamMerge.tsx`，P1a 起没有面板再渲染它，只剩组件测试，P1b 删除；之前是抽屉底栏与「等你处理」卡片共用）：`MergeButton`（合并到 {{base}} → 正在合并… / 正在快进…，prepared 后是「重新准备」，禁用时 tooltip 说原因）；`MergeOutcome`（冲突文件列表与「退回给工作者」，退回理由预填冲突文件最多 20 个；失败原因；prepared 的说明、「在该目录中快进」确认框列出改动文件、可复制命令）。合并任务在跑时抽屉每 1.5 秒重读。

## 从哪读起
- `team-merge.ts`：请求、任务、两条流程、读模型、清理；`team-git-write.ts`：所有写 git 与检出检查。
- `team-work-start.ts` 与 `team-hosting.ts`：起点模式与 origin 判定。
- 测试：`team-git-write.test.ts`（真实仓库：干净合并、冲突上限、合并驱动与 hook 不运行、被检出时拒绝、非快进、签名与身份、只拉远程跟踪 ref）、`team-merge-local.test.ts`（落地、prepared 时人的检出逐字节不变、快进前提、冲突、并发两个合并、工作者提交竞态、守卫、GitHub 拒绝、git 太旧、崩溃按祖先自愈与清理）、`team-work-start.test.ts`、`project-teams-work.test.ts` 的 merge 段。

## 改它时
- 加合并的拒绝码：`team-merge.ts`、`team-page-model.ts:MERGE_ERROR_CODES` 与 en / zh-CN 的 `teams.page.merge.errors.*`（模型测试核对每个原因与阻碍都有文案）。
- 加禁用原因或快进阻碍：`shared/project-teams.ts` 的 `TEAM_MERGE_DISABLED_REASONS` / `TEAM_FAST_FORWARD_BLOCKERS` 与两种语言的文案。
- 新的写 git 只进 `team-git-write.ts`，带超时与输出上限，用 `git-exec-hardening.ts` 的覆盖；不能在任何人的检出里写，除了显式的快进。
- PR 流程在 [GitHub PR 流程](pull-requests.md)：它共用这里的任务表、守卫、锁与 `work.merge_failed`；改任务表或 `jobFacts` 时两条流程都要看。

## 相关
- [GitHub PR 流程](pull-requests.md)：origin 在 GitHub 上时。
- [工作项](work-items.md)：状态机、`markMerged` 唯一写入者、守卫的各入口。
- [团队面板与审批](page.md)：抽屉与「等你处理」。
- [外部进程加固](../../security/hardening.md)：合并驱动、hook 与签名程序的覆盖。
- 历史可信：合并、快进与每次祖先判断（`isAncestor`：`runMerge` 的“已在基线”、`mergeIfLanded`）前先 `assertTrueHistory`——浅克隆或有 `info/grafts` 就拒绝，`TEAM_GIT_HISTORY_ALTERED`（`mergeIfLanded` 不记已合并）；检出检查对此给 `altered_history`。替换引用由团队 git 的 `GIT_NO_REPLACE_OBJECTS=1`（`TRUE_HISTORY_ENV`）忽略，复制的命令也带 `--no-replace-objects`；但团队不在被替换的历史上建东西：`assertNoReplacedHistory`（`team-git.ts`）在合并（基线与工作项头）、快进（合并提交）、检出检查（给 `altered_history`）和新建工作项（起点，`assertStartNotReplaced`）前，若某个 `refs/replace/<oid>` 替换了这些提交历史里的提交、或它们文件里的树/blob，就拒绝 `TEAM_GIT_REPLACED_HISTORY`；与之无关的替换不影响。合并在 `commit-tree` 之后、设私有 ref / 动基线 / 记 prepared 之前，再对生成的合并提交查一次（干净合并可能恰好造出一个被替换的旧树或 blob），失败记 `work.merge_failed`；快进前仍会再查（准备后才加的替换）。没有替换引用时只是一次 `for-each-ref`；超过 20 个或文件列表超上限则直接拒绝。
