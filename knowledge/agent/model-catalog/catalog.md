---
id: agent.model-catalog.catalog
title: 模型目录
summary: 模型卡的分层解析、内置目录与更新快照、本地覆盖、用法限制与覆盖编辑界面。
anchors:
  - server/lib/model-catalog/describe.ts
  - server/lib/model-catalog/model-library.ts
  - server/lib/model-catalog/index.ts#resolveEffectiveModelCard
  - server/services/model-library.ts#discoverModels
  - shared/model-library.ts
  - frontend/components/narrator/model/ModelParametersModal.tsx
  - frontend/components/narrator/model/ModelMenuDialog.tsx
  - frontend/components/settings/ModelCatalogRow.tsx
  - frontend/components/settings/model-catalog-rows.ts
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
  - server/services/narrator-session-state.ts#prepareRuntimeModelObservation
  - server/services/__tests__/narrator-runtime-model.test.ts
  - shared/model-routing.ts#RoutingReason
  - server/lib/model-runtime.test.ts
  - server/routes/model-runtime.test.ts
  - shared/model-runtime.ts
  - frontend/components/settings/ModelCatalogSection.tsx
  - frontend/components/settings/ModelCatalogSection.module.css
  - frontend/components/settings/ModelCatalogSection.search.test.tsx
  - frontend/components/settings/ModelOverrideBasics.tsx
  - frontend/components/settings/ModelOverrideEditor.tsx
  - frontend/components/settings/ModelOverrideEditor.test.tsx
  - frontend/components/narrator/model/ModelPriceModal.tsx
  - frontend/components/narrator/model/ModelQuickActions.tsx
  - frontend/lib/model-routing.ts#previewModelSource
  - frontend/components/narrator/model/ModelBillingDetails.tsx
  - server/lib/settings/provider.ts#resolveDefaultReasoningEffort
  - server/services/narrator-session.ts
  - server/services/subagent-model.ts#subagentRunReasoningEffort
  - server/services/__tests__/subagent-pool-reasoning-effort.test.ts
  - server/lib/agent/__tests__/provider-model-metadata.test.ts
  - tests/server/lib/model-catalog.test.ts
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
  - initialEditField
  - ModelParametersModal
  - MODEL_OVERRIDE_CONFLICT
  - MODEL_LIBRARY_UNREADABLE
  - library.json
  - captureCatalogBaseline
  - resolveSavedModelCard
  - routeReason
  - runtime_model_changed
status: draft
verified_at: 816b6f59b
---
# 模型目录

回答「这个 `provider:model` 的上下文窗口、输出上限、推理档位、输入模态、价格是多少」。凭证怎么选见 [凭证池与存储](../credentials.md)，额度见 [供应商余额与额度](../provider-quota.md)。

## 关键规则
- 模型卡在 `resolveLayers` 按层合并，后者覆盖前者：目录模型（`preset-model`）、目录变体（`preset-variant`）、网关/列表发现的元数据（`discovered`）、模型级本地覆盖（`local-model`）、连接级覆盖（`local-connection`）；每个字段记录来源层（`shared/model-catalog/resolve.ts:resolveModelCard`）。与目录自相矛盾的发现值（输出上限大于总窗口）整体忽略；用户的输出上限超过总窗口时被截到总窗口。
- 弱匹配（前缀等）只借用允许的字段，模型级覆盖不对弱匹配生效（`resolveModelCard` 的 `borrowable`、`wide`）。
- 完整模型值到查询的映射在 `model-catalog/index.ts:queryForModel`：按连接前缀剥出上游模型 ID；codex/anthropic/openai/gemini 前缀同时是目录的渠道键；NUG 连接用网关缓存的渠道与模型卡作为发现元数据，无缓存的旧网关退回不透明的上游 ID；`registerListingWindows` 为无网关元数据通道的提供商（如 Gemini）补输入窗口。发现的元数据先过 `validateRawMetadata`，非法的丢弃并只警告一次。
- `shared/model-catalog/dist/catalog.json` 是可选初始目录，`source.ts:decodeBundledCatalog` 在进程内解码一次。内置文件缺失或损坏时用空目录 `v2:unavailable` 并在启用它时报告错误；不可将无效内置目录恢复为活动版本。状态文件在 `~/.narrafork/model-catalog/`：`catalog.json`、`pending.json`、`status.json`、`overrides.json`，写入走临时文件再 rename，权限 0600。存储的目录无法解码时回退内置并记入 `lastError`。
- 本地模型库 `model-catalog/library.json` 保存模型与完整绑定及各自基线。`captureCatalogBaseline` 只取目录版本、可借用的通用和渠道参数、经校验的发现值与网关强度。来源保留归属和自动参与偏好，不存账号凭据、额度或请求内容；参数覆盖另存 `overrides.json`。文件版本 1，模型和来源各最多 2048 项，文件上限 4 MiB。服务主线程经 0600 临时文件改名后才发布；读坏后不自动覆盖，编辑报 `MODEL_LIBRARY_UNREADABLE`。
- `resolveEffectiveModelCard` 先按完整绑定查本地快照，已入库用 `resolveSavedModelCard`，不再按当前 Catalog 猜身份。即使目录条目消失也用原基线；非空的实时发现值整层取代保存的发现值。通用查询只用模型自身的通用基线；未入库的新绑定仍按当前目录匹配。
- `settings/provider.ts:resolveMetaModelForLookup` 展开用途引用，自动模型可取排序首个来源估算窗口；无候选只在跟随摘要时再查默认模型。估算值不是实际请求观测。
- 内置的 `gpt-6.3-astra` 通用卡与 `gpt-6.3-astra@codex` 渠道卡有不同的上下文窗口，Codex 渠道按渠道卡解析，不能直接套用通用卡的上限。
- Claude Opus / Sonnet 的 `latest` 别名在本次快照中指向 5.6，固定版本 `5.5` 仍指向旧卡。Copilot 的 `claude-*-5.6` 渠道卡从通用卡继承五档推理和缓存读取单价；`none` 表示关闭推理，不是强度档位。
- 更新：`checkModelCatalogUpdate` 取分支 revision（带 ETag，上限 1MB），目录版本变了才下载归档（上限 16MB，15s 超时，禁止重定向）；`autoUpdate` 默认 true，开启直接激活，否则存 `pending` 等 `applyModelCatalogUpdate`；`restoreBuiltinModelCatalog` 删除下载文件回到内置。`settings/index.ts` 在非测试环境、且只在服务主线程启动 `startModelCatalogDailyCheck`（函数自身也拒绝在 Worker 线程启动）：每小时检查，距上次检查满 24 小时才真正请求。
- `POST /api/model-catalog/models` 批量描述最多 1000 个模型。`modelContextWindow` 取通用覆盖或模型基线，不借用某个来源的窗口。`editor: true` 只接受一个非空、最长 1024 字符的具体值，缓存键独立；另给出编辑修订 `overrideRevision`、跳过两层本地覆盖的来源基线 `automatic`、声明限制 `limits` 与可切换协议。已保存身份（含独立本地模型）或目录强匹配可编辑通用参数，并取得不含渠道和发现值的 `modelAutomatic`。
- `PUT /api/model-catalog/overrides` 对已入库目标核对 `expectedRevision`（库修订与覆盖修订）和当前归属；过期或目标不符报 409 `MODEL_OVERRIDE_CONFLICT`。`setModelOverride` 的 `model` 键用模型 ID，`connection` 键用完整绑定，传 `null` 清除该层。默认强度须符合本层或继承来的档位；`none` 由能否关闭单独决定，兼容旧列表里的 `none`。
- `parseOverrideMap` 读取旧覆盖时，若 `defaultReasoningLevel: none` 与 `canDisableReasoning: false` 冲突，仅去掉默认值，保留禁用开关、预算和价格等字段；新写入仍拒绝这种冲突。
- 已存默认值因继承的档位变化而暂不可选时，编辑器区分已保存值和实际使用值。仅修改预算、价格等无关字段时，前后端保留原有偏好；修改强度选项或新增默认时仍校验档位。
- 合并后的档位不再支持原默认值时（`resolveModelCard`）：
  - 本地默认且仍有可识别的非关闭档位：只在当前卡上就近取值，距离相同取较高档，保留默认值来源，不改写已存覆盖。
  - 目录或上游默认，或没有可回落的档位：移除该默认值及其来源标记。
- 会话请求的强度意图（`subagentRunReasoningEffort`、`narrator-session.ts`、`resolveDefaultReasoningEffort`）：子代理池固定值 → 会话显式值 → 继承值 → 当前连接默认 → 通用模型默认 → `agent.defaultReasoningEffort`（未设取 `max`）。只认 `local-connection` / `local-model` 的本地默认，目录与发现的默认不压过全局偏好。runtime 用 `provenance.reasoningDefault` 标默认值来源，`provenance.reasoning` 另标档位列表来源。
- 请求快照：`withModelMetadataSnapshot(Iterator)` 冻结目录、本地模型库和覆盖，同一请求内每个模型只解析一次。`agentLoop` 整个包在其中，并在每次提供商请求前（下一步、重试、失败后的换设置探测）用 `refreshModelMetadataSnapshot` 换成当前版本，所以运行中保存的窗口、默认强度和来源从下一个请求起算，不影响正在进行的请求。嵌套的 `withModelMetadataSnapshot` 自持一份拷贝，不随外层循环前进。一次运行经 `withoutModelMetadataSnapshot` 启动（`agent-runtime/run.ts`），不沿用唤起它的那个会话的快照。测试 `loop-settings-next-request.test.ts`。
- 当前模型轻摘要：已授权 narrator DTO 附 `modelSummary`，独立 `GET /api/model-catalog/runtime?model=&narratorId=` 用于刷新/草稿，带 narratorId 时先后复核读 ACL；只投影当前 selection、configured/observed/not-observed、concreteValue、必要 provider/quota generation、reasoning/能力与少量 provenance，≤4 KiB。优先使用 selection 匹配的真实运行 observation，其次无路由副作用的父模型/明确配置；未观察的 auto 保持未知，不借首个候选冒充来源。整个过程在 metadata snapshot 内，读路径不运行执行选路。`context` 是下一个请求的窗口（`agent/request-context-window.ts:requestContextWindow`，含提供商默认值和 Anthropic 官方 1M 下限）与对应的压缩阈值；观测已过期的 auto 会话按最近一条回复的来源取（`auto-sticky-source.ts:lastServedForSummary`），只用来算窗口，`concreteValue` 仍为空。
- `fastModeTiers` 是可预选速度，不是渠道判定。固定 Codex 渠道按自身模型卡取值；Auto（含跟随默认/父模型等引用）若逻辑型号在 Codex 内置列表，始终按该型号的 Codex 目录元数据提供预选，不受上次渠道的档位子集或空列表限制，也不据此推断配额、具体来源或思考档位。发送时仍以实际适配器与模型卡为准。
- `selection.target` 在能展开跟随引用且目标与选择不同、长度不超过 1024 时给出配置目标，保留 `auto:`，不是已选来源。摘要未配置或自指时沿默认模型展开。
- [请求发起时](../../narrator/runtime/orchestrator.md)的记录保留 `requestedModel`、`provider`、上游裸 `model`、当次完整 `concreteValue` 与 `settingsRevision`。只有匹配选择、处于 `observed` 且提供商和模型相符时才投影已有的 `routeReason`，从不按新规则补算旧理由。`useRuntimeModel` 优先复用已授权 DTO，同 token/selection/settingsRevision 才写入独立 runtime key，更旧设置或 observation 不覆盖新选择；未加载 narrator 不先请求默认占位。网关 effortLevels 的缺省、`[]`、非空与显式 `null` 不互相替代，本地覆盖优先。
- runtime 摘要的观测只取内存里最近一次真实请求，不从[持久请求历史](../usage.md)回填，也不把[冷预览](sourcing.md)当成 `concreteValue`。缓存按会话存最近一条（最多 256 个会话，读取时淘汰超过 30 分钟的条目），选择不匹配则不返回。`recordNarratorRuntimeModel` 在首次记录、选择、提供商、裸模型、完整值或原因变化时经授权 `narrator:ws_broadcast` 桥发 `runtime_model_changed(narratorId)`；显式清除已有记录也通知，仅时间戳或设置修订变化不发。前端只刷新精确 token/narrator/selection/settingsRevision key，共用 WeakMap 在途 coalescer：一批先取消旧初读一次，刷新中再到的标记补尾读，不反复 cancel/restart，不影响其他会话或身份。
- `agent/provider-model-metadata.ts:resolveMetadataReasoning` 在发送前按实际档位约束强度，开启的意图不会降为 `none`。显式 `[]` 表示没有可选强度，不等于缺省：
  - 允许关闭时仍可单独选择 `none`；保持开启时省略具体档位。
  - 本地清空且不允许关闭时，`resolveRouteReasoning` 标为不支持，隐藏菜单也不发送思考参数。
- `agent/provider-model-metadata.ts` 的输出上限取请求值与卡上限的较小者；输入预算取工作窗口、输入上限、总窗口减预留输出三者最小；`assertModelInputModalities` 在模型不支持图/音/视频输入时直接抛错。

## 从哪读起
- `shared/model-catalog/resolve.ts`：分层合并。
- `server/lib/model-catalog/index.ts`：`getEffectiveModelCard`、`setModelOverride`、更新函数（入口，锚在总览节点）。
- 设置页 `ModelCatalogSection` 由 `catalogRows` 汇合[本地模型库与自动候选](sourcing.md)，展示已配置的模型而非下载目录。常规按 50 行增量读取参数，按元数据搜索或筛选有覆盖的项时读取候选摘要。`ModelCatalogRow` 按稳定 ID 在原处展开来源或合并建议，一次一个面板。点模型窗口编辑通用参数，点来源编辑具体绑定。只有管理员可改归属、开关自动、重命名、拆分、确认或拒绝合并建议；供应商级排除显示仅手动，不能在单条来源绕过。关闭最后一条可用自动来源时，若正被默认或摘要使用则拦截，否则先确认；服务端还会核对其他已配置用途。
- `ModelParametersModal` 是设置表和会话共用的轻量参数面板。通用层继承模型推荐值，来源层继承来源基线与通用覆盖；重置只清本层的窗口、可选强度、关闭能力和默认强度，不覆盖其他参数。修改可选档位或关闭能力时用 `withAvailableDefault` 清理不再合法的默认值。第一次编辑冻结基线和修订，409 后重新读取，不自动覆盖别人的改动。
- 会话、模型表和供应商共用 `ModelPriceModal`，按来源比较状态、窗口、能力、强度与价格；自动路由的预计来源不是运行记录。`ModelBillingDetails` 按具体模型查完整卡与历史。确认使用时把选中的逻辑值或固定值交还宿主；未提供回调则预选它新建会话，模型设置尚未保存时禁止新建。
- 轻量面板与完整编辑器共用 `ModelOverrideBasics`、`changeFor`。`ModelMenuDialog` 在下拉菜单关闭后继续挂载编辑器；窗口与强度入口按 `initialEditField` 聚焦，完整参数、定价、协议与测试仍走详情。
- `ModelOverrideEditor` 默认编辑当前来源，非管理员只读；高级区可切换通用范围。两层草稿独立，来源预览会继承未保存的通用草稿。`ModelOverrideBasics` 用十进制 K 输入窗口与输出上限（小数三位对应 1 token），超出声明限制提示；「关闭」与强度档位分开存。
- 保存依次提交有变化的通用覆盖、来源覆盖（`PUT /api/model-catalog/overrides`）与[单条协议](../../platform/settings.md)。并非原子事务：每步成功清除相应草稿，下一层覆盖使用上步响应的新修订；覆盖冲突刷新基线并清除旧草稿，不重试写入，其他失败停在编辑器；「保存并测试」只在保存成功后打开具体来源的 `ModelTestDialog`。

## 改它时
- 加模型卡字段：改 `shared/model-catalog/` 的 schema 与 `resolveModelCard`（每个字段都要有来源层），再改 `provider-model-metadata.ts` 的使用点和覆盖编辑器（`ModelOverrideEditor.tsx`）；基线 `dist/catalog.json` 是构建产物，不要手改。
- 刷新内置目录用 `bun server/lib/model-catalog/source.ts <catalog checkout>/models`，只从已提交、已校验的来源生成；版本是模型文件内容哈希，发布时间取来源 models 的最后提交时间。`shared/model-catalog/resolve.test.ts` 的 Neon 用例覆盖 Devin 与 Antigravity 四档变体继承、标准/Batch/Flex/Priority 价格及 USD/token→USD/MTok 展示换算，不能只测源 JSON 存在。
- 覆盖写入口与更新类接口要管理员，`GET /card`、`/status`、`/auto` 只需登录；覆盖每次提交 `revision` 加一，状态对象不可变。
- 改更新流程：保持上限（revision 1MB、归档 16MB、15s、禁重定向）与「写临时文件再 rename」。
- 改 runtime 投影：`server/lib/model-runtime.test.ts`、`server/routes/model-runtime.test.ts` 覆盖预算、selection/settings 代际、真实裸模型记录的 concreteValue、三态与未观测自动来源的只读投影；`frontend/hooks/useModelCatalog.runtime.test.tsx` 覆盖 DTO 首读复用、关闭菜单不读完整目录、单模型[冷预览](sourcing.md)、显式翻页与身份切换。
- 改思考强度：`ModelCatalogSection.search.test.tsx` 覆盖状态栏与详情的参数直达；`ModelOverrideEditor.test.tsx` 覆盖字段焦点、两层草稿、移除不可选默认值与部分保存后重试；`provider-model-metadata.test.ts` 覆盖换源、独立关闭与不同传输；`subagent-pool-reasoning-effort.test.ts` 覆盖池、继承与本地默认的优先级。

## 相关
- [模型目录与来源](index.md)
- [来源组与模型列表](sourcing.md)
- [模型提供商](../providers/index.md)
- [用量与费用](../usage.md)
