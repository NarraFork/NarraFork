/**
 * exact-row-memo.test.ts — a new message must not render the rows it did not change.
 *
 * Every layout build adapts the whole document again, so each row's spec holds new objects
 * with the same values. The row memo once compared `spec.opts` by identity, which made every
 * appended message and every streamed token render all mounted rows. This drives real builds
 * through the row's own comparator, in both directions: an untouched row holds, a changed one
 * does not.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import type { TreeMessage } from "@frontend/lib/api/types";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import type { ExactRowProps } from "./ExactRow";
import { installCanvasStub } from "./measure/test-canvas-stub";
import { PretextLayoutCoordinator } from "./pretext-layout-coordinator";
import type { VListItem } from "./vlist-pipeline";
import { sameSpecInput } from "./vlist-spec-equal";

let holds: (previous: ExactRowProps, next: ExactRowProps) => boolean;
beforeAll(async () => {
	installCanvasStub();
	const { ExactRow } = await import("./ExactRow");
	holds = (ExactRow as unknown as { compare: typeof holds }).compare;
});

const buildOptions = {
	lod: 4 as const,
	widthBucket: "860",
	contentWidth: 860,
	viewportHeight: 720,
	gap: 4,
};
const view = () => ({ scrollTop: 0, viewportHeight: 720, pinnedToBottom: false });

function row(seq: number, elements: Record<string, unknown>[], role = "assistant"): TreeMessage {
	return rowWithElements(
		{
			id: `m-${seq}`,
			narratorId: "n1",
			parentToolUseId: null,
			role,
			contentText: "",
			toolCalls: [],
			createdAt: "2026-07-23T00:00:00.000Z",
			seq,
		},
		elements as never,
	) as unknown as TreeMessage;
}
const tool = (seq: number, status = "success", command = `echo ${seq}`) =>
	row(seq, [
		{
			type: "tool_use",
			id: `tool-${seq}`,
			name: "Bash",
			input: { command, description: `Run ${seq}` },
			status,
			durationMs: 1200,
			outputJson: { content: "ok" },
		},
	]);
const history = () => [
	row(0, [{ type: "text", text: "Please check" }], "user"),
	row(1, [
		{ type: "thinking", id: "r-1", thinking: "**Look**\n\nat the file" },
		{ type: "text", text: "Checking `a.ts`" },
	]),
	tool(2),
	tool(3),
	row(4, [{ type: "text", text: "Done" }]),
];

async function loaded() {
	const coordinator = new PretextLayoutCoordinator();
	await coordinator.load("n1", buildOptions, {
		fetchPage: async () => ({
			messages: history(),
			minSeq: 0,
			maxSeq: 4,
			hasNext: false,
			hasPrev: false,
			messageVersion: 3,
		}),
	});
	return coordinator;
}
function rows(coordinator: PretextLayoutCoordinator) {
	const { items = [], manifest } = coordinator.getSnapshot();
	return new Map(
		items.map((item: VListItem, index) => [
			item.spec.key,
			{
				item,
				sourceIds: manifest?.items[index]?.sourceMessageIds ?? [],
			} as unknown as ExactRowProps,
		]),
	);
}
function changed(before: Map<string, ExactRowProps>, after: Map<string, ExactRowProps>) {
	return [...before].filter(([key, props]) => {
		const next = after.get(key);
		return !next || !holds(props, next);
	});
}

describe("a row the document did not change", () => {
	it("holds when a message is appended, though its spec was built again", async () => {
		const coordinator = await loaded();
		const before = rows(coordinator);
		expect(coordinator.upsertMessage(row(5, [{ type: "text", text: "More" }]), view)).toBe(true);
		const after = rows(coordinator);
		expect(after.size).toBeGreaterThan(before.size);
		// The premise: a memo that compares these by identity can never hold.
		const card = [...before.keys()].find((key) => key === "tool-tool-2") as string;
		expect(after.get(card)?.item.spec.opts).not.toBe(before.get(card)?.item.spec.opts);
		expect(changed(before, after).map(([key]) => key)).toEqual([]);
	});

	it("holds for every streamed token", async () => {
		const coordinator = await loaded();
		const before = rows(coordinator);
		for (const text of ["He", "Hello", "Hello there"]) {
			const live = { ...row(9, [{ type: "text", text }]), id: "__streaming__" } as TreeMessage;
			coordinator.setStreamingMessage(live, view);
			expect(changed(before, rows(coordinator)).map(([key]) => key)).toEqual([]);
		}
	});
});

describe("a row that did change", () => {
	it.each([
		["its status", tool(2, "failed")],
		["its command", tool(2, "success", "echo changed")],
	])("renders when %s changes", async (_name, next) => {
		const coordinator = await loaded();
		const before = rows(coordinator);
		expect(coordinator.upsertMessage(next, view)).toBe(true);
		expect(changed(before, rows(coordinator)).map(([key]) => key)).toEqual(["tool-tool-2"]);
	});

	it("renders for a painted value that leaves the measurement alone", async () => {
		const props = rows(await loaded()).get("tool-tool-2") as ExactRowProps;
		const spec = props.item.spec;
		const withSpec = (patch: Partial<typeof spec>) =>
			({ ...props, item: { ...props.item, spec: { ...spec, ...patch } } }) as ExactRowProps;
		expect(holds(props, withSpec({}))).toBe(true);
		expect(holds(props, withSpec({ data: { ...(spec.data as object), painted: 1 } }))).toBe(false);
		expect(holds(props, withSpec({ opts: { ...spec.opts, painted: 1 } }))).toBe(false);
		expect(holds(props, { ...props, sourceIds: [...props.sourceIds, "m-9"] })).toBe(false);
	});
});

describe("sameSpecInput", () => {
	it("compares plain values and refuses to guess about anything else", () => {
		expect(sameSpecInput({ a: [1, { b: "x" }] }, { a: [1, { b: "x" }] })).toBe(true);
		expect(sameSpecInput({ a: [1, { b: "x" }] }, { a: [1, { b: "y" }] })).toBe(false);
		expect(sameSpecInput({ a: undefined }, { b: undefined })).toBe(false);
		expect(sameSpecInput([1], { 0: 1, length: 1 })).toBe(false);
		expect(sameSpecInput(null, {})).toBe(false);
		expect(sameSpecInput({ at: () => 1 }, { at: () => 1 })).toBe(false);
		expect(sameSpecInput(new Set([1]), new Set([1]))).toBe(false);
	});

	it("stops at its budget and reports a difference", () => {
		const large = () => Array.from({ length: 5000 }, (_, i) => i);
		const shared = large();
		expect(sameSpecInput({ body: shared }, { body: shared })).toBe(true);
		expect(sameSpecInput(large(), large())).toBe(false);
	});
});
