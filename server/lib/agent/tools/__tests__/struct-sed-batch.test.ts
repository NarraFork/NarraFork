/**
 * StructSed batch (`operations`) tool-level tests.
 *
 * These cover the batch GATES and the dry-run report, not the text arithmetic — that lives
 * in edit-ops-batch.test.ts. As in struct-sed.test.ts, every case runs without a tool-call
 * binding, so the write path is refused and nothing here writes a file.
 *
 * The behaviour that matters most: a batch address means what it meant when the batch was
 * written. If the tool resolved addresses against intermediate states, the second operation
 * in a batch would land somewhere the caller could not have predicted.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../../types";
import { structSedTool } from "../struct-sed";
import { previewStructSedChange } from "../struct-sed/tool";

const PLAIN_SOURCE = "alpha\nbravo\ncharlie\ndelta\necho\n";

let workDir: string;
let plainFile: string;

beforeAll(() => {
	workDir = mkdtempSync(join(tmpdir(), "struct-sed-batch-"));
	plainFile = join(workDir, "notes.txt");
	writeFileSync(plainFile, PLAIN_SOURCE, "utf8");
});

function makeCtx(): ToolContext {
	return {
		narratorId: "test-narrator",
		cwd: workDir,
		signal: new AbortController().signal,
		locale: "en",
		requestPermission: async () => ({ behavior: "allow" }),
	} as unknown as ToolContext;
}

async function run(args: Record<string, unknown>) {
	return structSedTool.execute(args, makeCtx());
}

describe("batch gates", () => {
	test("an empty operations array is refused", () => {
		return run({ file_path: "notes.txt", operations: [] }).then((r) => {
			expect(r.isError).toBe(true);
			expect(r.output).toMatch(/empty/i);
		});
	});

	test("operations plus a top-level command is refused rather than half-honoured", async () => {
		// Ignoring one of the two silently would leave the model believing both applied.
		const r = await run({
			file_path: "notes.txt",
			command: "delete",
			operations: [{ command: "delete", address: "1" }],
		});
		expect(r.isError).toBe(true);
		expect(r.output).toMatch(/not both/i);
	});

	test("operations plus a top-level address is refused", async () => {
		const r = await run({
			file_path: "notes.txt",
			address: "1",
			operations: [{ command: "delete", address: "1" }],
		});
		expect(r.isError).toBe(true);
		expect(r.output).toMatch(/not both/i);
	});

	test("the limit is 200 operations, stated in the schema and in the refusal", async () => {
		const path = join(workDir, "many.txt");
		writeFileSync(path, Array.from({ length: 300 }, (_, i) => `line ${i + 1}\n`).join(""));
		const deletes = (count: number) =>
			Array.from({ length: count }, (_, i) => ({ command: "delete", address: String(i + 1) }));

		const full = await run({ file_path: "many.txt", operations: deletes(200) });
		expect(full.isError).toBeFalsy();
		expect(full.output).toContain("  200. delete → L200-200\n");

		const over = await run({ file_path: "many.txt", operations: deletes(201) });
		expect(over.isError).toBe(true);
		expect(over.output).toContain("limited to 200 operations; this call has 201");

		expect(JSON.stringify(structSedTool.rawJsonSchema)).toContain("Up to 200 operations");
	});

	test("a per-operation validation error names which operation failed", async () => {
		const r = await run({
			file_path: "notes.txt",
			operations: [
				{ command: "delete", address: "1" },
				{ command: "delete", symbol: "x", address: "2" },
			],
		});
		expect(r.isError).toBe(true);
		expect(r.output).toMatch(/operation 2/i);
	});

	test("an unknown command inside a batch is refused", async () => {
		const r = await run({
			file_path: "notes.txt",
			operations: [{ command: "frobnicate", address: "1" }],
		});
		expect(r.isError).toBe(true);
		expect(r.output).toMatch(/Unknown command/i);
	});

	test("a destination on a non-relocating batch entry is refused", async () => {
		const r = await run({
			file_path: "notes.txt",
			operations: [{ command: "delete", address: "1", to_address: "3" }],
		});
		expect(r.isError).toBe(true);
		expect(r.output).toMatch(/does not take a destination/i);
	});

	test("overlapping operations reject the whole batch", async () => {
		// Two operations on the same line have no defined combined result.
		const r = await run({
			file_path: "notes.txt",
			operations: [
				{ command: "delete", address: "2" },
				{ command: "replace", address: "2", content: "x" },
			],
		});
		expect(r.isError).toBe(true);
		expect(r.output).toMatch(/overlap/i);
	});
});

describe("batch dry run", () => {
	test("defaults to a dry run and writes nothing", async () => {
		const r = await run({
			file_path: "notes.txt",
			operations: [
				{ command: "replace", address: "1", content: "ALPHA" },
				{ command: "delete", address: "4" },
			],
		});
		expect(r.isError).toBeFalsy();
		expect(r.output).toMatch(/DRY RUN/);
		expect(readFileSync(plainFile, "utf8")).toBe(PLAIN_SOURCE);
	});

	test("lists every operation, not just the first", async () => {
		// A preview that showed one of three would defeat the point of previewing a batch.
		const r = await run({
			file_path: "notes.txt",
			operations: [
				{ command: "replace", address: "1", content: "ALPHA" },
				{ command: "delete", address: "3" },
				{ command: "append", address: "5", content: "foxtrot" },
			],
		});
		expect(r.output).toMatch(/1\. replace/);
		expect(r.output).toMatch(/2\. delete/);
		expect(r.output).toMatch(/3\. append/);
	});

	test("reports the operation count in metadata", async () => {
		const r = await run({
			file_path: "notes.txt",
			operations: [
				{ command: "delete", address: "1" },
				{ command: "delete", address: "3" },
			],
		});
		expect(r.metadata?.operations).toBe(2);
	});

	test("the preview reflects ALL operations having been applied", async () => {
		const r = await run({
			file_path: "notes.txt",
			operations: [
				{ command: "replace", address: "1", content: "ALPHA" },
				{ command: "replace", address: "2", content: "BRAVO" },
			],
		});
		expect(r.output).toContain("ALPHA");
		expect(r.output).toContain("BRAVO");
	});

	test("addresses are relative to the original file across a growing operation", async () => {
		// L1 becomes two lines; the L3 replace must still hit the original "charlie".
		const r = await run({
			file_path: "notes.txt",
			operations: [
				{ command: "replace", address: "1", content: "one\ntwo" },
				{ command: "replace", address: "3", content: "CHARLIE" },
			],
		});
		expect(r.isError).toBeFalsy();
		expect(r.output).toContain("CHARLIE");
		// "charlie" only survives if the second address was misresolved onto another line.
		expect(r.output).not.toMatch(/^\s*\d+\s+charlie$/m);
	});

	test("a batch producing no change says so instead of reporting success", async () => {
		const r = await run({
			file_path: "notes.txt",
			operations: [
				{ command: "replace", address: "1", content: "alpha" },
				{ command: "replace", address: "2", content: "bravo" },
			],
		});
		expect(r.output).toMatch(/No changes/i);
	});

	test("a batch of one behaves like a single call", async () => {
		const asBatch = await run({
			file_path: "notes.txt",
			operations: [{ command: "delete", address: "2" }],
		});
		const asSingle = await run({ file_path: "notes.txt", command: "delete", address: "2" });
		expect(asBatch.isError).toBeFalsy();
		expect(asSingle.isError).toBeFalsy();
		// Same resulting text; only the plan header differs between the two shapes.
		const after = (out: string) => out.split("After:")[1];
		expect(after(asBatch.output)).toBe(after(asSingle.output));
	});

	test("a regex address works inside a batch", async () => {
		const r = await run({
			file_path: "notes.txt",
			operations: [{ command: "replace", address: "/charlie/", content: "CHARLIE" }],
		});
		expect(r.isError).toBeFalsy();
		expect(r.output).toContain("CHARLIE");
	});

	test("the write path is still refused without a tool-call binding", async () => {
		const r = await run({
			file_path: "notes.txt",
			dry_run: false,
			operations: [{ command: "delete", address: "1" }],
		});
		expect(r.isError).toBe(true);
		expect(readFileSync(plainFile, "utf8")).toBe(PLAIN_SOURCE);
	});
});

describe("copy and move mixed with other operations", () => {
	/** Lines 1-8; each line is its own number, so the result shows where everything went. */
	async function result(operations: Array<Record<string, unknown>>): Promise<string> {
		writeFileSync(join(workDir, "lines.txt"), "1\n2\n3\n4\n5\n6\n7\n8\n");
		const outcome = await previewStructSedChange({ file_path: "lines.txt", operations }, makeCtx());
		if ("error" in outcome) throw new Error(outcome.error);
		return outcome.preview.after.trimEnd().replaceAll("\n", " ");
	}
	const move = (from: string, to?: string, placement?: string) => ({
		command: "move",
		address: from,
		...(to ? { to_address: to } : {}),
		...(placement ? { placement } : {}),
	});
	const copy = (from: string, to: string, placement?: string) => ({
		...move(from, to, placement),
		command: "copy",
	});
	const cut = (address: string) => ({ command: "delete", address });
	const put = (command: string, address: string, content: string) => ({
		command,
		address,
		content,
	});
	const swap = (address: string, pattern: string, replacement: string) => ({
		command: "substitute",
		address,
		pattern,
		replacement,
	});

	test.each([
		// Something between source and destination changes the line count.
		["move down, delete between", [move("1", "5"), cut("3")], "2 4 5 1 6 7 8"],
		["move up, delete between", [move("7", "2"), cut("4")], "1 2 7 3 5 6 8"],
		[
			"move down, replace grows",
			[move("1", "5"), put("replace", "3", "a\nb")],
			"2 a b 4 5 1 6 7 8",
		],
		["move up, replace between", [move("7", "2"), put("replace", "4", "X")], "1 2 7 3 X 5 6 8"],
		["move up, insert between", [move("7", "2"), put("insert", "4", "X")], "1 2 7 3 X 4 5 6 8"],
		["move up, append between", [move("7", "2"), put("append", "4", "X")], "1 2 7 3 4 X 5 6 8"],
		["move up, substitute between", [move("7", "2"), swap("3,4", "4", "X")], "1 2 7 3 X 5 6 8"],
		["copy down, delete between", [copy("1", "5"), cut("3")], "1 2 4 5 1 6 7 8"],
		["copy up, replace between", [copy("7", "2"), put("replace", "4", "X")], "1 2 7 3 X 5 6 7 8"],
		["copy up, insert between", [copy("7", "2"), put("insert", "4", "X")], "1 2 7 3 X 4 5 6 7 8"],
		// Several relocations at once.
		["two moves crossing", [move("2", "7"), move("6", "3")], "1 3 6 4 5 7 2 8"],
		["swap two lines", [move("2", "6"), move("6", "2")], "1 6 3 4 5 2 7 8"],
		["move and copy crossing", [move("7", "1"), copy("2", "5")], "1 7 2 3 4 5 2 6 8"],
		// Several blocks at one place: in the order they were listed.
		["same destination", [move("1", "5"), move("7", "5")], "2 3 4 5 1 7 6 8"],
		["same destination, listed the other way", [move("7", "5"), move("1", "5")], "2 3 4 5 7 1 6 8"],
		["both to the end", [move("1"), move("3")], "2 4 5 6 7 8 1 3"],
		[
			"after a line, then before the next",
			[copy("1", "6", "before"), copy("8", "5")],
			"1 2 3 4 5 8 1 6 7 8",
		],
		[
			"end of file after an append to the last line",
			[move("1"), put("append", "8", "X")],
			"2 3 4 5 6 7 8 X 1",
		],
		// The destination line itself changes: the block keeps that line's place.
		["destination deleted", [move("1", "5"), cut("5")], "2 3 4 1 6 7 8"],
		["destination deleted, before", [move("1", "5", "before"), cut("5")], "2 3 4 1 6 7 8"],
		["destination inside a deleted range", [move("1", "5"), cut("4,6")], "2 3 1 7 8"],
		["destination replaced", [move("1", "5"), put("replace", "5", "a\nb")], "2 3 4 a b 1 6 7 8"],
		[
			"destination replaced, before",
			[move("1", "5", "before"), put("replace", "5", "a\nb")],
			"2 3 4 1 a b 6 7 8",
		],
		["destination substituted", [move("1", "5"), swap("4,6", "\\d", "x")], "2 3 x x 1 x 7 8"],
		[
			"destination has content appended",
			[move("1", "5"), put("append", "5", "X")],
			"2 3 4 5 1 X 6 7 8",
		],
		[
			"destination has content inserted",
			[move("1", "5", "before"), put("insert", "5", "X")],
			"2 3 4 1 X 5 6 7 8",
		],
		["destination moves away", [move("1", "5"), move("5", "8")], "2 3 4 1 6 7 8 5"],
		[
			"destination inside a copied range",
			[move("1", "5"), copy("4,6", "8")],
			"2 3 4 5 1 6 7 8 4 5 6",
		],
	])("%s", async (_name, operations, expected) => {
		expect(await result(operations)).toBe(expected);
	});

	test.each([
		["replaced", put("replace", "4,6", "X")],
		["moved", move("4,6", "8")],
	])("a destination in the middle of a %s range is refused", async (_name, operation) => {
		// Neither side of the gap survives as it was, so there is no place to put the block.
		await expect(result([move("1", "5"), operation])).rejects.toThrow(/Operation 1 .*operation 2/);
	});
});
