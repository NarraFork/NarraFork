---
id: platform.memory-diagnostics
title: 内存诊断
summary: 按需测量服务进程私有内存的去向：主线程与各 Worker 的 JS 堆、SQLite 页缓存、分配器留存、各缓存与会话；各部分之和恒等于进程总量，解释不了的单列。
anchors:
  - server/services/memory-diagnostics.ts
  - server/services/__tests__/memory-diagnostics.test.ts
  - server/lib/memory/
  - server/lib/worker-runtime/lifecycle.ts
  - server/lib/hot-safe.ts
  - server/lib/agent/__tests__/loop-transcript-memory.test.ts
  - shared/memory-diagnostics.ts
  - server/routes/diagnostics.ts
  - server/lib/validators/diagnostics.ts
  - server/lib/agent/tools/narrafork-admin.ts
  - server/lib/agent/tools/__tests__/narrafork-admin-memory.test.ts
  - frontend/components/settings/MemoryDiagnosticsCard.tsx
keywords:
  - 内存诊断
  - 内存占用
  - Memory report
  - /api/diagnostics/memory
  - MEMORY_REPORT_BUSY
  - memory_report
  - registerMemoryHolder
  - registerMemorySideTable
  - hotSafeValues
  - liveWorkerThreads
  - smaps
  - mimalloc
  - heapStats
status: draft
verified_at: f125c3982564202a4da39f1b16b4e482eed85d51
---
# 内存诊断

管理员在设置 > 维护与诊断点一下，服务端量一次自己进程的私有内存（匿名页，含已换出的）在哪，返回一份可复制的报告。不点就不测，只有一个每 5 分钟一次的总量采样。

## 总账（`lib/memory/process-memory.ts`）
- 进程总量：Linux 解析 `/proc/self/smaps` 的 `Anonymous` + `Swap`，按映射分成普通匿名内存、JIT 代码（带执行权限）、对象结构表、线程栈、文件映射的私有副本。结构表靠内核给的 `JSStructureHeap` 名字识别，没有名字时靠 4 GiB 的保留区大小；它只放对象的形状，普通对象、字符串和缓冲区不在里面。其他系统用 `Bun.unsafe.memoryFootprint()`，只有一个总数，`source` 为 `footprint`。
- 分配器：Bun 1.5 的 `heapStats()` 运行时带 `mimalloc` 计数（类型声明里没有），是**整个进程**的：所有线程的 JS 堆、SQLite 和原生分配都在里面。`allocated` 是在用的，`committed` 减去它是程序已释放、分配器还留着的。每块 WebAssembly 内存（如 tree-sitter 的）会保留 4 GiB 多的地址空间，两个计数都把它整个算进去；`withoutWasmReserve` 按 smaps 里不可访问的大映射扣掉没用上的部分，没有映射列表的系统按 4 GiB 的整数倍估算。
- SQLite 页缓存：4 KiB 的页连同页头落在 4608 字节这一档，所以这一档的块数就是所有连接缓存的页（估算；页大小不是 4 KiB 的库不适用）。
- `accountMemory` 把以上拼成 `parts`，最后一项 `unattributed` 是总量减去其余各项，所以各部分之和恒等于总量；它可以是负数，表示计数互相重叠了多少（例如已分配但从未写过的页，WebAssembly 内存的初始 32 MiB 就大多如此）。

## 线程（`lib/worker-runtime/lifecycle.ts`）
- 启动线程的地方（`compiled-worker.ts` 的两种连接、gen-ui 编译、本地 glob）用 `trackWorkerThread` 登记每个线程：名字（入口路径最后两段，源码文本为 `inline`）、启动时间、发给它的消息数（大致等于任务量）和最近一次的时间，退出时删掉。不能放进 `WorkerHandle` 里：`programmatic/bootstrap.ts` 用 `toString()` 把这个类的源码送到另一个运行时，它不能引用类外的东西。计数包在线程对象自己的 `postMessage` 上，不加 `message` 监听器。
- 报告对每个线程调用 Bun Worker 自带的 `getHeapStatistics()` 和 `cpuUsage()`，不需要入口文件配合。应答要等那个线程回到事件循环，1 秒没应答就记 `heap: null`，它的堆此时落在“其他在用的原生内存”里。

## 谁占着（`lib/memory/holders.ts`、`walk.ts`）
- 用 `hotSafe` 固定的值自动按键名列出。模块私有或闭包里的缓存用 `registerMemoryHolder` 登记名字和读取函数，已登记：最近会话的上次请求（`cached-prefix-fork.ts`）、模型历史行、运行中的转录、流式快照（这四个按会话分）、前缀快照、合并后的前缀状态、上传图片 base64、知识关键词匹配器、技能文件、模型目录、提供商模型列表、编译后的预览、指令文件。以对象为键的 WeakMap 用 `registerMemorySideTable`（请求体 JSON 片段）。
- `MemoryWalker` 从这些根往下估算大小：每 5 ms 让出一次事件循环，总共最多 20 秒、200 万个对象，超出时 `stopped` 说明原因。几处共用的对象和 256 字符以上的字符串只算给先测到的那一个。不运行 getter 和代理，看不到闭包捕获的变量、`#私有字段`、弱引用和原生内存，所以通常偏小；每项的 `functions` 是碰到的函数个数，某项字节数很小却带着函数、`unlistedBytes` 又很大时，先查那些函数捕获了什么；主线程堆减去它们之和是 `unlistedBytes`，配合对象类型计数看。
- 转录只留弱引用（`trackLoopTranscript`），诊断不会让结束的运行多活。

## 接口与界面
- `POST /api/diagnostics/memory`，正文 `{"gc": false, "detail": false}`，仅管理员（`requireDiagnosticsAdmin`，数据库锁住时也能用），`no-store`。同时只测一份，再来的回 409 `MEMORY_REPORT_BUSY`。`gc: true` 先记一份总账，在主线程做一次完整回收，等 1.5 秒让分配器归还，再测；只回收主线程的堆，不碰 Worker。
- `detail: true`：各列表不截断（对象类型、分配器档位、占用者、会话），每个占用者多一份 `largest`（最大的 50 项）。`hotSafe` 固定的对象按字段名拆开，Map 和 Set 按元素拆开；缓存的键可能是路径或令牌，所以名字记 `null`，只有字段名和叙述者 ID 会写出来。
- agent 用 `NarraForkAdmin` 的 `memory_report`（可带 `gc`）：总是 `detail`，完整 JSON 经 `truncate.ts:persistOutput` 写进工具输出临时目录（读它不用审批，7 天后清理），返回 MiB 为单位的摘要和文件路径。它是读动作，审批规则见[管理工具](../agent/tools/admin.md)。
- 开销（Bun 1.5 实测）：`heapStats()` 每百万个堆对象约停主线程 40 ms；完整回收在 100 MB、280 万个对象的堆上约 70 ms；读 smaps 约 2 ms；读 `smaps_rollup` 约 1 ms。
- `startMemorySampling`（`main.ts`）每 5 分钟记一次进程总量、主线程堆大小和线程数，内存里最多留 288 条（一天），随报告返回，用来区分持续增长和平台期。
- 报告只有名称、叙述者 ID 和大小：登记名和 `hotSafe` 键是代码里的常量，缓存条目的键不返回，不含对话内容和路径。

## 改它时
- 新的长期缓存：用 `hotSafe` 就自动出现；否则在它旁边 `registerMemoryHolder`，有字节上限就填 `limitBytes`，按会话存的设 `perSession` 并用叙述者 ID 作 id。
- 新的线程启动点：绕过 `connectCompiledWorker` 直接用 `WorkerHandle` 时，套一层 `trackWorkerThread`，否则报告里没有它。
- 换 Bun 版本：确认 `heapStats().mimalloc` 和 Worker 的 `getHeapStatistics` 还在，`memory-diagnostics.test.ts` 用真实线程和 SQLite 验证。

## 相关
- [Worker 隔离](workers.md)、[主线程阻塞分析](main-thread-profiler.md)、[主线程性能规则](main-thread.md)
