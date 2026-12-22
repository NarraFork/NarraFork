import {
	DEFAULT_ROUTING_RULE,
	type RoutingDecision,
	type RoutingReason,
	type RoutingRule,
	type RoutingSource,
} from "./model-routing";

export type AutoRouteSignals = Omit<RoutingSource, "provider"> & { provider?: string };

/** A text-only relay for an image model cannot replay the same history. Compare declared
 * input types only: missing metadata is not proof of a limitation. */
export function inputLimitedValues(inputs: ReadonlyMap<string, readonly string[]>): Set<string> {
	const widest = new Set<string>();
	for (const kinds of inputs.values()) for (const kind of kinds) widest.add(kind);
	const limited = new Set<string>();
	for (const [value, kinds] of inputs) {
		for (const kind of widest)
			if (!kinds.includes(kind)) {
				limited.add(value);
				break;
			}
	}
	return limited;
}
const canServe = (s: AutoRouteSignals) => s.available && !s.inputLimited;
function matches(s: AutoRouteSignals, sticky: string | undefined) {
	return !!sticky && (s.provider ?? s.value.split(":", 1)[0]) === sticky;
}

/** Never use preference to put a blocked source ahead of a serviceable one. Stable ties
 * preserve the provider's published order. The decisive comparison also supplies the reason. */
function comparator(rule: RoutingRule, sticky?: string) {
	const order = rule.mode === "ordered" ? new Map(rule.sources.map((v, i) => [v, i])) : undefined;
	return (a: AutoRouteSignals, b: AutoRouteSignals): [number, RoutingReason] => {
		if (canServe(a) !== canServe(b)) return [canServe(a) ? -1 : 1, "availability"];
		if (rule.mode === "smart") {
			for (const factor of rule.factors) {
				switch (factor) {
					case "sticky":
						if (matches(a, sticky) !== matches(b, sticky))
							return [matches(a, sticky) ? -1 : 1, factor];
						break;
					case "subscription":
						if (a.subscription !== b.subscription) return [a.subscription ? -1 : 1, factor];
						break;
					case "price": {
						const x = a.referencePrice ?? Infinity,
							y = b.referencePrice ?? Infinity;
						if (x !== y) return [x < y ? -1 : 1, factor];
						break;
					}
				}
			}
		} else if (order) {
			const x = order.get(a.value) ?? order.size,
				y = order.get(b.value) ?? order.size;
			if (x !== y) return [x - y, "order"];
		}
		return [0, "fallback"];
	};
}

export function orderAutoCandidates(
	candidates: readonly AutoRouteSignals[],
	rule: RoutingRule = DEFAULT_ROUTING_RULE,
): string[] {
	const compare = comparator(rule);
	return [...candidates].sort((a, b) => compare(a, b)[0]).map((s) => s.value);
}

/** An unavailable selection is a retained binding, not a prediction of success. */
export function decideAutoRoute(
	sources: readonly RoutingSource[],
	rule: RoutingRule = DEFAULT_ROUTING_RULE,
	stickyProvider?: string,
): RoutingDecision {
	const compare = comparator(rule, stickyProvider);
	const [first, second] = [...sources].sort((a, b) => compare(a, b)[0]);
	if (!first || !canServe(first)) {
		// When switching cannot help, preserve the previous binding (including its cache).
		const kept = sources.find((source) => matches(source, stickyProvider));
		return { value: kept?.value ?? first?.value ?? null, reason: "unavailable" };
	}
	return { value: first.value, reason: second ? compare(first, second)[1] : "only" };
}
