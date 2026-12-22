import { decideAutoRoute } from "@shared/auto-route-strategy";
import type { RoutingDecision } from "@shared/model-routing";
import type { ModelOption } from "./constants";

/** A preview only. A real request (and its reason) must come from the runtime summary. */
export function previewModelSource(model: ModelOption, stickyProvider?: string): RoutingDecision {
	return decideAutoRoute(model.autoSources ?? [], model.routingRule, stickyProvider);
}
