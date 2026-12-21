import { expect, test } from "bun:test";
import {
	getEffectiveModelProfile,
	replaceModelOverridesForTests,
	resolveEffectiveModelCard,
} from "../model-catalog";

test("a resolved card is reused until the overrides change", () => {
	const model = "openai:resolved-card-cache-model";
	const query = { upstreamModelId: "resolved-card-cache-model" };
	const first = resolveEffectiveModelCard(query, undefined, model);
	expect(resolveEffectiveModelCard(query, undefined, model)).toBe(first);
	// `own: false` and a different discovery are other cards.
	expect(resolveEffectiveModelCard(query, undefined, model, { own: false })).not.toBe(first);
	const restore = replaceModelOverridesForTests({
		connections: { [model]: { contextWindow: 123_456 } },
	});
	try {
		const overridden = resolveEffectiveModelCard(query, undefined, model);
		expect(overridden).not.toBe(first);
		expect(getEffectiveModelProfile(model).contextWindow).toBe(123_456);
		expect(resolveEffectiveModelCard(query, undefined, model)).toBe(overridden);
	} finally {
		restore();
	}
	expect(resolveEffectiveModelCard(query, undefined, model)).toBe(first);
	expect(getEffectiveModelProfile(model).contextWindow).not.toBe(123_456);
});
