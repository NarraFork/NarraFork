import { describe, expect, test } from "bun:test";
import { replaceModelOverridesForTests } from "../../../server/lib/model-catalog";
import {
	getModelMaxCompletionTokens,
	resolveModelContextWindow,
} from "../../../server/lib/settings";

/**
 * Independent parity baseline for builtin model metadata and migration lookup shapes.
 *
 * The context window used to come from a hardcoded table plus an unconditional
 * `startsWith` fuzzy match. That fuzzy match silently covered a large set of
 * ids the table never listed (`claude-opus-4-6-thinking`, dated snapshots, …).
 * Model cards match strictly by design — exact key, alias, date-suffix-stripped,
 * then only explicitly declared prefixes — so a naive port drops every one of
 * those ids to the default fallback.
 *
 * Nothing reports that. The model still answers; auto-compact just fires at the
 * wrong time (far too early for a 1M model, never for a sub-default one). So the
 * lookup shapes from the old table remain below as an independent oracle.
 * Its explicit budgets track the bundled public preset, not the retired hardcoded
 * table: unified metadata intentionally widened GPT windows, supplied Claude
 * output caps, and retained metadata for models removed from callable menus.
 *
 * Budget baseline: shared/model-catalog/dist/catalog.json,
 * v2:bundled-41efe251906797127565617cead4717580238d8b742d46a6a86b06d48166a4fe
 * (main catalog updates a86251cb3 / e1e0444af). Missing budget metadata uses
 * the application fallback; a retained identity alone must not invent a limit.
 * Keep numbers independent: importing preset values into expected results would
 * assert the implementation against itself and prove nothing.
 */

interface LegacyModelContextConfig {
	contextLength: number;
	maxCompletionTokens?: number;
}

const EXPECTED_BUILTIN_CONTEXT_WINDOWS: Record<string, number | LegacyModelContextConfig> = {
	// Codex compatibility-floor models; catalog variants may add older models.
	"gpt-6-astra": { contextLength: 1_050_000, maxCompletionTokens: 128_000 },
	"gpt-5.6-sol": { contextLength: 1_050_000, maxCompletionTokens: 128_000 },
	"gpt-5.6-terra": { contextLength: 1_050_000, maxCompletionTokens: 128_000 },
	"gpt-5.6-luna": { contextLength: 1_050_000, maxCompletionTokens: 128_000 },
	"gpt-5.5": { contextLength: 1_050_000, maxCompletionTokens: 128_000 },
	// Common third-party models
	"deepseek-chat": { contextLength: 131_072, maxCompletionTokens: 8_192 },
	"deepseek-reasoner": { contextLength: 131_072, maxCompletionTokens: 65_536 },
	// Claude 4.5 — the oldest generation still carried. These three windows are
	// asserted by the cards themselves now; before the pre-4.5 models were
	// dropped they were inherited from the `claude-sonnet-4` / `claude-opus-4`
	// base rows (and Haiku 4.5 had no base row at all, so it fell back to 128k).
	"claude-opus-4-5": { contextLength: 200_000, maxCompletionTokens: 64_000 },
	"claude-opus-4.5": { contextLength: 200_000, maxCompletionTokens: 64_000 },
	"claude-sonnet-4-5": { contextLength: 200_000, maxCompletionTokens: 64_000 },
	"claude-sonnet-4.5": { contextLength: 200_000, maxCompletionTokens: 64_000 },
	"claude-haiku-4-5": { contextLength: 200_000, maxCompletionTokens: 64_000 },
	"claude-haiku-4.5": { contextLength: 200_000, maxCompletionTokens: 64_000 },
	// Claude 4.6+ / 5 series and Fable/Mythos — 1M context.
	"claude-sonnet-4-6": { contextLength: 1_000_000, maxCompletionTokens: 64_000 },
	"claude-opus-4-6": { contextLength: 1_000_000, maxCompletionTokens: 128_000 },
	"claude-sonnet-4.6": { contextLength: 1_000_000, maxCompletionTokens: 64_000 },
	"claude-opus-4.6": { contextLength: 1_000_000, maxCompletionTokens: 128_000 },
	"claude-sonnet-4-7": 1_000_000,
	"claude-opus-4-7": { contextLength: 1_000_000, maxCompletionTokens: 128_000 },
	"claude-sonnet-4.7": 1_000_000,
	"claude-opus-4.7": { contextLength: 1_000_000, maxCompletionTokens: 128_000 },
	"claude-sonnet-4-8": 1_000_000,
	"claude-opus-4-8": { contextLength: 1_000_000, maxCompletionTokens: 128_000 },
	"claude-sonnet-4.8": 1_000_000,
	"claude-opus-4.8": { contextLength: 1_000_000, maxCompletionTokens: 128_000 },
	"claude-sonnet-5": { contextLength: 1_000_000, maxCompletionTokens: 128_000 },
	"claude-opus-5": { contextLength: 1_000_000, maxCompletionTokens: 128_000 },
	"claude-fable-5": { contextLength: 1_000_000, maxCompletionTokens: 128_000 },
	"claude-mythos-5": { contextLength: 1_000_000, maxCompletionTokens: 128_000 },
	"claude-mythos-preview": { contextLength: 1_000_000, maxCompletionTokens: 128_000 },
	// Gemini Pro retains its identity but has no budget metadata: use the fallback.
	"gemini-3-pro-preview": 272_000,
	"gemini-3-flash-preview": { contextLength: 1_048_576, maxCompletionTokens: 65_536 },
};

/** Verbatim copy of the pre-migration `getBuiltinModelContextWindow`. */
function legacyBuiltinContextWindow(model: string): number | null {
	const bareModel = model;
	const candidateModels = [bareModel];
	const channelIdx = bareModel.indexOf(":");
	if (channelIdx > 0 && channelIdx < bareModel.length - 1) {
		candidateModels.push(bareModel.slice(channelIdx + 1));
	}

	for (const candidate of candidateModels) {
		const builtinConfig = EXPECTED_BUILTIN_CONTEXT_WINDOWS[candidate];
		if (builtinConfig !== undefined) {
			return typeof builtinConfig === "number" ? builtinConfig : builtinConfig.contextLength;
		}
	}

	const sortedEntries = Object.entries(EXPECTED_BUILTIN_CONTEXT_WINDOWS).sort(
		(a, b) => b[0].length - a[0].length,
	);
	for (const candidate of candidateModels) {
		const normalizedBare = candidate.toLowerCase();
		for (const [pattern, config] of sortedEntries) {
			if (normalizedBare.startsWith(pattern)) {
				return typeof config === "number" ? config : config.contextLength;
			}
		}
	}

	return null;
}

/**
 * Verbatim copy of the pre-migration `getModelMaxCompletionTokens`.
 *
 * Its fuzzy loop walks `Object.entries` in INSERTION order and only accepts
 * object-shaped rows — unlike the window lookup above, which sorts by pattern
 * length descending. The asymmetry is load-bearing for ids like
 * `gpt-5.1-codex-max-2026-01-01`, so it is reproduced rather than tidied.
 */
function legacyMaxCompletionTokens(model: string): number | null {
	const bareModel = model;

	const builtinConfig = EXPECTED_BUILTIN_CONTEXT_WINDOWS[bareModel];
	if (builtinConfig !== undefined) {
		if (typeof builtinConfig === "object") {
			return builtinConfig.maxCompletionTokens ?? null;
		}
		return null;
	}

	const normalizedBare = bareModel.toLowerCase();
	for (const [pattern, config] of Object.entries(EXPECTED_BUILTIN_CONTEXT_WINDOWS)) {
		if (normalizedBare.startsWith(pattern) && typeof config === "object") {
			return config.maxCompletionTokens ?? null;
		}
	}

	return null;
}

/**
 * Ids the table never lists but the fuzzy match used to resolve. Each one is a
 * real shape: `-thinking` is how Antigravity names its Claude models, the dated
 * forms are vendor snapshot ids, `-latest` is an alias channel.
 */
const FUZZY_MATCHED_IDS = [
	"claude-opus-4-6-thinking",
	"claude-sonnet-4-6-thinking",
	"claude-opus-4-8-thinking",
	"claude-sonnet-4.6-thinking",
	"claude-opus-4-5-thinking",
	"claude-haiku-4-5-thinking",
	"gpt-6-astra-2026-09-03",
	"gpt-5.6-sol-20260101",
	"claude-sonnet-4-5-20260101",
	"deepseek-chat-latest",
	"deepseek-reasoner-preview",
	"gemini-3-pro-preview-latest",
	"claude-mythos-preview-20260101",
];

const ALL_PROBE_IDS = [...Object.keys(EXPECTED_BUILTIN_CONTEXT_WINDOWS), ...FUZZY_MATCHED_IDS];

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

describe("model metadata parity with the independent builtin budget baseline", () => {
	test("every table key resolves to the independent context budget", () => {
		withoutUserOverrides(() => {
			const mismatches: string[] = [];
			for (const model of Object.keys(EXPECTED_BUILTIN_CONTEXT_WINDOWS)) {
				const expected = legacyBuiltinContextWindow(model);
				const actual = resolveModelContextWindow(model, "").contextWindow;
				if (expected !== actual) {
					mismatches.push(`${model}: expected ${expected}, got ${actual}`);
				}
			}
			expect(mismatches).toEqual([]);
		});
	});

	test("ids that only the fuzzy match used to cover still resolve identically", () => {
		withoutUserOverrides(() => {
			const mismatches: string[] = [];
			for (const model of FUZZY_MATCHED_IDS) {
				const expected = legacyBuiltinContextWindow(model);
				// A guard on the oracle itself: if the legacy lookup returns null for
				// one of these, the id no longer probes what it was added to probe.
				expect(expected).not.toBeNull();
				const actual = resolveModelContextWindow(model, "").contextWindow;
				if (expected !== actual) {
					mismatches.push(`${model}: expected ${expected}, got ${actual}`);
				}
			}
			expect(mismatches).toEqual([]);
		});
	});

	test("maxCompletionTokens matches the independent budget baseline for every probe id", () => {
		withoutUserOverrides(() => {
			const mismatches: string[] = [];
			for (const model of ALL_PROBE_IDS) {
				const expected = legacyMaxCompletionTokens(model);
				const actual = getModelMaxCompletionTokens(model, "");
				if (expected !== actual) {
					mismatches.push(`${model}: expected ${expected}, got ${actual}`);
				}
			}
			expect(mismatches).toEqual([]);
		});
	});

	test("an identity without budget metadata uses the fallback without inventing an output cap", () => {
		withoutUserOverrides(() => {
			for (const model of [
				"gemini-3-pro-preview",
				"gemini-3-pro-preview-latest",
				"gemini-2.0-flash",
			]) {
				expect(resolveModelContextWindow(model, "")).toEqual({
					contextWindow: 272_000,
					source: "fallback",
				});
				expect(getModelMaxCompletionTokens(model, "")).toBeNull();
			}
		});
	});

	test("the 4.6+ 1M rows and the 4.5 200k rows do not bleed into each other", () => {
		withoutUserOverrides(() => {
			expect(resolveModelContextWindow("claude-opus-4-8", "").contextWindow).toBe(1_000_000);
			expect(resolveModelContextWindow("claude-sonnet-4-8", "").contextWindow).toBe(1_000_000);
			// 4.5 is the oldest generation kept, and it is genuinely 200k. It used to
			// inherit that from a `claude-opus-4` base row; now it states it itself.
			expect(resolveModelContextWindow("claude-opus-4-5", "").contextWindow).toBe(200_000);
			expect(resolveModelContextWindow("claude-sonnet-4-5", "").contextWindow).toBe(200_000);
			expect(resolveModelContextWindow("claude-haiku-4-5", "").contextWindow).toBe(200_000);
		});
	});

	test("historical models retain catalog metadata; absent models resolve to the fallback", () => {
		withoutUserOverrides(() => {
			// Historical/menu status does not delete metadata. Only identities with
			// explicit budget metadata belong here; empty records still use the fallback.
			const retainedWindows: Record<string, number> = {
				"gpt-4o": 128_000,
				"gpt-4": 8_192,
				"gpt-3.5-turbo": 16_385,
				"gpt-5-codex": 272_000,
				"gpt-5.1-codex": 272_000,
				"gpt-5.2-codex": 272_000,
				"gpt-5.3-codex": 272_000,
				"gpt-5.4": 1_050_000,
				"gpt-5.4-mini": 400_000,
				o1: 200_000,
				"o3-mini": 200_000,
				"claude-sonnet-4-20250514": 1_000_000,
				"gemini-2.5-pro": 1_048_576,
			};
			for (const retired of [
				"gpt-4o",
				"gpt-4",
				"gpt-3.5-turbo",
				"gpt-5-codex",
				"gpt-5.1-codex",
				"gpt-5.2-codex",
				"gpt-5.3-codex",
				"gpt-5.4",
				"gpt-5.4-mini",
				"o1",
				"o1-mini",
				"o3-mini",
				"claude-3-5-sonnet",
				"claude-3-opus",
				"claude-3-7-sonnet",
				"claude-sonnet-4-20250514",
				"gemini-2.5-pro",
				"gemini-2.0-flash",
				"gemini-1.5-pro",
			]) {
				const resolved = resolveModelContextWindow(retired, "");
				const retainedWindow = retainedWindows[retired];
				expect(resolved, retired).toEqual({
					source: retainedWindow === undefined ? "fallback" : "builtin",
					contextWindow: retainedWindow ?? 272_000,
				});
			}
		});
	});

	test("Astra retains its 1.05M window for dated snapshots", () => {
		withoutUserOverrides(() => {
			expect(resolveModelContextWindow("gpt-6-astra", "").contextWindow).toBe(1_050_000);
			expect(resolveModelContextWindow("gpt-6-astra-2026-09-03", "").contextWindow).toBe(1_050_000);
		});
	});
});
