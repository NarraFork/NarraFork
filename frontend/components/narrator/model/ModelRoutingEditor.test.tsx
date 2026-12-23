import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { DEFAULT_ROUTING_RULE, type RoutingView } from "@shared/model-routing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { confirmAuthUser, getAuthSnapshot, setToken } from "../../../lib/api/client";
import common from "../../../locales/zh-CN/common.json";
import narrator from "../../../locales/zh-CN/narrator.json";
import settings from "../../../locales/zh-CN/settings.json";

const { window } = parseHTML("<html><head></head><body></body></html>");
// Floating UI reads the viewport and document scroll offsets when the model picker opens.
Object.defineProperties(window.document.documentElement, {
	clientWidth: { value: 960 },
	clientHeight: { value: 720 },
	scrollLeft: { value: 0 },
	scrollTop: { value: 0 },
});
const proto = window.HTMLElement.prototype;
for (const key of ["offsetWidth", "offsetHeight"]) {
	const descriptor = Object.getOwnPropertyDescriptor(proto, key);
	Object.defineProperty(proto, key, { configurable: true, value: 0 });
	afterAll(() => {
		if (descriptor) Object.defineProperty(proto, key, descriptor);
		else Reflect.deleteProperty(proto, key);
	});
}
const storage = new Map<string, string>();
const globals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
	window,
	document: window.document,
	navigator: window.navigator,
	Document: window.Document,
	HTMLElement: window.HTMLElement,
	HTMLInputElement: window.HTMLInputElement,
	Element: window.Element,
	Node: window.Node,
	Event: window.Event,
	MutationObserver: window.MutationObserver,
	ShadowRoot: class {},
	scrollX: 0,
	scrollY: 0,
	innerWidth: 960,
	innerHeight: 720,
	matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
	getComputedStyle: () => ({ getPropertyValue: () => "", direction: "ltr", overflow: "visible" }),
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(callback, 0),
	cancelAnimationFrame: (timer: Timer) => clearTimeout(timer),
	localStorage: {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => storage.set(key, value),
		removeItem: (key: string) => storage.delete(key),
	},
	IS_REACT_ACT_ENVIRONMENT: true,
})) {
	globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
afterAll(() => {
	for (const [key, descriptor] of globals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
});
const { createRoot } = await import("react-dom/client");
const { MantineProvider } = await import("@mantine/core");
const { ModelRoutingEditor } = await import("./ModelRoutingEditor");
const { ModelsSection } = await import("../../settings/ModelsSection");
const { useInstanceSettings } = await import("../../../hooks/useInstanceSettings");
const i18n = createInstance();
await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { common, narrator, settings } } });
const { routing: r } = settings;
const originalFetch = globalThis.fetch;
const endpoint = "/api/model-catalog/routing";
const query = { modelId: "sample", stickyProvider: "alpha" };
const sources = [
	{
		value: "alpha:upstream:v1",
		provider: "alpha",
		available: true,
		subscription: false,
		referencePrice: 1,
	},
	{ value: "beta:s", provider: "beta", available: true, subscription: true, referencePrice: 4 },
	{ value: "offline:s", provider: "offline", available: false, subscription: true },
];
let root: Root;
let qc: QueryClient;
let view: RoutingView;
let reads: string[];
let writes: { url: string; method?: string; body: unknown }[];
let failSave: boolean;
let closed: boolean;
const grantUrl = `${endpoint}/grant`;
const grantSelector = `input[aria-label="${r.grant.label}"]`;
let grantEnabled: boolean;
let grantReadError: boolean;
beforeEach(() => {
	grantEnabled = false;
	grantReadError = false;
	confirmAuthUser(setToken("session"), "user");
	root = createRoot(document.body.appendChild(document.createElement("div")));
	qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
	qc.setQueryData(["auth", "me"], { id: "user", role: "admin" });
	qc.setQueryData(["settings"], { agent: { defaultModel: "alpha:upstream:v1" } });
	qc.setQueryData(["settings", "auto-models", getAuthSnapshot().generation], {
		models: [{ value: "auto:sample", name: "Sample", sources }],
	});
	closed = false;
	failSave = false;
	reads = [];
	writes = [];
	view = {
		modelId: query.modelId,
		revision: "v1",
		defaultRule: DEFAULT_ROUTING_RULE,
		sources,
		overrides: [],
		decision: { value: sources[0].value, reason: "sticky" },
		canUndo: false,
	};
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer session");
		if (init?.body) {
			writes.push({ url, method: init.method, body: JSON.parse(String(init.body)) });
			if (failSave) return Response.json({ error: "Conflict" }, { status: 409 });
			if (url === grantUrl) grantEnabled = JSON.parse(String(init.body)).enabled;
		} else reads.push(url);
		if (url === grantUrl) {
			if (grantReadError) return Response.json({ error: "Offline" }, { status: 503 });
			return Response.json({ enabled: grantEnabled });
		}
		return Response.json(view);
	}) as typeof fetch;
});
afterEach(async () => {
	await act(async () => root.unmount());
	qc.clear();
	document.body.replaceChildren();
	globalThis.fetch = originalFetch;
});

async function settle() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}
async function render(
	node: ReactNode = (
		<ModelRoutingEditor
			{...query}
			onClose={() => {
				closed = true;
			}}
		/>
	),
) {
	await act(async () =>
		root.render(
			<QueryClientProvider client={qc}>
				<I18nextProvider i18n={i18n}>
					<MantineProvider env="test" withCssVariables={false}>
						{node}
					</MantineProvider>
				</I18nextProvider>
			</QueryClientProvider>,
		),
	);
	await settle();
}
function button(label: string) {
	const element = [...document.querySelectorAll("button")].find(
		(item) => item.textContent === label || item.getAttribute("aria-label") === label,
	);
	if (!element) throw new Error(`Missing ${label}: ${document.body.textContent}`);
	return element;
}
async function click(label: string) {
	await act(async () => button(label).click());
	await settle();
}
async function select(selector: string) {
	const input = document.querySelector<HTMLInputElement>(selector);
	if (!input) throw new Error(`Missing ${selector}: ${document.body.textContent}`);
	// linkedom does not implement the browser's native checked toggle.
	await act(async () => {
		input.checked = !input.checked;
		input.click();
	});
}

test("smart factors preview locally; saving and undoing affect exactly the displayed model", async () => {
	await render();
	expect(reads).toEqual([`${endpoint}?modelId=sample&stickyProvider=alpha`]);
	expect(document.body.textContent).toContain(r.reason.sticky);
	await select('input[value="custom"]');
	await select(`input[aria-label="${r.factor.sticky}"]`);
	expect(document.body.textContent).toContain(r.reason.subscription);
	await click(`上移 ${r.factor.price}`);
	expect(document.body.textContent).toContain(r.reason.price);
	expect(button(r.editDefault).disabled).toBe(true);
	await click(common.cancel);
	expect(document.body.textContent).toContain("放弃对 Sample");
	await click(common.cancel);
	expect(closed).toBe(false);
	expect(writes).toEqual([]);
	view = {
		...view,
		revision: "v2",
		override: { mode: "smart", factors: ["price", "subscription"] },
		canUndo: true,
		undoTarget: { scope: "model", modelId: "sample" },
	};
	await click(r.saveModel);
	expect(writes).toEqual([
		{
			url: endpoint,
			method: "PUT",
			body: { ...query, scope: "model", revision: "v1", rule: view.override },
		},
	]);
	expect(qc.getQueryState(["settings"])?.isInvalidated).toBe(false);
	expect(
		qc
			.getQueriesData({ queryKey: ["settings", "auto-models"] })
			.some(([key]) => qc.getQueryState(key)?.isInvalidated),
	).toBe(true);
	await click(r.undo);
	expect(writes).toHaveLength(1);
	view = { ...view, revision: "v3", canUndo: false, override: undefined };
	await click(r.undo);
	expect(writes[1]).toEqual({
		url: `${endpoint}/undo`,
		method: "POST",
		body: { ...query, revision: "v2" },
	});
	expect(document.body.textContent).toContain(r.undone);
});

test("custom order keeps opaque IDs and offline sources but cannot route to an offline one", async () => {
	await render();
	await select('input[value="custom"]');
	await select('input[value="ordered"]');
	await click("上移 offline");
	await click("上移 offline");
	expect(document.body.textContent).toContain(r.reason.order);
	expect(document.querySelector('[role="status"]')?.textContent).toContain("beta");
	await click(r.saveModel);
	expect(writes[0].body).toEqual({
		...query,
		revision: "v1",
		scope: "model",
		rule: { mode: "ordered", sources: ["offline:s", "beta:s", "alpha:upstream:v1"] },
	});
});

test("the default is smart only, leaves overrides alone, and never undoes another scope", async () => {
	view.override = { mode: "ordered", sources: ["alpha:upstream:v1"] };
	view.overrides = ["sample"];
	view.defaultRule = { mode: "smart", factors: [] };
	view.canUndo = true;
	view.undoTarget = { scope: "model", modelId: "other" };
	await render();
	expect(document.body.textContent).not.toContain(r.undo);
	await click(r.editDefault);
	expect(document.body.textContent).toContain(r.unchanged);
	expect(document.body.textContent).not.toContain(r.ordered);
	expect(document.body.textContent).not.toContain(r.undo);
	await click(r.reset);
	await click(r.saveGlobal);
	expect(writes[0].body).toEqual({ ...query, scope: "global", revision: "v1", rule: null });
});

test("conflicting changes retain the draft until the user explicitly reloads", async () => {
	await render();
	await select('input[value="custom"]');
	failSave = true;
	await click(r.saveModel);
	expect(document.body.textContent).toContain(r.conflict);
	expect(document.body.textContent).toContain(r.dirty);
	view.revision = "v2";
	await click(r.reload);
	expect(document.body.textContent).not.toContain(r.dirty);
	expect(reads).toHaveLength(2);
	expect(writes).toHaveLength(1);
});

test("an unavailable binding is not offered as a usable source", async () => {
	view.sources = sources.map((source) => ({ ...source, available: false }));
	view.decision = { value: sources[0].value, reason: "unavailable" };
	await render();
	const preview = document.querySelector('[role="status"]');
	expect(preview?.textContent).toContain(r.noSource);
	expect(preview?.textContent).not.toContain("alpha");
});

test("non-admin access never reads the routing document", async () => {
	qc.setQueryData(["auth", "me"], { id: "user", role: "member" });
	await render();
	expect(document.body.textContent).toContain(r.adminOnly);
	expect(reads).toEqual([]);
	expect(writes).toEqual([]);
});

function Settings() {
	const draft = useInstanceSettings();
	return (
		<ModelsSection
			settings={draft}
			models={[{ value: "auto:sample", label: "Sample", autoSources: sources }]}
			providerLabels={{}}
			catalogStatus={null}
		>
			<button type="button" onClick={() => draft.setDefaultModel("beta:s")}>
				Draft role
			</button>
			<span data-dirty={draft.isDirty}>{draft.defaultModel}</span>
		</ModelsSection>
	);
}

function grantSwitch() {
	return document.querySelector<HTMLInputElement>(grantSelector);
}

test("only an explicit confirmation grants permission; revocation is immediate and preserves role drafts", async () => {
	await render(<Settings />);
	expect(reads).toEqual([grantUrl]);
	expect(grantSwitch()?.checked).toBe(false);
	await click("Draft role");
	await select(grantSelector);
	const modal = document.querySelector('[role="dialog"]');
	expect(modal?.textContent).toContain(r.grant.scope);
	expect(modal?.textContent).toContain(r.grant.exclude);
	expect(modal?.textContent).toContain(r.grant.impact);
	expect(grantSwitch()?.checked).toBe(false);
	await click(common.cancel);
	expect(writes).toEqual([]);
	await select(grantSelector);
	await click(r.grant.enable);
	expect(grantSwitch()?.checked).toBe(true);
	await select(grantSelector);
	await settle();
	expect(grantSwitch()?.checked).toBe(false);
	expect(writes).toEqual([
		{ url: grantUrl, method: "PUT", body: { enabled: true, expected: false } },
		{ url: grantUrl, method: "PUT", body: { enabled: false, expected: true } },
	]);
	expect(document.querySelector('[data-dirty="true"]')?.textContent).toBe("beta:s");
	expect(qc.getQueryState(["settings"])?.isInvalidated).toBe(false);
});

test("a grant conflict refreshes the server state without replaying the approval", async () => {
	await render(<Settings />);
	await select(grantSelector);
	grantEnabled = true;
	failSave = true;
	await click(r.grant.enable);
	await settle();
	expect(document.body.textContent).toContain(r.grant.conflict);
	expect(grantSwitch()?.checked).toBe(true);
	expect(reads).toEqual([grantUrl, grantUrl]);
	expect(writes).toHaveLength(1);
});

test("an unknown permission is not shown as off and can be reloaded", async () => {
	grantReadError = true;
	await render(<Settings />);
	expect(grantSwitch()).toBeNull();
	expect(document.querySelector('[role="alert"]')?.textContent).toContain("Offline");
	grantReadError = false;
	grantEnabled = true;
	await click(common.retry);
	expect(grantSwitch()?.checked).toBe(true);
	expect(writes).toEqual([]);
});

test("non-admin settings never request the grant and demotion closes a pending confirmation", async () => {
	const role = async (role: string) => {
		await act(async () => {
			qc.setQueryData(["auth", "me"], { id: "user", role });
		});
		await settle();
	};
	await role("user");
	await render(<Settings />);
	expect(grantSwitch()).toBeNull();
	expect(reads).toEqual([]);
	await role("admin");
	await settle();
	await select(grantSelector);
	expect(document.body.textContent).toContain(r.grant.title);
	await role("user");
	expect(document.body.textContent).not.toContain(r.grant.title);
	expect(grantSwitch()).toBeNull();
	await role("admin");
	await settle();
	expect(document.body.textContent).not.toContain(r.grant.title);
	expect(grantSwitch()?.checked).toBe(false);
	expect(writes).toEqual([]);
});

test("a late permission response cannot update a different signed-in admin", async () => {
	await render(<Settings />);
	const pending = Promise.withResolvers<Response>();
	let previous: AbortSignal | null | undefined;
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		if (init?.method === "PUT") {
			previous = init.signal;
			return pending.promise;
		}
		expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer replacement");
		if (String(input) === "/api/auth/me") return Response.json({ id: "other", role: "admin" });
		expect(String(input)).toBe(grantUrl);
		return Response.json({ enabled: false });
	}) as typeof fetch;
	await select(grantSelector);
	await click(r.grant.enable);
	expect(previous?.aborted).toBe(false);
	await act(async () => {
		setToken("replacement");
	});
	await settle();
	expect(previous?.aborted).toBe(true);
	pending.resolve(Response.json({ enabled: true }));
	await settle();
	expect(grantSwitch()?.checked).toBe(false);
	expect(document.querySelector('[role="alert"]')).toBeNull();
});

test("settings preview a real model but disabling every factor still saves a global rule", async () => {
	view.decision = { value: "beta:s", reason: "subscription" };
	await render(<Settings />);
	await click(r.defaults);
	expect(document.body.textContent).toContain("预览：Sample");
	for (const name of Object.values(r.factor)) await select(`input[aria-label="${name}"]`);
	expect(document.body.textContent).toContain(r.reason.fallback);
	await click(r.saveGlobal);
	expect(writes).toEqual([
		{
			url: endpoint,
			method: "PUT",
			body: {
				scope: "global",
				modelId: "sample",
				revision: "v1",
				rule: { mode: "smart", factors: [] },
			},
		},
	]);
});

test("settings expose defaults and let admins clear a retired model exception without saving roles", async () => {
	view = {
		...view,
		overrides: ["retired"],
		modelId: "retired",
		sources: [],
		override: { mode: "ordered", sources: ["old:former"] },
	};
	await render(<Settings />);
	expect(reads).toEqual([grantUrl]);
	expect(button(r.defaults).disabled).toBe(false);
	const picker = document.querySelector<HTMLInputElement>(`input[aria-label="${r.byModel}"]`);
	await act(async () => picker?.click());
	await settle();
	const retired = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) =>
		item.textContent?.includes("retired"),
	);
	expect(retired).toBeDefined();
	await act(async () => retired?.click());
	await settle();
	await select('input[value="default"]');
	await click(r.saveReset);
	expect(reads).toEqual([grantUrl, endpoint, `${endpoint}?modelId=retired`]);
	expect(writes).toEqual([
		{
			url: endpoint,
			method: "PUT",
			body: { modelId: "retired", revision: "v1", scope: "model", rule: null },
		},
	]);
});
