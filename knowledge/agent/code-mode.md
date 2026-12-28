---
id: agent.code-mode
title: 程序化工具调用（Script）
summary: 模型写 JavaScript 批量调工具：开关、哪些工具能调、每个调用怎么审批和记录、脚本进程怎么跑。
anchors:
  - server/lib/agent/tools/script.ts
  - server/lib/agent/code-mode/callable-tools.ts
  - server/lib/agent/code-mode/nested-calls.ts
  - server/lib/agent/code-mode/call-queue.ts
  - server/lib/agent/code-mode/stored-values.ts
  - server/lib/agent/code-mode/time-limit.ts
  - server/services/nested-tool-calls.ts
  - shared/nested-tool-call.ts
  - shared/pretext-layout/script-calls.ts
  - server/lib/db-worker/display-script-calls.ts
  - frontend/components/narrator/message/script-call-blocks.ts
  - frontend/components/narrator/vlist/script-calls.test.ts
  - frontend/components/narrator/tool-call/ScriptCallsSection.tsx
  - server/services/__tests__/nested-tool-calls.test.ts
  - server/services/__tests__/nested-tool-calls-final-permission.test.ts
  - server/services/__tests__/script-session.integration.ts
  - server/lib/agent/tools/__tests__/script.integration.ts
  - server/lib/agent/code-mode/host.ts
  - shared/executor-protocol/codemode.ts
  - executor/internal/codemode/codemode.go
  - executor/internal/codemode/prelude.js
  - executor/internal/codemode/codemode_test.go
  - server/lib/agent/code-mode/__tests__/host.test.ts
  - server/lib/agent/code-mode/__tests__/host.integration.ts
keywords:
  - Script
  - codeMode
  - codeModeOverride
  - DIRECT_ONLY_TOOLS
  - scriptValue
  - fromScript
  - callTool
  - listNestedCalls
  - nested_call_
  - script_call
  - scriptToolCallId
  - groupScriptCalls
  - isInternal
  - 代码模式
  - code mode
  - code-mode
  - 程序化工具调用
  - runScript
  - QuickJS
  - ScriptLimits
  - DEFAULT_SCRIPT_LIMITS
  - ScriptProcessUnavailableError
  - Promise.all
  - store
  - load
status: draft
verified_at: a91cc4d88e56a0d810d7bdfcd97945f3e323c682
---
# 程序化工具调用（Script）

`Script` 工具让模型写一段 JavaScript，在里面用 `tools.<名字>(输入)` 调它自己的工具，只有打印的内容回到上下文。分三层：`tools/script.ts` 是工具本身，`code-mode/nested-calls.ts` 执行脚本里的每个调用，`code-mode/host.ts:runScript` 为每段脚本起一个 `narrafork-executor code-mode` 进程，用标准输入输出一行一个 JSON 帧通信。

## 开关
- 默认值是 `settings.agent.codeMode`（出厂关闭），会话用 `narrators.codeModeOverride`（inherit/on/off）覆盖，合并在 `settings/provider.ts:resolveCodeMode`；经 `PATCH /:id/reflection-overrides` 修改，分叉、子代理和提取沿用来源会话的值。界面在设置的「智能体行为」页和会话详情。
- 编排器的 `requestToolAllowed` 按它决定声明不声明 `Script`，每轮读一次。会话里打开时另写一条声明重建通知（`requestToolDeclarationRebaseline`）；只改全局默认时，不能中途加工具的会话要到下次压缩后才有它。关掉后已经声明的 `Script` 由执行器拒绝。

## 脚本里的调用
- 能调的就是模型此刻能直接调的工具（`callable-tools.ts:isCallableFromScript`，每次调用都重查），除了 `DIRECT_ONLY_TOOLS`：向人提问、展示卡片、切换计划模式/目录/设备、管道和加载工具，因为它们会改掉脚本正在用的会话，或者要人在对话里看到。新增这类工具要加进这个名单，它同时写进 `Script` 的说明。
- 每个调用走完整的执行器：自己的账本行、执行段、权限判定、危险反思、冻结目标、钩子、最终复核，和直接调用一样。`Script` 自己总是放行，因为它什么都不做。
- 账本行标 `is_internal`、`toolUseId` 以 `nested_call_` 开头、挂在脚本那条消息下，父子关系只在执行段（`parentSegmentId`）。它不是块，也不进对话：按消息读工具行的地方要排除它，关系查询用 `messageToolCallsQueryOptions`，原始 SQL 加 `NOT is_internal`。漏了会把脚本里的调用当成模型的调用发出去。唯一带上它们的是会话页面的读取（见「界面」）。
- 最终复核（`captureFinalNestedCallAuthority`）只认正在运行、已经放行的那次 `Script` 执行。
- 并行规则和一次回复里的多个调用相同（`call-queue.ts`）：能并行的一起跑，最多 8 个，其他的按先后单独跑。
- 脚本拿到的是 `ToolResult.scriptValue`，没有就是没裁剪的 `output`。工具看 `ctx.fromScript` 给适合程序的值：`Read` 是不带行号的全文，`Glob`/`Grep` 是数组，`Bash` 是 `{ exitCode, output }`（退出码非零不算失败；还在后台跑时 `exitCode` 是 null，`backgroundTask` 是任务名），MCP 是 `structuredContent`。装不下时报错，不给半份。
- 失败和拒绝在脚本里是异常；会结束回合的结果（`fatal`）同时结束脚本。脚本没等的调用会被中止，`Script` 等它们收尾后才返回。
- 脚本失败时，结果列出已经做完、不会撤销的调用。没有自动重跑：重启后脚本和它的调用都标成中断。
- 更新准备重启时不再开始新的嵌套调用，也不等更新：脚本占着执行租约，等它会互相卡住。
- 总时长（`time-limit.ts:startTimeLimit`）：参数 `timeout`，默认 10 分钟，最多 24 小时，等人审批时停表。到点就停脚本和没做完的调用，结果列出已经做完的；已经在后台的命令不受影响。这和脚本进程只算计算时间的 10 秒是两回事。
- 长命令不在脚本里等：说明里要求用 `run_in_background`，前台命令超时也会自己转到后台（见[命令与终端](tools/shell.md)）。脚本没提到的后台命令由 `Script` 的结果补一行（`script.ts:backgroundReport`），结束时照常通知模型。不做能在后台跑的脚本：几个脚本同时改东西，先后说不清。
- `store` 的值按会话存在内存里（`stored-values.ts`），重启后没有。图片要脚本调 `image(结果)` 才给模型看。

## 界面
- 显示的是脚本实际跑的调用，不是代码：每个调用就是一条普通的工具行或卡片，排在脚本后面缩进一格，所以各个 LOD、行和卡片之间的变形、审批表单、diff、检查器都不用另做。`Script` 自己是一行，跑的时候也收着，代码和输出点开才看。
- 连续 4 个以上同一工具的调用合成一行（`script-calls.ts:groupScriptCalls`），点开后每个调用跟在下面；L5 不合并。等审批的调用不进合并。合并行借第一个调用的 `unitId`，切换 LOD 时才能对上。
- 数据：消息的 `toolCalls` 里带 `scriptToolCallId` 的行，`script-call-blocks.ts` 把它们变成和消息自己的工具块同样的形状。读页面时由 `display-script-calls.ts` 单独查，每条消息最多带最近 200 个，输入和结果只带开头，少带了几个写在 `scriptCallsOmitted`；没有这个上限，一条消息会超过页面预算而整条打不开。
- 实时：`nested-tool-calls.ts` 给每个调用发 `script_call`，先是整行，之后只发变了的字段。不用 `tool_*` 事件，因为那些说的是模型的调用，活动卡片和 IM 通知都会跟着显示。审批和反思用原来的事件，按 `toolUseId` 找到这一行。
- 菜单和选择把脚本的调用当成脚本那个块：回退、分叉、删除都作用在脚本上。
- 检查器另外列出每个调用（`GET /:id/tool-calls/:toolUseId/script-calls`）。

## 脚本进程
- 权限不在这一层：脚本里每次 `tools.<名字>(输入)` 都变成一个 `call` 帧回到服务端，由 `runScript` 的调用方在 `onCall` 里决定能不能跑、在哪跑。`onCall` 抛错，脚本里就是一个异常，消息是 `tools.<名字>: <原消息>`。
- 脚本碰不到外面：引擎是 QuickJS（`modernc.org/quickjs`，纯 Go，不用 cgo），没有文件、网络、进程和模块加载，进程只收到空的环境变量（Windows 上留 `SystemRoot`）。没有再套系统沙箱。`codemode_test.go:TestNothingReachesOutside` 检查全局里没有这些入口。
- 源码是一个 async 函数的函数体：能直接写 `await` 和 `return`，不支持 TypeScript 和 `import`。它和前缀在同一行，所以报错的行号就是脚本自己的行号，首行的列号扣掉前缀；`prelude.js` 接在脚本最后一行之后，更大的行号都是它的，从堆栈里去掉（`codemode.go:scriptError`）。
- 脚本能用的全局（`prelude.js`）：`tools`、`text(值)`、`console.log` 等（同 `text`）、`store(键, 值)`、`load(键)`、`image(结果)`、`exit()`；`return` 的值会打印出来。读不存在的工具名会抛错并列出可用的名字。
- 限额由调用方在 `start` 帧里给，默认值是 `host.ts:DEFAULT_SCRIPT_LIMITS`：运行 10 秒、内存 128 MiB、500 次调用，单次输入、总输出、总存储各 1 MiB。单次结果上限是 `MAX_CALL_RESULT_BYTES`（JSON 4 MiB，服务端检查），超过就让这次调用失败。
- 运行时间只算引擎在跑 JavaScript 的时间，等工具（包括等审批）不算（`codemode.go:runClock`）。用完后先中断引擎；脚本能在 async 函数里接住中断继续跑，所以 200 毫秒后还没停就直接写出 `done` 帧并结束进程。
- 失败的种类（`CODE_MODE_ERROR_CODES`）：`syntax`、`thrown`、`time`、`memory`、`stalled`（在等一个没有任何调用能让它完成的 Promise）。`runScript` 另加 `crashed`：进程没给结果就退出了，消息取标准错误的第一行，完整开头进日志。
- 失败、超时或取消之前打印的内容和存的值都保留在 `ScriptOutcome` 里。
- 脚本结束时还没结果的调用：数量在 `openCalls`，它们的 `signal` 会中止，`runScript` 不等它们收尾。
- 取消（`signal`）直接杀进程；NarraFork 退出时标准输入关闭，进程自己结束，死循环里也一样。
- 起不来时（没有 Go、这个构建不带执行器、平台不支持）抛 `ScriptProcessUnavailableError`，不会改在服务进程里跑脚本。

## 从哪读起
- `server/lib/agent/tools/script.ts:run`：一次 `Script` 的全过程。
- `server/lib/agent/code-mode/nested-calls.ts:nestedToolCaller`：脚本里一个调用的全过程。
- `server/lib/agent/code-mode/host.ts:runScript`：脚本进程这一边。
- `shared/executor-protocol/codemode.ts`：帧和限额的定义。
- `executor/internal/codemode/codemode.go:run`：脚本什么时候跑、什么时候等。

## 改它时
- 改帧先改 `shared/executor-protocol/codemode.ts`，再跑 `bun run executor:protocol` 重新生成 `executor/internal/protocol/codemode_gen.go`。
- Go 测试 `go test ./internal/codemode` 把每段脚本放在自己的进程里跑；`host.integration.ts`、`script.integration.ts` 和 `script-session.integration.ts` 要 Go，由 executor 工作流按名字运行（最后一个只在 Linux）；`host.test.ts` 用替身进程，在常规测试里跑。
- 升级 QuickJS 要同步 `licenses/extra/go-quickjs.txt` 和 `entries.json`，见[第三方许可](../engineering/licenses.md)。
- 改 `executor/` 下的程序后，应用发版前要先发新的执行器，见[执行器](../executor/index.md)。

## 相关
- [执行器](../executor/index.md)
- [审批流程](../security/tool-permissions/flow.md)
- [工具体系](tools/index.md)
