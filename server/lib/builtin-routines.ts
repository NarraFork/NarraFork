/**
 * Built-in routines registry.
 *
 * Houses optional agent tools plus command and skill routines. Skill routines
 * materialize a `SKILL.md` when enabled (see `routine-service`).
 */

import type { ToolRoutineMode } from "../../shared/routine-modes";

export interface BuiltinCommandDef {
	name: string;
	prompt: string;
	descriptionEn: string;
	descriptionZh: string;
	params?: Array<{
		name: string;
		description?: string;
		required?: boolean;
		defaultValue?: string;
	}>;
	modelOverride?: {
		model: string;
		mode: "temporary" | "permanent";
	};
}

export interface BuiltinSkillDef {
	name: string;
	descriptionEn: string;
	descriptionZh: string;
	/** The markdown body of the SKILL.md (everything after the frontmatter). */
	content: string;
}

export interface BuiltinToolDef {
	/** The primary tool name as registered in the toolRegistry (e.g. "Terminal"). */
	toolName: string;
	/** Additional tool names controlled by the same routine (e.g. Pipeline's pair). */
	toolNames?: string[];
	descriptionEn: string;
	descriptionZh: string;
	/**
	 * Words people use for this need that the descriptions do not contain, in English and
	 * Chinese. Only ToolSearch reads them; they are never shown or sent to a model.
	 */
	searchKeywords: string;
}

export interface BuiltinRoutine {
	/** Unique stable identifier, e.g. "terminal", "recall". */
	id: string;
	type: "command" | "skill" | "tool";
	category: string;
	/**
	 * Whether this routine is enabled by default (before any user settings).
	 * Defaults to `false` when omitted — requires explicit toggle or `/load`.
	 */
	defaultEnabled?: boolean;
	/** Mode an unconfigured routine gets; omitted means `manual` (or `resident` by defaultEnabled). */
	defaultMode?: ToolRoutineMode;
	command?: BuiltinCommandDef;
	skill?: BuiltinSkillDef;
	tool?: BuiltinToolDef;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export const BUILTIN_ROUTINES: BuiltinRoutine[] = [
	// ── Tools (optional agent tools) ─────────────────────────────────────
	{
		id: "image_gen",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "ImageGen",
			descriptionEn:
				"Generate images with a selected image model; recover saved responses without generating again",
			descriptionZh: "使用指定绘图模型生成图片；从已保存响应恢复产物，无需重新生成",
			searchKeywords:
				"draw picture illustration logo icon poster artwork 画图 绘图 生图 插画 插图 图标 海报 配图",
		},
	},
	{
		id: "terminal",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "Terminal",
			descriptionEn: "Interactive terminal — read buffer, send input, list terminals",
			descriptionZh: "交互式终端 — 读取缓冲区、发送输入、列出终端",
			searchKeywords:
				"interactive shell REPL tty session keystrokes prompt long-running process ssh 命令行 按键 输入 正在运行的程序",
		},
	},
	{
		id: "pipeline",
		type: "tool",
		category: "tools",
		tool: {
			toolName: "StartPipeline",
			toolNames: ["StartPipeline", "ExtractPipeline"],
			descriptionEn: "Pipeline capture and extraction — inspect long tool outputs efficiently",
			descriptionZh: "Pipeline 捕获与提取 — 高效检查较长工具输出",
			searchKeywords:
				"long command output capture filter head tail grep log 命令输出太长 截取 过滤 筛选 日志 只看一部分",
		},
	},
	{
		id: "share_file",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "ShareFile",
			descriptionEn: "Share files/directories — generate temporary download links",
			descriptionZh: "分享文件/目录 — 生成临时下载链接",
			searchKeywords:
				"send download url attachment export zip folder 下载地址 发文件 发给用户 导出 打包",
		},
	},
	{
		id: "gen_ui",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "Canvas",
			descriptionEn:
				"Create a Canvas for interactive prototypes, charts, or forms. Ask for a decision separately when you need one.",
			descriptionZh: "创建画布，展示交互原型、图表或表单。需要用户做决定时，再单独提问。",
			searchKeywords:
				"canvas dashboard diagram mockup visualization page UI html 可视化 仪表盘 折线图 示意图 界面 页面 演示",
		},
	},
	{
		id: "artifact",
		type: "tool",
		category: "tools",
		tool: {
			toolName: "Artifact",
			descriptionEn:
				"Save finished files (images, video, audio, PDFs, documents) to Artifacts, and find earlier ones",
			descriptionZh: "把做好的图片、视频、音频、PDF 和文档存进产物，也能查找以前的产物",
			searchKeywords: "deliverable keep store report save result file 成品 保存 报告 交付 存档",
		},
	},
	{
		id: "notification",
		type: "tool",
		category: "tools",
		tool: {
			toolName: "Notification",
			descriptionEn:
				"Query a user's DingTalk/Feishu channels and send agent-initiated notifications",
			descriptionZh: "查询指定用户的钉钉/飞书渠道，并由 agent 主动发送通知",
			searchKeywords:
				"notify message alert remind ping push DingTalk Feishu Lark 发消息 提醒 推送 告诉",
		},
	},
	{
		id: "recall",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "Recall",
			descriptionEn:
				"Recall recent dialogue or search by topic with context. Find sessions and check original messages or tool calls.",
			descriptionZh: "回顾最近交流，按关键词找讨论和上下文，也可查找历史会话、核对原话和工具记录。",
			searchKeywords:
				"history past previous earlier conversation chat remember what we discussed decided 以前 上次 上周 昨天 聊天记录 聊过 说过 回忆",
		},
	},
	{
		id: "browser",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "Browser",
			descriptionEn: "Interactive browser — navigate, click, fill forms, take screenshots",
			descriptionZh: "交互式浏览器 — 导航、点击、填写表单、截图",
			searchKeywords:
				"web page website open url login localhost e2e test scrape rendered javascript 网页 网站 打开 登录 页面 前端测试",
		},
	},
	{
		id: "computer_use",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "ComputerUse",
			descriptionEn:
				"Desktop control on the NarraFork host via open-computer-use — list apps, read app state, click, type",
			descriptionZh:
				"通过 open-computer-use 操作 NarraFork 宿主机桌面 — 列出应用、读取界面、点击、输入",
			searchKeywords:
				"desktop native app window mouse keyboard screen GUI computer 桌面 软件 窗口 鼠标 键盘 屏幕 电脑 客户端",
		},
	},
	{
		id: "fork_narrator",
		type: "tool",
		category: "tools",
		tool: {
			toolName: "ForkNarrator",
			descriptionEn: "Fork the current conversation into an independent narrator (no new worktree)",
			descriptionZh: "将当前会话分叉为独立叙述者（不新建工作区）",
			searchKeywords:
				"branch duplicate copy split separate new session chat context 复制 另开 新会话 新对话 分支",
		},
	},
	{
		id: "scheduled_task",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "ScheduledTask",
			descriptionEn:
				"Scheduled task management — create, inspect, edit, enable/disable, delete and trigger cron tasks",
			descriptionZh: "定时任务管理 — 创建、查看、编辑、启用/禁用、删除和立即触发 cron 任务",
			searchKeywords:
				"schedule recurring repeat daily every day week night hourly timer automation later 每天 每周 每晚 周期 自动 到点 计划任务",
		},
	},
	{
		id: "narrafork_admin",
		type: "tool",
		category: "tools",
		tool: {
			toolName: "NarraForkAdmin",
			descriptionEn:
				"Admin settings management — get and modify all NarraFork settings, and measure where the server's memory is",
			descriptionZh: "管理员设置管理 — 获取和修改所有 NarraFork 设置，测量服务端内存用在哪",
			searchKeywords:
				"configuration config preference option system diagnostics 配置 参数 选项 系统 诊断",
		},
	},
	{
		id: "model_routing",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "ModelRouting",
			descriptionEn:
				"Model routing (admin only) — inspect this session’s provider history, explain the current provider, preview or change automatic source priority, reset or undo global and per-model rules",
			descriptionZh:
				"模型路由（仅管理员）— 查询本会话模型来源和选路历史，解释本次为什么选了这个供应商，预览、设置、重置或撤销全局和单个模型的自动选路优先级（订阅、价格、沿用当前来源）",
			searchKeywords:
				"provider vendor route switch fallback which why quota cheaper 渠道 切换 换一家 额度",
		},
	},
	{
		id: "knowledge_admin",
		type: "tool",
		category: "tools",
		tool: {
			toolName: "KnowledgeAdmin",
			descriptionEn:
				"Knowledge ACL management (admin only) — levels, tags, tag types, grants, per-user/entry ACL",
			descriptionZh: "知识库 ACL 管理（仅管理员）— 密级、标签、标签类型、授权、用户/条目 ACL",
			searchKeywords: "permission access clearance who can see 权限 谁能看 访问控制",
		},
	},
	{
		id: "plugin_install",
		type: "tool",
		category: "tools",
		tool: {
			toolName: "PluginInstall",
			descriptionEn:
				"Plugin install management (admin only) — list import packages, install, and optionally enable plugins",
			descriptionZh: "插件安装管理（仅管理员）— 列出导入包、安装并可选择启用插件",
			searchKeywords: "extension add-on 扩展 装插件",
		},
	},
	{
		id: "mcp_admin",
		type: "tool",
		category: "tools",
		tool: {
			toolName: "McpAdmin",
			descriptionEn:
				"MCP server management (admin only) — list, add, remove, connect, disconnect, refresh tools, and test external MCP servers",
			descriptionZh:
				"MCP 服务器管理（仅管理员）— 列出、添加、移除、连接、断开、刷新工具和测试外部 MCP 服务器",
			searchKeywords: "external tool connector integration 接入 外部工具 连接器",
		},
	},
	{
		id: "hook_admin",
		type: "tool",
		category: "tools",
		tool: {
			toolName: "HookAdmin",
			descriptionEn:
				"Hook management (admin only) — list, create, update, and delete narrator lifecycle hooks (command/http)",
			descriptionZh:
				"Hook 管理（仅管理员）— 列出、创建、更新和删除叙述者生命周期 Hook（命令/HTTP）",
			searchKeywords:
				"event trigger before after run script automatically 钩子 事件 触发 脚本 自动执行",
		},
	},
	{
		id: "scheduled_task_admin",
		type: "tool",
		category: "tools",
		tool: {
			toolName: "ScheduledTaskAdmin",
			descriptionEn:
				"Scheduled task management (admin only) — create, update, toggle, run, and delete cron narrator tasks",
			descriptionZh: "定时任务管理（仅管理员）— 创建、更新、启停、立即运行和删除 cron 叙述者任务",
			searchKeywords: "all users recurring automation schedule 所有用户 全部 计划任务",
		},
	},
	{
		id: "knowledge_create",
		type: "tool",
		category: "tools",
		tool: {
			toolName: "KnowledgeCreate",
			descriptionEn:
				"Knowledge create — add a new entry to your personal library (or directly to the global base with write permission)",
			descriptionZh: "知识库创建 — 在个人知识库新建条目（有写权限时可直接写入全局库）",
			searchKeywords:
				"write new article document note save wiki 写进 记录 新增 文档 文章 保存 笔记",
		},
	},
	{
		id: "knowledge_edit",
		type: "tool",
		category: "tools",
		tool: {
			toolName: "KnowledgeEdit",
			descriptionEn:
				"Knowledge edit — save/rebase/publish your personal entries, update entry metadata, transfer ownership",
			descriptionZh: "知识库编辑 — 保存/变基/发布个人条目，更新条目元数据，转移所有权",
			searchKeywords: "modify revise change article document wiki 修改 改 更新 文档 文章",
		},
	},
	{
		id: "knowledge_review",
		type: "tool",
		category: "tools",
		tool: {
			toolName: "KnowledgeReview",
			descriptionEn:
				"Knowledge review — review and approve/reject publish requests into the global base, resolve conflicts",
			descriptionZh: "知识库审阅 — 审阅并批准/驳回发布到全局库的请求，解决冲突",
			searchKeywords: "pending submission decide accept merge 审批 审核 待审 合并",
		},
	},

	{
		id: "outline_edit",
		type: "tool",
		category: "tools",
		tool: {
			toolName: "OutlineEdit",
			descriptionEn:
				"Outline edit — write the block outline with markdown outlines: add, replace, move, delete, check off tasks (needs the outline turned on)",
			descriptionZh:
				"大纲编辑 — 用 markdown 大纲写块大纲：新增、改写、移动、删除、勾选任务（需开启大纲）",
			searchKeywords: "task list tick plan checklist 任务清单 打勾 计划",
		},
	},
	// Formerly core tools, discoverable through ToolSearch unless configured otherwise.
	// They are declared in every request once loaded, and the system prompt lists them
	// under "Optional tool catalogue".
	{
		id: "team_status",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "TeamStatus",
			descriptionEn:
				"Team status — list background agents and bash tasks, files subagents modified, send messages within the team",
			descriptionZh: "团队状态 — 列出后台代理与 Bash 任务、子代理改动的文件，在团队内发消息",
			searchKeywords:
				"running subagents progress who is working changed 进度 进展 留言 谁在做 在跑 任务列表 改了哪些文件",
		},
	},
	{
		id: "context_ask",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "ContextBrief",
			descriptionEn:
				"Asynchronously request a read-only context brief from an accessible session without waking it",
			descriptionZh: "就可达会话的持久化上下文异步请求只读简报，不唤醒对方",
			searchKeywords:
				"other session parent summary what is it doing 另一会话 别的会话 父会话 摘要 了解情况 打扰",
		},
	},
	{
		id: "request_permission_rule",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "RequestPermissionRule",
			descriptionEn:
				"Request a narrator-level directory or command allow/deny permission rule for this session",
			descriptionZh: "为本会话申请叙述者级的目录/命令权限规则（允许或拒绝）",
			searchKeywords:
				"approve approval whitelist access always allow outside stop asking 批准 放行 白名单 免审批 别再问我 访问 总是允许",
		},
	},
	{
		id: "switch_working_directory",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "SwitchWorkingDirectory",
			descriptionEn: "Switch this session's working directory (workspace revision + requestId)",
			descriptionZh: "切换本会话的工作目录（需工作区修订号与 requestId）",
			searchKeywords: "change cd folder move another repo project worktree 换到 文件夹 项目 仓库",
		},
	},
	{
		id: "switch_device",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "SwitchDevice",
			descriptionEn:
				"Switch the session's default execution device between the server and an online remote device",
			descriptionZh: "切换会话默认执行设备（本机或在线远程设备）",
			searchKeywords:
				"another machine computer host remote run commands on 另一台 机器 电脑 远程 在那边执行",
		},
	},
	{
		id: "transfer_file",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "TransferFile",
			descriptionEn: "Transfer files between the server and an online remote execution device",
			descriptionZh: "在本机与在线远程执行设备之间传输文件",
			searchKeywords:
				"copy upload download send file another machine computer remote scp 拷贝 复制 上传 下载 传到 另一台 机器 电脑",
		},
	},
	{
		id: "learning_guide",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "LearningGuide",
			descriptionEn:
				"Look up NarraFork's built-in learning docs (features, workflows, best practices)",
			descriptionZh: "查阅 NarraFork 内置学习文档（功能、推荐工作流、最佳实践）",
			searchKeywords:
				"how to use help documentation tutorial manual 怎么用 教程 帮助 说明书 使用方法",
		},
	},
	{
		id: "question_manage",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "Question",
			descriptionEn:
				"Manage your own persistent questions after compact — get, list, resolve, or withdraw them",
			descriptionZh: "管理你自己的持久化提问 — 查看、列出、确认处理或撤回",
			searchKeywords:
				"pending unanswered asked user answer reply cancel earlier question 问题 回答 答复 未回答 收回",
		},
	},
	{
		id: "stop",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "Stop",
			descriptionEn: "Cancel a running background Bash task or agent owned by this session",
			descriptionZh: "取消本会话拥有的后台 Bash 任务或代理",
			searchKeywords:
				"kill terminate abort end interrupt process command subagent 停止 停掉 终止 杀掉 结束 中断 进程 命令 子代理",
		},
	},
	{
		id: "web_fetch",
		type: "tool",
		category: "tools",
		defaultMode: "auto",
		tool: {
			toolName: "WebFetch",
			descriptionEn: "Fetch a web page URL and extract its content as readable markdown",
			descriptionZh: "抓取网页 URL 并把内容提取为可读 markdown",
			searchKeywords:
				"open read link article website page http get text 链接 网址 网页 打开 读取 文章 内容",
		},
	},

	// ── Skills (materialized as SKILL.md when enabled) ──────────────────
	{
		id: "skill-creator",
		type: "skill",
		category: "workflow",
		/**
		 * Opt-in methodology guide: useful when the user asks to create/update a
		 * skill, but would pollute every session if preloaded by default.
		 */
		defaultEnabled: false,
		skill: {
			name: "skill-creator",
			descriptionEn:
				"Create or update NarraFork skills — scoped instructions, companion files, and validation",
			descriptionZh: "创建或更新 NarraFork 技能 — 有边界的指令、附属文件与校验",
			content: `# Skill Creator

Create or update NarraFork skills that give narrators useful, non-obvious guidance without constraining unrelated work.

## Core Principles

**Assume the narrator is already capable.** Include only information that changes decisions or improves work. Remove generic advice, repeated instructions, speculative edge cases, and examples that do not clarify the task.

**Preserve user intent and scope.** A skill should support the requested task, not replace the user's product choices, expand the assignment, or modify unrelated configuration. Do not turn one example, past failure, or personal preference into a universal rule.

**Match specificity to the risk.** Leave room for reasonable approaches when several are fine. Use fixed steps only when correctness, safety, or a genuinely fragile workflow requires them.

**Keep discovery cheap and precise.** \`name\` and \`description\` are visible before the skill body loads. Describe the capability and when it applies; avoid catchalls that attract unrelated work.

**Disclose detail progressively.** Keep purpose, essential constraints, and routing in \`SKILL.md\`. Put large schemas, examples, or mode-specific procedures in companion reference files and read only what the current task needs.

## Anatomy of a Skill

A skill is a directory containing a required \`SKILL.md\` and optional companion files:

\`\`\`text
skill-name/
|-- SKILL.md                 Required: YAML frontmatter + markdown body
|-- scripts/                 Optional executable helpers
|-- references/              Optional docs loaded as needed
\`-- assets/                  Optional templates / files used in output
\`\`\`

NarraFork discovers any directory under a skills root that contains \`SKILL.md\`. Nested directories under a skill directory are companion files, not nested skills. When a skill loads, companion files are listed as paths under the skill base directory (keep the tree small and purposeful).

### SKILL.md

YAML frontmatter must include:

- \`name\` — skill identifier used for Skill tool / \`/load\` invocation
- \`description\` — what it does and when it applies (keep it discriminating)

The markdown body is loaded only when the skill is used. Put purpose, workflow, real constraints, and links to companion files there.

### Companion Files

Add subdirectories only when the concrete task needs them:

- \`scripts/\` — deterministic helpers the skill runs via Bash (run them once before finishing)
- \`references/\` — schemas, API notes, mode-specific guides; link from \`SKILL.md\` and say when to read them
- \`assets/\` — templates or binaries copied into generated output, not loaded as instructions

Write companion files with Write into the skill directory. Avoid empty placeholder trees.

Do not add README, changelog, installation guides, or duplicated quick references unless a specific packaging requirement needs them.

## Skill Locations

| Scope | Path |
|-------|------|
| Global (all projects) | \`$NARRAFORK_HOME/skills/<skill-dir>/SKILL.md\` (usually \`~/.narrafork/skills/\`) |
| Project (one repo) | \`<project gitPath>/.narrafork/skills/<skill-dir>/SKILL.md\` |

Discovery also scans \`.narrafork/skill\`, \`.claude/skills\`, \`.agents/skills\`, and \`.codex/skills\` under the project or home root — prefer the NarraFork paths above for new skills.

Prefer project skills for repo-specific workflows and global skills for cross-project methodology. Honor a user-specified location.

## Naming

- Lowercase letters, digits, and hyphens; folder name should match the skill name
- Short and action-oriented (e.g. \`release-changelog\`, \`db-migration-check\`)
- Under 64 characters; namespace by domain when it aids discovery (\`review-…\`, \`deploy-…\`)

## Description

Frontmatter \`description\` is the primary discovery surface. State the capability and when it applies. Add a boundary only when a similar request should *not* activate the skill.

\`\`\`yaml
description: Create or update NarraFork skills with scoped instructions and optional companion resources.
\`\`\`

Do not dump the full workflow into the description.

## Create or Update a Skill

Adapt the work to the request: a narrow edit is a focused change; a new skill may need structure, instructions, and validation.

### Write path (preferred in a live session)

1. Choose scope (global vs project) and directory name.
2. Write \`SKILL.md\` with complete frontmatter and body via Write.
3. Write any companion files under the same skill directory.
4. Validate with the checklist below.
5. Make it available in the session (below).

### API path

- Global: \`POST /api/skills/global\` with \`{ name, description, content }\`
- Project: \`POST /api/skills?projectId=<id>\` with the same fields

\`content\` is the markdown body; frontmatter is generated. These endpoints write only \`SKILL.md\`. Companion files must still be written into the skill directory with Write.

### Make the skill available in the current session

- The Skill tool reloads skill summaries on use; a newly written skill is usually visible immediately.
- If it is missing from the available list (summary cache is short-lived), invoke it by exact name — lookup force-refreshes when the name is not in the fresh cache.
- New narrator sessions pick up skills at creation time.
- Renaming \`SKILL.md\` to \`SKILL.md.disabled\` hides a skill from automatic discovery (the UI toggle does this).

There is no \`create_skill\` / \`get_skills\` agent tool — use Write and the existing skill APIs.

## Validate

Before finishing, check:

1. \`SKILL.md\` exists at the intended path
2. Frontmatter has non-empty \`name\` and \`description\`
3. \`name\` matches how users will invoke it; directory name matches
4. Description is specific enough to avoid wrong-task activation
5. Body states outcome, constraints, and when to read companion files
6. Companion file paths referenced in the body actually exist
7. No leftover scaffold placeholders (TODO, "example only")
8. For scripts: run them once and confirm behavior

When testing is warranted, verify observable behavior rather than wording. Prefer a narrow fix over accumulating universal rules from every incident.

## What Not To Include

- Generic advice the narrator already knows
- Copied manuals already available from authoritative sources
- Unrelated permissions, product decisions, or scope expansions
- Empty directories, placeholder examples, or docs nobody will read
`,
		},
	},
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function getBuiltinRoutine(id: string): BuiltinRoutine | undefined {
	return BUILTIN_ROUTINES.find((r) => r.id === id);
}

export function getAllBuiltinRoutines(): BuiltinRoutine[] {
	return BUILTIN_ROUTINES;
}

export function getBuiltinCommandRoutines(): BuiltinRoutine[] {
	return BUILTIN_ROUTINES.filter((r) => r.type === "command");
}

export function getBuiltinSkillRoutines(): BuiltinRoutine[] {
	return BUILTIN_ROUTINES.filter((r) => r.type === "skill");
}

export function getBuiltinToolRoutines(): BuiltinRoutine[] {
	return BUILTIN_ROUTINES.filter((r) => r.type === "tool");
}

/** Return every registry tool controlled by one built-in tool routine. */
export function getBuiltinToolNames(tool: BuiltinToolDef): string[] {
	return [...new Set([tool.toolName, ...(tool.toolNames ?? [])])];
}

/** Get all unique categories. */
export function getBuiltinCategories(): string[] {
	return [...new Set(BUILTIN_ROUTINES.map((r) => r.category))];
}
