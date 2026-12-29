import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { APP_SHELL_MAIN_ID } from "../lib/safe-area";
import enNav from "../locales/en/nav.json";
import zhNav from "../locales/zh-CN/nav.json";
import { SkipToMainLink } from "./AuthenticatedAppLayout";

describe("SkipToMainLink", () => {
	let root: Root;
	const originals = new Map<string, PropertyDescriptor | undefined>();

	beforeEach(() => {
		const { window } = parseHTML("<!doctype html><html><body></body></html>");
		for (const [key, value] of Object.entries({
			window,
			document: window.document,
			IS_REACT_ACT_ENVIRONMENT: true,
		})) {
			originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
			Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
		}
		root = createRoot(document.body.appendChild(document.createElement("div")));
	});

	afterEach(async () => {
		await act(async () => {
			root.unmount();
		});
		for (const [key, desc] of originals) {
			if (desc) Object.defineProperty(globalThis, key, desc);
			else delete (globalThis as Record<string, unknown>)[key];
		}
		originals.clear();
	});

	test("renders an accessible link targeting #nf-app-main and moves focus on click", async () => {
		await act(async () => {
			root.render(
				<div>
					<SkipToMainLink label="Skip to main content" />
					<main id={APP_SHELL_MAIN_ID} tabIndex={-1}>
						Content
					</main>
				</div>,
			);
		});

		const link = document.querySelector<HTMLAnchorElement>("a.nf-skip-link");
		const main = document.getElementById(APP_SHELL_MAIN_ID) as HTMLElement | null;
		expect(link).not.toBeNull();
		expect(link?.getAttribute("href")).toBe(`#${APP_SHELL_MAIN_ID}`);
		expect(link?.textContent).toBe("Skip to main content");
		expect(main?.getAttribute("tabindex")).toBe("-1");

		const focusSpy = mock(() => {});
		if (main) main.focus = focusSpy;

		const clickEvent = new window.Event("click", { bubbles: true, cancelable: true });
		act(() => {
			link?.dispatchEvent(clickEvent);
		});

		expect(clickEvent.defaultPrevented).toBe(true);
		expect(focusSpy).toHaveBeenCalledTimes(1);
	});

	test("AuthenticatedAppLayout wires SkipToMainLink before Navbar and makes AppShell.Main focusable", async () => {
		const source = await Bun.file(new URL("./AuthenticatedAppLayout.tsx", import.meta.url)).text();
		const skipIdx = source.indexOf('<SkipToMainLink label={t("skipToMainContent")} />');
		const navbarIdx = source.indexOf("<AppShell.Navbar");
		expect(skipIdx).toBeGreaterThan(-1);
		expect(navbarIdx).toBeGreaterThan(skipIdx);
		expect(source).toContain("tabIndex={-1}");
	});

	test("en and zh-CN nav locales both define skipToMainContent", () => {
		expect(enNav.skipToMainContent).toBeTruthy();
		expect(zhNav.skipToMainContent).toBeTruthy();
	});
});
