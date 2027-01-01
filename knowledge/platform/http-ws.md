---
id: platform.http-ws
title: HTTP 路由与 WebSocket
summary: Hono 路由注册、鉴权中间件、请求分发、WebSocket 订阅模型。
anchors:
  - server/main.ts#startServer
  - server/lib/http-listener-protocol.ts
  - server/lib/__tests__/http-listener-protocol.test.ts
  - server/websocket/
  - server/http-dispatcher.ts
  - server/middleware/
  - server/app.ts
  - server/websocket/ws-handler.ts
  - server/services/narrator-persistence.ts#updateStatus
  - server/services/narrator-persistence.ts#clearProviderUnavailableError
  - server/services/__tests__/narrator-model-switch-provider-error.test.ts
  - server/services/narrator-status-version.ts
  - server/services/narrator-message-count.ts#readNarratorMessageRefCountSnapshot
  - server/services/__tests__/narrator-persistence-background-attention.test.ts
  - server/services/narrator-archive.ts#transitionAdmittedGroup
  - server/services/narrator-messages.ts#dismissErrorMessage
  - server/services/agent-runtime/finalization-reads.ts#clearTransientStatusPatch
  - server/http-request-lifecycle.ts
  - server/lib/validators/websocket.ts
  - server/middleware/__tests__/auth-oauth-boundary.test.ts
  - server/middleware/__tests__/session-gate.integration.test.ts
  - server/websocket/__tests__/session-revalidation.test.ts
  - server/websocket/__tests__/session-socket-revalidation.test.ts
keywords:
  - NARRAFORK_EXPERIMENTAL_HTTP2
  - HTTP/2
  - ALPN
  - requireAuth
  - requireAdmin
  - requireSessionAuth
  - requireScope
  - Authorization Bearer
  - /ws/narrator
  - /ws/terminal
  - /ws/vnet
  - /ws/device
  - /ws/external/v1/narrators
  - subscribe_denied
  - streaming_snapshot
  - subscriptionRequestId
  - full_reload
  - catch_up
  - MAX_NARRATOR_WS_BACKLOG_BYTES
  - 背压
  - 4001
  - 1012
  - GIT_NOT_INSTALLED
  - trustedProxyCidrs
  - /api/health
  - 503 Retry-After
status: draft
verified_at: 482f36a446696b67451929271e50157699cc3d61
---
# HTTP 路由与 WebSocket

`Bun.serve` 的 `fetch` 由 `http-dispatcher.ts` 创建：`/ws*` 路径在 Hono 之外完成鉴权和升级，其余请求交给 `app.ts` 的 Hono 应用。

## 关键规则
- 公共监听器默认只用 HTTP/1.1。启动进程前设置 `NARRAFORK_EXPERIMENTAL_HTTP2=1` 且已启用 TLS、配置证书和私钥时，`server/main.ts:startServer` 在首次绑定和重绑时为同一端口启用 Bun 实验性 HTTP/2。客户端经 TLS ALPN 协商 `h2`，仍可使用 HTTP/1.1。两种协议都经过原分发器，WebSocket 升级仍依赖 HTTP/1.1。
- 明文监听不启用 h2c；启动状态页、管理器专用控制监听器和出站 `fetch` 均不跟随这个开关。移除开关并重新启动即恢复默认。
- 分发入口 `server/http-dispatcher.ts` 的闭包在 `lifecycle.run(...)` 中执行每个请求（`http-request-lifecycle.ts` 负责关闭时的请求计数与排空）；`/ws` 路径上的已知读库故障被转成 503 + `Retry-After`，不让 Bun 抛未处理拒绝。
- 数据导出：`beginStorageExport` 只在管理员鉴权并读完请求体或成功兑票后，才对原始请求关闭 Bun 空闲计时。排队、打包和下载各有自己的时限（[数据导入导出](../data/portability.md)）。
- 普通请求体上限：`limitOrdinaryRequestBody` 对非 GET/HEAD/OPTIONS 请求，声明长度超过 `MAX_ORDINARY_BODY_BYTES`（128 MiB，`shared/storage-transfer.ts`）直接 413，未声明则流式计数；存储导入上传和流式附件上传例外（`http-dispatcher.ts`）。
- 客户端 IP 在 Bun 边界解析：只有对端在 `settings.auth.trustedProxyCidrs`（缺省回环地址）内才信任转发头（`resolveClientIp`）。
- 路由注册在 `server/app.ts`：一个资源组一个 `new Hono()` 文件，经 `app.route("/api/xxx", ...)` 挂载（`server/routes/`，约一百多个文件）。顺序有意义：公开路由（`/api/auth`、`/api/oauth`、`/api/external/v1`、`/api/public/narrator-shares` 等）在前；之后 `app.use("/api/*", requireSessionAuth)`，其后的所有普通路由只接受第一方会话令牌，OAuth 访问令牌只能走显式挂载的外部路由。`/api/diagnostics` 和 `/api/storage/database/lock-diagnostics` 也挂在这道门之前，各自用 `requireDiagnosticsAdmin`（改状态的 `DELETE` 仍用普通的门），这样数据库锁住时管理员还能打开诊断。
- CORS：`/api/*` 每个响应追加 `Vary: Origin`；`text/html` 响应追加 `frame-ancestors`（含 `settings.server.allowedOrigins`）。鉴权是 `Authorization: Bearer`，无 cookie 路径（`app.ts` 注释）。
- 未装 git 时仅拦截少数需要 git 的路由（目前规则为 `POST /api/projects`），返回 `GIT_NOT_INSTALLED`（`app.ts:GIT_REQUIRED_RULES`）。
- 鉴权中间件（`server/middleware/auth.ts`）：`requireSessionAuth`、`requireAuth`、`requireAdmin`、`requireDiagnosticsAdmin`（只读诊断，见[会话令牌](../security/auth/sessions.md)）、`requireOAuthAuth`/`requireExternalAuth`、`requireScope`、`requireExternalScope`；每个请求只认证一次，主体存入 `c.get("auth")`（`session` 或 `oauth`）；会话在续期窗口内才写库延长（`maybeExtendSession`）。
- WebSocket：通道由路径决定 `/ws/narrator`、`/ws/terminal`、`/ws/vnet`、`/ws/device`（`ws-handler.ts:resolveWSData`），另有外部 OAuth 叙述者通道。会话令牌经 `?token=` 在升级时校验，用户角色实时读库；公开分享用 `Share <token>` 单独校验并有连接预算（429）。
- 分发入口还有三道门：关闭中返回 503（`Retry-After: 1`）；需要数据库读池的路径（`requiresDatabaseReaders`）在读池不可用时 503，详见 [Worker 隔离](workers.md)；同一批路径在读池就绪后还要等 `startupReadiness.barrier`（叙述者续接恢复到达终态，失败也放行，让修复路由可达）。`/api/health` 例外：永远直接答，并把恢复状态和读池状态并入负载（`http-dispatcher.ts`）。
- 其他 WebSocket 能力复用叙述者通道：`narrator-ws.ts` 里分派 `editor-file-ws`、`git-workspace-ws`、`outline-page-ws`、`outline-live-ws` 的消息和订阅释放，不是各自独立的路径；外部 OAuth 叙述者通道 `/ws/external/v1/narrators` 用一次性 ticket 升级，并复核令牌的 `narrator.read`、`event.subscribe` 范围与来源 Origin（`http-dispatcher.ts`）。
- 主线程阻塞分析开启时，每个请求（`http-dispatcher.ts`）和每次 WebSocket open/message/drain/close（`wsHandlers` 包在 `runMainThreadEntry` 里）都是计时入口；`app.ts` 的 `/api/*` 中间件在路由后把标签改成路由模板，消息解析后标签改成 `ws <channel> <type>`，见[主线程阻塞分析](main-thread-profiler.md)。关闭时只多一次布尔判断。
- 升级后 `wsHandlers` 按 `channel` 分派到 `narrator-ws.ts`、`terminal-ws.ts` 等；叙述者通道是订阅模型（`subscribe`/`unsubscribe`，拒绝时回 `subscribe_denied`）。
- `messages` 订阅先鉴权、登记，再发 `streaming_snapshot`（没有流式内容也发；有 `requestId` 时以 `subscriptionRequestId` 回传）。原生[消息列表](../frontend/narrator-ui/message-list.md)不带 `version` 或 `catchUpCursor`，服务端不为它补发历史；由该窗口在收到自己的快照后经 REST 对账。单帧快照本身过大时发送保留请求标识的 `incomplete` 回执，仅作订阅屏障，不能清掉已有流式数据；超大持久消息广播要求窗口重验。
- 旧式单会话订阅或 `sync_check`：版本相同回 `sync_ok`；版本不符且无锚点则 `full_reload`。带锚点补拉走 `sendCatchUpForAnchorUntracked`，没有增量回 `sync_ok`；锚点失效、离线时在锚点之前插入行（如压缩标记）、无可提交游标或读失败则 `full_reload`。
- 每连接最多 16 个在途补拉。首批与版本变化时的追加批次先一起核对 v2 投影后的 UTF-8 字节数，总计超过 2,000,000 字节或超并发限制，向对应请求发 `full_reload`，不先发部分游标。
- 重叠补拉按连接与叙述者共享实时缓冲，最后一个结束时依序排空。单个定向补拉失败仍须交付实时帧；只有无定向的补拉可以按已缓冲的消息 ID 消除回声，不能拿某个订阅的回复抵掉其他订阅的广播。缓冲超过 1000 帧或 2,000,000 字节则向该会话所有订阅发无定向 `full_reload`（`catch-up-buffer.ts`、`endCatchUp`）。
- `sendPayload` 发送前把帧字节计入连接积压，预算 4 MiB。`send` 返回 -1 表示已经排队，复查积压，不重发；返回 0、抛错或超预算时移除连接并关闭，普通连接用 1013 促使重新订阅，公开读者由 `removeConnection` 关闭并释放租约。
- 状态投影：`narrator-status-version.ts` 定义固定小列（状态/子状态、回合开始/更新时间、错误与可重试标记、联动归档 id），不广播完整叙述者。SQLite `updateStatus/compareAndSetStatus/writeSubstatus` 在同步 `UPDATE RETURNING` 成功点分配版本（`writeSubstatus` 是一条以 worker 读到的子状态为条件的 `UPDATE`，行已变则 `RuntimeReadConflictError` 重读，不在事务里先复读再写），保留其已提交投影再广播；`substatus_change` 同样带完整主状态，避免新子状态压掉旧主状态后丢失最终主状态。归档、错误通知 dismiss、循环终态清理也复用该小列投影，不在异步副作用结束后回读最新状态冒充原事务。
- 换模型清旧报错（`narrator-persistence.ts:clearProviderUnavailableError`）：`updateModel` 存下不同的模型后，会话为 `idle` 且 `errorMessage` 是供应商不可用（`provider-availability-error.ts:isStoredProviderUnavailableError`，只认 NarraFork 自己写的那几句）时，同一事务里清掉 `errorMessage/errorRetryable`、`error` 子状态和这条报错卡片（在最新 20 行里按原文找），再广播 `messages_deleted` 与 `substatus_change`。上游报错、运行中的会话、重存同一个模型都不动；失败只记 warn，不影响已保存的模型。批量迁移及其撤销只对带这类报错的会话调用它。
- `updateStatus` 的 `keepIdleError`（需同时给 `substatus`，调用方在 `narrator-session.ts`）：读到会话已是 `idle` 且子状态含 `error` 时，只在事务里复核观测行（`assertNarratorRead`）后返回 `false`，不写库、不分配版本、不广播；并发变化让复核冲突而不是被覆盖（`narrator-persistence.ts:updateStatus`）。
- 状态版本：一个进程级、热重载保留的 `statusEpoch` + 单调 `statusRevision`，无按会话增长的后端版本缓存；事务回滚留下 revision 空隙允许。panel 与 list 快照在同步读状态之前分配版本，不能等占用索引等异步读取完成后才编号，否则旧快照会冒充新状态；panel 取详情小列，list 仍只取轻量列。
- 完整状态帧与 panel 快照经 `committedNarratorStatusPatch` 异步附可选精确 `messageCount`：用提交时内部 `messageVersion` 与 worker 单 SQL 计数快照版本对齐，同会话/同版本在途共享，错配或失败省略计数，不回退主线程或上界列。list 快照不加此计数；错误提示另行落库导致消息版本变化时，为该后续提交重新分配状态版本，不能提升原旧状态补丁。
- 公开分享的 `status_change/substatus_change`（含快照）只保留 `type/narratorId/status/substatus/turnStartedAt/updatedAt/messageCount/statusEpoch/statusRevision/backgroundWorkActive`；精确计数与状态版本可见，但内部 `messageVersion`、错误详情和联动归档信息不可见（`narrator-ws.ts:projectPublicNarratorEvent`）。
- 执行设备提示：`execution-device-events.ts` 将设备元数据/在线状态/撤销，以及 OAuth grant/client、项目/会话访问、执行主体变化合并为 100ms 一帧的 `execution_devices_changed`，全局发送但仅带 `type`，不携带设备或授权数据；`broadcastToAll` 排除匿名公开分享。提示只使客户端重读会话设备 HTTP 接口，不作为设备授权来源。
- 心跳：30 秒 ping，90 秒无 pong 视为超时；会话过期用关闭码 4001；关闭中用 1012 拒绝新连接和消息（`ws-handler.ts`）。会话变化由 `session-revalidation.ts` 复核。

## 从哪读起
- `server/http-dispatcher.ts`：请求入口与 WS 升级。
- `server/app.ts`：中间件顺序与路由表。
- `server/middleware/auth.ts`：鉴权主体与守卫。
- `server/websocket/ws-handler.ts`：通道分派、心跳。
- `server/websocket/narrator-ws.ts`：叙述者订阅与广播。

## 改它时
- 改公共监听协议先跑 `server/lib/__tests__/http-listener-protocol.test.ts`：它验证 TLS 开关、HTTP/2 的 SSE 取消、HTTP/1.1 和 WebSocket 同端口兼容。
- 新增路由组：新文件 `new Hono()`，在 `app.ts` 里用 `app.route("/api/xxx", …)` 挂载；挂在 `app.use("/api/*", requireSessionAuth)` 之前的就是公开/特殊鉴权路由，只有确有需要才放前面（顺序即规则）。`auth-oauth-boundary.test.ts`、`session-gate.integration.test.ts` 钉着 OAuth 令牌不能走普通会话路由。
- 新增 WS 通道：`ws-handler.ts` 的 `WSData` 联合、`resolveWSData`、`wsHandlers` 的 open/message/close 分派，以及 `validators/websocket.ts` 的消息校验；会话变化要接入 `session-revalidation.ts`（`session-revalidation.test.ts`、`session-socket-revalidation.test.ts`）。
- 改叙述者补拉或发送路径：`narrator-ws.test.ts`、`catch-up-buffer.test.ts` 覆盖重叠订阅、缓冲溢出、两批总字节数、积压及丢帧。恢复的客户端分流见[数据获取与实时同步](../frontend/data-flow.md)。
- 新增需要 git 的路由：加进 `app.ts:GIT_REQUIRED_RULES`。
- 新增叙述者通道的服务端消息：改 `narrator-ws-types.ts` 的联合；高频输出要合并节流并处理背压，见 [主线程性能规则](main-thread.md)。

## 相关
- [事件总线](event-bus.md)
- [错误与校验](errors-validation.md)
- [启动与进程](boot.md)
