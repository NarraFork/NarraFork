# NarraFork 统一待处理交互

状态：设计与验收基线。基于 #1056（`bba009256`），开发分支 `feat/session-attention-bar`。本文的要求不代表已经实现；逐条核对结果见文末。

## 1. 目标与边界

用户正在和 Agent 协作，不应为了答一道题先离开聊天。异步只决定 Agent 是否等待。目标是零次点击看到问题、一次点击回答简单问题、在同一工作区完成复杂决策。原有任务中心、授权、执行主体、设备/工作区隔离、历史隐私不变。不新增一套待办数据库、通用批准接口、消息自动发送或站外通知。不开发动态数据源。

- **消息列表（Virtual List）**：提问的原文和主要答题位置。问题、上下文、完整选项、答题控件在对应行默认可见。
- **待处理栏**：同一会话当前一项的可操作视图，原文滚出屏幕后仍可直接作答。不是提示用户再点一次的通知卡。
- **任务中心**：跨会话、跨项目，沿用逐项处理及历史入口，不改变收件人范围。
- **Dockview**：用户主动打开的独立阅读/编辑空间。不是第一步，不为同一问题再建一套状态。

## 2. 会话结构和视觉

```text
消息列表：原始问题可直接回答，随后仍可输出工作进度
待接收的 Agent 消息、发送队列（如有）
‹ 1/3 ›  是否合并 PR #1056？                    [合并] [暂不] [其他] [更多]
Git 工作区栏（如有）
会话状态栏
消息输入框 / 发送控件
```

待处理栏紧邻 Git 栏上方；没有 Git 时位于状态栏上方。无待办、无可见错误时卸载并且不留边距/线条；不能因异步项改变发送条件。不开大面积背景、套娃卡片、固定标题行或技术 ID。沿用主题令牌与中英文，状态不只靠颜色。只读、分享、工作区预览不挂可提交入口；后台面板不主动加载详情。出现新题不抢焦点、不移动阅读位置、不弹出侧栏。

### 2.1 内容决定形态

1. **一行**：目标约 36px。`缓存选哪种？  [Redis] [内存] [其他]`。实际问题优先于短标题。点击明确选项直接提交，不另点确认；其他打开自定义输入而不提交。
2. **两行**：完整题干和选项无法同排时，题干一行，选项在其下；不能靠省略号、悬浮提示或隐藏关键限定来换取一行。
3. **向上展开**：题干、选项说明、多选、补充、自定义、预览或问卷需要更多空间时直接给足内容。最大高度取当前会话可用高度的 35% 和 320px 两者较小值，超出内部滚动，输入与提交可达；不要以浏览器整页宽度判断。鼠标、触控、键盘、中文输入法均可用。布局随容器宽度、字体、语言和缩放变化，不能因此丢草稿或移动正被点击的操作。
4. **用户主动收起**：仅有实质可收起内容时给箭头。保留当前问题、数量、草稿及恢复入口；单行不做空折叠。切换、收起、关闭面板都不是跳过或拒绝。当前题正在可见 Dock 中编辑时底部可简化为导航，切走标签恢复正常作答。

### 2.2 哪些问题能快速回答

须为当前有权作答且已加载权威详情的普通问卷，只有一个单选题，2–4 个明确且互异的选项，无预览、不可省略的解释、额外必填字段、已有未完成的自定义草稿或与当前选择冲突的草稿。不猜测 `header` 代表完整语义；优先显示 `description`，没有时用标题，保留查看上下文入口。不从字符串“是否”“合并”等推导授权。宽度不够可换行；不用字符数作布局断点。不把用户的建议、提交问卷和实际执行操作混成一件事。

- 多选允许增删选择，明确提交。自由文本独立于聊天输入，单行 Enter，多行 Ctrl/Cmd+Enter，IME 组合期和长按不提交。
- 一次请求含多个子题，默认首个未答题，支持前后切换、单选后进下一子题、回退修改和末尾统一提交；子题进度与事项计数分开。完整视图可一次查看所有子题。
- 带预览的方案选择只切换预览，点击采用/提交才发送。选项文字、推荐标记和预览内容须能查看。
- 内置 Canvas 表单保留冻结定义、校验和提交控件，可在原文、展开栏或面板填写。不解析任意 JSX 猜测答案。自定义 Canvas 待答直接激活对应画布，不再套中间抽屉，绑定本次指派和所见内容版本；打开、关闭不是提交。失效时隐藏私有内容并给安全重试。
- 权限、计划、危险确认、反思、明确的项目组件构建授权及可见的会话级大纲决策统一可发现。普通审批仅在完整展示必要信息并使用原受保护组件时允许原地处理；上下文不全、危险操作、计划需要完整审核。计划保留原修改、批准、反馈与反思，反思保留原保护。大纲入口沿用原任务归属、授权与动作；汇报不是决策。绝不恢复组件包自动建议。

## 3. 队列和导航

- 一次一个事项；只有多项才有上一项、下一项及数量按钮，轻量 Popover 选项列表，不在列表中渲染所有表单。仍有游标时用 `N+` 表示下界；有界分页、去重、加载更多和失败重试。只显示本人在当前所属会话有权操作的事项，保留已指派但画布暂不可用的脱敏占位。
- 初始优先级：阻塞项、已有草稿、其他；同级按创建时间从早到晚，最后按稳定 ID。当前选择以 ID 而非数组位置持有。操作、编辑、悬停或提交期间不被刷新、排序、重连、新阻塞项替换；新增阻塞只提示。手动上下项、稍后和切换不产生服务端决定。未处理事项可回看；按原协议跳过/忽略/拒绝才结束。
- 成功后前进到原队列的下一项；最后一项消失后栏卸载。上一个指针连击、按键重复、过期回调不能操作下一项。返回原文只由用户触发，使用已鉴权的消息锚点定位所属会话，展开对应组和卡，滚动并短暂高亮；无可见来源时不猜位置。

## 4. 消息列表与 Dockview

- 异步提问的工具成功只是创建回执。新提问、运行继续或空闲、低 LOD、压缩辅助内容、重进、重连及表单详情晚到均需在对应工具行可见并能作答。明确手动折叠优先；不以摘要或原始 JSON 代替正在等待的题目。不让同名工具、父子会话、历史副本抢占入口。已答变紧凑只读回执，可查看原题和答案，撤回、失效不可提交。旧等待式调用与真正授权沿用原路径。
- 虚拟行沿用纯计算布局与测量缓存，不读 DOM 高度回写列表。按内容预测简单题高度、长表单限高内滚；针对性失效并保持锚点，回收不能丢草稿。
- 桌面使用标准 Dockview `attention` 面板，按宿主和会话复用，不用请求 ID 建多标签。沿用工作区和单会话的拖动、停靠、浮动、尺寸、标题栏与关闭机制；仅显式操作激活，不自动开面板。打开时显示当前项完整背景、题目、选项、补充和必要的受保护操作。切换同步，关闭不改变待办。用户打开的面板在清空后保留“已全部处理”。布局持久化不记录敏感正文/草稿，恢复时重新鉴权。没有 Dock 的手机等环境使用全屏详情，支持系统返回和草稿保留，不在桌面退回专用抽屉。

## 5. 同一决策、同一草稿、一次提交

- 保持服务端权威；页面内同一问题跨列表、待处理栏、Dock 和任务中心共享选择、自定义输入、补充、子题进度、提交锁与错误。展开、滚动、面板尺寸各自独立。关联键覆盖账号和登录代次、所属会话、来源、请求与工具行；有指派/内容版本时也参与绑定。工作区或设备变化不能沿用不匹配的授权；普通问卷的回答不涉及授权，代理切换目录或设备时草稿原样保留。不同窗口同步最终结果，不强制覆写未提交文字。
- 进入提交时捕获确切请求身份及答案快照，立即锁同一事项，不锁聊天。明确成功才清草稿并前进；明确失败保留编辑内容并解释下一步。未知结果先查原回执/状态，不自动重发，仍不确定时给手动核验。其他人已回答、被撤回和本次成功不同，编辑中停留并显示结果，允许在仍有权时复制自己的文字；撤权、换号立即移除敏感信息和控件。
- 复用原问卷、同步等待、权限、计划、反思、大纲、组件构建与 Canvas 的各自提交协议和校验。异步普通问卷按冻结问题 ID，旧同步按约定标题。不能调用普通聊天发送代替提交，也不能因 UI 合并放开权限。

## 6. 数据与性能

复用 `human-attention` 会话投影与已有推送失效机制。列表只有标识、摘要、类型、阻塞、时间及安全导航信息。当前轻量问卷自动取详情，重用已请求数据；其他项仅按需，最多预取下一份轻量详情。大型计划、预览和复杂画布不得为凑数全量加载。按会话做有界投影，不抓全站分页再本地过滤，不为计数扫描整库。详情超限、读取失败、无权和已失效分别处理；后台会话不做无效轮询，不在 Worker 故障时回退主线程。

给代理的指导：简单 A/B 用原生问卷，完整短问句写进 description、清晰短选项写进 header，无需额外解释时不要凑长描述；背景写进 context。复杂决策给出原因、区别、影响和推荐理由。不要新增控制前端行数、像素高度的模型参数。

## 7. 验收清单

每项按实际证据标明通过、部分通过或未验证，区分真实浏览器、隔离夹具、服务端测试和静态核查。不能把未运行的场景计为通过。

|编号|需要验证的行为|
|---|---|
|01|“是否合并 PR”显示完整题干，点选一次回答，不打开面板，不代替执行授权。|
|02|Agent 继续输出大量内容，原题滚出视野仍可在栏中作答。|
|03|阅读历史时新题不跳滚动位置、不抢输入焦点。|
|04|八个待办仅显示当前一个，数量、选择、稍后和前后切换正确。|
|05|填写第二项时新增阻塞审批，不抢走编辑或覆盖内容。|
|06|Virtual List 选择答案，常规 Dockview 同步显示并复用同一面板。|
|07|栏内提交得到确认，原始行显示已答回执。|
|08|窄工作区、中英文、长问题和选项可见可达，不溢出裁剪。|
|09|连续双击只回答一个事项，不误触下一题。|
|10|断网、回执丢失、其他人抢先作答均不误交、不伪造成功。|
|11|账号、会话、工作树切换后不串草稿、旧请求或权限。|
|12|处理完全部待办栏完全消失，手动打开的面板可保留空态。|
|13|关闭 Dockview 不拒绝、不跳过、不丢草稿。|
|14|普通画布不产生组件包建议，显式构建仍需授权。|

## 8. 实施与逐项验收（2026-12-22）

**14 项均在下列隔离环境中通过。** 浏览器使用真实 Chromium 和产品 React 组件，HTTP、WS 事件、账户和工作区由本地夹具提供。单独挂载面板内容的测试不等同于 Dockview；第 06 项另有真实列表与 Dockview 同屏的测试。服务端使用隔离测试数据，无需连接运行中的服务。

|编号|结论|实际操作与可复查证据|
|---|---|---|
|01|通过|[中文单题](frontend/components/narrator/question/SessionAttention.browser.test.ts#L124-L156)直接展示“是否合并 PR #1056？”和选项，点击“合并”只按冻结题 ID 交一次答案。未打开面板、弹窗，未调用批准、拒绝或发消息接口，聊天草稿仍在。|
|02|通过|[真实虚拟列表](frontend/components/narrator/vlist/permission-textarea.browser-fixture.tsx#L836-L875)中将原题滚出并确认卸载，追加 30 条消息后滚到底，原行未挂载时仍可从栏内回答。|
|03|通过|[列表锚点断言](frontend/components/narrator/vlist/permission-textarea.browser.test.ts#L303-L323)验证追加内容及栏出现时阅读位置变化不超过 1px，输入焦点保留；[输入区测试](frontend/components/narrator/NarratorInteractionArea.test.tsx#L217)另查可交互性及栏与 Git 的顺序。|
|04|通过|[八项队列](frontend/components/narrator/question/SessionAttention.browser.test.ts#L159-L194)初始显示 1/8，展开数量选择器仍仅一个编辑器；选第七项、前后切换、稍后、返回，未提交任何决定。|
|05|通过|[阻塞项插入](frontend/components/narrator/question/SessionAttention.browser.test.ts#L196-L219)时总数变为九，第二项仍获焦且已输入的文字不变。|
|06|通过|[同屏联动](frontend/components/narrator/dock/attention-dock.browser.test.ts#L147-L165)从真实 Virtual List 勾选，栏和新打开的标准 Dockview 显示同一选择；再次激活仍仅一块面板、原控件未卸载，列表取消选择后面板随之更新。|
|07|通过|[原行回执](frontend/components/narrator/vlist/permission-textarea.browser.test.ts#L303-L323)：栏提交后回到原文，状态为已答，回执高度小于原表单一半，详情只读。另测[按真实消息和工具行定位](frontend/components/narrator/vlist/permission-textarea.browser-fixture.tsx#L875-L923)，手动折叠可展开高亮，重复工具标识不误跳。|
|08|通过|[窄栏测试](frontend/components/narrator/question/SessionAttention.browser.test.ts#L287-L334)在宽桌面内限制会话为 284px，中英文分别检查题干、长词和选项的文字边界及水平溢出，并实际点击末项。中文短题与八项队列在 680px 宽时均实测为一行、37px 高。|
|09|通过|[真实鼠标双击](frontend/components/narrator/question/SessionAttention.browser.test.ts#L352-L379)及同位置尾击只产生一次回答，换题后立即点击另一位置的“其他”正常打开输入。另有[子题防连击与输入法测试](frontend/components/narrator/question/CompactQuestionEditor.test.tsx#L261)。|
|10|通过|[故障注入](frontend/components/narrator/question/SessionAttention.browser.test.ts#L381-L430)：断网后自动及手动只读核验、不重发；已保存但回执丢失时核对原答卷；他人抢答显示已关闭或变更，不计本人成功。[跨实例审批锁](frontend/components/narrator/question/permission-decision-lock.test.tsx#L52)另测批准、拒绝、计划反思和执行期间卸载重挂。[团队完整问卷](frontend/components/narrator/question/SessionAttention.browser.test.ts#L507-L532)模拟 422：失败仍可编辑，手动关窗重开保留选择，未自动重发，点击重试成功后才自动关闭。|
|11|通过|[复用相同请求 ID](frontend/components/narrator/question/SessionAttention.browser.test.ts#L463-L484)，分别切换账号和会话身份，选择与自定义草稿不串用；切换工作区时普通问卷的草稿、输入框和焦点保留；[Dock 重新鉴权](frontend/components/narrator/dock/attention-dock.browser.test.ts#L319)及[工作区授权失效](server/services/gen-ui/kit-service.test.ts#L158)分别验证旧权限不能沿用。[同一审批切账号或工作区](frontend/components/narrator/question/SessionAttention.browser.test.ts#L486-L505)时两边均有权操作，后一身份不能看到前者反馈；[迟到的成功回执](frontend/components/narrator/HumanAttentionInbox.test.tsx#L1717-L1734)不删除新编辑。|
|12|通过|[最后一项的延迟回执](frontend/components/narrator/question/SessionAttention.browser.test.ts#L221-L285)确认后栏消失，[收起后从完整表单提交](frontend/components/narrator/question/SessionAttention.browser.test.ts#L336-L351)也会卸载栏；[Workspace](frontend/components/narrator/dock/attention-dock.browser.test.ts#L289-L317)保留手动打开的空面板。|
|13|通过|[真实 Dockview](frontend/components/narrator/dock/attention-dock.browser.test.ts#L166-L216)切主子会话、合并标签和点击标题栏关闭，已勾选草稿仍在，布局未保存私有正文；[跨入口测试](frontend/components/narrator/question/SessionAttention.browser.test.ts#L221-L254)另断言关闭、重开均不提交。|
|14|通过|[组件包运行时](server/services/gen-ui/kit-runtime.test.ts#L287-L390)验证普通画布、未构建及过期包均不主动提示，未确认不构建；[浏览器](frontend/components/gen-ui/inline.browser.test.ts#L226-L263)验证显式请求才出现独立授权，预览高度和已有输入不变；[会话投影](server/services/__tests__/human-attention-service.test.ts#L447)不把它当普通审批。|

### 其他核对与边界

- 首轮限定回归为 39 文件、846 项通过；这是当时的结果，不与第 9 节复核重复计数。浏览器组还覆盖[无 Dock 的全屏与路由返回](frontend/components/notifications/NotificationCenter.browser.test.ts#L121-L149)。
- [可见问卷批读](server/routes/__tests__/async-question-lifecycle.test.ts#L164)按实际工具行精确取摘要，每批最多 32 个，不取问题快照或自动翻完历史。[大纲投影](server/services/outline/__tests__/questions.test.ts#L1032-L1200)覆盖跨过全局前 100 项后的单卡鉴权、50 组分层批读、取消与 Worker 故障。无法完整核验或混合归属的问题组不进入会话栏；SQLite 的待确认变更排序仍可能在只读 Worker 内扫描匹配记录，受 2 秒预算约束，不回退主线程。
- [续页隔离](server/services/__tests__/human-attention-service.test.ts#L551-L592)：两个会话分区各自兼容旧客户端，但不能交换游标；[大纲组归属](server/services/outline/__tests__/questions.test.ts#L288)在全局与会话两条路径都不取跨空间父块标题。
- 首轮类型、lint、格式、主题令牌、国际化、知识树与差异检查通过。主题检查仍有 50 条字号警告；国际化两种语言覆盖率均为 100%，仍有测试目录和中文额外键警告。知识树 168 个节点通过校验，`affected HEAD` 未报未覆盖的源码文件。
- 未运行全仓测试、真实 PostgreSQL、实体手机、多台设备或生产 HTTP/WS 端到端联调；故障、身份切换及并发由夹具模拟。没有执行示例中的 PR 合并、发送真实通知或重启运行中的服务。

## 9. 评审修复复核（2026-12-22）

| 边界 | 复核内容 |
| --- | --- |
| 远程前端 | [远程替代测试](frontend/remote/plugin-boundary.test.tsx)和真实远程 Vite 内存构建均通过。会话栏、组件包入口参与构建，原生 `components/gen-ui/` 模块为 0；不支持的授权只显示不可操作提示。 |
| 同一审批 | [同屏三入口](frontend/components/narrator/HumanAttentionInbox.test.tsx#L1634)和[真实浏览器](frontend/components/narrator/question/SessionAttention.browser.test.ts#L605-L658)检查修改稿实时同步、批准期间原文不能拒绝、`updatedPlan` 准确。锁限同页同一 QueryClient；跨设备仍由服务端原端点裁决。 |
| 登录与工作区 | [首次缓存、真实切换及刷新](frontend/components/narrator/question/SessionAttention.browser.test.ts#L534-L602)：首次加载保持选择和提交锁，独立面板响应工作区事件；同登录刷新保留草稿，同账号重新登录不复活旧稿。 |
| 问卷推送与只读 | [首读竞态与重连](frontend/components/narrator/useNarratorAsyncQuestionSlots.test.tsx#L131-L277)保留批内其他行，[会话栏首次空页](frontend/components/narrator/HumanAttentionInbox.test.tsx#L2426)与原文首读均不能覆盖新推送；可读不可写仍有回执，不授予答题权。 |
| 计划高度 | [真实列表几何](frontend/components/narrator/vlist/outline-plan-tree.browser.test.ts#L553-L636)覆盖桌面和手机宽度、编辑及恢复、完成、重置、反馈换行、长稿 420px 上限，原位改字距字号时按钮 1→2→1 行且保持底部锚点。[完整大纲](frontend/components/narrator/vlist/vlist-tool-detail-height.test.ts#L385)不因截断的兄弟字段锁死旧高度。普通长问卷仍有内部滚动，不是此项修复内容。 |
| 组件包与表单回执 | [组件包先移除后确认](frontend/components/narrator/question/SessionAttention.browser.test.ts#L660-L678)只发一次授权；[内置表单丢回执](frontend/components/gen-ui/GenUiRequestCard.test.tsx#L678)显示脱敏提示，仅 GET 核验，区分本人、他人和撤权。[B 先被移除](frontend/components/narrator/HumanAttentionInbox.test.tsx#L1114)后，直接确认和手动核验成功均转到 C。 |
| 面板与定位 | [真实 Dockview 与列表](frontend/components/narrator/dock/attention-dock.browser.test.ts#L217-L288)覆盖同组切签延迟重新鉴权、隐藏不抓列表、主子会话同消息第二个工具、Workspace 离开导演模式冷挂载。 |
| 大纲及预算 | [会话第 51 组](server/services/outline/__tests__/questions.test.ts#L1032)可达，混合组仍不进会话；[历史过多和普通兄弟过宽](server/services/outline/__tests__/questions.test.ts#L310-L373)不再导致全局卡误报不存在。[预算与取消](server/services/outline/__tests__/questions.test.ts#L1133-L1192)向下传递，[已读阻塞项](server/services/__tests__/human-attention-service.test.ts#L1202)可在大纲耗尽本页预算时安全续读。 |

本轮限定回归按文件去重：前端和共享层 31 文件 784 项，服务端 10 文件 186 项，Chromium 7 文件 136 项，共 **48 文件、1,106 项通过，0 失败**。补测中另复现并修复了待处理栏首次空页覆盖变更推送的问题；对应复跑不重复计数。

类型、lint、格式、差异、主题令牌及国际化检查通过；保留既有 50 条字号警告、测试目录与中文额外键警告。知识树 168 节点校验通过，30 个受影响节点的版本与 HEAD 一致，无遗漏的源码锚点。远程构建使用 `write:false`，未发布制品。未运行全仓测试、真实 PostgreSQL、生产服务或实体手机、多设备联调。
