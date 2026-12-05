import { describe, expect, test } from "bun:test";
import {
	isInternalTrait,
	NARRATOR_DRAFT_TRAIT_PREFIX,
	redactDraftTraits,
	redactInternalTraits,
} from "../../lib/narrator-utils";

describe("the watermark never reaches a client", () => {
	const traits = [
		"standalone",
		"background",
		"recovery-offered:1700000000000",
		`${NARRATOR_DRAFT_TRAIT_PREFIX}whatever`,
	];

	test("is classified as an internal trait", () => {
		expect(isInternalTrait("recovery-offered:1")).toBe(true);
		expect(isInternalTrait("standalone")).toBe(false);
		expect(isInternalTrait("background")).toBe(false);
	});

	test("redactInternalTraits strips it while keeping the public tags", () => {
		expect(redactInternalTraits(traits)).toEqual(["standalone", "background"]);
	});

	// Every public-response path (publicNarratorResponse / publicTraitsResponse in
	// routes/narrators, the custom_traits_changed and plan_mode_changed broadcasts) goes
	// through one of these two, so the historical name must filter it too.
	test("the legacy redactDraftTraits name filters it as well (back-compatible)", () => {
		expect(redactDraftTraits(traits)).toEqual(["standalone", "background"]);
		expect(redactDraftTraits(traits)).toEqual(redactInternalTraits(traits));
	});
});
