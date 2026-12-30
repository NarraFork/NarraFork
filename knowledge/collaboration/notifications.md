---
id: collaboration.notifications
title: 通知与注意力
summary: 任务中心、会话待答与画布跳转、通知动态、外部 IM 提醒、扇出。
anchors:
  - server/services/notification-center-service.ts
  - server/services/notification-fanout.ts
  - server/services/notification-service.ts
  - server/services/notification-delivery.ts
  - server/lib/notification-webhook.ts
  - server/services/human-attention-service.ts
  - server/services/outline/inbox.ts#readOutlineAttention
  - server/services/outline/store/attention-read.ts#attentionReadOptions
  - server/routes/notifications.ts
  - shared/notification-center.ts
  - frontend/components/AppNotifications.tsx
  - frontend/components/notifications/
  - frontend/components/nav/NavTopSection.tsx
  - frontend/components/narrator/question/GlobalQuestionInbox.tsx
  - frontend/components/narrator/question/SessionQuestionInbox.tsx
  - frontend/components/narrator/question/session-attention-queue.ts
  - frontend/components/narrator/question/SessionAttentionPanel.tsx
  - frontend/components/narrator/question/SessionKitAttention.tsx
  - frontend/components/gen-ui/request-state.ts
  - frontend/components/gen-ui/shared-state.ts
  - frontend/components/narrator/question/SessionQuestionAction.tsx
  - frontend/components/narrator/question/SessionQuestionInbox.module.css
  - frontend/components/narrator/question/CanvasRequestButton.tsx
  - frontend/components/gen-ui/GenUiRequestCard.tsx
  - frontend/components/gen-ui/canvas-navigation.ts
  - frontend/locales/en/nav.json
  - frontend/locales/zh-CN/nav.json
  - frontend/components/settings/NotificationSection.tsx
  - frontend/hooks/useHumanAttention.ts
  - frontend/hooks/useAsyncQuestions.ts#asyncQuestionDetailKey
  - frontend/components/narrator/question/AsyncQuestionDetail.tsx
  - frontend/components/narrator/vlist/vlist-permission-bridge.tsx#useReceiptAnswers
  - frontend/components/narrator/vlist/permission-textarea.browser-fixture.tsx
  - frontend/components/narrator/vlist/vlist-form-frames.test.tsx
  - frontend/components/narrator/HumanAttentionInbox.test.tsx
  - frontend/lib/api/notifications.ts
  - frontend/lib/notification-sound.ts
  - frontend/lib/notification.ts
  - frontend/routes/settings/notifications.tsx
  - server/lib/validators/notifications.ts
  - server/routes/notification-sounds.ts
  - server/services/human-attention-events.ts
  - server/services/notification-center-maintenance.ts
  - shared/human-attention.ts
keywords:
  - /api/notifications
  - /api/notification-sounds
  - /api/narrators/human-attention
  - notifications
  - notification_center_changed
  - human_attention_changed
  - human_attention:changed
  - notifyOnDone
  - notifyOnWaiting
  - notifyDingtalkEnabled
  - 钉钉
  - 飞书
  - 通知中心
  - 任务中心
  - 在画布中处理
  - 会话待答
  - 收件箱
  - 提示音
  - Notification 工具
  - test-dingtalk
status: draft
verified_at: 543f951a03f235d6829c4366b923e11e7a87346f
---
# 通知与注意力

三条相对独立的通路：应用内通知中心（持久历史）、"人类注意力"收件箱（需要人处理的实时待办的投影）、以及给钉钉/飞书 webhook 的外部提醒（收件人来自[最近标签页](recent-tabs.md)）。

## 关键规则
- 通知中心（`notifications` 表）有四种 kind：`chat_message`、`permission_request`、`scheduled_run` 和 `subagent_message`。`scheduled_run` 是定时任务一次运行的结束，按任务合并，读取时按「创建者或管理员」复核，点开到任务详情页（见[定时任务](../automation/scheduled.md)）。`subagent_message` 是子代理显式发给单个用户的站内消息：消息本身存于通知行，写入时与读取时都校验来源会话的读权限，未实际写入不报送达。通知中心内显示完整正文与会话入口，不调用外部 webhook（`shared/notification-center.ts:NotificationKind`）；`(user_id, kind, source_key)` 唯一用于去重；历史有界，保留最多 500 行、30 天（`NOTIFICATION_RETENTION_*`，清理见 `notification-center-maintenance.ts`）。
- 扇出：`notification-fanout.ts:initNotificationFanout` 监听事件总线：`chat:message_created` 为符合条件的成员写行（成员、非发送者、未静音、未读、仍可读房间；已软删除消息跳过；只对 dm/bot 会话，narrator 讨论室不进通知中心），收件人上限 200；`narrator:permission_request` 同理；`chat:room_read` 同步已读；`scheduled_task:run_ended` 交给 `scheduled-task-notify.ts`。扇出独立于 WebSocket，失败只记日志、不回滚源写入。
- 读取走读 Worker（`readQuery`/`readQueryFirst`/`readDbAll`，`worker-required`，不回退主线程）：扇出时的消息/房间/成员/发送者、通知列表与来源、维护轮选用户、注意力收件箱的叙述者/工具调用/问题查询、外部提醒的叙述者与偏好。写在主线程：新行用 `INSERT ... ON CONFLICT DO NOTHING RETURNING id` 判定是否真插入（只有插入了才广播未读变化），已读与删除也用 `RETURNING` 计数，不再读 `changes()`（`notification-center-service.ts:recordNotifications`、`updateReadIds`）。
- 与角标不同，通知中心不排除正在查看的人，它是事件历史而不是实时角标。
- 路由 `/api/notifications`：列表（游标分页）、unread-count、read、`:id/delete`，均按当前用户限定；另有 `test-dingtalk`/`test-feishu`。
- 人类注意力（`human-attention-service.ts`）：把待处理的决策投影成一个收件箱，来源分别是：进行中的工具审批闸门（按工具名分 `permission` / `blocking_question`（`AskUserQuestion`）/ `plan_approval`（`ExitPlanMode`））、等待用户的危险操作反思与任务反思（`reflection`）、被等待与未被等待的异步问题（`async_question`）、大纲里要你决定的问题和待确认变更（`outline_decision`）与大纲汇报（`outline_digest`，来自 `outline/inbox.ts`）；`plan_approval` 的权限详情带 `planReflectionAvailable`（`isPendingPlanReflectionAvailable`，收件箱里才有「计划反思」按钮）；按调用者的叙述者 ACL 过滤；单次最多检查 400 个候选、2 秒协作式时间预算，因此一页可能很短或为空却仍带 `nextCursor`；游标不是快照。它只是投影，决策仍走各自原有的受保护端点；暴露在 `GET /api/narrators/human-attention[/:id]`。变更通过 `human_attention:changed` 事件（不带数据，观察者按自己的 ACL 重取）通知。
- 会话中的 Agent 委派卡从固定卡头打开审批弹窗，仍用消息列表的权限桥和原请求 ID 提交决定；这不是新增的收件箱或决策通道。`permission-textarea.browser-fixture.tsx` 的 `approveDelegation` 覆盖带反馈的拒绝和相邻行位置。表单打开前，等待中的这条请求把面板的 Enter 快捷键登记为「打开弹窗」，打开后才是「执行高亮的决定」；按住不放只会打开。弹窗通过 Portal 渲染在面板外，快捷键按 `data-vlist-subagent-permission` 上的请求 ID 归属，不能交给另一面板（`KeyboardApprovals` 覆盖）。
- 工作树和团队清理的审批从项目分组进入，显示服务端核实的目录与影响；团队的 `item` 只是工作项标识，不能当作文件路径。
- 指派给当前账号的 Canvas 表单也是 `question:<id>`，归入提问。`input_request` 先在分页 SQL 过滤 `assigned_user_id`，再检查当前驱动会话的权限（含协调者项目写权限）；只有匹配者看到摘要，详情仅给引用。`GenUiRequestCard` 与会话、独窗复用受保护接口。待处理列表可能早于 POST 回执移除该项，此时隐藏内容，仅保留回执监听；只有确认自己的提交已保存才计入处理数。如果确认另一窗口先答，当前轮只保留“本次提交未生效”的静态提示，等用户点下一项。没有新的站外通知或审批语义。
- 侧栏 `NavTopSection` 的「任务中心」直达 `NotificationBell` 同一抽屉的任务页；铃铛有待办或待办查询失败时也打开任务页，否则打开「动态」。仪表盘与铃铛共用 `useHumanAttention` 摘要缓存和监听，按来源 ID 去重；读动态、打开画布和收起入口都不是决定。单卡处理后按查询键前缀刷新待处理、问题历史和相关会话的分页摘要，不依赖 WS 回声。
- `SessionQuestionInbox` 位于 Git 栏上方。`getHumanAttention({narratorId})` 使用 `session_attention` 有界投影，续页限同一会话、同一分区；服务端保留旧 `session_questions` 入口。按账号、会话和驱动权限汇合阻塞请求、计划、权限、反思、普通问卷、内置表单、Canvas、显式组件包授权和同会话可核实的大纲决策。`kit:` 仅走原构建确认，不能走通用审批；混合或无法完整核实的大纲组仍看任务中心。
- 收件箱监听按 QueryClient 合并事件。`refreshDecisionReads` 先取消旧快照再失效对应查询，首个列表尚未返回时也能重查，否则一次空页可能盖掉刚创建的待办。
- 会话大纲候选和题组结构在同一页的 2 秒预算内读取；SQLite 使用只读 Worker，超时、取消、不可用不回退主线程。会话自己的审批、问题和权限读取只跟随取消信号，用读 Worker 的默认超时，不受这 2 秒限制；大纲和组件包授权是可选来源（`human-attention-service.ts:readOptionalSource`），读超时或 Worker 不可用时跳过并记一条警告，其余行照常返回，取消和程序错误仍让整页失败。单卡按题组根或变更 ID 重新核实收件人、当前锁及空间权限，不从全局列表第一页反查。见[大纲](../kb/outline.md)。
- 全局页读完实时闸门再读大纲，待确认变更和决定者复核也共用本页截止时间与取消信号。大纲读超时或 Worker 不可用时：本页已检查过实时闸门就先返回短页，下一页用完整预算重读大纲；否则跳过大纲继续读异步问题，每页至少读一批，不会停在大纲阶段。取消和程序错误仍报错。
- 页上的 `incomplete: true` 表示有来源被跳过，而且沿 `nextCursor` 续读不会再回到它，列表不能当作完整；只要已加载的任一页带它，就要从第一页重读才能补齐（变更事件触发的重取也算）。前端带此标记时每 30 秒重读一次，栏和任务中心显示“部分待处理事项暂时没读到”，不显示空态。会话页停在阻塞项时不带：大纲和组件包行都排在阻塞项之后，下一页还会读到。
- `session-attention-queue.ts` 在本页栏与面板间共享当前请求身份，阻塞优先、同级草稿和时间排序，编辑、提交、结果未知与他处已答由一个阶段字段区分，只保存一个脱敏回执目标，不靠表单正文判断结果。切换工作区时，选中的普通问卷原地保留；审批、表单和组件包构建的行按新工作区重新挂载，并清掉阶段。编辑或提交时不自动换题；指针停在栏上时也不换，移开即放开，点击、聚焦和编辑才真正固定。点击数量选择事项，稍后不提交。内置表单共享 `RequestSession`，指派和内容版本不跨用；投影先移除时只保留脱敏回执监听。结果未知只读回查，关闭和切换不提交。浏览器标签页或应用切到后台只暂停读取，不关闭全屏或卸载面板。普通决定请求 30 秒超时，AI 代答 10 分钟，之后按结果未知回查。远程版不提供单卡详情接口，阻塞提问改查会话的待批列表（`question-receipt.ts`）。
- 标准 Dock 宿主在切签重新鉴权期间保留隔离游标，不后台抓详情。提交时只冻结原后继身份；列表先移除当前项时，凭本人明确回执推进到仍可见的原后继。内置表单未知结果可手动 GET 核验，不恢复原表单或重发 POST；组件包卡卸载也要等原授权回执，移除本身不代表成功。
- `AttentionInbox.tsx` 自动续至 4 页，之后按批续取（空页仍可能有游标）；未读完标 `+`。`AttentionProjectList` 优先展示可操作、阻塞的任务；单项直接显示任务与操作，多项才显示可折叠的项目头和逐项处理入口。顶栏按需展开搜索与筛选，只覆盖已加载的摘要。「待 Agent 回应」与问题历史另行按需分页。主项目按 `narratorProjectIdColumn` 和 `projectReadableWhere` 解析，大纲提问、变更评审按可见来源会话批量补同样的主项目，不改变大纲操作权限。无项目、无项目读权、来源会话隐藏或汇总多会话的汇报归入「其他会话」。团队协调者还要通过团队项目写门禁才可操作。问题摘要只取首个短标题，不读完整表单。
- 全局任务、问题历史和详情与会话待答一样按账号和登录代次分键，切号卸载旧轮次。`NotificationCenterDrawer` 仅在 `useAttentionAuth` 确认 `userId` 后挂载待办。验证期间只用 `useCurrentUser()` 显示进度和失败重试，不把缓存资料当作身份证明，也不展示服务器错误原文。详情预取与表单布局夹具共用 `asyncQuestionDetailKey`，前缀仍可跨代次失效；补充草稿按账号隔离。滚动后展开搜索或筛选会回到列表顶部并聚焦，Esc 退出并归还焦点。
- 问卷回执预览用 `asyncQuestionDetailKey` 的账号与登录代次前缀，追加 `inline-answer`、工具行、工具调用和回答消息标识。权限变化与重连能使其失效，预览不会覆盖可写编辑器的分页缓存。
- 任务标题打开 `item.narratorId` 对应会话，有 `messageId` 时跳到 `#msg-…`；`state.taskJumpId` 让重复点击同一消息也能重新定位。隐藏来源不提供跳转。画布待答仍是同一个 `question:<id>`，投影带 `canvas` 引用而不是另一张表单；服务端核对指派、来源可操作、未归档未删除和同一会话树。列表、单卡、输入区和受保护请求卡共用 `CanvasRequestButton`，以 **提问会话** 为 `conversationId`，成对传递 `requestId` 和 `assignmentVersion`，创建者可以是子代理。远程版只给提示。打开或关闭画布不算提交。
- `canvasUnavailable: true` 表示仍指派给当前用户的画布待答，`canAct: false`、摘要为空且无 `canvas`。任务列表和会话输入区保留只读提示与计数，不把它当作内联表单或显示原画布信息。任务标题与详情仍能回提问会话；重试只重读待办，恢复可操作投影后才提供画布入口。会话入口不因此放开其他只读问题。
- `attention-round.ts` 固定本轮项目与事项 ID 顺序，实际卡片只用仍可见的最新投影，按需读取受保护的详情。点明细跳选后向后再绕回；前一条已提交的只看回执。「稍后处理」只改变本轮位置，不调用延后提问、拒绝或标记已读接口。逐张处理时，普通问答的委托、忽略与「让助手先继续」收进更多操作；表单「不回答并结束」是正式决定，回看与已答分开。提交失败保留草稿并只显示一条提示，刷新只用于重读。只有原决策端点成功才自动前进；其他人处理、失权不算本人完成。通知抽屉 Esc 和手机返回先回项目列表。会话自身的入口仍按当前会话分组。
- 外部提醒（`notification-service.ts:handleAttention`）：叙述者 `done` 或 `waiting_permission` 时触发（`error` 不发）。收件人按会话类型分两支，之后按用户偏好（`notifyOnDone/Waiting`、钉钉/飞书开关与 webhook）分别投递：
  - 非团队会话：[最近标签页](recent-tabs.md)里有该叙述者的用户（`getRecentTabUserIdsForNarrator`），再去掉已无读权限的人（撤权后不得继续送达）。
  - 团队会话：只发"等待成员"一种提醒（`done` 等其他提醒不发）；候选 = 团队成员（`readTeamMemberIds`，上限 `TEAM_ATTENTION_MEMBERS` = 50）加最近标签页持有者（`TEAM_ATTENTION_TAB_HOLDERS`，最多 200 人，按最近度取）；先过读权限，再过写权限（`filterUsersWhoCanRead` 后 `filterUsersWhoCanWrite`），只读旁观者不通知（`notification-service.ts:326-339`）。
- 定时任务没有交付、失败或被暂停时，经 `notification-service.ts:sendAutomaticAlert` 发到创建者已启用的钉钉、飞书，不看 `notifyOnDone/Waiting`（见[定时任务](../automation/scheduled.md)）。
- 显式发送：`server/lib/agent/tools/notification.ts` 的 `Notification` 工具经 `notification-service.ts:sendUserNotification` 发给指定用户，不看 `notifyOnDone/Waiting` 也不看最近标签页；标题 1–120 字符、正文 1–4000 字符、渠道 1–2 个（dingtalk/feishu）；只读权限模式和未开放宽松计划的计划模式叙述者被拒（`NotificationSendForbiddenError`）。
- 钉钉/飞书 webhook 地址在测试（`/api/notifications/test-*`）和保存（`PATCH /api/user-preferences`）时用同一条校验（`lib/notification-webhook.ts:assertNotificationWebhook`）：
  - 不是完整的 `https://` 地址：400 `NOTIFICATION_WEBHOOK_HTTPS_REQUIRED`。
  - 非管理员填 `localhost` 或本机、内网、链路本地的字面地址：400 `NOTIFICATION_WEBHOOK_LOCAL_ADDRESS`。只看字面，不解析域名。
  - 与已存值相同（含打码后原样送回）不再校验；投递时不校验，早先保存的地址照常使用。
- 投递（`notification-delivery.ts`）：超时 10s、响应体上限 8KB、排队上限 32，渠道为 dingtalk / feishu；走全局出站代理，局域网里的转发地址直连。

- 通知中心维护：后台每 60s 一轮，每轮最多处理 8 个用户、每用户删 100 行、每轮共 400 行，单轮时间预算 25ms（`notification-center-maintenance.ts`）。
- 通知铃铛里除了 `notifications` 表的行，还有知识库评审提示（`frontend/components/notifications/KnowledgeReviewNotices.tsx`）：它们不是 `notifications` 行，由知识库的评审收件箱/结果接口驱动，避免把带密级的标题写进通知表。
- 声音与前端分发：`/api/notification-sounds` 管自定义提示音上传/列表（`routes/notification-sounds.ts`）；浏览器侧 `frontend/lib/notification.ts` 按偏好触发 PWA 通知和声音（`notification-sound.ts`，Web Audio），钉钉/飞书只在服务端发。
- 注意：`frontend/lib/api/integrations.ts` 是"集成"汇总页的客户端，与通知无关。

## 从哪读起
- `server/services/notification-fanout.ts`：事件到通知行。
- `server/services/notification-center-service.ts`：记录、列表、未读数、已读。
- `NotificationCenterDrawer` 点击聊天通知时调用 `navigateToChatRoom`。目标已打开时只跳过导航，仍标为已读并关闭抽屉。
- `server/services/human-attention-service.ts`：注意力收件箱。
- `server/services/notification-service.ts`：外部 IM 提醒。
- 测试：`server/services/__tests__/notification-*.test.ts`、`human-attention-*.test.ts`。

## 改它时
- 加一种通知 kind：`shared/notification-center.ts:NotificationKind`、`notification-fanout.ts`（监听事件与收件人判定）、`notification-center-service.ts`、前端 `components/notifications/types.ts`（筛选到 kind 的映射）与 `NotificationListItem.tsx`；`notification-fanout.test.ts`、`notification-center-service.test.ts`、`notification-source-events.test.ts` 会拦。
- 新增注意力来源：`human-attention-service.ts` 要有对应的 `kind`（`shared/human-attention.ts`），状态变化处调用 `notifyHumanAttentionChanged()`（`human-attention-events.ts`），否则客户端不会重取；决策仍必须走原有受保护端点，不要在这里加决策入口。
- 新增外部渠道：`notification-delivery.ts`、`notification-service.ts` 的 `CHANNELS`、用户偏好字段（`notify*` 列）、`NotificationSection.tsx`、`/api/notifications/test-*`。
- 改通知行的保留策略：`NOTIFICATION_RETENTION_*` 常量与 `notification-center-maintenance.ts` 一起看；所有通知读写都按当前用户限定，不能放宽。
- 团队会话的外部提醒与 IM 网关是同一规则的两侧：改 `handleAttention` 的团队分支要对照 [IM 网关](gateway.md) 的 `isTeamSession`。

## 相关
- [钩子](../automation/hooks.md)：`Attention` / `AttentionResolved` 钩子经 `attention-hook-bridge.ts` 消费同一组 `narrator:attention` 事件。
- [聊天与站内消息](chat.md)
- [最近标签页](recent-tabs.md)
- [团队](teams/index.md)
- [IM 网关](gateway.md)
