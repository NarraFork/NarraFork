import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import i18next from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { clearToken, confirmAuthUser, setToken } from "../../../lib/api/client";
import commonEn from "../../../locales/en/common.json";
import narratorEn from "../../../locales/en/narrator.json";
import settingsEn from "../../../locales/en/settings.json";
import {
	NarratorInteractionStatusBar,
	type NarratorInteractionStatusBarProps,
} from "./NarratorInteractionStatusBar";

const i18n = i18next.createInstance();
await i18n.init({
	lng: "en",
	resources: { en: { common: commonEn, narrator: narratorEn, settings: settingsEn } },
	react: { useSuspense: false },
});

const reflection = {
	supported: false,
	override: "inherit",
	effective: false,
	global: false,
	onChange() {},
	onFollowDefault() {},
	onSetAsDefault() {},
};

let root: Root;
let host: HTMLElement;
let client: QueryClient;
let restoreDom: () => void;

beforeEach(() => {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	if (typeof window.matchMedia !== "function") {
		Object.defineProperty(window, "matchMedia", {
			writable: true,
			value: (query: string) => ({
				matches: false,
				media: query,
				onchange: null,
				addListener() {},
				removeListener() {},
				addEventListener() {},
				removeEventListener() {},
				dispatchEvent: () => false,
			}),
		});
	}
	const storage = new Map<string, string>();
	const globals = {
		localStorage: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
		},
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		KeyboardEvent: window.KeyboardEvent,
		MouseEvent: window.MouseEvent,
		Event: window.Event,
		getComputedStyle: () => ({ getPropertyValue: () => "" }),
		requestAnimationFrame: (cb: FrameRequestCallback) =>
			setTimeout(() => cb(Date.now()), 0) as unknown as number,
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const originals = Object.keys(globals).map(
		(key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
	);
	for (const [key, value] of Object.entries(globals)) {
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	restoreDom = () => {
		for (const [key, descriptor] of originals) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	confirmAuthUser(setToken("status-bar-kb-token"), "status-bar-kb-user");
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	host = window.document.createElement("div");
	window.document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	mock.restore();
	clearToken();
	restoreDom();
});

function buildProps(
	overrides: Partial<NarratorInteractionStatusBarProps> = {},
): NarratorInteractionStatusBarProps {
	return {
		narratorId: "n-kb-1",
		narrator: { model: "__default__", permissionMode: "default" },
		currentUser: { role: "admin" },
		compact: false,
		isWorkspacePreview: false,
		isMobileViewport: false,
		t: i18n.getFixedT("en", "narrator"),
		tt: (key: string) => key,
		workIndicator: {
			show: false,
			color: "blue",
			plan: { primary: "thinking" },
			statusBarDisplay: { color: "blue", labelKey: "status_idle" },
			isRetrying: false,
			isCompacting: false,
			currentSpecTask: null,
			retryInfo: null,
			compactingMarkerMessageId: null,
			compactFailure: null,
			compactProgressFragment: "",
			quotaWaitText: "",
			turnElapsedText: null,
			turnStartedAtLabel: null,
			onOpenSpecTool() {},
			onScrollToMessageTarget() {},
		},
		queue: { positionValue: null, depthValue: null, messageValue: null },
		tasks: { supported: false, buttonEnabled: false, runningCount: 0, onOpenPanel() {} },
		viewers: [],
		quota: {
			entries: [],
			waitingForQuota: false,
			waitingText: null,
			shouldShowNugRechargeButton: false,
			shouldShowNugRechargeInQuotaDetails: false,
			onOpenNugRecharge() {},
		},
		codexControls: {
			supportsCodexControls: false,
			isBuiltInCodexModel: false,
			renderFastModeControl: () => null,
		},
		reasoning: {
			supported: true,
			displayed: "high",
			options: ["low", "medium", "high"],
			followsDefault: true,
			mutation: { mutate() {}, isPending: false },
			onFollowDefault() {},
		},
		relaxedPlan: {
			enabled: false,
			forced: false,
			mutation: { mutate() {}, isPending: false },
		},
		terminal: {
			toolAvailable: false,
			toolOpened: false,
			activeCount: 0,
			onToggle() {},
		},
		promote: { show: false, pending: false, onPromote() {} },
		permission: {
			availableModes: ["default", "acceptEdits", "bypassPermissions"],
			mutation: { mutate() {} },
			hasPlanTrait: false,
			togglePlanMode() {},
			planModePending: false,
			planModeSupported: true,
			planReflection: reflection,
			questionReflection: reflection,
			dangerReflection: {
				...reflection,
				effectiveLevel: "off",
				globalLevel: "off",
			},
			reflectionSettingsDisabled: false,
		},
		mobile: { actions: [], measurementKey: "kb-test" },
		contextIndicator: null,
		model: {
			allModels: [],
			providerLabels: {},
			refreshProps: {},
			defaultModelValue: "openai:gpt-5",
			mutation: { mutate() {} },
			onEditDefaultModel() {},
			onEditSummaryModel() {},
		},
		...overrides,
	} as unknown as NarratorInteractionStatusBarProps;
}

async function renderStatusBar(overrides: Partial<NarratorInteractionStatusBarProps> = {}) {
	const router = createRouter({
		history: createMemoryHistory({ initialEntries: ["/"] }),
		routeTree: createRootRoute(),
	});
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<I18nextProvider i18n={i18n}>
					<RouterContextProvider router={router}>
						<MantineProvider>
							<NarratorInteractionStatusBar {...buildProps(overrides)} />
						</MantineProvider>
					</RouterContextProvider>
				</I18nextProvider>
			</QueryClientProvider>,
		);
	});
}

function keyDownEvent(key: string, init: { shiftKey?: boolean } = {}) {
	return Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), {
		key,
		shiftKey: init.shiftKey ?? false,
	});
}

describe("NarratorInteractionStatusBar keyboard triggers", () => {
	test("desktop permission mode trigger is a button that opens the menu on ArrowDown", async () => {
		await renderStatusBar();
		const trigger = host.querySelector<HTMLButtonElement>('[data-permission-trigger="desktop"]');
		expect(trigger).not.toBeNull();
		expect(trigger?.tagName).toBe("BUTTON");
		expect(trigger?.getAttribute("aria-haspopup")).toBe("menu");
		expect(trigger?.getAttribute("aria-expanded")).toBe("false");
		expect(host.querySelector("select")).toBeNull();

		await act(async () => {
			trigger?.dispatchEvent(keyDownEvent("ArrowDown"));
		});

		expect(trigger?.getAttribute("aria-expanded")).toBe("true");
		const dropdown = document.body.querySelector("[data-menu-dropdown]");
		expect(dropdown).not.toBeNull();
	});

	test("desktop reasoning effort trigger is a button that opens the menu on ArrowDown", async () => {
		await renderStatusBar();
		const trigger = host.querySelector<HTMLButtonElement>('[data-reasoning-trigger="desktop"]');
		expect(trigger).not.toBeNull();
		expect(trigger?.tagName).toBe("BUTTON");
		expect(trigger?.getAttribute("aria-haspopup")).toBe("menu");
		expect(trigger?.getAttribute("aria-expanded")).toBe("false");

		await act(async () => {
			trigger?.dispatchEvent(keyDownEvent("ArrowDown"));
		});

		expect(trigger?.getAttribute("aria-expanded")).toBe("true");
	});
});
