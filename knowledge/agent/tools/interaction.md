---
id: agent.tools.interaction
title: 与人交互的工具
summary: Notification、Send、ShareFile、Artifact、Canvas（旧名 GenUI）、画布交互与异步决策。
anchors:
  - server/lib/agent/tools/notification.ts
  - server/lib/agent/tools/send.ts
  - server/lib/agent/tools/share-file.ts
  - server/lib/agent/tools/gen-ui.ts
  - server/lib/agent/tools/artifact.ts
  - server/lib/agent/tools/artifact.test.ts
  - server/services/artifact-tool.ts
  - server/services/tool-workspace-fence.ts
  - shared/artifact-tool.ts
  - server/services/notification-service.ts
  - server/services/bot-chat.ts
  - frontend/components/gen-ui/
  - frontend/components/narrator/question/SessionKitAttention.tsx
  - server/services/human-attention-service.ts#sessionPage
  - server/routes/gen-ui.ts
  - server/lib/validators/gen-ui.ts
  - server/services/agent-communication.ts
  - server/services/gen-ui/
  - server/services/legacy-send-await.ts
  - shared/communication-tool.ts
  - shared/canvas.ts
  - shared/gen-ui-canvas-runtime.ts
  - shared/gen-ui-files.ts
  - frontend/lib/trace-row-title.ts
  - server/services/gen-ui/canvas.browser.test.ts
  - shared/gen-ui-kit.ts
  - shared/gen-ui-markup.ts
  - shared/gen-ui-preview-shell.ts
  - shared/gen-ui-public.ts
  - shared/gen-ui-request.ts
  - server/services/__tests__/gen-ui-input-request.test.ts
  - shared/gen-ui-tool-policy.ts
keywords:
  - Send
  - Notification
  - ShareFile
  - Artifact
  - nf-artifact
  - Canvas
  - GenUI
  - Bot 聊天
  - Send({ user })
  - sendNarratorMessageToUser
  - show_to_user
  - 钉钉
  - 飞书
  - 临时下载链接
  - kit.json
  - .narrafork/gen_ui
  - render
  - kit_build
  - parent 选择器
  - send_await
status: draft
verified_at: 543f951a03f235d6829c4366b923e11e7a87346f
---
# 与人交互的工具

让 Agent 把东西递给人：站外通知、给人或子代理发消息、临时下载链接、会话内渲染界面。Send 属于 core，另四个是可选工具（`tools/index.ts:OPTIONAL_TOOLS`：ShareFile、Artifact、Canvas、Notification）。

## 关键规则
- Send 的会话目标与用户目标互斥。`user` 为非空用户名时，不能与代理目标、`task`、`resolve`、`doInterrupt`、`resume` 或 `model` 混用。收件人按用户名精确匹配优先，其次唯一的不区分大小写匹配，容许前导 `@`。
- `resolve` 也接受定时任务派给本会话的运行 ID：正文记进那次运行，不进任何会话的收件箱（`agent-communication.ts:answerScheduledRun`，见[定时任务](../../automation/scheduled.md)）。
- Send 的 `task`、`resolve`、`user` 为空或只有空白时当作没填（模型常把可选字符串填成 `""`），投递与自动放行都经 `shared/communication-tool.ts:givenSendText` 判断。`task` 和 `resolve` 都有内容、`resolve` 带了目标、任务 ID 不属于本会话、`task` 超过 256 KiB 时整次拒发；报错写明没有发出、每种意图该保留和去掉哪些参数、改好后再次调用。
- Bot 发给人的消息写入其与收件人的聊天（最多 32000 字符）。普通子代理只能给有权读取本会话的人发单向站内通知（最多 512 个 UTF-16 代码单元；超长拒发，不截断）；对方可在通知中心直接读全文，也可打开来源会话。不创建聊天室、不触发站外通知，也不等待回复。普通主会话不能使用用户目标。
- `show_to_user` 只改变代理间消息在概览里的展示（折叠成一行 vs 展开），不影响送达与权限；对 `Send({user})` 忽略。
- Notification：`list_channels` 查询某个确切用户的钉钉/飞书渠道状态，`send` 主动发送；必须恰好给 `user_id` 或 `username` 之一，不能枚举用户；`title` ≤120、`message` ≤4000，`channels` 最多 2 个且去重，选中但不可用的渠道不发送也不改投。只读或严格计划模式、或叙述者已不存在时拒绝发送（`NotificationSendForbiddenError`，`notification-service.ts:assertNotificationSendAllowed` 每次发送都重读叙述者当前模式）；查用户、叙述者与偏好都在读 Worker 上（`worker-required`），Worker 不可用时发送失败，不回主线程；其他错误统一返回通用文案，避免泄露查询或 webhook 地址。
- ShareFile：生成临时下载链接，默认有效期取 `settings.shares.defaultExpiryHours`，缺省 24 小时；目录自动打成 .tar.gz，单文件可选 gzip，传路径数组则打成 .zip（最多 128 个来源）。归档子进程有 5 分钟硬超时和 8KB 的 stderr 上限（`share-file.ts:runArchiver`）；分享前对来源做隐私扫描（`assertRecordingShareSource`，5 秒期限）；`preview: true` 让聊天卡片内联预览；没传 `preview` 时，未压缩的单个图片默认预览，其他情况默认不预览，传 `false` 则不预览。链接任何持有 URL 的人都能访问。
- Artifact：把做好的文件存进[产物页](../../collaboration/sharing.md)，和 Canvas 是两个工具。`save` 收录工作区里的一个文件，同一路径再存就是更新；带齐 `artifactId` 与 `handoffId` 则写回用户交接的原件。`update` 只改本会话树内产物的标题、说明和用途。`read` 只读用户交接的版本。`list` 按标题查找，范围是本会话树，加上同一项目、同一所有者、当前用户能写的会话，只给标题、类型、时间和链接，不给内容。`isArtifactReadAction` 只放行 `read` 和 `list`，其余在只读、计划和评审会话里拒绝，执行时还会再查一次。
- Artifact 的 `save` 只接受工作区内的文件，唯一例外是 ImageGen 存在上传目录里的图片（`artifacts.ts:generatedImage`）：文件名要符合生成图的写法，所属会话要在同一会话树，不跟随符号链接。这类路径总在本机执行，即使会话的工作区在别的设备上。ShareFile 给的是临时下载链接，不进产物页。
- `save`、`update` 和 `list` 返回 `[标题](nf-artifact://open?id=…)`。`shared/artifact-tool.ts:parseArtifactHref` 只认这一种写法；`MarkdownLink` 仅在 `ArtifactLinkContext` 有值（可交互的会话）时把它变成链接，点开由消息列表外层的 `ArtifactLinkHost` 弹出预览，新标签页走 `/artifacts?open=<id>`。链接只是地址，能不能看由服务端判断；分享出去的会话里只是普通文字。画布在 `list` 里仍给 `nf-canvas` 链接。
- Artifact 和 Canvas 都用 `tool-workspace-fence.ts:freezeToolWorkspace` 固定本次调用的工作区、设备和权限，并在每次等待后和写入前复查。
- Canvas：动作 `render`（以类 JSX 的“数据”渲染 Mantine/HTML，非代码；`bind` 保存控件状态，`sendPrompt`/`submit`/`openLink` 是唯一的回传手势，`wait:true` 时调用挂起直到提交、明确结束、超时或中止）、`request`（持久异步表单）、`create` + `show`（完整 React 应用，目录在 `GEN_UI_DIRECTORY`）、`inspect`、`kit_build`、`kit_status`。各动作的参数组合在入参校验里强制（`gen-ui.ts`）。人这一侧的路由（`routes/gen-ui.ts`）要会话写权限；查看或提交 `request`、回答 `wait:true` 的表单（`POST /:id/gen-ui/form/:toolUseId?toolCallId=…`，让挂起的调用继续）与批准构建 kit（`kit/approve`，唤醒会话）算驱动会话，`authorize(c, id, "drive")` 对团队协调者另要项目写权限（403 `TEAM_COORDINATOR_PROJECT_WRITE_REQUIRED`，见[团队与成员](../../collaboration/teams/records.md)）；读 kit、取 bundle、驳回 kit 请求不受此限。这组路由挂在 `narratorRoutes` 之前，不经它的通用门。
- 工具说明开头、`create` 和 `kit_status` 共用 `GEN_UI_KIT_GUIDANCE`：不要主动建议组件包；仅在用户明确要求按当前项目做原型时，自行判断是否需要真实组件，优先复用已有包。`create`、`show`、`render` 和 `kit_status` 不创建或附带构建请求，即使项目有 `package.json`、组件包未构建或已过期。
- 只有显式 `kit_build` 才申请构建。`kit.ts:validateKitPaths` 在请求授权前及构建重新读取清单后都校验 Vite 根目录、组件、样式和 setup 的路径。清单无效不新建请求，也不改动已有批准：批准后才写坏清单时，回执说明原因和批准仍有效，不说「没有请求构建」。已有可用包仍按原签名校验。请求按会话和工作区复用，用户在原工具卡或会话待办中确认后宿主才可运行项目 Vite，构建成功后消耗授权。
- `kit-requests.ts:getSessionKitAttention` 只把当前会话、当前工作区的待确认请求作为非阻塞 `kit:` 项放进[会话待办栏](../../narrator/questions-plan.md)，不进全局收件箱或问卷表。请求在进程内保留 24 小时，最多 2000 条；新增、结束或到期会通知待办刷新。批准和暂不构建都由 `kit-service.ts` 重新核对当前工作区的请求 ID，不走通用工具审批。
- 组件包确认由 `kit-client.ts` 共享同一请求锁。读取返回 403 时只显示一行说明，不报错也不给重试，会话权限变化后才重读；请求已不在时写「已处理或已失效」，因为看不出是哪一种。若审批卡因列表先刷新而卸载，保留原请求的结果回调到完成；不把卸载、其他人处理或 GET 看不到请求当作本人批准。内置表单结果未知时只显示脱敏核验入口，不允许重发 POST。
- `SessionKitAttention` 和原工具卡复用 `KitNoticeBar`。`kit-client.ts:watchKitRequest` 按账号、登录代次、会话和请求 ID 共享概览及提交锁，提交期间卸载也不释放锁。新请求不沿用旧预览的空概览，结果不明时只重读，不自动重发。服务端并发批准只投递一次；投递中给读者仍显示待确认，失败恢复原请求和原到期时间。

- Canvas 文件预览按原目录读取**当前文件**，不是历史快照。本地建仓前的引用只接受同根建仓或能核实 Git 公共目录的同仓工作树；不跨设备或按同名目录猜测。原路径及依赖仍需通过当前 Read 权限与规范路径校验，返回前复查工作区和设备代次。没有结果引用时，只允许本会话、非历史副本的运行中 `render({path})` 在原执行设备和 cwd 解析。
- `knowledge/` 里的画布没有工具调用，由 `GET /:id/gen-ui/knowledge?deviceId=&path=` 按路径打开，这是唯一接受路径的预览路由。`live-reference.ts:resolveKnowledgeCanvas` 只接受会话当前设备、当前工作区根的 `knowledge/` 子目录（别处 403，换设备 409），其余校验与文件预览相同：会话写权限、逐文件 Read 权限、拒绝符号链接。它只展示：`previewOnly`，不发布产物，不注册跨会话重载，会话动作不可用。Canvas 工具的 `show`/`render` 仍只接受 `.narrafork/gen_ui`。
- `createIsolatedHtmlPage` 用同一层离线父文档显示普通 HTML：无网络、无宿主通道；页内 `#锚点` 由注入脚本滚动，其他链接点了不跳转。
- 文件卡的项目组件库与源码取自同一个根。签名对应旧工作区时，`preview.ts` 随该次预览返回验签、核对过内容哈希的 `kit.bundle`，不放入编译缓存；`preview-loader.ts` 校验大小和哈希匹配，不去当前工作区取替代品。普通预览仍按需请求当前 kit。
- `GenUICard` 可在会话侧栏或[独立窗口](../../frontend/panels.md)打开。`preview-target.ts` 按登录身份、代次、画布、打开会话与待答批次隔离草稿，旧卡兼容可见调用标识。文件应用只恢复主动交给 `genUI.persist` 的草稿，新窗口不复制原页面的草稿。
- 工具名是 `Canvas`，旧名 `GenUI`。改名时没有改写旧数据，历史调用、块和设置里仍可能是 `GenUI`：读取处一律用 `gen-ui-tool-policy.ts` 的 `isCanvasToolName` 或 `CANVAS_TOOL_NAMES_SQL` 两个名字都认，新写入只用 `CANVAS_TOOL_NAME`；公开分享和导出漏认旧名就会泄露画布内容。设置里的旧名由 `tool-name.ts:canonicalizeToolName` 对照（见[工具体系](index.md)）。目录 `.narrafork/gen_ui`、例程键 `gen_ui` 和内部文件名不变。`show` 默认 `display: panel`，只有当前有焦点的会话收到新成功回执才会主动打开；`link` 仅展示链接，`inline` 和旧文件卡保留按可见性加载。`create` 只写模板。`preview-updates.ts` 仅对匹配设备与规范目录或同级 kit 的写入重载，忽略无目标的全局工具完成帧；隐藏视图延后刷新，权限失效不延后；`preview-loader.ts` 控制预览并发、重试和取消。
- 非等待的 `show`/`render` 在只读会话或快照存储临时不可用时返回 `previewOnly` 私有预览，不能借用旧资源、开题或写回。明确交接、权限撤销、取消或构建错误不能降级。发布到[产物页](../../collaboration/sharing.md)成功才返回 `nf-canvas://open?id=…` 和可信 `genUi.canvasId`（内联标记为 `genUiInline.canvasId`）。永久 ID 是 `artifacts.id`；`canvas-identity.ts` 仅用根会话、设备、工作区和规范目录定位同一文件应用，或为一次性标记定位来源。旧链接的会话、工具使用及工具行三元组只能作为来源证据，不能代替权限。旧卡展开前通过 `canvas-view` 解析资源；私有文件预览也可在 200 返回 `canvasId`、304 返回 `X-Canvas-Id`，旧帧可补身份，不能换到另一资源。写回用户交接的画布要在 `show`/`render` 带齐 `artifactId` 与 `handoffId`，读取交接内容和处理普通文件都用 Artifact 工具；以前的 `artifact` 动作已删除，再调用会报错并说明改用什么。权限闸按完整入参区分展示与写回，失败不改存副本。
- `request({canvas:链接})` 引用已展示的文件应用，不复制问题或选项。提交绑定 `requestId`、`assignmentVersion` 和实际所见的 `contentVersion`，不可转投下一题或普通聊天。`target` 只控制普通消息去向。`canvas.sendPrompt` 仅在来源、打开会话和收件人一致时直接发送，跨会话由宿主确认实际目标和文字，除非画布所属会话的所有者是当前用户且该用户打开了[直接执行](canvas-data.md)。收件人可以在画布的会话树之外，入队时用 `assertCanvasMessageTx`（PostgreSQL 为 `assertCanvasAccessPg` 的 `anyTree`）复查用户能驱动来源和目标两端；打开视图、开题和答题仍限同一棵树。以 `canvasOrigin` 保留来源给模型和界面；只接收普通文字，不解释为斜杠命令。等待式文件应用的 `submit`、`Form` 和 `sendPrompt` 都经原工具行确认并回传，不发送普通消息。视图重挂后按账号、会话、画布和待答批次恢复页面内提交锁和结果。内联标记卡片的 `sendPrompt` 和非等待 `submit` 使用同一来源校验；未完成或无永久 ID 的标记卡片不能直发聊天。
- `createIsolatedAppShell` 的独立父文档限制子文档导航。新 `canvas` API 只通过启动时建立的私有消息端口转发真实点击，供自定义操作及 `Form` / `FloatingForm` 使用。旧 `genUI` 回传和外链仍需确认。公开产物和检查预览禁用会话组件与动作；公开会话转录仍为静态。
- 文件应用与普通标记不是同一资源策略。`kit_status`、`kit_build` 成功回执、`create` 和 `show` 明确文件应用应自带数据和资源，不依赖联网。已存在的 kit 如果实际触发外部资源限制，只向当前视图转发一次受限标记，标题显示「离线预览」，不显示或转发 URL，不挤占应用区域。刷新重新判断；正常加载不显示。
- 新的内置表单走 `Canvas({action:"request",title,context,source,size?})`：`request-definition.ts` 严格解析内置控件、绑定及提交按钮，拒绝未知字段、超限、重复、选项不匹配及非 submit 动作。不接受文件、项目 kit、wait。`input-request.ts` 核对提问权限、真实执行行与当前主体，冻结定义并立即返回 requestId 和状态，**不是答案**。独立工作可继续，答复由[异步问题链路](../../narrator/questions-plan.md)送达。同一调用重放返回原 ID 和当前状态；以 `Question` 查询、撤回或确认处理，不要重复发问。
- 内置表单的工具卡和待办入口在同一页面按登录代次、账号、会话、请求和工具行共享读取与提交锁，最后一张卡卸载也要等提交核验结束。`shared-state.ts:requestDraftKey` 另按鉴权后详情里的 `toolUseId`、责任代次和修订隔离草稿；待办摘要不能授权显示内容。请求确认不可用时清除草稿，另一窗口先答时仍获授权者可复制本页原有文字。
- 答复以服务端确认的提交 ID 为准。回执丢失时只重读状态，仍不确定则只提供核验入口，不再显示可提交的旧表单。如果另一个提交已经答完，当前页面显示本次提交未生效，在解除提交锁前单独通知收件箱，不推进处理数；同一回执刷新后仍保留提示，回退重开不沿用。双页并发与丢失回执由 `gen-ui-input-request.test.ts` 覆盖：只观察 POST 之后的核验 GET，按 SQLite 中胜出的提交 ID 断言两个页面各自可见的结果，不依赖卸载后浏览器还保留响应体。
- 答复属于共享会话，但在匿名分享、Markdown/JSON 和 CLI 导出中与工具卡一样静态化。`gen-ui/receipt.ts` 识别结构标记、答复或事件消息索引及旧档的精确请求 ID，不依赖标题、字段名或用户正文。管理员原始备份另见[数据迁移](../../data/portability.md)。
- 兼容的 `render({wait:true})` 仍在内存等候。提交和明确结束共用登录代次、会话、`toolUseId`、`toolCallId` 的在途和已答判定。缺行 ID 返回 400 而非 409，避免旧页面将回答改发聊天。项目组件包和文件应用都须先经宿主确认实际回答。收起不作答，失败不转聊天。

## 从哪读起
- `server/lib/agent/tools/send.ts`、`server/services/bot-chat.ts`
- `server/services/notification-service.ts`
- `server/lib/agent/tools/share-file.ts`
- `server/lib/agent/tools/gen-ui.ts`
- 测试：`tools/__tests__/send-navigation.test.ts`、`share-file-archiver.test.ts`
- `server/services/agent-communication.ts`：给子代理发消息的服务端实现（`resolveSubagentTargets` 解析 `id/ids/name/names` 与别名，`sendSubagentMessageDetailed` 投递并返回每个目标的送达结果）。可解析集合是仍可寻址的成员（`idle` / `working` / `waiting`）；已归档别名不是 Send 的目标。归档和取消归档只解析调用者自己的子代理：归档看可寻址成员，取消归档只看已归档成员，精确 id 优先，同名历史候选报错。选择器查询先按状态过滤再限行。取消归档后只给真正的团队成员重新登记别名，已占用的名字留给当前的活成员，并在同一笔写入里改掉它拥有的 agent 任务别名；主会话分叉不写子代理别名。TeamStatus 的 `file_changes` 能按精确 id 找到已归档成员，被复用的名字保持歧义，只在汇报团队里查；团队外的精确 id 与不存在的会话同一句回复，不带标题。`resolveContextBriefTarget` 解析 ContextBrief 的目标（异步只读简报，规则见[上下文与压缩](../../narrator/context.md)）：每个目标都过 `assertCommunicationReadAuthorized`，拆组后的子代理用 `parent`/`main` 也读不到原父会话，而 Send 的父级路径过 `assertCommunicationSendAuthorized`；不可读与不存在同一句回复。恰有一个持久别名等于选择器时，投递压过另一个成员的标题 slug。Send 自动放行和投递解析同一个目标。一次发送里精确 id 指向已归档成员时，只把这一位记为失败，其余目标仍送达；这一位不进入中断、恢复或换模型的整单预检，预检只覆盖仍会送达的目标。若投递时它已恢复为可寻址，而这些控制还在这次调用里，就按投递时的状态补做 steer 授权，没有授权就不写消息、也不中断或恢复。复用的名字仍只解析可寻址成员。父级选择器 `parent`、`main`、`@parent`、`@main`（不区分大小写、先于同级别名解析）在 `shared/communication-tool.ts`，同一文件的 `isCommunicationTool` 把 `Send` 与 `TeamStatus` 的 `send`/`broadcast` 动作认作「通信」，供送达回执与交接去重使用。`awaitAgentResultDetailed` / `waitForSubagentResult` 是已退役的入口，直接拒绝读取，不解析目标。会话间通过 `Send` 显式传递结果。
- `server/services/legacy-send-await.ts`：已退役的 `Send({ await: true })`。Send 不再等待，对方用自己的 Send 回复，作为普通消息唤醒请求者；旧进程在计划内更新时可能留下 `send_await` 检查点，恢复只按检查点记录的结果收尾，不重新发送消息。
- Canvas 共享约定（`shared/gen-ui-*.ts`）：UI 源文件是普通工作区文件，目录 `.narrafork/gen_ui`，入口 `App.tsx`（`gen-ui-files.ts`）；组件库 kit 在 `.narrafork/gen_ui/kit`，由 `kit.json` 声明、宿主生成入口与 Vite 配置并构建，浏览器只看到宿主签收过的 `dist/`（`gen-ui-kit.ts`，清单 ≤256KiB、组件 ≤200）；`render` 的标记是数据而非代码（`gen-ui-markup.ts`）；预览壳（`gen-ui-preview-shell.ts`）；公开转录与可移植导出里 Canvas 和 Artifact 卡片是静态的（`artifact-tool.ts:isPrivateCardToolName`），预览引用不授予对活资源的访问（`gen-ui-public.ts`）；权限闸用无依赖的动作表（`gen-ui-tool-policy.ts`）。

- `gen-ui-canvas-runtime.ts` 中，`Form` 使用 `sendPrompt` 或 `fillPrompt` 时先计算合并后的文字长度，超过 2000 字符在表单内提示，不能截断后发送；结构化提交保留单字段与整体大小限制。标记卡片的普通文字与提交说明最多向宿主多传一个字符，以便宿主识别超限而不是发送前缀。
- 画布开题事务成功后只向来源发送带永久 ID 的 `canvas_request_changed`，不带题目、答题人或请求号。来源暂不可访问时，仍被指派且能访问提问会话的用户保留 `canvasUnavailable` 待办，不下发来源坐标、摘要和可操作权限。

## 改它时
- Canvas 内置预览复用宿主的 Mantine 10 主题与原生颜色变量，项目组件包的 `Setup` 独立；不要在预览里加旧版颜色解析器。动态深浅色、内嵌和独立窗口由 `components/gen-ui/` 下的浏览器测试覆盖。
- 给 Send 加目标选择方式：改 `send.ts` 的参数与 `agent-communication.ts:resolveSubagentTargets`；`user` 模式只给 Bot 叙述者，不能与代理目标、`resume`、`model` 同用，要保持。新增通信类工具/动作要加进 `isCommunicationTool`，否则送达回执与交接去重会漏。
- 改 Notification：渠道发送失败不得改投其他渠道，错误统一返回通用文案；校验在工具层与 `notification-service.ts`，见 `tests/server/services/notification-tool-registration.test.ts`。
- 改 ShareFile：归档子进程保持 5 分钟硬超时与 stderr 上限，分享前的隐私扫描不能去掉；测试 `share-file-archiver.test.ts`。
- 改 Artifact：新增动作要同时改 `shared/artifact-tool.ts` 的动作表与 `isArtifactReadAction`、`artifact.ts` 的参数表和执行分支；测试 `artifact.test.ts`。
- 改 Canvas：新增动作要同时改 `gen-ui-tool-policy.ts` 的动作表（权限闸只依赖它）、`gen-ui.ts` 的参数组合校验与 `routes/gen-ui.ts`；公开转录里卡片必须保持静态。
- 编译器只需要内置运行时的导出名，记录在 `builtin-exports.ts`，由 `scripts/generate-gen-ui-exports.ts` 生成；不要在服务端导入 Mantine 来取名字，那会让它的全部代码留在主线程。升级 React 或 Mantine 后重新生成，`compiler.test.ts` 会比对。
- `compiler.ts` 和 `inspection-runtime.ts` 都可独立编译。`files.ts` 只放不依赖宿主服务的文件校验；涉及 Git 和会话工作区的历史定位放在 `preview.ts`，避免独立二进制也要打包服务端插件。
- 测试：`tools/__tests__/send-navigation.test.ts`、`send-*`、`services/gen-ui/` 下的单测。

## 相关
- [子代理](../subagents.md)
- [工具体系](index.md)
