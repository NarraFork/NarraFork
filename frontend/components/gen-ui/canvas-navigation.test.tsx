import { expect, mock, test } from "bun:test";
import { canvasHref } from "@shared/canvas";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { act, StrictMode } from "react";
import {
	type CanvasHost,
	CanvasRouteContext,
	useCanvasHost,
	useOpenCanvas,
	useViewConversation,
} from "./canvas-navigation";
import { setupGenUiDom } from "./test-dom";

const link = {
	narratorId: "creator",
	toolUseId: "provider/1",
	toolCallId: "call1",
	targetNarratorId: "designer",
};

test("an ID-only launch without an active conversation resolves the current source before opening", async () => {
	const requests: string[] = [];
	const canvasId = "published";
	const root = setupGenUiDom("reader", (url) => {
		requests.push(url);
		return Response.json({ canvas: { ...link, canvasId } });
	});
	const host = { narratorId: link.narratorId, open: mock(() => {}), focus: mock(() => {}) };
	let launch!: ReturnType<typeof useOpenCanvas>;
	function Actions() {
		useCanvasHost(host);
		launch = useOpenCanvas();
		return null;
	}
	try {
		await act(async () => root.render(<Actions />));
		await act(async () => launch({ canvasId }));
		expect(requests).toEqual(["/api/artifacts/published/canvas"]);
		expect(host.open).toHaveBeenCalledTimes(1);
		expect(host.open).toHaveBeenCalledWith(
			{ canvasId, targetNarratorId: undefined, requestId: undefined, assignmentVersion: undefined },
			undefined,
		);
	} finally {
		await root.dispose();
	}
});

test("global task routes once to its conversation and then reuses its mounted host", async () => {
	const root = setupGenUiDom("task-reader", () => {
		throw new Error("Unexpected request");
	});
	const rootRoute = createRootRoute();
	const sessionRoute = createRoute({
		getParentRoute: () => rootRoute,
		path: "/narrators/$narratorId",
	});
	const router = createRouter({
		routeTree: rootRoute.addChildren([sessionRoute]),
		history: createMemoryHistory(),
	});
	const requester = { narratorId: "requester", open: mock(() => {}), focus: mock(() => {}) };
	const creator = { narratorId: "creator", open: mock(() => {}), focus: mock(() => {}) };
	let open!: ReturnType<typeof useOpenCanvas>;
	let view!: ReturnType<typeof useViewConversation>;
	function GlobalActions() {
		open = useOpenCanvas();
		view = useViewConversation();
		return null;
	}
	function Register({ host }: { host: CanvasHost }) {
		useCanvasHost(host);
		return null;
	}
	async function render(href?: string, mounted = false) {
		await act(async () =>
			root.render(
				<StrictMode>
					<RouterContextProvider router={router}>
						<GlobalActions />
						<CanvasRouteContext.Provider value={href ? { narratorId: "requester", href } : null}>
							<Register host={creator} />
							{mounted && <Register host={requester} />}
						</CanvasRouteContext.Provider>
					</RouterContextProvider>
				</StrictMode>,
			),
		);
	}
	try {
		await router.load();
		await render();
		const options = { conversationId: requester.narratorId };
		open(link, { ...options, background: true });
		open(link, { ...options, targetNarratorId: "../unauthorized" });
		expect(router.history.location.href).toBe("/");
		await act(async () => open(link, options));
		const location = new URL(router.history.location.href, "https://test.invalid");
		expect(location.pathname).toBe("/narrators/requester");
		expect(location.searchParams.get("canvas")).toBe(canvasHref(link));
		await render(canvasHref(link), true);
		expect(requester.open).toHaveBeenCalledTimes(1);
		expect(requester.open).toHaveBeenCalledWith(link);
		expect(router.history.location.href).not.toContain("canvas=");
		await render(undefined, true);
		open(link, options);
		expect(requester.open).toHaveBeenCalledTimes(2);
		view(requester.narratorId);
		expect(requester.focus).toHaveBeenCalledTimes(1);
		expect(creator.open).not.toHaveBeenCalled();
		expect(creator.focus).not.toHaveBeenCalled();
		await render();
		await act(async () => open(link, options));
		expect(router.history.location.href).toContain("canvas=");
		expect(requester.open).toHaveBeenCalledTimes(2);

		const decision = { requestId: "question", assignmentVersion: 7, targetNarratorId: "child" };
		const canvasId = "stable";
		await act(async () => open({ ...link, canvasId }, { ...options, ...decision }));
		const stable = new URL(router.history.location.href, "https://test.invalid");
		const href = canvasHref({ canvasId, ...decision });
		expect(stable.searchParams.get("canvas")).toBe(href);
		expect(href).not.toContain(link.toolCallId);
		await render(href, true);
		expect(requester.open).toHaveBeenLastCalledWith({ canvasId, ...decision });
		expect(requester.open).toHaveBeenCalledTimes(3);
		expect(router.history.location.href).not.toContain("canvas=");
		open({ canvasId }, { ...options, assignmentVersion: 2 });
		open({ canvasId }, { ...options, requestId: "orphan" });
		expect(requester.open).toHaveBeenCalledTimes(3);
	} finally {
		await root.dispose();
		router.history.destroy();
	}
});
