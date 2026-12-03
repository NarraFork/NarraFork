import { describe, expect, test } from "bun:test";
import { replaceModelOverridesForTests } from "../../../server/lib/model-catalog";
import {
	DEFAULT_CONTEXT_WINDOW,
	getModelMaxCompletionTokens,
	resolveModelContextWindow,
} from "../../../server/lib/settings";

/**
 * Lookup shapes of builtin model metadata, independent of the catalog's numbers.
 *
 * The context window used to come from a hardcoded table plus an unconditional
 * `startsWith` fuzzy match that silently covered ids the table never listed
 * (`claude-opus-4-6-thinking`, dated snapshots, `-latest` channels). Model cards
 * match strictly, so each of those shapes must still land on its base model's card:
 * otherwise it drops to the default window and auto-compact fires at the wrong time
 * without anything reporting it.
 *
 * What the catalog says a model's window is belongs to the catalog: these tests only
 * check that a variant id resolves exactly like its base id, never which numbers the
 * base resolves to, so a catalog snapshot update cannot break them.
 */

/** [variant id, the base id it must resolve like]. */
const VARIANTS: Array<[string, string]> = [
	// `-thinking` is how Antigravity names its Claude models.
	["claude-opus-4-6-thinking", "claude-opus-4-6"],
	["claude-sonnet-4-6-thinking", "claude-sonnet-4-6"],
	["claude-opus-4-8-thinking", "claude-opus-4-8"],
	["claude-sonnet-4.6-thinking", "claude-sonnet-4.6"],
	["claude-opus-4-5-thinking", "claude-opus-4-5"],
	["claude-haiku-4-5-thinking", "claude-haiku-4-5"],
	// Vendor snapshot ids.
	["gpt-6-astra-2026-09-03", "gpt-6-astra"],
	["gpt-5.6-sol-20260101", "gpt-5.6-sol"],
	["claude-sonnet-4-5-20260101", "claude-sonnet-4-5"],
	["claude-mythos-preview-20260101", "claude-mythos-preview"],
	// Alias channels.
	["deepseek-chat-latest", "deepseek-chat"],
	["deepseek-reasoner-preview", "deepseek-reasoner"],
	["gemini-3-flash-preview-latest", "gemini-3-flash-preview"],
];

/**
 * The probe runs without provider entries' own windows so the card layer is the only
 * thing under test. An entry's own window would otherwise win outright and mask a
 * regression in the layer below it.
 */
function withoutUserOverrides<T>(fn: () => T): T {
	const restore = replaceModelOverridesForTests({});
	try {
		return fn();
	} finally {
		restore();
	}
}

describe("builtin model metadata lookup shapes", () => {
	test("each variant id resolves to its base model's card", () => {
		withoutUserOverrides(() => {
			const mismatches: string[] = [];
			for (const [variant, base] of VARIANTS) {
				const expected = resolveModelContextWindow(base, "");
				// A guard on the probe itself: a base the catalog no longer carries would
				// make the comparison below pass by both falling back.
				expect({ base, source: expected.source }).toEqual({ base, source: "builtin" });
				const actual = resolveModelContextWindow(variant, "");
				if (actual.source !== expected.source || actual.contextWindow !== expected.contextWindow)
					mismatches.push(
						`${variant}: ${actual.contextWindow} (${actual.source}), ${base}: ${expected.contextWindow}`,
					);
			}
			expect(mismatches).toEqual([]);
		});
	});

	test("each variant id has its base model's completion limit", () => {
		withoutUserOverrides(() => {
			const mismatches: string[] = [];
			for (const [variant, base] of VARIANTS) {
				const expected = getModelMaxCompletionTokens(base, "");
				const actual = getModelMaxCompletionTokens(variant, "");
				if (actual !== expected) mismatches.push(`${variant}: ${actual}, ${base}: ${expected}`);
			}
			expect(mismatches).toEqual([]);
		});
	});

	test("an id no card matches resolves to the default window", () => {
		withoutUserOverrides(() => {
			expect(resolveModelContextWindow("nf-test-no-such-model", "")).toEqual({
				contextWindow: DEFAULT_CONTEXT_WINDOW,
				source: "fallback",
			});
		});
	});
});
