import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MantineProvider, Menu } from "@mantine/core";
import type { SubagentModelInheritance } from "@shared/model-inheritance";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18next, { type i18n } from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import {
	FOLLOW_PARENT_MODEL,
	type ModelAggregation,
	type ModelOption,
	resolveDisplayModel,
} from "../../../lib/constants";
import narratorLocale from "../../../locales/en/narrator.json";
import settingsLocale from "../../../locales/en/settings.json";
import narratorZhLocale from "../../../locales/zh-CN/narrator.json";
import { ModelMenuItems } from "./ModelMenuItems";
import { PaginatedModelMenuItems } from "./PaginatedModelMenuItems";

const aggregations: ModelAggregation[] = [
	{ id: "group", name: "Group", routingMode: "priority", models: ["a:one", "a:two"] },
];
const models: ModelOption[] = [
	{ value: "__default__", label: "Follow default", provider: "__default__" },
	{ value: "__agg__:group", label: "Group", provider: "__agg__" },
	{ value: "a:one", label: "One", provider: "a" },
	{ value: "a:two", label: "Two", provider: "a" },
];
let root: Root;
let host: HTMLDivElement;
let instance: i18n;
let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;
let selected: string[];
let refreshed: number;
let setAsDefault: string[];
let setAsSummary: string[];
let editDefault: number;
let editSummary: number;
let setNativeValue: (input: HTMLInputElement, value: string) => void;
const previousGlobals = new Map<string, PropertyDescriptor | undefined>();
const previousInputPrototype = new Map<string, PropertyDescriptor | undefined>();
let inputPrototype: object;

beforeEach(async () => {
	const { window } = parseHTML("<!doctype html><html><head></head><body></body></html>");
	// linkedom gaps in React's change-event pipeline (details in ProxyOverrideField.test.tsx):
	// an untyped input reports `type` null, and the legacy value watcher needs attachEvent.
	const inputProto = window.HTMLInputElement.prototype;
	inputPrototype = inputProto;
	for (const key of ["type", "attachEvent", "detachEvent", "select", "setSelectionRange"]) {
		previousInputPrototype.set(key, Object.getOwnPropertyDescriptor(inputProto, key));
	}
	const valueSetter = Object.getOwnPropertyDescriptor(inputProto, "value")?.set;
	if (!valueSetter) throw new Error("HTMLInputElement.prototype.value has no setter");
	setNativeValue = (input, value) => valueSetter.call(input, value);
	const typeDescriptor = Object.getOwnPropertyDescriptor(inputProto, "type");
	if (typeDescriptor?.get) {
		const nativeGet = typeDescriptor.get;
		Object.defineProperty(inputProto, "type", {
			...typeDescriptor,
			get(this: HTMLInputElement) {
				return nativeGet.call(this) ?? "text";
			},
		});
	}
	(window.document as unknown as Record<string, unknown>).oninput = null;
	Object.defineProperties(inputProto, {
		attachEvent: { value: () => {}, configurable: true },
		detachEvent: { value: () => {}, configurable: true },
		select: { value: () => {}, configurable: true },
		setSelectionRange: { value: () => {}, configurable: true },
	});
	frames = new Map();
	nextFrame = 0;
	selected = [];
	refreshed = 0;
	setAsDefault = [];
	setAsSummary = [];
	editDefault = 0;
	editSummary = 0;
	const globals = {
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		Event: window.Event,
		getComputedStyle: () => ({ getPropertyValue: () => "", direction: "ltr" }),
		matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
		requestAnimationFrame: (callback: FrameRequestCallback) => {
			frames.set(++nextFrame, callback);
			return nextFrame;
		},
		cancelAnimationFrame: (id: number) => {
			frames.delete(id);
		},
		IS_REACT_ACT_ENVIRONMENT: true,
		localStorage: {
			getItem: () => null,
			setItem() {},
			removeItem() {},
		},
	};
	for (const [key, value] of Object.entries(globals)) {
		previousGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	instance = i18next.createInstance();
	await instance.use(initReactI18next).init({
		lng: "en",
		resources: {
			en: { narrator: narratorLocale, settings: settingsLocale },
			"zh-CN": { narrator: narratorZhLocale },
		},
		react: { useSuspense: false },
	});
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	for (const [key, descriptor] of previousInputPrototype) {
		if (descriptor) Object.defineProperty(inputPrototype, key, descriptor);
		else Reflect.deleteProperty(inputPrototype, key);
	}
	previousInputPrototype.clear();
	for (const [key, descriptor] of previousGlobals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	previousGlobals.clear();
});

async function render(
	currentModel: string | null,
	allModels = models,
	mounted = true,
	opened = true,
	options?: {
		withGlobalRoleActions?: boolean;
		withRoleEditors?: boolean;
		onShowPrice?: (model: ModelOption) => void;
		defaultModelValue?: string | null;
		summaryModelValue?: string | null;
		canFollowParent?: boolean;
		inheritance?: SubagentModelInheritance | null;
		extraProps?: Partial<Parameters<typeof ModelMenuItems>[0]>;
	},
) {
	const withGlobalRoleActions = options?.withGlobalRoleActions ?? false;
	const withRoleEditors = options?.withRoleEditors ?? false;
	await act(async () => {
		root.render(
			<MantineProvider env="test">
				<I18nextProvider i18n={instance}>
					<Menu opened>
						<div data-model-menu-scroll>
							{mounted && (
								<ModelMenuItems
									opened={opened}
									allModels={allModels}
									currentModel={currentModel}
									totalCostUsd={null}
									aggregations={aggregations}
									providerLabels={{ a: "Provider A", xiaomi: "Xiaomi" }}
									onSelect={(value) => selected.push(value)}
									canManageModels={withGlobalRoleActions || withRoleEditors}
									onShowPrice={options?.onShowPrice}
									canFollowParent={options?.canFollowParent}
									inheritance={options?.inheritance}
									onPickerOpened={() => {
										refreshed++;
									}}
									defaultModelValue={options?.defaultModelValue}
									summaryModelValue={options?.summaryModelValue}
									{...options?.extraProps}
									{...(withGlobalRoleActions
										? {
												onSetAsDefaultModel: (value: string) => setAsDefault.push(value),
												onSetAsSummaryModel: (value: string) => setAsSummary.push(value),
											}
										: {})}
									{...(withRoleEditors
										? {
												onEditDefaultModel: () => editDefault++,
												onEditSummaryModel: () => editSummary++,
											}
										: {})}
								/>
							)}
						</div>
					</Menu>
				</I18nextProvider>
			</MantineProvider>,
		);
	});
}

function buttons() {
	return Array.from(host.querySelectorAll<HTMLButtonElement>("[data-menu-item]"));
}
function rowName(item: HTMLButtonElement) {
	return item.querySelector("[data-model-name]")?.textContent ?? item.textContent;
}
function button(text: string) {
	const found = buttons().find((item) => rowName(item) === text);
	if (!found) throw new Error(`Missing menu item: ${text}`);
	return found;
}

async function clickControl(selector: string) {
	const target = host.querySelector<HTMLButtonElement>(selector);
	if (!target) throw new Error(`Missing control: ${selector}`);
	await act(async () => target.click());
}

function prepareGeometry() {
	const dropdown = host.querySelector<HTMLElement>("[data-model-menu-scroll]");
	if (!dropdown) throw new Error("Missing dropdown");
	dropdown.scrollTop = 0;
	Object.defineProperties(dropdown, {
		clientHeight: { configurable: true, value: 200 },
		clientTop: { configurable: true, value: 0 },
		scrollHeight: { configurable: true, value: 2000 },
	});
	dropdown.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
	buttons().forEach((item, index) => {
		item.getBoundingClientRect = () =>
			({ top: 100 + index * 100 - dropdown.scrollTop, height: 20 }) as DOMRect;
	});
	return dropdown;
}
async function flushFrames() {
	await act(async () => {
		const callbacks = [...frames.values()];
		frames.clear();
		for (const callback of callbacks) callback(0);
	});
}
/** Type into the model filter, driving both of React's change pipelines. */
async function typeFilter(text: string, placeholder = narratorLocale.modelFilterPlaceholder) {
	const input = host.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`);
	if (!input) throw new Error("Missing model filter input");
	await act(async () => {
		input.dispatchEvent(new window.Event("focusin", { bubbles: true }));
	});
	await act(async () => {
		setNativeValue(input, text);
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
		input.dispatchEvent(new window.Event("keyup", { bubbles: true }));
	});
}

test("paginated menu gates reads, pages by gesture, and waits for Chinese composition", async () => {
	const originalFetch = globalThis.fetch;
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const calls: URL[] = [];
	localStorage.getItem = (key: string) => (key === "narrafork_token" ? "menu-actor" : null);
	globalThis.fetch = (async (url: unknown) => {
		const parsed = new URL(String(url), "http://test");
		calls.push(parsed);
		return Response.json({
			revision: "one",
			items: [{ value: "auto:x", label: "X", modelId: "x", sourceCount: 2 }],
			nextCursor: "next",
			hasMore: true,
		});
	}) as unknown as typeof fetch;
	const flush = async (ms = 0) => {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, ms));
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	};
	const mount = async (opened: boolean) => {
		await act(async () =>
			root.render(
				<QueryClientProvider client={qc}>
					<MantineProvider env="test">
						<I18nextProvider i18n={instance}>
							<Menu opened>
								<PaginatedModelMenuItems
									opened={opened}
									currentModel="outside:first-page"
									onSelect={() => {}}
								/>
							</Menu>
						</I18nextProvider>
					</MantineProvider>
				</QueryClientProvider>,
			),
		);
		await flush();
	};
	try {
		await mount(false);
		expect(calls).toHaveLength(0);
		await mount(true);
		expect(calls).toHaveLength(1);
		await flush();
		expect(calls).toHaveLength(1);
		const next = Array.from(host.querySelectorAll("button")).find(
			(row) => row.textContent === narratorLocale.contextComposition.loadMore,
		);
		if (!next) throw new Error("missing next page button");
		await act(async () => next.click());
		await flush();
		expect(calls).toHaveLength(2);
		expect(calls[1].searchParams.get("cursor")).toBe("next");
		const input = host.querySelector<HTMLInputElement>("input");
		if (!input) throw new Error("missing filter");
		const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
		if (!propsKey) throw new Error("missing input handlers");
		const props = (
			input as unknown as Record<
				string,
				{
					onCompositionStart: () => void;
					onCompositionEnd: (event: { currentTarget: HTMLInputElement }) => void;
				}
			>
		)[propsKey];
		await act(async () => props.onCompositionStart());
		await typeFilter("中文");
		await flush(200);
		expect(calls).toHaveLength(2);
		await act(async () => props.onCompositionEnd({ currentTarget: input }));
		await flush(200);
		expect(calls).toHaveLength(3);
		expect(calls[2].searchParams.get("q")).toBe("中文");
		expect(calls[2].searchParams.has("cursor")).toBe(false);
		await mount(false);
		await qc.invalidateQueries({ queryKey: ["model-catalog", "options"] });
		await flush();
		expect(calls).toHaveLength(3);
	} finally {
		await act(async () => root.render(null));
		qc.clear();
		globalThis.fetch = originalFetch;
	}
});

test("paginated aggregation members preserve pins and never mix their cursors with auto sources", async () => {
	const originalFetch = globalThis.fetch;
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const calls: URL[] = [];
	const choices: string[] = [];
	const promoted: string[] = [];
	const defaulted: string[] = [];
	const summarized: string[] = [];
	const details: ModelOption[] = [];
	localStorage.getItem = (key: string) => (key === "narrafork_token" ? "menu-actor" : null);
	globalThis.fetch = (async (url: unknown) => {
		const parsed = new URL(String(url), "http://test");
		calls.push(parsed);
		const agg = parsed.searchParams.get("aggregationId");
		const source = parsed.searchParams.get("sourceModelId");
		const next = parsed.searchParams.get("cursor") === "group-next";
		return Response.json({
			revision: "one",
			items: agg
				? [
						{
							value: `__agg__:${agg}:${next ? "b:two" : "relay:model"}`,
							concreteValue: next ? "b:two" : "relay:model",
							label: next ? "Two" : "One",
							provider: next ? "b" : "a",
						},
						...(!next
							? [
									{
										value: `__agg__:${agg}:codex:locked`,
										label: "Locked",
										provider: "codex",
										available: false,
									},
									{
										value: `__agg__:${agg}:auto:nested`,
										concreteValue: "auto:nested",
										label: "Nested",
										provider: "auto",
									},
								]
							: []),
					]
				: source
					? [{ value: "c:x", label: "Source X", provider: "c", available: false }]
					: [
							{
								value: "__agg__:group",
								label: "Group",
								provider: "__agg__",
								aggregationId: "group",
								memberCount: 2,
							},
							{ value: "auto:x", label: "X", modelId: "x", sourceCount: 1 },
							{ value: "plain:model", label: "Plain", provider: "plain" },
						],
			nextCursor: agg && !next ? "group-next" : null,
			hasMore: !!agg && !next,
		});
	}) as unknown as typeof fetch;
	const flush = async () => {
		for (let i = 0; i < 4; i++)
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
	};
	const mount = async (opened: boolean) => {
		await act(async () =>
			root.render(
				<QueryClientProvider client={qc}>
					<MantineProvider env="test">
						<I18nextProvider i18n={instance}>
							<Menu opened>
								<PaginatedModelMenuItems
									opened={opened}
									currentModel="__agg__:group:hidden:pin"
									onSelect={(value) => choices.push(value)}
									onSetAsDefaultModel={(value) => {
										promoted.push(value);
										defaulted.push(value);
									}}
									onSetAsSummaryModel={(value) => {
										promoted.push(value);
										summarized.push(value);
									}}
									onShowPrice={(model) => details.push(model)}
								/>
							</Menu>
						</I18nextProvider>
					</MantineProvider>
				</QueryClientProvider>,
			),
		);
		await flush();
	};
	const click = async (text: string) => {
		const target = Array.from(host.querySelectorAll("button")).find(
			(row) => row.textContent === text,
		);
		if (!target) throw new Error(`Missing paginated choice: ${text}`);
		await act(async () => target.click());
		await flush();
	};
	const openActions = async (text: string) => {
		const row = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-menu-item]")).find(
			(item) => item.textContent === text,
		);
		const toggle = row?.parentElement?.parentElement?.querySelector<HTMLButtonElement>(
			`[aria-label="${narratorLocale.modelActions}"]`,
		);
		if (!toggle) throw new Error(`Missing actions: ${text}`);
		await act(async () => toggle.click());
		await flush();
	};
	try {
		await mount(false);
		expect(calls).toHaveLength(0);
		await mount(true);
		expect(calls).toHaveLength(1);
		await openActions("Plainplain");
		await click(narratorLocale.modelTooltip);
		expect(details.map((row) => row.value)).toEqual(["plain:model"]);
		await openActions("Group__agg__");
		expect(
			Array.from(host.querySelectorAll("button")).some(
				(row) => row.textContent === narratorLocale.modelTooltip,
			),
		).toBe(false);
		expect(
			Array.from(host.querySelectorAll("button")).filter(
				(row) =>
					row.textContent === narratorLocale.setAsDefaultModel ||
					row.textContent === narratorLocale.setAsSummaryModel,
			),
		).toHaveLength(2);
		await click("Group__agg__");
		expect(choices).toEqual(["__agg__:group"]);
		await click("2");
		expect(calls).toHaveLength(2);
		expect(calls[1].searchParams.get("aggregationId")).toBe("group");
		expect(calls[1].searchParams.has("sourceModelId")).toBe(false);
		await flush();
		expect(calls).toHaveLength(2);
		const blocked = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
			(row) => row.textContent === "Lockedcodex",
		);
		if (!blocked) throw new Error("missing explicitly unavailable aggregation member");
		expect(blocked.disabled).toBe(true);
		await act(async () => blocked.click());
		expect(choices).toEqual(["__agg__:group"]);
		const actions = blocked.parentElement?.parentElement?.querySelector<HTMLButtonElement>(
			`[aria-label="${narratorLocale.modelActions}"]`,
		);
		if (!actions) throw new Error("missing unavailable member actions");
		await act(async () => actions.click());
		await flush();
		for (const label of [narratorLocale.setAsDefaultModel, narratorLocale.setAsSummaryModel]) {
			const promote = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
				(row) => row.textContent === label,
			);
			if (!promote) throw new Error("missing promotion action");
			expect(promote.disabled).toBe(true);
			await act(async () => promote.click());
		}
		expect(promoted).toEqual([]);
		await openActions("Nestedauto");
		expect(
			Array.from(host.querySelectorAll("button")).some(
				(row) => row.textContent === narratorLocale.modelTooltip,
			),
		).toBe(false);
		await click("Onea");
		expect(choices.at(-1)).toBe("__agg__:group:relay:model");
		await openActions("Onea");
		await click(narratorLocale.setAsDefaultModel);
		await click(narratorLocale.setAsSummaryModel);
		await click(narratorLocale.modelTooltip);
		expect(defaulted).toEqual(["__agg__:group:relay:model"]);
		expect(summarized).toEqual(["__agg__:group:relay:model"]);
		expect(details.map((row) => row.value)).toEqual(["plain:model", "relay:model"]);
		await click(narratorLocale.contextComposition.loadMore);
		expect(calls).toHaveLength(3);
		expect(calls[2].searchParams.get("aggregationId")).toBe("group");
		expect(calls[2].searchParams.get("cursor")).toBe("group-next");
		// An unchanged empty filter must not schedule a later cursor reset.
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 200));
		});
		await flush();
		await click("Twob");
		expect(choices.at(-1)).toBe("__agg__:group:b:two");
		await click("back");
		await click("1");
		expect(calls).toHaveLength(4);
		expect(calls[3].searchParams.get("sourceModelId")).toBe("x");
		expect(calls[3].searchParams.has("aggregationId")).toBe(false);
		expect(calls[3].searchParams.has("cursor")).toBe(false);
		await click("Source Xc");
		expect(choices.at(-1)).toBe("c:x");
		await openActions("Source Xc");
		await click(narratorLocale.modelTooltip);
		expect(details.map((row) => row.value)).toEqual(["plain:model", "relay:model", "c:x"]);
		await click("back");
		await click("2");
		expect(calls).toHaveLength(4); // independently cached first aggregation page
		await mount(false);
		await qc.invalidateQueries({ queryKey: ["model-catalog", "options"] });
		await flush();
		expect(calls).toHaveLength(4);
		expect(calls.every((url) => url.pathname === "/api/model-catalog/options")).toBe(true);
	} finally {
		await act(async () => root.render(null));
		qc.clear();
		globalThis.fetch = originalFetch;
	}
});

describe("follow parent selection", () => {
	test.each([
		["en", narratorLocale.followParent],
		["zh-CN", narratorZhLocale.followParent],
	])(
		"shows an honest follow label in %s and keeps concrete selection working",
		async (language, label) => {
			await instance.changeLanguage(language);
			await render(FOLLOW_PARENT_MODEL, models, true, true, {
				withGlobalRoleActions: true,
				onShowPrice: () => {
					throw new Error("Parent has no resolved price metadata");
				},
			});
			const follow = button(label);
			// Current state renders as a selected row (checkmark + bold), not a disabled one.
			expect(follow.disabled).toBe(false);
			expect(follow.querySelector('[role="button"]')).toBeNull();
			expect(host.textContent).not.toContain(FOLLOW_PARENT_MODEL);
			// Clicking the already-current follow row is a no-op; concrete selection still works.
			await act(async () => follow.click());
			expect(selected).toEqual([]);
			await act(async () => button("One").click());
			expect(selected).toEqual(["a:one"]);
		},
	);

	test("does not invent a concrete model from the global default", () => {
		expect(
			resolveDisplayModel(FOLLOW_PARENT_MODEL, { defaultModelValue: "a:one", aggregations }),
		).toBe(FOLLOW_PARENT_MODEL);
	});

	test("does not offer follow-parent for a concrete or primary selection", async () => {
		await render("a:one");
		expect(host.textContent).not.toContain("Follow parent");
	});

	test("resolves the followed parent model exactly like the default/summary role rows", async () => {
		await render(FOLLOW_PARENT_MODEL, models, true, true, {
			inheritance: { source: "parent", model: "a:one", parentModel: "a:one" },
		});
		// The role and actual provider now share a single compact row.
		const follow = button("Follow parentOneProvider A");
		expect(follow.disabled).toBe(false);
		expect(host.textContent).not.toContain(narratorLocale["inheritance.fallbackReason"]);
	});

	test("warns with the pool-fallback reason under the resolved fallback model", async () => {
		await render(FOLLOW_PARENT_MODEL, models, true, true, {
			inheritance: {
				source: "pool-fallback",
				model: "a:two",
				parentModel: "a:one",
				poolKey: "general",
			},
		});
		expect(host.textContent).toContain("Two");
		expect(host.textContent).toContain(
			narratorLocale["inheritance.fallbackReason"]
				.replace("{{parentModel}}", "a:one")
				.replace("{{pool}}", "general"),
		);
	});

	test("offers a clickable follow-parent entry to undo a manual pin", async () => {
		await render("a:one", models, true, true, { canFollowParent: true });
		const follow = button("Follow parent");
		expect(follow.disabled).toBe(false);
		await act(async () => follow.click());
		expect(selected).toEqual([FOLLOW_PARENT_MODEL]);
	});
});

describe("catalog details access", () => {
	test("follow rows resolve auto details, including an unset summary that follows the default", async () => {
		const auto = {
			value: "auto:one",
			label: "One",
			provider: "__auto__",
			autoSources: [{ value: "a:one", provider: "a", available: true, subscription: false }],
		};
		const catalog = [
			...models,
			{ value: "__summary__", label: "Follow summary", provider: "__summary__" },
			auto,
		];
		const details: ModelOption[] = [];
		await render(null, catalog, true, true, {
			defaultModelValue: auto.value,
			onShowPrice: (m) => details.push(m),
		});
		for (const role of ["__default__", "__summary__"]) {
			await clickControl(`[data-model-option="${role}"] ~ [data-model-quick]`);
			expect(host.querySelector("[data-quick=contextWindow]")).toBeNull();
			await clickControl('[data-model-details="auto:one"]');
		}
		expect(details).toEqual([auto, auto]);
		expect(selected).toEqual([]);
	});

	test("independent details buttons resolve follow-default and do not change selection", async () => {
		const details: ModelOption[] = [];
		await render("a:one", models, true, true, {
			defaultModelValue: "a:two:opaque",
			onShowPrice: (model) => details.push(model),
		});
		expect(host.querySelector('[aria-label="Model metadata and prices"]')).toBeNull();
		// Follow-default and the two concrete models; aggregations have no details.
		const items = host.querySelectorAll<HTMLButtonElement>("[data-model-quick]");
		expect(items).toHaveLength(3);
		for (const item of items) {
			await act(async () => item.click());
			await clickControl("[data-model-details]");
		}
		expect(details.map((model) => model.value)).toEqual(["a:two:opaque", "a:one", "a:two"]);
		expect(selected).toEqual([]);
	});
});

describe("provider group header", () => {
	test("shows bars, balance, refresh and settings for provider groups only", async () => {
		let refreshes = 0;
		const opened: string[] = [];
		await render("a:one", models, true, true, {
			extraProps: {
				canManageModels: true,
				providerBalances: { a: { text: "$12.50", tooltip: "Wallet: 12.5 USD" } },
				providerActions: {
					a: {
						onRefresh: () => {
							refreshes++;
						},
					},
				},
				onOpenProviderSettings: (prefix) => opened.push(prefix),
			},
		});
		expect(host.querySelector("[data-provider-balance='a']")?.textContent).toBe("$12.50");
		// Default and aggregation groups are not providers. Only the two concrete rows have actions.
		const toggles = host.querySelectorAll<HTMLButtonElement>("[data-model-quick]");
		expect(toggles).toHaveLength(2);
		expect(host.textContent).not.toContain(narratorLocale.refreshProviderModels);
		await act(async () => toggles[0].click());
		await clickControl("[data-quick=refresh]");
		await clickControl("[data-quick=settings]");
		expect(refreshes).toBe(1);
		expect(opened).toEqual(["a"]);
		expect(selected).toEqual([]);
	});
});

describe("group ordering", () => {
	test("a shared family caption keeps distinct variants, channel labels, and every provider pin", async () => {
		const singles = ["one", "two", "three"].flatMap((id) => {
			const source = {
				value: `nug:edge:${id}`,
				provider: "nug",
				available: true,
				subscription: false,
			};
			return [
				{
					value: `auto:${id}`,
					label: id,
					family: "gpt",
					provider: "__auto__",
					autoSources: [source],
				},
				{ ...source, label: `edge · ${id}`, channel: "edge", family: "gpt" },
			];
		});
		const variant = {
			value: "nug:beta:one",
			label: "beta · one",
			family: "gpt",
			channel: "beta",
			provider: "nug",
		};
		await render("auto:two", [...singles, variant]);
		expect(host.querySelector("[data-shared-source=nug]")?.textContent).toBe("GPTnug · edge");
		expect(host.querySelector('[data-model-row="nug:beta:one"]')?.textContent).toBe(
			"onenug · beta",
		);
		expect(buttons().map(rowName)).toEqual(["one", "two", "three", "one"]);
		await clickControl('[data-model-menu-mode="models"]');
		await clickControl('[data-provider="nug"]');
		const bindings = Array.from(host.querySelectorAll("[data-model-source]")).map((button) =>
			button.getAttribute("data-model-source"),
		);
		expect(bindings).toEqual([variant.value, "nug:edge:one", "nug:edge:two", "nug:edge:three"]);
		expect(host.querySelectorAll("[data-channel]")).toHaveLength(2);
		await clickControl('[data-model-source="nug:beta:one"]');
		expect(selected).toEqual([variant.value]);
	});

	test("pins default, summary, and aggregations, then sorts providers by label", async () => {
		// The translated aggregation title sorts after every Latin provider label under the default
		// collation, so this header position only holds when the group is pinned.
		// Insertion order is scrambled and is neither prefix order nor label order.
		await instance.changeLanguage("zh-CN");
		const scrambled: ModelOption[] = [
			{ value: "zeta:z1", label: "Z1", provider: "zeta" },
			{ value: "__agg__:group", label: "Group", provider: "__agg__" },
			{ value: "__summary__", label: "Follow summary", provider: "__summary__" },
			{ value: "codex:gpt", label: "gpt", provider: "codex" },
			{ value: "__default__", label: "Follow default", provider: "__default__" },
			{ value: "a:one", label: "One", provider: "a" },
		];
		await render("a:one", scrambled, true, true, {
			extraProps: {
				providerLabels: { a: "Provider A", codex: "Codex", zeta: "Zeta Gateway" },
			},
		});
		const rows = Array.from(host.querySelectorAll("[data-model-row]"));
		expect(rows.map((item) => item.getAttribute("data-model-row"))).toEqual([
			"__default__",
			"__summary__",
			"__agg__:group",
			"codex:gpt",
			"a:one",
			"zeta:z1",
		]);
		expect(rows[0].textContent).toContain(narratorZhLocale.modelGroupDefault);
		expect(rows[1].textContent).toContain(narratorZhLocale.modelGroupSummary);
		expect(rows[2].previousElementSibling?.textContent).toBe(
			narratorZhLocale.modelGroupAggregations,
		);
		expect(rows[3].textContent).toContain("Codex");
		expect(rows[4].textContent).toContain("Provider A");
		expect(rows[5].textContent).toContain("Zeta Gateway");
	});
});

describe("per-model global role actions", () => {
	test("hides the three-dot control when handlers are not provided", async () => {
		await render("a:one");
		expect(host.querySelector("[data-model-quick]")).toBeNull();
	});
	test("expands set-as actions for concrete models and assigns the row value", async () => {
		await render("a:one", models, true, true, {
			withGlobalRoleActions: true,
			defaultModelValue: "a:one",
			summaryModelValue: null,
		});
		const toggles = host.querySelectorAll("[data-model-quick]");
		// The configured role resolves to its concrete model, never to the sentinel.
		expect(toggles.length).toBe(4);
		expect(toggles[0].getAttribute("data-model-quick")).toBe("a:one");
		await clickControl('[data-model-option="a:one"] ~ [data-model-quick]');
		expect(host.querySelector("[data-quick=default]")?.getAttribute("aria-pressed")).toBe("true");
		expect(host.querySelector("[data-quick=summary]")?.textContent).toBe(
			narratorLocale.modelQuickSummary,
		);
		await clickControl("[data-quick=default]");
		expect(setAsDefault).toEqual(["a:one"]);
		expect(setAsSummary).toEqual([]);
	});
	test("does not offer global roles on follow-default / follow-summary sentinels", async () => {
		const withSentinels: ModelOption[] = [
			{ value: "__default__", label: "Follow default", provider: "__default__" },
			{ value: "__summary__", label: "Follow summary", provider: "__summary__" },
			{ value: "a:one", label: "One", provider: "a" },
		];
		await render("a:one", withSentinels, true, true, { withGlobalRoleActions: true });
		const toggles = host.querySelectorAll("[data-model-quick]");
		expect(toggles.length).toBe(1);
		expect(host.textContent).toContain("One");
	});
	test("warns on a delisted pinned model and offers role pickers instead of re-pinning", async () => {
		const delisted: ModelOption[] = [
			{ value: "__default__", label: "Follow default", provider: "__default__" },
			{
				value: "xiaomi:mimo-x-pro-preview",
				label: "mimo-x-pro-preview",
				provider: "xiaomi",
				catalogMissing: true,
				pinnedAs: ["summary"],
			},
			{ value: "xiaomi:mimo-v2.6-pro", label: "mimo-v2.6-pro", provider: "xiaomi" },
		];
		await render("xiaomi:mimo-v2.6-pro", delisted, true, true, {
			withGlobalRoleActions: true,
			withRoleEditors: true,
			summaryModelValue: "xiaomi:mimo-x-pro-preview",
		});
		expect(host.textContent).toContain(narratorLocale.modelCatalogMissing);
		expect(host.textContent).toContain(
			narratorLocale.modelCatalogMissingHint.replace("{{roles}}", settingsLocale.summaryModel),
		);
		const toggles = host.querySelectorAll("[data-model-quick]");
		// The unset role offers an editor; a delisted pin only offers re-assignment.
		expect(toggles.length).toBe(3);
		await clickControl('[data-model-quick="xiaomi:mimo-x-pro-preview"]');
		expect(host.querySelector("[data-quick=editSummary]")?.textContent).toBe(
			narratorLocale.editSummaryModel,
		);
		expect(host.querySelector("[data-quick=summary]")).toBeNull();
		await clickControl("[data-quick=editSummary]");
		expect(editSummary).toBe(1);
	});
});

describe("provider prefix on default/summary rows", () => {
	test("role rows stay compact and do not repeat the provider as a second line", async () => {
		const withRoles: ModelOption[] = [
			{ value: "__default__", label: "gpt-6-astra", provider: "__default__" },
			{ value: "__summary__", label: "mimo-v2.6-pro", provider: "__summary__" },
			{ value: "codex:gpt-6-astra", label: "gpt-6-astra", provider: "codex" },
			{ value: "xiaomi:mimo-v2.6-pro", label: "mimo-v2.6-pro", provider: "xiaomi" },
		];
		await render("codex:gpt-6-astra", withRoles, true, true, {
			defaultModelValue: "codex:gpt-6-astra",
			summaryModelValue: "xiaomi:mimo-v2.6-pro",
		});
		expect(host.textContent).toContain("codex");
		// The provider appears as the group label / concrete model value, not as a second line
		// under each role row (that extra line is what made the role slots look oversized).
		expect(host.textContent).toContain("Xiaomi");
		const roleRows = Array.from(host.querySelectorAll("[data-menu-item]")).filter(
			(item) =>
				item.textContent?.includes("gpt-6-astra") || item.textContent?.includes("mimo-v2.6-pro"),
		);
		expect(roleRows.length).toBeGreaterThan(0);
	});
	test("omits the prefix line for meta targets and empty slots", async () => {
		const withRoles: ModelOption[] = [
			{ value: "__default__", label: "Follow default", provider: "__default__" },
			{ value: "__summary__", label: "Follow summary", provider: "__summary__" },
		];
		await render(null, withRoles, true, true, {
			defaultModelValue: "__agg__:group",
			summaryModelValue: "",
		});
		// Aggregation/empty targets have no single provider prefix to show.
		expect(buttons().map(rowName)).toEqual(["Follow default", "Follow summary"]);
		expect(host.querySelector("[data-role] [data-model-sources]")).toBeNull();
	});
});

describe("aggregation choices inside model menu", () => {
	test("exposes automatic routing and distinguishable provider members; preserves model values", async () => {
		await render("__agg__:group:a:two");
		expect(buttons().map(rowName)).toContain(settingsLocale.aggAutoLabel);
		await act(async () => button("Provider A · One").click());
		await act(async () => button(settingsLocale.aggAutoLabel).click());
		expect(selected).toEqual(["__agg__:group:a:one", "__agg__:group"]);
	});
	test("does not show aggregation members for ordinary models", async () => {
		await render("a:one");
		expect(host.textContent).not.toContain("Provider A · One");
	});
});

describe("auto:<model> rows", () => {
	const autoModels: ModelOption[] = [
		...models,
		{
			value: "auto:gpt-5.5",
			label: "GPT-5.5",
			provider: "__auto__",
			autoSources: [
				{ value: "codex:gpt-5.5", provider: "codex", available: false, subscription: true },
				{ value: "a:gpt-5.5", provider: "a", available: true, subscription: false },
			],
		},
	];

	const browse = () => clickControl('[data-model-sources="auto:gpt-5.5"]');
	test("estimates do not mark a source as used; only the observed value can do that", async () => {
		await render("auto:gpt-5.5", autoModels);
		expect(host.querySelector("[data-model-sources]")?.textContent).toBe("Provider A");
		await browse();
		expect(host.querySelector("[data-model-auto]")?.textContent).toBe(
			`${narratorLocale.autoSourceAuto}Provider A`,
		);
		expect(host.querySelector("[data-model-reasons]")).toBeNull();
		await clickControl("[data-model-routing-info]");
		expect(host.querySelector("[data-model-reasons]")?.textContent).toContain(
			`Provider A · ${narratorLocale.modelRoutingReason.availability}`,
		);
		expect(host.textContent).not.toContain(narratorLocale.autoSourceLastUsed);
		await render("auto:gpt-5.5", autoModels, true, true, {
			extraProps: { observedModel: "codex:gpt-5.5", observedReason: "subscription" },
		});
		expect(host.querySelector('[data-model-source="codex:gpt-5.5"]')?.textContent).toContain(
			narratorLocale.autoSourceLastUsed,
		);
		expect(host.querySelector('[data-model-source="a:gpt-5.5"]')?.textContent).not.toContain(
			narratorLocale.autoSourceLastUsed,
		);
		const reasons = host.querySelector("[data-model-reasons]")?.textContent;
		expect(reasons).toContain(`Provider A · ${narratorLocale.modelRoutingReason.availability}`);
		expect(reasons).toContain(
			`${narratorLocale.autoSourceLastUsed} · codex · ${narratorLocale.modelRoutingReason.subscription}`,
		);
		await clickControl("[data-model-routing-info]");
		expect(host.querySelector("[data-model-reasons]")).toBeNull();
		expect(selected).toEqual([]);
	});

	test("input-limited connections cannot be chosen and source metadata is not a hover tooltip", async () => {
		const model: ModelOption = {
			value: "auto:limited",
			label: "Limited",
			provider: "__auto__",
			autoSources: [
				{
					value: "a:limited",
					provider: "a",
					subscription: false,
					available: true,
					inputLimited: true,
					referencePrice: 0.5,
					credentialLabel: "account",
				},
			],
		};
		await render(null, [model]);
		await typeFilter("limited");
		expect(host.querySelector("[data-model-candidate]")).toBeNull();
		await clickControl('[data-model-sources="auto:limited"]');
		expect(host.querySelector('[data-model-source="a:limited"]:disabled')).not.toBeNull();
		expect(host.querySelector('[data-model-row="a:limited"]')?.hasAttribute("title")).toBe(false);
		expect(host.textContent).not.toContain("account");
		await clickControl("[data-model-routing-info]");
		expect(host.textContent).toContain("account");
		expect(host.textContent).toContain("$0.50");
		expect(selected).toEqual([]);
	});

	test("the source page preserves values and distinguishes unavailable from automatic", async () => {
		await render("auto:gpt-5.5", autoModels);
		await browse();
		expect(
			host.querySelector<HTMLButtonElement>('[data-model-source="codex:gpt-5.5"]')?.disabled,
		).toBe(true);
		expect(host.textContent).toContain(narratorLocale.modelTemporarilyUnavailable);
		expect(host.textContent).toContain(narratorLocale.autoSourceSubscription);
		await clickControl('[data-model-source="a:gpt-5.5"]');
		await clickControl('[data-model-auto="auto:gpt-5.5"]');
		expect(selected).toEqual(["a:gpt-5.5", "auto:gpt-5.5"]);
	});

	test("an entirely unavailable model can be inspected but is not predicted or selected", async () => {
		const offline = autoModels.map((m) => ({
			...m,
			autoSources: m.autoSources?.map((s) => ({ ...s, available: false })),
		}));
		await render("a:one", offline);
		expect(
			host.querySelector<HTMLButtonElement>('[data-model-option="auto:gpt-5.5"]')?.disabled,
		).toBe(true);
		await browse();
		expect(host.querySelector<HTMLButtonElement>("[data-model-auto]")?.disabled).toBe(true);
		expect(host.textContent).toContain(narratorLocale.autoReasonNoneAvailable);
		expect(host.textContent).not.toContain(narratorLocale.autoSourceLastUsed);
		expect(host.textContent).not.toContain("Expected:");
		expect(selected).toEqual([]);
	});

	test("an offline concrete binding overrides stale auto availability on both pages", async () => {
		const binding = { value: "a:gpt-5.5", label: "On A", provider: "a", available: false };
		await render("a:one", [...autoModels, binding]);
		expect(
			host.querySelector<HTMLButtonElement>('[data-model-option="auto:gpt-5.5"]')?.disabled,
		).toBe(true);
		await browse();
		expect(host.querySelector<HTMLButtonElement>("[data-model-auto]")?.disabled).toBe(true);
		expect(host.textContent).toContain(narratorLocale.autoReasonNoneAvailable);
		expect(host.textContent).not.toContain("Expected:");
	});

	test("covered aliases match their auto entry and details open for auto or the exact source", async () => {
		const alias = { value: "a:gpt-5.5", label: "Alias on A", provider: "a", channel: "nug-hub" };
		const details: ModelOption[] = [];
		await render("a:one", [...autoModels, alias], true, true, {
			onShowPrice: (m) => details.push(m),
		});
		expect(host.textContent).toContain("One");
		expect(host.textContent).not.toContain(alias.label);
		await typeFilter("alias nug-hub");
		expect(buttons().map((b) => b.textContent)).toEqual(["GPT-5.5"]);
		await clickControl('[data-model-quick="auto:gpt-5.5"]');
		await clickControl('[data-model-details="auto:gpt-5.5"]');
		await browse();
		await clickControl('[data-model-quick="a:gpt-5.5"]');
		await clickControl('[data-model-details="a:gpt-5.5"]');
		expect(details.map((m) => m.value)).toEqual(["auto:gpt-5.5", alias.value]);
		expect(details[1].channel).toBe(alias.channel);
		expect(selected).toEqual([]);
	});

	test("covered providers retain their balance, refresh and role actions on the source page", async () => {
		let reloads = 0;
		await render("auto:gpt-5.5", autoModels, true, true, {
			withGlobalRoleActions: true,
			extraProps: {
				providerBalances: { a: { text: "$12.50" } },
				providerActions: { a: { onRefresh: () => reloads++ } },
			},
		});
		await browse();
		expect(host.querySelector('[data-provider-balance="a"]')?.textContent).toBe("$12.50");
		await clickControl('[data-model-source="a:gpt-5.5"] ~ [data-model-quick]');
		await clickControl("[data-quick=refresh]");
		expect(reloads).toBe(1);
		await clickControl("[data-quick=summary]");
		expect(setAsSummary).toEqual(["a:gpt-5.5"]);
		expect(host.querySelector("[data-model-auto] ~ [data-model-quick]")).toBeNull();
		await act(async () => {
			host
				.querySelector("[data-model-auto]")
				?.dispatchEvent(new window.Event("contextmenu", { bubbles: true }));
		});
		await clickControl("[data-quick=default]");
		expect(setAsDefault).toEqual(["auto:gpt-5.5"]);
		expect(selected).toEqual([]);
	});

	test("read-only viewers get details but no assignment, edit, settings or priority actions", async () => {
		const details: ModelOption[] = [];
		await render("auto:gpt-5.5", autoModels, true, true, {
			onShowPrice: (option) => details.push(option),
			extraProps: {
				canManageModels: false,
				onOpenProviderSettings: () => {},
				onSetAsDefaultModel: () => {},
				onEditSummaryModel: () => {},
			},
		});
		await browse();
		expect(host.querySelector("[data-routing-priority]")).toBeNull();
		await clickControl('[data-model-source="codex:gpt-5.5"] ~ [data-model-quick]');
		expect(
			Array.from(host.querySelectorAll("[data-quick]"), (item) => item.getAttribute("data-quick")),
		).toEqual(["details"]);
		await clickControl("[data-quick=details]");
		expect(details.map((entry) => entry.value)).toEqual(["codex:gpt-5.5"]);
		expect(selected).toEqual([]);
	});

	test("a pinned source checks the pin without making it an observation or changing the auto value", async () => {
		await render("a:gpt-5.5", autoModels);
		expect(host.querySelector("[data-model-sources]")?.textContent).toContain("Provider A");
		await browse();
		expect(host.querySelector('[data-model-source="a:gpt-5.5"] svg')).toBeTruthy();
		expect(host.querySelector('[data-model-auto="auto:gpt-5.5"] svg')).toBeNull();
		expect(host.textContent).not.toContain(narratorLocale.autoSourceLastUsed);
		expect(selected).toEqual([]);
	});
});

describe("opening selection positioning", () => {
	test.each([
		["a:two", "Two"],
		["__agg__:group", settingsLocale.aggAutoLabel],
		["__agg__:group:a:two", "Provider A · Two"],
		["__agg__:group:removed", "Group"],
		[null, "Follow default"],
	])("centers %s on %s", async (value, label) => {
		await render(value);
		const dropdown = prepareGeometry();
		const index = buttons().indexOf(button(label));
		await flushFrames();
		expect(dropdown.scrollTop).toBe(Math.max(0, index * 100 - 90));
	});
	test("centers the selected row below the sticky search header", async () => {
		await render("a:two");
		const dropdown = prepareGeometry();
		const header = host.querySelector<HTMLElement>("[data-model-menu-header]");
		if (!header) throw new Error("Missing search header");
		Object.defineProperty(header, "offsetHeight", { configurable: true, value: 48 });
		await flushFrames();
		expect(dropdown.scrollTop).toBe(186);
	});

	test("uncovers a focused model row behind the sticky search header and sets scrollPaddingTop", async () => {
		await render("a:two");
		const dropdown = prepareGeometry();
		const header = host.querySelector<HTMLElement>("[data-model-menu-header]");
		if (!header) throw new Error("Missing search header");
		Object.defineProperty(header, "offsetHeight", { configurable: true, value: 48 });
		await flushFrames();
		expect(dropdown.style.scrollPaddingTop).toBe("48px");

		// Simulate focusing a row positioned behind the sticky header while scrolled down.
		const target = button("One");
		dropdown.scrollTop = 200;
		target.getBoundingClientRect = () => ({ top: 120, height: 32 }) as DOMRect;
		dropdown.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
		target.dispatchEvent(new window.Event("focusin", { bubbles: true }));
		// visibleTop = 100 + 0 + 48 = 148; row at 120 is 28px under the header -> scrollTop 172.
		expect(dropdown.scrollTop).toBe(172);

		// Focusing the search input inside the header must not scroll the dropdown.
		const input = header.querySelector("input");
		if (!input) throw new Error("Missing search input");
		input.getBoundingClientRect = () => ({ top: 100, height: 32 }) as DOMRect;
		input.dispatchEvent(new window.Event("focusin", { bubbles: true }));
		expect(dropdown.scrollTop).toBe(172);
	});

	test("does not recenter on catalog updates; recenters on reopening", async () => {
		await render("a:two");
		const dropdown = prepareGeometry();
		await flushFrames();
		dropdown.scrollTop = 17;
		await render("a:two", [...models]);
		await flushFrames();
		expect(dropdown.scrollTop).toBe(17);
		expect(refreshed).toBe(1);
		await render("a:two", models, false);
		await render("a:two");
		prepareGeometry();
		await flushFrames();
		expect(dropdown.scrollTop).toBe(210);
		expect(refreshed).toBe(2);
	});
	test("quick reopen before unmount also recenters and refreshes once", async () => {
		await render("a:two");
		const dropdown = prepareGeometry();
		await flushFrames();
		dropdown.scrollTop = 17;
		await render("a:two", models, true, false);
		await render("a:two");
		await flushFrames();
		expect(dropdown.scrollTop).toBe(210);
		expect(refreshed).toBe(2);
	});
	test("missing models leave the scroll position alone", async () => {
		await render("missing:model");
		const dropdown = prepareGeometry();
		dropdown.scrollTop = 23;
		await flushFrames();
		expect(dropdown.scrollTop).toBe(23);
	});
	test("closing cancels scheduled centering", async () => {
		await render("a:two");
		const dropdown = prepareGeometry();
		await render("a:two", models, false);
		await flushFrames();
		expect(dropdown.scrollTop).toBe(0);
	});
});

describe("model filter input", () => {
	test("keeps the search field and layout toggle in a sticky header", async () => {
		await render("a:one");
		const header = host.querySelector<HTMLElement>("[data-model-menu-header]");
		if (!header) throw new Error("Missing search header");
		expect(header.style.position).toBe("sticky");
		expect(["0", "0px"]).toContain(header.style.top);
		expect(header.style.backgroundColor).toBe("var(--mantine-color-body)");
		expect(header.querySelector("input")).not.toBeNull();
		expect(header.querySelector("[data-model-menu-mode]")?.getAttribute("aria-label")).toBe(
			narratorLocale.modelMenuByProvider,
		);
	});

	// Rendered with providerLabels { a: "Provider A", xiaomi: "Xiaomi" }.
	const filterModels: ModelOption[] = [
		{ value: "__default__", label: "Follow default", provider: "__default__" },
		{ value: "a:one", label: "One", provider: "a" },
		{ value: "xiaomi:mimo-v2.6-pro", label: "MiMo Pro", provider: "xiaomi" },
	];
	const rows = () => buttons().map(rowName);

	test("a provider display name finds only the binding, never follow default", async () => {
		await render("a:one", filterModels, true, true, { defaultModelValue: "a:one" });
		await typeFilter("provider a");
		expect(rows()).toEqual(["One"]);
	});

	test("multi-word queries match terms across fields", async () => {
		await render("a:one", filterModels, true, true, {
			defaultModelValue: "xiaomi:mimo-v2.6-pro",
		});
		// No single field contains "xiaomi pro"; the provider and the label do.
		await typeFilter("xiaomi pro");
		expect(rows()).toEqual(["MiMo Pro"]);
	});

	test("finds models by provider prefix and by model id", async () => {
		await render("a:one", filterModels, true, true);
		await typeFilter("xiaomi");
		expect(rows()).toEqual(["MiMo Pro"]);
		await typeFilter("mimo-v2.6");
		expect(rows()).toEqual(["MiMo Pro"]);
	});

	test("search never offers translated role rows, even if the query names them", async () => {
		await instance.changeLanguage("zh-CN");
		await render("a:one", filterModels, true, true);
		await typeFilter(narratorZhLocale.modelGroupDefault, narratorZhLocale.modelFilterPlaceholder);
		expect(rows()).toEqual([]);
	});

	test("shows the empty state and restores every row once cleared", async () => {
		await render("a:one", filterModels, true, true);
		await typeFilter("nothing-here");
		expect(rows()).toEqual([]);
		expect(host.textContent).toContain(narratorLocale.noModelMatches);
		await typeFilter("");
		expect(rows()).toEqual(["Follow default", "One", "MiMo Pro"]);
	});
});

describe("shared search across models and sources", () => {
	const catalog: ModelOption[] = [
		{ value: "__default__", label: "Follow default", provider: "__default__" },
		{ value: "__summary__", label: "Follow summary", provider: "__summary__" },
		{
			value: "auto:gpt-6-astra",
			label: "GPT 6 Astra",
			provider: "__auto__",
			family: "gpt",
			autoSources: [
				{ value: "edge:gpt-6-astra", provider: "edge", available: true, subscription: false },
			],
		},
		{ value: "edge:gpt-6-astra", label: "GPT 6 Astra", provider: "edge" },
		{
			value: "nug:opaque-id",
			label: "Friendly display name",
			provider: "nug",
			bareModel: "kimi-k3",
			channel: "moonshot",
		},
	];
	const options = {
		defaultModelValue: "auto:gpt-6-astra",
		summaryModelValue: "__default__",
		extraProps: { providerLabels: { edge: "Example Cloud", nug: "Gateway Hub" } },
	};
	const rows = () => buttons().map(rowName);
	test("browsing sources preserves a multi-term query, scroll position and the pinned selection", async () => {
		await render("edge:gpt-6-astra", catalog, true, true, options);
		await typeFilter("GPT Astra");
		expect(rows()).toEqual(["GPT 6 Astra"]);
		const dropdown = prepareGeometry();
		dropdown.scrollTop = 51;
		await clickControl('[data-model-sources="auto:gpt-6-astra"]');
		expect(host.querySelectorAll("[data-model-source]")).toHaveLength(1);
		expect(dropdown.scrollTop).toBe(0);
		await clickControl(`[aria-label="${narratorLocale.modelMenuBack}"]`);
		expect(dropdown.scrollTop).toBe(51);
		expect(host.querySelector("input")?.value).toBe("GPT Astra");
		expect(rows()).toEqual(["GPT 6 Astra"]);
		expect(selected).toEqual([]);
		await act(async () => button("GPT 6 Astra").click());
		// Re-selecting the currently pinned logical row must not silently clear the pin.
		expect(selected).toEqual(["edge:gpt-6-astra"]);
		expect(refreshed).toBe(1);
	});

	test("provider scope filters automatic and manual-only bindings before choosing a row", async () => {
		const routed: ModelOption = {
			value: "auto:claude-opus",
			provider: "__auto__",
			family: "claude",
			label: "Claude Opus",
			autoSources: [
				{ provider: "Geek", value: "Geek:claude-opus", subscription: true, available: true },
				{ provider: "nug2", value: "nug2:kiro:opaque", subscription: false, available: true },
			],
			manualSources: ["manual:source"],
		};
		await render(
			"__default__",
			[
				...catalog,
				routed,
				{ value: "manual:source", provider: "manual", label: "Manually pinned" },
				{ value: "nug2:kiro:opaque", provider: "nug2", label: "Hosted", channel: "kiro" },
				{ value: "nug2:kiro:opaque-legacy", provider: "nug2", label: "Other" },
				{ value: "nug2:kiro:disabled", provider: "nug2", label: "Unavailable", available: false },
				{ value: "claude:specimen", provider: "claude", label: "Separate service" },
			],
			true,
			true,
			{
				defaultModelValue: routed.value,
				canFollowParent: true,
				extraProps: { providerLabels: { Geek: "Geek", nug2: "北方 Gateway", manual: "手动连接" } },
			},
		);
		const values = () => buttons().map((item) => item.dataset.modelOption);
		for (const query of [
			"nug2 opus",
			"Opus NUG2",
			"北方 Gateway opus",
			"nug2:kiro:opaque",
			"NUG2:KIRO:OPAQUE",
		]) {
			await typeFilter(query);
			expect(values()).toEqual(["nug2:kiro:opaque"]);
			expect(host.querySelector("[data-model-row]")?.textContent).toContain("北方 Gateway · kiro");
			expect(host.querySelector("[data-model-candidate]")?.getAttribute("data-model-option")).toBe(
				"nug2:kiro:opaque",
			);
		}
		await typeFilter("nug2:kiro:disabled");
		expect(host.querySelector("[data-model-candidate]")).toBeNull();
		await typeFilter("手动连接 opus");
		expect(values()).toEqual(["manual:source"]);
		await typeFilter("claude opus");
		expect(values()).toEqual([routed.value]);
		await typeFilter("claude:");
		expect(values()).toEqual(["claude:specimen"]);
		await typeFilter("");
		expect(host.textContent).toContain(narratorLocale.followParent);
		expect(values()).toContain("__default__");
	});

	test("shared display names disambiguate both concrete prefixes, with an exact prefix taking priority", async () => {
		const sameName = {
			...options,
			extraProps: { providerLabels: { edge: "通用网关", nug: "通用网关" } },
		};
		await render(null, catalog, true, true, sameName);
		await typeFilter("通用网关");
		expect(buttons().map((item) => item.dataset.modelOption)).toEqual([
			"edge:gpt-6-astra",
			"nug:opaque-id",
		]);
		expect(host.querySelector('[data-model-row="edge:gpt-6-astra"]')?.textContent).toContain(
			"edge · 通用网关",
		);
		expect(host.querySelector('[data-model-row="nug:opaque-id"]')?.textContent).toContain(
			"nug · 通用网关",
		);
		await typeFilter("nug");
		expect(buttons().map((item) => item.dataset.modelOption)).toEqual(["nug:opaque-id"]);
	});

	test("requires every term and never mixes different models", async () => {
		await render("edge:gpt-6-astra", catalog, true, true, options);
		await typeFilter("Example Cloud kimi");
		expect(rows()).toEqual([]);
		expect(host.querySelectorAll("[data-model-sources]")).toHaveLength(0);
		expect(host.textContent).toContain(narratorLocale.noModelMatches);
	});

	test("standalone models match bare ids and channels", async () => {
		await render("edge:gpt-6-astra", catalog, true, true, options);
		await typeFilter("MOONSHOT kimi-k3");
		expect(rows()).toEqual(["Friendly display name"]);
	});

	test("provider renaming rebuilds the search index without clearing the query", async () => {
		await render("edge:gpt-6-astra", catalog, true, true, options);
		await typeFilter("Example Cloud gpt");
		await render("edge:gpt-6-astra", catalog, true, true, {
			...options,
			extraProps: { providerLabels: { edge: "Renamed Cloud", nug: "Gateway Hub" } },
		});
		expect(rows()).toEqual([]);
		await typeFilter("Renamed Cloud gpt");
		expect(rows()).toEqual(["GPT 6 Astra"]);
	});
});
