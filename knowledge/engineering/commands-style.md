---
id: engineering.commands-style
title: 开发命令与代码规范
summary: package.json 里的 bun 命令、开发端口、Bun 原生静态与类型检查、路径别名、CI 静态检查。
anchors:
  - package.json
  - bunfig.toml
  - tests/scripts/bun-format.test.ts
  - tsconfig.json
  - server/dev-all.ts
  - tests/server/dev-all.test.ts
  - server/lib/dev-app-url.ts
  - .github/workflows/ci.yml
keywords:
  - bun run dev
  - dev:all
  - dev:cold
  - dev:frontend
  - bun run start
  - start:dev
  - typecheck
  - bun run check
  - check:tokens
  - i18n:check
  - bun lint
  - bun fmt
  - bun check
  - bunx
  - npx
  - 路径别名
  - @server
  - @frontend
  - @shared
  - DEV_ALL_BACKEND_PORT
  - VITE_PORT
  - 7778
  - 41221
  - static-checks
status: draft
verified_at: e975a8c1596a458638c7c233efe4a51706369f95
---
# 开发命令与代码规范

所有脚本都通过 `bun run`/`bunx` 执行（`packageManager` 为 bun 1.5.0，CI 用同一版本）。

## 关键规则
- 开发：`bun run dev:all`（`server/dev-all.ts`）同时起后端和 Vite；后端固定端口 7778（`server/lib/dev-app-url.ts:DEV_ALL_BACKEND_PORT`），Vite 默认 41221（`DEFAULT_DEV_FRONTEND_PORT`，可用 `VITE_PORT` 改），打开的是 Vite 地址。`dev:cold` 不带 `--hot`。
- 单独起：`bun run dev`（迁移 + `PORT=7778 bun run --hot server/index.ts`）、`bun run dev:frontend`（Vite）。`bun run start` = `dev-all.ts --production`（用冻结的本地运行时），`start:dev` 在此基础上加 `--frontend-dev --cold`（源码后端不热更新，后端改动需手动重启；Vite 仍热更新）。
- `bun run check` 依次执行 `bun lint --quiet .` 和 `bun fmt --check .`，检查全仓，无需 Git 基线。CI 的 static-checks 还跑 SQLite 迁移资产检查、`check:tokens`、`i18n:check` 和 `bun scripts/knowledge.ts check`。执行器和插件专项工作流直接把各自的路径列表传给 `bun lint --quiet` 和 `bun fmt --check`。
- `bun run format` 执行 `bun fmt .`，只格式化单个文件用 `bun fmt <文件>`。`bunfig.toml` 配置 Tab 缩进、行宽 100 和导入排序。Markdown 与工作流 YAML 不进格式检查；归档评测 JSON 和锁定摘要的模型词库用两空格、逐项换行，保留原始字节。从上游搬来的 `.agents/skills/pstack/skills/` 不进 lint 和格式检查。
- `bun run typecheck` 使用 `bun check --no-script`，避免命中同名 `check` 脚本。CI 在前端构建生成路由树、安装 VS Code 扩展类型依赖后执行。
- 路径别名（`tsconfig.json`）：`@server/*`、`@frontend/*`、`@shared/*`；Vite 里 `@frontend`、`@shared` 同样配置。TS 为 strict + `isolatedModules`，tsconfig 覆盖 server、frontend、shared、tests、update-server。
- 执行器协议生成：`executor:protocol`（`scripts/generate-executor-protocol.ts`，需要 gofmt）从 `shared/executor-protocol/` 生成 `executor/internal/protocol/*_gen.go`，`--check` 只检查是否过期（executor 工作流里跑）。
- 数据库迁移命令：`db:generate`（`scripts/generate-sqlite-migrations.ts`）、`db:migrate`（`server/db/migrate.ts`），PG 侧 `db:generate:pg / db:check:pg / db:baseline:pg / db:resume:pg` 都走 `scripts/postgres-migrations.ts`；CI 里 `scripts/check-sqlite-migration-assets.ts` 校验迁移资产。
- 仓库约定“用 `bunx` 不用 `npx`”：没有守卫测试，也没有脚本或 CI 检查强制，只是约定。

## 从哪读起
- `package.json:scripts`：全部入口命令。
- `server/dev-all.ts`：`--production`、`--frontend-dev`、`--cold`、`--runtime` 的组合与子进程管理。
- `.github/workflows/ci.yml`：CI 实际执行的检查顺序。

## 改它时
- 新增 package.json 脚本：想让 CI 跑它，要改 `.github/workflows/ci.yml`，并同步 `tests/scripts/ci-workflow.test.ts`（它逐步断言 static-checks 含迁移资产检查、`bun run check`、i18n:check、`bun scripts/knowledge.ts check` 且这些步骤无 `if` 条件；check:tokens 在测试里未见断言，类型检查在前端构建之后）。
- 新增颜色：前端颜色字面量只能来自 `frontend/styles/tokens.css`（第三方色板另有登记的白名单模块），否则 `bun run check:tokens`（`scripts/check-style-tokens.ts`）失败；新增文案要 `en` 与 `zh-CN` 同时加，`bun run i18n:check`（`server/scripts/check-i18n.ts`）会拦。
- 新增路径别名：`tsconfig.json`、`frontend/vite.config.ts` 都要配。
- 改开发端口：`server/lib/dev-app-url.ts` 的常量与 `package.json` 的 `dev` 脚本（`PORT=7778`）是两处独立的写法，要一起改；`tests/server/lib/dev-app-url.test.ts` 守着前者。
- 不能破：`bun run start` 跑的是冻结的本地运行时（`build-runtime.ts`），不是源码热重载；`start:dev` 才是源码后端 + Vite。

## 相关
- [测试](testing.md)
- [构建与打包](build.md)
