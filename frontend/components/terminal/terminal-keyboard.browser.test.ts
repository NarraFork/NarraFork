import { expect, test } from "bun:test";
import puppeteer from "puppeteer-core";
import { buildBrowserAssets } from "../gen-ui/browser-test-assets";
import { browserLaunchEnvironment } from "../gen-ui/test-fixtures";
import type * as Fixture from "./terminal-keyboard.browser-fixture";

type FixtureWindow = Window & { fixture: typeof Fixture };

test("双 xterm 只交出已接管的键，Shift+Esc 返回自己的标签，跨组后菜单仍可用", async () => {
	const executablePath =
		process.env.NF_TEST_CHROMIUM_PATH ?? Bun.which("chromium") ?? Bun.which("google-chrome");
	if (!executablePath) throw new Error("Chromium unavailable; set NF_TEST_CHROMIUM_PATH");
	const assets = await buildBrowserAssets("../terminal/terminal-keyboard.browser-fixture.tsx", "");
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path !== "/") return assets(path) ?? new Response(null, { status: 404 });
			return new Response(
				`<!doctype html><link rel="stylesheet" href="/fixture.css">
				<div id="root" style="height:100vh"></div><script type="module">
				import * as fixture from "/fixture.js"; window.fixture = fixture;</script>`,
				{ headers: { "Content-Type": "text/html" } },
			);
		},
	});
	const browser = await puppeteer.launch({
		executablePath,
		env: browserLaunchEnvironment(),
		args: ["--no-sandbox", "--disable-dev-shm-usage"],
	});
	try {
		const page = await browser.newPage();
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(String(error)));
		page.setDefaultTimeout(5000);
		await page.goto(server.url.href);
		const terminal = "#second .xterm-helper-textarea";
		// The helper textarea can be zero-sized until the terminal receives focus.
		await page.waitForSelector("#second .xterm", { visible: true }).catch((error) => {
			throw new AggregateError([...errors, error], "终端未渲染");
		});
		expect(await page.$$(".dv-render-overlay .xterm")).toHaveLength(2);
		await page.focus(terminal);
		expect(await page.$eval(terminal, (el) => el === document.activeElement)).toBe(true);
		await page.keyboard.down("Control");
		await page.keyboard.press("k");
		await page.keyboard.press("ArrowUp");
		await page.keyboard.down("Alt");
		await page.keyboard.press("ArrowLeft");
		await page.keyboard.up("Alt");
		await page.keyboard.up("Control");
		const activeTab = () =>
			page.evaluate(() => document.activeElement?.getAttribute("data-tab-panel-id"));
		expect(await activeTab()).toBe("other");

		const openPaste = async () => {
			await page.focus(terminal);
			await page.keyboard.down("Control");
			await page.keyboard.press("v");
			await page.keyboard.up("Control");
			await page.waitForSelector('button[title="pasteContent"]:focus');
		};
		await openPaste();
		await page.keyboard.press("Escape");
		expect(await page.$eval(terminal, (el) => el === document.activeElement)).toBe(true);
		await openPaste();
		// Keyboard panel navigation moves focus without a mousedown outside the popover.
		await page.keyboard.down("Control");
		await page.keyboard.down("Alt");
		await page.keyboard.press("1");
		await page.keyboard.up("Alt");
		await page.keyboard.up("Control");
		expect(await activeTab()).toBe("other");
		expect(await page.$('button[title="pasteContent"]')).toBeNull();
		await page.keyboard.press("Escape");
		expect(await activeTab()).toBe("other");

		for (const moved of [false, true]) {
			if (moved)
				await page.evaluate(() => (window as unknown as FixtureWindow).fixture.mergeTabs());
			expect(await page.$$(".dv-groupview")).toHaveLength(moved ? 1 : 2);
			await page.focus(terminal);
			await page.keyboard.down("Shift");
			await page.keyboard.press("Escape");
			await page.keyboard.up("Shift");
			expect(await activeTab()).toBe("terminal");
			expect(
				await page.$eval(".dv-tab:focus-visible", (el) => getComputedStyle(el).outlineStyle),
			).toBe("solid");
			await page.keyboard.down("Shift");
			await page.keyboard.press("F10");
			await page.keyboard.up("Shift");
			await page.waitForSelector('[role="menu"]:focus-within');
			await page.keyboard.press("Escape");
			await page.waitForSelector('[role="menu"]', { hidden: true });
			expect(await activeTab()).toBe("terminal");
		}
		// With sidebar rows available the same chord should navigate, not write to the PTY.
		await page.evaluate(() => {
			const list = document.body.appendChild(document.createElement("nav"));
			list.dataset.recentTabList = "";
			for (const id of ["folder:a", "folder:b"]) {
				list.appendChild(document.createElement("button")).dataset.tabSortId = id;
			}
		});
		const pending = () =>
			page.evaluate(() => (window as unknown as FixtureWindow).fixture.getPendingTabKey());
		await page.focus(terminal);
		await page.keyboard.down("Control");
		await page.keyboard.press("ArrowUp");
		expect(await pending()).toBe("folder:b");
		await page.keyboard.press("ArrowDown");
		expect(await pending()).toBe("folder:a");
		await page.keyboard.up("Control");
		expect(await page.evaluate(() => (window as unknown as FixtureWindow).fixture.input)).toEqual([
			["second", "\x0b"],
			["second", "\x1b[1;5A"],
		]);
		expect(errors).toEqual([]);
	} finally {
		await browser.close();
	}
}, 20_000);
