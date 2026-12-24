import { decideAutoRoute } from "@shared/auto-route-strategy";
import type { RoutingDecision } from "@shared/model-routing";
import type { ModelOption } from "./constants";

/** A preview only. A real request (and its reason) must come from the runtime summary. */
export function previewModelSource(model: ModelOption, stickyProvider?: string): RoutingDecision {
	const sources = model.autoSources ?? [];
	const decision = decideAutoRoute(sources, model.routingRule, stickyProvider);
	// No full-input source is left: an input-limited one the route keeps still serves.
	if (
		decision.reason === "unavailable" &&
		sources.some((source) => source.available && source.value === decision.value)
	)
		return { ...decision, reason: "fallback" };
	return decision;
}
