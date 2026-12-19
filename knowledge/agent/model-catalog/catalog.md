---
id: agent.model-catalog.catalog
title: 模型目录
summary: 模型卡的分层解析、内置目录与更新快照、本地覆盖、用法限制与覆盖编辑界面。
anchors:
  - server/lib/model-catalog/describe.ts
  - server/lib/model-catalog/error-text.ts
  - server/lib/model-catalog/legacy-v1.ts
  - server/lib/model-catalog/source.ts
  - shared/model-catalog/
  - shared/model-context-window.ts
  - shared/model-id.ts
  - server/lib/agent/provider-model-metadata.ts
  - server/routes/model-catalog.ts
  - frontend/lib/api/model-catalog.ts
  - frontend/hooks/useModelCatalog.ts
  - frontend/hooks/useModelCatalog.runtime.test.tsx
  - server/lib/model-runtime.ts
  - server/services/narrator-session-state.ts#recordNarratorRuntimeModel
  - server/lib/model-runtime.test.ts
  - server/routes/model-runtime.test.ts
  - shared/model-runtime.ts
  - frontend/components/settings/ModelCatalogSection.tsx
  - frontend/components/settings/ModelOverrideEditor.tsx
  - frontend/components/providers/ContextWindowField.tsx
  - frontend/components/providers/ModelOverviewTab.tsx
  - frontend/components/providers/ModelTestDialog.tsx
  - frontend/lib/constants.ts
keywords:
  - 模型卡
  - resolveModelCard
  - getEffectiveModelCard
  - setModelOverride
  - queryForModel
  - checkModelCatalogUpdate
  - applyModelCatalogUpdate
  - restoreBuiltinModelCatalog
  - withModelMetadataSnapshot
  - assertModelInputModalities
  - validateRawMetadata
  - registerListingWindows
  - preset-variant
  - overrides.json
  - pending.json
  - /api/model-catalog/overrides
  - /api/model-catalog/card
  - 输入模态
  - 推理档位
status: draft
verified_at: 436239bf28cdb2ebd13b571bf8f0a2a4e09db6f6
---
# 模型目录

回答「这个 `provider:model` 的上下文窗口、输出上限、推理档位、输入模态、价格是多少」。凭证怎么选见 [凭证池与存储](../credentials.md)，额度见 [供应商余额与额度](../provider-quota.md)。

## 关键规则
- 模型卡按层合并，后者覆盖前者：目录模型（`preset-model`）、目录变体（`preset-variant`）、网关/列表发现的元数据（`discovered`）、模型级本地覆盖（`local-model`）、连接级覆盖（`local-connection`）；每个字段记录来源层（`shared/model-catalog/resolve.ts:resolveModelCard`）。与目录自相矛盾的发现值（输出上限大于总窗口）整体忽略；用户的输出上限超过总窗口时被截到总窗口。
- 弱匹配（前缀等）只借用允许的字段，模型级覆盖不对弱匹配生效（`resolveModelCard` 的 `borrowable`、`wide`）。
- 完整模型值到查询的映射在 `model-catalog/index.ts:queryForModel`：按连接前缀剥出上游模型 ID；codex/anthropic/openai/gemini 前缀同时是目录的渠道键；NUG 连接用网关缓存的渠道与模型卡作为发现元数据，无缓存的旧网关退回不透明的上游 ID；`registerListingWindows` 为无网关元数据通道的提供商（如 Gemini）补输入窗口。发现的元数据先过 `validateRawMetadata`，非法的丢弃并只警告一次。
- 基线是二进制内置的 `shared/model-catalog/dist/catalog.json`（`source.ts:decodeBundledCatalog`，进程内解码一次）。状态文件在 `~/.narrafork/model-catalog/`：`catalog.json`、`pending.json`、`status.json`、`overrides.json`，写入走临时文件再 rename，权限 0600。存储的目录无法解码时回退内置并记入 `lastError`。
- 内置的 `gpt-6.3-astra` 通用卡与 `gpt-6.3-astra@codex` 渠道卡有不同的上下文窗口，Codex 渠道按渠道卡解析，不能直接套用通用卡的上限。
- 更新：`checkModelCatalogUpdate` 取分支 revision（带 ETag，上限 1MB），目录版本变了才下载归档（上限 16MB，15s 超时，禁止重定向）；`autoUpdate` 默认 true，开启直接激活，否则存 `pending` 等 `applyModelCatalogUpdate`；`restoreBuiltinModelCatalog` 删除下载文件回到内置。`settings/index.ts` 在非测试环境、且只在服务主线程启动 `startModelCatalogDailyCheck`（函数自身也拒绝在 Worker 线程启动）：每小时检查，距上次检查满 24 小时才真正请求。
- 覆盖：`setModelOverride(scope, key, input)`，`model` 级 key 必须是目录模型 ID，`connection` 级必须是 `provider:model`；只覆盖默认推理档位时，校验它在继承来的档位列表里。每次提交 `revision` 加一，状态对象不可变。写入口 `PUT /api/model-catalog/overrides` 与更新类接口要求管理员；`GET /card`、`/status`、`/auto` 只需登录。
- 请求快照：`withModelMetadataSnapshot(Iterator)` 冻结目录与覆盖，`agentLoop` 整个包在其中（`agent/loop.ts`），同一请求内每个模型只解析一次。
- 当前模型轻摘要：已授权 narrator DTO 附 `modelSummary`，独立 `GET /api/model-catalog/runtime?model=&narratorId=` 用于刷新/草稿，带 narratorId 时先后复核读 ACL；只投影当前 selection、configured/observed/not-observed、concreteValue、必要 provider/quota generation、reasoning/能力与少量 provenance，≤4 KiB。优先使用 selection 匹配的真实运行 observation，其次无路由副作用的父模型/明确配置；未观察的 auto 或未固定聚合保持未知，不借首个候选冒充来源。整个过程在 metadata snapshot 内，读路径不得推进 balanced RR。
- `fastModeTiers` 是可预选速度，不是渠道判定。固定 Codex 渠道按自身模型卡取值；Auto（含跟随默认/父模型等引用）若逻辑型号在 Codex 内置列表，始终按该型号的 Codex 目录元数据提供预选，不受上次渠道的档位子集或空列表限制，也不据此推断配额、具体来源或思考档位。发送时仍以实际适配器与模型卡为准。
- 真实执行解析记录保留上游裸 `model`，另记当时 `turnEffectiveModel` 为 `concreteValue` 与 `settingsRevision`；前端不再从裸模型猜带前缀值。`useRuntimeModel` 优先复用已授权 DTO，同 token/selection/settingsRevision 才写入独立 runtime key，更旧设置或 observation 不覆盖新选择；未加载 narrator 不先请求默认占位，context-thresholds 等待 concrete provider 就绪。网关 effortLevels 的缺省、`[]`、非空与显式 `null` 不互相替代，本地覆盖优先。
- runtime 来源标记：`recordNarratorRuntimeModel` 只有 requestedModel/provider/裸 model/concreteValue 四元组真变才经既有授权 `narrator:ws_broadcast` 桥发空数据 `runtime_model_changed(narratorId)`；首次未知→实际来源与后续换源会发，同来源仅时间戳/settingsRevision 刷新不发。前端只刷新精确 token/narrator/selection/settingsRevision key，共用 WeakMap 在途 coalescer：一批先取消旧初读一次，刷新中再到的标记补尾读，不反复 cancel/restart，不影响其他会话或身份。
- 用法限制在 `agent/provider-model-metadata.ts`：输出上限取请求值与卡上限的较小者；输入预算取工作窗口、输入上限、总窗口减预留输出三者最小；显式声明的空档位列表表示「不可选推理强度」，此时丢弃 effort；`assertModelInputModalities` 在模型不支持图/音/视频输入时直接抛错。Anthropic、Gemini 等适配器调用这些函数。

## 从哪读起
- `shared/model-catalog/resolve.ts`：分层合并。
- `server/lib/model-catalog/index.ts`：`getEffectiveModelCard`、`setModelOverride`、更新函数（入口，锚在总览节点）。
- 前端：设置页 `ModelCatalogSection`（目录更新）、`ModelOverrideEditor`（覆盖，字段来源徽标）；`ContextWindowField`（范围见 `shared/model-context-window.ts`）；`ModelOverviewTab`、`ModelTestDialog`（诊断）；hooks `useModelCatalog.ts`。

## 改它时
- 加模型卡字段：改 `shared/model-catalog/` 的 schema 与 `resolveModelCard`（每个字段都要有来源层），再改 `provider-model-metadata.ts` 的使用点和覆盖编辑器（`ModelOverrideEditor.tsx`）；基线 `dist/catalog.json` 是构建产物，不要手改。
- 刷新内置目录用 `bun server/lib/model-catalog/source.ts <catalog checkout>/models`，只从已提交、已校验的来源生成；版本是模型文件内容哈希，发布时间取来源 models 的最后提交时间。`shared/model-catalog/resolve.test.ts` 的 Neon 用例覆盖 Devin 与 Antigravity 四档变体继承、标准/Batch/Flex/Priority 价格及 USD/token→USD/MTok 展示换算，不能只测源 JSON 存在。
- 覆盖写入口与更新类接口要管理员，`GET /card`、`/status`、`/auto` 只需登录；覆盖每次提交 `revision` 加一，状态对象不可变。
- 改更新流程：保持上限（revision 1MB、归档 16MB、15s、禁重定向）与「写临时文件再 rename」。
- 改 runtime 投影：`server/lib/model-runtime.test.ts`、`server/routes/model-runtime.test.ts` 覆盖预算、selection/settings 代际、真实裸模型记录的 concreteValue、三态与连续摘要读取不推进 balanced RR；`frontend/hooks/useModelCatalog.runtime.test.tsx` 覆盖 DTO 首读复用、关闭菜单零模型请求、显式翻页与身份切换。
- 相关测试：`shared/model-catalog/resolve.test.ts`、`card.test.ts`，`server/lib/agent/__tests__/provider-model-metadata.test.ts`。

## 相关
- [模型目录与来源](index.md)
- [来源组与模型列表](sourcing.md)
- [模型提供商](../providers/index.md)
- [用量与费用](../usage.md)
