---
id: data.table-retention
title: 只增表的保留清理
summary: 后台按分片删除审计日志、过期 OAuth 凭证、定时任务运行记录和已删会话遗留行；哪些表故意不清。
anchors:
  - server/services/table-retention-maintenance.ts
  - server/services/table-retention-policy.ts
  - server/services/__tests__/table-retention.test.ts
  - shared/table-retention.ts
  - server/routes/__tests__/settings-table-retention.test.ts
  - frontend/components/settings/TableRetentionSection.tsx
  - frontend/components/settings/TableRetentionSection.test.tsx
keywords:
  - 保留
  - 保留策略
  - 孤儿行
  - retention
  - acl_events
  - integration_audit_events
  - oauth_security_events
  - oauth_access_tokens
  - oauth_authorization_codes
  - scheduled_task_runs
  - runtime_publication_outbox
  - file_change_execution_segments
  - startTableRetentionMaintenance
  - TABLE_RETENTION
  - tableRetention
  - 后台清理
status: draft
verified_at: f055643f5c9fd5fc6d83955eaab4ad08be031c69
---
# 只增表的保留清理

一个后台定时作业给没有删除路径的追加型表定保留期，按小分片删掉过期行和已删会话留下的行。默认窗口是 `table-retention-policy.ts:TABLE_RETENTION` 里的常量；除孤儿宽限外，管理员可以在设置页「存储」的「后台清理」里改（`settings.tableRetention`）。消息/工具载荷的保留见[存储管理与清理](storage.md)。

## 关键规则
- 只在 SQLite 后端运行：`main.ts` 在数据库启动初始化的 SQLite 分支里调 `startTableRetentionMaintenance()`，关闭时 `stopTableRetentionMaintenance()` 等进行中的一轮结束。PG 后端不启动（所有规则都走 SQLite 句柄）。
- 每 60 秒一轮（`TABLE_RETENTION_INTERVAL_MS`），不重叠；每条规则每轮最多 4 个分片，轮转首条规则，超过 50ms 预算就不再开新分片；分片之间 `setTimeout(0)` 让出事件循环（`runTableRetentionTick`）。
- 一个分片最多几次带索引、带 LIMIT 的查询加**一条** `DELETE`（≤500 行，`TABLE_RETENTION_SHARD_ROWS`），单条语句就是一个短事务；DELETE 自己重复资格条件，读和删之间变了的行不删。游标只在内存（`hotSafe`），重启从头扫。
- 时间比较用 ISO 文本（各表写入都是 `toISOString()`），严格早于截止才删。

### 可调的窗口
- `settings.tableRetention` 有 7 个整数字段：`aclEventsDays`、`integrationAuditDays`、`oauthSecurityEventsDays`、`oauthTokenGraceDays`、`oauthCodeGraceDays`、`scheduledTaskRunsMinDays`、`scheduledTaskRunsKeepLatest`（`shared/table-retention.ts:TABLE_RETENTION_SETTING_FIELDS`）。默认值由 `tableRetentionDefaults()` 从 `TABLE_RETENTION` 取（去掉 `orphanGraceDays`），`lib/settings/defaults.ts` 用它。
- 范围（`TABLE_RETENTION_SETTING_BOUNDS`，闭区间）：三个审计表 90..36500 天；OAuth 令牌/授权码宽限 1..365 天；运行记录最短天数 1..36500；每任务保留条数 10..10000（保留边界是主线程上一次 `OFFSET keepLatest - 1` 的索引探测，代价随偏移增长，所以封顶）。令牌宽限下限 1 天就够：重用检测靠的是行要等访问、刷新、家族三个过期都过去才可删，家族过期后出示令牌本来就按过期拒绝，宽限只吸收时钟偏差和在途兑换。
- `orphanGraceDays` 不开放：它防的是删除会话与在途写入的竞态，不是保留选择。
- 校验与存储照 `storageRetention` 的做法：`lib/settings/index.ts:tableRetentionPatchSchema`（strict、可部分），读盘时缺省字段补默认、非法值失败（启动报错、热重载保留旧值），`saveSettings` 写前再校验一次。`PATCH /api/settings` 的 `tableRetention` 字段只有管理员能改，按字段合并；`GET /api/settings` 另带 `tableRetentionDefaults`（只在响应里，不落盘）供界面显示默认值，和 `tableRetentionActive`（后端是 SQLite 时为 true）：PG 上作业不跑，界面把这一节显示为只读并说明原因。
- 作业每轮开始读一次 `settings.tableRetention`，经 `effectiveTableRetention()` 把缺失或越界的字段换成范围上限（保留最多，绝不比存盘策略删得多；只是兜底，设置读写都有校验，NarraForkAdmin 的重置也改在副本上），再算截止（`tableRetentionCutoffs(now, windows)`，保留条数也放在返回对象的 `scheduledTaskRunsKeepLatest` 里），改设置下一轮（约 1 分钟内）生效，不用重启。
- 界面：`frontend/components/settings/TableRetentionSection.tsx`，放在 `/settings/storage` 的保留策略区下面；每张表一行（说明、默认值、输入框），改动先留在本地，「保存」只发与当前值不同的字段，「恢复默认」把默认值填进草稿再由保存提交。文案在 `settings` 命名空间的 `tableRetention*` 键。

### 各表规则
- `acl_events`：365 天（管理员审计页会翻页查看）。走 `idx_acl_event_created`。
- `integration_audit_events`：180 天。`integration-audit-service.ts:listByAuthority` 能按 authority 分页读，但当前没有路由调用它，表实际只写。走 `idx_integration_audit_created`。
- `oauth_security_events`：90 天（只写不读的限流事件）。走 `idx_oauth_security_events_created`。
- `oauth_access_tokens`：访问过期、刷新过期、刷新家族绝对过期三者都早于 7 天前才删；`refresh_expires_at` 为 NULL 的旧行只看访问过期。已吊销但家族未过期的行保留，因为出示已轮换的刷新令牌靠这些行触发重用检测（`oauth-provider.ts` 的 refresh 分支）；家族里每次轮换继承同一个家族过期时间，所以整族同时到期，不会先删掉仍有活成员的族根。两条语句都走 `idx_oauth_access_tokens_refresh_expires`（区间一次、NULL 一次）。
- `oauth_authorization_codes`：过期 1 天后删（10 分钟有效、单次使用，过期的兑换必被拒）。走 `idx_oauth_authorization_codes_expires`。
- `scheduled_task_runs`：每个任务最新 1000 条一定保留，30 天内的也保留，两者之外的才删；按任务 id 顺序一个分片一个任务，保留边界用 `idx_scheduled_task_runs_task` 上一次 `OFFSET 999` 探测，与边界同时间戳的行保留（`scheduledTaskRunCutoff`）。
- `runtime_publication_outbox` 孤儿（收件人叙述者已不存在，且 `updated_at` 早于 1 天前）：已提交的终态事件（非 `reserved`、非 `started`）直接删；`reserved` 槽位或 `started` 行要等生产者也没了才删（agent 看 `narrators`，bash 看 `background_tasks`），因为 `commitIntent` 对没有预留的 `started` 会抛错，而终态事件在槽位与收件人都不在时返回 `duplicate`。这些行原本永远占用发布槽位，`reserved/pending` 还让无人值守探测一直判为有活。
- `file_change_execution_segments` 孤儿（叙述者已不存在，创建早于 1 天前）：每次工具尝试都写一行，会话删了就留下。仍有文件变更操作指向它（`idx_fc_operation_segment`）或仍是别的段的父段（`idx_fc_segment_parent`）的保留；叶子先删，父段在之后的轮次变成叶子再删。
- 孤儿扫描两种分片：探测分片按键列索引逐个找下一个不同的叙述者 id（每次一次索引 seek，最多 50 个），把 `narrators` 里没有的排队；清扫分片取一个排队 id 的一窗行（≤500，按 `OFFSET` 跳过上次保留下来的行）删可删的。DELETE 里再查一次叙述者不存在（导入可能重建同 id）。

### 故意不清的表
- `notifications`：已有按用户的保留（最多 500 行、30 天，`notification-center-maintenance.ts`），已删会话的通知随之老化。
- `scheduled_task_runs.narrator_id` 悬空：设计如此，运行历史要比会话活得久，界面容忍缺失。
- `oauth_grant_events`：仍被读——撤销后的授权显示靠 `approved` 事件（`oauth-grant-service.ts:getRevokedGrantDisplayAccess`），资源预置幂等靠 `resource_provisioned` 事件（`external-resource-service.ts`）。
- `knowledge_acl_events`：已没有写入方，不增长。
- 文件变更日志（`file_change_operations`、`file_change_effects`、`snapshot_captures`、`revert_operations`、`revert_operation_files`、`file_attributions`）：是恢复历史和"谁改了这个文件"时间线，删除需要和 blob 回收、作用域修订链一起设计；文件历史只对远程设备开启。
- `outline_commits`、`outline_block_versions`：大纲版本历史，随空间/块级联删除。
- `narrator_block_diagnostics`、`device_transfer_tasks`：分别随消息、设备级联删除，且是用户可见记录或量很小。

## 从哪读起
- `server/services/table-retention-policy.ts`：默认窗口常量、`tableRetentionDefaults`、`tableRetentionCutoffs`、`scheduledTaskRunCutoff`。
- `shared/table-retention.ts`：可调字段与范围。
- `server/services/table-retention-maintenance.ts`：各规则分片（`tableRetentionShards`）、孤儿扫描、`runTableRetentionTick`、启动/停止。

## 改它时
- 改默认窗口只改 `TABLE_RETENTION`；改范围只改 `TABLE_RETENTION_SETTING_BOUNDS`。审计类默认和下限都不要低于 90 天（测试断言）。
- 加一个可调字段：`TABLE_RETENTION_SETTING_FIELDS` 与范围、`TABLE_RETENTION`、`lib/settings/defaults.ts` 的 `SETTING_DOCS`（`settings-docs.test.ts` 要求每个叶子都有文档）、两份 `settings.json` 文案。
- 加一条规则：写一个只发一条有界 DELETE 的分片函数，加进 `tableRetentionShards`；删除条件必须有索引支撑，必要时在 `schema.ts` 加索引并让所有者生成迁移。新增使用方言专有 API 的写法要在 `sqlite-dialect-inventory.guard.test.ts` 登记（本模块已登记 `drizzleDialect`，因为用 `sqlite-core` 的 `alias` 做子段自连接）。
- 删之前先读所有读者：表里的行若仍被活代码读（如 `oauth_grant_events`），或是界面展示的历史，就不要按年龄删。
- 测试：`server/services/__tests__/table-retention.test.ts`（每条规则的保留与删除边界、tick 启停、tick 跟随设置）、`server/routes/__tests__/settings-table-retention.test.ts`（默认、范围、合并、管理员权限）、`frontend/components/settings/TableRetentionSection.test.tsx`。

## 相关
- [存储管理与清理](storage.md)
- [表结构与 Drizzle](schema.md)
- [输出发布](../narrator/runtime/publication.md)
- [定时任务](../automation/scheduled.md)
