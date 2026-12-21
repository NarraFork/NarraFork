import { expect, mock, test } from "bun:test";
import { FilePanelNavigationProvider } from "@frontend/components/narrator/file-panel/file-panel-navigation";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import { act } from "react";
import { CanvasDecision, useCanvasActions } from "./canvas-actions";
import { type CanvasView, CanvasViewContext } from "./preview-target";
import { setupGenUiDom } from "./test-dom";
import { fileReference } from "./test-fixtures";

const file = { ...fileReference, canvasId: "resource", cwd: "/design", deviceId: "device-1" };
const version = "a".repeat(64);
const question = {
	narratorId: "asker",
	requestId: "pick",
	toolUseId: "request-tool",
	toolCallId: "request-row",
	canvas: { ...file, narratorId: "creator" },
	revision: 1,
	assignmentVersion: 3,
	title: "Pick one",
	context: "",
	status: "open",
	submissionId: null,
	decidedAt: null,
	answerMessageId: null,
	contentVersion: version,
};

test("desktop, mobile and standalone file navigation resolve the creator's cwd and device; confirmed chat uses the view", async () => {
	const urls: string[] = [];
	const root = setupGenUiDom("routing", (url, init) => {
		urls.push(url);
		if (url.endsWith("/resolve")) return Response.json(JSON.parse(String(init.body)));
		return Response.json({ ok: true });
	});
	let actions!: ReturnType<typeof useCanvasActions>;
	function App() {
		actions = useCanvasActions("creator", file, undefined, "routing");
		return null;
	}
	const open = mock(() => {});
	const view = { conversationId: "host", targetNarratorId: "designer" };
	async function render(options: CanvasView, dock: boolean) {
		await act(async () =>
			root.render(
				<CanvasViewContext.Provider value={options}>
					<FilePanelNavigationProvider value={dock ? open : undefined}>
						<App />
					</FilePanelNavigationProvider>
				</CanvasViewContext.Provider>,
			),
		);
	}
	try {
		await render(view, true);
		const fileAction = { action: "openFile", value: "images/theme.png" };
		await act(async () => {
			await actions.dispatch(fileAction);
		});
		expect(open).toHaveBeenCalledWith(
			"/design/images/theme.png",
			undefined,
			expect.objectContaining({
				fileNarratorId: "creator",
				deviceId: "device-1",
				referenceOrigin: true,
			}),
		);
		await act(async () => {
			await actions.dispatch({
				...fileAction,
				value: "nf-file://open?device=local&path=%2Fetc%2Ffile.txt",
			});
		});
		expect(actions.status).toBe("actionFailed");
		await render(view, false);
		await act(async () => {
			await actions.dispatch(fileAction);
		});
		expect(actions.viewer.internalFileViewerTarget).toMatchObject({
			path: "/design/images/theme.png",
			deviceId: "device-1",
		});
		expect(open).toHaveBeenCalledTimes(1);
		await act(async () => {
			await actions.dispatch({ action: "sendPrompt", value: "Confirmed" }, true);
		});
		await render({ conversationId: "host" }, false);
		await act(async () => {
			await actions.dispatch({ action: "sendPrompt", value: "Confirmed" }, true);
		});
		expect(urls).toEqual([
			"/api/narrators/creator/file-references/resolve",
			"/api/narrators/creator/file-references/resolve",
			"/api/narrators/designer/messages",
			"/api/narrators/host/messages",
		]);
	} finally {
		await root.dispose();
	}
});

test("discovering the first assignment pins a persisted draft; a new task or assignment starts clean", async () => {
	const storage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
	const root = setupGenUiDom("draft", () => Response.json({ request: question }));
	Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: localStorage });
	try {
		const draft = new CanvasDecision({}, "ordinary");
		draft.persist({ choice: "blue" });
		expect(draft.bind(question)).toBe(true);
		const restored = new CanvasDecision({}, "ordinary");
		expect(restored.restore()).toEqual({ choice: "blue" });
		expect(restored.bind({ ...question, requestId: "later" })).toBe(false);
		expect(restored.bind({ ...question, assignmentVersion: 4 })).toBe(false);
		const task = new CanvasDecision(question, "task");
		task.persist({ choice: "orange" });
		expect(new CanvasDecision(question, "task").restore()).toEqual({ choice: "orange" });
		expect(new CanvasDecision({ ...question, requestId: "later" }, "task").restore()).toBeNull();
		expect(new CanvasDecision({ ...question, assignmentVersion: 4 }, "task").restore()).toBeNull();
	} finally {
		if (storage) Object.defineProperty(globalThis, "sessionStorage", storage);
		else Reflect.deleteProperty(globalThis, "sessionStorage");
		await root.dispose();
	}
});

test("an attention event racing the initial empty read binds the first task before a subsequent task arrives", async () => {
	const initial = Promise.withResolvers<Response>();
	let reads = 0;
	const root = setupGenUiDom("late-open", () => {
		if (++reads === 1) return initial.promise;
		return Response.json({ request: reads === 2 ? question : { ...question, requestId: "newer" } });
	});
	let actions!: ReturnType<typeof useCanvasActions>;
	function App() {
		actions = useCanvasActions("creator", file, version, "late");
		return null;
	}
	try {
		await act(async () => root.render(<App />));
		expect(reads).toBe(1);
		await act(async () => {
			narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" });
			initial.resolve(Response.json({ request: null }));
		});
		expect(reads).toBe(2);
		await act(async () => {
			await actions.dispatch({ action: "submit", fields: { choice: "dark" } });
		});
		expect(actions.status).toBe("decisionChanged");
		expect(reads).toBe(3);
	} finally {
		await root.dispose();
	}
});

test("an ordinary mounted canvas cannot send Q1's draft to Q2; a newly focused task must match both IDs", async () => {
	const posts: string[] = [];
	let current = question;
	const root = setupGenUiDom("focused", (url, init) => {
		if (init.method !== "POST") return Response.json({ request: current });
		posts.push(url);
		return Response.json({
			ok: true,
			requestId: current.requestId,
			status: "answered",
			submissionId: JSON.parse(String(init.body)).submissionId,
			answerMessageId: "done",
		});
	});
	let actions!: ReturnType<typeof useCanvasActions>;
	function App() {
		actions = useCanvasActions("creator", file, version, "focused");
		return null;
	}
	async function render(view: CanvasView) {
		await act(async () =>
			root.render(
				<CanvasViewContext.Provider value={view}>
					<App />
				</CanvasViewContext.Provider>,
			),
		);
	}
	async function submit() {
		await act(async () => {
			await actions.dispatch({ action: "submit", fields: { choice: "blue" } });
		});
		return actions.status;
	}
	try {
		await render({});
		current = { ...question, requestId: "later", assignmentVersion: 4 };
		expect(await submit()).toBe("decisionChanged");
		await render({ requestId: "later", assignmentVersion: 3 });
		expect(await submit()).toBe("decisionChanged");
		expect(posts).toEqual([]);
		await render({ requestId: "later", assignmentVersion: 4 });
		expect(await submit()).toBe("request.answered");
		expect(posts).toEqual(["/api/narrators/asker/gen-ui/requests/later"]);
	} finally {
		await root.dispose();
	}
});
