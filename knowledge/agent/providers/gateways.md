---
id: agent.providers.gateways
title: 网关类提供商
summary: NUG、TokenDance、CommandCode 与 OpenCode 等经网关或中转接入的提供商：适配器委托、图片去重、出口中继、路由与恢复动作。
anchors:
  - server/lib/agent/nug-provider.ts
  - server/lib/agent/nug-image-dedup.ts
  - server/lib/agent/nug-delegate-config.ts
  - server/lib/agent/gateway-events.ts
  - server/lib/nug-relay/
  - server/routes/nug.ts
  - server/lib/agent/tokendance-provider.ts
  - server/lib/tokendance-runtime.ts
  - server/services/tokendance-service.ts
  - server/routes/tokendance.ts
  - shared/tokendance.ts
  - frontend/lib/api/tokendance.ts
  - frontend/lib/tokendance-recovery.ts
  - frontend/components/providers/tokendance-flow.ts
  - frontend/components/settings/TokenDanceRechargeDialog.tsx
  - frontend/components/settings/TokenDanceRechargeDialog.test.tsx
  - frontend/components/settings/TokenDanceRecoveryHost.tsx
  - frontend/routes/settings/providers.tokendance.callback.tsx
  - frontend/lib/qr.ts
  - server/lib/agent/commandcode-provider.ts
  - server/lib/agent/commandcode-session.ts
  - server/lib/commandcode-manager.ts
  - server/lib/commandcode-models.ts
  - server/lib/commandcode-protocol.ts
  - server/routes/commandcode.ts
  - frontend/lib/api/commandcode.ts
  - server/lib/agent/opencode-session.ts
  - shared/opencode-go-endpoint.ts
  - frontend/components/providers/channel-health.ts
keywords:
  - NugProvider
  - NUG
  - TokenDance
  - TokenDanceProvider
  - CommandCode
  - OpenCode Go
  - nug-relay
  - /v1/relay
  - /api/nug
  - /api/tokendance
  - /api/commandcode
  - x-opencode-session
  - CommandCode-Session-Id
  - imageRef
  - top_up_balance
  - reauthorize_api_key
  - api_key_quota
  - ~/.commandcode/auth.json
  - 渠道健康
  - relay-status
status: draft
verified_at: 7476b143f
---
# 网关类提供商

这几类不自己实现完整线协议，而是委托通用适配器并经网关或中转出站：NUG（统一网关）、TokenDance、CommandCode，以及按主机识别的 OpenCode 网关。

## 关键规则
- `NugProvider` 内部委托 Anthropic/OpenAI 并走 NUG 网关；`TokenDanceProvider` 按所选协议委托 Anthropic/Gemini/OpenAI；CommandCode 不写新适配器，按模型选 Anthropic 或 OpenAI 适配器（`commandcode-protocol.ts`、`commandcode-models.ts`）。
- NUG `channelType:"codex"` 复用 `OpenAIProvider(apiMode:"codex")` 的统一会话树投影：子代理从 `codex-lineage.sessionId` 共享根 session/cache 并带 `collab_spawn`/parent lineage，不写通用 `prompt-cache-key:` trait；临时旁问的 Codex `session-id` / 缓存键取 side lineage.sessionId、body 保留自己的 session/thread，普通 Responses 则只用通用 `promptCacheKey`，所以子代理的二级 aside 可分别使用 Codex 根键与子线程键；reflection 复用父 turn。它只走 HTTP，保持 `store:false`、完整 history 和无 `previous_response_id`；非 Codex Responses 不投影这套 lineage。线协议覆盖在 `nug-codex-request-identity.test.ts` 与 `codex-chat-parity.test.ts`。
- NUG 和 TokenDance 把[重放请求](../cached-prefix-fork.md)交给独立委托，不改变主会话当前协议。`credentialRequestStart` 组合原请求的路由、连接与凭证校验；不能重放到已变更的渠道。NUG 的 Codex 工具取父请求实际声明，执行限制与声明分离。
- TokenDance 普通请求优先使用显式目录（包括凭证导入后的请求）；重放与其路由校验使用当前运行时目录，目录为空或模型已移除时不复用旧协议。只有未注册运行时的独立环境才允许重放使用目录快照。
- TokenDance 把会话 id、`transportSessionKey`、`stickySessionKey` 和借来的 `promptCacheKey` 都加上同一个凭证作用域后缀（`<id>:tokendance:<scope>`）再交给下层适配器，不同凭证不共用上游缓存，顺便提问借宿主的键时也和宿主落到同一个缓存（`tokendance-provider.ts:chat`）。
- NUG 图片去重：只在本次请求私有的图片块上操作，避免并发重放读取到被临时剥离的载荷。每张图带内容哈希 `imageRef`，网关确认缓存后才去掉内联数据只发引用，请求结束（成败皆然）必须还原；网关 409 缓存未命中则丢弃该确认并内联重发（`nug-image-dedup.ts`）。该逻辑只在 NUG 路径使用。
- NUG 客户端出口中继（`server/lib/nug-relay/`）：出口模式为本地直连/代理的 NUG 提供商，保持一条到网关 `/v1/relay` 的 WSS 连接（走该提供商的代理设置，改了代理会重连），按严格白名单（默认只有 `chatgpt.com`）响应拨号请求；客户端随 `NugProvider` 构造惰性创建。
- NUG 路由 `/api/nug`：模型列表与 `/relay-status`、渠道健康、账单订单、登录与 OAuth（`routes/nug.ts`）；网关事件在 `gateway-events.ts`。NUG 模型缓存与刷新见 [模型目录与来源](../model-catalog/sourcing.md)。
- TokenDance：`/api/tokendance/*`（OAuth 开始/完成/取消/恢复、连接、模型刷新、支付会话、余额）；恢复动作 `top_up_balance` / `reauthorize_api_key` / `api_key_quota` 由前端 `tokendance-recovery.ts` 转成对话框事件，只认自家诊断（`shared/tokendance.ts`、`services/tokendance-service.ts`）。
- 充值弹窗每次打开以新读的 `billingLoginAvailable` 判断：仅唯一、未停用的登录凭证可下单，旧后端还看 `unboundKeys`。本地登录不可用或收到 `reauthorize_api_key` 时引导去 TokenDance 设置重新授权，不自动下单；后台刷新不能遮掉已有订单。创建时 `billingConfig` 再校验，拒绝日志仅记状态码、错误码和白名单恢复动作。
- CommandCode：`/api/commandcode/{status,usage,models/refresh}`；凭据取设置页 API key，缺省回退 CLI 的 `~/.commandcode/auth.json`（`commandcode-manager.ts`）；按模型选 Anthropic 或 OpenAI 端点。
- CommandCode 会话头：`commandcode-session.ts` 为每个对话派生稳定的 `CommandCode-Session-Id`（对话 id 加命名空间的 sha256 → v4 UUID；无对话的请求用进程级 id），GOAT / Pro / Max 套餐发往 Provider API 的推理请求必须带（缺了 400 `session_id_required`），按 `commandcode.ai` 及其子域名判断；Command Code 提供商即使自定义 baseUrl（代理）也强制带；操作者 `extraHeaders` 已设非空同名头（任意大小写）时不覆盖。
- OpenCode Go 的 `x-opencode-session` 路由头让同一会话落到同一上游以命中缓存，按主机判断是否 OpenCode 网关（`opencode-session.ts`）。
- 逐模型协议切换集合里 tokendance 取目录声明、CommandCode 除 `gemini-compatible` 外全部、NUG 不可切换，见 [适配器与历史构造](adapters.md)。

## 从哪读起
- `server/lib/agent/nug-provider.ts`、`tokendance-provider.ts`、`commandcode-provider.ts`：三个适配器。
- `server/routes/nug.ts`、`tokendance.ts`、`commandcode.ts`：对应路由。
- 设置页区块 `NUGProvidersSection`、`TokenDanceSection`、`CommandCodeSection` 见 [设置页与路由](settings-ui.md)。
- 测试：`agent/__tests__/nug-*.test.ts`、`tokendance-provider.test.ts`、`opencode-session.test.ts`、`commandcode-session.test.ts`、`gateway-events.test.ts`；`routes/__tests__/commandcode-routes.test.ts`。

- Command Code 拉取成功且配置代际仍匹配后，先发布缓存再通知[本地模型库](../model-catalog/sourcing.md)发现新来源；失败或过期响应不会当作新目录发布。

## 改它时
- 改 NUG 图片去重要保证「请求结束（成败皆然）必须还原内联数据」，见 `nug-image-dedup.test.ts`、`nug-tool-images.test.ts`。
- 改出口中继：`nug-proxy.test.ts`、`nug-anonymous-protocol.test.ts`；白名单默认只有 `chatgpt.com`，加主机前先确认安全。
- 新增 TokenDance 恢复动作：`shared/tokendance.ts`、`tokendance-recovery.ts`、`TokenDanceRecoveryHost` 一起改，`tokendance-provider.test.ts` 回归。
- 改 CommandCode 端点选择：`commandcode-protocol.ts` 与 `commandcode-routes.test.ts`。
- 改 CommandCode 会话头：`commandcode-session.ts`；会话 id 必须确定性（provider 每轮重建），出站请求带头的路径是 `openai-provider.ts`/`anthropic-provider.ts` 的 `buildHeaders`/`buildRequestHeaders`、`routes/openai.ts` 的模型拉取、`commandcode-models.ts`，回归 `commandcode-session.test.ts`。
- 新增会拉取或展示额度的网关，额度部分放 [供应商余额与额度](../provider-quota.md)，不要放进适配器。

## 相关
- [模型提供商](index.md)
- [适配器与历史构造](adapters.md)
- [设置页与路由](settings-ui.md)
- [供应商余额与额度](../provider-quota.md)
