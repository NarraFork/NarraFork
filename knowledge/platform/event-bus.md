---
id: platform.event-bus
title: 事件总线
summary: 服务之间的类型化事件，服务到 WebSocket 广播的解耦。
anchors:
  - server/lib/event-bus.ts
  - tests/server/lib/event-bus.test.ts
keywords:
  - eventBus
  - NarraForkEvent
  - NarraForkEventBus
  - onAny
  - onBroadcast
  - narrator:ws_broadcast
  - narrator:message_broadcast
  - system:lifecycle_changed
  - user_preferences:changed
  - auth:changed
  - 事件广播
status: draft
verified_at: 08c8a8e823a0141eb2c4cb31b096d8ddaad05a8d
---
# 事件总线

进程内的类型化事件总线，让服务之间、以及服务到 WebSocket 广播之间互不直接依赖。

## 关键规则
- 事件是 `NarraForkEvent` 判别联合（以 `type` 区分，如 `narrator:status_changed`、`narrator:deleted`、`auth:changed`、`chat:message_created`、`project:access_changed`），`eventBus` 是模块单例（`server/lib/event-bus.ts`）。
- 接口：`emit`、`on(type, handler)`/`off`、`onBroadcast(messageTypes, handler)`（返回取消函数）、`onAny(handler, accepts?)`/`offAny`（`event-bus.ts:NarraForkEventBus`）。同名监听者超过 100 个时记一条疑似泄漏警告。
- `onBroadcast` 只收 `narrator:message_broadcast` 里指定消息类型的广播。广播大多是流式文本，每条都叫醒全部监听者太贵，所以内置监听者都不对它用裸 `on`。
- `onAny` 的 `accepts(type)` 每个事件类型只问一次，答案缓存到下次 `onAny`/`offAny`，因此只能看类型，不能看载荷或会变的状态。
- 监听者列表整份替换、不原地改：一次 emit 中途增删同一列表的监听者，不影响这次已经开始的分发。
- `emit` 是同步分发：先该类型的监听者，再按消息类型订阅的广播监听者，最后 `onAny` 监听者；每个监听者单独 try/catch，同步抛错或异步 Promise 拒绝都只记日志，不影响其他监听者，也不改变 `emit` 的同步语义。
- 主线程阻塞分析开启时，每次监听者调用经 `runMainThreadEntry` 计时，标签 `<事件类型> → <监听函数名>`，嵌套在发出事件的入口里（[主线程阻塞分析](main-thread-profiler.md)）。
- `narrator:message_broadcast` 与 `narrator:ws_broadcast` 不写 debug 日志（`SILENT_EVENTS`），其他事件在 `NARRAFORK_LOG_LEVEL=debug` 时每次 emit 都记 debug 日志；非 debug 级别连事件副本都不构造（`DEBUG_EVENT_LOGGING`）。
- 事件载荷约定为只带标识和标量，不带正文或凭据：文件内注释对 `chat:*`、通知中心、OAuth 失效事件都这样要求（如 `chat:message_created` 只有 id/seq）；订阅方要内容需自行走授权接口读取。此为注释所述约定，未逐个核对所有事件。
- 典型消费方：`websocket/editor-file-ws.ts`（`onAny`）、`websocket/narrator-ws.ts`（偏好、待人决策等）、`websocket/external-narrator-ws.ts`（OAuth 令牌/授权失效）、`services/teams/*`、`services/git-workspace-watch.ts`、`gateway/gateway.ts`。
- 总线只在本进程内有效，不跨进程、不持久化；没有重放。

## 从哪读起
- `server/lib/event-bus.ts`：事件联合类型与总线实现，新增事件加到 `NarraForkEvent`。
- `server/middleware/auth.ts:notifyAuthChanged`：发出 `auth:changed` 的例子。

## 改它时
- 新增事件：在 `NarraForkEvent` 联合里加一个 `type` 变体，载荷只放标识和标量；若要推给浏览器，还要在 `websocket/narrator-ws.ts`（或对应通道）里订阅并广播，前端在 WS 管理器里按类型监听（例：`system:unattended_changed` → `unattended_mode_changed`）。
- 高频事件要加入 `SILENT_EVENTS`，否则每次 emit 都写 debug 日志。
- 要听广播就用 `onBroadcast` 写明消息类型；用 `onAny` 就给 `accepts`，别在回调里才按类型丢弃。
- 不要依赖监听者的返回值或顺序：同类型监听者先于 `onAny` 监听者，各自吞掉异常；`tests/server/lib/event-bus.test.ts` 是总线行为的测试。

## 相关
- [HTTP 路由与 WebSocket](http-ws.md)
