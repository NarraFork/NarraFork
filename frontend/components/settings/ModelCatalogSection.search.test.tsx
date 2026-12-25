import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { MantineProvider, Select } from "@mantine/core";
import type { AutoModelInfo } from "@shared/auto-model";
import type { ModelDescription } from "@shared/model-catalog/schema/api";
import type { ModelLibrary } from "@shared/model-library";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import i18next, { type i18n } from "i18next";
import { parseHTML } from "linkedom";
import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { modelCatalogKeys } from "../../hooks/useModelCatalog";
import { useAllModels } from "../../hooks/useModels";
import { api } from "../../lib/api";
import { clearToken, setToken } from "../../lib/api/client";
import { modelCatalogApi } from "../../lib/api/model-catalog";
import commonEn from "../../locales/en/common.json";
import narratorEn from "../../locales/en/narrator.json";
import settingsEn from "../../locales/en/settings.json";
import { ConfirmDialogProvider } from "../common/ConfirmDialogProvider";
import { ModelPriceModal } from "../narrator/model/ModelPriceModal";
import OpenSessionModelSelect from "../outline/task-board/OpenSessionModelSelect";
import { ModelCatalogSection } from "./ModelCatalogSection";

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;
let instance: i18n;
let originalFetch: typeof fetch;
let autoSpy: ReturnType<typeof spyOn<typeof modelCatalogApi, "autoModels">>;
let makeEvent: (type: string) => Event;
let setNativeValue: (input: HTMLInputElement, value: string) => void;
const globals = new Map<string, PropertyDescriptor | undefined>();
const patches: { target: object; key: string; descriptor: PropertyDescriptor | undefined }[] = [];
const frames = new Set<ReturnType<typeof setTimeout>>();
let selections: string[];
let latestModels: ReturnType<typeof useAllModels> | undefined;

const settings = {
	agent: {
		defaultModel: "auto:gpt-6-astra",
		summaryModel: "__default__",
		hiddenModels: ["edge:hidden-entry"],
		disabledProviders: [],
		autoExcludedProviders: [],
		customModels: [],
	},
	openaiProviders: [
		{ id: "edge-provider", prefix: "edge", name: "Example Cloud", apiKey: "test-key" },
		{ id: "disabled-provider", prefix: "disabled", name: "Disabled Cloud", disabled: true },
	],
	openaiModelsGrouped: [
		{
			providerId: "edge-provider",
			providerName: "Example Cloud",
			models: [{ id: "gpt-6-astra" }, { id: "hidden-entry" }],
		},
		{
			providerId: "disabled-provider",
			providerName: "Disabled Cloud",
			models: [{ id: "retired" }],
		},
	],
	nugProviders: [{ id: "nug-provider", prefix: "nug", name: "Gateway Hub", apiKey: "test-key" }],
	nugModelsGrouped: [
		{
			providerId: "nug-provider",
			providerName: "Gateway Hub",
			models: [{ id: "opaque-id", name: "Friendly card", model: "kimi-k3", channel: "moonshot" }],
		},
	],
};
const autoModels: AutoModelInfo[] = [
	{
		value: "auto:gpt-6-astra",
		modelId: "gpt-6-astra",
		name: "GPT 6 Astra",
		family: "gpt",
		sources: [
			{ value: "edge:gpt-6-astra", provider: "edge", available: true, subscription: false },
		],
	},
];

function patch(target: object, key: string, descriptor: PropertyDescriptor) {
	patches.push({ target, key, descriptor: Object.getOwnPropertyDescriptor(target, key) });
	Object.defineProperty(target, key, { ...descriptor, configurable: true });
}

function installDom() {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	makeEvent = (type) => new window.Event(type, { bubbles: true });
	const inputProto = window.HTMLInputElement.prototype;
	const valueSetter = Object.getOwnPropertyDescriptor(inputProto, "value")?.set;
	if (!valueSetter) throw new Error("missing native input value setter");
	setNativeValue = (input, value) => valueSetter.call(input, value);
	const typeDescriptor = Object.getOwnPropertyDescriptor(inputProto, "type");
	if (typeDescriptor?.get) {
		const nativeGet = typeDescriptor.get;
		patch(inputProto, "type", {
			...typeDescriptor,
			get(this: HTMLInputElement) {
				return nativeGet.call(this) ?? "text";
			},
		});
	}
	for (const key of ["attachEvent", "detachEvent", "select", "setSelectionRange"]) {
		patch(inputProto, key, { value: () => {} });
	}
	patch(window.HTMLElement.prototype, "scrollIntoView", { value: () => {} });
	(window.document as unknown as Record<string, unknown>).oninput = null;
	const style = () =>
		new Proxy({}, { get: (_target, key) => (key === "getPropertyValue" ? () => "" : "") });
	const matchMedia = () => ({
		matches: false,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
	});
	const raf = (callback: FrameRequestCallback) => {
		const timer = setTimeout(() => {
			frames.delete(timer);
			callback(Date.now());
		}, 0);
		frames.add(timer);
		return timer;
	};
	const storage = new Map<string, string>();
	const values: Record<string, unknown> = {
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		HTMLInputElement: window.HTMLInputElement,
		Element: window.Element,
		Node: window.Node,
		Document: window.Document,
		ShadowRoot: class {},
		Event: window.Event,
		getComputedStyle: style,
		matchMedia,
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		requestAnimationFrame: raf,
		cancelAnimationFrame: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
		localStorage: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
		},
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const [key, value] of Object.entries(values)) {
		globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
	}
	Object.assign(window, {
		getComputedStyle: style,
		matchMedia,
		requestAnimationFrame: raf,
		cancelAnimationFrame: values.cancelAnimationFrame,
	});
}

function description(model: string, catalogName: string, customized = false): ModelDescription {
	return {
		model,
		catalogName,
		matchedVia: "exact",
		modelWideEditable: true,
		effective: {},
		...(customized ? { connectionOverride: { nativeSearch: true } } : {}),
	};
}

beforeEach(async () => {
	originalFetch = globalThis.fetch;
	installDom();
	globalThis.fetch = Object.assign(
		async () => {
			throw new Error("unexpected network request");
		},
		{
			preconnect: () => {
				throw new Error("unexpected network preconnect");
			},
		},
	);
	autoSpy = spyOn(modelCatalogApi, "autoModels").mockResolvedValue({ models: autoModels });
	selections = [];
	latestModels = undefined;
	instance = i18next.createInstance();
	await instance.use(initReactI18next).init({
		lng: "en",
		fallbackLng: "en",
		defaultNS: "settings",
		resources: { en: { settings: settingsEn, narrator: narratorEn, common: commonEn } },
		react: { useSuspense: false },
	});
	queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	queryClient.setQueryData(["settings"], structuredClone(settings));
	queryClient.setQueryData(["auth", "me"], { id: "reader", role: "user" });
	queryClient.setQueryData(modelCatalogKeys.status, {
		version: "fixture",
		publishedAt: "2026-01-01T00:00:00Z",
		source: "builtin",
		models: 2,
		autoUpdate: false,
	});
	queryClient.setQueryData(
		modelCatalogKeys.model("edge:gpt-6-astra"),
		description("edge:gpt-6-astra", "Astral ultra"),
	);
	queryClient.setQueryData(
		modelCatalogKeys.model("nug:opaque-id"),
		description("nug:opaque-id", "Gateway friendly", true),
	);
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	queryClient.clear();
	autoSpy.mockRestore();
	globalThis.fetch = originalFetch;
	container.remove();
	for (const timer of frames) clearTimeout(timer);
	frames.clear();
	for (const { target, key, descriptor } of patches.reverse()) {
		if (descriptor) Object.defineProperty(target, key, descriptor);
		else Reflect.deleteProperty(target, key);
	}
	patches.length = 0;
	for (const [key, descriptor] of globals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	globals.clear();
});

async function render(node: ReactNode) {
	await act(async () =>
		root.render(
			<QueryClientProvider client={queryClient}>
				<I18nextProvider i18n={instance}>
					<MantineProvider env="test">{node}</MantineProvider>
				</I18nextProvider>
			</QueryClientProvider>,
		),
	);
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

async function type(input: HTMLInputElement | null, value: string) {
	if (!input) throw new Error("missing input");
	// linkedom dispatches focus events without updating activeElement. Mantine
	// treats changes on an unfocused Select as autofill, not search input.
	Object.defineProperty(document, "activeElement", { configurable: true, value: input });
	await act(async () => input.dispatchEvent(makeEvent("focusin")));
	await act(async () => {
		setNativeValue(input, value);
		Object.assign(input, { selectionStart: value.length, selectionEnd: value.length });
		input.dispatchEvent(makeEvent("input"));
		input.dispatchEvent(makeEvent("keyup"));
	});
}
function renderCatalog() {
	return render(
		<ConfirmDialogProvider>
			<ModelCatalogSection />
		</ConfirmDialogProvider>,
	);
}
function catalogInput() {
	return container.querySelector<HTMLInputElement>(
		`input[placeholder="${settingsEn.catalog.search}"]`,
	);
}
function rows() {
	return [...container.querySelectorAll("tbody tr[data-model]")].map((row) =>
		row.getAttribute("data-model"),
	);
}
function pickerInput() {
	return container.querySelector<HTMLInputElement>('input[aria-label="model-picker"]');
}
function pickerOptions() {
	return [...document.querySelectorAll<HTMLElement>('[role="option"]')];
}

function SelectorHarness() {
	const models = useAllModels();
	latestModels = models;
	const [value, setValue] = useState<string | null>(null);
	return (
		<Select
			aria-label="model-picker"
			data={models.groupedModels}
			filter={models.modelOptionsFilter}
			searchable
			value={value}
			onChange={(next) => {
				setValue(next);
				if (next) selections.push(next);
			}}
			comboboxProps={{ withinPortal: false }}
		/>
	);
}

describe("session model actions with real model hooks", () => {
	const value = "edge:gpt-6-astra";
	async function statusBar(role: "admin" | "user", model: string, observed: boolean) {
		const { NarratorInteractionStatusBar } =
			await import("../narrator/interaction/NarratorInteractionStatusBar");
		const router = createRouter({
			history: createMemoryHistory({ initialEntries: ["/"] }),
			routeTree: createRootRoute(),
		});
		queryClient.setQueryData(["auth", "me"], { id: role, role });
		// These sessions use only Edge. Keep the unrelated NUG background refresh out of the fixture.
		queryClient.setQueryData(["settings"], { ...settings, nugProviders: [], nugModelsGrouped: [] });
		const props = {
			narratorId: "session",
			narrator: { model },
			currentUser: { role },
			t: instance.getFixedT("en", "narrator"),
			workIndicator: { plan: {}, statusBarDisplay: { color: "gray", labelKey: "status_idle" } },
			tasks: {},
			viewers: [],
			quota: { entries: [] },
			codexControls: {},
			reasoning: {},
			promote: {},
			permission: { planReflection: {}, questionReflection: {}, dangerReflection: {} },
			mobile: { actions: [] },
			model: {
				allModels: [],
				providerLabels: { edge: "Example Cloud" },
				refreshProps: {},
				defaultModelValue: settings.agent.defaultModel,
				mutation: { mutate: ({ model }: { model: string }) => selections.push(model) },
				onSetAsSummaryModel: (model: string) => selections.push(`summary:${model}`),
				summary: {
					selection: {
						value: model,
						label: model,
						target: model === "__default__" ? settings.agent.defaultModel : model,
					},
					state: observed ? "observed" : "not-observed",
					concreteValue: observed ? value : null,
				},
			},
		} as unknown as Parameters<typeof NarratorInteractionStatusBar>[0];
		await render(
			<RouterContextProvider router={router}>
				<NarratorInteractionStatusBar {...props} />
			</RouterContextProvider>,
		);
	}
	function button(selector: string) {
		const node = document.querySelector<HTMLButtonElement>(selector);
		if (!node) throw new Error(`Missing status action: ${selector}`);
		return node;
	}
	test("the first closed auto trigger shows the projected source without opening the catalog or pinning", async () => {
		const projected = spyOn(modelCatalogApi, "sourcePreview").mockResolvedValue({
			value,
			provider: "edge",
			name: "Example Cloud",
			reason: "only",
		});
		try {
			setToken("preview-fixture");
			await statusBar("user", "__default__", false);
			await act(async () => {
				await new Promise((r) => setTimeout(r, 0));
			});
			for (const host of ["desktop", "mobile"]) {
				const trigger = button(`[data-model-trigger="${host}"]`);
				expect(trigger.getAttribute("aria-label")).toContain("Expected: Example Cloud");
				expect(trigger.querySelector(".tabler-icon-pin")).toBeNull();
			}
			expect(button('[data-model-trigger="desktop"]').textContent).toContain(
				"Expected: Example Cloud",
			);
			expect(button('[data-model-trigger="mobile"]').textContent).toBe("D");
			expect(projected.mock.calls[0]?.slice(0, 2)).toEqual(["gpt-6-astra", "session"]);
			expect(autoSpy).not.toHaveBeenCalled();
			expect(selections).toEqual([]);
		} finally {
			projected.mockRestore();
			await act(async () => clearToken());
		}
	});
	test("a followed auto target uses its actual provider, but quick assignment retains auto:", async () => {
		await statusBar("admin", "__default__", true);
		const trigger = button('[data-model-trigger="desktop"]');
		expect(trigger.textContent).toContain("Example Cloud");
		expect(trigger.textContent).not.toContain("__default__");
		expect(trigger.textContent).not.toContain("Expected");
		expect(autoSpy).not.toHaveBeenCalled();
		await act(async () =>
			trigger.dispatchEvent(Object.assign(makeEvent("keydown"), { key: "F10", shiftKey: true })),
		);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(document.querySelector("[data-model-menu-scroll]")).toBeNull();
		expect(
			document.querySelector("[data-model-role-actions]")?.getAttribute("data-model-role-actions"),
		).toBe(settings.agent.defaultModel);
		await act(async () => button('[data-quick="summary"]').click());
		expect(selections).toEqual([`summary:${settings.agent.defaultModel}`]);
	});
	test("the dots next to a pin edit that connection without opening the main menu", async () => {
		await statusBar("admin", value, false);
		const trigger = button('[data-model-trigger="desktop"]');
		expect(trigger.textContent).not.toContain("edge:");
		expect(trigger.textContent).toContain("Example Cloud");
		expect(trigger.getAttribute("aria-label")).toContain(narratorEn.modelMenuFixed);
		expect(trigger.querySelector(".tabler-icon-pin")).not.toBeNull();
		queryClient.setQueryData(
			[...modelCatalogKeys.model(value), "editor"],
			description(value, "Astral ultra"),
		);
		await act(async () => button('button[aria-label^="Quick actions"]').click());
		expect(document.querySelector("[data-model-menu-scroll]")).toBeNull();
		await act(async () => button('[data-quick="contextWindow"]').click());
		expect(
			document.querySelector('[data-model-field="contextWindow"] input[data-autofocus]'),
		).not.toBeNull();
		expect(document.querySelector("[data-model-role-actions]")).toBeNull();
		expect(selections).toEqual([]);
	});
	test("a regular click still opens the model picker rather than quick actions", async () => {
		await statusBar("user", value, false);
		const trigger = button('[data-model-trigger="mobile"]');
		expect(trigger.textContent).toHaveLength(1);
		expect(trigger.getAttribute("aria-label")).toContain("Example Cloud");
		await act(async () => trigger.click());
		expect(document.querySelector("[data-model-menu-scroll]")).not.toBeNull();
		expect(document.querySelector("[data-model-role-actions]")).toBeNull();
		expect(selections).toEqual([]);
	});
	test.each([true, false])(
		"the unobserved compact trigger previews only an available source (available: %s)",
		async (available) => {
			autoSpy.mockResolvedValue({
				models: [{ ...autoModels[0], sources: [{ ...autoModels[0].sources[0], available }] }],
			});
			await statusBar("user", settings.agent.defaultModel, false);
			const trigger = button('[data-model-trigger="mobile"]');
			expect(trigger.getAttribute("aria-label")).toContain(narratorEn.autoSourceAuto);
			expect(trigger.getAttribute("aria-label")).not.toContain("Example Cloud");
			expect(autoSpy).not.toHaveBeenCalled();
			await act(async () => trigger.dispatchEvent(makeEvent("contextmenu")));
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(button('[data-model-trigger="mobile"]').getAttribute("aria-label")).toContain(
				available ? "Expected: Example Cloud" : narratorEn.autoReasonNoneAvailable,
			);
			expect(document.querySelector('[data-quick="details"]')).not.toBeNull();
			expect(document.querySelector('[data-quick="contextWindow"]')).toBeNull();
			expect(selections).toEqual([]);
		},
	);
});

describe("catalog search with real model hooks", () => {
	test("shows time-of-use tariffs as labelled references, not standard prices", async () => {
		const value = "edge:gpt-6-astra";
		const metadata = {
			input_cost_per_token_peak: 2e-6,
			input_cost_per_token_off_peak: 1e-6,
			cache_read_input_token_cost_off_peak: 0,
			cache_creation_input_token_cost_off_peak: null,
		};
		queryClient.setQueryData(modelCatalogKeys.card(value), { metadata, provenance: {} });
		queryClient.setQueryData(["modeltrace-narrator", value], { narratorId: null });
		const router = createRouter({
			history: createMemoryHistory({ initialEntries: ["/"] }),
			routeTree: createRootRoute(),
		});
		await render(
			<RouterContextProvider router={router}>
				<ModelPriceModal
					opened
					model={{ value, label: "Astral ultra", provider: "edge" }}
					onUseModel={(v) => selections.push(v)}
					onClose={() => {}}
				/>
			</RouterContextProvider>,
		);
		const dialog = document.querySelector("[role=dialog]");
		expect(dialog?.textContent).not.toContain("Peak reference prices");
		const billing = [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find(
			(b) => b.textContent === settingsEn.modelFlow.billing,
		);
		if (!billing) throw new Error("missing billing control");
		await act(async () => billing.dispatchEvent(makeEvent("click")));
		expect(billing.getAttribute("aria-expanded")).toBe("true");
		// Collapse sets up the animation, then mounts its content on the second frame.
		await act(
			() =>
				new Promise<void>((resolve) =>
					requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
				),
		);
		const cell = document.querySelector("[role=dialog]")?.textContent;
		expect(cell).not.toContain(settingsEn.catalog.actualPricing);
		expect(selections).toEqual([]);
		expect(cell).toContain("Peak reference pricesInput: 2 USD / 1M tokens");
		expect(cell).toContain("Off-peak reference prices");
		expect(cell).toContain("Input: 1 USD / 1M tokens");
		expect(cell).toContain("Cache read: 0 USD / 1M tokens");
		expect(cell).toContain("Cache write: Unknown");
		expect(cell).toContain("The applicable hours and actual charges depend on the provider.");
		expect(cell).not.toContain(settingsEn.catalog.reference);
		const use = [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find(
			(button) => button.textContent === settingsEn.modelFlow.use,
		);
		if (!use) throw new Error("missing explicit selection");
		await act(async () => use.dispatchEvent(makeEvent("click")));
		expect(selections).toEqual([value]);
	});

	test("effort shortcut edits the concrete source without changing the auto selection", async () => {
		const value = "edge:gpt-6-astra";
		queryClient.setQueryData(["auth", "me"], { id: "admin", role: "admin" });
		queryClient.setQueryData([...modelCatalogKeys.model(value), "editor"], {
			...description(value, "Astral ultra"),
			protocols: ["openai-responses"],
			automatic: { reasoningLevels: ["low", "medium"], canDisableReasoning: false },
		} satisfies ModelDescription);
		const router = createRouter({
			history: createMemoryHistory({ initialEntries: ["/"] }),
			routeTree: createRootRoute(),
		});
		await render(
			<RouterContextProvider router={router}>
				<ModelPriceModal
					opened
					model={{ value: "auto:gpt-6-astra", label: "GPT 6 Astra" }}
					initialEditModel={value}
					onUseModel={(v) => selections.push(v)}
					onClose={() => {}}
				/>
			</RouterContextProvider>,
		);
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain(settingsEn.catalog.editor.available);
		expect(dialog?.textContent).toContain("Example Cloud");
		const options = dialog?.querySelectorAll('[data-model-field="defaultReasoningLevel"] option');
		expect(Array.from(options ?? [], (el) => el.getAttribute("value"))).toEqual([
			"",
			"low",
			"medium",
		]);
		expect(selections).toEqual([]);
	});

	test.each(["reasoningLevels", "contextWindow"] as const)(
		"a shortcut on an unobserved auto model asks for an edit source before focusing %s",
		async (initialEditField) => {
			const value = "edge:gpt-6-astra";
			queryClient.setQueryData(["auth", "me"], { id: "admin", role: "admin" });
			queryClient.setQueryData(
				[...modelCatalogKeys.model(value), "editor"],
				description(value, "Astral ultra"),
			);
			const router = createRouter({
				history: createMemoryHistory({ initialEntries: ["/"] }),
				routeTree: createRootRoute(),
			});
			await render(
				<RouterContextProvider router={router}>
					<ModelPriceModal
						opened
						model={{ value: "auto:gpt-6-astra", label: "GPT 6 Astra" }}
						initialEditField={initialEditField}
						onUseModel={(v) => selections.push(v)}
						onClose={() => {}}
					/>
				</RouterContextProvider>,
			);
			const dialog = document.querySelector('[role="dialog"]');
			expect(dialog?.textContent).toContain(narratorEn.modelChooseEditSource);
			expect(dialog?.querySelector("[data-model-field]")).toBeNull();
			const choice = [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find(
				(button) => button.textContent?.includes(value),
			);
			if (!choice) throw new Error("missing concrete edit source");
			await act(async () => choice.click());
			expect(
				document.querySelector(`[data-model-field="${initialEditField}"] input[data-autofocus]`),
			).not.toBeNull();
			expect(selections).toEqual([]);
		},
	);

	test("matches provider display names and combines them with catalog aliases", async () => {
		await renderCatalog();
		await type(catalogInput(), "Example Cloud ULTRA");
		expect(rows()).toHaveLength(1);
		expect(rows()).toEqual(["auto:gpt-6-astra"]);
		expect(container.querySelector("tbody tr td")?.textContent).toContain("GPT 6 Astra");
		await type(catalogInput(), "ultra");
		expect(rows()).toHaveLength(1);
	});

	test("finds opaque gateway ids through bare model and channel metadata", async () => {
		await renderCatalog();
		await type(catalogInput(), "MOONSHOT kimi-k3");
		expect(rows()).toHaveLength(1);
		expect(rows()).toEqual(["nug:opaque-id"]);
		await type(catalogInput(), "Example Cloud kimi-k3");
		expect(rows()).toEqual([]);
	});

	test("clearing search restores only visible, enabled models", async () => {
		await renderCatalog();
		await type(catalogInput(), "missing-model");
		expect(rows()).toEqual([]);
		await type(catalogInput(), "");
		expect(rows()).toHaveLength(2);
		expect(rows().join(" ")).not.toContain("hidden-entry");
		expect(rows().join(" ")).not.toContain("disabled:retired");
	});

	test("summarizes real sources without duplicating pins, and exposes hidden entries on demand", async () => {
		queryClient.setQueryData(
			modelCatalogKeys.model("edge:hidden-entry"),
			description("edge:hidden-entry", "Hidden model"),
		);
		await renderCatalog();
		expect(rows()).toEqual(["auto:gpt-6-astra", "nug:opaque-id"]);
		expect(container.querySelector("thead")?.textContent).not.toContain("Reference prices");
		const filters = container.querySelector<HTMLButtonElement>(
			`[aria-label="${settingsEn.modelLibrary.filters}"]`,
		);
		if (!filters) throw new Error("Missing filters toggle");
		await act(async () => filters.click());
		const checkbox = Array.from(document.querySelectorAll("label")).find(
			(label) => label.textContent === settingsEn.modelFlow.includeHidden,
		);
		const input = document.querySelector<HTMLInputElement>(
			`[id="${checkbox?.htmlFor ?? checkbox?.getAttribute("for")}"]`,
		);
		if (!input) throw new Error("Missing hidden filter");
		await act(async () => {
			input.checked = true;
			input.dispatchEvent(makeEvent("click"));
		});
		expect(rows()).toContain("edge:hidden-entry");
	});
	test("provider renaming refreshes the index without clearing the query", async () => {
		await renderCatalog();
		await type(catalogInput(), "Example Cloud ultra");
		const next = structuredClone(settings);
		next.openaiProviders[0].name = "Renamed Cloud";
		next.openaiModelsGrouped[0].providerName = "Renamed Cloud";
		await act(async () => {
			queryClient.setQueryData(["settings"], next);
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(rows()).toEqual([]);
		await type(catalogInput(), "Renamed Cloud ultra");
		expect(rows()).toHaveLength(1);
	});
});

describe("settings model library", () => {
	const gateway = "nug:channel:full-id";
	const base: ModelLibrary = {
		revision: "v1",
		canUndo: false,
		models: [
			{
				id: "gpt-6-astra",
				name: "Astra",
				sources: [
					{ value: "edge:gpt-6-astra", automatic: true },
					{ value: "nug:opaque-id", automatic: true, excluded: true },
				],
			},
			{
				id: "independent",
				name: "Channel edition",
				suggestion: "gpt-6-astra",
				sources: [{ value: gateway, automatic: true, excluded: true }],
			},
			{
				id: "retired",
				name: "Archived",
				sources: [{ value: "edge:old", automatic: false, unavailable: true }],
			},
		],
	};
	const labels = settingsEn.modelLibrary;
	function button(text: string) {
		const button = [...document.querySelectorAll("button")].find((b) => b.textContent === text);
		if (!button) throw new Error(`Missing button: ${text}`);
		return button;
	}
	async function click(element: HTMLElement) {
		await act(async () => element.click());
		await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
	}
	beforeEach(() => {
		// Discovery order deliberately places another row between the suggestion and its target.
		autoSpy.mockResolvedValue({
			models: autoModels,
			library: { ...base, models: [base.models[0], base.models[2], base.models[1]] },
		});
		for (const model of base.models)
			for (const { value } of model.sources) {
				queryClient.setQueryData(modelCatalogKeys.model(value), {
					...description(value, model.name),
					modelContextWindow: 256_000,
					effective: { contextWindow: { value: 128_000, origin: "connection" } },
				} satisfies ModelDescription);
			}
	});
	test.each(["limit", "unreadable", "failed"] as const)(
		"an administrator sees why sources are missing: %s",
		async (libraryIssue) => {
			queryClient.setQueryData(["auth", "me"], { id: "admin", role: "admin" });
			autoSpy.mockResolvedValue({
				models: autoModels,
				libraryIssue,
				...(libraryIssue !== "unreadable" && { library: base }),
			});
			await renderCatalog();
			expect(container.textContent).toContain(labels.issue[libraryIssue]);
			expect(rows().length).toBeGreaterThan(0);
		},
	);
	test("keeps delisted sources and separate context scopes; readers cannot mutate", async () => {
		await renderCatalog();
		expect(rows()).toEqual(["gpt-6-astra", "independent", "retired"]);
		expect(container.querySelector('[data-model="retired"]')?.textContent).toContain(
			settingsEn.modelFlow.unavailable,
		);
		expect(container.textContent).not.toContain(labels.merge);
		expect(container.querySelector('[data-model="gpt-6-astra"]')?.textContent).toContain("256K");
		await click(button("Astra"));
		expect(container.querySelectorAll("[data-source]")).toHaveLength(2);
		expect(container.querySelector('[data-source="edge:gpt-6-astra"]')?.textContent).toContain(
			"128K",
		);
		expect(container.querySelector("[data-source] input")).toBeNull();
		await click(button("Channel edition"));
		expect(container.querySelectorAll("[data-source]")).toHaveLength(1);
		expect(container.querySelector("[data-source]")?.getAttribute("data-source")).toBe(gateway);
		await type(catalogInput(), "Gateway channel:full-id");
		expect(rows()).toEqual(["independent"]);
	});
	test.each(["model", "connection"] as const)(
		"context opens the %s draft without changing selection",
		async (scope) => {
			queryClient.setQueryData(["auth", "me"], { id: "admin", role: "admin" });
			const value = "edge:gpt-6-astra";
			queryClient.setQueryData([...modelCatalogKeys.model(value), "editor"], {
				...description(value, "Astra"),
				catalogModelId: "gpt-6-astra",
				modelAutomatic: { contextWindow: 256_000 },
				connectionOverride: { contextWindow: 128_000 },
			});
			await renderCatalog();
			if (scope === "connection") await click(button("Astra"));
			await click(button(scope === "model" ? "256K" : "128K"));
			const input = document.querySelector<HTMLInputElement>(
				`[data-model-parameters="${scope}"] [data-model-field="contextWindow"] input`,
			);
			expect(input?.value).toBe(scope === "model" ? "256" : "128");
			expect(selections).toEqual([]);
		},
	);
	test("a provider exclusion is not another candidate: cancelling the last automatic source makes no write", async () => {
		queryClient.setQueryData(["auth", "me"], { id: "admin", role: "admin" });
		const write = spyOn(modelCatalogApi, "changeLibrary").mockResolvedValue(base);
		try {
			await renderCatalog();
			await click(button("Astra"));
			expect(container.querySelectorAll("[data-source] input")).toHaveLength(1);
			const toggle = container.querySelector<HTMLInputElement>("[data-source] input");
			if (!toggle) throw new Error("Missing automatic source switch");
			await act(async () => {
				toggle.checked = false;
				toggle.dispatchEvent(makeEvent("click"));
			});
			expect(document.querySelector("[role=dialog]")?.textContent).toContain(labels.lastTitle);
			await click(button(commonEn.cancel));
			expect(write).not.toHaveBeenCalled();
		} finally {
			write.mockRestore();
		}
	});
	test("renaming an entry refuses a stale draft after the directory refreshes", async () => {
		queryClient.setQueryData(["auth", "me"], { id: "admin", role: "admin" });
		await renderCatalog();
		const trigger = container.querySelector<HTMLButtonElement>(
			'[data-model="gpt-6-astra"] td:last-child button',
		);
		if (!trigger) throw new Error("Missing row menu");
		await click(trigger);
		await click(button(labels.rename));
		await type(document.querySelector("[role=dialog] input"), "My Astra");
		expect(button(settingsEn.catalog.save).disabled).toBe(false);
		autoSpy.mockResolvedValue({
			models: autoModels,
			library: { ...base, revision: "another-admin" },
		});
		await act(async () => {
			await queryClient.invalidateQueries({ queryKey: ["settings", "auto-models"] });
			await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
		});
		expect(document.querySelector("[role=dialog]")?.textContent).toContain(labels.stale);
		expect(document.querySelector("[role=dialog] button[type=submit]")).toBeNull();
	});
	test.each(["move", "dismiss"] as const)(
		"inline %s submits the exact source and undo uses the returned revision",
		async (action) => {
			queryClient.setQueryData(["auth", "me"], { id: "admin", role: "admin" });
			const next = structuredClone(base);
			next.revision = "v2";
			next.canUndo = true;
			if (action === "move") next.models[0].sources.push(...next.models.splice(1, 1)[0].sources);
			else delete next.models[1].suggestion;
			const loadSettings = spyOn(api, "getSettings").mockResolvedValue(
				queryClient.getQueryData(["settings"])!,
			);
			const describeModels = spyOn(modelCatalogApi, "describe").mockImplementation(
				async (values) => ({
					revision: 1,
					models: values.map((value) => description(value, value)),
				}),
			);
			const write = spyOn(modelCatalogApi, "changeLibrary").mockImplementation(async (input) => {
				const library = input.action === "undo" ? base : next;
				autoSpy.mockResolvedValue({ models: autoModels, library });
				return library;
			});
			try {
				await renderCatalog();
				await click(button(labels.merge));
				expect(container.textContent).toContain(labels.keepManual);
				expect(write).not.toHaveBeenCalled();
				await click(button(action === "move" ? labels.confirm : labels.dismiss));
				expect(write).toHaveBeenCalledWith({
					action,
					revision: "v1",
					source: gateway,
					...(action === "move" && { targetId: "gpt-6-astra" }),
				});
				expect(container.textContent).not.toContain(labels.merge);
				if (action === "move") {
					expect(rows()).toEqual(["gpt-6-astra", "retired"]);
					expect(container.querySelectorAll("[data-source]")).toHaveLength(3);
					expect(container.querySelector(`[data-source="${gateway}"] input`)).toBeNull();
					expect(container.querySelector(`[data-source="${gateway}"]`)?.textContent).toContain(
						labels.manual,
					);
				} else expect(rows()).toContain("independent");
				await click(button(labels.undo));
				expect(write).toHaveBeenLastCalledWith({ action: "undo", revision: "v2" });
				expect(rows()).toContain("independent");
				expect(container.textContent).toContain(labels.merge);
			} finally {
				write.mockRestore();
				describeModels.mockRestore();
				loadSettings.mockRestore();
			}
		},
	);
});

describe("projected Mantine Select with real useAllModels", () => {
	test("recovers a bare model id and submits the original qualified value", async () => {
		await render(<SelectorHarness />);
		await type(pickerInput(), "kimi-k3");
		expect(pickerOptions()).toHaveLength(1);
		await act(async () => pickerOptions()[0].click());
		expect(selections).toEqual(["nug:opaque-id"]);
	});

	test("finds auto and both follow roles by their source provider", async () => {
		await render(<SelectorHarness />);
		expect(latestModels?.autoModels).toHaveLength(1);
		await type(pickerInput(), "Example Cloud gpt");
		expect(pickerOptions().map((option) => option.getAttribute("value"))).toEqual([
			"__default__",
			"__summary__",
			"auto:gpt-6-astra",
			"edge:gpt-6-astra",
		]);
		const auto = pickerOptions().find(
			(option) => option.getAttribute("value") === "auto:gpt-6-astra",
		);
		if (!auto) throw new Error("missing auto option");
		await act(async () => auto.click());
		expect(selections).toEqual(["auto:gpt-6-astra"]);
	});

	test("indexed hidden metadata cannot add hidden or disabled choices", async () => {
		await render(<SelectorHarness />);
		expect(latestModels?.allModels.some((model) => model.value === "edge:hidden-entry")).toBe(true);
		await type(pickerInput(), "hidden-entry");
		expect(pickerOptions()).toEqual([]);
		await type(pickerInput(), "Disabled Cloud");
		expect(pickerOptions()).toEqual([]);
	});
});

describe("task-board model picker with real useAllModels", () => {
	async function renderTaskPicker(value = "") {
		await render(
			<OpenSessionModelSelect
				label="Task model"
				value={value}
				onChange={(next) => selections.push(next)}
			/>,
		);
		return container.querySelector<HTMLInputElement>('[data-testid="task-open-session-model"]');
	}

	test("finds source display names across roles and auto rows without changing selection values", async () => {
		const input = await renderTaskPicker();
		await type(input, "Example Cloud gpt");
		expect(pickerOptions().map((option) => option.getAttribute("value"))).toEqual([
			"__default__",
			"__summary__",
			"auto:gpt-6-astra",
			"edge:gpt-6-astra",
		]);
		const auto = pickerOptions().find(
			(option) => option.getAttribute("value") === "auto:gpt-6-astra",
		);
		if (!auto) throw new Error("missing automatic model option");
		await act(async () => auto.click());
		expect(selections).toEqual(["auto:gpt-6-astra"]);
	});

	test("recovers opaque model metadata and keeps follow-default mapped to an empty value", async () => {
		const input = await renderTaskPicker("edge:gpt-6-astra");
		await type(input, "MOONSHOT kimi-k3");
		expect(pickerOptions().map((option) => option.getAttribute("value"))).toEqual([
			"nug:opaque-id",
		]);
		await act(async () => pickerOptions()[0].click());
		expect(selections).toEqual(["nug:opaque-id"]);
		await type(input, "Default");
		const follow = pickerOptions().find((option) => option.getAttribute("value") === "__default__");
		if (!follow) throw new Error("missing follow-default option");
		await act(async () => follow.click());
		expect(selections).toEqual(["nug:opaque-id", ""]);
	});
});
