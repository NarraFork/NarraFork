---
id: agent.usage
title: 用量与费用
summary: api_requests、token 记账、费用、额度。
anchors:
  - server/services/user-usage-totals.ts
  - server/services/usage-daily.ts
  - server/services/usage-history-service.ts
  - server/services/token-recalculation.ts
  - server/services/token-recalculation-service.ts
  - server/routes/usage-history.ts
  - server/lib/cost-estimate.ts
  - shared/token-accounting.ts
  - frontend/components/usage-history/
  - frontend/lib/token-recalculation-api.ts
  - frontend/lib/usage-cost.ts
  - frontend/lib/usage-history-api.ts
  - frontend/lib/usage-history-csv.ts
  - frontend/lib/usage-history-cursor-window.ts
  - frontend/lib/usage-history-user.ts
  - frontend/routes/admin/usage-history.tsx
  - frontend/routes/settings/usage.tsx
  - frontend/types/usage-history.ts
  - server/lib/agent/estimate-json-tokens.ts
  - server/lib/agent/estimate-tokens.ts
  - server/lib/agent/request-dump.ts
  - server/lib/agent/request-json-fragments.ts
  - server/lib/agent/request-json-worker.ts
  - server/lib/agent/request-json.ts
  - server/lib/agent/request-url-tracker.ts
  - server/lib/agent/request-upload.ts
  - server/lib/agent/__tests__/request-upload.test.ts
  - server/lib/api-request-tracker.ts
  - server/lib/model-route-snapshot.ts
  - server/services/model-routing-history.ts
  - server/services/model-routing-history.test.ts
  - server/services/narrator-event-handler.ts
  - server/services/__tests__/narrator-event-handler.test.ts
  - server/lib/agent/tools/model-routing.ts
  - server/lib/model-pricing.ts
  - server/lib/reference-usage-cost.ts
  - server/lib/request-recorder-protocol.ts
  - server/lib/request-recorder-sanitize.ts
  - server/lib/request-recorder-store.ts
  - server/lib/request-recorder-worker.ts
  - server/lib/request-recorder.ts
  - server/lib/request-source.ts
  - server/lib/usage-history-cursor.ts
  - server/lib/usage-tracking.ts
  - server/lib/validators/token-recalculation.ts
  - server/routes/request-recordings.ts
  - server/services/token-recalculation-postgres.ts
  - server/services/token-recalculation-protocol.ts
  - server/services/token-recalculation-sqlite.ts
  - server/services/token-recalculation-worker-client.ts
  - server/services/token-recalculation-worker.ts
  - server/services/usage-bucket-sql.ts
  - shared/request-recording.ts
  - shared/token-recalculation.ts
  - shared/usage-time-zone.ts
  - server/services/credential-usage-totals.ts
keywords:
  - api_requests
  - usage_daily
  - user_usage_totals
  - credential_usage_totals
  - /api/usage-history
  - 用量统计
  - 使用记录
  - TTFT
  - 上传耗时
  - uploadMs
  - gatewayReceiveMs
  - X-NarraFork-Request-Receive-Ms
  - 费用估算
  - token 重算
  - TOKEN_ACCOUNTING_VERSION
  - costStatus
  - 参考价
  - 请求录制
  - requestEvidence
  - request-recordings
  - credential-totals
  - unpricedRequestCount
  - api_requests.diagnostics_json
  - modelRoute
  - ModelRouting.history
  - listModelRoutingHistory
status: draft
verified_at: ad239d84a582cd76d099627e43c369f2fde1c6fd
---
# 用量与费用

每次模型请求在 `api_requests` 留一行明细（token 分桶、费用、耗时、提供商/凭证/模型、归属），同时在同一事务里累加两个汇总：按用户的终身合计 `user_usage_totals` 和按日汇总 `usage_daily`。明细可以被清理，汇总不依赖明细存活。

## 关键规则
- 使用记录中的 `upload_ms` 是 NarraFork 本地发送耗时。HTTP 配对同一请求的 `undici:client:sendHeaders` 和 `undici:request:bodySent`，WebSocket 计请求帧发送到写回调成功。若任一段与[主线程停顿](../platform/main-thread.md)重叠，本次请求的本地读数留空。传输可能在停顿期间继续，不能简单相减。
- 本地缓冲可能掩盖代理转发时间。支持此约定的 HTTP 网关可在响应头 `X-NarraFork-Request-Receive-Ms` 中给出接收该请求体的耗时，不含排队或推理。例如 `X-NarraFork-Request-Receive-Ms: 1250`。只接受单个非负十进制整数，不能超过本次 HTTP 调用已用时间或 PostgreSQL 整数上限。`gateway_receive_ms` 只累计明确报告的值。未报告时留空，不拿等待响应头的时间推算。
- 桌面、移动端和 CSV 分列两项。两段可能重叠，不能相加。TTFT 为正时，只取不超过 TTFT 的较大有效耗时算占比。耗时至少 1 秒且占比严格超过 50% 才提示上行带宽可能不足。旧记录不回填，缺失值在 CSV 留空，区别于实测的 0ms。这两项不参与统计聚合或费用计算。
- `api_request_end` 写入 `api_requests` 的是请求当时的窗口和占比。若请求中途改窗口，回复元数据与[自动压缩](../flows/compaction.md)按当前有效窗口计算，不回写历史请求。
- [主请求发起](loop.md)的 `api_request_start` 经 `narrator-event-handler.ts` 传给 `startApiRequest`。只有 `kind=narrator` 接纳经 `modelRouteSnapshotSchema` 筛选的 `startedAt`、可选 `selection` 和 `routeReason`。`finishApiRequest` 把 `modelRoute` 随本次尝试写进既有 `api_requests.diagnostics_json`，无需另建历史表。
  - 有错误诊断：合并后按 16 KiB 预算缩减诊断文本，保留路由证据。用量详情剥除 `modelRoute`，不把它当作错误内容。
  - 只有路由快照：用 `narrafork.model-route.v1` 标记，`usage-history-service.ts` 列表与详情均不算作有错误诊断。
- [ModelRouting.history](tools/admin.md) 由 `listModelRoutingHistory` 只查当前会话的 `kind=narrator` 请求。`from` 含、`to` 不含，按记账时间 `created_at` 而非发出时间 `startedAt` 过滤；以 `(created_at, id)` 倒序游标翻页，默认 20、最多 50，取 `limit+1` 判断续页。
  - 读 Worker（`worker-required`，3 秒、可取消）只投影来源、模型、记账时间、结果与有界 JSON 里的 `modelRoute`；不返回提示词、凭据、错误正文或完整诊断。读取再过白名单，旧记录缺少的开始时间、选择和原因不推断。会话压缩、进程重启不清账，明细清理或会话删除后不再可查。
  - `failed`：存在 `error_message`。
  - `reply`：无错误且关联本会话 assistant 消息。
  - `completed`：无错误但没有上述关联，不能据此断言有已保存回复（`model-routing-history.test.ts`）。
- 写入口 `user-usage-totals.ts:insertApiRequestWithUserUsage`：单个事务内插入明细（主键冲突则不插、返回 false，因此重复完成不会重复计费）、`addUsageDaily` 累加日汇总，有 `userId` 时再 upsert 用户合计。只做索引查找与 upsert，不做聚合扫描；失败要抛出，不允许明细没有汇总。新行打上 `tokenAccountingVersion = TOKEN_ACCOUNTING_VERSION`（当前为 1：未缓存输入与缓存读、缓存写分开存放）。
- `trackApiRequest` 包住的辅助请求抛错时，错误对象上带 `usage`（目前是模型拒绝，见[适配器](providers/adapters.md)）就连同错误一起记账，否则用量记 0。
- 归属（`usage-daily.ts:resolveRequestAttribution`）：付费人 `billingUserId` 取根叙述者（`aclRootNarratorId`，否则自身）的 owner，项目 `projectId` 取根叙述者的主项目；无叙述者时付费人为发起人、无项目。子代理继承所在会话的归属。两者在写入时冻结，不随用户或项目删除而改写（表上无外键）。`userId` 是发起人，可与 `billingUserId` 不同。
- `usage_daily` 以 UTC 日 + 付费用户 + 项目 + 提供商 + 凭证 + 模型为唯一键（空值存空串），累加请求数、各 token 桶、费用与“未定价请求数”。费用 `costStatus` 为 `complete` / `partial` / `unknown`（空表示未改动的历史记录）；只有 complete（或空）且 `costUsd` 有限非负才算已定价。汇总状态由 `aggregateCostStatus`：无未定价为 complete，有 partial 或部分未定价为 partial，否则 unknown（`lib/cost-estimate.ts`）。
- 数据导入时，`addImportedRequestsToUsageDaily` 用一条 SQL 把新插入的行（rowid 大于导入前最大值，重复导入不会重复计入）并入日汇总；旧导出没有付费人时依次用叙述者 owner、发起人兜底。
- 查询（`usage-history-service.ts`、`routes/usage-history.ts`）：整个路由需要登录且为管理员。提供列表（page 或 cursor 分页）、`/stats`、`/timeseries`、`/timeseries-stacked`、`/breakdown`、`/providers`、`/credential-totals`、`/user-totals`（终身合计，与可删除的明细无关；`user-usage-totals.ts:listUserUsageTotals` 按 userId 键集分页，`worker-required`）、`/:id`。日期预设和手动筛选按浏览器时区取本地日界线，转成 UTC 时间戳后查询，浏览器报告的时区认不出时（如 `Etc/Unknown`）与服务端一样按 UTC；时间序列按同一时区分桶（`usage-bucket-sql.ts`、`shared/usage-time-zone`）。所有读取都走 `readQuery` 工作线程，列表和单条详情也一样，不在主线程上查。
- 统计要读完整段历史，设置页一打开就同时发五组（`/stats`、`/timeseries`、`/providers`、`/breakdown`、`/timeseries-stacked`）。它们带 `scan: true`，在单独的一个扫描读线程上依次执行，相同的语句同时到达时只执行一次；放在普通读线程上会把线程占满，叙述者的读排队到 30 秒就以 `DB_READ_TASK_TIMEOUT` 失败。只看一个叙述者的统计（`narratorId`）有索引，仍走普通读；列表不带筛选时读一页索引，走普通读，带筛选时可能走完整段历史，走扫描读线程。
- 统计只读覆盖索引 `idx_api_requests_usage`，不碰带诊断和上下文快照的宽表行。错误数单独由部分索引 `idx_api_requests_failed` 统计，错误文本不进覆盖索引。SQLite 上 `buildWhereConditions(filters, true)` 在提供商、类型、用户、凭证、叙述者这几列前加一元 `+`，不让它改用这些列自己的索引再逐行回表。
- token 重算：用于把“旧的输入含缓存”的区间转成当前记账口径。`recalculateTokenCounters` 按协议扣减：anthropic 不扣；其他协议扣缓存读；openai 额外扣缓存写；任一计数非安全整数则跳过。每批 500 行、批超时 30s，按 `(created_at, id)` 游标分页，每批提交后才更新进度，取消不会撤销已提交批次，批间让出事件循环；作业在工作线程的 store 上执行，失败时已完成批次保留、重跑会跳过（`token-recalculation*.ts`）。同一时刻只有一个作业，范围用 UTC 日期。
- 每凭证终身合计 `credential_usage_totals`（`credential-usage-totals.ts`）：按（提供商、凭证、模型）累加，由 `api-request-tracker.ts` 在明细插入成功后（重复完成不再记）调用 `recordCredentialUsage`，只记有用量且有凭证的请求；失败请求与来源未知的请求跳过。明细随叙述者删除，汇总不随之删；删除凭证才清（`deleteCredentialUsageTotals`，Codex 路由里调用），归档保留。费用是官方参考价，订阅制（如 Codex 套餐）只是等价消耗，`unpricedRequestCount` 记录无价格的请求数。读取走 `GET /api/usage-history/credential-totals?provider=`（Codex 另有 `/api/codex/credentials/usage-stats` 与 `/:id/usage-stats`）；`listProviderCredentialTotals` / `getCredentialUsageTotals` 是 async，在读 Worker 上执行（`executionPolicy: "worker-required"`，Worker 不可用即失败，不回主线程）。
- 参考价（`model-pricing.ts`）取自模型卡，缺失或显式未知为 null，只有写明十进制 0 才算免费，不会改写 NUG 计费；非 token 维度（图片、音视频秒数、字符数、原生搜索次数）由 `reference-usage-cost.ts` 另行估算，只加不改 `usage-tracking.ts` 已记的 token。
- 请求录制（`request-recorder*.ts`）：录制环（请求/响应字节窗口默认 16MiB/128MiB，`settings.requestEvidence` 的 `ringEnabled`、`ringRequestBytes`、`ringResponseBytes`、`autoPin: off|errors|all`）在工作线程里写盘（线程不加载设置模块，磁盘安全阈值随 `workerData` 与每次 `configure` 从主线程传入），排队 ≤4MiB、记录 ≤2048 条、保存 ≤10000 条、归档 ≤512MiB、下载租约 120s 且同时最多 4 个。路由挂在 `/api/narrators/:id/request-recordings`（`POST /` 保存当前环、`GET /` 列出已保存（limit 1–100，默认 20）、`GET /requests/:requestId` 取详情、`POST /requests/:requestId` 保存指定请求、`DELETE /:saveId`、`GET /:saveId/download`，`routes/request-recordings.ts`，需登录）；元数据与 URL 会清洗，body 保留原样作证据。提供商侧的内存捕获在 `agent/request-dump.ts`（错误体前缀默认 1MB，硬上限 32MB）。
- 额度（余额/套餐窗口）不在这里：见 [供应商余额与额度](provider-quota.md)。
- 请求体编码 `request-json.ts` / `request-json-fragments.ts`：按根字段和数组元素用原生 `JSON.stringify` 生成片段，只有超出单次预算的单个值才走带 worker 转义的遍历；字节与旧编码器一致，跨请求只复用经结构/叶值序列比对的片段。细节与基准见 `docs/AGENT_PROVIDERS.md`「请求 JSON 构建」。
- token 估算 `estimate-tokens.ts` 是保守的字符启发式（ASCII 约 0.3、CJK 约 0.6 token/字符，偏高估），`estimate-json-tokens.ts` 不物化整个 JSON 串就估算；仅用于显示与预算，不用于记账。

## 从哪读起
- `server/db/schema.ts`：`apiRequests`、`userUsageTotals`、`usageDaily`。
- `server/services/user-usage-totals.ts`、`usage-daily.ts`、`credential-usage-totals.ts`；`server/lib/api-request-tracker.ts` 是明细与汇总的调用点。
- 前端：设置页 `routes/settings/usage.tsx`、管理页 `routes/admin/usage-history.tsx`、`components/usage-history/`、`lib/usage-history-api.ts`（光标分页 `usage-history-cursor-window.ts`）、`usage-history-csv.ts`（只导出已分页的有界数据）、`usage-cost.ts`（费用状态展示）、`token-recalculation-api.ts`。
- 测试：`server/services/usage-daily.test.ts`、`usage-history-service.test.ts`、`token-recalculation.test.ts`

## 改它时
- 给 `api_requests` 加列或改记账口径：同步 `insertApiRequestWithUserUsage` 与 `addUsageDaily`、`usage_daily` 唯一键、导入路径 `addImportedRequestsToUsageDaily`；新行带 `tokenAccountingVersion = TOKEN_ACCOUNTING_VERSION`，旧口径的区间靠重算转换（`token-recalculation*.ts`）。
- 给用量统计加聚合列、维度或筛选：列要同时进 `idx_api_requests_usage`，否则整条统计退回读宽表；`usage-history-service.test.ts` 用 `EXPLAIN QUERY PLAN` 逐条检查。分组不要直接用有单独索引的裸列（如 `kind`），包一层 `coalesce`。
- 新增用量查询路由：`routes/usage-history.ts` 整体要管理员；列表必须用游标与 `LIMIT n+1`，不要加 `COUNT(*)`；读走 `readQuery` 工作线程路径。
- schema 变更同步数据导入导出（`server/services/data-portability.ts`，`data-portability*.test.ts`）。
- 重算作业只能在工作线程的 store 上跑，工作线程不可用时失败而不是回到主线程（`tests/worker-main-thread-fallback.guard.test.ts` 会扫描遗留的回退标识）。
- 测试：`usage-daily.test.ts`、`usage-history-service.test.ts`、`token-recalculation*.test.ts`、`credential-usage-totals.test.ts`。

## 相关
- [供应商余额与额度](provider-quota.md)
- [凭证池与存储](credentials.md)
- [Agent Loop](loop.md)
