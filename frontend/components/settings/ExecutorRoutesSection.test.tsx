import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { api } from "@frontend/lib/api";
import { MantineProvider } from "@mantine/core";
import {
	EXECUTOR_ROUTE_CAPABILITIES,
	type ExecutorRouteChoice,
	type ExecutorRoutesResponse,
} from "@shared/executor-routes";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance, type i18n as I18nInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import en from "../../locales/en/settings.json";
import zh from "../../locales/zh-CN/settings.json";
import { ExecutorRoutesSection } from "./ExecutorRoutesSection";

let root: Root;
let client: QueryClient;
let i18n: I18nInstance;
let server: ExecutorRoutesResponse;
const globals = new Map<string, PropertyDescriptor | undefined>();
let routes: ReturnType<typeof spyOn<typeof api, "getExecutorRoutes">>;
let save: ReturnType<typeof spyOn<typeof api, "updateSettings">>;

beforeEach(async () => {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	for (const name of ["attachEvent", "detachEvent", "select", "setSelectionRange"]) {
		const proto = window.HTMLInputElement.prototype;
		globals.set(`input:${name}`, Object.getOwnPropertyDescriptor(proto, name));
		Object.defineProperty(proto, name, { configurable: true, value: () => {} });
	}
	const matchMedia = () => ({
		matches: false,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
	});
	const getComputedStyle = () =>
		new Proxy({}, { get: (_target, key) => (key === "getPropertyValue" ? () => "" : "") });
	Object.assign(window, { matchMedia, getComputedStyle });
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		HTMLInputElement: window.HTMLInputElement,
		Element: window.Element,
		Node: window.Node,
		Document: window.Document,
		ShadowRoot: class {},
		getComputedStyle,
		matchMedia,
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(() => fn(0), 0),
		cancelAnimationFrame: (id: Timer) => clearTimeout(id),
		localStorage: { getItem: () => null },
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	root = createRoot(document.body.appendChild(document.createElement("div")));
	client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } },
	});
	server = {
		localExecutor: true,
		routes: EXECUTOR_ROUTE_CAPABILITIES.map((capability) => ({
			capability,
			stage: capability === "terminal" || capability === "exec.background" ? "S2" : "S0",
			choice: "auto",
			fallbacks: {},
		})),
	};
	routes = spyOn(api, "getExecutorRoutes").mockImplementation(async () => server);
	save = spyOn(api, "updateSettings").mockImplementation(async (patch) => {
		const workspace = patch.workspace as {
			localExecutor?: boolean;
			executorRoutes?: Record<string, ExecutorRouteChoice>;
		};
		server = {
			localExecutor: workspace.localExecutor ?? server.localExecutor,
			routes: server.routes.map((route) => ({
				...route,
				choice: workspace.executorRoutes?.[route.capability] ?? route.choice,
			})),
		};
		return { providerReadiness: [] };
	});
	i18n = createInstance();
	await i18n.init({
		lng: "en",
		resources: { en: { settings: en }, "zh-CN": { settings: zh } },
		interpolation: { escapeValue: false },
		react: { useSuspense: false },
	});
});

afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	for (const spy of [routes, save]) spy.mockRestore();
	for (const [key, descriptor] of globals) {
		const object = key.startsWith("input:") ? HTMLInputElement.prototype : globalThis;
		const name = key.startsWith("input:") ? key.slice(6) : key;
		if (descriptor) Object.defineProperty(object, name, descriptor);
		else Reflect.deleteProperty(object, name);
	}
	globals.clear();
});

async function flush(ms = 10) {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, ms));
	});
}
async function render() {
	await act(async () =>
		root.render(
			<I18nextProvider i18n={i18n}>
				<QueryClientProvider client={client}>
					<MantineProvider env="test">
						<ExecutorRoutesSection />
					</MantineProvider>
				</QueryClientProvider>
			</I18nextProvider>,
		),
	);
	await flush();
}
function row(capability: string) {
	const element = document.querySelector(`[data-executor-route="${capability}"]`);
	if (!element) throw new Error(`Missing row ${capability}`);
	return element;
}
function select(capability: string) {
	const element = row(capability).querySelector<HTMLSelectElement>("select");
	if (!element) throw new Error(`Missing select ${capability}`);
	return element;
}
async function choose(capability: string, value: ExecutorRouteChoice) {
	const element = select(capability);
	await act(async () => {
		for (const option of element.querySelectorAll("option")) {
			if (option.value === value) option.setAttribute("selected", "");
			else option.removeAttribute("selected");
		}
		element.dispatchEvent(new window.Event("change", { bubbles: true }));
	});
	await flush();
}

test.each(["en", "zh-CN"])("lists every capability with its choice in %s", async (language) => {
	await i18n.changeLanguage(language);
	await render();
	const labels = language === "en" ? en : zh;
	expect(document.querySelectorAll("[data-executor-route]")).toHaveLength(
		EXECUTOR_ROUTE_CAPABILITIES.length,
	);
	expect(row("terminal").textContent).toContain(labels.executorRouteCapability_terminal);
	expect(row("terminal").textContent).toContain(labels.executorRouteStage_S2);
	expect(select("terminal").value).toBe("auto");
	expect(select("terminal").disabled).toBe(false);
	// S0 has nothing to choose yet.
	expect(select("fs.read").disabled).toBe(true);
	expect(row("fs.read").querySelector("[data-executor-route-fixed]")?.textContent).toBe(
		labels.executorRouteFixed_S0,
	);
	expect(save).not.toHaveBeenCalled();
});

test("a choice sends only that capability, so other routes stay as they are", async () => {
	server.routes = server.routes.map((route) =>
		route.capability === "exec.background" ? { ...route, choice: "inProcess" } : route,
	);
	await render();
	await choose("terminal", "executor");
	expect(save).toHaveBeenCalledWith({ workspace: { executorRoutes: { terminal: "executor" } } });
	expect(select("terminal").value).toBe("executor");
	expect(select("exec.background").value).toBe("inProcess");
	await choose("terminal", "auto");
	expect(save).toHaveBeenLastCalledWith({ workspace: { executorRoutes: { terminal: "auto" } } });
	expect(select("terminal").value).toBe("auto");
	expect(select("exec.background").value).toBe("inProcess");
});

test("the master switch turns the executor off and locks the choices", async () => {
	await render();
	const master = document.querySelector<HTMLInputElement>("input[type=checkbox]");
	if (!master) throw new Error("Missing master switch");
	await act(async () => {
		master.checked = false;
		master.dispatchEvent(new window.Event("click", { bubbles: true }));
	});
	await flush();
	expect(save).toHaveBeenCalledWith({ workspace: { localExecutor: false } });
	expect(select("terminal").disabled).toBe(true);
});

test("fallbacks since startup are listed by reason", async () => {
	server.routes = server.routes.map((route) =>
		route.capability === "terminal"
			? { ...route, fallbacks: { unavailable: 3, missingFeature: 1 } }
			: route,
	);
	await render();
	expect(row("terminal").querySelector("[data-executor-route-fallbacks]")?.textContent).toBe(
		"Ran in the server instead since startup: executor unavailable ×3, executor too old ×1",
	);
	expect(row("exec.background").querySelector("[data-executor-route-fallbacks]")).toBeNull();
});
