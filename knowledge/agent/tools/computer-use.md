---
id: agent.tools.computer-use
title: 桌面控制（ComputerUse）
summary: ComputerUse 可选工具：经 open-computer-use 查看和操作 NarraFork 宿主机桌面；只有一个管理员持久开关，关闭时调用会在会话里显示开关，打开后不审批也不反思，各会话的调用排队执行。
anchors:
  - server/lib/agent/tools/computer-use.ts
  - server/lib/computer-use/
  - frontend/components/narrator/permission/ComputerUseSwitch.tsx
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
  - isComputerUseSwitchRequest
  - releaseComputerUseRequests
  - ComputerUseSwitch
  - Windows 组合键
  - run_steps
  - 一次调用多步
  - callComputerUseSteps
  - locateElement
  - key_method
  - pressWithRealKeys
  - OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS
status: draft
verified_at: 9359a38ea536b2eb113901ff2ae8d18e395c1309
---
# 桌面控制（ComputerUse）

`ComputerUse` 是可选内置工具（routine `computer_use`，缺省 `auto`），把用户自己装的 open-computer-use（stdio MCP 服务，`open-computer-use mcp`）包成一个用 `action` 分派的工具。它只操作 NarraFork 宿主机的桌面，不走设备路由。NarraFork 不下载、不内置上游代码或二进制。

## 一个开关
产品决定（2026-12-24）：逐次审批会让桌面控制慢到没有使用价值，所以只留 `agent.computerUse.enabled` 一个持久开关，默认关闭；要安全的用户不打开即可。不要再加逐次审批、反思或「必须本人发起」之类的限制。
- 打开后：`resolvePermissionDecision` 直接放行，不看权限模式（默认、允许编辑、全部允许、`dontAsk`），`classifyToolDanger` 不给它分级（管理员自己写的危险规则仍会匹配）。计划任务、Bot、被其他会话或通知唤醒的运行都一样能用。唯一保留的模式限制是只读、严格计划和评审会话只能看，不能操作（`isComputerUseViewAction`）。
- 关闭时：除 `status`、`close` 外的调用挂成待决请求（`dontAsk` 直接拒绝），卡片是 `ComputerUseSwitch`：开关本身加「不打开」。agent 就是这样把开关显示在会话里，所以工具在关闭时也要能被发现和加载（routine 缺省 `auto`，没有 `isAvailable`）。
- 只有开关能放行这张卡：开关走 `PATCH /api/settings`（`requireAdmin`），保存后 `releaseComputerUseRequests` 放行所有在等的 ComputerUse 调用，在设置页打开也一样。普通批准不算（`resolvePermission` 返回 false，HTTP 得 409），IM 的「允许」、`approve-all` 脚本、别的叙述者代批都打不开。开关不注册为 Enter 动作。
- agent 不能替自己打开：`NarraForkAdmin` 拒绝写入或重置整个 `agent.computerUse`（含可执行文件路径，`mutatesAgentField`）。
- 关闭立即结束所有子进程（`routes/settings.ts`）；等桌面的调用在发送前经 `ctx.assertFinalExecutionPermission` 再查开关、角色与权限快照，没有这道复核的调用方直接拒绝。
- 执行人须是管理员账号：在 `ADMIN_ONLY_LOAD_TOOLS` 里，加载、每次执行前（`isAdminToolExecutionAllowed`）和最终启动（`tool-final-start-authorization.ts`）都查。

## 关键规则
- 动作：`list_apps`、`get_app_state`、`click`、`perform_secondary_action`、`scroll`、`drag`、`type_text`、`press_key`、`set_value`、`list_windows` 原样转发为同名 MCP 调用；`run_steps` 依次转发多个；`status`（本地诊断，不启动子进程）和 `close`（结束本叙述者的子进程）是本地动作（`tools/computer-use.ts:ACTIONS`）。
- 上游的每个动作都会返回动作之后的界面树和截图，工具说明要求模型直接用它，不要每步再读一次。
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
  - 每叙述者一个主进程（`main`），因为上游的 `element_index` 快照存在进程内。Windows 上按过组合键的叙述者另有一个 `keys` 进程，见下面「Windows 组合键」。
  - 桌面只有一套鼠标、键盘和窗口：所有叙述者的转发动作（含读屏）按先后排队，一次只执行一个（`acquireDesktop`）。最多等 2 分钟，可取消；放弃等待的不会让后面的人越过仍在执行的动作。`status`、`close` 不排队。排队只保证动作不交错；两次调用之间界面仍可能被别的会话或用户改变。
  - 每种进程全局最多 4 个；新会话会关掉同种里最久未用的进程。被关掉的叙述者下次调用时会收到一次「索引已失效」提示。
  - 空闲 10 分钟关闭；启动（spawn + initialize）上限 30s；单次调用上限 60s。
  - 超时、取消、进程中途退出都报「结果不确定」，不自动重试。超时或取消后先结束整个进程树再让出桌面，免得长输入或拖拽继续；下次调用重新启动，并提示旧 `element_index` 失效。
  - 会话归档（`narrator:status_changed`）或删除（`narrator:deleted`）时结束它的进程。
  - stderr 立即消费，只保留最后 8 KiB 用于报错；进程意外退出用 `transport.onclose` 发现。
  - 环境基于 `envWithAmbientProxy()`，并设 `OPEN_COMPUTER_USE_VISUAL_CURSOR=0`。关闭先 `lib/spawn.ts:killProcessTree`（Unix 按 `pgrep` 逐级 SIGKILL，Windows `taskkill /T /F`），再 `transport.close()`：npm 启动器和 `.cmd` 外壳只是父进程，先杀它就找不到真正操作桌面的子进程了。
  - 关机步骤 `computerUse.close`（`server/main.ts`，紧跟 `mcpManager.shutdown`）调用 `closeAllComputerUseSessions`。
- Windows 组合键（`session.ts:needsRealKeys`、`pressWithRealKeys`）：上游在 Windows 默认用窗口消息按键，带不了 Ctrl/Shift/Alt，所以拒绝所有组合键；真实按键要 `key_method=global` 加进程环境变量 `OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS=1`。
  - 这个变量还会把点击、拖动、滚动的后备方式变成真实鼠标，窗口不在最前就失败，所以只给 `keys` 进程，主进程不设，其他动作照旧在后台进行。
  - `auto` 的组合键和 `key_method=global` 走 `keys` 进程：先最小读取一次应用（上游要求同一进程读过），再按键，最后由主进程读回界面，返回的编号才和主进程一致。主进程上次按 `window_id` 读取时，三步都用同一个窗口。
  - 真实按键只送到最前的窗口。上游会先把目标切到最前，Windows 不允许时拒绝且不按键，结果里附上做法：对要输入的元素执行 `SetFocus`。主进程为此设 `OPEN_COMPUTER_USE_WINDOWS_ALLOW_FOCUS_ACTIONS=1`。
  - 按键这一步不随停止取消，免得在按下和松开之间杀掉进程，让 Ctrl 一直按着；按完立即停。
- 一次调用多步（`run_steps`，`session.ts:callComputerUseSteps`）：`app` 加最多 20 个 `steps`，按顺序执行，全程占着桌面，只在最后返回一次界面。步骤只能是点击、输入这类操作（`STEP_ACTIONS`），字段和单个动作相同，但不带 `app`。
  - 步骤里的 `element_index` 一律指这次调用之前最后一次结果里的编号。上游每个动作后都会重排编号，而且直接按新编号执行，所以每步发送前用 `tree.ts:locateElement` 按元素的文字找到它现在的编号；元素不见了，或同名元素数量变了、分不清是哪个，就停下不发。
  - 遇到第一个失败的步骤就停，说明第几步失败、之前做完了哪些、哪些没做，并附上当前界面（失败后会再读一次）。失败结果不带图片，因为 Anthropic 不接受出错的工具结果里有图片；预览照常给人看。
  - 每步之前都重新检查停止和 `assertAllowed`；停止、超时或进程退出时，和单个动作一样报「结果不确定」并结束进程。
  - 本会话的进程还没用这个名字读过应用、之后又换名字读过同一个应用，或进程已关闭时直接拒绝，不发任何步骤。
  - 没有用上游的 `OPEN_COMPUTER_USE_ACTION_READ_BACK=0`（动作后不读界面）：它对整个进程生效，Windows 版也没有。所以每步仍会读一次界面，省下的是模型往返和中间结果占的上下文。
- 结果整形（`computer-use/result.ts:formatComputerUseResult`）：
  - text 块按序拼接；没有文本时把 `structuredContent` 序列化成 JSON。超过 80000 字符截断，首行注明。
  - 第一张 image 块进 `images`。base64 解码后超过 5 MiB 不进 `images`，只留说明，但仍建截图预览。
  - `isError: true` 原样映射，且不建预览。
  - 非错误结果的截图写成 share（`createdBy: "computer-use"`，有效期 24 小时，链接不用登录就能打开，所以比 Browser 截图的一周短），metadata 带 `screenshotPreview`、`previewUrl`、PNG 的 `width`/`height`、`app`。share 失败只记 warn。
- 每次转发动作都写一条服务器日志（会话、执行人、动作、应用，不含输入的文字）。
- 它不在任何委派模板的工具表、`READ_ONLY_OPTIONAL_TOOLS`、`DELEGATION_OPTIONAL_TOOLS`、`PARALLEL_SAFE_TOOL_NAMES` 里：普通子代理默认没有这个工具，继承全部能力或自定义工具表点名它的可以用。最终执行闸门在只读上限下拒绝操作（`read-only capability ceiling`），上限收紧时撤销待决的操作（`reprocessPendingAgentPermissions`）。
- 前端分类 `computerUse`（青色、`IconDeviceDesktop`，摘要 `action: app`，多步时是 `run_steps ×N: app`）；详情（`shared/pretext-layout/tool-detail.ts:classifyComputerUse`）是 `meta.computerUse` 徽章、多步调用每步一个徽章（按 `metadata.stepsDone` 着色：做完、失败、没做）、`output.main` 文本和有预览时的 `output.media` 截图。

## 与 Browser 的区别
- Browser 驱动 NarraFork 自己的 puppeteer 浏览器、按 `session_id` 多会话；ComputerUse 驱动宿主机上已登录的真实桌面应用，每叙述者一个进程、没有会话 ID。
- 两者在评审模式下都只有只读动作；评审模板不含 ComputerUse。

## 从哪读起
- `server/lib/agent/tools/computer-use.ts`：参数、描述、宿主机限定、`status`/`close`。
- `server/lib/computer-use/session.ts`：子进程生命周期、上限、超时与错误文案。
- `server/lib/computer-use/tree.ts`：解析上游的界面树，跟踪元素编号。
- `server/lib/computer-use/binary.ts`、`result.ts`。

## 改它时
- 加一个转发动作：同时改 `ACTIONS`/`FORWARDED_ACTIONS`、`ACTION_FIELDS`、`REQUIRED_FIELDS`、`rawJsonSchema`；只看不动的还要进 `policy.ts:COMPUTER_USE_VIEW_ACTIONS`，否则只读会话不能用；能当步骤的还要进 `STEP_ACTIONS`，字段放在 `STEP_PROPERTIES`/`STEP_FIELDS`。
- 动作永不重试：超时或取消后上游可能已执行，改 `callComputerUseTool` 不要加重试。
- 工具定义必须是静态数据属性（`tools/__tests__/static-definitions.test.ts`）；设置字段 `agent.computerUse` 登记在 `routes/settings.ts`（`.strict()`）与 `settings/defaults.ts:SETTING_DOCS`（`settings-docs.test.ts`）。
- 测试：`server/lib/computer-use/__tests__/binary.test.ts`、`session.test.ts`（假服务器 `fixtures/fake-ocu.ts`）、`tree.test.ts`、`server/lib/agent/tools/__tests__/computer-use.test.ts`、`server/services/__tests__/computer-use-permission.test.ts`、`server/services/tool-final-start-authorization.test.ts`（管理员角色、撤权与排队）、`frontend/components/narrator/permission/ComputerUseSwitch.test.tsx`、`shared/pretext-layout/tool-detail.test.ts`。
- 未在真实桌面上验证；测试只用假 MCP 服务器。

## 相关
- [工具体系](index.md)
- [浏览器与网页](web.md)
- [MCP 集成](../mcp.md)
