---
id: platform.main-thread-profiler
title: 主线程阻塞分析
summary: 默认关闭的常开采样加全入口计时：主线程卡住时记下当时的调用栈、计时到的入口与会话、主线程 SQLite 语句；设置 > 维护与诊断开关与面板。
anchors:
  - server/services/main-thread-profiler.ts
  - server/services/__tests__/main-thread-profiler.test.ts
  - server/lib/main-thread/entries.ts
  - server/lib/main-thread/entries.test.ts
  - server/lib/main-thread/sampler.ts
  - server/lib/main-thread/profile-slice.ts
  - server/lib/main-thread/profile-slice.test.ts
  - shared/main-thread-diagnostics.ts
  - frontend/components/settings/MainThreadProfilerCard.tsx
  - server/routes/diagnostics.ts
keywords:
  - 主线程阻塞分析
  - 谁卡住了主线程
  - Main thread blocked
  - diagnostics.mainThreadProfiler
  - /api/diagnostics/main-thread
  - runMainThreadEntry
  - describeCurrentMainThreadEntry
  - installMainThreadTimerTiming
  - instrumentConnectionsForObserver
  - setSqlStatementObserver
  - keepNames
status: draft
verified_at: 083fdbc5523c793b760c860681fda39c1653fc52
---
# 主线程阻塞分析

管理员在设置 > 维护与诊断打开后，服务端持续采样主线程调用栈，并给每个把工作交给主线程的入口计时。事件循环监控（[主线程性能规则](main-thread.md)）看到超过阈值的卡顿时，记一条卡顿记录：那段时间采到的调用栈、重叠的入口回调和主线程 SQLite 语句、还在等结果的入口。默认关闭。

## 开关与设置
- 设置键 `diagnostics.mainThreadProfiler.enabled`（默认缺省 = 关）和 `stallThresholdMs`（默认 200，校验范围 50–60000，`lib/validators/settings.ts:diagnosticsSettingsSchema`，PATCH `/api/settings` 仅管理员）。`main.ts` 在 `startEventLoopMonitor()` 之后按设置调用 `mainThreadProfiler.configure`，并订阅设置变更，改了立即生效。
- 打开：清空旧记录，装定时器包装（只装一次，见下），开入口计时，挂 SQL 语句观察者和卡顿监听，启动采样器。采样器起不来（调试器或命令行采样占着 inspector、手动 CPU profile 正在录）时状态是 `unavailable` 并带原因，入口计时照常，30 秒后重试。
- 关闭：摘掉卡顿监听和 SQL 观察者，关入口计时，停采样器，状态 `off`。已装的定时器包装留着，关闭时原样转交回调。
- SQLite 语句计时只能在连接打开时装：`db/index.ts` 在 SQLite 后端打开主库前，设置已开启才调 `instrumentConnectionsForObserver()`。运行中才打开时，报告 `sqlTiming: false`，面板提示重启后生效。

## 采样器（`lib/main-thread/sampler.ts`）
- 用 `node:inspector` 的 Profiler，间隔 10ms（`MAIN_THREAD_SAMPLING_INTERVAL_MS`）。每 10 秒，或卡顿后提前（每秒最多一次），停止再立即重启，把关闭的一段交给服务，同时给出切段时刻（profile 自己的 `endTime` 是最后一个样本的时间，不能当窗口结束）。
- Bun 只在 JS 或它调用的原生代码（`bun:sqlite`、`JSON.parse` 等）运行时出样本，空闲不出，所以样本数 × 间隔就是忙碌时间；样本时间跟着系统时钟走（同 `Date.now()`）。不能用 `performance.timeOrigin + performance.now()` 去对：它保留进程启动时的偏差，系统校时后卡顿里就一个样本都对不上。切窗时取当下的 `Date.now() - performance.now()` 换算。原生调用显示为调用方下面的一帧（如 `get`、`parse`）。
- 运行时手动 `POST /api/diagnostics/cpu-profile` 改由采样器切出一段返回（`cpuProfiler.setContinuousCapture`）：Bun 每线程只有一个采样器，否则第二次录制会报“已在运行”。`cpu-profiler.ts` 的 `inspectorInUse()` 与 `postToInspector` 两处共用。

## 入口计时（`lib/main-thread/entries.ts`）
- `runMainThreadEntry(kind, label, fn, { narratorId })`：关闭时就是 `fn()`（label 函数不调用）。开启时量 `fn` 的同步部分（到返回或第一个 `await`），减去嵌套入口，入口经 AsyncLocalStorage 成为当前入口：它启动的定时器、事件回调继承 narratorId，并以父入口的标签为 `parent`。返回 Promise 的入口在途，落定后按最终标签计数。
- 接入点：`http-dispatcher.ts`（每个请求，标签先是方法加 id 折叠后的路径，`app.ts` 的 `/api/*` 中间件在路由后改为路由模板，并从 `/api/narrators/:id` 取 narratorId）；`ws-handler.ts` 的 `wsHandlers`（open/message/drain/close，消息解析后标签改为 `ws <channel> <type>`，带 `narratorId` 字段时记上）；`event-bus.ts` 每次监听器调用（`<事件类型> → <函数名>`）；`agent-runtime/run.ts` 的会话运行（`agent run`）；`tool-executor.ts` 的工具调用（`tool <名>`）；全局 `setTimeout`/`setInterval`/`setImmediate`（`installMainThreadTimerTiming`，标签 `timer <函数名>`，匿名时 `timer in <父入口>`，匿名定时器再起的匿名定时器沿用同一标签；先于安装拿到的定时器函数与 `node:timers` 不覆盖）。
- 看不到的：`await` 之后续跑的代码不在任何计时回调里（Bun 没有续体钩子）。其中的主线程 SQLite 语句仍记到当前入口（`noteMainThreadSqlStatement`，经 `sql-trace.ts` 的观察者）；其余只在采样栈里。卡顿记录的 `measuredMs` 是计时回调覆盖的部分。
- 上限：保留 ≥2ms 的回调 2000 个、≥0.5ms 的语句 4000 条（供卡顿匹配），入口标签与会话各最多 2000 个，标签截到 160 字符。父入口只存标签，定时器链不会把祖先全留在内存里。

## 卡顿记录（`services/main-thread-profiler.ts`）
- `event-loop-monitor.ts` 的 `setEventLoopStallListener` 在发现 ≥50ms 停顿的那次 tick 里同步回调；服务只收 ≥ 阈值的，放进待处理，等覆盖它的窗口切下来再记（采样器不在跑时立即记，`sampled` 为 null）。
- 区间往前多取 50ms（监控最多晚一个 tick 才发现）。记录内容：时长；采样栈前 5（内层在前，去掉 AsyncLocalStorage 与 `runMainThreadEntry` 两层；样本正好落在这两层里、没有别的帧时保留它们，照样计数，所以 `sampled.samples` 与下载的 profile 样本数一致）与自身耗时前 10 的函数；重叠的计时回调前 10（自身时间按重叠比例折算）；语句按归一化 SQL 加入口分组求和，前 5，带次数；在途入口前 10；裁剪到该区间的 `.cpuprofile`（保留根节点，最近 20 条可下载）。最多保留 100 条，最新在前。
- 每条记一行 `Main thread blocked`（10 秒节流，带 `suppressedSinceLastLog`）：最热调用栈、入口标签与类型、narratorId、计时覆盖、最耗时的语句及次数。
- 构成：所有窗口按函数累计自身与包含时间（各最多 5000 个键），加上入口与会话的同步耗时、最长一次、SQLite 耗时。

## 接口与界面
- `GET /api/diagnostics/main-thread`：快照（类型 `shared/main-thread-diagnostics.ts`）；`GET /api/diagnostics/main-thread/stalls/:id/profile`：某次卡顿的 `.cpuprofile`，过期或不存在 404；`DELETE /api/diagnostics/main-thread`：清空记录。都要管理员，两个 `GET` 在数据库锁住时也能打开（`requireDiagnosticsAdmin`），`Cache-Control: private, no-store`。
- 设置 > 维护与诊断的 `MainThreadProfilerCard`：开关和阈值（直接 PATCH 设置），状态，最近 10 次卡顿（入口、最热帧、SQL）与下载按钮，函数自身耗时、入口和会话表，复制诊断 JSON、刷新、清空；开启时每 15 秒刷新。
- 发布版构建保留函数名（`--keep-names`，见[构建与打包](../engineering/build.md)），采样栈里才是源码函数名；服务端 JS 包约大 0.9 MB（24.4 → 25.3 MB）。

## 开销（Bun 1.5 实测）
- 10ms 采样在忙循环上约多 0.6% CPU（1ms 约 5%），切段停止几秒的窗口 1–5ms。
- 开启时每个入口约 0.35µs，关闭时只是一次布尔判断。

## 改它时
- 新的入口（新的 Worker 消息分发、子进程回调等）包 `runMainThreadEntry`，标签保持低基数（路由模板、消息类型、函数名，不放 id）。
- 改采样器、窗口或卡顿匹配：`main-thread-profiler.test.ts`（真实 inspector：阻塞函数出现在采样栈、入口与 narratorId、裁剪 profile、手动 capture 走采样器；无采样器时仍有入口与语句）。改计时：`entries.test.ts`；改裁剪与汇总：`profile-slice.test.ts`；路由：`server/routes/__tests__/diagnostics.test.ts`。
