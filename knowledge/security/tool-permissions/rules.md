---
id: security.tool-permissions.rules
title: 规则与执行策略
summary: 四类权限规则的存储与失效、执行策略的合并与目标匹配、规则申请工具、预置规则、规则管理页。
anchors:
  - server/services/execution-policy/
  - server/services/permission-rule-service.ts
  - server/services/permission-rule-request-service.ts
  - server/lib/agent/tools/request-permission-rule.ts
  - server/lib/validators/permission-rule-requests.ts
  - server/lib/robot-diagnostic-policy.ts
  - shared/permission-policy-events.ts
  - shared/permission-rule-request.ts
  - shared/command-pattern.ts
  - frontend/components/permissions/
  - frontend/routes/routines/tool-permissions.tsx
keywords:
  - narrator_whitelist_dirs
  - narrator_blacklist_dirs
  - narrator_whitelist_cmds
  - narrator_blacklist_cmds
  - permission:policy_changed
  - /api/narrators/:id/cmd-blacklist
  - RULE_CONFLICT
  - RequestPermissionRule
  - permissionRuleAutoApprove
  - robotDiagnostic
  - 执行策略
  - compileExecutionPolicy
  - ExecutionPolicyRepository
  - executionPolicyEngine
  - pathFlavor
  - RuleTargetSelector
  - oauthGroup
  - permissionPolicyChanges
  - normalizePermissionRuleInput
  - PERMISSION_RULE_REQUEST_TTL_MS
  - ExecutionPolicyPreset
  - allowRobotDiagnosticPreset
  - registerExecutionPolicyPendingReprocessor
  - /api/narrators/:id/whitelist-dirs
  - /api/narrators/:id/blacklist-dirs
  - /api/narrators/:id/cmd-whitelist
  - /api/narrators/:id/cmd-blacklist
  - 目录白名单
  - 命令黑名单
  - 规则申请
  - /routines/tool-permissions
status: draft
verified_at: c4a854eb0c7f1f662e7793ea486e84e0d5057572
---
# 规则与执行策略

判定的“数据面”：目录与命令的白/黑名单怎么存、怎么合并成一份编译后的执行策略、怎么在改动后失效，以及 Agent 如何自己申请一条规则。判定顺序本身在 [审批流程](flow.md)。

## 关键规则
- 规则存储：四类规则存在 `narrator_whitelist_dirs`、`narrator_blacklist_dirs`、`narrator_whitelist_cmds`、`narrator_blacklist_cmds`。增删改 REST 在 `routes/narrators.ts` 的 `/:id/whitelist-dirs|blacklist-dirs|cmd-whitelist|cmd-blacklist` 与 `/narrators/<类型>/:ruleId`。
- 执行策略 `services/execution-policy/`：规则分目录白/黑名单与命令白/黑名单，来源 `global` / `project` / `narrator`（`PermissionRuleSource`；策略来源链上各会话的规则都算 `narrator`，目录黑名单另带 `ownerId` 指出规则所在的会话或项目），带目标选择器 `all` / `host` / `device` / `oauthGroup`（`selector.ts`，老数据的 `deviceScope` 由 `selectorFromLegacyDeviceScope` 转换）。
- 编译：`compileExecutionPolicy` 只保留启用、目标匹配且路径文法（`pathFlavor`）与目标一致的规则，所以 Windows 规则不能授权 POSIX 目标。普通叙述者的 `deviceClass` 为 `null`，匹配不到 `oauthGroup` 选择器。
- 命令规则的匹配（`command-policy.ts:commandPatternMatches`）：按空白切词，从命令第一个词起逐词比较，规则比命令短也算匹配（`git push` 匹配 `git push origin main`）；`*` 是唯一通配符，只在一个词内生效；不支持正则。规则管理页和 `PermissionRuleEditor` 对看起来像正则的写法给一行提示（`shared/command-pattern.ts:looksLikeRegexCommandPattern`），不拦保存，不改写已存规则。
- 读取：`ExecutionPolicyRepository.load`（读 worker，需已提交的文件库）；`engine.ts` 按叙述者缓存加载与编译结果，缓存项带设置版本，并在最后一个等待者离开时取消共享的加载。
- 执行前终检不借用上述缓存：`compileExecutionPolicySnapshot` 接收 `loadNow` 已经合并的规则，叠加适用预置、按冻结目标筛选并规范化目录路径，不再查库。普通编译和危险确认指纹仍使用带设置版本的修订号；[审批流程](flow.md) 的同步复核按权限内容比较。
- 写入后失效：`permission-rule-service.ts` 写入后触发 `permissionPolicyChanges`，先让 `executionPolicyEngine.invalidate(narratorId)`，再通知观察者；`narrator-ws.ts` 把它转成 `permission:policy_changed`（`shared/permission-policy-events.ts`，只带 id 与变更类型，不带规则内容）。同一约束冲突抛 409 `RULE_CONFLICT`。
- 读与写的分工（`permission-rule-service.ts`）：`listNarratorRules` 在读 Worker 上读四张表（`worker-required`、30s 超时）；更新与删除前 `preflightEditableNarratorRule` 先在 Worker 上查一次「签名评审边界不可改」，只是预检：
  - 更新：在写事务里用 `assertEditableNarratorRule(..., tx)` 对活行重查后再写。
  - 删除目录黑名单：`deleteRuleRow` 在同一事务里读活行，是签名评审边界就抛 `ValidationError`，否则才删。
- 规则申请的读写分工（`permission-rule-request-service.ts`）：工具绑定、叙述者身份、已存申请行先经 Worker 预检（`readBinding`、`loadIdentity`，`worker-required`）；落规则的 `consumeBoundPermissionRuleRequest` 在提交事务里重查绑定（`assertBinding(identity, tx)`）、申请未过期且决定来源与工具调用行一致、用 `resolveNarratorRuntimePolicyNow(..., tx)` 重判能力上限、`loadIdentityInTransaction` 重算修订号。预检时的 `PermissionRuleRequestError` 推迟到事务里，以便识别并发的同一消费已提交。`recordPermissionRuleRequestDecision` / `completePermissionRuleRequestReflection` 的读与改在同一事务里；`recoverPermissionRuleRequests`、`listPermissionRuleRequests` 是 async，在 Worker 上按主键/游标分页。
- 策略变化后重算待批请求：`execution-policy/events.ts` 把受影响的叙述者合并到微任务里，交给 `registerExecutionPolicyPendingReprocessor` 登记的重算器处理挂起中的请求；单个叙述者重算失败只记日志，不影响其他。
- 规则申请：`RequestPermissionRule` 只能为本叙述者新增一条启用的规则（scope 固定 narrator，四种 ruleType，必须给 reason），不能改删规则、不能选全部设备、不能覆盖继承的 deny、受保护路径、灾难性命令、评审与 OAuth 上限。
- 申请的批准：处于 `bypassPermissions`，且该叙述者的危险反思已开启（全局档位叠加 `dangerReflectionOverride` 后不是 off）或管理员启用了 `permissionRuleAutoApprove` 时，由专门的严格反思审批，不等人；其余情况需人工批准。登记、执行前复核和提交都用 `permission-rule-request-service.ts:strictReflectionDecides` 判断，结果计入 `contextRevision`，审批期间改变审批方就作废；在已开启的档位之间切换不影响。反思否决、失败或超时都返回拒绝，Agent 继续，不转人工；请求 TTL 300 秒（`permission-rule-request-service.ts:PERMISSION_RULE_REQUEST_TTL_MS`）。请求和结果的形状在 `shared/permission-rule-request.ts` 与 `lib/validators/permission-rule-requests.ts`。
- 子代理撤权：申请准备阶段保留执行策略已有的有界来源链，登记后、展示前再检查能力。自身或上级收紧时，人工待批和严格反思都走该申请的取消路径，按调用和尝试号终结申请、清理暂停并返回拒绝，不伪造人工决定，也不由普通审批重算重新启动计时。权限模式、能力设置或有效规则变化时及批准前，比较原提案的 `contextRevision` 和当前上下文，失效则取消，未变则保留原审批和倒计时。
- 预置规则：`lib/robot-diagnostic-policy.ts` 是只读命令/目录白名单预置（`ExecutionPolicyPreset = "robotDiagnostic"`，由 OAuth 客户端策略 `allowRobotDiagnosticPreset` 打开）；只收只读形式、按 token 前缀匹配，不含 `sudo`，目录规则只授 `readOnly`。`engine.ts` 里按 `ExecutionPolicyPreset` 取出预置规则集（目前只有 `robotDiagnostic`）。
- 前端：规则管理页 `routes/routines/tool-permissions.tsx`（`/routines/tool-permissions`，i18n 命名空间 `routines`）；规则编辑与设备目录选择在 `components/permissions/`（`PermissionRuleEditor`、`RuleTargetSelector`、`RemoteDirectoryBrowser` 等）。
- 清空命令黑名单的拒绝提示词：编辑器去掉 `denyPrompt` 字段。全局和项目列表整份保存，省略或 `null` 都表示没有提示词（`validators/common.ts:commandBlacklistEntrySchema`）；会话规则按条 PATCH，省略表示不改，所以 `PathRulesPopover` 传 `null`。

## 从哪读起
- `server/services/execution-policy/engine.ts`、`compiler.ts`：规则合并与求值；`types.ts` 是规则与目标的类型。
- `server/services/permission-rule-service.ts`：增删改与失效事件。
- 测试：`execution-policy/__tests__/*`、`permission-rule-request-service.test.ts`、`permission-rule-runtime-cleanup.test.ts`；`lib/__tests__/robot-diagnostic-policy.test.ts`。

## 改它时
- 加一种规则类型或字段：`permission-rule-service.ts:normalizePermissionRuleInput`、`execution-policy/` 的 types/normalize/compiler、`shared/permission-rule-request.ts` 与 `lib/validators/permission-rule-requests.ts`、前端 `components/permissions/PermissionRuleEditor.tsx` 同步；测试见上。
- 加一种目标选择器：`execution-policy/types.ts`、`selector.ts`、编译器匹配、前端 `RuleTargetSelector.tsx`，旧数据转换要兼容。
- 改规则后必须走 `permissionPolicyChanges`，否则引擎缓存与挂起请求不会刷新；`narrator-ws.ts` 的转发与 `shared/permission-policy-events.ts` 要同步。
- 改预置：只收只读形式，改动后看 `robot-diagnostic-policy.test.ts` 与 `robot-diagnostic-reflection.test.ts`。
- 不变量：规则申请不能放宽继承的 deny；目录黑名单优先于白名单；Windows 规则不能授权 POSIX 目标。

## 相关
- [审批流程](flow.md)
- [反思门](reflection.md)
- [OAuth 服务端](../oauth-api/oauth-server.md)（预置规则的开关来源）
