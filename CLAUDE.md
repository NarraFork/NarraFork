# CLAUDE.md

本文件为 Claude Code (claude.ai/code) 在本仓库中工作时提供指导。

## 工程偏好

以下原则适用于设计、实现和代码审查。

- **高效率**：只做解决当前问题所必需的事。验证要有明确目的，优先用能覆盖本次改动的最小测试集，不重复做已能得出相同结论的检查。
- **高可靠**：在输入和权限边界校验必要条件，不层层重复校验。不要把可选信息缺失、非关键步骤失败或未经证实的假设变成阻断条件，让本该成功的操作失败。
- **易排障**：错误要说清哪一步失败、具体原因和下一步能做什么。日志保留原始错误和关键上下文，跨模块调用提供可关联的 trace，能定位到出错模块。不同原因不要合并成一句模糊的报错。
- **设计简洁**：保持结构清晰、职责明确，遵循项目约定和所用技术的现代惯用写法。同一事实只维护一处。优先解决根因，不为假想需求引入额外抽象、重复状态或兜底分支。
- **表达清楚、体验一致**：文案说人话，先讲结果或用户需要做的事，只写必要的信息。2D 和 3D 界面使用一致的视觉风格、术语和交互反馈，相同颜色和状态标记表达相同含义。

## 项目概述

NarraFork 把 AI 会话、开发工具和团队协作放在一个自托管平台里：部署在自己的电脑或服务器上，与同事共享项目，管理 Agent 的上下文和操作权限，也能通过手机查看进展、继续对话。

**核心领域概念：**
- **叙述者（Narrator）** — 基于自定义 Agent Loop 的 AI 会话，绑定工作目录；类型分 primary 和 subagent（explore/plan/general/review）；带 `bot` trait 的是 Bot：人们在聊天房间里与它对话，只看到它 `Send({ user })` 的内容，会话记录是监控视图
- **工作区（Workspace）** — 多叙述者的面板布局，可保存与恢复
- **项目（Project）** — 关联 git 仓库的轻量工作单元：会话按工作目录自动归入项目（`narrator_project_links` 索引，见 `server/services/project-index.ts`），不需要手动创建
- **消息（Messages）** — 团队成员间的站内会话与通知
- **技能（Skill）/ 例程（Routine）** — 项目级技能库与自动化例程
- **知识库（Knowledge Base）** — 分级 + 分 tag 授权的团队知识库（详见 docs/KNOWLEDGE_BASE.md）

## 常用命令

| 命令 | 用途 |
|------|------|
| `bun run dev` | 后端：运行数据库迁移 + 热重载服务器（端口 7778） |
| `bun run dev:frontend` | 前端：Vite 开发服务器（端口 41221，代理 /api 和 /ws 到 7778） |
| `bun run build` | 构建前端到 `dist/frontend/` |
| `bun run start` | 生产环境：运行数据库迁移 + 启动后端 + 静态前端 |
| `bun run db:generate` | 生成 Drizzle 迁移 SQL 文件 |
| `bun run db:migrate` | 执行 `./drizzle/` 中的迁移 |
| `bun run db:generate:pg --name <name>` | 在隔离目录生成PG增量迁移并更新唯一当前快照 |
| `bun run db:check:pg` | 检查PG迁移谱系及原生Drizzle当前基线 |
| `bun run db:baseline:pg` | 将旧PG多快照结构收敛为单基线（不是SQL squash） |
| `bun run db:resume:pg` | 按摘要校验恢复未完成的PG元数据发布 |
| `bun run check` | Bun 全仓 lint + 格式检查 |
| `bun run typecheck` | Bun 原生 TypeScript 类型检查（`bun check --no-script`） |
| `bun run format` | 格式化全仓；只处理单个文件用 `bun fmt <file>` |
| `bun test <路径>` | 运行测试。手动跑子集请加 `--isolate`；判断"是否有回归"必须以 `--isolate` 结果为准（原因见 docs/TESTING.md） |

**开发需要两个进程：** `bun run dev`（后端）和 `bun run dev:frontend`（前端）。也可用 `bun run dev:all` 一条命令同时启动两者（自动处理跨平台信号转发）。

**测试范围（严格遵守）：** 默认只跑与改动最相关的几个测试文件/目录（如 `bun test --isolate server/services/__tests__/knowledge-*`），**不要在本地跑全量测试**——全仓 1000+ 文件、单机串行约半小时以上。全量回归交给 CI：提 PR 后由 CI（4 分片并行）跑全量，以 CI 结果判断是否有回归。仅在用户明确要求时才本地跑全量，此时用 `bun test --parallel=<核数> --timings=.github/test-timings.json`，且确保仓库内没有 `.claude/worktrees/` 等嵌套工作副本（否则测试会被重复扫描）。`--changed` 在本仓库几乎选中大半文件，不能当作快速子集。

**测试要点：** 单文件全绿、混跑失败 = 测试间原型污染，加 `--isolate` 复跑（详见 docs/TESTING.md）。移动被 `readFileSync` 类守卫测试引用的源文件后，必须全仓搜索旧路径字符串——类型检查和构建都不会发现（详见 docs/TESTING.md）。

**运行中 NarraFork 进程铁律（最高优先级）：**
- **永远不要停止、杀死、重启或接管由 `bun run start:dev` 启动的 NarraFork 进程。** 该进程承载当前 agent loop；一旦停止，所有会话都会中断，当前 agent 也可能无法重启并继续修复。
- 修改代码后不得通过 `kill`、`pkill`、`systemctl restart` 或其他方式主动终止/重启上述进程来加载变更。优先使用不影响运行会话的单元测试、静态检查和代码审查；需要重载时只能由用户自行操作。

**Bash 工具注意事项：** 当命令输出很大时，系统会自动将完整输出存放到一个你有权限读取的临时文件中，请使用 Read 工具读取该文件获取完整内容。**禁止手动将输出重定向或 `cat` 到 `/tmp`**，这会导致路径超出工作目录范围，需要额外的用户批准。

**后台任务与 Watch 使用规则（严格遵守）：**
- `Agent({ title: "会话标题", task: "任务正文" })` 创建独立会话并立即返回链接，`title` 必填；子会话最终回复不会自动回传，须用 `Send({ resolve: 原任务消息ID, message: "结果" })` 办结。`prompt` 只发普通初始消息。后台 Bash 有自己的完成通知。启动后继续无依赖工作，或结束本轮等消息，不在回合内轮询。
- `Watch({ type: "terminal" | "bash", id, pattern?, timeout?, start_at? })` 登记非阻塞观察并立即返回；`timeout` 单位为毫秒，默认 600000、上限 86400000，只约束观察，不停止目标。终端写入的 `notify_on` 保持原子写入并登记，Terminal 的 `timeout` 仍使用秒。
- Watch 卡片的“已登记观察”不是工具仍在运行。任务完成、输出命中或观察超时会通过通知送达；结果已保存时可用 Watch 获取有界结果。
- 会话有待送达的收件箱消息、活动 Watch、后台任务、运行中的子代理或未回答的异步问题时，空回复或纯 reasoning 可以安静结束等待唤醒，不重试，也不立即续跑 Spec；无待唤醒工作时沿用原有恢复规则。
- Await 已退役，旧声明或历史卡片不授予执行权。问题与文件传输沿用自动通知及 Question／后台任务列表查询；有新信息需要传递时用 Send，不发催促或状态轮询消息。

**发布工作区规则（严格遵守）：**
- **发布（`bun scripts/release.ts`）必须在当前主仓库工作区就地执行，禁止为了发布新建/使用隔离 git worktree。** 隔离发布会导致 release 提交和 tag 落在别的分支、主仓库 main 上缺少版本 bump 与 changelog，需要二次合并。若当前工作区有未提交的无关改动，应先与用户确认提交或暂不发布，而不是旁路到隔离工作区。
- 发布产生的 dist 产物默认写回当前工作区 `dist/`，不要事后从别处复制。

**数据库迁移规则（严格遵守）：**
- **禁止手动修改 `drizzle/` 目录下的任何文件**（包括 SQL 迁移文件和 `meta/` 下的 journal/snapshot）
- 修改数据库结构的唯一正确流程：先修改 `server/db/schema.ts`，然后运行 `bun run db:generate` 自动生成迁移文件
- **代码评审特殊规则：** 如果评审中的改动修改了 `server/db/schema.ts` 但尚未生成对应迁移，**不要**把“未生成迁移”列为阻塞项或必须修复项；最多作为非阻塞提醒说明“合并/发布前需要生成迁移”。评审应优先确认 schema 设计和业务逻辑正确，迁移可在评审通过后再生成。
- **⚠️ 禁止自行删除数据库文件（`~/.narrafork/narrafork.db*`）或 `drizzle/` 目录** — 数据库包含用户数据，删除不可逆。迁移失败时应先尝试修复（如关闭外键检查、调整迁移顺序等），必须由用户明确授权后才能执行删除操作
- 如用户明确要求全新迁移：删除 `drizzle/` 目录和数据库文件（`~/.narrafork/narrafork.db*`），再运行 `bun run db:generate` + `bun run db:migrate`
- **⚠️ schema 变更必须同步「数据导入 / 导出」兼容**（`server/services/data-portability.ts`）：导出是 `SNAPSHOT_TABLES` 里的固定表（子进程复制，新表不会自动包含），导入只合并显式列举的表（`api_requests` / `narrators` / `narrator_messages` / `narrator_message_refs` / `narrator_tool_calls` / `narrator_blocks` + providers）并按列交集拷贝。新增需要迁移的表 → 加进 `SNAPSHOT_TABLES` 并在 `applyImport` 补 `copyTable`；新增 NOT NULL 且无默认值的列 → 旧快照导入会缺列失败，需补默认值或拒绝旧版本；新增需清空的数据 → 在 `clearData` 处理。详见 [docs/DATA_PORTABILITY.md](docs/DATA_PORTABILITY.md)，改动后跑 `bun test --isolate server/services/__tests__/data-portability*.test.ts`

**PostgreSQL 迁移元数据规则：**
- `drizzle-postgres/` 保留全部增量SQL和journal，但全量schema只保留固定的 `meta/current_snapshot.json`；`meta/_snapshot_history.json` 保存小型谱系记录，不增加历史全量快照或压缩归档。
- PG schema继续由 `bun scripts/generate-postgres-schema.ts` 从SQLite schema转译，再用 `bun run db:generate:pg --name <name>` 生成增量迁移；不要对正式PG目录直接运行裸 `drizzle-kit generate/check/up/drop`。
- 不改写已发布SQL、编号或journal时间戳；回退已发布结构应追加补偿迁移，不删除历史。尚未发布的custom SQL可以按正常流程填写。
- 出现pending receipt时使用 `db:resume:pg`；中断遗留锁必须先确认生产者已停止后由操作员修复，不自动抢占锁、不删除故障证据。

**Worker 隔离不可降级（全仓严格遵守）：**
- 已交给 Worker 执行的任务，在创建失败、未就绪、崩溃、超时、被禁用或运行环境不可用时，**禁止回退到服务主线程或浏览器 UI 线程执行原任务**。禁止保留 `inlineFallback`、故障回调内的本地重算，或以“小数据、缩小批次、开发环境、可用性兜底”为理由绕过隔离。
- `async`、Promise、`setTimeout` 和缩小批次不会改变任务所在的线程，不能作为 Worker 故障后的替代隔离方案。
- 故障按任务语义明确失败、保留进度后暂停/重试，或显示已有缓存/轻量普通文本占位。可以使用另一 Worker 或独立子进程，但仍须保留超时、取消、背压和资源预算；不得把未知结果伪装成零值或空成功。
- 第三方组件也适用：集成层必须阻断库内部的同步 Worker 回退，并保留健康 Worker 的功能。不能仅让 `getWorker` 抛错，却任由库在内部吞错后切换到主线程。
- 测试可显式调用纯计算核心或注入测试 reader，但不得为测试便利保留生产故障回退入口。新增或修改 Worker 客户端时，必须用故障注入覆盖创建/运行/超时/禁用路径，并断言原任务没有在主线程执行。

**后端主线程性能规则（严格遵守）：**
- Bun HTTP/WS、`bun:sqlite`、JSON 序列化、同步 FS/crypto/zlib 都可能占用同一个 JS 主线程；任何长时间同步工作都会表现为“所有请求无响应”。
- 主线程 SQLite 只做“小、快、有索引、有限制”的 CRUD。禁止在普通业务请求路径中运行 FTS rebuild、`integrity_check`、全库 `dbstat`/存储扫描、大范围聚合、大事务或无上限 `.all()`；这些必须做成后台 job/worker/subprocess。管理员显式确认触发的 `/api/storage/database/vacuum` 是受控维护窗口例外：它可以同步执行并暂时暂停普通 HTTP/WS/Agent 活动，不得被当作普通 CRUD 或自动清理路径调用。
- SQLite `busy_timeout` 不能设置为多秒级；遇到锁冲突应快速失败或短等待，并在应用层用 async retry/backoff/写队列处理，避免主线程在 SQLite busy handler 中阻塞。
- 列表页/API 摘要禁止读取大字段（如 `output_json`、`content_json`、文件快照内容）；只返回 `has*`、长度、摘要或计数，详情接口再按需读取完整内容。
- 分页/增量同步优先使用 cursor + `LIMIT n + 1` 判断是否还有更多，避免先跑大范围 `COUNT(*)`。
- 子进程调用必须有输出上限和超时；禁止先完整收集巨大 stdout/stderr 再截断。Git diff/log、容器日志、benchmark 输出等必须从源头限流或落盘分页读取。
- WebSocket 高频输出必须合并、节流并处理 backpressure；终端输出、bash 工具输出、叙述者流式事件不得每个 chunk 广播越来越大的完整累计字符串。
- 文件预览/分享/工具读取必须有大小上限或流式读取；HTML sanitize、压缩/解压、哈希大文件应放 worker/subprocess 或设置硬限制。
- 新增可能处理大数据的功能时，必须同时设计：最大输入/输出字节数、超时、取消、分页/流式策略、慢操作日志和对事件循环的影响。

## 技术栈

- **运行时：** Bun（使用 `package.json` 中 `packageManager` 固定的版本），所有脚本通过 `bun run`/`bunx` 执行
- **禁止使用 `npx`** — 可能解析到错误或缺失的包，始终使用 `bunx` 代替
- **npm 镜像不进仓库** — `bunfig.toml` 不设 registry（Dependabot 会读它）。本地镜像放 `~/.bunfig.toml` 或 `BUN_CONFIG_REGISTRY`；增删/升级依赖时用 `BUN_CONFIG_REGISTRY=https://registry.npmjs.org bun install …`，否则 `bun.lock` 会写入镜像 tarball URL 被 CI 拒绝
- **后端：** Hono v4 运行于 Bun.serve()，SQLite 通过 `bun:sqlite`，Drizzle ORM
- **前端：** React 19 + Mantine 10（预发布版，indigo 主色），TanStack Router（基于文件），TanStack React Query，@xyflow/react（图可视化），xterm.js（终端），react-i18next（国际化）
- **AI：** 自定义 Agent Loop 架构（`server/lib/agent/`），支持多提供商：Anthropic API、OpenAI API、Gemini、Codex、NUG（统一网关）；MCP 集成通过 `@modelcontextprotocol/sdk`
- **校验：** Zod v4
- **代码规范：** Bun lint 与 Bun fmt（tab 缩进，100 字符行宽）
- **外部依赖：** git、可选 podman（容器）

## 架构

### 后端（`server/`）

```
server/
  index.ts / app.ts   — Bun.serve() 入口 + Hono 路由注册
  db/                 — Drizzle schema/relations、连接、FTS5、迁移
  middleware/auth.ts  — requireAuth / requireAdmin 会话鉴权中间件
  lib/                — 认证、validators（Zod）、event-bus、settings、errors、id、上传/分享等
  lib/agent/          — 自定义 AI Agent 框架（loop、多提供商、工具注册）
  lib/mcp/            — MCP 集成
  terminal/           — 终端运行时（PTY 抽象层、buffer、执行器会话、遗留 dtach）
  routes/             — Hono 路由组，挂载于 /api/*
  services/           — 业务逻辑（叙述者、工作区、git、终端、容器、技能、例程、知识库、快照等）
  websocket/          — Bun WebSocket 处理器
  generated/          — 自动生成文件（构建信息、嵌入式迁移数据）
```

**关键模式：**
- **事件总线**（`lib/event-bus.ts`）解耦服务 → WebSocket 广播，所有跨服务通信通过类型化事件流转。
- **叙述者会话**使用自定义 Agent Loop（`server/lib/agent/loop.ts`），HTTP SSE 流式 + 并行 WebSocket 广播；权限请求暂停会话（Promise 挂起），直到用户决定、策略重新判定或会话中止才解除，没有整体超时（5 分钟的只有危险确认令牌、规则申请的有效期，以及 AskUserQuestion 自动反思的默认倒计时 `agent.questionReflectionTimeoutMs`，后者只在全部允许模式且开启时生效）。
- **可选工具三段式模式**（`shared/routine-modes.ts`）：`manual`（会话内 `/load` 临时加载）、`auto`（不预装，经 ToolSearch 按需成组加载）、`resident`（新会话默认加载）。模式存于 `settings.routines.toolModes` 与项目 `chapterSettings.routines.toolModes`（项目层优先），`enabledRoutines`/`disabledRoutines` 作为兼容投射双向同步；`narrators.enabledTools` 是正交的会话级临时装载。`isPreloadedMode` 只对 `resident` 为真；`auto` 故意不进旧的启用/禁用名单。
- **子代理**：新建独立叙述者（`type="subagent"`），启动回执指向子会话。创建来源不等于结果投递目标；各自保留对话，只用明确的消息或任务回单交换结果。
- **Fork 上下文继承**：`full`（延迟会话 fork）/ `compressed`（摘要注入 system prompt）/ `fresh`（无上下文）。
- **项目归属**：会话的项目只经 `resolveNarratorProjectId`（SQL 侧 `narratorProjectIdText` / `narratorProjectIdColumn`）判断：有 `contextProjectId` 用它，否则用工作目录推导出的主链接；最长前缀匹配已有项目根，否则取 git 主仓库根并自动建公开项目，非 git 目录不建项目。权限与配置只看主项目，`additional` 链接只让会话出现在其他项目页。索引可随时整表重建（启动时后台分页重建）。
- **Git worktrees**：会话 worktree 由 narrator worktree 资源管理；`<project.gitPath>/.worktrees/` 下叙事线时代留下的目录和分支没有任何记录，任何**自动**清理逻辑都不得删除它们；用户在删除弹窗里逐个确认删除某一个（含无记录的）是允许的，分支永不删除。
  删除（`POST /api/narrators/:id/git/worktrees/removal`）是用户显式操作，只能走受保护退役通道：先迁移依赖该目录的会话（请求者真实切换，归档会话与子代理静默修复）、关闭后台任务/浏览器/终端，再撤登记行，最后在 `withProtectionReservation` 内执行 `git worktree remove`（目录已不存在时用 `git worktree remove -- <path>` 只移除这一条 Git 登记，不跑会清掉全部失效登记的 `prune`）。依赖该目录的其他主会话必须已被用户归档；归档本身不释放保护 claim，必须迁移 cwd 才行。有未提交改动或只有游离 HEAD 才可达的提交时必须强制确认，且确认的数字须与锁内重新测得的完全一致；`git status` 失败、被杀或超时按阻塞处理，不当作干净。删除要求请求者自己的 checkout 健康：目录已被外部删掉的会话只能从同仓库的另一个会话发起删除。目标路径必须是 Git 登记的 worktree、有 NarraFork owner 行、或位于 `<主工作树>/.worktrees/` 下，否则拒绝——`rows` 退役仍会关终端、搬会话，不能对任意目录执行。`storage-service` 的自动维护仍然永不删除无记录目录，两者不冲突。
- **容器**：Podman 只用于插件与基准测试；设置页“工作区与容器”提供检测与安装。
- **终端管理**：Unix 用 `Bun.Terminal`，Windows 用 `bun-pty`，统一 `TerminalRuntime` 接口；本地终端在本机执行器可用时跑在它的会话里（跨重启存活），否则直连、生命周期绑定服务器进程；不再新建 dtach 终端，旧版建的仍能重新接上直到结束。
- **项目页**：`/projects/$projectId` 列出目录与会话（按链接表过滤，任何角色的链接都算）。
- **文件写入与回退**：受控文件 IO 使用 [server/services/file-write-queue.ts](server/services/file-write-queue.ts) 的进程内单文件队列；[server/services/file-change-runtime.ts](server/services/file-change-runtime.ts) 分别报告实际写入结果与历史可用性。文件恢复由 [server/services/revert-transaction-service.ts](server/services/revert-transaction-service.ts) 逐项执行，部分成功保留，消息 COW 在文件恢复完整成功后单独提交。旧持久屏障、管理员解锁及补偿链已退役。本地会话不保留文件历史，也不能恢复文件：`isFileHistoryEnabledForDevice`（`shared/file-change-protocol.ts`）只对远程设备为真，本地请求恢复返回 409 `FILE_HISTORY_DISABLED`。整树快照已不再抓取（本地被文件历史关闭挡住，远程设备未实现）；`workspace.treeSnapshotsEnabled` 是不起作用的兼容字段。
- **叙述者服务拆分**：narrator-service / -session / -executor / -subagent / -context / -prompt / -title / -recovery / -event-handler。
- 其余服务：技能、例程、通知、输出统计、更新检查等，均在 `server/services/` 下。

**叙述者消息存储：** 三层结构：
- `narrator_messages` — 全部消息，`contentJson` 存 SDK content blocks，`parentToolUseId` 关联子代理消息树。
- `narrator_message_refs` — 叙述者-消息 junction table，`seq` 维护顺序，`isCompact` 标记压缩点；fork 时复制共享前缀。
- `narrator_tool_calls` — 工具调用记录，同时承担权限审批职责，无独立 `permission_requests` 表。
- 分页基于 `refs.seq` 游标；**Compact** 通过插入 system 压缩标记消息实现，后续查询从最近 compact 点之后加载。

**数据库：** SQLite 位于 `~/.narrafork/narrafork.db`。主键均为 nanoid 文本 ID。FTS5（trigram tokenizer，支持 CJK）用于叙述者标题和消息全文搜索，触发器同步。

**认证：** 会话令牌是不透明随机串（`nfs_` 前缀），库中 `auth_sessions` 只存其 SHA-256；经 `Authorization: Bearer` 头（HTTP）或 `?token=` 查询参数（WebSocket）传递。滑动续期在服务端延长 `expires_at`，登出 `POST /api/auth/logout` 只吊销当前会话，`users.token_version` 递增吊销该用户全部会话。旧版 HS256 会话 JWT 不再被接受（升级后需重新登录）；`auth.jwtSecret` 仍用于 MFA 挑战令牌和若干 HMAC。首个注册用户自动获得管理员权限。

### 前端（`frontend/`）

```
frontend/
  main.tsx      — i18n + MantineProvider + QueryClient + RouterProvider
  lib/          — 工具库（api、i18n、ws、notification、format 等）
  locales/      — en/ 和 zh-CN/ 翻译 JSON（按功能分命名空间）
  routes/       — TanStack 基于文件的路由（自动代码分割）
  hooks/        — React Query + WebSocket + UI 状态 hooks
  components/   — 按领域分组的组件目录
```

**路由结构：** `__root.tsx`（AppShell 布局）→ 仪表盘、项目、叙述者、管理面板、例程、设置、搜索、登录、许可证。
**Vite 开发代理：** `/api/*` → `localhost:7778`，`/ws/*` → `ws://localhost:7778`。

### API 路由

全部位于 `/api/` 下，路由文件在 `server/routes/`（一个文件一组资源，`new Hono()` + `app.route` 注册）。公开接口：`/api/auth/*`、`/api/health`、`/api/auth/status`；其余均需会话令牌。

**WebSocket：** `/ws/narrator?token=`（订阅模型），`/ws/terminal?terminalId=&token=`（stdin/stdout 管道）

## 代码风格

- **代码检查** — `bun run check` 对全仓执行 `bun lint --quiet .` 和 `bun fmt --check .`。`bun run format` 格式化全仓，单文件用 `bun fmt <file>`。
- **TypeScript 类型检查** — 使用 `bun run typecheck` 或 `bun check --no-script`。不要用裸 `bun check` 做类型检查，它优先运行项目同名脚本。
- 使用 **tab** 缩进，最大行宽 **100** 字符
- 路径别名：`@server/*` → `./server/*`，`@frontend/*` → `./frontend/*`
- 全局使用 ESM（`"type": "module"`）
- `routeTree.gen.ts` 为自动生成文件 — 请勿手动编辑，也无需手动运行 `generate` 命令，开发服务器启动时会自动生成
- ID 生成：使用 `@server/lib/id` 中的 `generateId()`（21 字符）或 `generateShortId()`（8 字符）
- 错误处理：抛出 `@server/lib/errors` 中的 `AppError` 子类 — 全局处理器负责序列化
- 校验：Zod schema 定义在 `server/lib/validators/`（按资源拆分的目录），在路由处理器中解析
- 配置文件位于 `~/.narrafork/settings.json` — 通过 `@server/lib/settings` 的 `settings` 单例访问

## 仓库知识树（`knowledge/`）

`knowledge/` 按主题描述当前代码实际怎么工作，每个节点用锚点指向它依据的代码；约定见 [knowledge/README.md](knowledge/README.md)。工具 `bun scripts/knowledge.ts`：

- **动手前**：`find <词…|路径>` 定位要读的节点（界面叫法、标识符、错误码、文件路径都可以），先读它的「改它时」；跨几块的改动先看 `knowledge/flows/`。标「过期」的节点以代码为准。
- **合并前**：`affected [基线]`（默认 `origin/main`）列出这次改动碰到锚点的节点，在同一个 PR 里按代码核对并更新它们（含 `verified_at`）；它列出的「没有节点覆盖的改动文件」要给合适的节点加锚点或新建节点。
- **提交前**：`check` 必须通过（CI 的 Static checks 也会跑）。
- 知识只以代码为准：`docs/` 和代码注释可能过时，不能照抄进节点。

## 深入文档（按需阅读）

涉及对应领域改动时先读：

- 跑测试/改测试基建、移动被守卫测试引用的文件 → `docs/TESTING.md`
- 发布、changelog、stable 增量包、更新服务器（含个人测试服务器） → `docs/RELEASE.md`
- 构建跨平台可执行文件 → `docs/BUILD.md`
- 新增第三方/非 npm 二进制依赖、改 licenses 页面 → `docs/LICENSES.md`
- 改 API request dump 存储/下载 → `docs/REQUEST_DUMPS.md`
- 改 agent provider 历史构造、图片处理、NUG 网关事件 → `docs/AGENT_PROVIDERS.md`
- 注入机制（服务端把内容放进叙述者对话） → `docs/INJECTION.md`
- 知识库（分级 + 分 tag 双轴授权、写时复制版本、知识图谱链接） → `docs/KNOWLEDGE_BASE.md`
- Bot 模式叙述者（`bot` 聊天房间、`Send({ user })`、监控视图、往群聊扩展） → `docs/BOT_NARRATOR.md`
- OAuth 2.0 + External API v1 接入 → `docs/OPEN_API.md`
- VS Code 插件 → `docs/VSCODE_EXTENSION.md`
- Codex Responses WebSocket → `docs/codex-websocket.md`

其余文档按性质：`docs/plugin-system/` 为插件系统设计与验收记录；`docs/*-DESIGN.md`、`docs/CODEX_CLIENT_RELAY.md`、`docs/DYNAMIC_SPEC_TEAM_TASKS.md`、`docs/PACK.md` 为领域设计；`docs/codex-websocket-ui.md` 为 Codex 开关使用说明；`docs/HANDOUT-agent-control.md` / `docs/TALK-agent-control.md` 为培训讲义；`docs/windows-shell-test-dialogue.md` 为 Windows 适配测试脚本；`docs/task-call-challenges/` 为评测存档，不是产品文档。

> 新增表/路由/校验遵循既有范式：`schema.ts` → `bun run db:generate` → `bun run db:migrate`，FTS5 改 `server/db/fts.ts`，Zod schema 进 `server/lib/validators/`（按资源拆分目录），路由 `new Hono()` + `app.route`。

## 国际化（i18n）

- **支持语言：** 英文（默认回退）+ 简体中文（`zh-CN`），命名空间 JSON 位于 `frontend/locales/{en,zh-CN}/`
- **检测顺序：** localStorage 键 `narrafork_lang` → 浏览器 navigator → 回退 `en`
- **使用方式：** 组件中 `const { t } = useTranslation("namespace")`，插值 `t("key", { param })`
- **添加字符串：** 同时在 `en/*.json` 和 `zh-CN/*.json` 中添加键值，在 JSX 中使用 `t("key")`
