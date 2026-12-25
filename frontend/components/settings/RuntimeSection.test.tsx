import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { api } from "../../lib/api";
import en from "../../locales/en/settings.json";
import { ConfirmDialogContext, type ConfirmOptions } from "../common/confirm-dialog-context";
import { RuntimeSection } from "./RuntimeSection";

const globals = new Map<string, PropertyDescriptor | undefined>();
let root: Root;
let client: QueryClient;
let cached: ReturnType<typeof spyOn<typeof api, "getCachedRuntime">>;
let cleanup: ReturnType<typeof spyOn<typeof api, "cleanupRuntime">>;
/** The confirmations shown so far. All of them are declined. */
let asked: ConfirmOptions[];

beforeEach(() => {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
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
		Element: window.Element,
		Node: window.Node,
		getComputedStyle,
		matchMedia,
		requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(() => fn(0), 0),
		cancelAnimationFrame: (id: Timer) => clearTimeout(id),
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	root = createRoot(document.body.appendChild(document.createElement("div")));
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	asked = [];
	cached = spyOn(api, "getCachedRuntime").mockResolvedValue({
		cached: true,
		data: {
			terminals: { running: 1, exited: 2, orphanSockets: 3 },
			containers: { running: 4, stopped: 0, podmanAvailable: true },
			browsers: {
				processRunning: true,
				connected: true,
				activeSessions: 5,
			},
			scannedAt: 1_760_000_000_000,
		},
	});
	cleanup = spyOn(api, "cleanupRuntime");
});
afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	cached.mockRestore();
	cleanup.mockRestore();
	for (const [key, descriptor] of globals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	globals.clear();
});

test("each cleanup is a labelled button whose confirmation names the resource and count", async () => {
	const i18n = createInstance();
	await i18n.init({
		lng: "en",
		defaultNS: "settings",
		resources: { en: { settings: en } },
		react: { useSuspense: false },
	});
	const confirm = async (options: ConfirmOptions) => {
		asked.push(options);
		return false;
	};
	await act(async () => {
		root.render(
			<I18nextProvider i18n={i18n}>
				<QueryClientProvider client={client}>
					<MantineProvider env="test">
						<ConfirmDialogContext value={{ confirm }}>
							<RuntimeSection />
						</ConfirmDialogContext>
					</MantineProvider>
				</QueryClientProvider>
			</I18nextProvider>,
		);
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	for (const label of [
		en.runtimeCleanupTerminals,
		en.runtimeCleanupContainers,
		en.runtimeCleanupBrowsers,
	]) {
		const button = [...document.querySelectorAll("button")].find(
			(entry) => entry.textContent === label,
		);
		if (!button) throw new Error(`Missing button ${label}`);
		await act(async () => button.click());
	}
	expect(asked.map(({ title, confirmLabel }) => [title, confirmLabel])).toEqual([
		[en.runtimeCleanupTerminalsTitle, en.runtimeCleanupTerminalsAction],
		[i18n.t("runtimeCleanupContainersTitle", { count: 4 }), en.runtimeCleanupContainersAction],
		[i18n.t("runtimeCleanupBrowsersTitle", { count: 5 }), en.runtimeCleanupBrowsersAction],
	]);
	expect(asked[0].message).toBe(
		i18n.t("runtimeCleanupTerminalsConfirm", { exited: 2, orphans: 3, running: 1 }),
	);
	expect(cleanup).not.toHaveBeenCalled();
});
