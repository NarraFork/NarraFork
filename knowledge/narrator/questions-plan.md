---
id: narrator.questions-plan
title: 提问与计划模式
summary: AskUserQuestion、异步提问、画布待答与内置表单、计划模式与审批。
anchors:
  - server/lib/agent/tools/ask-user-question.ts
  - server/lib/agent/tools/gen-ui.ts#genUiParameters
  - server/lib/validators/gen-ui.ts#genUiRequestSubmissionSchema
  - server/routes/gen-ui.ts#createGenUiRoutes
  - server/services/gen-ui/runtime.ts#executeGenUiTool
  - server/services/gen-ui/input-request.ts
  - server/services/gen-ui/request-definition.ts
  - server/services/gen-ui/receipt.ts
  - server/services/human-attention-service.ts#sessionPage
  - server/services/human-attention-cursor.ts#sessionPositionCodec
  - server/services/__tests__/human-attention-service.test.ts
  - server/services/__tests__/narrator-surface-reads.test.ts
  - server/lib/agent/tools/__tests__/ask-user-question.test.ts
  - server/routes/narrators.ts#narratorRoutes
  - server/routes/__tests__/async-question-lifecycle.test.ts
  - server/lib/validators/narrators.ts#asyncQuestionListQuerySchema
  - server/lib/validators/__tests__/async-question-lifecycle.test.ts
  - frontend/components/narrator/useNarratorAsyncQuestionSlots.ts
  - frontend/components/narrator/question/question-state.ts#subscribeQuestionDecisions
  - frontend/components/narrator/question/question-receipt.ts#questionReceipt
  - server/db/schema.ts#narratorQuestions
  - server/db/snapshot-builder-worker.ts#copyOpenForms
  - shared/canvas.ts
  - shared/gen-ui-request.ts
  - shared/human-attention.ts#HumanAttentionItem
  - frontend/components/gen-ui/canvas-actions.ts#answerCanvas
  - frontend/components/gen-ui/request-client.ts
  - frontend/components/gen-ui/PreviewWindow.tsx#authorizeView
  - frontend/components/gen-ui/canvas-actions.test.ts
  - server/services/gen-ui/request-definition.test.ts
  - server/services/__tests__/gen-ui-input-request.test.ts
  - server/services/narrator-question-service.ts
  - server/services/narrator-plan-mode.ts
  - server/lib/agent/tools/plan-mode.ts
  - server/lib/plan-file-path.ts
  - shared/question-protocol.ts
  - server/services/__tests__/narrator-question-service.test.ts
  - server/services/__tests__/async-question-startup-recovery.test.ts
  - frontend/hooks/useAsyncQuestions.ts
  - frontend/hooks/useAsyncQuestions.test.ts
  - frontend/lib/api/narrators.ts#getGlobalQuestionPage
  - frontend/lib/api/narrators.ts#getAsyncQuestionDetail
  - frontend/components/narrator/question/AsyncQuestionDetail.tsx#inlineAnswers
  - frontend/components/narrator/vlist/vlist-question-receipts.ts#answersFromMessage
  - frontend/lib/ask-in-passing-events.ts
  - server/lib/agent/question-model-input.ts
  - server/lib/agent/strip-plan-body.ts
  - server/lib/agent/tools/exit-plan-reflection.ts
  - server/lib/agent/pending-plan-reflection.ts
  - server/lib/agent/tools/question.ts
  - server/services/ask-user-question-coerce.ts
  - server/services/ask-user-question-reflection.ts
  - server/services/narrator-question-history.ts
  - server/services/plan-approval-attribution.ts
  - shared/ask-user-question-shape.ts
  - shared/plan-reference.ts
keywords:
  - AskUserQuestion
  - ExitPlanMode
  - EnterPlanMode
  - narrator_questions
  - narrator_question_events
  - async-questions
  - toolCallIds
  - 会话待办栏
  - session_attention
  - /api/narrators/:id/questions
  - /api/narrators/:id/suggest-answers
  - reflect-question
  - plan_reflection
  - ExitPlanConfirm
  - ExitPlanRevise
  - 计划反思
  - reflect-plan
  - planReflectionAvailable
  - 异步提问
  - 顺带提问
  - ask-in-passing
  - planMode
  - .narrafork/plans
  - Question 工具
  - 在画布中处理
  - input_request
  - /api/narrators/:id/gen-ui/canvas-request
  - /api/narrators/:id/gen-ui/requests/:requestId
  - UI_CANVAS_REQUEST_OPEN
status: draft
verified_at: 051f6fc09cb7cb1cf01bb566d21ab7eddb79b935
---
# 提问与计划模式

Agent 向人提问有两档：同步（阻塞等待）和异步（不停工，答案以消息回来）。计划模式让 Agent 先只读探索、提交计划，经人批准后再动手。

## 关键规则
- 同步 `AskUserQuestion` 和 `ExitPlanMode` 走[审批流程](../security/tool-permissions/flow.md)。同步提问由权限闸挂起，回答后工具以 `answers` 返回 “User answered: …”；异步提问和只撤回问题的调用不等审批。选择问卷答案不等于授权执行受保护操作。
- 工具说明要求题干写进问题 `description`，背景放顶层 `context`，`header` 只写短标题，含义明确时可省去选项说明。简单选择用 `AskUserQuestion`。需要交互预览或表单再用[画布](../agent/tools/interaction.md)。一次 1–4 个问题，每题选项 0–4 个（0 为自由输入），“Other” 由界面自动提供；单选题才支持 `preview`（schema 描述）。
- 异步提问：`async: true` 且必须带非空 `context`（上限 2KiB，`QUESTION_CONTEXT_MAX_BYTES`）；先落一行 `narrator_questions`（状态 open / answered / dismissed / withdrawn，来源 `agent_async` 或 `user_deferred`），`tool_call_id` 唯一索引保证重放不产生第二行（`narrator-question-service.ts:createAsyncQuestion`）。
- `origin=input_request` 是 [Canvas](../agent/tools/interaction.md) 的内置表单或画布待答，沿用同一套状态、事件和消息投递。只指派给工具的真实执行用户，管理员不可代答。普通问卷 HTTP 列表、详情和决策不接收这类请求；`Question` 与待唤醒检查仍包含它们。答复和明确结束的 `asyncQuestionAnswers` 展示体标明 `origin: input_request`，供分享和导出遮蔽；普通问卷不附此标记。
- 答案回流：答案/驳回在一个同步事务内完成“条件更新状态 + 写消息 + 写历史引用”，失败则问题仍保持 open 可重试；撤回同样以 `status='open'` 为条件，先到者生效（返回 `stale`）。答案作为 `role: "user"` 的消息行经 `deliverInjection` 投递，因为模型每次请求都重放完整历史，改旧工具输出不会让正在运行的循环看到（见 [提示词与注入](prompts.md)）。
- 定时运行发起异步提问时，私有执行主体快照同时记录宿主任务 ID。空闲时无论直接答复还是恢复收件箱，唤醒都按答案消息查原 `AskUserQuestion` 或 `Canvas` 调用（按 origin、会话、主键和 toolUseId 核对，拒绝历史副本）及其持久回合，复核任务和执行用户；不能从答复者或最新运行推断。定时来源缺损时仍保存答复，但不自动续跑。模型实际收到的未采用回执若与当前运行主体或任务不一致（或无法验证），只禁止跨会话 Recall，不丢回执、不改变其他工具权限。
- 启动恢复与旧会话升级：按索引合并已回答与已跳过两类未结案记录。已结案不再唤醒；未结案只凭同一答复的历史引用或当前收件版本上的持久采用标记判断已消费，后续助手文字或工具调用不算。无采用证据但具备受信主体的已保存答复，按原答复消息 ID 幂等恢复，不新增答案历史。旧记录没有受信主体时不自动唤醒。
- `commitQuestionDecision` 将状态、提交标识、答复事件与历史消息引用一起提交。提交前仍可随 HTTP 取消，提交后调度使用已核实的执行主体和原正文，不继承已经结束的客户端请求。历史撤销导致 Canvas 请求重开时清除旧提交标识并递增责任代次。新表单只支持 SQLite 且不使用独立消息引用后端，不跨库投递。
- 运行时采纳答案：`narrator-session.ts:deliverPendingInjectionsInOrder` 采纳已落库的答案回执、不另建消息；回执的历史引用先在读 Worker 上查到，再在收件箱 `materialize` 的事务里按同一 ref id 复核，引用已不存在则抛 `RuntimeReadConflictError`，不把回执绑到失效引用上。
- 数量与大小：每个叙述者未答问题软上限 `ASYNC_QUESTION_SOFT_LIMIT = 20`（超出仍创建，只是提示 Agent 别再延后）；快照 64KiB、答案 16KiB、回执 80KiB、备注 2KiB（`shared/question-protocol.ts`）。`Question` 工具的 get/list/resolve/withdraw 用于压缩之后找回历史问题。
- 限制：outline 任务后端的根会话不允许 `async: true`（改用 `Ask`，子代理仍可用 async）；bot 等运行时上限拒绝提问（`assertRuntimeCanAskQuestion`，见 [Bot](bot.md)）。
- 计划模式状态：`narrators.planMode` 布尔 + `plan` trait；进入/退出在 `narratorTraitsLock` 下同时更新两者（`narrator-plan-mode.ts:enterNarratorPlanMode`、`exitNarratorPlanMode`）。EnterPlanMode 先 `prepareNarratorPlanMode` 预留计划文件身份，待对应 tool_result 成功后才 `commitPreparedEnterPlanModeResult` 提交，预留的 id 为一次性。
- 计划文件固定在工作目录下 `.narrafork/plans/plan-<id>.md`（`plan-file-path.ts:buildPlanFileRelPath`）；计划 id 由名字前缀（≤48 字节）+ 16 位随机后缀组成（`PLAN_NAME_MAX_BYTES`、`PLAN_ID_RANDOM_SUFFIX_LENGTH`）。
- `ExitPlanMode` 必须声明 `mode`：`inline`（`inline_plan` 给出全文，缺失则报错，不回退读文件）、`file`（读指定计划文件；仅宽松计划模式可指定其他路径，且必须仍在 `.narrafork/plans/` 内，含符号链接解析后）、`outline`（计划是 outline 会话任务树）。
- 批准时若带 `compactAfter`（`narrator-permission.ts` 把叙述者加入 `pendingPlanCompact`），ExitPlanMode 完成后用批准的计划文本执行 `runPlanCompact`，等于以计划作为压缩摘要开启新上下文（`narrator-session.ts` 中 `pendingPlanCompact` 分支，见 [上下文与压缩](context.md)）。

- 提问反思：`generateAskUserQuestionAnswers` 用模型根据最近的对话（只取顶层消息，最多 24000 字符）替人回答 `AskUserQuestion`，答案按问题 `header` 为键；`mode: "suggest"`（`POST /:id/suggest-answers`，给人当建议）与 `mode: "reflection"`（权限闸里无人应答时自动代答，`narrator-permission.ts`；`POST /permissions/:requestId/reflect-question` 触发、`disarm-question-reflection` 取消）两种，缺省 reflection（`ask-user-question-reflection.ts`）。入参 `coerceAskQuestions` 把模型传来的各种形状归一为 `header` + `description` + 选项，前后端共用 `shared/ask-user-question-shape.ts`；`ask-user-question-coerce.ts` 无副作用，便于单测。
- 计划批准归因：批准后的“开始执行”回合以 `role: "user"` 落库，作者按强到弱判定——带反馈文本则归反馈者；有真人批准者 ID 则归他（压过反思标记）；来源是 reflection 则标“计划反思”、无账号；都没有则是系统自动续跑（`plan-approval-attribution.ts:resolvePlanApprovalAttribution`）。
- 计划反思：spec 会话的计划由反思循环评审，工具为 `ExitPlanConfirm`、`ExitPlanConfirmAndCompact`、`ExitPlanRevise`；outline 会话改用单个评审工具（留评论而非退回），这 4 个工具只发给能提交计划的会话（`PLAN_DECISION_TOOLS`，策略里 `planApproval` 被禁的子代理和 Bot 不带；已声明过它们的旧纪元不写卸载通知），状态 running / awaiting_user / confirmed / cancelled / failed / aborted（`lib/agent/tools/exit-plan-reflection.ts`）。
- 按需计划反思：反思门没触发、计划已挂在审批卡上时，卡片上的「计划反思」按钮（`POST /permissions/:requestId/reflect-plan`）或把计划反思开关显式置为开，都可对挂起的非 outline `ExitPlanMode` 再跑一次审查，通过后以 `decidedBy: "reflection"` 自动批准（含 `confirm_compact`），要修改则按拒绝带反馈退回；无法判定则仍归人。审查不写人的待批行，运行器只在内存里（`pending-plan-reflection.ts`），重启后恢复出的请求没有按钮。完整规则见 [反思门](../security/tool-permissions/reflection.md)。
- 模型侧瘦身：文件型 `ExitPlanMode` 的计划全文在重建的模型历史中被短引用句替换，`isModelPlanReference` 等判断前后端共用，卡片遇到引用句要回退显示权威计划正文（`lib/agent/strip-plan-body.ts`、`shared/plan-reference.ts`）；AskUserQuestion 输入/回执投影给模型时只保留作者字段（`lib/agent/question-model-input.ts`）。
- 历史回退时的提问对账：回退/删除消息时按固定行程序删除对应提问事件、必要时把提问置为 withdrawn（原因 `Question creation was removed from history.`），并取消指向被删消息的缓冲收件；单次最多处理 2048 个提问、4 MiB（`narrator-question-history.ts`，由 `narrator-messages.ts` 与 `revert-history-commit.ts` 调用）。
- 全局待答项走 `/api/narrators/human-attention`，通知中心按需展开的待处理答复和问题历史走分页的 `/api/narrators/questions`。`/questions/all` 只保留服务端兼容，不再由前端另取一份。会话问卷仍走 `/:id/questions`、`/:id/questions/:questionId` 及 `supplement` / `answer` / `dismiss` / `ignore`。`useAsyncQuestions` 同时刷新会话内表单与全局列表，“顺带提问”事件走 `lib/ask-in-passing-events.ts`（start / resolved / deleted）。
- 消息列表按实际工具行批查问卷：`GET /:id/questions` 重复传 `toolCallIds`（1–32 个），不传 `status` 或游标，`filter` 仅可为 `all`，若给 `limit` 须容纳整批。读权限允许看摘要，`canAct` 另查会话写权限和团队协调者的项目写权限。
- 正文可读但不可写时仍保留原行只读回执，分享和预览不走此私有读取。`useAsyncQuestions.ts` 对推送标明的所属会话、工具行及问题先取消旧读取再失效，首次查空也不会吞掉新建事件；重连只刷新已装载的查询。
- 只有本页确认本人已成功回答、跳过或忽略普通异步问卷，`question-state.ts` 才通知[消息列表](../frontend/narrator-ui/message-list.md)按工具行收紧回执。若提交结果不明，`questionReceipt` 只读回查，核对问题身份、操作人和决定；回答还要比对答案与批注。后台刷新或另一窗口答完时，本页仅更新终态内容，保留原投影行高。
- 消息原文有完整问题时，在查询、失败和远端已答期间继续展示消息自带的题干与选项，不从摘要推断可写内容。详情要同时匹配身份、写权限和展示内容才能原地作答；已展示的文本不一致时单独打开最新详情；仅在详情里才有的背景可从原文按钮查看。回答框旁的补充说明仍写入同一份 `notes` 草稿，随回答以 `annotations` 提交，不是已回答后的补充消息。
- 已回答问卷在原题中只读回显。复用同会话对应回答消息，或用可取消的 `getAsyncQuestionDetail` 查首个详情页；只读预览按问题 ID 匹配答案，不读取草稿。详情先于批读结束时，同样检查题目与展示内容一致。摘要批读仍不查答案和批注字段。
- `listQuestionSummariesByToolCalls` 在读 Worker 上按 `tool_call_id` 唯一索引查普通异步或延后问卷，核对同会话、同 `toolUseId` 和仍有消息引用的原始 `AskUserQuestion` 行；排除内部行和文件历史检查点。编辑分叉共用的消息会给本会话留下一份副本行：原始行在本会话已不可见时，才按副本的 `executionOriginToolCallId` 找到问题，用 `visibleToolCallId` 标明显示它的行；没有未命中的行就不做这次查询。只取状态、标识、短题头与不超过 2 KiB 的背景，摘要缺失、损坏或超过 16 KiB 不补读快照。`openCount` 只数本批，`nextCursor` 为 null。

### 会话待办栏
- `human-attention` 的 `session_attention` 游标独立于全局分页。`sessionPage` 每页先核对当前会话未删除、未归档且本人可写；团队协调者另需所属项目写权限。旧 `session_questions` 仍只查问题；服务端继续接受旧分区，显式会话请求在发出前检查游标种类和所属会话，不能混用两个分区。
- 服务端分源限量读取[活跃审批](../security/tool-permissions/flow.md)、未答问题、[大纲决定](../kb/outline.md)与[组件包构建确认](../agent/tools/interaction.md)，按阻塞优先、时间从早到晚、来源及行 ID 排序。仍被等待的异步问题由会话内的等待索引提到阻塞组。`sessionPositionCodec` 把续页位置绑定到账号和会话，不透露被过滤的候选 ID；即使当前页为空，只要有 `nextCursor` 就未查完。
- `questionItem` 保留提问会话、工具行 ID 和 `toolUseId`，不取工具输入、输出或问题快照。内置表单和画布只列指派给本人的请求，均带 `assignmentVersion`；`canvas` 单独指向答题处，来源不可用时保留不可操作的脱敏项。

### 内置表单与画布待答
- 内置表单：`request({title,context,source,size?})` 冻结内置控件的声明。提交时按原声明核对字段、选项、类型和按钮消息，不从当前工作目录重建。
- 画布待答：先展示文件应用，再 `request({canvas:链接,title?,context?})`。`openCanvasRequest` 冻结声明版本、标题、说明和 `CanvasRef`（永久 `canvasId` 与本次展示的来源三元组），不复制界面、不另设题目。省略标题用画布名，说明可空。修改画布无需重开请求，展示本身不提问。
- `checkedCanvas` 验证当前来源会话内仍可见、成功且未清理的展示行，并核对产物、工作区和目录。结果须有匹配的 `genUi` 文件引用和 `genUiShow`，不能带 `genUiForm`。仅创建、内联标记、旧阻塞表单和写时复制的历史行不能用于开题。普通导航与发送可查看有效的 `genUiInline`，不依赖异步问题后端。
- 链接不授权。来源与提问者必须是同一会话或同一主代理树（子代理按 `aclRootNarratorId` 判断）；两边均须可写、未归档、未删除，团队协调者还须通过项目写权限检查。提交事务内复验。跨会话打开时 `canvas-view` 另外校验打开会话和可选的普通消息目标。
- `tool_call_id` 指发起请求的调用，`canvas_tool_call_id` 是当时的展示证据，`canvas_id` 才是资源身份。部分唯一索引 `idx_narrator_questions_open_canvas_id` 限制同一资源只有一条 open，旧索引保留兼容待认领的历史行。截断或回退先释放同批移除的 open，再按新到旧重开仍有来源且无人占用的请求。永久删除当前展示撤回关联的 open，不改已答记录；若已换到有效的新展示，删除旧展示不撤回。跨机快照不打包依赖工作区的画布待答。
- 画布视图通过 `canvas-request` 发现首个本人待答；只监听来源会话与资源匹配的 `canvas_request_changed`，不跟随全局收件箱刷新。来源临时不可用时，提问会话保留去除来源地址与摘要的 `canvasUnavailable` 待答，恢复后重新鉴权。任务入口和已绑定草稿锁定 `requestId` 与 `assignmentVersion`，不能把旧草稿答给下一题。`answerCanvas` 对比当前帧的 `sourceHash` 与待答的 `contentVersion`，通过**提问会话**的 `GET/POST /api/narrators/:id/gen-ui/requests/:requestId` 查询或提交。开题和提交都复验可编译性，写事务再检查来源、权限与发布版本。普通消息目标不参与答复路由。
- 画布的动态答案校验见 `readGenUiRequestFields`：1–200 个非保留名称，值为字符串、有限数字、布尔、null 或最多 200 项的单层数组；字符串与 `message` 各不超过 2000 个 UTF-16 码元，`{fields,message}` 序列化后不超过 16 KiB，超限拒绝、不截断。
- 收据按 `submissionId`、版本、责任代次、答复者及实际答案核对。同一次提交重发返回原消息 ID，不重复投递；换内容、换提交或旧代次返回冲突。画布提交丢失确认时只回查原请求，不再提交或改发聊天消息；终态保留收据标识，不再返回画布地址或表单源码。

## 从哪读起
- `server/lib/agent/tools/ask-user-question.ts`：同步/异步/撤回三种入口。
- `server/services/narrator-question-service.ts`：异步提问状态机。
- `server/services/narrator-plan-mode.ts`、`server/lib/agent/tools/plan-mode.ts`。
- 测试：`narrator-question-service.test.ts`、`async-question-runtime-delivery.test.ts`、`async-question-startup-recovery.test.ts`、`plan-body-integrity.test.ts`。

## 改它时
- 改画布待答：保持来源、提问会话和普通消息目标三者独立。`gen-ui-input-request.test.ts` 覆盖同树权限、并发和历史回退；`request-definition.test.ts` 覆盖动态字段与冻结声明的边界；`canvas-actions.test.ts` 覆盖点击时查找、收据丢失和禁止转投。
- 改问卷批查：`routes/__tests__/async-question-lifecycle.test.ts` 验证工具行归属、可见性与索引执行计划；`narrator-surface-reads.test.ts` 验证读 Worker 不可用时不回主线程。`human-attention-service.test.ts` 覆盖会话续页、空页、跨用户游标和撤权。
- 新增提问字段：同改 `shared/question-protocol.ts`（限额）、`shared/ask-user-question-shape.ts`（归一）、`ask-user-question.ts` 的 schema、模型投影 `question-model-input.ts` 与前端表单；`narrator-question-service.test.ts` 覆盖状态机。
- 改答案回流：必须保持“条件更新状态 + 写消息 + 写历史引用”在同一同步事务内（`async-question-runtime-delivery.test.ts`、`async-question-startup-recovery.test.ts` 覆盖）；`narrator_questions.tool_call_id` 的唯一索引保证重放幂等，别绕过。
- 改计划文件路径或模式：`plan-file-path.ts` 与 `ExitPlanMode` 的路径校验（须仍在 `.narrafork/plans/` 内）一起改，`plan-body-integrity.test.ts` 会拦。
- 新增“始终需要用户批准”的工具：加进 `narrator-permission.ts:ALWAYS_ASK_TOOLS`，并检查 bot 运行时上限（`agent-runtime/policy.ts`）是否也应拒绝。

## 相关
- [Bot 叙述者](bot.md)
- [中断与恢复](recovery.md)
- [反思门](../security/tool-permissions/reflection.md)
