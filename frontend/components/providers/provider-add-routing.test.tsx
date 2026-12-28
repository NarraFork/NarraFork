import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { QuotaSnapshotsResponse } from "@shared/quota-snapshot";
import type { TokenDanceDraftSnapshot } from "@shared/tokendance";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Link,
	Outlet,
	RouterProvider,
} from "@tanstack/react-router";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act, type ComponentProps } from "react";
import type { Root } from "react-dom/client";
import { getSourcingCatalog } from "../../../server/lib/sourcing/presets";
import { type ProviderKeyInfo, providerKeysApi } from "../../lib/api/provider-keys";
import commonLocale from "../../locales/en/common.json";
import settingsLocale from "../../locales/en/settings.json";
import { SOURCING_CATALOG_QUERY_KEY } from "./provider-catalog";
import { createSnapshot, providersStateFromSettings } from "./providers-reducer";
import { TOKENDANCE_FLOW_MARKER, tokenDanceDraftSnapshot } from "./tokendance-flow";

// Real parent reducer, file-route components, overview Link, and add form. Only
// authentication/API I/O and the unrelated provider-detail editors are substituted.
// Application/settings shells are minimal fixtures, not the production auth layout.
const undoDom: Array<() => void> = [];
const animationFrames = new Set<ReturnType<typeof setTimeout>>();
const windowTimeouts = new Set<ReturnType<typeof setTimeout>>();
const nativeSetTimeout = globalThis.setTimeout;
const nativeClearTimeout = globalThis.clearTimeout;
function installDom() {
	const { window } = parseHTML("<!doctype html><html><head></head><body></body></html>");
	function patch(object: object, key: string, value: unknown) {
		const old = Object.getOwnPropertyDescriptor(object, key);
		Object.defineProperty(object, key, { configurable: true, writable: true, value });
		undoDom.push(() =>
			old ? Object.defineProperty(object, key, old) : Reflect.deleteProperty(object, key),
		);
	}
	// Mantine transitions also use window timers after their animation frames.
	// Own both so an unmount/remount cannot leave callbacks using removed globals.
	patch(window, "setTimeout", ((
		callback: (...args: unknown[]) => void,
		delay?: number,
		...args: unknown[]
	) => {
		const id = nativeSetTimeout(() => {
			windowTimeouts.delete(id);
			callback(...args);
		}, delay);
		windowTimeouts.add(id);
		return id;
	}) as typeof setTimeout);
	patch(window, "clearTimeout", ((id: ReturnType<typeof setTimeout>) => {
		windowTimeouts.delete(id);
		nativeClearTimeout(id);
	}) as typeof clearTimeout);
	patch(window.document, "oninput", null);
	patch(window.document, "fonts", { addEventListener() {}, removeEventListener() {} });
	patch(window.HTMLElement.prototype, "scrollIntoView", () => {});
	// linkedom has no layout; Mantine's detail ScrollArea needs finite dimensions.
	for (const key of [
		"offsetHeight",
		"offsetWidth",
		"clientHeight",
		"clientWidth",
		"scrollHeight",
		"scrollWidth",
	]) {
		patch(window.HTMLElement.prototype, key, 0);
	}
	const storage = new Map<string, string>();
	const values = {
		window,
		document: window.document,
		navigator: window.navigator,
		Event: window.Event,
		MouseEvent: window.MouseEvent ?? window.Event,
		Document: window.Document,
		ShadowRoot: window.ShadowRoot ?? class {},
		HTMLElement: window.HTMLElement,
		HTMLInputElement: window.HTMLInputElement,
		HTMLButtonElement: window.HTMLButtonElement,
		HTMLTextAreaElement: window.HTMLTextAreaElement,
		Element: window.Element,
		Node: window.Node,
		Text: window.Text,
		location: new URL("https://example.test/settings/providers"),
		sessionStorage: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
		},
		localStorage: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
		},
		MutationObserver: window.MutationObserver,
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		matchMedia: (media: string) => ({
			matches: false,
			media,
			onchange: null,
			addListener() {},
			removeListener() {},
			addEventListener() {},
			removeEventListener() {},
			dispatchEvent: () => false,
		}),
		requestAnimationFrame: (callback: FrameRequestCallback) => {
			const id = setTimeout(() => {
				animationFrames.delete(id);
				callback(performance.now());
			}, 0);
			animationFrames.add(id);
			return id;
		},
		cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
			clearTimeout(id);
			animationFrames.delete(id);
		},
		getComputedStyle: () => ({ getPropertyValue: () => "", overflow: "visible" }),
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const [key, value] of Object.entries(values)) patch(globalThis, key, value);
}
function restoreDom() {
	// A transition can schedule its second frame after a flushSync unmount.
	// Drain every fixture-owned frame before removing the browser globals.
	for (const id of animationFrames) clearTimeout(id);
	animationFrames.clear();
	for (const id of windowTimeouts) nativeClearTimeout(id);
	windowTimeouts.clear();
	for (const undo of undoDom.splice(0).reverse()) undo();
}
installDom();
const { createRoot } = await import("react-dom/client");
const { MantineProvider } = await import("@mantine/core");
const { I18nextProvider } = await import("react-i18next");
const { notifications } = await import("@mantine/notifications");
const { ConfirmDialogContext } = await import("../common/confirm-dialog-context");
const auth = await import("../../hooks/useAuth");
const models = await import("../../hooks/useModels");
const customSection = await import("./CustomApiProviderSection");
const nugSection = await import("./NUGProvidersSection");
const RealCustomApiProviderSection = customSection.CustomApiProviderSection;
const RealNUGProvidersSection = nugSection.NUGProvidersSection;
let useRealProviderDetails = false;
const { api, ApiError } = await import("../../lib/api");
const { Route: parentFileRoute } = await import("../../routes/settings/providers");
const { Route: addFileRoute } = await import("../../routes/settings/providers.add");
const { Route: callbackFileRoute } =
	await import("../../routes/settings/providers.tokendance.callback");
const tokenDanceFlow = await import("./tokendance-flow");
restoreDom();

const initialSettings = {
	customApiProviders: [
		{
			id: "existing",
			name: "Existing provider",
			prefix: "existing",
			protocol: "completions-compatible",
			baseUrl: "https://existing.example/v1",
			apiKey: "",
			defaultModel: "",
		},
	],
	nugProviders: [],
	agent: { disabledProviders: [], hiddenModels: [] },
};
const i18n = createInstance();
await i18n.init({
	lng: "en",
	fallbackLng: "en",
	resources: { en: { settings: settingsLocale, common: commonLocale } },
	initImmediate: false,
});
const text = (key: string) => i18n.t(key, { ns: "settings" });
let root: Root | undefined;
let container: HTMLDivElement;
let queryClient: QueryClient;
let router: ReturnType<typeof makeRouter>;
let customDetail: ComponentProps<typeof customSection.CustomApiProviderSection> | undefined;
let nugDetail: ComponentProps<typeof nugSection.NUGProvidersSection> | undefined;
let saveCalls = 0;
let confirmAnswer = false;
let serverSettings: Record<string, unknown>;
let quotaResponse: QuotaSnapshotsResponse;
let savedPayloads: Record<string, unknown>[];
let onSettingsSave: ((payload: Record<string, unknown>) => void) | undefined;
let refreshCalls: Array<{ method: string; id: string }>;
let requestOptions: unknown[];
let warnings: Array<{ color?: string; title?: unknown }>;
let saveError: Error | undefined;
let refreshError: Error | undefined;
let saveGate: Promise<void> | undefined;
let settingsGate: Promise<void> | undefined;
let persistBeforeError = false;
const freshModels = [{ id: "fresh-model", name: "Fresh model" }];
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const restorers: Array<() => void> = [];
const protocols = [
	["completions-compatible", "addProviderCompletions", "openaiRefreshProviderModels"],
	["openai-responses", "addProviderOpenAIResponses", "openaiRefreshProviderModels"],
	["anthropic-messages", "addProviderAnthropicMessages", "anthropicRefreshProviderModels"],
	["gemini-compatible", "addProviderGemini", "geminiRefreshProviderModels"],
	["nug", "addProviderNug", "nugRefreshProviderModels"],
] as const;

function makeRouter(href: string) {
	const app = createRootRoute({
		component: () => (
			<main data-app-shell>
				<nav aria-label="Application navigation">NarraFork</nav>
				<Outlet />
			</main>
		),
	});
	const settings = createRoute({
		getParentRoute: () => app,
		path: "settings",
		component: () => (
			<section data-settings-shell>
				<nav aria-label="Settings navigation">
					<Link to="/settings/providers">Providers</Link>
				</nav>
				<Outlet />
			</section>
		),
	});
	const providers = createRoute({
		getParentRoute: () => settings,
		path: "providers",
		component: parentFileRoute.options.component,
	});
	const add = createRoute({
		getParentRoute: () => providers,
		path: "add",
		component: addFileRoute.options.component,
	});
	const callback = createRoute({
		getParentRoute: () => providers,
		path: "tokendance/callback",
		component: callbackFileRoute.options.component,
	});
	const modelSettings = createRoute({
		getParentRoute: () => settings,
		path: "models",
		component: () => <div>Model settings</div>,
	});
	return createRouter({
		routeTree: app.addChildren([
			settings.addChildren([providers.addChildren([add, callback]), modelSettings]),
		]),
		history: createMemoryHistory({ initialEntries: [href] }),
		defaultPendingMinMs: 0,
	});
}

beforeEach(() => {
	installDom();
	useRealProviderDetails = false;
	saveCalls = 0;
	confirmAnswer = false;
	serverSettings = clone(initialSettings);
	quotaResponse = { entries: [] };
	savedPayloads = [];
	onSettingsSave = undefined;
	refreshCalls = [];
	requestOptions = [];
	warnings = [];
	saveError = undefined;
	refreshError = undefined;
	saveGate = undefined;
	settingsGate = undefined;
	persistBeforeError = false;
	// Fail closed: every network operation used by the real fixture must be mocked.
	const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
		throw new Error("Unexpected real network request");
	}) as unknown as typeof fetch);
	const notifySpy = spyOn(notifications, "show").mockImplementation((notification) => {
		warnings.push(notification);
		return "test-notification";
	});
	restorers.push(
		() => fetchSpy.mockRestore(),
		() => notifySpy.mockRestore(),
	);
	customDetail = undefined;
	nugDetail = undefined;
	const authSpy = spyOn(auth, "useCurrentUser").mockReturnValue({
		data: { role: "admin", id: "admin-test" },
	} as ReturnType<typeof auth.useCurrentUser>);
	const modelsSpy = spyOn(models, "useAllModels").mockReturnValue({
		providerLabels: { existing: "Existing provider", draft: "New draft" },
		codexModels: [],
		commandcodeModels: [],
		antigravityModels: [],
		openaiByProvider: [],
		anthropicByProvider: [],
		geminiByProvider: [],
		nugByProvider: [],
		pluginProviderGroups: [],
	} as unknown as ReturnType<typeof models.useAllModels>);
	const quotasSpy = spyOn(api, "quotaSnapshots").mockImplementation(async () =>
		clone(quotaResponse),
	);
	const usageSummarySpy = spyOn(api, "commandCodeUsageSummary").mockResolvedValue({
		loggedIn: false,
	});
	const channelsSpy = spyOn(api, "nugGetChannelsHealth").mockResolvedValue({ channels: [] });
	const getSpy = spyOn(api, "getSettings").mockImplementation(async (options) => {
		requestOptions.push(options);
		if (settingsGate) await settingsGate;
		return clone(serverSettings);
	});
	const saveSpy = spyOn(api, "updateSettings").mockImplementation(async (payload, options) => {
		saveCalls++;
		savedPayloads.push(clone(payload));
		requestOptions.push(options);
		if (saveGate) await saveGate;
		if (!saveError || persistBeforeError) {
			onSettingsSave?.(payload as Record<string, unknown>);
			serverSettings = { ...serverSettings, ...clone(payload) };
		}
		if (saveError) throw saveError;
		return clone(serverSettings);
	});
	for (const method of new Set(protocols.map((entry) => entry[2]))) {
		const refreshSpy = spyOn(api, method).mockImplementation(async (id, options) => {
			refreshCalls.push({ method, id });
			requestOptions.push(options);
			if (refreshError) throw refreshError;
			const field = method === "nugRefreshProviderModels" ? "nugProviders" : "customApiProviders";
			serverSettings[field] = (serverSettings[field] as Array<Record<string, unknown>>).map(
				(provider) => (provider.id === id ? { ...provider, groupModels: freshModels } : provider),
			);
			if (method === "openaiRefreshProviderModels") {
				serverSettings.openaiProviders = serverSettings[field];
				serverSettings.openaiModelsGrouped = [{ providerId: id, models: freshModels }];
			}
			return { models: freshModels, fromCache: false };
		});
		restorers.push(() => refreshSpy.mockRestore());
	}
	// Bun replaces the memo component with a callable spy; the fixture itself does
	// not need React.memo's static $$typeof property.
	const customSpy = spyOn(customSection, "CustomApiProviderSection").mockImplementation(((
		props: ComponentProps<typeof customSection.CustomApiProviderSection>,
	) => {
		customDetail = props;
		return useRealProviderDetails ? (
			<RealCustomApiProviderSection {...props} />
		) : (
			<output data-custom-detail>{props.provider.name}</output>
		);
	}) as unknown as typeof customSection.CustomApiProviderSection);
	const nugSpy = spyOn(nugSection, "NUGProvidersSection").mockImplementation(((
		props: ComponentProps<typeof nugSection.NUGProvidersSection>,
	) => {
		nugDetail = props;
		return useRealProviderDetails ? (
			<RealNUGProvidersSection {...props} />
		) : (
			<output data-nug-detail>{props.providers[0]?.name}</output>
		);
	}) as unknown as typeof nugSection.NUGProvidersSection);
	for (const spy of [
		authSpy,
		modelsSpy,
		quotasSpy,
		usageSummarySpy,
		channelsSpy,
		getSpy,
		saveSpy,
		customSpy,
		nugSpy,
	])
		restorers.push(() => spy.mockRestore());
	queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	queryClient.setQueryData(["admin", "settings"], initialSettings);
	queryClient.setQueryData(SOURCING_CATALOG_QUERY_KEY, getSourcingCatalog());
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});
afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	queryClient.clear();
	container.remove();
	for (const restore of restorers.splice(0).reverse()) restore();
	restoreDom();
});
afterAll(restoreDom);

async function mount(href = "/settings/providers") {
	router = makeRouter(href);
	await act(async () => {
		await router.load();
		root?.render(
			<I18nextProvider i18n={i18n}>
				<MantineProvider env="test">
					<QueryClientProvider client={queryClient}>
						<ConfirmDialogContext value={{ confirm: async () => confirmAnswer }}>
							<RouterProvider router={router} />
						</ConfirmDialogContext>
					</QueryClientProvider>
				</MantineProvider>
			</I18nextProvider>,
		);
	});
}
function button(key: string) {
	const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
		(node) => node.textContent?.trim() === text(key),
	);
	if (!found) throw new Error(`Missing button: ${key}`);
	return found;
}
function providerButtons() {
	return [...container.querySelectorAll<HTMLButtonElement>("button[aria-labelledby]")];
}
function providerButtonLabel(node: HTMLButtonElement) {
	return document.getElementById(node.getAttribute("aria-labelledby") ?? "")?.textContent;
}
function queryProviderButton(name: string) {
	return providerButtons().find((node) => providerButtonLabel(node) === name);
}
function providerButton(name: string) {
	const found = queryProviderButton(name);
	if (!found) throw new Error(`Missing provider button: ${name}`);
	return found;
}
function providerToggle(name: string) {
	const label = i18n.t("providerOverviewToggle", { ns: "settings", name });
	const found = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(
		(node) => node.getAttribute("aria-label") === label,
	);
	if (!found) throw new Error(`Missing provider toggle: ${name}`);
	return found;
}
async function click(element: Element) {
	await act(async () => {
		const event = new Event("click", { bubbles: true, cancelable: true });
		Object.defineProperty(event, "button", { value: 0 });
		element.dispatchEvent(event);
	});
}
async function openAdd() {
	const link = container.querySelector('a[href="/settings/providers/add"]');
	if (!link) throw new Error("Missing real overview add link");
	expect(link.textContent?.trim()).toBe(text("addProvider"));
	await click(link);
	expect(router.state.location.pathname).toBe("/settings/providers/add");
}
async function type(key: string, value: string, last = false) {
	const labels = [...container.querySelectorAll("label")].filter((node) =>
		node.textContent?.startsWith(text(key)),
	);
	const label = last ? labels.at(-1) : labels[0];
	const input = label
		? document.getElementById(label.getAttribute("for") ?? "")
		: container.querySelector(`input[aria-label="${text(key)}"]`);
	if (!(input instanceof HTMLInputElement)) throw new Error(`Missing input: ${key}`);
	if (!input.getAttribute("type")) input.setAttribute("type", "text");
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
	if (!setter) throw new Error("Missing native value setter");
	await act(async () => {
		setter.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
async function dispatchSubmit(times = 1) {
	const form =
		container
			.querySelector(`input[aria-label="${text("providerFlowUpstreamId")}"]`)
			?.closest("form") ?? container.querySelector("form");
	if (!form) throw new Error("Missing add form");
	await act(async () => {
		for (let index = 0; index < times; index++)
			form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
}
async function submit() {
	expect(button("providerFlowSaveAndView").disabled).toBe(false);
	await dispatchSubmit();
	expect(router.state.location.pathname).toBe("/settings/providers");
	expect(router.state.location.search).toMatchObject({ section: "models" });
}
async function fillDraft(key = "addProviderCompletions") {
	await click(button(key));
	await type("addProviderName", "New draft");
	await type("addProviderBaseUrl", "https://draft.example/v1");
	await type("addProviderApiKey", "draft-secret");
	await type("providerPrefix", "draft");
}
function persistedProviders(field = "customApiProviders") {
	return serverSettings[field] as Array<Record<string, unknown>>;
}
async function leaveDetail() {
	const back = container.querySelector<HTMLButtonElement>('[data-testid="provider-config-back"]');
	if (!back) throw new Error("Missing provider configuration back button");
	await click(back);
}
function expectOriginalDisabled() {
	expect(providerToggle("Existing provider").checked).toBe(false);
}
async function dirtyOriginal() {
	await click(providerToggle("Existing provider"));
	expectOriginalDisabled();
}
function expectNoSave() {
	expect(saveCalls).toBe(0);
	expect(queryClient.getQueryData<typeof initialSettings>(["admin", "settings"])).toEqual(
		initialSettings,
	);
}

/** Read through a call so TS does not narrow the mock slot after a reset. */
const currentCustomDetail = () => customDetail;
const resetCustomDetail = () => {
	customDetail = undefined;
};

describe("immediate key pool changes keep the real settings draft safe", () => {
	const entry = (id: string, masked: string, priority = 0): ProviderKeyInfo => ({
		id,
		masked,
		priority,
		label: null,
		disabled: false,
		disabledReason: null,
		network: {},
		cooldown: null,
	});
	for (const [groupId, section] of [
		["CommandCode", "command-code"],
		["pool-nug", "nug"],
	] as const) {
		test(`${section}: one enabled key without usage or cooldown opens the real network editor`, async () => {
			useRealProviderDetails = true;
			serverSettings.commandCode = { apiKey: "********ready", disabled: false };
			serverSettings.nugProviders = [
				{
					id: "pool-nug",
					name: "Single NUG",
					prefix: "pool-nug",
					apiKey: "********ready",
					baseUrl: "https://nug.example",
					defaultModel: "",
					disabled: false,
				},
			];
			queryClient.setQueryData(["admin", "settings"], clone(serverSettings));
			const list = spyOn(providerKeysApi, "list").mockResolvedValue({
				keys: [entry("ready-key", "********ready")],
			});
			restorers.push(() => list.mockRestore());
			await mount(`/settings/providers?provider=${groupId}`);
			const network = container.querySelector(`[aria-label="${text("credentialNetwork.button")}"]`);
			if (!network) throw new Error("Missing ready single key network entry");
			await click(network);
			expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
				text("credentialNetwork.description"),
			);
			expect(quotaResponse.entries).toEqual([]);
		});
	}

	test("a delayed empty response from A cannot clear B after same-page deep-link navigation", async () => {
		useRealProviderDetails = true;
		const template = initialSettings.customApiProviders[0];
		if (!template) throw new Error("Missing provider fixture");
		serverSettings.customApiProviders = [
			{ ...template, apiKey: "********keyA" },
			{ ...template, id: "second", prefix: "second", name: "Provider B", apiKey: "********keyB" },
		];
		queryClient.setQueryData(["admin", "settings"], clone(serverSettings));
		const keyA = { ...entry("key-A", "********keyA"), disabled: true };
		const keyB = entry("key-B", "********keyB");
		let deletedA = false;
		let pendingARead = false;
		let storedB = true;
		const readGate = Promise.withResolvers<void>();
		const list = spyOn(providerKeysApi, "list").mockImplementation(async (providerId) => {
			if (providerId === "second") return { keys: [keyB] };
			if (!deletedA) return { keys: [keyA] };
			pendingARead = true;
			await readGate.promise;
			return { keys: [] };
		});
		const remove = spyOn(providerKeysApi, "remove").mockImplementation(async (id) => {
			expect(id).toBe(keyA.id);
			deletedA = true;
			serverSettings.customApiProviders = persistedProviders().map((p) =>
				p.id === "existing" ? { ...p, apiKey: "" } : p,
			);
			return { ok: true };
		});
		for (const mock of [list, remove]) restorers.push(() => mock.mockRestore());
		onSettingsSave = (payload) => {
			const b = (payload.customApiProviders as Array<{ id: string; apiKey: string }>).find(
				(p) => p.id === "second",
			);
			// Model the server's clear-on-empty first-key behavior for B.
			if (b?.apiKey === "") storedB = false;
		};
		await mount("/settings/providers?provider=existing");
		const originalEditor = container.querySelector('input[type="password"]');
		const removeButton = container.querySelector(`[aria-label="${text("providerKeys.remove")}"]`);
		if (!removeButton) throw new Error("Missing A's last-key delete button");
		// Declining the confirmation keeps the key.
		await click(removeButton);
		expect(remove).not.toHaveBeenCalled();
		confirmAnswer = true;
		await click(removeButton);
		expect(pendingARead).toBe(true);
		await act(async () => {
			await router.navigate({ to: "/settings/providers", search: { provider: "second" } });
		});
		expect(currentCustomDetail()?.provider.id).toBe("second");
		// The parent editor is reused, while its keyed pool must be a new instance.
		expect(container.querySelector('input[type="password"]')).toBe(originalEditor);
		await act(async () => {
			readGate.resolve();
			await readGate.promise;
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(currentCustomDetail()?.provider.apiKey).toBe("********keyB");
		await type("customApiProviderName", "Unsaved B name");
		await click(button("unsavedSave"));
		const saved = savedPayloads[0]?.customApiProviders as Array<{ id: string; apiKey: string }>;
		expect(saved.find((p) => p.id === "existing")?.apiKey).toBe("");
		expect(saved.find((p) => p.id === "second")?.apiKey).toBe("********keyB");
		expect(storedB).toBe(true);
	});

	for (const [groupId, section] of [
		["CommandCode", "command-code"],
		["pool-nug", "nug"],
		["existing", "custom"],
	] as const) {
		test(`${section}: Add → Discard → unrelated Save preserves the persisted first key`, async () => {
			useRealProviderDetails = true;
			serverSettings.nugProviders = [
				{
					id: "pool-nug",
					name: "Empty NUG",
					prefix: "pool-nug",
					apiKey: "",
					baseUrl: "https://nug.example",
					defaultModel: "",
				},
				{
					id: "untouched-nug",
					name: "Other NUG draft",
					prefix: "other-nug",
					apiKey: "",
					baseUrl: "https://other.example",
					defaultModel: "keep-model",
				},
			];
			queryClient.setQueryData(["admin", "settings"], clone(serverSettings));
			let pool: ProviderKeyInfo[] = [];
			const masked = "********-key";
			let releaseAdd = () => {};
			const addGate = new Promise<void>((resolve) => {
				releaseAdd = resolve;
			});
			const list = spyOn(providerKeysApi, "list").mockImplementation(async () => ({
				keys: clone(pool),
			}));
			const add = spyOn(providerKeysApi, "add").mockImplementation(async () => {
				await addGate;
				const key = entry("new-key", masked);
				pool = [key];
				if (section === "command-code") serverSettings.commandCode = { apiKey: masked };
				else {
					const field = section === "nug" ? "nugProviders" : "customApiProviders";
					serverSettings[field] = persistedProviders(field).map((p) =>
						p.id === groupId ? { ...p, apiKey: masked } : p,
					);
				}
				return { key };
			});
			onSettingsSave = (payload) => {
				const apiKey =
					section === "command-code"
						? (payload.commandCode as { apiKey: string }).apiKey
						: (
								payload[section === "nug" ? "nugProviders" : "customApiProviders"] as Array<{
									id: string;
									apiKey: string;
								}>
							).find((p) => p.id === groupId)?.apiKey;
				// Mirror syncFirstKeys: an empty projected field removes the first
				// credential, while a stars-prefixed placeholder keeps the stored secret.
				if (apiKey === "") pool.shift();
			};
			for (const mock of [list, add]) restorers.push(() => mock.mockRestore());
			await mount(`/settings/providers?provider=${groupId}`);
			await click(button("providerKeys.add"));
			await type("providerKeys.key", "new-live-pool-key", true);
			await click(button("providerKeys.addButton"));
			expect(add).toHaveBeenCalledTimes(1);
			// These edits happen while the server add is pending. Replacing the whole
			// reducer from the refreshed settings would silently discard them.
			if (section === "command-code") {
				const enabled = container.querySelector(`[aria-label="${text("commandcode.enabled")}"]`);
				if (!enabled) throw new Error("Missing Command Code enable switch");
				await click(enabled);
			} else
				await type(
					section === "nug" ? "nugProviderName" : "customApiProviderName",
					"Unsaved local name",
				);
			await act(async () => {
				releaseAdd();
				await addGate;
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(list.mock.calls.length).toBeGreaterThanOrEqual(2);
			const fresh = queryClient.getQueryData<Record<string, unknown>>(["admin", "settings"]);
			if (section === "command-code")
				expect((fresh?.commandCode as { apiKey?: string })?.apiKey).toBe(masked);
			else
				expect(
					(
						fresh?.[section === "nug" ? "nugProviders" : "customApiProviders"] as Array<{
							id: string;
							apiKey: string;
						}>
					).find((p) => p.id === groupId)?.apiKey,
				).toBe(masked);
			await click(button("unsavedDiscard"));
			if (section === "command-code") {
				const enabled = container.querySelector(`[aria-label="${text("commandcode.enabled")}"]`);
				if (!enabled) throw new Error("Missing Command Code enable switch after discard");
				confirmAnswer = true;
				await click(enabled);
			} else
				await type(
					section === "nug" ? "nugProviderName" : "customApiProviderName",
					"Unsaved local name",
				);
			await click(button("unsavedSave"));
			expect(pool).toHaveLength(1);
			expect(savedPayloads).toHaveLength(1);
			const payload = savedPayloads[0];
			if (section === "command-code")
				expect(payload?.commandCode).toMatchObject({ apiKey: masked, disabled: true });
			else {
				const saved = (
					payload?.[section === "nug" ? "nugProviders" : "customApiProviders"] as Array<{
						id: string;
						apiKey: string;
						name: string;
					}>
				).find((p) => p.id === groupId);
				expect(saved).toMatchObject({ apiKey: masked, name: "Unsaved local name" });
			}
			expect(JSON.stringify(payload)).not.toContain("new-live-pool-key");
			expect(payload?.nugProviders).toContainEqual(
				expect.objectContaining({
					id: "untouched-nug",
					name: "Other NUG draft",
					defaultModel: "keep-model",
				}),
			);
		});
	}
	for (const [groupId, section, keyLabel] of [
		["CommandCode", "command-code", "commandcode.apiKeyLabel"],
		["pool-nug", "nug", "nugApiKey"],
		["existing", "custom", "customApiKey"],
	] as const) {
		for (const operation of ["disable", "network", "usage"]) {
			test(`${section}: typed replacement survives backup ${operation} before Save`, async () => {
				useRealProviderDetails = true;
				serverSettings.commandCode = { apiKey: "********old" };
				serverSettings.customApiProviders = persistedProviders().map((p) => ({
					...p,
					apiKey: "********old",
				}));
				serverSettings.nugProviders = [
					{
						id: "pool-nug",
						name: "NUG",
						prefix: "pool-nug",
						apiKey: "********old",
						baseUrl: "https://nug.example",
						defaultModel: "",
					},
				];
				queryClient.setQueryData(["admin", "settings"], clone(serverSettings));
				quotaResponse = {
					entries: [
						{
							groupId,
							prefix: groupId,
							templateId:
								section === "command-code"
									? "command-code"
									: section === "nug"
										? "nug"
										: "openai-compatible",
							credentialId: "first",
							source: "probe",
							supported: true,
							snapshot: {
								scope: "key",
								fetchedAt: 1,
								windows: [],
								balances: [{ unit: "USD", remaining: 12.5 }],
							},
						},
					],
				};
				let pool: ProviderKeyInfo[] = [
					entry("first", "********old"),
					{ ...entry("backup", "********back", 1), network: { proxy: { mode: "direct" } } },
				];
				const list = spyOn(providerKeysApi, "list").mockImplementation(async () => ({
					keys: clone(pool),
				}));
				const update = spyOn(providerKeysApi, "update").mockImplementation(async (id, fields) => {
					pool = pool.map((key) =>
						key.id === id
							? {
									...key,
									...fields,
									network: fields.network === undefined ? key.network : (fields.network ?? {}),
								}
							: key,
					);
					const key = pool.find((key) => key.id === id);
					if (!key) throw new Error("Unknown pool key");
					return { key };
				});
				const refresh = spyOn(api, "refreshQuotaSnapshots").mockImplementation(async () =>
					clone(quotaResponse),
				);
				for (const mock of [list, update, refresh]) restorers.push(() => mock.mockRestore());
				await mount(`/settings/providers?provider=${groupId}`);
				await type(keyLabel, "typed-new-secret");
				if (operation === "disable") {
					const toggle = container.querySelectorAll<HTMLInputElement>(
						`[aria-label="${text("providerKeys.enabled")}"]`,
					)[1];
					if (!toggle) throw new Error("Missing backup enable switch");
					// linkedom dispatches clicks without the browser's default checkbox toggle.
					toggle.checked = false;
					await click(toggle);
					expect(update).toHaveBeenCalledWith("backup", { disabled: true });
				} else if (operation === "network") {
					const network = container.querySelectorAll(
						`[aria-label="${text("credentialNetwork.button")}"]`,
					)[1];
					if (!network) throw new Error("Missing backup network button");
					await click(network);
					const reset = [...document.querySelectorAll("button")].find(
						(b) => b.textContent?.trim() === text("credentialNetwork.reset"),
					);
					if (!reset) throw new Error("Missing network reset button");
					await click(reset);
					expect(update).toHaveBeenCalledWith("backup", { network: null });
				} else {
					const refreshButton = container.querySelector(
						`[aria-label="${text("providerKeys.refreshUsage")}"]`,
					);
					if (!refreshButton) throw new Error("Missing pool usage refresh");
					await click(refreshButton);
					expect(refresh).toHaveBeenCalledWith(
						{ groupId },
						expect.objectContaining({ signal: expect.any(AbortSignal) }),
					);
					expect(container.textContent).toContain("12.5 USD");
				}
				await click(button("unsavedSave"));
				const payload = savedPayloads[0];
				const savedKey =
					section === "command-code"
						? (payload?.commandCode as { apiKey: string }).apiKey
						: (
								payload?.[section === "nug" ? "nugProviders" : "customApiProviders"] as Array<{
									id: string;
									apiKey: string;
								}>
							).find((p) => p.id === groupId)?.apiKey;
				expect(savedKey).toBe("typed-new-secret");
			});
		}
	}

	for (const readPhase of ["pending", "failed"]) {
		test(`a successful add preserves the server key when the final key-list read is ${readPhase}`, async () => {
			useRealProviderDetails = true;
			let releaseRead = () => {};
			const readGate = new Promise<void>((resolve) => {
				releaseRead = resolve;
			});
			let reads = 0;
			const list = spyOn(providerKeysApi, "list").mockImplementation(async () => {
				if (++reads === 1) return { keys: [] };
				await readGate;
				throw new Error("metadata unavailable");
			});
			const add = spyOn(providerKeysApi, "add").mockImplementation(async () => {
				const key = entry("persisted-key", "********-key");
				serverSettings.customApiProviders = persistedProviders().map((p) => ({
					...p,
					apiKey: key.masked,
				}));
				return { key };
			});
			for (const mock of [list, add]) restorers.push(() => mock.mockRestore());
			await mount("/settings/providers?provider=existing");
			await type("customApiProviderName", "Unrelated edit during key read");
			await click(button("providerKeys.add"));
			await type("providerKeys.key", "new-live-pool-key", true);
			await click(button("providerKeys.addButton"));
			expect(reads).toBe(2);
			const finishRead = async () => {
				await act(async () => {
					releaseRead();
					await readGate;
					await new Promise((resolve) => setTimeout(resolve, 0));
				});
			};
			if (readPhase === "failed") await finishRead();
			await click(button("unsavedSave"));
			expect((savedPayloads[0]?.customApiProviders as Array<{ apiKey: string }>)[0]?.apiKey).toBe(
				"*",
			);
			expect(JSON.stringify(savedPayloads)).not.toContain("new-live-pool-key");
			if (readPhase === "pending") await finishRead();
		});
	}

	test("reorder and successive removals save the current first key mask, then an empty field", async () => {
		confirmAnswer = true;
		useRealProviderDetails = true;
		let pool = [
			{ ...entry("key-a", "********aaaa"), disabled: true },
			{ ...entry("key-b", "********bbbb", 1), disabled: true },
		];
		const project = () => {
			serverSettings.customApiProviders = persistedProviders().map((p) => ({
				...p,
				apiKey: pool[0]?.masked ?? "",
			}));
		};
		project();
		queryClient.setQueryData(["admin", "settings"], clone(serverSettings));
		const list = spyOn(providerKeysApi, "list").mockImplementation(async () => ({
			keys: clone(pool),
		}));
		const reorder = spyOn(providerKeysApi, "reorder").mockImplementation(async (_id, ids) => {
			pool.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
			project();
			return { keys: clone(pool) };
		});
		const remove = spyOn(providerKeysApi, "remove").mockImplementation(async (id) => {
			pool = pool.filter((key) => key.id !== id);
			project();
			return { ok: true };
		});
		for (const mock of [list, reorder, remove]) restorers.push(() => mock.mockRestore());
		await mount("/settings/providers?provider=existing");
		await type("customApiProviderName", "Unrelated order edit");
		const up = container.querySelectorAll(`[aria-label="${text("providerKeys.moveUp")}"]`)[1];
		if (!up) throw new Error("Missing second key's reorder button");
		const listsBeforeOrder = list.mock.calls.length;
		await click(up);
		expect(list.mock.calls.length).toBe(listsBeforeOrder);
		await click(button("unsavedSave"));
		for (const _remaining of [1, 0]) {
			const removeButton = container.querySelector(`[aria-label="${text("providerKeys.remove")}"]`);
			if (!removeButton) throw new Error("Missing key remove button");
			await click(removeButton);
			await type("customApiProviderName", `Unrelated removal edit ${_remaining}`);
			await click(button("unsavedSave"));
		}
		expect(
			savedPayloads.map(
				(payload) => (payload.customApiProviders as Array<{ apiKey: string }>)[0]?.apiKey,
			),
		).toEqual(["********bbbb", "********aaaa", ""]);
	});
});

describe("provider model management", () => {
	test("opens model settings from the overview without dropping provider edits", async () => {
		await mount();
		await dirtyOriginal();
		await click(button("providerFlowSettings"));
		expect(router.state.location.pathname).toBe("/settings/providers");
		expectOriginalDisabled();
		expect(warnings.at(-1)).toMatchObject({ message: text("providerFlowSaveFirst") });
		await click(button("unsavedDiscard"));
		await click(button("providerFlowSettings"));
		expect(router.state.location.pathname).toBe("/settings/models");
	});

	test("the save-and-view action opens refreshed results at the new provider's model section", async () => {
		useRealProviderDetails = true;
		let scrollTarget: Element | undefined;
		const scroll = spyOn(window.HTMLElement.prototype, "scrollIntoView").mockImplementation(
			function (this: Element) {
				scrollTarget = this;
			},
		);
		restorers.push(() => scroll.mockRestore());
		await mount("/settings/providers/add");
		await fillDraft();
		await submit();
		expect(scrollTarget?.hasAttribute("data-provider-models")).toBe(true);
		const row = container.querySelector('[data-model-value="draft:fresh-model"]');
		expect(row?.textContent).toContain(text("providerFlowDetails"));
		expect(row?.querySelector("input")).toBeNull();
		await type("modelListSearchPlaceholder", "Fresh");
		expect(container.querySelectorAll("[data-model-value]")).toHaveLength(1);
	});

	test("a failed refresh still lands on manual entry; ID alone is enough and unsaved models cannot be tested or edited", async () => {
		useRealProviderDetails = true;
		refreshError = new Error("No catalog");
		await mount();
		await openAdd();
		await fillDraft();
		await submit();
		expect(container.textContent).toContain(text("providerFlowNoModels"));
		expect(container.querySelector("[data-provider-models]")).not.toBeNull();
		await type("providerFlowUpstreamId", "not valid");
		expect(button("providerFlowAddModel").disabled).toBe(true);
		await type("providerFlowUpstreamId", "  channel:manual-id  ");
		expect(button("providerFlowAddModel").disabled).toBe(false);
		await dispatchSubmit();
		const model = {
			value: "draft:channel:manual-id",
			label: "channel:manual-id",
			provider: "draft",
		};
		expect(currentCustomDetail()?.customModels).toEqual([model]);
		await type("providerFlowUpstreamId", "channel:manual-id");
		expect(button("providerFlowAddModel").disabled).toBe(true);
		expect(container.textContent).toContain(text("providerFlowDuplicate"));
		await click(button("providerFlowDetails"));
		const testButton = container.querySelector(`button[aria-label="${text("modelTestBtn")}"]`);
		if (!testButton) throw new Error("Missing model test button");
		await click(testButton);
		expect(warnings.slice(-2)).toEqual(
			[0, 1].map(() => expect.objectContaining({ message: text("providerFlowSaveFirst") })),
		);
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(saveCalls).toBe(1);
		await click(button("unsavedSave"));
		expect(savedPayloads.at(-1)?.agent).toMatchObject({ customModels: [model] });
		expect(savedPayloads.at(-1)?.agent).not.toHaveProperty("modelProtocols");
	});

	test("small catalogs and custom models share search, duplicate checks, and scoped bulk actions", async () => {
		useRealProviderDetails = true;
		const upstream = initialSettings.customApiProviders[0];
		serverSettings = {
			...serverSettings,
			openaiProviders: [upstream],
			openaiModelsGrouped: [{ providerId: upstream.id, models: freshModels }],
			agent: {
				hiddenModels: ["existing:fresh-model"],
				modelProtocols: { "existing:fresh-model": "openai-responses" },
				customModels: [{ value: "other:mine", provider: "other", label: "Other" }],
			},
		};
		queryClient.setQueryData(["admin", "settings"], serverSettings);
		await mount("/settings/providers?provider=existing");
		await type("modelListSearchPlaceholder", "missing");
		expect(container.textContent).toContain(text("providerFlowNoMatches"));
		await type("providerFlowUpstreamId", "fresh-model");
		expect(container.textContent).toContain(text("providerFlowDuplicate"));
		await type("providerFlowUpstreamId", "mine");
		await type("providerFlowOptionalName", "Manual model");
		await dispatchSubmit();
		expect(container.querySelectorAll("[data-model-value]")).toHaveLength(2);
		await type("modelListSearchPlaceholder", " MANUAL ");
		expect(container.querySelectorAll("[data-model-value]")).toHaveLength(1);
		const hideMatches = container.querySelector(
			`button[aria-label="${text("providerFlowHideMatches")}"]`,
		);
		if (!hideMatches) throw new Error("Missing filtered visibility action");
		await click(hideMatches);
		expect(currentCustomDetail()?.hiddenModels).toEqual(
			new Set(["existing:fresh-model", "existing:mine"]),
		);
		await type("modelListSearchPlaceholder", "existing:fresh");
		expect(container.querySelector("[data-model-value]")?.textContent).toContain("fresh-model");
		await click(button("unsavedSave"));
		expect(savedPayloads.at(-1)?.agent).not.toHaveProperty("modelProtocols");
	});

	test("NUG passes the chosen source with its metadata into unified details", async () => {
		useRealProviderDetails = true;
		const model = {
			value: "gateway:channel:alpha",
			label: "Channel · Alpha",
			provider: "gateway",
			channel: "channel",
			effortLevels: [],
			available: false,
		};
		const modal = spyOn(
			await import("../narrator/model/ModelPriceModal"),
			"ModelPriceModal",
		).mockImplementation(({ model }) => <output>{model?.value}</output>);
		restorers.push(() => modal.mockRestore());
		spyOn(models, "useAllModels").mockReturnValue({
			...models.useAllModels(),
			nugByProvider: [
				{
					prefix: "gateway",
					name: "Gateway",
					models: [model],
					nugProviderId: "id-gateway",
					agentProviderType: "nug",
				},
			],
		});
		queryClient.setQueryData(["admin", "settings"], {
			...serverSettings,
			nugProviders: [
				{
					id: "id-gateway",
					name: "Gateway",
					prefix: "gateway",
					baseUrl: "https://example.com",
					apiKey: "",
					defaultModel: "",
				},
			],
		});
		await mount("/settings/providers?provider=id-gateway&section=models");
		expect(container.textContent).toContain(text("providerFlowUnavailable"));
		await click(button("providerFlowDetails"));
		expect(modal.mock.calls.at(-1)?.[0]).toMatchObject({ opened: true, model });
	});
});

describe("provider deep link", () => {
	test("`?provider=` opens the provider and follows URL changes while mounted", async () => {
		await mount("/settings/providers?provider=existing");
		expect(currentCustomDetail()?.provider.id).toBe("existing");
		expect(container.querySelector("button.mantine-ActionIcon-root")).not.toBeNull();

		// Leaving the detail returns to the overview and clears the link.
		await leaveDetail();
		expect(router.state.location.search).toEqual({});
		resetCustomDetail();

		// A link arriving while the page is already mounted (the model picker's
		// provider settings button) must still open the provider.
		await act(async () => {
			await router.navigate({ to: "/settings/providers", search: { provider: "existing" } });
		});
		expect(currentCustomDetail()?.provider.id).toBe("existing");

		// Browser back closes it again.
		resetCustomDetail();
		await act(async () => {
			router.history.back();
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(router.state.location.search).toEqual({});
		// 概览卡片现在也有 ActionIcon（删除按钮），返回按钮用 testid 认。
		expect(container.querySelector('[data-testid="provider-config-back"]')).toBeNull();
	});
});

describe("provider deep link resolution", () => {
	test("a prefix opens the configured provider, case-insensitively", async () => {
		await mount("/settings/providers?provider=EXISTING");
		expect(currentCustomDetail()?.provider.id).toBe("existing");
	});

	test("a prefix link still opens the provider when its group loads before the provider list", async () => {
		// The overview groups come from the models query, the provider list from the
		// settings query; a group can exist before its provider id is known. A one-shot
		// resolution in that window used to settle on the bare prefix: an empty detail.
		// As in real settings, the provider id differs from its model prefix.
		serverSettings = {
			...clone(initialSettings),
			customApiProviders: [
				{ ...initialSettings.customApiProviders[0], id: "xiaomi-id", prefix: "xiaomi" },
			],
		};
		queryClient.removeQueries({ queryKey: ["admin", "settings"] });
		const ready = Promise.withResolvers<void>();
		spyOn(api, "getSettings").mockImplementation(async () => {
			await ready.promise;
			return clone(serverSettings);
		});
		spyOn(models, "useAllModels").mockReturnValue({
			providerLabels: { xiaomi: "Xiaomi" },
			codexModels: [],
			commandcodeModels: [],
			antigravityModels: [],
			openaiByProvider: [
				{
					prefix: "xiaomi",
					name: "Xiaomi",
					models: [{ value: "xiaomi:mimo", label: "mimo", provider: "xiaomi" }],
				},
			],
			anthropicByProvider: [],
			geminiByProvider: [],
			nugByProvider: [],
			pluginProviderGroups: [],
		} as unknown as ReturnType<typeof models.useAllModels>);
		await mount("/settings/providers?provider=xiaomi");
		expect(currentCustomDetail()).toBeUndefined();
		await act(async () => {
			ready.resolve();
		});
		for (let i = 0; i < 20 && !currentCustomDetail(); i++) {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 5));
			});
		}
		expect(currentCustomDetail()?.provider.id).toBe("xiaomi-id");
	});

	test("a prefix with no configured provider shows the overview, not an empty detail", async () => {
		// A custom model under a prefix no provider owns still forms an overview group; a
		// bare prefix with no provider behind it must never become the open detail.
		serverSettings = {
			...clone(initialSettings),
			agent: {
				...initialSettings.agent,
				customModels: [{ value: "xiaomi:mimo-v2.6-pro", label: "MiMo", provider: "xiaomi" }],
			},
		};
		await mount("/settings/providers?provider=xiaomi");
		expect(currentCustomDetail()).toBeUndefined();
		expect(container.querySelector('[data-testid="provider-config-back"]')).toBeNull();
		expect(container.querySelector('a[href="/settings/providers/add"]')).not.toBeNull();
	});
});

describe("provider add nested route", () => {
	test("overview Link opens a page, retaining outer navigation and hiding overview/save controls", async () => {
		await mount();
		await dirtyOriginal();
		await openAdd();
		expect(container.querySelector('[role="dialog"]')).toBeNull();
		expect(container.querySelector("[data-app-shell]")).not.toBeNull();
		expect(container.querySelector('[aria-label="Application navigation"]')).not.toBeNull();
		expect(container.querySelector('[aria-label="Settings navigation"]')).not.toBeNull();
		expect(container.querySelector('a[href="/settings/providers/add"]')).toBeNull();
		expect(container.textContent).not.toContain(text("unsavedSave"));
		expectNoSave();
	});

	for (const action of ["cancel", "browser back"] as const) {
		test(`${action} creates no provider and retains the parent's unsaved reducer state`, async () => {
			await mount();
			await dirtyOriginal();
			await openAdd();
			await click(button("addProviderCompletions"));
			await type("addProviderName", "Discard this draft");
			await type("addProviderBaseUrl", "https://discard.example/v1");
			if (action === "cancel") await click(button("addProviderCancel"));
			else
				await act(async () => {
					router.history.back();
				});
			expect(router.state.location.pathname).toBe("/settings/providers");
			expectOriginalDisabled();
			// codex + CommandCode + Antigravity + existing。
			expect(providerButtons()).toHaveLength(4);
			expect(container.textContent).not.toContain("Discard this draft");
			expectNoSave();
		});
	}

	for (const [protocol, key, method] of protocols) {
		test(`adding ${protocol} saves only the new record, refreshes its persisted ID and retains prior edits`, async () => {
			await mount();
			await dirtyOriginal();
			await openAdd();
			await fillDraft(key);
			await submit();
			const field = protocol === "nug" ? "nugProviders" : "customApiProviders";
			const draft = protocol === "nug" ? nugDetail?.providers[0] : customDetail?.provider;
			expect(draft).toMatchObject({
				name: "New draft",
				prefix: "draft",
				baseUrl: "https://draft.example/v1",
				apiKey: "draft-secret",
			});
			expect(draft?.id).toMatch(/^[A-Za-z0-9_-]{21}$/);
			if (protocol !== "nug") {
				expect(customDetail?.provider.protocol).toBe(protocol);
				expect(customDetail?.isProviderDirty?.(draft?.id ?? "")).toBe(false);
			}
			expect(saveCalls).toBe(1);
			expect(Object.keys(savedPayloads[0] ?? {})).toEqual([field]);
			expect(refreshCalls).toEqual([{ method, id: draft?.id ?? "" }]);
			expect(persistedProviders().find((provider) => provider.id === "existing")).toEqual(
				initialSettings.customApiProviders[0],
			);
			expect(serverSettings.agent).toEqual(initialSettings.agent);
			expect(
				persistedProviders(field).find((provider) => provider.id === draft?.id)?.groupModels,
			).toEqual(freshModels);
			for (const cacheKey of [["admin", "settings"], ["settings"]])
				expect(queryClient.getQueryData<Record<string, unknown>>(cacheKey)).toEqual(serverSettings);
			for (const options of requestOptions.filter(Boolean)) {
				expect(options).toMatchObject({ maxResponseBytes: 8 * 1024 * 1024 });
				expect((options as { signal: AbortSignal }).signal).toBeInstanceOf(AbortSignal);
			}
			await leaveDetail();
			expectOriginalDisabled();
			expect(container.textContent).toContain(text("unsavedSave"));
			// codex + CommandCode + Antigravity + existing + 新增的 draft。
			expect(providerButtons()).toHaveLength(5);
		});
	}

	for (const lostResponse of [false, true]) {
		test(`save failure retains form/key and stable retry ID without duplicate (persisted=${lostResponse})`, async () => {
			await mount();
			await openAdd();
			await fillDraft();
			saveError = new Error("Save failed deliberately");
			persistBeforeError = lostResponse;
			await dispatchSubmit();
			expect(router.state.location.pathname).toBe("/settings/providers/add");
			expect(container.textContent).toContain("Save failed deliberately");
			expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe(
				"draft-secret",
			);
			expect(refreshCalls).toHaveLength(0);
			const first = (savedPayloads[0]?.customApiProviders as Array<{ id: string }>).at(-1)?.id;
			saveError = undefined;
			await submit();
			expect(saveCalls).toBe(2);
			expect(customDetail?.provider.id).toBe(first);
			expect(persistedProviders().filter((provider) => provider.id === first)).toHaveLength(1);
			expect(refreshCalls).toHaveLength(1);
		});
	}

	test("protocol switching after a lost save response preserves key and moves the same ID between arrays", async () => {
		await mount();
		await openAdd();
		await fillDraft();
		saveError = new Error("Lost save response");
		persistBeforeError = true;
		await dispatchSubmit();
		const id = persistedProviders().at(-1)?.id as string;
		await click(button("addProviderNug"));
		expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe(
			"draft-secret",
		);
		await type("addProviderName", "New draft");
		await type("addProviderBaseUrl", "https://draft.example/v1");
		await type("providerPrefix", "draft");
		saveError = undefined;
		await submit();
		expect(nugDetail?.providers[0]?.id).toBe(id);
		expect(persistedProviders().some((provider) => provider.id === id)).toBe(false);
		expect(
			persistedProviders("nugProviders").filter((provider) => provider.id === id),
		).toHaveLength(1);
		expect(refreshCalls).toEqual([{ method: "nugRefreshProviderModels", id }]);
		expect(Object.keys(savedPayloads[1] ?? {}).sort()).toEqual([
			"customApiProviders",
			"nugProviders",
		]);
	});

	test("an existing dirty provider edit is retained locally but never sent with the new record", async () => {
		await mount();
		await click(providerButton("Existing provider"));
		await act(async () =>
			customDetail?.onProvidersChange((providers) =>
				providers.map((provider) => ({ ...provider, name: "Unsaved existing edit" })),
			),
		);
		expect(container.querySelector("h3")?.textContent).toBe("Unsaved existing edit");
		await leaveDetail();
		await openAdd();
		await fillDraft();
		await submit();
		expect(persistedProviders().find((provider) => provider.id === "existing")?.name).toBe(
			"Existing provider",
		);
		await leaveDetail();
		expect(container.textContent).toContain(text("unsavedSave"));
		expect(queryProviderButton("Existing provider")).toBeUndefined();
		await click(providerButton("Unsaved existing edit"));
		expect(customDetail?.provider.name).toBe("Unsaved existing edit");
		expect(customDetail?.isProviderDirty?.("existing")).toBe(true);
	});

	test("refresh failure returns to the saved configuration and reports a yellow warning", async () => {
		await mount();
		await openAdd();
		await fillDraft();
		refreshError = new Error("Refresh failed deliberately");
		await submit();
		expect(saveCalls).toBe(1);
		expect(customDetail?.provider.name).toBe("New draft");
		expect(customDetail?.isProviderDirty?.(customDetail.provider.id)).toBe(false);
		expect(warnings).toContainEqual(
			expect.objectContaining({ color: "yellow", title: text("addProviderSavedRefreshFailed") }),
		);
		expect(queryClient.getQueryData<Record<string, unknown>>(["admin", "settings"])).toEqual(
			serverSettings,
		);
	});

	test("new creation does not persist an existing local deletion", async () => {
		await mount();
		await click(providerButton("Existing provider"));
		await act(async () =>
			customDetail?.onProvidersChange((providers) =>
				providers.filter((provider) => provider.id !== "existing"),
			),
		);
		// The removed provider no longer resolves from `?provider=`, so the page is back
		// on the overview instead of an empty detail view.
		expect(container.querySelector("button.mantine-ActionIcon-root")).toBeNull();
		await openAdd();
		await fillDraft();
		await submit();
		expect(persistedProviders().some((provider) => provider.id === "existing")).toBe(true);
		await leaveDetail();
		expect(container.textContent).not.toContain("Existing provider");
		expect(container.textContent).toContain(text("unsavedSave"));
	});

	test("duplicate programmatic submits are guarded during a pending request", async () => {
		let release = () => {};
		saveGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		await mount();
		await openAdd();
		await fillDraft();
		await dispatchSubmit(2);
		expect(router.state.location.pathname).toBe("/settings/providers/add");
		expect(container.querySelector("fieldset")?.hasAttribute("disabled")).toBe(true);
		await dispatchSubmit();
		expect(saveCalls).toBe(1);
		await act(async () => {
			release();
		});
		expect(router.state.location.pathname).toBe("/settings/providers");
		expect(refreshCalls).toHaveLength(1);
	});

	test("browser back while saving never navigates back or selects the completed provider", async () => {
		let release = () => {};
		saveGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		await mount();
		await openAdd();
		await fillDraft();
		await dispatchSubmit();
		await act(async () => {
			router.history.back();
		});
		expect(router.state.location.pathname).toBe("/settings/providers");
		await act(async () => {
			release();
		});
		expect(router.state.location.pathname).toBe("/settings/providers");
		expect(container.querySelector("[data-custom-detail]")).toBeNull();
		expect(container.textContent).toContain("New draft");
		expect(saveCalls).toBe(1);
	});

	for (const status of [
		"completed",
		"failed",
		"cancelled",
		"pending",
		"pending-cancel-failure",
	] as const)
		test(`TokenDance whole-page remount restores dirty key/sets and add form (${status})`, async () => {
			await mount();
			const baseline = providersStateFromSettings(initialSettings);
			const local = structuredClone(baseline);
			local.customApiProviders[0] = {
				...baseline.customApiProviders[0],
				name: "Recovered dirty edit",
				apiKey: "unsaved-other-key",
			};
			local.hiddenModels.add("existing:hidden");
			const snapshot: TokenDanceDraftSnapshot = tokenDanceDraftSnapshot(
				local,
				createSnapshot(baseline),
				{
					query: "",
					category: "all",
					presetId: "deepseek",
					showConfig: true,
					draft: {
						protocol: "openai-responses",
						name: "Unsubmitted API",
						baseUrl: "https://api.deepseek.com/v1",
						prefix: "new",
						apiKey: "new-unsaved-key",
					},
				},
			);
			await act(async () => root?.unmount());
			root = createRoot(container);
			serverSettings = {
				...clone(initialSettings),
				tokendance: {
					connected: true,
					name: "TokenDance fresh",
					disabled: false,
					generation: 9,
					models: [
						{
							id: "raw:model",
							name: "Fresh platform model",
							context_length: 64000,
							supported_protocols: ["openai:responses"],
						},
					],
				},
			};
			queryClient.setQueryData(["admin", "settings"], serverSettings);
			sessionStorage.setItem(TOKENDANCE_FLOW_MARKER, `remount-${status}`);
			const serverStatus = status === "pending-cancel-failure" ? "pending" : status;
			const restoreSpy = spyOn(api, "tokenDanceDraftRestore").mockResolvedValue({
				status: serverStatus,
				draftSnapshot: snapshot,
			});
			const cancelSpy = spyOn(api, "tokenDanceOAuthCancel").mockImplementation(async () => {
				if (status === "pending-cancel-failure")
					throw new Error("server restarted after successful claim");
				return { ok: true };
			});
			restorers.push(
				() => restoreSpy.mockRestore(),
				() => cancelSpy.mockRestore(),
			);
			await mount();
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 30));
			});
			expect(restoreSpy).toHaveBeenCalledTimes(1);
			expect(cancelSpy).toHaveBeenCalledTimes(serverStatus === "pending" ? 1 : 0);
			expect(sessionStorage.getItem(TOKENDANCE_FLOW_MARKER)).toBeNull();
			if (status === "completed") {
				expect(router.state.location.pathname).toBe("/settings/providers");
				await openAdd();
			}
			expect(router.state.location.pathname).toBe("/settings/providers/add");
			const password = container.querySelector<HTMLInputElement>('input[type="password"]');
			expect(password?.value).toBe("new-unsaved-key");
			await click(button("addProviderCancel"));
			await click(providerButton("Recovered dirty edit"));
			expect(customDetail?.provider.name).toBe("Recovered dirty edit");
			expect(customDetail?.provider.apiKey).toBe("unsaved-other-key");
			expect(customDetail?.hiddenModels.has("existing:hidden")).toBe(true);
			expect((serverSettings.tokendance as { generation: number }).generation).toBe(9);
			expect(saveCalls).toBe(0);
		});

	for (const reason of ["expired", "actor mismatch", "server restarted"])
		test(`TokenDance ${reason} clears marker and shows draft recovery warning`, async () => {
			sessionStorage.setItem(TOKENDANCE_FLOW_MARKER, `failure-${reason}`);
			const restoreSpy = spyOn(api, "tokenDanceDraftRestore").mockRejectedValue(new Error(reason));
			restorers.push(() => restoreSpy.mockRestore());
			await mount();
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 30));
			});
			expect(restoreSpy).toHaveBeenCalledTimes(1);
			expect(sessionStorage.getItem(TOKENDANCE_FLOW_MARKER)).toBeNull();
			expect(container.textContent).toContain(text("tokendance.draftUnavailable"));
			expect(saveCalls).toBe(0);
		});

	test("fresh settings failure leaves snapshot unclaimed and marker retryable", async () => {
		const baseline = providersStateFromSettings(initialSettings);
		const local = structuredClone(baseline);
		local.customApiProviders[0] = {
			...baseline.customApiProviders[0],
			apiKey: "retry-preserved-key",
		};
		const snapshot = tokenDanceDraftSnapshot(local, createSnapshot(baseline));
		sessionStorage.setItem(TOKENDANCE_FLOW_MARKER, "fresh-retry-flow");
		const freshSpy = spyOn(api, "getSettings").mockRejectedValue(
			new Error("temporary network failure"),
		);
		const restoreSpy = spyOn(api, "tokenDanceDraftRestore").mockResolvedValue({
			status: "completed",
			draftSnapshot: snapshot,
		});
		restorers.push(
			() => freshSpy.mockRestore(),
			() => restoreSpy.mockRestore(),
		);
		await mount();
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(restoreSpy).not.toHaveBeenCalled();
		expect(sessionStorage.getItem(TOKENDANCE_FLOW_MARKER)).toBe("fresh-retry-flow");
		expect(container.textContent).toContain(text("tokendance.settingsUnavailable"));
		freshSpy.mockResolvedValue(clone(serverSettings));
		await click(button("tokendance.retryRestore"));
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(restoreSpy).toHaveBeenCalledTimes(1);
		expect(sessionStorage.getItem(TOKENDANCE_FLOW_MARKER)).toBeNull();
		await click(providerButton("Existing provider"));
		expect(customDetail?.provider.apiKey).toBe("retry-preserved-key");
	});

	test("TokenDance appears only when connected in platform and local-only delete is guarded", async () => {
		await mount();
		expect(container.textContent).not.toContain("TokenDance fresh");
		await act(async () => root?.unmount());
		root = createRoot(container);
		serverSettings = {
			...clone(initialSettings),
			tokendance: {
				connected: true,
				name: "TokenDance fresh",
				disabled: false,
				generation: 1,
				models: [],
			},
		};
		queryClient.setQueryData(["admin", "settings"], serverSettings);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const deleteSpy = spyOn(api, "tokenDanceDeleteConnection").mockImplementation(async () => {
			await gate;
			serverSettings = {
				...serverSettings,
				tokendance: {
					connected: false,
					name: "TokenDance",
					disabled: false,
					generation: 2,
					models: [],
				},
			};
		});
		restorers.push(() => deleteSpy.mockRestore());
		await mount();
		await click(providerButton("TokenDance fresh"));
		await click(button("tokendance.delete"));
		expect(deleteSpy).not.toHaveBeenCalled();
		confirmAnswer = true;
		const remove = button("tokendance.delete");
		await click(remove);
		expect(remove.disabled).toBe(true);
		await click(remove);
		expect(deleteSpy).toHaveBeenCalledTimes(1);
		await act(async () => {
			release();
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(container.textContent).not.toContain("TokenDance fresh");
		expect(container.textContent).toContain("Existing provider");
		expect(saveCalls).toBe(0);
	});

	test("successful TokenDance callback opens its detail with unified hide/show model controls", async () => {
		serverSettings = {
			...clone(initialSettings),
			agent: { hiddenModels: ["existing:keep"], disabledProviders: [] },
			tokendance: {
				connected: true,
				name: "TokenDance fresh",
				disabled: false,
				generation: 1,
				models: [
					{
						id: "raw:model",
						name: "Platform model",
						context_length: 64000,
						supported_protocols: ["openai:responses"],
					},
					{
						id: "second",
						name: "Second model",
						context_length: 32000,
						supported_protocols: ["anthropic:messages"],
					},
				],
			},
		};
		queryClient.setQueryData(["admin", "settings"], serverSettings);
		// Row windows come from the catalog's model description, which reports the platform's value.
		queryClient.setQueryData(["model-catalog", "model", "tokendance:raw:model"], {
			model: "tokendance:raw:model",
			matchedVia: "none",
			modelWideEditable: false,
			effective: { contextWindow: { value: 64000, origin: "upstream" } },
		});
		const complete = spyOn(tokenDanceFlow, "completeTokenDanceCallback").mockResolvedValue(true);
		restorers.push(() => complete.mockRestore());
		await mount("/settings/providers/tokendance/callback");
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(router.state.location.pathname).toBe("/settings/providers");
		expect(router.state.location.search).toMatchObject({ provider: "tokendance" });
		expect(container.textContent).toContain("tokendance:raw:model");
		expect(container.textContent).toContain("Platform model");
		const modelRow = () =>
			container.querySelector<HTMLElement>('[data-model-value="tokendance:raw:model"]');
		expect(modelRow()?.textContent).toContain("64k");
		expect(modelRow()?.textContent).toContain(text("providerFlowDetails"));
		expect(modelRow()?.querySelector("input")).toBeNull();
		const visibility = modelRow()?.querySelector(
			`button[aria-label="${text("providerFlowHideModel")}"]`,
		);
		if (!visibility) throw new Error("Missing unified visibility control");
		await click(visibility);
		expect(modelRow()?.style.opacity).toBe("0.5");
		await click(button("unsavedSave"));
		expect((savedPayloads.at(-1)?.agent as { hiddenModels: string[] }).hiddenModels).toEqual(
			expect.arrayContaining(["existing:keep", "tokendance:raw:model"]),
		);
		const batch = container.querySelector(`button[aria-label="${text("hideAllModels")}"]`);
		if (!batch) throw new Error("Missing unified batch visibility control");
		await click(batch);
		await click(button("unsavedSave"));
		expect((savedPayloads.at(-1)?.agent as { hiddenModels: string[] }).hiddenModels).toEqual(
			expect.arrayContaining(["existing:keep", "tokendance:raw:model", "tokendance:second"]),
		);
		await click(batch);
		await click(button("unsavedSave"));
		expect((savedPayloads.at(-1)?.agent as { hiddenModels: string[] }).hiddenModels).toEqual([
			"existing:keep",
		]);
	});
	test("successful TokenDance refresh clears transient recovery action at the same generation", async () => {
		serverSettings = {
			...clone(initialSettings),
			tokendance: {
				connected: true,
				name: "TokenDance fresh",
				disabled: false,
				generation: 1,
				models: [],
			},
		};
		queryClient.setQueryData(["admin", "settings"], serverSettings);
		const refreshSpy = spyOn(api, "tokenDanceRefreshModels")
			.mockRejectedValueOnce(new ApiError("redacted", 402, { recoveryAction: "top_up_balance" }))
			.mockResolvedValue({ models: [] });
		restorers.push(() => refreshSpy.mockRestore());
		await mount();
		await click(providerButton("TokenDance fresh"));
		await click(button("tokendance.refresh"));
		expect(container.textContent).toContain(text("tokendance.top_up_balance"));
		await click(button("tokendance.refresh"));
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(container.textContent).not.toContain(text("tokendance.top_up_balance"));
		expect(refreshSpy).toHaveBeenCalledTimes(2);
	});

	test("TokenDance overview switch drafts locally and only persists via the save bar", async () => {
		serverSettings = {
			...clone(initialSettings),
			tokendance: {
				connected: true,
				name: "TokenDance fresh",
				disabled: false,
				generation: 1,
				models: [],
			},
		};
		queryClient.setQueryData(["admin", "settings"], serverSettings);
		const updateSpy = spyOn(api, "tokenDanceUpdateConnection").mockImplementation(
			async (disabled) => {
				const connection = {
					...(serverSettings.tokendance as {
						connected: boolean;
						name: string;
						disabled: boolean;
						generation: number;
						models: [];
					}),
					disabled,
				};
				serverSettings = { ...serverSettings, tokendance: connection };
				return connection;
			},
		);
		restorers.push(() => updateSpy.mockRestore());
		await mount();
		const toggle = providerToggle("TokenDance fresh");
		// 点击只写草稿：不触发任何连接接口，且底部保存条出现。
		await act(async () => {
			toggle.dispatchEvent(new Event("click", { bubbles: true }));
		});
		expect(updateSpy).toHaveBeenCalledTimes(0);
		expect(saveCalls).toBe(0);
		expect(container.textContent).toContain(text("unsavedSave"));
		expect(container.textContent).toContain(text("unsavedDiscard"));
		// 保存条是唯一的提交点：点「保存更改」并确认停用后才写连接与 settings。
		confirmAnswer = true;
		await click(button("unsavedSave"));
		expect(updateSpy).toHaveBeenCalledTimes(1);
		expect(updateSpy.mock.calls[0]?.[0]).toBe(true);
		expect(saveCalls).toBe(1);
		expect(
			(savedPayloads.at(-1)?.agent as { disabledProviders?: string[] }).disabledProviders,
		).not.toContain("tokendance");
	});

	test("TokenDance detail enable switch drafts locally too", async () => {
		confirmAnswer = true;
		serverSettings = {
			...clone(initialSettings),
			tokendance: {
				connected: true,
				name: "TokenDance fresh",
				disabled: false,
				generation: 1,
				models: [],
			},
		};
		queryClient.setQueryData(["admin", "settings"], serverSettings);
		const updateSpy = spyOn(api, "tokenDanceUpdateConnection").mockImplementation(
			async (disabled) => {
				const connection = {
					...(serverSettings.tokendance as {
						connected: boolean;
						name: string;
						disabled: boolean;
						generation: number;
						models: [];
					}),
					disabled,
				};
				serverSettings = { ...serverSettings, tokendance: connection };
				return connection;
			},
		);
		restorers.push(() => updateSpy.mockRestore());
		await mount();
		await click(providerButton("TokenDance fresh"));
		// 详情页的「启用」开关同样只写草稿，不直接改连接记录。
		// The shared "use for auto models" switch sits above it; skip that one.
		const toggle = container.querySelector<HTMLInputElement>(
			'input[type="checkbox"]:not([data-auto-participation])',
		);
		if (!toggle) throw new Error("Missing detail enable switch");
		await act(async () => {
			toggle.dispatchEvent(new Event("click", { bubbles: true }));
		});
		expect(updateSpy).toHaveBeenCalledTimes(0);
		expect(saveCalls).toBe(0);
		expect(container.textContent).toContain(text("unsavedSave"));
		await click(button("unsavedSave"));
		expect(updateSpy).toHaveBeenCalledTimes(1);
	});

	test("codex overview switch drafts locally and reorders only after saving", async () => {
		// codex 无凭据（codexAvailable 缺失）：排序过去会把它压在平台分区末尾，
		// 开关切了也不动。现在排序只看已保存的开关状态，无凭据只影响徽章。
		// 概览按「平台集成 / 自定义」分区渲染，排序语义是分区内 active 在前、
		// inactive 沉底 —— 所以断言 codex 与 CommandCode 的分区内相对顺序。
		serverSettings = clone(initialSettings);

		await mount();
		const cardIndex = (name: string) => providerButtons().indexOf(providerButton(name));
		// 两者都启用时按名称排列。
		expect(cardIndex("codex")).toBeLessThan(cardIndex("CommandCode"));
		const toggle = providerToggle("codex");
		// 点击只写草稿：不落库、保存条出现、卡片顺序不动。
		await act(async () => {
			toggle.dispatchEvent(new Event("click", { bubbles: true }));
		});
		expect(saveCalls).toBe(0);
		expect(container.textContent).toContain(text("unsavedSave"));
		expect(cardIndex("codex")).toBeLessThan(cardIndex("CommandCode"));
		// 保存后才重排一次：codex 在平台分区内沉底。
		confirmAnswer = true;
		await click(button("unsavedSave"));
		expect(saveCalls).toBe(1);
		expect(
			(savedPayloads.at(-1)?.agent as { disabledProviders?: string[] }).disabledProviders,
		).toContain("codex");
		expect(cardIndex("codex")).toBeGreaterThan(cardIndex("CommandCode"));
	});

	test("overview orders configured names naturally and exposes protocol separately from the button name", async () => {
		const relayName = "Relay 10 East Dedicated Gateway for Gemini Research and Production";
		const template = initialSettings.customApiProviders[0];
		serverSettings = {
			...clone(initialSettings),
			customApiProviders: [
				{ ...template, name: "AAA Disabled", id: "relay-1", prefix: "relay-1", disabled: true },
				{
					...template,
					name: `  ${relayName}  `,
					id: "relay-10",
					prefix: "relay-10",
					protocol: "gemini-compatible",
					geminiTransport: "interactions",
				},
				{ ...template, name: "Relay 2 West", id: "relay-2", prefix: "relay-2" },
			],
		};
		queryClient.setQueryData(["admin", "settings"], serverSettings);
		await mount();

		const names = providerButtons().map(providerButtonLabel);
		expect(names.slice(-3)).toEqual(["Relay 2 West", relayName, "AAA Disabled"]);
		const geminiProvider = providerButton(relayName);
		expect(geminiProvider.textContent).toContain(text("customApiProtocolGeminiCompatible"));
		expect(geminiProvider.textContent).toContain(text("geminiTransportInteractionsShort"));
		expect(geminiProvider.contains(providerToggle(relayName))).toBe(false);
		await click(geminiProvider);
		expect(currentCustomDetail()?.provider.id).toBe("relay-10");
		expect(container.querySelector("h3")?.textContent).toBe(relayName);
	});

	test("slow settings keep the add-page title and back navigation visible", async () => {
		let release!: () => void;
		settingsGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		queryClient.removeQueries({ queryKey: ["admin", "settings"] });
		await mount("/settings/providers/add");
		expect(container.querySelector('[data-testid="providers-settings-skeleton"]')).not.toBeNull();
		expect(container.textContent).toContain(text("addProvider"));
		expect(button("addProviderBack")).toBeDefined();
		expect(container.textContent).not.toContain(text("providerFlowSaveAndView"));

		await act(async () => {
			release();
			await settingsGate;
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(container.querySelector('[data-testid="providers-settings-skeleton"]')).toBeNull();
		expect(button("addProviderCancel")).toBeDefined();
	});

	test("direct entry to add initializes the parent and cancellation returns to providers", async () => {
		await mount("/settings/providers/add");
		expect(container.querySelector('[role="dialog"]')).toBeNull();
		await click(button("addProviderCancel"));
		expect(router.state.location.pathname).toBe("/settings/providers");
		expect(container.textContent).toContain("Existing provider");
		// codex + CommandCode + Antigravity + existing。
		expect(providerButtons()).toHaveLength(4);
		expectNoSave();
	});
});

describe("草稿删除供应商", () => {
	function removeButton() {
		return container.querySelector<HTMLButtonElement>(
			`button[aria-label="${text("providerDelete")}"]`,
		);
	}

	async function deleteFromDetail() {
		useRealProviderDetails = true;
		await mount("/settings/providers");
		expect(removeButton()).toBeNull();
		await click(providerButton("Existing provider"));
		expect(currentCustomDetail()?.provider.id).toBe("existing");
		const remove = removeButton();
		if (!remove) throw new Error("Missing delete button in provider settings");
		await click(remove);
		// Cached model groups can outlive the draft connection until the save is sent.
		expect(queryProviderButton("Existing provider")).toBeUndefined();
		expect(providerButtons()).toHaveLength(3);
		expectNoSave();
	}

	test("详情可删除，放弃更改后恢复供应商", async () => {
		await deleteFromDetail();
		await click(button("unsavedDiscard"));
		// 恢复草稿时 URL 仍指向原来的详情页。
		expect(currentCustomDetail()?.provider.id).toBe("existing");
		expect(removeButton()).not.toBeNull();
		await leaveDetail();
		expect(queryProviderButton("Existing provider")).toBeDefined();
	});

	test("详情删除只在保存并确认后提交供应商列表", async () => {
		await deleteFromDetail();
		// 不确认就不保存，草稿还在。
		await click(button("unsavedSave"));
		expect(saveCalls).toBe(0);
		expect(container.textContent).toContain(text("unsavedSave"));
		confirmAnswer = true;
		await click(button("unsavedSave"));
		expect(saveCalls).toBe(1);
		expect(savedPayloads[0]?.customApiProviders).toEqual([]);
		expect(persistedProviders()).toEqual([]);
		expect(queryProviderButton("Existing provider")).toBeUndefined();
		expect(container.textContent).not.toContain(text("unsavedSave"));
	});
});

describe("Antigravity 默认关闭", () => {
	const askedAntigravity = () =>
		(globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(([url]) =>
			String(url).includes("/settings/antigravity"),
		);

	test("没有开启时不读取它的状态；开关先进草稿，保存后才生效", async () => {
		await mount("/settings/providers?provider=antigravity");
		const toggle = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(
			(input) =>
				input
					.closest("label, .mantine-Switch-root")
					?.textContent?.includes(settingsLocale.antigravity.enabled),
		);
		if (!toggle) throw new Error("Missing the Antigravity switch");
		expect(toggle.checked).toBe(false);
		expect(container.textContent).toContain(settingsLocale.antigravity.enabledHint);
		expect(askedAntigravity()).toEqual([]);

		// linkedom dispatches clicks without the browser's default checkbox toggle.
		toggle.checked = true;
		await click(toggle);
		expect(saveCalls).toBe(0);
		expect(askedAntigravity()).toEqual([]);
		await click(button("unsavedSave"));
		expect(savedPayloads[0]?.antigravity).toEqual({ enabled: true });
	});

	test("打开供应商页面和别的供应商都不会读取它的状态", async () => {
		await mount("/settings/providers");
		await click(providerButton("Existing provider"));
		expect(askedAntigravity()).toEqual([]);
	});
});
