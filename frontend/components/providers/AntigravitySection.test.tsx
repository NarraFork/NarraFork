import { expect, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18next from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import settingsLocale from "../../locales/en/settings.json";
import { ConfirmDialogProvider } from "../common/ConfirmDialogProvider";
import { AntigravitySection } from "./AntigravitySection";

const text = settingsLocale.antigravity;

function installDom() {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	const matchMedia = (query: string) => ({
		matches: false,
		media: query,
		onchange: null,
		addListener() {},
		removeListener() {},
		addEventListener() {},
		removeEventListener() {},
		dispatchEvent: () => false,
	});
	Object.assign(globalThis, {
		window,
		document: window.document,
		navigator: window.navigator,
		Event: window.Event,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		Text: window.Text,
		matchMedia,
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		getComputedStyle: () => ({ getPropertyValue: () => "" }),
		// Mantine Tooltip transitions drive animation frames; the fake DOM has none.
		requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		IS_REACT_ACT_ENVIRONMENT: true,
	});
}

async function renderSection(savedEnabled: boolean, status: Record<string, unknown> = {}) {
	installDom();
	const requests: string[] = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = input instanceof Request ? input.url : String(input);
		requests.push(url);
		return Response.json(
			url.includes("quota-snapshots")
				? { snapshots: [] }
				: { installed: true, keyringSupported: false, config: {}, accounts: [], ...status },
		);
	}) as typeof fetch;
	const i18n = i18next.createInstance();
	await i18n.use(initReactI18next).init({
		lng: "en",
		resources: { en: { settings: settingsLocale } },
	});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={new QueryClient()}>
					<I18nextProvider i18n={i18n}>
						<MantineProvider>
							<ConfirmDialogProvider>
								<AntigravitySection
									enabled={savedEnabled}
									savedEnabled={savedEnabled}
									onToggleEnabled={() => {}}
									hiddenModels={new Set()}
									onToggleHidden={() => {}}
								/>
							</ConfirmDialogProvider>
						</MantineProvider>
					</I18nextProvider>
				</QueryClientProvider>,
			);
			await Bun.sleep(20);
		});
		await act(async () => void (await Bun.sleep(20)));
		return { content: container.textContent ?? "", requests };
	} finally {
		await act(async () => root.unmount());
		globalThis.fetch = realFetch;
	}
}

test("while off, only the switch shows and nothing is requested", async () => {
	const { content, requests } = await renderSection(false);
	expect(content).toContain(text.enabledHint);
	expect(content).not.toContain(text.executable);
	expect(requests).toEqual([]);
});

test("a failed check shows its reason", async () => {
	const { content } = await renderSection(true, {
		probe: { state: "login_required", error: "agy exited (code 1)" },
	});
	expect(content).toContain(text.login_required);
	expect(content).toContain("agy exited (code 1)");
});

test("the missing-executable hint follows whether a path was configured", async () => {
	const missing = { installed: false, probe: { state: "not_checked" } };
	const detected = await renderSection(true, missing);
	expect(detected.content).toContain(text.installHint);
	const configured = await renderSection(true, {
		...missing,
		config: { executablePath: "/nope/agy" },
	});
	expect(configured.content).toContain(text.configuredPathHint);
	expect(configured.content).not.toContain(text.installHint);
});
