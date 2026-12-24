import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { PanelHeaderControlsProvider } from "@frontend/components/narrator/panels/panel-header-controls";
import { clearToken, confirmAuthUser, getAuthSnapshot, setToken } from "@frontend/lib/api/client";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import { GEN_UI_PUBLIC_SUMMARY, GEN_UI_PUBLIC_SUMMARY_CODE } from "@shared/gen-ui-public";
import { clearedToolOutput } from "@shared/storage-retention";
import { act } from "react";
import type { PreviewTarget } from "./preview-target";
import { setupGenUiDom } from "./test-dom";
import { fileReference } from "./test-fixtures";

const surfaces: PreviewTarget[] = [];
mock.module("./PreviewSurface", () => ({
	PreviewSurface({ target, standalone }: { target: PreviewTarget; standalone: boolean }) {
		surfaces.push(target);
		return (
			<div data-surface={standalone}>
				{target.title}
				<input />
			</div>
		);
	},
}));
const { PreviewWindow, UiPreviewDockPanel } = await import("./PreviewWindow");
const descriptor = {
	panelType: "ui-preview",
	narratorId: "n1",
	toolUseId: fileReference.toolUseId,
	toolCallId: fileReference.toolCallId,
} as const;
const { narratorId, toolUseId, toolCallId } = descriptor;
const input = { action: "render", source: "<Text>Private</Text>" };
const detail = {
	id: toolCallId,
	narratorId,
	toolUseId,
	toolName: "GenUI",
	status: "success",
	inputJson: input,
	outputJson: { _metadata: { genUiInline: { version: 1, kit: "project" } } },
};
const form = {
	...detail,
	status: "running",
	inputJson: { ...input, wait: true },
	outputJson: null,
};
const requests: { url: string; signal: AbortSignal; authorization: string | null }[] = [];
let respond: () => Promise<Response>;
let root: ReturnType<typeof setupGenUiDom>;

beforeEach(() => {
	respond = async () => Response.json(detail);
	requests.length = 0;
	surfaces.length = 0;
	root = setupGenUiDom("reader-token", (url, init) => {
		requests.push({
			url,
			signal: init.signal as AbortSignal,
			authorization: new Headers(init.headers).get("Authorization"),
		});
		return respond();
	});
});

afterEach(() => root.dispose());

async function open(id: string = toolCallId) {
	await act(async () => {
		root.render(<PreviewWindow descriptor={{ ...descriptor, toolCallId: id }} />);
	});
}

test("reload authorizes with this window's login and reconstructs inline content in the requested narrator", async () => {
	respond = async () => Response.json({ ...detail, narratorId: "fork-author" });
	await open();
	expect(requests).toHaveLength(1);
	expect(requests[0].url).toBe("/api/narrators/n1/tool-calls/tool%2F1?toolCallId=call%2F1");
	expect(requests[0].authorization).toBe("Bearer reader-token");
	expect(document.querySelector('[data-surface="true"]')).not.toBeNull();
	expect(surfaces.at(-1)).toMatchObject({
		narratorId,
		toolUseId,
		toolCallId,
		kind: "inline",
		live: false,
		title: "genUi.title",
		source: input.source,
		runtime: "project",
	});
	// A re-render is not a new window. An actual reload must not reuse cached content.
	await open();
	expect(requests).toHaveLength(1);
	await act(async () => root.render(null));
	await open();
	expect(requests).toHaveLength(2);
});

function dockTab(visible = true) {
	let notify = () => {};
	const drag = mock(() => true);
	const panel = {
		isVisible: visible,
		title: "GenUI",
		setTitle(value: string) {
			this.title = value;
		},
		onDidVisibilityChange(fn: () => void) {
			notify = fn;
			return { dispose() {} };
		},
		close: mock(() => {}),
	};
	return {
		panel,
		drag,
		async render(id: string = toolCallId, hostNarratorId = "host") {
			const props = {
				api: panel,
				params: {
					...descriptor,
					toolCallId: id,
					hostNarratorId,
					source: "never render me",
					title: "untrusted",
				},
			} as unknown as Parameters<typeof UiPreviewDockPanel>[0];
			await act(async () =>
				root.render(
					<PanelHeaderControlsProvider value={{ onPointerDown: drag }}>
						<UiPreviewDockPanel {...props} />
					</PanelHeaderControlsProvider>,
				),
			);
		},
		async show(value: boolean) {
			panel.isVisible = value;
			await act(async () => notify());
		},
	};
}

test("a restored tab reads on first reveal and retains live input until the account changes", async () => {
	const { panel, render, show } = dockTab(false);
	respond = async () => Response.json({ ...detail, inputJson: { ...input, title: "Plans" } });
	await render();
	expect(requests).toHaveLength(0);
	await show(true);
	expect(requests.map((row) => row.url)).toEqual([
		"/api/narrators/n1/tool-calls/tool%2F1?toolCallId=call%2F1",
	]);
	expect(surfaces.at(-1)).toMatchObject({ title: "Plans", source: input.source });
	expect(panel.title).toBe("Plans");
	const field = document.querySelector<HTMLInputElement>('[data-surface="false"] input');
	if (!field) throw new Error("No live preview");
	field.value = "unsaved";
	await show(false);
	expect(document.querySelector("input")).toBe(field);
	await show(true);
	expect(document.querySelector("input")).toBe(field);
	expect(field.value).toBe("unsaved");
	expect(requests).toHaveLength(1);
	await show(false);
	await act(async () => confirmAuthUser(setToken("next"), "other"));
	expect(panel.close).toHaveBeenCalledTimes(1);
	expect(document.querySelector("[data-surface]")).toBeNull();
});

test("a hidden tab discards a replaced row and waits for a new reveal before reading", async () => {
	const tab = dockTab();
	respond = async () => Response.json({ ...detail, inputJson: { ...input, title: "Plans" } });
	await tab.render();
	await tab.show(false);
	await tab.render("next");
	expect(tab.panel.title).not.toBe("Plans");
	expect(document.querySelector("[data-surface]")).toBeNull();
	expect(requests).toHaveLength(1);
	respond = async () => Response.json({ ...form, id: "next" });
	await tab.show(true);
	expect(surfaces.at(-1)).toMatchObject({ toolCallId: "next", formToolUseId: toolUseId });
	await tab.show(false);
	await tab.render("next", "different-host");
	expect(document.querySelector("[data-surface]")).toBeNull();
	expect(requests).toHaveLength(2);
	respond = async () => Response.json({ ...form, status: "success", id: "next" });
	await tab.show(true);
	expect(document.querySelector('[role="alert"]')?.textContent).toBe("genUi.formEnded");
	expect(document.querySelector("[data-surface]")).toBeNull();
});

test("a hidden panel cancels an unfinished read and never mounts a late result", async () => {
	const tab = dockTab();
	const pending = Promise.withResolvers<Response>();
	respond = () => pending.promise;
	await tab.render();
	await tab.show(false);
	expect(requests[0].signal.aborted).toBe(true);
	await act(async () => pending.resolve(Response.json(detail)));
	expect(surfaces).toHaveLength(0);
	respond = async () => Response.json(detail);
	await tab.show(true);
	expect(requests).toHaveLength(2);
	expect(document.querySelector("[data-surface]")).not.toBeNull();
	await act(async () => confirmAuthUser(getAuthSnapshot().generation, "different-reader"));
	expect(tab.panel.close).toHaveBeenCalledTimes(1);
	expect(document.querySelector("[data-surface]")).toBeNull();
});

for (const state of ["confirming", "loading", "invalid", "ended", "unavailable"]) {
	test(`dock ${state}: one draggable and closable header, no interactive preview`, async () => {
		const tab = dockTab();
		if (state === "confirming") setToken("unconfirmed");
		if (state === "loading") respond = () => new Promise(() => {});
		if (state === "ended") respond = async () => Response.json({ ...form, status: "success" });
		if (state === "unavailable")
			respond = async () => Response.json({ error: "secret" }, { status: 403 });
		await tab.render(state === "invalid" ? "" : toolCallId);
		expect(surfaces).toHaveLength(0);
		expect(requests).toHaveLength(["invalid", "confirming"].includes(state) ? 0 : 1);
		expect(document.body.textContent).not.toContain("secret");
		expect(document.body.textContent?.includes("genUi.reload")).toBe(state === "unavailable");
		const headers = document.querySelectorAll<HTMLElement>(".nf-panel-header");
		expect(headers.length).toBe(1);
		expect(headers[0].textContent?.includes("genUi.reload")).toBe(state === "unavailable");
		await act(async () => {
			headers[0].dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
			headers[0].querySelector<HTMLButtonElement>(":scope > button:last-of-type")?.click();
		});
		expect(tab.drag).toHaveBeenCalledTimes(1);
		expect(tab.panel.close).toHaveBeenCalledTimes(1);
	});
}

test("a durable request reopens by reference, never from the tool's source or a fork", async () => {
	const request = {
		...detail,
		inputJson: { ...input, action: "request" },
		outputJson: { _metadata: { genUiRequest: { version: 1, requestId: "req" } } },
	};
	respond = async () => Response.json(request);
	await open();
	expect(surfaces.at(-1)).toMatchObject({
		kind: "request",
		requestId: "req",
		narratorId,
		toolUseId,
		toolCallId,
	});
	expect(surfaces.at(-1)).not.toHaveProperty("source");
	for (const [id, override] of Object.entries({
		fork: { narratorId: "other" },
		copied: { executionOriginToolCallId: toolCallId },
		running: { status: "running" },
		noId: { outputJson: {} },
	})) {
		respond = async () => Response.json({ ...request, ...override, id });
		await open(id);
		expect(document.querySelector("[data-surface]")).toBeNull();
	}
});

test("a running local form keeps the form endpoint for both markup and path", async () => {
	respond = async () => Response.json(form);
	await open();
	expect(surfaces.at(-1)).toMatchObject({ kind: "inline", live: false, formToolUseId: toolUseId });
	respond = async () =>
		Response.json({
			...form,
			id: "app",
			inputJson: { action: "render", wait: true, path: fileReference.directory, title: "App" },
		});
	await open("app");
	expect(surfaces.at(-1)).toMatchObject({
		kind: "file",
		title: "App",
		formToolUseId: toolUseId,
		file: { toolUseId, toolCallId: "app" },
	});
});

test("a completed form never mounts a preview that could send the response as chat", async () => {
	respond = async () => Response.json({ ...form, status: "success" });
	await open();
	expect(surfaces).toHaveLength(0);
	expect(document.querySelector('[role="alert"]')?.textContent).toBe("genUi.formEnded");
	expect(document.querySelector("button")).toBeNull();
});

test("wrong, hidden, stale and failed rows never reach the preview surface", async () => {
	const file = {
		...detail,
		inputJson: { action: "show", path: "unused" },
		outputJson: { _metadata: { genUi: fileReference } },
	};
	for (const row of [
		{ ...detail, id: undefined, toolCallId },
		{ ...detail, id: "wrong" },
		{ ...detail, toolUseId: "wrong" },
		{ ...detail, narratorId: undefined },
		{ ...detail, toolName: "Read" },
		{ ...detail, status: "pending" },
		{ ...detail, status: "completed" },
		{ ...detail, errorMessage: "failed" },
		{ ...detail, isError: true },
		{ ...detail, publicSummary: GEN_UI_PUBLIC_SUMMARY_CODE },
		{ ...detail, outputJson: { text: GEN_UI_PUBLIC_SUMMARY } },
		{ ...detail, outputCleared: true },
		{ ...detail, outputJson: clearedToolOutput("then") },
		{ ...form, narratorId: "fork-author" },
		{ ...form, executionOriginToolCallId: "clone" },
		{ ...file, status: "fail" },
		{ ...file, inputJson: { ...file.inputJson, wait: true } },
		{ ...file, inputJson: { action: "inspect" } },
		{ ...file, outputJson: null, _metadata: file.outputJson._metadata },
		{ ...file, outputJson: { _metadata: { genUi: { ...fileReference, toolCallId: "wrong" } } } },
		{ ...file, outputJson: { _metadata: { genUi: { ...fileReference, toolUseId: "wrong" } } } },
	]) {
		respond = async () => Response.json(row);
		await open();
		expect(document.querySelector('[role="alert"]')?.textContent).toBe("genUi.unavailable");
		await act(async () => root.render(null));
	}
	expect(surfaces).toHaveLength(0);
});

test("retry reauthorizes the same exact row without displaying server errors", async () => {
	respond = async () => Response.json({ error: "confidential" }, { status: 403 });
	await open();
	expect(document.body.textContent).not.toContain("confidential");
	expect(surfaces).toHaveLength(0);
	respond = async () => Response.json(detail);
	await act(async () => {
		document.querySelector("button")?.click();
	});
	expect(requests.map(({ url }) => url)).toEqual([requests[0].url, requests[0].url]);
	expect(surfaces.at(-1)?.kind).toBe("inline");
});

test("an artifact-only window resolves the source, authorizes routing and binds a historical file to the assignment", async () => {
	const canvasId = "published";
	const view = {
		conversationId: "requester",
		targetNarratorId: "child",
		requestId: "question",
		assignmentVersion: 2,
	};
	const canvas = { canvasId, narratorId, toolUseId, toolCallId };
	const file = {
		...detail,
		inputJson: { action: "show", path: fileReference.directory },
		outputJson: { _metadata: { genUi: fileReference } },
	};
	respond = async () => Response.json([{ canvas }, { ok: true }, file][requests.length - 1]);
	await act(async () =>
		root.render(<PreviewWindow descriptor={{ panelType: "ui-preview", canvasId, ...view }} />),
	);
	expect(requests.map(({ url }) => url)).toEqual([
		"/api/artifacts/published/canvas",
		"/api/narrators/n1/gen-ui/canvas-view?canvasId=published&conversationId=requester&targetNarratorId=child",
		"/api/narrators/n1/tool-calls/tool%2F1?toolCallId=call%2F1",
	]);
	expect(surfaces.at(-1)).toMatchObject({ ...canvas, ...view, kind: "file", file: { canvasId } });
	await act(async () => {
		narratorWSManager.dispatchLocalFrame({ type: "subscribe_denied", narratorId: "child" });
	});
	expect(document.querySelector("[data-surface]")).toBeNull();
	expect(document.querySelector('[role="alert"]')?.textContent).toBe("genUi.viewUnavailable");
});

test("an independent inline window rebinds to a new show and drops content on source denial", async () => {
	const canvasId = "inline-art";
	const first = { canvasId, narratorId, toolUseId, toolCallId };
	const second = { ...first, toolUseId: "new-tool", toolCallId: "new-row" };
	const metadata = { genUiInline: { version: 1, canvasId } };
	const row = { ...detail, outputJson: { _metadata: metadata } };
	const replies = [
		{ canvas: first },
		{ ok: true },
		row,
		{ canvas: second },
		{ ok: true },
		{ ...row, id: second.toolCallId, toolUseId: second.toolUseId },
	];
	respond = async () => Response.json(replies.shift());
	await act(async () =>
		root.render(<PreviewWindow descriptor={{ panelType: "ui-preview", canvasId }} />),
	);
	expect(surfaces.at(-1)).toMatchObject(first);
	await act(async () => {
		narratorWSManager.dispatchLocalFrame({
			type: "tool_completed",
			...second,
			toolName: "GenUI",
			status: "success",
			metadata,
		});
	});
	expect(surfaces.at(-1)).toMatchObject(second);
	await act(async () => {
		narratorWSManager.dispatchLocalFrame({ type: "subscribe_denied", narratorId });
	});
	expect(document.querySelector("[data-surface]")).toBeNull();
});

test("restored source hints cannot redirect a canonical inline canvas, bypass view access or substitute an unrelated row", async () => {
	const canvasId = "published";
	const canvas = { canvasId, narratorId, toolUseId, toolCallId };
	const stale = {
		...descriptor,
		canvasId,
		narratorId: "fork",
		toolUseId: "old",
		toolCallId: "old-call",
	};
	const inline = (id: string) => ({
		...detail,
		outputJson: { _metadata: { genUiInline: { version: 1, canvasId: id } } },
	});
	const replies = [
		{ canvas },
		{ ok: true },
		inline(canvasId),
		{ canvas },
		{ ok: false },
		{ canvas },
		{ ok: true },
		inline("swapped"),
	];
	respond = async () => Response.json(replies.shift());
	await act(async () => root.render(<PreviewWindow descriptor={stale} />));
	expect(requests[1].url).toBe(
		"/api/narrators/n1/gen-ui/canvas-view?canvasId=published&conversationId=fork",
	);
	expect(surfaces.at(-1)).toMatchObject({ ...canvas, conversationId: "fork", kind: "inline" });
	await act(async () =>
		root.render(<PreviewWindow descriptor={{ ...stale, targetNarratorId: "stranger" }} />),
	);
	expect(requests).toHaveLength(5);
	expect(document.querySelector("[data-surface]")).toBeNull();
	await act(async () =>
		root.render(<PreviewWindow descriptor={{ ...stale, targetNarratorId: "other" }} />),
	);
	expect(requests).toHaveLength(8);
	expect(document.querySelector("[data-surface]")).toBeNull();
});

test("a cross-session view must be authorized before loading the private row, even on re-target", async () => {
	const view = { conversationId: "requester", targetNarratorId: "designer" };
	respond = async () => Response.json(requests.length === 1 ? { ok: true } : detail);
	await act(async () => root.render(<PreviewWindow descriptor={{ ...descriptor, ...view }} />));
	expect(requests.map(({ url }) => url)).toEqual([
		"/api/narrators/n1/gen-ui/canvas-view?toolUseId=tool%2F1&toolCallId=call%2F1&conversationId=requester&targetNarratorId=designer",
		"/api/narrators/n1/tool-calls/tool%2F1?toolCallId=call%2F1",
	]);
	expect(surfaces.at(-1)).toMatchObject({ ...view, narratorId });
	respond = async () => Response.json({ error: "private details" }, { status: 403 });
	await act(async () =>
		root.render(
			<PreviewWindow descriptor={{ ...descriptor, ...view, targetNarratorId: "unrelated" }} />,
		),
	);
	expect(requests).toHaveLength(3);
	expect(document.querySelector("[data-surface]")).toBeNull();
	expect(document.querySelector('[role="alert"]')?.textContent).toBe("genUi.viewUnavailable");
	expect(document.body.textContent).not.toContain("private details");
});

test("descriptor navigation cancels the old read and ignores a late result", async () => {
	const pending = Promise.withResolvers<Response>();
	respond = () => pending.promise;
	await open();
	respond = async () => Response.json({ ...detail, id: "next" });
	await open("next");
	expect(requests[0].signal.aborted).toBe(true);
	await act(async () => pending.resolve(Response.json(detail)));
	expect(surfaces.map((target) => target.toolCallId)).toEqual(["next"]);
});

test("session changes abort in-flight detail and discard a late response", async () => {
	const pending = Promise.withResolvers<Response>();
	respond = () => pending.promise;
	await open();
	expect(requests[0].signal.aborted).toBe(false);
	await act(async () => {
		confirmAuthUser(setToken("other-token"), "other");
	});
	expect(requests[0].signal.aborted).toBe(true);
	await act(async () => pending.resolve(Response.json(detail)));
	expect(requests).toHaveLength(1);
	expect(surfaces).toHaveLength(0);
});

test("only a confirmed session can mount a preview; logout removes it immediately", async () => {
	const generation = setToken("new-token");
	await open();
	expect(requests).toHaveLength(0);
	await act(async () => confirmAuthUser(generation, "current"));
	expect(document.querySelector("[data-surface]")).not.toBeNull();
	await act(async () => clearToken());
	expect(document.querySelector("[data-surface]")).toBeNull();
	expect(getAuthSnapshot().hasToken).toBe(false);
});
