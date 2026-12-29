import { expect, test } from "bun:test";
import { alwaysConfirmed, parseCanvasCommand } from "./canvas-commands";

test("commands keep only known, valid fields", () => {
	expect(
		parseCanvasCommand("narrators.update", { id: "a", title: " New ", reasoningEffort: null }),
	).toEqual({ name: "narrators.update", id: "a", title: "New", reasoningEffort: null });
	expect(parseCanvasCommand("tasks.add", { id: "a", text: "Test" })).toEqual({
		name: "tasks.add",
		id: "a",
		text: "Test",
		start: false,
	});
	expect(parseCanvasCommand("narrators.create", {})).toEqual({ name: "narrators.create" });
	const remove = parseCanvasCommand("narrators.delete", { id: "a" });
	expect(remove && alwaysConfirmed(remove)).toBe(true);
	const archive = parseCanvasCommand("narrators.archive", { id: "a" });
	expect(archive && alwaysConfirmed(archive)).toBe(false);
});

test("anything else is refused, above all what would widen an agent's permissions", () => {
	for (const [name, input] of [
		["narrators.update", { id: "a" }],
		["narrators.update", { id: "a", title: "" }],
		["narrators.update", { id: "a/b", title: "x" }],
		["narrators.update", { id: "a", title: "x", permissionMode: "bypassPermissions" }],
		["narrators.update", { id: "a", planReflectionAutoApproveOverride: "on" }],
		["narrators.update", { id: "a", reasoningEffort: "huge" }],
		["narrators.create", { permissionMode: "bypassPermissions" }],
		["narrators.create", { systemPrompt: "x" }],
		["narrators.create", { message: "/clear" }],
		["narrators.create", { message: "x".repeat(2001) }],
		["narrators.delete", { id: "a", force: true }],
		["narrators.connect", { id: "a", to: "a" }],
		["narrators.disconnect", { id: "a", linkId: "../x" }],
		["tasks.add", { id: "a", text: "x", start: "yes" }],
		["tasks.setStatus", { id: "a", taskId: "t", status: "doing" }],
		["plugins.enable", { id: "a" }],
		["constructor", { id: "a" }],
		["narrators.archive", null],
		["narrators.archive", ["a"]],
		[undefined, { id: "a" }],
	] as const)
		expect(parseCanvasCommand(name, input)).toBeNull();
});
