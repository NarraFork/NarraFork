import { describe, expect, test } from "bun:test";
import {
	askInPassingPromptCacheKey,
	codexLineageFromTraits,
	hasDraftTrait,
	isDraftTrait,
	NARRATOR_CODEX_LINEAGE_TRAIT_PREFIX,
	NARRATOR_DRAFT_TRAIT_PREFIX,
	narratorPromptCacheKey,
	narratorStickySessionSeed,
	parseDraftTrait,
	redactDraftTraits,
	redactInternalTraits,
	upsertDraftTrait,
	withCodexLineageTrait,
} from "../narrator-utils";

describe("narrator draft traits", () => {
	test("redacts encoded draft traits from public trait arrays", () => {
		const traits = upsertDraftTrait(["standalone", "plan"], {
			text: "secret draft body",
			updatedAt: "2026-01-01T00:00:00.000Z",
			updatedBy: "user_1",
			sourceId: "source_1",
		});

		expect(traits.some((trait) => trait.startsWith(NARRATOR_DRAFT_TRAIT_PREFIX))).toBe(true);
		expect(traits.some(isDraftTrait)).toBe(true);
		expect(hasDraftTrait(traits)).toBe(true);
		expect(parseDraftTrait(traits)?.text).toBe("secret draft body");
		expect(redactDraftTraits(traits)).toEqual(["standalone", "plan"]);
	});
});

describe("Codex lineage traits", () => {
	test("round-trips versioned lineage and redacts it from public traits", () => {
		const lineage = {
			kind: "subagent" as const,
			parentThreadId: "parent-thread",
			parentTurnId: "parent-turn",
			rootTurnId: "root-turn",
			agentName: "/root/child",
		};
		const traits = withCodexLineageTrait(["standalone"], lineage);
		const encoded = traits.find((trait) => trait.startsWith(NARRATOR_CODEX_LINEAGE_TRAIT_PREFIX));

		expect(encoded).toBeDefined();
		expect(
			JSON.parse(
				Buffer.from(
					(encoded as string).slice(NARRATOR_CODEX_LINEAGE_TRAIT_PREFIX.length),
					"base64url",
				).toString("utf-8"),
			).version,
		).toBe(1);
		expect(codexLineageFromTraits(traits)).toEqual(lineage);
		expect(redactInternalTraits(traits)).toEqual(["standalone"]);
		expect(withCodexLineageTrait(traits, null)).toEqual(["standalone"]);
	});

	test("ignores unsupported versions and refuses oversized lineage", () => {
		const unsupported = `${NARRATOR_CODEX_LINEAGE_TRAIT_PREFIX}${Buffer.from(
			JSON.stringify({ version: 2, kind: "side" }),
			"utf-8",
		).toString("base64url")}`;
		expect(codexLineageFromTraits([unsupported])).toBeUndefined();
		expect(
			withCodexLineageTrait(["standalone"], {
				kind: "subagent",
				agentName: `/${"x".repeat(513)}`,
			}),
		).toEqual(["standalone"]);
	});
});

describe("generic prompt cache keys", () => {
	test("ordinary subagents ignore a legacy root key while asides retain it", () => {
		const traits = ["prompt-cache-key:root-cache"];
		expect(narratorPromptCacheKey({ type: "subagent", traits })).toBeUndefined();
		expect(narratorPromptCacheKey({ type: "subagent", traits, isAskInPassing: true })).toBe(
			"root-cache",
		);
		expect(
			askInPassingPromptCacheKey({
				type: "subagent",
				traits,
				apiConversationId: "child-cache",
			}),
		).toBe("child-cache");
	});
});

describe("narrator sticky session seeds", () => {
	test("a subagent seeds from its direct parent while a nested aside keeps its host", () => {
		expect(narratorStickySessionSeed({ type: "subagent", parentNarratorId: "direct-parent" })).toBe(
			"direct-parent",
		);
		expect(
			narratorStickySessionSeed({
				type: "primary",
				parentNarratorId: "first-aside",
				isAskInPassing: true,
				askInPassingGroupId: "host",
			}),
		).toBe("host");
		expect(narratorStickySessionSeed({ type: "primary" })).toBeUndefined();
	});
});
