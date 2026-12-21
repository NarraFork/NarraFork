---
id: data.search
title: 全文搜索
summary: FTS5 trigram、触发器同步、搜索服务。
anchors:
  - server/db/fts.ts
  - server/db/pg-fts.ts
  - server/routes/search.ts
  - server/services/search-service.ts
  - server/services/search/
  - server/services/search/__tests__/search-backend-contract.test.ts
  - frontend/components/search/
  - frontend/hooks/useNarratorMessageSearch.ts
  - frontend/hooks/useSearch.ts
  - frontend/lib/search-page-focus.ts
  - frontend/lib/search-utils.tsx
  - frontend/routes/search.tsx
  - server/lib/validators/search.ts
keywords:
  - 搜索
  - 全局搜索
  - /api/search
  - /search
  - /api/narrators/:id/search
  - SearchStore
  - narrators_fts
  - narrator_blocks_fts
  - knowledge_entries_fts
  - trigram
  - pg_trgm
  - FTS5
  - ensureFts
  - SEARCH_QUERY_BUSY
  - SEARCH_QUERY_TIMEOUT
  - NARRAFORK_FTS_FULL_REBUILD
  - SEARCH_INCLUDES
  - Recall
  - scanTruncated
  - unranked
  - sender_kinds
status: draft
verified_at: fa964307c4c85cba9dd5462671fe14998de5a0db
---
# 全文搜索

站内会话、消息和知识库的全文检索。SQLite 用 FTS5 trigram 虚拟表，PostgreSQL 用 pg_trgm 影子表，二者藏在同一个 `SearchStore` 端口后。

注意：`server/lib/search/` 是 Agent 的联网搜索渠道（bocha、tavily 等适配器），与本节点无关，见 agent 与工具相关节点。

## 关键规则
- SQLite 索引表：`narrator_blocks_fts`、`narrator_messages_fts`、`narrators_fts`、`knowledge_entries_fts`、`knowledge_drafts_fts`、`outline_blocks_fts`（`fts.ts:FTS_INDEX_TABLES`）；都是外部内容表 + 触发器同步，tokenizer 为 `trigram`；旧的非 trigram 表在 `ensureFts` 里被检出并重建。
- 块索引文本每块最多 `BLOCK_INDEX_MAX_CHARS`（256K 字符）。块索引的重写完成后，`narrator_messages_fts` 被退役（`isEnvelopeIndexRetired`），搜索只读块索引。
- 启动时 `ensureFts` 不读索引来判断好坏；仅明确设置 `NARRAFORK_FTS_FULL_REBUILD=1` 才会因非正常关闭全量重建。管理员手动完整性检查发现的坏索引经 `repairFtsTables` 定向重建（`ftsIndexFindings`）。
- trigram 至少 3 个字符才能用索引（`search/query.ts:INDEX_MIN_QUERY_CHARS`），含 CJK；更短的查询走 `LIKE` 子串路径。查询文本由调用方 `sanitizeQuery` 清洗，后端不自行清洗。
- 权限闸门必须在查询内部应用（端口文档约定）；知识库命中是例外，返回后由 `knowledgeService.filterReadable` 过滤。
- 端口方法全是异步。SQLite 实现通过读 worker 执行（`search/sqlite-worker-runner.ts`），单次超时 30s（`SEARCH_QUERY_TIMEOUT_MS`）、并发上限 32（`SEARCH_MAX_OUTSTANDING`）。各情形的错误：
  - 并发中的查询已达 32 个：503 `SEARCH_QUERY_BUSY`。
  - 单次执行超过 30s：504 `SEARCH_QUERY_TIMEOUT`。
  - 查询过大或不合法（读预算校验不通过）：413 `SEARCH_QUERY_BUDGET_EXCEEDED`，与上面两个上限无关。
  - 调用方取消：499 `SEARCH_QUERY_CANCELLED`。
  - worker 其他故障：503 `SEARCH_QUERY_UNAVAILABLE`。
- 后端按主数据库选择；没有注册实现会抛错而不是回退 SQLite（`search/backend.ts`）。PG 的影子表与触发器由 `pg-fts.ts:ensurePgFts` 幂等创建，漂移可用 `probePgFtsDrift` / `repairPgFts` 检测修复。
- 系统内部叙述者（`hidden_from_lists`、modeltrace）与已删除的会话（`deleted_at` 非空，后台清理前）不参与搜索（`search/scope.ts`）；Recall 的来源授权也排除墓碑（`recall-authority.ts`）。
- `knowledge_entries_fts_update` 是带版本标记的触发器（`installVersionedTrigger`，版本 2）：只在 `title`、`current_content`、`current_keywords` 真的变化时重建该条索引，改分类、版本指针或写入相同值不碰 FTS；PG 侧 `pg-fts.ts` 用同样的 `WHEN` 条件镜像。
- 同一个端口还服务 Agent 的 Recall 工具（`port.ts:searchRecallMessages`，存储端口不决定工具准入；定时任务在工具边界按实时会话 ACL 校验明确范围）；`narratorId` 非空通过该会话的有效 refs 检索继承历史（包括尚未物化的有界 lazy lineage，own ref 优先去重），空值是显式全局能力、每条消息只返回一次。全局结果优先使用 owner 仍存在的 ref，否则选择稳定的实际可搜索历史会话作为 narratorId/title，ownerNarratorId 另保留为来源；无有效 ref 不返回不可续读的命中，原有 owner 隐藏/trace 门禁不放宽。Recall 的 roles/origins/sender_kinds/sender_ids/时间过滤在 LIMIT 前覆盖 SQLite index/substring/block-only/legacy 与 PG；origin=user 不含 NULL，unknown 才表示 NULL。sender_kinds 的 human 则按 `recall-sender.ts`（与 `agent/sender-projection.ts` 一致）包含 origin 为 NULL 的 user 行，但不含分段压缩标记（有 ref 的 `segment_compact_id` 指向它），标记算 system；各读路径的发送者投影都带同一标记判定。排序可选 relevance/newest/oldest，同值按消息 ID 稳定排序；无相关性信号时 relevance 回退最新优先。`search_cursor` 是按 `(createdAt, id)`（与各排序的 `created_at` 方向及 `id ASC` 并列规则对齐）的 keyset 续页条件，只在 `action:"search"` 的 `sort:"newest"|"oldest"`、单 query、单目标且无 `group_by`/`narrator_ids` 时接受；relevance 是 top-K，不翻页。store 把 cursor 作为 LIMIT 前的键集条件；时间排序的候选/子串窗口按同一 `(created_at, id ASC)` 输出序取（并列不会被窗口边界切断），触顶时返回窗口末位 `nextCursor`：满页由工具以末条续页，未满页（含 0 命中）用该 `nextCursor`，relevance 不返回窗口游标。工具仅在可翻页形态给 store 传 `cursorPaging`；非翻页请求不裁剪合并命中、不产生窗口游标，保持原有有界候选合并行为。批量关键词在工具层合为一个去重列表并共享总 limit，不为每个词重复返回整份配额。`search/recall-store.ts` / `recall-reader.ts` 是有界原文与工具证据的读实现，不属于全局搜索页。
- 默认对话走有明确 `narratorId` 的 `dialogue:true` 搜索。`recallDialogueTextSql` 在候选选取中按角色和块类型排除工具回显、推理与系统注入；SQLite 块索引即使同条消息还有发言，也不让工具块成为匹配。旧信封的通知识别只看有界正文前缀，来源不明的历史行不能作为已确认真人。提问、回答和计划摘要由对话读取关联，不把工具 JSON 作为发言搜索。原始 `action:search` 保留工具命中语义。
- PG 对话的短词子串查询逐词做大小写不敏感的字面定位，围绕首个词的命中位置截取有界摘录；`%` 和 `_` 也是字面字符。原始搜索保留 ILIKE 与前缀预览。旧格式正文探测通过 `bodySql` 与 `bodyBytesSql`，块格式判据仍是输入/输出行。
- SQLite 会话内（scoped）Recall 不再逐块解析 JSON：≥3 字符的词直接在 `narrator_blocks_fts`（envelope 模式为 `narrator_messages_fts`）里 MATCH，按 rowid 倒序（oldest 排序时正序）取候选，再逐个按 `recall_ref_sources` + `idx_narrator_refs_unique` 判定是否在有效 refs 内；命中数达到上限时先用本会话块/消息的 rowid 区间收窄。块索引文本即 `blockIndexText`：工具块含子类型、输入 JSON（键名也被索引）与输出，所以工具参数值和 `payload.raw` 的助手文本都可命中，命中块带 hitKind/toolUseId/toolName。trigram 本身做 Unicode 大小写折叠（含希腊词尾 σ/ς），短于 3 字符的词只在候选集上做折叠后的字面 instr 复核，`_`/`%` 都按字面。全是短词时退回有界窗口：对最新（oldest 排序时最旧）5000 个有效 ref 的消息文本做折叠子串扫描；`cursorPaging` 的时间排序把过滤与 cursor 下推到子串窗口内（join `narrator_messages`，在 5000 LIMIT 之前）并按 `(created_at, id ASC)` 输出序取窗，非翻页仍先截原始 refs 再做逐消息检查。候选上限 2000；时间排序的 `cand`/`legacyCand`/`win` 按同一 `(created_at, id ASC)` 输出序截窗；block-only 下两路候选各自统计触顶，并在任一路触顶时把合并命中截断到较早的截断边界（prefix ≤ 最早被截断来源的窗口末位），`scanTruncated` 由任一路触顶置位、`nextCursor` 取该边界（`{createdAt,id}`）；边界查询同样带 `narratorScopeSql` 可见性闸门，隐藏会话不产生游标。满页由调用方以末条续页、未满页（含 0 命中）用该 `nextCursor`；relevance 仍按 rowid 顺序截候选且不带游标。relevance 用 FTS5 bm25，但任一词在全索引的命中文档数达到 20000 时不算 bm25（它要扫全部 doclist），按最新优先并标 `unranked`。片段从索引文本或块载荷就近截取，只对最终返回的行读取。
- PG 的 Recall 与 SQLite 仍有差异：PG 没有块索引，`search_narrator_messages` 只索引 `content_text`，所以工具参数/输出不可搜、结果不带 hitKind/toolUseId/toolName，也没有 `scanTruncated`/`unranked`（PG 按 pg_trgm 相似度排序，不设候选上限；`search_cursor` 同样生效，在 LIMIT 前的 `filterSuffix` 比较 `(created_at, id)` keyset，因无窗口不产生窗口 `nextCursor`，只由满页末条续页）。PG 的 `input_json` 是可能含转义 U+0000 的 TEXT，读取从不转 jsonb：`list_tool_calls` 的 query 先用整段 JSON 文本 LIKE（≤16KiB）预筛，再由投影 Worker 取出与 SQLite 相同的键（command/pattern/query/file_path/path/url/首个问题 header/description，各截 512 字符）复核，只靠键名命中的行丢弃，游标跟随已扫描的行，因此 PG 的一页可能少于 limit 而 hasMore 仍为真；overview 的 AskUserQuestion 标题与提交命令同样经投影 Worker 解析（输入 ≤16KiB，提交先取 50 条预筛再按 command 过滤到 10 条）。
- `search/recall-conversations.ts` 的会话发现独立于消息全文索引：按标题字面子串（ASCII 忽略大小写，其余精确匹配）、scope（all/project/subagents）和会话创建时间过滤（`from`/`to` 无论哪种排序都只约束创建时间），使用同一会话 ACL 谓词在 `LIMIT n+1` 前过滤。sort:created 用 `(createdAt,narratorId)`，sort:recent_activity（默认）用 `(updatedAt,narratorId)` 稳定翻页；updated_at 由每轮结束的 `updateStats` 刷新，有 `idx_narrators_variant_updated`，页查询只读 narrators 一张表。messageCount 与 lastMessageAt 在取页后按本页 id 一次分组读取（ref 数精确；lastMessageAt 取 seq 最大的 ref 的消息时间），不对候选行做关联子查询。PG 排序列加 `COLLATE "C"` 与 SQLite 字节序一致，因此 PG 不能直接用索引顺序，需要对可见会话排序，但只排序 narrators 行。列表标题最多返回 512 字符，标题筛选仍针对原值。PG 用命名异步事务段将 5 秒 SQL 超时限制在本次查询内，不改连接池的默认值。`search/recall-authority.ts` 在定时跨会话读取的前后检查创建者、来源和承载会话受众；无论是否定时、包括 scope:subagents，列表出结果前也会复核有限的本页与前瞻项，有一项失权就整页重试，不返回旧结果；缺执行用户一律按身份不明拒绝，不会当管理员列出。
- 前端：全局搜索页 `/search`（`frontend/routes/search.tsx`）有 `all` 与分段标签，概览每段 5 条、分段页每页 20 条（`hooks/useSearch.ts`）；`include` 可选 `subagents/system/tools/archived`，排序 `relevance`（默认）或 `time`（`lib/search-utils.tsx`）；⌘K / Ctrl+K 与侧栏入口经 `lib/search-page-focus.ts` 聚焦搜索框。
- 单个会话内搜索走 `GET /api/narrators/:id/search`（`hooks/useNarratorMessageSearch.ts`，300ms 防抖，至少 2 字符才发请求）。

- 通讯候选搜索（`search/communication-candidates.ts`）不是全文搜索：它是通讯组/Send 目标的授权查询，并持有通讯访问代数（进程级 + 按会话的执行身份戳）。重叠访问变化的读取丢弃重读，规则见[子代理](../agent/subagents.md)。

## 从哪读起
- `server/routes/search.ts`：`GET /api/search`（分段 sessions/knowledge，分页或 cursor）与 `/sessions/:narratorId/hits`；`limit` 上限分别 100 / 50（`validators/search.ts`）。
- `server/services/search-service.ts`：产品层搜索逻辑与排序。
- `server/services/search/port.ts`：端口；`sqlite-store.ts` / `postgres-store.ts` 两个实现。
- `server/db/fts.ts`：建表、触发器、重建。
- `frontend/routes/search.tsx`、`frontend/components/search/`：搜索页与结果卡片；`frontend/hooks/useSearch.ts`：分段查询。
- `server/lib/validators/search.ts`：查询参数 schema。

## 改它时
- `SearchFilterBar` 项目筛选输入框只拦截普通按键，Escape 需传到 Mantine 菜单的关闭处理器。
- 加一个可搜索的实体（新 FTS 表）：`fts.ts` 的建表与触发器 + `FTS_INDEX_TABLES`，PG 侧同步 `pg-fts.ts` 的影子表；`search/port.ts` 加方法后，`sqlite-store.ts` 与 `postgres-store.ts` 两边都要实现。
- `search/__tests__/search-backend-contract.test.ts` 会拦：端口方法没有生产调用点、业务层出现 FTS5 查询文本、业务层直接引入 `bun:sqlite`、端口方法不返回 Promise、默认后端不是 SQLite、postgres 后端在客户端未绑定时没有 fail-closed。
- 新增 SQLite 专有 SQL 要登记到 `server/db/sqlite-dialect-inventory.guard.test.ts` 的 `DIALECT_INVENTORY`；FTS 行为分别由 `server/db/fts*.test.ts`、`db/__tests__/pg-fts.test.ts`、`search/sqlite-worker-runner.test.ts` 覆盖。
- 改请求参数：`server/lib/validators/search.ts`（`limit` 上限、`include`、`sections`）与前端 `frontend/lib/search-utils.tsx`、`hooks/useSearch.ts` 的常量/参数要一起看；错误码变化要同步前端展示。
- 不能破：端口方法全是异步且在 worker 里执行、权限闸门在查询内部、搜索路径不做同步全表扫描（CLAUDE.md 主线程规则）。

## 相关
- [PostgreSQL 后端](postgres.md)
