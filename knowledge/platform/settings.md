---
id: platform.settings
title: 设置与数据目录
summary: settings.json 单例、NARRAFORK_HOME 下的目录布局。
anchors:
  - server/lib/settings/
  - server/lib/narrafork-home.ts
  - server/lib/settings-file-lock.ts
  - server/db/connection.ts
  - frontend/components/DataDirectorySecurityAlert.tsx
  - frontend/components/settings/AboutSection.tsx
  - frontend/components/common/DraftNumberInput.tsx
  - frontend/components/settings/ServerSystemSection.tsx
  - frontend/components/settings/SettingsLeaveGuard.tsx
  - frontend/components/settings/SetupAssistantAuthorizationModal.tsx
  - frontend/components/settings/SetupWizard.tsx
  - frontend/components/settings/TlsSection.tsx
  - frontend/hooks/useInstanceSettings.ts
  - frontend/hooks/useInstanceSettings.patch.test.ts
  - frontend/hooks/useInstanceSettings.rule-lists.test.ts
  - frontend/hooks/useSettingsDraft.ts
  - frontend/lib/draft-number.ts
  - frontend/lib/settings-rejection.ts
  - frontend/hooks/useRuntimeSettings.ts
  - frontend/hooks/useUpdateRuntimeSettings.ts
  - frontend/hooks/useRuntimeProjectionSync.ts
  - shared/settings-runtime.ts
  - server/routes/user-preferences.ts
  - frontend/hooks/useUserPreferences.ts
  - frontend/hooks/useUserPreferencesChangeSync.ts
  - frontend/lib/api/settings.ts
  - frontend/lib/api/model-routing.ts
  - frontend/components/settings/ModelRoutingGrant.tsx
  - frontend/components/settings/ModelsSection.tsx#RoutingControls
  - frontend/components/narrator/model/ModelRoutingEditor.test.tsx
  - shared/model-routing.ts
  - server/lib/validators/model-routing.ts
  - server/services/model-routing.ts
  - server/routes/model-catalog.ts
  - server/routes/model-routing.test.ts
  - frontend/routes/admin/index.tsx
  - frontend/routes/admin/runtime.tsx
  - frontend/routes/settings.tsx
  - frontend/routes/settings/agent.tsx
  - frontend/routes/settings/index.tsx
  - frontend/routes/settings/runtime.tsx
  - frontend/routes/settings/server.tsx
  - frontend/routes/settings/workspace.tsx
  - server/lib/data-directory-security.ts
  - server/lib/installation-id.ts
  - server/lib/settings-address-watcher.ts
  - server/lib/settings-file-watcher.ts
  - server/lib/settings-manager-fields.ts
  - server/lib/tls.ts
  - server/lib/validators/settings.ts
  - server/routes/data-directory-security.ts
  - shared/data-directory-security.ts
  - server/routes/settings.ts
  - server/routes/__tests__/settings-rejected-fields.test.ts
  - server/routes/model-runtime.test.ts
  - server/lib/__tests__/settings-docs.test.ts
  - server/lib/__tests__/settings-file-lock.test.ts
  - server/lib/__tests__/settings-manager-fields.test.ts
  - server/lib/__tests__/settings-address-watcher.test.ts
  - server/lib/__tests__/tls.test.ts
  - server/routes/__tests__/tls-routes.test.ts
  - server/routes/__tests__/data-directory-security.test.ts
keywords:
  - 设置页
  - settings.json
  - NARRAFORK_HOME
  - /api/settings
  - /api/settings/tls
  - /api/settings/data-directory-security
  - /api/user-preferences
  - SETTING_DOCS
  - saveSettings
  - reloadSettings
  - withSettingsFileLock
  - settingsUpdateLock
  - 数据目录权限
  - 用户偏好
  - 设置向导
  - setupWizardCompleted
  - HTTPS 证书
  - autoReissue
  - installationId
  - UPDATE_SOURCE_CHANGED
  - 保存更改
  - 放弃更改
  - 有未保存的更改
  - 没保存
  - modelProtocolChange
  - MODEL_PROTOCOL_CHANGED
  - modelProtocolOverrides
  - agent.modelRouting
  - /api/model-catalog/routing
  - ROUTING_REVISION_CONFLICT
  - ROUTING_NO_UNDO
  - ROUTING_UNDO_WRONG_MODEL
  - agent.modelRoutingGrants
  - /api/model-catalog/routing/grant
  - ROUTING_GRANT_CONFLICT
  - 允许 Agent 修改选源规则
status: draft
verified_at: b9ad4d55a30a99c1501ac65cc1fa69dc94ce1903
---
# 设置与数据目录

- 自定义重试规则：新增规则最多 100 条，关键词和域名各不超过 2048 字符；批量更新可原样保留已有超长错误规则，超量旧列表可原样保存或删减；`match: "output"` 要求非空关键词，省略 `match` 仍按错误规则处理。

所有后端代码通过 `settings` 单例读取配置；配置持久化在数据目录下的 `settings.json`，数据目录由 `NARRAFORK_HOME` 决定。

## 关键规则
- 数据目录：`NARRAFORK_HOME` 环境变量（trim 后非空）否则 `~/.narrafork`；每次调用时读取，便于测试预加载覆盖。`getNarraforkPath(...segments)` 在其下拼路径（`server/lib/narrafork-home.ts`）。
- 目录内容（由代码里的 `getNarraforkPath` 调用可见，非完整清单）：`settings.json`、`narrafork.db`（`db/connection.ts:getDbPath`）、`narrafork-prefix-snapshots.db`（前缀快照的独立文件，`db/prefix-snapshot-store.ts`）、`provider-keys.json`、`plugins/`、`uploads/`、`tls/`、`updates/`、`tree-snapshots/`、`file-change-blobs/`、`worktree-requests/`、`restart-recovery.json`、`db-integrity-state.json`、`fts-repair.json` 等。
- `settings` 是模块加载时同步读取的单例（`server/lib/settings/index.ts:settings`）；因此 `serve.ts` 在 try 内才 import 它，settings.json 不可读会变成启动问题（`settingsUnreadable`）而非裸异常。
- 加载：`DEFAULTS`（`settings/defaults.ts`）与文件内容 `deepMerge`；文件不存在则以默认值创建（权限 0600，目录 0700，win32 除外）。允许 JSONC（注释、尾逗号），下次保存会改写为纯 JSON（`parseSettingsText`）。加载中包含大量旧键迁移与废弃键清理（`stripObsoleteSettingsKeys`）；`PATCH /api/settings` 先过同一份清理（`normalizeLegacySettingsPatch`），旧页面带来的废弃键被忽略而不报错。
- 保存 `saveSettings`：先校验保留策略（`storageRetention`、`tableRetention`，非法即抛错不落盘）等并规范化，再在 `withSettingsFileLock`（`settings.lock` 目录锁，等待 2 秒、15 秒视为陈旧）内「写临时文件再 rename」；保存时保留管理器面板单独改过的字段（`preserveExternalManagerFields`）。写完后把新值原地覆盖到单例上并递增 `getSettingsRevision()`、通知 `subscribeSettingsChanges` 的监听者。
- 实例设置与用户偏好是两套：`settings` 是整个实例共享的状态，只有管理员能 `PATCH /api/settings`（`settingsUpdateLock` 串行化，先 `updateSettingsSchema` 校验，`expectedUpdateSettingsKey` 与当前更新源不符返回 409 `UPDATE_SOURCE_CHANGED`）；`GET /api/settings` 按角色返回两种视图，见下一条。每个用户自己的偏好在 `user_preferences` 表，经 `/api/user-preferences`（`routes/user-preferences.ts`，校验在 `validators/settings.ts:updateUserPreferencesSchema`），前端 `useUserPreferences` 读写，`user_preferences:changed` 事件 → WS `user_preferences_changed` → `useUserPreferencesChangeSync` 让各标签页失效重取。
- `GET /api/settings` 的两种视图（`routes/settings.ts`）：
  - 管理员：`buildSettingsResponse` 展开整份设置并逐项打码，供设置页读出再写回。不含 `mcpServers`，MCP 服务器只走 `/api/mcp`。
  - 普通用户：`buildRegularSettingsResponse` = `settings/regular-view.ts:regularSettingsView` 逐个列出的字段 + `buildModelListFields` 的模型列表 + 精简的 TokenDance 连接状态。只含界面要用的字段：模型选择与名称、套路页展示的默认提示词/命令名单/网页抓取规则/通知开关、设备页的一个开关。连接只给 id、名称、前缀、停用、默认模型和协议，`apiKey`（NUG 另有 `baseUrl`）只用固定占位表示「已填」。新增设置默认不在其中；普通用户能打开的页面要用到时再加，同时更新 `regular-view.test.ts` 与 `settings-regular-view.test.ts` 的字段清单。
- PATCH 对 `agent` 只做一层合并，嵌套对象整体替换；`agent.computerUse` 与 `agent.webFetchPolicy` 例外，再合并一层：代理页只提交 `webFetchPolicy.proxy`，工具权限页只提交规则，互不覆盖；`proxy: { mode: "default" }` 清掉代理覆盖。
- [模型详情](../agent/model-catalog/catalog.md)通过管理员 `PATCH /api/settings` 传 `modelProtocolChange: { model, protocol, expected }`，不能同时提交整张协议表。锁内按 `provider:model` 取 `agent.modelProtocolOverrides` 优先、`agent.modelProtocols` 次之的当前值，与 `expected` 不符返回 409 `MODEL_PROTOCOL_CHANGED`。
  - 指定协议须在 `switchableModelProtocols` 内；保存到 `agent.modelProtocols`，移除同键旧覆盖，不改其他模型。
  - `protocol: null` 同时清掉两张表的该键，避免露出旧值；`modelProtocolChange` 本身不落盘。权限、冲突、可切换集合与清除行为见 `server/routes/model-runtime.test.ts`。
- 实例级 `agent.modelRouting` 加载和保存时都过 `modelRoutingSettingsSchema`；未配置时以 `initial` 修订读内置规则。通用 `buildSettingsResponse` 移除整个字段，规则和撤销记录不随 `GET /api/settings` 下发。选路不由实例草稿写入，入口是 `frontend/lib/api/model-routing.ts` 和[管理工具](../agent/tools/admin.md)共用的服务。
  - `/api/model-catalog/routing` 全部要求管理员；GET 返回默认规则、例外 ID、修订和可撤销目标，可按不含 `auto:` 的 `modelId` 取具体规则、候选与预测。POST `/preview` 只试算，不落盘。非 GET 请求体上限 256 KiB。
  - PUT 只替换单个范围的规则，`null` 清除；全局只收智能排序。写模型例外须有自动候选，手动顺序只接受其中不重复的完整来源；已下架例外仍可删除。单模型编辑最多 256 个自动来源，配置最多 500 条例外，序列化长度不超过 262144。
  - PUT 和 POST `/undo` 在 `settingsUpdateLock` 内比对选路自己的 `revision`，不匹配报 409 `ROUTING_REVISION_CONFLICT`；基于最新设置保存，无关字段不回滚。实际修改只留该目标的前值，重复保存同一规则不换版；撤销消耗这一条记录，缺失或模型不符报 409。
  - `useRuntimeProjectionSync` 收到设置变更也使 `auto-models`、`routing-overrides`、`source-preview` 和当前身份的 `model-routing-grant` 快照失效，不覆盖打开的[策略编辑器](../agent/model-catalog/sourcing.md)草稿。管理权限、并发、撤销和前缀迁移见 `server/routes/model-routing.test.ts`。
- 管理员个人选源写入授权默认关闭，独立于共享规则和实例草稿。`GET/PUT /api/model-catalog/routing/grant` 只作用于登录管理员本人，返回 `enabled`，不能传目标用户。`agent.modelRoutingGrants` 最多存 1024 个互异用户的 `{userId,grantId}`，通用设置响应不返回名单。
  - `changeModelRoutingGrant` 在设置锁内核对 `expected` 与当前开关，不符报 409 `ROUTING_GRANT_CONFLICT`。每次从关到开生成新 `grantId`；撤销删本人记录，不撤销已保存的选源规则。它只免除符合条件的[本人主会话逐次审批](../security/tool-permissions/flow.md)，不授予管理员身份或其他工具权限。
  - `ModelsSection` 仅给身份匹配的管理员挂载 `ModelRoutingGrant`。开启须明确确认，关闭立即提交；按认证代际和用户隔离读写，身份变化取消在途写入，失败重读而不重放授权（`ModelRoutingEditor.test.tsx`）。
- 通用设置接口不再返回 `agent.modelAggregations`，PATCH 明确拒绝此字段。`saveSettings` 对已无旧定义和引用的配置拒绝重新引入旧聚合；旧文档在[启动迁移](../data/migrations.md)前仍允许为保留前缀恢复而保存。已退役选择不能当作实际提供商。
- `useInstanceSettings` 的实例草稿与供应商表单分开保存，草稿总是和一份基线（最近一次读到的服务端值）放在一起：
  - 读：初始化、`["settings"]` 查询收到新值、保存成功后，都经 `readInstanceSettings` 换成新基线，再由 `rebaseInstanceSettings` 重算草稿。没动过的字段采用新值；动过的保留草稿，与别处的改动冲突时以草稿为准。
  - 存：`instanceSettingsPatch` 只发与基线不同的键，没改的分区不出现，没有改动就不发请求。服务端会整个替换的嵌套值（`server.tls`、`agent.contextThresholds`、子代理绑定、允许池与强度）任一处改动都整个发送；`agent.computerUse` 的开关和路径分别发送。TLS 口令只在填了新值时发送。清空用 `""` 表示。
  - 六个规则列表（重试规则、危险反思规则、目录与命令的黑白名单）别处也能增删，服务端整份替换：改过列表时先取最新设置，用 `mergeRuleLists` 三方合并。有 id 的按 id 对应，没有的按路径或命令加适用范围对应。
  - 不因无关设置保存而回写已退役的旧选择或清空不可用的池；新选了不可用的模型时不发送。放弃草稿恢复整个基线。
  - 服务端已经另行保存的值（签发证书后的路径与 HTTPS 开关）用 `acceptSaved` 同时写进草稿和基线，不算未保存的更改。
- PATCH 校验失败时返回 `VALIDATION_FAILED`，`details.issues` 最多三条 `{ path, message }`，不含提交的值；`speech` 出错只返回固定文案。实例设置页用 `settingsRejectionMessage` 把路径换成设置名称后提示，查不到名称时显示路径。
- 离开确认只有一处：`/settings` 布局里的 `SettingsLeaveGuard`。实例草稿在设置内切换页面时仍在，只在离开 `/settings` 时拦；供应商、网络搜索、认证、代理页的草稿在页面里，由 `useRegisterSettingsDraft` 登记，离开那一页就拦。关闭或刷新标签页也会提示；TokenDance 登录会另存供应商草稿，不提示。没存上就留在原页。
- 实例设置里的数字框用 `DraftNumberInput`：输入时只改本地文字，失焦或回车才提交，清空恢复原值，超出范围收进范围。会话 Spec 面板的两个提醒间隔用同一个控件，0 到 4 的取舍都在 `reminderInterval`。
- 会话 UI 用 `GET /api/settings/runtime`：`settings/runtime.ts:buildRuntimeSettings` 从配置与只读运行时事实直接白名单构造（模型标识、reasoning/反思/压缩/提醒参数、outline、requestEvidence、revision），响应上限 8 KiB，不调用完整 `buildSettingsResponse`，不带 providers、prompt、密钥/头部、完整模型目录或额度图。管理员额外得到小型更新源与 `updateSettingsKey`；`PATCH /api/settings?view=runtime` 保持原管理员写入与冲突前置条件，只改变返回视图。
- `settings/runtime-readiness.ts:runtimeModelReadiness` 只读缓存配置，不调用执行 resolver。`configuredModelSelection` 展开摘要与默认引用，解析不了的值不可用。只有明确 `false` 才强制摘要模型设置。
  - 已识别的 `auto:` 目标、旧裸模型名以及无法从配置断言就绪的插件等返回 `null`，不以候选首项推导就绪；未知 auto ID 返回 `false`。
  - 固定来源按前缀、禁用状态与凭据配置检查。实际请求的引用与仅用于窗口估算的取值见[模型目录](../agent/model-catalog/catalog.md)。
- `/api/user-preferences` 读偏好行走读 Worker（`prefsRead`：`worker-required`、带请求 signal、`maxRows: 1`，不回退主线程）；所有写合并 JSON 列的路由（完整 PATCH、`graph-viewports`、`plugin-overlays`、Spec 布局等）都持 `userPreferencesLock`，锁内读到的值不会被别的写覆盖（`routes/user-preferences.ts`）。完整 PATCH 里的 `gatewayConfig` 只接受管理员，见 [IM 网关](../collaboration/gateway.md)。
- 用户 UI 偏好用 `GET/PATCH /api/user-preferences/ui`（本地兼容 `?view=ui`）：路由最先分支，SQL 显式选 UI 列，不读取整行或 legacy tabs/enrichTabs；白名单包含外观/语言/输入队列/长文本粘贴转附件阈值（`composerPasteAttachmentChars`，范围取自 `shared/composer-paste.ts`）/通知开关/导航与工具栏，排除命令正文、网关、webhook/secret、全会话 Spec 布局与日报。实际合并 DTO 写前校验，读写响应预算 64 KiB；完整编辑接口保留。
- 前端 `useUserPreferences` 使用独立 `[user-preferences, ui, userId, authGeneration]` 与 30 秒 stale；完整编辑页用 `useUserPreferencesDetail/useUpdateUserPreferencesDetail`，瘦 DTO 不写进完整缓存，未载入字段不靠默认值保存。认证代际变化取消并移除旧偏好/身份查询；账户偏好事件使 UI/detail/当前 Spec 布局一起失效。runtime 用独立 `[settings-runtime, authGeneration]`（30 秒 stale/60 秒 GC），更新成功只写该瘦缓存；鉴权外壳的 `useRuntimeProjectionSync` 接 settings/catalog 标记与重连失效，换认证取消旧读并移除旧 runtime/options，关闭菜单不因失效读取完整目录；当前触发器的单模型预览可独立刷新。缓存键及单飞身份只包含非秘密代际，不序列化原始凭据。
- `useUserPreferences` 提供 `appearanceReady` 作为当前身份的有效外观数据就绪信号。历史首次布局还要等排版和语言实际应用，超时策略见[通用组件与主题](../frontend/components-theme.md)。
- WS 首连仅给已登录非公开分享发送 `settings_runtime_changed {revision,initial:true}`；`useRuntimeProjectionSync` 把 initial revision 当待核对下界，无数据/HTTP 在途时先等该 GET 完成，同版不强制第二 GET，落后才补读。普通 settings/catalog 标记合并 burst，一批取消旧初读，读中变更补尾读；旧 token 的 runtime/settings/options 不参与失效。真实 reconnect 调 `resetEpoch` 清最高 revision/initial 下界与待刷标记，并用 epoch fence 退休旧队列和在途后续动作；新进程 revision 可从 100 降至 0 后继续接受 1，不能沿用旧高水位压掉新配置（`useModelCatalog.runtime.test.tsx`）。
- 单会话 Spec 布局 `GET /api/user-preferences/spec-tab-layout?narratorId=` 在 SQL `json_extract` 只取该 key，PATCH 在用户锁内用 `json_set` 原位合并，不把历史大 map 带到 JS；路径用 JSON 编码保留 id 的字面含义。前端缓存按认证代际/user/narrator 隔离，保持串行保存最新布局；更多见[会话外框](../frontend/narrator-ui/session-chrome.md)。
- 设置向导是否完成存在 `settings.setupWizardCompleted`；首次读取时若为空，从 `user_preferences.setup_wizard_completed` 迁移并写回，之后不再扫库（`routes/user-preferences.ts:instanceSetupWizardCompleted`）。向导步骤 `WIZARD_STEPS = provider → basic → deps → network → complete`（`frontend/components/settings/SetupWizard.tsx`）。
- 外部直接改 `settings.json`（管理器面板、手工编辑）的两条生效通道：`settings-file-watcher.ts` 监听数据目录（不是文件，因为保存是原子 rename）并重载配置；`settings-address-watcher.ts` 比较监听地址与当前运行配置，不一致才触发 HTTP 监听器热重绑，避免 PATCH 保存的同一次变更重绑两次。管理器面板写的字段（监听地址、品牌等）在服务自己保存时由 `settings-manager-fields.ts:preserveExternalManagerFields` 保留，只有服务自己没改过该字段时才保留磁盘值。
- 数据目录安全检查：`inspectApplicationDataDirectory` 沿祖先链（≤128 层）检查权限与属主，预算 5 秒；超预算报 `unknown` 而不是权限错误；`GET /api/settings/data-directory-security`（管理员得完整路径，其他人得精简视图）；`POST /api/settings/data-directory-security/repair` 仅管理员、要求 `{ confirmed: true }`、不接受路径参数、请求体 ≤1KB，且每次都按数据库里的当前角色重新授权；非 Windows 且仅叶子目录权限问题才可自动修复（`lib/data-directory-security.ts`、`routes/data-directory-security.ts`）。同一检查也用于写入准入（`requireApplicationDataDirectory`）。
- 内置 HTTPS：证书和 CA 放在 `tls/`；`reissueBuiltinTlsOnStartup` 在绑定 HTTPS 之前执行，只处理内置证书（路径、CA 签发关系都吻合、无口令），在 SAN 变化、有效期超过 825 天或剩余不足 30 天时重签叶子证书且保留 CA；外部证书和 CA 绝不动（`lib/tls.ts`）。自定义 SAN 最多 `MAX_CUSTOM_SANS = 50`。管理接口在 `/api/settings/tls`（状态、SAN、生成、重建 CA、下载 `ca.pem`，`routes/tls.ts`），前端 `TlsSection`。生成接口会同时打开 HTTPS 并重新监听，所以签发前先确认：HTTPS 没开时按钮和确认写明会启用它，已开时按重新签发说明；已保存的证书文件不是内置的、或有别的未保存修改时，确认里另外说明。
- `installationId`/`claudeDeviceId` 存在 settings 的 `clientFingerprint` 下，首次访问时惰性生成，`regenerateInstallationId` 可轮换（`lib/installation-id.ts`）。
- 前端设置页：`/settings` 布局（`routes/settings.tsx`）里 `useInstanceSettings` 持有整份实例设置草稿并经 Context 分发给各子页（`settings/agent|server|…`），保存走 `settingsApi.updateSettings`（`lib/api/settings.ts`）；右下角的保存条在有未保存的实例设置时出现，供应商页有自己的保存条，实例的那条叠在它上方；`/admin` 与 `/admin/runtime` 只是重定向到 `/settings/providers`、`/settings/runtime`；非管理员访问管理员页面被重定向到 `/settings/profile`。桌面侧栏吸顶在 `var(--nf-wco-strip-height, 0px)`，高度同样减去它：WCO 下停在外壳的标题栏条下面而不是被盖住。
- 提供商密钥不落在 settings.json：保存时由 `withoutProviderKeys` 剥离，存入独立密钥库并在加载时回灌（`provider-keys-projection.ts`、`syncProviderKeys`/`hydrateProviderKeys`）；搜索头部密钥同理（`search-header-secrets.ts`）。
- 会话级三态覆盖（inherit/on/off）存在 `narrators` 行上，由 `provider.ts` 的 `resolve*` 合并实例默认值；例如 `compactUsePrimaryModelOverride` 经 `resolveCompactUsePrimaryModel` 覆盖 `agent.compactUsePrimaryModel`（也在 runtime 白名单里），经 `PATCH /api/narrators/:id/reflection-overrides` 修改，从父会话派生（分叉、子代理提取为主会话）时沿用来源会话的值。
- 热重载：`reloadSettings` 全有或全无——文件无效时保留运行中配置并记错误；`reloadSettingsIfChanged` 用上次读写的文本比较，跳过自己刚写的内容。
- 只有服务主线程写 settings.json：Worker 线程里文件缺失不创建、加载迁移不回写，`saveSettings` 直接抛错；每小时的模型目录检查 `startModelCatalogDailyCheck` 也只在主线程启动（`node:worker_threads` 的 `isMainThread`，测试 `__tests__/worker-thread.test.ts`）。Worker 入口本就不该加载设置模块（见 [Worker 隔离](workers.md)），这是兜底。
- `diagnostics.mainThreadProfiler`（`enabled`、`stallThresholdMs`）缺省即关闭：`main.ts` 启动时和每次设置变更时把它交给 `mainThreadProfiler.configure`；设置 > 服务器的 `MainThreadProfilerCard` 直接 PATCH 这两个键，不经 `useInstanceSettings` 草稿（[主线程阻塞分析](main-thread-profiler.md)）。
- 设置模块加载时把实时的 `settings.diskSafety` 绑给 `disk-safety.ts:bindDiskSafetySettings`；`disk-safety.ts` 自己不 import 设置，Worker 绑定父线程传来的副本。
- 密钥文件是否加密跟随 `secrets.encrypt`，变更时重写（`settings/index.ts` 监听器）。

## 从哪读起
- `server/lib/settings/index.ts`：加载、迁移、保存、单例。
- `server/lib/settings/defaults.ts`：默认值与 `SETTING_DOCS`。
- `server/lib/settings/types.ts`：`NarraForkSettings` 类型。
- `server/lib/narrafork-home.ts`：数据目录解析。

- 运维配置 `workspace.worktreeDisposableFiles` 仅从服务端设置文件读取（不开放 API 修改），默认无豁免。按 Git `repositoryKey` 指定最多 1024 个确切的 Git 相对文件名组成的数组，例如 `dist/report.js`；不接受通配或目录授权。它只影响工作树删除时的忽略项确认，`.env`、数据库、附件等敏感项仍不能自动丢弃。
## 改它时
- 改轻投影：`frontend/lib/api/settings.test.ts`、`tests/server/routes/user-preferences.test.ts` 与 `useUserPreferencesChangeSync.test.tsx` 覆盖预算、源头白名单、单 Spec JSON 点读/原位写、身份切换与 UI/detail 分离；不得用瘦缓存默认值回写未加载字段。runtime/model 的三态/不路由测试见[模型目录](../agent/model-catalog/catalog.md)。
- 新增设置项：`settings/types.ts`（类型）、`settings/defaults.ts`（默认值 + `SETTING_DOCS` 文档，`settings-docs.test.ts` 要求每个可编辑叶子都有文档，缺了会失败）、`routes/settings.ts` 的 `updateSettingsSchema`（管理员可写才加）、`useInstanceSettings` （`InstanceSettingsState`、`makeDefaults`、`readInstanceSettings`、`instanceSettingsBody`）、`settings-rejection.ts` 的名称与对应设置页；废弃旧键放进 `stripObsoleteSettingsKeys`。
- 新增会落盘的敏感值：必须像提供商密钥那样在保存时剥离、走独立密钥库，不要留在 `settings.json`。
- 改保存流程：`settings-file-lock.test.ts`（目录锁）、`settings-manager-fields.test.ts`（保留管理器字段）、`settings-address-watcher.test.ts`；保存必须保持「写临时文件再 rename」，否则两个 watcher 都会失效（它们监听目录）。
- 改 TLS：`tls.test.ts`、`routes/__tests__/tls-routes.test.ts`；证书有效期不得超过 825 天（Safari 会拒绝）。
- 改数据目录检查：`routes/__tests__/data-directory-security.test.ts`；`unknown` 状态不得被呈现为权限问题。
- 代理设置的专门规则见 [出站网络与代理](network.md)。

## 相关
- [启动与进程](boot.md)
- [出站网络与代理](network.md)：`settings.proxy` 与前端代理页。
