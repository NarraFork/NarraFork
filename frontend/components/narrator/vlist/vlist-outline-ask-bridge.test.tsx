import { describe, expect, it } from "bun:test";
import { OutlineQuestionsForm } from "@frontend/components/outline/OutlineQuestions";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useOutlineAskSlots } from "./vlist-outline-ask-bridge";
import type { VListItem } from "./vlist-pipeline";
import type { VListToolMeta } from "./vlist-tool-meta";

function item(id: string, opened = true): VListItem {
	return {
		spec: { key: `tool-${id}`, kind: "tool-call", data: {} },
		measured: { effectiveOpened: opened },
	} as unknown as VListItem;
}

const tools = new Map<string, VListToolMeta>([
	[
		"first",
		{
			outlineAsk: {
				questionRootIds: ["parent", "other"],
				questionIds: ["parent", "child", "other"],
			},
		},
	],
	["second", { outlineAsk: { questionRootIds: ["next"], questionIds: ["next"] } }],
	["legacy", { toolName: "Ask" }],
]);

function slots(renderItems: VListItem[], enabled?: boolean): ReadonlyMap<string, ReactNode> {
	let result: ReadonlyMap<string, ReactNode> = new Map();
	function Probe() {
		result = useOutlineAskSlots({ renderItems, tools, enabled });
		return null;
	}
	renderToStaticMarkup(<Probe />);
	return result;
}

describe("Outline Ask private form bridge", () => {
	it("defaults to static replay; a public/default surface mounts no private API consumer", () => {
		expect(slots([item("first")]).size).toBe(0);
		expect(slots([item("first")], false).size).toBe(0);
	});

	it("mounts exactly one shared form per call with distinct root and answer allowlists", () => {
		const result = slots([item("first"), item("second"), item("legacy")], true);
		expect(result.size).toBe(2);
		const first = result.get("tool-first") as ReactElement<Record<string, unknown>>;
		expect(first.type).toBe(OutlineQuestionsForm);
		expect(first.props).toMatchObject({
			blockId: "parent",
			questionRootIds: ["parent", "other"],
			questionIds: ["parent", "child", "other"],
		});
		const second = result.get("tool-second") as ReactElement<Record<string, unknown>>;
		expect(second.props).toMatchObject({
			blockId: "next",
			questionRootIds: ["next"],
			questionIds: ["next"],
		});
	});

	it("a reused provider id never mounts the current Ask on an older card", () => {
		const prior = item("same");
		const current = item("same#dup1");
		Object.assign(prior.spec.data as object, { toolDetailRef: { toolCallId: "old" } });
		Object.assign(current.spec.data as object, { toolDetailRef: { toolCallId: "new" } });
		tools.set("same", { ...tools.get("second"), toolCallId: "new", ambiguous: true });
		try {
			expect([...slots([prior, current], true).keys()]).toEqual(["tool-same#dup1"]);
		} finally {
			tools.delete("same");
		}
	});

	it("unmounts the private query on collapse and mounts it again on reopen", () => {
		expect(slots([item("first", false)], true).size).toBe(0);
		expect(slots([item("first")], true).size).toBe(1);
	});
});
