/**
 * The calls a script made, from the frames an open page gets to the rows it shows: each is an
 * ordinary call after its script, and a stretch of calls of one tool is one line.
 */
import { beforeAll, expect, test } from "bun:test";
import type { ScriptCallEvent, TreeMessage } from "@frontend/lib/api/types";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { installCanvasStub } from "./measure/test-canvas-stub";

beforeAll(() => {
	installCanvasStub();
});

const SCRIPT = {
	type: "tool_use",
	id: "script",
	tcId: "script-row",
	name: "Script",
	input: { code: "await tools.Read({})" },
	status: "running",
};

const message = (toolCalls: unknown[] = []) =>
	rowWithElements({ id: "m", seq: 1, role: "assistant", toolCalls }, [
		{ type: "text", text: "go" },
		SCRIPT,
	]) as unknown as TreeMessage;

const frame = (id: string, call: Record<string, unknown>): ScriptCallEvent => ({
	scriptToolCallId: "script-row",
	scriptToolUseId: "script",
	call: { id: `row-${id}`, toolUseId: `nested_call_${id}`, ...call },
});

async function apply(messages: readonly TreeMessage[], ...events: ScriptCallEvent[]) {
	const { patchScriptCall } = await import("./vlist-live-patch");
	return events.reduce((current, event) => patchScriptCall(current, event).messages, messages);
}

const reads = (count: number, status = "success") =>
	Array.from({ length: count }, (_, index) =>
		frame(`${index}`, {
			toolName: "Read",
			inputJson: { file_path: `/f${index}.ts` },
			status,
			durationMs: 5,
		}),
	);

type Lod = 1 | 2 | 3 | 4 | 5;

async function specs(messages: readonly TreeMessage[], lod: Lod, expanded: string[] = []) {
	const { buildPretextDocumentLayout } = await import("./pretext-document-layout");
	const { getCategory } = await import("../tool-call/tool-display");
	const layout = buildPretextDocumentLayout(
		messages as never,
		{
			layoutRevision: "l",
			documentRevision: "v1",
			lod,
			widthBucket: "800",
			contentWidth: 800,
			viewportHeight: 900,
			gap: 4,
			segmentGap: 12,
			resolveToolCategory: getCategory,
			resolveToolSummary: (tc: unknown) =>
				String((tc as { inputJson?: { file_path?: string } }).inputJson?.file_path ?? ""),
			isExpanded: (key: string) => (expanded.includes(key) ? true : undefined),
		} as never,
	);
	return layout.items.flatMap(
		(item) => (item ? [item] : []) as { spec: { kind: string; key: string; data: any } }[],
	);
}

const cards = (items: Awaited<ReturnType<typeof specs>>) =>
	items
		.filter(({ spec }) => spec.kind === "tool-call")
		.map(({ spec }) => [spec.data.toolName, spec.data.summary, spec.data.status, spec.data.indent]);

test("a call appears when it is made, then takes only what changed", async () => {
	const made = await apply(
		[message()],
		frame("a", { toolName: "Bash", inputJson: { command: "ls" }, status: "initializing" }),
	);
	expect(made[0].toolCalls).toEqual([
		expect.objectContaining({ id: "row-a", toolName: "Bash", scriptToolCallId: "script-row" }),
	]);
	const live = await apply(
		made,
		frame("a", { status: "running" }),
		frame("a", { _streamingOutput: "one" }),
	);
	expect(live[0].toolCalls[0]).toMatchObject({
		toolName: "Bash",
		inputJson: { command: "ls" },
		status: "running",
		_streamingOutput: "one",
	});
	const done = await apply(live, frame("a", { status: "success", _streamingOutput: null }));
	// A late frame does not start a finished call again.
	const late = await apply(done, frame("a", { status: "running" }));
	expect(late[0].toolCalls[0]).toMatchObject({ status: "success", _streamingOutput: null });
	// Without its first frame, or without its script, there is nothing to show yet.
	expect((await apply([message()], frame("b", { status: "running" })))[0].toolCalls).toEqual([]);
	expect(await apply([], frame("b", { toolName: "Read" }))).toEqual([]);
});

test("the script is one line, its calls follow it, and four of one tool are one line", async () => {
	const few = await apply([message()], ...reads(3));
	expect(cards(await specs(few, 4))).toEqual([
		["Script", expect.anything(), "running", undefined],
		["Read", "/f0.ts", "success", 1],
		["Read", "/f1.ts", "success", 1],
		["Read", "/f2.ts", "success", 1],
	]);
	const many = await apply([message()], ...reads(6));
	const grouped = await specs(many, 4);
	expect(cards(grouped)).toEqual([
		["Script", expect.anything(), "running", undefined],
		["Read", "6 files", "success", 1],
	]);
	const key = grouped.at(-1)?.spec.key ?? "";
	expect(
		cards(await specs(many, 4, [key])).map(([, summary, , indent]) => [summary, indent]),
	).toEqual([
		[expect.anything(), undefined],
		["6 files", 1],
		...Array.from({ length: 6 }, (_, index) => [`/f${index}.ts`, 2]),
	]);
	expect(cards(await specs(many, 5))).toHaveLength(7);
});

test("a group counts new calls while it stays on screen, and shows a failure", async () => {
	const { measureSpecs } = { measureSpecs: specs };
	const five = await apply([message()], ...reads(5, "running"));
	const { extractDataRevision } = await import("./measure-cache");
	const revision = async (messages: readonly TreeMessage[]) =>
		extractDataRevision((await measureSpecs(messages, 4)).at(-1)?.spec.data);
	const six = await apply(
		five,
		frame("x", { toolName: "Read", inputJson: { file_path: "/x" }, status: "running" }),
	);
	expect(await revision(six)).not.toBe(await revision(five));
	const failed = await apply([message()], ...reads(5), frame("2", { status: "fail" }));
	expect(cards(await specs(failed, 4)).at(-1)?.[2]).toBe("fail");
});

test("folded levels show the same rows, and a run with reasoning around it", async () => {
	const calls = (await apply([message()], ...reads(6)))[0].toolCalls;
	const thought = rowWithElements({ id: "m", seq: 1, role: "assistant", toolCalls: calls }, [
		{ type: "reasoning", id: "r", text: "**plan**\n\nfirst read" },
		SCRIPT,
		{ type: "reasoning", id: "r2", text: "**next**\n\nthen write" },
	]) as unknown as TreeMessage;
	const trace = (await specs([thought], 2)).find(({ spec }) => Array.isArray(spec.data.items));
	const rows = trace?.spec.data.items as { title: string; indent?: number }[];
	expect(
		rows.map((row) => [row.title.split("·")[0].replaceAll("*", "").trim(), row.indent ?? 0]),
	).toEqual([
		["plan", 0],
		["Script", 0],
		["Read", 1],
		["next", 0],
	]);
});

test("a message frame keeps the calls it does not carry", async () => {
	const { upsertLoadedMessage } = await import("./vlist-message-append");
	const loaded = await apply([message()], ...reads(2));
	const { messages } = upsertLoadedMessage(
		loaded as never,
		message([{ id: "script-row", toolUseId: "script", toolName: "Script" }]) as never,
	);
	expect((messages[0] as unknown as TreeMessage).toolCalls.map((call) => call.id)).toEqual([
		"script-row",
		"row-0",
		"row-1",
	]);
});

test("a call is selected and acted on as its script's block, and has a menu of its own", async () => {
	const { buildSelectionIndex } = await import("./vlist-selection");
	const { buildToolMetaIndex } = await import("./vlist-tool-meta");
	const messages = (await apply([message()], ...reads(1))) as never;
	const index = buildSelectionIndex(messages);
	expect(index.entries.map((entry) => entry.blockId)).toEqual(["msg-m-0", "tc-script"]);
	expect(index.byBlockId.get("tc-nested_call_0")).toBe(index.byBlockId.get("tc-script"));
	expect(buildToolMetaIndex(messages).get("nested_call_0")).toMatchObject({
		toolName: "Read",
		messageId: "m",
		toolCallId: "row-0",
		filePath: "/f0.ts",
	});
});
