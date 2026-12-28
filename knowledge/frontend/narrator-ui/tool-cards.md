---
id: frontend.narrator-ui.tool-cards
title: 工具卡片
summary: 工具调用展示与详情、编辑差异、权限审批与提问卡片、错误请求转储。
anchors:
  - frontend/components/narrator/tool-call/
  - frontend/components/narrator/diff/
  - frontend/components/narrator/permission/
  - frontend/components/narrator/HumanAttentionInbox.test.tsx
  - frontend/components/narrator/question/
  - frontend/components/narrator/vlist/vlist-permission-bridge.tsx#QuestionReceipt
  - frontend/components/narrator/vlist/render/RenderToolCall.tsx#RenderToolCall
  - frontend/components/narrator/vlist/measure/measure-permission.ts#layoutTranscriptQuestion
  - frontend/components/narrator/ErrorRequestModal.tsx
  - frontend/components/narrator/SaveDumpModal.tsx
  - frontend/components/narrator/useErrorRequestDump.ts
  - frontend/components/narrator/error-localization.ts
  - frontend/components/narrator/pending-permissions-reconcile.ts
  - frontend/components/narrator/useNarratorAsyncQuestionSlots.ts
  - frontend/components/narrator/useToolEditNavigation.tsx
  - shared/prefer-open-tool.ts
  - shared/tool-display-duration.ts
  - shared/team-tool-actions.ts
  - shared/tool-edit-preview.ts
  - shared/tool-parallel-groups.ts
  - shared/tool-progress.ts
  - shared/tool-row-status.ts
  - shared/tool-shimmer.ts
keywords:
  - ToolCallInspector
  - ToolCategory
  - getCategory
  - InlinePermission
  - PermButtonBar
  - AskUserQuestion
  - ProjectedQuestion
  - 异步提问
  - 顺便提问
  - ask in passing
  - 权限规则
  - ExitPlanMode
  - 请求转储
  - 错误通知
  - RetryRuleModal
  - LeakedToolCallModal
  - DiffView
status: draft
verified_at: 9dce30a2ab3f46d6a9995daf64acc4bc206ff849
---
# 工具卡片

一次工具调用在界面上的呈现：折叠行/卡片的分类与摘要、详情查看器、编辑差异、权限审批表单、提问表单，以及出错时的请求转储入口。卡片本身在消息列表里由 `vlist/measure/measure-tool-call.ts`（零 DOM 高度）和 `vlist/render/RenderToolCall.tsx`（绘制）实现，见[消息列表](message-list.md)；本节点是它们依赖的展示逻辑与对话框。

## 关键规则
- `InlinePermission` 对 `RemoveWorktree` 及 `Team` 的 `cleanup` 原样保留服务端审批说明 `decisionReason` 的换行和空格，长路径可折行。团队清理的真实路径和影响从该说明展示，不能把 `itemId` 拼成删除目标。`HumanAttentionInbox.test.tsx` 验证两种审批。
- `RemoveWorktree` 的摘要和全局审批收件箱共用 `worktreeRemovalLabel`，仅 `preview:true` 显示预检。卡片详情用独立的等宽行显示目标路径，审批说明允许长路径换行，不用当前会话 cwd 代替删除目标。
- 消息里的持久 Canvas 表单只在成功的 `request` 返回宿主请求 ID 后挂载 `gen-ui/GenUiRequestCard`。消息、独窗和通知单卡都按账号、会话和工具行校验受保护详情；答案不能回退到普通聊天。内置沙箱只收绑定值和 submit，收起预览不等于跳过。网络结果不明时按原提交 ID 查回执，不自动重发。待办先消失时保留的回执监听器也区分本人成功与其他窗口已答，不把冲突当作完成。
- Canvas 的 `request` 在压缩模式和低细节级别也默认单独展开，保留手动收起。工具头使用操作摘要，不展示表单内容、模型用法说明或源码路径；技术输出和失败详情由读者按需展开。表单读取失败只占紧凑行，重试读到开放状态才恢复完整高度。输入区的 `SessionQuestionInbox` 和通知中心复用同一答题卡；待处理栏自动装载当前轻量问题或内置表单，自定义 Canvas 直接打开对应资源。
- 普通问卷由 `question-state.ts` 在同页共享草稿和提交锁，按登录代次、所属会话、真实工具行、来源、指派等绑定。不绑定工作区：回答只是给代理的话，两种提交都不核对目录或设备，代理或用户切换目录时正在写的内容、输入框和提交锁都保留，切换中也能答。审批反馈、计划修改仍按工作区隔离（见下）。`AskUserQuestionBanner` 在待处理栏挂 `CompactQuestionEditor`，单题 2–4 个明确单选、无说明、预览或冲突草稿时可一键作答；多题分步编辑，最后统一提交。消息、面板与任务中心保留完整表单。栏收起时保留当前题的回执监听；换事项和换子题使用同一套防连击规则、各自记录上次点击。阻塞题和异步题都需要明确的提交回执；WS 入队、空返回和未传会话 ID 都不代表成功。`question-receipt.ts` 只查询回执核实未确认操作，未获明确结论不自动重发。
- `GlobalQuestionInbox` 的普通审批、计划和反思卡按登录身份、所属会话、请求与工具行共用 QueryClient 中的在途锁；面板重开和任务中心同时点击也不重复发起原审批。
- 分类（`tool-call/tool-display.ts:getCategory`）把工具名/输入映射到 `ToolCategory`（read、file、bash、search、structure、structureEdit、webSearch、webFetch、tasks、agent、await、watch、send、ask、plan、pipeline、terminal、share、transfer、recall、skill、browser、computerUse、knowledge、outline、schedule、contextAsk、workspace、generic 等）；`Shell`/`Execute` 是 `Bash` 的旧别名；`getSummary` 产出折叠行摘要。协调者的 `Team` 调用在 `getSummary` 里单独处理（`teamToolSummary`）：动作名取 `@shared/team-tool-actions` 的表（`narrator:teamTool.*`，经 `useVListLabels` 的 `teamTool_*` 注入，与团队模式的芯片同一张表，且必须等于动态里同一动作的事件文案，`team-conversation.test.ts` 核对两种语言；`work.update` 可改依赖或基线（P3a），记两种事件之一，所以表里不对应事件、文案是中性的「更新工作项」），后接所指：`work.create` 的标题、按项动作的 item id、评审结论、自检的分钟数、决定的正文、`lock.assign`/`lock.release` 的路径（指定时再加 `→ 持有者`）；被截断的输入从 `preview` 读动作。不再显示 `Team · Team`。
- `Agent` 摘要优先读可选的 `template`，兼容历史 `subagent_type`；只给 `task` 也能显示任务摘要，`update` 显示被调整的目标，不作新会话启动回执。
- 卡头的用时按钮（`RenderToolCall.tsx:ToolTimingArea`，子代理卡和轨迹行共用）平时只画按钮，分阶段计时弹窗到第一次点开才挂载，之后留到该行卸载。弹窗挂在按钮旁边而不是包住它，首次点开不重建按钮、不丢焦点（`RenderToolCall.admission.test.tsx`）。
- 默认展开（`measure-tool-call.ts:computeDefaultOpen`）：
  - 有待决权限、或状态 `pending`：展开。
  - 流式中：只有 `file` 类展开。
  - 类别为 tasks/share/transfer/recall/send/pipeline/plan/knowledge/file/structureEdit：展开。
  - `await`/`bash` 且有 detail：展开。
  - 状态 `fail`：展开。其余折叠。
- LOD 对展开的影响见 `resolveToolCallOpened`：`lodExempt`/`lodUserOverride` 恒展开；`preferOpen` 卡片（提问等）除非用户显式折叠否则展开；L5 除非 `userCollapsed` 否则展开；L4 仅最近 run-segment 用默认态；L3 及以下折叠。
- `shared/prefer-open-tool.ts` 只按持久事实决定历史提问的默认折叠；失败、取消和中断的提问在压缩模式折叠。已结束的 `kit_build` 在压缩模式下默认折叠，仍待确认的构建由会话待处理栏显示。收件箱加载、答案、失败和重试不参与默认分组。普通问卷按题干、背景（最多 6 行，超出仅背景可滚动）、选项预览和控件预排版；已在原位答复、失败或取消的提问没有表单，按内容取高。大纲问题、旧 Await、未知和超预算问题保留有界视口，不回写 DOM 实高。错误卡的特权按钮由实时资格控制，和重试等共用固定操作栏。
- `ProjectedQuestion` 与可写表单共用消息内不可变的背景、题干和选项断行，直接排在工具卡里，不再套灰色或蓝色提示框。完整题目已在正文时，`RenderToolCall` 省去与首题完全相同的摘要，其他摘要、折叠标题和紧凑回执不变。未拿到有效答复时，回答行展示题号与类型。已回答时在同一行显示实际答案；紧凑回执按题序显示单行预览。长答案省略，点详情可看完整回答和批注。跳过、撤回、加载失败和身份不符时不显示答案。核对账本身份、可写权限与题目后才原地作答；题目或已展示的背景不符，进入详情核对新版，不照抄旧选项。旧消息没有投影背景但详情提供了背景时，可从原文操作栏查看。列表的断行和输入框样式不进入详情弹窗。异步题用说明按钮编辑共享批注，更多菜单保留跳过和忽略；失败或结果未明的解释可展开，核验只读，不重复提交。
- `vlist-question-receipts.ts` 从首帧已有的答复和撤回识别历史回执；分叉继承的行仍显示原提问。窗口内已展示的问卷不会因后来补入的回执改变高度。
- 终态长文本按通道共有的显示界限预留视口；仅 `_metadata` 截断不扩大 Bash `_text`。完整与否另行决定是否能请求详情。普通工具补齐后以原始投影定外框。`ExitPlanMode` 完整正文按内容取高，Markdown 上限 400px，大纲树盒子上限 720px，均不跟随容器高度分桶；用户请求补齐的短计划不继承前缀占位。审批区另算反馈框、原因、摘要和本地化按钮的换行高度，不再保底 216px，首帧和改宽复用同一组标签。
- 消息列表中的计划反馈框按占位文字预留 1–3 行，超长草稿仅在输入框内滚动。编辑计划使用独立弹窗，打开时暂停审批快捷键，保存编辑不等于批准。待处理栏和任务中心未传列表行数时仍走各自表单。
- `planButtonWidth` 让预测和列表按钮共用字距与宽度，首按钮保留 Enter 提示空间，其他按钮在内边距内显示提示。改稿后不可反思的位置显示不可操作的已编辑状态；无反思时在编辑按钮上标示。按键导航只登记可执行操作，另一入口恢复或撤销草稿时按编辑、拒绝等操作身份保留焦点，不能把编辑的 Enter 变成批准。
- 字号或字距变化时使用当前排版版本。`committed-tool-frame.ts` 放行用户主动补齐的计划和大纲树操作；重连时复用已提交视口，即使缓存已有全文。
- 详情查看器 `ToolCallInspector` 只在需要时懒加载（`tool-call-inspector-host.tsx`）：虚拟行出视口会卸载，所以列表挂一个宿主，行调 `openHostedToolCallInspector`；无宿主时返回 `false` 由行自己兜底。JSON 预览上限 80000 字符。
- 编辑差异（`tool-call/tool-edit-diff.ts:buildToolEditDiff`）有界：新旧文本合计 >2MB 返回 `unavailable`；`shared/pretext-layout/bounded-diff.ts` 的行差异计算 75ms 超时、`maxEditLength` 10000；行数上限 5000、累计字符上限 240000 时标记 `truncated`；上下文 3 行。
- 工具文件目标只信持久化的执行事实（`tool-file-target.ts:toolFileTarget`）：无 `deviceId` 返回 null，输入/输出文本不作授权依据；重试/COW 行不得借用别的行的执行身份（`toolExecutionFallback`）。接收文件导航的面板不是文件授权者（`useToolFileNavigation`）。
- 权限审批（`permission/InlinePermission.tsx`）：
  - 能力不支持（`useNarratorPermissionsCapability` 的 `approveDeny` 为假）或 `readOnly`：只读展示。
  - 决策回调 `onDecision(requestId, "allow"|"deny", feedback?, compactAfter?, updatedPlan?)`；ExitPlanMode 且带反馈文本的允许先弹确认，选“修改”则按 deny 发送。
  - `permission-draft.ts` 将审批反馈、修改后的计划与大纲反馈按账号、登录代次、工作区、实际会话、请求、工具行和所属空间分键，不恢复旧的无身份草稿。只写用户实际编辑；待处理卡明确提交成功才清对应版本，失败、启动反思或另一入口已写新内容都不清。
  - 原文、面板、任务中心同时挂载时对同一审批实时共享编辑版本，在同一 QueryClient 里按实际会话和请求 ID 互斥；旧快捷键和确认框不能批准未显示的新稿。原文普通审批等受保护 HTTP 回执，大纲计划仍提交 `seenSeq`。
  - 「计划反思」按钮：`shouldShowPlanReflectButton` 决定是否显示，要求同时满足：有 `onPlanReflect` 回调、`ExitPlanMode`、服务端标了 `planReflectionAvailable`、不是 outline 计划审批（`isOutlinePlanApproval`）、没在编辑、计划没被人改过（改过则审查读到的仍是原提交）。点击调 `onPlanReflect(permission.id)`，回调经 `vlist-permission-bridge` 与全局收件箱（`GlobalQuestionInbox` 的 `api.reflectPlan`）传入。
  - 同一表单承载提问（`onQuestionSubmit/Reflect/Deny/Defer`），Defer 把阻塞的提问转入异步收件箱。
  - 表单交互性强，vlist 不做零 DOM 副本，而是经 `vlist-permission-bridge` 挂真实组件。
  - 子代理审批的 `parentToolUseId` 是路由信息，只有同一工具 ID 且账本主键与请求 ID 一致的卡片才能接管。只有身份匹配且实际展开的 Await 才承载异步提问，否则保留原 Ask 的入口。
- 按钮条键盘规则（`PermButtonBar.tsx`）：⏎ 高亮与浏览器焦点保持在同一个按钮上；Enter 在活动条上执行高亮决策；焦点在别处自己拥有 Enter 的控件或有模态框时隐藏提示。
- 权限规则回执只认输出里 `status` 为 `applied`/`alreadyExists`、`scope` 为 `narrator` 且带 requestId/ruleId/deviceId 的结果，字符串输出超 32000 字符直接忽略（`PermissionRuleResultNotice.tsx:readPermissionRuleReceipt`）；规则请求视图只做展示，权限以服务端冻结的提案为准（`permission-rule-request-view.ts`）。
- `PermissionRulePolicySync` 直接消费 PanelWS 的 `pendingPermissions`，不为规则回执再调 `usePermissions`；已见 RequestPermissionRule 的 toolUseId 保留到完成回执处理，不能因 `permission_resolved` 先移除待审批行就丢失关联。仍按 receipt/requestId、实际子代理 owner 和策略变更事件失效相关规则列表（`PermissionRuleResultNotice.tsx`、`PermissionRulePolicySync.test.tsx`）。
- 待决权限集合更新用结构共享的深比较（`pending-permissions-reconcile.ts`），整份 JSON 都参与比较，不用字段白名单。
- 提问：`AskUserQuestionBanner` 复用在会话和通知中心，`AsyncQuestionDetail` 按需读取异步问题，`AskInPassingCard` 展示顺便提问。`GlobalQuestionInbox` 只提供单卡与历史分组，不再挂独立抽屉。单卡由 `HumanAttentionDecisionCard` 隔离会话 Enter 快捷键、处理失败和清理草稿；本人操作得到确定成功回执才推进，开始计划反思不算决定。历史快照 `AsyncQuestionHistoricalSnapshot` 只读。
- 顺便提问的答案是独立的只读子叙述者：有 dock 时在聊天旁开面板，没有 dock（移动页、工作区预览）才导航（`ask-in-passing-open-target.ts`）。
- 错误请求转储（`useErrorRequestDump.ts:downloadErrorRequestDump`）：先取详情并校验 narratorId/requestId 一致；已保存的录制只有恰好含这一个请求才复用，否则只为该请求保存一份，不会下载整个窗口或别的请求。`LeakedToolCallModal` 提供流式 XML 工具调用泄漏的证据下载。

## 从哪读起
- `tool-call/tool-display.ts`：分类、颜色、摘要。
- `tool-call/ToolCallInspector.tsx`、`tool-call-inspector-host.tsx`：详情。
- `permission/InlinePermission.tsx`、`question/AskUserQuestionBanner.tsx`：审批与提问表单。
- `error-localization.ts`：把提供商错误文本映射为本地化提示。

## 改它时
- 新增工具类别：`ToolCategory`、`getCategory`/`getCategoryColor`/`getSummary`，再看 `measure-tool-call.ts`（`computeDefaultOpen` 自动展开清单）与 `vlist/render/category-icons.tsx`、`category-chip.tsx`；`every-call-addressable.guard.test.ts` 要求每个 LOD 下调用可寻址。
- 动 `InlinePermission` 的表单高度要同步 `resolvePermissionFormReserve` 与 `vlist-permission-prediction.ts`，否则行高会在 paint 后变化（`vlist-stable-height.guard.test.ts`）。
- 动提问字段名要同步 `question/async-question-questions.ts`（旧 `question`/`label` 与新 header/description 两种形状）。

## 相关
- [消息列表](message-list.md)
- [输入框与交互](composer.md)
- [会话界面总览](index.md)
