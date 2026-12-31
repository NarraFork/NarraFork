---
id: collaboration.gateway
title: IM 网关
summary: IM 平台接入（Telegram/Discord/Slack/飞书/微信/QQ/Webhook）、会话映射、命令；钉钉不在网关里。
anchors:
  - server/gateway/
  - server/routes/gateway.ts
  - server/db/schema.ts
  - frontend/components/settings/GatewaySection.tsx
  - frontend/routes/settings/gateway.tsx
  - frontend/lib/gateway-config.ts
  - shared/gateway-status.ts
keywords:
  - /api/gateway
  - /api/gateway/webhook
  - /api/gateway/status
  - /api/gateway/reload
  - gateway_session_mappings
  - gateway_config
  - GATEWAY_ENABLED
  - GATEWAY_RATE_LIMIT_PER_MINUTE
  - GATEWAY_SESSION_IDLE_MINUTES
  - GATEWAY_STREAMING
  - GATEWAY_WEBHOOK_SECRET
  - TELEGRAM_BOT_TOKEN
  - 网关
  - IM 接入
  - 微信扫码登录
  - /new
  - /approve
status: draft
verified_at: 08c8a8e823a0141eb2c4cb31b096d8ddaad05a8d
---
# IM 网关

把 IM 平台和叙述者桥接起来：入站是 IM 消息 → 找到或新建叙述者 → `sendMessage`；出站是监听事件总线上的叙述者事件，流式或整条回发到 IM（`server/gateway/gateway.ts` 头注释与实现）。

## 关键规则
- 平台清单是 `GATEWAY_PLATFORMS`：telegram、discord、slack、feishu、webhook、weixin、qqbot（`server/gateway/types.ts`）。网关目录下没有钉钉实现；钉钉只作为"外部提醒"的 webhook 渠道存在，见 [通知与注意力](notifications.md)。
- 会话映射表 `gateway_session_mappings`：`(platform, chat_id, user_id)` 唯一，指向一个叙述者（叙述者删除时级联删除映射），可带 `project_id`、`app_user_id`（两者在项目/用户删除时置空）；还有 `last_message_at`。
- 入站顺序（`gateway.ts:handleInboundMessage`）：按 `platform:userId` 限流（默认每分钟 20 条，`rateLimitPerMinute` 配成 0 则不限；超限回一句提示后丢弃；限流器随网关停止清掉，新上限在重载后生效）→ 解析命令 → 通过引用消息批准/拒绝权限（`handlePermissionByQuote`）→ 转发给绑定叙述者（`forwardToNarrator`）。
- 空闲重置：`sessionIdleMinutes`（默认 0 即关闭）大于 0 时，映射超过该时长没有新消息就删除并新建，回复一句"会话已过期"（`getOrCreateMapping`）。
- 命令（`handleCommand`）：`/new`（同 `/reset`，删除映射，下条消息新建叙述者）、`/model`、`/status`、`/stop`、`/list`、`/search`、`/switch`、`/approve`、`/deny`、`/help`。
- `/list` 按侧栏顺序列最近标签：文件夹、项目只是一行字，不编号；只有带叙述者 id 的会话标签编号，能被 `/switch` 选中。团队标签一律不列（连名字也不出现）：IM 驱动不了团队会话，且没有映射时用的是自动选出的账号（`resolveAppUserId`，可能是管理员），它固定的团队不该给发送者看；只剩团队标签时回复"没有最近标签"（`handleListCommand` 读完就滤掉 `type: "team"`，`recent-tabs-consumers.test.ts` 守着）。
- IM 发送者没有经过验证的 NarraFork 身份：新映射的 `appUserId` 由 `resolveGatewayAppUserId` 取用户表中最早创建的 5 个用户：只有一个就用它；多个时取其中第一个管理员，其中没有管理员则取最早创建的。该 id 会成为该轮对话读知识库的 ACL 主体，不只是显示用。
- 团队会话不能从 IM 驱动（原因：发送者身份不可证，会污染多人共享对话的发言归属），逐分支：
  - 普通消息：映射指向团队叙述者（协调者或其子代理）时不转发，回复"请去 NarraFork"（`forwardToNarrator` 里的 `refuseTeamSession`）。
  - `/model <名称>` 经 `narratorService.updateModel` 保存，与页面上换模型同一条路径。
  - `/model`、`/status`、`/stop`、`/approve`、`/deny`：映射指向团队叙述者时同样拒绝，`/status` 也不透露任何状态。
  - 引用消息批准/拒绝：被等待的是团队叙述者的调用时拒绝（`refuseTeamDecision`）。
  - `/switch`：先过项目检查，再拒绝切到团队会话（先检查项目是为了不让发送者借此探测别的项目里哪些 id 是团队）。
  - `/new`、`/reset`、`/list`、`/search`：不受此限制。
  - 出站：团队会话的流式回复、工具/权限消息、错误和最近标签页状态提醒一律不发（`isTeamSession`）；唯一例外是 `notification-service.ts` 的"等待成员"提醒（见[通知与注意力](notifications.md)）。
- 配置：整个实例只有一份，取 `resolveGatewayConfigOwner`（最早创建的 5 个账户里第一个管理员，没有管理员则取最早的账户）的偏好 `user_preferences.gateway_config`，与环境变量合并，环境变量优先（`server/gateway/config.ts`：各平台 `TELEGRAM_BOT_TOKEN`、`DISCORD_BOT_TOKEN`、`SLACK_BOT_TOKEN`+`SLACK_APP_TOKEN`、`FEISHU_APP_ID/SECRET`、`GATEWAY_WEBHOOK_SECRET`、`WEIXIN_TOKEN`、`QQ_APP_ID` 等，以及 `GATEWAY_ENABLED`、`GATEWAY_RATE_LIMIT_PER_MINUTE`、`GATEWAY_SESSION_IDLE_MINUTES`、`GATEWAY_STREAMING`、`GATEWAY_DEFAULT_PERMISSION_MODE`、`GATEWAY_DEFAULT_PROJECT_ID`）。权限模式没有配置时为 `default`（逐项询问）；`allowedUsers` 为空表示谁都不能用，QQ 则看 `dmPolicy`/`groupPolicy`，没有配置时为 `open`（设置页新增 QQ 时填 `allowlist`）。
- 启停（`gateway.ts`）：`start`、`stop`、`reload` 排队逐个执行，`shutdown` 不排队。`reload(platforms?)` 先读新配置（读失败则运行中的网关不变），再由服务端对比新旧配置：没启动、总开关或任何全局项有变、没给 `platforms`，都完整停止再启动；否则只重连有变化的平台和 `platforms` 列出的平台。总开关关闭或没有启用的平台时停止，`started` 为 false。
- 连接状态：每个启用的平台有一条 `PlatformRuntime`，状态类型在 `shared/gateway-status.ts`。凭据不全不连接（`missing_credentials`）；一次连接最多等 30 秒（`timeout`）；失败的适配器立即断开，之后新建适配器重试，间隔从 5 秒加倍到 60 秒，共 10 次。只有当前适配器的消息会处理。平台给的错误经 `connection-error.ts` 去掉凭据和地址路径后才返回给页面。状态只反映最近一次连接的结果，不跟踪连上之后的掉线。
- 飞书只连 open.feishu.cn；SDK 的 `start()` 不等连接完成，是否连上看 `onReady`/`onError`。
- 代理：Telegram、飞书、微信、QQ 的收发都走平台代理，飞书的 REST 与事件长连接共用一个代理 agent。Slack、Discord 只有 REST 经 `outboundFetch` 走平台代理，收消息的长连接直连：Bun 下它们用的是全局 `WebSocket`，SDK 的代理选项不起作用。下载用户发来的图片（`convertImages`）用消息所属平台的代理，日志里只记主机和状态码；平台报错先经 `describeConnectionError` 再写日志；微信扫码用卡片上当前的选择，随 `qr-start` 提交，不必先保存。
- 出站广播（`gateway.ts:subscribeToEvents`）：用 `eventBus.onBroadcast` 只订阅 `stream_event`、`tool_started`、`tool_completed`、`permission_request`、`message`；`isForChat` 在发出事件时同步判断，没有对应流式消费者的文本增量、非助手或空白消息不建任务。其余经 `trackWork` 按发出顺序执行，文本增量因此不会越过它前面的工具边界；停止时等已建的任务做完。
- 流式回发：网关把该叙述者的文本增量与工具边界喂给 `stream-consumer.ts`，它累积文本增量，周期性编辑同一条 IM 消息，工具边界处收尾并另起一条，带限流自适应退避；只在 `streaming` 不为 false（默认开）且平台适配器支持编辑（`supportsEdit`）时启用。
- 路由：`/api/gateway` 的 `status`、`reload`、`sessions`（GET 列表、DELETE `:id`）、`weixin/qr-start`、`weixin/qr-poll`，整组只给管理员（`requireAdmin`）；`status` 与 `reload` 都返回各平台状态和配置归属者 `configOwner`；webhook 入口 `POST /api/gateway/webhook` 在 `app.ts` 中公开挂载，靠 HMAC-SHA256 签名校验而非会话令牌（`platforms/webhook.ts`），总开关或 Webhook 自己的开关关闭时返回 404。`GET /sessions` 与 webhook 入口查映射走读 Worker（`worker-required`，带请求 signal；`routes/gateway.ts:handleWebhookRequest`）；webhook 映射指向团队叙述者时返回 409 `TEAM_SESSION_NOT_FROM_IM`。

## 从哪读起
- `server/gateway/gateway.ts`：单例 `gateway`，启动/停止/重载、入站、命令、出站。
- `server/gateway/base-adapter.ts`、`types.ts`：适配器基类与 `PlatformAdapter` 接口。
- `server/gateway/platforms/`：各平台适配器。
- 测试：`server/gateway/__tests__/`（重载、飞书与 Discord 适配器、stream-consumer 中止、worker 准入、微信媒体等）、`server/routes/__tests__/gateway-routes.test.ts`。

## 前端
- `frontend/routes/settings/gateway.tsx` + `components/settings/GatewaySection.tsx`：网关设置页（平台开关、凭据、重载、微信扫码），在「账号与应用」分组、只给管理员。读写当前管理员偏好里的网关配置（`PATCH /api/user-preferences` 的 `gatewayConfig` 只接受管理员）；当前管理员不是 `configOwner` 时提示并停用保存。没保存过的权限模式只显示成「逐项询问」，不写进配置（`frontend/lib/gateway-config.ts`）。

## 改它时
- 加一个 IM 平台：`server/gateway/types.ts` 的 `GATEWAY_PLATFORMS` 与配置类型、`config.ts` 的环境变量读取、`gateway.ts` 里 `createAdapter` 的 `switch` 与 `REQUIRED_CREDENTIALS`、`platforms/` 下继承 `BaseAdapter` 的适配器（`connect` 失败时把原因写进 `lastError`，`disconnect` 要能收拾连到一半的状态）、前端 `gatewayProxyScope_*` 文案；`routes/gateway.ts` 的 reload 用 `GATEWAY_PLATFORMS` 过滤平台名。
- 加一条命令：`handleCommand` 的分支与 `/help` 文本、`server/lib/i18n.ts` 里 `gateway.*` 文案；凡会驱动或透露会话状态的命令都要先过 `refuseTeamSession`，否则破坏"团队会话不受 IM 驱动"。
- 加出站通知类型：必须先判断 `isTeamSession`；测试 `server/gateway/__tests__/recent-tabs-consumers.test.ts`、`stream-consumer-abort.test.ts`、`worker-admission.test.ts`。
- 改 `gateway_session_mappings`：`server/db/schema.ts` 与 `postgres-schema.ts` 两处；该表不在 `snapshot-protocol.ts` 的导出清单里，不随数据导出。

## 相关
- [通知与注意力](notifications.md)
- [团队](teams/index.md)
