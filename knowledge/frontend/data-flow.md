---
id: frontend.data-flow
title: 数据获取与实时同步
summary: api 客户端与令牌、React Query 默认值与错误提示、业务传输抽象、叙述者 WebSocket 单连接管理器与 hooks。
anchors:
  - frontend/lib/query-client.ts
  - frontend/lib/business-transport.ts
  - frontend/lib/stalled-reads.ts
  - frontend/build/remote-boundaries.ts
  - frontend/lib/ws.ts
  - frontend/lib/narrator-ws-manager.ts
  - frontend/lib/narrator-ws-manager.test.ts
  - frontend/hooks/useNarratorWS.test.ts
  - frontend/lib/narrator-status-version.test.ts
  - frontend/hooks/useNarratorWS.ts
  - frontend/hooks/useRecentTabsWS.ts
  - frontend/components/WSConnectionAlert.tsx
  - frontend/hooks/usePlatform.ts
  - frontend/lib/api-error.ts
  - frontend/lib/api/client.ts
  - frontend/lib/api/index.ts
  - frontend/lib/api/misc.ts
  - frontend/lib/api/types.ts
  - frontend/lib/page-lifecycle.ts
  - frontend/lib/ws-status.ts
  - frontend/lib/ws-status.test.ts
  - frontend/components/WSConnectionAlert.browser-fixture.tsx
  - frontend/components/WSConnectionAlert.browser.test.ts
  - frontend/lib/ws-test-utils.ts
keywords:
  - /ws/narrator
  - narratorWSManager
  - useNarratorWS
  - businessTransport
  - queryClient
  - ApiError
  - narrafork_token
  - Authorization Bearer
  - suppressErrorToast
  - reportMutationError
  - catch-up 游标
  - streaming_snapshot
  - onHistoryRecovery
  - sync_check
  - 断线恢复
  - WSConnectionAlert
  - setWSStatus
  - dismissWSOutage
  - 断线横幅
  - observePageLifecycle
  - /api/health
  - usePlatform
  - REMOTE_BUILD
  - 重连
  - 订阅粒度
status: draft
verified_at: 04f358410611c6fd040ee399200ea8ba0b049b8c
---
# 数据获取与实时同步

前端用 `frontend/lib/api/` 的类型化客户端发 REST 请求，TanStack Query 管缓存，叙述者的实时事件走一条全局共享的 `/ws/narrator` WebSocket。

## 关键规则
- 会话令牌存在 `localStorage["narrafork_token"]`，`frontend/lib/api/client.ts:getToken/setToken/clearToken` 读写；`request<T>` 自动加 `Authorization: Bearer`，非 2xx 抛 `ApiError`（带 `status`、`data`），401 且服务端判定会话失效、当前 token 仍等于该请求实际发送的 token 时才清令牌（`clearTokenIfSessionInvalid`）；`authorizedFetch` 用 Response WeakMap 保存实际凭据，迟到旧会话 401 不注销新会话。令牌变化通过 `onTokenChange` 通知（VS Code 宿主桥依赖它）。`endSession` 先本地清令牌，再带 `keepalive` 发 `POST /api/auth/logout`（3s 超时，失败忽略）。
- 所有 HTTP/WS 出口走 `business-transport.ts:businessTransport`（`request` / `upload` / `openSocket`）。原生实现用 `fetch`/XHR/`WebSocket`；远程访问构建（`frontend/vite.remote.config.ts` 的 `remoteModuleBoundaries`，映射表在 `frontend/build/remote-boundaries.ts`）把它整个换成 `frontend/remote/business-transport.ts`，因此业务代码不应直接调 `fetch`/`new WebSocket`。
- 原生实现的 GET 经 `stalled-reads.ts:fetchRead`。断网或代理断路时发出的请求可能永远没有回应也不报错，HTTP/1.1 每个主机只有 6 个连接，占满后 WS 连上了页面也读不到东西，只有刷新能解开。叙述者套接字确认旧连接已静默失效（握手超时、探活或心跳无回应、回到前台强制重连）后，新连接一打开就在通知监听器之前调 `retryStalledReads`：取消还没收到响应头的 GET 并重发，每次重连最多一次；不给请求另设期限，慢接口不会因为慢被重复请求。叙述者套接字第一次连上之前（登录页、首屏）原样调 `fetch`。其他方法不重发；服务端正常关闭后的重连不触发，免得刚启动就被重复请求压住。
- Canvas 的 Dockview 资源面板与独窗共用 `PreviewById`，只凭 ID 在确认登录后经 `api.getToolCallDetail` 读取可见行，文件再走 `authorizedFetch` 构建。恢复后尚未显示的标签不取详情，切走会取消未完成的首次读取；已获授权的标签保留 iframe 和未保存输入。切账号、换宿主或换工具行丢弃之前的请求和渲染。同页草稿仅按登录身份与工具行关联，不写入布局。
- `frontend/lib/api/index.ts:api` 是各领域对象（`projectsApi`、`narratorsApi`、`gitApi`、`knowledgeApi`…）展开合并而成的单一入口，hooks 里统一写 `api.xxx()`。路径经 `apiUrl` 加挂载前缀，不要手写 `/api`。
- [完整性检查](../data/storage.md)的 `DatabaseIntegrityCard` 通过 `lib/api/misc.ts` 发起一次短请求，后续只轮询状态。取消状态请求不会取消服务器任务，取消任务须另发带任务 ID 的请求。
- `lib/query-client.ts:queryClient`：`staleTime` 5s、`gcTime` 2min、查询重试 1 次；mutation 默认 `onError` 弹全局错误 toast，mutation 自己渲染错误时设 `meta.suppressErrorToast`；自带 `onError` 的乐观更新需手动调 `reportMutationError` 才会出 toast。
- `lib/ws.ts:buildWsUrl`：开发态直连 Vite 端口时绕过 Vite 的 WS 代理直接连后端端口；否则按页面 origin + 挂载前缀拼地址。`safeCloseWs` 处理 CONNECTING 状态下关闭的告警。
- `narrator-ws-manager.ts:narratorWSManager` 是进程内单例：全站只有一条 `/ws/narrator`，按叙述者引用计数订阅，订阅粒度 `list | panel | messages | activity`（一个叙述者只有所有句柄都是 `activity` 时才停在最轻级别），再把消息按 `narratorIds`/`types`/`typePrefixes` 分发给监听器。断线重连指数退避 1s→30s；`online`/`offline` 事件维护 `networkOffline`，离线时自动重连暂停，但每次退避定时器到点前会再问一次 `navigator.onLine`，漏掉 `online` 事件也不会卡在离线；横幅和面板上的手动重连走 `reconnect({ manual: true })`，忽略浏览器的离线判断直接开新套接字；页面隐藏 ≥60s 回来强制重连，回来时没有套接字就不等退避、立即重试；握手期限由 `lib/ws.ts:HandshakeDeadline` 管（终端管理器共用），`online` 不会提前关掉还在握手的套接字。页面隐藏时、或还没连上过不知道服务器多快时是 `CONNECT_TIMEOUT_MS`=30s；页面可见时是上次握手耗时的 3 倍，至少 3s，从第二次错过起每次翻倍，到 30s 封顶，到期不走退避直接重试。回到前台时按已用时间重新判断，回来前就卡住的立即换；错过次数只在连上后或 60s 没再错过时清零，来回切标签页或窗口获得焦点都不清，否则变慢的服务器会被一直掐断。到期关闭不留 `safeCloseWs` 那 1s 宽限，因为 Chromium 对同一地址一次只放行一个握手，叙述者和终端的套接字会互相堵；所以两者共用 `pageHandshakes` 里的耗时，终端管理器随标签页隐藏卸载重建后也还记得。不能改成固定的短期限：Chromium 按渲染进程把握手完成前关掉的连接记为失败、给之后的握手加延迟（Chrome 146 实测：连续失败 10 次以内不到 60ms，约 14 次起 1–5s），刷新保留进程，以前固定 10s 超时在慢服务器上会越掐越慢；`reconnect()` 本身（换凭据、手动重连、套接字已断）仍会换掉在握手的套接字。聊天房间订阅每帧最多 `CHAT_ROOM_SUBSCRIBE_BATCH_SIZE`=50 个。
- 原生[消息列表](narrator-ui/message-list.md)以单会话 `messages` + `onHistoryRecovery` 订阅：挂载（即使离线）和重订前通知 `begin`，不带旧式 `version/catchUpCursor`；仅当前连接、会话和 `subscriptionRequestId` 对应的 `streaming_snapshot` 令该窗口 `ready`，再用 REST 恢复历史。兄弟面板、过期请求和无定向快照都不能代为确认。当前请求等快照 15 秒仍未就绪时重连，即使仍有心跳或兄弟面板已就绪。超过 1 秒未收到回执，文档会独立走有界 REST 复核，仍未就绪时每轮结束 15 秒后再查；这不等于订阅确认，就绪后仍要重验。`incomplete` 快照仅确认订阅，不清空已有流式内容。
- 窗口模式不以 `catch_up/sync_ok` 确认历史。`checkSync` 对同一叙述者逐个通知已就绪窗口重验，不额外发 `sync_check`。REST 重验说明不了套接字是否还活着，所以回到前台走 `sync` 时，`_probeReadyWindow` 会借一个已就绪窗口发一帧 `sync_check` 探活：`SYNC_PROBE_TIMEOUT_MS`=5s 内没有任何帧就重连，回应按 `syncProbeRequestId` 丢弃，不触发重读。页面上没有会话窗口时不探活，仍靠 60s 心跳超时。重验分两种：订阅没断过的例行核对（窗口得到焦点、发送后）通知 `recheck`，消息列表可以跳过刚读过的行；`full_reload` 和监听器抛错漏掉帧时通知 `ready`，整段重读。`full_reload` 也只触发已就绪的目标窗口重验，尚未就绪的等订阅快照；无定向的通知覆盖该会话各窗口。`subscribe_denied` 作废请求并通知界面撤下历史，兼容此帧的 `requestId` 定向字段；未定向的撤权对该会话所有窗口生效。
- 无窗口订阅时，旧式 `sync_check` 优先给持有文档快照的订阅。旧协议补拉失败或文档未完整应用批次时请求重载，游标和版本一起提交。只有流式、翻译等回调而无快照的 hook 不推进游标；切换会话、回调作用域或订阅模式时，旧回调与其快照同时失效（`useNarratorWS.test.ts`、`narrator-ws-manager.test.ts`）。
- 小型控制面恢复：`narratorWSManager.onControlPlaneRecovery` 只在合并后的前台恢复选择 `sync` 且连接仍在线时触发；普通帧、心跳不触发，真正重连走 `onConnectionChange`。面板、Agent 收件箱、执行设备和无人值守状态各自对账，不为此增加常态轮询。
- `useNarratorWS` 接收 `danger_reflection_resolved` 时，`decision: "deny"` 加布尔 `failed: true` 映射为检查失败；普通 `deny` 仍是明确拒绝。不从原因文案推测结果。
- `useNarratorWS.ts:coerceNarratorStatusPatch` 对 `status_change` 和带主状态的 `substatus_change` 只接收状态白名单：`status`、合法 `substatus`、`turnStartedAt/updatedAt`、`errorMessage/errorRetryable`、`archivedWithNarratorId`、`backgroundWorkActive`、非负安全整数 `messageCount`，另保留 `statusEpoch/statusRevision`。完整子状态帧与主状态帧走同一路径；旧的仅标签 `substatus_change` 仍走稀疏回调。缺省字段不清空，显式 `null` 才清空可空值。面板直接合并缓存；可选精确 `messageCount` 缺省时保留原计数，不能当作零或触发每帧详情读取。完整补丁无需再 GET 详情，旧稀疏状态帧只在跨运行生命周期边界时兜底读取，`working ↔ waiting` 不触发该读取。
- 状态乱序水位（`narrator-ws-manager.ts`）：同一 socket 接受一个服务进程 epoch；合法版本的完整 status/substatus 帧先拒绝旧 epoch 和小于该会话 live 水位的 revision，相等允许。普通 live 帧推进共享 live 水位；带 `subscriptionRequestId` 的快照只推进实际接收 listener 的水位，不推进共享水位，以免压掉兄弟 listener 尚未收到的 live 帧；未知请求的版本快照直接丢弃。无合法版本的 legacy 帧不制造排序保证，仍兼容分发。新连接清水位和旧分发队列，最后一个会话订阅解除时清对应会话水位。
- 状态与通知意图分离：管理器丢弃同 epoch 的过期 live `idle+unread` 主状态时，若有字符串 `turnStartedAt` 且非定向快照，会转成本地 `status_notification`，不重放旧状态；RecentTabs 仍须验证当前已接受状态的 epoch/turn 与 `idle+unread` 资格。完整 `substatus_change` 是 `stateOnly` 对账，不作为新的完成声音/PWA 意图；late done 的原 `backgroundWorkActive` 与回合去重不能被更晚的子状态帧替代（见[最近标签页](../collaboration/recent-tabs.md)）。
- 轻量 `list_state_snapshot` 不推进完整状态水位；`useRecentTabsWS.ts` 用只读 `isStatusVersionStale` 检查共享 live 水位，再以列表域独立水位过滤状态字段（见[最近标签页](../collaboration/recent-tabs.md)），不会用一次列表快照压住面板的完整错误/归档字段。
- 连接状态：各 WS 管理器用 `ws-status.ts:setWSStatus/removeWSStatus` 登记自己的连接是否在线（可带 `reconnect` 回调），`useVersionCheck` 读 `hasDisconnected()`。`ws-status.ts` 给每一段“至少一条断开”的时间编号（`getVisibleOutage`，全部恢复时归零），`WSConnectionAlert` 订阅它：任一连接断开时显示横幅，全部恢复就消失；关闭按钮 `dismissWSOutage` 只藏当前这一段，下次断开再出现。重连按钮 `reconnectDisconnected` 只重连断开的那几条，按下后显示“正在重连…”，连上即消失，5s（`WS_RECONNECT_FEEDBACK_MS`）还没连上就恢复按钮。横幅不监听回到前台，由各管理器自己恢复；以前它也重连一次，会掐掉管理器刚发起的握手。手机宽度下横幅缩成一行，左边让出 `WS_ALERT_MOBILE_LEFT_CLEARANCE_PX`=64px 给左上角的菜单按钮（390px 宽时各页菜单按钮右沿 40–54px），导航抽屉打开时隐藏；安装版窄窗口开着 Window Controls Overlay 时整体下移一条标题栏高（`--nf-wco-strip-height`），不压原生窗口按钮和标题栏行里的菜单按钮；`WSConnectionAlert.browser.test.ts` 在 320/390/1440 宽、中英文下核对，`wco-pages.browser.test.ts` 在真实页面上核对菜单按钮仍可点。`page-lifecycle.ts:observePageLifecycle` 被叙述者与终端 WS 管理器、git 订阅共用：只看 `visibilitychange` 不够，进入 bfcache（`pagehide`）和标签冻结（`freeze`）可能没有先触发它，所以另听 `pageshow`（`persisted`）与 `resume`，这些是“套接字已死”的确定信号，不依赖可能仍报 `OPEN` 的 `readyState`；事件目标可注入以便测试。
- 平台与功能可用性：`hooks/usePlatform.ts` 现在只是 `/api/health`（`staleTime`/`gcTime` 无限，一次取回）的投影；多数“能力”是写死的常量（远程构建下 `LOCAL_ONLY` 为不支持），`useDatabaseCapability` 恒返回 `undefined`，不要指望它做运行时协商。
- 终端 WebSocket 不在该管理器里，见[面板与布局](panels.md)。

## 从哪读起
- `frontend/lib/api/client.ts`：`request`、`authorizedFetch`、错误解析。
- `frontend/hooks/useNarratorWS.ts`（约 2200 行）：把管理器事件翻成叙述者面板状态的 hook；`useRecentTabsWS.ts` 同类。
- `frontend/hooks/use*.ts`：一个领域一个 hook 文件（`useProjects`、`useGit*`、`useKnowledge`、`useOutline`、`usePermissions`…），内部是 `useQuery/useMutation` + 查询键与 invalidate 约定（例如 `useProjects.ts:invalidateProjectDeleteQueries`）。

- 问卷及审批持久草稿的 `decisionLoginScope` 与页面内的 `generation` 分开。认证仍按当前代际核对；本次登录的非凭据随机标识仅用于隔离草稿，不用来鉴权。见[登录与会话令牌](../security/auth/index.md)。
## 改它时
- 加一个 REST 接口：在 `frontend/lib/api/<领域>.ts` 加方法并并入 `api/index.ts` 的 `api`，路径不写 `/api` 前缀；远程访问构建只放行 `remote/` 里 `resolveRemoteRequestRule` 允许的请求，新接口若要在远程可用要同步 `shared/remote-access/request-policy.ts:resolveRemoteRequestRule` 的规则表（`frontend/remote/` 下 `bootstrap`、`recovering-transport`、`selection`、`socket` 等有对应 `.test.ts`）。
- 加一个叙述者 WS 事件类型：服务端广播之外，前端要在 `useNarratorWS.ts`（或对应监听器）里处理，并考虑订阅粒度——只订 `activity` 的界面（如[首页](dashboard.md)）只收到有限的事件集合；管理器的行为由 `lib/narrator-ws-manager.test.ts` 覆盖。
- 改状态时序：`lib/narrator-status-version.test.ts` 覆盖等时间戳乱序、完整子状态与主状态排序、兄弟 listener 不被定向快照压住、未知请求不能建立 epoch、连接重置与 legacy 兼容；最近标签页列表域另看 `hooks/useRecentTabsWS.test.ts`，不能以轻量快照推进完整状态水位。
- 直接用 `fetch`/`new WebSocket` 会绕开 `businessTransport`，远程构建下失效；新增被远程构建替换的模块要改 `frontend/build/remote-boundaries.ts` 的映射。
- 改断线横幅或 `ws-status.ts`：`lib/ws-status.test.ts`（断线编号与关闭只管当前一段）、`components/WSConnectionAlert.browser.test.ts`（布局、重连反馈、关闭、抽屉打开时隐藏）；横幅固定在页面顶部，手机宽度下改位置要确认菜单按钮（`MobileNavButton`/`MobileNavFallback`）没被挡住。
- 改全局 query 默认值或 mutation 错误处理：`lib/query-client.test.ts`；改 `request` 的错误与令牌清理：`lib/api/client.test.ts`、`lib/api-error.test.ts`；改 URL 拼装：`lib/ws.test.ts`。

## 相关
- [应用框架与路由](shell-routing.md)
- [会话界面](narrator-ui/index.md)
- [面板与布局](panels.md)：终端连接与布局持久化。
- [国际化](i18n.md)：错误文案经 `describeApiError` 本地化。
