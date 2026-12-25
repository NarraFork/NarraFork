---
id: platform.network
title: 出站网络与代理
summary: 服务端发出的请求：代理策略与 no_proxy 规则、启动时中和环境代理、outboundFetch 的重放规则、TLS 握手错误、局域网监听地址、诊断信息脱敏。
anchors:
  - server/routes/tls.ts
  - server/lib/net/diagnostic-redaction.ts
  - server/lib/net/lan-addresses.ts
  - server/lib/net/listen-host.ts
  - server/lib/net/no-proxy.ts
  - server/lib/net/outbound-fetch.ts
  - server/lib/net/__tests__/outbound-fetch-http2.test.ts
  - server/lib/net/__tests__/outbound-fetch-connection-reuse.test.ts
  - server/lib/net/__tests__/outbound-fetch-tls-retry.test.ts
  - server/lib/net/proxy-env.ts
  - server/lib/net/proxied-fetch.ts
  - server/lib/net/__tests__/proxied-fetch.test.ts
  - server/lib/net/__tests__/outbound-fetch.guard.test.ts
  - server/lib/net/proxy.ts
  - server/lib/net/tls-transport-error.ts
  - server/lib/net/windows-system-proxy.ts
  - shared/proxy-settings.ts
  - shared/server-host.ts
  - frontend/lib/proxy.ts
  - frontend/routes/settings/proxy.tsx
  - tests/server/lib/net-proxy.test.ts
  - tests/server/lib/net-no-proxy-rules.test.ts
  - tests/server/lib/proxy-env.test.ts
  - tests/server/lib/windows-system-proxy.test.ts
keywords:
  - 代理设置
  - 不走代理
  - no_proxy
  - noProxyRules
  - HTTPS_PROXY
  - settings.proxy
  - outboundFetch
  - NARRAFORK_OUTBOUND_HTTP2
  - HTTP_1_1_REQUIRED
  - HTTP2StreamReset
  - resolveProxyForUrl
  - proxiedFetch
  - endpointFetch
  - 跟随系统代理
  - /api/settings/system-proxy
  - INVALID_OUTBOUND_PROXY_URL
  - UNSUPPORTED_OUTBOUND_PROXY_PROTOCOL
  - UNKNOWN_CERTIFICATE_VERIFICATION_ERROR
  - auto-lan
  - 局域网地址
  - redactDiagnosticUrl
status: draft
verified_at: b9ad4d55a30a99c1501ac65cc1fa69dc94ce1903
---

# 出站网络与代理

服务端发给外部（模型提供商与登录、搜索、WebFetch、HTTP MCP、OIDC、通知、网关、更新等）的请求都由 `settings.proxy` 这一份全局策略决定走不走代理；本页还包括 TLS 握手错误的重放判断、监听地址解析和诊断信息脱敏。

## 关键规则
- 启动最先中和环境代理：`server/index.ts` 在其他逻辑之前调用 `neutralizeAmbientProxyEnv`，把 `HTTP(S)_PROXY`/`ALL_PROXY`/`NO_PROXY`（大小写两套）快照后写成空串；用赋值不用 `delete`，因为只有赋值能到达 Bun 原生环境（`proxy-env.ts`）。幂等，二次调用不覆盖快照。
- 「系统」模式先读快照而非实时环境（`ambientSystemProxy`：HTTPS → HTTP → ALL）；在 Windows 上环境为空时异步读取当前用户 WinINET 代理（`HKCU\\...\\Internet Settings` 的 `ProxyEnable` / `ProxyServer` / `ProxyOverride`，支持 `host:port`、`http=`/`https=` 按目标协议映射以及 `ProxyOverride` 绕过列表），启动时预热并去重缓存 2 秒，不在主线程同步执行子进程（`windows-system-proxy.ts`）。用户驱动的子进程（终端、容器、更新）用 `envWithAmbientProxy` 恢复原环境值，NarraFork 自己的出站请求不得用它。
- 全局策略 `getOutboundProxy`：`system` 走上一条的系统代理检测；`custom` 取 `settings.proxy.url`；其余（含无配置）直连。逐处覆盖 `resolveOverride`：`default` 回落全局，`direct`/`system`/`custom` 各自处理（`proxy.ts`）。
- 设置页选「跟随系统代理」时显示检测结果：`GET /api/settings/system-proxy`（仅管理员）返回 `proxy.ts:describeSystemProxy`，地址只留协议、主机和端口，不带账号密码；SOCKS 等用不了的代理标为 `unsupported`。
- 豁免只会让目标直连，不会强制走代理；`explainProxyBypass` 按顺序判断：回环/本机地址 → 环境 `NO_PROXY` 快照（支持 `*`、后缀、前导点）→ `settings.proxy.noProxyRules`；入口是 `resolveProxyForUrl`/`applyProxyExemptions`，所有渠道经此继承豁免（`proxy.ts`）。
- 规则匹配（`no-proxy.ts:matchNoProxyRules`）：
  - `regex` 规则先于 `wildcard`，同类内按列表顺序首个命中即止。
  - 停用（`enabled: false`）和无法编译的正则被跳过，不会因坏规则而放弃代理。
  - 候选依次是完整 URL、小写主机名、有显式端口时的 `host:port`。
  - 不含 `* ? /` 和 `://` 的是经典 NO_PROXY 主机条目：精确或任意点分子域，带端口则端口必须相等。
- 规则数上限 `MAX_NO_PROXY_RULES = 200`，单条 ≤ 500 字符，正则在保存时编译校验（`shared/proxy-settings.ts`）。`PATCH /api/settings` 的 `proxy` 整体替换，但缺省 `noProxyRules` 时保留已存列表，显式 `[]` 才清空（`routes/settings.ts:mergeProxySettingsPatch`）。
- 只支持 HTTP/HTTPS 代理：无协议的地址补 `http://`；非法地址抛 `INVALID_OUTBOUND_PROXY_URL`，其他协议抛 `UNSUPPORTED_OUTBOUND_PROXY_PROTOCOL`，不会悄悄改直连（`outbound-fetch.ts:OutboundProxyConfigurationError`）。
- `outboundFetch` 走 Bun 原生 fetch：有 `proxyUrl` 传该地址，否则传 `proxy: false` 明确直连；`tlsRejectUnauthorized === false` 才关证书校验；不加 `Connection: close`，连接复用交给 Bun（有测试守着，`outbound-fetch-connection-reuse.test.ts`）。
- 直接发请求用 `proxied-fetch.ts`，两者都只尝试一次，不改调用方的取消、重定向和流式行为：
  - `proxiedFetch(url, init, override?)`：外部服务。
  - `endpointFetch(url, init, override?)`：用户自己填的地址（搜索、HTTP MCP、OIDC、通知 webhook、NUG 与 CommandCode 的登录和额度）。目标明显在局域网时直连（`isLocalNetworkHost`：私网/链路本地/ULA/CGNAT 地址、单段主机名、`*.local`、`*.lan`、`*.internal`、`*.home.arpa`，不解析域名）。模型请求、WebFetch、IM、Hook 等原本就走代理的渠道没有这条豁免。
- 服务端不直接调全局 `fetch`：`outbound-fetch.guard.test.ts` 列出允许的文件和原因，多一个或少一个都会失败。
- 有意不走代理的：插件包 URL 下载（`plugin-install.ts`）和网页链接导入技能（`skill-link-download.ts`）要先核对目标地址再直连；远程设备、vnet、LDAP；Discord 与 Slack 的事件长连接。设置页的「不走这里的代理」列的就是这些。
- 不用 Bun fetch 的客户端：接受 `http.Agent` 的（ws、axios）用 `createProxyAgent`；discord.js 在 Bun 下用全局 fetch，它的 `agent` 选项不起作用，所以和 Slack 一样把 `outboundFetch` 作为请求函数传进去（`server/gateway/platforms/discord.ts`、`slack.ts`）。
- 出站协议（`outbound-fetch.ts`）：显式 `init.protocol` 原样保留。否则，默认只对无请求体、无 `HTTP1_HEADERS` 所列字段、未自带 Unix socket 或 `FetchSession` 的直连 HTTPS GET/HEAD 优先尝试 HTTP/2。走代理、POST、上传、显式 `retryPolicy: "never"` 的请求固定走 HTTP/1.1；设置 `NARRAFORK_OUTBOUND_HTTP2=0` 可关掉出站优选，与入站监听无关。
  - 不设置 Bun 的全局实验开关。若进程已通过 `--experimental-http2-fetch` 或 `BUN_FEATURE_FLAG_EXPERIMENTAL_HTTP2_CLIENT=1` 开启原生协商，合格请求由 Bun 处理 ALPN 和响应前的 `HTTP_1_1_REQUIRED`。
  - 未开启原生协商时，只对单跳请求（`redirect: "manual"` / `"error"`，优先取 `init`，其次取 `Request`）或显式允许该方法重试的请求先传 `protocol: "http2"`。自动跟随重定向（默认 `follow`）且未授权重放时，直接用 HTTP/1.1，避免第二站握手失败导致重发首站请求。需要自动跟随且可安全重放的 GET/HEAD 可传 `retryPolicy: "idempotent-only"`。
  - 无 ALPN（`HTTP2Unsupported`）或 Bun 明示 TLS 握手失败的 `EPROTO`，允许在相同证书校验和取消信号下改试一次 HTTP/1.1。裸 `EPROTO`、证书拒绝、HTTP 状态码都不触发协议降级。
  - Bun 1.5 强制 H2 时，`HTTP_1_1_REQUIRED` 和其他流重置都可能只报 `HTTP2StreamReset`。不能据此推断服务端未处理请求；仅显式允许该方法重试时，才能重放为 HTTP/1.1。
- 协议降级和传输重试共用一次重试预算（`outboundFetch` 最多调用两次 `fetch`）。默认不重放一般传输错误；调用方中止或已返回 `Response` 后不重放：
  - TLS 握手以 `UNKNOWN_CERTIFICATE_VERIFICATION_ERROR` 失败：请求字节尚未送出，除 `never` 外不论方法都重放；过期、自签、主机名不符等有具体码的证书错误不重放（`tls-transport-error.ts`，`tls-transport-error.test.ts`、`outbound-fetch-tls-retry.test.ts`）。
  - 其他瞬时传输错误（ECONNRESET 等码或消息模式）：仅当策略允许该方法才重放，`idempotent-only` 只放行 GET/HEAD/PUT/DELETE/OPTIONS/TRACE，POST 不重放。
  - 请求体是 `ReadableStream`，或非可重放方法的 `Request` 带体，则没有重放分支。
- 监听地址：配置值 `auto-lan` 表示取第一块 RFC1918 私网 IPv4（`lan-addresses.ts`），没有或检测失败回落 `localhost`；绑定失败时对 `auto-lan` 再退一次 `localhost`，显式地址的失败照常抛出（`listen-host.ts`，`listen-host.test.ts`）。持久化的仍是 `auto-lan` 而非具体 IP。
- 诊断脱敏（`diagnostic-redaction.ts`）：URL 去掉账号密码和 hash，查询值除 `api-version`/`version` 外全部打码；头部只有白名单（含 `retry-after`、`request-id`、`*ratelimit*`）显示值，其余为 `********`；文本中的 Bearer/Basic、`api_key=`、JWT、`nfs_` 令牌打码，文本上限 4000 字符；`verbose` 输出上限 64 KiB。

## 从哪读起
- `server/lib/net/proxy.ts:resolveProxyForUrl`：每个渠道求代理的统一入口。
- `server/lib/net/outbound-fetch.ts:outboundFetch`：传输、重放、verbose。
- `server/lib/net/no-proxy.ts` 头部注释的优先级与语法；`shared/proxy-settings.ts` 的校验。
- 前端：`frontend/routes/settings/proxy.tsx`（设置页）、`frontend/lib/proxy.ts`（策略摘要与规则校验再导出）。

## 改它时
- 新增出站渠道：用 `proxiedFetch`，地址由用户填写的用 `endpointFetch`，SDK 把它们作为 `fetch` 选项传进去；需要重试或已有求好的代理时用 `resolveProxyForUrl` 加 `outboundFetch`。不要自己读环境变量。渠道范围变了要同步设置页的两张清单（`proxyScope*`、`proxyDirect*`）；子进程要继承用户代理时用 `envWithAmbientProxy`。
- 改 `noProxyRules` 的形状：同步 `shared/proxy-settings.ts`（zod + `MAX_*`）、`routes/settings.ts` 的 `updateSettingsSchema`/`mergeProxySettingsPatch`、前端 `settings/proxy.tsx`；测试 `tests/server/lib/net-no-proxy-rules.test.ts`、`net-proxy.test.ts`、`proxy-env.test.ts`。
- 改系统代理检测：`proxy.ts:detectSystemProxy` 先读环境快照，再在 Windows 上回退到 `windows-system-proxy.ts` 的 WinINET 读取；测试 `tests/server/lib/windows-system-proxy.test.ts`、`net-proxy.test.ts`、`proxy-env.test.ts`。
- 改重放或 TLS 判断：`outbound-fetch-tls-retry.test.ts` 钉着「握手错误可重放、确定性证书错误不重放、POST 不因模糊 ECONNRESET 重放」。
- 不变量：规则只豁免不启用代理；回环地址永远直连；新增脱敏白名单项要确认值不含凭据。

## 相关
- [启动与进程](boot.md)：入口先于一切中和代理变量。
- [设置与数据目录](settings.md)
