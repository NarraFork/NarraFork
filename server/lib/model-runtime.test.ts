import { afterEach, describe, expect, test } from "bun:test";
import { syncDeepSeekBalanceCache } from "./deepseek-balance-cache";
import { getEffectiveModelCard, setModelOverride } from "./model-catalog";
import { libraryInventory, publishLibrary } from "./model-catalog/model-library";
import { codexFastModeTiers, fastModeTierForRequest } from "./model-fast-mode";
import { buildRuntimeModelSummary } from "./model-runtime";
import { deleteNugCachedModels, setNugCachedModels } from "./nug-model-cache";
import { settings } from "./settings";
import { buildRuntimeSettings } from "./settings/runtime";

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

afterEach(() => {
	deleteNugCachedModels("runtime-gateway");
	setModelOverride("connection", "runtime-nug:anthropic:claude-sonnet-4-5", null);
});

describe("bounded runtime projections", () => {
	test("settings projects before reading huge configuration or model arrays", () => {
		const source = { ...settings, agent: { ...settings.agent, summaryModel: "" } };
		for (const field of ["customApiProviders", "nugProviders", "auth", "speech"])
			Object.defineProperty(source, field, {
				get() {
					throw new Error(`unrelated ${field}`);
				},
			});
		for (const field of ["customModels", "modelAggregations", "defaultSystemPrompt"])
			Object.defineProperty(source.agent, field, {
				get() {
					throw new Error(`unrelated ${field}`);
				},
			});
		const dto = buildRuntimeSettings(source);
		expect(bytes(dto)).toBeLessThan(4 * 1024);
		expect(dto).not.toHaveProperty("nugProviders");
		expect(dto.agent).not.toHaveProperty("defaultSystemPrompt");
		expect(dto).not.toHaveProperty("update");
		expect(buildRuntimeSettings(source, true).updateSettingsKey).toBeString();
	});

	test("summary reads do not turn automatic, legacy or invalid selections into source pins", () => {
		for (const selection of ["auto:gpt-5.5", "gpt-5.5", "__agg__:old", "__unavailable__:old"]) {
			const dto = buildRuntimeModelSummary({ selection });
			expect(dto.state).toBe("not-observed");
			expect(dto.concreteValue).toBeNull();
			expect(dto.selection.value).toBe(selection);
		}
	});

	test("context follows the saved window, also for an auto session whose run is forgotten", () => {
		const previous = libraryInventory();
		const id = "local-context-model";
		const value = "runtime-context:upstream";
		const other = "runtime-context:unrelated";
		const baseline = { catalogVersion: "fixture" };
		try {
			publishLibrary({
				models: new Map([[id, { id, name: id, baseline }]]),
				sources: new Map([
					[value, { value, modelId: id, baseline, automatic: true, matchedVia: "alias" }],
				]),
			});
			setModelOverride("connection", value, { contextWindow: 500_000 });
			expect(buildRuntimeModelSummary({ selection: value }).context).toEqual({
				window: 500_000,
				compactStart: 95,
			});
			setModelOverride("connection", value, { contextWindow: 1_000_000 });
			const auto = { selection: `auto:${id}` };
			const served = buildRuntimeModelSummary({ ...auto, lastServed: value });
			expect(served.context).toEqual({ window: 1_000_000, compactStart: 75 });
			// Sizing the context must not claim a source for quota, effort or speed controls.
			expect(served.concreteValue).toBeNull();
			expect(served.state).toBe("not-observed");
			for (const lastServed of [undefined, other, "runtime-context"])
				expect(buildRuntimeModelSummary({ ...auto, lastServed }).context).toBeUndefined();
		} finally {
			setModelOverride("connection", value, null);
			publishLibrary(previous);
		}
	});

	test("local names label cold pins and automatic or following selections without changing their values", () => {
		const previous = libraryInventory();
		const { defaultModel, summaryModel } = settings.agent;
		const id = "local-model-55";
		const value = "runtime-test:kiro:upstream";
		const auto = `auto:${id}`;
		const name = "Team model";
		const baseline = { catalogVersion: "fixture" };
		try {
			settings.agent.defaultModel = auto;
			settings.agent.summaryModel = value;
			const before = buildRuntimeModelSummary({ selection: auto });
			publishLibrary({
				models: new Map([[id, { id, name, baseline, renamed: true }]]),
				sources: new Map([
					[value, { value, modelId: id, baseline, automatic: true, matchedVia: "alias" }],
				]),
			});
			for (const selection of [value, auto, "__default__", "__summary__", "__parent__"]) {
				const summary = buildRuntimeModelSummary({
					selection,
					inheritance: { source: "parent", parentModel: value, model: value },
				});
				expect(summary.selection).toMatchObject({ value: selection, label: name });
				expect(summary.revision).not.toBe(before.revision);
				expect(summary.concreteValue).toBe(
					[auto, "__default__"].includes(selection) ? null : value,
				);
			}
		} finally {
			Object.assign(settings.agent, { defaultModel, summaryModel });
			publishLibrary(previous);
		}
	});

	test("bare upstream model does not replace the actual observed B source with A", () => {
		const summary = buildRuntimeModelSummary({
			selection: "auto:claude-sonnet-4-5",
			observation: {
				requestedModel: "auto:claude-sonnet-4-5",
				provider: "actual-B",
				model: "claude-sonnet-4-5",
				concreteValue: "actual-B:claude-sonnet-4-5",
				resolvedAt: 123,
			},
		});
		expect(summary.state).toBe("observed");
		expect(summary.concreteValue).toBe("actual-B:claude-sonnet-4-5");
		expect(summary.resolvedProvider).toBe("actual-B");
		expect(bytes(summary)).toBeLessThan(2 * 1024);
		expect(
			buildRuntimeModelSummary({ selection: "auto:claude-sonnet-4-5" }).concreteValue,
		).toBeNull();
	});

	test("only a matching observed dispatch carries its historical routing reason", () => {
		const selection = "auto:claude-sonnet-4-5";
		const observation = {
			requestedModel: selection,
			provider: "gateway",
			model: "channel:claude-sonnet-4-5",
			concreteValue: "gateway:channel:claude-sonnet-4-5",
			resolvedAt: 123,
			settingsRevision: -1,
			routeReason: "order" as const,
		};
		const summary = buildRuntimeModelSummary({ selection, observation });
		expect(summary).toMatchObject({ state: "observed", routeReason: "order", observedAt: 123 });
		expect(bytes(summary)).toBeLessThan(4096);
		for (const input of [
			undefined,
			{ ...observation, routeReason: undefined },
			{ ...observation, requestedModel: "auto:other" },
			{ ...observation, provider: "other" },
			{ ...observation, model: "other" },
		]) {
			expect(buildRuntimeModelSummary({ selection, observation: input })).not.toHaveProperty(
				"routeReason",
			);
		}
	});

	test("an observed Auto source carries the default's own provenance, independent of tiers", () => {
		const selection = "auto:claude-sonnet-4-5";
		const concreteValue = "runtime-nug:anthropic:claude-sonnet-4-5";
		setModelOverride("connection", concreteValue, {
			canDisableReasoning: true,
			defaultReasoningLevel: "none",
		});
		const dto = buildRuntimeModelSummary({
			selection,
			observation: {
				requestedModel: selection,
				concreteValue,
				provider: "runtime-nug",
				model: "claude-sonnet-4-5",
				resolvedAt: 1,
			},
		});
		expect(dto.provenance?.reasoningDefault).toBe("local-connection");
		expect(dto.provenance?.reasoning).not.toBe("local-connection");
		expect(dto.reasoning.defaultLevel).toBe("none");
		expect(buildRuntimeModelSummary({ selection }).reasoning).toEqual({});
	});

	test("Auto offers Codex speeds before routing, including through follow references", () => {
		const old = settings.agent.defaultModel;
		const selection = "auto:gpt-6.2-sol";
		try {
			settings.agent.defaultModel = selection;
			for (const input of [
				{ selection },
				{ selection: "__default__" },
				{
					selection: "__parent__",
					inheritance: { source: "parent" as const, model: selection, parentModel: selection },
				},
			]) {
				const summary = buildRuntimeModelSummary(input);
				expect(summary.selection.target ?? summary.selection.value).toBe(selection);
				expect(summary).not.toHaveProperty("routeReason");
				expect(summary.fastModeTiers).toEqual(["priority", "ultrafast"]);
				expect(summary.state).toBe("not-observed");
				expect(summary.concreteValue).toBeNull();
				expect(summary.capabilities).toBeUndefined();
				expect(summary.reasoning).toEqual({});
			}
			const observed = buildRuntimeModelSummary({
				selection,
				observation: {
					requestedModel: selection,
					provider: "openai",
					model: "gpt-6.2-sol",
					concreteValue: "openai:gpt-6.2-sol",
					resolvedAt: 1,
				},
			});
			expect(observed.resolvedProvider).toBe("openai");
			expect(observed.fastModeTiers).toEqual(["priority", "ultrafast"]);
			expect(
				buildRuntimeModelSummary({ selection: "auto:claude-sonnet-4-5" }).fastModeTiers,
			).toBeUndefined();
			expect(
				buildRuntimeModelSummary({ selection: "openai:gpt-6.2-sol" }).fastModeTiers,
			).toBeUndefined();
		} finally {
			settings.agent.defaultModel = old;
		}
	});

	test("the optional expanded follow target cannot overflow the runtime budget", () => {
		const old = settings.agent.defaultModel;
		try {
			settings.agent.defaultModel = `auto:${"界".repeat(1000)}`;
			const dto = buildRuntimeModelSummary({
				selection: "__default__",
				observation: {
					requestedModel: "__default__",
					provider: "old",
					model: "m".repeat(300),
					concreteValue: `old:${"m".repeat(300)}`,
					resolvedAt: 1,
				},
			});
			expect(bytes(dto)).toBeLessThanOrEqual(4096);
			expect(dto.selection.target).toBeUndefined();
			expect(dto.resolvedProvider).toBe("old");
		} finally {
			settings.agent.defaultModel = old;
		}
	});

	test("only the actual Codex adapter gets a supported tier, never a substitute", () => {
		expect(codexFastModeTiers({ service_tiers: [{ id: "ultrafast" }, { id: "flex" }] })).toEqual([
			"ultrafast",
		]);
		expect(codexFastModeTiers({ service_tiers: [], input_cost_per_token_ultrafast: 1 })).toEqual(
			[],
		);
		expect(codexFastModeTiers({ service_tiers: ["fast"] })).toEqual(["priority"]);
		expect(codexFastModeTiers({ supports_service_tier: false })).toEqual([]);
		expect(fastModeTierForRequest("codex", "codex:gpt-6.2-astra", "ultrafast")).toBe("ultrafast");
		expect(fastModeTierForRequest("codex", "codex:gpt-6.2-astra", "priority")).toBe("priority");
		expect(fastModeTierForRequest("codex", "codex:gpt-6.2-astra", null)).toBeUndefined();
		expect(fastModeTierForRequest("codex", "codex:gpt-6.3-astra", "ultrafast")).toBeUndefined();
		expect(fastModeTierForRequest("openai", "openai:gpt-6.2-astra", "ultrafast")).toBeUndefined();
	});
	test("selection mismatch ignores old observations; parent and pinned refs remain non-routing", () => {
		expect(
			buildRuntimeModelSummary({
				selection: "auto:new",
				observation: {
					requestedModel: "auto:old",
					provider: "A",
					model: "old",
					concreteValue: "A:old",
					resolvedAt: 1,
				},
			}).state,
		).toBe("not-observed");
		expect(
			buildRuntimeModelSummary({
				selection: "__parent__",
				inheritance: {
					source: "parent",
					model: "openai:B",
					parentModel: "openai:B",
				},
			}).concreteValue,
		).toBe("openai:B");
		expect(
			buildRuntimeModelSummary({ selection: "__agg__:example:openai:B" }).concreteValue,
		).toBeNull();
		expect(buildRuntimeModelSummary({ selection: "gateway:channel:B" })).toMatchObject({
			state: "configured",
			concreteValue: "gateway:channel:B",
			resolvedProvider: "gateway",
			resolvedBareModel: "channel:B",
		});
	});

	test("NUG summaries distinguish channels from the shared protocol, even with cold cache", () => {
		const previous = settings.nugProviders;
		const provider = "runtime-nug";
		const id = "runtime-gateway";
		const upstream = "claude-opus-5.5";
		const auto = `auto:${upstream}`;
		try {
			settings.nugProviders = [
				{
					id,
					name: "Gateway",
					prefix: provider,
					apiKey: "fixture",
					baseUrl: "https://private.invalid",
					defaultModel: `kiro:${upstream}`,
				},
			];
			const channels = ["kiro", "devin"];
			for (const channel of channels) {
				const selection = `${provider}:${channel}:${upstream}`;
				expect(buildRuntimeModelSummary({ selection }).channel).toBe(channel);
			}
			setNugCachedModels(
				id,
				channels.map((channel) => ({
					id: `${channel}:${upstream}`,
					channel,
					channelType: "anthropic",
					model: upstream,
				})),
			);
			for (const channel of channels) {
				const model = `${channel}:${upstream}`;
				const concreteValue = `${provider}:${model}`;
				const observation = {
					requestedModel: auto,
					provider,
					model,
					concreteValue,
					resolvedAt: 10,
				};
				const dto = buildRuntimeModelSummary({ selection: auto, observation });
				expect(dto).toMatchObject({
					channel,
					concreteValue,
					resolvedBareModel: model,
					capabilities: { channelType: "anthropic" },
				});
			}
			expect(buildRuntimeModelSummary({ selection: auto })).not.toHaveProperty("channel");
			expect(buildRuntimeModelSummary({ selection: "other:kiro:upstream" })).not.toHaveProperty(
				"channel",
			);
		} finally {
			settings.nugProviders = previous;
		}
	});

	test("gateway missing, empty, and populated levels stay distinct and respect local overrides", () => {
		settings.nugProviders = [
			{
				id: "runtime-gateway",
				name: "Gateway",
				prefix: "runtime-nug",
				apiKey: "secret",
				baseUrl: "https://private.invalid",
				defaultModel: "anthropic:claude-sonnet-4-5",
			},
		];
		for (const tiers of [undefined, [], ["low", "high"]]) {
			setNugCachedModels("runtime-gateway", [
				{
					id: "anthropic:claude-sonnet-4-5",
					...(tiers !== undefined ? { effortLevels: tiers } : {}),
				},
			]);
			const dto = buildRuntimeModelSummary({
				selection: "runtime-nug:anthropic:claude-sonnet-4-5",
			});
			if (tiers !== undefined) expect(dto.effortLevels).toEqual(tiers);
			expect(JSON.stringify(dto)).not.toContain("private.invalid");
			expect(JSON.stringify(dto)).not.toContain("secret");
		}
		setModelOverride("connection", "runtime-nug:anthropic:claude-sonnet-4-5", {
			reasoningLevels: [],
		});
		expect(
			buildRuntimeModelSummary({ selection: "runtime-nug:anthropic:claude-sonnet-4-5" })
				.effortLevels,
		).toEqual([]);
		setModelOverride("connection", "runtime-nug:anthropic:claude-sonnet-4-5", null);
		const card = getEffectiveModelCard("anthropic:claude-sonnet-4-5");
		setNugCachedModels("runtime-gateway", [
			{
				id: "anthropic:claude-sonnet-4-5",
				effortLevels: ["high"],
				modelCard: { ...card, metadata: { reasoning_effort_levels: null } },
			},
		]);
		expect(
			buildRuntimeModelSummary({ selection: "runtime-nug:anthropic:claude-sonnet-4-5" })
				.effortLevels,
		).toEqual(["high"]);
	});

	test("runtime GPT-6.2 tiers follow the adapter after the per-model protocol override", () => {
		const providers = settings.openaiProviders;
		const overrides = settings.agent.modelProtocolOverrides;
		const selection = "runtime-codex:gpt-6.2-sol";
		settings.openaiProviders = [
			{
				id: "runtime-codex",
				prefix: "runtime-codex",
				name: "Relay",
				apiKey: "key",
				baseUrl: "https://relay.invalid",
				defaultModel: "gpt-6.2-sol",
				apiMode: "codex",
			},
		];
		try {
			settings.agent.modelProtocolOverrides = { [selection]: "openai-responses" };
			expect(buildRuntimeModelSummary({ selection }).capabilities?.channelType).toBe("codex");
			expect(fastModeTierForRequest("runtime-codex", selection, "ultrafast")).toBe("ultrafast");
			settings.agent.modelProtocolOverrides = { [selection]: "completions-compatible" };
			const summary = buildRuntimeModelSummary({ selection });
			expect(summary.capabilities?.channelType).toBe("openai");
			expect(fastModeTierForRequest("runtime-codex", selection, "priority")).toBeUndefined();
			expect(summary.fastModeTiers).toBeUndefined();
			expect(summary.effortLevels).not.toEqual(["low", "medium", "high", "xhigh", "max"]);
		} finally {
			settings.agent.modelProtocolOverrides = overrides;
			settings.openaiProviders = providers;
		}
	});

	test("GPT-6.2 Codex defaults follow the concrete route without inventing none", () => {
		const previous = settings.nugProviders;
		settings.nugProviders = [
			{
				id: "runtime-gateway",
				prefix: "runtime-nug",
				name: "Gateway",
				apiKey: "secret",
				baseUrl: "https://private.invalid",
				defaultModel: "codex:gpt-6.2-sol",
			},
		];
		try {
			const selection = "runtime-nug:codex:gpt-6.2-sol";
			expect(fastModeTierForRequest("runtime-nug", selection, "ultrafast")).toBe("ultrafast");
			expect(buildRuntimeModelSummary({ selection }).fastModeTiers).toContain("ultrafast");
			expect(buildRuntimeModelSummary({ selection }).reasoning).toMatchObject({
				levels: ["low", "medium", "high", "xhigh", "max"],
				canDisable: false,
			});
			expect(
				buildRuntimeModelSummary({ selection: "codex:gpt-6.2-astra" }).reasoning,
			).toMatchObject({
				levels: ["low", "medium", "high", "xhigh", "max"],
				canDisable: false,
			});
			expect(
				buildRuntimeModelSummary({ selection: "openai:gpt-6.2-sol" }).reasoning.levels,
			).not.toEqual(["low", "medium", "high", "xhigh", "max"]);
			expect(buildRuntimeModelSummary({ selection: "auto:gpt-6.2-sol" }).reasoning).toEqual({});
			const autoSelection = {
				selection: "auto:gpt-6.2-sol",
				observation: {
					requestedModel: "auto:gpt-6.2-sol",
					provider: "runtime-nug",
					model: "codex:gpt-6.2-sol",
					concreteValue: selection,
					resolvedAt: 10,
				},
			};
			expect(buildRuntimeModelSummary(autoSelection).reasoning.canDisable).toBe(false);
			for (const tiers of [[], [{ id: "priority" }], ["ultrafast"]] as const) {
				setNugCachedModels("runtime-gateway", [{ id: "codex:gpt-6.2-sol", service_tiers: tiers }]);
				const ids = tiers.map((entry) => (typeof entry === "string" ? entry : entry.id));
				expect(buildRuntimeModelSummary({ selection }).fastModeTiers).toEqual(ids);
				const auto = buildRuntimeModelSummary(autoSelection);
				expect(auto.fastModeTiers).toEqual(["priority", "ultrafast"]);
				expect(auto.concreteValue).toBe(selection);
				expect(auto.capabilities?.channelType).toBe("codex");
				expect(fastModeTierForRequest("runtime-nug", selection, "ultrafast")).toBe(
					ids.includes("ultrafast") ? "ultrafast" : undefined,
				);
			}
			for (const levels of [[], ["low", "high"], ["none", "high", " ULTRA "]]) {
				setNugCachedModels("runtime-gateway", [{ id: "codex:gpt-6.2-sol", effortLevels: levels }]);
				const summary = buildRuntimeModelSummary({ selection });
				expect(summary.effortLevels).toEqual(levels.filter((level) => level !== " ULTRA "));
				expect(summary.reasoning.canDisable).toBe(levels.includes("none"));
			}
		} finally {
			settings.nugProviders = previous;
		}
	});

	test("summary readiness proves invalid and missing credentials false, leaves auto unknown", () => {
		settings.agent.summaryModel = "invalid-provider:model";
		expect(buildRuntimeSettings(settings).summaryModelAvailable).toBe(false);
		settings.nugProviders = [
			{
				id: "runtime-gateway",
				name: "Gateway",
				prefix: "runtime-nug",
				apiKey: "",
				baseUrl: "https://private.invalid",
				defaultModel: "anthropic:claude-sonnet-4-5",
			},
		];
		settings.agent.summaryModel = "runtime-nug:anthropic:claude-sonnet-4-5";
		expect(buildRuntimeSettings(settings).summaryModelAvailable).toBe(false);
		settings.nugProviders = settings.nugProviders.map((provider) => ({
			...provider,
			apiKey: "configured",
		}));
		expect(buildRuntimeSettings(settings).summaryModelAvailable).toBe(true);
		settings.agent.summaryModel = "__agg__:removed:runtime-nug:anthropic:claude-sonnet-4-5";
		expect(buildRuntimeSettings(settings).summaryModelAvailable).toBe(false);
		settings.agent.summaryModel = "__unavailable__:removed";
		expect(buildRuntimeSettings(settings).summaryModelAvailable).toBe(false);
		settings.agent.summaryModel = "auto:claude-sonnet-4-5";
		expect(buildRuntimeSettings(settings).summaryModelAvailable).toBeNull();
	});

	test("current-provider generation never exposes a token for replaced credentials", () => {
		settings.customApiProviders = [
			{
				id: "runtime-deepseek",
				prefix: "runtime-deepseek",
				name: "DeepSeek",
				protocol: "completions-compatible",
				apiKey: "A",
				baseUrl: "https://api.deepseek.com",
				defaultModel: "deepseek-chat",
			},
		];
		syncDeepSeekBalanceCache();
		expect(
			buildRuntimeModelSummary({ selection: "runtime-deepseek:deepseek-chat" }).provider
				?.generation,
		).toBeString();
		settings.customApiProviders = settings.customApiProviders.map((provider) => ({
			...provider,
			apiKey: "B",
		}));
		expect(
			buildRuntimeModelSummary({ selection: "runtime-deepseek:deepseek-chat" }).provider
				?.generation,
		).toBeUndefined();
	});

	test("oversized identifiers explicitly fail rather than truncating to empty success", () => {
		expect(() => buildRuntimeModelSummary({ selection: `openai:${"x".repeat(2000)}` })).toThrow();
	});
});
