import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProvider, resolveProviderAndModel } from "../../../server/lib/agent/provider";
import { __setCodexManagerForTests, CodexManager } from "../../../server/lib/codex-manager";
import { AppError, ValidationError } from "../../../server/lib/errors";
import {
	bindModelCatalogSettings,
	getCatalogModelIdsForProvider,
	replaceModelOverridesForTests,
	setModelOverride,
} from "../../../server/lib/model-catalog";
import { deleteNugCachedModels, setNugCachedModels } from "../../../server/lib/nug-model-cache";
import { isProviderUnavailableError } from "../../../server/lib/provider-availability-error";
import {
	AutoModelUnavailableError,
	expandAllowedPoolForDisplay,
	getBuiltinCodexModels,
	getContextThresholds,
	getModelContextWindow,
	getSummaryModelContextWindowDetail,
	LARGE_CONTEXT_BOUNDARY,
	registerAutoSourceProbe,
	resolveAllowedModelCandidate,
	resolveEffectiveModel,
	resolveProvider,
	saveSettings,
	settings,
} from "../../../server/lib/settings";

const settingsKeys = Object.keys(settings) as Array<keyof typeof settings>;
const tempDirs: string[] = [];

/** Overrides a test saved; undone with the settings snapshot. */
let restoreOverrides: (() => void) | undefined;
function setOwnWindow(model: string, contextWindow: number | null): void {
	restoreOverrides ??= replaceModelOverridesForTests({});
	setModelOverride("connection", model, contextWindow === null ? null : { contextWindow });
}

function cloneSettingsSnapshot() {
	return structuredClone(settings);
}

function restoreFromSnapshot(snapshot: ReturnType<typeof cloneSettingsSnapshot>): void {
	for (const key of settingsKeys) {
		// generic key/value restoration in test helper
		(settings as any)[key] = snapshot[key];
	}
	restoreOverrides?.();
	restoreOverrides = undefined;
}

function resetProviders(): void {
	settings.openaiProviders = [];
	settings.anthropicProviders = [];
	settings.nugProviders = [];
	settings.codex = undefined;
	if (settings.agent) {
		settings.agent.customModels = [];
	}
}

function createTempCodexManagerWithCredential(): CodexManager {
	const tempHome = mkdtempSync(join(tmpdir(), "narrafork-provider-resolution-"));
	tempDirs.push(tempHome);
	const credsDir = join(tempHome, ".narrafork");
	mkdirSync(credsDir, { recursive: true });
	writeFileSync(
		join(credsDir, "codex-credentials.json"),
		JSON.stringify(
			[
				{
					id: "cred-test",
					refreshToken: "test-refresh-token",
					priority: 0,
					disabled: false,
				},
			],
			null,
			2,
		),
	);
	return new CodexManager({ homeDir: tempHome, registerProcessHooks: false });
}

function addOpenaiProvider(prefix: string): void {
	settings.openaiProviders = [
		{
			id: `${prefix}-id`,
			name: `${prefix}-name`,
			prefix,
			apiKey: "test-key",
			baseUrl: "https://api.openai.com/v1",
			defaultModel: "gpt-4o",
		},
	];
}

function addAnthropicProvider(prefix: string): void {
	settings.anthropicProviders = [
		{
			id: `${prefix}-id`,
			name: `${prefix}-name`,
			prefix,
			apiKey: "anthropic-key",
			baseUrl: "https://api.anthropic.com/v1",
			defaultModel: "claude-sonnet-4-20250514",
		},
	];
}

const autoOpus = "auto:claude-opus-4-6";
const directOpus = "anthropic:claude-opus-4-6";
const relayOpus = "relay:claude-opus-4.6";

function configureOpusSources(): void {
	settings.anthropicProviders = ["anthropic", "relay"].map((prefix) => ({
		id: `${prefix}-id`,
		name: prefix,
		prefix,
		apiKey: "fixture-key",
		baseUrl: `https://${prefix}.invalid/v1`,
		defaultModel: "claude-opus-4-6",
	}));
	settings.agent.customModels = [directOpus, relayOpus].map((value) => ({ value, label: value }));
}

describe("resolveProvider fallback order", () => {
	let snapshot: ReturnType<typeof cloneSettingsSnapshot>;

	beforeEach(() => {
		snapshot = cloneSettingsSnapshot();
		resetProviders();
		__setCodexManagerForTests(undefined);
	});
	afterEach(() => {
		restoreFromSnapshot(snapshot);
		__setCodexManagerForTests(undefined);
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("unknown model 优先 fallback 到已配置 openai provider", () => {
		addOpenaiProvider("deepseek");
		const provider = resolveProvider("unknown-model");
		expect(provider).toBe("deepseek");
	});

	test("unknown model 无 openai 时 fallback 到 anthropic provider", () => {
		addAnthropicProvider("anthropic-cn");
		const provider = resolveProvider("unknown-model");
		expect(provider).toBe("anthropic-cn");
	});

	test("unknown model 无 openai/anthropic 但有 codex 可用凭据时 fallback 到 codex", () => {
		settings.codex = {};
		const manager = createTempCodexManagerWithCredential();
		__setCodexManagerForTests(manager);
		const provider = resolveProvider("unknown-model");
		expect(provider).toBe("codex");
	});

	test("无任何 provider 配置时 fallback 到 anthropic", () => {
		const provider = resolveProvider("unknown-model");
		expect(provider).toBe("anthropic");
	});

	test("explicit provider prefix 保持优先", () => {
		addOpenaiProvider("deepseek");
		const provider = resolveProvider("anthropic:gpt-4o");
		expect(provider).toBe("anthropic");
	});

	test("GPT-6 系列作为 builtin Codex 模型解析", () => {
		expect(resolveProvider("gpt-6-astra")).toBe("codex");
		expect(resolveProvider("gpt-6.1-sol")).toBe("codex");
		expect(resolveProvider("gpt-6-sol")).toBe("codex");
		expect(resolveProvider("gpt-6-luna")).toBe("codex");
	});

	test("catalog 的 Codex 变体动态进入内置列表，无需维护静态模型名", () => {
		// 哪些模型算 Codex 由 catalog 当前声明决定；这里只验证声明的每一个都进入内置列表。
		const declared = getCatalogModelIdsForProvider("codex");
		expect(declared.length).toBeGreaterThan(0);
		for (const model of declared) {
			expect(getBuiltinCodexModels()).toContain(model);
			expect(resolveProvider(model)).toBe("codex");
		}
	});

	test("不在内置列表里的 gpt-* 模型不会被强制解析为 Codex", () => {
		const model = "gpt-0-nf-test-not-codex";
		expect(getBuiltinCodexModels()).not.toContain(model);
		expect(resolveProvider(model)).not.toBe("codex");
	});
});

describe("getProvider fallback behavior", () => {
	let snapshot: ReturnType<typeof cloneSettingsSnapshot>;

	beforeEach(() => {
		snapshot = cloneSettingsSnapshot();
		resetProviders();
		__setCodexManagerForTests(undefined);
	});
	afterEach(() => {
		restoreFromSnapshot(snapshot);
		__setCodexManagerForTests(undefined);
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("unknown provider 直接报错而非静默回退", () => {
		addOpenaiProvider("deepseek");
		expect(() => getProvider("unknown-provider")).toThrow(
			/Provider "unknown-provider" is not configured/,
		);
	});

	test("显式 openai provider 返回 OpenAIProvider", () => {
		addOpenaiProvider("deepseek");
		const provider = getProvider("deepseek");
		expect(provider.constructor.name).toBe("OpenAIProvider");
	});
});

describe("resolveProviderAndModel behavior", () => {
	let snapshot: ReturnType<typeof cloneSettingsSnapshot>;

	beforeEach(() => {
		snapshot = cloneSettingsSnapshot();
		resetProviders();
		__setCodexManagerForTests(undefined);
	});
	afterEach(() => {
		restoreFromSnapshot(snapshot);
		__setCodexManagerForTests(undefined);
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("未配置的 provider 直接报错而非静默回退", () => {
		addOpenaiProvider("deepseek");
		expect(() => resolveProviderAndModel("acme:some-model")).toThrow(
			/Provider "acme" is not configured/,
		);
	});

	test("provider 未变更时保留原模型", () => {
		addOpenaiProvider("deepseek");
		const resolved = resolveProviderAndModel("deepseek:deepseek-chat");
		expect(resolved.provider).toBe("deepseek");
		expect(resolved.model).toBe("deepseek:deepseek-chat");
	});

	test("follow-default sentinel 在 provider 解析前替换为真实默认模型", () => {
		addOpenaiProvider("deepseek");
		settings.agent.defaultModel = "deepseek:gpt-4o";

		const resolved = resolveProviderAndModel("__default__");

		expect(resolved.provider).toBe("deepseek");
		expect(resolved.model).toBe("deepseek:gpt-4o");
	});

	test("prefixed follow-default sentinel 不会作为模型名泄漏", () => {
		addOpenaiProvider("deepseek");
		settings.agent.defaultModel = "deepseek:gpt-4o";

		const resolved = resolveProviderAndModel("deepseek:__default__");

		expect(resolved.provider).toBe("deepseek");
		expect(resolved.model).toBe("deepseek:gpt-4o");
		expect(resolved.model).not.toContain("__default__");
	});

	test("跟随自动默认模型会沿用上次来源，但不会绕过仅手动限制", () => {
		configureOpusSources();
		settings.agent.defaultModel = autoOpus;
		expect(resolveProviderAndModel("__default__", "relay")).toMatchObject({
			provider: "relay",
			model: relayOpus,
		});
		settings.agent.autoExcludedProviders = ["relay"];
		expect(resolveProviderAndModel("__default__", "relay")).toMatchObject({
			provider: "anthropic",
			model: directOpus,
		});
		expect(resolveProviderAndModel(relayOpus).model).toBe(relayOpus);
		expect(settings.agent.defaultModel).toBe(autoOpus);
	});

	// 这里刻意不做硬 fallback：回退会命名一个用户从未配置的 provider，
	// 于是真正的问题（没有配置默认模型）被伪装成 provider 未配置错误，
	// 在初始设置阶段表现为凭空出现的模型。直接报错才指向真实原因。
	test("self-referential defaultModel 直接报错，不回退到硬编码模型", () => {
		settings.agent.defaultModel = "__default__";

		expect(() => resolveEffectiveModel("__default__")).toThrow(/No default model is configured/);
	});

	test("未配置 defaultModel 时解析 follow-default 直接报错", () => {
		settings.agent.defaultModel = "";

		expect(() => resolveEffectiveModel("__default__")).toThrow(/No default model is configured/);
	});

	test("未配置默认模型的报错是可本地化的 503，而不是不透明的 500", () => {
		// 必须是 AppError 且带 catalog 信息：裸 Error 会被全局 Hono handler
		// 兜成 "Internal server error" 500，把唯一可行动的信息（去设置里选一个
		// 默认模型）丢掉——External API v1 的调用方只能看到 500。
		settings.agent.defaultModel = "";

		let caught: unknown;
		try {
			resolveEffectiveModel("__default__");
		} catch (err) {
			caught = err;
		}

		expect(caught).toBeInstanceOf(AppError);
		const appError = caught as AppError;
		expect(appError.name).toBe("DefaultModelNotConfiguredError");
		expect(appError.statusCode).toBe(503);
		expect(appError.code).toBe("DEFAULT_MODEL_NOT_CONFIGURED");
		expect(appError.messageCode).toBe("DEFAULT_MODEL_NOT_CONFIGURED");
		// 重试无法修复它，所以不能落进 summary 模型的 transient 重试路径：
		// 那里会以退避重试数分钟，表现为请求挂住而不是报出真实原因。
		expect(isProviderUnavailableError(appError)).toBe(true);
	});

	test("未配置 defaultModel 不影响具体模型的解析", () => {
		// 报错必须只落在真正需要默认模型的路径上：显式选定模型的会话
		// 不应该因为实例还没配默认模型而失败。
		addOpenaiProvider("deepseek");
		settings.agent.defaultModel = "";

		expect(resolveEffectiveModel("deepseek:deepseek-chat")).toBe("deepseek:deepseek-chat");
	});

	test("summaryModel 未设置且 defaultModel 未配置时报错而非回退", () => {
		settings.agent.defaultModel = "";
		settings.agent.summaryModel = "";

		expect(() => resolveEffectiveModel("__summary__")).toThrow(/No default model is configured/);
	});

	test("默认模型没有自动候选时报出该模型不可用，不改用其他模型", () => {
		configureOpusSources();
		settings.agent.defaultModel = autoOpus;
		settings.agent.hiddenModels = [directOpus];
		settings.agent.disabledProviders = ["relay"];
		expect(() => resolveProviderAndModel("__default__")).toThrow(AutoModelUnavailableError);
		settings.agent.defaultModel = "anthropic:claude-haiku-4-5";
		expect(() => resolveProviderAndModel(autoOpus)).toThrow(AutoModelUnavailableError);
	});

	test.each(["__agg__:gone", `__agg__:old:${relayOpus}`, "__unavailable__:mixed"])(
		"拒绝退役引用 %s，不经默认、摘要或允许池恢复调用",
		(value) => {
			configureOpusSources();
			settings.agent.defaultModel = directOpus;
			settings.agent.summaryModel = value;
			expect(() => resolveEffectiveModel(value)).toThrow(ValidationError);
			expect(() => resolveEffectiveModel("__summary__")).toThrow(ValidationError);
			expect(resolveAllowedModelCandidate(value, [])).toBeNull();
			expect(resolveAllowedModelCandidate(relayOpus, [value])).toBeNull();
			expect(expandAllowedPoolForDisplay([value, directOpus])).toEqual([directOpus]);
			settings.agent.defaultModel = value;
			expect(() => resolveEffectiveModel("__default__")).toThrow(ValidationError);
		},
	);

	test("未配置 defaultModel 时上下文窗口查询回落到默认档位而不是编造模型", () => {
		// 这是纯元数据查询（上下文窗口/能力），不能抛错；但也绝不能替换成一个
		// 具体模型——那会把某个用户从未选择的模型的上下文窗口当作事实上报。
		settings.agent.defaultModel = "";

		expect(() => getModelContextWindow("__default__", "")).not.toThrow();
	});

	test("允许池匹配与展示保留跟随引用，不提前探测或选定来源", () => {
		configureOpusSources();
		settings.agent.defaultModel = autoOpus;
		const probes: string[] = [];
		registerAutoSourceProbe((provider) => {
			probes.push(provider);
			return { available: provider === "relay", subscription: false };
		});
		try {
			expect(resolveAllowedModelCandidate("__default__", ["__default__"])).toBe("__default__");
			expect(expandAllowedPoolForDisplay(["__default__"])).toEqual([
				`default (currently ${directOpus}, ${relayOpus})`,
			]);
			expect(probes).toEqual([]);
			expect(resolveEffectiveModel("__default__")).toBe(relayOpus);
			expect(probes).toEqual(["anthropic", "relay"]);
		} finally {
			registerAutoSourceProbe(null);
		}
	});

	test("允许池可将自动默认模型限制到具体来源，但不能纳入已排除的来源", () => {
		configureOpusSources();
		settings.agent.defaultModel = autoOpus;
		expect(resolveAllowedModelCandidate("__default__", [relayOpus])).toBe(relayOpus);
		expect(resolveEffectiveModel("__default__")).toBe(directOpus);
		settings.agent.autoExcludedProviders = ["relay"];
		expect(resolveAllowedModelCandidate("__default__", [relayOpus])).toBeNull();
		expect(resolveAllowedModelCandidate(relayOpus, [relayOpus])).toBe(relayOpus);
	});
});

describe("follow-summary sentinel (__summary__)", () => {
	let snapshot: ReturnType<typeof cloneSettingsSnapshot>;

	beforeEach(() => {
		snapshot = cloneSettingsSnapshot();
		resetProviders();
		__setCodexManagerForTests(undefined);
	});
	afterEach(() => {
		restoreFromSnapshot(snapshot);
		__setCodexManagerForTests(undefined);
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("resolveEffectiveModel 解析到配置的摘要模型", () => {
		settings.agent.defaultModel = "deepseek:default-x";
		settings.agent.summaryModel = "deepseek:summary-y";
		expect(resolveEffectiveModel("__summary__")).toBe("deepseek:summary-y");
	});

	test("修改摘要模型设置后跟随变化", () => {
		settings.agent.summaryModel = "deepseek:summary-a";
		expect(resolveEffectiveModel("__summary__")).toBe("deepseek:summary-a");
		settings.agent.summaryModel = "deepseek:summary-b";
		expect(resolveEffectiveModel("__summary__")).toBe("deepseek:summary-b");
	});

	test("摘要模型未设置时回退到默认模型", () => {
		settings.agent.defaultModel = "deepseek:default-z";
		settings.agent.summaryModel = "";
		expect(resolveEffectiveModel("__summary__")).toBe("deepseek:default-z");
	});

	test("摘要模型自引用时回退到默认模型，避免递归", () => {
		settings.agent.defaultModel = "deepseek:default-z";
		settings.agent.summaryModel = "__summary__";
		expect(resolveEffectiveModel("__summary__")).toBe("deepseek:default-z");
	});

	test("摘要跟随自动模型：无候选才回退到默认，来源恢复后重新选路", () => {
		configureOpusSources();
		settings.agent.defaultModel = "anthropic:claude-haiku-4-5";
		settings.agent.summaryModel = autoOpus;
		expect(resolveEffectiveModel("__summary__", "relay")).toBe(relayOpus);
		settings.agent.disabledProviders = ["relay"];
		expect(resolveEffectiveModel("__summary__", "relay")).toBe(directOpus);
		settings.agent.autoExcludedProviders = ["anthropic"];
		expect(resolveEffectiveModel("__summary__")).toBe("anthropic:claude-haiku-4-5");
		expect(() => resolveEffectiveModel(autoOpus)).toThrow(AutoModelUnavailableError);
		settings.agent.disabledProviders = [];
		expect(resolveEffectiveModel("__summary__")).toBe(relayOpus);
	});

	test("allowed pool 含 __summary__ 时显式摘要目标模型可匹配", () => {
		settings.agent.summaryModel = "deepseek:summary-y";
		expect(resolveAllowedModelCandidate("deepseek:summary-y", ["__summary__"])).toBe(
			"deepseek:summary-y",
		);
		// 传哨兵本身也匹配
		expect(resolveAllowedModelCandidate("__summary__", ["__summary__"])).toBe("__summary__");
		// 不相关模型不匹配
		expect(resolveAllowedModelCandidate("deepseek:other", ["__summary__"])).toBeNull();
	});

	test("展示保留哨兵 token 并标注当前指向", () => {
		settings.agent.summaryModel = "deepseek:summary-y";
		expect(expandAllowedPoolForDisplay(["__summary__"])).toEqual([
			"summary (currently deepseek:summary-y)",
		]);
	});

	test("展示能区分 default 与 summary 两个哨兵", () => {
		settings.agent.defaultModel = "deepseek:default-x";
		settings.agent.summaryModel = "deepseek:summary-y";
		expect(expandAllowedPoolForDisplay(["__default__", "__summary__"])).toEqual([
			"default (currently deepseek:default-x)",
			"summary (currently deepseek:summary-y)",
		]);
	});
});

describe("getModelContextWindow / getContextThresholds 解析元模型引用", () => {
	let snapshot: ReturnType<typeof cloneSettingsSnapshot>;

	beforeEach(() => {
		snapshot = cloneSettingsSnapshot();
		resetProviders();
		settings.agent.contextThresholds = undefined;
		// The unified catalog recognizes custom prefixes through configured providers.
		// Keep channel identity in the NUG cache, but omit its window to test builtin fallback.
		addOpenaiProvider("deepseek");
		settings.nugProviders = [
			{
				id: "nug-id",
				name: "NUG",
				prefix: "nug",
				apiKey: "test-key",
				baseUrl: "https://nug.example.test",
				defaultModel: "antigravity:claude-opus-4-6-thinking",
			},
		];
		setNugCachedModels("nug-id", [
			{
				id: "antigravity:claude-opus-4-6-thinking",
				model: "claude-opus-4-6-thinking",
				channel: "antigravity",
				channelType: "anthropic",
			},
		]);
		delete settings.customApiProviders;
		settings.agent.modelCatalog = { autoUpdate: false };
		bindModelCatalogSettings(settings, () => saveSettings(settings));
		__setCodexManagerForTests(undefined);
	});
	afterEach(() => {
		restoreFromSnapshot(snapshot);
		bindModelCatalogSettings(settings, () => saveSettings(settings));
		__setCodexManagerForTests(undefined);
		deleteNugCachedModels("nug-id");
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("NUG channel 模型优先使用模型目录中的上下文窗口", () => {
		settings.nugProviders = [
			{
				id: "nug-id",
				name: "NUG",
				prefix: "nug",
				apiKey: "test-key",
				baseUrl: "https://nug.example.test",
				defaultModel: "antigravity:claude-opus-4-6-thinking",
			},
		];
		setNugCachedModels("nug-id", [
			{
				id: "antigravity:claude-opus-4-6-thinking",
				model: "claude-opus-4-6-thinking",
				channel: "antigravity",
				channelType: "anthropic",
				contextWindow: 1_000_000,
			},
		]);

		expect(getModelContextWindow("nug:antigravity:claude-opus-4-6-thinking", "nug")).toBe(
			1_000_000,
		);
		expect(getContextThresholds("nug:antigravity:claude-opus-4-6-thinking", "nug")).toEqual({
			compactStart: 75,
		});
	});

	test("channel 前缀模型能回退到内置模型上下文窗口", () => {
		expect(getModelContextWindow("antigravity:claude-opus-4-6-thinking", "nug")).toBe(1_000_000);
	});

	test("拆分和完整的 auto 引用都读取实际来源的窗口", () => {
		configureOpusSources();
		setOwnWindow(relayOpus, 123_000);
		settings.agent.autoExcludedProviders = ["anthropic"];
		expect(getModelContextWindow("claude-opus-4-6", "auto")).toBe(123_000);
		expect(getModelContextWindow(autoOpus, "")).toBe(123_000);
	});

	test("摘要窗口和生成使用相同的回退规则，不将默认窗口借给显式自动选择", () => {
		configureOpusSources();
		settings.agent.defaultModel = "deepseek:deepseek-chat";
		settings.agent.summaryModel = autoOpus;
		setOwnWindow(settings.agent.defaultModel, 123_000);
		settings.agent.hiddenModels = [directOpus, relayOpus];
		expect(getSummaryModelContextWindowDetail()).toEqual({
			contextWindow: 123_000,
			source: "user",
		});
		expect(getSummaryModelContextWindowDetail(autoOpus).source).toBe("fallback");
	});

	test("同一 NUG 的两个手动渠道保留完整绑定，窗口互不覆盖", () => {
		const model = "claude-opus-4-6";
		const channels = ["antigravity", "devin"];
		setNugCachedModels(
			"nug-id",
			channels.map((channel) => ({
				id: `${channel}:${model}`,
				model,
				channel,
				channelType: "anthropic",
			})),
		);
		settings.agent.autoExcludedProviders = ["nug"];
		const first = `nug:antigravity:${model}`;
		const second = `nug:devin:${model}`;
		setOwnWindow(first, 200_000);
		setOwnWindow(second, 750_000);
		expect(resolveProviderAndModel(first)).toMatchObject({ provider: "nug", model: first });
		expect(resolveProviderAndModel(second)).toMatchObject({ provider: "nug", model: second });
		expect(getModelContextWindow(`antigravity:${model}`, "nug")).toBe(200_000);
		expect(getModelContextWindow(second, "nug")).toBe(750_000);
	});

	test("follow-default 哨兵解析到默认模型的上下文窗口", () => {
		settings.agent.defaultModel = "anthropic:claude-sonnet-4.6";
		expect(getModelContextWindow("__default__", "")).toBe(1_000_000);
	});

	test("自动路由切换来源后，压缩阈值跟随来源窗口档位", () => {
		configureOpusSources();
		setOwnWindow(relayOpus, 200_000);
		settings.agent.contextThresholds = {
			standard: { compactStart: 90 },
			large: { compactStart: 85 },
		};
		expect(LARGE_CONTEXT_BOUNDARY).toBe(600_000);
		expect(getContextThresholds(autoOpus, "")).toEqual({ compactStart: 85 });
		settings.agent.disabledProviders = ["anthropic"];
		expect(getContextThresholds(autoOpus, "")).toEqual({ compactStart: 90 });
	});

	test("反复读取窗口不把自动默认选择固定到预览来源", () => {
		configureOpusSources();
		settings.agent.defaultModel = autoOpus;
		setOwnWindow(relayOpus, 200_000);
		expect(getModelContextWindow("__default__", "")).toBe(1_000_000);
		expect(getModelContextWindow("__default__", "")).toBe(1_000_000);
		expect(settings.agent.defaultModel).toBe(autoOpus);
		expect(resolveEffectiveModel("__default__", "relay")).toBe(relayOpus);
	});

	test("来源优先级影响自动选择，但不改写固定来源的窗口", () => {
		configureOpusSources();
		setOwnWindow(relayOpus, 200_000);
		expect(getModelContextWindow(autoOpus, "")).toBe(1_000_000);
		settings.agent.modelRouting = {
			revision: "prefer-relay",
			overrides: { "claude-opus-4-6": { mode: "ordered", sources: [relayOpus, directOpus] } },
		};
		expect(getModelContextWindow(autoOpus, "")).toBe(200_000);
		expect(getModelContextWindow(directOpus, "anthropic")).toBe(1_000_000);
		expect(getModelContextWindow(relayOpus, "relay")).toBe(200_000);
	});

	test("1M 是默认值而非地板：显式配置的更小窗口优先", () => {
		// 用户给只支持 200k 的中转显式配置窗口时，不能被内置的 1M 覆盖，
		// 否则 context 百分比虚低、auto-compact 迟迟不触发。
		settings.anthropicProviders = [
			{
				id: "relay-id",
				name: "Relay",
				prefix: "relay",
				apiKey: "relay-key",
				baseUrl: "https://relay.example.test/v1",
				defaultModel: "claude-opus-4-8",
				defaultContextWindow: 200_000,
			},
		];
		expect(getModelContextWindow("claude-opus-4-8", "relay")).toBe(200_000);
		// 未显式配置时才兜到内置的 1M。
		expect(getModelContextWindow("claude-opus-4-8", "anthropic")).toBe(1_000_000);
	});

	test("per-model 覆盖优先于内置 1M", () => {
		setOwnWindow("anthropic:claude-opus-4-8", 300_000);
		expect(getModelContextWindow("claude-opus-4-8", "anthropic")).toBe(300_000);
	});
});
