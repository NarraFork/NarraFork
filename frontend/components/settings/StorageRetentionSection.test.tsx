import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
	api,
	type StorageHistoryJob,
	type StorageHistoryJobs,
	type StorageHistoryPreview,
	type StorageRetentionSettings,
	type StorageRetentionTarget,
} from "@frontend/lib/api";
import { MantineProvider } from "@mantine/core";
import type { DatabaseIntegrityState } from "@shared/database-integrity";
import type { DatabaseLockDiagnostics } from "@shared/database-lock-diagnostics";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance, type i18n as I18nInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import en from "../../locales/en/settings.json";
import zh from "../../locales/zh-CN/settings.json";
import { ConfirmDialogContext, type ConfirmOptions } from "../common/confirm-dialog-context";
import { BlockBackfillCard } from "./BlockBackfillCard";
import { DatabaseIntegrityCard } from "./DatabaseIntegrityCard";
import { DatabaseLockDiagnosticsCard } from "./DatabaseLockDiagnosticsCard";
import {
	STORAGE_HISTORY_QUERY_KEY,
	storageHistoryCutoff,
	StorageRetentionSection,
} from "./StorageRetentionSection";

let root: Root;
let client: QueryClient;
let i18n: I18nInstance;
let server: { storageRetention: StorageRetentionSettings; providerReadiness: [] };
let jobs: StorageHistoryJobs;
const globals = new Map<string, PropertyDescriptor | undefined>();
let setNativeValue: (input: HTMLInputElement, value: string) => void;
let get: ReturnType<typeof spyOn<typeof api, "getStorageHistoryJobs">>;
let preview: ReturnType<typeof spyOn<typeof api, "previewStorageHistory">>;
let start: ReturnType<typeof spyOn<typeof api, "cleanupStorageHistory">>;
let cancel: ReturnType<typeof spyOn<typeof api, "cancelStorageHistory">>;
let settings: ReturnType<typeof spyOn<typeof api, "getSettings">>;
let save: ReturnType<typeof spyOn<typeof api, "updateSettings">>;
let scan: ReturnType<typeof spyOn<typeof api, "startStorageScan">>;
const settled = mock(() => {});
/** The confirmations shown so far, and the answer they get. */
let asked: ConfirmOptions[];
let accept: boolean;

function job(target: StorageRetentionTarget = "toolCallPayloads"): StorageHistoryJob {
	return {
		id: `job-${target}`,
		target,
		cutoffAt: "2026-01-01T00:00:00.000Z",
		source: "manual",
		status: "running",
		processed: 12,
		cleared: 10,
		retained: 2,
		approxBytes: 2048,
		startedAt: "2026-01-02T00:00:00.000Z",
		finishedAt: null,
		error: null,
	};
}
function candidate(
	target: StorageRetentionTarget,
	cutoffAt: string,
	count = 42,
): StorageHistoryPreview {
	return {
		target,
		cutoffAt,
		count,
		approxBytes: 2048,
	};
}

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
		storageRetention: {
			toolCallPayloads: { retentionDays: null, autoCleanup: false },
			messageHistory: { retentionDays: null, autoCleanup: false },
		},
	};
	jobs = { toolCallPayloads: null, messageHistory: null };
	client.setQueryData(["settings"], server);
	settings = spyOn(api, "getSettings").mockImplementation(async () => server);
	save = spyOn(api, "updateSettings").mockImplementation(async (patch) => {
		const changes = patch.storageRetention as Partial<StorageRetentionSettings>;
		for (const target of ["toolCallPayloads", "messageHistory"] as const) {
			if (changes[target])
				server = {
					...server,
					storageRetention: {
						...server.storageRetention,
						[target]: { ...server.storageRetention[target], ...changes[target] },
					},
				};
		}
		return server;
	});
	get = spyOn(api, "getStorageHistoryJobs").mockImplementation(async () => ({ jobs }));
	preview = spyOn(api, "previewStorageHistory").mockImplementation(async (input) => ({
		preview: candidate(input.target, input.cutoffAt),
	}));
	start = spyOn(api, "cleanupStorageHistory").mockImplementation(async (input) => {
		const current = { ...job(input.target), cutoffAt: input.cutoffAt };
		jobs = { ...jobs, [input.target]: current };
		return { job: current };
	});
	cancel = spyOn(api, "cancelStorageHistory").mockImplementation(async (target) => {
		const current = {
			...job(target),
			status: "cancelled" as const,
			finishedAt: "2026-01-02T00:01:00.000Z",
		};
		jobs = { ...jobs, [target]: current };
		return { job: current };
	});
	scan = spyOn(api, "startStorageScan");
	settled.mockClear();
	asked = [];
	accept = true;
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
	for (const spy of [get, preview, start, cancel, settings, save, scan]) spy.mockRestore();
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
async function render(node: ReactNode = <StorageRetentionSection onSettled={settled} />) {
	await act(async () =>
		root.render(
			<I18nextProvider i18n={i18n}>
				<QueryClientProvider client={client}>
					<ConfirmDialogContext
						value={{
							confirm: async (options) => {
								asked.push(options);
								return accept;
							},
						}}
					>
						<MantineProvider env="test">{node}</MantineProvider>
					</ConfirmDialogContext>
				</QueryClientProvider>
			</I18nextProvider>,
		),
	);
	await flush();
}
function row(target: StorageRetentionTarget) {
	const element = document.querySelector(`[data-retention-target="${target}"]`);
	if (!element) throw new Error(`Missing row ${target}`);
	return element;
}
function button(target: StorageRetentionTarget, text: string): HTMLButtonElement {
	const element = [...row(target).querySelectorAll("button")].find(
		(element) => element.textContent === text,
	);
	if (!element) throw new Error(`Missing button ${text}`);
	return element;
}
async function click(element: HTMLElement) {
	await act(async () => element.click());
	await flush();
}
async function choose(target: StorageRetentionTarget, value: string) {
	const input = row(target).querySelector("select");
	if (!input) throw new Error("Missing retention selector");
	await act(async () => {
		Object.defineProperty(input, "value", { configurable: true, value });
		input.dispatchEvent(new window.Event("change", { bubbles: true }));
	});
	await flush();
}
async function toggleAuto(target: StorageRetentionTarget, checked: boolean) {
	const toggle = row(target).querySelector<HTMLInputElement>('input[type="checkbox"]');
	if (!toggle) throw new Error("Missing automatic cleanup switch");
	await act(async () => {
		toggle.checked = checked;
		toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
	});
	await flush();
}
async function type(input: HTMLInputElement, value: string) {
	await act(async () => input.dispatchEvent(new window.Event("focusin", { bubbles: true })));
	await act(async () => {
		setNativeValue(input, value);
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
		input.dispatchEvent(new window.Event("keyup", { bubbles: true }));
	});
	await flush();
}
async function commitDays(input: HTMLInputElement, via: "blur" | "enter" = "blur") {
	await act(async () => {
		const event = new window.Event(via === "blur" ? "focusout" : "keydown", { bubbles: true });
		if (via === "enter") Object.defineProperty(event, "key", { value: "Enter" });
		input.dispatchEvent(event);
	});
	await flush();
}

async function open(target: StorageRetentionTarget = "toolCallPayloads") {
	await click(button(target, en.storageRetentionManual));
}
function dateInput(target: StorageRetentionTarget = "toolCallPayloads") {
	const input = row(target).querySelector<HTMLInputElement>('input[type="date"]');
	if (!input) throw new Error("Missing date input");
	return input;
}
function clearButton(target: StorageRetentionTarget = "toolCallPayloads") {
	const result = row(target).querySelector<HTMLButtonElement>("[data-history-cleanup] button");
	if (!result) throw new Error("Missing cleanup button");
	return result;
}

test.each(["en", "zh-CN"])(
	"renders two equal keep-all areas without requiring a scan in %s",
	async (language) => {
		await i18n.changeLanguage(language);
		await render();
		const labels = language === "en" ? en : zh;
		expect(document.querySelectorAll("[data-retention-target]")).toHaveLength(2);
		for (const target of ["toolCallPayloads", "messageHistory"] as const) {
			expect(row(target).textContent).toContain(labels[`storageRetentionTarget_${target}`]);
			expect(row(target).textContent).toContain(labels.storageRetentionAll);
			expect(row(target).querySelector('input[type="checkbox"]')).toBeNull();
			expect(button(target, labels.storageRetentionManual).disabled).toBe(false);
		}
		expect(save).not.toHaveBeenCalled();
		expect(scan).not.toHaveBeenCalled();
	},
);

test("saves only relevant fields of the changed target; automatic switches remain independent", async () => {
	await render();
	await choose("toolCallPayloads", "90");
	expect(save.mock.calls[0][0]).toEqual({
		storageRetention: { toolCallPayloads: { retentionDays: 90 } },
	});
	await choose("messageHistory", "365");
	await toggleAuto("toolCallPayloads", true);
	expect(save.mock.calls.at(-1)?.[0]).toEqual({
		storageRetention: { toolCallPayloads: { autoCleanup: true } },
	});
	expect(server.storageRetention.messageHistory).toEqual({
		retentionDays: 365,
		autoCleanup: false,
	});
	expect(server.storageRetention.toolCallPayloads).toEqual({
		retentionDays: 90,
		autoCleanup: true,
	});
	await choose("toolCallPayloads", "all");
	expect(save.mock.calls.at(-1)?.[0]).toEqual({
		storageRetention: { toolCallPayloads: { retentionDays: null, autoCleanup: false } },
	});
	expect(row("toolCallPayloads").querySelector('input[type="checkbox"]')).toBeNull();
});

test("custom retention saves valid days on blur and restores a saved custom value", async () => {
	server.storageRetention.messageHistory.retentionDays = 47;
	await render();
	const existing = row("messageHistory").querySelector<HTMLInputElement>(
		'input:not([type="checkbox"])',
	);
	expect(existing?.value).toBe("47");
	await choose("toolCallPayloads", "custom");
	const input = row("toolCallPayloads").querySelector<HTMLInputElement>(
		'input:not([type="checkbox"])',
	);
	if (!input) throw new Error("Missing custom days field");
	expect(input.value).toBe("");
	expect(save).not.toHaveBeenCalled();
	await type(input, "57");
	await flush(270);
	expect(save).not.toHaveBeenCalled();
	await commitDays(input);
	expect(save.mock.calls.at(-1)?.[0]).toEqual({
		storageRetention: { toolCallPayloads: { retentionDays: 57 } },
	});
	expect(server.storageRetention.messageHistory.retentionDays).toBe(47);
});

test("keep-all disables only its own automation and opening custom never saves an implicit 30-day rule", async () => {
	server.storageRetention = {
		toolCallPayloads: { retentionDays: 90, autoCleanup: true },
		messageHistory: { retentionDays: 365, autoCleanup: true },
	};
	await render();
	await choose("toolCallPayloads", "all");
	expect(save.mock.calls[0][0]).toEqual({
		storageRetention: { toolCallPayloads: { retentionDays: null, autoCleanup: false } },
	});
	expect(server.storageRetention.toolCallPayloads).toEqual({
		retentionDays: null,
		autoCleanup: false,
	});
	await choose("toolCallPayloads", "custom");
	const input = row("toolCallPayloads").querySelector<HTMLInputElement>(
		'input:not([type="checkbox"])',
	);
	if (!input) throw new Error("Missing custom days field");
	expect(input.value).toBe("");
	await flush(270);
	expect(save).toHaveBeenCalledTimes(1);
	expect(server.storageRetention.toolCallPayloads).toEqual({
		retentionDays: null,
		autoCleanup: false,
	});
	expect(server.storageRetention.messageHistory).toEqual({ retentionDays: 365, autoCleanup: true });
	await type(input, "365");
	await flush(270);
	expect(save).toHaveBeenCalledTimes(1);
	await commitDays(input);
	expect(save.mock.calls.at(-1)?.[0]).toEqual({
		storageRetention: { toolCallPayloads: { retentionDays: 365 } },
	});
	expect(server.storageRetention.toolCallPayloads).toEqual({
		retentionDays: 365,
		autoCleanup: false,
	});
	expect(server.storageRetention.messageHistory).toEqual({ retentionDays: 365, autoCleanup: true });
});

test.each(["blur", "enter"] as const)(
	"editing an existing custom rule keeps intermediate digits local until %s",
	async (via) => {
		server.storageRetention.toolCallPayloads = { retentionDays: 470, autoCleanup: true };
		server.storageRetention.messageHistory = { retentionDays: 365, autoCleanup: true };
		await render();
		const input = row("toolCallPayloads").querySelector<HTMLInputElement>(
			'input:not([type="checkbox"])',
		);
		if (!input) throw new Error("Missing saved custom days field");
		expect(input.value).toBe("470");
		await type(input, "4");
		await flush(270);
		expect(save).not.toHaveBeenCalled();
		expect(server.storageRetention.toolCallPayloads).toEqual({
			retentionDays: 470,
			autoCleanup: true,
		});
		await type(input, "400");
		await flush(270);
		expect(save).not.toHaveBeenCalled();
		await commitDays(input, via);
		expect(save).toHaveBeenCalledTimes(1);
		expect(save.mock.calls[0][0]).toEqual({
			storageRetention: { toolCallPayloads: { retentionDays: 400 } },
		});
		expect(server.storageRetention.toolCallPayloads).toEqual({
			retentionDays: 400,
			autoCleanup: true,
		});
		expect(server.storageRetention.messageHistory).toEqual({
			retentionDays: 365,
			autoCleanup: true,
		});
		await commitDays(input, via);
		expect(save).toHaveBeenCalledTimes(1);
	},
);

test("choosing days alone deletes nothing, says so, and is not questioned", async () => {
	await render();
	await choose("messageHistory", "30");
	expect(asked).toHaveLength(0);
	expect(row("messageHistory").textContent).toContain(en.storageRetentionAutoOff);
});

test("starting automatic cleanup asks first, and declining saves nothing", async () => {
	server.storageRetention.messageHistory = { retentionDays: 90, autoCleanup: false };
	accept = false;
	await render();
	await toggleAuto("messageHistory", true);
	expect(asked).toHaveLength(1);
	expect(asked[0].title).toBe(
		i18n.t("settings:storageRetentionConfirmEnableTitle", {
			days: 90,
			target: en.storageRetentionTarget_messageHistory,
		}),
	);
	expect(save).not.toHaveBeenCalled();

	await render(asked[0].message);
	expect(document.body.textContent).toContain("About 42 items (2.0 KB)");
	// A whole-day boundary, so repeated confirmations share the server's cached count.
	const today = new Date();
	expect(preview.mock.calls.at(-1)?.[0].cutoffAt).toBe(
		new Date(today.getFullYear(), today.getMonth(), today.getDate() - 90).toISOString(),
	);
	expect(document.body.textContent).toContain(en.storageRetentionDescription_messageHistory);
});

test("shortening an active rule asks first; lengthening it or turning it off does not", async () => {
	server.storageRetention.messageHistory = { retentionDays: 180, autoCleanup: true };
	accept = false;
	await render();
	await choose("messageHistory", "30");
	expect(asked).toHaveLength(1);
	expect(asked[0].confirmLabel).toBe(en.storageRetentionConfirmShorten);
	expect(save).not.toHaveBeenCalled();
	expect(server.storageRetention.messageHistory.retentionDays).toBe(180);

	await choose("messageHistory", "365");
	await toggleAuto("messageHistory", false);
	expect(asked).toHaveLength(1);
	expect(server.storageRetention.messageHistory).toEqual({
		retentionDays: 365,
		autoCleanup: false,
	});
});

test("declining a shorter custom rule restores the saved number", async () => {
	server.storageRetention.toolCallPayloads = { retentionDays: 470, autoCleanup: true };
	accept = false;
	await render();
	const input = row("toolCallPayloads").querySelector<HTMLInputElement>(
		'input:not([type="checkbox"])',
	);
	if (!input) throw new Error("Missing saved custom days field");
	await type(input, "40");
	await commitDays(input);
	expect(asked).toHaveLength(1);
	expect(save).not.toHaveBeenCalled();
	expect(input.value).toBe("470");
});

test("a failed count is stated plainly in the confirmation", async () => {
	server.storageRetention.messageHistory = { retentionDays: 90, autoCleanup: false };
	preview.mockImplementation(async () => {
		throw new Error("Preview unavailable");
	});
	await render();
	await toggleAuto("messageHistory", true);
	expect(save).toHaveBeenCalledTimes(1);
	await render(asked[0].message);
	expect(document.body.textContent).toContain(en.storageRetentionConfirmCountFailed);
});

test("manual cleanup previews the local-day boundary and starts that exact cutoff without saving rules or confirming twice", async () => {
	await render();
	await open();
	expect(preview).not.toHaveBeenCalled();
	await type(dateInput(), "2026-02-15");
	await flush(270);
	const cutoffAt = new Date(2026, 1, 15).toISOString();
	expect(preview.mock.calls.at(-1)?.[0]).toEqual({ target: "toolCallPayloads", cutoffAt });
	expect(row("toolCallPayloads").textContent).toContain("Matching: 42");
	expect(row("toolCallPayloads").textContent).toContain("About 2.0 KB");
	await click(clearButton());
	expect(start).toHaveBeenCalledTimes(1);
	expect(start).toHaveBeenCalledWith({ target: "toolCallPayloads", cutoffAt });
	expect(save).not.toHaveBeenCalled();
	expect(document.querySelector("[data-history-cleanup]")).toBeNull();
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	expect(row("toolCallPayloads").textContent).toContain("Cleaning · 10 cleared");
});

test("aborts an expired preview and ignores a late response even if transport disregards abort", async () => {
	const pending: {
		input: { target: StorageRetentionTarget; cutoffAt: string };
		signal?: AbortSignal;
		resolve: (result: { preview: StorageHistoryPreview }) => void;
	}[] = [];
	preview.mockImplementation(
		(input, signal) => new Promise((resolve) => pending.push({ input, signal, resolve })),
	);
	await render();
	await open();
	await type(dateInput(), "2026-02-01");
	await flush(270);
	expect(pending).toHaveLength(1);
	await type(dateInput(), "2026-03-01");
	expect(pending[0].signal?.aborted).toBe(true);
	expect(clearButton().disabled).toBe(true);
	await flush(270);
	expect(pending).toHaveLength(2);
	await act(async () =>
		pending[1].resolve({ preview: candidate("toolCallPayloads", pending[1].input.cutoffAt, 7) }),
	);
	await flush();
	expect(row("toolCallPayloads").textContent).toContain("Matching: 7");
	await act(async () =>
		pending[0].resolve({ preview: candidate("toolCallPayloads", pending[0].input.cutoffAt, 99) }),
	);
	await flush();
	expect(row("toolCallPayloads").textContent).not.toContain("Matching: 99");
	await click(clearButton());
	expect(start.mock.calls[0][0].cutoffAt).toBe(pending[1].input.cutoffAt);
});

test("leaving only stops observation; reopening discovers progress and cancellation refreshes statistics once", async () => {
	jobs.toolCallPayloads = job();
	await render();
	expect(row("toolCallPayloads").textContent).toContain("Cleaning · 10 cleared");
	await render(null);
	expect(cancel).not.toHaveBeenCalled();
	const previousCalls = get.mock.calls.length;
	jobs.toolCallPayloads = { ...job(), cleared: 25 };
	await render();
	expect(get.mock.calls.length).toBeGreaterThan(previousCalls);
	expect(row("toolCallPayloads").textContent).toContain("Cleaning · 25 cleared");
	const invalidate = spyOn(client, "invalidateQueries");
	await click(button("toolCallPayloads", en.storageRetentionCancel));
	expect(cancel).toHaveBeenCalledWith("toolCallPayloads");
	expect(settled).toHaveBeenCalledTimes(1);
	expect(
		invalidate.mock.calls.some(
			([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(["storage"]),
		),
	).toBe(true);
	expect(row("toolCallPayloads").textContent).toContain("Cancelled · 10 cleared");
	await act(async () => client.setQueryData(STORAGE_HISTORY_QUERY_KEY, { jobs: { ...jobs } }));
	await flush();
	expect(settled).toHaveBeenCalledTimes(1);
	invalidate.mockRestore();
});

test("discovers a cleanup accepted before its start response was lost", async () => {
	await render();
	await open("messageHistory");
	await flush(270);
	start.mockImplementation(async () => {
		jobs.messageHistory = job("messageHistory");
		throw new Error("Response lost");
	});
	await click(clearButton("messageHistory"));
	expect(row("messageHistory").textContent).toContain("Response lost");
	expect(row("messageHistory").textContent).toContain("Cleaning · 10 cleared");
	expect(button("messageHistory", en.storageRetentionManual).disabled).toBe(true);
});

test("serializes independent saves so delayed settings responses cannot overwrite the other row", async () => {
	let resolveFirst: (value: typeof server) => void = () => {};
	save.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				resolveFirst = resolve;
			}),
	);
	await render();
	await choose("toolCallPayloads", "90");
	await choose("messageHistory", "365");
	expect(save).toHaveBeenCalledTimes(1);
	server = {
		...server,
		storageRetention: {
			...server.storageRetention,
			toolCallPayloads: { retentionDays: 90, autoCleanup: false },
		},
	};
	await act(async () => resolveFirst(server));
	await flush();
	expect(save).toHaveBeenCalledTimes(2);
	expect(client.getQueryData(["settings"])).toEqual(server);
	expect(server.storageRetention.toolCallPayloads.retentionDays).toBe(90);
	expect(server.storageRetention.messageHistory.retentionDays).toBe(365);
});

test("a stale settings GET cannot replace a newly saved retention rule", async () => {
	const old = structuredClone(server);
	let resolveGet: (value: typeof server) => void = () => {};
	let signal: AbortSignal | undefined;
	settings.mockImplementation((options) => {
		signal = (options as { signal?: AbortSignal }).signal;
		return new Promise((resolve) => {
			resolveGet = resolve;
		});
	});
	await render();
	await choose("messageHistory", "90");
	expect(signal?.aborted).toBe(true);
	await act(async () => resolveGet(old));
	await flush();
	expect(
		(client.getQueryData(["settings"]) as typeof server).storageRetention.messageHistory
			.retentionDays,
	).toBe(90);
});

test("blocks empty previews and starts no second request while cleanup is being accepted", async () => {
	preview.mockImplementation(async (input) => ({
		preview: candidate(input.target, input.cutoffAt, 0),
	}));
	await render();
	await open();
	await flush(270);
	expect(clearButton().disabled).toBe(true);
	expect(start).not.toHaveBeenCalled();
	await click(button("toolCallPayloads", en.storageRetentionManual));
	preview.mockImplementation(async (input) => ({
		preview: candidate(input.target, input.cutoffAt),
	}));
	await open();
	await flush(270);
	let finish: (value: { job: StorageHistoryJob }) => void = () => {};
	start.mockImplementation(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	const buttonElement = clearButton();
	await act(async () => {
		buttonElement.click();
		buttonElement.click();
	});
	await flush();
	expect(start).toHaveBeenCalledTimes(1);
	jobs.toolCallPayloads = job();
	await act(async () => finish({ job: job() }));
	await flush();
});

test.each(["completed", "failed"] as const)(
	"refreshes statistics after discovering a %s job on reentry",
	async (status) => {
		jobs.messageHistory = {
			...job("messageHistory"),
			status,
			finishedAt: "2026-01-02T00:01:00.000Z",
		};
		await render();
		expect(settled).toHaveBeenCalledTimes(1);
		await act(async () => client.setQueryData(STORAGE_HISTORY_QUERY_KEY, { jobs: { ...jobs } }));
		await flush();
		expect(settled).toHaveBeenCalledTimes(1);
		expect(cancel).not.toHaveBeenCalled();
	},
);

test.each(["en", "zh-CN"])(
	"automatic optimization has only brief progress and disappears when complete in %s",
	async (language) => {
		await i18n.changeLanguage(language);
		const labels = language === "en" ? en : zh;
		const status = {
			available: true,
			convert: null,
			verify: null,
			reindex: null,
			clear: { cursor: 20, complete: false, paused: false, processed: 20, updatedAt: "2026-01-01" },
			restore: null,
			blocked: { clear: null, restore: null },
			rowsOnly: true,
			projectionRunning: true,
			maxRowid: 100,
			diagnostics: 0,
			running: false,
		};
		const backfill = spyOn(api, "getBlockBackfillStatus").mockResolvedValue({ status });
		const projection = spyOn(api, "runBlockProjectionAction");
		try {
			await render(<BlockBackfillCard />);
			expect(document.body.textContent).toContain(labels.storageBlocksOptimizing);
			expect(document.querySelector("[data-storage-blocks] button")).toBeNull();
			await act(async () =>
				client.setQueryData(["storage", "block-backfill"], {
					...status,
					projectionRunning: false,
					clear: { ...status.clear, complete: true },
				}),
			);
			await flush();
			expect(document.querySelector("[data-storage-blocks]")).toBeNull();
			expect(projection).not.toHaveBeenCalled();
		} finally {
			backfill.mockRestore();
			projection.mockRestore();
		}
	},
);

test.each(["en", "zh-CN"])(
	"terminal results briefly account for retained candidates in %s",
	async (language) => {
		await i18n.changeLanguage(language);
		jobs.toolCallPayloads = { ...job(), status: "completed", cleared: 0, retained: 42 };
		await render();
		expect(row("toolCallPayloads").textContent).toContain(
			language === "en" ? "Done · 0 cleared · 42 retained" : "已完成 · 清理 0 项 · 保留 42 项",
		);
		jobs = {
			...jobs,
			toolCallPayloads: { ...jobs.toolCallPayloads, retained: 0 } as StorageHistoryJob,
		};
		await act(async () => client.setQueryData(STORAGE_HISTORY_QUERY_KEY, { jobs }));
		await flush();
		expect(row("toolCallPayloads").textContent).not.toContain(
			language === "en" ? "retained" : "保留 0 项",
		);
	},
);

describe("manual SQLite integrity check", () => {
	let state: DatabaseIntegrityState;
	let status: ReturnType<typeof spyOn<typeof api, "getDatabaseIntegrityStatus">>;
	let run: ReturnType<typeof spyOn<typeof api, "startDatabaseIntegrityCheck">>;
	let stop: ReturnType<typeof spyOn<typeof api, "cancelDatabaseIntegrityCheck">>;

	beforeEach(() => {
		state = {
			status: "idle",
			mode: null,
			id: null,
			startedAt: null,
			finishedAt: null,
			details: null,
			repair: null,
		};
		status = spyOn(api, "getDatabaseIntegrityStatus").mockImplementation(async () => ({ state }));
		run = spyOn(api, "startDatabaseIntegrityCheck").mockImplementation(async (mode) => {
			state = { ...state, status: "running", mode, id: "check-1", startedAt: Date.now() };
			return { state };
		});
		stop = spyOn(api, "cancelDatabaseIntegrityCheck").mockImplementation(async () => {
			state = { ...state, status: "cancelling" };
			return { state };
		});
	});

	afterEach(() => {
		for (const spy of [status, run, stop]) spy.mockRestore();
	});

	function action(label: string) {
		const element = [...document.querySelectorAll("button")].find((e) => e.textContent === label);
		if (!element) throw new Error(`Missing button ${label}`);
		return element;
	}

	function pollingInterval() {
		const query = client.getQueryCache().find({ queryKey: ["storage", "database-integrity"] });
		if (!query) throw new Error("Missing integrity status query");
		const interval = query.observers[0].options.refetchInterval;
		return typeof interval === "function" ? interval(query) : interval;
	}

	test("only starts on click, polls through cancellation and stops on the terminal result", async () => {
		await render(<DatabaseIntegrityCard />);
		expect(document.body.textContent).toContain(en.storageIntegrityDescription);
		expect(status).toHaveBeenCalledTimes(1);
		expect(pollingInterval()).toBe(false);
		const select = document.querySelector("select");
		if (!select) throw new Error("Missing integrity mode");
		await act(async () => {
			Object.defineProperty(select, "value", { configurable: true, value: "full" });
			select.dispatchEvent(new window.Event("change", { bubbles: true }));
		});
		expect(run).not.toHaveBeenCalled();
		await click(action(en.storageIntegrityStart));
		expect(run.mock.calls).toEqual([["full"]]);
		expect(pollingInterval()).toBeGreaterThan(0);
		expect(document.body.textContent).toContain(en.storageIntegrityStatus_running);
		await render(null);
		expect(stop).not.toHaveBeenCalled();
		await render(<DatabaseIntegrityCard />);
		expect(document.body.textContent).toContain(en.storageIntegrityMode_full);
		await click(action(en.storageIntegrityCancel));
		expect(stop.mock.calls).toEqual([["check-1"]]);
		expect(action(en.storageIntegrityCancel).disabled).toBe(true);
		expect(pollingInterval()).toBeGreaterThan(0);
		state = { ...state, status: "cancelled", startedAt: 1_000, finishedAt: 66_000 };
		await act(async () => client.refetchQueries());
		await flush();
		expect(document.body.textContent).toContain(en.storageIntegrityStatus_cancelled);
		expect(document.body.textContent).toContain("1m05s");
		expect(pollingInterval()).toBe(false);
		expect(scan).not.toHaveBeenCalled();
	});

	test("keeps a refused start visible even when no job was created", async () => {
		await render(<DatabaseIntegrityCard />);
		let rejectStart!: (result: { state: DatabaseIntegrityState }) => void;
		run.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					rejectStart = resolve;
				}),
		);
		await click(action(en.storageIntegrityStart));
		await act(async () =>
			rejectStart({ state: { ...state, status: "unavailable", details: "Restart required" } }),
		);
		await flush();
		expect(document.body.textContent).toContain("Restart required");
		expect(pollingInterval()).toBe(false);
	});

	test("recovers from a failed status read and a lost start response without retrying the start", async () => {
		status.mockRejectedValueOnce(new Error("offline"));
		await render(<DatabaseIntegrityCard />);
		expect(document.body.textContent).toContain("offline");
		expect(document.querySelector("select")).toBeNull();
		await click(action(en.storageIntegrityRefresh));
		run.mockImplementationOnce(async () => {
			state = { ...state, status: "running", id: "lost-response", mode: "quick" };
			throw new Error("connection lost");
		});
		await click(action(en.storageIntegrityStart));
		expect(run.mock.calls).toEqual([["quick"]]);
		expect(document.body.textContent).toContain("connection lost");
		expect(document.body.textContent).toContain(en.storageIntegrityStatus_running);
		expect(pollingInterval()).toBeGreaterThan(0);
	});

	test("an unreadable marker asks for verification, not a restore or automatic check", async () => {
		state = { ...state, repair: "verify" };
		await render(<DatabaseIntegrityCard />);
		expect(document.body.textContent).toContain(en.storageIntegrityRepair_verify);
		expect(document.body.textContent).not.toContain(en.storageIntegrityRepair_manual);
		await act(async () => {
			await i18n.changeLanguage("zh-CN");
		});
		expect(document.body.textContent).toContain(zh.storageIntegrityRepair_verify);
		expect(document.body.textContent).not.toContain(zh.storageIntegrityRepair_manual);
		expect(run).not.toHaveBeenCalled();
	});

	test.each(["fts", "database", "manual"] as const)(
		"shows the %s recovery instruction and diagnostics in both languages",
		async (repair) => {
			state = { ...state, status: "corrupt", repair, details: "page 17" };
			await render(<DatabaseIntegrityCard />);
			for (const [language, labels] of [
				["en", en],
				["zh-CN", zh],
			] as const) {
				await act(async () => {
					await i18n.changeLanguage(language);
				});
				expect(document.body.textContent).toContain(labels.storageIntegrityStatus_corrupt);
				expect(document.body.textContent).toContain(labels[`storageIntegrityRepair_${repair}`]);
				expect(document.body.textContent).toContain("page 17");
				expect(document.body.textContent?.includes("NARRAFORK_DB_REPAIR=1")).toBe(
					repair === "database",
				);
			}
			expect(run).not.toHaveBeenCalled();
		},
	);

	test.each(["ok", "unsupported", "unavailable"] as const)(
		"handles %s without launching any jobs",
		async (result) => {
			state = { ...state, status: result };
			await render(<DatabaseIntegrityCard />);
			expect(document.body.textContent).toContain(en[`storageIntegrityStatus_${result}`]);
			expect(document.querySelector("button") === null).toBe(result === "unsupported");
			expect(pollingInterval()).toBe(false);
			expect(run).not.toHaveBeenCalled();
		},
	);
});

test("validates calendar dates and preserves local midnight", () => {
	expect(storageHistoryCutoff("2026-02-30")).toBeNull();
	expect(storageHistoryCutoff("not-a-date")).toBeNull();
	expect(storageHistoryCutoff("2026-02-15")).toBe(new Date(2026, 1, 15).toISOString());
});

describe("database lock diagnostics", () => {
	const diagnostics: DatabaseLockDiagnostics = {
		generatedAt: 2_000,
		appVersion: "0.9.21",
		platform: "linux",
		arch: "x64",
		pid: 10,
		backend: "sqlite",
		busyTimeoutMs: { firstAttempt: 250, retryAttempt: 20 },
		journalMode: "wal",
		walBytes: 4096,
		otherProcesses: null,
		probe: { state: "reported", holder: "outside_this_process" },
		recentGiveUps: [
			{
				at: 1_000,
				operation: "updateMessageUsage",
				attempts: 33,
				elapsedMs: 30_000,
				budgetMs: 30_000,
				code: "SQLITE_BUSY",
				lockHolder: {
					holder: "outside_this_process",
					heldMs: 30_000,
					inProcessWriters: [],
					processes: [{ pid: 77, command: "rsync" }],
				},
			},
		],
		lockErrorsOutsideRetry: [],
	};
	let load: ReturnType<typeof spyOn<typeof api, "getDatabaseLockDiagnostics">>;
	const writeText = mock(async (_text: string) => {});
	let clipboard: PropertyDescriptor | undefined;

	beforeEach(() => {
		load = spyOn(api, "getDatabaseLockDiagnostics").mockImplementation(async () => diagnostics);
		writeText.mockClear();
		clipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
		Object.defineProperty(globalThis.navigator, "clipboard", {
			configurable: true,
			value: { writeText },
		});
	});

	afterEach(() => {
		load.mockRestore();
		if (clipboard) Object.defineProperty(globalThis.navigator, "clipboard", clipboard);
		else Reflect.deleteProperty(globalThis.navigator, "clipboard");
	});

	test("says when the database is not in WAL mode and which programs have it open", async () => {
		load.mockImplementation(async () => ({
			...diagnostics,
			journalMode: "delete",
			otherProcesses: { status: "found", processes: [{ pid: 88, command: "sqlite3" }] },
		}));
		await render(<DatabaseLockDiagnosticsCard />);
		expect(document.body.textContent).toContain("now: delete");
		expect(document.body.textContent).toContain("sqlite3 (pid 88)");
	});

	test("names who held the lock last and copies what the card shows, with no request first", async () => {
		await render(<DatabaseLockDiagnosticsCard />);
		expect(document.body.textContent).toContain(en.storageLockTitle);
		expect(document.body.textContent).toContain("rsync (pid 77)");
		const button = [...document.querySelectorAll("button")].find(
			(e) => e.textContent === en.storageLockCopy,
		);
		if (!button) throw new Error("Missing copy button");
		await click(button);
		await flush();
		// A request before the write would lose the click Safari requires for the clipboard.
		expect(load).toHaveBeenCalledTimes(1);
		expect(JSON.parse(writeText.mock.calls[0]?.[0] ?? "null")).toEqual(diagnostics);
		expect(document.body.textContent).toContain(en.storageLockCopied);
	});

	test("shows errors that nothing retried, newest first, by name or by where they surfaced", async () => {
		const error = { code: "SQLITE_BUSY", maxWaitMs: null };
		load.mockImplementation(async () => ({
			...diagnostics,
			recentGiveUps: [],
			lockErrorsOutsideRetry: [
				{
					...error,
					source: "transaction",
					site: "background-task.create",
					count: 3,
					lastAt: 1_000,
				},
				{ ...error, source: "http", site: "unknown", count: 1, lastAt: 2_000 },
			],
		}));
		await render(<DatabaseLockDiagnosticsCard />);
		expect(document.body.textContent).not.toContain(en.storageLockNoGiveUps);
		const lines = [...document.querySelectorAll("[data-database-lock-unretried] p")].map(
			(line) => line.textContent ?? "",
		);
		expect(lines).toHaveLength(3);
		expect(lines[0]).toStartWith("4 database operations met a held lock");
		expect(lines[1]).toStartWith(`${en.storageLockSource.http}: 1×`);
		expect(lines[2]).toStartWith("background-task.create: 3×");
	});

	test("says so when nothing gave up", async () => {
		load.mockImplementation(async () => ({ ...diagnostics, recentGiveUps: [] }));
		await render(<DatabaseLockDiagnosticsCard />);
		expect(document.body.textContent).toContain(en.storageLockNoGiveUps);
	});
});
