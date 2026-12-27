---
id: agent.tools.admin
title: 管理工具
summary: 让会话管理 NarraFork 自身的工具：各类 *Admin、ModelRouting、插件安装，管理员门槛与写入审批，以及引导设置叙述者。
anchors:
  - server/lib/agent/tools/narrafork-admin.ts
  - server/lib/agent/tools/model-routing.ts
  - server/lib/agent/tools/model-routing-actions.ts
  - server/lib/agent/tools/__tests__/model-routing.test.ts
  - server/lib/agent/tools/__tests__/narrafork-admin-secrets.test.ts
  - server/lib/agent/tools/__tests__/narrafork-admin-memory.test.ts
  - server/services/model-routing.ts
  - server/services/model-routing-history.ts
  - server/lib/settings/model-routing-grants.ts
  - server/services/tool-final-start-authorization.ts
  - server/services/narrator-permission.ts#resolvePermissionDecision
  - server/lib/agent/tools/mcp-admin.ts
  - server/lib/agent/tools/hook-admin.ts
  - server/lib/agent/tools/knowledge-admin.ts
  - server/lib/agent/tools/knowledge-actions.ts
  - server/lib/agent/tools/scheduled-task-admin.ts
  - server/lib/agent/tools/plugin-install.ts
  - server/lib/agent/tools/admin-common.ts
  - server/lib/agent/tools/setup-kind.ts
  - server/services/tool-load-markers.ts
keywords:
  - NarraForkAdmin
  - ModelRouting
  - model_routing
  - isModelRoutingReadAction
  - isModelRoutingWriteAction
  - ModelRouting.history
  - McpAdmin
  - HookAdmin
  - ScheduledTaskAdmin
  - KnowledgeAdmin
  - PluginInstall
  - ADMIN_ONLY_LOAD_TOOLS
  - isAdminToolExecutionAllowed
  - ***MASKED***
  - permissionRuleAutoApprove
  - setup 叙述者
  - 引导设置
  - restricted to administrators
status: draft
verified_at: 71ff79239ba78deead4e640c4f8723154e92f237
---
# 管理工具

管理类可选工具包括 `NarraForkAdmin`（设置）、`ModelRouting`（自动选源）、`McpAdmin`、`HookAdmin`、`ScheduledTaskAdmin`、`KnowledgeAdmin`（知识库结构与 ACL）、`PluginInstall`。它们改的是特权状态，所以有三道闸。

## 关键规则
- 加载闸：这些名字（以及 `ComputerUse`）在 `tool-load-markers.ts:ADMIN_ONLY_LOAD_TOOLS`，非管理员不能加载（`tool-loading-service.ts`）。
- 执行闸：每次执行前 `tool-executor.ts` 调 `isAdminToolExecutionAllowed` 重查调用用户的当前角色，非管理员（含他人加载后继续用）得「restricted to administrators」。`NarraForkAdmin` 自身不再查角色，靠这道闸；`McpAdmin`、`HookAdmin`、`ScheduledTaskAdmin`、`PluginInstall` 在写动作前还会自查 `admin-common.ts:isAdminUser`（`PluginInstall` 用同样实现的 `plugin-install.ts:defaultIsAdminUser`；都在读 Worker 上查 `users.role`，`worker-required`、30s 超时，读失败即抛错，不回主线程），`KnowledgeAdmin` 查 `knowledgeAcl` 的 `isAdmin`。
- 写入审批：除 `ModelRouting` 由权限层统一审批外，写动作先 `ctx.requestPermission`（`admin-common.ts:requestWritePermission`），被拒或危险反思未决即返回错误；读动作（list/get 等）直接执行。`KnowledgeAdmin` 的写动作还在 `narrator-permission.ts` 被归为危险，bypass 模式下也触发危险反思；读写动作划分的唯一来源是 `knowledge-actions.ts`。
- `NarraForkAdmin` 的 `memory_report` 是读动作：测量服务进程内存用在哪，返回摘要，把完整数据写进工具输出临时目录（[内存诊断](../../platform/memory-diagnostics.md)）。工具内不另外申请审批，所以管理员的「全部允许」会话直接执行。
- `NarraForkAdmin`：get_settings / get_setting / update_settings / reset_setting / memory_report。读到的凭据键（`*secret`、`*apiKey`、`*token`、`*password`、敏感请求头等）与 URL 内嵌凭据一律替换为 `***MASKED***`；写回掩码值表示保留已存值，掩码对应的已存值不存在则报错。更新是深度合并，写 `mcpServers` 数组时按 id 做补丁式合并。
- `NarraForkAdmin` 的 `mutatesAgentField` 拒绝写入或重置 `agent.permissionRuleAutoApprove`、`agent.computerUse`（[桌面控制](computer-use.md)的开关与程序路径）、`agent.modelRouting`、`agent.modelRoutingGrants`，包括子路径及整体重置或替换 `agent`。规则本身使用 `ModelRouting`；个人授权只能由管理员本人在设置页修改，通用设置工具也不返回授权名单。
- `ModelRouting` 是管理员按需加载的[例程](../../automation/routines.md)，工具体在执行时再次查角色。参数不接受会话 ID、`stickyProvider` 或凭据。
  - `list` 走 [options Worker](../model-catalog/sourcing.md)，仅列 auto，每页 25；`explain` 只看当前会话选择及其已有观测，缺失的原因不补算。
  - `history` 从[持久请求明细](../usage.md)按记账时间查询当前会话，不含子会话或 fork。只能传带时区的 `from/to`、`limit` 和续页 `cursor`；仅 `reply` 能证明关联了已存回复。
  - `get` 查规则，带 `modelId` 可看来源及未来决策；`preview` 只试算。投影按白名单返回，不给账号、凭据或撤销前值。
  - `set/reset/undo` 默认逐次审批；仅管理员本人在应用内的输入驱动、且允许写入的主会话可用[个人预授权](../../security/tool-permissions/flow.md)，不用于代理唤醒、恢复续跑、IM 消息、子代理、Bot、定时或反思运行，外部会话禁止写。两种授权都共用[选路设置服务](../../platform/settings.md)的修订校验，锁内再检查执行权限。`undo` 还须准确匹配 `undoTarget` 的范围及模型。冲突应重新读取，不盲重试。
- `agent.permissionRuleAutoApprove` 只允许管理员在设置页由人改。危险反思档位（`agent.dangerReflectionLevel`）没有这道限制，而打开它也会让「全部允许」会话的规则申请改由严格反思审批（见 [规则与执行策略](../../security/tool-permissions/rules.md)）。
- `McpAdmin`：list/add/remove/connect/disconnect/refresh/test；传输为 stdio、streamable-http、sse。env 与 headers 的值从不回显，只列键名；`test` 也要审批；加载模式用 `mode`；旧参数 `enabled` 不再告诉模型但仍照收，与 `mode` 冲突时拒绝。
- `HookAdmin`：list/get/create/update/delete；事件 PreToolUse、PostToolUse、Stop、Attention、AttentionResolved，类型 command（任意 shell）或 http；超时 1 到 600 秒；创建经 `createHookSchema` 校验。输出里 headers 不带值。
- `ScheduledTaskAdmin`：list/get/create/update/toggle/run/delete/runs，面向全部定时任务；`run` 立即手动触发一次，也要审批。它与普通会话可用的 `ScheduledTask`（见 [流程与协作工具](workflow.md)）是两套入口，后者按动作审批且不限管理员。
- `PluginInstall`：list_sources / list_installed / install / install_and_enable。插件系统关闭时直接报错。`path` 必须落在 `~/.narrafork/plugin-imports` 下，拒绝 `.`/`..` 段、NUL 与网络路径，扩展名只能是 `.zip` 或 `.nfplugin`；`url` 只收公开 http(s)：不带内嵌凭据，每一跳都校验主机并解析 DNS 拒绝私有地址，最多跟 3 次重定向，30 秒超时，包体上限 64 MiB。`path` 与 `url` 二选一，安装前要审批。
- 引导设置：创建 `kind: "setup"` 的叙述者时加上 `setup` trait 并预装 `Terminal`（`narrator-service.ts`，常量在 `setup-kind.ts`），因为包管理器常需要 PTY；其系统提示由调用方生成。

## 从哪读起
- `server/lib/agent/tools/admin-common.ts`：共用的管理员判断与写入审批辅助函数。
- `server/services/tool-load-markers.ts`：管理员工具清单。
- 测试：`lib/agent/tools/__tests__/` 下的 `mcp-admin`、`hook-admin`、`scheduled-task-admin`、`plugin-install`、`narrafork-admin-secrets`
- `server/lib/agent/tools/knowledge-admin.ts`：`KnowledgeAdmin`（分类等级、标签与标签类型、授权、按用户与按条目的 ACL）；读写动作划分只认 `knowledge-actions.ts`，权限层与工具共用。

## 改它时
- 加一个管理工具：名字加进 `services/tool-load-markers.ts:ADMIN_ONLY_LOAD_TOOLS`（加载闸，非管理员不能 `/load`），明确写入审批在权限层还是工具内，读写动作划分放叶子模块（如 `model-routing-actions.ts`），再进 `tools/index.ts` 的 `OPTIONAL_TOOLS`；执行闸 `isAdminToolExecutionAllowed` 在 `tool-executor.ts`，按名字清单判断，漏登记就没有这道闸。
- 返回值不得带密钥：读设置要走掩码（`***MASKED***`），MCP/Hook 的 env 与 headers 只列键名；改掩码规则跑 `tools/__tests__/narrafork-admin-secrets.test.ts`。
- `agent.permissionRuleAutoApprove` 与 `agent.computerUse` 不能被 `NarraForkAdmin` 改（含整体重置 `agent`），这条要保持。
- `PluginInstall` 的路径与 URL 限制（`~/.narrafork/plugin-imports`、拒私有地址、64 MiB、3 次重定向）是安全边界，改动要补 `plugin-install.test.ts`。
- 测试：`tools/__tests__/` 下的 `mcp-admin`、`hook-admin`、`scheduled-task-admin`、`plugin-install`、`narrafork-admin-secrets`、`model-routing`（审批、撤权、观测与预测分离、精确撤销目标）。

## 相关
- [工具体系](index.md)
- [MCP 集成](../mcp.md)
- [工具调用审批](../../security/tool-permissions/index.md)
