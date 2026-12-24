import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";

beforeAll(() => {
	(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

import { MantineProvider } from "@mantine/core";
import i18next from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { api } from "../../lib/api";
import { HistoryRecoveryPanel, HistorySyncNotice } from "./HistoryRecoveryPanel";

const i18n = i18next.createInstance();
await i18n.init({
	lng: "en",
	resources: {
		en: {
			narrator: {
				"historyRecovery.title": "History unavailable",
				"historyRecovery.description": "Reload to read the current history.",
				"historyRecovery.retryLoad": "Retry loading history",
				historyRecoveryRetrying: "Syncing messages…",
			},
			common: { retry: "Retry" },
		},
	},
	react: { useSuspense: false },
});

let root: Root;
let container: HTMLElement;
let getHistoryRecovery: ReturnType<typeof spyOn<typeof api, "getHistoryRecovery">>;
let deleteMessage: ReturnType<typeof spyOn<typeof api, "deleteMessage">>;

beforeEach(() => {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	const doc = window.document;
	const globals = globalThis as unknown as Record<string, unknown>;
	globals.window = window;
	globals.document = doc;
	globals.HTMLElement = window.HTMLElement;
	globals.Element = window.Element;
	globals.Node = window.Node;
	globals.requestAnimationFrame = (cb: FrameRequestCallback) =>
		setTimeout(() => cb(0), 0) as unknown as number;
	globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
	container = doc.createElement("div");
	doc.body.appendChild(container);
	root = createRoot(container);
	getHistoryRecovery = spyOn(api, "getHistoryRecovery");
	deleteMessage = spyOn(api, "deleteMessage");
});

afterEach(async () => {
	try {
		await act(async () => root.unmount());
	} catch {
		// Mantine transition cleanup can race linkedom teardown; the assertions already ran.
	}
	container.remove();
});

function renderPanel(loadError: unknown, onRecovered: () => void = () => {}) {
	return act(async () => {
		root.render(
			<I18nextProvider i18n={i18n}>
				<MantineProvider>
					<HistoryRecoveryPanel loadError={loadError} onRecovered={onRecovered} />
				</MantineProvider>
			</I18nextProvider>,
		);
	});
}

describe("HistoryRecoveryPanel", () => {
	test("stays hidden for unrelated errors", async () => {
		await renderPanel(new Error("boom"));
		expect(container.textContent).not.toContain("History unavailable");
		expect(getHistoryRecovery).not.toHaveBeenCalled();
	});

	test("offers only retry, never scans or deletes history on an aggregate failure", async () => {
		let retries = 0;
		await renderPanel({ data: { code: "HISTORY_AGGREGATE_UNAVAILABLE" } }, () => retries++);
		expect(container.textContent).toContain("History unavailable");
		const buttons = container.querySelectorAll("button");
		expect(buttons).toHaveLength(1);
		expect(buttons[0]?.textContent).toContain("Retry loading history");
		await act(async () => buttons[0]?.click());
		expect(retries).toBe(1);
		expect(getHistoryRecovery).not.toHaveBeenCalled();
		expect(deleteMessage).not.toHaveBeenCalled();
	});
});

test("quick retries stay silent; a sustained retry shows one floating action until recovery", async () => {
	let retries = 0;
	const render = (retrying: boolean) =>
		act(async () => {
			root.render(
				<I18nextProvider i18n={i18n}>
					<MantineProvider>
						{retrying && <HistorySyncNotice onRetry={() => retries++} />}
					</MantineProvider>
				</I18nextProvider>,
			);
		});
	const status = () => container.querySelector<HTMLElement>('[role="status"]');
	const timers = new Map<number, () => void>();
	const schedule = globalThis.setTimeout;
	const clear = globalThis.clearTimeout;
	let next = -1;
	const setSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
		callback: () => void,
		delay: number,
		...args: unknown[]
	) => {
		if (delay !== 1_500) return schedule(callback, delay, ...args);
		timers.set(--next, callback);
		return next;
	}) as typeof setTimeout);
	const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((id: number) => {
		if (!timers.delete(id)) clear(id);
	}) as typeof clearTimeout);
	try {
		await render(true);
		expect(status()).toBeNull();
		await render(false);
		expect(timers.size).toBe(0);
		await render(true);
		const [show] = timers.values();
		await render(true);
		expect([...timers.values()]).toEqual([show]);
		await act(async () => show());
		const notice = status();
		expect(notice?.style.position).toBe("absolute");
		expect(notice?.textContent).toContain("Syncing messages…");
		const button = notice?.querySelector("button");
		expect(button?.textContent).toBe("Retry");
		await act(async () => button?.click());
		expect(retries).toBe(1);
		await render(true);
		expect(status()).toBe(notice);
		await render(false);
		expect(status()).toBeNull();
	} finally {
		setSpy.mockRestore();
		clearSpy.mockRestore();
	}
});
