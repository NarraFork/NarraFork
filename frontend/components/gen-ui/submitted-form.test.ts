import { describe, expect, test } from "bun:test";
import { readSubmittedForm, submittedText } from "./form-delivery";

describe("what a submit sends", () => {
	test("the confirmed text is built from the values that are sent, not from the frame", () => {
		const form = readSubmittedForm({
			message: " Chosen ",
			fields: { size: "L", count: 2, tags: ["a", ["b"]], approve: true },
		});
		expect(form).toEqual({
			message: "Chosen",
			fields: { size: "L", count: 2, tags: ["a", '["b"]'], approve: true },
		});
		expect(submittedText(form as NonNullable<typeof form>)).toBe(
			'Chosen\nsize: L\ncount: 2\ntags: a, ["b"]\napprove: true',
		);
	});

	test("values are cut to what the server takes instead of the submit failing", () => {
		const fields = Object.fromEntries(
			Array.from({ length: 30 }, (_, i) => [`field${i}`, "x".repeat(2000)]),
		);
		const form = readSubmittedForm({
			message: "",
			fields: { ...fields, "bad name": 1, nested: { deep: 1 } },
		});
		expect(JSON.stringify(form?.fields).length).toBeLessThanOrEqual(32 * 1024);
		expect(form?.fields).not.toHaveProperty("bad name");
		expect(form?.fields.nested).toBe('{"deep":1}');
	});

	test("ordinary chat can detect over-budget labels and values without losing the last field", () => {
		const first = "a".repeat(1000);
		const last = "b".repeat(1000);
		const text = submittedText({ message: "Choice", fields: { first, last } });
		expect(text).toBe(`Choice\nfirst: ${first}\nlast: ${last}`);
		expect(text?.length).toBeGreaterThan(2000);
		expect(submittedText({ message: " Vote ", fields: {} })).toBe("Vote");
		expect(
			submittedText({ message: "Vote", fields: { notes: Array(20).fill(first.repeat(2)) } }),
		).toBeNull();
	});

	test("a submit without a form object is not a form", () => {
		expect(readSubmittedForm({ message: "x", fields: [] })).toBeNull();
		expect(readSubmittedForm({ fields: {} })).toBeNull();
		expect(readSubmittedForm({ message: "x", fields: new Map() })).toBeNull();
		expect(readSubmittedForm({ message: "x", fields: null })).toBeNull();
	});

	test("rejects non-JSON fields and oversized lists without losing the frame", () => {
		const fields: Record<string, unknown> = {};
		fields.cycle = fields;
		expect(readSubmittedForm({ message: "x", fields })).toBeNull();
		expect(readSubmittedForm({ message: "x", fields: { bigint: 1n } })).toBeNull();
		const list = Array(200).fill("x".repeat(100));
		expect(
			readSubmittedForm({ message: "x", fields: { a: list, b: list, c: list, d: list } }),
		).toBeNull();
	});
});
