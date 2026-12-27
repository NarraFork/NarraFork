---
id: agent.tools.workflow
title: 流程与协作工具
summary: 计划模式、定时任务、技能、知识包、团队、worktree 与设备切换、回忆、生图。
anchors:
  - server/lib/agent/tools/plan-mode.ts
  - server/lib/agent/tools/scheduled-task.ts
  - server/lib/agent/tools/scheduled-task-actions.ts
  - server/lib/agent/tools/skill.ts
  - server/lib/agent/tools/pack.ts
  - server/lib/agent/tools/team.ts
  - server/lib/agent/tools/worktree.ts
  - server/lib/agent/tools/switch-device.ts
  - server/lib/agent/tools/recall.ts
  - server/lib/agent/tools/recall-schema.ts
  - server/lib/agent/tools/recall-dialogue.ts
  - server/lib/agent/tools/recall-quotes.ts
  - server/lib/agent/tools/__tests__/recall.test.ts
  - server/lib/agent/tools/__tests__/recall-quotes.test.ts
  - server/lib/db-worker/recall-dialogue-query.ts
  - tests/server/services/recall-dialogue-reader.test.ts
  - tests/server/services/recall-workflow.test.ts
  - tests/server/services/recall-tool-page.test.ts
  - server/lib/agent/tools/__tests__/recall-schema.test.ts
  - server/lib/recall-contract.ts
  - server/services/search/recall-store.ts
  - server/lib/db-worker/recall-reader.ts
  - server/lib/db-worker/recall-conversation-query.ts
  - server/lib/db-worker/recall-tool-call-query.ts
  - server/lib/db-worker/recall-tool-page.ts
  - server/lib/db-worker/recall-effective-refs.ts
  - server/lib/db-worker/recall-pg-message-reader.ts
  - server/lib/db-worker/recall-pg-projection-client.ts
  - server/lib/db-worker/recall-pg-projection.ts
  - server/lib/db-worker/recall-pg-projection-worker.ts
  - server/lib/db-worker/recall-sender.ts
  - server/lib/agent/tools/image-gen.ts
  - server/services/narrator-permission.ts
  - server/lib/agent/image-generation-api.ts
  - server/lib/agent/image-generation-response-protocol.ts
  - server/lib/agent/image-generation-response-worker.ts
  - server/lib/agent/image-generation-response.ts
  - server/lib/agent/image-generation.ts
  - server/lib/agent/recall-tool-summary.ts
  - server/lib/agent/tools/switch-working-directory.ts
  - server/lib/agent/tools/working-directory-recovery.ts
  - server/lib/validators/workspace-context.ts
keywords:
  - EnterPlanMode
  - ExitPlanMode
  - ScheduledTask
  - Skill
  - PackActivate
  - Team
  - CreateWorktree
  - AttachWorktree
  - RemoveWorktree
  - SwitchDevice
  - SwitchWorkingDirectory
  - Recall
  - ImageGen
  - 计划模式
  - 生图
  - 定时任务
  - worktree
  - expectedRevision
  - missing_working_directory
status: draft
verified_at: 4d41f07e864539c84d0d79a8977802036a2be01f
---
# 流程与协作工具

让会话自己组织工作的工具：先规划再动手、定时或委派、加载技能与资源包、换目录和设备、回看历史、生成图片。它们大多不碰文件，权限判定集中在 `services/narrator-permission.ts`，不在工具文件里。

## 关键规则
- 计划模式（`plan-mode.ts`）：`EnterPlanMode` 带可选 `plan_name`，计划文件落在工作目录 `.narrafork/plans/`（`lib/plan-file-path.ts:PLAN_DIR_REL`）；outline 会话改在会话空间里建或恢复计划根，不写文件（`services/outline-plan-mode`）。
- `ExitPlanMode` 必填 `mode`：`inline`、`file`、`outline`。声明 `inline` 却无正文即报错，不会去读计划文件；`inline` 还要 `settings.agent.planModeAllowInlinePlan` 开启，内容像路径引用也不算正文。严格计划模式下已有计划文件时拒绝 inline 提交；只有宽松计划模式才采用 `plan_file_path`。缺 `mode` 的旧调用退回按字段推断（`narrator-permission.ts:resolveExitPlanModeInputWithBackend`）。`allowedPrompts` 已退役，不授予任何权限。执行前的 `finalPermissionSettings` 针对 `ExitPlanMode` 核对 inline 开关、计划反思自动批准与自动压缩开关。`ExitPlanMode` 挂在审批卡上等人时还可按需触发计划反思，由权限层处理（`narrator-permission.ts:reflectPendingExitPlanMode`，见 [反思门](../../security/tool-permissions/reflection.md)）。
- `ScheduledTask`：actions 为 list/get/create/update/enable/disable/delete/run_now/runs，`runs` 单页最多 50 条、默认 10，带每次运行的状态和交回的结果；`run_now` 派出后立即返回，状态是 `running`；create 必填 name/cronExpr/prompt，`cronExpr` 也可以是一个日期时间（只做一次），`runsLeft`/`endsOn` 限定次数和最后一天，`narratorMode="existing"` 加 `narratorId` 交给已有的会话（忙时排队），校验 cron 与项目上下文，任务以当前用户身份创建，之后只能看和改自己的任务，管理员可管全部（见[定时任务](../../automation/scheduled.md)）。`deviceId` 与 `cwd` 同会话创建：`null` 表示本服务器，远端设备要求该设备上的绝对目录。读动作只有 list/get/runs，其余一律视为写：判定在 `narrator-permission.ts`，位于 bypassPermissions 快捷路径之上，所以绕过模式也要确认，readOnly/dontAsk 直接拒绝。
- `Skill`：按名字（`skill` 或 `name`）加载技能全文，返回 `<skill_content>`、技能目录与附带文件列表；被 trait 屏蔽（`blockedSkills`）的技能报错。可用技能清单以 `<available_skills>` 注入提示词，不含 disabled 与 `allowImplicitInvocation: false` 的技能；清单缓存按技能上下文键存放，会话创建时预热。
- 知识包 `PackList`/`PackActivate`/`PackDeactivate`：激活把包解压到隔离目录并作为读写白名单登记，与激活记录在同一次存储操作里完成；`settings.knowledge.packActivateRequiresPermission`（默认 true）为真时激活要用户批准。停用删除目录并撤销白名单，没激活也安全。
- `Team`：仅团队协调者会话可见（`agent-runtime/orchestrator.ts` 过滤）。actions 为 work.list/create/update/review/ready/merged/cancel、brief、checkin、cleanup、lock.assign/release/status（独占路径写时锁的持有者，`lock.status` 是读动作，见[重叠与独占路径](../../collaboration/teams/overlap.md)；`work.update` 只替换 queued 项的 `dependsOn`；`work.merged` 是记账动作）。P6a 删了 `work.sync` 与 `decision`，传入按未知动作返回 `INVALID_ARGUMENT`；合基线由工人在项的 worktree 里用合并提交做，描述里写 `git merge --no-ff <base>`、从不 rebase。权限逐动作判定，位于绕过与 dontAsk 快捷路径之上：读动作放行；`cleanup` 删除目录，与单独工作树删除共用计划授权，仅无损失且符合策略时可自动执行，强制清理必须人审，readOnly、计划模式直接拒绝；其余写动作在 readOnly 下拒绝，其他模式放行（审查只读会话另有拦截，未逐项核实）。出错时结果是 `{ error: { code, message }, details? }`，`details` 照搬 `AppError.details`（`work.ready` 的知识检查 P2 起不再拒绝，节点与文件改在成功结果的 `warnings.knowledge` 里），见 [工作项](../../collaboration/teams/work-items.md)。
- worktree：当前面向模型的是 `ListWorktrees`、`CreateWorktree`（新分支）、`AttachWorktree`（已有分支）、`GetWorktreeOperation`、`RemoveWorktree`（`preview:true` 只预检，否则由权限策略和本次具体计划决定直接执行、本人审批或拒绝，走[受保护的退役通道](../../git/worktrees.md)）；旧的 `Worktree` 工具 `isAvailable` 恒为 false，只保留历史执行与恢复。创建返回 operationId，结果未知时只能用 `GetWorktreeOperation` 对账，不可重建或清理；`switchToWorktree` 可顺带切换工作目录，成功切换会结束当前这一轮。
- `SwitchDevice`：改变文件与命令工具的默认执行设备，未知设备或离线设备报错；运行策略禁止本机执行时拒绝切到 `local`；设备还没有工作目录时拒绝，并指向 `SwitchWorkingDirectory`。
- `Recall` 默认 `dialogue`：`{}` 看最近 10 条发言，`{query:"关键词"}` 默认展开 3 个命中（最多 5 个），`{message_id:"…"}` 看一处上下文。无需先调 overview。对话一次只读一个明确会话；`search` 和 `read_conversation` 仍是查工具输出等原始证据的入口。常用筛选的字段和示例直接出现在 `options` 中。`recallInputSchema` 从 Zod 规则生成模型声明，`action`、`scope`、`sender_kinds`、`sort`、`direction`、`tool_statuses`、`part` 显示完整 enum，数组枚举放 `items.enum`。`options` 在模型侧允许补充低频字段，执行时严格校验字段、类型和动作，不接受嵌套授权字段；旧扁平调用和已存续页提示仍可解析。
- `{action:"help"}` 按用途给出调用示例，`{action:"help",query:"search"}` 只展开该动作的选项，含 `roles`、`origins`、`group_by` 等低频枚举，不查询会话。`sort` 按动作分别展示搜索排序和会话列表排序，帮助和校验复用 `sortsFor`。`recall.test.ts` 检查模型声明（含常用枚举）不超过 2300 字符、顶层不超过 9 项、示例可解析及枚举值与校验规则一致。
- 对话按有效发言翻页，混合工具和文字的步骤保留发言，问题、表单与计划可保留工具摘要。搜索筛选命中而非邻近语境，每个命中读取一个有界窗口，重叠消息去重；焦点优先，默认总预算 8000 个 Unicode 码点。可见上下文不证明同意；引用需与同一会话可见原文唯一逐字吻合，不能核对的只标为未核实。运行触发消息、提问和作答按可见关系取证，不通过时序推断。来历不明的输入与问卷回执不作用户手写原话；工具权限来源、问题状态和答者分别展示。
- 计划审批后的系统文案也可带批准者账号。对话仅在有编辑器文档、用户来源及账号时标注为账号输入，缺少文档的旧消息、网关输入和审批续跑不推断为该账号亲笔。先为焦点证据和各窗口发言分配篇幅，再按剩余总预算与行预算展示非焦点引文。行内与跨行的剩余篇幅按段均分，短引文未用完的份额让给较长引文，保留原段顺序。是否缩短引文取决于引文本身的长度，不用整条消息的预览截断标记判断；只为焦点追溯被引目标。唯一性只在原文中核实一次，前文、选段和后文分开保留，不在加过缩进的展示文本中重查。先为各段的来源和所选原文分配篇幅，余量再用来补选段前后的语境，换行缩进也计入预算。
- `Recall`：`overview` 给出会话地图（消息数、时间跨度、按真实发送者分组的参与者、工具总数/失败数、压缩/AskUserQuestion/提交锚点、派生的子代理）；`list_conversations` 按标题字面子串、scope 和会话创建时间发现会话；`list_tool_calls` 按工具名、状态、路径、关键词和时间直接列工具调用，带 toolUseId、摘要与 `input_chars`/`output_chars` 计数列（写入时随 JSON 一起记录，读时不量 JSON）；`search` 在消息中定位（`narrator_ids` 指定一组会话、`group_by:"conversation"`；单个 query、单个目标、不分组且按 newest/oldest 排序时可翻页，输出给出完整的 Next page 参数，原样再调即可，其中 `search_cursor` 的含义见 `knowledge/data/search.md`）；`read_conversation` 浏览预览（可按 tool_names/only_with_tools 过滤）；`read_message` 读取消息原文（`message_ids` 最多 5 条共享预算）；`read_tool_call` 查看工具证据（`tool_call_ids` 最多 5 条）。schema 保持 provider 兼容的根 object，同时在执行前检查 action 必填项、不适用字段、整数预算和互斥参数。
- 发送者：`sender_kinds`（human/agent/system）与 `sender_ids` 在 LIMIT 前过滤，判定集中在 `db-worker/recall-sender.ts`，与 `agent/sender-projection.ts` 对齐：assistant 角色或 origin 为 assistant 是 agent（id 取 `coalesce(author_narrator_id, narrator_id)`）；user 角色且 origin 为 user 或 NULL 是 human（id 取 created_by），所以 human 包含 origin 为 NULL 的旧行，这与 `origins:["user"]` 不含 NULL 不同；分段压缩标记（有 ref 的 `segment_compact_id` 指向它）虽是 origin 为 NULL 的 user 行，仍算 system。SQLite、PG 的会话浏览、单条原文、搜索结果与 overview 参与者都用这套判定。
- 默认只读当前会话及其 fork 继承历史。读其他会话（派生的子代理也算）仍须 `all_narrators:true`，且遵守原工具准入、审批和审计；ID、游标和 `bypassPermissions` 本身不授予数据权限。唯一不带该标志的是 `list_conversations` 的 `scope:"subagents"`：权限层直接放行，但执行时与其他列表一样走 `recall-authority.ts` 的实时权限、本页复核与 `crossRecallRestricted` 检查，缺执行用户即拒绝。定时任务及其委派必须先查询会话或使用已知的明确 `narrator_id`，不能做无目标的消息搜索或工具 ID 查找；每次查询以调度创建者当下的权限复核，且结果只能写进该用户持有且无其他分享受众的私有会话。非定时任务的旧有广域消息搜索与工具查找不变。
- `list_conversations` 也要求已验证用户和未分享的私有会话；scope 为 all（可读的主会话，含归档，排除隐藏、ModelTrace 和子代理）、project（当前会话所在项目）或 subagents（本会话派生的子代理，含隐藏的）。默认 sort:recent_activity 按 `(updatedAt,narratorId)` 倒序，sort:created 按 `(createdAt,narratorId)` 倒序；条目带 ID、标题、创建与活动时间、消息数和状态，消息数与最后消息时间只对本页读取（见 [全文搜索](../../data/search.md)）。续页原样传 `conversation_cursor` 和同一标题、scope、绝对时间边界。列表的时间条件作用于会话创建时间（与排序无关）；其他读取中的时间条件仍作用于消息。
- 回查明确记录的真人输入用 `roles:["user"],origins:["user"]`；role 与来源相互独立，unknown 明确表示 NULL 的旧记录，不自动认作真人。搜索过滤在 SQL LIMIT 前执行，支持时间排序；关键词数组是替代查询，合并去重后共享总 limit（默认 20，上限 50；最多 10 个关键词查询）。
- 会话浏览支持 older/newer/around，cursor 为排他的 `{seq,messageId}` 边界，所有排序、锚点和前后页探测都以同一复合键定位，避免相同 seq 跳项；旧数字 cursor 仍兼容为排除整个 seq，续读应复制返回的复合对象；默认最近页，newer 从最早页开始，around 使用 message_id，页内按时间顺序展示且严格 limit。无 lazy 祖先时直接按 refs 的 seq/message_id 使用已有有序索引取小页，保留同快照 guard，避免为 20 条预览全量扫描/排序整个历史。预览明确标截断，并附继续读页/原文的参数；默认不加载工具执行摘要，调查工具时显式 include_tool_calls:true。消息与工具字段使用从 0 开始的 Unicode 码点 offset/max_chars（默认 8000，上限 20000）及 nextOffset 续读，不把预览或半段 JSON 称完整原文。成功结果在自有 512KiB 输出预算内使用既有 bounded-result 标记（顶层 truncated:true），避免通用执行器再次按 2000 行/50KiB 截尾而跳过已计入 nextOffset 的正文；实际页是否还有内容由 hasMore/nextOffset 表示，超自有预算明确失败。
- Recall 的读取端口在对应 action 执行时才加载，不把数据库读取依赖提前带入工具注册和无关路由初始化。
- Recall 读取复用 SQLite Worker／PG 异步端口；消息原文从持久正文重建而不是 content_text 摘要，不读取附件字节；仅供界面展示的 origin_label 不进入模型文本或 metadata。懒加载 full fork 使用有界祖先链与各层最小 cursor 的有效 refs，只读合并、own ref 优先去重，不物化写回也不读取 fork 界限后的祖先消息。lineage 的捕获状态在最终内容 SQL 的同一快照重新核验，期间物化/COW 导致边界变化时明确失败并要求重读，不把祖先新正文混入结果或伪装为空页。问题答案按原工具及既有问题记录取证，并区分用户、auto、reflection 等决定来源；代理 resolve.note 不是真人答案，不新增决策索引或伪造用户消息。
- `SwitchWorkingDirectory`：切换普通主叙述者的工作目录，参数必须带当前工作区修订号 `expectedRevision`、唯一 `requestId` 和目标 `{deviceId, cwd}`（严格对象，多余字段被拒，`validators/workspace-context.ts`）；运行时不支持切换时报错。会话自己的目录不存在时由 `working-directory-recovery.ts` 生成 `missing_working_directory` 致命结果并带建议目录，而工具入参里错误的 `workdir` 只是模型的错，会话继续、让模型重试。
- `ImageGen`：必须显式给出生图模型 ID，不会用对话模型替代；提供商需实现 `generateImage`。已付费的响应在本地处理失败时，仅传 `response_id` 恢复，不会再发起生成请求。
- `Team` 的 `work.create` 与 `work.update` 带 `dependsOn`（本团队工作项 id，最多 20）：只是提醒，不挡开始：某次合并后它不再等任何依赖时，协调者收到一条列出这些项的说明，见[工作项](../../collaboration/teams/work-items.md)。
- 合并由代理用 git/gh 完成（P1a）：协调者（或工人）合并后调 `Team` 的 `work.merged { item, commit?, pr? }`，服务端只读核对提交在本地基线或 `origin/<基线>` 里（否则 409 `TEAM_WORK_ITEM_NOT_IN_BASE`，让它先 `git fetch`）再记下（见[工作项](../../collaboration/teams/work-items.md)、[合并工作项与基线配置](../../collaboration/teams/merge.md)）；工具描述不再说合并是成员在面板上的操作。`work.list` 的项带服务端以前开过的 PR（`pullRequest`）。服务端不合并（P1b 删掉了服务端合并与它的 `TEAM_WORK_ITEM_MERGING` 守卫）。把基线合进项的分支由工人在项的 worktree 里用合并提交做（P6a 删了 `work.sync`）：`git merge --no-ff <基线>`，比较基线是 origin 的（基线是 `origin/<b>`，或 P3b 前从 `origin/<b>` 开出的旧项）则先 `git fetch origin` 再 `git merge --no-ff origin/<b>`；`work.list` 在这个 ref 与显示的基线不同时带 `mergeFrom`（`team-work-start.ts:itemMergeRef`）。`decision`、`work.sync` 现在是未知动作：`INVALID_ARGUMENT`，`nextAction` 说改用什么（git merge --no-ff / 写进汇报），什么都不记。生产里参数先由执行器按工具 schema 校验（`tool-executor.ts`），提示经 `ToolDefinition.formatValidationError(error, input)` 给出：`input` 只用来挑固定文字、不回显；广告的 schema 不列这两个动作。
- `Team` 的 `work.review` 只是建议性记录（P2：不改状态、不影响 ready/merged），可带 `summary`（几行评审意见，最多 1000 字，给团队面板上的人看，见[工作项](../../collaboration/teams/work-items.md)）；`work.ready` 不要求评审。
- `Team` 的 `work.create` 与 `Agent({ isolation: "worktree" })` 可带 `base`（P3a：这一项从哪条分支开出，只收分支：本地分支、`origin/<分支>` 或别的项的分支，按那条分支此刻的样子开出、不替它 fetch——用团队基线的项也一样，服务端从不拉取；结果的 `startedFrom` 回显起点提交（12 位）与提交时间，起点是落后于 `origin/<b>` 的本地 `<b>` 时另带 `originAhead`（origin 的提交、时间与一句改用 `base: origin/<b>` 的说明）；工具描述也说本地基线 fetch 不会动，要跟随 origin 就用 `origin/<分支>` 作基线；解析不出 409 `TEAM_BASE_BRANCH_UNRESOLVED`；叠在别的项分支上会自动加依赖，被叠的项合并时说明会列出所有以它分支为基线、还没结束的项并给出改基线的指令，不管它们还等不等别的依赖）；`work.update { item, base }` 改没结束的项的基线（可与 `dependsOn` 一起，全有或全无；离开叠放的分支时去掉叠放自动加的依赖），只改记录，由工人 `git merge` 新基线；团队默认基线只由人改，见[工作项](../../collaboration/teams/work-items.md)。
- `Team` 的 `work.create` 可带 `branchHint`（几个英文单词，最多 80 字符，`TEAM_WORK_BRANCH_HINT_MAX_LENGTH`），优先于标题给工作项分支命名；分支名只取 ASCII 单词，见[工作项](../../collaboration/teams/work-items.md)。

## 从哪读起
- `server/lib/agent/tools/index.ts`：这些工具属于 core 还是 optional。
- `server/services/narrator-permission.ts`：`ScheduledTask`、`Team`、`Recall` 的判定分支。
- 测试：`lib/agent/tools/__tests__/scheduled-task.test.ts`、`switch-device.test.ts`、`worktree-intent.test.ts`、`image-gen.test.ts`
- 生图的响应处理：`image-generation-api.ts` 构造请求体，响应体解析与落盘在工作线程池里完成（`image-generation-response*.ts`，目录 `image-generation-responses/`，响应 id 限 `[A-Za-z0-9_-]{1,100}`），图片存成叙述者上传文件；`image-generation.ts` 对 base64 做严格的规范再编码校验。
- `recall-tool-summary.ts`：为卡片与列表生成 Recall 等工具调用的单行摘要；`scheduled-task-actions.ts` 是 `ScheduledTask` 动作表的无依赖叶子模块（权限层据此分读写，避免引入工具的懒加载服务）。

## 改它时
- 给 `ScheduledTask`、`Team`、`Recall` 加动作：动作名先进各自的叶子清单（`scheduled-task-actions.ts`、`team.ts` 的读动作判定、`recall.ts`），再到 `services/narrator-permission.ts` 归类读/写；`ScheduledTask` 的读动作只有 list/get/runs，其余一律按写处理，`scheduled-task.test.ts`、`team-permission.test.ts` 覆盖。
- 改计划模式出口：`ExitPlanMode` 的 `mode` 判定集中在 `narrator-permission.ts:resolveExitPlanModeInputWithBackend`，改 inline/file/outline 规则要同时看严格/宽松计划模式。
- 新增切换类工具（设备、目录、worktree）要登记为串行屏障（`shared/tool-parallel-groups.ts`），成功切换目录会结束当前一轮。
- 生图的响应处理保持工作线程隔离，线程池失败时不得在主线程解析；已付费响应本地失败只能用 `response_id` 恢复，不得重新发起生成（`image-gen.test.ts`、`image-generation-response*.test.ts`）。
- 其他测试：`tools/__tests__/switch-device.test.ts`、`worktree-intent.test.ts`、`working-directory-recovery.test.ts`。

## 相关
- [工具体系](index.md)
- [管理工具](admin.md)
- [子代理](../subagents.md)
