import { expect, test } from "bun:test";
import puppeteer, { type Page } from "puppeteer-core";

const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";

const RAIL = "button[aria-haspopup]";
const CARD = "[data-round-hover-card]";
const TOOLTIP = "[data-scrollbar-user-marker-tooltip]";
const WINDOW_WIDTH = 1200;

/** The viewport is wider than the 900px pane, so "right third" can only mean the window's. */
async function withPane(run: (page: Page) => Promise<void>) {
	const build = await Bun.build({
		entrypoints: [`${import.meta.dir}/text-drag.browser-fixture.tsx`],
		target: "browser",
		format: "iife",
		define: { "process.env.NODE_ENV": '"production"' },
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
	try {
		const page = await browser.newPage();
		await page.setViewport({ width: WINDOW_WIDTH, height: 500 });
		await page.setContent('<body style="margin:0"><div id="root"></div>');
		await page.addScriptTag({ content: await build.outputs[0].text() });
		await page.waitForSelector(RAIL);
		await run(page);
	} finally {
		await browser.close();
	}
}

/** Centre of the nth element, after the frames that commit the last input. */
const centre = (page: Page, selector: string, nth = 0) =>
	page.$$eval(
		selector,
		(elements, nth) => {
			const { left, top, width, height } = elements[nth].getBoundingClientRect();
			return { x: Math.round(left + width / 2), y: Math.round(top + height / 2) };
		},
		nth,
	);
const state = (page: Page) =>
	page.evaluate(async () => {
		await new Promise<void>((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
		);
		const card = document.querySelector("[data-round-hover-card]");
		return {
			round: card?.querySelector("[title*=' / 12']")?.getAttribute("title")?.split(" / ")[0],
			cancelled: card?.hasAttribute("data-round-hover-cancel") ?? false,
			tooltip: document.querySelector("[data-scrollbar-user-marker-tooltip]")?.textContent,
			selection: String(getSelection()),
			jumped: document.body.dataset.jumped ?? "",
		};
	});

test("dragging a text selection over the rail and the scrollbar marks opens no preview", async () => {
	await withPane(async (page) => {
		const rail = await centre(page, RAIL);
		const mark = await centre(page, "button[aria-label^='#']", 1);

		// Text → rail.
		await page.mouse.move(400, 60);
		await page.mouse.down();
		await page.mouse.move(200, 120, { steps: 5 });
		await page.mouse.move(rail.x, rail.y, { steps: 5 });
		await page.mouse.move(rail.x, rail.y + 20, { steps: 5 });
		let now = await state(page);
		expect(now.round).toBeUndefined();
		expect(now.selection).toContain("message line");
		expect(now.selection).not.toContain("preview-");
		// Releasing on the rail is not a click on it; the next move hovers as usual.
		await page.mouse.up();
		expect((await state(page)).jumped).toBe("");
		await page.mouse.move(rail.x, rail.y);
		await page.waitForSelector(CARD);
		await page.mouse.move(600, 480);
		await page.waitForSelector(CARD, { hidden: true });

		// Text → scrollbar mark. Pressing on selected text would start a native drag instead.
		await page.evaluate(() => getSelection()?.removeAllRanges());
		await page.mouse.move(400, 60);
		await page.mouse.down();
		await page.mouse.move(700, 120, { steps: 5 });
		await page.mouse.move(mark.x, mark.y, { steps: 5 });
		now = await state(page);
		expect(now.tooltip).toBeUndefined();
		expect(now.selection).toContain("message line");
		await page.mouse.up();
		await page.mouse.move(mark.x + 1, mark.y);
		await page.waitForSelector(TOOLTIP);
	});
}, 30_000);

test("a mouse drag that starts on the rail keeps tracking outside it until the right third", async () => {
	await withPane(async (page) => {
		const tick = (nth: number) => centre(page, `${RAIL} > span > span > span`, nth);
		const [second, sixth, ninth] = [await tick(1), await tick(5), await tick(8)];

		// Leaves the rail, still tracks by height, selects no text, and jumps once.
		await page.mouse.move(second.x, second.y);
		await page.mouse.down();
		await page.mouse.move(500, sixth.y, { steps: 8 });
		expect(await state(page)).toMatchObject({ round: "6", cancelled: false, selection: "" });
		await page.mouse.move(WINDOW_WIDTH * 0.66, ninth.y, { steps: 4 });
		expect(await state(page)).toMatchObject({ round: "9", cancelled: false, selection: "" });
		await page.mouse.up();
		expect(await state(page)).toMatchObject({ round: undefined, jumped: "m9;" });

		// Released in the right third: no jump. Coming back first resumes the drag.
		await page.mouse.move(second.x, second.y);
		await page.mouse.down();
		await page.mouse.move(WINDOW_WIDTH * 0.7, sixth.y, { steps: 8 });
		expect(await state(page)).toMatchObject({ cancelled: true, selection: "" });
		await page.mouse.up();
		expect(await state(page)).toMatchObject({ round: undefined, jumped: "m9;" });
		await page.mouse.move(second.x, second.y);
		await page.mouse.down();
		await page.mouse.move(WINDOW_WIDTH * 0.7, sixth.y, { steps: 4 });
		await page.mouse.move(500, sixth.y, { steps: 4 });
		await page.mouse.up();
		expect((await state(page)).jumped).toBe("m9;m6;");

		// A plain click still jumps to the tick under it, once.
		await page.mouse.click(second.x, second.y);
		expect((await state(page)).jumped).toBe("m9;m6;m2;");
	});
}, 30_000);
