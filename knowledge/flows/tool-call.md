---
id: flows.tool-call
title: 一次工具调用
summary: 模型发出工具调用、权限判断与审批、在哪执行、结果写回与广播。
anchors:
  - server/lib/agent/loop.ts
  - server/lib/agent/tool-executor.ts
  - server/lib/agent/tool-registry.ts
  - server/lib/agent/tools/index.ts
  - server/lib/agent/execution/registry.ts
  - server/services/narrator-permission.ts
  - server/services/narrator-event-handler.ts
  - server/services/tool-call-output.ts
  - server/routes/narrators.ts
  - server/websocket/narrator-ws.ts
  - frontend/hooks/useNarratorWS.ts
  - server/services/tool-edit-preview-reader.ts
  - server/services/tool-final-start-authorization.ts
  - server/services/tool-input-stream-source-worker.ts
  - server/services/tool-input-stream-source.ts
keywords:
  - 工具调用
  - 权限审批
  - permission_request
  - permission_resolved
  - tool_result
  - narrator_tool_calls
  - 工具未加载
  - 审批卡片
  - PreToolUse
status: draft
verified_at: 543f951a03f235d6829c4366b923e11e7a87346f
---
# 一次工具调用

模型在一轮里发出 tool_use，到结果作为 tool_result 写回历史、模型进入下一轮。权限判断是执行前的必经关口，执行在本机或远程设备上。

## 路径
1. 参数流：provider 流式给出 tool_use，`loop.ts` 产出 `tool_use_chunk`；`narrator-event-handler.ts:processEvent` 在 `block_complete` 的 tool 块上经 `writeAttemptItem` 先落一行 `narrator_tool_calls`（初始状态），并广播。见 [消息存储](../narrator/messages/index.md)。
2. 分组：同一轮的调用经 `groupToolExecutions` 分成并行组与串行屏障；参数流已成形的调用可由 `selectStreamingToolExecutions` 提前启动（`shouldEagerExecuteTool`）。Chat 的工具名或 ID 延迟到达时，适配器按调用下标依次交出身份，防止后一个串行调用抢跑。见 [Agent Loop](../agent/loop.md)。
3. 反思前置：`loop.ts:executeToolAfterReflections` 在进入执行器前处理 ExitPlanMode 的计划反思；反思确认则带 `preGrantedPermission` 直接执行，要人工则走普通审批。计划走到人工审批卡时，`loop.ts` 还为这次等待注册一个按需反思运行器（卡片的「计划反思」按钮经 `POST /api/narrators/permissions/:requestId/reflect-plan` 触发，开关设为 on 时自动触发），结论 confirm 则直接批准、revise 则把反馈退回模型、无法决策则保留审批卡。见 [Agent Loop](../agent/loop.md)。
4. 准入与查表：`tool-executor.ts:executeTool` 先做更新准入（`preAdmitToolExecution`），再 `toolRegistry.get(name)`；不存在、MCP 工具被禁用或未加载、可选工具未加载，都直接返回错误结果（"Tool is not loaded in this session…"），不进入权限。声明了 `validateBeforePermission` 的工具（目前只有 `Agent`）在这里先校验一次参数，不合法就退回，不让人批准一个跑不起来的调用；别的工具不能提前校验，因为审批那一步会修正或改写输入（`AskUserQuestion`、计划文件路径）。见 [工具体系](../agent/tools/index.md)。
5. 冻结执行目标：需要路由的工具在审批**前**解析并持久化 `ToolExecutionTarget`（设备、cwd、规范路径）；审批后返回的输入必须与冻结的目标一致，否则报错。见 [执行后端](../agent/execution.md)。
6. 权限判定：`config.permissionHandler` → `narrator-permission.ts:handlePermission`，内部 `resolvePermissionDecision` 给出 allow / deny / ask / fatal。见 [工具调用审批](../security/tool-permissions/index.md)。[ModelRouting](../agent/tools/admin.md) 的写动作在这一层判定本人预授权或逐次审批，不能在工具体内重复弹窗；执行前与写入时还会复核。
7. 分支，allow：直接到步骤 10。
8. 分支，deny / fatal：执行器返回拒绝文本作为 tool_result（`isError`），跳到步骤 11。
9. 分支，ask：`handlePermission` 登记到 `pendingPermissions`，广播 `permission_request`，Promise 挂起；前端渲染审批卡片，用户经 `POST /api/narrators/permissions/:requestId/approve|deny`（`routes/narrators.ts`）或 WebSocket 决定入口，两者都调 `resolvePermissionOrDangerReflection` 解除挂起，再广播 `permission_resolved`。挂起期间执行器释放更新准入（`onAwaitingUserDecision`）。若命中危险反思，则先走反思，仅 `DangerConfirm` / `DangerCancel` 可用。
10. 执行：先跑 `PreToolUse` 钩子（失败不阻断，`blocked` 才拒绝），再按 `tool.parameters` 校验审批后的 `effectiveInput`。失败直接返回 `tool.formatValidationError(error, input)`（工具自定的有界反馈；`input` 只用来挑固定文字，例如 `Team` 对已删的 `work.sync`/`decision` 给出改用什么，不回显输入）或 `Invalid parameters: …`，不执行；通过后进入最终准入（`acquireFinalToolExecution`，`tool_executing` 事件表示真正开始）→ `tool.execute(effectiveInput, ctx)`；文件与命令类工具经执行后端在本机或远程设备上做 IO，远程目标不可用时报错而不回退本机。`PostToolUse` 钩子异步触发，不阻塞。执行器从宿主配置把定时来源及 `turnId` / `rootTurnId` 传给 `ctx`，不从 tool_use 输入读取；`Agent` 把后两者作为父/根 turn 交给 `runSubagent`，[Recall](../agent/tools/workflow.md) 用定时来源在既有工具审批外检查实时数据权限。
- 执行前复核：`buildFinalToolStartAuthorization` 重查实际调用人的权限、运行时能力上限和本次审批。`recheckFinalToolExecutionPermission` 用同一份策略快照编译和判定；`tool_executing` 回调后、调用工具主体前，执行器同步调用 `assertStillCurrent()` 再验证，防止等待期间的撤权被旧批准覆盖。
- `RemoveWorktree`（实际删除）和 `Team cleanup` 在第 6 步先检查硬边界，再对服务端的具体计划判定自动授权或等待本人批准。第 10 步只把通过复核的 `worktreeRemovalAuthorization` 和同步 `assertFinalExecutionPermission` 传给工具，退役服务在仓库锁内对照计划摘要并再次复核；预览、复制的结果和恢复的旧批准都不能授权删除。见[审批流程](../security/tool-permissions/flow.md)。
- 子会话待批重判也会检查当前能力。最终准入票据携带本次获准的 `runtimePolicy`，执行器仅更新这次调用的 `ctx`；`assertStillCurrent()` 同步核对整条策略来源链，审批或准备期间被撤权的调用不能凭旧上下文启动。
- 对 `Canvas` 的 `request`，通用 Pre/PostToolUse 只给动作名而不传表单，Pre 仍可拦截；Post 不转发创建回执。`Question` 结果在工具内部按结构去除表单、回答和备注后才交给通用钩子，不影响给模型的正文。请求创建与后续答复是两次动作，工具返回不代表用户已答。
- [危险反思](../security/tool-permissions/reflection.md) 无有效决策时，`cancelDangerReflection` 同样阻止执行，但以 `failed: true` 区别于明确拒绝；`useNarratorWS` 把该帧还原成 `failed`，而非 `cancelled`。
11. 结果整理：输出超限由 `truncateOutput` 截断（工具自己已截断的原样放行），对所有会话相同（协调者也一样，P5 删了它的结果加注）；得到 `ToolExecResult`（输出、`isError`、`durationMs`）。
12. 回写：`loop.ts` 产出 `tool_result`；`processEvent` 核验执行绑定（`validateToolCallBinding`）后按调用行结算：状态在 `narrator_tool_calls`，输出经 `tool-call-output.ts` 写入以 `tool_call_id` 为键的旁表 `narrator_tool_outputs`，再广播 `tool_completed`。工具长输出期间的 `tool_output` / `tool_progress` 只广播不落库。
13. 前端：`useNarratorWS` 收到 `permission_request`、`tool_completed` 等帧，按消息、块和执行身份更新工具卡片与审批卡片；指定块尚未加载时不把同名的旧调用当作目标。原生[消息列表](../frontend/narrator-ui/message-list.md)恢复时重读工具行，按账本与执行尝试合并读取期间的实时输出。见 [数据获取与实时同步](../frontend/data-flow.md)、[工具卡片](../frontend/narrator-ui/tool-cards.md)。
14. 下一轮：本轮所有 tool_result 就绪后，`loop.ts` 带着它们请求模型，回到 [一轮对话](turn.md) 的步骤 9。Anthropic 将工具结果作为 user 内容；投影仍有结果时不另补[压缩续接](compaction.md)文本。

- 历史 Write 参数（落库后的 `input_json`）给前端看时由 `tool-input-stream-source-worker.ts` 在 Worker 里按页读出，一页在途、ACK 后再发；线程复用（空闲 30 秒），只有到 `done` 的流把线程还回池，错误、取消、超时则退役。
## 改它时
- 新增一个工具：`tools/index.ts` 注册（core 或 `OPTIONAL_TOOLS`）、`narrator-permission.ts` 里它的权限分类（`ALWAYS_ALLOW_TOOLS` / `READ_ONLY_TOOLS` / `WRITE_TOOLS` / `ALWAYS_ASK_TOOLS` 等集合）、`shared/tool-parallel-groups.ts` 里它能否并行、工具自己的 `execute`、前端的工具卡片（`frontend/components/narrator/tool-call/`）与 i18n；要问人、给人看东西或切换会话状态的工具加进 `code-mode/callable-tools.ts:DIRECT_ONLY_TOOLS`（脚本不能调），返回数据的工具可以给脚本单独的 `scriptValue`；若是路由类（碰设备文件）还要接 `withDeviceParam` 与执行目标冻结。
- 新增权限模式或判定分支：`resolvePermissionDecision` 的顺序是语义的一部分（受保护路径与黑名单先于模式放行），同时看 `permission-modes.ts`、审批路由与前端审批卡片。
- 改审批的传输：HTTP 路由与 `narrator-ws.ts` 的决定入口都要通到 `resolvePermissionOrDangerReflection`，决定时都要重新校验写权限（所属会话是团队协调者时还要项目写权限，`canDriveTeamCoordinator`）。
- 改 tool_result 的形状：`tool-executor.ts` 的返回、`processEvent` 的 `tool_result` 分支、`narrator_tool_calls` 与 `narrator_tool_outputs` 的读写、`model-history` 对它的读取、前端卡片一起对齐。
- 改并行规则：`groupToolExecutions` 同时服务正常路径与计划重启恢复，别只改一边。

## 相关
- [一轮对话](turn.md)
- [一次文件修改与回退](file-change.md)
- [一次子代理委派](subagent.md)
