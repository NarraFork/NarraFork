import { expect, test } from "bun:test";
import puppeteer from "puppeteer-core";

const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";

test("round preview tracks the first user line and fits the pane after wrapping, zoom and resize", async () => {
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
		const hover = async (nth: number) => {
			// The initial capacity and a pane resize both animate the tick strip. A tick
			// can already have a bounding box while it is still moving under the pointer.
			const selector = `button[aria-haspopup] > span > span > span:nth-last-child(${nth})`;
			await page.waitForFunction(
				(selector) => {
					const tick = document.querySelector(selector);
					const strip = tick?.parentElement;
					const viewport = strip?.parentElement;
					if (!tick || !strip || !viewport) return false;
					const rect = tick.getBoundingClientRect();
					const bounds = viewport.getBoundingClientRect();
					return (
						rect.top >= bounds.top && rect.bottom <= bounds.bottom && !strip.getAnimations().length
					);
				},
				{},
				selector,
			);
			const point = await page.$eval(selector, (tick) => {
				const { left, top, width, height } = tick.getBoundingClientRect();
				return { x: left + width / 2, y: top + height / 2 };
			});
			await page.mouse.move(point.x, point.y);
			await page.waitForSelector(`[data-round-hover-card] [title="${41 - nth} / 40"]`);
			return point;
		};
		const checkFirstLine = async (mouseY: number) => {
			const center = await page.$eval(
				"[data-round-hover-card] [data-round-card-select] > span:last-child > span:first-child",
				(text) => {
					const lineHeight = Number.parseFloat(getComputedStyle(text).lineHeight);
					return text.getBoundingClientRect().top + (lineHeight * text.currentCSSZoom) / 2;
				},
			);
			expect(Math.abs(center - mouseY)).toBeLessThan(1);
		};
		// Adjacent rounds: no reply, a wrapped prompt with a long reply, then a compaction note.
		await checkFirstLine((await hover(23)).y);
		const { x, y } = await hover(22);
		await checkFirstLine(y);
		await page.mouse.move(x, y + 3);
		await checkFirstLine(y + 3);
		await checkFirstLine((await hover(21)).y);
		await hover(1);
		// The active favorite is the widest tick. Its dot must fit inside both the
		// clipping strip and the button at non-default zoom, without covering text.
		const geometry = await page.$eval("button[aria-haspopup]", (button) => {
			const strip = button.querySelector(":scope > span");
			const dot = strip?.querySelector(":scope > span > span:last-child > span:nth-child(2)");
			if (!strip || !dot) throw new Error("Missing active favorite");
			const right = dot.getBoundingClientRect().right;
			return {
				width: button.clientWidth,
				visible:
					right <= strip.getBoundingClientRect().right &&
					right <= button.getBoundingClientRect().right,
			};
		});
		expect(geometry).toEqual({ width: 24, visible: true });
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

		// Make both previews overflow, then switch ticks without letting the hover close.
		await page.evaluate(() => {
			const pane = document.querySelector("main");
			if (pane) pane.style.height = "145px";
		});
		await page.waitForFunction(() => {
			const rail = document.querySelector("button[aria-haspopup]");
			return rail && rail.clientHeight < 180;
		});
		await hover(1);
		const cardSelector = "[data-round-hover-card]";
		expect(
			await page.$eval(cardSelector, (card) => {
				card.scrollTop = 30;
				return card.scrollTop;
			}),
		).toBeGreaterThan(0);
		await hover(2);
		expect(await page.$eval(cardSelector, (card) => card.scrollTop)).toBe(0);
	} finally {
		await browser.close();
	}
}, 15000);
