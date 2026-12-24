import { confirmAuthUser, setToken } from "@frontend/lib/api/client";
import { MantineProvider } from "@mantine/core";
import i18next from "i18next";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";

const i18n = i18next.createInstance();
await i18n.init({ lng: "en", resources: { en: { narrator: {} } }, initImmediate: false });

/** A fresh document and login per case. Each suite still owns its request assertions. */
export function setupGenUiDom(
	token: string,
	fetch: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
	const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
	Object.assign(window, {
		matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
	});
	const saved = new Map<string, PropertyDescriptor | undefined>();
	const storage = new Map<string, string>();
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		getComputedStyle: () => ({ getPropertyValue: () => "", boxSizing: "border-box" }),
		requestAnimationFrame: () => 0,
		cancelAnimationFrame() {},
		IS_REACT_ACT_ENVIRONMENT: true,
		localStorage: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
		},
		fetch,
	})) {
		saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	confirmAuthUser(setToken(token), "reader");
	const root = createRoot(document.getElementById("root") as HTMLElement);
	return {
		render(node: ReactNode) {
			root.render(
				<MantineProvider env="test" withCssVariables={false}>
					<I18nextProvider i18n={i18n}>{node}</I18nextProvider>
				</MantineProvider>,
			);
		},
		async dispose() {
			await act(async () => root.unmount());
			// A query notification queued before the unmount still runs, and React reads `window`.
			// It sits in a zero timeout, and `Bun.sleep(0)` would return ahead of that one.
			await new Promise((resolve) => setTimeout(resolve, 0));
			for (const [key, value] of saved) {
				if (value) Object.defineProperty(globalThis, key, value);
				else Reflect.deleteProperty(globalThis, key);
			}
		},
	};
}
