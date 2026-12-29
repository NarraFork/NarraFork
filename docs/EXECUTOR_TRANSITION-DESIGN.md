# NarraFork：executor 统一命名后的 Go 迁移过渡架构

日期：2026-12-14。基线：`remote-executor` 改名为 `executor`（PR #868）之后的 `main`。文中路径相对仓库根目录。第一期、第二期的来历见 [通用执行器设计](GENERAL_EXECUTOR-DESIGN.md)。

## 1. 结论先说

1. **executor 是一个程序、两种用法**：内嵌在 NarraFork 里的本地执行器，和装在其他机器上的设备执行器。二者协议、特性协商、持久会话都一样，差别只在"连到哪"和"谁来升级"。改名 PR 把这层语义落到了名字上；下一步要把它落到 TS 的分层上。
2. **把"执行目标"和"实现"拆开**。现在 `ExecutionBackend.kind` 是 `"local" | "remote"`，同时表达了"在哪台机器"和"谁来做"：本机 = TS，远程 = Go。过渡期要的是"本机，但这一项交给 Go"。所以本机后端改成按能力分派的路由器：每项能力单独选择进程内 TS 还是本地执行器。
3. **每项能力走同一条五阶段流水线**：只有 TS → Go 可选 → Go 默认、TS 兜底 → TS 只剩兜底 → 删 TS。阶段写在代码里的一张路由表上，设置只做覆盖；每一步有可量的退出条件。
4. **协议单一来源是前置条件**。所有方法族都由 `shared/executor-protocol/`（Zod）生成 Go 类型和特性常量，CI 守住"两边不漂移"。
5. **测试靠同一套用例跑两种实现**（一致性套件），真执行器那一半在 `executor` 工作流里跑（主 CI 没有 Go）。生产期可对只读能力抽样做影子比对。
6. **迁移顺序**：协议单一来源 → 本机路由器与一致性套件（不改行为）→ 本机 Git（试点）→ 本机文件与搜索 → 前台 Bash → 文件监听、目录扫描。Agent loop、数据库、API 等不进 executor；长期目标若要覆盖它们，另定一个 Go 服务边界，不塞进执行器。

## 2. 目标与边界

目标（你的原话，2026-12-14）：把业务逐个迁移到 Go，一段时间内同一功能保留 TS 和 Go 两种实现并兼容，之后删除 TS 版本，逐渐减少 Bun 端业务量。

本设计覆盖的边界是 executor 现有职责的延伸："NarraFork 管会话、权限与编排；执行器管真实进程、终端和输出事实"（`docs/GENERAL_EXECUTOR-DESIGN.md`）。属于这条边界的：文件原语、搜索、Git 执行、命令与终端、文件监听、目录扫描、传输。

不属于、本设计不处理的：Agent loop 与模型提供方、数据库层、HTTP/WS API、认证授权、插件、集成、MCP、浏览器、知识库、前端。见第 10 节。

## 3. 分层

```
 L4  业务服务     git-management-service、file-change-*、terminal-service、bash 工具、editor-*、transfer
        │  只依赖 ExecutionBackend 接口，不知道实现是谁
 L3  执行后端     ExecutionBackend
        ├─ LocalBackend（本机）= 能力路由器
        │     ├─ InProcessImpl：现在的 local-backend.ts（TS，进程内）
        │     └─ ExecutorImpl(endpoint=local)：RPC 到本地执行器
        └─ DeviceBackend（设备）= ExecutorImpl(endpoint=deviceId)
 L2  执行器客户端 连接、握手、鉴权、RPC、取消、特性表；本地端点与设备端点共用
        （现在的 device-connection-service.ts 已经同时管两种端点）
 L1  执行器协议   shared/executor-protocol/（Zod）→ TS 类型 + 生成的 Go 结构体、方法名、特性常量
 L0  executor     executor/（Go）：handlers、durable session、PathGuard、升级接替
```

要点：

- **ExecutorImpl 只有一份**。现在的 `device-remote-backend.ts` 就是它的雏形：把 `ExecutionBackend` 调用翻成 RPC。把它从"设备专用"改成"任何执行器端点"，本机和设备共用。路径语义、平台、默认目录这些"目标属性"从端点握手里来，不从"是不是远程"推断。
- **LocalBackend 不再是一个实现，而是路由器**。对外仍是 `kind: "local"`、`deviceId: "local"`，`getToolBackend`、冻结目标、授权逻辑都不用变；对内按能力选 InProcessImpl 或 ExecutorImpl。
- **命名随分层落地**：`RemoteBackendResolver`、`device-remote-backend.ts`、`DEVICE_PROTOCOL_VERSION` 这类"把执行器协议叫成设备协议"的内部名字，在 ExecutorImpl 共用那一步改（TS 内部名字可直接改；`DEVICE_PROTOCOL_VERSION` 被发版脚本按名字读取，要么同时认新旧名，要么保留）。线上的错误码、特性名、设置键不改。

## 4. 能力路由：双实现怎么并存和切换

### 4.1 路由表（代码里的单一来源）

每项可迁移能力在一张表里登记一行，例如：

| 能力 | 覆盖的方法 | 需要的特性 | 阶段 | 回退策略 |
|---|---|---|---|---|
| `git.workspace` | `gitWorkspace` 全部操作、`gitStatus`、`gitDiff`（P3b 起本机 Git 管理和工作区监听可走执行器；变更列表、暂存列表、状态分页、行统计仍在 TS。P3c 加了两边共用的一致性用例；没带身份的提交和暂存先取主机 Git 身份再发，与进程内一致。首次延迟对比（Linux，2,000 个文件 60 处改动，无缓存状态读取）：进程内 p50 约 35 ms，执行器约 60–75 ms，约 1.7–2 倍，执行器的摘要多算了行统计。S2 起默认走执行器：执行器不可用、调用确定没发出、读到一半执行器断开、或执行器缺某项子特性时，这次调用改在进程内做并计一次回退。去掉 Windows 每次起 git 的控制台、合并定位仓库的进程后，CI 上状态读取 p50 执行器约为进程内的 1.1–2 倍） | `git.workspace.v1` 及各子特性 | S2 | 只读操作：未知结果可重试；写操作：只在"确定没发出"时回退 |
| `fs.read` | `statFile`、`readFileBytes`、`readLines`、`listDir`、`fileExists`、`resolvePathIdentity` | `fs.read.bounded.v1`、`fs.read.offset.v1`、`fs.read.lines.v1`… | S0 | 可重试 |
| `fs.write` | `writeFileBytes`、`conditionalWriteFileBytes`、`removeFile`、`mkdirp`、`mkdirExclusive` | `fs.write.conditional.v1`… | S0 | 只在"确定没发出"时回退 |
| `search` | `glob`、`grep` | 对应特性 | S0 | 可重试 |
| `exec.foreground` | `execCommand` 前台 | `session.exec.exact.v1` | S0 | 只在"确定没发出"时回退 |
| `terminal` / `exec.background` | 已走执行器 | 现有 | S2 | 现有规则 |

（特性名以生成后的常量为准，上表只是示意。）

路由器对一次调用的判断顺序：

1. 设置覆盖（4.2）指定了 `inProcess` → 走 TS。
2. 能力阶段是 S0 → 走 TS。
3. `localExecutorAvailability(需要的特性)` 返回端点 → 走执行器；返回 null → 按阶段决定：S1–S3 走 TS；S4（TS 已删）→ 明确报错。
4. 指定了 `executor` 但执行器不可用 → 报错，不悄悄回退（和"配置了远程目标就不许落到本机"同一原则）。

这把现在分散在终端、后台 Bash 各自代码里的"能否用本地执行器"判断，收到一处。

### 4.2 开关

- 总开关保留 `workspace.localExecutor`（默认开）：关掉时所有能力走 TS，直到 S4 为止。
- 每项能力一个覆盖：`workspace.executorRoutes.<能力>` = `auto`（默认，按阶段）/ `executor` / `inProcess`。只在设置页"高级"里露出，用于灰度试用和出问题时单项回退，不需要重启。
- 阶段本身写在代码里随版本走，不放设置。这样"默认用哪个"由发布决定，用户设置只做例外。

已定要这层每项覆盖（第 11 节 A）。P3a 已实现：设置在设备页的"本机任务在哪里运行"卡片里（管理员可见），同时显示每项能力启动以来的回退次数。

### 4.3 回退规则（沿用现有原则，推广到全部能力）

- **确定没发出**（执行器明确拒绝、缺特性、请求根本没送出）→ 可以换 TS 路径执行，同一次调用内完成，记一条回退日志。
- **结果未知**（超时、断线、执行器崩溃）：
  - 只读、幂等的能力（stat、read、list、glob、grep、git 只读操作）→ 可以在 TS 上重做一次。
  - 有副作用的能力（写文件、git 写操作、命令执行）→ 不换路径重做；按会话 ID 或条件写的前置条件对账，对不上就把"结果未知"如实报给调用方。这和现在后台 Bash、终端的做法一致，也满足仓库"不得把未知结果伪装成成功"的规则。
- 每次回退带上能力名、原因（不可用 / 缺特性 / 拒绝 / 超时）计数，作为后面退出条件的数据。

### 4.4 灰度与影子比对

- **灰度**：靠阶段推进（S1 只给手动打开的人用，S2 全量默认开），不做按用户或按会话的随机分流。单人自托管的部署，这样够用也更好排查。
- **影子比对（只用于只读能力，可选）**：S1 期间对 `glob`、`grep`、`stat`、`git status` 按比例（例如 1%）两边都跑，只比较、不影响结果，差异写日志（只记路径数量和第一处差异，不记文件内容）。必须遵守主线程性能规则：比对在后台做、有上限、可取消。有副作用的能力永远不做影子执行。

### 4.5 阶段与删 TS 的时机

| 阶段 | 默认路径 | TS 角色 | 进入下一阶段的条件 |
|---|---|---|---|
| S0 只有 TS | TS | 唯一实现 | Go 侧能力上线并声明特性；一致性套件两边全绿 |
| S1 Go 可选 | TS | 默认 | 打开覆盖后自用一段时间；影子比对无未解释差异；延迟达标（见第 7 节） |
| S2 Go 默认 | 执行器 | 兜底 | 至少一个正式版本周期内：回退只来自"执行器不可用"，没有来自"拒绝/行为差异"的；无相关回归 issue |
| S3 TS 只剩兜底 | 执行器 | 只在执行器不可用时 | 再一个版本周期；确认源码运行、Windows、macOS 下执行器都能起来（已定：不可用时直接报错，第 11 节 B） |
| S4 删 TS | 执行器 | 删除 | 删除 InProcessImpl 对应方法和测试里的 TS 一半；路由表那一行改为"仅执行器" |

## 5. 共享协议定义

现在只有 `session.*`、`executor.*` 由 `shared/executor-protocol/` 生成；`fs`、`glob`、`grep`、`exec`、`git`、`pty`、`editor`、`transfer` 还是 `server/lib/agent/execution/rpc-types.ts` 和 `executor/internal/rpc/protocol.go` 两边手写。

做法（第 9 节 P1）：

1. 每个方法族一个模块文件，用 `protocolType()` 登记参数和结果类型，Go 结构体由 `scripts/generate-executor-protocol.ts` 生成到 `executor/internal/protocol/*_gen.go`。
2. **方法名和特性串也进注册表**，生成 TS 常量和 Go 常量。路由表（4.1）引用这些常量，拼错在编译期就暴露。
3. Go handler 从 `map[string]any` 手工取参改为 `protocol.Decode` 进生成类型。可选整数已生成为指针，注意"没给"和 0 的区别（`intParam` 默认值要显式搬过去）。
4. `rpc-types.ts` 只再导出 `z.infer` 类型，删除手写 interface。
5. 兼容规则写进注册表注释并由测试守住：只加字段、只加特性；改语义就加新特性名（`…v2`），旧特性保留到最后一个声明它的已发布执行器不再被支持；`ProtocolVersion` 只在破坏性改动时升。
6. CI：`executor` 工作流已有 `--check`；再加一条单元测试，断言 `rpc-types.ts` 不再含手写的协议 interface（防回潮）。

## 6. 版本与升级

- **本地执行器**：发布构建内嵌，启动时摘要不同就原地升级或双槽接替，基本总和服务端同版本。所以本机路由只在升级窗口期会遇到"缺特性"，按 4.3 处理即可。
- **设备执行器**：可能落后。设备路径继续靠特性协商，缺特性走旧方法或报升级提示；这部分和本机迁移互不影响。
- **发版顺序**：Go 侧加能力 → 发 executor 版本（先改 `shared/component-versions.json`、先推 `executor-v…` tag）→ 发应用。改名 PR 合并后就需要这样一次，因为 Go module 路径进了构建输入。
- **设备上已安装的文本不动**：安装脚本写下的 systemd 单元、无 systemd 时的 supervisor 脚本和 Windows 服务显示名，升级时会和新版逐字节比对，相同才原地升级、不同就重启服务并断掉会话。所以这些文本保留旧的 "Remote Executor" 说法；以后要改，得同时让比对忽略这类纯说明性的差异。
- **源码运行**：本地执行器从源码构建，需要 Go；没有 Go 时现在是回退到 TS。到 S4 这条路会断，已定直接报错并改为下载已发布的执行器（第 11 节 B）。

## 7. 测试

1. **一致性套件（核心）**：把 `ExecutionBackend` 的行为写成一组与实现无关的用例（读写、条件写、排他创建、符号链接、大文件上限、glob 模式、grep 输出、git 各操作、命令退出码与取消），对每个实现各跑一遍：
   - InProcessImpl：主 CI 的普通测试里跑。
   - ExecutorImpl（本地端点，真 Go 程序从源码构建）：放在 `executor` 工作流里跑，Linux 必跑，Windows/macOS 原生任务跑与平台相关的子集。命名沿用 `*.integration.ts`，不进主 CI 的 `*.test.ts` 扫描。
   - 用例里允许声明"已知差异"（例如 glob 语义），每条差异要么在进 S2 前消除，要么写进知识树并有测试固定。
2. **Go 单元测试**：继续在 `executor/` 内，覆盖边界和平台差异。
3. **路由器测试**：注入假执行器，覆盖阶段 × 设置 × 可用性 × 回退类型的组合，并断言有副作用的调用在结果未知时没有在 TS 上重跑（照 Worker 隔离规则的故障注入写法）。
4. **混合版本**：保留现有"旧特性集的执行器"测试夹具，确认新服务端对缺特性的执行器走旧路径。
5. **性能**：文件原语是 Read/Write/Edit 的热路径。进 S2 前在 `executor` 工作流里跑一个小基准，比较 InProcessImpl 与 ExecutorImpl 的 p50/p95（stat、4KB 读、1MB 读、写），超过约定倍数不进 S2。

## 8. 知识树与文档

- 新增顶层 `knowledge/executor/`（执行器本身、协议与特性协商、本地执行器；能力路由落地后再加节点），`knowledge/remote/devices.md` 逐步只讲设备（第 11 节 D）。第一步：新建 `executor/index.md`，把本地执行器节点从 `remote/` 移过来；`devices.md` 里关于执行器会话运行时的细节，等对应代码再改时顺手移出。
- 本设计在仓库里放 `docs/EXECUTOR_TRANSITION-DESIGN.md`，并在 `docs/GENERAL_EXECUTOR-DESIGN.md` 第二期那句"后端以后会有更多部分迁到 Go"处链接过去（第 11 节 C）。

## 9. 迁移顺序与每步退出条件

| 步 | 做什么 | 是否改行为 | 退出条件 |
|---|---|---|---|
| P0 | 改名（PR #868）；随后发一个 executor 版本 | 否 | CI 全绿；下次应用发版前 executor 新版本已发布 |
| P1 | 协议单一来源扩到全部方法族；方法名和特性常量生成 | 否 | `rpc-types.ts`、`protocol.go` 无手写协议类型；`--check` 与防回潮测试在 CI |
| P2 | ExecutorImpl 共用化；LocalBackend 改为路由器（所有能力 S0，终端与后台 Bash 标 S2 并改由路由器判断）；一致性套件骨架；相关内部命名改为 executor | 否 | 一致性套件对 InProcessImpl 和本地 ExecutorImpl 跑 fs/search/exec 全绿；终端与后台 Bash 行为不变 |
| P3 | 试点：本机 Git 走 `git.workspace`（含工作区监听换成执行器 watch） | 是，S1 起步 | 第 4.5 节条件；本机特有的 Git 功能（变更列表、暂存内核、状态分页）逐项对照完，Go 缺的先留 TS |
| P4 | 本机文件原语与搜索 | 是 | 第 4.5 节条件 + 第 7 节性能门槛；写路径的变更证据、写队列语义不变 |
| P5 | 前台 Bash 统一到 exec 会话（本机和设备） | 是 | 前台转后台、24 小时兜底、cmd.exe 例外都有测试覆盖 |
| P6 | 文件监听、目录扫描进执行器（新能力，设备也受益） | 是 | 跨平台 fsnotify 行为测试；Worker 故障不得回退主线程的规则在新路径成立 |
| 并行 | 放开远程 Windows 设备的交互终端（补缺，不是迁移） | 是 | 真实 Windows 设备上 PowerShell/Git Bash 测试 |

每一步都可以单独发版；P3 之后每项能力在 S2 停一个版本周期再往下推，TS 代码在 S4 那个 PR 里删。

## 10. 不进 executor 的部分

Agent loop、模型提供方、数据库、API、插件、集成、MCP、浏览器、知识库、前端和 Zod/Drizzle/TS 生态绑得很深。把它们迁到 Go 等于重写产品，也越过了"执行器管进程与输出"的边界：执行器跑在设备上、权限受 PathGuard 约束，不该承载会话和权限逻辑。

如果长期目标确实要让 Bun 端只剩很薄一层，建议另起一个独立的 Go 服务进程（和 executor 平级，例如 `core/`），有自己的协议和发版；executor 继续只做执行。这件事等 P4 做完、对双实现过渡的成本有了实测再议。

## 11. 已定的点（2026-12-14）

A. **每项能力的设置覆盖**：要。加 `workspace.executorRoutes.<能力>`（`auto`/`executor`/`inProcess`），高级设置里露出；灰度试用和单项回退都不用发版。`workspace.localExecutor` 总开关保留。

B. **TS 删掉后本地执行器不可用**（源码运行没装 Go、执行器起不来）：直接报错；源码运行在没有 Go 时下载与 `component-versions.json` 对应的已发布执行器。不保留永久的 TS 兜底。

C. **设计文档放哪**：放在这里（`docs/EXECUTOR_TRANSITION-DESIGN.md`），和改名 PR 分开提交。

D. **知识树**：新增顶层 `knowledge/executor/`。
