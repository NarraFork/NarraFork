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
  - routeReason
  - runtime_model_changed
status: draft
verified_at: ed238d1ff007203909d7e75108412a1942efddd2
---
# 模型目录

回答「这个 `provider:model` 的上下文窗口、输出上限、推理档位、输入模态、价格是多少」。凭证怎么选见 [凭证池与存储](../credentials.md)，额度见 [供应商余额与额度](../provider-quota.md)。

## 关键规则
- 模型卡按层合并，后者覆盖前者：目录模型（`preset-model`）、目录变体（`preset-variant`）、网关/列表发现的元数据（`discovered`）、模型级本地覆盖（`local-model`）、连接级覆盖（`local-connection`）；每个字段记录来源层（`shared/model-catalog/resolve.ts:resolveModelCard`）。与目录自相矛盾的发现值（输出上限大于总窗口）整体忽略；用户的输出上限超过总窗口时被截到总窗口。
- 弱匹配（前缀等）只借用允许的字段，模型级覆盖不对弱匹配生效（`resolveModelCard` 的 `borrowable`、`wide`）。
- 完整模型值到查询的映射在 `model-catalog/index.ts:queryForModel`：按连接前缀剥出上游模型 ID；codex/anthropic/openai/gemini 前缀同时是目录的渠道键；NUG 连接用网关缓存的渠道与模型卡作为发现元数据，无缓存的旧网关退回不透明的上游 ID；`registerListingWindows` 为无网关元数据通道的提供商（如 Gemini）补输入窗口。发现的元数据先过 `validateRawMetadata`，非法的丢弃并只警告一次。
- 基线是二进制内置的 `shared/model-catalog/dist/catalog.json`（`source.ts:decodeBundledCatalog`，进程内解码一次）。状态文件在 `~/.narrafork/model-catalog/`：`catalog.json`、`pending.json`、`status.json`、`overrides.json`，写入走临时文件再 rename，权限 0600。存储的目录无法解码时回退内置并记入 `lastError`。
- `settings/provider.ts:resolveMetaModelForLookup` 查询未固定成员的聚合窗口时取路由候选中的首个可用成员，跳过禁用来源，不推进均衡轮询。没有候选时尝试默认模型；循环引用由 `seen` 截断。代表窗口用于估算，并不表示已经观察到一次真实执行。
- 内置的 `gpt-6.3-astra` 通用卡与 `gpt-6.3-astra@codex` 渠道卡有不同的上下文窗口，Codex 渠道按渠道卡解析，不能直接套用通用卡的上限。
- 更新：`checkModelCatalogUpdate` 取分支 revision（带 ETag，上限 1MB），目录版本变了才下载归档（上限 16MB，15s 超时，禁止重定向）；`autoUpdate` 默认 true，开启直接激活，否则存 `pending` 等 `applyModelCatalogUpdate`；`restoreBuiltinModelCatalog` 删除下载文件回到内置。`settings/index.ts` 在非测试环境、且只在服务主线程启动 `startModelCatalogDailyCheck`（函数自身也拒绝在 Worker 线程启动）：每小时检查，距上次检查满 24 小时才真正请求。
- `POST /api/model-catalog/models` 批量描述最多 1000 个模型；`editor: true` 只接受一个非空、最长 1024 字符的值，缓存键独立。编辑时另给出跳过两层本地覆盖的来源基线 `automatic`、声明的限制 `limits`、允许切换的 `protocols`。只有目录精确或别名命中时才可编辑通用参数并获得不含渠道与发现值的 `modelAutomatic`。基线计算不替换请求快照中的生效卡。
- `setModelOverride(scope, key, input)`：`model` 用目录模型 ID，`connection` 用完整 `provider:model`，传 `null` 清除该层。默认强度须符合本层或继承来的档位；`none` 由能否关闭单独决定，兼容旧列表里的 `none`。
- `parseOverrideMap` 读取旧覆盖时，若 `defaultReasoningLevel: none` 与 `canDisableReasoning: false` 冲突，仅去掉默认值，保留禁用开关、预算和价格等字段；新写入仍拒绝这种冲突。
- 已存默认值因继承的档位变化而暂不可选时，编辑器区分已保存值和实际使用值。仅修改预算、价格等无关字段时，前后端保留原有偏好；修改强度选项或新增默认时仍校验档位。
- 合并后的档位不再支持原默认值时（`resolveModelCard`）：
  - 本地默认且仍有可识别的非关闭档位：只在当前卡上就近取值，距离相同取较高档，保留默认值来源，不改写已存覆盖。
  - 目录或上游默认，或没有可回落的档位：移除该默认值及其来源标记。
- 会话请求的强度意图（`subagentRunReasoningEffort`、`narrator-session.ts`、`resolveDefaultReasoningEffort`）：子代理池固定值 → 会话显式值 → 继承值 → 当前连接默认 → 通用模型默认 → `agent.defaultReasoningEffort`（未设取 `max`）。只认 `local-connection` / `local-model` 的本地默认，目录与发现的默认不压过全局偏好。runtime 用 `provenance.reasoningDefault` 标默认值来源，`provenance.reasoning` 另标档位列表来源。
- 请求快照：`withModelMetadataSnapshot(Iterator)` 冻结目录与覆盖，`agentLoop` 整个包在其中（`agent/loop.ts`），同一请求内每个模型只解析一次。
- 当前模型轻摘要：已授权 narrator DTO 附 `modelSummary`，独立 `GET /api/model-catalog/runtime?model=&narratorId=` 用于刷新/草稿，带 narratorId 时先后复核读 ACL；只投影当前 selection、configured/observed/not-observed、concreteValue、必要 provider/quota generation、reasoning/能力与少量 provenance，≤4 KiB。优先使用 selection 匹配的真实运行 observation，其次无路由副作用的父模型/明确配置；未观察的 auto 或未固定聚合保持未知，不借首个候选冒充来源。整个过程在 metadata snapshot 内，读路径不得推进 balanced RR。
- `fastModeTiers` 是可预选速度，不是渠道判定。固定 Codex 渠道按自身模型卡取值；Auto（含跟随默认/父模型等引用）若逻辑型号在 Codex 内置列表，始终按该型号的 Codex 目录元数据提供预选，不受上次渠道的档位子集或空列表限制，也不据此推断配额、具体来源或思考档位。发送时仍以实际适配器与模型卡为准。
- `selection.target` 在能展开跟随引用且目标与选择不同、长度不超过 1024 时给出配置目标，保留 `auto:`，不是已选来源。摘要未配置或自指时沿默认模型展开。
- [请求发起时](../../narrator/runtime/orchestrator.md)的记录保留 `requestedModel`、`provider`、上游裸 `model`、当次完整 `concreteValue` 与 `settingsRevision`。只有匹配选择、处于 `observed` 且提供商和模型相符时才投影已有的 `routeReason`，从不按新规则补算旧理由。`useRuntimeModel` 优先复用已授权 DTO，同 token/selection/settingsRevision 才写入独立 runtime key，更旧设置或 observation 不覆盖新选择；未加载 narrator 不先请求默认占位，context-thresholds 等待 concrete provider 就绪。网关 effortLevels 的缺省、`[]`、非空与显式 `null` 不互相替代，本地覆盖优先。
- runtime 摘要的观测只取内存里最近一次真实请求，不从[持久请求历史](../usage.md)回填，也不把[冷预览](sourcing.md)当成 `concreteValue`。缓存按会话存最近一条（最多 256 个会话，读取时淘汰超过 30 分钟的条目），选择不匹配则不返回。`recordNarratorRuntimeModel` 在首次记录、选择、提供商、裸模型、完整值或原因变化时经授权 `narrator:ws_broadcast` 桥发 `runtime_model_changed(narratorId)`；显式清除已有记录也通知，仅时间戳或设置修订变化不发。前端只刷新精确 token/narrator/selection/settingsRevision key，共用 WeakMap 在途 coalescer：一批先取消旧初读一次，刷新中再到的标记补尾读，不反复 cancel/restart，不影响其他会话或身份。
- `agent/provider-model-metadata.ts:resolveMetadataReasoning` 在发送前按实际档位约束强度，开启的意图不会降为 `none`。显式 `[]` 表示没有可选强度，不等于缺省：
  - 允许关闭时仍可单独选择 `none`；保持开启时省略具体档位。
  - 本地清空且不允许关闭时，`resolveRouteReasoning` 标为不支持，隐藏菜单也不发送思考参数。
- `agent/provider-model-metadata.ts` 的输出上限取请求值与卡上限的较小者；输入预算取工作窗口、输入上限、总窗口减预留输出三者最小；`assertModelInputModalities` 在模型不支持图/音/视频输入时直接抛错。

## 从哪读起
- `shared/model-catalog/resolve.ts`：分层合并。
- `server/lib/model-catalog/index.ts`：`getEffectiveModelCard`、`setModelOverride`、更新函数（入口，锚在总览节点）。
- 模型设置的 `ModelCatalogSection` 展示已配置的模型，不是可下载的资料库。按[来源分组](sourcing.md)，可筛选异常、隐藏和有覆盖的项，窗口范围不计兜底值。常规浏览按每页 50 行获取参数；按元数据搜索或仅筛选有覆盖的模型时，对所有候选读取批量摘要。整组隐藏改的是各来源的完整值，作为默认或摘要的自动模型需先改用途再隐藏。资料更新在 `CatalogStatusCard`。
- 会话、模型表和供应商共用 `ModelPriceModal`，按来源比较状态、窗口、能力、强度与价格；自动路由的预计来源不是运行记录。`ModelBillingDetails` 按具体模型查完整卡与历史。确认使用时把选中的逻辑值或固定值交还宿主；未提供回调则预选它新建会话，模型设置尚未保存时禁止新建。
- `ModelPriceModal` 收到参数直达请求时优先用显式具体目标，其次是该模型已观测的匹配来源；自动模型无匹配观测时先选来源，不拿预测代替用户选择。仅可编辑的连接层将 `initialEditField` 传给 `ModelOverrideBasics`，聚焦 `contextWindow` 或 `reasoningLevels`，返回可看普通详情。
- `ModelOverrideEditor` 默认编辑当前来源，非管理员只读；高级区可切换通用范围。两层草稿独立，来源预览会继承未保存的通用草稿。`ModelOverrideBasics` 用十进制 K 输入窗口与输出上限（小数三位对应 1 token），超出声明限制提示；「关闭」与强度档位分开存。
- 保存依次提交有变化的通用覆盖、来源覆盖（`PUT /api/model-catalog/overrides`）与[单条协议](../../platform/settings.md)。并非原子事务：每步成功清除相应草稿，失败停在编辑器；「保存并测试」只在保存成功后打开具体来源的 `ModelTestDialog`。

## 改它时
- 加模型卡字段：改 `shared/model-catalog/` 的 schema 与 `resolveModelCard`（每个字段都要有来源层），再改 `provider-model-metadata.ts` 的使用点和覆盖编辑器（`ModelOverrideEditor.tsx`）；基线 `dist/catalog.json` 是构建产物，不要手改。
- 刷新内置目录用 `bun server/lib/model-catalog/source.ts <catalog checkout>/models`，只从已提交、已校验的来源生成；版本是模型文件内容哈希，发布时间取来源 models 的最后提交时间。`shared/model-catalog/resolve.test.ts` 的 Neon 用例覆盖 Devin 与 Antigravity 四档变体继承、标准/Batch/Flex/Priority 价格及 USD/token→USD/MTok 展示换算，不能只测源 JSON 存在。
- 覆盖写入口与更新类接口要管理员，`GET /card`、`/status`、`/auto` 只需登录；覆盖每次提交 `revision` 加一，状态对象不可变。
- 改更新流程：保持上限（revision 1MB、归档 16MB、15s、禁重定向）与「写临时文件再 rename」。
- 改 runtime 投影：`server/lib/model-runtime.test.ts`、`server/routes/model-runtime.test.ts` 覆盖预算、selection/settings 代际、真实裸模型记录的 concreteValue、三态与连续摘要读取不推进 balanced RR；`frontend/hooks/useModelCatalog.runtime.test.tsx` 覆盖 DTO 首读复用、关闭菜单不读完整目录、单模型[冷预览](sourcing.md)、显式翻页与身份切换。
- 改思考强度：`ModelCatalogSection.search.test.tsx` 覆盖状态栏与详情的参数直达；`ModelOverrideEditor.test.tsx` 覆盖字段焦点、两层草稿、移除不可选默认值与部分保存后重试；`provider-model-metadata.test.ts` 覆盖换源、独立关闭与不同传输；`subagent-pool-reasoning-effort.test.ts` 覆盖池、继承与本地默认的优先级。

## 相关
- [模型目录与来源](index.md)
- [来源组与模型列表](sourcing.md)
- [模型提供商](../providers/index.md)
- [用量与费用](../usage.md)
