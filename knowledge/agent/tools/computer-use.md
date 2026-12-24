---
id: agent.tools.computer-use
title: 桌面控制（ComputerUse）
summary: ComputerUse 可选工具：经 open-computer-use 查看和操作 NarraFork 宿主机桌面；默认关闭，仅管理员本人可用，查看也要审批，全局一次只有一个会话使用桌面。
anchors:
  - server/lib/agent/tools/computer-use.ts
  - server/lib/computer-use/
  - server/lib/agent/personal-actor.ts
keywords:
  - ComputerUse
  - open-computer-use
  - ocu
  - computer_use
  - 桌面控制
  - agent.computerUse.binaryPath
  - get_app_state
  - element_index
  - isComputerUseLocalAction
  - agent.computerUse.enabled
  - computerUseRefusal
  - personalActorId
status: draft
verified_at: d394ceacb1681024523e0ca581410269ca0da606
---
# 桌面控制（ComputerUse）

`ComputerUse` 是可选内置工具（routine `computer_use`，缺省 `manual`），把用户自己装的 open-computer-use（stdio MCP 服务，`open-computer-use mcp`）包成一个用 `action` 分派的工具。它只操作 NarraFork 宿主机的桌面，不走设备路由。NarraFork 不下载、不内置上游代码或二进制。

## 谁能用
按顺序都要满足，任一不满足就不弹审批、不碰桌面，错误里写明原因：
- 管理员开关 `agent.computerUse.enabled` 已打开（默认关闭，设置页 AI 代理 > 安全防护）。关闭时 `isAvailable` 为假，不出现在 ToolSearch 与请求里，`/load` 得 `denied_computer_use_off`；已声明的旧调用由执行器拒绝。在设置页关闭会立即结束所有子进程（`routes/settings.ts`）。
- 整个 `agent.computerUse`（开关和可执行文件路径）只能由管理员在设置页改：PATCH 走 `requireAdmin`，`NarraForkAdmin` 拒绝写入或重置（`mutatesAgentField`），代理不能替自己打开。
- 当前执行人是管理员：在 `ADMIN_ONLY_LOAD_TOOLS` 里，加载、每次执行前（`isAdminToolExecutionAllowed`）和最终启动（`tool-final-start-authorization.ts`）都重查。
- 这次运行由执行人本人在应用内的输入驱动（`computer-use/access.ts:computerUseRefusal` → `agent/personal-actor.ts:personalActorId`，与 ModelRouting 预授权共用）：计划任务、Bot、子代理、反思，以及被其他会话、后台通知、IM 消息唤醒或重启后恢复的运行都拒绝，即使它们以管理员账号执行。
- 等到桌面之后、启动或发送之前，再经 `ctx.assertFinalExecutionPermission` 同步复核一次上面各项与权限模式；没有这道复核的调用方直接拒绝。

## 关键规则
- 动作：`list_apps`、`get_app_state`、`click`、`perform_secondary_action`、`scroll`、`drag`、`type_text`、`press_key`、`set_value`、`list_windows` 原样转发为同名 MCP 调用；`status`（本地诊断，不启动子进程）和 `close`（结束本叙述者的子进程）是本地动作（`tools/computer-use.ts:ACTIONS`）。
- 参数按动作逐个登记（`ACTION_FIELDS`、`REQUIRED_FIELDS`），多余或缺失字段在 zod `superRefine` 里报错；`validateBeforePermission: true`，参数不对时不弹审批。`perform_secondary_action` 的上游 `action` 参数在本工具里叫 `secondary_action`，转发时改名（`upstreamArguments`）。
- 宿主机限定，按顺序在 `execute` 最前检查（`hostRefusal`），任一不满足返回 `isError` 且不启动子进程：
  - `ctx.allowLocalExecution === false`：OAuth 策略禁止在宿主机执行。
  - `ctx.defaultDeviceId` 存在且不是 `LOCAL_DEVICE_ID`：提示 `SwitchDevice("local")`。
  - 平台不是 darwin/linux/win32。
- 工具不带 `device` 参数，也没有 `executionRouting`。
- 二进制发现（`computer-use/binary.ts:resolveComputerUseBinary`）：
  - 设置 `agent.computerUse.binaryPath` 非空时只用它；不是绝对路径、不存在或不可执行都直接报错，不回退到 PATH。
  - 否则查 PATH 的 `open-computer-use`，再查 `ocu`（`Bun.which` 显式传当前 PATH）。
  - 再查常见安装位置（macOS `.app`、`~/.npm-global/bin`、`/usr/local/bin`、`/opt/homebrew/bin`、Windows `%APPDATA%\npm\open-computer-use.cmd`）。
  - 命中结果按「设置值 + PATH」缓存；没找到不缓存，返回 `tried` 列表，`missingComputerUseBinaryMessage` 给出安装指引。
- 子进程（`computer-use/session.ts`）：
  - 每叙述者一个子进程，因为上游的 `element_index` 快照存在进程内。
  - 桌面只有一套鼠标、键盘和窗口：所有叙述者的转发动作（含读屏）按先后排队，一次只执行一个（`acquireDesktop`）。最多等 2 分钟，可取消；放弃等待的不会让后面的人越过仍在执行的动作。`status`、`close` 不排队。排队只保证动作不交错；两次调用之间界面仍可能被别的会话或用户改变。
  - 全局最多 4 个；新会话会关掉最久未用的进程。被关掉的叙述者下次调用时会收到一次「索引已失效」提示。
  - 空闲 10 分钟关闭；启动（spawn + initialize）上限 30s；单次调用上限 60s。
  - 超时、取消、进程中途退出都报「结果不确定」，不自动重试。超时或取消后先结束整个进程树再让出桌面，免得长输入或拖拽继续；下次调用重新启动，并提示旧 `element_index` 失效。
  - 会话归档（`narrator:status_changed`）或删除（`narrator:deleted`）时结束它的进程。
  - stderr 立即消费，只保留最后 8 KiB 用于报错；进程意外退出用 `transport.onclose` 发现。
  - 环境基于 `envWithAmbientProxy()`，并设 `OPEN_COMPUTER_USE_VISUAL_CURSOR=0`。关闭先 `lib/spawn.ts:killProcessTree`（Unix 按 `pgrep` 逐级 SIGKILL，Windows `taskkill /T /F`），再 `transport.close()`：npm 启动器和 `.cmd` 外壳只是父进程，先杀它就找不到真正操作桌面的子进程了。
  - 关机步骤 `computerUse.close`（`server/main.ts`，紧跟 `mcpManager.shutdown`）调用 `closeAllComputerUseSessions`。
- 结果整形（`computer-use/result.ts:formatComputerUseResult`）：
  - text 块按序拼接；没有文本时把 `structuredContent` 序列化成 JSON。超过 80000 字符截断，首行注明。
  - 第一张 image 块进 `images`。base64 解码后超过 5 MiB 不进 `images`，只留说明，但仍建截图预览。
  - `isError: true` 原样映射，且不建预览。
  - 非错误结果的截图写成 share（`createdBy: "computer-use"`，有效期 24 小时，链接不用登录就能打开，所以比 Browser 截图的一周短），metadata 带 `screenshotPreview`、`previewUrl`、PNG 的 `width`/`height`、`app`。share 失败只记 warn。
- 权限（`agent-runtime/policy.ts:isComputerUseLocalAction`）：只有 `status`、`close` 免审批。查看桌面（`list_apps`、`list_windows`、`get_app_state`）和操作桌面的判定完全一样，因为截图和界面文字会把宿主机屏幕上的内容带进模型和会话记录。
  - `resolvePermissionDecision` 在黑名单之后、白名单之前单独判定：`default`、`acceptEdits` 询问，目录白名单不能代替；`readOnly`、`dontAsk`、计划（含宽松计划）、评审拒绝；`bypassPermissions` 放行并交给危险反思。
  - 危险等级（`classifyToolDanger`）：操作一律 `high`（每一档都反思），`get_app_state` 为 `medium`（标准、严格档反思），`list_apps`、`list_windows` 为 `low`（仅严格档）。每次转发动作都写一条服务器日志（会话、执行人、动作、应用，不含输入的文字）。
  - 最终执行闸门在只读上限下拒绝除 `status`、`close` 外的一切（`read-only capability ceiling`）；上限收紧时撤销待批的调用（`reprocessPendingAgentPermissions`）。
  - 它不在任何委派模板的工具表、`READ_ONLY_OPTIONAL_TOOLS`、`DELEGATION_OPTIONAL_TOOLS`、`PARALLEL_SAFE_TOOL_NAMES` 里。
- 前端分类 `computerUse`（青色、`IconDeviceDesktop`，摘要 `action: app`）；详情（`shared/pretext-layout/tool-detail.ts:classifyComputerUse`）是 `meta.computerUse` 徽章、`output.main` 文本和有预览时的 `output.media` 截图。

## 与 Browser 的区别
- Browser 驱动 NarraFork 自己的 puppeteer 浏览器、按 `session_id` 多会话；ComputerUse 驱动宿主机上已登录的真实桌面应用，每叙述者一个进程、没有会话 ID。
- Browser 在评审模式下有只读动作开口；ComputerUse 没有，评审模板不含它，查看桌面在只读会话里也拒绝。

## 从哪读起
- `server/lib/agent/tools/computer-use.ts`：参数、描述、宿主机限定、`status`/`close`。
- `server/lib/computer-use/session.ts`：子进程生命周期、上限、超时与错误文案。
- `server/lib/computer-use/binary.ts`、`result.ts`。

## 改它时
- 加一个转发动作：同时改 `ACTIONS`/`FORWARDED_ACTIONS`、`ACTION_FIELDS`、`REQUIRED_FIELDS`、`rawJsonSchema`；只看不动的还要进 `policy.ts:COMPUTER_USE_VIEW_ACTIONS`，否则危险等级按操作算。审批与此无关，新动作默认要审批。
- 动作永不重试：超时或取消后上游可能已执行，改 `callComputerUseTool` 不要加重试。
- 工具定义必须是静态数据属性（`tools/__tests__/static-definitions.test.ts`）；设置字段 `agent.computerUse` 登记在 `routes/settings.ts`（`.strict()`）与 `settings/defaults.ts:SETTING_DOCS`（`settings-docs.test.ts`）。
- 测试：`server/lib/computer-use/__tests__/binary.test.ts`、`session.test.ts`（假服务器 `fixtures/fake-ocu.ts`）、`server/lib/agent/tools/__tests__/computer-use.test.ts`、`server/services/__tests__/computer-use-permission.test.ts`、`server/services/tool-final-start-authorization.test.ts`（管理员本人、撤权与排队）、`shared/pretext-layout/tool-detail.test.ts`。
- 未在真实桌面上验证；测试只用假 MCP 服务器。

## 相关
- [工具体系](index.md)
- [浏览器与网页](web.md)
- [MCP 集成](../mcp.md)
