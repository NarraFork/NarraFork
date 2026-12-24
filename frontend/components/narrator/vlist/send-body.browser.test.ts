/**
 * Real Chromium, with scrollbars that take space: an expanded Send body shows all of its text
 * and no scrollbar.
 *
 * The bug: the body is painted at the width its lines were wrapped at, the bubble shrinks to
 * its longest line, and the expanded box scrolled both ways. The blank strip in between brought
 * up a horizontal bar, that bar took height and brought up the vertical one, and together they
 * covered the ends of the lines and the "collapse" button. Puppeteer hides scrollbars by
 * default, which hides the bug too, so this suite turns that off.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type * as Fixture from "./send-body.browser-fixture";

type FixtureWindow = Window & { fixture: typeof Fixture };
type Report = ReturnType<typeof Fixture.report>;

let browser: Browser | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let page: Page;
const errors: string[] = [];

beforeAll(async () => {
	const executablePath = process.env.NF_TEST_CHROMIUM_PATH;
	if (!executablePath) throw new Error("需要通过 NF_TEST_CHROMIUM_PATH 指定可启动的 Chromium");
	if (!existsSync(executablePath)) throw new Error(`Chromium unavailable: ${executablePath}`);
	const bundle = await Bun.build({
		entrypoints: [join(import.meta.dir, "send-body.browser-fixture.tsx")],
		target: "browser",
		format: "esm",
		splitting: true,
		define: { "process.env.NODE_ENV": '"production"' },
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const assets = new Map(bundle.outputs.map((output) => [`/${basename(output.path)}`, output]));
	const entry = bundle.outputs.find((output) => output.kind === "entry-point");
	if (!entry) throw new Error("Send body fixture entry missing");
	const css = [...assets.keys()].filter((path) => path.endsWith(".css"));
	const html = `<!doctype html><html><head><meta charset="utf-8">${css.map((path) => `<link rel="stylesheet" href="${path}">`).join("")}<style>html,body{margin:0}</style></head><body><div id="root"></div><script type="module">window.fixture=await import(${JSON.stringify(`/${basename(entry.path)}`)});</script></body></html>`;
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/") return new Response(html, { headers: { "content-type": "text/html" } });
			const asset = assets.get(path);
			return asset ? new Response(asset) : new Response("Not found", { status: 404 });
		},
	});
	browser = await puppeteer.launch({
		executablePath,
		headless: true,
		timeout: 20_000,
		protocolTimeout: 20_000,
		args: ["--no-sandbox", "--disable-dev-shm-usage"],
		ignoreDefaultArgs: ["--hide-scrollbars"],
	});
	page = await browser.newPage();
	page.setDefaultTimeout(10_000);
	page.on("pageerror", (error) => errors.push(String(error)));
	// Taller than any expanded body here, so hit tests reach the button.
	await page.setViewport({ width: 900, height: 4000, deviceScaleFactor: 1 });
	await page.goto(`http://127.0.0.1:${server.port}/`);
	await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture);
}, 60_000);

afterAll(async () => {
	await browser?.close();
	server?.stop(true);
});

async function report(): Promise<Report> {
	await page.evaluate(async () => {
		await document.fonts.ready;
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
	});
	return page.evaluate(() => (window as unknown as FixtureWindow).fixture.report());
}

async function render(options: Fixture.FixtureOptions): Promise<Report> {
	await page.evaluate(
		(value) => (window as unknown as FixtureWindow).fixture.render(value),
		options,
	);
	return report();
}

async function toggle(): Promise<Report> {
	await page.click("[data-vlist-text-preview-toggle]");
	return report();
}

function shownInFull(value: Report): void {
	expect(value.buttonExpanded).toBe("true");
	expect(value).toMatchObject({ verticalBar: 0, horizontalBar: 0, hiddenBelow: 0 });
	expect(value).toMatchObject({ buttonInside: true, buttonOnTop: true });
	// Every line ends inside the box, and the last one above the button.
	expect(value.textRight).toBeLessThanOrEqual(value.bodyRight + 1);
	expect(value.textBottom).toBeLessThanOrEqual(value.buttonTop + 0.5);
	// The row the list reserved is the bubble it paints; the next row starts right below it.
	expect(Math.abs(value.frameHeight - value.measuredHeight)).toBeLessThan(0.5);
	expect(Math.abs(value.nextTop - value.measuredHeight)).toBeLessThan(0.5);
	expect(errors).toEqual([]);
}

const LAST = "the closing sentence of the message.";
// Unbreakable words, so no line fills the wrap width exactly.
const PROSE = `${"Reconnaissance instrumentation demonstrates straightforwardness. ".repeat(40)}\n\n${LAST}`;

for (const width of [360, 720]) {
	test(`${width}px: expanded prose has no scrollbars and collapses back`, async () => {
		const collapsed = await render({ width, message: PROSE });
		expect(collapsed.text).not.toContain(LAST);
		const expanded = await toggle();
		// The geometry that used to bring the bars up is still there.
		expect(expanded.blankStrip).toBeGreaterThan(1);
		shownInFull(expanded);
		expect(expanded.text).toContain(LAST);
		expect(expanded.frameHeight).toBeGreaterThan(collapsed.frameHeight);
		const again = await toggle();
		expect(again.buttonExpanded).toBe("false");
		expect(again.frameHeight).toBe(collapsed.frameHeight);
		expect(again.nextTop).toBe(collapsed.nextTop);
	});

	test(`${width}px: a wide table scrolls in its own box, not the whole body`, async () => {
		const cells = (text: string) => `|${` ${text} |`.repeat(12)}`;
		const table = `${cells("Heading")}\n${cells("---")}\n${cells("unbreakablecellvalue")}`;
		await render({ width, message: `${PROSE}\n\n${table}\n\n${LAST}` });
		const expanded = await toggle();
		shownInFull(expanded);
		expect(expanded.tableScrolls).toBe(true);
	});

	test(`${width}px: a message the page cut short opens to its full text`, async () => {
		const collapsed = await render({ width, message: PROSE, cutTo: 200 });
		const waiting = await toggle();
		shownInFull(waiting);
		expect(waiting.frameHeight).toBe(collapsed.frameHeight);
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.hydrate());
		const full = await report();
		shownInFull(full);
		expect(full.text).toContain(LAST);
		expect(full.frameHeight).toBeGreaterThan(collapsed.frameHeight);
		const again = await toggle();
		expect(again.frameHeight).toBe(collapsed.frameHeight);
	});
}
