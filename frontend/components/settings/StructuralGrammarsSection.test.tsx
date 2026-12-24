import { expect, spyOn, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { api, type GrammarStatus } from "../../lib/api";
import en from "../../locales/en/settings.json";
import { ConfirmDialogContext } from "../common/confirm-dialog-context";
import { StructuralGrammarsSection } from "./StructuralGrammarsSection";

function grammar(id: string, overrides: Partial<GrammarStatus> = {}): GrammarStatus {
	return {
		id,
		label: id,
		tier: "verified",
		extensions: [],
		abi: 15,
		expectedBytes: 1,
		version: "1.0",
		installed: true,
		digestMismatch: true,
		...overrides,
	};
}

test("Update all only downloads installed mismatches, serially, and refreshes after partial failure", async () => {
	const i18n = createInstance();
	await i18n.init({ lng: "en", resources: { en: { settings: en } } });
	const { window, document } = parseHTML("<html><body><div></div></body></html>");
	const globals = {
		window,
		document,
		IS_REACT_ACT_ENVIRONMENT: true,
		Element: window.Element,
		HTMLElement: window.HTMLElement,
		Node: window.Node,
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
		cancelAnimationFrame: clearTimeout,
		matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
	};
	const original = Object.getOwnPropertyDescriptors(globalThis);
	Object.assign(globalThis, globals);
	const root = createRoot(document.body.firstElementChild as Element);
	const grammars = [
		grammar("builtin", { builtin: true }),
		grammar("missing", { installed: false }),
		grammar("current", { digestMismatch: false }),
		grammar("first"),
		grammar("second", { tier: "generic" }),
	];
	const updated = new Set<string>();
	const list = spyOn(api, "listGrammars").mockImplementation(async () => ({
		grammars: grammars.map((g) => (updated.has(g.id) ? { ...g, digestMismatch: false } : g)),
		cacheBytes: 0,
		excluded: [],
	}));
	const gate = Promise.withResolvers<void>();
	const download = spyOn(api, "downloadGrammar")
		.mockImplementationOnce(async () => {
			await gate.promise;
			throw new Error("network timeout");
		})
		.mockImplementation(async (id) => {
			updated.add(id);
			return { ok: true, languageId: id };
		});
	const notify = spyOn(notifications, "show").mockReturnValue("test");
	try {
		await act(async () =>
			root.render(
				<MantineProvider env="test">
					<I18nextProvider i18n={i18n}>
						<ConfirmDialogContext.Provider value={{ confirm: async () => false }}>
							<StructuralGrammarsSection />
						</ConfirmDialogContext.Provider>
					</I18nextProvider>
				</MantineProvider>,
			),
		);
		const buttons = () => [...document.querySelectorAll("button")];
		const update = buttons().find((button) => button.textContent === "Update all (2)");
		expect(update).toBeDefined();
		expect(document.body.textContent).not.toContain("builtin · v");
		expect(document.body.textContent).toContain("current · v1.0");
		await act(async () => update?.click());
		expect(update?.textContent).toBe("Updating (1/2)");
		expect(buttons().every((button) => button.disabled)).toBe(true);
		expect(download.mock.calls).toEqual([["first"]]);
		await act(async () => gate.resolve());
		expect(download.mock.calls).toEqual([["first"], ["second"]]);
		expect(list).toHaveBeenCalledTimes(2);
		expect(update?.textContent).toBe("Update all (1)");
		expect(update?.disabled).toBe(false);
		expect(notify).toHaveBeenCalledTimes(1);
		const result = notify.mock.calls[0][0];
		expect(result.color).toBe("red");
		expect(
			renderToStaticMarkup(<MantineProvider env="test">{result.message}</MantineProvider>),
		).toContain("first: network timeout");

		await act(async () => update?.click());
		expect(download.mock.calls).toEqual([["first"], ["second"], ["first"]]);
		expect(list).toHaveBeenCalledTimes(3);
		expect(document.body.textContent).not.toContain("Update all");
		expect(notify.mock.calls[1][0].color).toBe("green");
	} finally {
		await act(async () => root.unmount());
		list.mockRestore();
		download.mockRestore();
		notify.mockRestore();
		for (const key of Object.keys(globals)) {
			if (original[key]) Object.defineProperty(globalThis, key, original[key]);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
});
