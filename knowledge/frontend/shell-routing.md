---
id: frontend.shell-routing
title: 应用框架与路由
summary: 入口启动顺序、根路由与公开页/登录后外壳的分流、TanStack 文件路由、侧栏导航注册表。
anchors:
  - frontend/main.tsx
  - frontend/App.tsx
  - frontend/components/AppRootLayout.tsx
  - frontend/components/AuthenticatedAppLayout.tsx
  - frontend/components/skip-link.test.tsx
  - frontend/styles/skip-link.css
  - frontend/lib/app-shortcuts.ts
  - frontend/components/nav/nav-items.tsx
  - shared/nav-layout.ts
  - frontend/components/nav/HeaderPullToRefresh.tsx
  - frontend/components/nav/MobileNavButton.tsx
  - frontend/components/nav/NavBottomBar.tsx
  - frontend/components/nav/NavHoverPanel.tsx
  - frontend/components/nav/NavOverflowMenu.tsx
  - frontend/components/nav/NavTopSection.tsx
  - frontend/components/nav/nav-brand-row.browser-fixture.tsx
  - frontend/components/nav/NavUserMenu.tsx
  - frontend/components/nav/nav-bottom-bar-logic.ts
  - frontend/components/nav/nav-hover-expand.ts
  - frontend/components/nav/nav-render-context.ts
  - frontend/components/nav/use-nav-badges.ts
  - frontend/hooks/nav-layout.ts
  - frontend/hooks/useNavLayout.ts
  - frontend/hooks/useResizableNav.ts
  - frontend/hooks/useSetupAssistant.ts
  - frontend/hooks/useSetupWizardGuard.ts
  - frontend/lib/app-path-classify.ts
  - frontend/lib/app-shell-scroll.ts
  - frontend/lib/base-path.ts
  - frontend/lib/dom-mutation-guard.ts
  - frontend/lib/fullscreen-escape.ts
  - frontend/lib/history-entry.ts
  - frontend/lib/history-state.ts
  - frontend/lib/hmr-guard.ts
  - frontend/lib/ios-scroll-to-top.ts
  - frontend/lib/lazy-with-retry.ts
  - frontend/lib/legacy-browser-polyfills.ts
  - shared/pretext-layout/intl-segmenter-fallback.ts
  - frontend/lib/pinch-zoom-guard.ts
  - frontend/lib/settings-nav.ts
  - frontend/hooks/useScrollToHash.ts
  - frontend/lib/smooth-scroll.ts
  - frontend/lib/standalone-window.ts
  - frontend/routes/__root.tsx
  - frontend/routes/learn.tsx
  - frontend/routes/tutorial/$lessonId.tsx
  - frontend/routes/tutorial/index.tsx
  - frontend/routes/windows.tsx
  - server/routes/learning.ts
  - server/routes/tutorial.ts
  - shared/learning-content.ts
keywords:
  - AppShell
  - TanStack Router
  - routeTree.gen.ts
  - createAppRouter
  - getRouterBasepath
  - RootLayout
  - AuthenticatedLayout
  - CUSTOMIZABLE_NAV_IDS
  - nav_layout
  - 侧栏
  - 更多菜单
  - 下拉刷新
  - /windows
  - /learn
  - /api/learning
  - TUTORIAL_REMOVED
  - setupWizardCompleted
  - lazyWithRetry
  - legacy-browser-polyfills
  - getAppBase
  - apiUrl
  - 反向代理子路径
  - 设置导航
  - settings-nav
status: draft
verified_at: f090656e0
---
# 应用框架与路由

前端是 Vite 构建的单页应用：`main.tsx` 只做启动副作用，React 树在 `App.tsx`，路由由 TanStack Router 按 `frontend/routes/` 文件生成，登录后的界面包在 Mantine `AppShell`（侧栏 + 主区）里。

## 关键规则

- 登录后的第一个链接把焦点移到 `#nf-app-main`，不改变 URL。链接只在获得焦点时可见。
- `listenForAppShortcut` 对普通控件在冒泡时处理快捷键，让编辑器优先。xterm 会在目标元素收到按键时写入 PTY，因此只有它的输入框走捕获阶段。处理方执行动作时才调用 `preventDefault()`，没有可用处理方时按键仍归终端。
- 启动顺序（`frontend/main.tsx:bootstrap`）：先装旧浏览器 polyfill（必须是第一个 import），再在首帧前写入插件主题、调色板、壁纸属性（公开分享页跳过），安装编辑器宿主桥与捏合缩放守卫，创建 browser history，`await initI18n` 只等 `common`/`errors`，最后 `createRoot` 渲染 `<App history>`。
- React 组件不放进 `main.tsx`：入口有模块级副作用，不能当 Fast Refresh 边界。`App.tsx` 的导出必须全是组件，由 `frontend/lib/app-hmr-boundary.test.ts`（`app-hmr-boundary.test.ts`）守着。
- 路由器在 `App.tsx:createAppRouter` 创建：`basepath` 取自 `getRouterBasepath()`（支持反向代理子路径）、每条路由默认带 `RouteChunkErrorBoundary`（叶子路由出错不卸载侧栏）、`defaultPreload: "intent"`、挂起 400ms 后显示 `RoutePendingIndicator`。
- 路由文件由 `TanStackRouterVite`（`autoCodeSplitting: true`，`frontend/vite.config.ts`）生成 `routeTree.gen.ts`；该文件不入库，CI 先 `bun run build` 再类型检查。
- 根路由 `frontend/routes/__root.tsx` 在 `beforeLoad` 里预取当前路径所需的 i18n 命名空间（失败不阻塞），布局为 `AppRootLayout.tsx:RootLayout`。
- 登录后主壳与独立窗均在 `I18nNamespaceGate` 内向路由内容提供 `HistoryAppearanceContext`。只限制历史首帧测量，不把账户请求加进公开分享页的启动路径。
- 「任务中心」直达统一通知抽屉的待处理区；「产物」打开 `/artifacts`。`/shared/artifacts/$shareId` 是独立的公开产物页，只使用分享令牌，不初始化私有会话导航和工作区权限。详见[分享](../collaboration/sharing.md)。
- `RootLayout` 分流：独立窗口路径（`/windows/*`）直接 `<Outlet/>`；`/login`、`/oauth/authorize`、公开叙述者与产物分享页、以及未登录访问 `/licenses`、`/changelog` 走无外壳的 `I18nNamespaceGate`；其余路径懒加载 `AuthenticatedLayout`（`AuthenticatedAppLayout.tsx`），外面套 `APP_SHELL_NAMESPACES` 的命名空间门。
- 侧栏导航项 id 来自 `shared/nav-layout.ts:CUSTOMIZABLE_NAV_IDS`（projects、messages、routines、scheduled-tasks、learn、knowledge、outline），前端 `nav-items.tsx` 用 `Record<CustomizableNavId, …>` 补展示细节，新增 id 漏补会编译失败；服务端校验器也从同一列表派生。用户布局存于 `user_preferences.nav_layout`，`__divider__` 之后的项收进“更多”菜单，未出现在已存布局中的 id 由 `useNavLayout` 自动补入。
- 侧栏只扣留本服务器关掉的功能：`hooks/nav-layout.ts:projectNavLayout(entries, hidden)` 过滤 `hidden` 里的 id，`outline.enabled` 关闭时的 `outline`，以及始终扣留的 `projects`（`useNavLayout`）；被扣留的项仍留在已存布局里，用户重排后由 `restoreWithheldNavEntries` 按原下标放回，功能打开时原位出现。「项目」不在可定制区：它是侧栏顶部固定的第三行（`NavTopSection.tsx:NavProjectsLink`，在「搜索」「新会话」之下，通往项目列表、项目页与团队），所以布局里的 `projects` 被扣留，已存位置保留不动。`projectNavLayout` 本身不扣留 `projects`（`nav-layout.test.ts`）。

- 侧栏品牌行（`NavTopSection.tsx`）的品牌名、版本号、当前工作区按钮（`WorkspaceSwitcher`）和通知铃是同一行里并排的弹性项，互不重叠：品牌名不收缩，窄侧栏里先收版本号、再截断工作区名（按钮最窄留图标 34px，`NAV_BRAND_ROW_SHRINK`）；只有长到连按钮都放不下的实例名（最多 40 字）才截断，品牌组最宽是整行减 `NAV_BRAND_ROW_RESERVED_PX`，版本号右侧的 `auto` 外边距把按钮和铃推到行尾，空白仍是 WCO 标题栏的拖拽区。以前右侧两个按钮放在不收缩的组里，长工作区名会压到品牌名上；`nav-brand-row.browser.test.ts` 在 180–480px 侧栏下量这几个框。

- 部署前缀：`lib/base-path.ts:getAppBase` 由 `document.baseURI` 算出挂载根（只取目录部分，解析失败回退 `/`），`apiUrl`/`assetUrl` 据此拼地址，带 `api` 段的路径不会拼成 `/api/api`。`lib/app-path-classify.ts` 单独成模块，是因为 Service Worker 没有 `document`、要共用同一套“哪些相对路径是 API/WS 流量”的判断，两边必须一致（见 [PWA 与远程前端](pwa-remote.md)）。
- 懒加载与错误隔离：`lib/lazy-with-retry.ts:lazyWithRetry` 只对“动态 import 取模块失败”（`Failed to fetch` 等消息）重试，默认再试 1 次、间隔 250ms，模块求值抛的错不重试；`lib/dom-mutation-guard.ts` 在 import 时给 `Node.prototype.removeChild/insertBefore` 打补丁（父节点不符时 `removeChild` 原样返回、`insertBefore` 退成 `appendChild`），防浏览器翻译插件改乱 DOM 后 React 崩溃；`lib/legacy-browser-polyfills.ts` 给旧 Safari 补内建方法（包括 `Intl.Segmenter` 回退，见 `shared/pretext-layout/intl-segmenter-fallback.ts`，避免缺少构造器的旧移动端 WebView 在 pretext 测量会话历史时抛错导致列表无法渲染），`lib/legacy-builtins.guard.test.ts` 扫 `frontend/` 与 `shared/`，用了清单里没有 shim 的禁用内建方法（构建目标 `es2020`/`safari14` 只降语法不补运行时）就失败。
- 手势与历史：`lib/pinch-zoom-guard.ts` 拦截浏览器标签页里 Safari 仍会触发的多指缩放；`lib/history-state.ts`/`history-entry.ts` 管应用自己的 history 哨兵条目（`useMobileDrawerHistory` 用它让返回键先关抽屉），`AppHistoryState` 也声明应用写在历史项 state 上的标记（如 `botMonitorFromChat`、团队访问的 `teamArrival`，见[团队面板与审批](../collaboration/teams/page.md)）；`components/nav/HeaderPullToRefresh.tsx` 只在头部识别下拉刷新手势。
- 侧栏宽度：`hooks/useResizableNav.ts` 让拖拽帧直接改 DOM 属性，已落定的宽度才进 React；`components/nav-width-isolation.guard.test.ts` 读 `AuthenticatedAppLayout.tsx` 源码，要求 `useNavWidth()` 只能在外壳的薄包装里调用，上移会让每个拖拽帧重渲整个侧栏。
- 设置导航：`lib/settings-nav.ts` 是设置页桌面侧栏与手机选择页共用的唯一清单，分六组：`personal`（只影响自己）、`ai`、`network`、`access`、`system`、`status`（只看运行情况，不改设置）。`ADMIN_PATHS` 列出需要管理员的路径：除 `personal` 外的全部，只有 `environment`（人人能下载语法包）和 `about`（版本号）例外，这两页自己对非管理员藏起实例配置；`getSettingsNavGroups(isAdmin)` 滤掉看不到的页和空组（`settings-nav.test.ts` 覆盖）。
- 设置页的旧地址（`profile`、`security`、`integrations`、`connected-apps`、`server`、`workspace`、`grammars`）各留一个只做跳转的路由文件。`hooks/useScrollToHash.ts` 在设置布局里滚到地址锚点对应的卡片，等懒加载的内容出现，最多 3 秒。
- 学习与旧教程：`/learn`（`routes/learn.tsx`）读 `GET /api/learning`、`/api/learning/search`、`/api/learning/:id`（`server/routes/learning.ts`，内容来自 `shared/learning-content.ts`，`lang` 查询参数选语言）；`/tutorial` 与 `/tutorial/$lessonId` 前端只是重定向到 `/learn`，`/api/tutorial/*` 一律抛 `TUTORIAL_REMOVED`（410）。
- 初始设置向导：`hooks/useSetupWizardGuard.ts` 对管理员且 `setupWizardCompleted === false` 的情形拦住动作并触发打开向导，非管理员永远放行；`useSetupAssistant.ts` 把缺失系统依赖的安装委托给一个“Setup Assistant”叙述者，调用方必须显式传授权级别（`full`/`default`），仅管理员可用。

## 从哪读起
- `frontend/main.tsx`、`frontend/App.tsx`：启动与路由器。
- `frontend/routes/`：顶层页面 `index`（见[首页](dashboard.md)）、`projects/`、`narrators/`（含 `workspace/`）、`settings/`、`knowledge/`、`outline/`、`routines/`、`scheduled-tasks/`、`messages`、`search`、`windows/`、`shared.narrators.$shareId`、`login`、`licenses`、`changelog` 等。
- `frontend/components/AuthenticatedAppLayout.tsx`：AppShell、移动端侧栏、滚动恢复。
- `frontend/components/nav/`：`RecentTabs`（最近标签树，支持拖拽/文件夹）、`NavBottomBar`、`WorkspaceSwitcher`。

- 任务中心标题跳转沿用消息锚点；`state.taskJumpId` 标记每次定位，即使同一会话、同一消息也能重新触发。打开画布沿用现有 Dockview 宿主，未挂载时使用一次性路由参数，返回提问会话和普通消息目标分开记录。

## 改它时
- `NavTopSection` 的搜索、新会话、项目用 Mantine 10 的 `NavLink variant="rail"` 显示活动侧线，最近项则没有侧线；两者的活动标题由 `nf-nav-title` 加粗（`styles/nav-collapsed.css`），不改当前路由判定与折叠裁切。
- 加侧栏导航项：在 `shared/nav-layout.ts:CUSTOMIZABLE_NAV_IDS` 加 id，`nav-items.tsx` 的 `Record<CustomizableNavId, …>` 会在编译期要求补展示项；服务端校验器从同一列表派生，不用另改；`hooks/nav-layout.test.ts` 覆盖合并规则（漏项会静默丢失，所以逻辑拆成纯函数测）。
- 按服务器开关隐藏一个侧栏项：把它加进 `useNavLayout` 的 `hidden` 集合，不要从布局里删；保存走 `restoreWithheldNavEntries`，否则用户一重排就丢了它的位置。
- 加页面：新建 `frontend/routes/` 下文件，在 `lib/i18n.ts:getRouteNamespaces` 登记命名空间；`tests/frontend/app-shell-i18n-namespaces.test.ts` 断言登录后路径都含外壳命名空间。`routeTree.gen.ts` 不入库，不要手改。
- 加设置页：只改 `lib/settings-nav.ts`；`personal` 以外的同时进 `ADMIN_PATHS`。挪走或改名一个设置页时给旧地址留跳转，并搜一遍文案里写死的「设置 > …」。
- 往 `App.tsx` 加导出：只能是组件，`lib/app-hmr-boundary.test.ts` 守着；入口副作用放 `main.tsx`，且 polyfill 保持第一个 import。
- 用了新的运行时内建方法：先看 `legacy-builtins.guard.test.ts:GUARDED_BUILTINS`（每项要么已 shim 要么禁用），必要时补进 `legacy-browser-polyfills.ts`。
- 改侧栏宽度相关：读 `components/nav-width-isolation.guard.test.ts`。
- 往侧栏品牌行加东西：让它做这一行的直接弹性项，给它一个最小宽度和收缩系数（`NAV_BRAND_ROW_SHRINK`），不要再包进不收缩的组；跑 `nav-brand-row.browser.test.ts`。

## 相关
- [国际化](i18n.md)：命名空间门与路径到命名空间的映射。
- [数据获取与实时同步](data-flow.md)
- [会话界面](narrator-ui/index.md)
