import { expect, test } from "bun:test";
import puppeteer, { type Browser, type Viewport } from "puppeteer-core";

const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";

async function openRail(browser: Browser, style: string, viewport?: Viewport) {
	const build = await Bun.build({
		entrypoints: [`${import.meta.dir}/round-rail.browser-fixture.tsx`],
		target: "browser",
		format: "iife",
		define: { "process.env.NODE_ENV": '"production"' },
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const page = await browser.newPage();
	// Before the content: turning on touch reloads the page.
	if (viewport) await page.setViewport(viewport);
	await page.setContent(`<meta name="viewport" content="width=device-width"><style>
		:root { --mantine-font-size-sm: 14px; --mantine-font-size-xs: 12px; }
		button { font: inherit; } body { line-height: 1.5; margin: 0; }
		main { position:relative; overflow:auto; ${style} }
	</style><main data-round-rail-bounds><div style="position:sticky;top:50%;width:0;height:0">
		<div id="root" style="transform:translateY(-50%)"></div>
	</div><div style="height:1800px"></div></main><footer>main</footer>`);
	await page.addScriptTag({ content: await build.outputs[0].text() });
	return page;
}

test("round preview tracks the first user line and fits the pane after wrapping, zoom and resize", async () => {
	const browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
	try {
		const page = await openRail(browser, "width:320px; height:300px; zoom:1.25;");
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

// Portrait, landscape and a pane squeezed by the on-screen keyboard: in the short ones the
// rail shows only the newest rounds and the card has to give way at both edges.
test("a hidden dock tab hides its rail too", async () => {
	const browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
	try {
		const page = await openRail(browser, "width:320px; height:300px;");
		const state = () =>
			page.$eval("button[aria-haspopup]", (rail) => {
				const { left, top, width, height } = rail.getBoundingClientRect();
				const hit = document.elementFromPoint(left + width / 2, top + height / 2);
				return { visibility: getComputedStyle(rail).visibility, clickable: rail.contains(hit) };
			});
		expect(await state()).toEqual({ visibility: "visible", clickable: true });
		// Dockview hides an inactive tab with `visibility` on an ancestor of the session.
		await page.$eval("main", (pane) => {
			pane.style.visibility = "hidden";
		});
		expect(await state()).toEqual({ visibility: "hidden", clickable: false });
	} finally {
		await browser.close();
	}
}, 30_000);

for (const [name, width, height] of [
	["portrait", 390, 760],
	["landscape", 760, 330],
	["keyboard open", 390, 300],
] as const) {
	test(`touch scrub puts the preview where the mouse hover does: ${name}`, async () => {
		const browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
		try {
			const page = await openRail(browser, "height:100vh;", {
				width,
				height,
				hasTouch: true,
				isMobile: true,
			});
			const rail = "button[aria-haspopup]";
			const settled = () =>
				page.waitForFunction(
					(height) => {
						const strip = document.querySelector("button[aria-haspopup] > span > span");
						const box = strip?.parentElement?.getBoundingClientRect();
						return box && box.height <= height && !strip?.getAnimations().length;
					},
					{},
					height,
				);
			await settled();
			// Edge ticks are only half inside the strip's fade: aim at the strip itself.
			const strip = await page.$eval(`${rail} > span`, (element) => {
				const { top, bottom } = element.getBoundingClientRect();
				return { top, bottom };
			});
			const card = () =>
				page.evaluate(async () => {
					await new Promise<void>((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
					);
					const element = document.querySelector("[data-round-hover-card]");
					if (!element) return null;
					const { top, left, bottom, right } = element.getBoundingClientRect();
					const round = element.querySelector("[title*=' / 40']")?.getAttribute("title");
					return { top, left, bottom, right, round };
				});
			const middle = (strip.top + strip.bottom) / 2;
			// Whole pixels: a mouse event truncates a fractional position, a touch event keeps it.
			const points = [strip.top + 8, middle - 61, middle, middle + 43, strip.bottom - 8].map(
				Math.round,
			);
			const hovered = [];
			for (const y of points) {
				await page.mouse.move(12, y);
				hovered.push(await card());
			}
			await page.mouse.move(width - 5, height - 5);
			await page.waitForSelector("[data-round-hover-card]", { hidden: true });

			const scrubbed = [];
			const touch = await page.touchscreen.touchStart(12, points[0]);
			for (const y of points) {
				await touch.move(12, y);
				scrubbed.push(await card());
			}
			expect(hovered[0]).not.toBeNull();
			expect(scrubbed).toEqual(hovered);
			for (const box of scrubbed) {
				if (!box) throw new Error("Missing preview");
				expect(box.top).toBeGreaterThanOrEqual(6);
				expect(height - box.bottom).toBeGreaterThanOrEqual(6);
				expect(width - box.right).toBeGreaterThanOrEqual(6);
			}
			// Scrubbing neither scrolls the messages nor selects text.
			expect(
				await page.evaluate(() => [
					document.querySelector("main")?.scrollTop,
					String(getSelection()),
				]),
			).toEqual([0, ""]);
			// Off the rail the scrub goes on; only the right third of the screen cancels it.
			const cancelled = async () => {
				await card(); // Waits for the frames that commit the move.
				return page.$eval("[data-round-hover-card]", (element) =>
					element.hasAttribute("data-round-hover-cancel"),
				);
			};
			await touch.move(Math.round(width * 0.6), middle);
			expect(await cancelled()).toBe(false);
			await touch.move(Math.round(width * 0.7), middle);
			expect(await cancelled()).toBe(true);
			await touch.end();
			expect(await page.evaluate(() => document.body.dataset.jumped)).toBeUndefined();

			// A tap jumps to the round under the finger; nothing opens.
			await page.touchscreen.tap(12, points[2]);
			const round = hovered[2]?.round?.split(" / ")[0];
			await page.waitForFunction(() => document.body.dataset.jumped);
			expect(await page.evaluate(() => document.body.dataset.jumped)).toBe(`m${round}`);
			expect(await page.$("[role=listbox]")).toBeNull();
			expect(await card()).toBeNull();
		} finally {
			await browser.close();
		}
	}, 15000);
}
