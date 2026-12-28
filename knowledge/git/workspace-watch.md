---
id: git.workspace-watch
title: 工作区归属与监听
summary: git 工作区的访问范围、改动归属、文件监听，以及 git 管理服务。
anchors:
  - server/services/local-executor-git.ts
  - server/services/local-executor-git.test.ts
  - server/services/local-executor-git-fallback.test.ts
  - server/services/__tests__/git-workspace-consistency.cases.ts
  - server/services/__tests__/git-workspace-consistency.local.test.ts
  - server/services/__tests__/git-workspace-consistency.executor.integration.ts
  - server/services/git-workspace.ts
  - server/services/git-workspace.test.ts
  - server/lib/shared-fresh-runs.ts
  - server/lib/shared-fresh-runs.test.ts
  - server/services/git-workspace-access.ts
  - server/services/git-workspace-access-scan.ts
  - server/services/git-workspace-path-policy.ts
  - server/services/git-workspace-attribution.ts
  - server/services/git-workspace-watch.ts
  - server/services/git-management-service.ts
  - server/websocket/git-workspace-ws.ts
  - server/services/git-workspace-attribution.test.ts
  - server/services/git-workspace-watch.test.ts
  - server/services/git-workspace-watch-events.test.ts
  - server/services/workspace-change-source.ts
  - server/services/workspace-change-source.test.ts
  - server/services/git-workspace-access-scan.test.ts
  - frontend/lib/api/git.ts
  - frontend/lib/api/workspace-context.test.ts
  - frontend/lib/git-workspace-subscription.ts
  - server/services/narrator-git-summary.ts
  - shared/git-workspace-events.ts
  - shared/git-workspace.ts
keywords:
  - GIT_WORKSPACE_CHANGED
  - GIT_WORKSPACE_ACCESS_CHECK_UNAVAILABLE
  - git_workspace_subscribe
  - git_workspace_snapshot
  - git_workspace_changed
  - git_workspace_refresh
  - /api/narrators/:id/git/workspace
  - /api/narrators/:id/git/summary
  - /api/narrators/:id/git/modifications
  - workspaceKey
  - repositoryKey
  - access_denied
  - git:staging_lists_changed
  - 改动归属
  - file_attributions
status: draft
verified_at: 083fdbc5523c793b760c860681fda39c1653fc52
---
# 工作区归属与监听

一个叙述者对应哪个 git 工作树、当前用户能不能读写它、谁改了哪些文件、改动如何推给订阅者。git 命令本身与状态缓存见 [git 服务与状态](service-status.md)。

## 关键规则
- 工作区由叙述者解析，不信任客户端路径：`resolveNarratorGitTarget` 取叙述者的 cwd 与设备。远程设备取 `workspaceDirectories` 中该设备记录的目录（旧行回退其 `workspaceContext`），没有记录时才用设备 `defaultCwd`；本地用会话 cwd。随后探测 `rev-parse`（超时 10s、输出 32KB），得到 `GitWorkspaceState`（ready / not_git / missing_directory / git_unavailable / access_denied / device_offline / unsupported），并以 `sha256(设备, 根路径)` 算出 `workspaceKey` / `repositoryKey`。裸仓库一律 unsupported（`git-workspace.ts:probeLocalGitWorkspace`）。本地探测按目录合并（`lib/shared-fresh-runs.ts:SharedFreshRuns`）：调用者只加入还没开始的那次，正在跑时后来的一起等下一次，所以结果不会比请求旧；最后一个调用者取消时才中止进程。共享的只有目录事实，访问判定仍按会话各做一遍。
- 请求带的 `workspaceKey` 与当前解析结果不符就报 409 `GIT_WORKSPACE_CHANGED`（`assertGitWorkspaceKey`）；`cachedDiscovery` 仅用于展示类读取，写操作始终走未缓存探测。
- 访问判定 `authorizeGitTargetForPrincipal`：总预算 30s，工作区解析后的项目与路径检查再限 5s（`GitAccessScan`，超时报 503 `GIT_WORKSPACE_ACCESS_CHECK_UNAVAILABLE`，即失败关闭）。依次检查叙述者 ACL、上下文项目、远程设备授权、OAuth 运行时策略、执行策略对 cwd/根/仓库路径的读写（`gitPathPolicyAllows`，整树操作不能跳过被禁子目录），并对本地后端拒绝 NarraFork 数据目录与 .ssh/.aws/.gnupg/.kube 等密钥路径（私有目录的真实位置最多复用 5 秒，见[审批流程](../security/tool-permissions/flow.md)的受保护路径）。
- 被拒原因：`gitPathPolicyDecision` 的 `deny` 判定带上挡路的黑名单规则（`evaluatePath` 造成的拒绝没有），`authorizeGitTargetWithinBudget` 把它作为 403 `GIT_WORKSPACE_ACCESS_DENIED` 的 `details = { denial: { code: "directory_rule", rulePath?, source?, projectId? } }` 抛出；`redactDeniedTarget` 把同一个 `denial` 写进 `access_denied` 的占位工作区（之后 `requireReadyGitTarget` 的 403 也带它），`getNarratorGitSummary` 的 403 占位工作区和订阅的 `git_workspace_error`（`kind: "denied"`）也带它（`gitWorkspaceDenialIn`）。`source` 说明规则设在哪里：`global`、`project`（附 `projectId`）、`narrator`（本会话自己的），以及 `parent`（策略来源链上的其他会话；按规则的 `ownerId` 与本会话不同判断，`directoryRuleDenial`）。`rulePath`、`source`、`projectId` 只给管理员或叙述者所有者（`principal.isAdmin || narrator.ownerUserId === principal.userId`），其他调用者只拿到 `{ code: "directory_rule" }`：规则路径会透露 `redactDeniedTarget` 抹掉的工作区路径。`denyAll` 规则设在工作树内、就是工作树或在它的上级目录时，整个工作区都不可管理（改 `denyWrite`、停用或删除规则即可恢复，见 `git-workspace.test.ts` 的 `a denyAll directory rule inside the worktree names itself in the refusal`）。
- 工作树退役预检、删除和恢复专用 `authorizeGitWorktreeRemovalForPrincipal`：在会话和仓库的写授权之外，还按目标规范路径复核设备、权限、保护目录和相关项目。仅当 cwd 或检出根因子目录白名单而非黑名单被拒时，才可用精确目标的 `full` 或主树 `.worktrees` 的 `full`（仅直接子项），并返回 `removalOnlyPath` 交退役服务核实同仓 Git 清单和 ready 登记。仅对账已开始的退役时可用未决日志中同路径同仓的 ready 登记快照，不扩展新删除权限；一般 Git、列表、创建和 Git 元数据路径均不享此例外。见 `git-workspace.test.ts` 的 `single-worktree retirement authorization`。
- 非管理员还要过「相关项目」检查：路径祖先或其子孙登记为别人的项目时，必须对该项目有读权限，写权限取交集；被拒绝时目标被抹掉路径和键，只剩 `access_denied`（`redactDeniedTarget`）。`capabilities.write` 为假时写请求直接 403。
- 改动归属：`collectGitAttributionScopes` 从 `file_attributions` 按设备和工作区路径前缀取候选 cwd（最多 64 个候选、32 个范围），逐个重新探测确认仍属同一工作树（预算 5s，探测结果缓存 30s、256 项），超限则 `truncated`。`redactGitModificationView` 把调用者读不了的叙述者替换为未知角色并去掉工具调用线索，而不是丢弃这些改动。
- 监听池 `GitWorkspaceWatchPool` 按「设备:workspaceKey」去重，有订阅才探测，最多 128 项、并发探测 4。每 3s 取一次指纹（worktree/index/refs/head/stash）；本地用 `git status`、`rev-parse HEAD`、`stash list`、`diff --cached`，每条命令超时 5s、输出 128KB；输出超限或工作树含目录项时标记 uncertain，worktree 不确定时降到 30s 一次；旧版远程设备无 watch 能力时同样 ≥30s。失败按 2 的幂次退避，上限 60s。
- 事件驱动（`workspace-change-source.ts`）：本机工作区在原生 watcher 开启（`NARRAFORK_ENABLE_NATIVE_WATCHER=1`，默认关）、根目录在可靠文件系统（Linux 排除 NFS/SMB/CIFS/FUSE/9p 等，Windows 排除 UNC）、`.git` 元数据的非递归 `fs.watch` 正常、且没有被跟踪文件落在 watcher 排除目录（`git ls-files` 检查 `DEFAULT_EXCLUDE_SEGMENTS`/后缀）时，3s 定时探测换成「文件或 `.git` 变化才探测，至少间隔原定时间隔，另有 60s 安全轮询」（`GitWorkspaceWatchPool` 的 `GitWatchChanges`、`eventDriven`）。事件 200ms 去抖、最长 1s 合批、单批超 256 路径记为 overflow；最多 32 个根。任一条件不满足或 watcher 失效（`liveChanged(false)`）就回到原轮询；远程设备与执行器工作区始终轮询。代价：未跟踪且落在排除目录里的新文件在事件模式下最多晚 60s 出现。
- 指纹变化后：HEAD/refs 变化清发现缓存；失效 git 状态缓存并标脏，1s 节流后重取状态、行统计与状态分页，推送带 `revision` 的快照（文件最多 200 个、JSON 约 128KB，超出折半）；此外每 60s 强制复核一次。`git:workspace_invalidated` 事件（本服务写操作也会发）同样触发标脏。
- 暂存列表元数据（SQLite/WAL）在每轮探测前先采样，变化发 `git:staging_lists_changed`；这条链路不依赖 git 命令成功（`probeGitWatch`）。细节见 [暂存与变更列表](staging.md)。
- 推送走叙述者 WebSocket 的 git 订阅（`git-workspace-ws.ts`）：每个订阅先过上面的授权；socket 发送缓冲超过 256KB 就关闭连接（1013）要求重连，不静默丢消息。
- `git-management-service.ts`：`await gitManagementService(target)` 远程设备返回远程 git 服务；本地在执行器不可用或选了 `inProcess` 时返回 `gitService`，`git.workspace` 路由到本机执行器时（S2：默认走执行器，设置 `workspace.executorRoutes["git.workspace"]` 选 `inProcess` 留在进程内；`local-executor-git.ts:localExecutorGitBackend`）返回同一个远程 git 服务，但带 `local` 选项：状态结果用 `localExecutorGitStatusQueryKey`（`["local", 路径, "local-executor"]`，本地失效能命中，又不和进程内结果混用，执行器的摘要可能缺行统计），写操作先拿进程内的 `withWorktreeLock`（和暂存列表、工作树生命周期互斥，HTTP 请求里同样 500ms 拿不到就 409），写完再 `invalidateStatus`；执行器拒绝不带身份的写，所以调用方没给身份时，提交和暂存先用 `git-service.ts:gitService.hostIdentity`（`git var GIT_AUTHOR_IDENT`/`GIT_COMMITTER_IDENT`）取这台机器上 Git 本来会用的身份再发，和进程内一致；取不到名字或邮箱就不发，执行器照常报错。两种实现由同一组一致性用例约束（`__tests__/git-workspace-consistency.cases.ts`：进程内在主 CI 跑，`.executor.integration.ts` 在 executor 工作流用真执行器跑，并打印状态读取的 p50/p95 对比）。全部丢弃时，已暂存的新文件两边都保留（仍为已暂存、文件还在），有专门的用例。连接刚断开时选了 `executor` 报 503，`auto`（S2 起）记一次回退并走进程内。`auto` 时每次调用执行器没能接的也改由进程内做（`local-executor-git.ts:withInProcessGitFallback` 包一层，同名方法交给 `gitService` 重做并记一次回退；`remote-git-service.ts` 带 `local.fallBack` 时把这类失败抛成 `LocalExecutorGitNotServedError`）：写操作只在确定没发出时（`device-rpc-not-sent.ts:wasRpcNotSent`：离线、连接已换、缺特性、调用队列满），读操作另加执行器中途断开（`DeviceOfflineError`/`DeviceConnectionChangedError`），以及执行器缺某项子特性（行统计、提交预览、分支、切换分支、推拉）。执行器自己的回答（如 git 报错）、超时、和已发出的写不回退，写照旧报"结果可能不确定"；选了 `executor` 时什么都不回退。变更列表、暂存列表、状态分页和行统计仍在进程内。监听（`git-workspace-watch.ts:probeGitWatchFacts`）对路由到执行器的本地目标和远程设备走同一段（`watch` 操作，无 watch 特性时用 status/fullDiff/stashList），暂存列表状态仍由进程内探测；状态分页读取以授权后的 workspaceKey 为界，每页独立授权。

- WebSocket 帧（`shared/git-workspace-events.ts`）：客户端发 `git_workspace_subscribe`/`git_workspace_unsubscribe`/`git_workspace_refresh`；服务端回 `git_workspace_subscribed`、`git_workspace_snapshot`、`git_workspace_changed`、`git_workspace_staging_observation`、`git_workspace_staging_lists_changed`、`git_workspace_error`。视图分 summary 与 details，只有 details 才带文件列表与逐文件行统计。
- 叙述者头部的 Git 摘要走 `GET /:id/git/summary`（`narrator-git-summary.ts:getNarratorGitSummary`）：只做授权后的发现（15 秒上限），不扫状态与 diff；拒绝时返回 `access_denied` 的占位工作区，其他异常返回 null 让前端重试；若发现期间 `workspaceRevision` 已变则返回 null，避免用新事实标注旧详情。
- 前端 `lib/git-workspace-subscription.ts:GitWorkspaceSubscriptions`：每个 QueryClient 一个观察者，同一工作区的事实共享、授权不共享；授权状态 waiting/authorized/paused/refresh_required/denied/workspace_changed；事实缓存键由 `gitFactKey`/`gitSnapshotKey` 生成，summary 与 details 分开；`lib/api/git.ts` 是 HTTP 客户端与 `gitTargetKey`。`hooks/useGit.ts:useGitWorkspace` 在没有可用 target 时把被拒（403、`access_denied` 占位工作区或已记下的拒绝）算作 `denied`，401/404 才是 `refresh_required`；`accessDenial` 依次取订阅记下的原因（`getDenial`）、403 body 的 `details.denial`、占位工作区的 `denial`。被拒的会话收到自己的 `permission:policy_changed` 时重新查询（`retryDeniedWorkspace`：有订阅就 `refreshDenied` 重新订阅，否则让 `gitWorkspace` 查询失效）；这个事件只发给规则所在的会话，项目、全局、父会话的规则变更要靠重试按钮。原因的解析在`lib/git-workspace-denial.ts`，文案在 `git` 命名空间的 `workspace.denial.*`。

- `frontend/lib/api/git.ts:reconcileNarratorWorktreeRemoval` 将 `workspaceKey`、原路径和 `expectedRevision` 发往 `POST /narrators/:id/git/worktrees/removal/reconcile`。这是单独的登记核验操作，不复用创建回执、不重试删除；`frontend/lib/api/workspace-context.test.ts` 核对 URL 与请求体。退役流程见 [会话 worktree](worktrees.md)。

## 从哪读起
- `git-workspace.ts:resolveNarratorGitTarget`；`git-workspace-access.ts:authorizeGitTargetWithinBudget`。
- `git-workspace-watch.ts:GitWorkspaceWatchPool.tick`、`probeGitWatch`。
- `git-workspace-attribution.ts:collectGitAttributionScopes`。

## 改它时
- 加一个读取 git 状态的新接口或订阅：必须经 `git-workspace-access.ts:authorizeGitTargetForPrincipal`（内部带预算的 `authorizeGitTargetWithinBudget` 未导出），不得信任客户端路径，写操作还要查 `capabilities.write`；新增路径策略改 `git-workspace-path-policy.ts`（整树操作不能跳过被禁子目录）。测试 `git-workspace.test.ts`、`git-workspace-metadata-access.test.ts`、`git-workspace-access-scan.test.ts`。
- 加一种指纹类别或推送字段：`shared/git-workspace-events.ts` 的类型、`git-workspace-watch.ts` 的探测与 `git-workspace-ws.ts` 的发送、前端 `git-workspace-subscription.ts` 的处理要一起改；测试 `git-workspace-watch.test.ts`、`git-workspace-watch-local.test.ts`、`git-workspace-watch-integration.test.ts`。
- 改归属视图：`git-workspace-attribution.ts` 的候选与范围上限，被读者读不了的叙述者必须脱敏而不是丢弃（`git-workspace-attribution.test.ts`）。
- 不变量：访问检查超时按失败关闭（503）；WebSocket 缓冲超限就断开重连，不静默丢消息；`workspaceKey` 不一致报 409。

## 相关
- [git 服务与状态](service-status.md)
- [暂存与变更列表](staging.md)
- [会话 worktree](worktrees.md)
