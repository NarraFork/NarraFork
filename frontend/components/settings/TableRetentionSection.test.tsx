import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { api } from "@frontend/lib/api";
import { MantineProvider } from "@mantine/core";
import type { TableRetentionSettingField, TableRetentionSettings } from "@shared/table-retention";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance, type i18n as I18nInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import en from "../../locales/en/settings.json";
import zh from "../../locales/zh-CN/settings.json";
import { TableRetentionSection } from "./TableRetentionSection";

const DEFAULTS: TableRetentionSettings = {
	aclEventsDays: 365,
	integrationAuditDays: 180,
	oauthSecurityEventsDays: 90,
	oauthTokenGraceDays: 7,
	oauthCodeGraceDays: 1,
	scheduledTaskRunsMinDays: 30,
	scheduledTaskRunsKeepLatest: 1000,
};

let root: Root;
let client: QueryClient;
let i18n: I18nInstance;
let server: {
	tableRetention: TableRetentionSettings;
	tableRetentionDefaults: TableRetentionSettings;
	tableRetentionActive?: boolean;
	providerReadiness: [];
};
const globals = new Map<string, PropertyDescriptor | undefined>();
let setNativeValue: (input: HTMLInputElement, value: string) => void;
let settings: ReturnType<typeof spyOn<typeof api, "getSettings">>;
let save: ReturnType<typeof spyOn<typeof api, "updateSettings">>;

beforeEach(async () => {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	setNativeValue = (input, value) => {
		const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
		if (!setter) throw new Error("Missing input value setter");
		setter.call(input, value);
	};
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
		providerReadiness: [],
		tableRetention: { ...DEFAULTS },
		tableRetentionDefaults: { ...DEFAULTS },
	};
	client.setQueryData(["settings"], server);
	settings = spyOn(api, "getSettings").mockImplementation(async () => server);
	save = spyOn(api, "updateSettings").mockImplementation(async (patch) => {
		server = {
			...server,
			tableRetention: {
				...server.tableRetention,
				...(patch.tableRetention as Partial<TableRetentionSettings>),
			},
		};
		return server;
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
	for (const spy of [settings, save]) spy.mockRestore();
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
						<TableRetentionSection />
					</MantineProvider>
				</QueryClientProvider>
			</I18nextProvider>,
		),
	);
	await flush();
}
function row(field: TableRetentionSettingField) {
	const element = document.querySelector(`[data-table-retention-field="${field}"]`);
	if (!element) throw new Error(`Missing row ${field}`);
	return element;
}
function input(field: TableRetentionSettingField) {
	const element = row(field).querySelector<HTMLInputElement>("input");
	if (!element) throw new Error(`Missing input ${field}`);
	return element;
}
function button(text: string): HTMLButtonElement {
	const element = [
		...document.querySelectorAll<HTMLButtonElement>("[data-table-retention] button"),
	].find((candidate) => candidate.textContent === text);
	if (!element) throw new Error(`Missing button ${text}`);
	return element;
}
async function type(field: TableRetentionSettingField, value: string) {
	const element = input(field);
	await act(async () => element.dispatchEvent(new window.Event("focusin", { bubbles: true })));
	await act(async () => {
		setNativeValue(element, value);
		element.dispatchEvent(new window.Event("input", { bubbles: true }));
		element.dispatchEvent(new window.Event("keyup", { bubbles: true }));
	});
	await flush();
}
async function click(element: HTMLElement) {
	await act(async () => element.click());
	await flush();
}

test.each(["en", "zh-CN"])(
	"lists every table with its value and default in %s",
	async (language) => {
		await i18n.changeLanguage(language);
		server.tableRetention = { ...DEFAULTS, aclEventsDays: 400 };
		await render();
		const labels = language === "en" ? en : zh;
		expect(document.querySelectorAll("[data-table-retention-field]")).toHaveLength(7);
		expect(row("aclEventsDays").textContent).toContain(labels.tableRetentionField_aclEventsDays);
		expect(input("aclEventsDays").value).toBe("400");
		expect(row("aclEventsDays").querySelector("[data-table-retention-default]")?.textContent).toBe(
			labels.tableRetentionDefaultDays.replace("{{value}}", "365"),
		);
		expect(
			row("scheduledTaskRunsKeepLatest").querySelector("[data-table-retention-default]")
				?.textContent,
		).toBe(labels.tableRetentionDefaultRuns.replace("{{value}}", "1000"));
		expect(button(labels.tableRetentionSave).disabled).toBe(true);
		expect(button(labels.tableRetentionReset).disabled).toBe(false);
		expect(save).not.toHaveBeenCalled();
	},
);

test("saves only the changed fields, and only on Save", async () => {
	await render();
	expect(button(en.tableRetentionReset).disabled).toBe(true);
	await type("aclEventsDays", "120");
	await type("scheduledTaskRunsKeepLatest", "50");
	await type("oauthCodeGraceDays", "1");
	await flush(50);
	expect(save).not.toHaveBeenCalled();
	await click(button(en.tableRetentionSave));
	expect(save).toHaveBeenCalledTimes(1);
	expect(save.mock.calls[0][0]).toEqual({
		tableRetention: { aclEventsDays: 120, scheduledTaskRunsKeepLatest: 50 },
	});
	expect(input("aclEventsDays").value).toBe("120");
	expect(button(en.tableRetentionSave).disabled).toBe(true);
});

test("an out-of-range value shows the allowed range and blocks Save", async () => {
	await render();
	await type("oauthTokenGraceDays", "0");
	expect(row("oauthTokenGraceDays").textContent).toContain(
		en.tableRetentionRange.replace("{{min}}", "1").replace("{{max}}", "365"),
	);
	expect(button(en.tableRetentionSave).disabled).toBe(true);
	await type("oauthTokenGraceDays", "3");
	expect(button(en.tableRetentionSave).disabled).toBe(false);
});

test("reset fills the defaults and saves only what differs from the stored values", async () => {
	server.tableRetention = { ...DEFAULTS, aclEventsDays: 400, oauthTokenGraceDays: 2 };
	await render();
	await click(button(en.tableRetentionReset));
	expect(save).not.toHaveBeenCalled();
	expect(input("aclEventsDays").value).toBe("365");
	expect(input("oauthTokenGraceDays").value).toBe("7");
	await click(button(en.tableRetentionSave));
	expect(save.mock.calls[0][0]).toEqual({
		tableRetention: { aclEventsDays: 365, oauthTokenGraceDays: 7 },
	});
	expect(server.tableRetention).toEqual(DEFAULTS);
	expect(button(en.tableRetentionReset).disabled).toBe(true);
});

test("on PostgreSQL the windows are shown read-only with a note", async () => {
	server.tableRetentionActive = false;
	await render();
	expect(document.querySelector("[data-table-retention-inactive]")?.textContent).toBe(
		en.tableRetentionInactive,
	);
	for (const field of ["aclEventsDays", "scheduledTaskRunsKeepLatest"] as const) {
		expect(input(field).disabled).toBe(true);
	}
	expect(button(en.tableRetentionSave).disabled).toBe(true);
	expect(button(en.tableRetentionReset).disabled).toBe(true);
	expect(save).not.toHaveBeenCalled();
});
