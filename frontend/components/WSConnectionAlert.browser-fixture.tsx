/**
 * Browser fixture of the connection-lost banner (`WSConnectionAlert.browser.test.ts`): the
 * real banner and the real `ws-status` store, inside the phone drawer's context as the app
 * shell provides it. `?lang=en|zh-CN` picks the language.
 */
import "@mantine/core/styles.css";
import { MantineProvider } from "@mantine/core";
import i18next from "i18next";
import { useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { removeWSStatus, setWSStatus } from "../lib/ws-status";
import commonEn from "../locales/en/common.json";
import commonZh from "../locales/zh-CN/common.json";
import { MobileNavContext } from "./nav/nav-render-context";
import { WSConnectionAlert } from "./WSConnectionAlert";

const lng = new URLSearchParams(location.search).get("lang") ?? "zh-CN";
const instance = i18next.createInstance();
await instance.use(initReactI18next).init({
	lng,
	resources: { en: { common: commonEn }, "zh-CN": { common: commonZh } },
	interpolation: { escapeValue: false },
	react: { useSuspense: false },
});

let navOpened = false;
const navListeners = new Set<() => void>();
const reconnects: string[] = [];

function Fixture() {
	const opened = useSyncExternalStore(
		(listener) => {
			navListeners.add(listener);
			return () => navListeners.delete(listener);
		},
		() => navOpened,
	);
	return (
		<MobileNavContext.Provider value={{ opened, toggle: () => setNavOpened(!opened) }}>
			<WSConnectionAlert />
		</MobileNavContext.Provider>
	);
}

createRoot(document.getElementById("root") as HTMLElement).render(
	<I18nextProvider i18n={instance}>
		<MantineProvider>
			<Fixture />
		</MantineProvider>
	</I18nextProvider>,
);

/** Report connection `id` as down (it records the banner's reconnect requests) or up. */
export function setConnection(id: string, connected: boolean): void {
	setWSStatus(id, { label: id, connected, reconnect: () => reconnects.push(id) });
}

export function dropConnection(id: string): void {
	removeWSStatus(id);
}

/** Which connections the banner asked to reconnect, in order. */
export function reconnectRequests(): string[] {
	return [...reconnects];
}

export function setNavOpened(opened: boolean): void {
	navOpened = opened;
	for (const listener of navListeners) listener();
}

/** The banner's box, text and buttons (each: label, busy, and whether a click at its centre reaches it). */
export function banner(): {
	mode: string;
	left: number;
	right: number;
	height: number;
	text: string;
	overflow: boolean;
	buttons: { label: string; busy: boolean; reached: boolean }[];
} | null {
	const element = document.querySelector<HTMLElement>("[data-ws-connection-alert]");
	if (!element) return null;
	const rect = element.getBoundingClientRect();
	return {
		mode: element.dataset.wsConnectionAlert ?? "",
		left: rect.left,
		right: rect.right,
		height: rect.height,
		text: element.querySelector(".mantine-Alert-body")?.textContent?.trim() ?? "",
		overflow: element.scrollWidth > element.clientWidth,
		buttons: [...element.querySelectorAll<HTMLElement>("button")].map((button) => {
			const box = button.getBoundingClientRect();
			const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
			return {
				label: (button.getAttribute("aria-label") || button.textContent || "").trim(),
				busy: button.hasAttribute("data-loading"),
				reached:
					box.width > 0 &&
					box.left >= rect.left &&
					box.right <= rect.right &&
					!!hit &&
					button.contains(hit),
			};
		}),
	};
}
