---
id: frontend.narrator-ui.message-list
title: 消息列表
summary: 虚拟列表、细节级别、滚动、消息与内容渲染、Markdown、流式输出。
anchors:
  - shared/agent-reference.ts
  - frontend/components/narrator/composer/image-caption.ts
  - frontend/components/narrator/composer/composer-quotes.ts
  - frontend/components/narrator/vlist/measure/
  - frontend/components/narrator/vlist/committed-tool-frame.ts
  - frontend/components/narrator/vlist/render/R*.tsx
  - frontend/components/narrator/vlist/render/[!R]*
  - frontend/components/narrator/vlist/vlist-{lod,morph,drill,fold,lifecycle,motion,stream-anim,swipe,width,resize,pointer,text-drag}*
  - frontend/components/narrator/vlist/vlist-{exact,virtualization,height,visible,scroll-pin,unpredictable,jump,visual,window,row,trace,token,typography,highlight,selection,block,copy}*
  - frontend/components/narrator/vlist/{pretext,prepared,measure-cache,usePretext,segment,source-slice,parse-markdown,katex,message-math,guard-source,registry,render-registry,ExactRow,PretextExact,VListHarness}*
  - frontend/components/narrator/vlist/{vlist-live,vlist-message,vlist-data,vlist-reload,vlist-pipeline,vlist-persisted,vlist-head,vlist-tail,vlist-tool,streaming,exact-streaming,useVList,useReasoning,reasoning-translation,compact-progress,communication-navigation}*
  - frontend/components/narrator/vlist/mermaid-height*
  - frontend/components/narrator/vlist/{VList,Question,Reminder,auxiliary,markdown-images,outline,permission-textarea,remote-outline,spec-carryover,task-notice,team-status-notice}*
  - frontend/components/narrator/vlist/{team-conversation.,team-conversation-}*
  - frontend/components/narrator/team-conversation-mode.ts
  - frontend/components/narrator/vlist/vlist-{ask,compact,content,edit,error,injection,interaction,outline,permission,reflection,spec,subagent,user}*
  - frontend/components/narrator/vlist/round-*
  - frontend/components/narrator/vlist/round-rail/
  - frontend/components/narrator/lod/
  - frontend/components/narrator/scroll/
  - frontend/components/narrator/message/
  - frontend/components/narrator/markdown/
  - frontend/components/narrator/content/
  - frontend/components/narrator/streaming/
  - frontend/components/narrator/history/
  - frontend/components/narrator/selection/
  - frontend/components/narrator/trace/
  - frontend/components/narrator/NarratorMessageListSkeleton.tsx
  - frontend/components/narrator/HistoryRecoveryPanel.tsx
  - frontend/components/narrator/narrator-warning.ts
  - frontend/components/narrator/progress-label.ts
  - frontend/components/narrator/reflection-progress-store.ts
  - frontend/components/narrator/preload-panel-tail.ts
  - frontend/components/narrator/TurnElapsedTime.tsx
  - frontend/hooks/useNarratorLod.ts
  - frontend/hooks/scroll-parent.ts
  - frontend/hooks/useLodAnchor.ts
  - frontend/hooks/useLodIndicatorTrigger.ts
  - frontend/hooks/useShikiTokens.ts
  - frontend/lib/context-menu-input.ts
  - frontend/lib/file-link-target.ts
  - frontend/lib/markdown-anchor-scroll.ts
  - frontend/lib/narrator-content-column.ts
  - frontend/lib/pretext-document-cache-invalidation.ts
  - frontend/lib/pretext-document-cache-invalidation.test.ts
  - frontend/lib/shiki-lang.ts
  - frontend/lib/shiki-language-aliases.ts
  - frontend/lib/shiki-language-loader.ts
  - frontend/lib/shiki-loader.ts
  - frontend/lib/shiki-token-cache.ts
  - frontend/lib/shiki-token-worker-client.ts
  - frontend/lib/shiki-token-worker-protocol.ts
  - frontend/lib/shiki-token.worker.ts
  - frontend/lib/stream-anim-duration.ts
  - frontend/lib/struct-view-tokens.ts
  - frontend/routes/dev-vlist-harness.tsx
  - shared/markdown-emphasis-compat.ts
  - shared/markdown-file-path.ts
  - shared/reasoning-content.ts
  - shared/reasoning-translation.ts
keywords:
  - PretextExactMessageList
  - 虚拟列表
  - LOD
  - 细节级别
  - narrafork_lod
  - narrafork_lod_alt_gesture
  - preparedBlock
  - 零 DOM 测量
  - 展开折叠
  - 活动轨迹
  - 流式输出
  - EXACT_RELOAD_COALESCE_MS
  - 历史加载
  - MarkdownContent
  - TeamConversationModeContext
  - team-chip
  - team-event
  - Mermaid
status: draft
verified_at: cc81c1dbe6904e5a4bd307d590217df46550c367
---
# 消息列表

叙述者面板里的消息区。它是一个"精确虚拟列表"：整段文档在当前 LOD 和宽度下用纯算术预测量，每行绝对定位，高度不靠 DOM 读取。`vlist/` 里既有这套布局内核的前端侧（`measure/`、`render/`），也有把 WebSocket 事件、权限/提问/压缩等交互接进列表的桥接模块。

## 关键规则
- `measure-message-bubble.ts:userBodyLayout` 按占位符还原图片位置。同一上传编号可以对应多张缩略图，纯图片消息或图片全部置于正文前也不按编号去重。带 `composerDocumentSource` 且没有附件占位符时按上传列表补回前置图片；旧消息的无位置附件和 Markdown 聊天仍使用独立附件行。
- 历史消息编辑器 `EditableComposerDocument` 接收跨草稿图文快照时，先验证整批图片，再把文字和图片交错插入。若只接受了部分图片，则撤销该批资源绑定，不插入错位的图文。
- `inlineFlowBlock` 为图片预留 96×64 的缩略图和左右各 4px 间距，按行记录 top 和高度，只有含图行需要增高。`UserInlineFlow` 按测量结果居中绘制；`VListImage` 的 `composerThumbnail` 复用输入框样式，隐藏通用剪贴板文件名，整张缩略图（含名称）都可打开预览。
- 懒加载边界：`NarratorPanel.tsx` 用 `lazy(() => import("./vlist/PretextExactMessageList"))`；`vlist/vlist-isolation.guard.test.ts` 扫描 `frontend/`，vlist 之外任何文件静态 import vlist 即失败（动态 `import()`、`*.test.*`、`*.browser-fixture.*` 放行）。`PretextExactMessageList.tsx` 文件头自称“experimental/opt-in”，已与此不符（以懒加载与守卫测试为准）。
- 列表外的缓存失效只能经零依赖 `lib/pretext-document-cache-invalidation.ts` facade，不为清缓存静态 import vlist。未加载 lazy cache 时同步 no-op；cache 真正加载后安装唯一 owner，聊天撤权仍同步失效。HMR dispose 注销 owner/会话监听并清旧缓存；旧 cleanup 只能移除自己的 registration，不能卸掉新 owner（`pretext-document-cache-invalidation.test.ts`），OFF/未加载路径不因此拉取 vlist chunk。
- 尾部摘要（`vlist/vlist-tail-meta.ts:buildTailMeta`，供重试/继续按钮与状态栏）从末尾往前找最后一条真实消息，跳过流式占位、错误卡、隐藏 epoch 标记，以及宿主写的非回合行（团队升级/解散说明、重建工具声明通知，`continue-tail.ts:isNonTurnHostRow`，见[中断与恢复](../../narrator/recovery.md)）。
- 零 DOM 测量：`vlist/zero-dom-measure.guard.test.ts` 扫 `measure/*`、`registry.ts`、`vlist-pipeline.ts`、`vlist-tail-meta.ts`、`vlist-live-patch.ts` 等纯路径文件，禁止 `getBoundingClientRect`/`offsetHeight`/`ResizeObserver`/`getComputedStyle`；布局内核在 `shared/pretext-layout/`，由其 `shared-core.guard.test.ts` 枚举扫描。例外：读者主动切换 Mermaid 实际尺寸、行内编辑的受控反馈（不允许异步公式、工具和表单把高度回写到行）、滚动容器外壳、`VListHarness.tsx`（开发期校准）。
- 已提交行的高度只在用户操作后才变：`vlist-stable-height.guard.test.ts`（截断详情按完整上限预留高度、详情抓取要显式请求；反思通知不得渲染后再测量）。
- 窗口级选择（`pretext-window-choices.ts`）：首次一同展示的块可分组；追加、前插、重验不能重新选择旧块的最近段、结束轮、任务板固定、卡片边框、团队芯片或重试序号。按当前会话和 LOD 管理，不以首行存储归属划界（可能是 fork 祖先）。不保留历史正文链。读者显式切换 LOD 重选默认项；按时间新插入的团队事件是新增行，不靠改高旧行显示。
- `vlist-tool-occurrence.ts` 用消息、块、账本主键及执行尝试约束实时补丁；不能把未命中的块降级成按工具 ID 全匹配。`committed-tool-frame.ts` 按已提交的同一次终态调用复用详情视口，不复用旧正文。单卡和轨迹中的卡使用同一规则；窗口批量补拉（`mergeCatchUpWindow`）整包校验后一次发布，前缀不能抢先上屏。暖恢复的首屏自动补页先等规范重验；同游标失败暂停，仍可手动重试。
- Write 完成事件可能先于输入封口。实时流与快照都接收服务端文档描述符，按调用、文档和 epoch 匹配后只补齐缺失的封口，不倒退终态或覆盖权限编辑过的正文。旧尝试在导入文档前即被拒绝。
- 异步推理翻译沿用原文分步和外框，普通正文在框内滚动，分步译文从末步查看整段。子代理活动、导航、嵌套代理与结果只更新内部滚动内容。全局测量缓存以修订摘要筛候选，命中时还要逐项比较不可变原文，连折叠态字符串也要算进保留预算。验证应比较行高与邻行起点，不能只比较滚动锚点。
- 流式推理默认预览仍按 8192 字符、12 行限制。`measure-text-preview.ts` 仅在词法确认无样式的末段、按真实宽度换行已超限时跳过无用的富文本准备；有歧义、公式、特殊字距或读者展开时走正常路径。`RenderMarkdown` 复用测量时的纯文本句柄，保留完整源文。性能用 `VLIST_HISTORY_BENCH=1` 单独跑 `vlist-history-cost.benchmark.test.ts`，不以毫秒作为 CI 门槛。
- 页面预算不参与单行测量。截断卡片的初始外框在详情交付后仍保留；卡片展开、LOD 默认展开和主动请求详情是不同通道。`historyFallback` 不是正文：各档位保留可定位定高行，私有会话点击后在 `VListHistoryDetail` 独立查看分页文本和工具，外部数据源不访问私有 API。无法取得一致历史时 `HistoryRecoveryPanel` 只提示重试，不扫描或删除。
- `pretext-document-loader.ts` 按实际游标续读短页，重验服从总页数、字节、时间及版本约束。`pretext-document-cache.ts` 除 4 个会话、每个 400 条外，还限制每会话估算 8 MiB、全局 16 MiB。
- 每个 LOD 下每个工具调用都必须可寻址（有自己的卡片，或是轨迹里的具名行，不能只落进“工具调用 ×N”计数行）：`every-call-addressable.guard.test.ts`。
- LOD 取值 1–5，默认 4（`lod/RenderLodCtx.ts`）：
  - L5：未被用户手动折叠的工具卡片都展开（`measure-tool-call.ts:resolveToolCallOpened`，`lod >= 5` 返回 `!userCollapsed`）。
  - L4：首次展示时最近两个 assistant run-segment（`trace/run-segments.ts:recentRunSegmentMessageIds`，count=2，在 `PretextExactMessageList.tsx` 调用）里的卡片按各自默认展开态，更早的折叠为头部。
  - L3：所有工具卡片折叠为头部（lodExempt / lodUserOverride 的卡片除外，恒展开）。
  - L2：推理与已完成工具合并成一条活动轨迹（`trace/render-units.ts`），文本完整。
  - L1：活动轨迹默认折叠（最近的 run 仍展开行）；`measure-reasoning.ts` 在 `lod <= 2` 时推理走计数行。RenderLodCtx 注释所说的“L1 长助手文本截断”未核实。
  - L1 轮次折叠（无开关，只在 L1）：`groupRenderUnits` 的 `foldFinishedRounds`（`pretext-document-layout.ts` 在 `lod === 1` 时传入）把每个**已结束**的轮次（后面已有新的轮首，所以最新一轮永不折叠）里轮首到最终回复之间的推理、工具和中间的纯文本并成一个活动单元（`roundFold`），轮首和最终回复（该轮最后一个可见内容段）留在原位。中间文本是 `kind: "text"` 的行（标题取首行、正文可展开，蓝色消息图标，行键 `text-<msgId>-b<块>`）；非纯文本内容（图片、文件等）和保留卡片的工具（子代理、AskUserQuestion、最新 tasks.json）照旧留在原位并切开折叠。表头标签「过程」，计数只列出现过的种类（`roundFoldReasoning/Tools/Text`），再加轮首到该轮最后一条消息的用时，失败数作为 `headerFailure` 红色画在计数后；不论是否在最近窗口都默认折叠，展开/收起走普通活动轨迹的 `isExpanded(key)`，左侧不画范围线。形变分组扫描（morph group）在 L1 另跑一次不带轮次折叠的分组，和其他层级保持一致。
- LOD 存取（`hooks/useNarratorLod.ts`）：每个叙述者各记一个 `narrafork_lod:<id>`；只有“设为默认”才写 `narrafork_lod_default`；打开时先用叙述者自己的，其次全局默认，再次 4。`narrafork_lod_schema`=4（v1→v2 把旧 1–6 迁到 1–5，v3→v4 把曾附加的 L6 收回 5）。
- 左侧轮次导航轨（`vlist/round-rail/`）：
  - 叙述者正文左右各留 24px，桌面和移动端共用 `NARRATOR_ROW_GUTTER_PX`，左侧轮轨的点击区域与边距等宽。自定义 `dataSource` 仍用每侧 16px。
  - 左侧轮次轨（`round-rail/RoundRail.tsx`）仅在真实叙述者（非自定义 `dataSource` 且非 `suspended`）且 `rounds.length >= 2` 时显示；首屏由 `pretext-document` 搭便车返回初始索引，WS 追加/编辑/删除统一失效刷新；点击跳转按 `align: "top"` 对齐视口顶部，桌面键盘激活（`detail === 0`）打开选择器并管理焦点。
  - 轨道按指针类型分流：鼠标划过即出摘要卡、点哪根跳哪根（`tapToOpen` 让窄屏下的点击改为弹列表）；触屏 / 触控笔按住上下拖动实时出摘要卡（卡片放在手指上方，`round-rail-geometry.ts:scrubCardTop`），松手跳转，往右拖离轨道超过 `SCRUB_CANCEL_DISTANCE_PX` 再松手取消，拖出窗口上下沿按距离持续翻页（`scrubEdgeDirection` / `scrubEdgeIntervalMs`）；轨道设 `touch-action: none`，拖动不滚正文，拖动中的 touch 事件不冒泡给消息列表（否则会解除贴底跟随），拖动松手后补发的 click 忽略。触屏轻点（`isScrubTap`：位移 ≤8px 且 ≤300ms）不在松手时跳，交给 click：窄屏照旧弹列表，收藏开关只在列表里。横条行高钉死为 `TICK_HEIGHT_PX`，收藏圆点只外溢，窗口按固定节距算的位置才与实际一致；摘要卡按窗口和各裁剪祖先（含消息滚动区）的可见交集定宽，折行后再量高；视口坐标按 CSS 缩放换算到轨道内，分屏变化或长文本到达时重新夹边。仅当卡片高于可用空间时允许卡片内部滚动；切到另一轮时从头显示，同轮异步补充内容或改宽不重置滚动位置。
  - 摘要卡（`RoundCard` 的 `preview` 形态）原话最多 4 行、回复缩略最多 5 行，宽度最多 360px、窄屏按可用宽度收窄；列表行仍是一行 / 两行。索引只带短文本，摘要卡的长文本在出卡时按轨道当前这一屏经 WebSocket 取（`round-rail/round-previews.ts:RoundPreviewLoader`、`useRoundPreviews.ts`，轨道的 `getPreview` / `onPreviewWindow`）：按 seq 缓存、在途去重；缓存项记下取时的短文本与回复时间，变了就作废重取；失败 / 超时（8s）/ 没连上时卡片用短文本，失败的轮冷却 15s 再试。
  - `round-rail.browser.test.ts` 在初次测量和缩放窗格后等待目标刻度进入可见范围且轨道平移动画结束，确认预览序号后才断言边界与点击目标。
- LOD 手势（`vlist/vlist-lod-gesture.ts`）：Alt+滚轮（deltaY>0 降一级，否则升一级；`narrafork_lod_alt_gesture` 关闭时返回 null，不拦截滚动）、双指捏合（比例 >1.2 升、<1/1.2 降）；两次步进至少间隔 140ms。指示器 `lod/lod-indicator.ts`：按住 Alt 常驻，手势触发则短暂显示后淡出，指针在其上时不淡出。
- 「从头阅读」：`VListContentViewHost` 的桌面悬浮栏和触屏按钮共用正文起点坐标。若滚动容器是列表视口，`PretextExactMessageList.readFromStart` 先取消贴底跟随，再用 `writeScrollTop` 同步更新视口和虚拟窗口，避免流式布局修正打断原生平滑滚动。内层独立滚动容器仍自行平滑滚动，不解除外层跟随。
- 结构性变更（新消息、编辑、删除、压缩完成）触发整窗重载，规则在 `vlist-reload-policy.ts`：
  - 读者在底部：重载；合并窗口 `EXACT_RELOAD_COALESCE_MS`=120ms，从第一个待处理修订起最迟 `EXACT_RELOAD_MAX_DELAY_MS`=1000ms 必须提交。
  - 读者已上滚：推迟（`deferred`），驱动“有新消息”提示，回到底部再评估。
  - 工具完成、反思裁决、权限决策等生命周期事件不重载，走 `vlist-live-patch.ts` 原地补丁；补丁层拒绝终态回退成非终态（`vlist-live-events.ts` 头注释，防重连重放把完成卡片翻回转圈）。
  - 反思卡片的 `failed`（未完成检查）和 `cancelled`（明确拒绝）由 `reflectionResolvedStatus` 分开；`useVListLabels.ts:reflectionTitleLabels` 须同时提供 `Failed` 和 `Cancelled` 标题给测量与渲染。
- canonical 窗口重验与纯几何重排分离（`pretext-layout-coordinator.ts`）：宽度/字体/头部等 rebuild 通过保留窗口读取来 retarget commit generation，不中止并重发相同 locate/page 链；完成时取最新 buildOptions、viewport 与 anchor。loadOlder/真实结构变更、强制 reload、会话/来源/授权变化仍取消旧数据读取；401/403 清无权缓存。`setSuspended` 取消 transport/older/refresh，但保留 loaded input 与滚动锚点。
- `VListDataSource` 可由宿主提供 `refreshWindow/finalizeRefreshWindow/refreshFailurePolicy:retain/onWindowChange`：聊天用自己的 ACK+固定 seq 恢复，临时错误保留旧历史并报错，不能静默退化成新 tail；narrator 默认 locate+canonical 分页路径仍保留原 32 MiB/100 页/10 秒预算。
- 宿主 finalizer 在最后一次异步 `prepareKatex` 与 current 检查后同步执行，再复查 current 并捕获最新锚点提交，finalizer 与 commit 之间无 await；用于聊天叠加读中到达的删除屏障，不能改成早于异步准备的旧投影（`pretext-layout-coordinator.ts:refreshCurrentWindow`）。
- 更早历史的自动加载（`history/older-history-auto-load.ts`）：需要最近 2500ms 内有朝向历史的用户手势。分支：
  - 无手势、手势已过期、或在底部：不加载，清空手势记录。
  - 关闭自动加载、无更早数据、正在展开、scrollTop 超过触发像素：不加载，但保留手势记录。
  - 其余：加载并清空记录。
  - 偏好查询未完成时视为不启用，查询结束但无数据则回落为启用。
- 流式：`streaming/streaming-delta-fold.ts` 按元素 id + 修订号 + 原始字符偏移折叠增量；`streaming-block-supersede.ts` 判断持久化块是否取代流式块；`vlist/streaming-handoff.ts` 与 `trace/render-units.ts` 保证流式行与落库行同 key（`tool-<toolUseId>`），交接时不换元素；`streaming-markdown-split.ts` 把增长文本切成“稳定前缀 + 活动尾部”，切点只落在空行处且不在围栏代码内，前缀含引用式链接/脚注定义则整条禁用切分。
- 流式 Mermaid：`parse-markdown.ts` 给 mermaid 块带 `closed`（`isFencedCodeClosed`，照 marked 的收尾围栏规则：最多三格缩进、只允许尾随空格），`RenderMarkdown.tsx` 把未收尾的块以 `provisional` 交给 `markdown/MermaidDiagram.tsx`。它同时只渲染一次、完成后取最新源码（流式时两次至少隔 `mermaidStreamingTimings.renderIntervalMs`）；成功过就一直显示上一张好图（源码已变时标 `data-nf-mermaid-stale`），从没成功过时显示暗色源码和「正在生成图表…」（`data-nf-mermaid-state="streaming"`）；解析失败只在围栏收尾后、或源码停在失败状态超过 `stalledSourceMs` 才显示。每次渲染和每次复用缓存 SVG 都换新的 DOM id（`nextRenderId`）：mermaid 在整个文档里按 id 找目标 `<svg>`，沿用屏上那张的 id 会画进它并返回空图。按源码的 LRU 渲染缓存让行重挂载（滚回窗口、流式行换成落库行）不再闪「渲染中」。所有状态都是 `MERMAID_COLLAPSED_HEIGHT`，高度只随用户切换实际尺寸改变（`vlist/mermaid-height.browser.test.ts`）。
- `RenderToolCall` 将 GenUI 的可见行 ID 交给 `GenUICard`。行只上报同一项的内容变化，展开视图由列表外的 `PreviewHost` 持有；滚出可视区、折叠或行回收不卸载预览。生成期间不提供侧开，临时卡只向同一挂载的首个正式行交接输入。`PreviewViewport` 仅缩放 iframe，宿主确认、取消和错误条不参与缩放。只有 GenUI `request` 向列表报告表单开闭，回执切为紧凑高度，历史重开恢复原高度；普通异步问卷的状态不参与排版。见[会话界面](index.md)。
- Mermaid 的尺寸选择（「实际大小」）记在组件外：`markdown/mermaid-view-state.ts` 的 `MermaidViewMemory`（LRU，按图的身份存模式、上次绘制的实际高度、上次显示的源码），由 `PretextExactMessageList` 持有、经 `MermaidViewMemoryContext` 提供，换叙述者时和高度覆盖一起清掉。`ExactRow` 用 `vlist-row-mermaid-view.ts:createMermaidViewRowScope` 提供行作用域：身份是 `resolveTextExpansionPreference` 的规范键（有 lifecycleId 时是 `text-lifecycle:<id>`，所以流式行交接成落库行后不丢）加体键（`RenderTextPreview` 的 `bodyKey`、钻入卡片是 `card:<行键>`，经 `MermaidViewBodyKeyContext`），再加图在该体里的序号（`RenderMarkdown` 按块顺序数，被截断的预览体不参与）。一行里有多个 Markdown 体时各包一层 `render/MermaidBodyPart.tsx`，在外层体键后面接上自己的部分名（`composeMermaidBodyKey`）：工具卡片每个分区是 `toolSectionMermaidPart` 的 `["tool", toolUseId, 分区键]`（同组多张卡也分开；待批准的 Send 批准后同一行变成通信气泡，气泡用同一个 `input.message` 部分名，所以卡片上选的尺寸在气泡展开后仍在），子代理卡片是 `subagent:description/prompt/result`。行滚出窗口再滚回：图从第一帧就是实际大小（`applySvgSize` 在 layout effect 里，行的高度上报前已是全高）；渲染缓存没了时「渲染中」占位用记下的高度，流式中最新源码还没渲染时先显示记下的那张旧图。回到适应大小即删记录。测试：`mermaid-height.browser.test.ts` 的滚出再滚回用例（单图、同行多图、流式→落库交接、缓存被清、流式中、换会话清空）、`mermaid-view-state.test.ts`、`vlist-row-mermaid-view.test.ts`、`render/RenderToolCall.mermaid-parts.test.tsx`。
- 团队状态行（`team_status` 注入）画成一行可折叠的类工具行，默认折叠：`shared/pretext-layout/team-status-notice.ts:teamStatusNoticeFromInjection` 在 `segment-adapter.ts` 的 `system_injection` 分支把它变成 `team_status` 系统文本（标题、摘要芯片、全文），和 `tasks_notice` 一样走 `taskNoticeSpec`（`expanded` 取行键的折叠状态）。摘要芯片来自 `teamStatus` 侧车体（各状态工作项数、待批、重叠、已结束、人数、基线，待批只在文档里最新的一行团队状态上用橙色强调（`findLatestTeamStatusKey`，`PretextExactMessageList` 算出后经 `ExactRow` 的 `teamStatusLatest` 传给渲染，不进测量数据，高度不变），折叠按钮的无障碍名称是「展开/收起团队状态」，文案 `narrator.json` 的 `sidecar.teamStatusNotice.*`）；旧行没有体，只显示标题，展开仍是全文。高度：折叠为 `CARD_PADDING*2 + taskNoticeLineHeight()`，展开再加标题间距与按 pre-wrap 排的全文（`measure-system-text.ts:measureTeamStatus`）；绘制在 `RenderSystemText.tsx:TeamStatusCard`（窄于 420 时隐藏时间）。测试：`team-status-notice.test.tsx`、`team-status-notice.browser.test.ts`（Chromium，`NF_TEST_CHROMIUM_PATH`，中英文、两种宽度、折叠/展开、放大字号下绘制高度等于测量高度）。
- 团队模式（协调者的对话：`team-conversation-mode.ts` 的 `TeamConversationModeContext` 只由协调者自己会话页上的 `TeamSessionProvider` 提供；其他会话页、工作区和窗口不提供，构建选项 `teamConversation` 缺省，变换根本不调用）：`buildPretextDocumentLayout` 在分组后对渲染单元跑 `vlist/team-conversation-transform.ts:applyTeamConversationMode`，产出 `element` 单元：
  - 芯片（L3 及以上；L1/L2 的活动轨迹已是一行一调用，重切会破坏交接稳定的键）：相邻 tool-run 里连续、同一动作（`@shared/team-tool-actions:teamToolActionKey`：`input.action`，被截断的输入从 `preview` 读，`brief` 分读/写）的已结束 `Team` 调用合成一个 `team-chip`（「建立工作项 ×7」）。“已结束”是紧凑行的终态集合（`@shared/tool-row-status` 的 `TERMINAL_TOOL_ROW_STATUSES`，标记取 `resolveToolRowStatusMark`：failed/timeout 红色、cancelled/denied/aborted 灰色，取消不画绿勾）；运行中、流式（`__streaming__`）、等权限（`resolveHasPendingPermission`）或状态未知的调用永不进芯片，保持卡片并把组切开。芯片键 `team-chip-<成员身份>`（成员身份是 `toolUseId`，同一 id 在文档里第 n 次重复时加 `#n`）；展开状态在每个成员的键上查，芯片取持有显式状态的（最后一个）成员的键、以它的值为准，都没有时取最后一个成员的键——所以加载更早一页、实时追加或 `trimHead` 砍掉头部都不会把已展开的芯片合上，在新键上折叠也确实合上。芯片在 `TOGGLEABLE_CARD_KINDS` 里，走外壳普通的 `expanded[key]` 折叠；展开时芯片后面紧跟它折叠的原 tool-run，即普通工具卡片。
  - 分隔线（各级别）：事件插在第一个开始时间严格晚于它的单元之前（同一时刻排在消息后），单元时间取首条源消息的 `createdAt`；中间没有时间的单元沿用前一个单元的时间，只有末尾的（流式行）算 +∞，开头的取第一个已知时间；`hasPrev`（由协调器每次构建填入）时早于首个已加载单元的事件留给那一页。
  - 两种行都是固定一行（`measure/measure-team-row.ts`：芯片 `traceMetrics().headerBandHeight`，分隔线 `countLineHeight`，随字号缩放），绘制在 `render/RenderTeamRow.tsx`。来源归属：芯片归其调用的消息，分隔线归前一个单元，seq 保持单调。清单身份（`documentRevision`）带上 `~team:<修订号>`，测量一律用 `team-conversation-transform.ts:measureRevisionOf` 去掉它的修订号（构建与 `vlist-resize-preview.ts` 都是），事件到来或缩放预览不重量整篇，芯片/分隔线的 `data.text` 自己进缓存键。只在协调者自己的顶层列表启用（`PretextExactMessageList` 核对上下文的 `narratorId` 且非子代理）。列表经 `onWindowChange` 报告最旧已加载消息与 `hasPrev`，事件读取按它分页（见[团队面板与审批](../../collaboration/teams/page.md)）。测试：`team-conversation-transform.test.ts`、`render/RenderTeamRow.test.tsx`、`team-conversation.browser.test.ts`（Chromium，`NF_TEST_CHROMIUM_PATH`）。
- 宿主的上下文更新行（`role: "sys"`，正文「Context updated: models, senders」加一个只带键名和 `snapshotRef` 的 `context_update` 块）：开启「压缩辅助内容」（默认）时，`shared/pretext-layout/auxiliary-content.ts:auxiliaryContentViews` 把它投影成一条 `context_update` 辅助内容行（标题「上下文已更新」，摘要是部分名，`outline.*` 按读者语言），L3 及以上是类工具卡片头、L4 最近/L5 展开为部分列表，L1/L2 并入活动轨迹成一行；会显示「当前任务」提醒的行（`task-notice.ts:hasContextUpdateTaskNotice`）保持提醒卡，关闭压缩时保持原来的系统文本行。右键「查看模型所见」：行本身只有键名，`ContentInspector` 收到 `contextUpdate`（`content/content-inspect.ts`）后在打开时经 `GET /api/narrators/:id/context-updates/:messageId` 读快照全文，加载中或失败时显示行里的提示文字，超过 `CONTEXT_UPDATE_DETAIL_MAX_CHARS` 截断并注明；元素行在 `PretextExactMessageList` 按消息体（`prefix-context.ts:contextUpdateNoticeText`）识别，轨迹行在 `useVListTraceBindings` 按身份的 `source` 识别。测试：`auxiliary-content.test.ts` 的 host context_update rows。
- 子代理行与事件的归属只看标记（`message/nested-rows.ts:isForeignSubagentRow`）：带 `parentToolUseId` 的行、带 `subagentToolUseId` 的增量、带父指针的工具事件与快照工具块，在**任何**页面上都属于该页叙述者派出的子代理，只更新对应卡片的活动摘要（`useVListLivePatches`），不进本页的消息、流式块（`streaming-delta-fold.ts`、`useVListStreamingMessage.ts`）、交接（`streaming-handoff.ts`）或追加（`vlist-message-append.ts`）。子代理自己的页面也一样：服务端发给子代理本页的副本会剥掉这些标记（`server/websocket/narrator-dual-broadcast.ts`），HTTP 分页把本会话的落点置空（`isTopLevelMessage`），所以子代理页上出现的带标记数据只可能来自它自己派出的嵌套子代理。不要再按 `isSubagent` 豁免——那会把二级子代理的思考和工具调用画进一级子代理的会话。
- 嵌套行是扁平的（`message/nested-rows.ts`：有 `parentMessageId` 即嵌套，只通过父工具调用读取）；WS 事件对已加载行的不可变更新在 `message/message-tree-utils.ts`，分页查询缓存的删除裁剪在 `message/messages-query-cache.ts`。
- Markdown：`markdown/MarkdownContent.tsx`（remark-math 等动态加载）、代码高亮缓存 `highlight-cache.ts`（上限 64 条 / 1MB，单段可缓存 ≤20000 字符，文件面板上限 200000）；本地文件链接由 `remark-local-file-links.ts` 只对显式 `file:`/`nf-file:`/盘符目标改写，不从正文或行内代码推断。
- 行菜单（消息行 `vlist/VListRowInteraction.tsx`、折叠轨迹行 `trace/TraceRowInteraction.tsx`、内容块 `content/ContentViewer.tsx`，三处同一套）有两个入口：右键，和触屏左滑（`hooks/useSwipeMenu.ts`）。右键不看屏宽，只看这次 `contextmenu` 是不是触屏长按（`lib/context-menu-input.ts:isTouchContextMenu`：先看事件的 `pointerType`，只有 `touch` 算；没有就看 Chromium 的 `sourceCapabilities.firesTouchEvents`；再没有就看页面上一次 `pointerdown` 是不是 1.5 秒内的触屏）。触屏长按交给浏览器（选字），不拦也不开菜单；鼠标、触控笔（不能左滑）和键盘菜单键在任何宽度都开菜单。以前按 `MOBILE_VIEWPORT_MEDIA_QUERY` 拦，窄窗口里的鼠标既不能右键也不能左滑，菜单完全打不开。Ctrl/Shift 点击多选和选中时的左移偏移仍按屏宽。测试：`lib/context-menu-input.test.ts`，`VListRowInteraction.admission.test.tsx` 的窄屏鼠标右键与触屏长按两条。

## 从哪读起
- `vlist/PretextExactMessageList.tsx`（近 6000 行外壳）：滚动坐标系、可见窗口、WS 接线。
- `vlist/CONTRACT.md`：高度模型协议（文档，需回到 `measure/` 核对）；样板实现 `vlist/measure/measure-markdown.ts`。
- `vlist/registry.ts`、`vlist/vlist-pipeline.ts`：元件类型到测量函数的注册与管线。
- `vlist/vlist-live-patch.ts`、`vlist-live-events.ts`：实时补丁；`vlist/render/`：每种元件的绘制。
- `scroll/AutoFollowScroll.tsx`：自动跟随与“回到底部”；`message/message-list-handle.ts`：列表命令句柄（跳转到消息）。

## 改它时
- 新增一种行元件：`measure/measure-xxx.ts` + `render/RenderXxx.tsx` + `registry.ts`/`render-registry.tsx` 注册；测量文件放进 `zero-dom-measure.guard.test.ts` 的纯路径清单后必须零 DOM API。
- 改 LOD 档位或数量：同步 `lod/RenderLodCtx.ts`、`hooks/useNarratorLod.ts` 的迁移与 `SCHEMA_VERSION`，否则已存的档位会被误读。
- 从 vlist 之外引用 vlist 内容必须动态 import，否则 `vlist-isolation.guard.test.ts` 失败。
- 移动 `vlist/*.ts` 前全仓搜旧路径：多个守卫测试用 `readFileSync` 读源文件（`guard-source.ts`）。
- 切换会话时一并清空已结束表单的高度状态。`vlist-resize-metadata.test.tsx` 与 `vlist-scroll-pin.test.ts` 会提取并执行切换逻辑，新增依赖要同步给两个夹具。
- 改折叠逻辑要过 `every-call-addressable.guard.test.ts`。

## 相关
- [输入框与交互](composer.md)
- [工具卡片](tool-cards.md)
- [会话界面总览](index.md)
