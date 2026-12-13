import { describe, expect, test } from "bun:test";
import { rowWithElements } from "../narrator-blocks/message-blocks";
import { type AdapterContext, type AdapterToolItem, adaptActivityUnit } from "./segment-adapter";

const MISSING = "no call details";

function traceSpec(
	toolName: string,
	status: string,
	inputJson: unknown,
	resolveToolSummary?: AdapterContext["resolveToolSummary"],
): unknown {
	const toolUseId = `missing-${toolName}-${status}`;
	const item: AdapterToolItem = {
		blockIndex: 0,
		isSubagent: false,
		msg: rowWithElements({ id: "message", role: "assistant" }, [
			{ type: "tool_use", id: toolUseId, name: toolName, inputJson },
		]),
		tc: {
			id: "row",
			messageId: "message",
			toolUseId,
			toolName,
			status,
			inputJson,
		},
	};
	const ctx: AdapterContext = {
		lod: 2,
		labels: { toolSummaryUnavailable: MISSING },
		resolveToolCategory: () => "file",
		...(resolveToolSummary ? { resolveToolSummary } : {}),
	};
	return adaptActivityUnit([{ ...item, kind: "tool" }], "folded", ctx);
}

function traceTitles(spec: unknown): string[] {
	const out: string[] = [];
	const walk = (node: unknown) => {
		if (!node || typeof node !== "object") return;
		if (Array.isArray(node)) {
			for (const entry of node) walk(entry);
			return;
		}
		const record = node as Record<string, unknown>;
		if (typeof record.title === "string") out.push(record.title);
		for (const value of Object.values(record)) {
			if (value && typeof value === "object") walk(value);
		}
	};
	walk(spec);
	return out;
}

describe("a finished tool row with no usable input says so", () => {
	test("Read with an empty input no longer reads as the bare tool name", () => {
		expect(traceTitles(traceSpec("Read", "success", {}))).toContain(`Read · ${MISSING}`);
	});

	test("Grep with an empty input never repeats its own name", () => {
		// The shell injects getSummary, which answers `Grep` for an input it cannot label.
		const titles = traceTitles(traceSpec("Grep", "success", {}, () => "Grep"));
		expect(titles).toContain(`Grep · ${MISSING}`);
		expect(titles).not.toContain("Grep · Grep");
	});

	test("a running row keeps the bare tool name instead of flashing the notice", () => {
		expect(traceTitles(traceSpec("Read", "running", {}))).toContain("Read");
	});

	test("a row that does have input keeps its real summary", () => {
		const titles = traceTitles(traceSpec("Read", "success", { file_path: "stage_amount.go" }));
		expect(titles.join("\n")).toContain("stage_amount.go");
		expect(titles.join("\n")).not.toContain(MISSING);
	});
});
