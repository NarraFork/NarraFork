import { expect, test } from "bun:test";
import puppeteer from "puppeteer-core";

const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";

test("bottom round preview fits the actual scroll pane after wrapping, zoom and resize", async () => {
	const build = await Bun.build({
		entrypoints: [`${import.meta.dir}/round-rail.browser-fixture.tsx`],
		target: "browser",
		format: "iife",
		define: { "process.env.NODE_ENV": '"production"' },
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
	try {
		const page = await browser.newPage();
		await page.setContent(`<style>
			:root { --mantine-font-size-sm: 14px; --mantine-font-size-xs: 12px; }
			button { font: inherit; } body { line-height: 1.5; }
			main { position:relative; width:320px; height:300px; overflow:auto; zoom:1.25; }
		</style><main data-round-rail-bounds><div style="position:sticky;top:50%;width:0;height:0">
			<div id="root" style="transform:translateY(-50%)"></div>
		</div><div style="height:900px"></div></main><footer>main</footer>`);
		await page.addScriptTag({ content: await build.outputs[0].text() });
		const last = await page.waitForSelector(
			"button[aria-haspopup] > span > span > span:last-child",
		);
		if (!last) throw new Error("Last round missing");
		const rect = await last.boundingBox();
		if (!rect) throw new Error("Last round not visible");
		await page.mouse.move(rect.x + 2, rect.y + rect.height / 2);
		await page.waitForSelector("[data-round-hover-card]");
		const check = async () => {
			const gaps = await page.evaluate(async () => {
				await new Promise<void>((resolve) =>
					requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
				);
				const pane = document.querySelector("main")?.getBoundingClientRect();
				const card = document.querySelector("[data-round-hover-card]")?.getBoundingClientRect();
				if (!pane || !card) throw new Error("Missing preview");
				return [pane.bottom - card.bottom, card.top - pane.top, pane.right - card.right];
			});
			for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(6);
		};
		await check();
		await page.evaluate(() => {
			const pane = document.querySelector("main");
			if (pane) pane.style.width = "265px";
		});
		await check();
		await page.click("[data-round-card-select]");
		expect(await page.evaluate(() => document.body.dataset.jumped)).toBe("m40");
	} finally {
		await browser.close();
	}
}, 15000);
