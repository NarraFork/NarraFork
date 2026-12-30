---
id: engineering.testing
title: 测试
summary: bun test 与 --isolate、全局 preload 隔离、CI 四分片、守卫测试、浏览器测试。
anchors:
  - package.json
  - bunfig.toml
  - tests/preload.ts
  - tests/linkedom-mantine.ts
  - scripts/run-ci-tests.ts
  - scripts/test-database-regression.ts
  - tests/scripts/test-database-regression.test.ts
  - scripts/test-files.ts
  - tests/scripts/test-files.test.ts
  - tests/scripts/bun-format.test.ts
  - scripts/refresh-test-timings.ts
  - tests/scripts/refresh-test-timings.test.ts
  - .github/workflows/ci.yml
  - tests/scripts/ci-workflow.test.ts
  - scripts/ci-native-diagnostics.ts
  - scripts/ci-stage.ts
  - scripts/summarize-ci-tests.py
  - tests/scripts/ci-summary.test.ts
  - server/services/__tests__/run-registration-identity.test.ts
  - server/db/sqlite-dialect-inventory.guard.test.ts
  - server/services/__tests__/file-worker-database.ts
  - server/services/__tests__/narrator-worker-fixture.ts
  - frontend/components/narrator/spec/SpecImportBanner.test.tsx
  - frontend/components/plugins/plugin-overlay.browser.test.ts
keywords:
  - bun test
  - --isolate
  - test:fast
  - bunfig.toml
  - preload.ts
  - NARRAFORK_TEST
  - NF_TEST_CHROMIUM_PATH
  - run-ci-tests
  - test-timings.json
  - shard
  - CI Gate
  - junit
  - NF_CI_STAGE_DIR
  - ci-stage
  - GITHUB_STEP_SUMMARY
  - puppeteer-core
  - *.browser.test.ts
  - *.guard.test.ts
  - sqlite-template
  - narrafork-test-
  - HTMLElement.prototype
status: draft
verified_at: e975a8c1596a458638c7c233efe4a51706369f95
---
# 测试

测试用 `bun:test`，文件与源码并排（`*.test.ts(x)`），跨模块的放 `tests/`（`tests/frontend`、`tests/server`、`tests/shared`、`tests/scripts`、`tests/db`、`tests/remote-access`）。

## 关键规则
- 复用 CI 只有收到发布目标的完整 `checkout-ref` 才在构建前检查目标自身的静态资源声明。普通 PR 和分支构建不执行此步骤。历史目标必须同时声明同名准备命令、脚本与版本清单，脚本失败则停止；不复用其他版本的资源。
- 数据库回归脚本 `classifyRunOutcome` 将 Bun 1.5 在导入失败等情况下生成的无行号、无类名的 `(unhandled error)` 失败项记为 `crash`，保留诊断；同名但有位置的真实测试仍计作 `fail`。
- `bun run test` = `bun test --isolate`（`package.json`）；`test:fast` 不隔离。CI 一律带 `--isolate`。`bun test` 不进以点开头的目录，`.agents/` 里的测试不会跑。`bunfig.toml` 用 `[test].preload = ["./tests/preload.ts"]` 加载测试隔离夹具；文件之间的隔离由 CLI 参数控制。`bunfig.toml`（根目录）不设 `[install].registry`，`vscode-extension/` 没有 bunfig：Dependabot 在仓库检出里跑 `bun install`，提交进来的镜像会被写进 `bun.lock`。本地要用 npmmirror 放 `~/.bunfig.toml` 或 `BUN_CONFIG_REGISTRY`；镜像生效时改依赖会把每条都写成镜像 tarball URL，改依赖时临时用 `BUN_CONFIG_REGISTRY=https://registry.npmjs.org`。`ci-workflow.test.ts` 断言两处都没有提交 registry、`bun.lock` 不含 npmmirror/npmjs tarball URL。单文件通过、混跑失败时先加 `--isolate` 复跑（`docs/TESTING.md` 称原因是共享模块级原型被测试改写；这一因果未核实，仓库内确有多处测试改 `HTMLElement.prototype`）。
- `tests/preload.ts` 在每个测试进程里：创建临时 HOME/`NARRAFORK_HOME`（`narrafork-test-*`），拒绝指向真实 `~/.narrafork`，设置 `NARRAFORK_TEST=1`，从预迁移的 SQLite 模板播种数据库（`tests/sqlite-template.ts`），并在 `beforeEach/afterEach` 里把 `settings` 单例恢复到预载快照；预载时关掉 `requestEvidence.ringEnabled` 和 `workspace.localExecutor`（后者免得建本地终端的测试拉起真的本机执行器进程），需要的测试自己打开。`tests/preload-isolation.test.ts` 校验这件事，CI 先单独跑它。
- CI（`.github/workflows/ci.yml`）：static-checks（含知识树检查 `bun scripts/knowledge.ts check`）、build（前端构建 + bun check --no-script + 远程前端构建，产物上传）、tests 四分片（`matrix.shard: [1..4]`）、最后 CI Gate。分片入口 `bun scripts/run-ci-tests.ts --isolate --only-failures --shard=N/4 --parallel=2 --timings=… --update-timings --reporter=junit`；`run-ci-tests.ts:buildNativeTestCommand` 只接受这组固定参数；计时文件 `.github/test-timings.json` 仅作调度提示，bun 仍自行发现全部测试文件；它不会自动更新，缺提示的新文件不按耗时均衡，积累多了某个分片会明显变慢（曾只覆盖 3324 个文件里的 1993 个，最慢分片比最快的多一倍）。刷新：`bun scripts/refresh-test-timings.ts [--run <id>…]` 下载每次 CI 运行四个分片的 `ci-test-results-N` artifact（每片的 `ci-test-timings.json` 恰好是它跑过的文件），校验四片齐全、互不重叠、符合 runner 的校验和 512 KiB 上限后合并（`mergeShardTimings`），再按文件对跑过它的各次运行取平均（`averageRunTimings`），按路径排序写回；默认取推送到 main 的最近三次成功 CI（`event=push`，fork 上名为 main 的 PR 分支不算）。单次运行不够：曾有一次提示四片均为约 1290s，实际第 4 片因 runner 慢跑了 1953s。
- 测试作业的系统依赖：zstd/podman/git/acl/python3 是 runner 镜像自带的，只在缺了才走 apt（依次换三个签名镜像源），不跑 `apt update`；ripgrep 从上游固定版本（14.1.1 musl）下载，按写死的 SHA-256 校验后装到 `/usr/local/bin`（原来每片都 apt update，常态十几秒、镜像慢时上百秒）。之后拉 `postgres:17-alpine` 镜像，并安装固定版本 Chrome（146.0.7680.31）到 `NF_TEST_CHROMIUM_PATH`；`tests/scripts/ci-workflow.test.ts` 本身断言工作流的权限、动作 pin、各步骤顺序。
- 浏览器测试：`*.browser.test.ts(x)` 用 `puppeteer-core` + `Bun.build` 打包 `*.browser-fixture.tsx`，在真实 Chrome 中跑（当前约 70 个，例如 `frontend/components/narrator/composer/NarratorComposer.browser.test.ts`）；Chrome 路径取 `NF_TEST_CHROMIUM_PATH`，不存在则 `beforeAll` 抛错。
- 守卫测试：用 `readFileSync` 读源码文本或枚举目录来保证“某个结构不变量”，命名多为 `*.guard.test.ts`（当前约 30 个，如 `vlist-isolation.guard.test.ts`、`zero-dom-measure.guard.test.ts`、`server/lib/compiled-worker.guard.test.ts`）。它们以字符串引用文件路径，移动/重命名被引用的源文件后类型检查与构建都不会报错，必须全仓搜索旧路径。
- 轻量 UI 的夹具要 mock 实际新出口：runtime 读取用 `api.getRuntimeSettings` 或播种 `runtimeSettingsQueryOptions().queryKey`（含当前非秘密认证代际的 `settings-runtime` key），不是旧 `[settings]`；UI prefs 用 `/user-preferences/ui`/`getUIPreferences` 与 `[user-preferences, ui, userId, authGeneration]`。先建立测试凭据并通过当前代际的 auth/me 或登录结果确认身份，再播种对应缓存；不得把原始令牌写进 queryKey 或测试快照。typed RuntimeSettings 包括 revision、outline、requestEvidence 和三态 readiness；不要靠旧完整缓存或匿名身份让开关/授权测试假绿（Spec/outline/插件浮层夹具共用该契约）。
- absolute deadline 测试不能等一个合法地不会出现的 model pass：`run-registration-identity.test.ts` 的 200ms deadline 可能在 Worker 准备阶段已到期，deadline 分支等 terminal 后断言持久 binding 与 timedOut；只有 caller cancellation 分支才等 fake executor 开始。fake executor 等 abort 前先检查 `signal.aborted`，已发生的事件不会向迟注册 listener 重放。保持原 200ms 与测试 5 秒上限，不以延长 deadline/超时掩盖竞态。
- 读 Worker 测试要用文件库：`worker-required` 读在 `:memory:` 库或事务内直接抛 `DB_READ_UNSUPPORTED`（`server/db/worker-read.ts:inlineReason`），所以夹具用临时目录下的 WAL 文件库（`__tests__/file-worker-database.ts:openFileWorkerDatabase`、`narrator-worker-fixture.ts:getNarratorWorkerTestDb`）。
- 文件数据库夹具关闭时先等待读 Worker 退出，再 `sqlite.close(true)` 立即释放准备语句；否则默认延迟关闭可让 Windows 的 WAL 文件保持占用。目录清理仍必须成功，不能用吞掉 `EBUSY` 来代替资源释放（`narrator-worker-fixture.ts`）。
- Bun 1.5 的 `.rejects` / `.resolves` 断言返回 Promise，测试须 `await` 或返回断言。旧版嵌套等待可能卡住复用的读 Worker，现有 Worker 测试仍先等操作结算再同步断言，用 `settleWorkerRead(...).result()`（`file-worker-database.ts`）或 `captureWorkerRejection` / `captureWorkerRejectionThrower`（`narrator-worker-fixture.ts`）。等待 Worker 读之后才发生的事件时，轮询必须让出宏任务（如 `setTimeout`），只 `await Promise.resolve()` 的循环会永远空转（`workspace-title.test.ts:modelCalled`）。
- SQLite 方言守卫按具体源登记，而非放宽整个模块：[选路历史](../agent/usage.md)在 `sqlite-dialect-inventory.guard.test.ts` 仅为 `server/services/model-routing-history.ts` 登记 `json1`，PG 路径另行验证并提取相同的 `modelRoute` 字段。单会话 Spec 的 JSON1 `json_extract/json_set` 已在 `sqlite-dialect-inventory.guard.test.ts` 为 `server/routes/user-preferences.ts` 精确登记 `handle/json1`。PG 的等价 JSON 点读/原位写仍待 port，不能为过测试退回拉取全部历史 layout map。
- Canvas 待答快照、公开回执识别及截断前的导出投影按使用点登记 JSON1；快照的共享筛选条件用 `COLLATE BINARY` 精确比对受派人、来源和状态。方言登记不豁免 Worker、行数和字节上限。
- 历史详情的 SQLite `indexHint/json1` 仅登记 `narrator-history-detail.ts`。`PG_INTEGRATION=1` 启用 `display-page-reader.pg.test.ts` 和 `narrator-history-detail.pg.test.ts` 的临时 PostgreSQL 真实读取、预算与撤权回归。
- 待办首题短标题在 `server/services/human-attention-service.ts` 用 JSON1 从有大小上限的 `summary_json` 投影，对应清单只登记 `json1`。`human-attention-service.test.ts` 覆盖 Worker 查询不拉取完整工具输入。
- 完整性检查的 `SQLITE_CORRUPT` / `SQLITE_NOTADB` 判断集中在 `server/db/integrity-protocol.ts:isIntegrityCorruption`；方言清单为该模块登记 `errorCode`，检查进程和数据库重试告警复用同一判断。
- Recall 授权查询的 SQLite 能力只在 `server/services/search/recall-authority.ts` 逐项登记 `drizzleDialect` / `handle`；读取经 `worker-required`，不得退回主线程。会话发现及实时授权另有 SQLite 与 PostgreSQL 契约测试（见[全文搜索](../data/search.md)）。
- 数据库相关测试默认走 SQLite；PG 迁移基线有专门测试（`tests/db/pg-*.test.ts`）。

## 从哪读起
- `scripts/test-files.ts`：本地精确复跑 `bun scripts/test-files.ts <清单>`。要求 Bun ≥ 1.5.0，校验并去重仓库相对的现存 `*.test.ts(x)`；旧版、空清单或任一无效路径以 2 退出。仅将独立临时清单交给 `bun test --isolate --files-from=…`，透传测试退出码，最后清理副本。`tests/scripts/test-files.test.ts` 用独立小仓库验证，不接入 CI 分片入口。
- `tests/preload.ts`、`tests/sqlite-template.ts`：测试环境隔离。
- `scripts/run-ci-tests.ts`：CI 如何调用 bun test、输出/超时上限（30 分钟、64MB）。
- 分片诊断：`run-ci-tests.ts` 经 `scripts/ci-native-diagnostics.ts` 把子进程启动/退出、静默与心跳（静默 60s、心跳 120s）和进程资源采样写进 `artifacts/native-tests*-diagnostics.jsonl`（单文件 256KB 上限）；远程访问浏览器集成测试经 `scripts/ci-stage.ts` 把各阶段（Go peer 构建、Chromium、WebRTC 连接、登录等）的起止写进 `NF_CI_STAGE_DIR` 下的 `ci-stage*.jsonl`（32KB 上限）。分片失败或被取消时，`scripts/summarize-ci-tests.py` 读 JUnit（8MB 上限、拒绝 DTD）和这些 JSONL，把最多 12 条失败（标出超时）写进 GitHub 步骤摘要，不复制测试输出；这些文件随测试报告一起上传（`tests/scripts/ci-summary.test.ts`、`tests/remote-access/ci-stage.test.ts`）。
- `tests/scripts/ci-workflow.test.ts`：CI 契约。
- `docs/TESTING.md`：补充背景（仅线索，以代码为准）。

## 改它时
- `tests/linkedom-mantine.ts` 仅在 `.test.tsx` 补齐 Mantine 10 和 Floating UI 所需的 `:modal`、`HTMLAnchorElement` 与 `navigator.platform`，测试文件结束后还原。模拟 DOM 不能替代真实浏览器的浮层焦点、Escape 和布局检查。
- 移动或改名被守卫测试用 `readFileSync` / 目录枚举引用的源文件后，必须全仓搜索旧路径字符串：类型检查和构建都不会报错，只有对应 `*.guard.test.ts` 失败。
- 改 CI 工作流（作业、权限、动作 pin、分片、Chrome 版本、步骤顺序）要同步 `tests/scripts/ci-workflow.test.ts`，它按字符串/结构断言这些；CI 的测试命令参数只允许 `run-ci-tests.ts:buildNativeTestCommand` 认的那一组，加 `--timeout`、重试或改 reporter 路径会被 `ci-workflow.test.ts` / `run-ci-tests` 相关测试拒绝。
- 改测试环境隔离（HOME、`NARRAFORK_HOME`、settings 快照恢复）动 `tests/preload.ts`，由 `tests/preload-isolation.test.ts` 校验；改库结构时测试库模板会按 `tests/sqlite-template.ts:sqliteTemplateKey` 自动失效重建。
- 新增浏览器测试：文件名 `*.browser.test.ts(x)` + `*.browser-fixture.tsx`，需要 `NF_TEST_CHROMIUM_PATH` 指向 Chrome，没有则 `beforeAll` 抛错。
- 本地只跑与改动相关的文件并带 `--isolate`，不要本地跑全量（CLAUDE.md）；全量以 CI 为准。

## 相关
- [开发命令与代码规范](commands-style.md)
- [发布与更新](release.md)：发布流程也依赖整条 CI。
