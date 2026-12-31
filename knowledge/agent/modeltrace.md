---
id: agent.modeltrace
title: 模型鉴别（ModelTrace）
summary: 向上游发数数挑战、用本地检测器给候选模型打分，判断模型是否货真价实（/modeltrace）。
anchors:
  - server/lib/agent/modeltrace-request.ts
  - server/lib/modeltrace/
  - server/services/modeltrace-compat.ts
  - server/services/modeltrace-service.ts
  - server/services/modeltrace-store.ts
  - shared/modeltrace-result.ts
  - frontend/components/narrator/vlist/render/RenderModelTraceResult.tsx
  - frontend/components/narrator/vlist/measure/measure-modeltrace-result.ts
  - frontend/components/narrator/NarratorInteractionArea.tsx
keywords:
  - /modeltrace
  - --fork
  - --calibrate
  - --single
  - modeltrace_result
  - lmfpd-sdk
  - 模型指纹
  - 模型真伪
  - modeltraceKey
  - MODELTRACE_MAX_NUMBERS
  - ModelTraceStoppedError
  - modeltrace_stopped
  - unscorable
  - not_model
  - calibrationRequested
  - cacheReadTokens
  - NARRAFORK_DISABLE_MODELTRACE_WORKER
  - /api/narrators/:id/modeltrace
  - adoptLegacyModelTraceNarrators
status: draft
verified_at: ad239d84a582cd76d099627e43c369f2fde1c6fd
---

# 模型鉴别（ModelTrace）

用来检查「这个提供商后面的模型是不是它声称的那个」：向上游发数数挑战，让本地检测器按输出的数字模式给候选模型打分。命令 `/modeltrace`（默认三次，`-s` 仅一次，可加 `-f`）触发，结果是一条仅供界面显示的 `modeltrace_result` 块，不进模型对话历史。

## 关键规则
- 入口：`POST /api/narrators/:id/modeltrace`（body 严格对象 `{ fork?, calibrate? }`，无 body 视为旧的单样本请求，返回 201 与诊断叙述者 id）；`POST /api/narrators/:id/modeltrace/retry` 在同一诊断会话里重跑一轮；`GET /api/narrators/modeltrace/lookup?model=` 查当前用户该模型已有的诊断叙述者（`routes/narrators.ts`，校验在 `validators/narrators.ts:modelTraceOptionsSchema`）。
- 命令在客户端显式选择取样次数，保留无 body API 的旧行为。非 fork 请求的历史、工具为空，各样本使用独立的传输会话键。
  - 默认（`-c` / `--calibrate`）：并行发 3 个挑战，共享一张进度卡。每个样本独立重试，计数和预览在新尝试开始时归零。服务端按 150 ms 合并推送 `sampleProgress`，`numberCount` 取本次尝试累计的数字个数，`text` 只保留末尾 120 字符。界面仅在 `progressOnly` 时为各样本展示两行（编号、计数和右端最新输出），最终排名不再显示进度，缓存全部未知时不显示缓存行。
  - `-s` / `--single`：只发一次挑战，保留普通问答流。不能和 `-c` 同用；若结果有 `calibrationId`，可在诊断会话里调用 `POST /api/narrators/:id/modeltrace/calibrate` 复用有效样本，只补缺失的挑战。
  - `-f` / `--fork`（可叠加任一取样次数）：重放来源会话最近一次上游请求的冻结前缀（锚点存储在 `cached-prefix-fork.ts`，`modeltrace-request.ts` 只是旧名包装；按叙述者记住，最多 64 条、不含反思循环，上游会话重置时遗忘，见[缓存前缀分叉](cached-prefix-fork.md)），追加一条普通用户消息提出挑战；要求连接与凭证仍是原来的，否则报错让用户先发一条消息再试；分叉要求对来源叙述者同时有写和读权限（`requireReadWriteAccess`，ContextBrief 的 primary_cached 复用同一检查，见[上下文与压缩](../narrator/context.md)）；每个分叉新建独立的私有诊断叙述者，结果带每次请求的缓存读 token（`cacheReadTokens`，未报告为 null）。
  - 重试与校准会保存包含适配器的请求计划。热重载时丢弃旧协议的轮次，避免旧适配器忽略追加消息；旧轮次需从源会话重新发起。
- 挑战与采样：`lmfpd-sdk` 的 `generateChallenges` 出题，提示要求不用工具、直接生成数字；回答最长 10,000 字符、期望个数在 292–332；流式接收时按 `\d+` 数字段计数（`protocol.ts:createNumberCounter`，跨分片的半个数字只算一次），超过 `MODELTRACE_MAX_NUMBERS`（1000 个）立即中止该样本并判失败、不重试（防降智路由的模型一直数下去）；样本发出期间任何工具调用、`invalidState`、静默断开、输出被截断或停止原因不是正常结束，都按失败处理，每个样本（成功或失败，失败的可能带可计费用量）都经 `finishApiRequest` 记一条 `api_requests`（`kind: "modeltrace"`），记账失败只告警；单次尝试 240 秒、整轮 17 分钟超时（`modeltrace-service.ts`）。
- 每个样本的 `runSample` 单独收集[上传耗时](usage.md)，首段思考或正文到达时冻结，与样本 TTFT 同时截止。
- 评分在本地：`lib/modeltrace/` 的检测器和词库（`shared_detector.bin`、`unified_bank.json`）随构建内嵌，不联网、无缓存；每次分析起一个一次性工作线程、不排队（`maxQueued: 0`）、超时 5 秒；工作线程被禁用（`NARRAFORK_DISABLE_MODELTRACE_WORKER=1`）、起不来或失败时结果为 `unscorable`（「本地检测暂不可用」），不在主线程重算。取消返回「检测已取消」。结果块 `decision` 取值：`scored`（概率为 null）、`partial`（单样本，概率是未校准的相对权重，温度 1 的 softmax）、`unscorable`、`not_model`；最多 5 行，每行 model/displayName ≤256 字符。
- 词库在仓库里存成一行（`JSON.stringify(JSON.parse(上游文件))`，19 MB 变 4 MB），因为每个安装包都内嵌它，格式化配置不碰它。更新词库时照此转换，并更新 `modeltrace.test.ts` 里上游原文件的校验值；测试会把它重新缩进，逐字节对回上游文件。
- 诊断叙述者：默认模式按（用户、提供商、模型）复用一个私有、不进列表、trait 为 `modeltrace` 的叙述者（`modeltraceKey` 唯一，`modeltrace-store.ts:ensureTraceNarrator`），启动时先抢占执行锁再清空历史（只去掉本舱的消息引用，独占消息连同工具调用一并删除）；fork 模式每次新建一个 `fork/<id>` 键的一次性诊断叙述者。
- 取消与互斥：同一诊断叙述者同时只能有一个执行（`tryClaimExecution`）；会话中断时 `cancelModelTrace` 只取消诊断子会话，不碰来源会话的运行（`narrator-session.ts`）。
- 手动停止：诊断面板采样中显示「停止」按钮（`NarratorInteractionArea.tsx:ModelTraceInteraction`），调普通的 `POST /api/narrators/:id/interrupt` → `interruptNarrator` → `cancelModelTrace`，以 `ModelTraceStoppedError` 中止整轮（进行中的上游请求、重试等待和本地分析都停）；结果块带 `stopped: true`（卡片显示「已手动停止」，`error` 仍是服务端短原因），子会话置 `idle` + `modeltrace_stopped`（`MODELTRACE_STOPPED_SUBSTATUS`）：不用 `error`（`updateStatus` 会发错误提示和 attention 钩子），也不用 `interrupted`（离开页面的 `POST /:id/leave` 会清掉它，重开就没了「重试」）；面板对 `error` 与 `modeltrace_stopped` 都给「重试」。超时不算手动停止。
- 旧数据兼容：改造前每次 `/modeltrace` 都 fork 一个主叙述者；启动时（`main.ts`，仅 SQLite）`adoptLegacyModelTraceNarrators` 把每个用户每个可解析模型最近的一条收编为「舱」，其余只隐藏，解析不了或无所有者的写成 `legacy/<id>`，并清掉相关最近标签页（`modeltrace-compat.ts`）。

## 从哪读起
- `server/services/modeltrace-service.ts:startModelTrace`、`retryModelTrace`：整条流程（`runRound` → `runSample` → `analyzeModelTrace`）。
- `server/lib/modeltrace/index.ts`、`worker-client.ts`、`worker.ts`、`protocol.ts`：本地检测与工作线程。
- `server/lib/agent/modeltrace-request.ts`：fork 用的冻结请求与凭证校验，实现在 `cached-prefix-fork.ts`（与主模型压缩共用）；`loop.ts` 在 `onRequestStart` 里记录。ModelTrace 用 `requireCachedPrefixAnchor`，不检查压缩新增的锚点字段，旧锚点仍可用。
- 前端：`/modeltrace` 命令在 `hooks/useCommands.ts` 与 `components/narrator/interaction/use-narrator-send.ts` 处理（远程构建下被拦），渲染在 `vlist/render/RenderModelTraceResult.tsx` 与 `measure/measure-modeltrace-result.ts`，API 在 `lib/api/narrators.ts`，类型 `shared/modeltrace-result.ts`。
- 测试：`server/services/modeltrace-service.test.ts`、`modeltrace-store.test.ts`、`modeltrace-stream.integration.test.ts`，`server/lib/modeltrace/modeltrace.test.ts`、`compiled.test.ts`（编译产物里从干净目录运行、无网络请求）。

## 改它时
- 改结果块形状（`ModelTraceResultBlock`）：同步 `lib/modeltrace/protocol.ts:isRanking` 的校验、`RenderModelTraceResult.tsx` 与它的行高测量 `measure-modeltrace-result.ts`，以及存量块的兼容（`decision` 缺省表示旧结果）。
- 改挑战参数（个数、期望范围、最长文本）要同时改 `validOutputs`、`MODELTRACE_MAX_TEXT_LENGTH` 与工作线程里的重复校验，否则样本会被判为超限。
- 检测器必须保持工作线程隔离：失败只能返回 `unscorable`，不得在主线程回退；新增或修改工作线程客户端要按仓库规则做故障注入（禁用、启动失败、运行失败、超时），并断言没有在主线程执行（参照 `modeltrace.test.ts`；全仓扫描见 `tests/worker-main-thread-fallback.guard.test.ts`）。
- 改 fork 模式要保证不继承来源会话的设置、消息、工具与回调、不共用 abort 信号，且每个样本使用独立传输会话键；改后跑 `modeltrace-service.test.ts`。
- 诊断叙述者与会话列表、ACL 的关系（私有、`hiddenFromLists`、不进最近标签页）不能放宽。

## 相关
- [模型提供商](providers/index.md)
- [Agent Loop](loop.md)
- [用量与费用](usage.md)
