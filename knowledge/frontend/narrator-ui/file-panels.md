---
id: frontend.narrator-ui.file-panels
title: 文件面板
summary: 文件树、文件查看（预览/节点/归档）与基于 Monaco + Worker 的文件编辑器面板。
anchors:
  - frontend/components/narrator/file-editor/[a-lA-L]*
  - frontend/components/narrator/file-editor/[m-zM-Z]*
  - frontend/components/narrator/file-tree/
  - frontend/components/narrator/file-viewer/
  - shared/file-open.ts
  - server/lib/open-external.ts
  - frontend/components/settings/FileOpenSettingsCard.tsx
  - frontend/components/narrator/file-panel/
  - shared/editor-document.ts
  - frontend/hooks/useGenUI.ts
  - frontend/lib/reveal-directory.ts
keywords:
  - knowledgePageKind
  - FileEditorContent
  - MonacoEditor
  - FilePanelContent
  - LargeFileGate
  - 文件树
  - 草稿恢复
  - 保存冲突
  - 磁盘变更
  - EDITOR_FILE_MAX_BYTES
  - fileOpenConfig
  - file_open_config
  - 打开方式
  - VS Code
  - /api/fs/browse
  - /api/fs/preview
  - /api/fs/open-external
  - 归档浏览
  - 节点视图
  - tree-patch
  - editor-draft-store
  - 引用按钮
  - narrafork_selection_buttons
status: draft
verified_at: 05bc0a7bc
---
# 文件面板

会话旁边的文件相关面板：左侧文件树、点击文件后在 dock 里打开的文件面板（文本走编辑器，其他走查看器），以及工具调用“查看此文件”的预览弹窗。文件面板由 dock 打开（见[会话外框](session-chrome.md)），路由入口 `file-panel/FilePanelContent.tsx`。

## 关键规则

- 文件树由 Mantine 管理方向键和可 Tab 到达的树项。`FileTreeContent` 在捕获阶段处理 Enter 与空格，目录切换展开，文件打开。对文件按 Shift+F10 或菜单键时记录发起行；取消菜单后还焦，不覆盖重命名框的焦点。
- 面板路由（`FilePanelContent.tsx:FilePanelBody`），按分支：
  - 本地设备、有 narratorId、无行选择、且是 zip 族归档（`archive-viewable.ts`）：只读归档浏览器 `ArchiveViewerContent`。
  - 文本文件（`getFilePreviewType === "text"`）：`LargeFileGate` 包住 `FileEditorContent`，外层 `EditorRecoveryBoundary`。
  - 其余（二进制/图片等）：`FileViewerContent`。
  - 三者都是 `lazy()` 懒加载；面板从未可见过不渲染内容（`displayed` ref）。远程设备不回退到本地读取。
- `knowledge/` 下的页面默认以预览打开（`shared/gen-ui-files.ts:knowledgePageKind`：子目录里的 `App.tsx` 是画布，`.html`/`.htm` 是网页），所以知识正文里的普通相对链接点开就是页面，不是源码。带行号的链接仍打开源码；这类文件不读也不提供「设为默认」的模式偏好。`gen-ui/KnowledgePage.tsx` 负责渲染：网页显示编辑器里的当前文字，画布按磁盘上已保存的文件构建（见[与人交互的工具](../../agent/tools/interaction.md)）。
- `knowledge/` 下的 `.md` 在没有保存过其他默认方式时直接打开渲染，因为正文里的链接只有渲染后才能点；带行号的链接按原来的默认方式打开。
- 大文件闸门（`LargeFileGate.tsx:filePanelLoadPolicy`）：>`MAX_FILE_PANEL_BYTES`（1GiB，`shared/file-reference.ts`）`blocked`；>1MiB（`FILE_PANEL_AUTO_LOAD_BYTES`）`confirm`；否则 `auto`。分页读取单页 `FILE_PANEL_PAGE_BYTES`=256KiB。
- 查看器（`file-viewer/`）三种模式 `preview | node | raw`；markdown 才有 preview，json/toml/ini 才有 node，yaml 不做 node 视图（`structured-parse.ts`：任何不完全理解的结构整体解析失败，回落 raw；节点数与深度有上限）。`FileViewerContent` 经 `/api/fs/preview` 流式读取并按字符数封顶；`FilePreviewModal` 文本上限 `MAX_FILE_PREVIEW_TEXT_CHARS`=120000，图片/PDF blob 上限 25MiB。
- 文本与代码的左侧行号：Monaco 源码使用原生行号；只读文本和分页视图使用[内容渲染器](message-list.md)的行号。软换行不增加编号，分页查看的行号每页从 1 开始，不表示全文件位置。
- Markdown 渲染和并列视图的「源码行号」只标内容块起始行。`MarkdownLineGutter.tsx` 复用 `editor-scroll-sync.ts` 的 DOM 测量和布局监听，按视觉顺序去重（脚注移到末尾时仍可跳转，只有滚动插值要求源码顺序单调），在正文外定位按钮，悬停显示源码范围，点击切回源码并在 Monaco 就绪后聚焦该行。`narrafork_markdown_source_lines` 在 localStorage 中分别保存 desktop/mobile 开关，缺省均关闭。
- 阅读位置（`file-panel/file-reading-position.ts`）：按会话、设备和文件路径区分，滚动时只更新内存，隐藏、卸载或 `pagehide` 时写入当前标签页的 `sessionStorage`（最近 100 条，不含正文）。编辑器重新挂载时优先恢复该文件的模式；从预览打开查找也记住源码模式，并列模式不切换。源码在 Monaco 布局就绪后按首个完整可见行、列及有符号偏移恢复，负偏移保留顶部被裁切的行；折行开关按文件独立保存，无需滚动，在行链接临时打开的源码中切换折行不会覆盖原预览模式和位置，旧缓存兼容像素位置，Markdown、节点、分屏预览和只读文档按可滚动范围的比例恢复。懒加载时等容器可滚动再定位，明确指定的行号优先于缓存。浏览器原生 PDF 框架内的滚动不由面板控制。
- 文件树（`file-tree/`）按目录层级懒加载（`/api/fs/browse`），每个已加载目录一条缓存（`tree-store.ts`）；`.git` 目录被过滤（`omitGitDirectory`，其他点文件保留）；重新校验并发 3（`REVALIDATE_CONCURRENCY`）。
- 文件变更事件转为目录补丁（`tree-patch.ts:computeTreePatch`）：
  - 普通变更：只让**父目录**失效，且仅限已加载目录；未加载的不抓取。
  - 删除：已加载的被删目录及其后代整体丢弃（`drop`），其父目录失效；删除文件只让父目录失效。
  - `truncated`（监视器截断批次）：不应用任何子集，`revalidateAll`，但删除照常丢弃。
  - 失效不是驱逐：旧行保留并标 `stale`，新列表到达再替换。
- 默认打开方式与外部应用（`shared/file-open.ts`、`file-tree/use-file-open-actions.ts`）：按扩展名把文件分为 `text | markdown | image | pdf | document | archive | other` 七类，默认打开方式存 `user_preferences.file_open_config`（JSON 列 `fileOpenConfig`，经 `/user-preferences/ui` 读写，校验在 `validators/settings.ts:fileOpenConfigSchema`），未配置或外部不可用回退 `narrafork`（NarraFork 内部打开）。
  - 文件树单击与 Enter 在 `FileTreePanel` 经 `openDefault` 路由到配置的默认方式；命中外部方式但启动失败时弹通知并回退内部打开。`FileContextMenu` 的「打开方式」子菜单（`ContextMenu` 的 `children` 嵌套项）可临时用任一方式打开，行尾「设为默认」写回 `fileOpenConfig.defaults`。
  - 外部打开走后端 `POST /api/fs/open-external`（`server/lib/open-external.ts`）：只接受 `openerId`（`system` 或用户已保存的自定义 `id`），从服务端存储的 `fileOpenConfig` 读取命令模板并用 `Bun.which` 预检后按 argv 数组 `spawn(..., { detached: true, stdio: "ignore" })`（不经 shell）；要求请求来源 IP 是服务器本机地址（`isLocalMachineAddress(getClientIp(c))`，403 拒绝远程），且目标为存在且非 secret 的普通文件。前端仅在 `isLocalBrowserSession(treatAsLocalAccess)` 为真时展示外部方式选项。设置卡片在 `/settings/conversation`（`FileOpenSettingsCard.tsx`）。
- 文件树剪贴板只有一格、页面级（`file-clipboard.ts`）：复制/剪切只记意图，粘贴时才调服务端；右键菜单项按前置条件出现（引用到输入框需要 `FileReferenceScope`；“在文件管理器中显示”仅限服务器本机浏览器）。
- 编辑器（`file-editor/`）全部重活在 Worker 里：`editor-worker-client.ts`、`editor-save-client.ts`（保存编码 Worker 同时最多 2 个，`editorSaveDiagnostics().limit`）、`monaco.worker.ts`。`monaco-worker-policy.ts` 只支持 Monaco 0.56.0，把 Monaco 的同步主线程回退 `_createFallbackLocalWorker` 替换成直接抛错，并给握手 15s、请求 30s、挂起请求 256 的预算；版本不符直接拒绝运行。
- 选区引用按钮：`monaco-selection-quote.ts:MonacoSelectionQuote` 在有选区且所在面板能收引用（`onQuoteSelection`）时，于行号旁放一个引用按钮。偏好 `narrafork_selection_buttons`（与[划词悬浮条](composer.md)共用）关闭时，打开着的编辑器立即移除按钮，之后新建的编辑器也不预留 `glyphMargin`。选区仍经 `onSelectionChange` 上报，输入框里的 `#selection` 不受影响。
- 容量上限（`shared/editor-document.ts`）：文件 20MiB、文档 20Mi 字符、传输分块 64KiB、上传分块 256KiB、单次 IO 超时 30s。超限以 `EDITOR_TEXT_LIMIT` 等错误明确失败。
- 保存状态机（`save-state.ts`，纯函数）：
  - 冲突（磁盘内容已变）：保留用户缓冲区不替换，展示对方版本；冲突不阻止再次保存，保存针对新的 hash。
  - 写到工作区之外：服务端拒绝并返回解析后的物理路径，进入 `confirmation`（不是错误）；确认只能点显式按钮，Ctrl+S 不算；任何击键都会清除已有确认。
  - 正在保存时不能重复保存。
- 草稿：编辑器草稿与尝试数据存浏览器（`editor-draft-store.ts`、`editor-draft-checkpoint.ts` 全域单一调度队列、`editor-attempt-spool.ts` TTL 10 分钟），崩溃/刷新后经 `EditorDraftRecovery` 恢复。
- 外部磁盘变化探测（`editor-disk-state.ts`）：只比对身份/基线 hash，不读文本；每个工作副本一条、仅可见副本探测，全域同时最多 2 个探测；触发源含可见/聚焦/WS 重连/`workspace_paths_changed` 提示/15 秒可见兜底。

## 从哪读起
- `file-panel/FilePanelContent.tsx`：路由；`file-editor/FileEditorContent.tsx`（约 1700 行）：编辑器面板。
- `file-editor/editor-working-copy.ts`、`editor-document-registry.ts`：工作副本与引用租约。
- `file-tree/useFileTree.ts`、`tree-store.ts`、`tree-patch.ts`。

## 改它时
- 文件树、压缩包和结构化数据预览走 Mantine 10 的 `Tree store={...}`，自定义行通过 `RenderTreeNodePayload.store` 操作展开。编辑器主题将 Mantine OKLCH 色转成 Monaco 所需的十六进制值。
- 编辑器/Monaco 相关改动遵守 Worker 隔离：不得给 Worker 失败加主线程回退；`monaco-worker-policy.test.ts`、`editor-worker-client.test.ts`、`editor-worker-pool.test.ts` 覆盖故障路径。
- 升级 Monaco 版本必须同步 `MONACO_WORKER_POLICY_VERSION` 与私有 API 适配，否则编辑器拒绝启动。
- 改 `shared/editor-document.ts` 限额要同步服务端编辑会话路由（未核实具体路径）。
- 文件树事件语义改动要同步 `tree-patch.test.ts`、`tree-store.test.ts`。

## 相关
- [会话外框](session-chrome.md)：dock 与工作区
- [工具卡片](tool-cards.md)：工具编辑差异与文件目标
- [消息列表](message-list.md)：`content/` 文档查看器
