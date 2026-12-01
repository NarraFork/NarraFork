import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import type { AskInPassingSession } from "@shared/ask-in-passing-sessions";
import { createInstance, type i18n as I18nInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import enNarrator from "../../../locales/en/narrator.json";
import {
	AskInPassingSessionRow,
	askInPassingSessionLabel,
	askInPassingStatusColor,
} from "./AskInPassingSessionRow";

class TestResizeObserver {
	observe() {}
	unobserve() {}
	disconnect() {}
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let i18n: I18nInstance | undefined;
const calls: string[] = [];

function installDom() {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	Object.assign(globalThis, {
		window,
		document: window.document,
		navigator: window.navigator,
		Event: window.Event,
		MouseEvent: window.MouseEvent ?? window.Event,
		HTMLElement: window.HTMLElement,
		HTMLButtonElement: window.HTMLButtonElement,
		Element: window.Element,
		Node: window.Node,
		ResizeObserver: TestResizeObserver,
		matchMedia: () => ({
			matches: false,
			media: "",
			addListener() {},
			removeListener() {},
			addEventListener() {},
			removeEventListener() {},
			dispatchEvent: () => false,
		}),
		requestAnimationFrame: (callback: FrameRequestCallback) =>
			Number(setTimeout(() => callback(0), 0)),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		IS_REACT_ACT_ENVIRONMENT: true,
	});
}

const session = (overrides: Partial<AskInPassingSession> = {}): AskInPassingSession => ({
	id: "0123456789abcdef",
	title: "Why does the queue retry?",
	status: "idle",
	substatus: [],
	parentNarratorId: "parent",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-02T00:00:00.000Z",
	traits: ["ask-in-passing"],
	permissionMode: "readOnly",
	canWrite: true,
	...overrides,
});

async function render(
	overrides: Partial<AskInPassingSession> = {},
	{ archived = false, busy = false }: { archived?: boolean; busy?: boolean } = {},
) {
	await act(async () => {
		root?.render(
			<I18nextProvider i18n={i18n as I18nInstance}>
				<MantineProvider>
					<AskInPassingSessionRow
						session={session(overrides)}
						archived={archived}
						busy={busy}
						onOpen={(id) => calls.push(`open:${id}`)}
						onArchive={(id) => calls.push(`archive:${id}`)}
						onUnarchive={(id) => calls.push(`unarchive:${id}`)}
					/>
				</MantineProvider>
			</I18nextProvider>,
		);
	});
}

const row = () => container?.querySelector("[data-ask-in-passing]") as HTMLElement | null;
const button = (selector: string) => container?.querySelector(selector) as HTMLButtonElement | null;

async function click(selector: string) {
	const target = button(selector);
	if (!target) throw new Error(`Missing ${selector}`);
	await act(async () => {
		target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});
}

beforeEach(async () => {
	installDom();
	i18n = createInstance();
	await i18n.init({
		lng: "en",
		fallbackLng: "en",
		resources: { en: { narrator: enNarrator } },
	});
	calls.length = 0;
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	if (root) await act(async () => root?.unmount());
	container?.remove();
	root = undefined;
	container = undefined;
});

describe("AskInPassingSessionRow", () => {
	test("shows the badge, title, status and the unread marker", async () => {
		await render({ status: "working", substatus: ["unread"] });
		expect(row()?.textContent).toContain("In passing");
		expect(row()?.textContent).toContain("Why does the queue retry?");
		expect(row()?.textContent).toContain("Working");
		expect(row()?.textContent).toContain("Done");
		expect(container?.querySelector("[data-ask-in-passing-unread]")).not.toBeNull();
	});

	test("a title-less session shows the id prefix, which is also its search key", async () => {
		await render({ title: null, substatus: [] });
		expect(row()?.textContent).toContain("#01234567");
		expect(container?.querySelector("[data-ask-in-passing-unread]")).toBeNull();
	});

	test("clicking the header opens the session", async () => {
		await render();
		const summary = row()?.querySelector("[data-ask-in-passing-summary]") as HTMLElement;
		await act(async () => {
			summary.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
		expect(calls).toEqual(["open:0123456789abcdef"]);
	});

	test("a live row archives, and archiving does not also open it", async () => {
		await render();
		expect(button("[data-ask-in-passing-unarchive]")).toBeNull();
		await click("[data-ask-in-passing-archive]");
		expect(calls).toEqual(["archive:0123456789abcdef"]);
	});

	test("an archived row restores instead of archiving", async () => {
		await render({ status: "archived" }, { archived: true });
		expect(button("[data-ask-in-passing-archive]")).toBeNull();
		await click("[data-ask-in-passing-unarchive]");
		expect(calls).toEqual(["unarchive:0123456789abcdef"]);
		expect(row()?.textContent).toContain("Archived");
		expect(row()?.hasAttribute("data-ask-in-passing-archived")).toBe(true);
	});

	test("a read-only viewer gets no archive or restore action", async () => {
		// Read access is not write access: a shared question can be listed and opened
		// while its archive endpoint would refuse.
		await render({ canWrite: false });
		expect(button("[data-ask-in-passing-archive]")).toBeNull();
		expect(button("[data-ask-in-passing-unarchive]")).toBeNull();
		expect(button("[data-ask-in-passing-open]")).not.toBeNull();
		await click("[data-ask-in-passing-open]");
		expect(calls).toEqual(["open:0123456789abcdef"]);
	});

	test("the open action is separate from the header click", async () => {
		await render();
		await click("[data-ask-in-passing-open]");
		expect(calls).toEqual(["open:0123456789abcdef"]);
	});
});

describe("row presentation helpers", () => {
	test("status colours follow the session list's semantics", () => {
		expect(askInPassingStatusColor("working")).toBe("blue");
		expect(askInPassingStatusColor("error")).toBe("red");
		expect(askInPassingStatusColor("suspended")).toBe("yellow");
		expect(askInPassingStatusColor("archived")).toBe("gray");
		expect(askInPassingStatusColor("idle")).toBe("indigo");
		expect(askInPassingStatusColor("something-new")).toBe("indigo");
	});

	test("a blank title falls back to the id prefix, never an empty row", () => {
		expect(askInPassingSessionLabel(session({ title: "   " }))).toBe("#01234567");
		expect(askInPassingSessionLabel(session({ title: "Kept" }))).toBe("Kept");
	});
});
