---
id: automation.routines
title: 例程与可选工具
summary: manual / auto / resident 三段式、项目层覆盖。
anchors:
  - server/services/command-service.ts
  - server/services/routine-service.ts
  - shared/routine-modes.ts
  - shared/tool-display-name.ts
  - frontend/hooks/useCommands.ts
  - frontend/components/project/ProjectRoutinesList.tsx
  - tests/server/services/command-service-skill-blocking.test.ts
  - server/services/__tests__/tool-search-service.test.ts
  - server/routes/routines.ts
  - server/lib/builtin-routines.ts
  - server/services/__tests__/optional-tool-state.test.ts
  - server/services/tool-loading-service.ts
  - frontend/hooks/useRoutines.ts
  - frontend/routes/routines/index.tsx
keywords:
  - /api/routines
  - toolModes
  - enabledRoutines
  - disabledRoutines
  - BUILTIN_ROUTINES
  - /load
  - Canvas
  - 画布
  - ToolSearch
  - global-prompt
  - tool-permissions
  - 工具模式
  - 常驻
  - 手动
  - 自动
  - 例程
status: draft
verified_at: 83ba6f7513a3b316d8b796b769c5a8d7bc913221
---
# 例程与可选工具

例程是代码里内置的一份清单（`BUILTIN_ROUTINES`），分三种：`tool`（可选 Agent 工具）、`command`（斜杠命令）、`skill`（启用时落成 `SKILL.md`）。其中只有 tool 例程有三段式模式；command/skill 只有启用/禁用。

## 关键规则
- 三种模式：`manual`（不进会话工具表，会话内 `/load` 才临时加载）、`auto`（不预加载，可经 ToolSearch 按组发现并按需加载；`manual` 的工具 ToolSearch 只会提示用户用 `/load`）、`resident`（新会话默认预加载）；只有 `resident` 算预加载（`shared/routine-modes.ts:isPreloadedMode`）。`auto` 已有实现：`tool-loading-service.ts:buildCandidates` 把 `auto` 的内置工具组和 MCP 服务器工具列为可加载候选。
- 模式解析：先看项目层，项目层未表态才看全局层；全局层也没配置时用例程的 `defaultMode`，没写则 `defaultEnabled` 为 `resident`、其余 `manual`（`resolveEffectiveToolRoutineMode`，返回 `mode` 与 `source`）。新安装会把所有工具写成 `auto`（`settings/index.ts:loadSettingsFromDisk`），所以 `defaultMode` 只影响没表态的旧安装。
- 存储在 `settings.routines`（全局）和项目 `chapterSettings.routines`（项目），字段 `toolModes`；旧的 `enabledRoutines/disabledRoutines` 仍被读取并折算（enabled→`resident`，disabled→`manual`）。
- 可选工具只从当前注册表加载。旧全局、项目或会话配置里已不存在的工具不会复活，也不影响其余有效工具的装载。
- 写入同步旧列表：`resident` 进 enabled 列表，`manual` 进 disabled 列表，`auto` 两个都不进（旧读者视为“未启用”）（`applyToolRoutineMode`）。项目层 `global` 表示清除项目意见（`clearToolRoutineMode`）。
- 对 tool 例程调用 toggle 等价于设为 `resident`/`manual`（`enableRoutineGlobal`）；设置模式时必须是 tool 例程，否则拒绝（`requireToolRoutine`）。
- 启用 command 例程会写入全局命令，skill 例程写入全局技能目录；禁用时移除（`enableRoutineGlobal/disableRoutineGlobal`）。
- 全局命令列表（`user_preferences.commands`）的读-改-写持 `userPreferencesLock`，读走 Worker（`routine-service.ts:addGlobalCommand`、`removeGlobalCommand`）。
- 项目层写 `chapterSettings` 的读-改-写故意保留主线程同轮点读，不经 Worker，避免覆盖并发的项目设置保存（`setToolRoutineModeForProject`、`enable/disable/resetRoutineForProject`）。
- 命令列表整表保存，所以 `validators/common.ts:commandSchema` 放行已退役的模型值（`__agg__…`、`__unavailable__:…`），一条旧值不会挡住其他命令。运行这样的命令时 `POST /api/narrators/:id/messages` 在接收消息前以 `COMMAND_MODEL_UNAVAILABLE` 拒绝，不换模型、不存消息；编辑器里显示为“已不可用”。升级前就已排队的命令在取出时报错并让后面的输入继续（`narrator-session.ts:applyAcceptedModelOverride`）。
- 只读路径走读 Worker（`worker-required`）：`GET /api/routines/project/:projectId`、`command-service.ts` 读用户/项目命令与斜杠菜单的叙述者行。
- 路由 `/api/routines`：`GET /`、`POST /:id/toggle`、`POST /:id/mode`（值只能是 manual/auto/resident）、`/project/:projectId...`（项目 mode 额外允许 `global`，需项目 manage 权限）、`/global-prompt`（读取上限 200000 字节，写入需管理员）。
- 会话级临时装载（`narrators.enabledTools`）与此正交，由 `command-service.ts` 的 `/load <例程名>` 触发。
- Artifact（产物）的例程键是 `artifact`，用 `/load artifact` 加载，缺省 `manual`（新安装是 `auto`）。
- Canvas（画布）用 `/load canvas`、`/unload canvas`；旧参数 `gen_ui` 仍有效。例程设置键仍是 `gen_ui`，工具名是 `Canvas`（旧名 `GenUI`，旧会话的加载清单里仍可能是它，读取时对照成新名）。`shared/tool-display-name.ts` 分开展示名和命令参数；两者都不替代权限判定用的工具名。ToolSearch 只在已有授权候选里按 Canvas 查找。
- 内置 `computer_use`（工具 `ComputerUse`）缺省 `auto`，只有管理员能发现和加载；总开关关闭时也能加载，因为 agent 要靠它在会话里显示开关，见[桌面控制](../agent/tools/computer-use.md)。
- `model_routing` 例程注册[管理工具 ModelRouting](../agent/tools/admin.md)，缺省 `auto`。只有管理员可经 ToolSearch 发现或 `/load` 加载；撤销管理员角色后不再可发现（`tool-search-service.test.ts`）。
- 缺省 `auto` 的有常用工具（Browser、Terminal、Recall、Canvas、ShareFile、ScheduledTask、ImageGen）和原来的 core 工具；管理类、知识库编辑、Notification、ForkNarrator、Pipeline、Artifact 缺省 `manual`。`auto` 只让模型能自己加载，调用仍按各工具的权限判定；免审批模式下 ImageGen 不会询问，会产生费用。
- 内置 Recall 缺省为 `auto`。定时运行使用同一项目优先的模式解析：有效模式为 `auto` 或 `resident` 且工具准入满足时才提示如何发现历史会话（`tool-loading-service.ts:getScheduledRecallHint`）；提示既不加载工具，也不批准跨会话读取。
- Recall 的中英发现文案优先介绍最近交流、话题上下文及原始证据；常用调用不要求先选择 action。对话入口和原始动作见[流程与协作工具](../agent/tools/workflow.md)。

- 前端：`frontend/hooks/useRoutines.ts` 以查询键 `routines`、`project-routines` 缓存并乐观更新；页面 `frontend/routes/routines/index.tsx`（同目录另有 `tool-permissions.tsx`）。

## 从哪读起
- `shared/routine-modes.ts`：纯函数的模式解析与写入（无依赖，前后端共用）。
- `server/lib/builtin-routines.ts`：内置清单，`getBuiltinToolRoutines` 只返回 tool 类。
- `server/services/routine-service.ts`：全局/项目状态与写入。
- `server/services/narrator-session.ts`：新会话按 resident 预加载工具（搜 `isPreloadedMode`）。

## 改它时
- 加一个内置例程：`server/lib/builtin-routines.ts` 的清单（类型 tool/command/skill、`defaultEnabled`）；`tool-loading-service.ts:buildCandidates` 决定 `auto` 的可发现范围。
- 改模式语义或存储：`shared/routine-modes.ts`（前后端共用，纯函数）、`routine-service.ts`、旧的 `enabledRoutines/disabledRoutines` 双向投射、项目 `chapterSettings.routines` 一起；`shared/routine-modes.test.ts` 守着解析与写入规则。
- 不变量：只有 `resident` 算预加载；项目层先于全局层；设置模式必须是 tool 例程；`auto` 不进旧列表。

## 相关
- [技能](skills.md)
