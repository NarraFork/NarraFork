/**
 * Default settings values and per-field documentation.
 * Extracted from the monolithic settings/index.ts.
 */
import { DEFAULT_COMPACT_RETRY_LIMIT } from "@shared/compact-settings";
import { cloneDefaultContextThresholds } from "@shared/context-thresholds";
import { PROMPT_OPTIMIZE_CONTEXT_MESSAGES } from "@shared/prompt-optimize";
import {
	DEFAULT_RECORDING_REQUEST_BYTES,
	DEFAULT_RECORDING_RESPONSE_BYTES,
} from "@shared/request-recording";
import { tableRetentionDefaults } from "../../services/table-retention-policy";
import { DEFAULT_CODEX_TIER_ORDER } from "../codex-manager";
import { DEFAULT_DISK_SAFETY } from "../disk-safety-config";
import type { FieldDoc, NarraForkSettings } from "./types";
import { DEFAULT_UPDATE_SETTINGS } from "./update-source";

export const DEFAULTS: NarraForkSettings = {
	tokendance: { apiKey: "", disabled: false, generation: 0 },
	speech: { enabled: false, providers: [] },
	diskSafety: { ...DEFAULT_DISK_SAFETY },
	server: { port: 7778, host: "localhost", openBrowser: "browser", allowedOrigins: [] },
	proxy: { mode: "direct", noProxyRules: [] },
	// SQLite by default. Selecting "postgres" additionally requires NF_DATABASE_URL /
	// DATABASE_URL from the environment — the connection URL is never read from this file
	// (see the `database` field comment in types.ts).
	database: { backend: "sqlite" },
	paths: {
		// Unset until the user picks an existing directory (setup wizard / settings).
		// Never guessed: `~/projects` does not exist on most machines.
		defaultProjectDir: "",
		// Empty by default, and that is the safe zero value: with no entry here the
		// in-browser editor can only write inside a narrator's own worktree.
		extraWritableDirs: [] as string[],
	},
	knowledge: {
		injectMode: "summary",
		maxInjectedEntries: 3,
		minKeywordLen: 3,
		scanToolOutput: true,
		maxToolOutputScanChars: 8000,
		packMaxSizeMb: 100,
		packMaxUncompressedMb: 500,
		packActivateRequiresPermission: true,
	},
	outline: {
		enabled: false,
		replaceSpec: false,
		// Owner decision 2026-11-12: "auto" once the import state, the model's notice, the admin
		// tools and the read-only line on the old files exist (outline P2 PR 12b2).
		specImport: "auto",
	},
	requestEvidence: {
		ringEnabled: true,
		ringRequestBytes: DEFAULT_RECORDING_REQUEST_BYTES,
		ringResponseBytes: DEFAULT_RECORDING_RESPONSE_BYTES,
		autoPin: "off",
	},
	storageRetention: {
		toolCallPayloads: { retentionDays: null, autoCleanup: false },
		messageHistory: { retentionDays: null, autoCleanup: false },
	},
	tableRetention: tableRetentionDefaults(),
	plugins: {
		enabled: true,
	},
	agent: {
		// Deliberately empty on a fresh install — same reasoning as `summaryModel`
		// below. Shipping a concrete model here names a provider the user has not
		// configured, and every downstream failure then blames that phantom model
		// instead of the real cause ("no default model configured"). The setup
		// wizard makes selecting one a hard gate before anything can run.
		defaultModel: "",
		// 全部允许：新建叙述者默认不逐条审批工具调用，改为依赖危险反思档位
		// （dangerReflectionLevel = standard）在真正高风险操作上暂停。
		defaultPermissionMode: "bypassPermissions",
		notificationPolicy: { allowSend: false },
		defaultNarratorVisibility: "auto",
		defaultNarratorWriteAudience: "auto",
		defaultStartInPlanMode: false,
		// Deliberately empty: an unset summary model follows the default model
		// (resolveConfiguredSummaryModel). Shipping a concrete model here would
		// present a provider the user never configured as a real selection, and
		// `checkSummaryModelAvailable` would then fail it and open the picker on a
		// fresh install.
		summaryModel: "",
		translationModel: "__summary__",
		promptOptimizeModel: "__summary__",
		promptOptimizeContextMaxMessages: PROMPT_OPTIMIZE_CONTEXT_MESSAGES.default,
		customModels: [],
		hiddenModels: [],
		maxTurns: 1000,
		subagentModels: {
			explore: "",
			plan: "",
			search: "",
			review: "",
		},
		subagentAllowedModels: {
			explore: [],
			plan: [],
			general: [],
			search: [],
			review: [],
		},
		subagentModelReasoningEfforts: {},
		legacyEncoding: false,
		freshShellEnv: false,
		translateReasoning: false,
		defaultRelaxedPlan: false,
		planModeAllowInlinePlan: true,
		planReflectionAutoApprove: false,
		planReflectionAllowAutoCompact: false,
		questionReflectionEnabled: false,
		permissionRuleAutoApprove: false,
		computerUse: { enabled: false },
		questionReflectionTimeoutMs: 300_000,
		dangerReflectionLevel: "standard",
		dangerReflectionRules: [],
		dangerReflectionEnabled: true,
		dangerSkipReadOnlyConfirmations: false,
		whitelistDirs: [],
		blacklistDirs: [],
		commandWhitelist: [],
		commandBlacklist: [],
		autoContinuationMode: "protectedOnly",
		maxTransientRetries: 10,
		maxToolCallsPerResponse: 32,
		silentToolCallThreshold: 50,
		pipelineUnusedToolCallThreshold: 10,
		behaviorFenceInterval: -1,
		tasksReminderInterval: 15,
		remindEmptyTasks: true,
		behaviorFenceAttachTasks: true,
		defaultReasoningEffort: "max",
		reasoningEffortBlocklist: [],
		retryBackoffCeilMs: 20_000,
		firstTokenTimeoutMs: 300_000,
		autoCompactKeepPairs: 2,
		compactMaxRetries: DEFAULT_COMPACT_RETRY_LIMIT,
		queueDuringCompaction: true,
		compactUsePrimaryModel: false,
		codeMode: false,
		contextThresholds: cloneDefaultContextThresholds(),
		liveCompact: {
			enabled: false,
			localCut: true,
			stageFold: true,
			preset: "latest",
			ingressMinTokens: 0,
			minTokens: 0,
			keepRounds: 3,
			maxRewriteRatio: 8,
			minResultTokens: 1_000,
		},
	},
	workspace: {
		localExecutor: true,
	},
	narratorBlocks: {
		write: true,
		read: true,
		compactJson: true,
		singleCopyDefaultsVersion: 1,
		singleCopyBackfillResumeVersion: 0,
	},
	auth: {
		jwtSecret: "",
		registrationOpen: true,
		trustedProxyCidrs: ["127.0.0.0/8", "::1/128"],
		// Only the two fields that mean anything before the admin fills the rest in.
		// Every other LDAP field stays optional so a fresh install carries no
		// half-configured directory.
		ldap: {
			enabled: false,
			url: "",
		},
	},
	oauth: {
		externalWebSocket: {
			ticketTtlMs: 30_000,
			maxTickets: 4096,
			maxFrameBytes: 65_536,
			allowedOrigins: [],
			maxSubscriptionsPerFrame: 20,
			maxSubscriptionsPerConnection: 50,
			maxGlobalConnections: 1000,
			maxConnectionsPerToken: 8,
			maxConnectionsPerGrant: 16,
			maxConnectionsPerClient: 256,
			maxConnectionsPerUser: 32,
			maxBufferedAmount: 1_048_576,
		},
	},
	routines: {
		disabledRoutines: [],
		enabledRoutines: [],
		toolModes: {},
	},
	customApiProviders: [],
	openaiProviders: [],
	anthropicProviders: [],
	geminiProviders: [],
	codex: {
		loadBalancingMode: "tier-balanced",
		tierOrder: [...DEFAULT_CODEX_TIER_ORDER],
		useWebSocket: true,
		useWebSearch: true,
		useImageGeneration: true,
		// Present the built-in Codex adapter as the real Codex CLI by default.
		userAgentMode: "codex",
	},
	// Empty by default: the built-in reference price table in
	// server/lib/model-pricing.ts applies until an operator corrects a row.
	pricing: {
		overrides: {},
	},
	search: {
		channels: [
			{ id: "native", kind: "native", enabled: true },
			{ id: "subagent", kind: "subagent", enabled: false, maxTurns: 4 },
		],
		customProviders: [],
		defaultTimeoutMs: 60_000,
		maxOutputChars: 24_000,
	},
	update: { ...DEFAULT_UPDATE_SETTINGS },
	remoteAccess: {
		enabled: false,
		signalUrl: "",
		stunUrls: [],
		iceIPAllowlist: [],
		iceInterfaceAllowlist: [],
		iceNetworkTypes: ["udp4", "udp6"],
		allowLocalhost: false,
		leaseSeconds: 300,
	},
	vnet: {
		enabled: true,
		allowAnonymousRelay: false,
		maxPeersPerNetwork: 64,
		maxMessageBytes: 1024 * 1024,
		udp: {
			enabled: true,
			host: "0.0.0.0",
			port: 0,
		},
	},
	shares: {
		defaultExpiryHours: 24,
		maxFileSizeMb: 4096,
	},
	devices: {
		rpcTimeoutMs: 120_000,
		maxRpcBytes: 10 * 1024 * 1024,
		maxConcurrentRpcPerDevice: 64,
		rpcConcurrencyDefaultsVersion: 1,
		transferChunkBytes: 1024 * 1024,
		transferConcurrency: 4,
		maxConcurrentTransfersPerDevice: 2,
		transferVerify: "crc32c",
		allowPlaintextEnrollmentOnPrivateNetwork: false,
	},
};

/**
 * Runtime documentation for every leaf setting, keyed by dot-path.
 * Kept alongside DEFAULTS so changes stay in sync.
 */
export const SETTING_DOCS: Record<string, FieldDoc> = {
	"speech.enabled": { desc: "启用独立语音识别与合成 API。", type: "boolean" },
	"speech.providers": { desc: "独立语音提供商及 ASR/TTS 协议配置。", type: "array" },
	customApiProviders: {
		desc: "通过自定义供应商面板维护的结构化 API 供应商配置。密钥由对应面板管理，不作为普通文本设置展示。",
		type: "array",
	},
	openaiProviders: {
		desc: "通过 OpenAI 兼容供应商面板维护的结构化配置，包括模型、协议和连接设置。",
		type: "array",
	},
	anthropicProviders: {
		desc: "通过 Anthropic 兼容供应商面板维护的结构化配置。",
		type: "array",
	},
	geminiProviders: {
		desc: "通过 Gemini 供应商面板维护的结构化配置。",
		type: "array",
	},
	"tokendance.apiKey": {
		desc: "TokenDance 后端专用凭证，仅通过平台授权写入，不在设置 API 返回。",
		type: "string",
	},
	"tokendance.disabled": { desc: "暂停 TokenDance 模型使用但保留连接。", type: "boolean" },
	"tokendance.generation": { desc: "TokenDance 连接版本，用于取消旧代请求。", type: "number" },
	"diagnostics.mainThreadProfiler.enabled": {
		desc: "主线程阻塞分析：持续采样调用栈并给请求、WS 消息、定时器等入口计时，卡顿时记下是谁占住了主线程。默认关闭；数据库语句计时在开启后重启才生效。",
		type: "boolean",
	},
	"diagnostics.mainThreadProfiler.stallThresholdMs": {
		desc: "主线程卡住多少毫秒才记一条卡顿，默认 200，范围 50–60000。",
		type: "number",
	},
	"diskSafety.mode": {
		desc: "磁盘安全策略：enforce 拒绝危险写入；warn 仅提示；off 关闭。管理员可临时覆盖，普通工具权限不会绕过。",
		type: "string",
	},
	"diskSafety.warningFreeMb": { desc: "剩余空间警告阈值（MiB），默认 1024。", type: "number" },
	"diskSafety.warningFreePercent": {
		desc: "剩余空间百分比警告阈值，默认 5；字节或百分比任一命中即警告。",
		type: "number",
	},
	"diskSafety.blockFreeMb": {
		desc: "拒绝文件写入和不透明命令的剩余空间阈值（MiB），默认 256。",
		type: "number",
	},
	"diskSafety.criticalFreeMb": {
		desc: "数据目录达到此阈值（MiB）时停止普通工具所在轮次（包括只读工具的历史写入），默认 64；取消后台任务仍放行。",
		type: "number",
	},
	"diskSafety.reserveMb": {
		desc: "实际写入后留给 WAL/结果记录的预算（MiB），默认 32。",
		type: "number",
	},
	"diskSafety.checkIntervalMs": {
		desc: "每个磁盘 OS 空间查询最短间隔（毫秒），默认 10000。",
		type: "number",
	},
	"diskSafety.pathCacheTtlMs": {
		desc: "路径到磁盘映射缓存期限（毫秒），默认 60000。",
		type: "number",
	},
	"diskSafety.probeTimeoutMs": {
		desc: "单次磁盘检测等待预算（毫秒），默认 1000，最大 2000；超时视为未知。",
		type: "number",
	},
	// ── server ──────────────────────────────────────────────────────────
	"server.port": {
		desc: "服务器监听端口。在设置页保存后立即切换；直接改配置文件时重启后生效。",
		type: "number",
	},
	"server.host": {
		desc: '服务器监听地址。"localhost" 仅本机访问，"auto-lan" 每次启动自动取第一个局域网 IP，失败回退本机；"0.0.0.0" 监听所有 IPv4 网卡。在设置页保存后立即切换；直接改配置文件时重启后生效。',
		type: "string",
	},
	"server.openBrowser": {
		desc: '服务器启动时是否自动打开浏览器。"off" 不打开，"browser" 打开浏览器标签，"app" 打开 PWA 窗口。',
		type: "string",
		valid: '"off" | "browser" | "app"',
	},
	"server.allowedOrigins": {
		desc: "额外允许跨源读取 /api/* 的来源（逐字匹配，如 https://ide.example.com）。同源、本机回环（localhost/127.x）以及编辑器 webview 来源本身就被允许，无需在此列出；只有部署在其他非本机主机上的前端才需要配置。",
		type: "string[]",
	},
	"server.tls.enabled": {
		desc: "是否启用 HTTPS。启用后需要配置 certFile 和 keyFile。",
		type: "boolean",
	},
	"server.tls.autoReissue": {
		desc: "启动时，本机 IP 变化、证书有效期超过 825 天，或剩余不足 30 天，则自动重新签发内置证书，保留原 CA。默认开启。",
		type: "boolean",
	},
	"server.tls.certFile": {
		desc: "PEM 格式 TLS 证书文件路径。",
		type: "string",
	},
	"server.tls.keyFile": {
		desc: "PEM 格式 TLS 私钥文件路径。",
		type: "string",
	},
	"server.tls.passphrase": {
		desc: "私钥密码（如果私钥已加密）。可选。",
		type: "string",
	},
	"server.tls.caFile": {
		desc: "CA 证书文件路径，覆盖系统默认信任的 CA。可选。",
		type: "string",
	},

	// ── database ────────────────────────────────────────────────────────
	"database.backend": {
		desc: '数据库后端选择。默认 "sqlite"；设为 "postgres" 时必须同时在环境变量中提供 NF_DATABASE_URL（或 DATABASE_URL），连接串不允许写入本文件（设置接口对所有登录用户可见）。缺失时使用 sqlite；未知的值会在启动时报错。重启后生效。',
		type: "string",
		valid: '"sqlite" | "postgres"',
	},
	"database.postgres.max": {
		desc: "PostgreSQL 连接池上限（非敏感调优项）。仅在 backend 为 postgres 时生效。",
		type: "number",
	},
	"database.postgres.connectTimeout": {
		desc: "PostgreSQL 连接超时（秒，非敏感调优项）。仅在 backend 为 postgres 时生效。",
		type: "number",
	},

	// ── proxy ───────────────────────────────────────────────────────────
	"proxy.mode": {
		desc: 'NarraFork 服务端访问外网时的默认代理模式，不影响终端、git 等命令。默认 "direct" 直连不走代理，"system" 跟随系统代理（读取启动时的 HTTPS_PROXY/HTTP_PROXY/ALL_PROXY 环境变量，Windows 上没有时读系统设置），"custom" 使用手动配置的 URL。本地/回环目标始终豁免。',
		type: "string",
		valid: '"direct" | "system" | "custom"',
	},
	"proxy.url": {
		desc: '自定义代理 URL，仅 mode 为 "custom" 时使用。支持 http/https 协议，仅填 host:port 时默认按 http 处理。',
		type: "string",
	},
	"proxy.noProxyRules": {
		desc: "直连规则（no_proxy）。每条含 match（wildcard / regex）、pattern、enabled。内置 HTTP 通道按目标豁免；插件提供商不按目标豁免。交互浏览器只收到部分通配主机规则，裸主机在 Chromium 里不是「主机及其子域」。规则只能直连，不能强制走代理。",
		type: "array",
	},

	// ── paths ───────────────────────────────────────────────────────────
	"paths.defaultProjectDir": {
		desc: "默认项目目录：未指定目录时新会话的工作目录，也是新建项目时的默认父目录。必须是已存在的目录；为空表示未设置，此时需要用户手动选择目录。",
		type: "string",
	},
	"paths.extraWritableDirs": {
		desc: "浏览器内编辑器额外允许写入的目录（绝对路径）。默认只允许写入叙述者自己的 worktree；此处每一项都会扩大写入范围，请只填确实需要编辑的目录。符号链接会被解析后再校验，凭据文件（settings.json、数据库、~/.ssh 等）即使在允许目录内也仍然拒绝写入。",
		type: "string[]",
	},

	// ── knowledge ───────────────────────────────────────────────────────
	"knowledge.injectMode": {
		desc: '知识库被动注入模式。"summary"=自动注入命中条目摘要；"off"=关闭被动注入。',
		type: "string",
	},
	"knowledge.maxInjectedEntries": {
		desc: "每轮自动注入的最大知识条目数（控制上下文增长）。",
		type: "number",
	},
	"knowledge.minKeywordLen": {
		desc: "触发匹配的最小关键词长度（与 trigram >= 3 对齐）。",
		type: "number",
	},
	"knowledge.scanToolOutput": {
		desc: "是否扫描工具输出（如日志）以匹配知识库并注入提醒。",
		type: "boolean",
	},
	"knowledge.maxToolOutputScanChars": {
		desc: "扫描工具输出前截断到的最大字符数（性能保护）。",
		type: "number",
	},
	"knowledge.packMaxSizeMb": {
		desc: "Pack 归档上传的最大体积（MB，zip/tar.gz）。",
		type: "number",
	},
	"knowledge.packMaxUncompressedMb": {
		desc: "Pack 解压后总大小上限（MB，防 zip bomb）。",
		type: "number",
	},
	"knowledge.packActivateRequiresPermission": {
		desc: "PackActivate 是否需要用户显式批准（它会改变叙述者的目录访问范围）。",
		type: "boolean",
	},

	// ── outline ─────────────────────────────────────────────────────────
	"outline.enabled": {
		desc: "大纲系统（块大纲、时间轴、导图）的总开关，开发中，默认关闭。关闭时大纲的 agent 工具不出现、接口返回 404、导航不显示，所有会话都按 Dynamic Spec（spec://）会话运行。打开后新建的根会话把任务记在大纲里；还在用 spec:// 的旧会话按 outline.specImport 导入大纲（导入后改用大纲记任务，spec:// 的数据保留不删）。知识库不受影响。",
		type: "boolean",
		valid: "true / false，默认 false",
	},
	"outline.replaceSpec": {
		desc: "大纲系统（文件版）替换 Dynamic Spec 的开关，默认关闭，设置页「Agent」里可以打开。打开后所有还在用 spec:// 的会话（包括已有的）从下一次请求起改用步骤清单和目标：会话用 Steps 工具列步骤，/goal 变成会话必须办结的目标，知识写进仓库文件；会话不能再读写 spec://，行为边界仍由人在面板里写。会话里没做完的 spec 任务会在第一次使用时带过来，spec:// 的数据保留不改，关掉开关就恢复原样。和 outline.enabled（旧的块大纲）无关。",
		type: "boolean",
		valid: "true / false，默认 false",
	},
	"outline.specImport": {
		desc: "大纲开关打开后，还在用 Dynamic Spec（spec://）记任务的旧会话怎样导入大纲。导入把会话当前的 spec 文件、任务和行为边界写进会话的大纲空间，逐条核对后把会话改成用大纲记任务；Dynamic Spec 的数据保留不删。auto（默认）：在会话下一次开始运行前（小会话）和后台在会话空闲时导入，也可以在 Spec 面板点「现在导入」；manual：只在 Spec 面板点「现在导入」（或管理员在设置页「大纲导入」重导）时导入；off：不导入。导入的状态、需要处理的会话、按会话重导和退回见设置页「大纲导入」。",
		type: "string",
		valid: "auto / manual / off，默认 auto",
	},
	"outline.specLossCutoff": {
		desc: "「旧 Spec 面板可能吞掉的内容」排查第一次在本机运行的时间（系统内部使用，由排查自己写入，不要手动修改）。这个时间之后人在 Spec 面板的保存用的是修复后的编辑器，删掉的内容算有意删除，排查不再看。",
		type: "string",
	},

	// ── plugins ─────────────────────────────────────────────────────────
	"requestEvidence.ringEnabled": {
		desc: "循环录制近期模型/API 请求与响应（请求证据），默认开启。使用 /save_dump 或报错卡片、使用历史固定证据，不打断会话。设置立即生效。",
		type: "boolean",
	},
	"requestEvidence.ringRequestBytes": {
		desc: "循环窗口请求侧容量（字节），默认 16MiB，范围 0 或 1KiB..512MiB。0 关闭该侧循环录制，不影响 autoPin=all。",
		type: "number",
	},
	"requestEvidence.ringResponseBytes": {
		desc: "循环窗口响应侧容量（字节），默认 128MiB，范围 0 或 1KiB..2GiB。0 关闭该侧循环录制，不影响 autoPin=all。",
		type: "number",
	},
	"requestEvidence.autoPin": {
		desc: '自动固定策略："off" 只在手动保存时固定；"errors" 请求报错结束时自动固定；"all" 每个请求从开始就固定（不受循环容量限制，可能占用大量磁盘）。单份固定保存有 512MiB 安全上限。',
		type: '"off" | "errors" | "all"',
	},
	"plugins.enabled": {
		desc: "是否启用插件子系统（默认启用）。环境变量 NF_PLUGINS_ENABLED / NARRAFORK_PLUGINS_ENABLED 若设置则优先，可作为应急关闭开关。",
		type: "boolean",
	},

	"remoteAccess.enabled": {
		desc: "启用已安装并验证的远程访问组件；默认关闭，不自动下载。",
		type: "boolean",
	},
	"remoteAccess.signalUrl": { desc: "显式配置的 WSS 信令协调服务地址。", type: "string" },
	"remoteAccess.stunUrls": { desc: "STUN 地址列表；不支持 TURN 或业务中继。", type: "string[]" },
	"remoteAccess.iceIPAllowlist": { desc: "限制 ICE 绑定的本机 IP 列表。", type: "string[]" },
	"remoteAccess.iceInterfaceAllowlist": { desc: "限制 ICE 绑定的网络接口。", type: "string[]" },
	"remoteAccess.iceNetworkTypes": { desc: "允许的 UDP 网络类型 udp4/udp6。", type: "string[]" },
	"remoteAccess.allowLocalhost": {
		desc: "仅用于显式本机测试的 loopback ICE 与 ws 信令选项。",
		type: "boolean",
	},
	"remoteAccess.leaseSeconds": { desc: "信令发现租约秒数（60–3600）。", type: "number" },
	// ── vnet ────────────────────────────────────────────────────────────
	"vnet.enabled": {
		desc: "启用应用层虚拟网络 relay。用于 Bun 应用间通过虚拟地址通信。",
		type: "boolean",
	},
	"vnet.relayToken": {
		desc: "外部 Bun 应用连接 /ws/vnet 时可使用的共享 relay token。为空时仅支持 JWT 或显式匿名。",
		type: "string",
	},
	"vnet.allowAnonymousRelay": {
		desc: "是否允许无 JWT/无 relayToken 的 vnet relay 连接。默认关闭，仅建议本地实验使用。",
		type: "boolean",
	},
	"vnet.maxPeersPerNetwork": {
		desc: "单个虚拟网络允许的最大 peer 数。",
		type: "number",
	},
	"vnet.maxMessageBytes": {
		desc: "单个 vnet relay 消息的最大字节数。",
		type: "number",
	},
	"vnet.udp.enabled": {
		desc: "是否启用 UDP rendezvous / 基础打洞。失败时自动降级为 relay-only。",
		type: "boolean",
	},
	"vnet.udp.host": {
		desc: "UDP rendezvous 监听地址。",
		type: "string",
	},
	"vnet.udp.port": {
		desc: "UDP rendezvous 监听端口。0 表示自动分配。",
		type: "number",
	},

	// ── devices（远程设备上的执行器）───────────────────────────────────────────
	"devices.rpcTimeoutMs": {
		desc: "远端工具操作（文件/命令/git）单次 RPC 的超时时间（毫秒）。",
		type: "number",
	},
	"devices.maxRpcBytes": {
		desc: "单个 RPC 结果/流可承载的最大字节数，超出在执行器侧截断。",
		type: "number",
	},
	"devices.maxConcurrentRpcPerDevice": {
		desc: "每个设备允许的最大并发短 RPC 数，默认 64。长期打开的 PTY 会话（pty.open）不占用此配额，但 pty.write/resize/kill 等短调用仍会占用。",
		type: "number",
	},
	"devices.rpcConcurrencyDefaultsVersion": {
		desc: "RPC 并发默认值的一次性迁移版本（系统内部使用）。",
		type: "number",
	},
	"devices.transferChunkBytes": {
		desc: "文件传输的分块大小（字节）。默认 1 MiB。",
		type: "number",
	},
	"devices.transferConcurrency": {
		desc: "单个传输内并行飞行的分块数。默认 4。",
		type: "number",
	},
	"devices.maxConcurrentTransfersPerDevice": {
		desc: "每个设备允许的最大并发传输数。默认 2。",
		type: "number",
	},
	"devices.transferVerify": {
		desc: '文件传输的整文件校验策略。"sha256" 仅在上传方向（服务器→设备）做端到端强校验；下载方向（设备→服务器）依赖传输层可靠性 + 精确字节数校验。',
		type: "string",
		valid: '"crc32c" | "sha256" | "none"',
	},
	"devices.allowPlaintextEnrollmentOnPrivateNetwork": {
		desc: "允许在内网明文 http 下使用一键安装命令自动领取设备密钥。默认关闭：一键安装会让安装命令本身成为凭据，https 下该交换是加密的，明文 http 下不是——开启表示你接受设备密钥在注册那一次以明文经过内网。无论此项如何设置，公网可路由地址上的明文 http 一律拒绝发放密钥；关闭时可改用「手动粘贴密钥」方式安装。内网判定仅限字面 IP 地址，主机名一律不适用（服务器无法验证域名实际解析到哪个网络）。",
		type: "boolean",
	},

	// ── agent ───────────────────────────────────────────────────────────
	"agent.modelRoutingGrants": {
		desc: "管理员本人通过设置页单独授予 ModelRouting 的写权限，默认关闭。不能通过通用设置或 Agent 修改。",
		type: "array",
	},
	"agent.modelRouting": {
		desc: "自动选源的默认规则与模型例外。未配置时依次考虑沿用来源、订阅和参考价。请使用 ModelRouting 管理。",
		type: "object",
	},
	"agent.defaultModel": {
		desc: '新建叙述者的默认模型。格式为 "provider:modelId"，如 "anthropic:claude-sonnet-4.6"。留空表示未配置：此时任何依赖默认模型的操作都会直接报错，而不会回退到某个硬编码模型（回退会让报错指向用户从未选择过的 provider）。',
		type: "string",
	},
	"agent.defaultPermissionMode": {
		desc: "新建叙述者的默认权限模式。控制工具调用是否需要用户批准（不包含计划模式）。",
		type: "string",
		valid: '"default" | "acceptEdits" | "bypassPermissions" | "readOnly" | "dontAsk"',
	},
	"agent.defaultNarratorVisibility": {
		desc: "新建叙述者的默认可见性，仅在未显式指定时生效。auto 保持章节叙述者 project、独立叙述者 private；不改变已有会话或分叉继承。可操作性由独立的 defaultNarratorWriteAudience 配置决定，并按最终可见性收窄。",
		type: "string",
		valid: '"auto" | "private" | "public"',
	},
	"agent.defaultNarratorWriteAudience": {
		desc: "新建叙述者的默认可操作性，仅在未显式指定 writeAudience 时生效。auto 随最终可见性采用最宽合法写权限；owner、project、public 会按最终可见性收窄，绝不扩大可见性。不改变已有会话、分叉或子代理的继承。",
		type: "string",
		valid: '"auto" | "owner" | "project" | "public"',
	},
	"agent.defaultStartInPlanMode": {
		desc: "新建叙述者是否默认进入计划模式。计划模式是独立 trait，不再作为权限模式保存。",
		type: "boolean",
	},

	"agent.summaryModel": {
		desc: "用于生成摘要的模型。用于压缩上下文、标题生成等辅助任务。应选择速度快成本低的模型。留空则跟随默认模型。",
		type: "string",
	},
	"agent.translationModel": {
		desc: "用于翻译 reasoning/thinking 块的模型。默认 __summary__，动态跟随 summaryModel。",
		type: "string",
	},
	"agent.promptOptimizeModel": {
		desc: "用于提示词一键优化的模型。默认 __summary__，动态跟随 summaryModel。",
		type: "string",
	},
	"agent.promptOptimizeContextMaxMessages": {
		desc: "优化提示词时附带的历史消息数。默认 3 条。",
		type: "number",
		valid: "1-50, 默认 3",
	},
	"agent.customModels": {
		desc: '自定义模型列表，添加到 UI 模型选择器。每项包含 value("provider:modelId")、label(显示名)、provider(可选)。',
		type: "array",
	},
	"agent.hiddenModels": {
		desc: "隐藏的模型列表。这些模型不会在 UI 模型选择器中显示，但仍可通过 API 使用。",
		type: "string[]",
	},
	"agent.maxTurns": {
		desc: "叙述者会话的最大轮次。达到后 agent loop 停止。范围 1-1000。在 80% 时会发送 wrap-up 提醒。",
		type: "number",
		valid: "1-1000, 默认 1000",
	},
	"agent.subagentModels.explore": {
		desc: "explore 子代理的默认模型。空字符串表示跟随父会话的模型。",
		type: "string",
	},
	"agent.subagentModels.plan": {
		desc: "plan 子代理默认模型。空字符串表示跟随父会话的模型。",
		type: "string",
	},
	"agent.subagentModels.search": {
		desc: "search 子代理默认模型。空字符串表示跟随父会话的模型。",
		type: "string",
	},
	"agent.subagentModels.review": {
		desc: "review 子代理默认模型。空字符串表示跟随父会话的模型。",
		type: "string",
	},
	"agent.subagentAllowedModels.explore": {
		desc: "explore 子代理允许的模型池。空数组表示无限制，可使用任何模型。",
		type: "string[]",
	},
	"agent.subagentAllowedModels.plan": {
		desc: "plan 子代理允许的模型池。空数组表示无限制。",
		type: "string[]",
	},
	"agent.subagentAllowedModels.general": {
		desc: "general 子代理允许的模型池。空数组表示无限制。",
		type: "string[]",
	},
	"agent.subagentAllowedModels.search": {
		desc: "search 子代理允许的模型池。空数组表示无限制。",
		type: "string[]",
	},
	"agent.subagentAllowedModels.review": {
		desc: "review 子代理允许的模型池。空数组表示无限制。",
		type: "string[]",
	},
	"agent.subagentModelReasoningEfforts": {
		desc: "子代理模型池的可选固定思考等级。仅影响之后新建的子代理，覆盖调用方指定等级；缺席条目不覆盖原有继承。",
		type: "object",
		valid:
			"explore/plan/search/review/general；每类最多 50 项；模型引用最长 200；等级 none/low/medium/high/xhigh/max；默认 {}",
	},
	"agent.legacyEncoding": {
		desc: "启用非 UTF-8 编码检测（GBK、Shift_JIS 等）。启用后文件读写使用 chardet 自动检测并保留原始编码。禁用时仅使用 UTF-8。",
		type: "boolean",
	},
	"agent.freshShellEnv": {
		desc: "启用后 Bash 工具通过 login shell 加载最新环境变量，而非继承服务器进程环境。适用于服务器启动后修改了 shell 配置的场景。",
		type: "boolean",
	},
	"agent.translateReasoning": {
		desc: "启用后，每个 reasoning/thinking 块完成后自动通过 translationModel 翻译成用户语言（非英文时）。",
		type: "boolean",
	},
	"agent.defaultRelaxedPlan": {
		desc: "新建叙述者的 relaxed plan 默认值。启用时 plan 模式下工具保持完全可用；禁用时 plan 模式限制为只读工具集合。",
		type: "boolean",
	},
	"agent.planModeAllowInlinePlan": {
		desc: "是否允许 plan mode 内联计划（ExitPlanMode 的 inline_plan 参数）。关闭后仅支持 plan 文件形式，ExitPlanMode 的工具 schema、描述与计划模式系统提示会同步移除内联选项，计划内容只从指定的 plan 文件读取。默认开启。",
		type: "boolean",
	},
	"agent.planReflectionAutoApprove": {
		desc: "启用后，在允许编辑/全部允许模式下，ExitPlanMode 会先运行计划反思；反思确认后自动批准计划并跳过人工审批。",
		type: "boolean",
	},
	"agent.planReflectionAllowAutoCompact": {
		desc: "启用后，ExitPlanMode 计划反思可以选择自动批准并重置上下文，将计划写入 Conversation Context 后开始执行。默认关闭。",
		type: "boolean",
	},
	"agent.questionReflectionEnabled": {
		desc: "启用后，AskUserQuestion 在全部允许模式下等待超时仍未回答时，会自动运行 question reflection 并提交答案。",
		type: "boolean",
	},
	"agent.permissionRuleAutoApprove": {
		desc: "仅人类管理员可开启。全部允许模式下，危险反思开启（任一档位）时，单条叙述者权限规则申请默认由专门的严格反思审批，不等人；本开关让危险反思关闭的会话也这样处理，否则须人工批准。申请始终绑定当前工具执行。应用授权防护，并非操作系统沙箱。默认关闭。",
		type: "boolean",
	},
	"agent.questionReflectionTimeoutMs": {
		desc: "AskUserQuestion 自动 question reflection 的等待时间（毫秒）。默认 300000，即 5 分钟。",
		type: "number",
		valid: "10000-3600000，默认 300000",
	},
	"agent.dangerReflectionLevel": {
		desc: "全部允许模式下危险反思的全局档位：off 关闭；light 只拦截明确危险操作，放行未知/未分类 Bash 和仅写入系统临时目录（如 /tmp）的操作；standard 拦截中高风险；strict 拦截所有已分类风险。",
		type: "off | light | standard | strict",
	},
	"agent.dangerReflectionRules": {
		desc: "自定义危险反思规则：每条含正则、触发等级与反思提示。工具调用命中正则时（Bash 匹配每条子命令，其余工具匹配工具名），按该等级与提示参与危险判定，与内置判定取更严重者；最多 50 条。",
		type: "CustomDangerRule[]",
	},
	"agent.dangerReflectionEnabled": {
		desc: "兼容旧配置的危险反思开关。新配置优先使用 dangerReflectionLevel；false 等价于 off，true 等价于 standard。",
		type: "boolean",
	},
	"agent.dangerSkipReadOnlyConfirmations": {
		desc: "危险反思模式下跳过只读操作的二次确认；Edit 视为可恢复操作，不触发安全暂停；删除、明确危险执行模式、环境注入、无法分析/未分类 Bash、混合了用户路径的外部写入等仍按当前档位判断；仅写入系统临时目录（如 /tmp）的外部写入按 medium 处理，宽松档不再暂停。",
		type: "boolean",
	},
	"agent.autoContinuationMode": {
		desc: "自动续跑模式：每轮结束后如果 spec 任务仍未完成，是否自动继续。always=总是续跑；blockStop=只剩 blocked 任务时停止；protectedOnly=仅当有未完成的 protected 任务时续跑；off=从不续跑。叙述者可单独覆盖此默认值。",
		type: "string",
		valid: "always / blockStop / protectedOnly / off，默认 protectedOnly",
	},
	"agent.maxTransientRetries": {
		desc: "可恢复的 API 错误最大重试次数。-1 表示无限重试；有状态供应商（Responses/Codex）会在外层重建历史后重试。",
		type: "number",
		valid: "-1 = 无限重试, 默认 10",
	},
	"agent.maxToolCallsPerResponse": {
		desc: "每条模型回复允许的工具调用数量上限，超限自动中止叙述者；不是跨整个会话累计的上限。硬上限 128 用于保护历史预算。",
		type: "number",
		valid: "1–128 的整数，默认 32",
	},
	"agent.silentToolCallThreshold": {
		desc: "模型连续执行工具但未输出可见文本达到此次数时，通过 sidecar 要求其简短说明当前工作。-1 表示关闭。",
		type: "number",
		valid: "-1 = 关闭，默认 50",
	},
	"agent.pipelineUnusedToolCallThreshold": {
		desc: "Pipeline 捕获结果连续多少次工具调用未被 ExtractPipeline 使用后，在下一次非 Pipeline 控制工具调用前自动清理。-1 表示关闭。",
		type: "number",
		valid: "-1 = 关闭，正整数，默认 10",
	},
	"agent.behaviorFenceInterval": {
		desc: "行为护栏定期注入的全局默认间隔：每隔 N 个已完成工具调用，通过 sidecar 注入一次行为护栏内容。护栏内容为空时不注入。-1 表示关闭。叙述者可单独覆盖此默认值。",
		type: "number",
		valid: "-1 = 关闭，或 5-1000，默认 -1",
	},
	"agent.tasksReminderInterval": {
		desc: "大纲（tasks.json）定期注入的全局默认间隔：每隔 N 个已完成工具调用，通过 sidecar 注入一次大纲内容。-1 表示关闭。叙述者可单独覆盖此默认值。",
		type: "number",
		valid: "-1 = 关闭，或 5-1000，默认 15",
	},
	"agent.remindEmptyTasks": {
		desc: "还没建立任务时，任务提醒是否照常注入，提示模型建立任务。关闭后空任务列表不再提醒；任务全部完成时的下一阶段提醒和附着的行为护栏不受影响。",
		type: "boolean",
		valid: "true / false，默认 true",
	},
	"agent.behaviorFenceAttachTasks": {
		desc: "行为护栏是否附着到 tasks.json 提醒的全局默认值：开启后，每当 tasks.json 任务提醒注入时一并注入行为护栏内容（护栏内容为空时不注入）。叙述者可单独覆盖此默认值。",
		type: "boolean",
		valid: "true / false，默认 true",
	},
	"agent.defaultReasoningEffort": {
		desc: "全局默认思考强度。叙述者自己的设置优先，其次是模型自己的默认强度，都没有时用这个值；请求时就近降级到模型支持的档位。默认 max。",
		type: "string",
		valid: '"none" | "low" | "medium" | "high" | "xhigh" | "max"，默认 max',
	},
	"agent.retryBackoffCeilMs": {
		desc: "可恢复错误重试退避时间上限（毫秒）。指数退避不会超过此值。默认 20000（20 秒）。",
		type: "number",
		valid: "1000-300000，默认 20000",
	},
	"agent.firstTokenTimeoutMs": {
		desc: "首 token 超时时间（毫秒）。AI API 请求发起后，若在此时间内未收到 text/tool/reasoning/web_search/image_generation/queueEvent 等实质事件，则中断本次请求并按可恢复错误规则重试。0 表示禁用。默认 300000（5 分钟）。",
		type: "number",
		valid: "0-600000，0 = 禁用，默认 300000",
	},
	"agent.customRetryRules": {
		desc: '用户自定义重试规则。每项含 id、match("error"|"output"，缺省 error)、domain(域名关键字)、statusCode、keyword、enabled、note。match 为 "error" 时匹配到的错误视为 transient 进行重试；match 为 "output" 时 keyword 匹配模型可见回复文本（大小写不敏感），命中后删除该回复、写入侧车提示并重新生成（上限 3 次）。',
		type: "array",
	},
	"agent.whitelistDirs": {
		desc: '全局白名单目录。每项含 path、accessLevel("readOnly"|"readWrite"|"full")、enabled。与项目和叙述者级别合并。',
		type: "array",
	},
	"agent.blacklistDirs": {
		desc: '全局黑名单目录。优先级高于白名单。每项含 path、denyLevel("denyWrite"|"denyAll")、enabled。',
		type: "array",
	},
	"agent.commandWhitelist": {
		desc: "全局命令白名单。匹配的命令自动允许执行，无需用户确认。每项含 pattern(Bash 命令模式)、enabled。",
		type: "array",
	},
	"agent.commandBlacklist": {
		desc: "全局命令黑名单。匹配的命令自动拒绝。每项含 pattern、denyPrompt(拒绝提示)、enabled。",
		type: "array",
	},
	"agent.defaultSystemPrompt": {
		desc: "默认系统提示词。所有叙述者在自身 systemPrompt 为空时使用此值作为基础提示。",
		type: "string",
	},
	"agent.browserProxy": {
		desc: "Browser 独立代理覆盖，应用于新会话，不影响已有会话。省略或 default 跟随全局网络代理。",
		type: "object",
		valid: "mode: default | direct | system | custom; url: HTTP(S) 代理地址",
	},
	"agent.computerUse.enabled": {
		desc: "桌面控制（ComputerUse）的唯一开关，默认关闭。管理员打开后一直有效，管理员账号下的会话查看和操作 NarraFork 宿主机的真实桌面时不再审批或反思；关闭时运行中的进程会立即结束。只能由管理员本人在设置页的 Agent 安全防护或会话里弹出的开关上修改，不能通过 NarraForkAdmin 修改。",
		type: "boolean",
	},
	"agent.computerUse.binaryPath": {
		desc: "ComputerUse 工具使用的 open-computer-use 可执行文件绝对路径。留空则依次在 PATH（open-computer-use、ocu）和常见安装位置自动查找；填写后只用该路径，路径无效时直接报错不回退。与开关一样，只能由管理员在设置页修改。",
		type: "string",
	},
	"agent.webFetchPolicy.proxy": {
		desc: "Web Fetch 独立代理覆盖，同时用于 HTTP 抓取与浏览器渲染。省略或 default 跟随全局网络代理。",
		type: "object",
		valid: "mode: default | direct | system | custom; url: HTTP(S) 代理地址",
	},
	"agent.notificationPolicy.allowSend": {
		desc: "为 true 时预先允许 Notification 主动发送钉钉/飞书通知，免逐次审批；只读与严格计划模式仍禁止发送。默认关闭。",
		type: "boolean",
	},
	"agent.webFetchPolicy.allowAll": {
		desc: "为 true 时所有 URL 自动允许抓取，无需用户批准。",
		type: "boolean",
	},
	"agent.webFetchPolicy.whitelist": {
		desc: "URL 关键词白名单。匹配的 URL 自动允许。每项含 pattern、enabled。",
		type: "array",
	},
	"agent.webFetchPolicy.blacklist": {
		desc: "URL 关键词黑名单。优先级高于白名单。匹配的 URL 自动拒绝。每项含 pattern、enabled。",
		type: "array",
	},
	"agent.reasoningEffortBlocklist": {
		desc: "思考强度黑名单。默认向所有模型发送思考强度（另有内置规则排除 4.6 之前的 Claude）；上游拒绝该参数时把模型加到这里。每项含 pattern、enabled；pattern 为不区分大小写的子串，或 /正则/flags。",
		type: "array",
	},
	"agent.contextThresholds.standard.compactStart": {
		desc: "标准模型开始压缩的上下文使用百分比(50-100)。达到此阈值时触发压缩检查。",
		type: "number",
	},
	"agent.contextThresholds.large.compactStart": {
		desc: "大模型开始压缩的上下文使用百分比(10-100)。达到此阈值时触发压缩检查。",
		type: "number",
	},
	"agent.autoCompactKeepPairs": {
		desc: "自动压缩时在压缩摘要之后保留的最近 user/assistant 对话轮数。",
		type: "number",
	},
	"agent.compactMaxRetries": {
		desc: "每次上下文压缩的自动重试次数。-1 表示不限次数，0 表示关闭；手动选定的替换模型仍可在当前请求失败后使用。",
		type: "number",
		valid: `-1 或非负整数，默认 ${DEFAULT_COMPACT_RETRY_LIMIT}`,
	},
	"agent.queueDuringCompaction": {
		desc: "叙述者正在进行上下文压缩时，新发送的用户消息是否排队等压缩完成后再执行。开启时消息进入队列（可编辑、可取消），压缩结束后自动开始该轮次；关闭时立即发送，与压缩并发。无论开关如何，用户都可以在发送菜单中选择插队立即执行。",
		type: "boolean",
		valid: "true / false，默认 true",
	},
	"agent.codeMode": {
		desc: "程序化工具调用的默认开关。开启后叙述者多一个 Script 工具：模型写一段 JavaScript，在脚本里批量调用其他工具，只把脚本打印的内容带回上下文；脚本里的每个调用仍单独走权限审批。叙述者可单独覆盖此默认值。",
		type: "boolean",
		valid: "true / false，默认 false",
	},
	"agent.compactUsePrimaryModel": {
		desc: "使用当前会话的主模型进行上下文压缩：通过复用主模型最近一次请求的 prompt 缓存前缀分叉生成摘要，在复用缓存的同时获得主模型的高质量压缩结果。不可复用时自动回退到摘要模型。叙述者可单独覆盖此默认值。",
		type: "boolean",
		valid: "true / false，默认 false",
	},

	// ── liveCompact ─────────────────────────────────────────────────────
	"agent.liveCompact.enabled": {
		desc: "边做边压（Live Compact）总开关。开启后在送给模型的投影里，把已完成的陈旧工具结果折叠成可回读的卡片：单条超大结果入站即折叠（L1），上下文超过起步线后把更早轮次的结果折叠（L2），Penro Loop 判定划算时邀请模型折叠已完成阶段（L3）。只改模型视图，数据库行与界面原文不变；原文存入归档库，模型用 LiveCompact 工具按归档 ID 读回。每个会话可用状态栏胶囊或 LiveCompact 的 config 动作单独开启/关闭（覆盖全局开关）。默认关闭。",
		type: "boolean",
		valid: "true / false，默认 false",
	},
	"agent.liveCompact.localCut": {
		desc: "Live Compact 的 L2 本地小切：上下文估算用量超过起步线后，把最近 keepRounds 轮之外的工具结果折叠为卡片，并尽量保留切点之前的前缀缓存。关闭后仍保留 L1 入站折叠。默认 true。",
		type: "boolean",
		valid: "true / false，默认 true",
	},
	"agent.liveCompact.stageFold": {
		desc: "Live Compact 的 L3 阶段折叠：Penro Loop 策略按租金与固定成本计算折叠已完成工作组是否划算（或窗口临近压力线时强制放行），划算时在模型视图末尾追加 <live_compact_notice>，模型用 LiveCompact 的 fold 动作把授权的组折叠为摘要并写入 <penro_directory>。摘要只存在于模型视图，原文仍可回读；宿主整段压缩仍保留作最后刹车。默认 true。",
		type: "boolean",
		valid: "true / false，默认 true",
	},
	"agent.liveCompact.preset": {
		desc: "Penro Loop 预设：latest（默认，合并不相邻纯摘要时合计净收益、archive-miss 累计刹车）、paper-v1（固定 λ=1，各段分别校验净收益）、experimental（回读反馈随时间衰减，复用间隔 τ 向基线回归）。切换预设会重建该会话的估算器状态。",
		type: "string",
		valid: 'latest / paper-v1 / experimental，默认 latest',
	},
	"agent.liveCompact.ingressMinTokens": {
		desc: "L1 入站折叠门槛（估算 token）：单条非错误工具结果达到该值即折叠为卡片并归档原文。0 表示使用 Penro 动态门槛（按复用周期 τ 与回读概率 q 计算期望收益），正整数时取动态门槛与该值的较大者。默认 0。",
		type: "number",
		valid: "非负整数，默认 0",
	},
	"agent.liveCompact.minTokens": {
		desc: "L2 本地小切的起步线（估算 token）。0 表示按模型上下文窗口自动推算（窗口的 25%，且不低于 48000）。默认 0。",
		type: "number",
		valid: "非负整数，默认 0",
	},
	"agent.liveCompact.keepRounds": {
		desc: "L2 本地小切始终原样保留的最近已结束工具轮数（一轮 = 一次助手步骤及其全部工具结果）。默认 3。",
		type: "number",
		valid: "非负整数，默认 3",
	},
	"agent.liveCompact.maxRewriteRatio": {
		desc: "L2 本地小切的重写保护：一批折叠要重写的后缀（自第一个切点起的 token）超过净节省量的这个倍数时，推迟这一批，避免缓存重写成本高于收益。0 表示不设保护。默认 8。",
		type: "number",
		valid: "非负整数，默认 8",
	},
	"agent.liveCompact.minResultTokens": {
		desc: "L2 本地小切不折叠短于该估算 token 数的工具结果（小结果留在原文里）。默认 1000。",
		type: "number",
		valid: "正整数，默认 1000",
	},

	// ── workspace ───────────────────────────────────────────────────────
	"workspace.localExecutor": {
		desc: "本地终端和本地后台命令是否经本机执行器的持久会话运行（Linux/macOS）：NarraFork 重启、执行器原地升级都不中断它们。执行器不可用或关闭本项时，新终端在 NarraFork 进程里直接开 PTY、后台命令由 NarraFork 直接启动，都不跨重启（不再使用 dtach）；已有终端不受影响。默认 true。",
		type: "boolean",
		valid: "true / false，默认 true",
	},
	"workspace.executorRoutes": {
		desc: "按能力指定本机工作在哪边执行，键为能力名（fs.read、fs.write、search、git.workspace、exec.foreground、exec.background、terminal），值为 auto（默认，按代码里该能力的阶段）、executor（只走本机执行器；执行器不可用时报错，不悄悄回退）或 inProcess（留在 NarraFork 进程里，用于单项回退）。尚未开放执行器路径的能力（S0）忽略 executor；workspace.localExecutor 关闭时都走进程内。每次修改只影响补丁里列出的能力（auto 删除该项），其余能力保持原样。修改后对新的调用立即生效，不需要重启。",
		type: "object",
		valid: '{ "git.workspace": "executor" } 等；未列出的能力为 auto',
	},

	// ── narratorBlocks ──────────────────────────────────────────────────
	"narratorBlocks.write": {
		desc: "新消息是否以原生块存储（narrator_blocks 表），默认配合 compactJson 只存一份正文。关闭仅用于回滚，新消息回到只写 content_json 的旧格式；已有块格式仍按块维护。默认 true。",
		type: "boolean",
		valid: "true / false，默认 true",
	},
	"narratorBlocks.read": {
		desc: "读取方（模型历史、消息页、External API、导出）是否从块表读取块格式消息的正文。关闭后全部回到读取 content_json，与块表并存期间两者内容一致。默认 true。",
		type: "boolean",
		valid: "true / false，默认 true",
	},
	"narratorBlocks.compactJson": {
		desc: "块格式消息默认只在块表保存一份正文（content_json 写 []，body_rows_only 置 1），compact 标记在列里只留 compact_pending 读取的生命周期存根。只在 SQLite 且 write、read 都开启时生效；旧投影经后台转换、校验和重建索引后自动清理，同步队列从列建行的信封（批量复制、revert、快照导入）建好行后即清理。关闭仅用于显式回滚，新消息恢复兼容投影，既有块正文保持不变。默认 true。",
		type: "boolean",
		valid: "true / false，默认 true",
	},
	"narratorBlocks.singleCopyDefaultsVersion": {
		desc: "稳定单份块存储默认值的一次性迁移版本（系统内部使用）。",
		type: "number",
	},
	"narratorBlocks.singleCopyBackfillResumeVersion": {
		desc: "旧暂停块迁移任务已在后台启动时恢复的一次性收据，默认 0；系统完成恢复后置 1，之后保留显式暂停。",
		type: "number",
	},
	"storageRetention.toolCallPayloads.retentionDays": {
		desc: "工具调用详情保留天数，范围 1..36500；null 永久保留。独立于消息正文策略。",
		type: "number | null",
	},
	"storageRetention.toolCallPayloads.autoCleanup": {
		desc: "自动清理过期工具调用详情，默认关闭；保留天数为 null 时不清理。",
		type: "boolean",
	},
	"storageRetention.messageHistory.retentionDays": {
		desc: "消息历史正文保留天数，范围 1..36500；null 永久保留。独立于工具调用详情策略。",
		type: "number | null",
	},
	"storageRetention.messageHistory.autoCleanup": {
		desc: "自动清理过期消息正文，默认关闭；保留天数为 null 时不清理。",
		type: "boolean",
	},
	"tableRetention.aclEventsDays": {
		desc: "后台清理：权限变更审计（acl_events）保留天数，默认 365。下一轮清理（约 1 分钟内）生效。",
		type: "number",
		valid: "整数 90..36500",
	},
	"tableRetention.integrationAuditDays": {
		desc: "后台清理：集成审计事件（integration_audit_events）保留天数，默认 180。",
		type: "number",
		valid: "整数 90..36500",
	},
	"tableRetention.oauthSecurityEventsDays": {
		desc: "后台清理：OAuth 限流安全事件（oauth_security_events）保留天数，默认 90。",
		type: "number",
		valid: "整数 90..36500",
	},
	"tableRetention.oauthTokenGraceDays": {
		desc: "后台清理：OAuth 令牌在访问、刷新、刷新家族三个过期时间都过去后再保留的天数，默认 7。",
		type: "number",
		valid: "整数 1..365",
	},
	"tableRetention.oauthCodeGraceDays": {
		desc: "后台清理：OAuth 授权码过期后再保留的天数，默认 1。",
		type: "number",
		valid: "整数 1..365",
	},
	"tableRetention.scheduledTaskRunsMinDays": {
		desc: "后台清理：定时任务运行记录至少保留的天数，默认 30；与保留条数同时满足之外的才删。",
		type: "number",
		valid: "整数 1..36500",
	},
	"tableRetention.scheduledTaskRunsKeepLatest": {
		desc: "后台清理：每个定时任务一定保留的最新运行记录条数，默认 1000。",
		type: "number",
		valid: "整数 10..10000",
	},

	// ── auth ────────────────────────────────────────────────────────────
	"auth.registrationOpen": {
		desc: "是否允许新用户注册。false 时禁用注册。首个注册的用户始终为管理员，且创建后会自动置为 false，需要时可由管理员重新开启。",
		type: "boolean",
	},
	"auth.trustedProxyCidrs": {
		desc: "认证限流可信任的反向代理 IP/CIDR。仅这些代理提供的 X-Forwarded-For 或 X-Real-IP 会用于识别客户端；默认只信任本机回环代理。",
		type: "string[]",
	},
	"auth.ldap.enabled": {
		desc: "是否启用 LDAP / Active Directory 目录认证。开启后，本地密码校验失败的登录会回退到目录校验；本地账户仍是授权主体（角色、会话、第二因素不变）。",
		type: "boolean",
	},
	"auth.ldap.url": {
		desc: "LDAP 服务器地址，形如 ldaps://dc1.corp.example.com:636 或 ldap://dc1.corp.example.com:389。地址中不要包含凭据或基准 DN。",
		type: "string",
	},

	// ── oauth.externalWebSocket ─────────────────────────────────────────
	// The endpoint is always enabled; per-capability access is enforced by OAuth
	// scopes/grants. The entries below are operational limits only.
	"oauth.externalWebSocket.ticketTtlMs": {
		desc: "外部 WebSocket 单次升级 ticket 的有效期（毫秒）。",
		type: "number",
	},
	"oauth.externalWebSocket.maxTickets": {
		desc: "服务器全局最多保留的待使用外部 WebSocket ticket 数。",
		type: "number",
	},
	"oauth.externalWebSocket.maxFrameBytes": {
		desc: "外部 WebSocket 单帧允许的最大字节数。",
		type: "number",
	},
	"oauth.externalWebSocket.allowedOrigins": {
		desc: "浏览器外部 WebSocket 的精确 Origin 白名单。空列表拒绝所有携带 Origin 的连接；非浏览器客户端可不发送 Origin。",
		type: "string[]",
	},
	"oauth.externalWebSocket.maxSubscriptionsPerFrame": {
		desc: "外部 WebSocket 单帧最多可添加或移除的叙述者订阅数。",
		type: "number",
	},
	"oauth.externalWebSocket.maxSubscriptionsPerConnection": {
		desc: "单个外部 WebSocket 连接允许的最大活跃叙述者订阅数。",
		type: "number",
	},
	"oauth.externalWebSocket.maxGlobalConnections": {
		desc: "服务器允许的外部 OAuth WebSocket 全局最大连接数。",
		type: "number",
	},
	"oauth.externalWebSocket.maxConnectionsPerToken": {
		desc: "同一 OAuth 访问令牌允许的最大并发 WebSocket 连接数。",
		type: "number",
	},
	"oauth.externalWebSocket.maxConnectionsPerGrant": {
		desc: "同一 OAuth 授权允许的最大并发 WebSocket 连接数。",
		type: "number",
	},
	"oauth.externalWebSocket.maxConnectionsPerClient": {
		desc: "同一 OAuth 客户端允许的最大并发 WebSocket 连接数。",
		type: "number",
	},
	"oauth.externalWebSocket.maxConnectionsPerUser": {
		desc: "同一用户允许的最大外部 OAuth WebSocket 并发连接数。",
		type: "number",
	},
	"oauth.externalWebSocket.maxBufferedAmount": {
		desc: "外部 WebSocket 发送缓冲区允许的最大字节数，超过后应关闭连接。",
		type: "number",
	},

	// ── routines ────────────────────────────────────────────────────────
	"routines.disabledRoutines": {
		desc: '全局禁用的例程 ID 黑名单。列表中的例程对所有项目禁用。例程 ID 如 "terminal"、"share_file"、"recall" 等。',
		type: "string[]",
	},
	"routines.enabledRoutines": {
		desc: '全局启用的例程 ID 白名单。用于显式启用默认关闭的例程（defaultEnabled: false 的例程）。对工具类例程而言，出现在此列表等价于 routines.toolModes 里的 "resident"（常驻）。',
		type: "string[]",
	},
	"routines.toolModes": {
		desc: '工具类例程的三段式模式表，键为例程 ID（如 "terminal"、"browser"）。"manual" 仅可通过 /load 临时加载；"auto" 通过 ToolSearch 按需发现并加载，不预加载；"resident" 每个新会话默认加载。未列出的例程按 enabledRoutines/disabledRoutines 推导。',
		type: "Record<string, string>",
		valid: '"manual" | "auto" | "resident"',
	},

	// ── codex ───────────────────────────────────────────────────────────
	"codex.loadBalancingMode": {
		desc: '多凭证时的负载均衡策略。"priority" 使用最高优先级凭证，"balanced" 均衡选择，"tier-balanced" 先按账号等级排序、同等级内均衡选择。',
		type: "string",
		valid: '"priority" | "balanced" | "tier-balanced"',
	},
	"codex.tierOrder": {
		desc: 'Codex 等级均衡模式的账号等级顺序。默认 ["pro", "prolite", "plus", "team", "k12", "free"]，未列出的等级自动排在最后。',
		type: "string[]",
		valid: '"pro" | "prolite" | "plus" | "team" | "k12" | "free" | "other"',
	},
	"codex.useWebSocket": {
		desc: "使用 Responses WebSocket 而非 HTTP 连接到 Codex（实验性功能，默认开启，失败时会自动回退 HTTP）。",
		type: "boolean",
	},
	"codex.useWebSearch": {
		desc: "是否向 Codex 请求注入原生 web_search 网络搜索工具。关闭后不再发送该工具。默认开启。",
		type: "boolean",
	},
	"codex.useImageGeneration": {
		desc: "是否向 Codex 请求注入原生 image_generation 图像生成工具。关闭后不再发送该工具。默认开启。",
		type: "boolean",
	},
	"codex.userAgentMode": {
		desc: "内置 Codex 适配器出站请求呈现的 User-Agent 模式（narrafork / claude-code / codex / custom）。默认 codex，仿真真实 Codex CLI。",
		type: "string",
		valid: '"narrafork" | "claude-code" | "codex" | "custom"',
	},
	"codex.customUserAgent": {
		desc: "当 codex.userAgentMode 为 custom 时使用的自定义 User-Agent 字符串。",
		type: "string",
	},
	"codex.extraHeaders": {
		desc: "内置 Codex 请求附加的自定义请求头（同名时覆盖仿真请求头）。",
		type: "object",
	},
	"clientFingerprint.installationId": {
		desc: "作为请求体 client_metadata 的 x-codex-installation-id 键发送的持久化 UUID（客户端指纹身份，首次访问自动生成；与真实 Codex 一致，不作为直接 HTTP 头发送）。",
		type: "string",
	},
	"clientFingerprint.claudeDeviceId": {
		desc: "官方 Anthropic 请求中作为 metadata.user_id.device_id 发送的持久化设备标识（64 位小写 hex，首次访问自动生成）。与真实 Claude Code CLI 的 device_id 形状和生命周期一致：一次安装对应一个设备标识，重启不变。",
		type: "string",
	},
	"clientFingerprint.claudeCliVersion": {
		desc: "User-Agent 为 Claude Code 模式时呈现的 Claude Code CLI 版本号，同时写入官方 Anthropic 计费块的 cc_version。留空使用内置默认值；中转站提示需要更高版本时在此修改，下一次请求即生效，无需重启。",
		type: "string",
		valid: "major.minor.patch，例如 2.1.280；空字符串表示使用内置默认值",
	},

	// ── pricing ─────────────────────────────────────────────────────────
	"pricing.overrides": {
		desc: "旧版的手工价格（USD / 1M tokens）。只在从旧版升级、首次建立模型目录时导入一次，之后修改不再生效。现在请在「设置 > 模型」里打开某个模型的参数，修改「参考价格」。",
		type: "object",
	},

	// ── search ──────────────────────────────────────────────────────────
	"search.channels": {
		desc: "统一网络搜索渠道列表。按顺序尝试；native 原生搜索只在支持的模型上作为最高优先级生效。",
		type: "array",
	},
	"search.customProviders": {
		desc: "自定义搜索 API provider 列表，独立于模型 provider。",
		type: "array",
	},
	"search.defaultTimeoutMs": {
		desc: "单次搜索渠道调用默认超时时间（毫秒）。",
		type: "number",
	},
	"search.maxOutputChars": {
		desc: "搜索工具返回给模型的最大字符数，防止结果过大。",
		type: "number",
	},

	// ── update ──────────────────────────────────────────────────────────
	"update.proxy.mode": {
		desc: "软件更新、版本说明及 rg/zstd/执行器清单与二进制请求的代理策略。缺省或 default 继承全局 proxy；不改变更新来源或 TLS 校验。",
		type: "string",
		valid: '"default" | "direct" | "system" | "custom"',
	},
	"update.proxy.url": {
		desc: "更新代理地址，仅 custom 模式必填。支持 HTTP/HTTPS，host:port 自动补 http://；不支持 SOCKS。",
		type: "string",
		valid: "有效 HTTP/HTTPS URL，最长 500 字符",
	},
	"update.source": {
		desc: '更新来源。默认 "github" 使用 GitHub Release；"update-server" 使用自定义更新服务器。',
		type: "string",
		valid: '"github" | "update-server"',
	},
	"update.githubRepository": {
		desc: "GitHub 更新仓库，格式为 owner/repo，默认使用构建仓库。切换来源时保留。",
		type: "string",
		valid: "owner 最长 39 字符，repo 最长 100 字符；不接受 URL 或 .. 路径",
	},
	"update.serverUrl": {
		desc: "自定义更新服务器 URL，仅 update-server 来源使用；切换来源时保留。",
		type: "string",
	},
	"update.product": {
		desc: "产品 ID，用于多产品更新服务器区分。",
		type: "string",
	},
	"update.channel": {
		desc: '更新通道。"stable" 稳定版，"beta" 测试版。',
		type: "string",
		valid: '"stable" | "beta"',
	},

	// ── shares ──────────────────────────────────────────────────────────
	"shares.defaultExpiryHours": {
		desc: "共享文件的默认过期时间（小时）。过期后下载链接失效。",
		type: "number",
	},
	"shares.maxFileSizeMb": {
		desc: "允许共享的最大文件/文件夹大小（MB）。",
		type: "number",
	},
};

// Generated authentication material is intentionally not an editable/documented setting.
// Keep this exception exact: new authentication fields must still receive documentation.
const INTERNAL_SETTING_DOC_PATHS = new Set(["auth.jwtSecret"]);

export function getMissingSettingDocPaths(
	defaults: Record<string, unknown> = DEFAULTS as unknown as Record<string, unknown>,
	docs: Record<string, FieldDoc> = SETTING_DOCS,
): string[] {
	function collectLeafPaths(obj: Record<string, unknown>, prefix = ""): string[] {
		const paths: string[] = [];
		for (const key of Object.keys(obj)) {
			const path = prefix ? `${prefix}.${key}` : key;
			const val = obj[key];
			if (
				val !== null &&
				typeof val === "object" &&
				!Array.isArray(val) &&
				!(val instanceof Date)
			) {
				paths.push(...collectLeafPaths(val as Record<string, unknown>, path));
			} else {
				paths.push(path);
			}
		}
		return paths;
	}
	return collectLeafPaths(defaults).filter(
		(path) => !INTERNAL_SETTING_DOC_PATHS.has(path) && !Object.hasOwn(docs, path),
	);
}

// Report genuine documentation gaps without warning about generated secret material.
if (process.env.NODE_ENV !== "production") {
	const missing = getMissingSettingDocPaths();
	if (missing.length > 0) {
		console.warn(`[settings] SETTING_DOCS missing entries for: ${missing.join(", ")}`);
	}
}
