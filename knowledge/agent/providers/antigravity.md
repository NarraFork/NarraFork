---
id: agent.providers.antigravity
title: Antigravity
summary: Antigravity (`agy` CLI) 内置提供商：ACP + 隔离自定义 Agent + 可挂起环回 MCP 桥接、多账号钥匙串管理、`agy usage --json` 额度与设置页区块。
anchors:
  - shared/antigravity.ts
  - server/lib/agent/agy/acp-protocol.ts
  - server/lib/agent/agy/acp-transport.ts
  - server/lib/agent/agy/agy-accounts.ts
  - server/lib/agent/agy/agy-client.ts
  - server/lib/agent/agy/agy-history.ts
  - server/lib/agent/agy/agy-hook-cli.ts
  - server/lib/agent/agy/agy-keyring.ts
  - server/lib/agent/agy/agy-locate.ts
  - server/lib/agent/agy/agy-login.ts
  - server/lib/agent/agy/agy-mcp-bridge.ts
  - server/lib/agent/agy/agy-models.ts
  - server/lib/agent/agy/agy-provider.ts
  - server/lib/agent/agy/agy-quota.ts
  - server/lib/agent/agy/agy-session-pool.ts
  - server/lib/agent/agy/agy-settings.ts
  - server/lib/agent/agy/agy-thought-level.ts
  - server/lib/agent/agy/agy-transcript.ts
  - server/lib/agent/upstream-session-reset.ts
  - server/routes/antigravity.ts
  - frontend/components/providers/AntigravitySection.tsx
  - frontend/components/narrator/model/AntigravityQuotaRefreshButton.tsx
keywords:
  - AntigravityProvider
  - agy
  - agy acp
  - agy usage
  - antigravity
  - settings.antigravity
  - AgyMcpBridge
  - AgySessionPool
  - AgyAccounts
  - transcript_full.jsonl
  - gemini:antigravity
  - thought_level
  - AntigravitySection
status: draft
verified_at: 6df0c53750140e155e3aff1766df70b351fc14d3
---
# Antigravity

Antigravity 是内置平台提供商之一（`provider.ts` 的 `antigravity` 来源），默认关闭。适配器为 `AntigravityProvider`，完全运行在 NarraFork 原生 `AgentLoop` 内部，而不是绕过循环的外部编排器。

## 关键规则
- 只有管理员开启后才工作：`isAgyEnabled(settings.antigravity)`（`enabled === true`）是唯一判据，没有保存过就是关闭。关闭时不查找 `agy`、不启动它、不读系统钥匙串，除读状态和改设置外的管理 API 一律 400。开关是供应商页的草稿（`antigravityEnabled`），随 `PATCH /settings` 的 `antigravity.enabled` 保存；`agent.disabledProviders` 不参与。`main.ts` 启动时和开启那一刻由 `warmupAgy()` 在后台查找、自检并取一次额度。
- 旧连接已经用了 `antigravity` 前缀时（`agyPrefixOwner`），关闭期间它照常路由、可保存；开启内置提供商前要先改掉那个前缀，新连接不能再用。
- 查找和自检只在明确的时机做：`locateAgyExecutable`（文件系统、Windows 注册表，全异步）只在启动、开启、改路径和手动刷新时跑，结果连「没找到」一起记住；模型列表、就绪状态、`GET /settings` 走 `peekAgyExecutable` / `cachedAgyModels`，每次模型请求都会经过，不能碰文件系统或起进程。
- 进程与提示词隔离：`AgySessionPool` 在 `~/.narrafork/antigravity/runtime/<id>` 下生成隔离运行目录（绝不污染用户工作区），写入 `.agents/agents/nf-bridge.md`（`tools: []`、`mainAgent: true`）替换 `agy` 默认系统提示词并剥离内建工具，同时用 `PreToolUse` hook 只放行桥接进来的 `mcp_n_*`，其余一律拒绝（白名单，`agy` 以后新增的内部工具也在内；生图 Agent 只放行 `generate_image`），用 `PreInvocation` hook 注入回合中期的 `context_update`/引导消息。编译后的单文件可执行程序（`isCompiledRuntime()`）通过 `server/index.ts` 顶层的 `--agy-hook`（`agy-hook-cli.ts`）直接同步响应这两类 hook，不进入 Windows 管理器或主服务启动流程，避免每次模型调用误触发单实例唤起前端窗口。`toolNamesOutsidePrefix` 生成的 matcher 只匹配不放行的名字，因为 RE2 没有否定预查；放行的调用因此不会多起一个 hook 进程。`hooks.json` 按官方格式写：工具事件的处理器嵌在 matcher 下的 `hooks` 里，其他事件直接列处理器。
- MCP 工具桥接与 42KB 预算：`AgyMcpBridge` 通过 `session/new` `mcpServers` 暴露环回 Streamable HTTP MCP 服务（`127.0.0.1` 随机端口 + 随机 token，且 `agyProcessEnvironment` 始终将 `127.0.0.1,localhost,::1` 写入 `NO_PROXY`）。所有工具的完整原文文档写入 `nf-bridge.md` 的 `<tool_documentation>`，`tools/list` 经 `sanitizeGeminiSchema` 与分级压缩严格控制在 `<= 42KB`（避免 `agy` 超 ~50KB 时静默裁切工具），超长工具名双向确定性缩短并保留 `mcp_n_` 前缀映射。
- 挂起与并行批次：`tools/call` 以 SSE 挂起并周期发 `notifications/progress` 保活，让 NF 原生执行工具与权限审批；同时从 `~/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript_full.jsonl` 增量读取 `PLANNER_RESPONSE` 提取精确分项 token 用量（`input_tokens` / `cache_read_tokens` / `output_tokens`）与完整并行 `tool_calls[]` 批次，后续同批工具调用 0ms 命中预计算队列。结果只交给工具名和参数都相同的调用，不能只按名字配对，否则读 `/b` 会拿到 `/a` 的内容。
- 并发反思与引导/压缩/清空上下文：
  - `loop.ts` 只为嵌套反思循环多传 `reflectionAllowedTools`，不改 `transportSessionKey`：别的提供商要靠原来的连接和前缀缓存。`AntigravityProvider` 看到它就用临时 worker 执行（`ephemeral`，不碰会话自己的持久进程），并把反思会话的 MCP 工具桥严格收缩为仅暴露当前允许的决策工具（如 `DangerConfirm`/`DangerCancel`），同时在 `nf-bridge.md` 注入 `<reflection_gate>` 约束且在历史重放时将当前反思/引导轮次置于 `</conversation_history>` 之外，避免在自定义反思规则下误调 `Bash`/`Read`/`Grep` 等被禁工具。
  - `textOnly` 请求（缓存前缀分叉、上下文简报）同样用临时 worker，不给任何工具；带 `replay` 时账号必须还是原来那个，也不自动换号。`additionalMessages` 接在当前输入之后。
  - 普通引导 / 紧急引导若在工具执行期间到达（尾随含 `role === "user"` 消息或图片），`AgySessionPool` 主动取消并关闭旧挂起会话，新建持久化会话并以一等用户轮次重放工具结果与引导内容（不降级到 `PreInvocation` 系统消息），后续轮次继续复用该持久化会话的 KV 缓存。
  - `getAgySessionPool()` 通过 `upstream-session-reset.ts` 订阅会话重置（`narrator-session-state.ts` 发通知；提供商不能反过来导入会话运行时），手动清空上下文、自动/手动压缩、分段压缩或重置上游会话时立即关闭缓存的 `agy` 子进程（空闲态同样生效）；同时以 `systemPromptHash`、`toolSetHash` 与 `historyPrefixFingerprint` 兜底识别任何历史编辑、撤回压缩或回退，并透传 `usage_update.size` 作为 `contextWindow`。
- 多账号与额度：凭据仅存于系统钥匙串（`agy-keyring.ts` 支持 Windows Credential Manager、macOS Keychain、Linux `secret-tool`，无钥匙串环境降级单账号模式）；元数据索引存 `~/.narrafork/antigravity/accounts-index.json`；额度通过原生 `agy usage --json` 抓取并按账号缓存后并入 `/api/quota-snapshots`（支持 stale-while-revalidate 后台自动刷新与 `/api/quota-snapshots/refresh`），会话状态栏按当前激活账号与所选模型匹配对应套餐分组（Gemini / Claude & GPT），设置页展示全部已登录账号的额度与切换入口。`credentialId` 和带账号标识的 `groupId` 只给管理员。macOS 钥匙串的值按 go-keyring 的格式编解码（`go-keyring-base64:`，旧版 `go-keyring-encoded:`），超过 `security -i` 的单行长度就报错，不写入半截凭据。
- 换账号：读写共用钥匙串条目的操作都走 `withAccountLock`。请求用 `beginStep` 登记自己在用当前账号，换号时 `drainAndDispose` 先等它们结束（最多 30 秒）再关进程，等不到的以可重试错误结束；新请求等换号完成才开始。开启 `autoSwitchAccount` 时，首个可见输出前遇到额度耗尽自动切号并重放历史；拿到锁后先看当前账号，别的会话已经换过就直接重试，不再换一次。调用 `tryAutoFailover` 前必须先释放自己的登记，否则会等自己。登录时等用户在浏览器授权的那段时间不占锁。
- 会话收尾：空闲 30 分钟（等工具结果的 2 小时）由定时器关闭，不等下一个请求。关闭后 `removeAgySessionRecords` 删除 `agy` 为这个会话留在 `~/.gemini/antigravity-cli/brain/<sessionId>` 的明文记录，只删 NarraFork 自己建的会话。

## 从哪读起
- `server/lib/agent/agy/agy-provider.ts`：`ProviderAdapter` 实现与自动切号。
- `server/lib/agent/agy/agy-session-pool.ts`：会话池、隔离运行目录、并发反思隔离与生图。
- `server/lib/agent/agy/agy-mcp-bridge.ts`：可挂起 Streamable HTTP MCP 桥接与 42KB 压缩器。
- `server/routes/antigravity.ts` & `frontend/components/providers/AntigravitySection.tsx`：管理 API 与设置页区块。
- 测试：`server/lib/agent/__tests__/agy-*.test.ts`；默认关闭、热路径不碰文件系统和旧前缀在 `agy-opt-in.test.ts`。

## 改它时
- 改 MCP 压缩或工具名映射：跑 `agy-mcp-bridge.test.ts`，确认 `<= 42KB` 与 `mcp_n_<wire>` 长度 `<= 60` 且双射可逆。
- 改历史投影或续跑判定：跑 `agy-transcript-history.test.ts` 与 `agy-provider.test.ts`，避免破坏多轮 KV 缓存复用或反思隔离。
- 改多账号、登录或额度解析：跑 `agy-accounts-quota.test.ts` 与 `server/lib/sourcing/{source-groups,templates}.test.ts`。

## 相关
- [模型提供商](index.md)
- [设置页与路由](settings-ui.md)
- [供应商余额与额度](../provider-quota.md)
