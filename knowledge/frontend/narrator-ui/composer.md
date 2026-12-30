---
id: frontend.narrator-ui.composer
title: 输入框与交互
summary: 输入框、草稿与附件、发送与排队、斜杠控制命令、状态栏控件。
anchors:
  - frontend/components/narrator/composer/*.tsx
  - frontend/components/narrator/composer/*.ts
  - shared/composer-paste.ts
  - patches/prosemirror-view@*.patch
  - frontend/components/narrator/interaction/use-*
  - frontend/components/narrator/interaction/[!u]*
  - frontend/components/narrator/CreateNarratorModal.tsx
  - frontend/components/narrator/CreateNarratorModal.*.test.tsx
  - frontend/components/narrator/model/ModelPickerMenu.tsx
  - frontend/components/narrator/model/ModelPickerMenu.browser-fixture.tsx
  - frontend/components/narrator/model/ModelPickerMenu.browser.test.ts
  - frontend/hooks/useModelCatalog.ts#useAutoSourcePreview
  - frontend/components/narrator/CreateNarratorLazyModal.tsx
  - frontend/components/narrator/ProjectPromptModal.tsx
  - frontend/components/narrator/NarratorInteractionArea.tsx
  - frontend/hooks/useCommands.ts
  - frontend/hooks/useInputHistory.ts
  - frontend/hooks/useNarratorMentionCandidates.ts
  - frontend/hooks/narrator-mention-candidates.ts
  - frontend/lib/narrator-submission.ts
  - frontend/lib/narrator-submission.browser-fixture.ts
  - frontend/lib/api/narrator-communication.ts
  - frontend/hooks/useInputMenu.ts
  - frontend/hooks/usePromptOptimize.ts
  - frontend/hooks/usePromptOptimizeTask.ts
  - frontend/hooks/useResizableBottomSpacing.ts
  - frontend/lib/composer-append-queue.ts
  - frontend/lib/dashboard-composer-focus.ts
  - frontend/lib/image-actions.ts
  - frontend/lib/prompt-optimize-tasks.ts
  - shared/prompt-optimize.ts
  - server/lib/composer-document.ts
  - server/lib/speech-settings.ts
  - server/lib/validators/speech-requests.ts
  - server/lib/validators/speech.ts
  - server/routes/speech.ts
  - server/services/speech/
  - shared/composer-document.ts
  - shared/speech.ts
keywords:
  - NarratorComposer
  - InlineComposerEditor
  - 草稿
  - 排队消息
  - 队列模式
  - queueMode
  - 打断
  - /fork
  - /compact
  - /new
  - 引用选中文本
  - 文件引用
  - narrafork_draft
  - 权限模式
  - 快速模式
  - 新建叙述者
  - QueuedMessagesPanel
  - PendingAgentMessagesPanel
  - 划词
  - 顺便提问
  - narrafork_selection_buttons
status: draft
verified_at: 543f951a03f235d6829c4366b923e11e7a87346f
---
# 输入框与交互

面板底部的输入区：`NarratorInteractionArea` 把排队消息面板、他人 Agent 待处理消息面板、上传进度、状态栏（权限模式/模型/快速模式/反思开关等）和 `NarratorComposerRow` 拼在一起。输入框编辑器内核是基于 ProseMirror（`@tiptap/pm`）的 `InlineComposerEditor`，内容模型是 `@shared/composer-document` 的 `ComposerDocument`。

## 关键规则

- Ctrl+Shift+L 聚焦输入区，Ctrl+. 中断当前运行，Apple 键盘用 Cmd。焦点在会话内时由该会话处理；焦点在侧栏或标签上时，Dockview 中只有活动面板的会话能响应。预览和不可见会话不响应，模态框与输入法组合期间也不响应。
- 桌面权限和推理强度菜单用按钮打开。`useInputMenu` 在指针操作时保留编辑器焦点，键盘打开时把焦点交给菜单。
- `NarratorInteractionArea` 在发送队列和 Git 栏之间挂 `SessionQuestionInbox`；无 Git 时在状态栏上方。只读、隐藏和工作区预览不主动取详情。待办与输入框独立，新问题不抢焦点或改变发送条件。当前项显示题干与控件，多项可前后切换和弹出摘要列表；复杂审核在 Dockview 或移动全屏，画布导航直达原资源。列表清空不留高度。详见[通知与注意力](../../collaboration/notifications.md)。
- 快速模式：状态栏和[首页](../dashboard.md)按 `runtimeFastModeTiers` 判断是否提供闪电按钮，不能用上次渠道代替 Auto 的可选档位。单击固定快速/关闭，悬停或长按可恢复跟随、选择极速（Ultra Fast）。已有会话显示服务端解析出的 `effectiveFastModeTier`，子代理可跟随主代理，不读取查看者的默认值来猜状态。
- 草稿以服务端为准：`NarratorComposer.tsx` 在输入后防抖 800ms（`INPUT_DRAFT_SYNC_DEBOUNCE_MS`）调 `api.updateNarratorDraft`；若富文档与当前文本、引用范围匹配，但占位符使投影超过 `MAX_NARRATOR_DRAFT_CHARS`（200000，`shared/narrator-limits.ts`），草稿用 `legacyComposerDocumentText` 的文本和对应引用范围同步，保留完整富文档，发送时再按实际位置投影。仍超限则拒绝同步；账号/叙述者作用域不符或尚未从服务端读到修订号时也抛错。
- 本地镜像（`narrator-draft-storage.ts`）：key 为 `narrafork_draft_<len>:<userId>:<narratorId>`（用户 id 带长度前缀防碰撞），经 session-store 写入；只镜像不超过 `MAX_LOCAL_DRAFT_MIRROR_CHARS`=16000 的草稿，更长的仍同步到服务端但不落本地。本机未同步草稿若落后于服务端，会作为 `staleLocal` 提供给用户选择，不会自动覆盖。
- 远端草稿与冲突提示（`NarratorComposer.tsx:handleDraftChanged`）：`sourceId` 每次挂载新建，但都登记在本标签页的 `narrator-draft-storage.ts:createNarratorDraftSourceId` 注册表里（`isThisTabNarratorDraftSource`）；面板按 narratorId 重新挂载，所以切换叙述者后旧挂载晚到的保存仍算本标签页，有本地未同步输入时保留本地、不显示 `stale`，hydration 也用 `serverWrittenHere` 保留本地。自动保存把已知修订号作为 `baseRevision` 发给服务端（本地输入盖过了从未显示的他处正文时不带，含 hydration 期间键入；离开会话后才被接受的发送，清空只在服务端草稿是纯文本时才带），`draft_changed` 回带 `continues`；干净的输入框跟随「从本处所显示修订号起连续接续」的写入（`continuedThroughRef`）或本标签页的写入时不弹「其他标签页或设备更新了此草稿」，只有写入方没见过被替换版本（基线过旧、漏收中间修订、旧服务端无 `continues`）才提供恢复。自己保存的摘要回声（只带 `hasComposerDocument`）直接忽略，不再补读正文，避免读失败/重连补读预算把同步错误地暂停。发送后的清空保存失败只回到 `ready` 由自动保存重试，不再显示「无法读取服务端草稿」（`draftLoadFailed` 只表示读取失败）。
- 初始草稿 hydration 与 PanelWS 显式共用挂载级 `readScope`，首次 panel meta 只由 Composer 消费，不再由 initial reconciliation 重复转发成第二次正文读取；本地已确认草稿与 meta 同版直接复用，`hasDraft=false` tombstone 不读正文，否则最多一次。hydration/正文读取期间只保留最高 revision 的后续 meta，结束后最多 3 次补读、每轮 15 秒预算，超时/预算不足显示可重试错误，不无限追远端编辑；身份改变取消旧读，仍保留本地未同步输入/引用/富文本文档冲突语义。
- `InlineComposerEditor` 初始化不能只相信逻辑签名：imperative `setDocument/restore` 可能在 `useEditor` 尚返回 null 时已更新 latestRef/signature，但之后创建的真实 doc 仍是初始值。每个新 Editor 实例在接收输入前用一次 `useLayoutEffect` 对比真实 doc 与逻辑签名，必要时将 latestRef 补回真实 view；不重放可能滞后的 controlled prop、不等 onCreate，以免 legacy 恢复后的首次键入丢掉原文本。
- 输入法组字与段尾占位节点：段落以图片等 atom 或换行（`hardBreak`）结尾时，ProseMirror 在段尾放 `img.ProseMirror-separator` / `br.ProseMirror-trailingBreak`。组字的第一个字母让文本成为段尾，原版 prosemirror-view 会在这次重绘里删掉这两个节点，Windows 输入法（微软拼音等）随即把已输入的字母直接上屏（粘贴图片后打 `zhe` 变成 `z` + `he`）。`patches/prosemirror-view@1.42.3.patch` 改 `ViewTreeUpdater.addTextblockHacks`：本段有正在组字的文本时保留仍在 DOM 里的占位节点，组字结束后的重绘再移除；浏览器自己删掉的（换行后的 `<br>` 占位）不再放回。它也作用于大纲编辑器。
- 图片 atom 里必须有文字：粘贴的图片名为 `image.png` 等通用名时 `imageCaption` 不显示说明，atom 里若一个字都没有，Chrome 按纯文本偏移定位组字光标时分不清图片前后（两处偏移都是 0），组字的第一个字母就把光标算到组字范围外，Chrome 取消这次组字并重置输入法，Linux 的 Rime 等会把已出的候选直接上屏（打 `ce` 先上屏「采」再重新开始组字）。`ComposerAtomView` 因此在不显示说明时仍放一个视觉隐藏的 `.hiddenLabel` 文件名。新增其它没有文字的 atom 时同样要带上一段隐藏文字。
- `@` 建议只在编辑器真实可见且聚焦、mentionQuery 非 null、非命令/历史模式时启用远端候选查询；关闭、隐藏或换搜索立即脱离旧查询、取消旧读且不显示旧结果，不预读完整 named 列表。会话候选的远端读取走下述精确引用候选路径，不并行启动旧 named 建议查询；服务端轻量建议投影的独立契约见[会话外观与状态](../../narrator/lifecycle/session-surface.md)。
- 未发送附件：图片/文本文件/媒体以 Blob 存 IndexedDB `narrafork-draft-image-attachments`（v3，`draft-image-attachments.ts`）：单文件 ≤20MB，保留 3 天，总量 ≤100MB，记录数 ≤20（中断发送保留的记录 ≤8）；写入同时触发淘汰，读取不续期。
- 持久化附件比服务端草稿先恢复时，先等布局返回，再收编没有对应富文档的旧附件。归属未确认时不因输入清空已恢复的文件，避免把同图多次出现的布局覆盖成单个节点。`handleSendWithMode` 在创建发送快照前检查 `hasPendingAttachmentLayout`：归属未确认且仍有文件未进入文档时，提示正在恢复并阻止发送，包括服务端读取结束到旧附件收编完成之间的间隙。
- 可发送判定（`composer-send-gate.ts:hasSendableComposerContent`）：有非空白文本，或有任一附件（图片、文本文件、媒体、文件引用）即可；纯附件草稿是完整一轮。
- 引用选中文本不是独立字段：作为规范 blockquote 存在于输入文本里（`composer-quotes.ts`，预览取前 36 字符），草稿、队列编辑、失败恢复都当普通文本。
- 划词悬浮条：在会话面板里选中消息或工具文字，`use-quote-candidate.ts:useQuoteCandidate` 等选区停稳（鼠标 120ms，触屏 300ms）后给出候选，`QuoteSelectionButton` 显示「引用」，能定位到来源消息时再加「顺便提问」；Tab 等同「引用」。文字由 `quote-selection.ts:readPanelQuoteSelection` 取，和在[消息列表](message-list.md)里直接复制的结果一致，再去掉行尾空白、截到 8000 字符。偏好 `narrafork_selection_buttons`（外观设置，默认开）关闭时不挂任何监听，选区只是浏览器选区，Tab 不被拦截，已打开的提问框一起收起。关闭后「顺便提问」仍在消息菜单里（以整条消息为分叉点，不带选中文字）；会话文字没有别的引用入口。同一偏好也管[文件编辑器的引用按钮](file-panels.md)。
- 发送（`interaction/use-narrator-send.ts:handleSendWithMode`）按叙述者状态分支：
  - 空闲：直接发送。
  - 空闲但正在 compact：服务端决定排队；`turn` = 等待，其余模式 = 立即运行。
  - 忙碌且 `turn`：普通队列，等当前一轮结束。
  - 忙碌且 `tool`：优先队列，当前工具调用结束后插入。
  - 忙碌且 `interrupt`：优先队列并立即打断。
  - `QueueMode` 三值定义在 `composer/SendOptionsSplitButton.tsx`；Enter 键绑定的队列行为由 `enterQueueMode` 决定。
- `/modeltrace` 直接启动[模型鉴别](../../agent/modeltrace.md)，不向来源会话发消息。默认三次，`-s` / `--single` 只采样一次，`-f` 可与两种模式组合。
- 斜杠控制命令只在文档仅含文本/换行时识别：
  - `/fork`、`/compact`：不进模型输入、不排队，只清文本、保留附件并触发 fork/compact 动作；带文件引用则抛错。
  - `/new [首条消息]`：忙碌时走 `turn` 队列（不打断）；空闲时用当前叙述者的 model/systemPrompt/permissionMode/reasoningEffort/cwd 等创建新叙述者，带文件引用则抛错。
- 排队消息：`queue-message-mode.ts:queuedMessageMode` 取 `queueMode`，缺省时 `priority` 为真则 `tool` 否则 `turn`；拖拽排序只重排 `turn` 项（`moveQueuedTurn`）。
- 停止按钮长按 600ms 才触发打断，提前松开只提示（`use-interrupt-long-press.ts`）。
- Enter 归属（`interaction/enter-ownership.ts`）：可聚焦消息行、输入框、按钮、链接、菜单、对话框、终端等自己的 Enter 不被面板级快捷键（等待中的权限、Enter 回到输入框）抢走。空输入框和活动权限按钮条（`data-perm-button-bar`）仍可执行高亮决策。审批方向键和 Enter 与会话快捷键共用 `useNarratorShortcutOwner`，先看焦点所在面板，再看 Dockview 活动面板。待处理栏里用 Enter 提交回答后，提交期间（最长 5 秒）及输入框解锁或消失后的 1 秒内，焦点虽落回页面，Enter 仍归该回答（`keepEnterAfterSubmit`），不会批准等待中的权限。
- 会话引用是绑定稳定 `narratorId` 的 `narratorReference` 文档 atom。RecentTabs 拖入与 @ 选择共用插入事务，贯通草稿、历史、队列编辑、undo 与失败恢复；无需 handle。规范文本投影使用带精确 ID 的 agent 链接，即使同名或动态名单截断，模型输入也保留本次选择的身份。内部文档 MIME 可保留引用，普通文本/HTML 不会升级为引用或连接授权；插入草稿本身不建立联系，只有服务端接受（accepted）该次消息提交时才将引用端点建连；拒绝或仅编辑草稿、队列、历史不建连。
- @ 候选先筛当前账号查询作用域内已加载的 recentTabs，再以 250ms leading/trailing throttle 搜索服务器；最近会话优先、组内活动时间降序，按 ID 去重和保持键盘选中。账号/token/访问代际/查询/源会话变化立即使旧请求失效；本地归属不依赖逐对象 Symbol 或公开字段 proof，合法改名/副标题/运行态 patch 不会抹掉本地候选。远端只返回授权后的有界 top-N 与 hasMore，提示缩小搜索范围，不维护无消费者的游标翻页。
- RecentTabs 可读不代表可连接。本地候选保持可见但权限未知；未验证候选选择、直接拖入引用和手动连接通过同一候选 API 的精确 `targetId` 查询确认当前源/目标资格，不把目标缺席 top-N 当作拒绝。手动连接使用明确的 viewer 模式，默认 @ 保留执行约束，候选缓存不跨模式复用。已验证的远端 @ 候选不重复查询；异步确认期间不改稿，编辑、选区、焦点或作用域变化取消旧结果，成功后才在原书签位置插入。最终消息准入仍由服务端复核。
- 内部语义剪贴板只携带附件元数据，不携带文件。粘贴只复用目标草稿中元数据匹配且资源可解析的附件；缺失或冲突附件降为预算内文件名文本，不覆盖现有资源绑定，并独立保留其他语义引用。降级后没有可插入内容时不提交空替换，保留原选区与撤销历史。
- 同一草稿中复制的图片节点共享一个上传资源；`composerDocumentProjection` 遇到同一图片多次出现时，即使图片全部位于正文前或消息无正文，也按出现顺序写入图片占位符。`composerDocumentTextCandidates` 仍接受此前省略前置图片的投影，文件引用范围与所选投影严格对应。
- 图片节点可在编辑器内拖动。`InlineComposerEditor:imageClipboardSelection` 只读取与当前附件绑定一致的已加载预览，按原始像素输出自包含的 HTML（不复制私有地址）和纯文本；图文混选按文档顺序保留图片。无法完整取得图片或超出预算时，剪切不删除选区。
- `image-clipboard.ts:writeComposerImageClipboard` 在可信复制/剪切事件中尝试把第一张图的 PNG 与 HTML、纯文本一起写入系统剪贴板。异步写入不可用或被拒时保留同步写入的格式。
- 回贴时仅当前编辑器的标记、纯文本和资源绑定均匹配才优先复用原节点语义。跨草稿时 `readComposerImagePaste` 从有大小限制的自包含快照中只提取文本、换行和内嵌 PNG，不访问外部地址，不信任 HTML 中的引用或附件 ID。独立 PNG 仅代表首图，不能重复导入。图文整批走正常文件校验，文字分段随插入书签传递，全部图片通过后按原顺序一次插入、一次撤销。仅有文件、没有 `getData` 的粘贴事件仍走正常文件导入。
- 纯文本粘贴超过账号偏好 `composerPasteAttachmentChars` 时不再进正文，而是由编辑器（`InlineComposerEditor` 的 `handlePaste`）生成一个 `pasted-text-<YYYYMMDD-HHmmss-SSS>.txt`（`text/plain`）交给所有者的 `onPasteFiles`，沿用文本附件通道：落盘到 `<cwd>/.narrafork/attached/`，模型侧只拿到 `<attached_files>` 里的路径，要用 Read 才看到内容。阈值与文件名规则在 `shared/composer-paste.ts`（默认 5000，范围 0–200000，`0` 关闭；严格大于才转换，到达阈值仍按正文粘贴）；读偏好的是 `NarratorComposer` 与 `EditableComposerDocument`，编辑器本身只接 `pasteAttachmentChars` prop。所有者不能收文件（无 `onPasteFiles`），或 `canPasteAttachment()` 当下拒绝（附件恢复中、文本文件已达每条消息上限）时退回原来的纯文本插入（仍受文档上限约束）；剪贴板里有文件或内部语义 MIME 时走各自分支，不参与判定。
- 消息编辑/排队编辑（`EditableComposerDocument`）里本地新加的文本附件（含上面的长文本粘贴）只能在该编辑会话里还原，所以它的 `onOpenAttachment` 用 `session.bindings` 里的 `File` 打开 `ComposerTextAttachmentPreview` 显示有界正文；已保存过的文本附件（绑定是服务端引用而非 `File`）仍然不预览。
- 每个发送快照有 `clientSubmissionId`；结果未知时保存 ID、时间与摘要并先查 receipt，不保存正文/凭据到这份对账记录。相关 ID 和有界元数据 SHA256 不依赖安全上下文限定的 randomUUID/subtle，因此局域网 HTTP 也能首发和对账；不全局伪造 secure API，附件大文件摘要仍由服务端 Worker 处理。仅明确未接收且仍在七天窗口内才以同 ID 重试；过期必须显式作为新消息发送，已接受的提交不因重新点击而再发送。POST 由 NarraFork 自己答复了 5xx（错误体带 `code`），且随后 receipt 证明未接收时，结果是已知的拒绝：显示服务端的真实错误（`describeApiError`），记录标 `refused`，同内容仍以同 ID 先查 receipt 再重试，改了内容则换新 ID；网关 502/504（无 `code`）或连接中断仍按未知处理。未知提示会附上背后的失败原因（`submissionReceipt_cause`）。未确认的旧提交遇到内容已改（`changed`）时与过期一样给出“明确作为新消息发送”按钮（`startNewSubmission`），不再只能等七天。队列/历史编辑不自动新增或解除联系。
- `PendingAgentMessagesPanel`：显示其他 Agent 发给本会话、尚未被任何一轮读取的消息，用户选择恢复或丢弃（失败/被停止的会话不会被 Agent 消息自动重启）。`interaction/use-pending-agent-messages.ts` 保留服务端的 `running/blockedReason` 为权威；收 `agent_inbox_changed`、连接建立与控制面恢复时读快照，`status_change` 仅在运行/非运行边界、不同非运行终态或缺少基线时读，`working ↔ waiting` 不反复拉取。刷新先取消旧快照，合并同批通知并为读中发生的新变化补尾读；没有周期性收件箱 timer。
- 没有会话写权限的查看者（`NarratorPanel` 从 ui-summary 得到 `canWrite: false`）看不到可编辑的输入框：`NarratorInteractionArea` 的 `readOnly` 把输入行换成一条只读提示（`composerReadOnly`）。服务端 `POST /narrators/:id/messages` 本来就要求写权限；团队的只读成员在协调者会话页上看到的也是这一句。能写协调者会话、但对项目只读的人，ui-summary 给 `teamProjectReadOnly: true`，`NarratorPanel` 同样传 `readOnly`，并带 `readOnlyReason="teamProject"`，提示换成 `composerReadOnlyTeamProject`（服务端对这类人发消息回 403 `TEAM_COORDINATOR_PROJECT_WRITE_REQUIRED`，见[团队与成员](../../collaboration/teams/records.md)）。这类人仍可中断协调者：协调者运行中（`composerRowProps.isActive` 且运行时允许中断）时，提示旁放输入框同一个停止按钮（`NarratorComposerRow.tsx:ComposerInterruptButton`，长按经 `useInterruptLongPress`），没有会话写权限的普通只读者不显示；队列面板只读时照常显示，撤回自己排队的那条可用，其余队列操作由服务端拒绝；摘要失败时与 `canWrite` 一样视为未知，不置只读。
- `NarratorInteractionStatusBar` 桌面和手机共用 `renderModelPicker`。桌面触发器把模型名与来源分栏；窄版只显示一个字母（默认为 D，否则取用途或模型名首字母），完整名称与来源在悬停提示和菜单里，没有三点按钮，长按、右键或 Shift+F10 打开快捷操作。跟随引用优先取匹配选择的 `selection.target`，保留用途标签，不把显示名或预测来源当成选择值。主菜单和[紧凑快捷操作](session-chrome.md)互斥，打开任一个才启用完整目录读取。
  - 固定来源显示固定标记。自动模型只把选择匹配且 `state === "observed"` 的 `concreteValue` 标为上次使用。没有观测时，按会话请求[单模型冷预览](../../agent/model-catalog/sourcing.md)，尚无预览结果时可用当前行的自动来源缓存临时预估。未拿到预测显示「自动」，明确不可用时提示无可用来源，不把预测当作额度归属或使用历史。
  - 非远程构建的管理员可从强度菜单直达[参数面板](../../agent/model-catalog/catalog.md)的 `reasoningLevels`。固定来源编辑该绑定；自动模型编辑通用层，已知或预计绑定仅用于载入参数，不会将会话固定到该来源。
- 会话里的「设置为默认」（权限菜单的危险/计划/问题反思、推理强度、上下文菜单的主模型压缩、会话详情、Spec 面板的续跑与注入）只给管理员：`use-status-bar-props.tsx` 对其他人不传 `onSetAsDefault`，`InlineOverrideActions` 随之不显示。先写实例设置，成功后才清掉会话自己的值；失败时会话的值不变（`use-permission-mode-control.test.tsx`）。
- `use-model-selection.ts` 与新会话草稿共用 `modelReasoningDefaults` 和 `displayReasoningEffort`，按[实际来源的默认值](../../agent/model-catalog/catalog.md)和可用档位显示；会话显式值优先，跟随时先看继承值。恢复跟随只把会话 `reasoningEffort` 置空，不修改来源设置。固定强度但允许关闭时，`enabled` 只是显示状态，不是要提交的档位。
- 优化提示词：`usePromptOptimize` 经 `prompt-optimize-tasks.ts` 发 `POST /api/narrators/:id/optimize-prompt`。勾选「包含上下文」时一并发送菜单里显示的条数 `contextMessageCount`（初值是 `agent.promptOptimizeContextMaxMessages`，范围见 `shared/prompt-optimize.ts`）；请求没带条数时服务端用实例设置。

## 从哪读起
- `composer/NarratorComposer.tsx`（约 2000 行）：草稿同步、附件、发送入口；`composer/InlineComposerEditor.tsx`：编辑器。
- `interaction/use-narrator-send.ts`：发送/排队/控制命令；`use-queued-message-actions.ts`：队列增删改与重排。
- `interaction/use-status-bar-props.tsx`、`use-permission-mode-control.ts`、`use-fast-mode-control.tsx`、`use-model-selection.ts`：状态栏各控件。
- `NarratorInteractionArea.tsx`：区域装配；`CreateNarratorModal.tsx`：新建叙述者表单（预加载见 `CreateNarratorLazyModal.tsx`），顶部「会话 / 以团队开始」切换，团队一侧见[团队与成员](../../collaboration/teams/records.md)。

- `CreateNarratorModal` 与首页共用 [ModelPickerMenu](session-chrome.md)，每次打开按 `initialModel` 初始化 `selectedModel`，为空则展示并提交跟随默认值。选取模型只改表单草稿；不将预览的供应商写成固定值，也不更改实例默认值。`CreateNarratorModalBody` 用 `useRuntimeSettings(opened)` 读取默认计划开关，无需读取完整实例设置。普通和懒加载弹窗在模型详情打开期间都禁用外层 Escape，返回编辑器或关闭详情不会连带放弃新建草稿。
- 新建表单在一次打开期间按设备记住目录（含主动清空），远程设备可以用收藏目录，但不显示本机项目提示词编辑器。设备列表未返回、加载失败、设备缺失或离线时禁止远程创建。侧栏来源项目只读时不能使用项目设备；可写时选中项目设备才传 `deviceProjectId`，全局设备不传。见 `CreateNarratorModal.execution-device.test.tsx`。

## 改它时
- 改草稿格式要同步 `INPUT_DRAFT_STORAGE_VERSION` 与旧 key 清理（`cleanupLegacyNarratorInputStorage`）。
- 新增队列模式：`QueueMode`、`queuedMessageMode`、`use-narrator-send.ts` 的分支和服务端接口一起改。
- 改 IndexedDB 附件结构要升 `DB_VERSION`；v1→v2 曾因跨账号读取而丢弃旧库，v3 保留旧库按默认值读取。
- 升级 `prosemirror-view`（`package.json` 的 `overrides` 固定版本）时，`patches/prosemirror-view@<版本>.patch` 要按新版本重做或确认上游已修，并跑 `InlineComposerEditor.browser.test.ts` 的「IME composition after a trailing image or line break」。改图片 atom 的内容或说明规则时跑同文件的「IME composition right after an uncaptioned pasted image」。
- `NarratorComposer.browser-fixture.tsx` 用 `latestMentionSeed` 保留当前页最近一次 `mentionCandidates` 返回的 Promise，避免 CDP 等待结果时被回收。每页串行设置候选；入口不能改成 `async`，否则返回的是另一层 Promise。
- 相关测试：`interaction/use-narrator-send*.test.tsx`、`use-queued-message-actions.test.tsx`、`enter-ownership.test.ts`、`CreateNarratorModal.*.test.tsx`、`draft-attachments-lru.test.ts`。

## 相关
- [工具卡片](tool-cards.md)：权限审批与提问卡片
- [会话外框](session-chrome.md)：模型选择菜单与头部
- [消息列表](message-list.md)
