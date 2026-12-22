---
id: agent.tools.computer-use
title: 桌面控制（ComputerUse）
summary: ComputerUse 可选工具：经 open-computer-use 操作 NarraFork 宿主机桌面，宿主机限定、每叙述者一个子进程、读/写动作分类。
anchors:
  - server/lib/agent/tools/computer-use.ts
  - server/lib/computer-use/binary.ts
  - server/lib/computer-use/session.ts
  - server/lib/computer-use/result.ts
  - server/lib/computer-use/__tests__/fixtures/fake-ocu.ts
keywords:
  - ComputerUse
  - open-computer-use
  - ocu
  - computer_use
  - 桌面控制
  - agent.computerUse.binaryPath
  - get_app_state
  - element_index
  - isComputerUseReadAction
status: draft
verified_at: 3f9a7b1b178a3c6ab7a6556f3db7f9ffbdf12a90
---
# 桌面控制（ComputerUse）

`ComputerUse` 是可选内置工具（routine `computer_use`，缺省 `manual`），把用户自己装的 open-computer-use（stdio MCP 服务，`open-computer-use mcp`）包成一个用 `action` 分派的工具。它只操作 NarraFork 宿主机的桌面，不走设备路由。NarraFork 不下载、不内置上游代码或二进制。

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
  - 每叙述者一个子进程，因为上游的 `element_index` 快照存在进程内。同一叙述者的调用用 `AsyncMutex` 串行。
  - 全局最多 4 个；新会话会关掉最久未用且空闲的进程，全部忙时拒绝新调用。被关掉的叙述者下次调用时会收到一次「索引已失效」提示。
  - 空闲 10 分钟关闭；启动（spawn + initialize）上限 30s；单次调用上限 60s。
  - 超时、取消、进程中途退出都报「结果不确定」，不自动重试。进程退出后下次调用重新启动。
  - stderr 立即消费，只保留最后 8 KiB 用于报错；进程意外退出用 `transport.onclose` 发现。
  - 环境基于 `envWithAmbientProxy()`，并设 `OPEN_COMPUTER_USE_VISUAL_CURSOR=0`。关闭走 `transport.close()`。
  - 关机步骤 `computerUse.close`（`server/main.ts`，紧跟 `mcpManager.shutdown`）调用 `closeAllComputerUseSessions`。
- 结果整形（`computer-use/result.ts:formatComputerUseResult`）：
  - text 块按序拼接；没有文本时把 `structuredContent` 序列化成 JSON。超过 80000 字符截断，首行注明。
  - 第一张 image 块进 `images`。base64 解码后超过 5 MiB 不进 `images`，只留说明，但仍建截图预览。
  - `isError: true` 原样映射，且不建预览。
  - 非错误结果的截图写成 share（`createdBy: "computer-use"`，有效期 `SCREENSHOT_PREVIEW_EXPIRY_HOURS`），metadata 带 `screenshotPreview`、`previewUrl`、PNG 的 `width`/`height`、`app`。share 失败只记 warn。
- 权限（`agent-runtime/policy.ts:isComputerUseReadAction`）：`list_apps`、`get_app_state`、`list_windows`、`status`、`close` 是读，其余是写。
  - `narrator-permission.ts:isReadOnlyCall` 用它分类：default 模式读自动允许、写要审批；readOnly 模式拒绝写；acceptEdits 不自动放行写（不在 `ACCEPT_EDITS_AUTO_ALLOW`）。
  - 最终执行闸门在只读上限下拒绝写动作（`read-only capability ceiling`）；上限收紧时待批的写动作被撤销（`reprocessPendingAgentPermissions`）。
  - 它不在任何委派模板的工具表、`READ_ONLY_OPTIONAL_TOOLS`、`DELEGATION_OPTIONAL_TOOLS`、`PARALLEL_SAFE_TOOL_NAMES`、`ADMIN_ONLY_LOAD_TOOLS` 里：子代理默认拿不到，只读模板按名字拒绝。
- 前端分类 `computerUse`（青色、`IconDeviceDesktop`，摘要 `action: app`）；详情（`shared/pretext-layout/tool-detail.ts:classifyComputerUse`）是 `meta.computerUse` 徽章、`output.main` 文本和有预览时的 `output.media` 截图。

## 与 Browser 的区别
- Browser 驱动 NarraFork 自己的 puppeteer 浏览器、按 `session_id` 多会话；ComputerUse 驱动宿主机上已登录的真实桌面应用，每叙述者一个进程、没有会话 ID。
- Browser 在评审模式下有只读动作开口；ComputerUse 没有，评审模板不含它。

## 从哪读起
- `server/lib/agent/tools/computer-use.ts`：参数、描述、宿主机限定、`status`/`close`。
- `server/lib/computer-use/session.ts`：子进程生命周期、上限、超时与错误文案。
- `server/lib/computer-use/binary.ts`、`result.ts`。

## 改它时
- 加一个转发动作：同时改 `ACTIONS`/`FORWARDED_ACTIONS`、`ACTION_FIELDS`、`REQUIRED_FIELDS`、`rawJsonSchema`；读动作还要进 `policy.ts:COMPUTER_USE_READ_ACTIONS`，否则按写处理。
- 动作永不重试：超时或取消后上游可能已执行，改 `callComputerUseTool` 不要加重试。
- 工具定义必须是静态数据属性（`tools/__tests__/static-definitions.test.ts`）；设置字段 `agent.computerUse` 登记在 `routes/settings.ts`（`.strict()`）与 `settings/defaults.ts:SETTING_DOCS`（`settings-docs.test.ts`）。
- 测试：`server/lib/computer-use/__tests__/binary.test.ts`、`session.test.ts`（假服务器 `fixtures/fake-ocu.ts`）、`server/lib/agent/tools/__tests__/computer-use.test.ts`、`server/services/__tests__/computer-use-permission.test.ts`、`shared/pretext-layout/tool-detail.test.ts`。
- 未在真实桌面上验证；测试只用假 MCP 服务器。

## 相关
- [工具体系](index.md)
- [浏览器与网页](web.md)
- [MCP 集成](../mcp.md)
