---
id: frontend.panels
title: 面板与布局
summary: dockview 通用表面、三区拖放、单会话 dock 与工作区 dock 的布局持久化、终端面板与终端 WebSocket。
anchors:
  - frontend/components/dockview/
  - frontend/components/terminal/
  - frontend/components/narrator/dock/
  - frontend/components/narrator/panels/layout-envelope.ts
  - frontend/components/narrator/panels/layout-envelope.test.ts
  - frontend/components/narrator/panels/panel-kind.ts
  - frontend/hooks/narrator-toolbar-layout.test.ts
  - frontend/components/narrator/workspace/
  - frontend/components/narrator/panels/ui-preview.ts
  - frontend/components/narrator/panels/attention.ts
  - frontend/components/narrator/question/useSessionAttentionDock.ts
  - frontend/components/narrator/question/SessionAttentionPanel.tsx
  - frontend/components/narrator/panels/ToolPanelHeader.tsx
  - frontend/components/narrator/communication/CommunicationTopologyPanel.tsx
  - frontend/components/narrator/communication/Topology.module.css
  - frontend/components/narrator/communication/topology-model.ts
  - frontend/components/narrator/communication/use-topology-gestures.ts
  - frontend/components/narrator/communication/topology-fixture-data.ts
  - frontend/components/narrator/communication/topology-server.browser-fixture.ts
  - frontend/components/narrator/communication/topology.browser-fixture.tsx
  - frontend/hooks/useCommunicationTopology.ts
  - frontend/lib/communication-subscription.ts
  - frontend/hooks/useTerminalWS.ts
  - frontend/hooks/useTerminalViewState.ts
  - frontend/components/StandaloneWindowLayout.tsx
  - frontend/components/window/
  - frontend/hooks/useMobileTerminalDrawerOpen.ts
  - frontend/lib/panel-drag.ts
  - frontend/routes/windows/panel.tsx
  - frontend/routes/windows/index.tsx
  - shared/narrator-panel-state.ts
keywords:
  - dockview
  - DockviewSurface
  - NarratorDock
  - DockviewWorkspace
  - narrafork_ndock_
  - WORKSPACE_LAYOUT_VERSION
  - director
  - 导演布局
  - reconcileLayoutWithPanels
  - workspace-membership-wiring
  - TerminalPanel
  - NarratorTerminal
  - TerminalWSManager
  - /ws/terminal
  - OSC 52
  - /windows/panel
  - 独立窗口
  - panel-drag
  - 拖放分区
  - swapPanels
status: draft
verified_at: 04f358410611c6fd040ee399200ea8ba0b049b8c
---
# 面板与布局

界面里的多面板并排都建在 dockview-react 上。`components/dockview/` 是通用封装，叙述者页（单会话 dock）和工作区页（多叙述者）各自带上自己的面板注册表与布局持久化。终端面板是其中一种面板。

## 关键规则

- `defaultRenderer="always"` 把面板正文放在标签组外。`DockviewSurfaceApiContext` 提供表面的 API 引用，单会话页的 `FocusChatHost` 也把它传给独立挂载的会话。不能靠正文的 `.dv-groupview` 祖先判断活动面板。
- 工作区用 Ctrl+Alt+左右键循环或 Ctrl+Alt+1 至 9 切换面板。`setActive()` 只激活面板，切换后还要聚焦目标标签。导演布局、模态框和输入法组合期间不切换。
- 终端用 Shift+Esc 返回所属标签。没有可聚焦的标签时，跳过所有 xterm，避免输入落入另一个 PTY。标签移动后 Dockview 会重建 `.dv-tab`，`SurfaceTab` 随之重绑菜单键。
- `dockview/DockviewSurface.tsx:DockviewSurface` 统一提供主题（`DOCKVIEW_THEME_CLASS`，显式传入自有 theme 以免 dockview 默认暗色主题的变量盖掉 `theme.css`）、拖放和标签菜单；面板组件表、外部拖入的落点处理（`onDropSubject`/`onDidDrop`）、布局存取都由调用方注入。
- 三个 dock 都用 `defaultRenderer="always"`：切走的标签页不卸载，dockview 只在它的 `.dv-render-overlay` 上写行内 `visibility: hidden`。`theme.css` 据此再加 `content-visibility: hidden`，后台面板不参与布局，里面的 `ResizeObserver` 与 `IntersectionObserver` 也不触发，切回来那一帧一次补上。面板需要按尺寸更新时照常用 `ResizeObserver`，不必自己判断是否在后台。
- 拖放分三区（`dockview/drop-intent.ts`）：中心小方块 `swap`（`panel-swap.ts:swapPanels` 互换两个面板的网格位置），四周 `merge`（并入目标组标签），外缘带 `left/right/above/below` 分割；默认 `edge: 0.2`、`swapHalf: 0.14`，`allowedSplits` 可限制方向（移动端抽屉只允许上下，`NarratorDock` 的 `thresholds` 属性透传）。
- WCO：填满标题栏页的 dock（单会话 dock、大纲页 dock）顶上的标签条是窗口标题栏行；`dockview/dock-wco.ts:bindDockWcoControls(api, 主面板 id)` 把主面板组右侧碰到标题栏的组下移到窗口按钮之下（`data-nf-wco-below-controls`），主面板组的可见标签条在标题栏里放不下控件时（被压窄在右沿）它也下移；标签条的 `data-nf-titlebar-row` 一变（高度在覆盖层加 1 与普通面板头之间变），它还在下一帧重排那个组，否则 `defaultRenderer="always"` 的内容层停在旧位置，差 5px（盖住标签下沿或留缝）。详见[前端通用工具](utils.md)。只在桌面 dock 里绑定（`NarratorDock` 的 `device === "desktop"`，`OutlinePageDock` 只在桌面渲染）。
- 关闭标签的批量动作在 `dockview/tab-close.ts:getTabCloseTargets`：表面的主角面板永远不被关闭（连左右批量也不含它）。哪些组件是主角由 `DockviewSurface` 的 `closeProtected` 决定，经 `SurfaceTab.tsx:DockviewCloseProtectedContext` 传给标签菜单；默认 `DEFAULT_CLOSE_PROTECTED` 只有 `chat`，大纲页传 `OUTLINE_PAGE_CLOSE_PROTECTED`（页面主面板 `outline-main`，否则「全部关闭」会关掉页面本身、存下的布局随之回到默认）。`all`/`auxiliary` 还保留 `narrator` 面板，`auxiliary` 同时保留 `subagent`。
- 单会话 dock：`narrator/dock/NarratorDock.tsx` 防抖 400ms 保存；布局只存本机 localStorage，键 `narrafork_ndock_<narratorId>_<desktop|mobile>`，桌面与移动各一份（`narrator-dock-layout.ts:saveNarratorDockLayout`），信封带 `lastOpenedAt`；启动时 `cleanupStaleNarratorDockLayouts` 清除超过 30 天、或解析失败的条目，时间戳缺失的保留。
- 团队面板（只在协调者自己的会话页，`TeamSessionProvider` 之下）：`team-attention`、`team-work`、`team-activity` 是单例（`ndock-team-*`，在 `NARRATOR_TOOL_PANEL_TYPES` 里，所以 `openToolPanel`/`toggleToolPanel`/`openToolTypes` 直接可用；不在 `NARRATOR_TOOLBAR_IDS` 里，入口是徽标弹层），`team-item` 多实例（`ndock-team-item-<itemId>`，`openTeamItemPanel`）。位置由纯函数 `panels/tool-placement.ts:resolveTeamPanelPlacement` 决定：工作/动态互为标签，有等你处理时放它下面（高度 60%）；等你处理放在工作（或动态、工作项）组上方、高度 40%，打开时带 `fitHeight` 的会在卡片读完后按内容高度收一次（`fitTeamAttentionHeight`，下限 96px，上限 40%），然后去掉参数；工作项：已有工作项面板时作为它的标签，表面宽 ≥1100 且有聊天时在聊天右侧开新列（宽 32%，夹在 360–640px），否则作为工作/动态组的标签；都没有时走一般规则。`openTeamPanels` 按工作 → 动态（不激活）→ 等你处理的顺序打开，得到默认列。`NarratorDock` 的 `team` 为真且没有保存的布局时铺默认列，`teamOpenRequest`（`?team=open`）时也铺，处理一次后回调路由去掉参数；`team` 变假时（解散）`closeTeamPanels`。恢复布局时非团队会话经 `layout-envelope.ts:removeTeamPanels` 去掉 `team-*` 面板（其余面板位置不变）；工作项的一次性 `revising`/`revisingRequestId`（卡片上的「要求修改」打开抽屉并展开文本框；P6a 前叫 `returning`，从不保存）在保存前去掉，`itemId` 保留。测试 `panels/team-placement.test.ts`、`narrator-dock-layout.test.ts`、`teams/team-dock.browser.test.ts`。
- 读入旧布局时，`panels/layout-envelope.ts` 按当前组件表识别失效面板；工作区还要检查 `narrator-tool` 包装里的 `toolType`。只裁掉失效项，保留其他面板的排列，不靠重置整个布局移除旧工具。
- 工作区 dock：布局信封 `WORKSPACE_LAYOUT_VERSION = 2`，含 dockview 序列化布局与 `director` 状态（`grid|director`、主面板、主比例，范围 0.55–0.85，默认 0.72，`director-constants.ts:normalizeDirectorPrimaryRatio`）。存储位置、版本号与 409 规则在服务端，见 [工作区布局](../narrator/workspaces.md)。客户端侧：`DockviewWorkspace.tsx` 防抖 500ms 调 `saveWorkspaceLayout(id, layout, expectedRevision)`；遇 409 取回 `currentRevision` 只重试一次，再冲突则放弃本次保存。
- 成员与位置分离（服务端规则见 [工作区布局](../narrator/workspaces.md)）：客户端用 `workspace-panel-set.ts:reconcileLayoutWithPanels` 裁掉非成员条目、把布局没放置的成员追加进去。新增/关闭/拖入面板必须写成员行，`workspace-membership-wiring.guard.test.ts` 扫源码守这条。
- 终端面板（`terminal/`）：`NarratorTerminal` 管一个叙述者的多个终端（标签 + `TerminalGrid` 的 single/split-h/split-v/triple/quad 布局，换布局时按需创建终端），视图状态经 `useTerminalViewState` 乐观更新后防抖写服务端；`WorkspaceTerminalPanel` 是工作区里带头部的包装；`TerminalPanel` 才是 xterm 实例。
- 终端 Ctrl+V 粘贴浮层只在内部处理 Esc，关闭后焦点回到原终端。键盘切到别处时浮层关闭，不夺回焦点；`terminal-keyboard.browser.test.ts` 覆盖跨面板切换。
- dock 通过真实面板可见性（不是焦点）传给讨论室与终端。`NarratorTerminal` 隐藏、document 不可见或权限未确认为可写时卸载内容，释放 xterm/WS/在途实体读，服务端 PTY 不因此结束；讨论室则保持 `ChatRoomView`/coordinator 挂载，只 suspended 传输以保留输入与锚点（见[聊天](../collaboration/chat.md)）。
- `TerminalPanel` 的输出先攒进缓冲，同时挂 rAF 与 250ms 定时器两路冲刷（先到先执行），待写缓冲超过 1,000,000 字符就丢最旧部分；scrollback 2000 行；`terminal-reply.ts:isHeadlessTerminalReply` 把服务端无头缓冲已回写的设备报告（CPR、DA 等）在浏览器侧丢弃，避免重复应答；`osc52-handler.ts` 拦截 OSC 52，读请求与写请求都只吞掉，不写剪贴板。
- 终端 WebSocket 是 `useTerminalWS.ts:TerminalWSManager` 单例，订阅/退订多个终端；重连指数退避 1s→30s，连续失败 3 次起标记断开，不设上限、一直按 30s 重试；收到 1001/1012（服务端关停或重启中）立即标记断开、退避清零并照常重连（以前 1001 直接停手，服务重启后终端条目永远停在断开，横幅因此一直挂着）；手动或回到前台的重试不清断开标记，只有 `onopen` 才清；60s 内没收到服务端 ping 就断开重连；页面隐藏 ≥30s 回来强制重连，回来时没有套接字就立即重试。握手期限用 `lib/ws.ts:HandshakeDeadline`，与叙述者套接字共用耗时记录（见[数据获取与实时同步](data-flow.md)）；标签页隐藏时 `NarratorTerminal` 卸载，回来是新的管理器，靠这份记录才不用等满 30s；`online` 只在没有套接字时立即重试。

- 拖拽状态：`lib/panel-drag.ts` 是与框架无关的指针拖拽单例（侧栏最近标签、面板头都经它拖到 dockview 表面上），拖拽对象分 `narrator`（只有它能新建工作区或实体化成叙述者面板）与 `tool`（只在表面内重排，永不新建工作区）；另有 @dnd-kit 路径 `startDragManual/moveDrag/endDrag`（此时指针归 @dnd-kit 管）。
- 独立窗口：任一 dock 面板可经 `window/panel-window.ts` 把规范化后的参数序列化进 `/windows/panel` 的 `d` 查询参数，`StandalonePanelWindow` 直接渲染面板内容组件而不是 dockview 适配器；描述符丢弃面板行 ID、一次性高亮请求和未知字段，新旧版本互相降级到共同字段，调试用 `mock` 面板不可打开（`panel-window.ts` 里对 `mock` 直接返回 null）。侧栏标签的「在窗口中打开」（`recentTabWindowHref`）：会话与子代理开聊天面板窗口，工作区开整个表面，项目开完整应用的项目页，团队开完整应用的协调者会话页并铺开团队列（`team-session-link.ts:teamSessionHref`，聊天窗口没有团队面板）。窗口是独立的 JS 环境，自行应用账户排版与语言后放行历史首次布局，自带叙述者 WS 连接（`StandaloneWindowLayout` 自己不连）；它在没有令牌或会话丢失时跳 `/login`，临时的鉴权查询失败不会清掉会话。依赖 dock 的跨面板桥（聊天↔终端推送、详情上下文、文件引用发布）在窗口里缺席。窗口没有来处，聊天窗口头部左上角的返回按钮由 `StandalonePanelWindow.tsx:ChatWindow` 显式传 `onBack` 回首页 `/`；不传时 `NarratorPanel` 会退到 `navigate({ to: ".." })`，从 `/windows/panel` 落到只有布局、没有页面的 `/windows`。裸 `/windows` 本身由 `routes/windows/index.tsx` 在 `beforeLoad` 里重定向到 `/`（`replace`）。
- `attention` 是按宿主及目标会话复用的待处理面板，ID 由 `attentionPanelId` 生成。单会话和 Workspace 都使用普通 Dockview 工具面板与标题栏。子会话只继承本资源的打开入口；临时浮窗不写成员行，固定后布局存 ID 和通用标题，不存当前请求和草稿。展示前重新核对登录代次、会话及项目权限；只有可见的面板内容激活时，待处理栏才切到导航模式。
- `useSessionAttentionCursor` 只持有按登录、会话、工作区隔离的本页游标，切签重验期间不挂后台列表。返回原文同时传 `messageId` 和真实 `toolCallId`；子面板的一次性高亮不进布局，主聊天在文档就绪后定位。
- Canvas `ui-preview` 是单会话和工作区的多实例 Dockview 面板。任务中心和会话中的画布链接复用 `useOpenCanvas`，优先进入已挂载的会话，未挂载时通过路由的一次性参数打开。`conversationId` 决定「查看会话」返回哪里，`targetNarratorId` 仅路由普通消息，不参与面板身份。跨会话打开先请求 `canvas-view` 校验权限及主子会话关系。`openUiPreviewPanel` 优先按永久 `canvasId` 复用；显式旧链接先经 `canvas-view` 复核并解析永久 ID，未收录的旧资源才按来源三元组兼容定位。不同待答批次、普通消息目标和返回会话都不是面板 ID。显式打开可更新路由和激活原标签，后台展示不会夺焦；同一目录再次展示不丢缩放，另一张画布可以同组或分栏。子会话由 `PreviewDockBridge` 继承预览入口。工作区把它当作宿主的依赖资源，不创建成员行。已加载的同组标签切换不卸载预览，加载、失权、无效或表单结束时也复用可拖可关的 `ToolPanelHeader`，拖放、关闭、固定、窗口按钮让位由现有面板体系负责。无 dock 的手机和独立聊天使用抽屉。
- `layout-envelope.ts` 只保存已校验的预览 ID 和通用标签名，不保存源码、绝对路径、实际标题或草稿。独窗仍用 `/windows/panel`、`noopener,noreferrer` 和 `narratorId/toolUseId/toolCallId`。两者由 `gen-ui/PreviewWindow.tsx` 以当前登录重读可见工具行；共享历史可以保留不同作者，等待表单和 `request` 必须是本会话的原始调用。文件另走原预览路由鉴权。
- 手机端终端抽屉：`useMobileTerminalDrawerOpen` 打开抽屉前，若终端受支持且没有运行中的终端，先建一个名为 `Terminal 1` 的终端。
- 通讯拓扑面板在会话 dock、工作区与手机抽屉共用同一内容组件（协调者自己的会话上用 team scope）。背景框表达通讯组内互发，框外实线只连接两个具体会话；拖动可建联系、移出通讯子树或恢复原通讯父边，不改变委派控制、任务结果回传、ACL 或团队归属。图和详情均提供按钮/键盘替代，窄容器纵向排布而不是缩小文字。
- 通讯卡片状态图标与 RecentTabs 共用 `nav/RecentTabIcon.tsx`：主会话使用状态气泡，子代理使用机器人，颜色和 reasoning 等标记沿用原规则，状态与 substatus 通过拓扑 WS 更新。背景框优先显示团队名称，无团队时回退根会话标题。卡片仅一行“状态图标 + 叙述者名称”，不显示团队名或协调者/工作者/评审/助手标签；节点高 48px，仍保留 44px 拖动/操作触点。连线依据实际节点中心定位，图、关系列表和详情的组名使用同一投影。
- 通讯图使用共享 narrator socket 的 `communication_snapshot` / `communication_delta`，以 subscriptionId、epoch、连续 seq 防旧帧/缺口；首次、重连和明确 resync 重新快照，不轮询。节点/边/字节和订阅预算在共享协议中定义，断线或撤权会清掉敏感投影并停用管理动作。
- 手动建连的候选搜索与精确校验显式使用 `purpose=manual-connect`，按签入用户对两端的写权限，与建连事务一致；不把源会话执行账号的私有权限当作协作者限制，也不把这条连接当作 Agent Send 的新增 ACL。默认 @ 的执行约束与候选缓存保持分离。
- 归档会话仍可按权限断连，但不可新建连接。重连式撤销仅在断开前两端可连接且当前没有已知归档/只读端点时开放；普通断连使外部端点退出投影，不等于端点被删除，逆操作仍交服务端重验。

## 从哪读起
- `frontend/components/dockview/DockviewSurface.tsx`、`useDockviewDnd.ts`：通用表面与拖放接线。
- `frontend/components/narrator/dock/`：`panels.tsx` 是组件表（chat、terminal、git、file、knowledge、outline、团队面板、plugin 等，见 `dock-panel-types.ts`），`NarratorDockContext.tsx` 管打开/关闭工具面板。
- `frontend/components/narrator/workspace/`：`DockviewWorkspace.tsx`（保存与成员同步）、`dockview-layout.ts`（信封解析）、`DirectorLayout.tsx`。
- `frontend/components/terminal/TerminalPanel.tsx`。

## 改它时
- 工作区临时浮窗固定按钮的 Tooltip 保留键盘焦点提示，但不消费 Escape；由浮窗统一处理关闭。`workspace-resource.browser.test.ts` 在网格和导演布局下验证焦点与 Escape。
- 加一种 dock 面板：在 `narrator/dock/dock-panel-types.ts` 登记类型，`dock/panels.tsx`（单会话）与 `workspace/panels.tsx`（工作区）各补组件表；要能弹出独立窗口还要让 `window/panel-window.ts` 的描述符与 `StandalonePanelWindow` 认得它。工作区里新增、关闭、拖入面板必须写成员行，`workspace/workspace-membership-wiring.guard.test.ts` 扫源码，漏写会失败。
- 改 dock 的 WCO 让位：`dockview/dock-wco.test.ts`（linkedom，不用浏览器）、`dock-wco.browser.test.ts`（真实 dockview）与 `lib/wco-pages.browser.test.ts`（真实大纲页路由），后两个跑在真实 Chromium 里（`NF_TEST_CHROMIUM_PATH`）；`wco.css` 里 `.dv-groupview[data-nf-wco-below-controls]` 的规则被 `dock-wco.test.ts` 读源码断言。
- 改拖放分区或关闭规则：`dockview/drop-intent.test.ts`、`panel-swap.test.ts`、`tab-close.test.ts`、`useDockviewDnd.test.ts`；改布局信封：`narrator-dock-layout.test.ts`、`workspace/dockview-layout.test.ts`，并先读服务端的版本与 409 规则（[工作区布局](../narrator/workspaces.md)），`WORKSPACE_LAYOUT_VERSION` 变了要处理旧信封。
- 终端 WS 的退避与超时常量写在 `useTerminalWS.ts` 里，对应终端输出缓冲上限在 `TerminalPanel.tsx`；这些是协议行为，改前对照服务端 `/ws/terminal`（[终端运行时](../platform/terminal.md)）。

## 相关
- [会话界面](narrator-ui/index.md)：面板内部的消息列表与输入框。
- [数据获取与实时同步](data-flow.md)：叙述者 WebSocket；终端用另一条连接。
- [插件界面宿主](plugin-host.md)：`plugin` 面板。
- [工作区](../narrator/workspaces.md)、[终端运行时](../platform/terminal.md)：服务端一侧。
