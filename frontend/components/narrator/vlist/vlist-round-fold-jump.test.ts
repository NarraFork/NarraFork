import { describe, expect, test } from "bun:test";
import {
	createVListInteractionState,
	isTraceRowExpanded,
	isVListTextExpanded,
} from "./vlist-interaction-state";
import { findFoldedTextJumpRow, openFoldedTextJumpRow } from "./vlist-round-fold-jump";

function trace(rows: { key: string; bodyText?: string; messageId?: string }[]) {
	return {
		spec: {
			key: "fold",
			kind: "activity-trace",
			data: {
				items: rows.map((row) => ({
					key: row.key,
					bodyText: row.bodyText ?? null,
					...(row.messageId ? { textSource: { messageId: row.messageId } } : {}),
				})),
			},
		},
	};
}

describe("search jump into a finished round's folded text", () => {
	const items = [
		{ spec: { key: "msg-a2", kind: "markdown", data: "Final reply." } },
		trace([
			{ key: "r-1", bodyText: "thinking about the config" },
			{ key: "text-a1-b0", bodyText: "First I will read the config.", messageId: "a1" },
			{ key: "text-a1-b1", bodyText: "Then I will patch src/config.ts.", messageId: "a1" },
		]),
	];

	test("finds the folded row whose text shows the match", () => {
		expect(findFoldedTextJumpRow(items, ["a1"], "patch src/config.ts")).toEqual({
			traceKey: "fold",
			rowKey: "text-a1-b1",
			rowIndex: 2,
			rowCount: 3,
		});
	});

	test("matches a search query in any case, its terms anywhere in the row", () => {
		expect(findFoldedTextJumpRow(items, ["a1"], "PATCH SRC/CONFIG.TS")?.rowKey).toBe("text-a1-b1");
		expect(findFoldedTextJumpRow(items, ["a1"], "config patch")?.rowKey).toBe("text-a1-b1");
		expect(findFoldedTextJumpRow(items, ["a1"], "config missing")).toBeNull();
		expect(findFoldedTextJumpRow(items, ["a1"], '"Patch" (config)')?.rowKey).toBe("text-a1-b1");
	});

	test("an exact run of text beats an earlier row with only the same words", () => {
		const rows = [
			trace([
				{ key: "text-a1-b0", bodyText: "Deploy after the patch.", messageId: "a1" },
				{ key: "text-a1-b1", bodyText: "Patch before deploy.", messageId: "a1" },
				{ key: "text-a1-b2", bodyText: "Plan the upgrade for Type Script.", messageId: "a1" },
				{ key: "text-a1-b3", bodyText: "TypeScript upgrade is ready.", messageId: "a1" },
			]),
		];
		expect(findFoldedTextJumpRow(rows, ["a1"], "Patch before deploy.")?.rowKey).toBe("text-a1-b1");
		// A term never spans two words of the row.
		expect(findFoldedTextJumpRow(rows, ["a1"], "upgrade typescript")?.rowKey).toBe("text-a1-b3");
	});

	test("every search term beats a later row that only joins words or repeats the start", () => {
		const rows = [
			trace([
				{ key: "text-a1-b0", bodyText: "TypeScript upgrade is ready.", messageId: "a1" },
				{ key: "text-a1-b1", bodyText: "Schedule an upgrade type script.", messageId: "a1" },
			]),
		];
		expect(findFoldedTextJumpRow(rows, ["a1"], "upgrade typescript")?.rowKey).toBe("text-a1-b0");
		const long = [
			trace([
				{
					key: "text-a1-b0",
					bodyText: "Migration done, tests pass, release notes later.",
					messageId: "a1",
				},
				{ key: "text-a1-b1", bodyText: "Migration done tests pass release notes", messageId: "a1" },
			]),
		];
		expect(
			findFoldedTextJumpRow(long, ["a1"], "migration done tests pass release notes later")?.rowKey,
		).toBe("text-a1-b0");
		// A quote whose selection crossed a line break still finds its row.
		expect(findFoldedTextJumpRow(rows, ["a1"], "TypeScript\nupgrade")?.rowKey).toBe("text-a1-b0");
	});

	test("a quote matches the rendered text, not the Markdown markers in the source", () => {
		const rows = [
			trace([
				{
					key: "text-a1-b0",
					bodyText: "Successfully finished the migration for the production database.",
					messageId: "a1",
				},
				{
					key: "text-a1-b1",
					bodyText: "The production database migration finished **successfully**.",
					messageId: "a1",
				},
				{
					key: "text-a1-b2",
					bodyText:
						"## Next\n- Run `bun test` on [the suite](<https://a.test/x>) for snake_case_names",
					messageId: "a1",
				},
			]),
		];
		expect(
			findFoldedTextJumpRow(rows, ["a1"], "The production database migration finished successfully")
				?.rowKey,
		).toBe("text-a1-b1");
		expect(
			findFoldedTextJumpRow(rows, ["a1"], "Next Run bun test on the suite for snake_case_names")
				?.rowKey,
		).toBe("text-a1-b2");
		// A search term may still hit a link's address in the source.
		expect(findFoldedTextJumpRow(rows, ["a1"], "a.test suite")?.rowKey).toBe("text-a1-b2");
	});

	test("code keeps its literal text, and a link's address is a source-only fallback", () => {
		const defs = [
			{ key: "text-a1-b0", bodyText: "We init the module first.", messageId: "a1" },
			{
				key: "text-a1-b1",
				bodyText: "Python calls `__init__` during construction.",
				messageId: "a1",
			},
			{
				key: "text-a1-b2",
				bodyText: "See the [Migration guide](https://docs.example.com/migrate).",
				messageId: "a1",
			},
			{
				key: "text-a1-b3",
				bodyText: "```py\ndef __repr__(self):\n```\nThen docs.example.com hosts it.",
				messageId: "a1",
			},
		];
		const rows = [trace(defs)];
		expect(findFoldedTextJumpRow(rows, ["a1"], "__init__")?.rowKey).toBe("text-a1-b1");
		expect(findFoldedTextJumpRow(rows, ["a1"], "def __repr__(self):")?.rowKey).toBe("text-a1-b3");
		// A row that shows the address beats an earlier one that only links to it.
		expect(findFoldedTextJumpRow(rows, ["a1"], "docs.example.com")?.rowKey).toBe("text-a1-b3");
		// With no row showing it, the link's address still opens its row.
		const linkOnly = [trace(defs.slice(0, 3))];
		expect(findFoldedTextJumpRow(linkOnly, ["a1"], "docs.example.com")?.rowKey).toBe("text-a1-b2");
		// Every term in a row's source beats a row that only shares the needle's start.
		const urls = [
			trace([
				{
					key: "text-a1-b0",
					bodyText: "Read docs.example.com/reference/migration-v1 first.",
					messageId: "a1",
				},
				{
					key: "text-a1-b1",
					bodyText: "The [migration guide](https://docs.example.com/reference/migration-v2).",
					messageId: "a1",
				},
			]),
		];
		expect(
			findFoldedTextJumpRow(urls, ["a1"], "docs.example.com/reference/migration-v2 guide")?.rowKey,
		).toBe("text-a1-b1");
	});

	test("leaves the ordinary jump alone without a needle, another message, or no match", () => {
		expect(findFoldedTextJumpRow(items, ["a1"], undefined)).toBeNull();
		expect(findFoldedTextJumpRow(items, ["a2"], "Final reply")).toBeNull();
		// Reasoning rows carry no text source, so a match there is not a folded text hit.
		expect(findFoldedTextJumpRow(items, ["a1"], "thinking about")).toBeNull();
	});

	test("opens the trace, the row and its full body, and the earlier range when needed", () => {
		const target = { traceKey: "fold", rowKey: "text-a1-b0", rowIndex: 0, rowCount: 12 };
		const next = openFoldedTextJumpRow(createVListInteractionState(1), target, items[1]?.spec);
		expect(next.expanded.get("fold")).toBe(true);
		expect(next.showEarlier.has("fold")).toBe(true);
		expect(isTraceRowExpanded(next, "fold", "text-a1-b0")).toBe(true);
		expect(isVListTextExpanded(next, "fold", "text-a1-b0")).toBe(true);
		// Opening again changes nothing (never toggles a fold shut).
		const again = openFoldedTextJumpRow(next, target, items[1]?.spec);
		expect(isTraceRowExpanded(again, "fold", "text-a1-b0")).toBe(true);
		expect(again.showEarlier.has("fold")).toBe(true);
	});
});
