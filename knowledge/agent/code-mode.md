---
id: agent.code-mode
title: 脚本进程（代码模式）
summary: 模型写 JavaScript 调工具时，脚本在单独的执行器进程里怎么跑、怎么限制、怎么和服务端通信。
anchors:
  - server/lib/agent/code-mode/host.ts
  - shared/executor-protocol/codemode.ts
  - executor/internal/codemode/codemode.go
  - executor/internal/codemode/prelude.js
  - executor/internal/codemode/codemode_test.go
  - server/lib/agent/code-mode/__tests__/host.test.ts
  - server/lib/agent/code-mode/__tests__/host.integration.ts
keywords:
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
verified_at: b9ad4d55a30a99c1501ac65cc1fa69dc94ce1903
---
# 脚本进程（代码模式）

模型写一段 JavaScript，在里面调用多个工具，只有它打印的内容回到模型。这里是跑脚本的那一层：`runScript`（`host.ts`）为每段脚本起一个 `narrafork-executor code-mode` 进程，用标准输入输出一行一个 JSON 帧通信。目前没有任何工具调用它；现有的 `Eval` 走另一套，见[程序化执行与沙箱](programmatic.md)。

## 关键规则
- 权限不在这一层：脚本里每次 `tools.<名字>(输入)` 都变成一个 `call` 帧回到服务端，由 `runScript` 的调用方在 `onCall` 里决定能不能跑、在哪跑。`onCall` 抛错，脚本里就是一个异常，消息是 `tools.<名字>: <原消息>`。
- 脚本碰不到外面：引擎是 QuickJS（`modernc.org/quickjs`，纯 Go，不用 cgo），没有文件、网络、进程和模块加载，进程只收到空的环境变量（Windows 上留 `SystemRoot`）。没有再套系统沙箱。`codemode_test.go:TestNothingReachesOutside` 检查全局里没有这些入口。
- 源码是一个 async 函数的函数体：能直接写 `await` 和 `return`，不支持 TypeScript 和 `import`。它和前缀在同一行，所以报错的行号就是脚本自己的行号，首行的列号扣掉前缀；`prelude.js` 接在脚本最后一行之后，更大的行号都是它的，从堆栈里去掉（`codemode.go:scriptError`）。
- 脚本能用的全局（`prelude.js`）：`tools`、`text(值)`、`console.log` 等（同 `text`）、`store(键, 值)`、`load(键)`、`exit()`；`return` 的值会打印出来。读不存在的工具名会抛错并列出可用的名字。
- 限额由调用方在 `start` 帧里给，默认值是 `host.ts:DEFAULT_SCRIPT_LIMITS`：运行 10 秒、内存 128 MiB、500 次调用，单次输入、总输出、总存储各 1 MiB。单次结果上限是 `MAX_CALL_RESULT_BYTES`（JSON 4 MiB，服务端检查），超过就让这次调用失败。
- 运行时间只算引擎在跑 JavaScript 的时间，等工具（包括等审批）不算（`codemode.go:runClock`）。用完后先中断引擎；脚本能在 async 函数里接住中断继续跑，所以 200 毫秒后还没停就直接写出 `done` 帧并结束进程。
- 失败的种类（`CODE_MODE_ERROR_CODES`）：`syntax`、`thrown`、`time`、`memory`、`stalled`（在等一个没有任何调用能让它完成的 Promise）。`runScript` 另加 `crashed`：进程没给结果就退出了，消息取标准错误的第一行，完整开头进日志。
- 失败、超时或取消之前打印的内容和存的值都保留在 `ScriptOutcome` 里。
- 脚本结束时还没结果的调用：数量在 `openCalls`，它们的 `signal` 会中止，`runScript` 不等它们收尾。
- 取消（`signal`）直接杀进程；NarraFork 退出时标准输入关闭，进程自己结束，死循环里也一样。
- `store` 的值只在这次返回的 `stored` 里，跨脚本保存由调用方负责，下次放进 `store` 参数。
- 起不来时（没有 Go、这个构建不带执行器、平台不支持）抛 `ScriptProcessUnavailableError`，不会改在服务进程里跑脚本。

## 从哪读起
- `server/lib/agent/code-mode/host.ts:runScript`：一段脚本的全过程。
- `shared/executor-protocol/codemode.ts`：帧和限额的定义。
- `executor/internal/codemode/codemode.go:run`：脚本什么时候跑、什么时候等。

## 改它时
- 改帧先改 `shared/executor-protocol/codemode.ts`，再跑 `bun run executor:protocol` 重新生成 `executor/internal/protocol/codemode_gen.go`。
- Go 测试 `go test ./internal/codemode` 把每段脚本放在自己的进程里跑；`host.integration.ts` 要 Go，由 executor 工作流按名字运行（Linux、Windows、macOS）；`host.test.ts` 用替身进程，在常规测试里跑。
- 升级 QuickJS 要同步 `licenses/extra/go-quickjs.txt` 和 `entries.json`，见[第三方许可](../engineering/licenses.md)。
- 改 `executor/` 下的程序后，应用发版前要先发新的执行器，见[执行器](../executor/index.md)。

## 相关
- [执行器](../executor/index.md)
- [程序化执行与沙箱](programmatic.md)
- [工具体系](tools/index.md)
