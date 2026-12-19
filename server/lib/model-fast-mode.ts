import type { FastModeTier } from "@shared/fast-mode";
import type { RawMetadata } from "@shared/model-catalog/card";
import { isCodexReasoningRoute } from "@shared/reasoning-effort-support";
import { getEffectiveModelProfile } from "./model-catalog";
import { resolveModelProtocol, usesCodexApiMode, usesCodexModel } from "./settings";

/** An explicit Codex service_tiers list (including an empty one) wins over preset hints. */
export function codexFastModeTiers(metadata: RawMetadata): FastModeTier[] {
	if (metadata.supports_service_tier === false) return [];
	const declared = metadata.service_tiers;
	if (Array.isArray(declared)) {
		const ids = new Set(
			declared.map((tier) => (tier && typeof tier === "object" && "id" in tier ? tier.id : tier)),
		);
		const tiers: FastModeTier[] = [];
		if (ids.has("priority") || ids.has("fast")) tiers.push("priority");
		if (ids.has("ultrafast")) tiers.push("ultrafast");
		return tiers;
	}
	// Older catalogs don't enumerate tiers. Preserve Fast, but offer Ultra Fast only
	// when this model has a dedicated Ultra Fast entry, not just generic tier support.
	return typeof metadata.input_cost_per_token_ultrafast === "number" ||
		typeof metadata.output_cost_per_token_ultrafast === "number"
		? ["priority", "ultrafast"]
		: ["priority"];
}

/** Recheck the actual adapter on each attempt; Auto's last source is not a routing promise. */
export function fastModeTierForRequest(
	provider: string,
	model: string,
	tier: FastModeTier | null,
): FastModeTier | undefined {
	if (!tier || !usesCodexModel(provider, model)) return undefined;
	const protocol = resolveModelProtocol(provider, model);
	if (protocol && !isCodexReasoningRoute(provider, usesCodexApiMode(provider), undefined, protocol))
		return undefined;
	const { card } = getEffectiveModelProfile(model);
	return codexFastModeTiers(card.metadata).includes(tier) ? tier : undefined;
}
