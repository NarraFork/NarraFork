---
id: data.portability
title: 数据导入导出
summary: SNAPSHOT_TABLES、导入合并的表、schema 变更时的兼容要求。
anchors:
  - server/services/data-portability.ts
  - server/services/data-portability-keys.ts
  - server/services/data-export-zip.ts
  - server/services/data-export-zip-worker.ts
  - server/services/data-export-zip-protocol.ts
  - server/services/__tests__/data-portability-zip.test.ts
  - server/routes/__tests__/storage-transfer.test.ts
  - server/db/alias-selector-backfill.ts
  - server/db/snapshot-protocol.ts
  - server/db/snapshot-build.ts
  - server/routes/storage-transfer.ts
  - server/http-dispatcher.ts#beginStorageExport
  - server/services/__tests__/data-portability.test.ts
  - server/services/__tests__/data-portability-staging.test.ts
  - server/services/__tests__/data-portability-tool-outputs.test.ts
  - server/db/snapshot-build.test.ts
  - server/db/sqlite-dialect-inventory.guard.test.ts
  - server/services/aggregation-retirement.ts
  - server/lib/model-catalog/index.ts#exportModelCatalogSettings
  - server/lib/model-catalog/model-library.ts#importLibrary
  - shared/aggregation-migration.ts
  - frontend/components/settings/DataPortabilityCard.tsx
  - frontend/lib/api/storage-transfer.ts
  - server/db/snapshot-builder-worker.ts
  - shared/storage-transfer.ts
keywords:
  - 导入导出
  - 数据导入
  - 数据导出
  - 清空数据
  - /api/storage/export
  - /api/storage/import
  - /api/storage/clear
  - SNAPSHOT_TABLES
  - applyImport
  - copyTable
  - clearData
  - TransferSelection
  - IMPORT_VERSION_TOO_NEW
  - snapshot.db
  - providers.json
  - manifest.json
  - MAX_IMPORT_BYTES
  - 4 GB
status: draft
verified_at: 71ff79239
---
# 数据导入导出

跨机迁移请求历史、会话和供应商配置：导出成 ZIP，导入时用 SQLite `ATTACH` 加纯 SQL 合并进当前库，不把表数据搬进 JS 逐行写。只覆盖 SQLite 主库（见下）。

## 关键规则
- 选择粒度是 `requests / sessions / providers` 三类（`TransferSelection`，`data-portability.ts:ALL_DATA_KINDS`）。ZIP 含 `snapshot.db`、`providers.json`、`manifest.json`；只选 providers 时不建快照。
- `narrator_worktree_retirements` 与 `narrator_worktree_resources` 只保护本机检出，不在 `SNAPSHOT_TABLES`、`applyImport` 的合并列表或 `clearData` 的清空列表里。清会话会删除工作项，但不能因此释放未决退役对路径的保护；旧关联已经丢失时，恢复必须报告冲突，不能凭原 ID 认领新资源。
- `project_knowledge_files`、`project_knowledge_links` 是仓库文件的搜索索引，换机器后打开浏览页会重建，不导出（见[知识文件浏览页](../kb/repo-browse.md)）。
- 导出的表固定写在 `server/db/snapshot-protocol.ts:SNAPSHOT_TABLES`：requests=`api_requests`；sessions=`narrators`、`narrator_context_blobs`、`narrator_messages`、`narrator_message_refs`、`narrator_tool_calls`、`narrator_questions`（仅下述待答投影）、`narrator_blocks`、`narrator_text_snapshots`、`recent_tab_archive_marks`、`folder_git_identity_bindings`、`narrator_communication_nodes`、`narrator_communication_peers`、`agent_message_tasks`、`artifacts`、`artifact_chunks`。新表不会自动进入，必须手工加。`narrator_steps`（步骤和目标）不进快照。`narrator_tool_outputs` 故意不进快照：账本没有结果列，快照生成器给快照的 `narrator_tool_calls` 加回 `output_json` 列并填上旁表结果（`snapshot-builder-worker.ts:fillArchiveToolOutputs`，只选别的类别时也加空列），归档格式不变，旧版也能导入；`clearData` 先删旁表再删账本。导入时 `copyTable` 按列交集拷账本（结果列不在其中），再由 `copyImportedToolOutputs` 把本次新增调用（rowid 高于导入前）的归档结果写进旁表；本机已有的调用保留自己的结果。
- `copyOpenForms` 在快照读事务中仅带走本人普通主会话未决定的 Canvas 定义、关联 ID、责任版本和创建时间；不带执行主体、提交标识或问卷事件。核实真实调用、执行人和回合，排除定时运行；已在本机受限恢复的表单可再次备份。管理员 ZIP 仍包含原始聊天历史（包括已写入会话的答复），不是脱敏导出。
- `restoreOpenForms` 仅在 SQLite 本地引用后端，且当前管理员、原受派人、会话所有者 ID 相同时恢复。会话、调用、消息、引用均须本次新增，成功回执、工具参数和内置定义须一致。重新校验提问权限，分配新责任版本并禁止跨会话 Recall；不投递或唤醒。旧包、覆盖、错账号只导入历史。待答投影超过 256 行或定义共超过 1 MiB 时整包仅保留历史并记录警告。
- `createExportZip` 在建快照前取得导出名额：每个服务进程同时 1 份，至多 2 份排队，等候上限 1 分钟，全程预算 11 分钟（不含下载）。请求取消会传给排队、快照和封包。
- 快照在子进程里构建（`snapshot-build.ts`，默认超时 5 分钟），不占主线程；子进程只读源库、只写目标库。
- 快照完成后，`data-export-zip.ts` 仅向私有临时目录写入脱敏配置、清单和可选的密文。`server/index.ts` 在加载主服务前分派 `--data-export-zip-worker`，仅子进程设 `GOMAXPROCS=4`。它用 `Bun.Archive.write`（ZIP，level 1）打包固定文件名，拒绝链接和非普通输入；ZIP 文件和条目权限为 0600。元数据单项不超过 16 MiB，密文不超过 `MAX_BUNDLE_BYTES`（8 MiB），快照和成品按导入大小上限检查。
- `Archive.write` 写私有目录里的全新路径，不预建空文件，以免 Bun 在完成后再复制整份。成品通过校验后用同目录硬链接排他发布并移除暂存名；目标已存在（包括悬空链接）、发布前被占用或临时文件系统不支持硬链接时不覆盖、不交付。
- 封包超时（默认 5 分钟）或取消时终止专属进程，确认退出后才回收目录和名额；缺回执、异常退出或输出校验失败不交付，也不回退主线程。成功时先移除原始输入，只保留 ZIP。
- 导出可能在发出首字节前就超过 Bun 的 255 秒空闲上限。`http-dispatcher.ts` 把原始请求绑定到 `beginStorageExport`，只有 `sendExport` 在管理员鉴权、POST 正文与必要的二次核验通过，或成功兑票后才对该请求关闭监听器空闲超时；签票和校验失败不关闭。下载流结束、出错或取消会清理整个目录，连续 10 分钟没有读取进展会销毁流。
- 已删除的会话（墓碑）不导出：子进程拷完后在快照里删掉它们及其消息、ref、工具行、块、请求与通讯/任务记录，并清空保留行里指向它们的引用（`snapshot-builder-worker.ts:dropDeletedSessions`）。仍被保留会话读的墓碑（拥有被引用的消息、被继承 ref、或是保留会话的父）以墓碑原样保留，导入端照常后台清理并把消息移交给读者。导入覆盖已有会话时从不写 `deleted_at`；导入后调度清理（`scheduleNarratorPurge`）。
- 前缀快照不在主库：SQLite 下存在主库旁的 `narrafork-prefix-snapshots.db`（`db/prefix-snapshot-store.ts`）。导出子进程把它的行并进归档的 `narrator_text_snapshots`（与主库里尚未迁走的旧行按主键去重），归档格式不变。子进程先读主库、后读独立文件，所以含会话的导出全程持有 `holdPrefixSnapshotCollection()`：其间 GC 不跑任何一步，免得中途清空的会话的快照被回收、归档里的消息缺内容。导入在会话事务之前，由快照 worker 把归档里的快照并进独立文件，并全部刷新发布宽限期；会话事务里不再写这张表。会话的处理（新增、覆盖、跳过，含导入者无写权限时的跳过）由只读的 `planIncomingSessions` 判定：导入先跑一遍，只有至少一个会话会被写入时才并入快照；全被跳过就不碰独立文件。事务里用同一函数重新判定，若快照没并入却有会话变成可写，就把它当跳过，保证已提交的引用不会指向缺失内容。部分跳过时仍并入归档里的全部快照，没被引用的行过宽限期后由 GC 清掉。
- 导入只合并 `applyImport` 显式处理的表；普通表由 `copyTable` 用「两库列交集」做 `INSERT OR IGNORE ... SELECT`。因此只在快照有的列不会导入，目标库新增的 NOT NULL 无默认值列会让旧快照导入失败。例外是 `DERIVED_IMPORT_COLUMNS` 登记的列：旧快照缺它、但有它依赖的源列时，用推导表达式代替默认值，例如 `narrator_tool_calls.output_cleared` 由 `legacyClearedToolOutputSql("output_json")` 从清理标记推出（大于 512 字节的输出不判为已清理）。通讯节点与 peer 由 `restoreImportedCommunication` 单独校验并恢复。
- 叙述者大字段侧表 `narrator_context_blobs` 跟着会话行走：新增或覆盖的会话先删本机侧行（否则会遮住刚写入的旧列值），再拷归档里的侧行；旧归档没有这张表（或侧行里还没有摘要）时值留在 `narrators` 的旧列，读者回退读它，导出时也把侧行的值（含摘要）填回旧列，供旧版本导入；导入后重置 SQLite 的后台搬迁任务（`resetNarratorContextBlobsBackfill`）。快照子进程删墓碑会话时一并删它们的侧行。
- 运行期计数窄表 `narrator_runtime` 不在 `SNAPSHOT_TABLES` 里：它是本机的模型历史缓存键，本机行在导入后保留，值保持单调。归档格式不变：导出时快照构建（`snapshot-builder-worker.ts:fillArchiveCounters`）给快照的 `narrators` 加回 `model_history_revision`、`next_seq`、`message_version`、`message_count` 列（只导出请求、会话表为空时也加，旧版预览查询会点名 `message_count`）、填入非 NULL 的窄行值（其余为列默认值），所以旧版导入方照旧读到当前计数。导入时 `applyImport` 用 `writeImportedRuntimeCounters` 把归档里这四列（缺列读 0）写进窄行：新会话取归档值，`next_seq` 至少为最大 ref seq+1；被覆盖的会话 `next_seq` 取本机值、归档值和最大 ref seq+1 中的最大值，`message_version` 与模型历史修订号越过两边各加一，`message_count` 取两边较大值；事务提交后清掉这些会话的 seq 下限已修复标记。`clearData` 先删它再删 `narrators`。
- 归档不能证明本机的画布消息验权。导入 `narrator_messages` 时，`copyTable` 仅将 `origin_label` 以 `canvas:` 开头的来源降为 `canvas` 渠道标记，其他来源原样保留。
- 会话 id 冲突在预览阶段联查检出，由调用方选 `overwrite` / `skip`（`ConflictDecision`）；跳过的会话连同其消息、引用、工具调用、块一起不导入（`copyTable` 的 `excludeNarrators`）。
- 版本：manifest `version` 1=无密钥、3=带 sealed 密钥；高于导入端支持版本抛 `IMPORT_VERSION_TOO_NEW`（`assertVersion`）。供应商密钥不进 `providers.json`，用口令封进 `provider-keys.sealed.json`（`data-portability-keys.ts`）。
- `artifacts` 只带当前版本的 `artifact_chunks`，不迁移分享授权和交接凭证。超过 16 MiB 的产物存在磁盘上，不在归档里：导出时整条略过，不带没有内容的空壳。归档与导入都将失效来源断开；缺失用户不恢复成创建者。只接收普通产物 ID，不允许保留的 `:kit` 进入主库；入站 `kit_hash` 一律置 NULL，兼容缺列和内联组件包。仅清 sessions 时固化最后根所有者并保留产物与分享，显式清 all 才删除三表。
- 产物校验子进程只读归档，逐份验证元数据、分块次序、尺寸、内容、文件长度和源码结构；将完整通过的元数据和块的精确 rowid 写进独立的临时 SQLite 白名单。损坏或重复 ID 的产物整体跳过，缺块表时仅跳过该批产物；其它合法产物及会话仍导入。仅本次新增的版本可写入其已验证的块；本机已有产物、固定快照、同版本孤块均不覆盖。`ImportResult` 返回 `artifactsInserted`、`artifactsSkipped`（含冲突和所属会话跳过）、`artifactsInvalid` 及最多 10 个 `artifactIssues` 样本；导入结果界面显示数量与可用 ID。归档触发器、产物表的更新级联动作、子进程故障或无有效回执、SQL 和存储错误仍使导入失败，不在主线程重算。
- `clearData`（requests / sessions / providers / all）在一个事务内执行；清 sessions 要先断开 terminals、benchmark 结果等对会话的引用，并先删 team 五表（`team_path_locks`、`team_work_events`、`team_work_item_dependencies`、`team_work_items`、`project_teams`，它们不导出）。清空前由路由校验当前用户密码（`storage-transfer.ts` 的 `/clear`）。
- 不导出的会话附属表：`outline_spec_imports`、`outline_spec_loss_*`、team 四表；导入后 `reconcileImportedTeamTraits` 按本机有无 team 行修正 `team` trait。
- 会话拷贝之后、导入事务提交前，新增和覆盖的会话按最终 title 与 traits 重算 `title_slug` / `alias_selector`（`recomputeNarratorAliasSelectors`），不采用快照里的派生值。跳过的行不参与重算；`backfillNarratorAliasSelectors` 只补仍为 NULL 且需要索引的旧值。两列可空，缺列的旧快照仍可导入。
- 通讯节点保留本机已有记录，包括手动拆组留下的显式 NULL 父边；缺端点或未授权的入站父边被拆开，环或超深的可恢复结构则使导入事务回滚。旧快照缺表时导入为独立根节点，不按历史委派接回。清空会话也清理通讯节点与 peer。
- 通讯关系不会授予 ACL：已认证路由传入 `importingUserId`，不从 JSON 或归档读取。已认证身份无权写入已有冲突会话时跳过覆盖，不用归档里的 ACL 反向获得权限。恢复关系仍须当前两端写权限；无身份时不恢复关系。`ImportResult.communication` 返回恢复、保留、跳过与安全拆分计数。每条恢复的 peer 在本机重新分配符合断连路由语法的关系 ID，不沿用归档的 ID 或 generation；旧断连请求不能删除重连后的新关系。
- `copyMessageTasks` 使用同一导入端点映射恢复显式消息任务：两端都必须成功导入且可写，收件箱不重放。源 ID 相同且两端、原文、创建时间一致的未完成记录可以补回单；本地已有回单不会被换掉或清空。
- 导入大小上限 `MAX_IMPORT_BYTES`=4GB（预览与执行都按它流式累计校验），快照解压后上限 `MAX_SNAPSHOT_UNCOMPRESSED_BYTES`=16GB，常量在 `shared/storage-transfer.ts`；前端用同一常量本地预检。
- 路由全部 `requireAdmin`（导出含供应商时 `GET` 直接拒绝 `STEP_UP_REQUIRED`，要走 `POST` 带 `stepUpToken` 和封存口令）：`GET/POST /api/storage/export`、`POST /export/ticket`、`POST /import/preview`、`POST /import`、`POST /clear`；票据下载 `GET /api/storage/export/download` 不走 `requireAdmin`（凭票据）。
- 无 File System Access API 的浏览器走短期导出票据：2 分钟 TTL、一次有效、最多 32 张（`EXPORT_TICKET_TTL_MS`、`consumeExportTicket`）。

## 从哪读起
- `server/services/data-portability.ts`：导出、预览、`applyImport`、`clearData`。
- `server/db/snapshot-protocol.ts`：`SNAPSHOT_TABLES`。
- `server/routes/storage-transfer.ts`：admin 路由 export / import / clear。
- `frontend/components/settings/DataPortabilityCard.tsx`（设置·存储页的导出/导入/清空 UI：导入先预检再选覆盖/跳过，清空要输入密码）与 `frontend/lib/api/storage-transfer.ts`。
- `server/db/snapshot-builder-worker.ts`：快照子进程入口，只读打开主库、不复制索引与触发器（避免导入时重复写 FTS）。
- 改 schema 后跑 `bun test --isolate server/services/__tests__/data-portability*.test.ts`。

- 供应商档案的 `modelCatalog` 经 `exportModelCatalogSettings` 导出本地模型库和覆盖，导入走 `importModelCatalogSettings`，不直接把模型资料塞入通用设置。`remapIncomingModelSettings` 将 `library.sources[*].value` 与连接覆盖一起改前缀，不改模型 ID 和渠道；不同原始绑定映射成同一目标时按档案顺序保留第一个（连同它的参数），其余丢弃并记日志，不中断导入。库按来源和模型合并，档案优先；某个 ID 既是模型又是别名时保留模型、去掉别名。库不可用只记错误，参数覆盖照常导入。
- `remapImportedNarratorModels` 仅对本次写入的会话和归档实际包含的 `model`、`pending_model_restore`、`traits` 列分批处理（每批 64），不覆盖旧档未携带的本地恢复值。经[退役迁移](migrations.md)保留旧固定成员并映射提供商前缀；无定义的旧组根不猜成员，留下失效占位及导入报告，不改请求或消息历史。提供商档案内的旧聚合元数据报 `IMPORT_RETIRED_MODEL`。

## 改它时
- 新增需要迁移的表：加进 `snapshot-protocol.ts:SNAPSHOT_TABLES`，并在 `applyImport` 补 `copyTable`；要清空的在 `clearData` 处理；子进程 `snapshot-builder-worker.ts` 按 `SNAPSHOT_TABLES` 复制，但带 `narrator_id` 的表还要加进 `dropDeletedSessions` 的删除列表，否则墓碑会话的子行会留在归档里。
- 新增 NOT NULL 且无默认值的列：旧快照缺列，导入会失败；给默认值或拒绝旧版本（`copyTable` 只拷两库列交集）。
- 新列的值能由同一行其它列推出、默认值会让旧数据语义出错时：在 `DERIVED_IMPORT_COLUMNS` 登记推导表达式和它依赖的源列。
- 会拦你的测试：`server/services/__tests__/data-portability*.test.ts`（含 teams / spec-import / staging / keys / prefix 等分支）、`server/db/snapshot-build.test.ts`（检查固定清单和旧问题行不激活；真实待答回迁见 `data-portability-tool-outputs.test.ts`；`data-portability.test.ts` 还断言 `workspaces` 不在 sessions 里、`folder_git_identity_bindings` 在）。
- 改导入体积上限只改 `shared/storage-transfer.ts`：前端预检、`data-portability.ts` 流式累计、`server/main.ts` 的 `maxRequestBodySize` 读同一个常量；其它请求仍按 `MAX_ORDINARY_BODY_BYTES`（128MB）在 `http-dispatcher.ts` 被拒。
- 不能破：快照构建留在子进程（只读源库）；不为导出/导入加主线程回退。

## 相关
- [表结构与 Drizzle](schema.md)
- [PostgreSQL 后端](postgres.md)：导入与清空直接使用 `sqlite` 句柄（`data-portability.ts` 引自 `../db`），PG 模式下该句柄是访问即抛错的代理，所以这些操作只适用于 SQLite；导出读 `getDbPath()` 的 SQLite 文件，PG 下是否有意义未核实。
