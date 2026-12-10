---
id: collaboration.teams.merge
title: 合并工作项与基线配置
summary: 合并由代理用 git/gh 完成、服务端只核对与记录（`work.merged`），面板的「合并」只给协调者发消息；服务端以前开过的 PR 链接如何交给协调者；origin 在哪；新工作项从 origin/<基线> 还是本地基线开始。
anchors:
  - server/services/teams/team-git-write.ts
  - server/services/teams/team-hosting.ts
  - server/services/teams/team-work-start.ts
  - server/services/teams/__tests__/team-git-write.test.ts
  - server/services/teams/__tests__/team-hosting.test.ts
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
  - workStartDefault
  - TEAM_WORK_START_UNAVAILABLE
  - TEAM_REMOTE_CONFIG_UNSAFE
  - GitHub Enterprise
  - compareRefFor
  - baseBranchOf
  - resolveRemoteArgument
  - splitUrlCredentials
  - fetchBaseFromOrigin
  - GIT_TOO_OLD_FOR_PARTIAL_CLONE
status: draft
verified_at: f5628c2f02cfe9e06be996d9c27c41c37f302f47
---
# 合并工作项与基线配置

**P1a 起合并交给代理。** 成员在对话里，或点团队面板的「合并」（`TeamMergeRequest.tsx`，「等你处理」卡片与抽屉底栏，见[团队面板与审批](page.md)），请协调者合并；协调者（或这一项的工人）按提示词在工作项 worktree 里用合并提交把基线合进来（走 PR 时 `git fetch origin` 后 `git merge origin/<基线>`——fetch 不移动本地基线；本地合并时 `git merge <基线>`）、解冲突、跑检查、提交；origin 在 GitHub 上时 `git push -u origin <分支>` → `gh pr create --base <基线>` → 看检查 → `gh pr merge`；没有远端或人要求本地合并时，只有基线所在检出干净且就在基线上才在那里 `git merge --no-ff <分支>`，否则停下问人；最后 `Team({ action: "work.merged", item, commit?, pr? })`，服务端核对提交在本地基线或 `origin/<基线>` 里后经 `markMerged` 记下（`detectedBy: "agent"`，见[工作项](work-items.md)「代理合并」）。安全规则在协调者与工人提示词里（不碰任何人未提交的内容、不 stash/reset、不强推、不删分支、合并前检出必须干净），强推与删分支另有通用危险判定兜底。

服务端不合并、不推送、不开 PR（P1b 删掉了以前的服务端合并：本地合并与「在该目录中快进」、走 GitHub 的「发起 PR / 合并 PR」、它们的路由、内存任务表与守卫、私有 ref 与后台清理、gh 探测与「确认 GitHub 仓库」）。服务端只做三件事：核对并记下代理报告的合并（`reportMerged`）、后台祖先检测（`team-overlap.ts:mergeIfLanded`，`detectedBy: "ancestry"`）补记没报告的合并，以及新工作项的起点（下文）。两条都经 `markMerged`（唯一写 `merged` 的地方，见[工作项](work-items.md)）。

## 关键规则
旧事件照样读（没有新列，也不改旧行）：
- 以前的服务端合并与 PR 写过的事件种类（`work.merge_requested`、`work.merge_failed`、`work.merge_prepared`、`work.pr_pushed`、`work.pr_opened`、`work.pr_checks`、`work.pr_closed`、`work.pr_queued`，`work.merged` 的 `detectedBy: "local_merge"` / `"pull_request"`）留在 `shared/project-teams.ts` 的事件种类里，活动流（`team-page-model.ts:eventNote`）与两种语言的 `teams.eventNote.*`、事件标签照样显示；不再有代码写它们。注入来源 `team_merge`（以前的合并通知）同样只为旧消息留着标签。以前服务端准备好、却没快进的合并会在用户仓库留下私有 ref `refs/narrafork/team-merges/<itemId>`，现在不再有维护任务清理它；不需要时可手动删除：`git for-each-ref --format='%(refname)' refs/narrafork/team-merges/ | xargs -r -n1 git update-ref -d`。
- 服务端以前为某项开过、仍开着的 PR：`work.list` 的未结束项（`pullRequest {pr, url}`）与团队状态行（` — PR <链接>`）带它的链接（`work-items.ts:latestPullRequestLinks`）：每项一次有上限的索引读（最新 20 条 `work.pr_opened`/`work.pr_closed`），取最新一条有效的 `work.pr_opened`，同仓库同编号更新的 `work.pr_closed` 表示已关（之后又开的照算）；只给 http(s) 链接。协调者用 gh 接着处理它。不再按 origin 现在指向的仓库过滤（不读 hosting）。
- 设置里残留的键照收不报 400：团队的 `settings.mergeNeedsPerson`（以及收下即丢的 `settings.coordinatorLimits`，见[协调者](coordinator.md)）、项目的 `chapterSettings.teams.github`（以前确认的 GitHub 仓库）；前者没人读，后者项目 PATCH 收下后丢掉（`routes/projects.ts:withoutOldGithubPin`），前端也从不回发。

基线与新工作的起点（W，`team-work-start.ts`、`team-hosting.ts`）：
- 基线分支按团队存（`project_teams.base_branch`），新团队取项目 `projects.default_branch`（项目设置页「工作区与容器」组的「团队默认设置」可改），再缺省 `main`。
- 起点模式（`TeamWorkStart`）：团队 `settings.workStart`（团队设置里改），否则项目 `chapter_settings.teams.workStart`，否则 origin 在 github.com 上为 `remote`、其余为 `local`。`TeamDetail.workStartDefault` 是团队不设时的值（hosting 未读出时 null）。没有新列。
- `remote`：`git fetch … <origin 的 URL> +refs/heads/<基线>:refs/remotes/origin/<基线>`（`fetchBaseFromOrigin`：按 origin 的 URL 本身拉、不按名字——有几个 `remote.origin.url` 时与 `git fetch origin` 一样取第一个，检查都对它做；URL 按下面「改写只有一条规则」解析，裸名字（没有 `/`、`\`、`:` 与协议，如 `up`）改写后仍是裸名字的按 `./up` 传，仍是相对仓库的路径，不会被当作远程昵称去读 `.git/remotes/`、`.git/branches/` 或同名的 remote；按 URL 拉不读 `remote.origin.*`，所以主机（system/global，从不取仓库的）的 `remote.origin.proxy`、`remote.origin.proxyAuthMethod` 经命令级配置（环境变量，不进 argv）带成 `http.proxy`/`http.proxyAuthMethod` 及针对这个 URL 的 `http.<URL>.*`（压过主机的 `http.<url>.proxy`，与 remote 自己的设置一样）；其他 `remote.origin.*` 不带：`fetch`、`tagOpt`、`prune*`、`uploadpack` 本来就被覆盖，`vcs` 拒绝，`serverOption`、`followRemoteHEAD` 对这次拉取不适用（`fetchSource`）；URL 里的登录拆掉（`splitUrlCredentials`），密码只经环境交给命令级凭据助手（`credentialFromEnvironment`），永不进 git 或 `git-remote-https` 的 argv；ssh/git 等 URL 带密码直接失败；仓库自己的 `url.*.insteadOf` 前缀命中这个 URL（带或不带登录）、或有以它为名的 `remote.<URL>.*`，拒绝 `TEAM_REMOTE_CONFIG_UNSAFE`。只动这一条 refspec：`--refmap=` 不让配置的 `remote.origin.fetch` 映射跟着动、`--no-prune`/`--no-prune-tags` 与 prune 配置关掉，`--upload-pack=git-upload-pack` 写在命令行上；120s），同一仓库与基线同时只跑一次（`fetchOnce`），再以读到的提交建 worktree（传 SHA，不给分支设上游）；拉取失败但远程跟踪 ref 在就用它（事件 `fetched: false`），没有就 409 `TEAM_WORK_START_UNAVAILABLE`，绝不悄悄改用本地基线。`work.created` 记 `startFrom`。 基线写成 `origin/<b>` 或 `refs/remotes/origin/<b>` 的团队（`baseBranchOf`）：`remote` 拉 `<b>` 到 `refs/remotes/origin/<b>`、标签 `origin/<b>`，`local` 按它的提交原样用。
- 拉取的凭证与传输只听主机（`networkOverrides`，用 `--show-scope` 读）：凭证助手一旦仓库配了就整表重置再按顺序加回主机的；仓库的其他 `credential.*`、`core.askPass` 取主机值或空（`protectProtocol`、`sanitizePrompt` 取主机值或 true）；`http.*.extraHeader` 同凭证助手：整表重置再加回主机的；仓库的 `http.*` 取主机值，否则 `sslVerify` 为 true、代理为服务端环境的、`extraHeader`/`cookieFile` 为空、`saveCookies` 为 false，其余（如 `sslCAInfo`）拒绝；仓库的 `remote.origin.vcs`、`core.gitProxy`（先匹配的生效，命令级盖不住）、改写 origin URL 的仓库 `url.*.insteadOf` 也拒绝（`TEAM_REMOTE_CONFIG_UNSAFE`，当作拉取失败）。传输只许 https/http/ssh/git/本地路径，`ext::` 永远不许；`remote.origin.uploadpack` 固定、`core.gitProxy` 置空。ssh：服务端环境里运维设的 `GIT_SSH_COMMAND` 优先，只设了 `GIT_SSH` 时把它加引号作为 `GIT_SSH_COMMAND` 传下去，否则主机的 `core.sshCommand`，否则 `ssh -o BatchMode=yes`（`sshSettings`）。
- 起点为 `origin/<基线>` 的项按 `refs/remotes/origin/<基线>` 比较（起点取最近一条 `work.created` 或 P3a 的 `work.base_changed` 的 `startFrom`，改过基线就按新基线；`compareRefFor`：知识检查、评审后提交数、改动路径、大小、diff、重叠、隔离项清理），祖先检测本地基线与它都看；本地基线仍是本地合并（代理的 `git merge`）的目标。
- `work.sync` 同样按起点模式取要合进来的基线（`origin/<基线>` 或本地基线），指令里写的就是它。
- hosting：origin 从原始配置读（`team-git-write.ts:originTarget`，`--show-scope`）：配置的 `remote.origin.url` 只套主机（system/global）的 `pushInsteadOf`，没有匹配再套 `insteadOf`（最长前缀）；配了 `remote.origin.pushurl`、origin 有多个 URL、或仓库/worktree 自己的 `insteadOf`/`pushInsteadOf` 前缀命中 origin 的 URL，都拒绝 `TEAM_REMOTE_CONFIG_UNSAFE`，hosting 为 `unsafe`（起点默认按本地；60 秒后再读）。不用 git 的 `get-url --push`（它会套仓库自己的 pushurl 与改写）。`resolved` 是对这个 URL 做推送那次改写后交给 git 的确切参数，hosting 按它判定。「改写只有一条规则」（`resolveRemoteArgument`，拉取与 hosting 读取共用）：NarraFork 自己对配置的 `remote.origin.url`（登录在内）做 git 对命名 remote 做的那一次改写（`remote.c:alias_all_urls`：推送先取主机最长匹配的 `pushInsteadOf`，没有再取 `insteadOf`；拉取只取 `insteadOf`；只用 system/global 的规则，仓库/worktree 自己的规则一命中就拒绝），再拆掉登录、裸名字改成 `./<名字>`，得到交给 git 的确切参数；git 不得再改写它——主机规则又命中它时先试保留用户名的形式（`https://user@host/…`，登录里有用户名时），仍命中就拒绝 `TEAM_REMOTE_CONFIG_UNSAFE` 并说明。所以 git 连的就是这个参数：按它设的 `http.<参数>.proxy` 是最具体的匹配。与 git 一致的细节：显式为空的前缀（`insteadOf =`）匹配任何 URL（最短的匹配；仓库自己的空规则同样拒绝），等长前缀按 `url.<基>` 段首次出现的顺序取第一个（`inGitOrder`）。已知局限：URL 用空用户名带密码（`https://:TOKEN@host/…`）、主机又有规则命中去掉登录后的 URL 时会拒绝——`https://@host/…` 虽然躲得开规则，git 却不会向凭据助手要密码。解析不出可用参数（如主机把别名改写成带密码的 ssh URL）时 hosting 为 `unsafe`，绝不当作非 GitHub。拒绝的消息与键都去掉 URL 里的登录（`UnsafeRemoteConfigError` 构造时 `redactUserinfo`），hosting 的 `unsafe` 带上这句已去敏的话（`message`），并区分是仓库自己的配置还是主机的。仓库自己的改写命中去掉登录后的 URL 同样拒绝。解析 scp / ssh / https（去掉 userinfo，不记日志），主机小写，路径必须正好 owner/repo。github.com（含 www 与 ssh.github.com）按名字算 GitHub，别的主机（GitHub Enterprise 在内）都是其他主机、起点默认按本地；服务端不跑 gh。读失败是 `unknown`（起点默认按本地）。缓存按仓库：成功 5 分钟；失败或 `unsafe` 60 秒；单飞，请求只读缓存（`peekHosting`），最多 200 个仓库。测试接缝 `setHostingSourceForTests`。

## 从哪读起
- 合并的提示词：`server/lib/prompts/team-lead.ts`（协调者与工人的「Merging」段），记录：`work-items.ts:reportMerged`。
- `team-work-start.ts` 与 `team-hosting.ts`：起点模式与 origin 判定；`team-git-write.ts`：起点的拉取与 `originTarget`（只剩这两件，不写分支、提交或 `refs/remotes/origin/<基线>` 之外的 ref）。
- 测试：`team-git-write.test.ts`（真实仓库：只拉远程跟踪 ref、凭证与代理只听主机、改写规则、promisor）、`team-hosting.test.ts`、`team-work-start.test.ts`、`project-teams-work.test.ts`（旧合并与 PR 路由 404、PATCH 丢掉 `teams.github`）。

## 改它时
- 合并的做法改在提示词里，不加服务端合并；新的写 git 不进服务端。
- 起点的拉取只进 `team-git-write.ts`，带超时与输出上限，用 `git-exec-hardening.ts` 的覆盖。

## 相关
- [工作项](work-items.md)：状态机、`markMerged` 唯一写入者、代理合并（`work.merged`）。
- [团队面板与审批](page.md)：「合并」按钮与抽屉。
- [重叠与独占路径](overlap.md)：祖先检测 `mergeIfLanded`。
- [外部进程加固](../../security/hardening.md)：起点拉取的凭证与传输隔离。
- 历史可信：每次祖先判断（`isAncestor`：`mergeIfLanded`、`reportMerged` 的核对）前先 `assertTrueHistory`——浅克隆或有 `info/grafts` 就拒绝，`TEAM_GIT_HISTORY_ALTERED`（`mergeIfLanded` 不记已合并）。替换引用由团队 git 的 `GIT_NO_REPLACE_OBJECTS=1`（`TRUE_HISTORY_ENV`）忽略；团队也不在被替换的历史上建东西：新建工作项前（起点，`assertStartNotReplaced`）`assertNoReplacedHistory`（`team-git.ts`）若发现某个 `refs/replace/<oid>` 替换了起点历史里的提交、或它文件里的树/blob，就拒绝 `TEAM_GIT_REPLACED_HISTORY`；与之无关的替换不影响。没有替换引用时只是一次 `for-each-ref`；超过 20 个或文件列表超上限则直接拒绝。
