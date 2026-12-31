---
id: flows.subagent
title: 一次子代理委派
summary: 创建独立会话、选模板和模型、绑定团队工作项，以及用消息办结任务。
anchors:
  - server/lib/agent/tools/task.ts
  - server/services/agent-capabilities.ts
  - server/services/subagent-runner.ts
  - server/services/narrator-service.ts
  - server/services/__tests__/subagent-create-conflict.test.ts
  - server/services/agent-runtime/policy.ts
  - server/services/agent-runtime/run.ts
  - server/services/delegation-depth.ts
  - server/services/subagent-resources.ts
  - server/services/narrator-event-handler.ts
keywords:
  - Agent 工具
  - 子代理
  - 任务消息
  - 任务回单
  - subagent_type
  - 委派深度
status: draft
verified_at: 05bc0a7bc36eb56ad83ffd8f7d20430b44bc6058
---
# 一次子代理委派

`Agent({ title: "验证导入器", task: "验证导入器并报告错误" })` 创建可继续对话的独立会话。`title` 必填，就是子会话的标题；`task` 是交给对方的工作正文，不是 Outline 节点。只想发个初始消息则用 `prompt`。成功的工具回执是会话标识和链接：它不等待子会话结束，不展示其对话，也不随子会话的最终回复而改变。

## 路径
1. `agentTool.execute` 校验启动参数，没有 `title` 就不创建。默认沿用调用者的目录（远程设备上的会话取它在设备上的目录，`workdir` 按设备的路径语法解析并记成子代理该设备的目录）；其他目录走工具准入。团队协调者可用 `isolation: "worktree"` 建独立工作项（可带 `base` 指定它从哪条分支开出，P3a），或指定已有工作项的 `workdir`。后者的依赖未合并也照样开始（依赖只是提醒）。工作项的 worktree 在服务器本机，所以协调者在远程设备上时，工人也在服务器上运行。
2. `runSubagent` 先取一个启动名额（`subagent-launch-admission.ts`，全进程同时 8 个，排队直到调用方取消），再解析模板、深度上限、模型池、有效权限、推理档位与运行时限。`Agent` 从 `ToolContext` 取当前 `turnId` / `rootTurnId`，作为 `parentTurnId` / `rootTurnId` 传入。`narratorService.createSubagent` 创建会话（写行事务先读父行再插入，用 `IMMEDIATE` + `withDbRetry`：否则并行派出多个 Agent 时，Worker 连接在读写之间的提交会让它立刻报 `database is locked`）；继承项（权限模式、上限、各项开关、属主）都在这个事务里从父行现读现用，不预读再比对，父会话或其上级、项目已不许再派时也在这里拒绝；只有事务前必须先用到的 `contextProjectId`、`taskBackend`（以及调用方没指定设备时的 `defaultDeviceId`）会预读并在事务里复核，变了就抛带字段名的 `RuntimeReadConflictError`，由 `retryReadConflict` 重做（最多 4 次）。`Agent` 已选定的设备和目录属于本次调用，不随重试改派：本机也显式传 `local`，落库用通过工作区准入的设备和目录；创建者仍是 Stop、归档等控制动作的权限边界。普通会话间消息使用独立的通讯关系。创建子代理时还会把根 session/cache 持久化在内部 `codex-lineage.sessionId`，并保存直接父线程、父/根 turn 与 agent path；不再写通用 `prompt-cache-key:` trait，非 Codex provider 也不投影这份 lineage。初次凭证 seed 取直接父 narrator；这些字段不改变本地 narrator 或消息树，后续 `stickySessionKey` 仍是子代理自己的 narratorId。
3. 有工作项时，工人第一条消息末尾附开工说明（其他未结束工作项、它们改动的顶层路径与独占路径，只读已存的行，`appendix`）。创建钩子把新会话的真实 ID 记入启动回执元数据，并在有工作项时绑定 worker。绑定失败不得继续运行；工作项的失败收尾与会话启动失败分开处理。
4. 初始输入和显式任务保存在接收会话一侧。运行以自己的身份和时限启动，不绑定创建者的工具调用为结果或取消目标。来自[定时任务](../automation/scheduled.md)的委派保留宿主登记的任务 ID 与执行主体，用于复核跨会话 Recall 权限，不增加模板的工具权限。创建者拿到回执就可继续工作。
5. 之后在人或代理发送新消息时，接收者在同一会话中处理。普通消息用 `Send` 回复；收到明确派发的任务后，用 `Send({ resolve: 原任务消息ID, message: "结果" })` 发办结回单。无任务则不产生回单。单独停止、超时、出错或一轮正常结束都不等于任务办结。没有回单就停下时，会话直接空闲，系统把它的最后回复作为请求转给派活的会话，对方备好东西后用 `Send({ resolve: 请求ID })` 办结，会话再继续；运行出错、超时则通知「没有交付」（[规则](../agent/subagents.md)）。
6. 默认继承可委派的能力，`template` 是可选预设。直接父级用 `Agent({ update: 别名或ID, capabilities: { write: true } })` 修改已有会话，用户在子会话「更多工具」中修改或锁定。该控制调用不分配新工作项、不发起运行；要继续派活用 `Send`。

## 相关
- [子代理的能力上限、嵌套与资源](../agent/subagents.md)
- [团队工作项及其 worktree](../collaboration/teams/work-items.md)
- [一次工具调用](tool-call.md)；[一轮对话](turn.md)
