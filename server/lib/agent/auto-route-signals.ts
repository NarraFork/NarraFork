/** Live auto-router facts and picker previews. Templates own policy; reads are memory-only. */
import type { RoutingSource } from "@shared/model-routing";
import { getCodexManager } from "../codex-manager";
import { getProviderKeyStore } from "../provider-keys";
import { registerAutoSourceProbe } from "../settings";
import { getSourceGroupByPrefix } from "../sourcing/source-groups";
import { getServiceTemplate } from "../sourcing/templates";

/** NUG's value can be a full prefix:model or an upstream channel:model. */
export function autoSourceFacts(
	provider: string,
	now = Date.now(),
	value?: string,
): Pick<RoutingSource, "available" | "subscription" | "recoversAt"> & { configured?: boolean } {
	const group = getSourceGroupByPrefix(provider);
	// A binding whose prefix owns no configured source can never resolve; leave it out of
	// auto routing instead of letting it win as if it were serviceable.
	if (!group) return { available: false, subscription: false, configured: false };
	const template = getServiceTemplate(group.templateId);
	const available =
		!group.disabled &&
		template.isModelAvailable?.(group, value) !== false &&
		template.hasAvailableCredentials?.(group, now, value) !== false;
	// Only where a refusal is waited out; elsewhere it fails the turn, so staying gains nothing.
	const recoversAt =
		!available && !group.disabled && template.waitsForReset
			? template.routingPreview?.(group, now)?.resetsAt
			: undefined;
	return {
		available,
		subscription: template.subscription,
		...(recoversAt !== undefined && { recoversAt }),
	};
}

/** Global preview, not a session-affinity pick. Never creates an adapter or restores quota. */
export function autoSourcePreview(
	provider: string,
	now = Date.now(),
): { label?: string; resetsAt?: number; rotating?: boolean } | null {
	const group = getSourceGroupByPrefix(provider);
	if (!group || group.disabled) return null;
	return getServiceTemplate(group.templateId).routingPreview?.(group, now) ?? null;
}

let installed = false;
/** Warm credential stores once at startup, outside the routing hot path. */
export function installAutoRouteSignals(): void {
	if (installed) return;
	getProviderKeyStore();
	getCodexManager();
	installed = true;
	registerAutoSourceProbe((provider, value) => autoSourceFacts(provider, Date.now(), value));
}
