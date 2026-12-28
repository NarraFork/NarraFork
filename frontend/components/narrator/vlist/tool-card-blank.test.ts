/** A card is as tall as what it paints: nothing the message list already says may leave a hole. */
import { afterAll, describe, expect, it, test } from "bun:test";
import type { TreeMessage } from "@frontend/lib/api/types";
import { messageBody, rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { segmentMessages } from "../message/message-segments";
import type { NarratorMsg } from "../narrator-panel-types";
import { getCategory } from "../tool-call/tool-display";
import { groupRenderUnits } from "../trace/render-units";
import type { MeasuredToolCall } from "./measure/measure-tool-call";
import { installCanvasStub } from "./measure/test-canvas-stub";
import { buildPretextLayoutManifest } from "./pretext-layout-manifest";
import type { AdapterRenderUnit } from "./segment-adapter";
import { toolStartedPatch } from "./vlist-live-events";

const dispose = installCanvasStub();
afterAll(() => dispose());

function row(name: string, input: unknown, output?: unknown, status = "success"): TreeMessage {
	const call = {
		inputJson: input,
		...(output === undefined ? {} : { outputJson: output }),
		_metadata: (output as { _metadata?: unknown } | undefined)?._metadata,
		status,
		executionAttempt: 1,
	};
	return rowWithElements(
		{
			id: "row",
			narratorId: "n1",
			parentToolUseId: null,
			role: "assistant",
			contentText: null,
			toolCalls: [{ id: "ledger", toolUseId: "call", toolName: name, ...call }],
			createdAt: "2026-01-01T00:00:00Z",
		},
		[{ type: "tool_use", id: "call", tcId: "ledger", name, input, ...call }],
	) as unknown as TreeMessage;
}

function card(message: TreeMessage, lod: 1 | 2 | 3 | 4 | 5 = 5): MeasuredToolCall {
	const segments = segmentMessages([message as unknown as NarratorMsg]);
	const item = buildPretextLayoutManifest({
		layoutRevision: "blank",
		documentRevision: 1,
		lod,
		widthBucket: "700",
		renderUnits: groupRenderUnits(segments, false) as unknown as AdapterRenderUnit[],
		contentWidth: 700,
		viewportHeight: 720,
		resolveToolCategory: getCategory,
		isExpanded: () => true,
		isLodUserOverride: () => true,
		resolveSource: () => ({ firstSeq: 1, lastSeq: 1, sourceMessageIds: ["row"] }),
	}).items[0];
	if (item?.spec.kind !== "tool-call") throw new Error(`unexpected ${item?.spec.kind}`);
	return item.measured as MeasuredToolCall;
}

const lastSection = (measured: MeasuredToolCall) => {
	const last = measured.detail?.sections.at(-1);
	if (!last) throw new Error("no detail");
	return last.top + last.height;
};

describe("tool cards leave no hole under their content", () => {
	it.each([3, 4, 5] as const)("L%s sizes a TeamStatus query to its rows", (lod) => {
		const settled = card(row("TeamStatus", { action: "list" }, "No agents.\nNo bash."), lod);
		expect(settled.detail?.height).toBe(lastSection(settled));
		expect(settled.detail?.height).toBeLessThan(200);
		const running = card(row("TeamStatus", { action: "list" }, undefined, "running"), lod);
		expect(running.detail?.height ?? 0).toBeLessThan(100);
	});

	it.each([3, 4, 5] as const)("L%s adds no viewport under a diff for its cut report", (lod) => {
		const output = (text: unknown) => ({
			_text: text,
			_metadata: {
				dryRun: true,
				diffHunks: [{ oldText: "a = 1", newText: "a = 7", oldStart: 3, newStart: 3 }],
			},
		});
		const input = { file_path: "/a.ts", command: "substitute", address: "1,60" };
		const report = "x".repeat(3000);
		const whole = card(row("StructSed", input, output(report)), lod);
		const cut = card(
			row(
				"StructSed",
				input,
				output({ _truncated: true, preview: report.slice(0, 2000), fullLength: 3000 }),
			),
			lod,
		);
		expect(cut.detail?.sections.some((part) => part.key === "output.main")).toBe(true);
		expect(cut.detail?.disclosureTop).toBeUndefined();
		expect(cut.height).toBe(whole.height);
	});
});

test("a live Write frame without its text keeps the text the row already has", () => {
	const input = { file_path: "/a.ts", content: "const a = 1;\n" };
	const started = toolStartedPatch({
		toolUseId: "call",
		toolName: "Write",
		toolCallId: "ledger",
		executionAttempt: 1,
		input: { file_path: "/a.ts" },
	})([row("Write", input, undefined, "pending")]).messages;
	expect(messageBody(started[0])[0]?.inputJson).toEqual(input);
});
