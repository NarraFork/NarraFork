import { describe, expect, test } from "bun:test";
import { type AutoRouteSignals, decideAutoRoute, orderAutoCandidates } from "./auto-route-strategy";

const c = (
	value: string,
	available: boolean,
	subscription: boolean,
	referencePrice?: number,
): AutoRouteSignals => ({
	value,
	available,
	subscription,
	...(referencePrice !== undefined ? { referencePrice } : {}),
});

describe("auto route ordering", () => {
	test("available subscriptions first, then cheaper pay-per-use, unavailable last", () => {
		expect(
			orderAutoCandidates([
				c("api-expensive", true, false, 20),
				c("codex-out", false, true),
				c("api-cheap", true, false, 5),
				c("kimi", true, true),
				c("api-unknown", true, false),
			]),
		).toEqual(["kimi", "api-cheap", "api-expensive", "api-unknown", "codex-out"]);
	});

	test("ties keep provider order", () => {
		expect(orderAutoCandidates([c("b", true, false, 5), c("a", true, false, 5)])).toEqual([
			"b",
			"a",
		]);
		expect(orderAutoCandidates([c("x", true, true), c("y", true, true)])).toEqual(["x", "y"]);
	});
});

describe("shared routing decisions", () => {
	const a = {
		provider: "a",
		value: "a:m",
		subscription: false,
		available: true,
		referencePrice: 5,
	};
	const b = { provider: "b", value: "b:m", subscription: true, available: true, referencePrice: 9 };
	const order = { mode: "ordered" as const, sources: [b.value, a.value] };
	test("disabled factors do not participate, and precedence is lexicographic", () => {
		expect(decideAutoRoute([a, b], undefined, "a")).toEqual({ value: a.value, reason: "sticky" });
		expect(
			decideAutoRoute([a, b], { mode: "smart", factors: ["price", "subscription"] }, "b"),
		).toEqual({ value: a.value, reason: "price" });
		expect(decideAutoRoute([a, b], { mode: "smart", factors: [] }, "b")).toEqual({
			value: a.value,
			reason: "fallback",
		});
		expect(decideAutoRoute([a, b], order, "a")).toEqual({ value: b.value, reason: "order" });
	});
	test("neither a pin preference nor a subscription beats availability or input capability", () => {
		for (const blocked of [
			{ ...b, inputLimited: true },
			{ ...b, available: false },
		]) {
			for (const rule of [order, undefined])
				expect(decideAutoRoute([blocked, a], rule, "b")).toEqual({
					value: a.value,
					reason: "availability",
				});
		}
		expect(
			decideAutoRoute(
				[
					{ ...a, available: false },
					{ ...b, available: false },
				],
				order,
				"a",
			),
		).toEqual({ value: a.value, reason: "unavailable" });
		expect(decideAutoRoute([], order)).toEqual({ value: null, reason: "unavailable" });
	});
	test("only the tiebreaker that actually selected the winner is reported", () => {
		expect(decideAutoRoute([a])).toEqual({ value: a.value, reason: "only" });
		expect(decideAutoRoute([a, { ...b, subscription: false, referencePrice: 5 }])).toEqual({
			value: a.value,
			reason: "fallback",
		});
		expect(
			decideAutoRoute([a, b, { ...b, value: "c:m", provider: "c", referencePrice: 18 }]),
		).toEqual({ value: b.value, reason: "price" });
	});
});
