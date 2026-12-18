---
id: narrator.messages.tool-calls
title: 工具调用记录
summary: narrator_tool_calls 行：输入输出、执行与审批状态字段、耗时与成本。
anchors:
  - server/services/narrator-tool-detail.ts
  - server/services/narrator-surface-reads.ts
  - server/services/tool-outputs-backfill.ts
keywords:
  - narrator_tool_calls
  - /api/narrators/:id/tool-calls/:toolUseId
  - TOOL_CALL_DETAIL_TOO_LARGE
  - TOOL_CALL_DETAIL_SELECTION_REQUIRED
  - toolUseId
  - modelRevision
  - executionAttempt
  - executionDeviceId
  - executionCwd
  - permissionDecidedBy
  - isFileHistoryCheckpoint
  - treeHashBefore
  - ownedPathsJson
  - costStatus
  - startedAt
  - isInternal
  - output_cleared
  - narrator_tool_outputs
  - toolOutputSql
  - readCommittedToolDetail
  - 工具调用详情
status: draft
verified_at: e0946a3fb08fe2ff4ae4cf117f842bf7f22d55ac
---
# 工具调用记录

`narrator_tool_calls` 每次工具调用一行，同时承担权限审批状态，没有独立的权限请求表。一个 `toolUseId` 可有多次执行尝试（`executionAttempt`）。

## 关键规则
- 身份与载荷：`toolUseId`、`toolName`、`inputJson` / `outputJson` 及字符数 `inputChars` / `outputChars`；`modelRevision` 在输入/输出/状态/尝试顺序变化时事务内递增（`schema.ts:narratorToolCalls`）。
- 结果的存放：结果正在从宽表搬到旁表 `narrator_tool_outputs`（主键 `tool_call_id`，外键级联删除）。迁移期间有效结果是「旁表行优先，否则 `narrator_tool_calls.output_json`」：Drizzle 里账本列改名为 `legacyOutputJson`（列名不变），读结果一律用 `tool-call-output.ts` 的 `toolCallRowColumns` / `toolCallRowQueryOptions()` + `decodeRelationalToolOutputs()`，原始 SQL 和 worker 用 `lib/tool-output-sql.ts:toolOutputSql(别名)`。写入一律写旁表：同一事务里把旧列置 NULL，再用 `writeToolOutputSync` / `writeToolOutput`（PG）upsert 旁表行，结果为 null 时删掉旁表行（结果落库、中断与孤儿收尾、计划模式、更新恢复、会话交换导入、PG 运行时发布都走这里）。数据库清理、数据导入、快照构建和清理标志回填还按旧列处理（数据导入仍写旧列）。旧列里的存量由 `tool-outputs-backfill.ts` 在后台搬进旁表（仅 SQLite；任务键 `narrator_tool_outputs`，游标在 `maintenance_jobs`，每 tick 50ms，走到启动时的最大 rowid 即完成，数据导入后重置重走）：每片最多看 4096 行账本（已搬过的行也算，重置后重走不会一次扫完全表），其中最多搬 256 行、2 MB（单个更大的结果独占一片），一个事务里先 `INSERT … ON CONFLICT DO NOTHING` 建旁表行（已有旁表行为准），再把旧列置 NULL，同一条 UPDATE 里旧列是清理标记的顺带置 `output_cleared`（读者只在旧列上探测清理标记）。旁表行和读者原本看到的值相同，v8 触发器既不递增修订号也不排块同步。PostgreSQL 不搬：大值本来就存在行外，拷贝放在删列的迁移里。搬迁不缩小数据库文件，空出的页由旁表复用。COW、文件历史克隆展开源行会带上旧列结果，`copyToolOutputsSync` 给克隆写旁表行（源的旁表行优先，否则克隆自己带来的旧列值）并把克隆的旧列置 NULL（旧列是清理标记时顺带置 `output_cleared`，和搬迁一样），所以搬迁开始后新增的行不会留下旧列结果，回退提交对旁表行做同样的复制并在准备阶段核对旁表行的字节数。
- 清理标志：`outputCleared`（`output_cleared`，NOT NULL 默认 0）在历史保留写 `clearedToolOutput()` 标记的同一条语句里置 1（旧列置 NULL，标记写进旁表行），其它写 `outputJson` 的路径置回 0；判断「是否已清理」的 SQL 只读这一列（`shared/narrator-blocks/retention.ts:clearedToolOutputSql`），不打开 `outputJson`。已清理行的 `inputJson` 在详情、导出与模型历史里一律按 null 返回（文件回放工具的输入仍保留在库里）。见[存储管理与清理](../../data/storage.md)。
- 执行目标：`executionDeviceId`（`local` 或 remote_devices.id，旧行为 null）、`executionCwd`、`executionPathFlavor`（posix/windows/spec）在权限与执行前冻结；`executionTargetsJson` 存完整执行计划，`deviceSelectionSource` 为 explicit / session_default / local_default；`resolvedFilePath` 是兼容投影，`canonicalFilePath` 才是规范身份。
- 状态：`status` 为 initializing（默认）/ pending / running / success / fail。审批字段：`permissionDecidedBy`、`permissionDecidedAt`、`permissionDenyMessage`、`permissionDecisionReason`、`permissionSuggestions`。
- 耗时：`streamStartedAt`、`streamCompletedAt`、`permissionStartedAt`、`executionStartedAt`、`completedAt`、`durationMs`；`startedAt` 是虚拟生成列，取 `execution_started_at → permission_started_at → stream_started_at → created_at` 中第一个非空值，供全局执行日志用 `(startedAt, id)` 键集分页（`idx_toolcalls_started_at`）。
- 成本：各类 token 数与 `inputCost` / `outputCost` / `cacheCreationCost` / `cacheReadCost` / `totalCost`（USD），`costStatus` 为 complete / partial / unknown，缺失字段记在 `costMissingFields`；`provider`、`model` 记来源。
- 其他列：`isBackground`；`executionIdentityVersion` 为 0 表示旧行/未验证；`executionOriginToolCallId` 标记 COW 历史克隆（不是可执行尝试）；`fileChangeOperationId` 关联文件变更操作；`isFileHistoryCheckpoint` 标记隐藏的文件历史检查点克隆；`treeHashBefore` / `treeHashAfter` 是调用前后工作树哈希（非 git、远程设备或旧行为 null）；`ownedPathsJson` 是本调用被证明自己改动的路径（null 表示旧行，空数组表示确实什么都没改）；`resultMessageId` 绑定子代理结果消息；`blockId` 指向它执行的工具块（新的非内部行必填，旧行 null），`isInternal`（`internal_read_` 一类）从不成块。
- 详情接口：`GET /api/narrators/:id/tool-calls/:toolUseId` 经 worker 读快照；引用必须是 ≤128 字符的 ID，选择有歧义 `TOOL_CALL_DETAIL_SELECTION_REQUIRED`（409），超过载荷上限 `TOOL_CALL_DETAIL_TOO_LARGE`（413）；读后重新鉴权并核对仍是当前版本（`narrator-tool-detail.ts:readCommittedToolDetail`）。
- 面板类读取共用 `narrator-surface-reads.ts` 的预算：最长 30 秒、必须 worker 执行。
- 列表/摘要不读 `inputJson` / `outputJson`；上下文分页的索引（`idx_toolcalls_context_id`）刻意带上字符数列，避免为取长度打开大 JSON。

## 从哪读起
- `server/db/schema.ts:narratorToolCalls`（列与索引注释）。
- `server/services/narrator-tool-detail.ts`（详情读取与校验）。
- 测试：`tool-call-detail-safety.test.ts`、`tool-call-binding.test.ts`、`tool-call-payload-retention.test.ts`（均在 `server/services/__tests__/`）。

## 改它时
- 新增列：改 `schema.ts` 后生成迁移，并同步 `data-portability.ts`（`narrator_tool_calls` 在导入拷贝范围内，NOT NULL 无默认值的列会让旧快照导入失败）。
- 改详情读取：保持 ID 长度、选择歧义、载荷上限与读后重新鉴权；`tool-call-detail-safety.test.ts` 会拦。
- 改块绑定（`blockId`）：`tool-call-binding.test.ts`；COW/分叉克隆时要重映射到克隆出的块。
- 改结果读取：不要直接读 `legacyOutputJson` / `output_json` 当作结果，否则搬到旁表的结果会读成 null；`tool-call-output.test.ts` 覆盖两处都能读。
- 改载荷保留：`tool-call-payload-retention.test.ts`。新增写 `outputJson` 的路径必须同时写 `outputCleared`（清理标记为 true，其它为 false），否则判断已清理的读者会和实际载荷不一致。
- 写工具调用行：只能经 `narratorStore.settleTool` 等写入口，见 [消息与引用](refs-paging.md)。

## 相关
- [消息存储](index.md)
- [块存储](blocks.md)
