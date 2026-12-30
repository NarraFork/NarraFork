---
id: agent.tools.canvas-data
title: 画布的实时数据和操作
summary: 画布怎么读取、跟随会话数据（canvas.useData、read），怎么操作会话（canvas.run），现成的会话条目 canvas.Agent，以谁的权限，直接执行的开关管什么。
anchors:
  - shared/canvas-data.ts
  - shared/canvas-commands.ts
  - frontend/components/gen-ui/canvas-data.ts
  - frontend/components/gen-ui/canvas-data-sources.ts
  - frontend/components/gen-ui/canvas-commands.ts
  - frontend/components/gen-ui/canvas-actions.ts
  - frontend/components/gen-ui/canvas-actions-view.test.tsx
  - frontend/components/gen-ui/canvas-data.test.ts
  - frontend/components/gen-ui/useOnScreen.ts
  - frontend/plugin-runtime/CanvasAgent.tsx
  - frontend/components/narrator/background/TaskRowParts.tsx
  - server/websocket/narrator-activity-projection.ts
keywords:
  - canvas.useData
  - canvas.read
  - canvas.run
  - canvas.Agent
  - recentTools
  - data_reference
  - narrafork_canvas_actions
  - 会话连通图
  - recent-messages
status: draft
verified_at: 543f951a03f235d6829c4366b923e11e7a87346f
---
# 画布的实时数据和操作

文件应用（`App.tsx`）可以读取并跟随 NarraFork 的会话数据，也可以在用户点击时操作会话。画布本身仍然离线：它只向宿主页面提要求，宿主用当前登录用户的身份走现有的 REST 和 WebSocket。

## 关键规则
- 名字和字段沿用[插件公开接口](../../automation/plugins/contributions.md)，权限不沿用。插件的能力由管理员授予；画布是模型写的，谁都可能打开，所以每次读写都按当前用户自己的权限，两个人打开同一张画布看到的可以不同。
- 模型从 `Canvas({action:"data_reference"})` 读到完整清单（`CANVAS_DATA_REFERENCE`），工具说明里只有一句指引。新增查询或命令要同时改这段文字。
- 通道是父文档转发的 `narrafork:canvas-data` 消息，只给可交互的文件应用。标记画布、分享、产物页、`knowledge/` 和 `inspect` 没有数据，`useData` 返回 `unavailable`。
- `CanvasDataHost` 管一个 iframe：最多同时开 8 个查询，变化合并后每个查询每 250 ms 最多发一次，每次都是完整结果，超过 256 KiB 报 `too_large` 而不截断。未知查询、多余字段一律拒绝。
- 画布不在屏幕上（面板隐藏、滚出视野、标签页在后台）时停掉所有订阅，回来时重新读取。断线期间保留旧数据并标为 `reconnecting`。
- `canvas.read` 在首个结果发出时就释放查询。列表和普通详情的一次性读取不订阅会话 ID。`narrators.get` 要了 `branch` 就等各行分支读取结束，要了 `recentTools` 就等各行的 `activity_snapshot`（空快照也算），不等无权查看的行。带这些字段的一次性读取 30 秒未完成就报 `failed` 并释放订阅；`useData` 仍然先显示会话，再补充字段。
- 会话列表和单个会话用 `activity` 订阅跟随，不会收到别的会话的正文流。`narrator-activity-projection.ts` 因此也放行设置、目录和任务变化的小通知。未载入内存的会话改模型或思考强度时，服务端也会发 `model_settings_changed`，但不带模型名，收到的一方重新读取。
- 连通图直接用已有的会话连线订阅，与连线面板共用上限。新会话没有广播，`narrators.list` 在重连、重新显示或用户的最近标签变化时才会出现新会话。
- 会话行只挑固定字段交给画布，路径只留最后一段。`narrators.messages` 来自 `GET /narrators/:id/recent-messages`，每条最多 2000 字符。
- `<canvas.Agent id title>` 是后台任务面板里代理那一行：标题、状态、运行时最近几次工具调用、打开和停止。它和面板用同一组零件（`TaskRowParts.tsx`、`ActivityToolRowView.tsx`），打进 `frontend/plugin-runtime/vendor.ts`；画布里没有 i18next，所以这些零件只收现成的文字，不能引入应用的 store 或翻译钩子。改面板这一行时画布跟着变。
- 页面上所有 `canvas.Agent` 合用一个 `narrators.get {recentTools:true}` 查询（每 50 个会话一个），不会占满 8 个查询的名额。项目组件库没有 Mantine，那里只画同样内容的朴素版本。
- 最近的工具调用来自同一个 `activity` 订阅和首页卡片用的 `applyActivityEvent`，只有工具名、状态和一小段输入，没有输出。这段输入（路径、命令）在别人的会话生成的画布里不给，除非说的就是那棵会话树。
- 画布里只有按钮能触发操作，所以这一行在画布里标成 `role="button"`；漏了它点击会被静默忽略。
- 操作只认真实点击，沿用私有消息端口，一次点击最多一个命令，脚本、定时器和数据变化都触发不了。`parseCanvasCommand` 逐项校验；宿主先用 `prepareCanvasCommand` 查出真实名字，用自己的话写明要做什么，做完再显示结果，不使用画布按钮上的文字。
- 默认每次操作都在画布下方确认。偏好 `narrafork_canvas_actions`（设置 → 会话与输入，随账号同步）打开后点击即执行，也允许画布读取本会话树之外的消息。它只对用户自己的会话生成的画布有效：别人的画布仍逐次确认。永久删除会话始终确认。
- 只有来源会话的非空所有者与当前登录者一致才算自己的画布；子代理按 `aclRootNarratorId` 所指根会话的现有归属判断。并发查询只共用进行中的归属检查，不复用已完成的授权结果。
- 创建会话后发送首条消息、连续修改模型、思考强度或标题时，后续写入前都核对操作发起时的登录快照。换账号后不再执行余下步骤，已完成的步骤不回滚。
- 有意不提供的操作：改权限模式、自动通过计划、写 Dynamic Spec 文件和行为规则、启停插件。这些决定代理能做什么，不该由代理写的按钮来改。

## 从哪读起
- `shared/gen-ui-canvas-runtime.ts`：`useData`、`read`、`run` 在画布里的实现
- `frontend/components/gen-ui/FilePreview.tsx`：收消息、确认条和结果
- 测试：`canvas-data.test.ts`、`canvas-commands.test.ts`、`canvas-actions-view.test.tsx`、`server/services/gen-ui/canvas.browser.test.ts`

## 改它时
- 加查询：`CANVAS_DATA_QUERIES`、`createCanvasDataSources` 里的一个来源、`CANVAS_DATA_REFERENCE`。`watch` 必须能反复停下再开始。
- 加命令：`CanvasCommand` 和它的校验、`prepareCanvasCommand` 的一个分支、`genUi.command.*` 两种语言的文案、`CANVAS_DATA_REFERENCE`。不能撤销的命令加进 `alwaysConfirmed`。
- 不要让画布拿到令牌、完整路径或系统提示词，也不要改成走插件的授权。

## 相关
- [与人交互的工具](interaction.md)
- [数据获取与实时同步](../../frontend/data-flow.md)
