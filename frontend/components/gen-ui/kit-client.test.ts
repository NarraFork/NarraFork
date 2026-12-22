import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setToken } from "@frontend/lib/api/client";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import type { GenUiKitRequest } from "@shared/gen-ui-kit";
import type { HumanAttentionItem } from "@shared/human-attention";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
	isSessionKitAttention,
	SessionKitAttention,
} from "../narrator/question/SessionKitAttention";
import { useFormDelivery } from "./form-delivery";
import {
	answerGenUiForm,
	approveKitRequest,
	forgetKitOverview,
	loadKitOverview,
	loadKitRequest,
	loadUiRuntime,
	resetUiRuntimeCachesForTest,
} from "./kit-client";
import { KitNoticeBar } from "./KitNoticeBar";
import { setupGenUiDom } from "./test-dom";

const originalFetch = globalThis.fetch;
const saved = new Map<string, PropertyDescriptor | undefined>();
let requests: Array<{ url: string; method: string; token: string | null }>;
/** What the stand-in server answers for the kit overview and bundle. */
let server: {
	overview?: () => Response | Promise<Response>;
	bundle?: () => Response | Promise<Response>;
	form?: (init: RequestInit) => Response | Promise<Response>;
};

function putGlobal(key: string, value: unknown) {
	if (!saved.has(key)) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const count = (fragment: string) => requests.filter((r) => r.url.includes(fragment)).length;
const signal = () => new AbortController().signal;
const kitOverview = (hash?: string) =>
	Response.json({
		status: hash
			? { state: "ready", components: ["Pill"], hash }
			: { state: "builtin", components: [] },
		request: null,
	});

beforeEach(() => {
	const { window } = parseHTML("<html><head></head><body></body></html>");
	const storage = new Map([["narrafork_token", "private-login-token"]]);
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		localStorage: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
		},
	}))
		putGlobal(key, value);
	resetUiRuntimeCachesForTest();
	requests = [];
	server = {};
	globalThis.fetch = (async (input, init) => {
		const url = String(input);
		requests.push({
			url,
			method: init?.method ?? "GET",
			token: new Headers(init?.headers).get("Authorization"),
		});
		if (url.includes("/gen-ui/form/"))
			return server.form?.(init ?? {}) ?? Response.json({ ok: true });
		if (url.endsWith("/gen-ui/kit/bundle"))
			return (
				server.bundle?.() ??
				Response.json({ js: "kitRuntime()", css: ".k{}", hash: "h1", components: ["Pill"] })
			);
		if (url.endsWith("/gen-ui/kit/approve"))
			return Response.json({ status: { state: "builtin", components: [] }, request: null });
		if (url.endsWith("/gen-ui/kit")) return server.overview?.() ?? kitOverview();
		return new Response(url.endsWith(".js") ? "builtinRuntime()" : ".b{}");
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = originalFetch;
	for (const [key, descriptor] of saved) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	saved.clear();
});

describe("the receipt for a waiting form", () => {
	const answer = { status: "submitted", message: "Details", fields: { size: "M" } } as const;

	test("requires a positive acknowledgement, with no automatic retry or other endpoint", async () => {
		let body: BodyInit | null | undefined;
		server.form = (init) => {
			body = init.body;
			return Response.json({ code: "UI_FORM_NOT_WAITING" }, { status: 409 });
		};
		const send = () => answerGenUiForm("n/1", "tool/1", answer, undefined, "row");
		expect(await send()).toBe("not-waiting");
		expect(requests).toEqual([
			{
				url: "/api/narrators/n%2F1/gen-ui/form/tool%2F1?toolCallId=row",
				method: "POST",
				token: "Bearer private-login-token",
			},
		]);
		expect(body).toBe(JSON.stringify(answer));
		for (const receipt of [null, {}, { ok: false }, { ok: "true" }]) {
			server.form = () => Response.json(receipt);
			await expect(send()).rejects.toThrow("Invalid form acknowledgement");
		}
		server.form = () => new Response("Unavailable", { status: 503 });
		await expect(send()).rejects.toThrow("503");
		server.form = undefined;
		expect(await send()).toBe("answered");
		expect(count("/gen-ui/form/")).toBe(7);
		expect(requests).toHaveLength(7);
	});

	test("one outstanding answer per credential, narrator and call, including close", async () => {
		const gate = Promise.withResolvers<Response>();
		server.form = () => gate.promise;
		const close = () => answerGenUiForm("n1", "tool", { status: "closed" }, undefined, "row");
		const first = answerGenUiForm("n1", "tool", answer, undefined, "row");
		expect(await close()).toBe("duplicate");
		server.form = undefined;
		expect(await answerGenUiForm("n2", "tool", answer, undefined, "row")).toBe("answered");
		expect(await answerGenUiForm("n1", "other", answer, undefined, "row")).toBe("answered");
		gate.resolve(Response.json({ ok: true }));
		expect(await first).toBe("answered");
		expect(await close()).toBe("duplicate");
		expect(requests).toHaveLength(3);
		setToken("next-account");
		expect(await close()).toBe("answered");
	});

	test("the same tool use on different rows has independent locks and encoded targets", async () => {
		const gate = Promise.withResolvers<Response>();
		server.form = () => gate.promise;
		const first = answerGenUiForm("n", "use", answer, undefined, "row/1&arg");
		expect(await answerGenUiForm("n", "use", { status: "closed" }, undefined, "row/1&arg")).toBe(
			"duplicate",
		);
		server.form = undefined;
		expect(await answerGenUiForm("n", "use", { status: "closed" }, undefined, "row 2")).toBe(
			"answered",
		);
		gate.resolve(Response.json({ ok: true }));
		expect(await first).toBe("answered");
		expect(requests.map(({ url }) => url)).toEqual([
			"/api/narrators/n/gen-ui/form/use?toolCallId=row%2F1%26arg",
			"/api/narrators/n/gen-ui/form/use?toolCallId=row%202",
		]);
	});

	test("a late acknowledgement cannot outlive its frame or credentials", async () => {
		const controller = new AbortController();
		setToken("first-account");
		for (const action of ["abort", "login", "storage"]) {
			const gate = Promise.withResolvers<Response>();
			let observed: AbortSignal | null | undefined;
			server.form = (init) => {
				observed = init.signal;
				return gate.promise;
			};
			const signal = action === "abort" ? controller.signal : undefined;
			const pending = answerGenUiForm("n", "tool", answer, signal, "row");
			if (action === "abort") controller.abort();
			if (action === "login") setToken("second-account");
			if (action === "storage") localStorage.setItem("narrafork_token", "before-storage-event");
			else expect(observed?.aborted).toBe(true);
			gate.resolve(Response.json({ ok: true }));
			await expect(pending).rejects.toThrow();
		}
		await expect(answerGenUiForm("n", "tool", answer, controller.signal, "row")).rejects.toThrow();
		await expect(answerGenUiForm("n", "tool", answer, undefined, "")).rejects.toThrow("Missing");
		expect(requests).toHaveLength(3);
	});
});

describe("the frame that owns a form answer", () => {
	let root: Root;
	let delivery: ReturnType<typeof useFormDelivery>;
	let received: string[];
	const data = { value: "untrusted", message: "Selected", fields: { size: "M" } };
	function Probe({ id, row }: { id: string; row?: string }) {
		delivery = useFormDelivery({
			narratorId: "n1",
			formToolUseId: id,
			toolCallId: row ?? id,
			documentKey: "builtin",
			onSubmitted: () => received.push(row ?? id),
		});
		return null;
	}
	const show = (id: string, row?: string) =>
		act(async () => root.render(createElement(Probe, { id, row })));
	beforeEach(() => {
		putGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		putGlobal("HTMLElement", window.HTMLElement);
		root = createRoot(document.createElement("div"));
		received = [];
	});
	afterEach(async () => {
		await act(async () => root.unmount());
	});

	test("bad data and conflicts stay in the frame; an explicit retry is acknowledged once", async () => {
		await show("retry");
		await act(async () => {
			expect(delivery.prepareForm({ value: "not a chat message" })).toBeNull();
		});
		expect(delivery.formFailed).toBe(true);
		expect(requests).toHaveLength(0);
		server.form = () => new Response(null, { status: 409 });
		await act(async () => {
			const answer = delivery.prepareForm(data);
			expect(JSON.parse(answer?.text ?? "null")).toEqual({
				message: "Selected",
				fields: { size: "M" },
			});
			answer?.submit();
			answer?.submit();
		});
		expect(delivery.formFailed).toBe(true);
		expect(received).toEqual([]);
		expect(requests).toHaveLength(1);
		server.form = undefined;
		await act(async () => delivery.prepareForm(data)?.submit());
		expect(received).toEqual(["retry"]);
		expect(delivery.formFailed).toBe(false);
		expect(delivery.prepareForm(data)).toBeNull();
		expect(requests).toHaveLength(2);
	});

	test("an explicit close beats delayed confirmation and blocks all repeat gestures", async () => {
		await show("close");
		const fields = { reason: "x".repeat(2000), last: "also confirmed" };
		const pending = delivery.prepareForm({ ...data, fields });
		expect(JSON.parse(pending?.text ?? "null")).toEqual({ message: data.message, fields });
		const gate = Promise.withResolvers<Response>();
		server.form = () => gate.promise;
		await act(async () => delivery.closeForm());
		expect(delivery.status).toBe("pending");
		pending?.submit();
		expect(delivery.prepareForm(data)).toBeNull();
		await act(async () => gate.resolve(Response.json({ ok: true })));
		expect(delivery.status).toBe("answered");
		pending?.submit();
		delivery.closeForm();
		expect(delivery.prepareForm({})).toBeNull();
		expect(delivery.formFailed).toBe(false);
		expect(received).toEqual(["close"]);
		expect(requests).toHaveLength(1);
	});

	test("a token change before the storage event blocks both actions on the mounted row", async () => {
		await show("before-login");
		const prepared = delivery.prepareForm(data);
		localStorage.setItem("narrafork_token", "replacement");
		delivery.closeForm();
		prepared?.submit();
		expect(delivery.prepareForm(data)).toBeNull();
		expect(requests).toHaveLength(0);
	});

	test("changing just the row detaches pending confirmations, receipts and success state", async () => {
		await show("reused", "old");
		const confirmation = delivery.prepareForm(data);
		const staleClose = delivery.closeForm;
		await show("reused", "inflight");
		confirmation?.submit();
		staleClose();
		expect(requests).toHaveLength(0);
		const gate = Promise.withResolvers<Response>();
		server.form = () => gate.promise;
		await act(async () => delivery.prepareForm(data)?.submit());
		await show("reused", "new");
		await act(async () => gate.resolve(Response.json({ ok: true })));
		expect(received).toEqual([]);
		server.form = undefined;
		await act(async () => delivery.prepareForm(data)?.submit());
		await show("reused", "another");
		await act(async () => delivery.prepareForm(data)?.submit());
		expect(received).toEqual(["new", "another"]);
		expect(requests.map(({ url }) => url)).toEqual([
			"/api/narrators/n1/gen-ui/form/reused?toolCallId=inflight",
			"/api/narrators/n1/gen-ui/form/reused?toolCallId=new",
			"/api/narrators/n1/gen-ui/form/reused?toolCallId=another",
		]);
	});

	test("a confirmation and a late response cannot follow a change of call or unmount", async () => {
		await show("first");
		const confirmation = delivery.prepareForm(data);
		await show("next");
		confirmation?.submit();
		expect(requests).toHaveLength(0);
		for (const action of ["replace", "unmount"]) {
			const gate = Promise.withResolvers<Response>();
			let signal: AbortSignal | null | undefined;
			server.form = (init) => {
				signal = init.signal;
				return gate.promise;
			};
			await act(async () => delivery.prepareForm(data)?.submit());
			expect(signal?.aborted).toBe(false);
			if (action === "replace") await show("last");
			else await act(async () => root.render(null));
			expect(signal?.aborted).toBe(true);
			await act(async () => gate.resolve(Response.json({ ok: true })));
		}
		expect(received).toEqual([]);
		expect(requests).toHaveLength(2);
	});
});

describe("which runtime a card renders with", () => {
	test("no project kit: the built-in runtime, fetched once for every card on the page", async () => {
		const [first, second] = await Promise.all([
			loadUiRuntime("n1", signal()),
			loadUiRuntime("n1", signal()),
		]);
		expect(first).toEqual({
			runtimeJs: "builtinRuntime()",
			runtimeCss: ".b{}",
			kit: false,
			id: "builtin",
		});
		expect(second).toBe(first);
		expect(count("vendor.js")).toBe(1);
		expect(count("vendor.css")).toBe(1);
		// Both cards asked about the kit at the same moment: one request.
		expect(count("/gen-ui/kit")).toBe(1);
		// The static runtime never carries the login token.
		expect(requests.find((r) => r.url.includes("vendor.js"))?.token).toBeNull();
	});

	test("a built kit is loaded once per build and identified by its hash", async () => {
		server.overview = () => kitOverview("h1");
		const first = await loadUiRuntime("n1", signal());
		const second = await loadUiRuntime("n1", signal());
		expect(first).toEqual({
			runtimeJs: "kitRuntime()",
			runtimeCss: ".k{}",
			kit: true,
			id: "kit:h1",
		});
		expect(second).toBe(first);
		expect(count("/kit/bundle")).toBe(1);
		expect(count("vendor.js")).toBe(0);
		expect(requests.find((r) => r.url.endsWith("/kit/bundle"))?.token).toBe(
			"Bearer private-login-token",
		);
	});

	test("a new account must fetch its own overview and bundle even for the same build", async () => {
		server.overview = () => kitOverview("h1");
		expect((await loadUiRuntime("n1", signal())).runtimeJs).toBe("kitRuntime()");
		setToken("other-account");
		server.bundle = () => Response.json({ hash: "h1", js: "otherRuntime()", css: "" });
		expect((await loadUiRuntime("n1", signal())).runtimeJs).toBe("otherRuntime()");
		expect(requests.map(({ token }) => token)).toEqual([
			"Bearer private-login-token",
			"Bearer private-login-token",
			"Bearer other-account",
			"Bearer other-account",
		]);
		forgetKitOverview("n1");
		await loadUiRuntime("n1", signal());
		expect(requests).toHaveLength(5);
		expect(count("/kit/bundle")).toBe(2);
	});

	test("an old overview cannot trigger a bundle fetch or a fallback after switching accounts", async () => {
		const gate = Promise.withResolvers<Response>();
		server.overview = () => gate.promise;
		const stale = loadUiRuntime("n1", signal());
		const direct = loadKitOverview("n1", signal());
		setToken("other-account");
		gate.resolve(kitOverview("h1"));
		for (const result of await Promise.allSettled([stale, direct])) {
			expect(result.status).toBe("rejected");
			if (result.status === "rejected") expect(result.reason.message).toBe("Session changed");
		}
		expect(requests).toHaveLength(1);
		expect(count("/kit/bundle")).toBe(0);
		expect(count("vendor.js")).toBe(0);
	});

	test("a late bundle cannot cross a credential change even before its storage event", async () => {
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<Response>();
		server.overview = () => kitOverview("h1");
		server.bundle = () => {
			started.resolve();
			return gate.promise;
		};
		const stale = loadUiRuntime("n1", signal());
		await started.promise;
		localStorage.setItem("narrafork_token", "next");
		gate.resolve(Response.json({ hash: "h1", js: "old()", css: "" }));
		await expect(stale).rejects.toThrow("Session changed");
		const builtin = loadUiRuntime("n1", signal(), "builtin");
		setToken("next-again");
		await expect(builtin).rejects.toThrow("Session changed");
	});

	test("UI recorded as drawn with built-in components keeps them after a kit appears", async () => {
		server.overview = () => kitOverview("h1");
		const runtime = await loadUiRuntime("n1", signal(), "builtin");
		expect(runtime.id).toBe("builtin");
		// The workspace's current kit is not even consulted.
		expect(count("/gen-ui/kit")).toBe(0);
		// Recorded as project UI, or still streaming: the current kit.
		expect((await loadUiRuntime("n1", signal(), "project")).id).toBe("kit:h1");
		expect((await loadUiRuntime("n1", signal())).id).toBe("kit:h1");
	});

	test("a reader who cannot see kit state falls back to the built-in runtime", async () => {
		server.overview = () => Response.json({ error: "forbidden" }, { status: 403 });
		expect((await loadUiRuntime("n1", signal())).id).toBe("builtin");
	});

	test("a kit that exists but fails to load is an error, not a silent switch of components", async () => {
		server.overview = () => kitOverview("h1");
		server.bundle = () =>
			Response.json({ error: "Component kit bundle is missing" }, { status: 404 });
		await expect(loadUiRuntime("n1", signal())).rejects.toThrow("Component kit bundle is missing");
		expect(count("vendor.js")).toBe(0);
		// The failure is not cached: the next card tries again and succeeds.
		server.bundle = undefined;
		expect((await loadUiRuntime("n1", signal())).id).toBe("kit:h1");
		expect(count("/kit/bundle")).toBe(2);
	});

	test("a card that goes away stops waiting without poisoning the shared fetch", async () => {
		const controller = new AbortController();
		const abandoned = loadUiRuntime("n1", controller.signal);
		controller.abort(new Error("unmounted"));
		await expect(abandoned).rejects.toThrow("unmounted");
		expect((await loadUiRuntime("n1", signal())).id).toBe("builtin");
		expect(count("vendor.js")).toBe(1);
	});
});

describe("kit confirmation in the session queue", () => {
	const request: GenUiKitRequest = {
		id: "req-1",
		kind: "update",
		state: "pending",
		reason: "stale",
		createdAt: "2026-01-01T00:00:00.000Z",
	};
	const item: HumanAttentionItem = {
		id: `kit:${request.id}`,
		kind: "permission",
		source: "permission",
		requestId: request.id,
		toolName: "GenUI",
		toolCallId: "row",
		narratorId: "n1",
		narratorTitle: null,
		parentNarratorId: null,
		rootNarratorId: null,
		createdAt: request.createdAt,
		blocking: false,
		canAct: true,
		summary: "",
	};
	const overview = (current: GenUiKitRequest | null) =>
		Response.json({ status: { state: "stale", components: [] }, request: current });
	const buttons = () => [...document.querySelectorAll("button")];
	let dom: ReturnType<typeof setupGenUiDom>;
	let client: QueryClient;
	let changes: (boolean | "saved")[];
	let calls: { url: string; body?: unknown }[];
	let post: () => Response | Promise<Response>;
	let current: GenUiKitRequest | null;
	beforeEach(() => {
		client = new QueryClient();
		changes = [];
		calls = [];
		current = request;
		post = () => Response.json({ dismissed: true });
		dom = setupGenUiDom("viewer", (url, init) => {
			calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
			return init.method === "POST" ? post() : overview(current);
		});
	});
	afterEach(async () => {
		await dom.dispose();
		client.clear();
	});
	const show = async (row: HumanAttentionItem = item, companion = false) =>
		act(async () =>
			dom.render(
				createElement(
					QueryClientProvider,
					{ client },
					createElement(SessionKitAttention, {
						item: row,
						onDecided: () => changes.push("saved"),
						onBusyChange: (busy) => changes.push(busy),
					}),
					companion &&
						createElement(KitNoticeBar, {
							narratorId: item.narratorId,
							notice: { state: "unbuilt", request: { ...request, kind: "build" } },
						}),
				),
			),
		);
	test("only an actionable kit row reads the authoritative prompt, never a bundle", async () => {
		expect(isSessionKitAttention({ ...item, id: "permission:req-1" })).toBe(false);
		expect(isSessionKitAttention(item)).toBe(true);
		for (const bad of [
			{ canAct: false },
			{ id: "kit:wrong" },
			{ toolName: "AskUserQuestion" },
			{ id: "permission:req-1" },
		])
			await show({ ...item, ...bad });
		expect(calls).toEqual([]);
		await show();
		expect(calls.map((call) => call.url)).toEqual(["/api/narrators/n1/gen-ui/kit"]);
		expect(document.body.textContent).toContain("genUi.kit.updatePrompt");
		await act(async () => buttons()[1]?.click());
		expect(calls.at(-1)).toEqual({
			url: "/api/narrators/n1/gen-ui/kit/dismiss",
			body: { requestId: request.id },
		});
		expect(changes).toEqual([true, "saved", false]);
		expect(buttons()).toHaveLength(0);
	});
	test("hidden panels do not load kit details, and a new projection rechecks a stale workspace", async () => {
		Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
		await show();
		expect(calls).toEqual([]);
		current = null;
		expect(await loadKitRequest("n1", request.id, signal())).toBeNull();
		current = request;
		await act(async () => {
			Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
			document.dispatchEvent(new window.Event("visibilitychange"));
		});
		expect(calls).toHaveLength(2);
		expect(buttons()).toHaveLength(2);
	});
	test("inline and queue share a lock, read, and approval receipt", async () => {
		const gate = Promise.withResolvers<Response>();
		post = () => gate.promise;
		await show(item, true);
		expect(buttons()).toHaveLength(4);
		await act(async () => {
			const [approve, , , decline] = buttons();
			approve?.click();
			decline?.click();
		});
		expect(calls.map((call) => call.url)).toEqual([
			"/api/narrators/n1/gen-ui/kit",
			"/api/narrators/n1/gen-ui/kit/approve",
		]);
		expect(changes).toEqual([true]);
		await act(async () => gate.resolve(overview({ ...request, state: "approved" })));
		expect(buttons()).toHaveLength(0);
		expect(changes).toEqual([true, "saved", false]);
		expect(document.querySelectorAll('[role="status"]')).toHaveLength(2);
	});
	test("a queue unmount during approval keeps its lock until the original receipt", async () => {
		const gate = Promise.withResolvers<Response>();
		post = () => gate.promise;
		await show();
		await act(async () => buttons()[0]?.click());
		await act(async () => dom.render(null));
		expect(changes).toEqual([true]);
		await act(async () => gate.resolve(overview({ ...request, state: "approved" })));
		expect(changes).toEqual([true, "saved", false]);
		expect(calls.filter((c) => c.body)).toHaveLength(1);
	});
	test("an unconfirmed response only offers a GET, and a remote decision never reports local success", async () => {
		post = () => overview(null);
		await show(item, true);
		await act(async () => buttons()[0]?.click());
		expect(changes).toEqual([true, false]);
		expect(document.querySelectorAll('[role="alert"]')).toHaveLength(2);
		await act(async () => buttons()[0]?.click());
		expect(buttons()).toHaveLength(4);
		current = null;
		await act(async () =>
			narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" }),
		);
		expect(buttons()).toHaveLength(0);
		expect(calls.filter((c) => c.body)).toHaveLength(1);
		expect(changes).toEqual([true, false]);
	});
	test("a reader without edit access sees a plain note, no error or retry, until access changes", async () => {
		let denied = true;
		await dom.dispose();
		dom = setupGenUiDom("viewer", (url) => {
			calls.push({ url });
			return denied ? Response.json({ error: "Forbidden" }, { status: 403 }) : overview(current);
		});
		await show(item);
		expect(document.body.textContent).toContain("genUi.kit.denied");
		expect(document.querySelector('[role="alert"]')).toBeNull();
		expect(buttons()).toHaveLength(0);
		const frame = (type: string) =>
			act(async () => narratorWSManager.dispatchLocalFrame({ type, narratorId: "n1" }));
		await frame("human_attention_changed");
		expect(calls).toHaveLength(1);
		denied = false;
		await frame("narrator_access_changed");
		expect(buttons()).toHaveLength(2);
	});
	test("workspace switches and account changes cannot reuse the pending controls", async () => {
		await show();
		current = { ...request, id: "another-workspace" };
		const switched = () =>
			act(async () =>
				narratorWSManager.dispatchLocalFrame({
					type: "workspace_context_changed",
					narratorId: "n1",
				}),
			);
		await switched();
		expect(buttons()).toHaveLength(0);
		current = request;
		await switched();
		expect(buttons()).toHaveLength(2);
		const previous = buttons()[0];
		await act(async () => {
			setToken("another-token");
			previous?.click();
		});
		expect(buttons()).toHaveLength(0);
		expect(calls.filter((c) => c.body)).toHaveLength(0);
		expect(changes).toEqual([]);
	});
});

describe("kit overview", () => {
	test("a new kit_build rechecks a cached preview, batching cards and matching only the live ID", async () => {
		expect((await loadKitOverview("n1", signal())).request).toBeNull();
		const request: GenUiKitRequest = {
			id: "new",
			kind: "build",
			state: "pending",
			reason: "unbuilt",
			createdAt: "2026-01-01T00:00:00.000Z",
		};
		server.overview = () =>
			Response.json({ status: { state: "unbuilt", components: [] }, request });
		const read = (id: string) => loadKitRequest("n1", id, signal());
		const old = Array.from({ length: 20 }, (_, i) => read(`old-${i}`));
		expect(await Promise.all([read("new"), read("new")])).toEqual([request, request]);
		expect(await Promise.all(old)).toEqual(Array(20).fill(null));
		expect(await read("new")).toEqual(request);
		expect(await read("old-3")).toBeNull();
		expect((await loadKitOverview("n1", signal())).request).toEqual(request);
		expect(count("/gen-ui/kit")).toBe(2);
		request.id = "next";
		expect(await read("next")).toEqual(request);
		expect(count("/gen-ui/kit")).toBe(3);
	});

	test("a slow preview lookup cannot hide a new request or overwrite its result", async () => {
		const gate = Promise.withResolvers<Response>();
		server.overview = () => gate.promise;
		const preview = loadKitOverview("n1", signal());
		const request: GenUiKitRequest = {
			id: "fresh",
			kind: "update",
			state: "approved",
			reason: "stale",
			createdAt: "2026-01-01T00:00:00.000Z",
		};
		server.overview = () => Response.json({ status: { state: "stale", components: [] }, request });
		expect(await loadKitRequest("n1", request.id, signal())).toEqual(request);
		gate.resolve(kitOverview());
		expect((await preview).request).toBeNull();
		expect((await loadKitOverview("n1", signal())).request).toEqual(request);
		expect(count("/gen-ui/kit")).toBe(2);
	});

	test("cancelled or signed-out cards do not start a batched refresh", async () => {
		const controller = new AbortController();
		const cancelled = loadKitRequest("n1", "req", controller.signal);
		controller.abort(new Error("unmounted"));
		await expect(cancelled).rejects.toThrow("unmounted");
		const stale = loadKitRequest("n1", "req", signal());
		setToken("another-account");
		await expect(stale).rejects.toThrow("Session changed");
		expect(requests).toHaveLength(0);
	});

	test("is shared briefly and refreshed after the user acts on a request", async () => {
		await loadKitOverview("n1", signal());
		await loadKitOverview("n1", signal());
		expect(count("/gen-ui/kit")).toBe(1);
		// Another conversation is another answer.
		await loadKitOverview("n2", signal());
		expect(requests.filter((r) => r.url.endsWith("/n2/gen-ui/kit")).length).toBe(1);
		await approveKitRequest("n1", "req-1");
		await loadKitOverview("n1", signal());
		expect(requests.filter((r) => r.url.endsWith("/n1/gen-ui/kit")).length).toBe(2);
		forgetKitOverview("n1");
		await loadKitOverview("n1", signal());
		expect(requests.filter((r) => r.url.endsWith("/n1/gen-ui/kit")).length).toBe(3);
	});

	test("a failed read is not remembered", async () => {
		server.overview = () => new Response("<html>bad gateway</html>", { status: 502 });
		// Proxy HTML is never shown to the reader.
		await expect(loadKitOverview("n1", signal())).rejects.toThrow(
			"Component kit request failed (502)",
		);
		server.overview = undefined;
		expect((await loadKitOverview("n1", signal())).status.state).toBe("builtin");
	});
});
