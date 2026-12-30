---
id: narrator.runtime.model-history
title: 模型历史
summary: model-history-*：发给模型的历史怎么查询、增量与修订。
anchors:
  - server/services/agent-runtime/model-history-source.ts
  - server/services/agent-runtime/model-history-query.ts
  - server/services/agent-runtime/model-history-delta.ts
  - server/services/agent-runtime/model-history-revision.ts
  - server/services/agent-runtime/model-history-revision-sql.ts
  - server/services/narrator-runtime-counters.ts
  - server/services/agent-runtime/model-history-worker.ts
  - server/services/agent-runtime/model-history-json.ts
  - server/services/agent-runtime/model-history-fixture.ts
  - server/services/agent-runtime/history.ts
  - server/lib/model-history-preparation.ts
  - server/services/narrator-epochs.ts
keywords:
  - model_history_revision
  - model_history_revision_contracts
  - loadModelHistorySource
  - buildRuntimeHistory
  - MODEL_HISTORY_WORKER_DISABLED
  - MODEL_HISTORY_WORKER_PAUSED
  - MODEL_HISTORY_WORKER_CLOSED
  - 历史准备
  - 只读 worker
  - 增量历史
status: draft
verified_at: 543f951a03f235d6829c4366b923e11e7a87346f
---
# 模型历史

发给模型的历史是"最近一次 compact 之后"的消息加工具调用。读取在独立的只读 worker 里做，主线程只拿结果；`history.ts:buildRuntimeHistory` 再把读出的行投影成提供方输入。`history.ts` 与测试夹具 `model-history-fixture.ts` 锚在这里。

## 关键规则
- 范围：取最近 `is_compact = 1` 的 ref 的 seq 作边界，其后 `segment_compact_id IS NULL` 且角色不是 `disp` 的 ref，按 seq 分批（每批 200 个 ref）读正文与工具行（`model-history-query.ts`）。
- 预算：整次预准备估算上限 128MB，每批 4MB；每个 JSON 值解析前先按容器与槽位预占，超出抛 `ModelJsonBudgetError`；大 JSON 需要 worker，生产路径不在主线程内联解析（`model-history-json.ts`）。
- 缓存键为"数据库标识 + 叙述者"；命中必须同时满足修订号（`COALESCE(narrator_runtime.model_history_revision, 0)`，`narrator-runtime-counters.ts:modelHistoryRevisionSql`）与触发器目录标识一致，且合同可信。以下情况不缓存：合同不可信、内存数据库、带 `limit` 的读取；全局缓存 64MB，超出按最旧淘汰（`model-history-source.ts:ModelHistorySourceCache`）。
- 可信合同（只认当前的 `model-history-v11`）：SQLite 需合同表版本匹配且触发器数量齐全，PG 还要触发器处于启用状态；旧库缺列则返回 `unversioned`，永不缓存（`model-history-revision.ts`）。
- 增量：有旧缓存且目录标识相同时只传变化的正文与工具行，其余复用；ref 被删、重排、compact 或段变化抛 `Model history delta structure changed`，由调用方整体重读一次，不做部分增量（`model-history-delta.ts`、`loadModelHistorySource`）。
- worker 失败路径，均不回退主线程：
  - `NARRAFORK_DB_WORKER=off` 或并发配置为 0 → `MODEL_HISTORY_WORKER_DISABLED`（503）。
  - 数据库维护暂停 → `MODEL_HISTORY_WORKER_PAUSED`；进程关闭 → `MODEL_HISTORY_WORKER_CLOSED`。
  - 队列满（个数上限 256，另有 64 MiB 排队字节预算）→ 503；排队超时 → `ModelHistoryTimeoutError`；取消 → 抛取消错误。
  - 旧版热重载遗留 worker 所有权无法证实 → `MODEL_HISTORY_WORKER_RESTART_REQUIRED`。
  - worker 就绪帧报出它信任的合同（`model-history-worker.ts` 的 `ready.contract`），与本进程最新一次求值的合同不同 → `MODEL_HISTORY_WORKER_CODE_CHANGED`（503，提示重启）。源码运行没有构建号，新线程从磁盘加载当时的代码：进程运行中 `git pull` 后，新线程的合同会比本进程迁移到、信任的合同新，签名永远对不上。
  - worker 报错只转发固定预算错误文案与标量诊断，PG 驱动错误不带连接信息。
- 池：并发 2、复用 worker（空闲 60 秒，`MODEL_HISTORY_WORKER_IDLE_MS`），只有干净完成的读取把线程还回池，失败/取消/超时退役；Worker 线程缓存只读连接——SQLite 按路径 + dev/inode 校验（库文件被替换就重开），PG 按 URL，任何错误都先丢弃连接；SQLite 整读最多重试 3 次，PG 不重试（`loadModelHistorySource`）。Bun `--hot` 重新求值本模块时保留同一个池，但调用 `retireAll()`：已有线程读完就退役，之后的读取都用新加载的线程。进程若启动于没有 `retireAll` 的旧代码，保留下来的池只停空闲线程（`retireLoadedWorkers`），它的就绪检查要重启后才带合同比对；求值本身绝不抛错。
- 一致性：worker 在事务快照内先读签名，再读行；读前读后合同可信性不一致则抛错、不发请求。
- SQLite 分支在快照内只发页、不等父线程 ACK（`model-history-worker.ts:postPage`），否则父线程忙时读事务会一直钉住 WAL，检查点追不上；字节预算仍限制总量。PG 分支照旧按 ACK 背压。
- SQLite 取消：同步查询与发页之间只过微任务，`close` 消息可能排在整次读取之后。`streamHistory` 在取消或失败时原子置位本次请求的共享标记，worker 在全量、增量及 JSON 扫描已有的 `ModelHistoryBudget.check` 检查点中断，不打断正在运行的单条 SQLite 语句。仍须回滚快照、`close(true)` 并经 `closeConnectionBeforeExit` 确认后退役，避免带着连接退出触发 TRUNCATE 检查点抢写锁。
- 异步问答从可信历史行生成回执候选，按带作者或原始正文的实际 provider 投影确认 ID；单有持久消息、入箱或物化都不等于模型采用。
- 修订触发器：由 `model-history-revision-sql.ts` 渲染，改消息、工具调用、ref 或块都会递增持有者的修订号（v1–v5 在 `narrators.model_history_revision`，v6 起在 `narrator_runtime`）；仅 `state_revision` 变化的写入不递增（v3）；已删除（`deleted_at` 非空）的持有者永不递增（v4），所以清理墓碑历史不写墓碑自己的行。v5 把上下文摘要搬到侧表 `narrator_context_blobs`：读者看到的摘要是 `COALESCE(侧行, 旧列)`，`narrators` 的触发器只在侧行摘要为 NULL 时为旧列摘要的变化递增，侧表上另有插入/更新/删除触发器（PG 一个函数），只在可见值变化时递增摘要所有者与引用它的持有者，所以把摘要从旧列搬到侧行不递增。v6 不再改宽表 `narrators`：每次递增都是 `INSERT INTO narrator_runtime … SELECT id, model_history_revision + 1 FROM narrators WHERE … ON CONFLICT DO UPDATE SET model_history_revision = narrator_runtime.model_history_revision + 1`，窄行第一次递增时按旧列值建行，所以值单调、无需回填；PG 的 narrators BEFORE UPDATE 函数不再改 `NEW.model_history_revision`。PG 的每次递增先对相关 narrators 行加 `FOR NO KEY UPDATE` 锁（不写新行版本），所以窄行只在持有 narrators 行锁时被锁，不会和改 narrators 的事务互相死锁；会话身份认领在 PG 上用一个短事务，先锁 narrators 行、再用新语句比对修订号，因为 READ COMMITTED 下等锁后的 UPDATE 只重读被更新的那一行，子查询仍是旧快照。流式写一个块从重写 2–3 次 narrators 行降到 1 次，追加消息从 4 次降到 2 次，工具结果从 3 次降到 1 次。`storage-history-mutations.ts` 的手动失效也走同一个 upsert（`BUMP_MODEL_HISTORY_REVISION_SQL`）。会话身份 CAS（`narrator-conversation-identity.ts`）按 `CAST(… AS TEXT)` 比较修订号，因为 COALESCE 表达式在 SQLite 里没有整数亲和性。v7 删掉宽表旧列：窄行缺失时按 1 建行（`SELECT id, 1 FROM narrators …`），缺行读 0，所以删列前迁移只把非 0 旧值补进缺的窄行。v8 跟上工具结果搬到旁表 `narrator_tool_outputs`：账本的 `output_json` 只在没有旁表行时计数，旁表上另有插入/更新/删除触发器（PG 一个函数），只在可见结果 `COALESCE(旁表行, 旧列)` 变化时递增调用的 `model_revision`、持有者修订号、按最新尝试重算块的 phase、把块格式消息排进同步队列；块格式同步触发器在有旁表行时忽略只改旧列的写入，所以先写旁表行再置空旧列的搬迁既不递增也不排同步。v8 没有自己的结构变化，由只装触发器的迁移安装（SQLite 0284，PG 0101，`--triggers-only`）。v9 跟着删掉账本的 `output_json`：工具调用触发器不再看结果列，状态变化时 phase 按旁表结果重算，旁表触发器只比较旁表行本身的新旧值（插入/删除时值非 NULL 才算变化）；由删列迁移安装（SQLite 0285，PG 0102），迁移开头先卸下旧触发器（SQLite 卸 v1–v8 全部，防哈希空洞重放的 v6/v7 仍引用这一列；PG 卸 v8）。v10 结构不变，只收窄摘要的递增范围：持有者的历史只读消息作者的标题（`model-history-query.ts`、`model-history-delta.ts` 里的 `n.title`），从不读作者的摘要，所以摘要变化只按主键递增所有者自己的窄行，标题变化仍递增所有持有者。v5–v9 写一次摘要会把该会话的全部消息和引用连一遍来找持有者，长会话压缩时在主线程上同步读这么多行，冷缓存下可以卡几十秒。v10 由只装触发器的迁移安装（SQLite 0292，PG 0109）。v11 连标题也不再触发递增：历史行不再带作者标题（只有助手行会用到，而助手行从不加发送者标记，所以标题从来没进过模型输入），`narrators` 的触发器只看 `context_summary`，改标题是一次单行写入。此前改一次标题要在主线程上把该会话的全部消息连一遍。v11 由只装触发器的迁移安装（SQLite 0298，PG 0115）。用户改名（`_sender` 触发器）仍会连该用户发过的全部消息，因为用户名会作为发送者标记进入历史。v1–v10 文本已冻结，不可改；生成器在引入 `narrators.deleted_at` 的迁移上追加 v4，在引入 `narrator_context_blobs.context_summary` 的迁移上追加 v5，在引入 `narrator_runtime.model_history_revision` 的迁移上追加 v6（SQLite 0279，PG 0096），在删掉 `narrators.model_history_revision` 的迁移上追加 v7（SQLite 0282，PG 0099），之前的重建用当时的合同重装包裹，同一迁移既引入新合同又重建触发器表会被拒。

## 从哪读起
- `model-history-source.ts:loadModelHistorySource`；`model-history-worker.ts`（worker 侧）；`history.ts:buildRuntimeHistory`。
- 调用入口：`narratorService.getModelHistorySinceLastCompact` 与 `prepare-prefix-request.ts`（见[调度与执行](orchestrator.md)）。
- 测试：`model-history-lifecycle.test.ts`、`model-history-v2-triggers.test.ts`、`model-history-source.test.ts`、`model-history-shipped.test.ts`。

## 改它时
- 改触发器：v1/v2 渲染文本在源码注释里标为已冻结（迁移侧守卫未核实），应新增合同版本而非改旧文本；同时更新 `MODEL_HISTORY_REVISION_CONTRACT`、触发器名单与 `model-history-v2-triggers.test.ts`、`model-history-shipped.test.ts`（后者校验已迁移库的合同）。
- 给消息、工具行加会影响模型输入的列：要把它放进触发器的"变更列"，否则缓存不会失效。
- worker 文件不得导入 `db/index`；这几个文件登记在 `server/db/sqlite-dialect-inventory.guard.test.ts`。

## 相关
- [调度与执行](orchestrator.md)
- [消息存储](../messages/index.md)
- [Agent 循环](../../agent/loop.md)
