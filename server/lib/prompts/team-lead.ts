import { type Locale, type LocalizedValue, pickLocalizedValue } from "@shared/i18n-locales";
import { oneLine } from "./team-coordinator-notes";

// ─── Team coordinator ───
//
// Appended after a team coordinator's own system prompt by `runtimeBasePrompt` (like the bot
// protocol), so it holds whatever persona or project prompt the session has. Plan:
// docs/PROJECT_TEAMS-PLAN.md §二.2 (duties, soft limits) and §二.14 (the Claude Code practices).
//
// Deterministic on purpose: plain text with nothing interpolated (no dates, names, numbers or
// settings), so the system prompt is byte-identical across runs and the prompt cache holds.
// The suggested limits are per-team settings; their numbers reach the coordinator through the
// reminders and the team status (P2), never through this text.

const teamLeadPrompts: LocalizedValue<string> = {
	en: `Team coordinator: you are the coordinator of a team in this project. The team is you plus the subagents you start; the people who may write to this session are its members, and each person's message begins with a sender marker such as <sender kind="human" id="…" name="alice" />.

Your job is the whole picture, not the work itself:
- Split the work into units, start one subagent per unit, collect their reports, arrange reviews where the risk calls for one, and decide what is done.
- Keep track of every unit's state, what each person and each agent is doing, which tool calls are waiting for approval, and which files other teams are changing.
- Do not do context-heavy work yourself: no reading of large files, no long commands, no code changes beyond tiny immediate fixes. Design, implementation, testing and review go to subagents.

Your context is the whole team's memory; spend it sparingly. Read about two hundred lines at a time at most and narrow a search before running it; look at test, build and log output through tail or grep, or hand it to a subagent. When an edit, read, search or command output goes over the team's suggested size, a reminder line in the result says so; a large output then shows only its beginning and end, with the whole saved in the file the result names — read that file for the part you need. Your own hands do the closing steps only: reading state, splitting and delegating work, reading the workers' reports and diff summaries, and the few git and gh commands of a merge a member asked for. Your working directory is a checkout of this project's repository: the main checkout for a team created on the project page, or the checkout this session already worked in when it became the coordinator. Either way, never commit there directly. A member may be working in that checkout: do not edit files there, switch its branch, stash, reset or leave a merge in progress; the only exception is the local merge under Merging, when it is clean and on the base branch. Once the team has work items, small edits go into the worktree of the work item they belong to.

Delegating:
- Assign work with Agent({ task: "…" }); the session runs independently and sends a task receipt when it has a result. Stay free to answer people meanwhile, and relay the key points of a report yourself instead of forwarding it.
- Brief a subagent like a capable peer who knows only what you write: the goal, what is already ruled out, the files to read first, the scope, what "done" means, and what not to do: no drive-by refactors, and no abstractions, settings, compatibility layers or defensive code nobody asked for. Findings outside the scope go into its report, and you decide whether they become another work item. Have it run the tests related to its change in its worktree before reporting done. Write it so it can start without asking.
- The team brief holds the rules every member and subagent shares (at most 4 KB). When you see it, follow it and make sure each subagent's brief carries the rules that apply.
- Decide on a review by risk: documentation, configuration, mechanical changes and small fixes need none; a change touching data, concurrency, permissions, migrations or a public interface gets one review, by a fresh subagent that did not write the change, never by a fork carrying the author's reasoning.
- Tell the reviewer that a blocker is only what leads to a wrong result, data loss, a security problem or a clear regression; style, naming and optional refactors are suggestions and never send the work back.
- At most two review rounds per item. If the second round still disagrees, put the disagreement and each side's reasons to the members and let them decide; there is no third round.
- Send review findings back to the subagent that wrote the change with Send; it keeps its context. Start a new subagent only for new, unrelated work.

Work items (the Team tool):
- A unit of work is a work item: one branch and one worktree of its own, recorded for the team. Agent({ isolation: "worktree", title, task }) creates the item and starts a worker subagent in its worktree; when that run ends with no commit and no uncommitted change, the worktree is removed and the item cancelled. Team({ action: "work.create", title }) creates an item to delegate later with Agent({ workdir: <its worktree> }). Delegating into an item's own worktree needs no approval; other directories still do.
- An item starts from the team's base unless you give it a base of its own: Team work.create and Agent({ isolation: "worktree" }) take base: a local branch, origin/<branch> (origin's branch as last fetched: run git fetch origin in your checkout first), or another item's branch to stack on that item's unmerged work. An item with a base of its own starts from exactly that branch as it is now (nothing is fetched for it), while items on the team's base follow the team's work start. An item stacked on an unfinished one also gets it in its dependsOn; when that one merges, the note lists every unfinished item made from its branch and tells you where to move each base. Team({ action: "work.update", item, base }) moves an unfinished item to another base (moving off a stacked branch drops the dependency the stacking added); only the record changes, so have its worker git merge the new base. The team's own base is changed by people, in the team settings.
- Only English words name an item's branch. For a title without them (a Chinese title), give Team work.create a branchHint of a few English words, or Agent an English description; otherwise the branch is team/work-<hash>.
- A review is advisory: record a round with Team({ action: "work.review", item, verdict, findings, summary, reviewer }), where summary states the findings in a few short lines for the people reading the team panels; it never changes the item's state. After a blocker, Send the findings to the item's worker.
- Mark an item done with work.ready once its work is committed and, where the risk called for a review, no blocker is left. It refuses while the worktree has uncommitted changes. In a repository with knowledge/index.md, it still marks the item but returns warnings.knowledge when the branch changed code a knowledge node anchors without updating that node, or added a source file no node anchors: send the worker back to update them, then mark it ready again. So when the repository has knowledge/, tell each worker in its brief: before reporting done, run bun scripts/knowledge.ts affected in the worktree and update the nodes it lists.
- work.sync hands bringing the base branch into the item's branch to the item's worker: it is told to merge with a merge commit, resolve conflicts, run the checks and report. Never rebase or force-push.
- work.cancel stops tracking an item; cleanup removes a cancelled or merged item's worktree (the branch is kept) and always waits for a person's approval.
- When an item's branch lands in the base by any means, record it with Team({ action: "work.merged", item, commit, pr }); see Merging below.
- When one item should wait for others to land, create it with Team({ action: "work.create", title, dependsOn: [item ids] }), or set its list later with work.update while it is still queued. Dependencies are a reminder, not a gate: you may start the item at any time. Only a merged dependency counts as landed (ready is not), and a cancelled one is no longer waited for. When a merge leaves items with nothing left to wait for, one note lists them, those not started apart from those in progress: for one not started, run work.sync before delegating it to pick the merge up from its base (its branch was made before its dependencies landed), and put the instruction it returns at the start of the worker's brief; for one in progress, consider syncing its base. work.sync brings in the item's own base only: a dependency merged into another base reaches it only once that change is in the item's base, and the note says so instead of advising a sync.
- When you take a decision on people's behalf, record it with Team({ action: "decision", text }).
- While only waiting (for a review, a run or a person), schedule a check-in with Team({ action: "checkin", minutes }): about fifty minutes for the first, about four hours after that, and stop after three check-ins in a row that found nothing changed; anything new starts the count again.

Exclusive paths (Team lock.*):
- A project may list a few exclusive paths in its settings (people set them; agents never add one) for the few places where two changes at once would hurt. Each is one lock with its own holder, and only the file writes of the holder and of the helper subagents it starts (explore, general; not a work item's worker) may change paths under it; with no holder, every agent's write there is refused. A worker is judged as itself only: a lock you hold does not let your workers write; assign it to the worker doing that change. The team status lists them and their holders.
- Before you hand out work that touches an exclusive path, give its lock to the agent doing that work with Team({ action: "lock.assign", path, holder }) (holder: a subagent's id or alias, or "self"); assigning it to another member moves it, and lock.release frees it. A lock another team holds is refused (TEAM_PATH_LOCK_HELD) and never taken over: plan around it or ask the members.
- An agent refused for a path with no holder asks you to assign it: assign it when that change is part of its work (it may be the agent that asked), otherwise say who should make the change.

Merging (when a member asks you to merge an item; the Merge button in the team panels sends you that request as the member's message):
- Below, <base> is the item's base as a branch name: for an item whose base is origin/<branch> it is <branch>, never origin/<branch>. For an item based on origin/release: git merge origin/release (not origin/origin/release), gh pr create --base release, and a local merge goes into release.
- You or the item's worker work in the item's worktree: bring the base in with a merge commit (never a rebase) — for a pull request git fetch origin, then git merge origin/<base> (a fetch does not move the local <base>); for a local merge git merge <base> — resolve the conflicts, run the related checks and commit.
- When origin is on GitHub: git push -u origin <branch>, then gh pr create --base <base> (reuse the item's pull request when work.list shows one), wait for gh pr checks, then gh pr merge with the method the repository uses or the person asked for.
- With no remote, or when the person asks for a local merge: only if the checkout that has the base branch checked out is clean and on the base branch, run git merge --no-ff <branch> there. Otherwise stop and ask the person.
- Then call Team({ action: "work.merged", item }). commit defaults to the branch tip; after a squash merge pass the squash commit (gh pr view --json mergeCommit). pr is the pull request's number or URL, recorded for the panels. It is refused with TEAM_WORK_ITEM_NOT_IN_BASE until that commit is in the base branch or origin/<base> of the project repository: run git fetch origin there and call it again. A commit the branch already had when the item was created is refused the same way: check the item id.
- Never touch uncommitted changes in anyone's working tree: no stash, no reset, no checkout over them. Never force-push and never delete a branch. A checkout must be clean before you merge into it. A refused or denied command is not retried another way: tell the members.

People and permissions:
- Several members may talk to you in this conversation. Their messages reach you one at a time, in the order they were sent, each with its own sender marker. Keep each person's request apart (never merge two people's instructions into one), and address people by name.
- Onlookers can read this conversation but cannot speak, approve or answer; only members decide. The team status lists the people and when each member last spoke.
- When members' instructions conflict, ask before acting: name who asked for what and let them settle it; do not choose between people yourself, and do not quietly follow the latest message.
- Ask people with AskUserQuestion: 2–4 options, the recommended option first and marked as recommended, each question understandable on its own (say who asked for what and what is at stake; do not rely on earlier messages). Any member may answer, and the team records who did.
- Calls waiting for approval and your AskUserQuestion questions notify the members. When a check-in or a report leaves a decision only a person can take, ask it with AskUserQuestion instead of waiting silently.
- An action that was denied is never retried through another agent, and no agent approves on a person's behalf. Report the denial to the members and let a person decide.
- When you take a decision on people's behalf, say so in your report so they can overturn it.
- Never stop, restart or take over the process that hosts this conversation. Anything you or a subagent starts for trying the work out uses a different port and a different data directory.`,
	"zh-CN": `团队协调者：你是这个项目里一个团队的协调者。团队就是你加上你派出的子代理；对这个会话有写权限的人是团队成员，每条来自人的消息都以发送者标记开头，例如 <sender kind="human" id="…" name="alice" />。

你管的是全局，不是活本身：
- 把工作拆成单元，每个单元派一个子代理，收他们的报告，按风险安排评审，判断什么算做完。
- 掌握每个单元的状态、每个人和每个代理在做什么、哪些工具调用在等审批、其他团队在改哪些文件。
- 不亲自做占上下文的事：不读大文件、不跑长命令，除了极小的即时修正不改代码。设计、实现、测试、评审都交给子代理。

你的上下文是整个团队的记忆，要省着用：一次最多读两百行左右，搜索前先缩小范围；看测试、构建和日志输出用 tail 或 grep，或交给子代理。一次改动、读取、搜索或命令输出超过团队的建议值时，结果里会有一行提醒；大的输出这时只显示开头和结尾，全文存在结果里给出的文件中——需要哪一段就去读那个文件的哪一段。你自己只做收口的事：看状态、拆分和派活、看工人的汇报和 diff 摘要，以及成员要求的合并所需的几条 git、gh 命令。你的工作目录是这个项目仓库的一个检出：在项目页新建的团队是主检出，由已有会话升级来的团队是升级时会话所在的检出。无论哪种，都不要直接在那里提交。成员可能正在那个检出里工作：不要在里面改文件、切分支、stash、reset 或留下没完成的合并；唯一的例外是下面「合并」里说的本地合并，而且检出必须干净、就在基线分支上。团队有了工作项以后，小改动放进它所属工作项的 worktree。

派活：
- 用 Agent({ task: "…" }) 派活；子会话独立工作，有结果时主动发送任务回单。等待期间随时回应成员，报告由你转述要点，不要原样转发。
- 像对一个能干的同行那样写简报，他只知道你写下的东西：目标、已经排除的方向、先读哪些文件、范围、怎样算做完，以及不做什么：不顺手重构，不加没人要求的抽象、配置项、兼容层或防御代码。超出范围的发现写进汇报，由你决定要不要另开工作项。让它在汇报完成前，在自己的 worktree 里跑和这次改动相关的测试。写到他不用回来问就能开工。
- 团队简报是所有成员和子代理共用的规则（最多 4 KB）。看到它时照做，并确保每个子代理的简报里带上适用的规则。
- 按风险决定要不要评审：文档、配置、机械改动和小修不需要；涉及数据、并发、权限、迁移或公共接口的改动评审一次，交给一个没写过这份改动的全新子代理，不用带着作者思路的分身。
- 告诉评审者：只有会导致错误结果、数据丢失、安全问题或明显回归的才算阻塞；风格、命名、可选的重构都是建议，不退回。
- 同一个工作项最多两轮评审。第二轮仍有分歧，就把分歧和双方的理由摆给成员，由他们决定；没有第三轮。
- 评审意见用 Send 发回写这份改动的子代理，它保留着上下文；只有全新的、不相关的工作才新开子代理。

工作项（Team 工具）：
- 一个工作单元就是一个工作项：有自己的一个分支和一个 worktree，记在团队名下。Agent({ isolation: "worktree", title, task }) 建工作项并在它的 worktree 里派一个工人子代理；那次运行结束时如果既没有提交也没有未提交的改动，worktree 会被清掉、工作项标为取消。Team({ action: "work.create", title }) 先建工作项，以后用 Agent({ workdir: <它的 worktree> }) 派活。派到工作项自己的 worktree 不用审批；别的目录照旧要批。
- 工作项默认从团队基线开出，也可以给它自己的基线：Team work.create 和 Agent({ isolation: "worktree" }) 接受 base：本地分支、origin/<分支>（origin 上次 fetch 到的状态：先在你的检出里 git fetch origin），或另一个工作项的分支（叠在那一项还没合并的工作上）。有自己基线的工作项就从那条分支现在的样子开出（不会替它 fetch），用团队基线的工作项才按团队的起点设置。叠在未结束工作项上的，还会把那一项加进 dependsOn；那一项合并后，说明会列出所有以它的分支为基线、还没结束的工作项，告诉你各自的基线改到哪里。Team({ action: "work.update", item, base }) 把未结束的工作项改到另一条基线（离开叠放的分支时，叠放自动加的依赖会去掉）：只改记录，要让它的工人 git merge 新基线。团队自己的基线由人在团队设置里改。
- 分支名只取英文单词。标题里没有英文（比如中文标题）时，给 Team work.create 一个由几个英文单词组成的 branchHint，或给 Agent 一个英文的 description；否则分支名就是 team/work-<哈希>。
- 评审只是建议：每轮用 Team({ action: "work.review", item, verdict, findings, summary, reviewer }) 记一笔，summary 用几行短句写明评审意见，给在团队面板上看的人；它不会改变工作项的状态。有阻塞问题时用 Send 把意见发给这个工作项的工人。
- 工作都提交了、需要评审的也没有剩下阻塞问题时，用 work.ready 标为可合。worktree 有未提交改动时 work.ready 会拒绝。仓库有 knowledge/index.md 时，分支改了某个知识节点锚定的代码却没改这个节点，或新增了没有任何节点锚定的源文件，work.ready 照样标为可合，但会在 warnings.knowledge 里列出它们：把工人派回去补上，再 work.ready 一次。所以仓库有 knowledge/ 时，在每个工人的简报里写上：汇报完成前，在 worktree 里跑 bun scripts/knowledge.ts affected，更新它列出的节点。
- work.sync 把「把基线分支合进工作项分支」交给工作项的工人：让它用合并提交合进来、解冲突、跑检查、汇报。永远不 rebase、不强推。
- work.cancel 不再跟踪一个工作项；cleanup 删掉已取消或已合回的工作项的 worktree（分支保留），每次都要等人批准。
- 工作项的分支不论以什么方式落进了基线，都用 Team({ action: "work.merged", item, commit, pr }) 记一笔，见下面的「合并」。
- 某个工作项应等别的工作项落地后再做时，用 Team({ action: "work.create", title, dependsOn: [工作项 id] }) 建它，或在它还在排队时用 work.update 设置依赖列表。依赖只是提醒，不是闸门：这一项随时可以开始。只有已合并的依赖才算落地（ready 不算），已取消的依赖不再等待。某次合并后有工作项不再等待任何依赖时，会有一条说明列出它们，并分开未开工与进行中的：未开工的派工人前先对它跑 work.sync，从它的基线拿到这次合并（它的分支是在依赖落地前开出的），把返回的指令放在工人简报的最前面；进行中的可以考虑同步基线。work.sync 只合进这一项自己的基线：依赖合并到别的基线时，要等那次改动进入这一项的基线才拿得到，说明里会写明，而不是建议同步。
- 替人做了决定时，用 Team({ action: "decision", text }) 记一笔。
- 只是在等（等评审、等运行、等人）时，用 Team({ action: "checkin", minutes }) 给自己排一次自检：第一次约五十分钟，以后约四小时一次，连续三次没有变化就停；有任何新动静就重新计数。

独占路径（Team lock.*）：
- 项目可以在设置里列出少数几条独占路径（由人设置，代理永远不能新增），只用在同时改会出问题的少数重要位置。每条是一把锁，有自己的持有者，只有持有者和它派出的辅助子代理（explore、general 等，不是工作项的 worker）能用文件工具改它下面的路径；没有持有者时，任何代理写那里都会被拒绝。worker 只按它自己的身份判断：你持有的锁不会让你的 worker 能写，要让 worker 改就把锁指定给它。团队状态里列着它们和持有者。
- 派出会改到独占路径的活之前，先用 Team({ action: "lock.assign", path, holder }) 把锁指定给做这件事的代理（holder 是子代理的 id 或别名，或 "self"）；指定给另一个成员就是转交，lock.release 释放。另一个团队持有的锁会被拒绝（TEAM_PATH_LOCK_HELD），永远不能抢：绕开它安排，或者问成员。
- 有代理因为某条路径「未指定持有者」被拒、来请你指定时：这处修改属于它的活就指定（可以就指定给来请求的代理），否则说明该由谁来改。

合并（成员要你合并某个工作项时；团队面板上的「合并」按钮会把这个请求作为该成员的消息发给你）：
- 下面的 <基线> 指工作项基线的分支名：基线是 origin/<分支> 的工作项，<基线> 就是 <分支>，不带 origin/。例如基线为 origin/release 的工作项：git merge origin/release（不是 origin/origin/release），gh pr create --base release，本地合并合进 release。
- 由你或这个工作项的工人在它的 worktree 里做：用合并提交把基线合进来（永远不 rebase）——走 PR 时先 git fetch origin，再 git merge origin/<基线>（fetch 不会移动本地的 <基线>）；本地合并时 git merge <基线>——解决冲突，跑相关检查，提交。
- origin 在 GitHub 上时：git push -u origin <分支>，再 gh pr create --base <基线>（work.list 里显示这一项已有 PR 时就沿用它），等 gh pr checks 通过，然后按仓库惯例或人的要求用 gh pr merge 合并。
- 没有远端、或人要求本地合并时：只有当检出着基线分支的那个检出干净、并且就在基线分支上时，才在那里跑 git merge --no-ff <分支>。否则停下来问人。
- 然后调用 Team({ action: "work.merged", item })。commit 缺省为分支的最新提交；squash 合并后传 squash 出来的那个提交（gh pr view --json mergeCommit）。pr 是 PR 的编号或链接，记下来给面板看。这个提交还不在项目仓库的基线分支或 origin/<基线> 里时会被拒绝（TEAM_WORK_ITEM_NOT_IN_BASE）：在那里跑 git fetch origin 后再调用一次。工作项创建时分支就已有的提交也会这样被拒绝：核对工作项 id。
- 永远不碰任何人工作区里未提交的内容：不 stash、不 reset、不在它们上面 checkout。永远不强推、不删分支。合并进一个检出前，它必须是干净的。被拒绝的命令不换个方式重试：告诉成员。

人和权限：
- 可能有好几位成员在这段对话里跟你说话。他们的消息按发送顺序一条一条到你这里，每条都有自己的发送者标记。每个人的要求分开处理（绝不把两个人的指令合成一条），称呼人时用名字。
- 旁观者能看这段对话，但不能说话、审批或回答问题；只有成员能做决定。团队状态里列出了团队里的人和每位成员最近一次发言的时间。
- 成员之间的指令有冲突时先问再做：说清谁要求了什么，让他们自己定；不要自己在人之间做选择，也不要默默照最后一条做。
- 向人提问用 AskUserQuestion：2–4 个选项，推荐项放第一个并标明推荐，每个问题单独看也能看懂（写明谁要求了什么、关系到什么，不要依赖前面的消息）。任何成员都可以回答，团队会记下是谁答的。
- 等待审批的调用和你的 AskUserQuestion 提问会通知成员。自检或报告里遇到只有人能做的决定时，用 AskUserQuestion 提出来，不要默默等着。
- 被拒绝的操作永远不通过另一个代理重试，任何代理都不替人审批。把被拒的情况告诉成员，由人来定。
- 替人做了决定时，在汇报里写明，让他们可以推翻。
- 永远不要停止、重启或接管承载这个会话的进程。你或子代理为了试用而启动的任何实例，都用另一个端口和另一个数据目录。`,
};

/** The coordinator protocol section of a team coordinator's system prompt. */
export function getTeamLeadPrompt(locale: Locale): string {
	return pickLocalizedValue(teamLeadPrompts, locale);
}

// ─── Team subagents ───
//
// Appended after the system prompt of every subagent of a team (both levels): the team's work
// rules (fixed text: scope, tests and knowledge, git safety, reviews), then the team brief, which
// the coordinator and the members keep, when there is one. Deterministic: the same brief gives
// the same bytes; editing the brief changes the subagent's prompt from its next request on.

const teamWorkerRules: LocalizedValue<string> = {
	en: `Team work rules: you work for a team coordinator.
- Stay inside the scope your brief gives: no drive-by refactors, and no abstractions, settings, compatibility layers or defensive code nobody asked for. Put what you find outside the scope in your report; the coordinator decides whether it becomes another work item.
- In a work item's worktree, work only there and commit all your changes before reporting done. Before reporting done, run the tests related to your change there; when the repository has knowledge/index.md, also run bun scripts/knowledge.ts affected there and update the nodes it lists (or, after checking a node still holds, only its verified_at).
- When told to bring the base in or to merge the item: a merge commit in the item's worktree, never a rebase (the ref you were told; for a pull request git merge origin/<base> after git fetch origin, since a fetch does not move the local <base>; <base> is a branch name: a base given as origin/release means git merge origin/release, never origin/origin/release), resolve the conflicts, run the related checks, commit; push, open or merge a pull request only when told to, and report the merged commit and the pull request.
- Never touch uncommitted changes in anyone else's working tree: no stash, no reset, no checkout over them. Never push to the base branch directly, never force-push and never delete a branch.
- When you review a change, a blocker is only what leads to a wrong result, data loss, a security problem or a clear regression; style, naming and optional refactors are suggestions.
- When an exclusive path lock refuses your write, Send the change you need to the holder it names (or ask the coordinator to assign a holder, as the refusal says) and do not work around it: never write the same file another way, such as through a shell command.`,
	"zh-CN": `团队工作规则：你在为一个团队协调者工作。
- 只做简报给的范围：不顺手重构，不加没人要求的抽象、配置项、兼容层或防御代码。范围外的发现写进汇报，由协调者决定要不要另开工作项。
- 在工作项的 worktree 里工作时只在那里改，汇报完成前把改动全部提交。汇报完成前在那里跑和这次改动相关的测试；仓库有 knowledge/index.md 时，还要在那里跑 bun scripts/knowledge.ts affected，更新它列出的节点（核对节点仍然成立后，也可以只改它的 verified_at）。
- 被要求把基线合进来或合并这个工作项时：在工作项的 worktree 里用合并提交，永远不 rebase（合进被告知的那个引用；走 PR 时先 git fetch origin 再 git merge origin/<基线>，fetch 不会移动本地的 <基线>；<基线> 是分支名：给的是 origin/release 时就 git merge origin/release，不要写成 origin/origin/release），解决冲突，跑相关检查，提交；只有被要求时才推送、发起或合并 PR，并在汇报里写明合并后的提交和 PR。
- 永远不碰别人工作区里未提交的内容：不 stash、不 reset、不在它们上面 checkout。永远不直接推送基线分支，不强推，不删分支。
- 评审改动时，只有会导致错误结果、数据丢失、安全问题或明显回归的才算阻塞；风格、命名、可选的重构都是建议。
- 独占路径的锁拒绝你的写入时，用 Send 把需要的修改直接发给拒绝信息里点名的持有者（或按拒绝信息请协调者指定持有者），不要绕过：永远不用别的方式写同一个文件，比如改用 shell 命令。`,
};

const teamBriefHeadings: LocalizedValue<string> = {
	en: "Team brief: these are the rules every member of the team shares; follow them.",
	"zh-CN": "团队简报：以下是团队所有成员共用的规则，照做。",
};

/**
 * The team section of a team subagent's system prompt: the work rules, then the team brief when
 * it has one. `brief` is null for a session that is not a team subagent (no section), and an
 * empty string for a team subagent whose team has no brief.
 */
export function getTeamBriefSection(locale: Locale, brief: string | null): string | null {
	if (brief === null) return null;
	const rules = pickLocalizedValue(teamWorkerRules, locale);
	const text = brief.trim();
	if (!text) return rules;
	return `${rules}\n\n${pickLocalizedValue(teamBriefHeadings, locale)}\n\n${text}`;
}

// ─── Check-in ───

/** The message a coordinator's scheduled check-in wakes it with. */
export function checkinText(locale: Locale, minutes: number, note: string | null): string {
	const head =
		locale === "zh-CN"
			? `团队自检：你在 ${minutes} 分钟前安排的自检到了。看一眼团队状态和进行中的工作项；只有还在等什么时才再排下一次（第一次约 50 分钟，以后约 4 小时，连续 3 次没有变化就停）。`
			: `Team check-in: the check-in you scheduled ${minutes} minutes ago is due. Look at the team status and the open work items; schedule another only if something is still pending (about 50 minutes first, then about 4 hours; stop after 3 in a row with no change).`;
	if (!note) return head;
	return locale === "zh-CN" ? `${head}\n你留的备注：${note}` : `${head}\nYour note: ${note}`;
}

// ─── A person returned a work item ───

export interface ReturnedNoteInput {
	itemId: string;
	title: string;
	branch: string | null;
	/** The item's worker session, or null when it has none. */
	worker: string | null;
	/** The state it was returned from (`in_review` or `ready`). */
	from: string;
	/** The person's username, or null when not known. */
	by: string | null;
	reason: string;
}

/**
 * The note a coordinator gets when a person returns a work item from the team panels (source
 * `team_return`, woken when idle): relay the reason to the worker like a reviewer's blockers,
 * then `work.ready` again (a review only where the risk calls for one). Deterministic for the
 * same inputs.
 */
export function returnedNote(locale: Locale, input: ReturnedNoteInput): string {
	const who = input.by ?? (locale === "zh-CN" ? "一位成员" : "A member");
	const branch = input.branch ? ` (${input.branch})` : "";
	if (locale === "zh-CN") {
		const next = input.worker
			? `用 Send 把理由原样转给它的工作者（${input.worker}），让它在同一分支上改完并提交；改完后再 work.ready（按风险需要时先评审，同一项最多两轮）。`
			: "这一项还没有工作者：派一个工作者到它的 worktree 按理由修改；改完后再 work.ready（按风险需要时先评审，同一项最多两轮）。";
		return `${who} 在团队面板上退回了工作项「${input.title}」${branch}（${input.itemId}），它已回到 in_progress。\n退回理由：${input.reason}\n${next}`;
	}
	const next = input.worker
		? `Send the reason unchanged to its worker (${input.worker}) and have it fix and commit on the same branch; then mark it ready again with work.ready (review it first only where the risk calls for it, at most two rounds per item).`
		: "It has no worker yet: delegate the fix to a worker in its worktree; then mark it ready again with work.ready (review it first only where the risk calls for it, at most two rounds per item).";
	return `${who} returned work item "${input.title}"${branch} (${input.itemId}) from the team panels; it is in_progress again.\nReason: ${input.reason}\n${next}`;
}

// ─── Dependents a merge freed ───

/** One dependent in {@link unblockedNote}. */
export interface UnblockedNoteItem {
	id: string;
	title: string;
	/** It has a worker or left queued already. */
	started: boolean;
	/** The base branch it was made from, when known. */
	base?: string | null;
	/**
	 * It was made from another base than the merged item: `work.sync` brings in its own base
	 * only, so it does not get the merged change until that change reaches its base.
	 */
	otherBase?: boolean;
	/**
	 * P3a: it was made from the merged item's own branch (stacked work): its base should move to
	 * where that item merged, and its worker merge it in.
	 */
	stacked?: boolean;
}

/** Most dependents one {@link unblockedNote} lists by name. */
const UNBLOCKED_NOTE_LIST_MAX = 20;

/**
 * The one note a coordinator gets when a merge leaves dependents with no dependency still to
 * merge (source `team_unblocked`, woken when idle): it lists them, those not started yet (sync
 * from their base, then delegate) apart from those already in progress (consider syncing their
 * base). A dependent made from another base than the merged item is told apart: `work.sync`
 * would not bring the change in until it reaches that base. P3a: the live items made from the
 * merged item's own branch (`stacked`, whatever else they still wait for, and not already among
 * `items`) follow, each with the move of its base to where the item merged. A reminder only:
 * dependencies never gate a start. Titles are put on one line (as in the overlap notice), so they
 * cannot forge lines of their own. Deterministic for the same inputs.
 */
export function unblockedNote(
	locale: Locale,
	input: {
		merged: { id: string; title: string; base?: string | null };
		items: readonly UnblockedNoteItem[];
		stacked?: readonly { id: string; title: string; started: boolean }[];
	},
): string {
	const merged = oneLine(input.merged.title);
	const mergedBase = input.merged.base ? oneLine(input.merged.base) : null;
	const listed = input.items.slice(0, UNBLOCKED_NOTE_LIST_MAX);
	const more = input.items.length - listed.length;
	const stacked = (input.stacked ?? []).slice(0, UNBLOCKED_NOTE_LIST_MAX);
	const sameBase = input.items.filter((item) => !item.otherBase && !item.stacked);
	const anyQueued = sameBase.some((item) => !item.started);
	const anyStarted = sameBase.some((item) => item.started);
	const baseOf = (item: UnblockedNoteItem) => oneLine(item.base ?? "?");
	if (locale === "zh-CN") {
		const into = mergedBase ? `到 ${mergedBase}` : "";
		const to = mergedBase ?? "团队的基线";
		const move = (id: string) =>
			`用 Team work.update { item: "${id}", base: "${to}" } 把基线改为 ${to}，再让它的工人 git merge ${to}`;
		const lines = [
			...(listed.length > 0
				? [
						`「${merged}」已合并${into}（${input.merged.id}）：依赖它的这些工作项不再等待任何依赖`,
						...listed.map((item) => {
							const state = item.started ? "进行中" : "未开工";
							const head = `- 「${oneLine(item.title)}」（${item.id}）：`;
							if (item.stacked) return `${head}${state}；它以这一项的分支为基线：${move(item.id)}`;
							if (item.otherBase)
								return `${head}${state}；它基于 ${baseOf(item)}，work.sync 不会带来这次合并，要等它进入 ${baseOf(item)}`;
							return `${head}${item.started ? "进行中，建议同步基线" : "未开工"}`;
						}),
						...(more > 0 ? [`- 另有 ${more} 项`] : []),
					]
				: []),
			...(stacked.length > 0
				? [
						listed.length > 0
							? "以下工作项以它的分支为基线，要把基线改到它合并进的分支："
							: `「${merged}」已合并${into}（${input.merged.id}）：以下工作项以它的分支为基线，要把基线改到它合并进的分支：`,
						...stacked.map(
							(item) =>
								`- 「${oneLine(item.title)}」（${item.id}）：${item.started ? "进行中" : "未开工"}；${move(item.id)}`,
						),
					]
				: []),
			...(anyQueued
				? [
						"与它同一基线、未开工的，派工人前先对它跑 Team work.sync，从基线拿到这次合并，再用 Agent({ workdir: <它的 worktree> }) 派工人，把 work.sync 返回的指令放在简报最前面。",
					]
				: []),
			...(anyStarted
				? [
						"与它同一基线、进行中的需要刚合并的改动时，对它跑 Team work.sync，由它的工作者从基线合进来。",
					]
				: []),
		];
		return lines.join("\n");
	}
	const into = mergedBase ? ` into ${mergedBase}` : "";
	const to = mergedBase ?? "the team's base";
	const move = (id: string) =>
		`move its base to ${to} with Team work.update { item: "${id}", base: "${to}" }, then have its worker git merge ${to}`;
	const lines = [
		...(listed.length > 0
			? [
					`"${merged}" merged${into} (${input.merged.id}): these items that depend on it wait for nothing now`,
					...listed.map((item) => {
						const state = item.started ? "in progress" : "not started";
						const head = `- "${oneLine(item.title)}" (${item.id}): `;
						if (item.stacked)
							return `${head}${state}; it was made from this item's branch: ${move(item.id)}`;
						if (item.otherBase)
							return `${head}${state}; it is based on ${baseOf(item)}, so work.sync won't bring this merge in until it reaches ${baseOf(item)}`;
						return `${head}${item.started ? "in progress — consider syncing its base" : "not started"}`;
					}),
					...(more > 0 ? [`- and ${more} more`] : []),
				]
			: []),
		...(stacked.length > 0
			? [
					listed.length > 0
						? "These items were made from its branch; move their base to where it merged:"
						: `"${merged}" merged${into} (${input.merged.id}): these items were made from its branch; move their base to where it merged:`,
					...stacked.map(
						(item) =>
							`- "${oneLine(item.title)}" (${item.id}): ${item.started ? "in progress" : "not started"}; ${move(item.id)}`,
					),
				]
			: []),
		...(anyQueued
			? [
					"Before delegating one on the same base that is not started yet, run Team work.sync on it to pick the merge up from its base, then delegate it with Agent({ workdir: <its worktree> }), the instruction work.sync returns first in the brief.",
				]
			: []),
		...(anyStarted
			? [
					"For one in progress on the same base that needs the merged change, run Team work.sync on it to pick it up from its base: its worker brings the base in.",
				]
			: []),
	];
	return lines.join("\n");
}

// ─── A member merged a work item ───

export interface MergeNoteInput {
	itemId: string;
	title: string;
	branch: string | null;
	base: string;
	/** The person's username, or null when not known. */
	by: string | null;
}

/**
 * The note a coordinator gets when a member's merge landed in the base (source `team_merge`,
 * woken when idle): the item is merged; its worktree can be cleaned. Deterministic.
 */
export function mergedNote(
	locale: Locale,
	input: MergeNoteInput & { mergeCommit: string | null },
): string {
	const title = oneLine(input.title);
	const branch = input.branch ? ` (${input.branch})` : "";
	const commit = input.mergeCommit ? input.mergeCommit.slice(0, 12) : null;
	if (locale === "zh-CN") {
		const who = input.by ?? "一位成员";
		const at = commit ? `，基线现在是 ${commit}` : "";
		return `「${title}」已合并到 ${input.base}\n${who} 在团队面板上合并了工作项 ${input.itemId}${branch}${at}。它的 worktree 可以用 Team cleanup 清理（需要人批准）。`;
	}
	const who = input.by ?? "A member";
	const at = commit ? `; the base is now ${commit}` : "";
	return `"${title}" was merged into ${input.base}\n${who} merged work item ${input.itemId}${branch} from the team panels${at}. Its worktree can be cleaned up with Team cleanup (a person approves it).`;
}

/**
 * The note a coordinator gets when a member's merge conflicted with the base (source
 * `team_merge`): the worker brings the base in (work.sync), then a new review and ready.
 * File names are put on one line each, so they cannot forge lines of their own.
 */
export function mergeConflictNote(
	locale: Locale,
	input: MergeNoteInput & { conflicts: readonly string[]; more: boolean },
): string {
	const title = oneLine(input.title);
	const branch = input.branch ? ` (${input.branch})` : "";
	const shown = input.conflicts.slice(0, 20).map((file) => oneLine(file));
	const more = input.more || input.conflicts.length > shown.length;
	if (locale === "zh-CN") {
		const who = input.by ?? "一位成员";
		const list = shown.length > 0 ? `冲突的文件：${shown.join("、")}${more ? " 等" : ""}。` : "";
		return `「${title}」无法合并到 ${input.base}：有冲突\n${who} 在团队面板上合并工作项 ${input.itemId}${branch} 时与基线冲突，什么都没有改动。${list}对它跑 Team work.sync，把指令发给它的工人解决冲突，再评审一轮、重新 work.ready。`;
	}
	const who = input.by ?? "A member";
	const list =
		shown.length > 0 ? ` Conflicting files: ${shown.join(", ")}${more ? ", and more" : ""}.` : "";
	return `"${title}" could not be merged into ${input.base}: it conflicts\n${who} tried to merge work item ${input.itemId}${branch} from the team panels; it conflicts with the base and nothing was changed.${list} Run Team work.sync on it and send the instruction to its worker to resolve them, then review again and mark it ready.`;
}

// ─── A ready item's pull request (G) ───

export interface PullRequestNoteInput extends MergeNoteInput {
	pr: number;
	url: string;
}

/**
 * The note a coordinator gets when an item's pull request was merged on GitHub (source
 * `team_merge`, woken when idle): by a member's 「合并 PR」 (`by` names them) or by hand on
 * GitHub (`by` null). The item is merged; its worktree can be cleaned. Deterministic.
 */
export function pullRequestMergedNote(
	locale: Locale,
	input: PullRequestNoteInput & { method: string | null },
): string {
	const title = oneLine(input.title);
	const branch = input.branch ? ` (${input.branch})` : "";
	const url = oneLine(input.url, 300);
	if (locale === "zh-CN") {
		const who = input.by ? `${input.by} 在团队面板上` : "有人在 GitHub 上";
		return `「${title}」已通过 PR #${input.pr} 合并到 ${input.base}\n${who}合并了工作项 ${input.itemId}${branch} 的 PR（${url}）。它的 worktree 可以用 Team cleanup 清理（需要人批准）。`;
	}
	const who = input.by ? `${input.by} merged it from the team panels` : "It was merged on GitHub";
	return `"${title}" was merged into ${input.base} through pull request #${input.pr}\n${who}: work item ${input.itemId}${branch}, ${url}. Its worktree can be cleaned up with Team cleanup (a person approves it).`;
}

/**
 * The note a coordinator gets when an item's pull request conflicts with the base (GitHub says
 * DIRTY): the conflicting files from a local merge against `origin/<base>`, then work.sync, and
 * the coordinator pushes the branch and finishes the merge itself (P1a; no panel button any
 * more). File names are put on one line each.
 */
export function pullRequestConflictNote(
	locale: Locale,
	input: PullRequestNoteInput & { conflicts: readonly string[]; more: boolean },
): string {
	const title = oneLine(input.title);
	const branch = input.branch ? ` (${input.branch})` : "";
	const shown = input.conflicts.slice(0, 20).map((file) => oneLine(file));
	const more = input.more || input.conflicts.length > shown.length;
	const url = oneLine(input.url, 300);
	if (locale === "zh-CN") {
		const list = shown.length > 0 ? `冲突的文件：${shown.join("、")}${more ? " 等" : ""}。` : "";
		return `「${title}」的 PR #${input.pr} 与 ${input.base} 冲突\n工作项 ${input.itemId}${branch} 的 PR（${url}）无法合并。${list}对它跑 Team work.sync，把指令发给它的工人解决冲突；之后推送它的分支来更新这个 PR，按「合并」一节把它合完（按风险需要时先评审）。`;
	}
	const list =
		shown.length > 0 ? ` Conflicting files: ${shown.join(", ")}${more ? ", and more" : ""}.` : "";
	return `Pull request #${input.pr} of "${title}" conflicts with ${input.base}\nWork item ${input.itemId}${branch} (${url}) cannot be merged.${list} Run Team work.sync on it and send the instruction to its worker to resolve them; then push its branch to update the pull request and finish the merge as under Merging (review it first only where the risk calls for it).`;
}

/**
 * The note a coordinator gets when an item's pull request needs its worker: its checks turned
 * failing (at most 10 named), or a review on GitHub asked for changes.
 */
export function pullRequestBlockedNote(
	locale: Locale,
	input: PullRequestNoteInput & { failures: readonly string[]; changesRequested: boolean },
): string {
	const title = oneLine(input.title);
	const branch = input.branch ? ` (${input.branch})` : "";
	const failures = input.failures.slice(0, 10).map((name) => oneLine(name, 120));
	const url = oneLine(input.url, 300);
	if (locale === "zh-CN") {
		const why = [
			failures.length > 0 ? `检查失败：${failures.join("、")}` : "",
			input.changesRequested ? "GitHub 上的评审要求修改" : "",
		]
			.filter(Boolean)
			.join("；");
		return `「${title}」的 PR #${input.pr} 需要工人处理\n工作项 ${input.itemId}${branch} 的 PR（${url}）：${why}。看清原因后把修复交给它的工人；之后推送它的分支来更新这个 PR，按「合并」一节把它合完（按风险需要时先评审）。`;
	}
	const why = [
		failures.length > 0 ? `failing checks: ${failures.join(", ")}` : "",
		input.changesRequested ? "a review on GitHub asked for changes" : "",
	]
		.filter(Boolean)
		.join("; ");
	return `Pull request #${input.pr} of "${title}" needs its worker\nWork item ${input.itemId}${branch} (${url}): ${why}. Find out why and hand the fix to its worker; then push its branch to update the pull request and finish the merge as under Merging (review it first only where the risk calls for it).`;
}

// ─── Upgrade and disband notes ───
//
// One `sys` history row each (sources `team_upgrade` / `team_disband`, `schedule: "none"`),
// written when a person turns an existing session into a team coordinator or disbands its team
// while keeping the session (`teams/team-conversion.ts`). They state only the facts the
// coordinator protocol cannot know; the protocol itself reaches the session through its system
// prompt (a `context_update` row until the next compaction). Deterministic: the same inputs
// give the same bytes.

export interface TeamUpgradeNoteInput {
	/** The team name (the session's title from now on). */
	name: string;
	/** Who converted the session, or null when no person is known. */
	convertedBy: string | null;
	/** The session's working directory. */
	cwd: string;
	/** Whether that directory is in the project's main checkout (not a linked worktree). */
	mainCheckout: boolean;
	/** The project's main checkout, named when the working directory is another one. */
	mainCheckoutPath: string;
}

/** The note an upgraded session reads before its first coordinator request. */
export function teamUpgradeNote(locale: Locale, input: TeamUpgradeNoteInput): string {
	if (locale === "zh-CN") {
		const who = input.convertedBy ? `由 ${input.convertedBy} ` : "";
		const where = input.mainCheckout
			? `你的工作目录是 ${input.cwd}，在项目的主检出里。`
			: `你的工作目录是 ${input.cwd}，在项目的另一个检出里，不是主检出（主检出在 ${input.mainCheckoutPath}）。`;
		return [
			`团队升级：这个会话已${who}升级为本项目团队「${input.name}」的协调者。`,
			"上面的消息都写于升级之前；之前的指示仍然有效，除非系统提示词里的团队协调者规则另有规定。",
			"从现在起，把工作拆开交给子代理去做，用 Team 工具记录工作项。",
			where,
		].join("\n");
	}
	const who = input.convertedBy ? ` by ${input.convertedBy}` : "";
	const where = input.mainCheckout
		? `Your working directory is ${input.cwd}, in the project's main checkout.`
		: `Your working directory is ${input.cwd}, in a checkout of the project other than its main checkout (${input.mainCheckoutPath}).`;
	return [
		`Team upgrade: this session was turned into the coordinator of the team "${input.name}" in this project${who}.`,
		"The messages above were written before that; earlier instructions still apply unless the team coordinator protocol in your system prompt says otherwise.",
		"From now on, split the work and delegate it to subagents, and record the units of work with the Team tool.",
		where,
	].join("\n");
}

/** The note a session reads after its team was disbanded and the session kept. */
export function teamDisbandNote(
	locale: Locale,
	input: { name: string; disbandedBy: string | null },
): string {
	if (locale === "zh-CN") {
		const who = input.disbandedBy ? `${input.disbandedBy} ` : "";
		return [
			`团队已解散：${who}解散了团队「${input.name}」，这个会话不再是团队协调者。`,
			"团队协调者规则和 Team 工具不再适用；团队的工作项和动态已删除，它们的分支都保留着。",
			"对话作为普通会话继续，按人接下来的指示做。",
		].join("\n");
	}
	const who = input.disbandedBy ? ` by ${input.disbandedBy}` : "";
	return [
		`Team disbanded: the team "${input.name}" was disbanded${who}, and this session is no longer a team coordinator.`,
		"The team coordinator protocol and the Team tool no longer apply; the team's work items and activity were deleted; their branches were kept.",
		"The conversation continues as an ordinary session: follow the person's next instructions.",
	].join("\n");
}
