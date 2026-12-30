---
id: agent.providers.settings-ui
title: 设置页与路由
summary: 提供商设置页的组件分工与草稿保存、anthropic/openai/gemini 路由与模型列表缓存、本机导入、从中转站导入。
anchors:
  - frontend/components/providers/AddProviderPage.tsx
  - frontend/components/providers/ClientFingerprintFields.tsx
  - frontend/components/providers/CommandCodeSection.tsx
  - frontend/components/providers/CustomApiProviderSection.tsx
  - frontend/components/providers/LocalProviderImport.tsx
  - frontend/components/providers/RelayImport.tsx
  - frontend/components/providers/import-providers.ts
  - frontend/components/providers/ModelList.tsx
  - frontend/components/providers/ModelRow.tsx
  - frontend/components/providers/provider-add-routing.test.tsx
  - frontend/components/providers/provider-impact.ts
  - frontend/components/providers/ProviderImpactNotice.tsx
  - frontend/components/providers/NUGProvidersSection.tsx
  - frontend/components/providers/PluginProviderSection.tsx
  - frontend/components/providers/ProviderCard.tsx
  - frontend/components/providers/ProviderConfigView.tsx
  - frontend/components/providers/ProviderOverviewView.tsx
  - frontend/components/providers/TokenDanceSection.tsx
  - frontend/components/providers/provider-add-context.ts
  - frontend/components/providers/provider-add-draft.ts
  - frontend/components/providers/provider-catalog.ts
  - frontend/components/providers/provider-create-flow.ts
  - frontend/components/providers/provider-settings-rebase.ts
  - frontend/components/providers/provider-settings-save.ts
  - frontend/components/providers/providers-reducer.ts
  - frontend/components/providers/types.ts
  - frontend/components/settings/ProviderBaseUrlFixHost.tsx
  - frontend/lib/api/provider-import.ts
  - frontend/routes/admin/providers.tsx
  - frontend/routes/settings/providers.add.tsx
  - frontend/routes/settings/providers.tsx
  - server/routes/anthropic.ts
  - server/routes/gemini.ts
  - server/routes/openai.ts
  - server/routes/provider-import.ts
  - server/services/local-provider-import.ts
  - shared/local-provider-import.ts
  - shared/relay-import.ts
  - shared/relay-import.test.ts
keywords:
  - 添加提供商
  - AddProviderPage
  - provider-catalog
  - /api/anthropic
  - /api/openai
  - /api/gemini
  - /api/provider-import
  - /api/provider-import/local
  - registerModelListReader
  - listCachedTemplateModels
  - 本机导入
  - 导入码
  - web+narrafork
  - relayImportFromHash
  - 草稿重放
  - ProviderBaseUrlFixHost
  - CustomApiProviderSection
  - /providers/:id/models
status: draft
verified_at: 543f951a03f235d6829c4366b923e11e7a87346f
---
# 设置页与路由

提供商设置页（前端 `frontend/components/providers/`）和支撑它的后端路由：添加连接、列出与刷新模型、本机配置导入。

## 关键规则
- 「保存并查看模型」：`AddProviderPage` 从 `GET /api/sourcing/templates` 取预设。`createProviderAndRefresh` 在最新已保存配置上只合并本次新建的连接，确认 ID 后再刷新模型，不提交其他供应商草稿。保存失败不前进；刷新失败则提示已保存，仍进入 `/settings/providers?provider=<id>&section=models`。
- `ProviderConfigView` 通过 `data-provider-models` 定位自定义 API、NUG 的模型区；NUG OAuth 成功后也跳到该区。`ProviderOverviewView` 的可见数排除已禁用的组、隐藏和明确不可用的模型。
- 协议族区块：`CustomApiProviderSection`（Anthropic/OpenAI/Gemini 等都是它的协议选项）、`NUGProvidersSection`、`CodexSection`、`CommandCodeSection`、`TokenDanceSection`、`AntigravitySection`、`PluginProviderSection`。
- `ModelList` 按完整值合并手动与发现的模型，重复时展示发现元数据；TokenDance 只列上游模型。搜索匹配标签和完整值，隐藏项排在后，最多渲染 200 行；支持批量显隐的区块操作全部匹配项，不限于渲染行。
- `ModelRow` 的上下文窗口只读；详情、测试和概览的模型设置入口经 `canManageModels` 检查，供应商草稿未保存或正在保存时先提示保存。供应商草稿管理连接、显隐与手动模型，不再写回协议表；逐模型协议在[模型详情](../model-catalog/catalog.md)里按来源保存。
- 供应商页在设置布局中可从模型详情把当前来源或自动选择指定为默认、摘要模型：写共享实例草稿后跳转到模型页确认保存，不提交整份供应商配置。
- 离开 `/settings/providers`（含其子路径）时未保存的供应商草稿由[设置的离开确认](../../platform/settings.md)拦下，可保存、放弃或继续编辑。
- 接口地址缺 `/v1` 而自动补上后请求成功时，`anthropic-provider.ts` 发 `provider_baseurl_fix_suggested`（`broadcastToAdmins`，每个地址 30 秒内一次）；`ProviderBaseUrlFixHost` 只给管理员弹窗，确认后调用管理员接口 `POST /api/settings/fix-provider-baseurl`。
- 保存会删除或停用供应商时（`provider-impact.ts:affectedProviders` 对比已保存的快照和草稿，平台与插件供应商也算），`saveProvidersState` 先弹确认，不确认就不保存、草稿留着。`ProviderImpactNotice` 列出绑定的未归档会话数（`GET /api/narrators/broken-models/provider-usage`，管理员，统计不出来也能确认）和用到它的模型用途。删除时服务端清空摘要、翻译、提示词优化和子代理模型（`purgeStaleAgentModelRefs`），但不动默认模型，所以确认里单独提醒另选默认模型。
- 草稿重放与保存见 `provider-settings-rebase.ts`、`provider-settings-save.ts`、`provider-create-flow.ts`。
- 本机导入：`/api/provider-import/local/{detect,scan,resolve}`（管理员）扫描本机 claude、codex、opencode、deepseek-harness 的配置，`resolve` 一次最多 32 个 id（`local-provider-import.ts`、`shared/local-provider-import.ts`、`LocalProviderImport.tsx`）。
- 从中转站导入：中转站给的导入码（`NFP1.` 加 JSON 的 base64url）或 `web+narrafork:` 链接由 `shared/relay-import.ts:parseRelayImport` 解析，只读白名单字段，本机设置（代理、证书、请求头）带不进来。`RelayImport.tsx` 先列出全部地址，管理员确认后才经 `importProviders` 走同一条新建流保存；确认前不连接这些地址。相同协议和地址的来源标“已添加”，默认不选。`prefix` 只是建议，被占用时编号（`AddProviderDraft.suggestedPrefix`）。链接的内容放在 `#import=` 里，`providers.add.tsx` 读取后立即从地址栏清掉。给中转站的说明在 `docs/RELAY_IMPORT.md`。
- 浏览器注册 `web+narrafork:` 时，`RelayImport` 把 `getRouterBasepath()` 返回的部署前缀传给 `relayLinkHandler`。根部署前缀为空，反代子路径保留在 `/settings/providers/add#import=%s` 之前，导入码仍只在片段里。
- 模型列表路由：`/api/anthropic|openai|gemini|nug/models` 与 `/providers/:id/models(/refresh)` 缓存各连接发现的模型；其中 `GET /providers/:id/models` 经来源模板过滤缓存（`listCachedTemplateModels`，细节见 [模型目录与来源](../model-catalog/sourcing.md)），各路由文件在加载时用 `registerModelListReader` 登记自己的缓存读取器。刷新 anthropic、openai、gemini 列表时带上该连接设置的 User-Agent 与额外头，解析和推理用同一组函数（`user-agent.ts`）；没设置 User-Agent 时不套推理的默认值。NUG 另有的端点见 [网关类提供商](gateways.md)。

## 从哪读起
- 前端设置页入口：`frontend/routes/settings/providers.tsx`、`providers.add.tsx`、`routes/admin/providers.tsx`（TokenDance 回调路由 `providers.tokendance.callback.tsx` 见网关节点）。
- API 客户端：`frontend/lib/api/provider-import.ts`（`tokendance.ts`、`commandcode.ts` 见网关节点）。
- 后端：`server/routes/anthropic.ts`、`openai.ts`、`gemini.ts`、`provider-import.ts`。

## 改它时
- 加一种提供商来源后，补 `shared/provider-readiness.ts` 的投影与前端 `provider-catalog.ts`、对应设置区块；来源注册规则见 [模型提供商](index.md)。
- 改路由的模型缓存：保持加载时 `registerModelListReader` 登记，否则模板读不到列表。
- 改草稿保存：`provider-settings-rebase.ts` 与 `provider-settings-save.ts` 配套，同时覆盖新建流 `provider-create-flow.ts`。
- 新增界面文案要同时加 `en` 与 `zh-CN` 的 locales。
- 改本机导入：`resolve` 的 id 上限与管理员要求在 `routes/provider-import.ts`；扫描的新工具要同步 `shared/local-provider-import.ts`。

## 相关
- [模型提供商](index.md)
- [网关类提供商](gateways.md)
- [模型目录与来源](../model-catalog/index.md)
