---
id: narrator.fork
title: 分叉与前缀快照
summary: full / compressed / fresh 三种继承；前缀快照。
anchors:
  - shared/fork-worktree-source.ts
  - server/lib/agent/tools/fork-narrator.ts
  - server/lib/agent/fork-narrator-depth.ts
  - server/services/narrator-service.ts
  - server/services/narrator-prefix-snapshots.ts
  - server/services/narrator-prefix-snapshot-gc.ts
  - server/services/narrator-prefix-state.ts
  - server/services/narrator-prefix-tool-snapshots.ts
  - shared/prefix-context.ts
  - server/routes/narrators.ts
  - server/lib/narrator-utils.ts
  - server/services/narrator-prefix-state.test.ts
  - server/services/narrator-prefix-snapshot-values.ts
  - server/services/narrator-prefix-snapshots-worker.ts
  - server/db/prefix-snapshot-store.ts
  - server/services/narrator-refs-backfill.ts
  - server/services/context-update-detail.ts
keywords:
  - ForkNarrator
  - inheritMode
  - forkMessageId
  - MAX_INHERITED_FULL_FORK_REFS
  - FORK_NARRATOR_MAX_DEPTH
  - refsInheritedFrom
  - refsBackfillCursor
  - HISTORY_REFS_INCOMPLETE
  - HISTORY_REFS_BUDGET_EXCEEDED
  - ensureRefsCoverSeq
  - materializeChildrenOf
  - PrefixSnapshot
  - 前缀快照
  - 分叉
  - narrafork.prefix-tools.v1
status: draft
verified_at: a58f7f0c894d9f5a651529336afeee76f365b82e
---
# 分叉与前缀快照

分叉出新的独立叙述者，按 `inheritMode` 决定带多少历史；“前缀快照”是把系统提示词各部分、工具定义和上下文更新按内容哈希存储，使分叉与重放共享大体积前缀。

## 关键规则
- 三种继承（`narrator-service.ts:forkNarrator`，默认 `fresh`）：
  - `fresh`：不带历史、不带摘要。
  - `full`：复制父会话的消息引用而不复制消息本体；只取最近压缩点之后、未被分段压缩隐藏、排除未完成压缩的引用，最多 `MAX_INHERITED_FULL_FORK_REFS = 500` 条（超出只保留最近的并记 warn）；继承父的 `contextSummary`；不继承 `apiConversationId`，子会话建立自己的上游会话；普通分叉还会去掉父会话借来的 `prompt-cache-key:` trait（`forkTraits` → `withPromptCacheKeyTrait(traits, null)`）。
  - `compressed`：用 `narratorContext.generateContextSummary` 生成摘要，追加到子会话 system prompt（"Previous Context Summary"），并插入一条已完成的 compact 标记消息（`[Compressed context from parent conversation]`）。
- 不能从子代理叙述者分叉（抛 `ValidationError`）。分叉出的叙述者的 trait 去掉 named / scheduled / background / bot / team 后重新加上 standalone，保留执行约束与显式受众（`narrator-service.ts:forkTraits`）；bot 的分叉是普通叙述者，见 [Bot](bot.md)。
- 顺便提问（`POST /api/narrators/:id/ask-in-passing`，`routes/narrators.ts`）是 `full` 分叉，前缀本来就与源会话一致，但上游的提示缓存按 `prompt_cache_key` 路由，而它默认是自己的会话号，于是不命中。路由给新会话写内部 trait `prompt-cache-key:<key>`（`narrator-utils.ts:askInPassingPromptCacheKey`：源会话借来的键优先，否则用源会话的 `apiConversationId`；源会话还没发过请求则不写），orchestrator 与 narrator-session 把它读成 `AgentConfig.promptCacheKey`。它只换缓存键：`session-id`、`thread-id`、`client_metadata` 和窗口 id 仍是顺便提问自己的会话，不占用源会话的上游粘性会话。该 trait 在 `NARRATOR_INTERNAL_TRAIT_PREFIXES` 里，不发给前端。顺便提问里再顺便提问沿用宿主的键。账号也跟主会话走：首次请求沿用主会话在凭证池里绑定的账号（`stickySessionSeed`，见[凭证池与存储](../agent/credentials.md)）。
- 分叉点：`forkMessageId` 或最新消息；`full` 会把仍在流式写入的前缀扩展进去（`extendMutableForkPrefixTx`）。
- 工具 `ForkNarrator`（`mode: fresh | fork`，`inheritMode: full | compressed`，默认 full）经 `forkStandaloneFromTool` 创建：子会话继承到“发起该调用的那一步之前”，因为那一步可能仍在流式追加（`callingToolCallId` → `getMessageIdBeforeToolCallStep`）。`worktreeSource` / `commitSha` 已废弃，传入即报错，文件系统资源改用 CreateWorktree。初始消息以 `origin: "assistant"` 异步发送，不等待。
- 深度上限：祖先数 +1 超过 `FORK_NARRATOR_MAX_DEPTH = 8` 时拒绝（沿 `parent_narrator_id` 走，步数有界，每步经读 Worker `worker-required` 读取，读失败即报错，`fork-narrator-depth.ts`），防止模型无人值守地逐层分叉。
- 前缀 = 基线（contract、各命名 part、tools 的哈希）+ 后续 `context_update` 的按 key 替换（值为 null 表示移除）（`shared/prefix-context.ts`:`PrefixSnapshot`、`contextChanges`、`applyContextChanges`）。`narrator-prefix-state.ts` 把历史里的基线与更新合并为当前 `PrefixState`，带进程内缓存；压缩来源边界变化或 `body_revision` 变化会使缓存失效，普通助手正文编辑不会（`narrator-prefix-state.test.ts`）。
- 上下文更新行只存键名和 `snapshotRef`，给模型的全文在快照里（`{changes, modelText}`）。读者的检查器经 `GET /api/narrators/:id/context-updates/:messageId`（`server/services/context-update-detail.ts:readContextUpdateDetail`）取：先按 `narrator_message_refs` 确认该行在这个会话的历史里，行超过 `CONTEXT_UPDATE_ROW_MAX_BYTES` 不读，快照由前缀存储的 worker 读，快照已被回收报 404，返回文本截到 `CONTEXT_UPDATE_DETAIL_MAX_CHARS`（`prefix-epochs.test.ts`）。PostgreSQL 后端经 `postgresRuntime` 读这一行：正文是旧形态的 `content_json` 文本列，按它和 `content_text` 的 `octet_length` 判大小，快照存储在两种后端都是独立的 SQLite 文件（`context-update-detail.pg.test.ts`，需 `PG_INTEGRATION=1`）。
- 快照读写（put/get 文本、JSON、工具定义，64 位十六进制哈希）都在 Worker 池里完成，带队列字节上限 64MiB 与结果校验（`narrator-prefix-snapshots.ts`）；GC 分阶段扫描 assets/messages/blocks/manifests 引用并清理未被引用且超过 24 小时宽限期的快照（`narrator-prefix-snapshot-gc.ts:PrefixSnapshotCollector`，`PREFIX_SNAPSHOT_GRACE_MS`）。
- SQLite 下快照行存在主库旁的独立文件 `narrafork-prefix-snapshots.db`（`db/prefix-snapshot-store.ts:prefixSnapshotStorePath`），只有快照 worker 写它；worker 把主库以 `app` 名 ATTACH，只读它做 GC 的引用扫描。这样快照写入（常是 MiB 级）不再占主库的写锁、不再撑大主库 WAL。worker 连接上只能跑自动提交语句：`BEGIN IMMEDIATE` 会把主库也一起锁上。该连接用 `synchronous = FULL`：两个文件的检查点没有先后，主库的引用（新消息、迁移时删旧行）只在 worker 回报之后提交，所以快照行必须先落盘。
- 旧库主库里的 `narrator_text_snapshots` 行：读到未命中时按需拷进独立文件；维护循环先跑 `drainLegacyPrefixSnapshots`，worker 每次拷 32 行，主线程再从主库删掉这些行。旧表还有行时，GC 一轮不删任何东西（清单可能还在旧表里，子快照会被误判为孤儿）。PostgreSQL 后端不变，快照仍在同一个库。

- 懒继承：`full`/`compressed` 分叉复制窗口之前，若父会话在该窗口之下仍有引用（被压缩点跳过或被 500 条上限截掉），子会话记 `refsInheritedFrom`（父 ID）与 `refsBackfillCursor`（已复制窗口的起始 seq），旧历史不立刻复制（`narrator-service.ts` forkNarrator 事务内）。需要时 `narrator-refs-backfill.ts:ensureRefsCoverSeq` 按窗口（400 引用）把祖先历史物化到子会话：祖先链深度上限 32，环报 `HISTORY_REFS_LINEAGE_CYCLE`，超预算报 `HISTORY_REFS_BUDGET_EXCEEDED`，其余失败均为 409 `HISTORY_REFS_*`（`INCOMPLETE`、`NO_PROGRESS`、`TIMEOUT`）；默认总时限 10 秒（最大 30 秒）、20000 行、1000 页，且不可在事务内等待。只支持 SQLite（`requireSqliteLazyRefsBackfill`）。
- 删除一个会话只写墓碑；后台清理（`narrator-purge.ts`）在删它的 ref 之前先 `materializeChildrenOf`，让仍借用其引用的活子会话物化能保留的部分并断开链接（子会话超过 1000 个则报错，清理稍后重试），已删除的借用者直接断开；否则自引用外键会使最后的删除失败。主会话分叉在墓碑事务里就脱离父会话，它仍读的消息在清理时移交给它。
- 工具定义快照：每次写入组装一个清单（格式 `narrafork.prefix-tools.v1`，元素为 64 位十六进制哈希），内容寻址去重；清单读取经 `createPrefixToolSnapshots`（`narrator-prefix-tool-snapshots.ts`），清单与对象冻结校验在 `narrator-prefix-snapshot-values.ts`；worker 线程（`narrator-prefix-snapshots-worker.ts`）支持 SQLite 与 PostgreSQL 两种后端，不得导入 `db/index`。

## 从哪读起
- `server/services/narrator-service.ts:forkNarrator`、`forkStandaloneFromTool`。
- `server/lib/agent/tools/fork-narrator.ts`：工具入口。
- `server/services/narrator-prefix-state.ts`：前缀状态合并。
- 测试：`fork-lazy-refs.test.ts`、`fork-pending-compact.test.ts`、`narrator-prefix-snapshots*.test.ts`；顺便提问借缓存键见 `ask-in-passing-prompt-cache-route.test.ts`（路由）与 `agent/__tests__/ask-in-passing-prompt-cache.test.ts`（请求体）。

## 改它时
- 新增继承模式：`inheritMode` 的校验器与 `narrator-service.ts:forkNarrator`、`ForkNarrator` 工具参数（`fork-narrator.ts`）、前端分叉入口要同步；子代理不可分叉、深度 ≤ 8 的限制不能绕过。
- 新增 trait 类的会话属性：确认 `forkTraits` 是否应继承；bot 分叉后不带 bot trait 是既定行为。
- 改历史 refs 的写入/删除：要考虑懒继承的 `refsInheritedFrom` 子会话（删除前走 `materializeChildrenOf`）；`fork-lazy-refs.test.ts`、`fork-live-history*.test.ts`、`fork-pending-compact.test.ts` 覆盖。
- 改前缀快照存储格式：哈希始终寻址完整不可变 JSON；`narrator-prefix-snapshots*.test.ts`、`prefix-epochs.test.ts` 与 `data-portability-prefix.test.ts`（数据导入导出会带快照）会失败。

## 相关
- [消息存储](messages/index.md)
- [上下文与压缩](context.md)
- [提示词与注入](prompts.md)
