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
		const prompt = { action: "sendPrompt", value: "Confirmed" };
		expect(actions.messageRoute(prompt.value)).toEqual({ target: "designer", direct: false });
		expect(actions.messageRoute(prompt.value, "host")).toEqual({ target: "host", direct: false });
		await act(async () => {
			await actions.dispatch(prompt);
			await actions.dispatch(prompt, "designer");
		});
		await render({ conversationId: "host" }, false);
		expect(actions.messageRoute(prompt.value)).toEqual({ target: "host", direct: false });
		await act(async () => {
			expect(actions.messageRoute("a".repeat(2001))).toBeNull();
		});
		expect(actions.status).toBe("sendTooLong");
		await act(async () => {
			await actions.dispatch(prompt);
			await actions.dispatch(prompt, "designer"); // A stale confirmation cannot follow a retarget.
			await actions.dispatch(prompt, "host");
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

test("the submission lock and result survive row recycling, scoped to the assignment and conversation", async () => {
	const gate = Promise.withResolvers<Response>();
	let submissionId: string | undefined;
	const posts: string[] = [];
	const root = setupGenUiDom("recycle", (url, init) => {
		if (init.method !== "POST") return Response.json({ request: question });
		posts.push(url);
		submissionId = JSON.parse(String(init.body)).submissionId;
		return gate.promise;
	});
	let actions!: ReturnType<typeof useCanvasActions>;
	function App() {
		actions = useCanvasActions("creator", file, version, "recycle");
		return null;
	}
	const render = async (view: CanvasView) =>
		act(async () =>
			root.render(
				<CanvasViewContext.Provider value={view}>
					<App />
				</CanvasViewContext.Provider>,
			),
		);
	const view = { requestId: question.requestId, assignmentVersion: question.assignmentVersion };
	const submit = { action: "submit", fields: { choice: "red" } };
	try {
		await render(view);
		let pending!: Promise<unknown>;
		await act(async () => {
			pending = actions.dispatch(submit);
		});
		expect(posts).toHaveLength(1);
		await act(async () => root.render(null));
		await render(view);
		expect(actions.status).toBe("sending");
		await act(async () => {
			await actions.dispatch(submit);
			gate.resolve(
				Response.json({
					ok: true,
					status: "answered",
					requestId: question.requestId,
					submissionId,
					answerMessageId: "ok",
				}),
			);
			await pending;
		});
		expect(posts).toHaveLength(1);
		expect(actions.status).toBe("request.answered");
		await act(async () => root.render(null));
		await render({ ...view, assignmentVersion: 4 });
		expect(actions.status).toBeUndefined();
		await render({ ...view, conversationId: "other" });
		expect(actions.status).toBeUndefined();
		await render(view);
		expect(actions.status).toBe("request.answered");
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

test("only a matching canvas event queues a single read behind an empty snapshot and pins the first task", async () => {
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
			const event = { type: "canvas_request_changed", narratorId: "creator", canvasId: "resource" };
			narratorWSManager.dispatchLocalFrame(event);
			narratorWSManager.dispatchLocalFrame(event);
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

test("unrelated attention and other canvas notifications never trigger lookup, including on wait forms", async () => {
	const urls: string[] = [];
	const root = setupGenUiDom("targeted", (url) => {
		urls.push(url);
		return Response.json({ request: null });
	});
	let actions!: ReturnType<typeof useCanvasActions>;
	function App({ wait }: { wait?: string }) {
		actions = useCanvasActions("creator", file, version, "targeted", wait);
		return null;
	}
	const matching = { type: "canvas_request_changed", narratorId: "creator", canvasId: "resource" };
	try {
		await act(async () => root.render(<App />));
		await act(async () => {
			narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" });
			narratorWSManager.dispatchLocalFrame({ ...matching, narratorId: "other" });
			narratorWSManager.dispatchLocalFrame({ ...matching, canvasId: "other" });
		});
		expect(urls).toHaveLength(1);
		await act(async () => narratorWSManager.dispatchLocalFrame(matching));
		expect(urls).toHaveLength(2);
		await act(async () => root.render(<App wait="form" />));
		await act(async () => {
			narratorWSManager.dispatchLocalFrame(matching);
			await actions.dispatch({ action: "submit", fields: { choice: "red" } });
			await actions.dispatch({ action: "sendPrompt", value: "go" }, "creator");
		});
		expect(urls).toHaveLength(2);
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
