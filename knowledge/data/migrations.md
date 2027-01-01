---
id: data.migrations
title: 迁移（SQLite 与 PostgreSQL）
summary: 只能经生成器生成迁移；PG 单快照谱系；禁止手改 drizzle 目录。
anchors:
  - drizzle/meta/_journal.json
  - drizzle/0265_communication_topology.sql
  - drizzle-postgres/0082_communication_topology.sql
  - drizzle/0267_colossal_reptil.sql
  - drizzle-postgres/0084_team_work_item_dependencies.sql
  - drizzle/0287_worktree_retirements.sql
  - drizzle/meta/0287_snapshot.json
  - drizzle-postgres/0104_worktree_retirements.sql
  - drizzle/0288_canvas_artifacts.sql
  - drizzle/meta/0288_snapshot.json
  - drizzle/0289_canvas_resource_identity.sql
  - drizzle/meta/0289_snapshot.json
  - drizzle-postgres/0105_canvas_artifacts.sql
  - drizzle-postgres/0106_canvas_resource_identity.sql
  - drizzle/0290_artifact_owner_kit.sql
  - drizzle/meta/0290_snapshot.json
  - drizzle-postgres/0107_artifact_owner_kit.sql
  - drizzle/0291_api_requests_usage_index.sql
  - drizzle/meta/0291_snapshot.json
  - drizzle-postgres/0108_api_requests_usage_index.sql
  - tests/db/pg-baseline-sql-order.ts
  - tests/db/pg-baseline-sql-order.test.ts
  - scripts/lib/migration-backfills.ts
  - scripts/lib/narrator-counter-retirement.ts
  - scripts/finalize-sqlite-resource-migration.ts
  - scripts/lib/__tests__/finalize-sqlite-resource-migration.test.ts
  - server/db/run-migrations.test.ts
  - scripts/postgres-migrations.ts
  - drizzle-postgres/meta/
  - drizzle.config.ts
  - drizzle.pg.config.ts
  - scripts/generate-sqlite-migrations.ts
  - scripts/postgres-migrations.ts
  - scripts/lib/postgres-migration-transaction.ts
  - server/db/run-migrations.ts
  - server/db/migrate.ts
  - server/db/data-backfills.ts
  - server/db/alias-selector-backfill.ts
  - server/db/legacy-request-storage.ts
  - server/db/migrate-narrator-drafts.ts
  - server/db/migrate-role-to-disp.ts
  - server/db/test-role-migration.ts
  - server/services/migration-db.ts
  - shared/aggregation-migration.ts
  - shared/aggregation-migration.test.ts
  - shared/model-selection.ts
  - server/services/aggregation-retirement.ts
  - server/services/aggregation-migration-service.ts
  - server/services/__tests__/aggregation-migration.test.ts
  - server/services/__tests__/aggregation-migration.pg.test.ts
  - server/main.ts#migrateAggregationsOnStartup
keywords:
  - db:generate
  - db:migrate
  - db:generate:pg
  - db:check:pg
  - db:baseline:pg
  - db:resume:pg
  - _journal.json
  - current_snapshot.json
  - _snapshot_history.json
  - drizzle-kit
  - embedded-migrations-data
  - runMigrations
  - applyPendingMigrationsByHash
  - 数据回填
  - applySqliteDataBackfills
  - 0207
  - drop_legacy_request_dumps
  - __agg__
  - auto: 前缀
status: draft
verified_at: ad239d84a582cd76d099627e43c369f2fde1c6fd
---
# 迁移（SQLite 与 PostgreSQL）

两套独立迁移目录：`drizzle/`（SQLite，`_journal.json` 的 dialect 为 sqlite）和 `drizzle-postgres/`（PG）。改库结构的流程是：改 `server/db/schema.ts`，再用对应的生成命令；迁移文件不手改。

## 关键规则
- SQLite：`bun run db:generate` 实际运行 `scripts/generate-sqlite-migrations.ts`，它包装 drizzle-kit，带生成锁、pending 阶段记录（started/generated/validated）和摘要校验，并追加 model-history 触发器 SQL。`drizzle/meta/` 保留每个迁移的快照（`NNNN_snapshot.json`）。
- PG：`bun run db:generate:pg --name <name>`、`db:check:pg`、`db:baseline:pg`、`db:resume:pg` 都走 `scripts/postgres-migrations.ts`，在隔离的 stage 目录里生成，再按 receipt → sql → snapshot → history → journal → legacy-cleanup 阶段发布（`postgres-migration-transaction.ts`，`Phase`）。中断后用 `resume` 按摘要校验续发。
- PG 全量快照只有 `drizzle-postgres/meta/current_snapshot.json`；`_snapshot_history.json` 存小型谱系记录（idx、tag、id、prevId、snapshotDigest）。`baseline` 是结构快照收敛，不改写 SQL 和 journal。
- PG schema 不要直接对正式目录跑裸 drizzle-kit；`drizzle.pg.config.ts` 指向隔离副本（`resolvePgSchemaPath` / `resolvePgStageOut`）。
- SQLite `0300_request_upload_timing`、`0301_gateway_receive_timing` 与 PG `0117_request_upload_timing`、`0118_gateway_receive_timing` 为 `api_requests` 增加 `upload_ms` 和 `gateway_receive_ms` 两个可空整数，不从历史 TTFT 反推[请求传输耗时](../agent/usage.md)。
- SQLite `0287_worktree_retirements`、PG `0104_worktree_retirements` 仅新增工作树退役表和路径、项目、仓库索引，不回填旧的 `unknown` 状态，也不从历史创建回执推导已丢失的关联。退役记录跨进程重启保留，不随 ZIP 导入导出。
- Canvas 异步表单随 SQLite `0286_gen_ui_input_requests` 和 PG `0103_gen_ui_input_requests` 给 `narrator_questions` 追加三列。旧行不改 origin，无需回填。生成 PG 增量前先运行 `bun scripts/generate-postgres-schema.ts`，否则可能得到无变更。双库结构同步不等于 PG 已支持该业务。
- SQLite `0288` / PG `0105` 建立产物、版本块和分享表，SQLite `0289` / PG `0106` 新增可空 `canvas_id` 及 open 唯一索引，保留旧展示绑定。SQLite 重建 `artifacts` 使无主可表示为 NULL。
- SQLite `0290` / PG `0107` 增加 `artifacts.owner_user_id` 的用户外键（删用户置空）、`kit_hash` 可空列与两个索引。`scripts/lib/migration-backfills.ts` 检出新增外键的过渡，先将找不到用户的旧所有者置 NULL，再由 Drizzle 建约束。PG 基线顺序守卫用精确语句摘要认可这条孤儿清理，不把 `exists` 列入通用安全函数。SQLite 收尾只接受生成的精确前缀，编译后立即释放 `EXPLAIN`，避免挡住后续删表。`applyPendingMigrationsByHash` 在事务外关闭外键再重建表，结束后恢复，避免级联删除分享。`run-migrations.test.ts` 逐份应用真实增量，验证孤儿、既有用户、原无主产物、分享、固定版块和旧待答。
- 运行时：`server/db/migrate.ts` 按后端选择——PG 走 `runPostgresMigrationsOnce`，SQLite 走 `run-migrations.ts:runMigrations`。SQLite 分支经 `openOfflineDatabase` 打开主库：运行中的服务持有实例锁时以退出码 1 拒绝迁移，迁移期间自己持锁（`db/offline-connection.ts`）。源码运行且 `./drizzle` 存在时读文件系统；编译后的二进制只用随构建内嵌的迁移数据（`server/generated/embedded-migrations-data`），没有有效内嵌数据则拒绝启动（`resolveMigrationsFolder`）。
- `run-migrations.ts` 还含大量针对历史库的修复和按 hash 补迁移逻辑（`applyPendingMigrationsByHash` 等），测试在 `run-migrations.test.ts`。
- `scripts/check-sqlite-migration-assets.ts` 校验 SQLite 迁移资产（文件数、体积、journal 结构）。
- 启动期数据回填（不是 drizzle 迁移）：`data-backfills.ts:applySqliteDataBackfills` 由 SQLite 生命周期适配器调用（`server/db/index.ts`），内容是叙述者 status/substatus 旧值折叠、trait、草稿隐私迁移等（草稿部分 `migrate-narrator-drafts.ts:migrateLegacyNarratorDraftTraits`），以及 `alias-selector-backfill.ts` 只给仍为 NULL 的 `narrators.title_slug` / `alias_selector` 补值。导入覆盖后的重算在 `recomputeNarratorAliasSelectors`，不在启动回填里。
- 团队工作项依赖表 `team_work_item_dependencies` 由 SQLite 0267（`0267_colossal_reptil.sql`）、PG 0084（`0084_team_work_item_dependencies.sql`）创建，只建表与索引；它两次与 main 的迁移撞号（先是 0264/0081，后是 0266/0083），每次都删掉本分支的生成物、在新基线上重新生成，未手改 journal 或快照。
- 独占路径写时锁表 `team_path_locks` 由 SQLite 0272（`0272_team_path_locks.sql`）、PG 0089（`0089_team_path_locks.sql`）创建，同一迁移删掉 `team_work_items.exclusive_key` 及其唯一部分索引；两边都由生成器生成（PG 经 `db:generate:pg`），`db:check:pg` 通过。
- Alias selector 的列和索引由 SQLite 0264、PG 0081 加入；通讯拓扑由后续 SQLite 0265、PG 0082 加入，只创建通讯节点和精确联系人两表，不回填旧会话或更改其 ACL。
- 迁移 0207（`drop_legacy_request_dumps`）的物理半边由 `legacy-request-storage.ts` 拆开：先删便宜的修复表与部分索引；`api_requests` 三列删除要重写整表，所以在仍保留请求转储时延后（回执前缀 `LEGACY_REQUEST_RETIREMENT_RECEIPT_PREFIX`），管理员在存储页分批清转储后下次启动补完（`run-migrations.ts` 里调用 `retireLegacyRequestStorage` / `completeDeferredLegacyRequestRetirement`）。
- 旧模型聚合只在迁移边界解读。`main.ts` 在保留前缀恢复后、请求与任务恢复前等待 `migrateAggregationsOnStartup`，再启动[本地模型库](../agent/model-catalog/index.md)。若仍有自定义 API 或 NUG 使用 `auto` 前缀则推迟。`shared/aggregation-migration.ts` 区分选择与授权：
  - 明确固定成员、或去重后仅一个合法成员：保留完整绑定，包括渠道；损坏的固定值不能改当组根。
  - 多成员选择：所有成员均有同一持久身份或目录精确/别名身份时转 `auto:<id>`。缺定义、无效、混合或未知改为 `__unavailable__:` 占位并记录原因，不取任意首项。
  - 子代理允许池与自定义限制：按原完整成员展开，不升级成允许未来来源的 `auto:`。同步转移固定强度，已有显式值优先，冲突或超限记入报告。
- `aggregation-migration-service.ts` 处理默认、摘要、翻译、提示优化、子代理和搜索配置，移除旧定义与已退役元数据。SQLite 与 PG 经 `migration-db.ts` 按 ID 分页处理会话模型及恢复值、定时任务、Hook 和相关 traits，不改历史消息和请求。每批 128，计划最多 5 万处或 16 MiB，按原值比对更新，保存设置前复核修订。
- 斜杠命令里的 `modelOverride.model` 同样迁移：`user_preferences.commands` 是数组，`projects.chapter_settings` 是 `{ commands }`，后者可能被整体再编码成 JSON 字符串，写回时保持原编码（`aggregation-retirement.ts:commands`）。单行超过 256 Ki 字符只记日志、保持原值，读不懂的 JSON 跳过，都不阻断其他行；超限的 traits 仍会让整次迁移失败。导入不写这两列。
- `AggregationRetirement.backup` 记录定义与**计划**改动（改动记录累计上限 8 MiB），文件为数据目录下 `aggregation-retirement-<startup|import>-<id>.json`，不能把计划当作全部已写入。旧 v1 中断日志只逆转仍匹配的写入再重算；出错记日志，未迁移的选择不可运行，重启可再试。导入见[数据导入导出](portability.md)。
- `migrate-role-to-disp.ts`（把 `role='system'` 改成 `disp`）和 `test-role-migration.ts` 是手动执行的一次性脚本，不在启动路径上；两者在 `narrator-body-access.guard.test.ts`、`narrator-history-writers.guard.test.ts` 里作为「一次性」例外登记。
- 不改写已发布的 SQL 或 journal；回退已发布结构应追加补偿迁移（团队约定，见 CLAUDE.md，代码里由 receipt/摘要校验间接守护，具体拒绝条件未逐项核实）。

- 只装触发器的迁移：`bun run db:generate --triggers-only --name <name>`、`bun run db:generate:pg --triggers-only --name <name>`。生成器把它转成 drizzle-kit 的 `--custom`，结构快照不变，再把 Drizzle 的空占位换成当前模型历史合同的完整安装 SQL（`generated-model-history-triggers.ts:modelHistoryContractOnlySql`）；只在前后两份快照都已有当前合同所需的表列、且文件仍是占位时才允许，SQLite 收尾脚本先装上一版合同再比对触发器目录，证明新合同能干净替换。已有迁移装过当前合同时（按合同写入 `model_history_revision_contracts` 的那行判断，`modelHistoryContractInstalled`），两个生成器都在 Drizzle 运行前拒绝，因为安装 SQL 用的是不带 IF NOT EXISTS 的 CREATE，重放第二次会失败。模型历史合同 v8（SQLite 0284、PG 0101）、v10（SQLite 0292、PG 0109）和 v11（SQLite 0298、PG 0115）就是这样装的。冲突判断看日志里走到哪一步：已有 v9 时只看 v10 装没装过，否则只看 v8（`modelHistoryTriggerOnlyConflict`）。

## 从哪读起
- `scripts/generate-sqlite-migrations.ts`、`scripts/postgres-migrations.ts`：生成入口。
- `server/db/run-migrations.ts`：运行时应用。
- `server/db/postgres-runtime.ts`：PG 启动时的迁移派发。

## 改它时
- 改旧模型引用规则：`shared/aggregation-migration.test.ts` 测选择转换，`aggregation-migration.test.ts` 测设置、数据库与重入。`aggregation-migration.pg.test.ts` 用 Drizzle `pg-proxy` 检查 PG 分页查询、按原值更新和隔离 SQLite，不是实库集成测试。
- 改库结构一律：`schema.ts` → `bun run db:generate`（SQLite）→ `bun scripts/generate-postgres-schema.ts` + `bun run db:generate:pg --name <name>`（PG）；不手改 `drizzle/`、`drizzle-postgres/`。
- 加迁移会让这些检查对新文件重新计算：`scripts/check-sqlite-migration-assets.ts`（CI static-checks 里跑，上限：4096 文件、总 128MiB、单 SQL 1MiB，测试 `tests/db/sqlite-migration-assets.test.ts`）、`tests/db/pg-*.test.ts`（PG 谱系与单基线，例如 `pg-metadata-assets.test.ts` 断言只留一份全量基线快照）、`server/db/run-migrations.test.ts`。
- 编译后的二进制只用内嵌迁移数据：新增迁移文件由 `scripts/lib/build-materials.ts` 在构建时打进 `embedded-migrations-data.ts` / `embedded-postgres-migrations-data.ts`，无需另外登记。
- 启动期数据回填写在 `data-backfills.ts`，必须幂等、每次启动都会跑、位置在迁移与 `ensureColumns` 之后、FTS 初始化之前（文件头注释的约束；挪动顺序会让索引建在错误内容上且不报错）；回填默认非致命，只有草稿迁移失败按 ERROR 记录。
- `narrator_runtime.next_seq` 不在启动时修复（写路径首次占用时抬升下限），不要把全表扫描加回启动。
- 删 `narrators` 的 `next_seq`、`message_version`、`message_count` 的迁移（SQLite 0281、PG 0098）开头是生成器加的回填语句（`scripts/lib/narrator-counter-retirement.ts`：窄行已有值的保留，NULL 或缺行的取旧列），SQLite 收尾脚本只接受逐字节一致的这一条，缺了就拒绝生成；三列必须一起删。
- 删 `narrators.model_history_revision` 的迁移（SQLite 0282、PG 0099，同时把模型历史合同升到 v7）开头同样由生成器加：先把非 0 旧值补进缺的窄行（`ON CONFLICT DO NOTHING`，已有窄行是 v6 触发器写的当前值），SQLite 再删全部 v6 触发器（SQLite 拒绝删除被触发器点名的列），然后才是 Drizzle 的 `DROP COLUMN`，末尾的 v7 安装把触发器装回。收尾脚本同样只接受逐字节一致的前缀；计数列和修订号不能在同一迁移里删。
- 删 `narrator_tool_calls.output_json` 的迁移（SQLite 0285、PG 0102，合同升到 v9）开头也由生成器加（`narrator-counter-retirement.ts:toolOutputRetirementStatements`）：先删触发器（PG 删 v8 的；SQLite 删 v1–v8 全部旧合同的，因为哈希空洞可能在同一批里先重放 0279/0282，装回同样引用这一列的 v6/v7 触发器），再把旧列里非 NULL 的结果拷进旁表 `narrator_tool_outputs`（`ON CONFLICT DO NOTHING`，已有旁表行为准），再按旧列的清理标记补 `output_cleared`，然后才是 `DROP COLUMN`，末尾装 v9。这一列不能和 `narrators` 的列在同一迁移里删。迁移器遇到已经删掉的列会跳过拷贝和补标（哈希空洞重放），并在批次后恢复 v9 合同（`run-migrations.ts:isSettledToolOutputRetirement`）。SQLite 上这次迁移待执行、库里还有旧列时，迁移器先把它之前的迁移单独提交，再把旧列里剩下的结果分批搬进旁表（`run-migrations.ts:drainLegacyToolOutputs`：每批最多 512 行、8 MB，各自提交，旁表行优先，清理标记同时补 `output_cleared`；搬前若哈希空洞重放留下旧触发器，先装回 v8），最后才执行这次迁移，它的拷贝就是空操作。这样升级时额外占用的磁盘约一批，而不是全部结果；中途失败时已提交的批次保留，下次启动接着搬。启动的一次性数据补齐（按迁移前缺列判断的 `backfillMfaEnabled` 等）在前面的迁移提交、v8 触发器装回之后，搬运之前就执行（`runMigrations` 把它们作为 `applyPendingMigrationsByHash` 的 `beforeLongMove` 传入；`repairMissingSpecTables` 仍在最后一批之后，因为它重建表时的改名会被哈希空洞留下的旧触发器拦住），否则搬运失败后下次启动看到列已存在，会永远跳过它们（例如已绑定双重验证的旧用户登录不再要求第二步）。PG 仍在迁移里一次拷完。

## 相关
- [表结构与 Drizzle](schema.md)
- [PostgreSQL 后端](postgres.md)
- [数据导入导出](portability.md)
