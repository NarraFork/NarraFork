import { afterEach, expect, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import type { AgentCapabilityView } from "@shared/agent-capabilities";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import common from "../../../locales/en/common.json";
import narrator from "../../../locales/en/narrator.json";
import zhCommon from "../../../locales/zh-CN/common.json";
import zhNarrator from "../../../locales/zh-CN/narrator.json";
import AgentCapabilitiesModal from "./AgentCapabilitiesModal";

const initial: AgentCapabilityView = {
	readOnly: false,
	capabilities: { write: "inherit", terminal: "inherit", browser: "allow", delegate: "deny" },
	locked: ["delegate"],
	effective: { write: true, terminal: true, browser: true, delegate: false },
};
const originals = new Map<string, PropertyDescriptor | undefined>();
let root: Root;

async function mount(canWrite: boolean, responses: Response[], client = new QueryClient()) {
	const calls: { url: string; method: string; body?: unknown }[] = [];
	const { window } = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
	const globals = {
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		MutationObserver: window.MutationObserver,
		matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
		getComputedStyle: () => ({ getPropertyValue: () => "" }),
		requestAnimationFrame: () => 0,
		cancelAnimationFrame() {},
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		IS_REACT_ACT_ENVIRONMENT: true,
		localStorage: { getItem: () => null },
		fetch: async (url: string, init: RequestInit) => {
			calls.push({
				url,
				method: init.method ?? "GET",
				body: init.body ? JSON.parse(String(init.body)) : undefined,
			});
			return responses.shift();
		},
	};
	for (const [key, value] of Object.entries(globals)) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
	}
	const i18n = createInstance();
	await i18n.init({
		lng: canWrite ? "en" : "zh-CN",
		resources: { en: { narrator, common }, "zh-CN": { narrator: zhNarrator, common: zhCommon } },
	});
	root = createRoot(document.getElementById("root") as HTMLElement);
	await act(async () => {
		root.render(
			<I18nextProvider i18n={i18n}>
				<MantineProvider env="test">
					<QueryClientProvider client={client}>
						<AgentCapabilitiesModal narratorId="agent/1" canWrite={canWrite} onClose={() => {}} />
					</QueryClientProvider>
				</MantineProvider>
			</I18nextProvider>,
		);
	});
	await flush();
	return calls;
}

afterEach(async () => {
	await act(async () => root?.unmount());
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	originals.clear();
});

// React Query batches the notification until the next timer turn.
async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

function button(label: string) {
	return [...document.querySelectorAll("button")].find((node) => node.textContent === label);
}

async function click(label: string) {
	const target = button(label);
	if (!target) throw new Error(`Missing action: ${label}`);
	await act(async () => target.click());
	await flush();
}

async function check(selector: string, checked = true) {
	const input = document.querySelector<HTMLInputElement>(selector);
	if (!input) throw new Error(`Missing input: ${selector}`);
	await act(async () => {
		input.checked = checked;
		input.dispatchEvent(new window.Event("click", { bubbles: true }));
	});
}

test("save only edited fields, retain them on error, and show the server's effective result", async () => {
	const saved: AgentCapabilityView = {
		readOnly: true,
		capabilities: { ...initial.capabilities, write: "deny", delegate: "allow" },
		locked: ["write"],
		effective: { write: false, terminal: false, browser: true, delegate: false },
	};
	const calls = await mount(true, [
		Response.json(initial),
		Response.json({ error: "Busy" }, { status: 409 }),
		Response.json(saved),
	]);
	const url = "/api/narrators/agent%2F1/agent-capabilities";
	expect(calls).toEqual([{ url, method: "GET" }]);
	expect(document.querySelectorAll('input[type="radio"]')).toHaveLength(12);
	await check('[aria-label="Terminal"] input[value="deny"]');
	await check('[aria-label="Terminal"] input[value="inherit"]');
	expect(button("Save")?.disabled).toBe(true);
	await check('[aria-label="Write access"] input[value="deny"]');
	await check('input[aria-label="Lock setting: Write access"]');
	await check('input[aria-label="Lock setting: Create subagents"]', false);
	await check('[aria-label="Create subagents"] input[value="allow"]');
	await click("Save");
	expect(calls[1]).toEqual({
		url,
		method: "PATCH",
		body: {
			capabilities: { write: "deny", delegate: "allow" },
			locks: { write: true, delegate: false },
		},
	});
	expect(document.body.textContent).toContain("Busy");
	await click("Save");
	expect(calls[2]).toEqual(calls[1]);
	expect(button("Save")?.disabled).toBe(true);
	expect(document.body.textContent).toContain(narrator.agentCapabilities.viewOnly);
	expect(document.body.textContent?.split(narrator.agentCapabilities.disabled)).toHaveLength(4);
});

test("refresh merges server changes without turning a lock-only edit into a mode change", async () => {
	const refreshed: AgentCapabilityView = {
		...initial,
		capabilities: { ...initial.capabilities, browser: "deny" },
		effective: { ...initial.effective, browser: false },
	};
	const client = new QueryClient();
	const calls = await mount(
		true,
		[
			Response.json({ ...initial, effective: { ...initial.effective, write: false } }),
			Response.json(refreshed),
			Response.json({ ...refreshed, locked: [] }),
		],
		client,
	);
	// Disabling Write/Edit tools alone does not make Browser view-only.
	expect(document.body.textContent).not.toContain(narrator.agentCapabilities.viewOnly);
	await check('input[aria-label="Lock setting: Create subagents"]', false);
	await act(async () => {
		// Same prefix invalidated by useNarratorPanelWS on custom_traits_changed.
		await client.invalidateQueries({ queryKey: ["narrators", "agent/1", "custom-traits"] });
	});
	await flush();
	expect(
		document.querySelector<HTMLInputElement>('[aria-label="Browser"] input[value="deny"]')?.checked,
	).toBe(true);
	await click("Save");
	expect(calls[2]?.body).toEqual({ locks: { delegate: false } });
});

test("a read-only viewer can refresh a failed load, but cannot change modes or locks", async () => {
	const calls = await mount(false, [
		Response.json({ error: "Busy" }, { status: 503 }),
		Response.json(initial),
	]);
	expect(document.body.textContent).toContain(zhNarrator.agentCapabilities.loadError);
	await click(zhCommon.refresh);
	expect(calls.map((call) => call.method)).toEqual(["GET", "GET"]);
	expect(document.body.textContent).toContain(zhNarrator.agentCapabilities.viewerHint);
	expect(document.querySelectorAll('input[type="checkbox"][disabled]')).toHaveLength(4);
	expect(document.querySelectorAll('input[type="radio"][disabled]')).toHaveLength(12);
	expect(button(zhCommon.save)).toBeUndefined();
});
