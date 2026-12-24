import { describe, expect, test } from "bun:test";
import { defaultParseSearch } from "@tanstack/react-router";
import type { PluginUiSessionContext } from "../plugins/PluginUiSurfaceContext";
import { parsePluginDockPanelParams, type PluginDockPanelParams } from "../plugins/protocol";
import {
	buildPanelWindowHref,
	normalizePanelWindowDescriptor,
	openPanelInWindow,
	PANEL_WINDOW_DESCRIPTOR_MAX_BYTES,
	PANEL_WINDOW_FEATURES,
	type PanelWindowDescriptor,
	panelWindowTitle,
	parsePanelWindowDescriptor,
} from "./panel-window";

function roundtrip(descriptor: PanelWindowDescriptor): PanelWindowDescriptor | null {
	const href = buildPanelWindowHref(descriptor);
	const d = new URL(href, "https://example.test").searchParams.get("d");
	const expected = parsePanelWindowDescriptor(d ?? undefined);
	// The window route receives JSON-decoded values, not URLSearchParams strings.
	const search = defaultParseSearch(new URL(href, "https://example.test").search) as Record<
		string,
		unknown
	>;
	expect(parsePanelWindowDescriptor(search.d)).toEqual(expected);
	return expected;
}

describe("buildPanelWindowHref + parsePanelWindowDescriptor", () => {
	test("round-trips a narrator-bound chat descriptor (and the workspace 'narrator' alias)", () => {
		expect(roundtrip({ panelType: "chat", narratorId: "n1" })).toEqual({
			panelType: "chat",
			narratorId: "n1",
		});
		// Workspace narrator cells open the same chat window.
		expect(normalizePanelWindowDescriptor({ panelType: "narrator", narratorId: "n1" })).toEqual({
			panelType: "chat",
			narratorId: "n1",
		});
	});

	test("a UI preview window carries only the bounded visible tool identity", () => {
		const identity = {
			panelType: "ui-preview",
			narratorId: "-user_1",
			toolUseId: "function:GenUI/1",
			toolCallId: "call/1",
		} as const;
		const target = {
			...identity,
			title: "private title",
			path: "private path",
			source: "private markup",
			file: { directory: "private workspace" },
			formToolUseId: "other",
			draft: { field: "private answer" },
			token: "credential",
		};
		expect(roundtrip(target)).toEqual(identity);
		const view = { conversationId: "requester", targetNarratorId: "agent" };
		expect(roundtrip({ ...target, ...view })).toEqual({ ...identity, ...view });
		for (const key of Object.keys(view)) {
			expect(normalizePanelWindowDescriptor({ ...target, ...view, [key]: "../other" })).toBeNull();
		}
		expect(buildPanelWindowHref(target)).toBe(buildPanelWindowHref(identity));
		expect(panelWindowTitle(identity)).toBe("Canvas");
		for (const [field, limit] of Object.entries({
			narratorId: 128,
			toolUseId: 200,
			toolCallId: 128,
		})) {
			const exact = { ...identity, [field]: "x".repeat(limit) };
			expect(roundtrip(exact)).toEqual(exact);
			for (const value of [
				undefined,
				1,
				{},
				"",
				" ",
				".",
				"..",
				"a/./b",
				"../a",
				"a/..",
				"a//b",
				"/a",
				"a/",
				"a\\b",
				"a/%2e%2e/b",
				"a?query",
				"a#hash",
				"id\n",
				"x".repeat(limit + 1),
			]) {
				const bad = { ...identity, [field]: value };
				expect(normalizePanelWindowDescriptor(bad)).toBeNull();
				expect(parsePanelWindowDescriptor(JSON.stringify(bad))).toBeNull();
			}
		}
	});

	test("canvas windows accept a bare artifact with routing but never a partial source or question", () => {
		const view = {
			panelType: "ui-preview",
			canvasId: "art",
			conversationId: "chat",
			targetNarratorId: "child",
			requestId: "req",
			assignmentVersion: 2,
		} as const;
		const target = { ...view, title: "private", draft: "secret" };
		expect(roundtrip(target)).toEqual(view);
		const full = { ...view, narratorId: "designer", toolUseId: "u", toolCallId: "c" };
		expect(roundtrip(full)).toEqual(full);
		for (const invalid of [
			{ canvasId: "../art" },
			{ narratorId: "n" },
			{ toolUseId: "u" },
			{ requestId: undefined },
			{ assignmentVersion: undefined },
			{ assignmentVersion: 0 },
			{ assignmentVersion: 1.5 },
		]) {
			expect(normalizePanelWindowDescriptor({ ...view, ...invalid })).toBeNull();
		}
	});

	test("only UI previews opt out of the opener and its session storage", () => {
		const original = Object.getOwnPropertyDescriptor(globalThis, "window");
		const calls: string[][] = [];
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			value: { open: (...args: string[]) => calls.push(args) },
		});
		try {
			const preview = {
				panelType: "ui-preview",
				narratorId: "n",
				toolUseId: "t/1",
				toolCallId: "c/1",
			} as const;
			const chat = { panelType: "chat", narratorId: "n" } as const;
			expect(openPanelInWindow({ ...preview, toolCallId: ".." })).toBe(false);
			expect(openPanelInWindow({ ...preview, draft: "private" })).toBe(true);
			expect(openPanelInWindow(chat)).toBe(true);
			expect(calls).toEqual([
				[buildPanelWindowHref(preview), "_blank", `${PANEL_WINDOW_FEATURES},noopener,noreferrer`],
				[buildPanelWindowHref(chat), "_blank", PANEL_WINDOW_FEATURES],
			]);
		} finally {
			if (original) Object.defineProperty(globalThis, "window", original);
			else Reflect.deleteProperty(globalThis, "window");
		}
	});

	test("round-trips every narrator-bound singleton kind", () => {
		for (const panelType of [
			"details",
			"spec",
			"git",
			"browser",
			"tasks",
			"search",
			"userchat",
			"appearance",
			"timeline",
			"filetree",
		] as const) {
			expect(roundtrip({ panelType, narratorId: "n1" })).toEqual({ panelType, narratorId: "n1" });
			// A legacy descriptor saved with a chapter id still opens; the id is dropped.
			expect(
				normalizePanelWindowDescriptor({ panelType, narratorId: "n1", chapterId: "c1" }),
			).toEqual({ panelType, narratorId: "n1" });
		}
	});

	test("round-trips narrator-bound and config-bound terminals", () => {
		expect(roundtrip({ panelType: "terminal", narratorId: "n1" })).toEqual({
			panelType: "terminal",
			narratorId: "n1",
		});
		expect(roundtrip({ panelType: "terminal", terminalConfig: { cwd: "/tmp" } })).toEqual({
			panelType: "terminal",
			terminalConfig: { cwd: "/tmp" },
		});
	});

	test("round-trips subagent / file / knowledge / webview / narrator-tool", () => {
		expect(
			roundtrip({ panelType: "subagent", subagentNarratorId: "s1", hostNarratorId: "h1" }),
		).toEqual({ panelType: "subagent", subagentNarratorId: "s1", hostNarratorId: "h1" });
		expect(roundtrip({ panelType: "file", filePath: "/a b/文件.ts", deviceId: "local" })).toEqual({
			panelType: "file",
			filePath: "/a b/文件.ts",
			deviceId: "local",
		});
		expect(roundtrip({ panelType: "knowledge", entryId: "e1", scope: "personal" })).toEqual({
			panelType: "knowledge",
			entryId: "e1",
			scope: "personal",
		});
		expect(
			roundtrip({ panelType: "webview", webviewConfig: { url: "https://example.com" } }),
		).toEqual({ panelType: "webview", webviewConfig: { url: "https://example.com" } });
		expect(roundtrip({ panelType: "narrator-tool", toolType: "git", narratorId: "n1" })).toEqual({
			panelType: "narrator-tool",
			toolType: "git",
			narratorId: "n1",
		});
	});

	test("preserves only explicit panel-local large file consent in the window descriptor", () => {
		const file = { panelType: "file", filePath: "/large.ts", deviceId: "Remote" } as const;
		expect(roundtrip({ ...file, largeFileConfirmed: true })).toEqual({
			...file,
			largeFileConfirmed: true,
		});
		for (const largeFileConfirmed of [false, "true", 1, undefined]) {
			expect(normalizePanelWindowDescriptor({ ...file, largeFileConfirmed })).toEqual(file);
		}
	});

	test("strips transient and surface-bookkeeping fields", () => {
		// highlightMessageId/highlightRequestId are one-shot jump requests — a window
		// opened from a layout restore must not re-run them.
		expect(
			normalizePanelWindowDescriptor({
				panelType: "subagent",
				subagentNarratorId: "s1",
				highlightMessageId: "m1",
				highlightRequestId: "h7",
			}),
		).toEqual({ panelType: "subagent", subagentNarratorId: "s1" });
		// panelRowId is workspace membership bookkeeping, meaningless in a window.
		expect(
			normalizePanelWindowDescriptor({
				panelType: "terminal",
				panelRowId: "row1",
				terminalConfig: { narratorId: "n1" },
			}),
		).toEqual({ panelType: "terminal", terminalConfig: { narratorId: "n1" } });
	});

	test("communication is not offered as an independent window on either dock surface", () => {
		for (const params of [
			{ panelType: "communication", narratorId: "n1" },
			{ panelType: "narrator-tool", toolType: "communication", narratorId: "n1" },
		]) {
			expect(normalizePanelWindowDescriptor(params)).toBeNull();
			expect(parsePanelWindowDescriptor(JSON.stringify(params))).toBeNull();
		}
	});

	test("team panels never open as a window (they need the coordinator's session page)", () => {
		for (const params of [
			{ panelType: "team-attention", narratorId: "n1" },
			{ panelType: "team-work", narratorId: "n1" },
			{ panelType: "team-activity", narratorId: "n1" },
			{ panelType: "team-item", itemId: "w1" },
			{ panelType: "narrator-tool", toolType: "team-work", narratorId: "n1" },
		]) {
			expect(normalizePanelWindowDescriptor(params)).toBeNull();
			expect(parsePanelWindowDescriptor(JSON.stringify(params))).toBeNull();
		}
	});

	test("rejects mock, unknown panel types, and missing identity", () => {
		expect(normalizePanelWindowDescriptor({ panelType: "mock", narratorId: "n1" })).toBe(null);
		expect(normalizePanelWindowDescriptor({ panelType: "nope", narratorId: "n1" })).toBe(null);
		expect(normalizePanelWindowDescriptor({ panelType: "chat" })).toBe(null);
		expect(normalizePanelWindowDescriptor({ panelType: "file" })).toBe(null);
		expect(
			normalizePanelWindowDescriptor({
				panelType: "narrator-tool",
				toolType: "mock",
				narratorId: "n1",
			}),
		).toBe(null);
		expect(normalizePanelWindowDescriptor("chat")).toBe(null);
		expect(normalizePanelWindowDescriptor(null)).toBe(null);
	});

	test("plugin descriptors go through the zod schema verbatim", () => {
		const plugin = {
			panelType: "plugin",
			schemaVersion: 1,
			pluginId: "p1",
			contributionId: "c1",
			panelInstanceId: "i1",
			binding: { kind: "global" },
		} as const;
		expect(normalizePanelWindowDescriptor(plugin)).toEqual(plugin);
		expect(normalizePanelWindowDescriptor({ panelType: "plugin" })).toBe(null);
	});

	test("parsePanelWindowDescriptor rejects garbage and oversized input", () => {
		expect(parsePanelWindowDescriptor(undefined)).toBe(null);
		expect(parsePanelWindowDescriptor("not json")).toBe(null);
		for (const value of [null, 42, true, [], {}, { panelType: "chat" }]) {
			expect(parsePanelWindowDescriptor(value)).toBeNull();
		}
		expect(
			parsePanelWindowDescriptor({
				panelType: "file",
				filePath: "文".repeat(PANEL_WINDOW_DESCRIPTOR_MAX_BYTES),
			}),
		).toBeNull();
		expect(parsePanelWindowDescriptor(`"${"x".repeat(PANEL_WINDOW_DESCRIPTOR_MAX_BYTES)}"`)).toBe(
			null,
		);
	});
});

const plugin = {
	panelType: "plugin",
	schemaVersion: 1,
	pluginId: "p1",
	contributionId: "c1",
	panelInstanceId: "i1",
	binding: { kind: "global" },
} as const;

describe("plugin window host context", () => {
	const cases: Array<{
		binding: PluginDockPanelParams["binding"];
		hostContext: PluginUiSessionContext;
	}> = [
		{
			binding: { kind: "focus-current-narrator", narratorId: "n1" },
			hostContext: { surface: "focus", narratorId: "n1", projectId: "p1" },
		},
		{
			binding: { kind: "workspace", workspaceId: "w1" },
			hostContext: { surface: "workspace", workspaceId: "w1", presentation: "grid" },
		},
		{
			binding: { kind: "workspace-narrator", workspaceId: "w1", ownerNarratorId: "n1" },
			hostContext: {
				surface: "director",
				workspaceId: "w1",
				narratorId: "n1",
				presentation: "director",
			},
		},
		{ binding: { kind: "global" }, hostContext: { surface: "settings" } },
		{
			binding: { kind: "host-surface", surface: "provider-settings" },
			hostContext: { surface: "provider-settings" },
		},
		{
			binding: { kind: "host-surface", surface: "focus" },
			hostContext: { surface: "focus", narratorId: "_n1", projectId: "_p1" },
		},
	];
	test.each(cases)("round-trips a strict hostContext for %j", ({ binding, hostContext }) => {
		const descriptor = normalizePanelWindowDescriptor({
			...plugin,
			binding,
			hostContext,
			panelRowId: "row1",
		});
		expect(descriptor).toEqual({ ...plugin, binding, hostContext });
		if (descriptor) expect(roundtrip(descriptor)).toEqual(descriptor);
	});

	test("reads a legacy canvas-node `graph` surface as focus", () => {
		const binding = { kind: "host-surface", surface: "focus" } as const;
		expect(
			normalizePanelWindowDescriptor({
				...plugin,
				binding,
				hostContext: { surface: "graph", narratorId: "n1", projectId: "p1", chapterId: "c1" },
			}),
		).toEqual({
			...plugin,
			binding,
			hostContext: { surface: "focus", narratorId: "n1", projectId: "p1" },
		});
	});

	test("rejects context that disagrees with explicit binding identity", () => {
		for (const [binding, hostContext] of [
			[
				{ kind: "focus-current-narrator", narratorId: "n1" },
				{ surface: "focus", narratorId: "n2" },
			],
			[
				{ kind: "workspace", workspaceId: "w1" },
				{ surface: "workspace", workspaceId: "w2" },
			],
			[{ kind: "global" }, { surface: "focus", narratorId: "n1" }],
		]) {
			expect(normalizePanelWindowDescriptor({ ...plugin, binding, hostContext })).toBeNull();
		}
	});

	test("drops only known bookkeeping without relaxing plugin params", () => {
		expect(normalizePanelWindowDescriptor({ ...plugin, panelRowId: "row1" })).toEqual(plugin);
		expect(normalizePanelWindowDescriptor({ ...plugin, unknownParameter: true })).toBeNull();
		expect(
			parsePluginDockPanelParams({ ...plugin, hostContext: { surface: "settings" } }),
		).toBeNull();
		for (const hostContext of [
			null,
			{},
			{ surface: "focus" },
			{ surface: "workspace" },
			{ surface: "bogus" },
			{ surface: "focus", narratorId: 7 },
			{ surface: "workspace", presentation: "bogus" },
			{ surface: "settings", isAdmin: true },
			{ surface: "focus", narratorId: "n".repeat(129) },
		]) {
			expect(normalizePanelWindowDescriptor({ ...plugin, hostContext })).toBeNull();
			expect(parsePanelWindowDescriptor(JSON.stringify({ ...plugin, hostContext }))).toBeNull();
		}
	});
});

describe("shared UTF-8 descriptor budget", () => {
	test("accepts legal 9000-character and exact-16KiB Unicode plugin state", () => {
		for (const text of [
			"x".repeat(9000),
			`${"界".repeat(5456)}xxxxx`,
			`${"😀".repeat(4092)}xxxxx`,
		]) {
			const descriptor = { ...plugin, viewState: { text } };
			expect(new TextEncoder().encode(JSON.stringify(descriptor.viewState)).byteLength).toBe(
				text.startsWith("x") ? 9011 : 16 * 1024,
			);
			expect(parsePluginDockPanelParams(descriptor)).not.toBeNull();
			expect(normalizePanelWindowDescriptor(descriptor)).toEqual(descriptor);
			expect(roundtrip(descriptor)).toEqual(descriptor);
		}
	});

	test("counts UTF-8 bytes at the exact 32KiB boundary on send and receive", () => {
		expect(PANEL_WINDOW_DESCRIPTOR_MAX_BYTES).toBe(32 * 1024);
		const fixed = { panelType: "file" as const, filePath: "" };
		const overhead = new TextEncoder().encode(JSON.stringify(fixed)).byteLength;
		const room = 32 * 1024 - overhead;
		const path = "界".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
		const exact = { ...fixed, filePath: path };
		const tooLarge = { ...fixed, filePath: `${path}x` };
		expect(roundtrip(exact)).toEqual(exact);
		expect(normalizePanelWindowDescriptor(tooLarge)).toBeNull();
		expect(parsePanelWindowDescriptor(JSON.stringify(tooLarge))).toBeNull();
		expect(() => buildPanelWindowHref(tooLarge)).toThrow();
		const original = Object.getOwnPropertyDescriptor(globalThis, "window");
		let opens = 0;
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			value: { open: () => opens++ },
		});
		try {
			expect(openPanelInWindow(tooLarge)).toBe(false);
			expect(opens).toBe(0);
			expect(openPanelInWindow(exact)).toBe(true);
			expect(opens).toBe(1);
		} finally {
			if (original) Object.defineProperty(globalThis, "window", original);
			else Reflect.deleteProperty(globalThis, "window");
		}
	});
});

describe("panelWindowTitle", () => {
	test("prefers resource identity over the generic kind title", () => {
		expect(panelWindowTitle({ panelType: "file", filePath: "/src/app.ts", fileName: "App" })).toBe(
			"App",
		);
		expect(panelWindowTitle({ panelType: "file", filePath: "/src/app.ts" })).toBe("app.ts");
		expect(
			panelWindowTitle({
				panelType: "webview",
				webviewConfig: { url: "https://example.com", title: "Docs" },
			}),
		).toBe("Docs");
		expect(panelWindowTitle({ panelType: "chat", narratorId: "n1" })).toBe("Chat");
		expect(
			panelWindowTitle({ panelType: "narrator-tool", toolType: "git", narratorId: "n1" }),
		).toBe("Git");
	});
});
