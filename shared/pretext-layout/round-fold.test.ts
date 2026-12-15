import { describe, expect, test } from "bun:test";
import { messageBody, rowWithElements } from "../narrator-blocks/message-blocks";
import {
	type AdapterActivityInput,
	type AdapterMessage,
	adaptActivityUnit,
} from "./segment-adapter";

function assistant(id: string, blocks: { type: string; [key: string]: unknown }[]): AdapterMessage {
	return rowWithElements({ id, role: "assistant" }, blocks);
}

const textMsg = assistant("a1", [
	{ type: "reasoning", text: "**Look**\n\nfirst" },
	{ type: "text", text: "## Plan\n\nLet me check the **file** first.\n\nMore detail." },
]);
const toolMsg = assistant("a2", [{ type: "tool_use", id: "t1", name: "Read", input: {} }]);

function items(status = "success"): AdapterActivityInput[] {
	return [
		{ kind: "reasoning", msg: textMsg, blockIndex: 0, block: messageBody(textMsg)[0] as never },
		{
			kind: "text",
			msg: textMsg,
			blockIndex: 1,
			blockIndices: [1],
			text: "## Plan\n\nLet me check the **file** first.\n\nMore detail.",
		},
		{
			kind: "tool",
			msg: toolMsg,
			blockIndex: 0,
			tc: { toolUseId: "t1", toolName: "Read", status, input: {} } as never,
		},
	];
}

type TraceData = {
	items: Record<string, unknown>[];
	headerLabel: string;
	headerCount: string;
	headerFailure?: string;
};

describe("L1 round fold adapter", () => {
	test("names what the round did, and folds even when the round is recent", () => {
		const spec = adaptActivityUnit(
			items(),
			"fold",
			{ lod: 1, recentMessageIds: new Set(["a1", "a2"]) },
			{ durationMs: 65_000 },
		);
		const data = spec.data as TraceData;
		expect(data.headerLabel).toBe("Process");
		expect(data.headerCount).toBe("1 reasoning · 1 tools · 1 messages · 1m5s");
		expect(data.headerFailure).toBeUndefined();
		expect(spec.opts).toMatchObject({ collapsed: true });
		const text = data.items.find((row) => row.key === "text-a1-b1");
		expect(text).toMatchObject({
			title: "Plan",
			iconColor: "blue",
			unitId: "text-a1-b1",
			bodyText: "## Plan\n\nLet me check the **file** first.\n\nMore detail.",
		});
	});

	test("puts failures apart and drops kinds the round did not have", () => {
		const spec = adaptActivityUnit(
			items("error").slice(2),
			"fold",
			{ lod: 1, labels: { roundFoldFailures: "{count} 次失败" } },
			{},
		);
		const data = spec.data as TraceData;
		expect(data.headerCount).toBe("1 tools");
		expect(data.headerFailure).toBe("1 次失败");
	});

	test("an ordinary activity unit keeps its header and recency rule", () => {
		const spec = adaptActivityUnit(items().slice(2), "trace", {
			lod: 1,
			recentMessageIds: new Set(["a2"]),
		});
		const data = spec.data as TraceData;
		expect(data.headerLabel).toBe("Activity");
		expect(spec.opts).toMatchObject({ collapsed: false });
	});
});
