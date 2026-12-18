import { describe, expect, test } from "bun:test";
import { MermaidViewMemory } from "../markdown/mermaid-view-state";
import { createMermaidViewRowScope } from "./vlist-row-mermaid-view";

describe("createMermaidViewRowScope", () => {
	test("the live row and the committed row of one text block share a scope", () => {
		const memory = new MermaidViewMemory();
		const live = createMermaidViewRowScope(memory, () => ({
			key: "__streaming__-b0",
			lifecycleId: "blk:1",
		}));
		const committed = createMermaidViewRowScope(memory, () => ({
			key: "msg-1-b0",
			lifecycleId: "blk:1",
		}));
		expect(live.bodyScope()).toBe(committed.bodyScope());
		expect(live.memory).toBe(memory);
	});

	test("rows without a lifecycle are scoped by their key, bodies by their body key", () => {
		const memory = new MermaidViewMemory();
		const row = createMermaidViewRowScope(memory, () => ({ key: "trace-1" }));
		const other = createMermaidViewRowScope(memory, () => ({ key: "trace-2" }));
		expect(row.bodyScope()).not.toBe(other.bodyScope());
		expect(row.bodyScope("a")).not.toBe(row.bodyScope("b"));
		expect(row.bodyScope("a")).not.toBe(row.bodyScope());
	});

	test("a trace body follows its stored text preference, as its expansion does", () => {
		const memory = new MermaidViewMemory();
		const preference = { specKey: "text-lifecycle:blk:9", bodyKey: "step" };
		const folded = createMermaidViewRowScope(memory, () => ({
			key: "trace-1",
			textBodyPreferences: { "row-3": preference },
		}));
		const standalone = createMermaidViewRowScope(memory, () => ({
			key: "reasoning-1",
			textBodyPreferences: { "row-0": preference },
		}));
		expect(folded.bodyScope("row-3")).toBe(standalone.bodyScope("row-0"));
	});

	test("reads the row's newest spec when a diagram asks", () => {
		let spec: { key: string; lifecycleId?: string } = { key: "a" };
		const scope = createMermaidViewRowScope(new MermaidViewMemory(), () => spec);
		const before = scope.bodyScope();
		spec = { key: "a", lifecycleId: "blk:2" };
		expect(scope.bodyScope()).not.toBe(before);
	});
});
