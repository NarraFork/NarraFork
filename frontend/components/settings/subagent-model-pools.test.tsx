import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import type {
	SubagentModelPools,
	SubagentModelReasoningEfforts,
} from "@shared/subagent-model-policy";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import i18next, { type i18n } from "i18next";
import { parseHTML } from "linkedom";
import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import {
	InstanceSettingsProvider,
	useInstanceSettings,
	type UseInstanceSettingsReturn,
} from "../../hooks/useInstanceSettings";
import {
	useClearSubagentModelRestriction,
	useNarratorCustomTraits,
	useUpdateSubagentModelRestriction,
} from "../../hooks/useNarrator";
import { SettingsDraftContext, type SettingsDraftRef } from "../../hooks/useSettingsDraft";
import type { NarratorCustomTraits } from "../../lib/api/narrators";
import { createModelOptionsFilter } from "../../lib/model-search";
import commonEn from "../../locales/en/common.json";
import narratorEn from "../../locales/en/narrator.json";
import settingsEn from "../../locales/en/settings.json";
import narratorZh from "../../locales/zh-CN/narrator.json";
import settingsZh from "../../locales/zh-CN/settings.json";
import { ConfirmDialogProvider } from "../common/ConfirmDialogProvider";
import {
	SubagentModelPoolEditor,
	useSubagentModelPoolDraft,
} from "../narrator/model/SubagentModelPoolEditor";
import { ModelsSection } from "./ModelsSection";
import { SettingsLeaveGuard } from "./SettingsLeaveGuard";

let root: Root;
let container: HTMLDivElement;
let testI18n: i18n;
let queryClient: QueryClient;
let latestSettings: UseInstanceSettingsReturn | undefined;
const globals = new Map<string, PropertyDescriptor | undefined>();
let originalFetch: typeof fetch;
let makeEvent: (type: string, init?: EventInit) => Event;
let setNativeValue: (input: HTMLInputElement | HTMLTextAreaElement, value: string) => void;

function installDom() {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	makeEvent = (type, init) => new (window as unknown as { Event: typeof Event }).Event(type, init);
	Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", {
		value: () => {},
		configurable: true,
	});
	setNativeValue = (input, value) => {
		const proto =
			input.tagName === "TEXTAREA"
				? window.HTMLTextAreaElement.prototype
				: window.HTMLInputElement.prototype;
		const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
		if (!setter) throw new Error("missing native value setter");
		setter.call(input, value);
	};
	for (const proto of [window.HTMLInputElement.prototype, window.HTMLTextAreaElement.prototype]) {
		Object.defineProperties(proto, {
			attachEvent: { value: () => {}, configurable: true },
			detachEvent: { value: () => {}, configurable: true },
			select: { value: () => {}, configurable: true },
			setSelectionRange: { value: () => {}, configurable: true },
		});
	}
	const typeDescriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "type");
	if (typeDescriptor?.get) {
		const get = typeDescriptor.get;
		Object.defineProperty(window.HTMLInputElement.prototype, "type", {
			...typeDescriptor,
			get(this: HTMLInputElement) {
				return get.call(this) ?? "text";
			},
		});
	}
	(window.document as unknown as Record<string, unknown>).oninput = null;
	const computedStyle = () =>
		new Proxy({}, { get: (_target, key) => (key === "getPropertyValue" ? () => "" : "") });
	const matchMedia = () => ({
		matches: false,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
	});
	const storage = new Map<string, string>();
	const values: Record<string, unknown> = {
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		HTMLInputElement: window.HTMLInputElement,
		HTMLTextAreaElement: window.HTMLTextAreaElement,
		Element: window.Element,
		Node: window.Node,
		Document: window.Document,
		ShadowRoot: class {},
		getComputedStyle: computedStyle,
		matchMedia,
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
		cancelAnimationFrame: (id: Timer) => clearTimeout(id),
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
	Object.assign(window, { getComputedStyle: computedStyle, matchMedia });
}

beforeEach(async () => {
	originalFetch = globalThis.fetch;
	installDom();
	testI18n = i18next.createInstance();
	await testI18n.use(initReactI18next).init({
		lng: "en",
		fallbackLng: "en",
		defaultNS: "narrator",
		resources: { en: { narrator: narratorEn, settings: settingsEn, common: commonEn } },
		interpolation: { escapeValue: false },
		react: { useSuspense: false },
	});
	queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
	});
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	queryClient.clear();
	container.remove();
	globalThis.fetch = originalFetch;
	latestSettings = undefined;
	for (const [key, descriptor] of globals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	globals.clear();
});

async function render(node: ReactNode) {
	await act(async () =>
		root.render(
			<I18nextProvider i18n={testI18n}>
				<QueryClientProvider client={queryClient}>
					<MantineProvider env="test">{node}</MantineProvider>
				</QueryClientProvider>
			</I18nextProvider>,
		),
	);
}

async function click(element: Element | null) {
	if (!element) throw new Error("missing click target");
	await act(async () => element.dispatchEvent(makeEvent("click", { bubbles: true })));
}

function button(text: string) {
	return (
		[...container.querySelectorAll("button")].find((element) =>
			element.textContent?.includes(text),
		) ?? null
	);
}

function disclosure() {
	return button(narratorEn.poolReasoningEffort.title);
}
function effortInput(model: string) {
	return [...container.querySelectorAll("input")].find(
		(element) =>
			element.getAttribute("aria-label") === `${model}: ${narratorEn.poolReasoningEffort.title}`,
	);
}

async function chooseEffort(model: string, label: string) {
	const input = effortInput(model);
	await click(input ?? null);
	const listId = input?.getAttribute("aria-controls");
	const list = listId ? document.getElementById(listId) : null;
	const option = [...(list?.querySelectorAll('[role="option"]') ?? [])].find(
		(element) => element.textContent === label,
	);
	await click(option ?? null);
}

async function typePurpose(value: string) {
	const field = container.querySelector("textarea");
	if (!field) throw new Error("purpose textarea missing");
	await act(async () => field.dispatchEvent(makeEvent("focusin", { bubbles: true })));
	await act(async () => {
		setNativeValue(field, value);
		field.dispatchEvent(makeEvent("input", { bubbles: true }));
		field.dispatchEvent(makeEvent("keyup", { bubbles: true }));
	});
}

function fieldByLabel(text: string): HTMLInputElement {
	const label = [...container.querySelectorAll("label")].find(
		(element) => element.textContent?.trim() === text,
	);
	const id = label?.getAttribute("for");
	const field = [...container.querySelectorAll("input")].find((input) => !!id && input.id === id);
	if (!field) throw new Error(`missing input labelled ${text}`);
	return field as HTMLInputElement;
}

/**
 * A searchable MultiSelect field renders `type="visible"`, which a browser
 * reflects as "text" but linkedom returns raw, so React would not treat it as a
 * text input. Reflect it as a browser does, then type through both of React's
 * change pipelines.
 */
async function searchPool(label: string, text: string) {
	const field = fieldByLabel(label);
	// React reassigns `type` on every commit, so keep the native setter working.
	const native = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "type");
	Object.defineProperty(field, "type", {
		configurable: true,
		get: () => "text",
		set(value: string) {
			native?.set?.call(field, value);
		},
	});
	// Mantine distinguishes typing from autofill by checking the focused field.
	Object.defineProperty(document, "activeElement", { configurable: true, value: field });
	await act(async () => field.dispatchEvent(makeEvent("focusin", { bubbles: true })));
	await click(field);
	await act(async () => {
		setNativeValue(field, text);
		Object.assign(field, { selectionStart: text.length, selectionEnd: text.length });
		field.dispatchEvent(makeEvent("input", { bubbles: true }));
		field.dispatchEvent(makeEvent("keyup", { bubbles: true }));
	});
}

function poolOptions(label: string): string[] {
	const listId = fieldByLabel(label).getAttribute("aria-controls");
	const list = listId ? document.getElementById(listId) : null;
	return [...(list?.querySelectorAll('[role="option"]') ?? [])].map(
		(option) => option.textContent ?? "",
	);
}

const stored: SubagentModelPools = {
	explore: [{ model: "p:visible", purpose: "existing purpose" }],
	plan: [],
	search: [{ model: "p:hidden", purpose: "hidden search", reasoningEffort: "high" }],
	review: [{ model: "auto:review", reasoningEffort: "max" }],
	custom: [{ model: "summary", purpose: "custom purpose", reasoningEffort: "none" }],
};

function SessionEditorHarness({
	hidden = false,
	ownerId = "session",
	...props
}: Partial<React.ComponentProps<typeof SubagentModelPoolEditor>> & {
	hidden?: boolean;
	ownerId?: string;
}) {
	const draft = useSubagentModelPoolDraft(props.pools, props.loaded ?? true, ownerId);
	if (hidden) return null;
	return (
		<SubagentModelPoolEditor
			availableModels={[]}
			loaded
			saving={false}
			clearing={false}
			onSave={() => {}}
			onClear={() => {}}
			{...props}
			{...draft}
		/>
	);
}

function sessionEditor(
	props: Partial<React.ComponentProps<typeof SubagentModelPoolEditor>> & {
		hidden?: boolean;
		ownerId?: string;
	} = {},
) {
	return <SessionEditorHarness pools={stored} {...props} />;
}

describe("session pool editor: real Mantine interactions", () => {
	test("defaults collapsed, old save preserves hidden pools, purposes, explicit empty pools and tiers", async () => {
		const saves: SubagentModelPools[] = [];
		await render(sessionEditor({ onSave: (pools) => saves.push(pools) }));
		expect(disclosure()?.getAttribute("aria-expanded")).toBe("false");
		expect(disclosure()?.textContent).toContain("3 fixed");
		expect(effortInput("p:visible")).toBeUndefined();
		expect(container.querySelector("textarea")?.value).toBe("existing purpose");
		await click(button(commonEn.save));
		expect(saves).toEqual([stored]);
	});

	test("the disclosure is a keyboard-focusable button and tiers support keyboard selection", async () => {
		const saves: SubagentModelPools[] = [];
		await render(
			sessionEditor({
				pools: { general: [{ model: "default" }] },
				onSave: (pools) => saves.push(pools),
			}),
		);
		expect(disclosure()?.tagName).toBe("BUTTON");
		expect(disclosure()?.getAttribute("tabindex")).not.toBe("-1");
		await click(disclosure());
		const input = effortInput("default");
		if (!input) throw new Error("missing effort input");
		await act(async () => input.dispatchEvent(makeEvent("focusin", { bubbles: true })));
		await click(input);
		const list = document.getElementById(input.getAttribute("aria-controls") ?? "");
		expect(list?.querySelectorAll('[role="option"]').length).toBe(7);
		for (const code of ["ArrowDown", "Enter"]) {
			await act(async () => {
				const event = makeEvent("keydown", { bubbles: true, cancelable: true });
				Object.assign(event, { code, key: code });
				input.dispatchEvent(event);
			});
		}
		await click(button(commonEn.save));
		expect(saves[0]).toEqual({ general: [{ model: "default", reasoningEffort: "none" }] });
	});

	test("configure, close, save, reload and clear only the effort field", async () => {
		const saves: SubagentModelPools[] = [];
		const onSave = (pools: SubagentModelPools) => saves.push(structuredClone(pools));
		await render(sessionEditor({ onSave }));
		await click(disclosure());
		expect(effortInput("p:hidden")?.value).toBe(narratorEn.reasoning_high);
		expect(effortInput("summary")?.value).toBe(narratorEn.reasoning_none);
		await chooseEffort("p:visible", narratorEn.reasoning_high);
		await click(disclosure());
		expect(disclosure()?.textContent).toContain("4 fixed");
		await click(button(commonEn.save));
		expect(saves[0].explore[0]).toEqual({ ...stored.explore[0], reasoningEffort: "high" });
		expect(saves[0].search).toEqual(stored.search);
		await render(sessionEditor({ pools: saves[0], onSave }));
		await click(disclosure());
		expect(effortInput("p:visible")?.value).toBe(narratorEn.reasoning_high);
		await chooseEffort("p:visible", narratorEn.poolReasoningEffort.unspecified);
		await chooseEffort("p:hidden", narratorEn.poolReasoningEffort.unspecified);
		await click(disclosure());
		await click(button(commonEn.save));
		expect(saves[1].explore).toEqual(stored.explore);
		expect(saves[1].search[0]).toEqual({ model: "p:hidden", purpose: "hidden search" });
		expect(saves[1].plan).toEqual([]);
		expect(saves[1].review).toEqual(stored.review);
	});

	test("purpose edit preserves tier; explicitly removing the model restores type inheritance", async () => {
		const saves: SubagentModelPools[] = [];
		await render(
			sessionEditor({
				pools: { ...stored, explore: [{ ...stored.explore[0], reasoningEffort: "high" }] },
				onSave: (pools) => saves.push(pools),
			}),
		);
		await typePurpose("edited purpose");
		await click(button(commonEn.save));
		expect(saves[0].explore[0]).toEqual({
			model: "p:visible",
			purpose: "edited purpose",
			reasoningEffort: "high",
		});
		await click(container.querySelector("[data-with-remove] button"));
		await click(button(commonEn.save));
		expect(saves[1]).not.toHaveProperty("explore");
		expect(saves[1].plan).toEqual([]);
		expect(saves[1].search).toEqual(stored.search);
	});

	test("hiding the details section keeps a draft; switching narrator resets it", async () => {
		const saves: SubagentModelPools[] = [];
		const onSave = (pools: SubagentModelPools) => saves.push(pools);
		await render(sessionEditor({ onSave }));
		await typePurpose("unsaved purpose");
		await render(sessionEditor({ hidden: true, onSave }));
		await render(sessionEditor({ onSave }));
		expect(container.querySelector("textarea")?.value).toBe("unsaved purpose");
		await click(button(commonEn.save));
		expect(saves[0].explore[0].purpose).toBe("unsaved purpose");
		await render(sessionEditor({ ownerId: "another-session", onSave }));
		expect(container.querySelector("textarea")?.value).toBe("existing purpose");
	});

	test("no configuration stays empty after disclosure; none remains an explicit tier", async () => {
		const saves: SubagentModelPools[] = [];
		await render(sessionEditor({ pools: {}, onSave: (pools) => saves.push(pools) }));
		await click(disclosure());
		await click(disclosure());
		await click(button(commonEn.save));
		expect(saves).toEqual([{}]);
		await render(
			sessionEditor({
				pools: { general: [{ model: "default" }] },
				onSave: (pools) => saves.push(pools),
			}),
		);
		await click(disclosure());
		await chooseEffort("default", narratorEn.reasoning_none);
		await click(button(commonEn.save));
		expect(saves[1]).toEqual({ general: [{ model: "default", reasoningEffort: "none" }] });
	});

	test("pool model search matches a provider's display name through the shared filter", async () => {
		const explore = narratorEn["details.subagentType_explore"];
		await render(
			sessionEditor({
				pools: {},
				availableModels: [{ model: "edge:claude-opus-5" }, { model: "codex:gpt-6-astra" }],
				modelOptionsFilter: createModelOptionsFilter({ providerLabels: { edge: "Example Cloud" } }),
			}),
		);
		await searchPool(explore, "Example Cloud");
		expect(poolOptions(explore)).toEqual(["edge:claude-opus-5"]);
		await searchPool(explore, "codex");
		expect(poolOptions(explore)).toEqual(["codex:gpt-6-astra"]);
	});

	test("without settings context the pool search still matches the prefix only", async () => {
		const explore = narratorEn["details.subagentType_explore"];
		await render(
			sessionEditor({
				pools: {},
				availableModels: [{ model: "edge:claude-opus-5" }, { model: "codex:gpt-6-astra" }],
			}),
		);
		await searchPool(explore, "Example Cloud");
		expect(poolOptions(explore)).toEqual([]);
		await searchPool(explore, "edge");
		expect(poolOptions(explore)).toEqual(["edge:claude-opus-5"]);
	});

	test("failed or pending load cannot submit empty initial state; later data becomes editable", async () => {
		const saves: SubagentModelPools[] = [];
		const onSave = (pools: SubagentModelPools) => saves.push(pools);
		await render(sessionEditor({ pools: undefined, loaded: false, onSave }));
		expect(button(commonEn.save)?.hasAttribute("disabled")).toBe(true);
		await click(button(commonEn.save));
		expect(saves).toEqual([]);
		await render(sessionEditor({ onSave }));
		expect(button(commonEn.save)?.hasAttribute("disabled")).toBe(false);
		await click(button(commonEn.save));
		expect(saves).toEqual([stored]);
	});
});

function ConnectedSessionEditor() {
	const { data } = useNarratorCustomTraits("session");
	const update = useUpdateSubagentModelRestriction();
	const clear = useClearSubagentModelRestriction();
	const draft = useSubagentModelPoolDraft(
		data?.subagentModelRestriction?.pools,
		data !== undefined,
	);
	return (
		<SubagentModelPoolEditor
			{...draft}
			availableModels={data?.availableModels}
			loaded={data !== undefined}
			saving={update.isPending}
			clearing={clear.isPending}
			onSave={(pools) => update.mutate({ id: "session", pools })}
			onClear={() => clear.mutate("session")}
		/>
	);
}

test("session API/hook/editor round trip resynchronizes saved and cleared pools", async () => {
	let traits: NarratorCustomTraits = {
		subagentModelRestriction: { version: 1, pools: structuredClone(stored) },
		disabledTools: null,
		blockedSkills: null,
		availableModels: [],
		availableTools: [],
	};
	queryClient.setQueryData(["narrators", "session", "custom-traits"], traits);
	const writes: SubagentModelPools[] = [];
	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		if (init?.method === "PUT") {
			const { pools } = JSON.parse(String(init.body));
			writes.push(structuredClone(pools));
			// Simulate the server's normalizer to prove UI state comes from the response.
			pools.explore[0].purpose = pools.explore[0].purpose.trim();
			traits = { ...traits, subagentModelRestriction: { version: 1, pools } };
		} else if (init?.method === "DELETE") {
			traits = { ...traits, subagentModelRestriction: null };
		}
		return Response.json(init?.method ? { ok: true, traits: [], customTraits: traits } : traits);
	}) as typeof fetch;
	await render(<ConnectedSessionEditor />);
	await typePurpose("  saved purpose  ");
	await click(disclosure());
	await chooseEffort("p:visible", narratorEn.reasoning_high);
	await click(disclosure());
	await click(button(commonEn.save));
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(writes[0].explore[0]).toEqual({
		model: "p:visible",
		purpose: "  saved purpose  ",
		reasoningEffort: "high",
	});
	expect(writes[0].plan).toEqual([]);
	expect(writes[0].custom).toEqual(stored.custom);
	expect(container.querySelector("textarea")?.value).toBe("saved purpose");
	await click(disclosure());
	expect(effortInput("p:visible")?.value).toBe(narratorEn.reasoning_high);
	await click(button(narratorEn["details.clearTrait"]));
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(container.querySelectorAll("textarea").length).toBe(0);
	expect(effortInput("p:visible")).toBeUndefined();
});

function GlobalEditor({
	catalog = [],
}: {
	catalog?: React.ComponentProps<typeof ModelsSection>["models"];
}) {
	const settings = useInstanceSettings();
	latestSettings = settings;
	return (
		<>
			<ModelsSection
				settings={settings}
				models={catalog}
				providerLabels={{ p: "Cloud", q: "Gateway" }}
				catalogStatus={<div>Catalog status</div>}
			>
				<div>Model list</div>
			</ModelsSection>
			<button type="button" onClick={settings.save}>
				Save settings
			</button>
		</>
	);
}

function installSettings(
	efforts?: SubagentModelReasoningEfforts,
	roles: {
		defaultModel?: string;
		summaryModel?: string;
		subagentModels?: Record<string, string>;
		subagentAllowedModels?: Record<string, string[]>;
	} = {},
) {
	const writes: {
		agent: typeof roles & { subagentModelReasoningEfforts?: SubagentModelReasoningEfforts };
	}[] = [];
	const server = {
		agent: {
			defaultModel: "p:visible",
			summaryModel: "p:visible",
			subagentAllowedModels: {
				explore: ["p:visible"],
				general: [],
				plan: [],
				review: ["p:visible"],
			},
			...roles,
			...(efforts === undefined ? {} : { subagentModelReasoningEfforts: efforts }),
		},
	};
	queryClient.setQueryData(["settings"], server);
	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		if (init?.body) {
			const body = JSON.parse(String(init.body));
			writes.push(body);
			Object.assign(server.agent, body.agent);
		}
		return Response.json(server);
	}) as typeof fetch;
	return writes;
}

async function openSettingsPanel(label: string) {
	await click(button(label));
	// Mantine Collapse mounts the content and then measures it in the next two frames.
	await act(async () => {
		await new Promise<void>((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
		);
	});
}

async function saveGlobal() {
	await click(button("Save settings"));
	// React Query mutation success notifications are scheduled, not synchronous.
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

test("leaving settings asks about the instance draft; moving between settings pages keeps it", async () => {
	const writes = installSettings();
	const { Route } = await import("../../routes/settings/models");
	if (!Route.options.component) throw new Error("missing model settings route");
	const Page = Route.options.component;
	const app = createRootRoute();
	const history = createMemoryHistory({ initialEntries: ["/settings/models"] });
	const router = createRouter({
		history,
		routeTree: app.addChildren(
			["settings/models", "settings/providers", "settings/providers/add", "narrators"].map((path) =>
				createRoute({ getParentRoute: () => app, path }),
			),
		),
	});
	function ModelSettingsRoute() {
		const settings = useInstanceSettings();
		const [drafts, setDrafts] = useState<readonly SettingsDraftRef[]>([]);
		latestSettings = settings;
		return (
			<InstanceSettingsProvider value={settings}>
				<SettingsDraftContext.Provider value={setDrafts}>
					<RouterContextProvider router={router}>
						<ConfirmDialogProvider>
							<SettingsLeaveGuard drafts={drafts} />
							<Page />
						</ConfirmDialogProvider>
					</RouterContextProvider>
				</SettingsDraftContext.Provider>
			</InstanceSettingsProvider>
		);
	}
	await render(<ModelSettingsRoute />);
	expect(container.querySelector('a[href="/settings/providers"]')?.textContent).toContain(
		settingsEn.providersSection,
	);
	expect(container.querySelector('a[href="/settings/providers/add"]')?.textContent).toContain(
		settingsEn.addProvider,
	);
	await act(async () => latestSettings?.setDefaultModel("p:draft"));
	await act(async () => history.push("/settings/providers/add"));
	expect(history.location.pathname).toBe("/settings/providers/add");
	expect(latestSettings?.defaultModel).toBe("p:draft");
	await act(async () => history.push("/narrators"));
	expect(history.location.pathname).toBe("/settings/providers/add");
	const dialogButton = (label: string) =>
		[...document.querySelectorAll('[role="dialog"] button')].find(
			(element) => element.textContent === label,
		) ?? null;
	await click(dialogButton(settingsEn.unsavedKeepEditing));
	expect(latestSettings?.defaultModel).toBe("p:draft");
	expect(history.location.pathname).toBe("/settings/providers/add");
	await act(async () => history.push("/narrators"));
	await click(dialogButton(settingsEn.unsavedDiscard));
	expect(latestSettings?.defaultModel).toBe("p:visible");
	expect(history.location.pathname).toBe("/narrators");
	expect(writes).toHaveLength(0);
	await act(async () => history.push("/settings/models"));
	await act(async () => latestSettings?.setSummaryModel("__default__"));
	await act(async () => history.push("/narrators"));
	await click(dialogButton(settingsEn.unsavedSave));
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(writes[0].agent.summaryModel).toBe("__default__");
	expect(history.location.pathname).toBe("/narrators");
});

describe("model settings roles", () => {
	const catalog = [
		{ value: "__default__", label: "Previously saved default" },
		{ value: "__summary__", label: "Previously saved summary" },
		{
			value: "auto:example",
			label: "Example",
			autoSources: [
				{ value: "p:visible", provider: "p", available: true, subscription: true },
				{ value: "q:opaque", provider: "q", available: true, subscription: false },
			],
		},
		{ value: "p:visible", label: "First alias" },
		{ value: "q:opaque", label: "Second alias" },
		{ value: "q:manual", label: "Manual only" },
		{ value: "__agg__:legacy", label: "Legacy" },
	];

	test("the two roles and model list precede collapsed settings; missing references remain editable", async () => {
		const subagentModels = {
			explore: "p:visible",
			plan: "q:opaque",
			search: "auto:example",
			review: "q:channel:review",
		};
		const writes = installSettings(undefined, { subagentModels, summaryModel: "" });
		await render(<GlobalEditor catalog={catalog} />);
		expect(fieldByLabel(settingsEn.defaultModel).value).toContain("Fixed: Cloud");
		expect(fieldByLabel(settingsEn.summaryModel).value).toContain(
			settingsEn.modelSettingsFollowDefault,
		);
		expect(container.textContent).toContain("Model list");
		expect(container.textContent).not.toContain("Catalog status");
		for (const key of [
			settingsEn.modelSettingsOtherRoles,
			settingsEn.subagentModels,
			settingsEn.subagentAllowedModels,
			settingsEn.modelSettingsMigration,
			settingsEn.modelSettingsMaintenance,
		]) {
			expect(button(key)?.getAttribute("aria-expanded")).toBe("false");
		}
		await openSettingsPanel(settingsEn.subagentModels);
		await render(<GlobalEditor catalog={[{ value: "q:other", label: "Other" }]} />);
		expect(fieldByLabel(settingsEn.defaultModel).value).toBe("p:visible");
		expect(fieldByLabel(settingsEn.subagentExploreModel).value).toBe(subagentModels.explore);
		expect(fieldByLabel(settingsEn.subagentPlanModel).value).toBe(subagentModels.plan);
		expect(fieldByLabel(settingsEn.subagentSearchModel).value).toBe(subagentModels.search);
		expect(fieldByLabel(settingsEn.subagentReviewModel).value).toBe(subagentModels.review);
		expect(latestSettings?.isDirty).toBe(false);
		await openSettingsPanel(settingsEn.modelSettingsMigration);
		expect(container.textContent).toContain(settingsEn.brokenModelMigrationEntry);
		await openSettingsPanel(settingsEn.modelSettingsMaintenance);
		expect(container.textContent).toContain("Catalog status");
		await act(async () => latestSettings?.setMaxTurns(500));
		await saveGlobal();
		expect(writes[0].agent).not.toHaveProperty("subagentModels");
		expect(writes[0].agent).not.toHaveProperty("summaryModel");
		expect(latestSettings?.subagentReviewModel).toBe(subagentModels.review);
		expect(latestSettings?.summaryModel).toBe("");
		await act(async () => latestSettings?.setSubagentSearchModel("q:other"));
		await saveGlobal();
		expect(writes[1].agent.subagentModels).toEqual({ ...subagentModels, search: "q:other" });
	});

	test("unavailable roles and restrictions stay visible without being resubmitted or cleared", async () => {
		const unavailable = "__unavailable__:retired";
		const writes = installSettings(undefined, {
			defaultModel: unavailable,
			summaryModel: "__agg__:old:provider:model",
			subagentAllowedModels: { explore: [unavailable] },
		});
		await render(<GlobalEditor catalog={catalog} />);
		expect(container.textContent).toContain(settingsEn.modelSettingsUnavailable);
		expect(fieldByLabel(settingsEn.defaultModel).value).toBe(settingsEn.modelFlow.unavailable);
		expect(fieldByLabel(settingsEn.summaryModel).value).toBe(settingsEn.modelFlow.unavailable);
		await openSettingsPanel(settingsEn.subagentAllowedModels);
		expect(container.textContent).toContain(settingsEn.modelSettingsPoolUnavailable);
		expect(latestSettings?.subagentAllowedModels.explore).toEqual([unavailable]);
		await act(async () => latestSettings?.setMaxTurns(501));
		await saveGlobal();
		expect(writes[0].agent).not.toHaveProperty("subagentAllowedModels");
		expect(writes[0].agent).not.toHaveProperty("defaultModel");
		expect(writes[0].agent).not.toHaveProperty("summaryModel");
		expect(writes[0].agent).not.toHaveProperty("modelAggregations");
		await act(async () => latestSettings?.setDefaultModel("q:manual"));
		await saveGlobal();
		expect(writes[1].agent.defaultModel).toBe("q:manual");
		expect(latestSettings?.subagentAllowedModels.explore).toEqual([unavailable]);
	});

	test("a stale draft cannot save a retired selection or replay it via a different pool", async () => {
		const writes = installSettings(undefined, {
			subagentAllowedModels: { explore: ["__agg__:old"] },
		});
		await render(<GlobalEditor catalog={catalog} />);
		await act(async () => latestSettings?.setDefaultModel("__agg__:old:provider:model"));
		await saveGlobal();
		expect(writes).toHaveLength(0);
		expect(latestSettings?.isDirty).toBe(true);
		await act(async () => {
			latestSettings?.setDefaultModel("q:manual");
			latestSettings?.setSubagentAllowedModels({
				explore: ["__agg__:old"],
				plan: ["q:manual"],
				general: [],
			});
		});
		await saveGlobal();
		expect(writes).toHaveLength(0);
		await act(async () =>
			latestSettings?.setSubagentAllowedModels({
				explore: ["p:visible"],
				plan: ["q:manual"],
				general: [],
			}),
		);
		await saveGlobal();
		expect(writes[0].agent.subagentAllowedModels?.explore).toEqual(["p:visible"]);
		expect(writes[0].agent.defaultModel).toBe("q:manual");
	});

	test("search finds sources under one model, preserves standalone choices and updates follow labels from the draft", async () => {
		const writes = installSettings(undefined, { summaryModel: "__default__" });
		await render(<GlobalEditor catalog={catalog} />);
		await click(fieldByLabel(settingsEn.defaultModel));
		const defaults = poolOptions(settingsEn.defaultModel);
		expect(defaults).toHaveLength(2);
		expect(defaults.join(" ")).toContain("Manual only");
		expect(defaults.join(" ")).not.toContain("Legacy");
		expect(defaults.join(" ")).not.toContain("Follow");
		await searchPool(settingsEn.defaultModel, "gateway opaque");
		expect(poolOptions(settingsEn.defaultModel)).toHaveLength(1);
		expect(poolOptions(settingsEn.defaultModel)[0]).toContain("Example");
		await searchPool(settingsEn.defaultModel, "second alias");
		expect(poolOptions(settingsEn.defaultModel)[0]).toContain("Example");
		await searchPool(settingsEn.defaultModel, "manual");
		const list = document.getElementById(
			fieldByLabel(settingsEn.defaultModel).getAttribute("aria-controls") ?? "",
		);
		await click(list?.querySelector('[role="option"]') ?? null);
		expect(fieldByLabel(settingsEn.summaryModel).value).toContain("Manual only");
		await click(fieldByLabel(settingsEn.summaryModel));
		const summaries = poolOptions(settingsEn.summaryModel);
		expect(summaries[0]).toContain(settingsEn.modelSettingsFollowDefault);
		expect(summaries.join(" ")).not.toContain(settingsEn.modelSettingsFollowSummary);
		expect(writes).toHaveLength(0);
		await saveGlobal();
		expect(writes[0].agent.defaultModel).toBe("q:manual");
		expect(writes[0].agent).not.toHaveProperty("summaryModel");
		expect(latestSettings?.summaryModel).toBe("__default__");
	});

	test("the picker follows hidden drafts without silently changing pinned values", async () => {
		installSettings(undefined, { summaryModel: "q:manual" });
		await render(<GlobalEditor catalog={catalog} />);
		await act(async () => latestSettings?.setHiddenModels(["q:opaque", "p:visible"]));
		await click(fieldByLabel(settingsEn.summaryModel));
		expect(poolOptions(settingsEn.summaryModel).join(" ")).not.toContain("Example");
		expect(latestSettings?.defaultModel).toBe("p:visible");
		await act(async () => latestSettings?.discard());
		expect(poolOptions(settingsEn.summaryModel).join(" ")).toContain("Example");
		expect(latestSettings?.isDirty).toBe(false);
	});

	test("browsing sources does not select the model; choosing a source saves the exact pin", async () => {
		const writes = installSettings(undefined, {
			defaultModel: "q:manual",
			summaryModel: "auto:example",
		});
		await render(<GlobalEditor catalog={catalog} />);
		expect(fieldByLabel(settingsEn.summaryModel).value).toContain(narratorEn.autoSourceAuto);
		const field = fieldByLabel(settingsEn.defaultModel);
		await click(field);
		const list = document.getElementById(field.getAttribute("aria-controls") ?? "");
		await click(list?.querySelector('[role="option"] button') ?? null);
		expect(latestSettings?.defaultModel).toBe("q:manual");
		expect(latestSettings?.isDirty).toBe(false);
		const source = [...document.querySelectorAll('[role="dialog"] button')].find((row) =>
			row.textContent?.includes("Gateway"),
		);
		await click(source ?? null);
		expect(field.value).toContain("Fixed: Gateway");
		expect(writes).toHaveLength(0);
		await saveGlobal();
		expect(writes[0].agent.defaultModel).toBe("q:opaque");
		expect(writes[0].agent).not.toHaveProperty("summaryModel");
		expect(latestSettings?.summaryModel).toBe("auto:example");
	});
});

describe("global ModelsSection + real useInstanceSettings + settings request", () => {
	test("old settings stay clean on expand/collapse and unrelated save omits the new field", async () => {
		const writes = installSettings();
		await render(<GlobalEditor />);
		await openSettingsPanel(settingsEn.subagentAllowedModels);
		expect(disclosure()?.getAttribute("aria-expanded")).toBe("false");
		expect(latestSettings?.isDirty).toBe(false);
		await click(disclosure());
		expect(effortInput("p:visible")?.value).toBe(narratorEn.poolReasoningEffort.unspecified);
		await click(disclosure());
		expect(latestSettings?.isDirty).toBe(false);
		await act(async () => latestSettings?.setMaxTurns(888));
		await saveGlobal();
		expect(writes).toHaveLength(1);
		expect(writes[0].agent).not.toHaveProperty("subagentModelReasoningEfforts");
	});

	test("loaded full map survives missing/changing catalog and unedited saves", async () => {
		const efforts: SubagentModelReasoningEfforts = {
			explore: { "p:visible": "high", "p:orphan": "max" },
			review: { "p:visible": "none" },
			search: { summary: "low" },
		};
		const writes = installSettings(efforts);
		await render(<GlobalEditor />);
		await openSettingsPanel(settingsEn.subagentAllowedModels);
		// Orphan metadata is retained, but only selected entries count as fixed policy.
		expect(disclosure()?.textContent).toContain("2 fixed");
		expect(latestSettings?.subagentModelReasoningEfforts).toEqual(efforts);
		await render(<GlobalEditor catalog={[{ value: "p:other", label: "Other" }]} />);
		expect(latestSettings?.subagentModelReasoningEfforts).toEqual(efforts);
		expect(container.textContent).toContain("p:visible");
		await saveGlobal();
		expect(writes).toHaveLength(0);
	});

	test("configure and clear through collapsed save, keeping other types and map entries", async () => {
		const original: SubagentModelReasoningEfforts = {
			review: { "p:visible": "none" },
			search: { summary: "max" },
		};
		const writes = installSettings(original);
		await render(<GlobalEditor />);
		await openSettingsPanel(settingsEn.subagentAllowedModels);
		await click(disclosure());
		await chooseEffort("p:visible", narratorEn.reasoning_high);
		await click(disclosure());
		await saveGlobal();
		expect(writes[0].agent.subagentModelReasoningEfforts).toEqual({
			...original,
			explore: { "p:visible": "high" },
		});
		expect(latestSettings?.isDirty).toBe(false);
		await click(disclosure());
		await chooseEffort("p:visible", narratorEn.poolReasoningEffort.unspecified);
		await click(disclosure());
		await saveGlobal();
		expect(writes[1].agent.subagentModelReasoningEfforts).toEqual(original);
	});

	test("clearing the last configured tier sends an explicit empty map, and an unedited save sends nothing", async () => {
		const writes = installSettings({ explore: { "p:visible": "none" } });
		await render(<GlobalEditor />);
		await openSettingsPanel(settingsEn.subagentAllowedModels);
		await click(disclosure());
		await chooseEffort("p:visible", narratorEn.poolReasoningEffort.unspecified);
		await click(disclosure());
		await saveGlobal();
		expect(writes[0].agent.subagentModelReasoningEfforts).toEqual({});
		await saveGlobal();
		expect(writes).toHaveLength(1);
	});

	test("failed settings load cannot save empty initial models or a manufactured map", async () => {
		const writes: string[] = [];
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
			if (init?.body) writes.push(String(init.body));
			return Response.json({ error: "unavailable" }, { status: 503 });
		}) as typeof fetch;
		await render(<GlobalEditor />);
		await openSettingsPanel(settingsEn.subagentAllowedModels);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(latestSettings?.initialized).toBe(false);
		await saveGlobal();
		expect(writes).toEqual([]);
	});

	test("explicit model removal drops only that type's fixed value", async () => {
		const writes = installSettings({
			explore: { "p:visible": "high", "p:orphan": "max" },
			review: { "p:visible": "low" },
		});
		await render(<GlobalEditor />);
		await openSettingsPanel(settingsEn.subagentAllowedModels);
		await click(container.querySelector("[data-with-remove] button"));
		await saveGlobal();
		expect(writes[0].agent.subagentModelReasoningEfforts).toEqual({
			explore: { "p:orphan": "max" },
			review: { "p:visible": "low" },
		});
	});
});

test("new English and Chinese strings have matching keys and distinguish inherited absence from none", () => {
	expect(Object.keys(narratorZh.poolReasoningEffort).sort()).toEqual(
		Object.keys(narratorEn.poolReasoningEffort).sort(),
	);
	for (const locale of [narratorEn, narratorZh]) {
		expect(locale.poolReasoningEffort.sessionHelp).toContain("none");
		expect(locale.poolReasoningEffort.unspecified).not.toBe(locale.reasoning_none);
	}
	for (const locale of [settingsEn, settingsZh])
		expect(locale.subagentPoolReasoningEffortHelp).toContain("none");
});
