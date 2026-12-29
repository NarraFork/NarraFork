import type { RoutingRule } from "./model-routing";
/**
 * `auto:<logical model>` model values (docs/PROVIDER-SOURCING-DESIGN.md §4.1).
 *
 * A model value is either `<service prefix>:<upstream model>`, which pins that service,
 * or `auto:<model id>`, which lets routing choose among every service that
 * offers the model. `auto` is a reserved prefix: no provider may use it.
 *
 * Pure text and rules only, so the host, the frontend and plugins share one definition.
 */

export const AUTO_MODEL_PREFIX = "auto";

/** The `auto:` value for a model id. */
export function autoModelValue(modelId: string): string {
	return `${AUTO_MODEL_PREFIX}:${modelId}`;
}

/** The model id of an `auto:` value, or null for anything else. */
export function parseAutoModelValue(value: string | null | undefined): string | null {
	const raw = value?.trim();
	if (!raw?.startsWith(`${AUTO_MODEL_PREFIX}:`)) return null;
	const modelId = raw.slice(AUTO_MODEL_PREFIX.length + 1).trim();
	return modelId || null;
}

export function isAutoModelValue(value: string | null | undefined): boolean {
	return parseAutoModelValue(value) !== null;
}

/** One `auto:` model for the picker, sources in the order routing would try them now. */
export interface AutoModelInfo {
	/** `auto:<modelId>`. */
	value: string;
	modelId: string;
	/** Catalog display name. */
	name: string;
	/** Catalog model family (`gpt`, `claude`, …), for grouping by vendor; absent when unknown. */
	family?: string;
	routingRule?: RoutingRule;
	/** Strong matches excluded from automatic routing; still selectable explicitly. */
	manualSources?: string[];
	sources: Array<{
		/** `<prefix>:<upstream model>`; selecting it pins this provider. */
		value: string;
		provider: string;
		available: boolean;
		subscription: boolean;
		unreachable?: boolean;
		inputLimited?: boolean;
		/** Reference input + output USD per million tokens, when the catalog knows it. */
		referencePrice?: number;
		/** Label of the credential a new request would use (key label, account name/email). */
		credentialLabel?: string;
		/** Epoch ms when this source can serve again, if it currently cannot. */
		resetsAt?: number;
	}>;
}

/** How a provider's model matched its catalog entry; only strong matches join `auto`. */
export type AutoMatch = "exact" | "alias" | "suffix" | "prefix" | "none";

export interface AutoCandidateInput {
	/** Full `<prefix>:<upstream model>` value. */
	value: string;
	/** The provider prefix. */
	provider: string;
	/** model id the value resolved to, when it did. */
	modelId?: string;
	matchedVia: AutoMatch;
	/** Already admitted under a stable identity. Its own participation switch is authoritative. */
	managed?: boolean;
}

/**
 * Sources in published order. Keep channel-qualified bindings distinct: capability and
 * availability belong to the full binding, even when the provider is the same.
 * - Only exact and alias matches count: a dated suffix or a longest-prefix match only
 *   borrows parameters and may be a different model.
 * - Among unassigned simple synonyms from one provider an exact id wins, then the lowest id.
 */
export function autoCandidates(
	modelId: string,
	inputs: readonly AutoCandidateInput[],
): AutoCandidateInput[] {
	const byProvider = new Map<string, AutoCandidateInput>();
	const order: string[] = [];
	for (const input of inputs) {
		if (input.modelId !== modelId) continue;
		if (input.matchedVia !== "exact" && input.matchedVia !== "alias") continue;
		const slot =
			input.managed || input.value.includes(":", input.provider.length + 1)
				? input.value
				: input.provider;
		const current = byProvider.get(slot);
		if (!current) {
			byProvider.set(slot, input);
			order.push(slot);
			continue;
		}
		const better =
			(input.matchedVia === "exact" && current.matchedVia !== "exact") ||
			(input.matchedVia === current.matchedVia && input.value < current.value);
		if (better) byProvider.set(slot, input);
	}
	return order.map((provider) => byProvider.get(provider) as AutoCandidateInput);
}
