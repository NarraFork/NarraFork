import { orderAutoCandidates } from "@shared/auto-route-strategy";
import {
	DEFAULT_ROUTING_RULE,
	ROUTING_FACTORS,
	type RoutingFactor,
	type RoutingRule,
	type RoutingTarget,
	type RoutingView,
} from "@shared/model-routing";

/** Keep both tabs and the positions of disabled factors while editing. Only serialize
 * the active rule; an inherited model must never write a copy of the default. */
export interface RoutingDraft {
	custom: boolean;
	mode: RoutingRule["mode"];
	factors: { key: RoutingFactor; enabled: boolean }[];
	sources: string[];
}

export function routingDraft(view: RoutingView, scope: RoutingTarget["scope"]): RoutingDraft {
	const override = scope === "model" ? view.override : undefined;
	const smart = override?.mode === "smart" ? override : view.defaultRule;
	const values = view.sources.map((source) => source.value);
	const existing = new Set(values);
	// Preserve explicitly ranked offline sources. Newly available candidates go last,
	// and removed sources remain absent from the next explicit edit.
	const sources =
		override?.mode === "ordered"
			? [...new Set([...override.sources.filter((value) => existing.has(value)), ...values])]
			: orderAutoCandidates(view.sources, smart);
	return {
		custom: scope === "global" || !!override,
		mode: override?.mode ?? "smart",
		factors: [...new Set([...smart.factors, ...ROUTING_FACTORS])].map((key) => ({
			key,
			enabled: smart.factors.includes(key),
		})),
		sources,
	};
}

export function draftRule(draft: RoutingDraft): RoutingRule | null {
	if (!draft.custom) return null;
	if (draft.mode === "ordered") return { mode: "ordered", sources: draft.sources };
	return {
		mode: "smart",
		factors: draft.factors.filter((factor) => factor.enabled).map((factor) => factor.key),
	};
}

export function restoreDefaultRule(view: RoutingView) {
	return routingDraft({ ...view, defaultRule: DEFAULT_ROUTING_RULE }, "global");
}

export function moveRow<T>(rows: T[], from: number, to: number) {
	if (from === to || Math.min(from, to) < 0 || Math.max(from, to) >= rows.length) return rows;
	const result = rows.slice();
	const [item] = result.splice(from, 1);
	result.splice(to, 0, item);
	return result;
}
