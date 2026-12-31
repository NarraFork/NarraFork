---
id: frontend.components-theme
title: 通用组件与主题
summary: 全局 Provider、Mantine 主题、设计令牌与样式加载顺序、OLED/调色板/壁纸/插件主题、外观偏好同步、令牌检查。
anchors:
  - frontend/components/CoreProviders.tsx
  - frontend/components/common/
  - frontend/styles/
  - frontend/lib/mantine-theme.ts
  - frontend/lib/palette-apply.ts
  - frontend/hooks/useAuthenticatedAppearance.ts
  - frontend/hooks/useHistoryAppearance.ts
  - scripts/check-style-tokens.ts
  - frontend/components/ThemeSwitcher.tsx
  - frontend/components/settings/AppearanceSection.tsx
  - frontend/components/settings/AppearanceSyncControl.tsx
  - frontend/components/settings/BackgroundCard.tsx
  - frontend/components/settings/ThemeColorCard.tsx
  - frontend/hooks/useAppearanceSync.ts
  - frontend/hooks/usePaletteChoice.ts
  - frontend/hooks/usePluginThemes.ts
  - frontend/hooks/useSharedComputedColorScheme.ts
  - frontend/lib/appearance-preference-store.ts
  - frontend/lib/palette-presets.ts
  - frontend/lib/plugin-theme-pref-store.ts
  - frontend/lib/theme-color-sync.ts
  - frontend/routes/settings/appearance.tsx
  - frontend/routes/settings/conversation.tsx
  - server/lib/plugins/theme-compiler.ts
  - shared/appearance-preferences.ts
  - frontend/lib/app-background.ts
  - frontend/lib/wallpaper-layer.ts
  - frontend/lib/wallpaper-store.ts
  - frontend/hooks/useAppBackground.ts
keywords:
  - MantineProvider
  - mantineTheme
  - 设计令牌
  - tokens.css
  - oled.css
  - narrafork_oled
  - data-oled
  - data-plugin-theme
  - 外观
  - 调色板
  - 强调色
  - 壁纸
  - narrafork_background
  - useLocalPref
  - appearancePreferences
  - check:tokens
  - ThemeSwitcher
  - colorScheme
status: draft
verified_at: f090656e0
---
# 通用组件与主题

UI 基于 Mantine 10，使用原生 CSS 变量、语义表面和自动对比度。默认深色画布/面板取 0.9.20 的 `#242424` / `#2e2e2e`，分别放在 v10 的 `dark-8` / `dark-7`，输入框也用面板色。壁纸从不透明的 `surface-page`、`surface-panel` 派生半透明的 `body`、`default`，避免变量自引用。

## 关键规则

- 收藏目录在拖动时用透明度隐藏原行，不用 `visibility: hidden`，以保留键盘手柄焦点。拖动中的 Esc 先取消排序，不关闭外层弹窗。
- `MarkdownContentListItem` 在普通列表和任务列表两条路径都保留可选的 `data-line`、`data-line-end` 源码锚点，供文件预览按块定位。
- `CoreProviders.tsx` 依次包裹 `MantineProvider`（`defaultColorScheme="auto"`，主题 `lib/mantine-theme.ts:mantineTheme`，主色 indigo，默认圆角 sm，并带自定义 `slate` 色板）、`DatesProvider`（周一为一周起点）、`QueryClientProvider`、`ConfirmDialogProvider`、`ImageViewerProvider`、`AppNotifications`。确认框的内容在 `ConfirmDialogProvider` 里渲染，不在调用处，所以查询 Provider 必须在它外面，路由 Provider 则在它里面（内容里不能用路由组件）。用户选的强调色经 `usePaletteChoice` 覆盖 indigo 色阶。
- 色阶（OKLCH 或十六进制）→ `--mantine-*` → 语义令牌 `--nf-*` → 组件。`lib/mantine-theme.ts` 用 0.9.20 的参考色校准彩色阶 0–5，保留 v10 的填充色与自动前景选择；中性色和 indigo 单独在 `lib/palette-presets.ts:basePalette` 与预览共用。`CoreProviders` 的 `mantineVariables` 只补 `light` 变体，半透明底叠在实际表面上，深色图标取第 3 阶，浅色按亮度调节。虚拟列表的 `CategoryChip` 与普通 `ThemeIcon` 通过同一组变量着色，不要给每行另写一套颜色。叠在 `-light` 底色上的正文和图标用同色的 `-light-color`，普通表面上的报错文字用 `--mantine-color-error`；第 7–9 阶是填充色，深色下直接当文字几乎看不见（`vlist/render/notice-contrast.browser.test.tsx` 检查提醒卡片）。
- CSS 导入顺序在 `main.tsx` 里有意义：Mantine 样式 → `tokens.css` → `oled.css` 等；`tokens.css` 必须在 `oled.css` 之前，否则会盖掉它对 `--mantine-color-body` 的覆盖。
- `useHistoryAppearance` 让主壳和独立窗在账户作用域、本地覆盖、排版与语言生效后才首次测量历史；不拦截数据预载。公共页或无令牌不等待，失败或冷启动等待 1.5 秒后按当前作用域的快照入场，迟到的初值不重排已经打开的列表。主动修改仍生效，退出读者后恢复完整偏好。
- OLED：`useAuthenticatedAppearance` 经 `useLocalPref("narrafork_oled")` 读取，在 `<html>` 上设 `data-oled="true"`，`styles/oled.css` 仅在暗色且该属性存在时把暗色阶改成纯黑。取值走 `lib/appearance-preference-store.ts:AppearancePreferenceStore`（`appearanceStore`），不是直接读 `localStorage`：
  - 登录后的值保存在带命名空间和用户 ID 的存储键下（`narrafork_appearance_sync_v1:<命名空间>:<userId>`，命名空间来自 `getAppBase`）。
  - 默认只存本机（`shared/appearance-preferences.ts` 里 `local(false, "narrafork_oled")`，`defaultSync: false`）；该项启用同步后，值随账号偏好的 `appearancePreferences` 读写，并能从服务端拉到别的设备。
  - 旧的裸键 `narrafork_oled` 仍被镜像写入，匿名（未识别用户）与旧数据迁移时读它。
- 调色板：`lib/palette-apply.ts` 通过样式表（不是行内样式）发布用户预设。默认不注入，插件主题启用时中性色和强调色都让位。OLED 只拦截暗色覆盖，不影响浅色。`customSurfaces` 保留所选颜色的亮度变化，在另一明暗模式下压缩范围，移动画布及邻近表面后再按暗色面板、浅色画布校正文字和控件边框。浅色 `--nf-paper-tone` 随画布亮度变化；设置预览使用当前模式。
- 字面颜色受 CI 检查：`bun run check:tokens`（`scripts/check-style-tokens.ts`）在 `frontend/` 里发现不在允许清单内的十六进制/颜色字面量就失败；允许项（终端配色、Monaco 主题、品牌色选择、PWA manifest 等）逐条写明理由。`var(--x, #fallback)` 形式放行；`fontSize` 数字目前只警告。
- 错误边界与载入占位：`common/RouteChunkErrorBoundary.tsx`（路由 chunk 加载失败）、`common/LazyOverlayBoundary.tsx`、`common/I18nNamespaceGate.tsx`。

- 壁纸：`lib/app-background.ts` 把图片放在 `<body>` 上并叠一层 scrim，外壳两个表面变量改成 `color-mix()` 让面板半透明。仅接受 `http:`/`https:` 的 URL（长度 ≤ `MAX_URL_LENGTH`=2048，含引号、反斜杠、换行即判畸形）；窗格不透明度下限 `MIN_OPACITY`=55，scrim 夹在 0–90，模糊夹在 0–24px。选择存本机 `localStorage["narrafork_background"]`；上传文件走 `wallpaper-store.ts` 存 IndexedDB（库 `narrafork-wallpaper`，只留一张，取不到存储时当作没有文件），`wallpaper-layer.ts` 负责 `#nf-wallpaper` 图层（`<img referrerPolicy="no-referrer">`，绕开防盗链）。`CoreProviders` 里调用 `useAppBackground()` 订阅，`main.tsx` 首帧前 `applyInitialBackground`。
- 插件主题：服务端 `server/lib/plugins/theme-compiler.ts:compileThemeContribution` 把白名单令牌编译成 `[data-plugin-theme="<pluginId>__<themeId>"]` 下的 CSS，单个主题超过 `MAX_COMPILED_THEME_CSS_LENGTH`（196608）整个丢弃而不是截断；前端 `usePluginThemes` 管可用列表与启用，所选键存在 `lib/plugin-theme-pref-store.ts`（独立小模块，让 `main.tsx` 首帧读取时不拖入整个 `lib/api`）。
- `useSharedComputedColorScheme` 让所有订阅者共用一个 `prefers-color-scheme` 的 `matchMedia`；`lib/theme-color-sync.ts` 让 `<meta name="theme-color">` 跟随外壳头部的实际背景色（WCO 窗口按钮、移动端状态栏用它着色）。
- 外观设置页 `routes/settings/appearance.tsx` + `AppearanceSection`（样子）与会话与输入页 `routes/settings/conversation.tsx` + `ConversationSection`（语言、发送、阅读、最近标签）：每个偏好行由 `AppearanceSyncControl.tsx:AppearancePreferenceRow` 包装，决定该项只存本机还是随账号同步；偏好清单、默认值与范围见 `shared/appearance-preferences.ts:APPEARANCE_PREFERENCES`（`local(...)` 项 `defaultSync:false`，`account(...)` 项 `defaultSync:true`，`customizable:false` 的项同步策略固定为各自的 `defaultSync`，`appearanceStore.setSynced` 对它直接返回，如全屏、屏幕常亮）。排版滑块的取值范围来自排版引擎，见[前端排版引擎](layout-engine.md)。
- `PathInput`（`DirectoryPicker` 的输入框）：建议下拉只在输入框有焦点时打开，失焦后才返回的浏览结果不会再弹出来；下面紧挨操作按钮的表单用 `dropdownPosition="top"`；没在编辑时长路径滚到末尾显示（失焦后也恢复），完整路径放在输入框的 `title`。Chromium 测试在 `path-input.browser.test.ts`。

## 从哪读起
- `frontend/components/common/`：`DirectoryPicker`/`PathInput`（目录选择）、`ConfirmDialogProvider`、`ImageViewer`、`TruncatedText`、`CopyButton`、`error-toast.tsx`。
- `frontend/styles/`：令牌、OLED、滚动条、安全区、窗口控件覆盖层（`wco.css`；规则见[前端通用工具](utils.md)）、流式卡片 shimmer 等。
- `frontend/lib/palette-presets.ts`、`frontend/hooks/usePaletteChoice.ts`。

## 改它时
- 首页会话卡片复用 `--mantine-color-default`，不再有独立暗色调色板。`check:tokens` 从默认预览读取首页正文和元信息，检查对面板的对比度。`lib/mantine-theme.browser.test.tsx` 验证真实 Provider 下的明暗色、工具图标、侧栏目录、首页、OLED 与壁纸层叠。
- 加一个外观偏好：在 `shared/appearance-preferences.ts:APPEARANCE_PREFERENCES` 登记（选 `local` 或 `account`；`account` 项的 `field` 要与用户偏好字段同名，`splitPatch` 按它把写入分流到账号），再在 `AppearanceSection` 或 `ConversationSection` 里用 `AppearancePreferenceRow` 包装；读取走 `useLocalPref`/`appearanceStore`，不要直接读 `localStorage`。`lib/appearance-preference-store.test.ts` 覆盖作用域、同步与多标签竞态。
- 去掉一个外观偏好的开关时，`APPEARANCE_PREFERENCES` 里的条目要留着并注明退役：账号同步值是整份校验的，少一个键会让其他同步偏好一起失效（`isAccountAppearanceValues`）；`AppearanceSyncControl.test.tsx` 列出不显示的键。
- 加颜色：写成 `--nf-*`/`--mantine-*` 令牌，不要在 `frontend/` 里写十六进制字面量，否则 `bun run check:tokens` 失败；确属例外要进 `scripts/check-style-tokens.ts` 的允许清单并写理由。
- 改 CSS 导入顺序（`main.tsx`）前先确认 `tokens.css` 仍在 `oled.css` 之前。`lib/mantine-theme.test.tsx` 断言 Modal 根与 Menu 下拉带 `nf-overlay-layer`。
- 改插件主题编译：它是安全边界，值要在 `theme-compiler.ts` 里重新校验；前端侧的 `data-plugin-theme` 选择器与服务端 `buildThemeKey` 必须一致。

## 相关
- [前端通用工具](utils.md)：格式化、剪贴板、安全区、品牌等无业务归属的小工具。
- [前端排版引擎](layout-engine.md)：排版（字号、字距、行高）如何同时驱动测量与绘制。
- [应用框架与路由](shell-routing.md)
- [会话界面](narrator-ui/index.md)
