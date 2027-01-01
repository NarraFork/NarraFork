---
id: collaboration.recent-tabs
title: 最近标签页
summary: 每个用户的侧栏标签：会话、文件夹、固定的项目与团队；记录、运行时信息、作为通知和提醒的接收人来源。
anchors:
  - server/services/user-preferences-service.ts
  - server/services/recent-tabs-service.ts
  - server/services/recent-tab-teams.ts
  - server/services/recent-tab-projects.ts
  - frontend/components/nav/recent-tab-menu-target.ts
  - shared/recent-tabs.ts
  - server/routes/user-preferences.ts
  - server/db/schema.ts
  - frontend/components/nav/RecentTabIcon.tsx
  - frontend/components/nav/NarratorStatusIcon.tsx
  - frontend/components/nav/PinToSidebarButton.tsx
  - frontend/components/nav/recent-tab-page-pin.ts
  - frontend/components/nav/RecentTabBackgroundBubble.tsx
  - frontend/components/nav/RecentTabDetailCard.tsx
  - frontend/components/nav/RecentTabDropIndicator.tsx
  - frontend/components/nav/RecentTabFolderEditModal.tsx
  - frontend/components/nav/RecentTabFolderRows.tsx
  - frontend/components/nav/RecentTabMenu.tsx
  - frontend/components/nav/RecentTabs.tsx
  - frontend/components/nav/narrator-status-icon-logic.ts
  - frontend/components/nav/recent-tab-drag-model.ts
  - frontend/components/nav/recent-tab-drop-target.ts
  - frontend/components/nav/recent-tab-drop-target.test.ts
  - frontend/components/nav/recent-tab-keyboard-context-menu.test.tsx
  - frontend/components/nav/recent-tab-folder-icons.ts
  - frontend/components/nav/recent-tab-hover.ts
  - frontend/components/nav/recent-tab-keyboard-nav.ts
  - frontend/components/nav/recent-tab-new-session.ts
  - frontend/components/nav/recent-tabs-logic.ts
  - frontend/components/nav/useRecentTabExternalDrop.ts
  - frontend/components/nav/useRecentTabsDrag.ts
  - frontend/components/nav/recent-tabs-composer-drop.browser-fixture.tsx
  - frontend/components/nav/recent-tabs-composer-drop.browser.test.ts
  - frontend/components/nav/useRowSwipe.tsx
  - frontend/hooks/recent-tab-folders.ts
  - frontend/hooks/recent-tabs-utils.ts
  - frontend/hooks/useFolderDisplay.ts
  - frontend/hooks/useRecentTabKeyboardNav.ts
  - frontend/hooks/useRecentTabs.ts
  - frontend/hooks/useRecentTabsWS.ts
  - frontend/lib/recent-tabs-owner.ts
  - frontend/lib/api/settings.ts
  - frontend/hooks/useRecentTabsWS.test.ts
  - frontend/lib/narrator-ws-manager.ts#isStatusVersionStale
  - shared/recent-tab-layout.ts
keywords:
  - /api/user-preferences/recent-tabs
  - user_recent_tabs
  - user_recent_tabs_meta
  - user:recent_tabs_delta
  - RECENT_TABS_STORAGE_LIMIT
  - STALE_CURSOR
  - RECENT_TABS_UNDO_CONFLICT
  - recent_tab_archive_marks
  - 侧栏标签
  - 最近会话
  - 标签文件夹
  - recent_tabs_group_mode
  - useRecentTabs
  - 固定到侧栏
  - PinToSidebarButton
  - enrichProjectTabs
  - isCoordinatorSessionTab
  - recentTabStateQueryKey
  - 团队标签
  - team tab
  - pendingApprovalCount
  - project_id
status: draft
verified_at: ad239d84a582cd76d099627e43c369f2fde1c6fd
---
# 最近标签页

侧栏里每个用户自己的一份标签列表（叙述者、子代理、用户手建的文件夹，以及从项目页、团队徽标弹层固定进来的项目与团队），存在 `user_recent_tabs` 表，每个标签一行。除了侧栏，它还是「谁在关注某个叙述者」的索引：通知、IM 提醒、会话重命名等都靠它找人；团队标签不进这个索引。

## 关键规则

- 拖动外层行时，上下键按相邻行的键确定插入位置。键盘排序不依赖指针坐标，不合并文件夹；成员仅在所属文件夹内移动。内层按钮的 Enter 和空格仍执行导航或展开。
- Shift+F10 和菜单键打开行菜单，定位完成后聚焦第一个可用操作。方向键、Home 和 End 移动焦点，Esc 或 Tab 关闭并回到触发行。鼠标打开不抢焦点。
- 一用户最多 500 行（`RECENT_TABS_STORAGE_LIMIT`）。超限从列表底部（最久没动的一端）逐个淘汰：先淘汰未置顶的游离子代理，再是未置顶的普通标签或文件夹成员，最后连置顶也可淘汰；正在写入的那个单元不会被淘汰（`recent-tabs-service.ts:trimTabsAtomic`）。
- 类型 `narrator/subagent/project/folder/team` 在使用；`chapter/group/workspace` 是旧数据，读取时排除或已迁移。文件夹不嵌套，成员紧跟文件夹头（`regroupFolders`）；只有 `narrator/subagent` 能进文件夹（`canJoinFolder`），项目与团队只在顶层。
- 分区：现在每个标签都写在 `work`（侧栏唯一的列表，`tabSection`）。`projects` 是项目标签旧的分区，侧栏早已不渲染它；每个用户首次读写时在锁内转换一次（`convertLegacyProjectSectionLocked`，探测是一条走索引的 `LIMIT 1`）：
  - 置顶的旧项目标签移进 `work`（强制改写行的 `section`，`forceRowSync`）；
  - 没置顶的旧项目标签删掉（当年访问项目页时自动记下的，不再翻出来）；
  - 首次从偏好 JSON 迁移时同样只留置顶的项目标签。
  - 「没置顶的旧项目标签」这条规则只写一处（`isRetiredProjectVisit`）。还没做文件夹转换的老用户（`folders_migrated` 未置）先跑 `convertLegacyWorkspaceRowsLocked`，它会把保留的每一行都改写进 `work`，所以它在改写前就按行原来的分区用同一条规则丢掉这些旧访问，否则它们会被搬进 `work`、躲过随后的项目分区转换（`recent-tab-teams.test.ts` 的「before the folder conversion too」守着）。两个转换都记账（标志位、`projects` 里不再有行），重复执行无变化。
  `GET ...?section=projects` 仍可用，转换后为空。
- 置顶：`PATCH /pin` 之外，upsert 可带 `pin`（true/false），在同一个版本里建标签并置顶（项目页、团队徽标弹层的「固定到侧栏」用它）；不带 `pin` 的再次访问保留已存的置顶状态（`applyRecentTabUpsert`）。
- 单个 upsert（`PUT /recent-tabs`，`upsertRecentTab`）被服务端滤掉时：如果是团队标签或带了 `pin`（用户有意的操作），返回 409 `RECENT_TAB_REFUSED`，页面据此提示失败；隐藏会话的普通访问仍静默不写。批量 upsert 和整表恢复照旧静默过滤。
- 单个标签的置顶状态：`GET /recent-tabs/state?type=&id=` 返回 `{ present, pinned }`，一次 `(user_id, tab_key)` 唯一索引读、不加锁、不迁移；`projects` 分区里没置顶的旧行按转换后的样子答「不在」（`getRecentTabState`）。它不受分页限制，给页面上的固定按钮用。
- 团队标签（`type: "team"`，id = 团队 id = 协调者叙述者 id，`recent-tab-teams.ts`）：
  - 不代表协调者会话：`represented_narrator_id`、`narrator_id` 都是 NULL，所以 `getRecentTabUserIdsFor*` 看不到它，持有它不会收到协调者的通知；
  - 标题与 `project_id`（新列，只有团队标签有值）由服务端从 `project_teams` 和协调者标题写入，客户端传的不算；upsert 和整表恢复都先过 `authorizeTeamTabs`：团队不存在、已归档、或用户读不了协调者，就不写（`upsertRecentTabsBatch`、`restoreRecentTabs`）；
  - 协调者改名时持有者的团队标签跟着改（`syncNarratorTitleToRecentTabs` 另按 `(type, entity_id)` 索引找团队标签持有者）；
  - 运行时补丁（`enrichTeamTabs`）：读得了才给协调者的 `status/substatus`；只读者加 `teamOnlooker`；成员加 `pendingApprovalCount`（`teamPendingApprovalCount`）和 `readyItemCount`（待验收的 ready 工作项，`team-board.ts:teamReadyItemCount`，`(team_id, state, id)` 数到 51），每次请求最多算 20 个团队（`TEAM_TAB_PENDING_COUNT_LIMIT`），其他人为 null；读不了的团队补丁为空状态；
  - 何时移除：团队归档（`startTeamStatusSync` 发现归档后调 `pruneTeamTabs`，取消归档不恢复）、删除协调者（`narrator-service` 删除时 `removeTabFromAllUsers("team", id)`）、解散团队（`team-conversion.ts:disbandTeam` 提交后同样调用，会话自己的标签保留）、协调者共享变化后读不了（`narrator-sharing.ts:announceAccessChange` 调 `pruneTeamTabs`，逐个持有者重新判读）、失去项目（`pruneUnreadableProjectTabs` 对该项目的团队标签按协调者 ACL 判读，`usersWithTabsInProject` 也把团队标签持有者算进去）。
- 每次写入都在用户级锁内进行：读行 → 变换 → 去重加限额 → 在一个事务里只更新有差异的行并把 `user_recent_tabs_meta.revision` +1，再向该用户广播 `user:recent_tabs_delta`（每批 100 个操作）（`persistMutationLocked`、`broadcastDelta`）。无变化不增版本。
- 读取走游标分页：每页最多 50 行，游标绑定分区和版本，版本变了返回 409 `stale cursor`，客户端须从第一页重载（`listPage`）；文件夹成员不在顶层分页里。
- 分页 `listPage`、`getRuntimePatches`、`getRecentTabUserIds*`、补迁扫描、`pruneUnreadableProjectTabs`、`enrichTabs` 的叙述者/终端/团队查询走读 Worker（`readQuery`，`worker-required`，不回退主线程）（`recent-tabs-service.ts`、`user-preferences-service.ts:enrichTabs`）。
- 运行时信息与记录分开：`getRuntimePatches` 一次最多 100 个键，返回状态、草稿、终端/后台任务计数、在线查看者、团队只读旁观者标记等，不写库（`POST /api/user-preferences/recent-tabs/runtime`）。
  - 项目标签没有叙述者 socket，不进实时窗口，另由 `recent-tabs-utils.ts:selectProjectRuntimeTabs` 选进运行时请求（当前页的、置顶的、其余的，最多 20 个，`PROJECT_TAB_RUNTIME_LIMIT`）；`RecentTabsWSProvider` 从实时窗口的预算里扣掉这些名额，一次请求仍不超过 `RECENT_TABS_LIVE_LIMIT` 个键。卡片或触屏详情打开时再单读这一个键（`useRecentTabs.ts:refreshProjectTabDetails`，同一键 10 秒内不重复，取消或失败不算），补丁并进标签缓存。行菜单（右键或触屏左滑）只记行的 `type:id`，每次渲染从当前列表按键取标签（`recent-tab-menu-target.ts:useRecentTabMenuTarget`）：运行时补丁替换缓存里的标签对象而不是原地改，打开时抓住的对象看不到之后到达的详情；行离开列表时菜单关闭（测试 `recent-tab-menu-target.test.tsx`）。菜单的位置（`RecentTabMenu.tsx:placeRecentTabMenu`）：在指针处，超出右边或下边时翻转，再夹进视口；高度上限是顶边到视口底的空间，所以过高时滚动、最后一个操作总能够到。打开后详情到达会让菜单变高，`useMenuPosition` 用 `ResizeObserver` 盯菜单和它的内容，尺寸一变就重新放置，关闭时断开（测试 `recent-tab-menu-position.test.tsx`，用真实的 `TabContextMenu`）。测试 `RecentTabs.requests.test.tsx`（持久化行的键进请求、打开卡片显示路径与计数并单读一次）。
  - 项目标签的悬停卡片数据只在这条运行时路径上算（`recent-tab-projects.ts:enrichProjectTabs`，不在分页列表里）：读得了项目（`resolveProjectGate`）才给 `projectPath`（项目目录）、`activeSessionCount` / `waitingSessionCount`（链到该项目、此刻 `working`/`waiting`、本人读得了的 primary 会话，`narratorReadableWhere`）、`teamCount`（活跃且协调者读得了的团队）；读不了或已删的项目全为 null。上限：每次请求最多 20 个项目标签（`PROJECT_TAB_DETAIL_LIMIT`），两条连接查询经读 worker（`readQuery`，`worker-required`，5s 超时）各最多读 `PROJECT_TAB_ROW_CAP` + 1 = 201 行，只读正在运行的会话，不对项目历史做 `COUNT(*)`；碰到上限时 `projectCountsCapped`，卡片显示「N+」。卡片（`RecentTabDetailCard.tsx:ProjectTabDetails`）没有进行中的会话时写「没有进行中的会话」，等待数和团队数为 0 时不显示。测试 `recent-tab-projects.test.ts`（真实 ACL：别人的私有会话/团队不计，失去项目读权限后为空）、`recent-tab-project-coordinator.test.tsx`。
- 关闭、清空、解散文件夹会生成撤销令牌，内存里每用户一份、30 秒过期、全局最多 1000 份；令牌只在版本未变时可还原，否则 409（`restoreRecentTabs`）。进程重启后令牌失效。
- 被标记为 `hiddenFromLists` 的叙述者不会写入标签（`withoutHiddenNarratorTabs`）；归档前会记下它所在的文件夹，取消归档时放回，文件夹已不存在则回到顶部（`rememberArchivedTabPlacement`、`restoreArchivedTabPlacement`）。
- 旧版把标签存在偏好 JSON 里；首次访问时在锁内迁移，启动后还会分批（每批 100 个用户）补迁，找人的函数都会先等这次补迁完成（`ensureMigratedLocked`、`ensureAllRecentTabsMigrated`）。旧的 `user_preferences.recent_tabs` 列只在迁移时读一次，之后的写入不再回写它（列本身保留，未删）。
- 作为接收人来源：`getRecentTabUserIdsForNarrator`（按用户 id 游标分批查，可带上限）、`...ByRecency`（按最近访问排序取前 N）、`getRecentTabUserIdsForTeamTrees`（团队协调者及其子代理）。用的是 `represented_narrator_id` 索引，所以子代理标签也算，团队标签不算。使用方：通知中心扇出、外部 IM 提醒、IM 网关的状态通知与 `/list`（读整表后滤掉团队标签，一行都不列）、项目成员变更与共享时的受影响用户（`project-membership.ts`、`narrator-sharing.ts`）。持有标签本身不是授权，各使用方仍要自己再判读权。

- 数据导出只带一张相关表：`recent_tab_archive_marks`（归档时记下的文件夹位置，`snapshot-protocol.ts:SNAPSHOT_TABLES.sessions`）；`user_recent_tabs` 本身不导出。

## 前端
- `RecentTabPinDivider` 的 `onBlur` 检查 `relatedTarget`：焦点仍在分隔线内时保留清空按钮，避免从「+」按 Tab 切换时提前卸载目标。焦点离开分隔线时才重置焦点状态。
- `frontend/hooks/useRecentTabs.ts`（分页读、乐观更新、撤销提示、`user:recent_tabs_delta` 帧的合并）与 `useRecentTabsWS.ts`（订阅叙述者状态/标题等列表事件）；`recent-tabs-utils.ts`、`recent-tab-folders.ts`（把平铺列表按文件夹分组成渲染行；排布规则本身在 `shared/recent-tab-layout.ts`，前后端共用）。
- 列表状态有独立的 `statusEpoch/statusRevision` 水位（`useRecentTabsWS.ts:acceptRecentTabsStatusVersion`）：同 epoch 拒绝更小 revision，相等可用；legacy/非法版本兼容且不改水位。轻量快照先过管理器只读 `isStatusVersionStale`，再过列表域水位，不推进完整状态水位；过期状态不妨碍同帧的独立标题/终端计数更新。完整 `substatus_change` 走 status 路径并标 `stateOnly`（对会话标签更新状态/favicon，但不新发声音/PWA），旧的仅标签帧保留稀疏语义。连接建立清本地水位与通知资格快照，取消关注某会话时移除两者（`useRecentTabsWS.test.ts`）。
- 去哪：`recent-tabs-utils.ts:recentTabHref`（会话 `/narrators/:id`、项目 `/projects/:id`、团队 `/narrators/:id?team=open&project=:projectId`，即协调者的会话页并铺开团队列，`team-session-link.ts:teamSessionHref`），行的点击、键盘 Enter（行上的 `data-tab-href`，`navRowHref`，都经 `recentTabNavigation` 拆成路径与查询交给路由）和「在窗口中打开」（`recentTabWindowHref`：团队开完整应用的会话页，不是聊天窗口）都按它。团队标签保留自己的类型、计数和固定，只是去处变了。
- 当前行（`recent-tabs-logic.ts:isTabActive(tab, pathname, tabs)`，按 `recentTabPath` 比较路径、不比查询）：协调者的会话页同时是会话标签和团队标签的页面，只高亮一行——列表里有这个会话的会话标签就高亮它，没有才高亮团队标签。带 `?team=open` 进来不登记会话标签（见[团队面板与审批](teams/page.md)），所以只固定了团队的人点团队标签时高亮的是团队标签。增量删掉当前行时侧栏回首页（`activeTabRemoved`），但只丢了团队标签（解散、归档、失去权限）时不离开：页面是会话，会话页自己判断还能不能读（`recent-tabs-team.test.ts`、`team-dock.browser.test.ts`）。
- 实时：`recentTabLiveNarratorId` 让团队标签跟随协调者，套接字订阅和运行时读取都带上它（同一个协调者的会话标签与团队标签各占一个键）；套接字补丁对团队标签只取标题和状态（`teamTabPatch`）；协调者状态一变，2 秒后合并重读一次运行时以刷新待批数。提醒（声音、favicon、PWA、`above_idle` 提前）只认会话标签：只固定了团队的人不会因协调者等待而被提醒。
- 固定按钮：`PinToSidebarButton.tsx`（项目页标题旁、团队徽标弹层里；项目页的团队卡片不带固定按钮；团队只在活跃时给，见[团队面板与审批](teams/page.md)）。是否已置顶：标签在侧栏已载入的行里就直接用那一行（`recent-tab-page-pin.ts:loadedSidebarPin`，跟着侧栏即时变）；不在（可能排在第 50 行之后）就用 React Query 读 `GET /recent-tabs/state`（键 `recentTabStateQueryKey(scope, key)`，含已验证 userId、认证代际与访问代际，前缀为 `["user-preferences", "recent-tab-state"]`，60 秒内算新鲜）。它与分页列表共用当前访问作用域；换凭据或权限时失效旧作用域，旧请求结果不能覆盖新作用域。缓存仍在 `["user-preferences"]` 下，但不能为了确认身份或置顶状态加载完整偏好；按需读取轻量 UI 偏好，换账号不会看到上一个账号的置顶状态（测试见 `PinToSidebarButton.test.tsx` 的换账号用例），读到之前按钮禁用，免得把已置顶的再置顶一次（`resolvePagePin`）。这个读在三种时候被标为过期（`useRecentTabs.ts:invalidateRecentTabStates`）：任何 delta（本页的写入或别的客户端的 `user:recent_tabs_delta` 帧，都经 `applyRecentTabsDeltaAndFollowUp`）碰到该键；列表因缺口或重连从第一页重载（`refreshRecentTabsLoadedWindow` 的 `reset`、`refreshRecentTabsAfterReconnect`）；按钮自己点完。点了走 `useRecentTabs.ts:setRecentTabPinnedFromPage`（置顶 = 带 `pin: true` 的 upsert，取消 = 普通 unpin，标签留着），失败（含 409 `RECENT_TAB_REFUSED`）弹红色提示。测试 `PinToSidebarButton.test.tsx`。项目列表卡片没有菜单，没加。
- 团队标签的图标：协调者的 `NarratorStatusIcon` 加团队角标（`RecentTabIcon.tsx:TeamTabIcon`，图标上不再带待批数）；成员有等待的事时，行尾是琥珀色数字 = 待批 + 可合并（`RecentTabs.tsx:TeamWaitingBadge`，与协调者会话页团队徽标的计数同一口径）；悬停卡片显示状态、待批数与「N 项可以合并」（`RecentTabDetailCard.tsx`）。测试 `recent-tab-project-coordinator.test.tsx`、`recent-tab-teams.test.ts`。
- 协调者的会话标签和团队标签可能并排、同名：会话标签保持原样（它的 `represented_narrator_id` 决定通知收件人，不能去掉或合并），行标题后加一个暗色「协调者」小字（`RecentTabs.tsx:RecentTabTitle`，判定 `recent-tabs-utils.ts:isCoordinatorSessionTab` = `narrator` 类型且运行时补丁的 `teamSession` 为真；团队里只有协调者是 primary），悬停卡片多一行说明。`teamSession` 列入 `RECENT_TAB_RUNTIME_KEYS`，列表重取时沿用，标签不闪。
- `RecentTabMenu.tsx:RecentTabPinDivider` 是置顶与未置顶之间的分隔线：右端在悬停（触屏常显）时显示「+」和（有可清空标签时）清空空闲会话按钮。「+」一直挂载在 DOM 与 Tab 顺序里，隐藏时只有 `opacity: 0` 与 `pointer-events: none`：分隔线悬停、触屏或键盘焦点（`onFocus`/`onBlur`）都会让它显现，Tab 到它后回车即可打开。「+」调用 `RecentTabs.tsx:handleNewNarrator`，以空目标（`setNewNarratorTarget({})`）打开新建会话弹窗，弹窗沿用默认工作目录，创建后走 `handleNewNarratorHereCreated` 加标签并跳到新会话；清空走 `clearTabs("inactive_narrators", activeTabKey)`。
- `frontend/components/nav/RecentTabs.tsx` 是侧栏主体；拖拽模型 `recent-tab-drag-model.ts`/`recent-tab-drop-target.ts`/`useRecentTabsDrag.ts`，外部拖入 `useRecentTabExternalDrop.ts`，键盘导航 `recent-tab-keyboard-nav.ts`，触摸滑动 `useRowSwipe.tsx`（右滑关闭、左滑开菜单）。
- 触屏长按 300 毫秒启动排序，直接上下滑仍可滚动。拖动位置和松手检测只监听发起拖动的输入类型；长按期间混入的 `mousemove`（无按键）或 `mouseup` 不能移动落点或提前取消触摸拖动。`recent-tabs-composer-drop.browser.test.ts` 用真实标签行覆盖长按、点击和滚动。
- 文件夹只有折叠/展开两种显示，是每台设备的状态，存 localStorage，不上服务器（`useFolderDisplay.ts`，缺省展开）。旧的「预览前 N 个」已去掉：`folderPreviewCount` 列和 PATCH 的 `previewCount` 只为兼容旧数据保留，前端不再读写。
- 建文件夹有两条路：把会话拖到另一个松散会话上（合并），或会话菜单「移到文件夹…」（选已有文件夹，或 `POST /recent-tabs/folders` 不带 `sourceKey` 建单成员文件夹）。新建后弹出命名框，默认名取成员共同目录名（`defaultFolderTitle`）。关闭超过 3 个成员的文件夹先确认。
- 侧栏在会话完成/等待时触发浏览器声音与 PWA 通知；服务器标记了 `backgroundWorkActive` 的 done 转换保持静默，权限等待始终通知（`recent-tabs-logic.ts:isBackgroundWorkSilencedStatus`，`recent-tabs-silence.test.ts`）。
- `RecentTabIcon.tsx` 共用侧栏和通讯拓扑卡片的会话图标：主会话使用状态气泡，子代理用机器人，项目用文件夹；保留颜色及推理、草稿、计划等已有标记。状态气泡（`NarratorStatusIcon.tsx`、`narrator-status-icon-logic.ts`、`RecentTabBackgroundBubble.tsx`）也被叙述者列表卡片和团队面板复用，视觉决策放在 logic 文件里避免各处漂移。
- RecentTabs 缓存按已验证 userId、单调认证代际及访问代际分区；分页与兼容平铺数组共用作用域，异步请求/回滚/WS/拖动写回只接受起始作用域仍有效的结果。@ 补全只读当前作用域已加载的页，不为本地候选遍历全量分页；不再给每个 tab 盖 Symbol 或比较公开字段 JSON proof，本地改名/副标题/状态更新不会使候选失去归属。原始凭据不得进入 queryKey 或序列化快照。
- 已读：`useNarratorPanelWS.ts` 在页面可见、会话 `idle+unread` 且无错误时先清本地标签，再调 `PATCH /narrators/:id/mark-read`；普通会话与子代理同一规则，子代理不例外（继续子代理只要求空闲，不看 `unread`）。子代理的 `unread` 读后换成 `completed` 标签（界面不显示，下一轮开始即清），后台任务状态 `background-task-service.ts:resolveBackgroundTaskEffectiveStatus` 靠它认出续跑成功，不退回任务行上旧的失败。`narrator-mark-read.browser.test.ts` 覆盖。
- 迟到 done 只保留通知意图：管理器将同 epoch 的过期 live done 转成本地 `status_notification`；被列表水位拒绝的旧 done 也走同一资格判断。`useRecentTabsWS.ts:recentTabsStatusNotification` 只有在本地已接受状态仍为同 epoch、同 `turnStartedAt` 的 `idle+unread` 时才产出 `notificationOnly`；新 working、换回合、已读、缺少回合证明都拒绝。`RecentTabsWSProvider` 对该事件只按原 `backgroundWorkActive` 与原回合调用 `triggerNotification` 后返回，沿用回合去重，绝不改缓存、favicon 或运行时围栏。

- 在会话目录新建：`recent-tab-new-session.ts:tabSessionDirectory` 优先取已提交的 `workspaceContext` 设备和目录，回退到 `defaultDeviceId` 和 `cwd`。`RecentTabs.tsx:resolveTabTarget` 只有新建时才按 `navigationSummary.projectId` 查项目写权限，失败视作只读；复制工作目录不查项目。

## 从哪读起
- `server/services/recent-tabs-service.ts:mutate`：所有写入的入口。
- `server/routes/user-preferences.ts`：`/recent-tabs` 路由族（分页、state、runtime、upsert、batch、move、pin、clear、restore、folders）。
- `shared/recent-tabs.ts`、`shared/recent-tab-layout.ts`：前后端共用的类型、上限与文件夹排布。

## 改它时
- 最近项、文件夹和拖动浮层共用 `nf-nav-recent` 与上下 6px 内边距；活动项用中性背景和加粗标题，彩色图标仍只表示状态。可选目录和协调者标签用 `xs`、`c="dimmed"`；目录保持左截断。选中项通过 `nav-collapsed.css` 将次要色略向标题色混合，避免选中底色降低可读性。
- 改上限或分页常量：`shared/recent-tabs.ts`（`RECENT_TABS_STORAGE_LIMIT`、`PAGE_SIZE`、`LIVE_LIMIT`、`WS_BATCH_SIZE`、`LEGACY_LIMIT`）前后端共用，`server/services/recent-tabs-service.ts` 里还有撤销的 `UNDO_TTL_MS`/`UNDO_MAX_ENTRIES`；对应测试 `recent-tab-folders.test.ts`、`recent-tab-archive-placement.test.ts`、`frontend/hooks/useRecentTabs.test.ts`。
- 加一种写操作：必须经 `mutate` 进用户级锁，并产出 delta 广播；路由加在 `server/routes/user-preferences.ts` 的 `/recent-tabs` 族；前端 `useRecentTabs.ts` 的乐观更新要与服务端结果一致，版本冲突走 409。
- 改文件夹/置顶排布规则：只改 `shared/recent-tab-layout.ts`（服务端 `regroupFolders` 与客户端共用），不要在前端另写一份。
- 改接收人来源函数（`getRecentTabUserIdsFor*`）：使用方（通知扇出、外部提醒、IM 网关、项目成员变更、叙述者分享）不会自动校验读权限，每处都要自己再过滤；`notification-recent-tabs.test.ts`、`gateway/__tests__/recent-tabs-consumers.test.ts` 覆盖。团队标签不能写 `represented_narrator_id` 或 `narrator_id`：前者会让它进接收人索引，后者会让 IM 网关 `/list` 把它当会话编号（`recent-tab-teams.test.ts` 守着前者）。
- 改团队标签：服务端规则在 `recent-tab-teams.ts`（这个模块不能静态导入 `recent-tabs-service`，反过来服务也只动态导入它，免得 ACL 依赖进到每个只 mock 了 `db` 的测试里）；测试 `server/services/__tests__/recent-tab-teams.test.ts`（存什么、置顶/移动/关闭撤销/淘汰、不进接收人索引、改名、运行时、归档/删除/失权移除、旧 `projects` 分区转换）、`frontend/hooks/recent-tabs-team.test.ts`、`RecentTabs.requests.test.tsx` 最后一条。
- 改迁移/分区规则：除 `recent-tab-teams.test.ts` 外，`tests/server/services/recent-tabs-service.test.ts`（偏好 JSON 迁移、delta 重放、分页）和 `tests/server/routes/user-preferences.test.ts`（路由契约，含 `/recent-tabs/state` 与 409 拒绝）也按「项目标签在 `work`、没置顶的旧项目标签被丢」断言。
- 侧栏行不显示 cwd 的前导斜杠问题由 `frontend/components/nav/recent-tab-path-subtitle.guard.test.ts` 守住（读源码断言），改 `RecentTabs.tsx` / `RecentTabDetailCard.tsx` 的路径渲染会触发它。
- 改表 `user_recent_tabs`：SQLite 与 PG schema 两边；旧偏好 JSON 迁移（`ensureMigratedLocked`）和旧 `projects` 分区转换仍在，别删。`type` 枚举只在 TS 层（两边库里都是 text），加类型不需要迁移；`project_id` 列是 `0263`/PG `0080` 加的。

## 相关
- [通知与注意力](notifications.md)
- [IM 网关](gateway.md)
- [团队面板与审批](teams/page.md)：团队标签的固定入口与待批计数。
- [项目](projects.md)：项目页的固定入口。
