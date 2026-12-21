---
id: git.worktrees
title: 会话 worktree
summary: worktree 资源、创建与删除（唯一删除通道）、叙事线遗留目录。
anchors:
  - server/services/narrator-worktree-service.ts
  - server/services/narrator-worktree-resources.ts
  - server/services/narrator-worktree-resource-store.ts
  - server/services/narrator-worktree-retirement.ts
  - server/services/narrator-worktree-retirement-store.ts
  - server/services/narrator-worktree-retirement-store.test.ts
  - server/services/__tests__/narrator-worktree-removal.test.ts
  - server/services/__tests__/worktree-removal-loss.test.ts
  - server/services/narrator-worktree-retirement-guard.ts
  - server/services/worktree-removal-plan.ts
  - server/services/worktree-removal-decision.ts
  - server/services/worktree-removal-loss.ts
  - server/services/narrator-worktree-journal.ts
  - server/lib/agent/tools/worktree.ts
  - server/routes/narrator-worktrees.ts
  - server/lib/validators/narrator-worktrees.ts
  - server/services/legacy-chapter-resource-cleanup.ts
  - server/services/narrator-worktree-runtime.ts
  - server/services/resource-protection-index.ts
  - server/services/worktree-lifecycle-guard.ts
  - server/services/worktree-resource-metadata-store.ts
  - server/services/worktree-resource-owner.ts
  - shared/narrator-worktrees.ts
  - server/db/resource-protection-index.ts
keywords:
  - narrator_worktree_resources
  - /api/narrators/:id/git/worktrees
  - CreateWorktree
  - AttachWorktree
  - ListWorktrees
  - GetWorktreeOperation
  - WORKTREE_BRANCH_EXISTS
  - WORKTREE_REMOVAL_UNKNOWN_PATH
  - WORKTREE_RESOURCE_BACKEND_UNAVAILABLE
  - GIT_TOO_OLD_FOR_PARTIAL_CLONE
  - RESOURCE_PROTECTED
  - RESOURCE_PROTECTION_UNAVAILABLE
  - git worktree remove
  - linked worktree
  - .worktrees
  - 叙事线遗留
  - worktree 删除
status: draft
verified_at: 4a4c5cf20a10f6b7a0c666cf157d39d53ea4ca56
---
# 会话 worktree

为叙述者创建关联的 git linked worktree，并把它登记为持久「资源」；删除要经过一套带保护检查的流程。HTTP 路由和 Agent 工具共用同一个 `NarratorWorktreeService`（授权、修订号校验、仓库锁、回执一致）。

## 关键规则
- 资源表 `narrator_worktree_resources`：以 `(device_id, worktree_path)` 唯一，状态 `preparing/ready/unknown`，`create_request_id` 记录创建请求；`owner_narrator_id` 在叙述者删除后置空，资源仍保留（`server/db/schema.ts`）。作用域 `scope_kind` 为 unknown/standalone/project，项目被删后 `scope_project_id` 置空而不降级，缺证据就拒绝。PostgreSQL 后端暂无适配，注册表直接抛 503 `WORKTREE_RESOURCE_BACKEND_UNAVAILABLE`（`narrator-worktree-resources.ts`）。
- 路由挂在 `/api/narrators/:id/git/worktrees`（请求体上限 16 KiB）：`POST prepare`、`POST reconcile`、`GET`（列表，游标带 HMAC 签名，快照缓存 60 秒/16 MiB/16 份）、`POST removal/plan`、`POST removal`、`POST`（创建）（`routes/narrator-worktrees.ts`）。
- 创建：先 `prepare` 取得工作区修订，再带唯一 `requestId` 创建；同一 requestId 加同一提案可在断线后重试，结果为 `unknown` 不代表失败，不得换 ID 盲目重试；分支已存在报 `WORKTREE_BRANCH_EXISTS`。未指定目标路径时默认落在仓库根的 `.worktrees/<名>`（该目录是符号链接则拒绝，目录不存在则落在仓库根下的 `nf-worktree-<名>`）（`narrator-worktree-service.ts`，约 1840–1870 行）。创建超时 120 秒，不对创建本身加固，保留仓库自己的检出钩子。
- 本地 Windows 路径：Git 的两种列表输出用正斜杠，而登记目的地、资源表和工作项按本机反斜杠路径逐字查询。`entries()` 在 `-z` 解析、legacy 解析及旧版验真完成后，仅对 local Windows 后端按 `backend.paths.normalize` 统一条目路径（保留大小写）；对账成功回执返回登记时的 `record.destination` 作为 `worktree.path`（回执校验也要求与登记逐字相等）；列表 `search` 的路径匹配同时接受 `/` 与 `\`，不改变分支搜索与 POSIX 文件名中的反斜杠（`narrator-worktree-service.ts:normalizeListedWorktreePaths`、`list`、`reconcile`）。
- `RemoveWorktree` 仅限已切出目标的本机交互主会话和仓库内单个已登记的 ready 检出，不能传强制删除参数。`preview:true` 只读，不授予执行权限，不回传其他会话身份或忽略文件名。实际调用先按服务端计划判定：属于本会话、无占用且无损失时，全部允许模式或精确 full 授权可免逐次人审；需要迁移其他会话等情况不能据此自动执行。首次副作用前和分发 Git 前都复核授权。权限不覆盖资源保护。分支永远保留。
- 非强制回收预检先检查子模块仓库；有 `.gitmodules` 时流式扫描 NUL 分隔的索引记录，只保留 gitlink。若损失测量已要求强制确认，仍走原来的人工确认路径，Agent 不可代确认。`RemoveWorktree` 还会检查未完成团队工作项（包括尚未分配工人的排队项），撤登记时再次原子检查，不能把工作项的目录关联清空。团队自身的收尾流程不受这个额外限制。
- 删除只有一条通道：`NarratorWorktreeService.remove` → `applyGuardedRemoval` 里的 `git worktree remove`，在整个 `server/` 非测试代码中没有其他调用点。先 `removal/plan` 预检，列出阻塞项（主工作区、已锁定、有容器或卷快照在用、依赖会话在运行、依赖无处迁移、依赖枚举无界等，错误码形如 `WORKTREE_REMOVAL_*`）。
- 保护声明是 `narrators.cwd` / `workspace_context.cwd`，不是状态：归档的会话仍占着目录，所以移除时要把它们迁到别处（`relocate`）；终端先于所有者行关闭（`onDelete: restrict`），后台任务先取消并确认停止才动 git（`narrator-worktree-retirement.ts` 文件头）。
- 终端预检与 `terminal-service.ts:cleanupForWorktree` 使用同一套分页扫描：只计本机的登记及目录内终端，排除同路径远程终端；复核数量变化就拒绝。终端从本机启动到登记受 workspace admission 保护，不能在预留后抢占目录。
- `worktree-removal-loss.ts` 流式核查 Git 索引与状态，未提交、忽略项和隐藏索引项分开计数；后两项需要单独确认。游离提交仍按真实历史计数。计划摘要绑定仓库、路径、工作区版本、登记世代、依赖、关联数据、Git 路径/状态以及待丢弃文件的版本信息（设备、inode、模式、大小和纳秒级修改与状态变更时间）；同路径原地改写也会使确认失效。审计逐批等待文件元数据，不读取文件正文。摘要不是授权令牌。清单截断或无法证明目录状态时不进入仅撤记录模式。
- 稀疏检出中，`skip-worktree`（`S` / `s`）路径确认不存在时也计入隐藏项，允许用户确认后删除。缺失标记参与摘要，文件重新出现会使旧确认失效。访问失败、根目录消失或文件类型不明不能视为缺失。
- 预检、锁内与最终保护检查共用路径语义：对核实过的独立 Git 工作树，严格祖先会话不占用；同目录、子目录、别名、其他登记及回执仍受保护。仅首次检查能排除本登记和逐个匹配的待迁移会话，最终保护仅排除同次退役记录与自己的创建回执。通用资源的双向重叠规则不变。
- 撤登记事务把关联数据写进 `narrator_worktree_retirements`（prepared → dispatching → git_removed）。确定未分发或可证明原检出完整时恢复原登记、端口、布局和工作项关联；证据冲突或收尾失败保留记录。`POST removal/reconcile` 在同仓锁内逐条核验恢复或补齐收尾，不会重新执行删除。历史 unknown 需创建回执、主体、当前分支及历史验证；`GetWorktreeOperation` 仍只对账创建。
- 对账时，精确 `full` 规则可依据同一设备、同仓、同路径的原 `ready` 登记快照完成恢复或收尾，不要求已撤销的实时登记仍在。`prepared` 证明 Git 没有启动，只复核检出身份，保留中断后的编辑；`dispatching` 仍需严格核对损失证据；`git_removed` 只能补收尾。下一次删除必须重新预检。
- 删除授权摘要随创建请求、归属修订、Git 检出身份、工作区与损失变化失效，旧 HTTP 请求缺摘要不执行有副作用的操作。普通自动清理还需本次会话、操作者和当前分支与创建回执一致。团队项使用独立版本绑定；隔离项的取消、锁释放、事件和退役记录的最终清理在同一事务提交。
- 既不在 git 列表、也没有登记过的路径，只有位于 `<仓库根>/.worktrees/` 下才能进入删除流程，否则 `WORKTREE_REMOVAL_UNKNOWN_PATH`（`narrator-worktree-service.ts` 约 1360–1380 行）。叙事线时代遗留在 `.worktrees/` 下的目录没有记录；任何自动清理逻辑都不应删除它们，状态/树快照也把 `.worktrees` 排除在外（`worktree-tree-snapshot.ts:WORKTREES_DIR_NAME`）。本节后半「不应自动清理」来自项目约定，代码里只确认了删除必须由显式请求触发。
- 需要隔离的 git 命令都带加固配置，见 [外部进程加固](../security/hardening.md)；`hardenedConfig` 对除 `worktree add` 外的命令生效。本机 git 未确认支持 `GIT_NO_LAZY_FETCH` 时，部分克隆或配了 promisor 的仓库在任何读对象命令（含 `worktree add`）之前被拒，`GIT_TOO_OLD_FOR_PARTIAL_CLONE`：创建在 `prepare`/校验分支阶段就失败，不分发、不登记资源、不留目录或分支（登记后、`worktree add` spawn 前才出现的 promisor 也按未分发处理）；删除预检对 git 列出的 worktree（含 prune）以阻塞项 `GIT_TOO_OLD_FOR_PARTIAL_CLONE` 拒绝；对账查不清时 unknown 结果带这个错误码；列表照常（提交时间为空）。提示文案同时覆盖「git 太旧：升级后重启 NarraFork（unsupported 结论按进程缓存）」与「探测没结论：退避后自动重试」两种情况。前端按错误码显示 `errors.json` 的译文（`worktree-flow.ts` 的 `errorCode`、`WorktreeRemovalDialog` 回落到 `errors` 命名空间）。
- 创建回执用 journal 持久化，单条记录上限 32 KiB；未知、畸形或矛盾的证据一律按「有资源效果」保护（`narrator-worktree-journal.ts:worktreeReceiptHasResourceEffect`）。

- 资源 id 是 `sha256(JSON[deviceId, worktreePath])`（`narrator-worktree-resource-store.ts:worktreeResourceId`）；注册表经注入的 admission 提交，生产环境必须提供生命周期准入，没有隐式清理接口。`worktree-resource-owner.ts:resolveWorktreeResourceOwner` 把所有者选择器解析为 worktreeResource / legacyNarrator / legacyStandalone，缺失或混用选择器（`OWNER_SELECTOR_INVALID`/`OWNER_SELECTOR_MIXED`）一律报错，不退回旧所有者；终端服务按它判断归属。
- 生命周期保护（`worktree-lifecycle-guard.ts`）：删除前预留目标，同时检查新工作目录的准入声明；声明冲突报 409 `RESOURCE_PROTECTED`，无法完整验证报 409 `RESOURCE_PROTECTION_UNAVAILABLE`，不放行。检查预算 256 KiB、5 秒、128 个目标；删除只在被删目录包含声明时才冲突，新 cwd 在被删目录之上不算被删。声明索引在 `resource-protection-index.ts`（SQLite 索引加回执目录，启动时 `startProtectionIndexMaintenance` 后台维护，`db/resource-protection-index.ts` 负责启动期初始化）。索引的读取（进度行、候选路径、脏源、源表事实）都经读 Worker（`readNativeRows`，`worker-required`，超时取检查剩余预算），按 16 条一批取事实；检查前后比较各来源的修订号，检查期间数据变了就抛错。`inspect` 把读失败、清单不完整、数据中途变化都归为 `unavailable`，即 409 `RESOURCE_PROTECTION_UNAVAILABLE`。删项目时 `withProjectRetirement` 查是否还有该项目作用域的 worktree 资源，也在读 Worker 上执行。
- 运行时装配：`narrator-worktree-runtime.ts` 导出带主体授权的 `narratorWorktreeService` 单例与 `narratorWorktreePrincipalForTool`，HTTP 路由与 Agent 工具共用；跨设备目标要求运行时代数一致。
- 叙事线遗留：`legacy-chapter-resource-cleanup.ts:retireLegacyChapterResources` 启动时后台一次（`main.ts`），按 200 条一批停掉无 worktree 资源归属的容器、释放端口、删除无人可达的终端布局与卷快照应用行；它清理的是运行时行，不碰 `.worktrees/` 下的目录。
- `worktree-resource-metadata-store.ts`（配置、终端、容器、端口、布局五类动作，请求 16 KiB、摘要 256 KiB、每页 128）目前只有测试引用，没有生产调用点。
- 分叉：`shared/fork-worktree-source.ts` 定义 `workspace`/`commit` 两种来源，`fork-narrator` 工具把它作为参数枚举。

## 从哪读起
- `server/services/narrator-worktree-service.ts:NarratorWorktreeService`：create / remove / planRemoval / list。
- `server/services/narrator-worktree-retirement.ts`：移除时对会话、终端、容器的副作用。
- 测试：`narrator-worktree-service.test.ts`、`narrator-worktree-resources.test.ts`、`narrator-worktree-storage.test.ts`、`__tests__/narrator-worktree-partial-clone.test.ts`（老 git 上的部分克隆）。

## 改它时
- 加一种声明 worktree/目录的新资源（容器、终端、任务会话等）：必须进 `worktree-lifecycle-guard.ts` 的声明检查与 `resource-protection-index.ts` 的来源表，否则删除流程看不到它；测试 `worktree-lifecycle-guard.test.ts`、`worktree-lifecycle-guard.integration.test.ts`、`narrator-worktree-removal.test.ts`。
- 新增删除入口不被允许：`git worktree remove` 只能出现在 `applyGuardedRemoval`，改动前先搜全仓；测试 `narrator-worktree-service.test.ts`、`narrator-worktree-storage.test.ts`。
- 加一种阻塞项：错误码用 `WORKTREE_REMOVAL_*` 前缀并同时进 `removal/plan` 与真正执行的复核；加路由要同步 `lib/validators/narrator-worktrees.ts`、`shared/narrator-worktrees.ts` 与 Agent 工具 `lib/agent/tools/worktree.ts`。
- 不变量：叙事线遗留目录不得被任何自动清理删除；缺证据一律保护；创建回执未知不等于失败。

## 相关
- [git 服务与状态](service-status.md)
- [访问控制](../security/acl.md)
