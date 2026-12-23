import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { ModelDescription, ModelOverrideRequest } from "@shared/model-catalog/schema/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act, type ComponentProps, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { ApiError, getAuthSnapshot } from "../../lib/api/client";
import { modelCatalogApi } from "../../lib/api/model-catalog";
import narrator from "../../locales/en/narrator.json";
import settings from "../../locales/en/settings.json";

const { window } = parseHTML("<!doctype html><html><head></head><body></body></html>");
const globals = new Map<string, PropertyDescriptor | undefined>();
(window.document as unknown as Record<string, unknown>).oninput = null;
const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
for (const [name, value] of Object.entries({
	window,
	document: window.document,
	navigator: window.navigator,
	Document: window.Document,
	HTMLElement: window.HTMLElement,
	HTMLInputElement: window.HTMLInputElement,
	Element: window.Element,
	Node: window.Node,
	ShadowRoot: window.ShadowRoot ?? class {},
	Event: window.Event,
	matchMedia,
	getComputedStyle: () => ({ getPropertyValue: () => "", direction: "ltr", overflow: "visible" }),
	MutationObserver: window.MutationObserver,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	IS_REACT_ACT_ENVIRONMENT: true,
})) {
	globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}
afterAll(() => {
	for (const [key, descriptor] of globals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
});

const { createRoot } = await import("react-dom/client");
const { MantineProvider } = await import("@mantine/core");
const { runtimeSettingsQueryKey } = await import("../../hooks/useRuntimeSettings");
const { ModelOverrideEditor } = await import("./ModelOverrideEditor");
const { ModelParametersModal } = await import("../narrator/model/ModelParametersModal");
const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { settings, narrator } } });
const { catalog } = settings;
const { editor } = catalog;
const model = "edge:upstream";
let root: Root;
let client: QueryClient;
let info: ModelDescription;
let events: string[];
let requests: Array<ModelOverrideRequest & { model: string }>;

beforeEach(() => {
	root = createRoot(document.body.appendChild(document.createElement("div")));
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	client.setQueryData(["auth", "me"], { role: "admin" });
	client.setQueryData(runtimeSettingsQueryKey(getAuthSnapshot().generation), {
		agent: { defaultReasoningEffort: "max" },
	});
	info = {
		model,
		overrideRevision: "r1",
		matchedVia: "alias",
		catalogModelId: "generic",
		modelWideEditable: true,
		effective: {},
		automatic: {
			contextWindow: 131_072,
			reasoningLevels: ["low", "high"],
			canDisableReasoning: true,
		},
		modelAutomatic: { reasoningLevels: ["high"], canDisableReasoning: false },
		limits: { contextWindow: 131_072 },
	};
	requests = [];
	events = [];
	spyOn(modelCatalogApi, "describe").mockImplementation(async () => ({
		models: [info],
		revision: 1,
	}));
	spyOn(modelCatalogApi, "setOverride").mockImplementation(async (request) => {
		events.push(request.scope);
		requests.push(request);
		info = {
			...info,
			overrideRevision: `r${requests.length + 1}`,
			[`${request.scope}Override`]: request.fields ?? undefined,
		};
		return info;
	});
});

afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	document.body.replaceChildren();
	mock.restore();
});

function render(props: Partial<ComponentProps<typeof ModelOverrideEditor>> = {}) {
	return mount(
		<ModelOverrideEditor
			opened
			model={model}
			onClose={() => events.push("close")}
			onBack={() => events.push("back")}
			onTest={(dirty) => events.push(`test:${dirty}`)}
			{...props}
		/>,
	);
}

function renderQuick(props: Partial<ComponentProps<typeof ModelParametersModal>> = {}) {
	return mount(
		<ModelParametersModal
			model={{ value: info.model, label: "Example" }}
			scope="connection"
			onClose={() => events.push("close")}
			onDetails={() => events.push("details")}
			{...props}
		/>,
	);
}

async function mount(dialog: ReactNode) {
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<I18nextProvider i18n={i18n}>
					<MantineProvider env="test" withCssVariables={false}>
						{dialog}
					</MantineProvider>
				</I18nextProvider>
			</QueryClientProvider>,
		),
	);
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}
function button(label: string) {
	const item = [...document.querySelectorAll("button")].find((node) => node.textContent === label);
	if (!item) throw new Error(`Missing ${label}: ${document.body.textContent}`);
	return item;
}
async function click(label: string) {
	await act(async () => button(label).click());
}
async function openAdvanced() {
	await click(editor.advanced);
	// Mantine Collapse mounts and measures on consecutive frames, even in test mode.
	await act(async () => {
		await new Promise<void>((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
		);
	});
	expect(button(editor.advanced).getAttribute("aria-expanded")).toBe("true");
}
function input(selector: string) {
	const element = document.querySelector<HTMLInputElement>(selector);
	if (!element) throw new Error(`Missing ${selector}`);
	return element;
}
async function toggle(value: string) {
	const control = input(`input[value="${value}"]`);
	await act(async () => {
		control.checked = !control.checked;
		control.click();
	});
}
async function chooseDefault(value: string) {
	const select = document.querySelector("select");
	if (!select) throw new Error("Missing default effort");
	await act(async () => {
		const choice = [...select.options].find((option) => option.value === value);
		if (!choice) throw new Error(`Missing default option ${value}`);
		choice.selected = true;
		expect(select.value).toBe(value);
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
}
async function typeBudget(field: string, value: string) {
	const control = input(`[data-model-field="${field}"] input`);
	const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
	// linkedom does not default a plain input's type to text like a browser does.
	if (!control.type) control.type = "text";
	control.setSelectionRange = () => {};
	await act(async () => {
		setter?.call(control, value);
		control.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

async function submitParameters() {
	const form = document.querySelector("form[data-model-parameters]");
	if (!form) throw new Error("Missing quick parameters form");
	await act(async () => {
		form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
}

test("quick edit scopes all changes to the complete upstream id and keeps advanced fields", async () => {
	const extra = { prices: { input: "1.25" }, nativeSearch: false, maxOutputTokens: 4096 };
	info.model = "edge:channel:upstream";
	info.connectionOverride = { ...extra, defaultReasoningLevel: "low" };
	await renderQuick({ field: "reasoningLevels" });
	expect(modelCatalogApi.describe).toHaveBeenCalledWith([info.model], true);
	expect(document.body.textContent).toContain(info.model);
	expect(button(narrator.reasoning_none).hasAttribute("data-autofocus")).toBe(true);
	expect(input('[data-model-field="contextWindow"] input').value).toBe("131.072");
	expect(document.querySelector('[data-model-field="maxOutputTokens"]')).toBeNull();
	for (const value of ["0", "", "1.2222", "100000.001", "1e2"]) {
		await typeBudget("contextWindow", value);
		expect(button(catalog.save).disabled).toBe(true);
		await submitParameters();
	}
	await typeBudget("contextWindow", "131.073");
	expect(document.body.textContent).toContain("exceeds the source limit of 131.072K");
	await click(narrator.reasoning_low);
	expect(document.querySelector("select")?.value).toBe("");
	await chooseDefault("none");
	expect(requests).toEqual([]);
	await submitParameters();
	expect(requests).toEqual([
		{
			scope: "connection",
			model: info.model,
			key: info.model,
			expectedRevision: "r1",
			fields: {
				...extra,
				contextWindow: 131_073,
				reasoningLevels: ["high"],
				canDisableReasoning: true,
				defaultReasoningLevel: "none",
			},
		},
	]);
	expect(events).toEqual(["connection", "close"]);
});

test("use model defaults removes only the four quick fields and previews inherited values", async () => {
	info.connectionOverride = {
		contextWindow: 4_096,
		canDisableReasoning: true,
		defaultReasoningLevel: "none",
		reasoningLevels: [],
		nativeSearch: true,
	};
	info.modelOverride = {
		contextWindow: 64_001,
		reasoningLevels: ["low"],
		canDisableReasoning: false,
		defaultReasoningLevel: "low",
	};
	await renderQuick();
	await click(settings.modelParameters.inherit);
	expect(input('[data-model-field="contextWindow"] input').value).toBe("64.001");
	expect(button(narrator.reasoning_none).getAttribute("aria-pressed")).toBe("false");
	expect(document.body.textContent).toContain("Follow model default (Low)");
	expect(requests).toEqual([]);
	await submitParameters();
	expect(requests[0]?.fields).toEqual({ nativeSearch: true });
});

test("legacy off stays independent and removing it clears the default", async () => {
	info.automatic = { reasoningLevels: ["medium"], canDisableReasoning: false };
	info.connectionOverride = { reasoningLevels: ["none", "low"], defaultReasoningLevel: "none" };
	await renderQuick();
	expect(button(narrator.reasoning_none).getAttribute("aria-pressed")).toBe("true");
	await click(narrator.reasoning_none);
	expect(document.querySelector("select")?.value).toBe("");
	await submitParameters();
	expect(requests[0]?.fields).toEqual({ reasoningLevels: ["low"], canDisableReasoning: false });
});

test("quick model-wide restore uses the local model id, not the source or a catalog guess", async () => {
	info.matchedVia = "none";
	info.modelOverride = {
		contextWindow: 32_000,
		reasoningLevels: ["low"],
		defaultReasoningLevel: "low",
	};
	info.connectionOverride = { contextWindow: 64_000 };
	await renderQuick({ scope: "model", modelId: "generic" });
	expect(input('[data-model-field="contextWindow"] input').value).toBe("32");
	await click(settings.modelParameters.restore);
	expect(input('[data-model-field="contextWindow"] input').value).toBe("");
	expect(button(narrator.reasoning_high).getAttribute("aria-pressed")).toBe("true");
	await submitParameters();
	expect(requests).toEqual([
		{ scope: "model", model, key: "generic", expectedRevision: "r1", fields: null },
	]);
});

test("quick view is read-only for ordinary users and opening details is not a write", async () => {
	client.setQueryData(["auth", "me"], { role: "user" });
	await renderQuick();
	expect(input('[data-model-field="contextWindow"] input').disabled).toBe(true);
	expect(button(narrator.reasoning_high).disabled).toBe(true);
	expect(document.querySelector('button[type="submit"]')).toBeNull();
	expect(document.body.textContent).toContain(catalog.readOnly);
	await submitParameters();
	await click(settings.modelParameters.details);
	expect(events).toEqual(["details"]);
	expect(requests).toEqual([]);
});

test("quick edits refresh on conflict and retry only after the user makes another edit", async () => {
	await renderQuick();
	await typeBudget("contextWindow", "64");
	info = {
		...info,
		overrideRevision: "r7",
		connectionOverride: { contextWindow: 96_000, maxOutputTokens: 4096 },
	};
	const put = spyOn(modelCatalogApi, "setOverride").mockRejectedValueOnce(
		new ApiError("Changed", 409),
	);
	await submitParameters();
	expect(put).toHaveBeenCalledTimes(1);
	expect(put.mock.calls[0]?.[0].expectedRevision).toBe("r1");
	expect(document.body.textContent).toContain(settings.modelParameters.changed);
	expect(input('[data-model-field="contextWindow"] input').value).toBe("96");
	expect(button(catalog.save).disabled).toBe(true);
	await typeBudget("contextWindow", "64");
	await submitParameters();
	expect(put.mock.calls[1]?.[0]).toMatchObject({
		expectedRevision: "r7",
		fields: { contextWindow: 64_000, maxOutputTokens: 4096 },
	});
});

test("returning to inherited window and choices creates no override", async () => {
	await renderQuick();
	await typeBudget("contextWindow", "129");
	await click(narrator.reasoning_high);
	expect(button(catalog.save).disabled).toBe(false);
	await typeBudget("contextWindow", "131.072");
	await click(narrator.reasoning_high);
	expect(button(catalog.save).disabled).toBe(true);
	await submitParameters();
	expect(requests).toEqual([]);
});

test("a changed model assignment cannot redirect a quick edit", async () => {
	await renderQuick({ scope: "model", modelId: "former" });
	expect(document.body.textContent).toContain(settings.modelParameters.moved);
	expect(document.querySelector('button[type="submit"]')).toBeNull();
	expect(requests).toEqual([]);
});

test.each(["contextWindow", "reasoningLevels"] as const)(
	"focuses the requested %s control when its description loads",
	async (field) => {
		const focus = spyOn(window.HTMLInputElement.prototype, "focus");
		await render({ initialEditField: field });
		const control = input(`[data-model-field="${field}"] input`);
		expect([...document.querySelectorAll("input[data-autofocus]")]).toEqual([control]);
		expect(focus.mock.contexts).toContain(control);
		expect(requests).toEqual([]);
	},
);

test("only available defaults are selectable, removing the last tier differs from keeping off", async () => {
	await render();
	expect(modelCatalogApi.describe).toHaveBeenCalledWith([model], true);
	expect(document.body.textContent).toContain("Follow global default (High)");
	expect([...document.querySelectorAll("option")].map((node) => node.value)).toEqual([
		"",
		"none",
		"low",
		"high",
	]);
	await click(editor.test);
	expect(events).toEqual(["test:false"]);
	await chooseDefault("low");
	await toggle("low");
	expect(document.querySelector("select")?.value).toBe("");
	await toggle("high");
	expect(document.body.textContent).toContain("Follow global default (On)");
	await chooseDefault("none");
	await click(editor.saveTest);
	expect(requests[0]?.fields).toEqual({
		reasoningLevels: [],
		canDisableReasoning: true,
		defaultReasoningLevel: "none",
	});
	expect(events).toEqual(["test:false", "connection", "test:true"]);
	await toggle("none");
	expect(document.querySelector("select")).toBeNull();
	expect(document.body.textContent).toContain(editor.noEffort);
	await click(editor.saveTest);
	expect(requests[1]?.fields).toEqual({ reasoningLevels: [], canDisableReasoning: false });
	await click(editor.restoreAuto);
	expect(input('input[value="high"]').checked).toBe(true);
	expect(requests).toHaveLength(2);
	await click(catalog.save);
	expect(requests[2]?.fields).toBeNull();
	expect(events.at(-1)).toBe("back");
});

test("empty budgets stay editable and both scopes keep drafts until one explicit save", async () => {
	info.connectionOverride = { nativeSearch: true };
	await render();
	expect(input('[data-model-field="contextWindow"] input').placeholder).toBe("Auto (131.072K)");
	await typeBudget("maxOutputTokens", "0");
	expect(button(editor.saveTest).disabled).toBe(true);
	await typeBudget("maxOutputTokens", "");
	await typeBudget("maxOutputTokens", "8.192");
	await openAdvanced();
	await toggle("model");
	expect(document.body.textContent).toContain("every source of generic");
	await typeBudget("contextWindow", "64");
	await toggle("connection");
	expect(input('[data-model-field="maxOutputTokens"] input').value).toBe("8.192K");
	expect(input('[data-model-field="contextWindow"] input').placeholder).toBe("Auto (64K)");
	expect(events).toEqual([]);
	await click(catalog.save);
	expect(requests).toEqual([
		{
			scope: "model",
			key: "generic",
			model,
			expectedRevision: "r1",
			fields: { contextWindow: 64_000 },
		},
		{
			scope: "connection",
			expectedRevision: "r2",
			key: model,
			model,
			fields: { nativeSearch: true, maxOutputTokens: 8192 },
		},
	]);
	expect(events).toEqual(["model", "connection", "back"]);
});

test("budget-only edits retain a saved default outside the inherited tiers", async () => {
	info.connectionOverride = { defaultReasoningLevel: "low" };
	info.modelOverride = { reasoningLevels: ["medium", "high"], canDisableReasoning: false };
	await render();
	expect(document.body.textContent).toContain("Saved: Low (using Medium)");
	await typeBudget("contextWindow", "64");
	await openAdvanced();
	await toggle("model");
	await typeBudget("maxOutputTokens", "8");
	await toggle("connection");
	await click(catalog.save);
	expect(requests[1]?.fields).toEqual({ contextWindow: 64_000, defaultReasoningLevel: "low" });
});

test("a model-wide change drops an unavailable default from the source draft before saving", async () => {
	await render();
	await chooseDefault("low");
	await typeBudget("contextWindow", "132");
	expect(document.body.textContent).toContain("Above the reported limit of 131.072K");
	await openAdvanced();
	await toggle("model");
	await toggle("medium");
	await toggle("connection");
	expect(document.querySelector("select")?.value).toBe("");
	await click(editor.saveTest);
	expect(requests[0]?.fields).toEqual({
		reasoningLevels: ["medium", "high"],
		canDisableReasoning: false,
	});
	expect(requests[1]?.fields).toEqual({ contextWindow: 132_000 });
	expect(events).toEqual(["model", "connection", "test:true"]);
});

test("reset is staged; a failed extra setting keeps the editor open and retries without resaving metadata", async () => {
	info.connectionOverride = { contextWindow: 128_000 };
	let fail = true;
	const extraSettings = {
		control: <span>Protocol</span>,
		dirty: true,
		canReset: true,
		reset: () => events.push("reset"),
		save: async () => {
			events.push("protocol");
			if (fail) throw new Error("Protocol save failed");
		},
	};
	await render({ extraSettings });
	await click(editor.reset);
	expect(events).toEqual(["reset"]);
	await click(editor.saveTest);
	expect(requests[0]?.fields).toBeNull();
	expect(events).toEqual(["reset", "connection", "protocol"]);
	expect(document.body.textContent).toContain("Protocol save failed");
	fail = false;
	await click(editor.saveTest);
	expect(events).toEqual(["reset", "connection", "protocol", "protocol", "test:true"]);
});

test("metadata failure prevents testing, preserves edits and skips later settings", async () => {
	spyOn(modelCatalogApi, "setOverride").mockRejectedValueOnce(new Error("Catalog unavailable"));
	await render({
		extraSettings: {
			control: <span>Protocol</span>,
			dirty: true,
			reset: () => {},
			save: async () => {
				events.push("protocol");
			},
		},
	});
	await typeBudget("contextWindow", "64");
	await click(editor.saveTest);
	expect(events).toEqual([]);
	expect(document.body.textContent).toContain("Catalog unavailable");
	expect(input('[data-model-field="contextWindow"] input').value).toBe("64K");
	await click(editor.saveTest);
	expect(events).toEqual(["connection", "protocol", "test:true"]);
});

test("a refresh cannot rebase a stale draft; a conflict reloads without retrying the write", async () => {
	await render();
	await typeBudget("contextWindow", "64");
	info = { ...info, overrideRevision: "new", connectionOverride: { contextWindow: 96_000 } };
	await act(async () => client.refetchQueries({ queryKey: ["model-catalog"] }));
	const put = spyOn(modelCatalogApi, "setOverride").mockRejectedValueOnce(
		new ApiError("Changed", 409),
	);
	await click(catalog.save);
	expect(put).toHaveBeenCalledTimes(1);
	expect(put.mock.calls[0]?.[0]).toMatchObject({
		expectedRevision: "r1",
		fields: { contextWindow: 64_000 },
	});
	expect(document.body.textContent).toContain(settings.modelParameters.changed);
	expect(input('[data-model-field="contextWindow"] input').value).toBe("96K");
	expect(button(catalog.save).disabled).toBe(true);
	expect(events).toEqual([]);
});

test("weak matches are connection-only and non-admins cannot write", async () => {
	info = { ...info, matchedVia: "prefix", modelWideEditable: false };
	client.setQueryData(["auth", "me"], { role: "user" });
	await render();
	await openAdvanced();
	expect(document.body.textContent).toContain(catalog.scope.weakHint);
	expect(document.querySelector('input[value="model"]')).toBeNull();
	expect(input('input[value="high"]').disabled).toBe(true);
	expect(input('[data-model-field="contextWindow"] input').disabled).toBe(true);
	expect(document.body.textContent).not.toContain(editor.reset);
	expect(document.body.textContent).not.toContain(catalog.save);
});
