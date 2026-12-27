import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { MantineProvider, Menu } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18next from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { userPreferencesQueryKey } from "../../../hooks/useUserPreferences";
import { api } from "../../../lib/api";
import { confirmAuthUser, getAuthSnapshot } from "../../../lib/api/client";
import { appearanceStore } from "../../../lib/appearance-preference-store";
import narratorEn from "../../../locales/en/narrator.json";
import narratorZh from "../../../locales/zh-CN/narrator.json";
import { FileLinkMenuItems } from "./FileLinkMenuItems";

const fixtureUser = "file-link-menu-fixture-user";
const fixtureToken = "file-link-menu-fixture-token";
const preferencesKey = () => userPreferencesQueryKey("ui");

let root: Root | undefined;
let client: QueryClient | undefined;
let restoreDom: (() => void) | undefined;
let revealSpy: ReturnType<typeof spyOn<typeof api, "fsReveal">> | undefined;
let notifySpy: ReturnType<typeof spyOn<typeof notifications, "show">> | undefined;

beforeEach(() => {
	const { window } = parseHTML("<!doctype html><html><head></head><body></body></html>");
	const storage = new Map([["narrafork_token", fixtureToken]]);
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
		Event: window.Event,
		getComputedStyle: () => ({ getPropertyValue: () => "" }),
		requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(callback, 0),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	Object.assign(window, {
		location: { hostname: "localhost" },
		matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
	});
	const previous = new Map(
		Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
	);
	Object.assign(globalThis, globals);
	appearanceStore.activate(null, true);
	restoreDom = () => {
		appearanceStore.activate(null, true);
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
});

afterEach(async () => {
	if (root) await act(async () => root?.unmount());
	root = undefined;
	client?.clear();
	client = undefined;
	revealSpy?.mockRestore();
	notifySpy?.mockRestore();
	restoreDom?.();
	restoreDom = undefined;
});

async function mountMenuItems({
	platform,
	lng,
	path,
}: {
	platform: "macos" | "windows" | "linux";
	lng: "en" | "zh-CN";
	path: string;
}) {
	const testClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	testClient.setQueryData(["health"], { platform });
	confirmAuthUser(getAuthSnapshot().generation, fixtureUser);
	testClient.setQueryData(["auth", "me"], { id: fixtureUser });
	testClient.setQueryData(preferencesKey(), { treatAsLocalAccess: true });
	client = testClient;

	const i18n = i18next.createInstance();
	await i18n.init({
		lng,
		resources: { en: { narrator: narratorEn }, "zh-CN": { narrator: narratorZh } },
		initImmediate: false,
	});

	const host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root?.render(
			<QueryClientProvider client={testClient}>
				<I18nextProvider i18n={i18n}>
					<MantineProvider env="test">
						<Menu opened>
							<Menu.Target>
								<button type="button">target</button>
							</Menu.Target>
							<Menu.Dropdown>
								<FileLinkMenuItems target={{ deviceId: "local", path }} onClose={() => {}} />
							</Menu.Dropdown>
						</Menu>
					</MantineProvider>
				</I18nextProvider>
			</QueryClientProvider>,
		);
	});
}

function menuItems(): HTMLElement[] {
	return Array.from(document.querySelectorAll<HTMLElement>("[role=menuitem]"));
}

describe("FileLinkMenuItems platform-specific reveal wording", () => {
	test.each([
		[
			"macos",
			"en",
			"/Users/me/file.ts",
			narratorEn.contextMenu_revealFileInFinder,
			narratorEn.contextMenu_revealFile,
		],
		[
			"macos",
			"zh-CN",
			"/Users/me/file.ts",
			narratorZh.contextMenu_revealFileInFinder,
			narratorZh.contextMenu_revealFile,
		],
		[
			"windows",
			"en",
			"C:\\repo\\file.ts",
			narratorEn.contextMenu_revealFile,
			narratorEn.contextMenu_revealFileInFinder,
		],
		[
			"windows",
			"zh-CN",
			"C:\\repo\\file.ts",
			narratorZh.contextMenu_revealFile,
			narratorZh.contextMenu_revealFileInFinder,
		],
		[
			"linux",
			"en",
			"/home/me/file.ts",
			narratorEn.contextMenu_revealFile,
			narratorEn.contextMenu_revealFileInFinder,
		],
		[
			"linux",
			"zh-CN",
			"/home/me/file.ts",
			narratorZh.contextMenu_revealFile,
			narratorZh.contextMenu_revealFileInFinder,
		],
	] as const)(
		"renders the expected reveal label on %s (%s)",
		async (platform, lng, path, expected, unexpected) => {
			await mountMenuItems({ platform, lng, path });
			const labels = menuItems().map((el) => el.textContent?.trim());
			expect(labels).toContain(expected);
			expect(labels).not.toContain(unexpected);
		},
	);

	test.each([
		[
			"macos",
			"en",
			"/Users/me/file.ts",
			narratorEn.contextMenu_revealFileInFinder,
			narratorEn.contextMenu_revealFileInFinderFailed,
		],
		[
			"macos",
			"zh-CN",
			"/Users/me/file.ts",
			narratorZh.contextMenu_revealFileInFinder,
			narratorZh.contextMenu_revealFileInFinderFailed,
		],
		[
			"linux",
			"en",
			"/home/me/file.ts",
			narratorEn.contextMenu_revealFile,
			narratorEn.contextMenu_revealFileFailed,
		],
	] as const)(
		"uses platform-specific failure title when reveal fails on %s (%s)",
		async (platform, lng, path, label, failedTitle) => {
			revealSpy = spyOn(api, "fsReveal").mockRejectedValue(new Error("boom"));
			notifySpy = spyOn(notifications, "show").mockImplementation(() => "notice");
			await mountMenuItems({ platform, lng, path });
			const item = menuItems().find((el) => el.textContent?.trim() === label);
			expect(item).toBeDefined();
			await act(async () => {
				item?.dispatchEvent(new window.Event("click", { bubbles: true }));
			});
			expect(notifySpy).toHaveBeenCalledWith({
				color: "red",
				title: failedTitle,
				message: "boom",
			});
		},
	);
});
