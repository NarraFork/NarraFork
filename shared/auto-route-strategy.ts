import {
	DEFAULT_ROUTING_RULE,
	type RoutingDecision,
	type RoutingReason,
	type RoutingRule,
	type RoutingSource,
} from "./model-routing";

/** Waits up to this long are taken instead of switching; about the reach of upstream caches. */
export const AUTO_SWITCH_WAIT_THRESHOLD_MS = 15 * 60_000;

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
const answers = (s: AutoRouteSignals) => s.available && !s.unreachable;
export const canServe = (s: AutoRouteSignals) => answers(s) && !s.inputLimited;
type Matcher = (s: AutoRouteSignals) => boolean;
/** `sticky` is the binding in use (`provider:model`). Its caches belong to that binding, so a
 * sibling channel of the same gateway does not count. A bare provider, or a binding that is
 * no longer a candidate, keeps to the provider. */
function stickyMatcher(sources: readonly AutoRouteSignals[], sticky?: string): Matcher {
	if (!sticky) return () => false;
	if (sources.some((s) => s.value === sticky)) return (s) => s.value === sticky;
	const provider = sticky.split(":", 1)[0];
	return (s) => (s.provider ?? s.value.split(":", 1)[0]) === provider;
}

/** Never use preference to put a blocked source ahead of a serviceable one. Stable ties
 * preserve the provider's published order. The decisive comparison also supplies the reason. */
function comparator(rule: RoutingRule, matches: Matcher = () => false) {
	const order = rule.mode === "ordered" ? new Map(rule.sources.map((v, i) => [v, i])) : undefined;
	return (a: AutoRouteSignals, b: AutoRouteSignals): [number, RoutingReason] => {
		if (canServe(a) !== canServe(b)) return [canServe(a) ? -1 : 1, "availability"];
		// Neither serves every input, but a limited source still answers where an offline one fails.
		if (answers(a) !== answers(b)) return [answers(a) ? -1 : 1, "availability"];
		if (a.available !== b.available) return [a.available ? -1 : 1, "availability"];
		if (rule.mode === "smart") {
			for (const factor of rule.factors) {
				switch (factor) {
					case "sticky":
						if (matches(a) !== matches(b)) return [matches(a) ? -1 : 1, factor];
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

/** An unavailable selection is a retained binding, not a prediction of success.
 * `sticky` is the binding the session uses, or only its provider. While that source is about
 * to recover it ranks as if it could serve: a short wait costs less than losing its cache. */
export function decideAutoRoute(
	sources: readonly RoutingSource[],
	rule: RoutingRule = DEFAULT_ROUTING_RULE,
	sticky?: string,
	now = Date.now(),
): RoutingDecision {
	const matches = stickyMatcher(sources, sticky);
	const compare = comparator(rule, matches);
	const [first, second] = sources
		.map((s) =>
			s.recoversAt !== undefined &&
			s.recoversAt - now <= AUTO_SWITCH_WAIT_THRESHOLD_MS &&
			matches(s)
				? { ...s, available: true }
				: s,
		)
		.sort((a, b) => compare(a, b)[0]);
	if (!first || !canServe(first)) {
		// When switching cannot help, preserve the previous binding (including its cache).
		const kept = sources.find(matches);
		return { value: kept?.value ?? first?.value ?? null, reason: "unavailable" };
	}
	return { value: first.value, reason: second ? compare(first, second)[1] : "only" };
}
