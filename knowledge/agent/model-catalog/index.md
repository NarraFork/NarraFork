---
id: agent.model-catalog
title: 模型目录与来源
summary: 本地模型库、目录基线、来源绑定与会话选择如何配合，以及如何从实际来源解析模型参数。
anchors:
  - server/lib/model-catalog/index.ts
  - server/lib/sourcing/source-groups.ts
  - server/services/model-library.ts
  - shared/model-selection.ts
keywords:
  - 模型库
  - parseModelSelection
  - 模型目录
  - 上下文窗口
  - auto:
  - auto 模型
  - 模型覆盖
  - model-catalog
  - /api/model-catalog
  - local-connection
  - preset-model
  - modelProtocols
  - catalog.json
status: draft
verified_at: 567af687c
---
# 模型目录与来源

回答两个问题：一是「这个 `provider:model` 的上下文窗口、输出上限、推理档位、输入模态、价格是多少」；二是「有哪些连接（来源）、`auto:` 模型从哪些来源出」。凭证怎么选见 [凭证池与存储](../credentials.md)，额度见 [供应商余额与额度](../provider-quota.md)。

## 由哪几部分组成
- 模型目录：分层的模型卡（本地基线、网关/列表发现、通用和来源覆盖），可选目录更新与快照，请求内冻结。在 [模型目录](catalog.md)。
- 来源组与模型列表：把设置里的连接派生成来源组，读各连接缓存的模型列表，`auto:` 路由排序与列表，NUG 模型缓存与可用性，迁移服务。在 [来源组与模型列表](sourcing.md)。

## 怎么配合
1. 来源组回答「有哪些连接」，[提供商](../providers/index.md)缓存发现列表。`services/model-library.ts` 将新绑定和初始参数存入本地模型库；逻辑模型 ID、显示名、具体来源和凭据是不同的概念。目录用于初次匹配，不能覆盖已保存归属。
2. `shared/model-selection.ts:parseModelSelection` 区分跟随默认、摘要或父会话的引用，自动选择同款来源的 `auto:<id>`，以及固定 `provider:<上游 ID>`；只拆第一个冒号，兼容旧裸名。无效、已退役或失效占位值不能当作来源；[旧聚合迁移](../../data/migrations.md)单独处理。
3. `queryForModel` 取得具体来源和发现数据，`resolveEffectiveModelCard` 用已保存基线或当前目录合并发现值与本地覆盖。模型表和会话菜单共用归属与参数；只有手选来源的模型不能自动路由，自动预览不会改写所选值。
4. 路由确定具体来源后，`resolveDefaultReasoningEffort` 只把本地覆盖当作高于全局设置的强度默认值。适配器按模型卡约束实际档位、输出上限、输入预算和输入模态（`provider-model-metadata.ts`）。

## 该读哪个下级
- 初始推荐值、窗口、价格、推理档位、覆盖、目录更新失败：[模型目录](catalog.md)。
- 来源归属、重命名、合并、拆分、模型列表为空或不对、`auto:` 选了哪个来源、NUG 模型下线与刷新、前缀迁移与 broken model：[来源组与模型列表](sourcing.md)。

## 从哪读起
- `server/lib/model-catalog/index.ts`：`getEffectiveModelCard`、`setModelOverride`、更新函数。
- `server/services/model-library.ts`：发现、归类、来源参与、编辑冲突与撤销。`server/lib/sourcing/source-groups.ts`：来源组视图。

## 改它时
- 新增来源或调整参数：除了初始目录匹配，还要核对本地基线解析、已存绑定与选项 Worker 的投影，不能让同一来源在菜单和实际请求里归到不同模型。

## 相关
- [凭证池与存储](../credentials.md)
- [供应商余额与额度](../provider-quota.md)
- [模型提供商](../providers/index.md)
- [用量与费用](../usage.md)

## 下面有什么

- [模型目录](catalog.md)：模型卡的分层解析、目录更新与本地基线、通用和来源参数编辑。
- [来源组与模型列表](sourcing.md)：来源组与发现、本地模型库与归类、自动选源、NUG 模型缓存、迁移。
