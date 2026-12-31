import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api } from "../../../lib/api";
const prefsData = {
	treatAsLocalAccess: true,
	fileOpenConfig: {
		defaults: { text: "custom-code" },
		openers: [
			{ id: "custom-code", label: "Code Insiders", command: "code-insiders", args: "{path}" },
		],
	},
};
mock.module("@frontend/hooks/useUserPreferences", () => ({
	useUserPreferences: () => ({ data: prefsData }),
}));
mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
import { useFileOpenActions } from "./use-file-open-actions";

let root: Root | undefined;
let client: QueryClient | undefined;
let container: HTMLDivElement | undefined;
let restoreDom: (() => void) | undefined;

beforeEach(() => {
	const { window } = parseHTML("<!doctype html><html><head></head><body></body></html>");
	const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
	const originalDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
	Object.defineProperty(globalThis, "window", { value: window, configurable: true });
	Object.defineProperty(globalThis, "document", { value: window.document, configurable: true });
	Object.assign(globalThis, {
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		Event: window.Event,
		IS_REACT_ACT_ENVIRONMENT: true,
	});
	restoreDom = () => {
		if (originalDescriptor) Object.defineProperty(globalThis, "window", originalDescriptor);
		if (originalDoc) Object.defineProperty(globalThis, "document", originalDoc);
	};

	client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });

	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	container?.remove();
	client?.clear();
	client = undefined;
	restoreDom?.();
	restoreDom = undefined;
});

function renderHook(): { current: ReturnType<typeof useFileOpenActions> } {
	const holder: { current: ReturnType<typeof useFileOpenActions> | null } = { current: null };
	function Probe() {
		holder.current = useFileOpenActions();
		return null;
	}
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client!}>
			<MantineProvider env="test">{children}</MantineProvider>
		</QueryClientProvider>
	);
	act(() => {
		root?.render(wrapper({ children: <Probe /> }));
	});
	return holder as { current: ReturnType<typeof useFileOpenActions> };
}

describe("useFileOpenActions", () => {
	test("openDefault routes a configured category to external and leaves markdown internal", async () => {
		const spy = spyOn(api, "fsOpenExternal").mockResolvedValue({ ok: true });
		try {
			const h = renderHook();
			let internalOpened = false;
			await act(async () => {
				expect(h.current.defaultOpenerFor("/repo/a.ts")).toBe("custom-code");
				expect(h.current.defaultOpenerFor("/repo/README.md")).toBe("narrafork");
				await h.current.openDefault("/repo/a.ts", { openInternal: () => {} });
				await h.current.openDefault("/repo/README.md", {
					openInternal: () => {
						internalOpened = true;
					},
				});
			});
			expect(spy).toHaveBeenCalledWith("/repo/a.ts", "custom-code");
			expect(internalOpened).toBe(true);
		} finally {
			spy.mockRestore();
		}
	});

	test("openWith falls back to internal viewer when external launch fails", async () => {
		const spy = spyOn(api, "fsOpenExternal").mockRejectedValue(new Error("code not found"));
		try {
			const h = renderHook();
			let fallback = 0;
			await act(async () => {
				await h.current.openWith("/repo/a.ts", "custom-code", {
					openInternal: () => {
						fallback++;
					},
					fallbackOnError: true,
				});
			});
			expect(fallback).toBe(1);
		} finally {
			spy.mockRestore();
		}
	});
});
