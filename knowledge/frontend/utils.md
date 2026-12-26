---
id: frontend.utils
title: 前端通用工具
summary: 没有业务归属的前端小工具：日期数字格式化、剪贴板、文件下载、安全区与视口、窗口控件覆盖、z-index 层级、品牌（实例名与图标色）。
anchors:
  - frontend/lib/session-store.ts
  - frontend/hooks/useBranding.ts
  - frontend/hooks/useClipboard.ts
  - frontend/hooks/useLocalPref.ts
  - frontend/hooks/useMobileDrawerHistory.ts
  - frontend/hooks/useMobileViewport.ts
  - frontend/hooks/usePersistedState.ts
  - frontend/hooks/useSwipeMenu.ts
  - frontend/hooks/useWakeLock.ts
  - frontend/lib/bounded-blob.ts
  - frontend/lib/branding.ts
  - frontend/lib/favicon.ts
  - frontend/components/settings/BrandingSection.tsx
  - shared/branding.ts
  - server/routes/branding.ts
  - frontend/lib/clipboard.ts
  - frontend/lib/compact-number.ts
  - frontend/lib/dnd-modifiers.ts
  - frontend/lib/dom-text.ts
  - frontend/lib/file-download.ts
  - frontend/lib/format.ts
  - frontend/lib/intl-format.ts
  - frontend/lib/local-origin.ts
  - frontend/lib/pixi-hmr.ts
  - frontend/lib/random-uuid.ts
  - frontend/lib/relative-time.ts
  - frontend/lib/responsive.ts
  - frontend/lib/safe-area.ts
  - frontend/lib/shared-context.ts
  - frontend/lib/shared-inflight.ts
  - frontend/lib/status-registry.ts
  - frontend/lib/toast.ts
  - frontend/lib/url.ts
  - frontend/lib/use-match-media.ts
  - frontend/lib/wco-mobile-titlebar.browser-fixture.tsx
  - frontend/lib/wco-pages.browser-fixture.tsx
  - frontend/lib/wco-overlay.browser-fixture.tsx
  - frontend/lib/wco-titlebar.ts
  - frontend/lib/wco.ts
  - frontend/lib/z-index.ts
keywords:
  - copyTextToClipboard
  - useClipboard
  - formatSmartTime
  - formatLocaleNumber
  - resolveIntlLocale
  - formatCompactNumber
  - safe-area
  - env(safe-area-inset-bottom)
  - --app-viewport-bottom
  - installAppViewportTracking
  - Window Controls Overlay
  - data-nf-wco
  - WCO
  - Z 层级
  - z-index
  - useLocalPref
  - usePersistedState
  - useMobileViewport
  - useMobileDrawerHistory
  - useSwipeMenu
  - useWakeLock
  - readBoundedBlob
  - RESOURCE_TOO_LARGE
  - saveBlobAsFile
  - 下载票据
  - /api/branding
  - narrafork_brand_name
  - 实例名
  - 图标颜色
  - favicon 提醒
  - status-registry
  - createSharedContext
  - createSharedInflight
status: draft
verified_at: 567af687c
---
# 前端通用工具

`frontend/lib/` 与 `frontend/hooks/` 里不属于某个业务功能的小模块。按用途分组如下；主题、令牌、样式、Provider 在[通用组件与主题](components-theme.md)，不在这里。

## 关键规则
- 剪贴板：文本复制只能走 `lib/clipboard.ts:copyTextToClipboard`（有 Clipboard API 且处于安全上下文才用它，失败或明文 HTTP 时退回临时 `input/textarea` + `execCommand("copy")`，并尽力恢复原焦点与选区）。`hooks/useClipboard.ts` 是它的 React 包装（默认 2000ms 复位 `copied`）。`lib/clipboard-usage.guard.test.ts` 扫整个 `frontend/`：裸 `navigator.clipboard.writeText`、`@mantine/core` 的 `CopyButton`、`@mantine/hooks` 的 `useClipboard` 都会失败；仅 `lib/clipboard.ts`、`narrator/content/document-clipboard.ts`、`narrator/composer/image-clipboard.ts`、`VListHarness.tsx` 在允许清单里。
- 随机编号：需要 UUID 时用 `lib/random-uuid.ts:randomUuid`。`crypto.randomUUID` 只在安全上下文（HTTPS 或 localhost）存在，明文 HTTP 的局域网地址下直接调用会抛 `crypto.randomUUID is not a function`；`randomUuid` 此时改用 `crypto.getRandomValues` 生成同格式的 UUID v4，不全局补 `crypto.randomUUID`。只要求本地不重复、不要求 UUID 的地方可以写 `crypto?.randomUUID?.() ?? 兜底值`。`lib/random-uuid.guard.test.ts` 扫 `frontend/` 和 `shared/`，除 `random-uuid.ts` 与先判断再调用的 `components/plugins/asset-shell.ts`（插件 iframe 脚本文本）外，其他写法都会失败。
- 格式化：日期、数字一律经 `lib/intl-format.ts`（`resolveIntlLocale` 依次取显式参数、`<html lang>`、`navigator.language`，最后回退 `DEFAULT_LOCALE`）；`lib/format.ts` 与 `compact-number.ts`、`relative-time.ts` 建在它上面。不带 locale 的 `toLocaleString()` 等会被 `bun run i18n:check` 拒绝（见[国际化](i18n.md)）。`formatRelativeTime` 输出 `<1m/5m/3h/2d`；`formatSmartTime` 24 小时内相对、更早用 `YYYY-MM-DD HH:mm`。`relativeTime`（相对时间，带 `ago`/`in`）与 `formatCountdown`（到未来时刻的倒计时，过去或无效返回 `undefined`）在 `relative-time.ts`，与 `format.ts` 的同名风格函数并存，输出不同。
- 文件下载（`lib/file-download.ts`）：已有 Blob 用 `saveBlobAsFile`/`triggerBlobDownload`（合成 `<a download>`，页面不跳转）；需要凭据的大文件走“票据”：在点击回合内、任何 `await` 之前 `openDownloadTab`，拿到票据后 `navigateDownloadTab` 指向 `fsDownloadTicketUrl`，由服务端 `Content-Disposition: attachment` 触发保存，失败的票据停留为 HTML 而不是被存成同名文件。`lib/bounded-blob.ts:readBoundedBlob` 按字节流式读取，超过 `maxBytes`（默认 8 MiB，先看 `content-length`）抛 `RESOURCE_TOO_LARGE`，不先读完再判大小。
- 安全区与视口（`lib/safe-area.ts`，约 700 行）：导出 `env(safe-area-inset-*)` 表达式、外壳高度/内边距常量和抽屉头体样式；`installAppViewportTracking` 把可见底边写到 `--app-viewport-bottom`（以 `100dvh` 为无 JS 回退），`installAuthenticatedAppShellRootLock` 按挂载计数在 `<html>` 上标 `data-nf-authenticated-app-shell` 并装 iOS 滚到顶部桥（`lib/ios-scroll-to-top.ts`）。键盘遮挡量变量 `--app-keyboard-occlusion` 只在 `styles/safe-area.css` 里被使用，没有 JS 消费者。软键盘弹出时根上有 `data-virtual-keyboard-open` 和内联的 `--app-viewport-bottom`。
- 响应式：`lib/responsive.ts` 把 Mantine `sm` 断点（48em）固化为 `MOBILE_VIEWPORT_MEDIA_QUERY`，`hooks/useMobileViewport.ts` 对每个 window 只建一个 `matchMedia` 监听并读实时值；`lib/use-match-media.ts` 是通用版，`TOUCH_POINTER_MEDIA_QUERY` 判触屏。`hooks/useMobileDrawerHistory.ts` 给手机抽屉压一条同 URL 历史记录，让系统返回键先关抽屉；`hooks/useSwipeMenu.ts` 是滑出菜单与多选手势（体量 640 行，有 `useSwipeMenu.*.test.ts` 三个守卫）。
- Window Controls Overlay：`lib/wco.ts` 在 `<html>` 上维护 `data-nf-wco` 并判断窗口按钮在左或右（`getTitlebarAreaRect().x > 0` 为左），`visible !== true` 时不加属性；`lib/wco-titlebar.ts:useWcoTitlebarRows` 让页面自己的顶行当标题栏，给触及根节点上沿的头部打 `data-nf-titlebar-row/-end/-start` 标记，每帧至多重算一次。样式在 `styles/wco.css`。标题栏页（根带 `data-nf-wco-titlebar`）有会话页、工作区页、`/messages`（桌面两栏的聊天头条都是标题栏，没开房间时右栏画同高空头条；手机仅当前列表或聊天头条可见，带菜单和必要的返回入口）与 bot 页（`BotChatPage`）、桌面的大纲页（`routes/outline/$spaceId/$blockId.tsx`，一个 dock：顶上碰到根上沿的 dockview 标签条是标题栏行），以及会话页、bot 页、工作区页、大纲页的加载态（与加载完的页面同位置、全出血、没有标题栏行：否则 WCO 下它们被空拖动条下推、Main 滚动，加载完还会上跳一个条高；代价是加载那一刻页面上方没有拖动面）；全出血填满 Main 的页面必须是标题栏页，否则 WCO 下 Main 上方的空拖动条会把它下推一个条高、让 Main 滚动（大纲开关关闭时大纲页只有一条提示、没有 dock，所以它不当标题栏页，留在外壳的拖动条下，高度减去 `var(--nf-wco-strip-height, 0px)`，无 WCO 时等于原样；三种框法由 `outline-dock/outline-page-layout.ts:outlinePageFrame` 决定）。dock 填满标题栏页时（会话页的 `NarratorDock` 以聊天面板为主、大纲页的 `OutlinePageDock` 以页面主面板为主），`components/dockview/dock-wco.ts:bindDockWcoControls(api, 主面板 id)` 只在桌面宽度、非全屏、按钮在右时生效：主面板所在组右侧、跨过标题栏下沿的组打 `data-nf-wco-below-controls`，组顶部内边距是一条标题栏高的拖动带，自己的标签条在带下、按普通面板头高度（钩子跳过这类组里的行，标签条的空白处也不拖窗口），所以窗口按钮下没有标签、关闭按钮或溢出菜单；主面板组的标签条留在标题栏里，到窗口右沿时由 end 标记让开按钮；主面板组本身也会下移：它的标签条可见、碰到标题栏、却放不下自己的控件时（`primaryStripFits`：活动标签的完整宽度，组里不止一个标签时再留 `DOCK_OVERFLOW_RESERVE_PX`=40 给溢出按钮，加上标签条的动作区，按 `titlebarRowFits` 判断；窗口按钮宽度经 `readTitlebarControls` 读，与标题栏页同一个探针），例如侧面板拖到它左边、它被压到右沿 dockview 的 100px 下限并记进布局；按组的盒子量，下移不改变判断，加宽后回到标题栏。标签条隐藏的主组（会话页只有聊天的组）不在此列，它自己的头部仍在标题栏里。主面板左侧的组和不碰标题栏的组不动。标签条进出标题栏（`data-nf-titlebar-row` 变化）时它在下一帧 `group.layout` 那个组，让 dock 外面独立定位的内容层跟上新的标签条高度。标题栏高度取 `navigator.windowControlsOverlay.getTitlebarAreaRect()`，几何为零时沿用同一窗口上次的测量（没有时按 40）。标题栏行里的 dockview 标签、溢出按钮 no-drag，空白处（`.dv-void-container`）drag 且 `-webkit-user-drag: none`，所以按空白处拖窗口，标签仍能拖动面板。标记只在仍是候选的元素上重算，换掉候选元素时旧标记会留下，所以候选要固定在同一个元素上（例如页头里撑满宽度的那一行）。底边框画在行自己身上，标题栏行才是覆盖层高度加 1。行内写死高度的聊天头条（`CHAT_HEADER_HEIGHT`）带 `nf-chat-header` 类，`wco.css` 只对这类行用 `!important` 把高度改成标题栏高度——全局给标题栏行的高度加 `!important` 会压过 dock 里让开窗口按钮的标签条高度（`dockview/dock-wco.browser.test.ts` 会失败）。`ChatRoomView`/`ChatRoomList` 的 `titlebarCandidate` 默认关，会话面板里的聊天房间不会进标题栏。根再带 `data-nf-wco-titlebar-fit` 的页（`/messages`、bot 页）只在每个标题栏行的控件都放得下时才进标题栏：`titlebarRowFits` 按量到的几何判断——窗口按钮的范围（经 `body` 上一个隐藏探针解析 `--nf-wco-inset-right/-left`，与 CSS 让位用同一组变量）、行的盒子、子元素并排所需宽度（带 `data-nf-titlebar-shrink` 的子元素是标题，按其下限 `WCO_TITLEBAR_TITLE_MIN_WIDTH`=56 计，其余按绘制宽度）；边缘行（按钮在右时的 end 行、在左时的 start 行）会让开按钮，放得下就行，其他行的内容必须在按钮之前结束。有一行放不下，钩子就给根打 `data-nf-wco-titlebar-below`：所有行不标记、保持普通头条，根的上内边距是一条标题栏行高的带（`::before`，拖窗口、带底边线），等于回到加入标题栏之前被外壳空条压在下面的样子；判断时行的上沿从根的内边距下算起，决定不会随自己的带来回翻。标记一变（边缘行的内边距、带）会再算至多两轮。手机菜单按钮（`MobileNavButton`）要放在页面领头的标题栏行里：外壳的 `MobileNavFallback` 固定在 (8,8)，不在任何标题栏行内，`wco.css` 的按钮 no-drag 规则管不到它，下面又是标题栏行的拖动区，点它会拖窗口。普通滚动页里的吸顶元素要让开吸在 Main 上沿的标题栏条：`top` 加 `var(--nf-wco-strip-height, 0px)`（`/settings` 侧栏从 0 改为条高，高度也减去条高；项目设置页的分组导航是 16px 加条高）；`tests/frontend/settings-sidebar-offset.test.tsx` 与 `project-components.test.tsx` 把这个变量按无 WCO（取回退值）和给定条高分别解析成像素再断言，不能直接 `parseFloat`。`wco-pages.browser.test.ts`（真实的 `/messages`、`/settings` 路由与 bot 页，挂在用外壳 CSS 的 AppShell 里）核对这些页在 WCO 下不滚动、头条贴顶且高度为覆盖层加 1、控件 no-drag 且在窗口按钮左边、`/settings` 侧栏停在条下；窄栏（宽侧栏旁的 bot 房间、bot 页）退到带下、没有控件在按钮范围里且都点得到；窄窗口里菜单按钮在领头的标题栏行里、no-drag、能打开抽屉；手机宽度下断线横幅出现时各页菜单按钮仍在横幅左边、点得到；大纲页（真实路由，测试服务器只答空间与运行时设置，页面本身 404）在两种尺寸下有无 WCO 都不滚动，WCO 下主面板标签条贴顶、高度为覆盖层加 1、标签 no-drag 可点可拖、空白处 drag，左右分栏时右侧组下移到带下、窗口按钮范围里没有控件、标签点击可切换，加载态与关闭态不滚动，页面组被压到右沿 100px 时退到带下、标签与溢出按钮可点且不在按钮范围里，拖分隔条加宽后回到标题栏；WCO 开关来回后标签条回到原样、每个内容层的上沿与所在组的内容区对齐（`overlayGaps`；`dock-wco.browser.test.ts` 对会话 dock 也这样核对）。夹具的 `setWco` 同时模拟 `navigator.windowControlsOverlay`（dock 读它取标题栏高度）。
- 层级：全局浮层的 z-index 只能取 `lib/z-index.ts:Z` 的语义档位（`dropdown` 1000 … `modal` 5000、`toast` 6000、`imageViewer` 7000、`dragGhost` 8000、`criticalOverlay` 9000，后两档 `criticalModal` 9001 当前没有消费者）；组件内部用 `isolation: isolate` + 小数值，不使用这些档位。
- 本机偏好：`hooks/useLocalPref.ts` 是布尔/数字偏好的统一入口（键集合在文件头 `Key`/`NumberKey` 联合里，取值经 `appearanceStore`，见[通用组件与主题](components-theme.md)）；`hooks/usePersistedState.ts` 是只存 `"true"/"false"` 的 `useState`，读写 `localStorage` 失败时静默用默认值；`hooks/useWakeLock.ts` 在 `enabled` 时申请屏幕常亮，页面重新可见时再申请，不支持则空操作。
- 并发与上下文：`lib/shared-inflight.ts:createSharedInflight` 只合并仍在进行的读（`fresh: true` 不加入已有的读；所有读者都取消后才中止底层请求并移出表），不缓存已完成结果；真正微任务启动 reader 前再次检查 abort，StrictMode 已退出的读者不能启动 HTTP。`lib/shared-context.ts:createSharedContext` 按字符串键在全局 `Symbol.for("narrafork.shared-react-contexts")` 登记表里取 React Context，避免 Vite 热更新或 chunk 复制造成 Provider 与消费者拿到不同对象。
- 品牌（实例名与图标色）：服务端 `server/routes/branding.ts` 挂在 `/api/branding`，**公开**（登录页和标签标题需要），`GET /` 只返回 `name/iconColor/customized`，`/favicon.svg`、`/icon-192.png`、`/icon-512.png`、`/apple-touch-icon.png` 按图标色重绘并带 `ETag`，取不到时 404 让前端退回静态默认图。归一化与默认值在 `shared/branding.ts`（名称最长 `BRAND_NAME_MAX_LENGTH`=40、控制字符替换为空格；颜色只收 `#rgb`/`#rrggbb` 并展开为 6 位小写，默认 `#4c6ef5`）。前端 `lib/branding.ts:applyBranding` 更新 `document.title`、favicon 与 apple-touch-icon 链接，并把非默认值镜像到 `localStorage["narrafork_brand_name"|"narrafork_brand_icon_color"]` 给 `index.html` 的内联启动脚本在首帧使用；默认值是移除键而不是写入。远程访问构建（`REMOTE_BUILD`）一律用默认品牌。图标 URL 刻意是相对路径，以便跟随反向代理子路径。`lib/favicon.ts` 在标签页失焦时按最高严重度（error > waiting > unread > reflecting）把 favicon 换成带状态色圆点的版本，Logo 色跟品牌，圆点色固定。
- `lib/status-registry.ts` 是叙述者状态/子状态到颜色、图标形状的单一登记表（`getEffectiveNarratorDisplay`），git 面板、导航、叙述者列表都引用它；`lib/constants.ts` 定义模型选项、`mergeModels` 并转出 `shared/model-selection.ts` 的默认、摘要、父会话跟随引用。模型值语义见[模型目录与来源](../agent/model-catalog/index.md)。
- `lib/pixi-hmr.ts:installPixiCanvasPoolHmrGuard` 修补 PixiJS 画布池在热更新时丢桶的问题；在 `frontend/` 里除它自己的测试外没有找到调用者，`pixi.js` 也没有被 `frontend/` 的组件 import（未核实是否仍有用）。

## 从哪读起
- `frontend/lib/clipboard.ts`、`format.ts`、`intl-format.ts`：最常被引用。
- `frontend/lib/safe-area.ts`、`wco.ts`、`wco-titlebar.ts`、`z-index.ts`：外壳排版相关的全局约定。
- `frontend/lib/branding.ts`、`shared/branding.ts`、`server/routes/branding.ts`：品牌纵线；服务端图标与 manifest 见 [PWA 与远程前端](pwa-remote.md)。
- `frontend/lib/url.ts`（补全协议、取主域名标签）、`local-origin.ts`（浏览器是否与服务端同机，用于“在文件管理器中显示”等只能在服务端机器执行的动作；只认回环主机名，局域网地址不算）、`dom-text.ts`（从 DOM 选区/元素取截断文本预览）、`dnd-modifiers.ts`（dnd-kit 的轴限制）、`toast.ts`（通知可选中文本的 class 常量）。

## 改它时
- 复制文本：用 `copyTextToClipboard`/`useClipboard`，否则 `clipboard-usage.guard.test.ts` 失败；确需绕开（二进制、`ClipboardItem`）要把文件加入该测试的允许清单。
- 改品牌的键名或图标 URL：`index.html` 内联脚本里写了同样的字面量，`tests/frontend/branding-boot.test.ts` 读 `frontend/index.html` 断言两边的 localStorage 键与相对图标路径一致；服务端新增品牌资源要同步 `server/routes/branding.ts` 的 `ASSET_ROUTES` 与 `frontend/src-sw.ts` 的 `BRAND_ASSET_PATHS`。`/api/branding` 是公开接口，响应字段是显式构造的，别改成展开 `settings.branding`。
- 新增可本机存储的开关：在 `useLocalPref.ts` 的 `Key` 联合里加键，同时在 `shared/appearance-preferences.ts` 登记；日期数字新增格式化函数必须带 locale 参数。
- 加可排序列表：用 `dnd-modifiers.ts` 的 `restrictToVerticalAxis`/`restrictToHorizontalAxis`，`lib/dnd-modifiers.guard.test.ts` 扫 `frontend/` 里每个 `<DndContext`，排序策略与轴限制修饰器不配对就失败。
- 动 `safe-area.ts`、`wco*.ts`：有 `safe-area.test.ts`、`wco.test.ts`、`wco-titlebar*.test.ts`、`notifications-safe-area.test.tsx` 与两个 `wco-*.browser.test.ts`（真实浏览器）；加全局浮层先在 `Z` 里选档位。

## 相关
- [通用组件与主题](components-theme.md)
- [国际化](i18n.md)
- [PWA 与远程前端](pwa-remote.md)
