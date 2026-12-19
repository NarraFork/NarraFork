import { expect, mock, test } from "bun:test";

mock.module("@frontend/lib/build-target", () => ({ REMOTE_BUILD: true }));
const { buildPanelWindowHref, normalizePanelWindowDescriptor, parsePanelWindowDescriptor } =
	await import("./panel-window");

test("a remote client neither issues nor accepts private UI preview window descriptors", () => {
	const descriptor = {
		panelType: "ui-preview",
		narratorId: "n1",
		toolUseId: "tool/1",
		toolCallId: "call/1",
	} as const;
	expect(normalizePanelWindowDescriptor(descriptor)).toBeNull();
	expect(parsePanelWindowDescriptor(JSON.stringify(descriptor))).toBeNull();
	expect(() => buildPanelWindowHref(descriptor)).toThrow();
});
