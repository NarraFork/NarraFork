/**
 * What the models page and provider page show for a provider entry: each overridable
 * field's effective value, where it came from, and the overrides that can change it.
 * Lives apart from the catalog module because the context window also depends on
 * provider settings, which import the catalog.
 */
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { timeOfUsePriceGroups } from "@shared/model-catalog/card";
import type { ModelOverride } from "@shared/model-catalog/override";
import { PRICE_FIELDS, PRICE_KEYS, type ReasoningLevel } from "@shared/model-catalog/override";
import type { ModelProfile } from "@shared/model-catalog/profile";
import type {
	EffectiveFields,
	FieldOrigin,
	ModelDescription,
	ModelDescriptionsResponse,
} from "@shared/model-catalog/schema/api";
import type { FieldSource } from "@shared/model-catalog/schema/catalog";
import { parseModelId } from "@shared/model-id";
import { isCodexReasoningRoute } from "@shared/reasoning-effort-support";
import { switchableModelProtocols } from "../agent/switchable-protocols";
import { codexRouteName } from "../codex-groups";
import {
	getOpenaiProviderConfig,
	resolveModelContextWindow,
	resolveModelProtocol,
	settings,
} from "../settings";
import {
	catalogModelName,
	getEffectiveModelProfile,
	getModelEditorRevision,
	getModelOverride,
	getModelOverridesRevision,
	getPresetModelProfile,
	queryForModel,
	withModelMetadataSnapshot,
} from "./index";

export const MAX_DESCRIBED_MODELS = 1000;
const CHUNK = 50;

function origin(source: FieldSource | undefined): FieldOrigin {
	switch (source?.layer) {
		case "preset-model":
		case "preset-variant":
			return "catalog";
		case "discovered":
			return "upstream";
		case "local-model":
			return "model";
		case "local-connection":
			return "connection";
		default:
			return "default";
	}
}

const WINDOW_ORIGIN: Record<string, FieldOrigin> = {
	user: "connection",
	card: "model",
	catalog: "upstream",
	provider: "provider",
	builtin: "catalog",
	fallback: "default",
};

function baseline(profile: ModelProfile): ModelOverride {
	const { contextWindow, maxOutputTokens, reasoning } = profile;
	return {
		...(typeof contextWindow === "number" && { contextWindow }),
		...(typeof maxOutputTokens === "number" && { maxOutputTokens }),
		...(reasoning.supported === false || reasoning.mode === "fixed"
			? { reasoningLevels: [] }
			: reasoning.levels && { reasoningLevels: reasoning.levels as ReasoningLevel[] }),
		...(reasoning.supported === false
			? { canDisableReasoning: false }
			: typeof reasoning.canDisable === "boolean" && { canDisableReasoning: reasoning.canDisable }),
	};
}

/** Only an open editor needs pre-override values, not each list row. */
export function describeModel(model: string, editor = false): ModelDescription {
	const value = model.trim();
	const { provider, model: bare } = parseModelId(value);
	const codex =
		editor &&
		!!provider &&
		isCodexReasoningRoute(
			codexRouteName(settings, provider),
			getOpenaiProviderConfig(provider)?.apiMode === "codex",
			queryForModel(value).query.providerKey === "codex" ? "codex" : undefined,
			resolveModelProtocol(provider, value),
		);
	const profile = getEffectiveModelProfile(value, { codex });
	const { card } = profile;
	const source = (...keys: string[]) =>
		origin(keys.map((key) => card.provenance[key]).find((entry) => entry !== undefined));
	const effective: EffectiveFields = {};
	const window = resolveModelContextWindow(bare, provider ?? "");
	effective.contextWindow = {
		value: window.contextWindow,
		origin: WINDOW_ORIGIN[window.source] ?? "default",
	};
	if (typeof profile.maxOutputTokens === "number")
		effective.maxOutputTokens = {
			value: profile.maxOutputTokens,
			origin: source("max_output_tokens"),
		};
	if (profile.inputModalities)
		effective.inputModalities = {
			value: profile.inputModalities,
			origin: source("supported_modalities", "supports_vision"),
		};
	if (typeof profile.nativeSearch === "boolean")
		effective.nativeSearch = { value: profile.nativeSearch, origin: source("supports_web_search") };
	const reasoning = profile.reasoning;
	if (reasoning.levels)
		effective.reasoningLevels = {
			value: reasoning.levels as ReasoningLevel[],
			origin: source("reasoning_effort_levels"),
		};
	if (reasoning.defaultLevel)
		effective.defaultReasoningLevel = {
			value: reasoning.defaultLevel as ReasoningLevel,
			origin: source("default_reasoning_effort"),
		};
	if (typeof reasoning.canDisable === "boolean")
		effective.canDisableReasoning = {
			value: reasoning.canDisable,
			origin: source("can_disable_reasoning", "supports_none_reasoning_effort"),
		};
	if (profile.toolLoadingModes)
		effective.toolLoadingModes = {
			value: profile.toolLoadingModes as NonNullable<EffectiveFields["toolLoadingModes"]>["value"],
			origin: source("tool_loading_modes"),
		};
	const prices: Record<string, string> = {};
	let priceOrigin: FieldOrigin = "default";
	for (const field of PRICE_FIELDS) {
		const price = profile.referencePricing?.[field];
		if (typeof price !== "string") continue;
		prices[field] = price;
		const fieldOrigin = source(PRICE_KEYS[field]);
		// The most specific origin among the four prices labels the group.
		if (["connection", "model"].includes(fieldOrigin) || priceOrigin === "default")
			priceOrigin = fieldOrigin;
	}
	if (Object.keys(prices).length) effective.prices = { value: prices, origin: priceOrigin };
	const timeOfUsePrices = timeOfUsePriceGroups(card.metadata);

	const strong = card.matchedVia === "exact" || card.matchedVia === "alias";
	const modelOverride =
		card.modelId && strong ? getModelOverride("model", card.modelId) : undefined;
	const connectionOverride = getModelOverride("connection", value);
	const name = card.modelId && catalogModelName(card.modelId);
	const generic =
		card.modelId && strong && (editor || !modelOverride?.contextWindow)
			? getPresetModelProfile(card.modelId)
			: undefined;
	const modelContextWindow = modelOverride?.contextWindow ?? generic?.contextWindow;
	const defaults: Pick<ModelDescription, "automatic" | "modelAutomatic" | "limits" | "protocols"> =
		{};
	if (editor) {
		const automatic = getEffectiveModelProfile(value, { automatic: true, codex });
		defaults.automatic = {
			...baseline(automatic),
			contextWindow: resolveModelContextWindow(bare, provider ?? "", { automatic: true })
				.contextWindow,
		};
		if (generic) defaults.modelAutomatic = baseline(generic);
		const { maxInputTokens, totalContextTokens, maxOutputTokens } = automatic.card.view.limits;
		const limits = [maxInputTokens, totalContextTokens].filter(
			(n): n is number => typeof n === "number",
		);
		defaults.limits = {
			...(limits.length && { contextWindow: Math.min(...limits) }),
			...(typeof maxOutputTokens === "number" && { maxOutputTokens }),
		};
		defaults.protocols = provider ? switchableModelProtocols(provider, value) : [];
	}
	return {
		model: value,
		...(typeof modelContextWindow === "number" && { modelContextWindow }),
		...(editor && { overrideRevision: getModelEditorRevision() }),
		...defaults,
		...(card.modelId ? { catalogModelId: card.modelId } : {}),
		...(name && { catalogName: name }),
		matchedVia: card.matchedVia,
		modelWideEditable: !!card.modelId && strong,
		effective,
		...(timeOfUsePrices.length ? { timeOfUsePrices } : {}),
		...(modelOverride ? { modelOverride } : {}),
		...(connectionOverride ? { connectionOverride } : {}),
	};
}

/** Describe many entries, yielding to the event loop between small batches. */
export async function describeModels(models: string[]): Promise<ModelDescriptionsResponse> {
	const unique = [...new Set(models.map((model) => model.trim()).filter(Boolean))].slice(
		0,
		MAX_DESCRIBED_MODELS,
	);
	return withModelMetadataSnapshot(async () => {
		const described: ModelDescription[] = [];
		for (let index = 0; index < unique.length; index += CHUNK) {
			if (index) await yieldToEventLoop();
			for (const model of unique.slice(index, index + CHUNK)) described.push(describeModel(model));
		}
		return { revision: getModelOverridesRevision(), models: described };
	});
}
