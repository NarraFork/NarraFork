---
id: frontend.narrator-ui.session-chrome
title: 会话外框
summary: 会话头部与工具栏、模型与额度、dock 与工作区布局、后台任务、上下文管理与压缩、Spec、详情、时间线、会话导入导出。
anchors:
  - frontend/components/narrator/header/
  - frontend/components/narrator/model/
  - frontend/components/narrator/interaction/NarratorInteractionStatusBar.tsx
  - frontend/components/narrator/CreateNarratorModal.tsx
  - frontend/lib/model-routing.ts
  - frontend/components/narrator/dock/
  - frontend/components/narrator/workspace/
  - frontend/components/narrator/background/
  - frontend/components/narrator/context-management/
  - frontend/components/narrator/compact/
  - frontend/components/narrator/spec/
  - frontend/components/narrator/session-interchange/
  - frontend/components/narrator/panels/
  - frontend/components/narrator/timeline/
  - frontend/components/narrator/details/
  - frontend/components/narrator/browser/
  - frontend/components/narrator/AppearancePanel.tsx
  - frontend/components/narrator/appearance-panel-overflow.browser-fixture.tsx
  - frontend/components/narrator/NarratorPublicShareManager.tsx
  - frontend/components/narrator/NarratorSearchPanel.tsx
  - frontend/components/narrator/MobileToolPanelHost.tsx
  - frontend/components/narrator/OutlineDrawerHost.tsx
  - frontend/components/narrator/details-panel-lifecycle.tsx
  - frontend/components/narrator/ManualResourceForms.tsx
  - frontend/hooks/narrator-toolbar-layout.ts
  - frontend/hooks/useFirstScreenActivity.ts
  - frontend/hooks/useNarratorExecutionDevices.ts
  - shared/execution-devices.ts
  - frontend/hooks/useNarratorToolbarLayout.ts
  - frontend/hooks/useSpec.ts
  - frontend/hooks/useSpecImport.ts
  - frontend/hooks/useSpecLoss.ts
  - frontend/lib/narrator-loading-metrics.ts
  - frontend/lib/narrator-panel-state.ts
  - shared/narrator-toolbar.ts
  - shared/identicon.ts
  - shared/ask-in-passing-sessions.ts
keywords:
  - NarratorDock
  - dockview
  - FocusChatHost
  - narrafork_ndock_
  - 工作区布局
  - 导演模式
  - workspaces.tree
  - HeaderToolbar
  - 工具栏溢出
  - worktree
  - 模型选择
  - 模型详情
  - ModelPriceModal
  - ModelSourceBrowser
  - narrafork_model_menu_layout
  - 按供应商浏览
  - createModelMenuSearch
  - modelMenuRoutingInfo
  - ModelQuickActions
  - ModelParametersModal
  - ModelMenuDialog
  - libraryId
  - ModelRoutingEditor
  - 额度指示
  - 子代理模型池
  - 后台任务
  - background_task_list_delta
  - 顺便提问
  - 上下文构成
  - 上下文窗口查看器
  - 压缩摘要
  - Spec 面板
  - 时间线
  - 导入会话
  - 访问权限
status: draft
verified_at: df1bc8a97
---
# 会话外框

围绕聊天区的一切：头部/工具栏、状态与模型控件、侧面板（文件、详情、Spec、终端、Git、浏览器、时间线、任务、搜索、外观…）如何在 dock 或工作区里摆放，以及压缩、上下文占用、会话导入导出等对话框。聊天区本身见[消息列表](message-list.md)，输入区见[输入框与交互](composer.md)。

## 关键规则

- 工具栏与大纲文件标签把 `setActivatorNodeRef` 绑定在拖动手柄上。整行仍支持指针拖动，键盘只能从手柄开始排序，避免 Enter 和空格抢走相邻按钮的操作。
- `attention` 待处理面板按宿主和所属会话复用。焦点聊天与子聊天通过面板可见性判断是否装载问题；切换标签保留聊天本身。面板不把请求内容写入布局，见[面板与布局](../panels.md)。
- 会话栏与面板切签时，即使原编辑器已卸载、面板还在重验权限，宿主仍保留选中项，不读取隐藏面板详情。返回原文按消息与实际工具行定位，普通跳转不继承上次的工具行。
- [子代理](../../agent/subagents.md)会话的「更多工具」打开 `AgentCapabilitiesModal`：按需读取写入、终端、浏览器和委派能力。每项分开显示有效状态、继承/允许/禁止和用户锁；只读用户只能查看。保存只发变化项，`custom_traits_changed` 失效刷新不覆盖正在编辑的字段。
- 面板种类统一在 `panels/panel-kind.ts:PanelKind`：chat、terminal、details、spec、git、browser、tasks、communication、search、userchat、appearance、timeline、filetree、subagent、file、knowledge、outline、webview、plugin、mock。`ResourcePanelKind` 是工具栏控制的单例资源面板，排除 chat/subagent/file/knowledge/outline/webview/plugin（file、subagent 多实例，每路径/每子会话一个）。
- 单叙述者 dock 布局存 localStorage（`dock/narrator-dock-layout.ts`），key 为 `narrafork_ndock_<narratorId>_<desktop|mobile>`，桌面与手机各一份；启动时清理 30 天未打开或格式损坏的布局（`narrator-dock-storage-cleanup.ts`，时间未知的保留）。恢复时分支：
  - 先用当前组件注册表裁掉失效面板，保留其他面板和分组；工作区的 `narrator-tool` 面板还要校验 `toolType`。
  - 没有 chat 面板，或 chat 面板的 narratorId 与当前不符：丢弃并重建默认布局（只含不可关闭的 chat）。
  - `fromJSON` 抛错：同样回落默认布局。
- 工作区布局存服务端 `workspaces.tree`（dockview 序列化加版本信封），只记录位置；面板成员由服务端 `workspace_panels` 权威决定，布局里不是成员的条目被丢弃（`workspace/workspace-panel-set.ts`），布局丢失只损失排布不损失面板。
- 新开工具面板的落位（`panels/tool-placement.ts:resolveToolPlacement`）：
  - 已有次级组：作为标签叠入。
  - 无次级组但有 chat：在 chat 右侧分栏，约占 1/3 宽。
  - 宽面板（目前只有 `timeline`）且有 chat：在 chat 上方分栏，初始高度 380，最多占表面高度 55%。
  - 无 chat：独立添加。
- 没有 dock 的宿主（手机页、分离窗口）：`MobileToolPanelHost` 用抽屉承载工具面板（协调者自己的会话页另有 `team-attention`/`team-work`/`team-activity` 三种团队抽屉，从徽标弹层打开，内容懒加载），`OutlineDrawerHost` 用抽屉承载大纲；`REMOTE_BUILD` 下详情/Spec/文件面板/保存转储等替换为 `RemoteUnsupported`（`remote-ui-panels.tsx` 别名）。
- `communication` 工具栏项同时声明 dock/drawer 宿主，旧自定义布局会追加新入口而不移动已有区位；协调者自己的会话页上 dock 面板与手机抽屉用 team scope（整个团队）。dock/workspace 隐藏标签经现有可见性 Provider 释放图订阅、取消拖动；重新显示取新快照，不卸载旁侧会话或草稿。
- 头部工具栏容量（`header/narrator-header-toolbar-capacity.ts`）：预算来自头部整行宽度而非工具栏自身宽度（避免级联收缩）；条目宽度是常量 22px、间距 10px；标题至少保留 140px；折叠的条目要多出 12px 才恢复（迟滞）；溢出的进入 `NarratorToolbarOverflowMenu`。该菜单在可拖动列表下面还有固定项（兼容性、大纲、保存的录制、「升级为团队」，最后是归档）；「升级为团队」只在 `onUpgradeToTeam` 传入时出现，对话框由 `NarratorPanel` 在菜单外渲染（见[团队面板与审批](../../collaboration/teams/page.md)）。条目注册表 `narrator-toolbar-items.tsx` 用 `hosts` 声明哪些宿主能呈现，手机走抽屉。
- 状态栏 `header/NarratorGitBar.tsx` 按 `useGitWorkspace` 的 `authorizationState` 选文案：`denied` 显示 `workspace.access_denied` 并在悬停提示里给出服务端命名的原因（`workspace.denial.*`）；有原因时整条可点，打开 Git 面板看说明（工具栏的 Git 入口此时不显示，手机上也没有悬停）。`refresh_required` 和 `denied` 都渲染刷新按钮：项目、全局或父会话的规则改好后没有事件通知，要手动重试。`authorized` 才可创建 worktree。
- 创建 worktree 是步骤机（`header/worktree-flow.ts`：idle→prepare→create→reconcile→switch→done），失败结果未知时保留冻结的原请求供对账，不改写 requestId；失败带服务端错误码时记在 `errorCode`（`error` 换成不带码的值时自动清掉），`NarratorWorktreeControls` 优先显示 `errors:<code>` 的译文（如 `GIT_TOO_OLD_FOR_PARTIAL_CLONE`），没有译文才显示服务端原句；删除对话框的 `translated` 先查 `worktree.removeBlocker_<code>`，再回落到 `errors` 命名空间；移除流程 `worktree-removal-flow.ts` 的确认项必须是用户真正勾选的，不从计划推断。
- 工作树列表只在面板真实可见、菜单打开、权限允许且搜索防抖完成时读；稳定 key 包含 principal、opaque credential identity、narrator/device/repository/workspace 与搜索排序，不用随机 generation。30 秒 stale/60 秒 GC；关闭、换条件或卸载先取消再只保留首页，保留原 `dataUpdatedAt/isInvalidated`，新鲜重开不读、过期只读首页，不复活旧 cursor 链；另一个可见 observer 仍拥有列表时不裁它。关闭不恢复过期游标；创建未知结果/成功对账只标 stale，删除后先裁页再失效。创建能力来自 GitBar 已有权威 workspace probe，不能为未打开列表预读（`header/worktree-query-cache.ts`、`NarratorWorktreeControls.tsx`）。
- `WorktreeRemovalDialog` 每次打开按会话、工作区和目标路径隔离状态；只有 `ready` 且带 `digest`、无需恢复并勾完确认的计划能提交。普通刷新仅在摘要及修订都相同时保留勾选；提交绑定 `planDigest`，强删附相同的 `confirmedLoss.digest`，忽略文件或隐藏索引单独勾选 `ignored` 后才传 `acknowledgeIgnored`。只撤记录（`rows`）不询问文件损失。
- 删除失败后清空勾选和旧计划；无副作用且 409 附同目标的新计划时直接采用，否则保持忙碌并重取计划。失败原因和已执行的迁移、关闭等影响与预期影响分开；重取失败仍可单独重试检查，不能重放删除。
- `recovery` 为 `pending` 或 `unknown` 时，弹窗提供核验而非删除。已恢复或无变更时再读计划；已完成退役时结束，不再请求删除。Git 清单已无该路径时，本机有删除能力的会话可在列表里按原路径单独核验。核验与创建回执对账走不同端点。
- 输入框上方状态栏（`header/NarratorStatusToolbar.tsx`）的预算取整行宽度减去固定兄弟项，为状态文字留 96px，按优先级把动作收进「更多」。全收完仍放不下时，桌面的模型触发器收缩并省略，不越过左侧的用量圈；测量始终用未压缩的宽度。会话面板窄于 640px 用窄版控件，此时视口可能很宽，不能按 `vw` 估算剩余空间。
- 额度/余额指示器按提供商分别实现（`model/`：Codex、OpenCode、Sub2Api 订阅、NUG、Kimi、DeepSeek、CommandCode、TokenDance、自定义 API 用量）；`use-narrator-quota.ts` 读取持久化的 `payment_required` 信息，`resumeAction` 只有 `continue` 否则为 `retry`。
- 子代理模型池编辑（`SubagentModelPoolEditor.tsx`）：只有用户的选择编辑会移除某类型的声明，未触碰的显式空数组保留（`subagent-model-pool-state.ts:selectPoolModels`）。
- 后台任务列表（`background/useBackgroundTaskList.ts`）：游标分页 + `background_task_list_delta` WS 帧，`refetchInterval: false`，不轮询；仅监听列表增量与进度，不再为宽泛的 `subagent_status_changed` 建 5 秒 fallback。`continued/child_running` 等叙述者派生展示变化由服务端占用索引的列表语义通知覆盖。增量缺口/失效/epoch 变化、显式刷新与重连都先丢弃后续页再重读首页，防止拼接失效游标；按类型（agent/bash/watch）和文本筛选，运行中在上、已结束在分隔线下。
- `background/useAgentLifecycle.tsx` 给消息列表的委派卡提供同一父面板已加载的任务状态（`effectiveStatus || status`），不另发请求，不触发虚拟列表重排。只索引非 Watch 的 Agent，优先按子会话真实 ID，没给子会话 ID 才能在完整窗口中按唯一工具 ID 匹配；禁用、缺页或身份冲突不猜。继续执行不展示旧终态；只有原始与有效终态一致、结束时间有效才用任务耗时和有界输出摘要。新独立会话可能只有状态，没有结束时间或结果；它的 `startedAt` 是当前（或最近）一轮的开始时间，再次运行时不会从会话创建时算起。
- 后台 Bash 行（`background/bash-task-summary.ts`、`BackgroundTasksDrawer.tsx`）和子代理行同一种排法：标题是说明文本，下面一行是等宽浅色的命令，超长省略，点它或标题行展开后看完整命令与输出，展开时这一行收起。说明就是任务的 `title`：Bash 工具没给 `description` 时服务端存的是命令前 80 个字符（`server/lib/agent/tools/bash.ts`），所以标题只是命令开头时按没有说明处理，标题位置只放一行命令。
- 面板各种行共用一套表头网格（`BackgroundTasksDrawer.module.css`）：宽时一行，依次是类型、标题、状态、按钮；容器窄于 30rem 时标题在左上、按钮仍在右上角，类型和状态排成第二行，长状态不会挤标题。
- 子代理的进度（`background/useAgentSteps.ts`、`AgentStepsSection.tsx`）：子代理那一行下面显示「2/4 · 正在做的步骤」，点开是全部步骤和它派出的助手（各带进度，点标题打开会话）。读 `GET /:id/agent-steps`，`agent_steps_changed`、重连与控制面恢复时重读。没有步骤也没有助手时不占位置。
- 大纲会话的任务面板（`spec/StepsPanel.tsx`）：代理改写过的目标下面显示人的原话，代理自己加的会注明；人可以收回任何一个。
- 消息任务（`background/useAgentMessageTasks.ts`、`message-task-groups.ts`、`MessageTasksSection.tsx`）：`Send({task})` 的派单与回单不是进程，不单独占面板顶部。`useInfiniteQuery` 读 `["agent-message-tasks", narratorId]`，收件箱提示、重连与控制面恢复 100ms 合并后取消再失效，不轮询。按 `peerId` 归到已加载的子代理行（`subagentNarratorId`，不含 watch 行）：行上加一行说明，和工具活动行同一种排法：小圆点（黄 = 待回单，绿 = 已回单）、「派单 / 收到派单」、任务首行，末尾浅色状态字；有多条时领头的是还没回单的那条（否则最新），其余记成「另 N 条」。点说明行在行内展开全部任务的正文（限高的 markdown 查看器）与源消息 ID，不打开子会话。状态只用圆点和文字，不用徽章，免得消息任务比它描述的工作更显眼；分组基于未筛选的全部任务，被筛掉的子代理行连同它的任务一起隐藏。父会话、兄弟会话或未加载的子代理的任务归入「其他消息任务」折叠区（在顺便提问之后、已结束分隔线之前，默认折叠并记在 localStorage，标题带圆点和待回单数，一行一条只显示首行，受搜索框筛选）。更早的页由折叠区自己的按钮拉取；已结束区的加载更早按钮只看后台任务有没有下一页，点它时顺带拉消息任务的下一页。
- 顺便提问子会话（`background/useAskInPassingSessions.ts`、`AskInPassingSessionRow.tsx`，服务端 `GET /api/narrators/:id/ask-in-passing`）：会话页此前只能靠聊天记录里的卡片回到一条顺便提问，面板补上入口。数据是「组」的：主会话以自身为 host，子会话以 `askInPassingGroupId ?? parentNarratorId` 为 host 并排除自身；host 不可读时返回空列表而不是子行（子行标题会复述无权限会话的提问）。活跃/已归档各 20 条上限（与主列表同一预算）并用 `*Truncated` 报溢出，超出只提示不丢数据、不分页。查询 `["ask-in-passing-sessions", narratorId]`，30 秒 stale/60 秒 GC，不轮询：父与所有已加载子会话的 `status`/`title` 事件 + `ask-in-passing-events` 的 `resolved` 各自触发失效，因此别处归档也会让行在分区之间移动。活跃行单独一个「顺便提问」分区（在「运行中」之后、已结束分隔线之前，空则不渲染），已归档行按**最后活动时间**（`askInPassingSessionSortTime` = `updatedAt || createdAt`）与已结束任务混排进「已结束」（`background-task-finish-order.ts`；同一时刻按类型排、类型内保持服务端顺序）。排序刻意是「最近动过」而不是重建的归档时刻：`narrators` 没有归档时间列，归档写 `updatedAt`，重命名也会写，所以改名会让已归档行回到最前——这是「按最近活动排序」的定义，不是把它当成完成事件。kind 图标过滤只作用于任务，搜索框两类共用；归档/恢复走现有 `PATCH /:id/archive|unarchive`，行内一键完成（可逆，不弹确认），归档会中断正在运行的子会话。每行带服务端算好的 `canWrite`（与归档端点同一条写规则），只读协作者能列出、能打开，但看不到归档/恢复按钮；归档复用 `useArchiveNarrator` 而不是裸调 api，否则已归档会话的侧栏最近标签会残留（侧栏只校验可读性）。
- 执行设备（`hooks/useNarratorExecutionDevices.ts`）：面板、详情与路径规则共用 `["narratorExecutionDevices", narratorId]` 查询，按需/挂载读取，无在线 60 秒轮询（也不建离线设备轮询）；远程构建不启用。每个 QueryClient 引用计数共享一个监听器，设备空数据提示、连接建立与控制面恢复触发 100ms 合并失效；先取消旧请求，防止过时授权/设备快照覆盖。设备详情、默认设备与各设备目录仍从会话 HTTP 接口读取，不从全局提示推断授权。
- 占用圆环和菜单里的“已用 / 窗口”、百分比、压缩阈值由 `context-management/use-current-context-usage.ts` 算：已用 token 来自上次请求，窗口来自模型摘要的 `context`（`shared/context-usage.ts:withContextWindow`），所以保存窗口或换模型后不等下一次回复就更新；设置变化重读摘要期间沿用上一个窗口，不闪回旧值。上游自报的窗口原样显示。若它与模型摘要的窗口不同，用运行时设置按实际窗口分档（`shared/context-thresholds.ts:compactStartForWindow`）。没有档位设置时优先显示用量事件带的阈值；刷新后没有事件，就取该档默认值。
- 上下文构成菜单把占用分为 10 类：system、summary、toolDefinition、user、assistant、reasoning、toolCall、toolResult、attachment、other（`ContextCompositionMenu.tsx:CONTEXT_COLORS`）；阈值设置弹窗先夹取/取整再保存。
- 点击工具定义、调用、结果的图例或分类色块，`ContextCompositionMenu.tsx:ToolBreakdown` 按工具名汇总，按字符数降序展示；顺序色块只看所选片段。顺序模式另有原生选择框，按原始分段下标选取工具片段，不足一个像素的色块也能选中。表内占比分母分别是当前类别（或片段）和全部已用上下文，token 按后者的占比分摊。部分缺失列为未归属，完全缺失时提示未记录。数据来自[请求冻结的上下文分段](../../narrator/context.md)，展开不发新请求。
- 压缩摘要弹窗仍显示历史尝试的原始模型值，但 `parseModelSelection` 不接受的旧引用不能重新设为摘要模型。
- 压缩摘要弹窗的目标状态被提升到虚拟行之上（`compact/use-compact-summary-modal.ts`），消息追加或流式更新不会卸载行而关掉弹窗；切换叙述者时重置。
- 时间线（`timeline/useNarratorTimeline.ts`）：回合分页 50；实时回合最快 2500ms 轮询、最慢 15000ms；跟随兜底轮询 30000ms，主要靠 WS 的状态变更。
- Spec 面板展示模式 `source | split | rich`（`spec/spec-editor-mode.ts`）；`rich` 是 Tiptap 所见即所得，会重新序列化整份文档，因此只对能无损载入的 markdown 提供；标签排布保存串行，一次只发一个请求且总发最新排布（`spec-tab-save.ts`）。
- 会话导入（`session-interchange/ImportSessionModal.tsx`）三种来源：浏览器上传（任何人）、服务器 `~/.claude`/`~/.codex` 扫描（仅管理员，否则隐藏）、在线设备扫描；UI 只隐藏服务端会拒绝的选项，服务端会重复校验。
- 状态栏和思考强度用 runtime 设置与当前 `modelSummary`；`useModelMenuCatalog` 只在打开菜单时启用 `useAllModels` 和供应商余额读取，关闭后触发器可复用缓存。NUG 只查实际显示的 provider；未观察的 auto 不虚构额度或「上次使用」。
- `ModelMenuItems` 的两种布局共用 `modelMenuOptions` 和搜索索引。合并后旧 ID 经别名映射定位对应项，不为刷新展示而改写会话选择。localStorage 的 `narrafork_model_menu_layout` 记 `providers` 和最后浏览的供应商 `last`，无有效偏好默认按模型；切换布局、浏览来源不改变会话选择。
  - 按模型：默认、摘要、跟随父会话等用途与[分组模型](../../agent/model-catalog/sourcing.md)同列。主行选择逻辑模型；若该组当前已固定则主行保留固定值。行尾打开 `ModelSourceBrowser`，选「自动」恢复自动路由，选具体来源才固定；只供手选的来源有独立标记，不参与预测。未过滤的同家族列表中，连续至少三条同供应商、同渠道的可用单来源模型共用一行来源标题，不合并各自的选择值。
  - 按供应商：列出所有具体绑定，含已折叠进 auto 的来源，按渠道分段。优先恢复仍可见的上次供应商；没有匹配时宽屏打开当前来源所在组或首组。
  - 按模型搜索时，非空过滤隐藏默认、摘要、跟随父会话等用途行。普通关键词保留逻辑模型和变体；`createModelMenuSearch` 识别独立完整的供应商前缀、完整展示名或 `前缀:`，即使还有其他搜索词也只列该来源的具体绑定。名称与模型族或型号词冲突时用 `前缀:` 消歧。输入存在的完整绑定值只匹配该项；选中提交固定值，不换成 auto 首选。
  - `useModelMenuNavigation` 的首项高亮、搜索框 Enter、下方向键和右方向键取同一渲染顺序的可用项；向右只展开这行，不借下一行的来源按钮。搜索框为空或按键连发时 Enter 不选任何项。`ModelSourceBrowser` 的信息按钮或 `?` 按需展开预计选择理由与已观测的上次来源、理由；Esc 先收起说明，不改选择。
  - `ModelMenuPanels` 按可视视口余量决定右侧面板或窄屏原位翻页。`useModelMenuNavigation` 处理键盘与输入法，返回恢复搜索、滚动和焦点；打开或切布局时才定位选中项，不因目录刷新而重置。
- 模型行与[状态栏](composer.md)共用 `ModelQuickActions`：更多按钮、右键、Shift+F10/菜单键或触屏长按可打开；移动取消长按，成功后拦截合成点击。不可用项仍能查详情。
  - 全局用途：管理员且宿主提供相应操作时，可将可用模型设为默认或摘要；提交原自动值或固定值，不写跟随哨兵，不随来源设置下拉框切换。
  - 状态栏与草稿选择器共用 `ModelMenuDialog`，在菜单外打开[通用或来源参数](../../agent/model-catalog/catalog.md)、完整详情和归类弹窗。可从更多菜单重命名或添加已有来源，也可针对当前连接移动、拆分、刷新或打开供应商设置。来源操作保留完整绑定，修改参数与归属都不等于切换当前选择。
  - 纯手选组按 `libraryId` 收起；有多条手动绑定时主行只展开列表，不替用户挑首项。`ModelSourceBrowser` 只有存在自动候选时才给自动入口。手选绑定仍可逐条选，来源窗口按具体值读取。
- 详情由菜单外的 `ModelPriceModal` 挂载；切换详情中的来源只改临时选择，确认使用才调用宿主 `onUseModel`。`modelMenuTriggerLabel` 只剥去首个匹配前缀、保留网关渠道；草稿 `ModelPickerMenu` 和状态栏都把来源独立显示，只有固定来源带固定标记。首页与 `CreateNarratorModal` 共用该草稿菜单，使用同一双布局列表与快捷操作，预测不改变草稿值；模型名与触发按钮共用一个字号（首页 `xs`、表单 `sm`），`Text` 的 `size` 没有 `inherit` 这个值，写了会退回 16px（`ModelPickerMenu.browser.test.ts`）。
- Spec 标签布局按当前 narrator 单独 GET，不随 UI prefs 下载全部历史 map；独立 token/user/narrator key，30 秒 stale/60 秒 GC，写入前取消旧读。串行 saver 只持有已加载布局，写中读取或旧 epoch 不盖过新手势；PATCH 用服务端 json_set 合并（`spec/useSpecTabLayout.ts`、`useSpecTabLayout.test.tsx`）。
- 访问面板（`details/NarratorAccessPanel.tsx`）：可见范围（private/project/everyone）与可写范围（始终是可见范围的子集）两级，被限制的选项置灰而不是隐藏，另有逐人读/写授权。
- 团队标记（`header/NarratorTeamBadge.tsx`）：带 `team` trait 且有项目（`NarratorPanel` 的 `compatibilityProjectId`）的会话在标题后显示「团队」徽标，两种形式：在协调者自己的会话页（`TeamSessionProvider` 的团队就是这个会话）是弹层触发器（`mode: "popover"`，成员有等待项时写「团队 · N」并标琥珀色，宽度按「团队 · 99+」预留；弹层与其对话框懒加载，`NarratorPanel` 传 `teamBadgeActions`：有 dock 时 `dock.openToolPanel`/`openSubagentPanel`，手机上 `setMobileToolPanel` 与跳会话页，见[团队面板与审批](../../collaboration/teams/page.md)）；其他宿主（工作区等）是链接，点开协调者的会话页并铺开团队列 `/narrators/$teamId?team=open&project=…`（`team-session-link.ts:teamSessionLocation`，团队 id 就是协调者的叙述者 id）。`useNarratorTeamBadge` 决定显示与否并给出固定宽度：Remote Access 构建（`REMOTE_BUILD`，没有团队面板）、工作区预览、没有路由上下文时不显示；原生 `href` 用 `router.buildLocation` + `history.createHref`，反代子路径下带前缀。宽度由 `header-title-width.ts:headerBadgeLayoutWidth`（canvas 量完整文字 + sm 徽标固定外框）给出，徽标按该 px 宽度绘制，并作为 `titleBadgeWidth` 计入 `resolveHeaderLayoutAfterTitle` 预算：工具先收进溢出菜单，标题再缩；连最小标题宽度旁都放不下时 `showTitleBadge` 为 false，不显示徽标，溢出与关闭按钮不会被挤出标题行（`header-team-badge.browser.test.ts` 在 en / zh-CN 窄宽度下验证）。模型菜单触发器（`model/ModelPickerMenu.tsx`）的「默认（模型）」经 `followDefaultLabel`。

## 从哪读起
- `dock/NarratorDockContext.tsx`：聊天面板与工具面板之间的发布/订阅与跨面板命令（页面级，无 Provider 时发布 hook 为空操作）。
- `openUiPreviewPanel` 与文件、知识条目一样打开多实例资源面板，子会话仅继承预览需要的能力；具体见[面板与布局](../panels.md)。
- `dock/FocusChatHost.tsx`：聊天面板在 dock 中的承载；`panels/panel-kind.ts`、`panels/tool-placement.ts`。
- `workspace/WorkspacePage.tsx`、`dockview-layout.ts`、`DirectorLayout.tsx`（导演模式：一个主面板 + 缩略预览栏）。工作区页与它的加载态都是 WCO 标题栏页（加载态没有标题栏行，只占住加载完页面的位置）；会话路由的加载态与 bot 页的加载态也一样。
- `header/use-header-toolbar.tsx`、`narrator-toolbar-items.tsx`；`details/details-panel-sections.ts`（详情面板的折叠与过滤规则）。

## 改它时
- 改模型菜单：`ModelMenuItems.browser.test.ts` 覆盖宽屏浮层边界与焦点、窄屏返回位置、输入法和供应商记忆、切换手选来源不影响全局用途。`ModelMenuItems.test.tsx`、`model-menu-selection.test.ts` 覆盖选择值与状态。
- 后台任务的运行中、顺便提问、已结束分区各用一个带边框的 `Paper`，`BackgroundTasksDrawer.module.css` 给相邻任务画分隔线。普通任务、Watch 与顺便提问共用紧凑行样式，活动状态以圆点和文字同时标识；改布局跑 `background-tasks-layout.browser.test.ts`（含窄 dock、中英文长命令及按钮交互）。
- `background-tasks-layout.browser.test.ts` 展开「其他消息任务」时，先等按钮可命中且位置稳定，再等 `aria-expanded` 和任务行实际出现。前一个折叠区展开会移动按钮，等待固定帧数不能保证点击命中或子项挂载。
- 改状态栏布局：`interaction/NarratorInteractionStatusBar.browser.test.ts` 用真实 Chromium 检查手机宽度、窄分栏和桌面控件互不重叠、共用一条中线，以及窄版字母上的快捷操作。给 `ActionIcon` 套一层 `div`（如 `useModelQuickTriggers` 的手势层）时要写 `display: "flex"`：它是 `inline-flex`，放在块级容器里会按文字基线排，比旁边的按钮偏几个像素。
- 新增面板种类：`PanelKind`、`PANEL_COMPONENT`/默认标题、dock 与工作区两处注册（`dock/panels.tsx`、`workspace/panels.tsx`）、工具栏注册表；布局信封版本变化要处理旧布局。
- 新增头部工具栏条目必须按 `ActionIcon size="sm"`（22px）渲染：容量计算用常量宽度而非测量，注释称有守卫测试保证该前提，但在 `narrator-header-toolbar-capacity.test.ts` 里未找到（未核实）。
- 改工作树显示缓存：`header/worktree-query-cache.test.ts`、`NarratorWorktreeControls.pagination.test.tsx`、`NarratorGitBar.test.tsx` 钉住关闭零读、首页复用/过期、身份切换、取消先于裁页、updatedAt/invalidation 保留与创建 capability 的权威来源。
- 改工作树删除时，`worktree-removal-flow.test.ts` 检查提交摘要、忙碌态、失败后重读和清空勾选；`WorktreeRemovalDialog.test.tsx` 检查旧响应隔离、风险提示、核验入口与重试；`NarratorWorktreeControls.test.tsx` 覆盖 Git 不再列出路径时的独立核验。错误码同步两种语言的 `narrator:worktree`。

## 相关
- [会话界面总览](index.md)
- [文件面板](file-panels.md)
- [面板与布局](../panels.md)
- [数据获取与实时同步](../data-flow.md)
