---
id: agent.live-compact
title: 边做边压（Live Compact）
summary: 在模型视图里把已完成的工具结果折叠成可回读卡片，并由 Penro Loop 策略决定是否把完成的阶段折叠为摘要。
anchors:
  - server/lib/agent/live-compact/projection.ts
  - server/lib/agent/live-compact/state.ts
  - server/lib/agent/live-compact/vault.ts
  - server/lib/agent/live-compact/penro/policy.ts
  - server/lib/agent/tools/live-compact.ts
keywords:
  - Live Compact
  - 边做边压
  - liveCompact
  - L1
  - L2
  - L3
  - live_compact_notice
  - penro_directory
  - PolicyController
  - SessionEstimators
  - LiveCompact
status: draft
verified_at: 05bc0a7bc36eb56ad83ffd8f7d20430b44bc6058
---
# 边做边压（Live Compact）

`settings.agent.liveCompact` 开启后，`projection/index.ts` 在 `toTurns` 之后调用 `applyLiveCompactToTurns`：只改送给模型适配器的副本，数据库行与中性 envelope 保留原文。原文先写入归档库（`~/.narrafork/live-compact/archives/<narratorId>/<sha256-24hex>.txt`），写不进去就不折叠（fail-closed）。

## 关键规则
- 三层：L1 入站折叠（单条非错误工具结果达到 Penro 动态门槛 `computeBashIngressThreshold` 与 `ingressMinTokens` 中的较大者）；L2 本地小切（超过起步线后折叠最近 `keepRounds` 轮之外的旧工具结果，`maxRewriteRatio` 保护重写后缀）；L3 阶段折叠（Penro Loop `PolicyController` 计算租金与固定成本，划算或窗口紧急时在视图末尾追加 `<live_compact_notice>`，模型调用 `LiveCompact {"action":"fold"}` 把授权组换成 `<live_compact_summary>` + `<penro_directory>`）。
- 错误结果永不折叠；卡片以内容哈希为归档 ID，重复重建得到相同字节；`lc-fold-<id>` 是折叠摘要的合成 envelope，`lc-notice` 是通知的合成 envelope（不落库）。
- 会话状态在 `~/.narrafork/live-compact/state/<narratorId>.json`：controller/estimator 快照、folds、lastDecision、node id 映射、计数器、`overrideEnabled`（按会话覆盖开关：`true`/`false` 覆盖全局开关，null 继承；`liveCompactEnabledFor(narratorId)` 同时决定投影与 `LiveCompact` 工具的 `isAvailable(narratorId)`，`isAvailable` 接收可选叙述者 id）。HTTP：`GET /api/narrators/:id/live-compact` 返回统计，`PUT` 提交 `{ overrideEnabled: true|false|null }`；前端状态栏胶囊 `LiveCompactPill` 读它。状态里记录的最后一个 envelope 不在当前行里（原生压缩、分叉或删除）时视为 native 压缩：清空 folds 并调用 `controller.onCompacted({ kind: "native" })`；新的真实用户输入调用 `controller.onUserTurn()`。
- 决策按 `<最后 envelopeId>|<估算 tokens>|<folds 数>` 缓存：同一视图重复投影不会重复计租；`onNoticeDelivered` 在通知真正写入视图时调用。节点 id（`r1`、`r2`…）由 `workIds` 按 envelopeId 保持稳定，折叠后不重新编号；摘要节点直接用 fold id（`f1`、`f2`…）。
- `usableWindow` = 模型窗口 × `contextThresholds`（`compactStartForWindow`），即宿主整段压缩的压力线（`liveCompactUsableWindow`），Penro 的紧急阀与 `triggerMidTurnCompact` 共用这条线。费率与计费模式来自 `penro/rates.ts`（本地/包月 `rentCost: () => 0`，不累计虚拟租金）。
- `LiveCompact` 工具：`read`（回读归档并记一次 archive miss / 实验预设的 reread）、`list`、`fold`（只接受最近一次通知授权的边界，`deletionBoundaryError` 校验连续性与归属）、`stats`、`config`（`config` 在权限层按写操作分类，其余按只读）。
- Penro 核心在 `server/lib/agent/live-compact/penro/`，派生自 Penro Loop v1.2.1（经 dsh-live-compact v1.4.3，Apache-2.0，见 `licenses/extra/penro-loop.txt`）。

## 从哪读起
- `server/lib/agent/live-compact/projection.ts:applyLiveCompactToTurns`：三层入口。
- `server/lib/agent/live-compact/state.ts`：会话状态与 controller 快照。
- `server/lib/agent/live-compact/penro/policy.ts:PolicyController.decide`：租金与授权边界。

## 改它时
- 改设置叶子同步 `server/lib/settings/defaults.ts` 的 DEFAULTS 与 SETTING_DOCS，以及前端 `useInstanceSettings.ts`、`AgentSection.tsx` 和两份 `locales/*/settings.json`。
- 改通知文本或摘要格式保持确定性（相同状态 → 相同字节）。
- 测试：`server/lib/agent/__tests__/live-compact.test.ts`、`server/lib/agent/live-compact/penro/penro.test.ts`。

## 相关
- [Agent Loop](loop.md) · [上下文与压缩](../narrator/context.md) · [用量与费用](usage.md)
