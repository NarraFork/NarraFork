import { AUTO_MODEL_PREFIX, type AutoModelInfo, isAutoModelValue } from "@shared/auto-model";
export {
	FOLLOW_DEFAULT_MODEL,
	FOLLOW_SUMMARY_MODEL,
	FOLLOW_PARENT_MODEL,
} from "@shared/model-selection";

export {
	CONTAINER_STATUS_COLORS,
	NARRATOR_STATUS_COLORS,
	statusRegistry,
	TOOL_CALL_STATUS_COLORS,
} from "./status-registry";

export type ModelPricingInfo = {
	billingMode?: string;
	unitName?: string;
	tokenUnit?: number;
	input?: number | string;
	output?: number | string;
	cacheCreationInput?: number | string;
	cacheReadInput?: number | string;
	credit?: number | string;
};

export type ModelOption = {
	value: string;
	label: string;
	provider?: string;
	channel?: string;
	channelType?: string;
	bareModel?: string;
	rateMultiplier?: number;
	/** NUG models: the thinking tiers the gateway reports this model accepts.
	 * Tri-state — a non-empty list is authoritative, `[]` asserts the model has
	 * no thinking tiers, and an absent field means the gateway did not report
	 * them (fall back to inferring from the model id). Never collapse `[]` into
	 * undefined; the two carry opposite meanings. */
	effortLevels?: string[];
	/** NUG model pricing info (only present for NUG models that have configured
	 * prices). Used for the model-info price popup. */
	pricing?: ModelPricingInfo;
	officialInputUsd?: number;
	officialOutputUsd?: number;
	officialCacheCreationInputUsd?: number;
	officialCacheReadInputUsd?: number;
	channelMultiplier?: number;
	contextWindow?: number;
	usdRate?: number;
	/** NUG models: false when the model's upstream is temporarily unavailable
	 * (its whole credential pool is disabled). The option is shown but marked
	 * "temporarily unavailable" so the user knows selecting it will wait for
	 * recovery. Absent/true means available. */
	available?: boolean;
	/**
	 * True when this option is only present because a default/summary (or
	 * provider-default) selection still points at it, while the provider
	 * catalog no longer lists it (delisted after a model-list refresh).
	 * The UI must prompt the user to reassign those roles rather than treat
	 * this as an ordinary catalog row (and must not offer "set as default/
	 * summary" as the fix — that would keep the dead pin).
	 */
	catalogMissing?: boolean;
	/**
	 * Global roles that keep a `catalogMissing` option in the list.
	 * Empty/absent means it is not currently pinned as default or summary.
	 */
	pinnedAs?: Array<"default" | "summary">;
	/**
	 * `auto:<model>` rows only: the providers that serve it, in the order routing tries
	 * them now. The first available one is what "auto" uses.
	 */
	autoSources?: AutoModelInfo["sources"];
	/** Fixed bindings, including the primary row itself for a manual-only group. */
	manualSources?: string[];
	/** Stable local model identity, independent of the displayed name or selected binding. */
	libraryId?: string;
	routingRule?: AutoModelInfo["routingRule"];
	/** Catalog vendor family of an `auto:` row (`gpt`, `claude`, …), for grouping. */
	family?: string;
};

export const AUTO_MODEL_VALUE_PREFIX = `${AUTO_MODEL_PREFIX}:`;
export { isAutoModelValue as isAutoModelOptionValue };

/** Human-readable label for a NUG model's channelType (request protocol). */
export function nugChannelTypeLabel(channelType?: string): string {
	switch (channelType) {
		case "codex":
			return "codex 兼容";
		case "responses":
			return "responses 兼容";
		case "openai":
			return "openai 兼容";
		case "anthropic":
			return "anthropic";
		default:
			return channelType ?? "";
	}
}

/**
 * Build a "provider:model" composite value.
 * This allows the same model ID to appear under different providers.
 */
export function modelValue(provider: string, modelId: string): string {
	return `${provider}:${modelId}`;
}

/**
 * Merge multiple ModelOption arrays, deduplicating by value.
 * Earlier entries win for identity/display fields (label, provider, rate).
 * Status annotations accumulate across duplicates: a later catalog-missing or
 * pinned fallback must not be dropped just because an unmarked catalog row
 * with the same value came first — those flags are what the UI reads to warn
 * about a delisted default/summary pin.
 */
export function mergeModels(...sources: ModelOption[][]): ModelOption[] {
	const byValue = new Map<string, ModelOption>();
	for (const list of sources) {
		for (const m of list) {
			const existing = byValue.get(m.value);
			if (!existing) {
				byValue.set(m.value, { ...m, ...(m.pinnedAs ? { pinnedAs: [...m.pinnedAs] } : {}) });
				continue;
			}
			if (m.catalogMissing) existing.catalogMissing = true;
			if (m.available === false) existing.available = false;
			if (m.pinnedAs?.length) {
				const pins = new Set([...(existing.pinnedAs ?? []), ...m.pinnedAs]);
				existing.pinnedAs = [...pins];
			}
		}
	}
	return [...byValue.values()];
}

/** Group ModelOption[] by provider for Mantine Select's grouped data format. */
export function groupModelsByProvider(
	models: ModelOption[],
	providerLabels: Record<string, string> = {},
): { group: string; items: { value: string; label: string }[] }[] {
	const defaultLabels: Record<string, string> = {
		openai: "OpenAI",
		anthropic: "Anthropic",
	};
	const labels = { ...defaultLabels, ...providerLabels };
	const groups = new Map<string, { value: string; label: string }[]>();
	const seen = new Set<string>();
	for (const m of models) {
		if (seen.has(m.value)) continue;
		seen.add(m.value);
		const prov = m.provider ?? "unknown";
		if (!groups.has(prov)) groups.set(prov, []);
		const suffix = m.rateMultiplier != null ? ` (×${m.rateMultiplier})` : "";
		const channel = m.libraryId && m.channel ? `${m.channel} · ` : "";
		groups.get(prov)?.push({ value: m.value, label: `${channel}${m.label}${suffix}` });
	}
	return [...groups.entries()].map(([prov, items]) => ({
		group: labels[prov] ?? prov,
		items,
	}));
}
