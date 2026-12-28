---
id: agent.tools.canvas-data
title: 画布的实时数据
summary: 画布怎么读取、跟随会话数据（canvas.useData、read），以谁的权限，什么时候停下。
anchors:
  - shared/canvas-data.ts
  - frontend/components/gen-ui/canvas-data.ts
  - frontend/components/gen-ui/canvas-data-sources.ts
  - frontend/components/gen-ui/useOnScreen.ts
  - server/websocket/narrator-activity-projection.ts
keywords:
  - canvas.useData
  - canvas.read
  - data_reference
  - 会话连通图
status: draft
---
# 画布的实时数据

文件应用（`App.tsx`）可以读取并跟随 NarraFork 的会话数据。画布本身仍然离线：它只向宿主页面提要求，宿主用当前登录用户的身份走现有的 REST 和 WebSocket。

## 关键规则
- 名字和字段沿用[插件公开接口](../../automation/plugins/contributions.md)，权限不沿用。插件的能力由管理员授予；画布是模型写的，谁都可能打开，所以每次读取都按当前用户自己的权限，两个人打开同一张画布看到的可以不同。
- 模型从 `Canvas({action:"data_reference"})` 读到完整清单（`CANVAS_DATA_REFERENCE`），工具说明里只有一句指引。新增查询要同时改这段文字。
- 通道是父文档转发的 `narrafork:canvas-data` 消息，只给可交互的文件应用。标记画布、分享、产物页、`knowledge/` 和 `inspect` 没有数据，`useData` 返回 `unavailable`。
- `CanvasDataHost` 管一个 iframe：最多同时开 8 个查询，变化合并后每个查询每 250 ms 最多发一次，每次都是完整结果，超过 256 KiB 报 `too_large` 而不截断。未知查询、多余字段一律拒绝。
- 画布不在屏幕上（面板隐藏、滚出视野、标签页在后台）时停掉所有订阅，回来时重新读取。断线期间保留旧数据并标为 `reconnecting`。
- 会话列表和单个会话用 `activity` 订阅跟随，不会收到别的会话的正文流。`narrator-activity-projection.ts` 因此也放行设置、目录和任务变化的小通知。未载入内存的会话改模型或思考强度时，服务端也会发 `model_settings_changed`，但不带模型名，收到的一方重新读取。
- 连通图直接用已有的会话连线订阅，与连线面板共用上限。新会话没有广播，`narrators.list` 在重连、重新显示或用户的最近标签变化时才会出现新会话。
- 会话行只挑固定字段交给画布，路径只留最后一段。

## 从哪读起
- `shared/gen-ui-canvas-runtime.ts`：`useData`、`read` 在画布里的实现
- `frontend/components/gen-ui/FilePreview.tsx`：收消息、按是否可见停和开
- 测试：`canvas-data.test.ts`、`server/services/gen-ui/canvas.browser.test.ts`

## 改它时
- 加查询：`CANVAS_DATA_QUERIES`、`createCanvasDataSources` 里的一个来源、`CANVAS_DATA_REFERENCE`。`watch` 必须能反复停下再开始。
- 不要让画布拿到令牌、完整路径或系统提示词，也不要改成走插件的授权。

## 相关
- [与人交互的工具](interaction.md)
- [数据获取与实时同步](../../frontend/data-flow.md)
