import { describe, expect, test } from "bun:test";
import { mermaidBodyScope, mermaidViewId, MermaidViewMemory } from "./mermaid-view-state";

describe("MermaidViewMemory", () => {
	test("keeps a record per diagram and merges later facts into it", () => {
		const memory = new MermaidViewMemory();
		const id = mermaidViewId(mermaidBodyScope("row"), 0);
		memory.update(id, { mode: "actual" });
		memory.update(id, { height: 812 });
		memory.update(id, { shownCode: "flowchart TD\n  A-->B" });
		expect(memory.get(id)).toEqual({
			mode: "actual",
			height: 812,
			shownCode: "flowchart TD\n  A-->B",
		});
		expect(memory.get(mermaidViewId(mermaidBodyScope("row"), 1))).toBeUndefined();
	});

	test("a fact with no mode does not create a record", () => {
		const memory = new MermaidViewMemory();
		memory.update("x", { height: 500 });
		expect(memory.get("x")).toBeUndefined();
		expect(memory.size).toBe(0);
	});

	test("forgets the least recently used record past its limit", () => {
		const memory = new MermaidViewMemory(2);
		memory.update("a", { mode: "actual" });
		memory.update("b", { mode: "actual" });
		// Touching a refreshes it, so b is now the oldest.
		memory.update("a", { height: 400 });
		memory.update("c", { mode: "actual" });
		expect(memory.get("a")?.height).toBe(400);
		expect(memory.get("b")).toBeUndefined();
		expect(memory.get("c")?.mode).toBe("actual");
	});

	test("delete and clear forget records", () => {
		const memory = new MermaidViewMemory();
		memory.update("a", { mode: "actual" });
		memory.update("b", { mode: "actual" });
		memory.delete("a");
		expect(memory.get("a")).toBeUndefined();
		memory.clear();
		expect(memory.size).toBe(0);
	});

	test("ids keep body scope and place apart", () => {
		expect(mermaidViewId(mermaidBodyScope("k", "1"), 0)).not.toBe(
			mermaidViewId(mermaidBodyScope("k1"), 0),
		);
		expect(mermaidBodyScope("k")).toBe(mermaidBodyScope("k", undefined));
	});
});
