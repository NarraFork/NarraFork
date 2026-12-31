/**
 * Real Chromium, with scrollbars that take space: opening a reasoning body brings up no
 * scrollbar.
 *
 * The bug: a wrapped line keeps the space it broke at, and where that space did not fit, the
 * line reached past the body's box. The box scrolled both ways, so a few invisible pixels
 * brought up a horizontal bar, and the height that bar took brought up a vertical one.
 * Puppeteer hides scrollbars by default, which hides the bug too, so this suite turns that off.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type * as Fixture from "./reasoning-body.browser-fixture";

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
		entrypoints: [join(import.meta.dir, "reasoning-body.browser-fixture.tsx")],
		target: "browser",
		format: "esm",
		splitting: true,
		define: { "process.env.NODE_ENV": '"production"' },
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const assets = new Map(bundle.outputs.map((output) => [`/${basename(output.path)}`, output]));
	const entry = bundle.outputs.find((output) => output.kind === "entry-point");
	if (!entry) throw new Error("Reasoning body fixture entry missing");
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

const PROSE = "Let me check how the box is laid out before I change anything here. ".repeat(12);
const WIDTHS = [360, 480, 600, 720, 840];

for (const form of ["block", "trace-row"] as const) {
	test(`${form}: opened prose has no scrollbars`, async () => {
		const reports: Report[] = [];
		for (const width of WIDTHS) reports.push(await render({ form, width, text: PROSE }));
		// The geometry that used to bring the bars up is still there at some of these widths.
		expect(Math.max(...reports.map((value) => value.pastRight))).toBeGreaterThan(1);
		for (const value of reports) {
			expect(value).toMatchObject({ verticalBar: 0, horizontalBar: 0, hiddenBelow: 0 });
			expect(value.textPastRight).toBeLessThanOrEqual(1);
		}
		expect(errors).toEqual([]);
	});

	test(`${form}: a larger browser font brings up no scrollbars either`, async () => {
		const value = await render({ form, width: 600, text: PROSE, browserFont: 20 });
		expect(value).toMatchObject({ verticalBar: 0, horizontalBar: 0, hiddenBelow: 0 });
	});

	test(`${form}: a wide table scrolls in its own box, not the whole body`, async () => {
		const cells = (text: string) => `|${` ${text} |`.repeat(12)}`;
		const table = `${cells("Heading")}\n${cells("---")}\n${cells("unbreakablecellvalue")}`;
		for (const width of WIDTHS) {
			const value = await render({ form, width, text: `${PROSE}\n\n${table}` });
			expect(value).toMatchObject({ verticalBar: 0, horizontalBar: 0, tableScrolls: true });
		}
		expect(errors).toEqual([]);
	});
}

test("a translation longer than its original scrolls down only, clear of the bar", async () => {
	for (const width of WIDTHS) {
		const value = await render({ form: "block", width, text: "Short.", translatedText: PROSE });
		expect(value.hiddenBelow).toBeGreaterThan(0);
		expect(value.verticalBar).toBeGreaterThan(0);
		expect(value.horizontalBar).toBe(0);
		expect(value.textPastRight).toBeLessThanOrEqual(1);
	}
	expect(errors).toEqual([]);
});
