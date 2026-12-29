import { expect, test } from "bun:test";
import puppeteer from "puppeteer-core";

test("fold controls keep focus, modified clicks select, and Escape returns focus to the row", async () => {
	const executablePath =
		process.env.NF_TEST_CHROMIUM_PATH ?? Bun.which("chromium") ?? Bun.which("google-chrome");
	if (!executablePath) throw new Error("Chromium unavailable; set NF_TEST_CHROMIUM_PATH");
	const build = await Bun.build({
		entrypoints: [`${import.meta.dir}/vlist-row-keyboard.browser-fixture.tsx`],
		target: "browser",
		format: "esm",
		define: { "process.env.NODE_ENV": '"production"' },
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
	try {
		const page = await browser.newPage();
		page.on("pageerror", (error) => console.error(error));
		await page.setViewport({ width: 1024, height: 720 });
		await page.setContent('<div id="root" style="width:700px"></div>');
		for (const output of build.outputs) {
			if (output.path.endsWith(".css")) await page.addStyleTag({ content: await output.text() });
			if (output.kind === "entry-point")
				await page.addScriptTag({ type: "module", content: await output.text() });
		}
		const row = "[data-content-block]";
		await page.waitForSelector(row, { timeout: 3000 });
		const headings = await page.$$(`${row} [role=button][aria-expanded]`);
		expect(headings).toHaveLength(4);
		for (const header of headings.slice(0, 2)) {
			await header.focus();
			for (const key of ["Enter", "Space"] as const) {
				await page.keyboard.press(key);
				expect(
					await header.evaluate((el) => [
						el === document.activeElement,
						el.getAttribute("aria-expanded"),
					]),
				).toEqual([true, String(key === "Enter")]);
			}
		}
		let expected = "";
		for (const name of ["task-notice", "team-status"]) {
			for (const key of ["Control", "Meta", "Shift"] as const) {
				await page.keyboard.down(key);
				await page.click(`[data-${name}-title]`);
				await page.keyboard.up(key);
			}
			expected += "TTR";
			const head = `[data-${name}-head]`;
			await page.keyboard.down("Control");
			await page.click(`[data-${name}-toggle]`);
			await page.keyboard.up("Control");
			expect(await page.$eval(head, (el) => el.getAttribute("aria-expanded"))).toBe("false");
			await page.focus(`[data-${name}-toggle]`);
			await page.keyboard.press("Enter");
			expect(await page.$eval(head, (el) => el.getAttribute("aria-expanded"))).toBe("true");
			expect(await page.$eval("output", (el) => el.textContent)).toBe(expected);
		}
		await page.focus(row);
		await page.$eval("[data-team-status-title]", (title) =>
			getSelection()?.selectAllChildren(title),
		);
		await page.keyboard.press("ContextMenu");
		expect(await page.$("[role=menu]")).toBeNull();
		expect(await page.evaluate(() => String(getSelection()))).toBe("team_status");
		await page.evaluate(() => getSelection()?.removeAllRanges());
		await page.keyboard.down("Shift");
		await page.keyboard.press("F10");
		await page.keyboard.up("Shift");
		await page.waitForSelector("[role=menu]:focus", { timeout: 3000 });
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("Escape");
		await page.waitForSelector("[role=menu]", { hidden: true, timeout: 3000 });
		expect(await page.$eval(row, (el) => el === document.activeElement)).toBe(true);
	} finally {
		await browser.close();
	}
}, 30_000);
