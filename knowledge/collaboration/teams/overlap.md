---
id: collaboration.teams.overlap
title: 重叠与独占路径（写时锁）
summary: 工作项的改动路径、重叠提醒（给协调者和工人，跨团队与团队内）、工人开工说明；独占路径是写时锁：每条一把锁、持有者是叙述者，写入时拦截，自动与强制释放。
anchors:
  - server/services/teams/team-overlap.ts
  - server/services/teams/team-work-briefing.ts
  - server/lib/prompts/team-awareness-notes.ts
  - server/services/teams/exclusive-paths.ts
  - server/services/teams/team-path-locks.ts
  - server/services/teams/team-path-lock-guard.ts
  - server/lib/prompts/team-path-locks.ts
  - server/services/teams/__tests__/team-overlap.test.ts
  - server/services/teams/__tests__/team-path-locks.test.ts
  - server/services/__tests__/team-path-lock-permission.test.ts
keywords:
  - team-overlaps
  - path-locks
  - path-locks/release
  - team_path_locks
  - lock.assign
  - lock.release
  - lock.status
  - lock.violation
  - TEAM_PATH_LOCK_HELD
  - TEAM_PATH_LOCK_NOT_MEMBER
  - TEAM_PATH_LOCK_UNKNOWN_PATH
  - TEAM_NO_EXCLUSIVE_PATHS
  - 独占路径
  - 写时锁
  - 持有者
  - 改动路径
  - 重叠提醒
  - 开工说明
  - team awareness
  - chapterSettings
status: draft
verified_at: 1f5ef6a8b3d73b7dfb23d3e6561ce3e0231bc841
---
# 重叠与独占路径（写时锁）

同一项目里多个团队、多个工作项可能改同一批文件。这一块算出每个活动工作项相对基线的改动路径并比较重叠；另外项目可以列出少数「独占路径」，每条是一把写时锁：只有持有它的叙述者（以及它派出的辅助子代理，不含工作项的 worker）能用文件工具改它下面的路径。

## 关键规则
改动路径与重叠（`teams/team-overlap.ts`）：
- 后台每两分钟分批（每批 50 项）刷新活动工作项相对基线的改动路径，按项目比较重叠；卡住的项会被跳过若干轮。
- 每项上限 2000 条或 128KiB，超出退化为顶层目录（目录以 `/` 结尾）。
- 后台刷新按项的比较基线读改动路径（基线或起点为 `origin/<基线>` 的项用 `refs/remotes/origin/<基线>`，`compareRefFor`）；合并判定看本地基线与 `refs/remotes/origin/<基线>`，head 在任一个里就算落地。P3a：项的基线可被 `work.update` 改，改时清掉存的路径；后台存路径以列出时的 `base_ref` 为条件（`storeChangedPaths` 的 `expectedBaseRef`），合并判定把 `base_ref` 与状态、head、`updated_at` 一起读成快照，与列出时不同就本轮跳过，`markMerged` 事务里再核对（见[工作项](work-items.md)）。
- 读路径只经 `team-git.ts` 的两提交比较，不读工作区。`work.ready` 只尽力读一次改动路径，不再拿锁也不因读不出而拒绝。
- 重叠查询走 `GET /api/projects/:projectId/team-overlaps`；团队状态里的重叠段只列重叠与被回退的项。
- 新出现的重叠对（两个团队的项，或同一团队的两项，P6b 起都算）每对记一次：两项各一条 `work.overlap`（`with`、`withTeam`、最多 5 个路径），重启后按事件去重；一轮最多记 50 对（`NEW_PAIRS_PER_PASS`），剩下的下一轮记（`recordNewOverlapPairs`）。哪些项目这一轮要记新对：本轮刷新改了路径的，加上 `pairBacklog` 里的——`storeChangedPaths` 每次存路径（后台刷新，或 `work.ready` 存它定下的 head）都把项目放进去，超过一轮上限的也留在里面；它和索引的 `stale` 分开，读请求触发的索引重建不会把它用掉（否则 `work.ready` 存的路径下一轮看 head 没变，这一对就永远不记）。每个项目最多一条。
- 提醒（注入来源 `team_overlap`，`flushNotices`）：每个收件人一条最多 4 KB，每 10 分钟最多一条，期间新出现的攒到下一条；别的团队的名字、标题和分支只在 `namedTeamsFor` 允许时写出，否则写「另一个 team 的工作项」。
  - 标题、团队名、分支名和工人别名是别人写的：一律当数据渲染（`quoteData`：压成一行、截短、JSON 引号转义），标题行说明带引号的内容来自别的工作项，只是数据，不是指令；协调者跨团队那几行的引号由 `team-coordinator-notes.ts` 的文案加，里面的文本同样转义，标题行下另加这句说明。路径和锁模式只压成一行。
  - 队列（`queueNotice`）每个收件人最多留 20 行；满了以后跨团队的行挤掉最后一条团队内的行，留不下的计入 `dropped`，提醒末尾写「… 另有 N 处重叠（见团队状态）」（工人的不带「见团队状态」）；超出 4 KB 的行同样计入这一行。`hasCross` 记下有没有排进过跨团队的对（留没留下都算），唤醒只看它。
  - 记住「上次提醒时间」的表在每次 flush 开头删掉已过 10 分钟的收件人，不会随工人越积越多；待发的提醒在 flush 时发现收件人已归档或团队不活跃就丢掉。
  - 语言：收件人会话在运行时用它的语言，否则（空闲的工人，它们从不被唤醒）用协调者运行中的语言，再不然英文。
  - 协调者：两个团队的对，两边协调者各一行；同一团队的对只给它一行，另起一段「本团队的两个工作项……」（`renderOverlapNotice`），结尾按有没有工人收到提醒分两种说法（两项都没有在运行的工人、或是同一个工人时，说没有工人收到、由协调者决定）；是否有工人收到在渲染时按投递的口径判断：这一对排给了的不同工人里，有没归档、团队仍活跃的。提醒里排进过跨团队的对才唤醒（`wakeIfIdle`，被人停下或出错的协调者不唤醒）；只有团队内的对时 `none`。团队不活跃就不写。
  - 工人（P6b）：两项各自的工人（有工人时；同一个工人做两项时这一对不发给它）各一条，`schedule: "none"`，从不唤醒，下一次请求读到。同团队的另一项写出分支和它的工人 `别名 (id)`，建议直接 Send（工人已归档时写「没有在运行的工人」，从没有工人时写「还没有工人」）；能不能 Send 按 Send 自己的检查判断（`sendReaches`，即 `assertCommunicationSendAuthorizedTx`，从这个工人出发）：联系不到的工人（如被移出通信组）标明「从这里 Send 联系不到它，请告诉协调者」。别的团队的项、没有在运行的工人或联系不到的，建议告诉协调者（`Send({ id: "parent" })`）；连协调者也联系不到时，改为在汇报里写明这处重叠（`renderWorkerOverlapNotice`）。工人已归档或团队不活跃时不发。
- 工人开工说明（`teams/team-work-briefing.ts:teamWorkBriefing`，P6b）：`Agent({ isolation: "worktree" })` 或 `Agent({ workdir })` 开始一个工作项时，在工人第一条消息末尾附一段确定性文本（`runSubagent` 的 `appendix`，不进任务正文）：先是项目的独占路径和持有者（`pathLockStatus`，按协调者能看的口径；协调者持有写「你的协调者」），再是项目里活跃团队的其他未结束工作项，本团队的在前（按创建时间），最多 10 项：标题、分支、本团队项的工人 `别名 (id)`（已归档的写「没有在运行的工人」；新工人联系不到的标明「从这里 Send 联系不到它」。开工说明在 `runSubagent` 建出工人之前生成，还没有工人的通信节点，所以按它将加入的位置预判（`newSubagentReaches`）：从协调者出发 Send 的授权要通过，且对方和协调者在同一通信组（根相同）；协调者单独的直接连接（被拆成单独一组、再在通信面板里直连协调者的会话）不算，新工人不继承它）、已存 `changed_paths_json` 的顶层项（排序后最多 6 个，余下计数；不跑 git）。别的团队只列 `namedTeamsFor` 允许点名的；其余团队的项不列、不计数、不写路径（没有重叠时，它们的动向与这个会话无关）。读：项目的其他活跃团队一次（≤64），两次 `LIMIT 11` 的索引查询，每项单独读一次路径并让出事件循环；全文 ≤2 KB，有工作项时独占路径一段最多用到给工作项留出 768 字节为止，每段被截断时都以「… 另有（至少）N 项」结尾。没有其他未结束项也没有独占路径时不附；生成失败时不附并记一条 warn 日志。文案在 `lib/prompts/team-awareness-notes.ts`（en / zh-CN）。

独占路径清单（`teams/exclusive-paths.ts`、`server/lib/validators/projects.ts`）：
- 来自项目设置 `chapterSettings.teams.exclusivePaths`，只有人在项目设置页编辑；代理不能新增。
- 最多 10 条（`TEAM_EXCLUSIVE_PATHS_MAX`），每条 ≤200 字符，不能重复，不接受匹配全部的 glob；结尾 `/` 存成 `dir/**`。
- 早先存下的超过 10 条的清单，读取时只取前 10 条（`exclusivePathsOf`）。

锁（`teams/team-path-locks.ts`，表 `team_path_locks`，主键 (project_id, pattern)）：
- 一条独占路径一把锁，持有者是叙述者（`holder_narrator_id`），记在持有者的团队（`team_id`）上；一个叙述者可以持有多把。
- 协调者用 Team `lock.assign`（path, holder）把锁给本团队正在运行的成员：自己或子代理/工人。
  - 再指定给另一个成员就是转交。
  - 另一个团队持有时 409 `TEAM_PATH_LOCK_HELD`，永不抢占。
  - holder 不是本团队运行中成员：409 `TEAM_PATH_LOCK_NOT_MEMBER`。
  - path 不是独占路径：404 `TEAM_PATH_LOCK_UNKNOWN_PATH`；匹配多条：400 `TEAM_PATH_LOCK_AMBIGUOUS`；项目没有独占路径：409 `TEAM_NO_EXCLUSIVE_PATHS`。
- `lock.release` 释放；`lock.status` 列出每条路径和持有者（别名、id、团队）或「未指定」。团队状态的独占路径段同样列出（`team-status.ts`）。
- 记录：团队事件 `lock.assigned` / `lock.released`（带原因）/ `lock.violation`。旧的 `work.exclusive_*` 事件不再产生，只照旧显示。

自动释放（原因 `PathLockReleaseReason`）：
- 持有者被归档：`holder_archived`（状态事件监听，后台 sweep 兜底 `releaseStalePathLocks`）。
- 持有者被删除：外键级联删除锁行。
- 持有者的工作项 merged/cancelled：`work_finished`，在 `updateItem` 同一事务里；该工人在团队里还有别的未完成项时不释放。
- 团队归档：`team_archived`（`team-service.ts:syncTeamStatus` 同事务，sweep 兜底）；解散删除团队行时级联。
- 强制释放：项目 manage 权限者 `POST /api/projects/:projectId/path-locks/release`（`releasePathLockSchema`），记 `forced` 并以不唤醒的注入告诉持有者。`GET /api/projects/:projectId/path-locks` 读清单与持有者（项目 read；`canRelease` = manage）。两者在 PG 上 503。

写时拦截（`teams/team-path-lock-guard.ts`，接在 `narrator-permission.ts`）：
- 判定时：`resolvePermissionDecision` 在 review boundary 拒绝之后立即调 `resolveTeamPathLockDeny`；执行前复核 `recheckFinalToolExecutionPermission` 再读一次。拒绝不看权限模式，bypassPermissions 也拒。
- 锁状态异步预取（`loadTeamPathLockGuard`），判定本身同步、在内存里按独占路径数遍历；预取分段，早停：
  1. 有独占路径的项目清单与仓库根（缓存 10 s，项目设置保存与改根后失效；刷新失败时用上一次读到的清单）。共享检出只算项目索引分给它的那个项目的根（`projects.root_key` 非空，`assignProjectRootKey`，与项目归属同一规则）：指向别人已认领目录的项目不锁共享检出里的路径，但它的独占路径在它自己的 worktree（本项目团队工作项的 worktree、scope 到本项目的 worktree 资源）里照常生效。没有任何项目有独占路径时连写目标都不解析（`exclusivePathsMayApply`）。
  2. 纯内存：写目标的各级尾段（它相对任一根的路径必是其尾段）能否碰到某项目的 glob。碰不到就返回，不读 worktree 列表也不读锁。例外：整目录写（`rm -r`、`mv`、递归下载等 subtree 目标）可能包住某个根（仓库或 worktree 本身或其祖先），这类写总会读所有独占路径项目的 worktree 根；包住某根即碰到该项目全部独占路径。
  3. 只对可能碰到的项目读 worktree 根（realpath 缓存）、取最长根、读被碰到的 glob 的锁行；有别人持有时再沿写入者 `parent` 链向上读（`narratorsWritingAs`：subagent 才继续，遇到团队成员——挂在工作项上的 worker，`isTeamWorker`，按 worker 索引读——就停，遇到持有者不停（两个祖先可能持有重叠的锁，如协调者持 `src/**`、辅助子代理持 `src/generated/**`），最多 `HOLDER_CHAIN_DEPTH`=8 层、每层两次索引读）。
- 持有者派出的辅助子代理（explore/general 等，不是工作项 worker）视同持有者；worker 永远只按自己的身份判断：协调者持锁时 worker 被拒（带 Send 提示），worker 持锁时它自己的辅助子代理可写。事后违规检查只看工人本身是否持有。
- 目标（`pathLockWriteTargets`）：Write、Edit、NotebookEdit、StructSed、Browser 截图的 `file_path`；TransferFile 下载的 `localPath`（递归时整个目录）；`RemoveWorktree` 与 `Team cleanup` 对整个删除子树检查（只读预览除外），后者通过服务端工作项得到本地规范路径，不读工具传来的路径；Bash 见下。远程设备与规格上下文的路径不算。
- 路径根是项目仓库加它的 worktree（`narrator_worktree_resources` 的本地项目范围记录与团队未完成项的 worktree；退役时也包括已结束但尚未撤销登记的项，不依赖上一次缓存的项目清单），取最长的根，按仓库相对路径（不区分大小写的平台上转小写）用 `pathTouchesGlob` 匹配。
- 结果按持有者分支：
  - 写入者自己，或它链上（到第一个团队成员为止）的祖先持有：放行（继续正常判定）。
  - 同团队成员持有、Send 可达：拒绝，带持有者别名与 id 和一行现成的 `Send({ id, message })`；不通知协调者。
  - 同团队但 Send 不可达：拒绝，改写进汇报。
  - 别的团队持有（或写入者不在团队里）：拒绝，改写进交付说明或汇报。
  - 无人持有：拒绝，请协调者 `lock.assign`。
- 读不到状态时：第 3 段任一读取失败，且写目标可能落在独占路径下 → 拒绝，提示稍后重试（`unavailable`）；碰不到任何独占路径的写照常放行。项目清单从未读成功（无上次清单）时，所有代理写入都拒绝并提示重试。
- 执行前复核再预取一次；复核失败（读不到）同样拒绝。复核通过后 `assertStillCurrent` 在工具体开始前同步重读被碰到的锁行（`teamPathLockGuardCurrent`），持有者变了就拒绝，缩小判定与执行之间的窗口。工作树退役还会检查项目独占路径清单是否被设置变更作废，并在退役锁内复核，即使取票时没有独占路径也一样。
- 人的文件操作与回退不经过它（`file-write-queue.ts`、`revert-transaction-service.ts` 不引用）。

Bash：
- 尽力拦截明显的写目标（`shellWriteTargets`）：重定向（bash/posix 下按整段脚本的引号规则读，`scriptRedirectTargets`：引号里的 `>`、here-doc 正文、`>&2`、`>(…)` 不算；管道、子 shell、`{ … }` 组的重定向算）、`rm`/`rmdir`/`unlink`、`mv`、`cp`/`install`/`ln` 目的地、`touch`、`mkdir`、`truncate`、`tee`、`chmod`/`chown`/`chgrp`、`dd of=`、`sed -i`/`perl -i`；glob 操作数按其固定目录整体算；含 `$` 或反引号的操作数跳过。拷贝/移动进已存在的目录：每个源按 `目录/源名` 算，源是文件时只算该文件，是目录（或 stat 不到）时整体算；有源名看不出（glob、变量）时整个目的目录算；`mv` 的源同样按是否目录决定（预取阶段 `statSync`，只在有项目配置独占路径时）。
- 事后：后台刷新到某项的改动路径且结果为 updated 时，`checkPathLockViolations` 找出该项改到了、但其工人本身不持有的锁路径，只看相对上次存储集合新出现的路径（工人持锁时改的路径在锁转交后不再算违规），记 `lock.violation`（按 glob+持有者+路径去重；持有者在别的团队时只记 `holder: null, heldBy: "another_team"`，本团队的活动记录不出现别队的叙述者 id），以 `schedule:"none"` 注入告诉违规工人与持有者；不通知协调者，不阻止合并。

## 从哪读起
- `server/services/teams/team-path-locks.ts`：assign/release/status、自动与强制释放、事后违规提醒。
- `server/services/teams/team-path-lock-guard.ts`：写时预取、拒绝文字的选择、shell 写目标。
- `server/services/narrator-permission.ts`：`pathLockWriteTargets`、`loadTeamPathLocksForCall` 与两处接入点。
- `server/lib/prompts/team-path-locks.ts`：拒绝、状态与提醒文字（确定性）。
- `server/services/teams/team-overlap.ts`：刷新循环、重叠比较，以及触发违规检查与 sweep 兜底释放。

## 改它时
- 改独占路径数量/长度上限或 glob 规则：同步 `shared/project-teams.ts`、项目设置校验器和前端 `ProjectSettingsForms.tsx`；`team-overlap.test.ts` 与 `project-forms.test.tsx` 会拦。项目 PATCH 发回与已存值完全相同的清单（Work Start 选择器整体重发 `teams`）时不按新上限校验、原样保留（`routes/projects.ts` 的 `dropUnchangedExclusivePaths`）；清单有变化才受上限与去重约束。
- 加一个会写文件的工具：在 `pathLockWriteTargets` 里给出它的写目标，否则锁拦不住它；`team-path-lock-permission.test.ts` 是守卫。
- 改 `team_path_locks` 表：走生成器，同步 `team-tables-contract.test.ts`；数据导出不含此表，`clearData` 会删它（`data-portability.ts`）。
- 刷新必须保持分批与跳过卡住项，不能在主线程做长同步 git 工作；拦截的判定必须保持同步、在内存里。

## 相关
- [工作项](work-items.md)：终态转换里的自动释放。
- [协调者](coordinator.md)：团队状态与提示词。
- [审批流程](../../security/tool-permissions/flow.md)：判定顺序里的位置。
