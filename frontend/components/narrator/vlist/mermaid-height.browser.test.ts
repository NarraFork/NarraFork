/**
 * Real Chromium: a mermaid block keeps one height from first paint to rendered.
 *
 * The bug: the list reserved 240px, the lazy chunk's fallback painted the whole
 * source, the "rendering" state painted one line, and the fit view painted up to
 * 320px plus theme padding. Each step resized the row with no user action, so a
 * diagram finishing its load moved everything below it. Every collapsed state now
 * paints exactly MERMAID_COLLAPSED_HEIGHT, which is also what the list reserves;
 * only the reader's "actual size" toggle may change the height.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type * as Fixture from "./mermaid-height.browser-fixture";

type FixtureWindow = Window & { fixture: typeof Fixture };
type Snapshot = ReturnType<typeof Fixture.snapshot>;
type Options = Fixture.FixtureOptions;

let browser: Browser | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let page: Page;
const errors: string[] = [];

beforeAll(async () => {
	const executablePath = process.env.NF_TEST_CHROMIUM_PATH;
	if (!executablePath) throw new Error("需要通过 NF_TEST_CHROMIUM_PATH 指定可启动的 Chromium");
	if (!existsSync(executablePath)) throw new Error(`Chromium unavailable: ${executablePath}`);
	const stubPath = join(import.meta.dir, "mermaid-height.browser-mermaid-stub.ts");
	const bundle = await Bun.build({
		entrypoints: [join(import.meta.dir, "mermaid-height.browser-fixture.tsx")],
		target: "browser",
		format: "esm",
		splitting: true,
		define: { "process.env.NODE_ENV": '"production"' },
		plugins: [
			{
				name: "mermaid-stub",
				setup(build) {
					build.onResolve({ filter: /^mermaid$/ }, () => ({ path: stubPath }));
				},
			},
		],
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const assets = new Map(bundle.outputs.map((output) => [`/${basename(output.path)}`, output]));
	const entry = bundle.outputs.find((output) => output.kind === "entry-point");
	if (!entry) throw new Error("Mermaid fixture entry missing");
	const css = [...assets.keys()].filter((path) => path.endsWith(".css"));
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 20,
		fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/")
				return new Response(
					`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${css.map((path) => `<link rel="stylesheet" href="${path}">`).join("")}<style>html,body{margin:0}</style></head><body><div id="root"></div><script type="module">window.fixture=await import(${JSON.stringify(`/${basename(entry.path)}`)});</script></body></html>`,
					{ headers: { "content-type": "text/html" } },
				);
			const asset = assets.get(url.pathname);
			// Bun emits a native import("chunk.css") where Vite would install a
			// stylesheet. The fixture already links every emitted stylesheet above;
			// acknowledge only the JS module request, not the real stylesheet fetch.
			if (
				asset &&
				url.pathname.endsWith(".css") &&
				request.headers.get("sec-fetch-dest") === "script"
			) {
				return new Response("export {};", { headers: { "content-type": "text/javascript" } });
			}
			return asset ? new Response(asset) : new Response("Not found", { status: 404 });
		},
	});
	browser = await puppeteer.launch({
		executablePath,
		headless: true,
		timeout: 20_000,
		protocolTimeout: 20_000,
		args: ["--no-sandbox", "--disable-dev-shm-usage"],
	});
	page = await browser.newPage();
	page.setDefaultTimeout(10_000);
	page.on("pageerror", (error) => errors.push(String(error)));
	await page.goto(`http://127.0.0.1:${server.port}/`);
	await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture);
}, 60_000);

afterAll(async () => {
	await browser?.close();
	server?.stop(true);
});

async function mount(options: Options): Promise<Snapshot> {
	await page.setViewport({ width: options.width + 40, height: 900, deviceScaleFactor: 1 });
	return page.evaluate(
		(value) => (window as unknown as FixtureWindow).fixture.render(value),
		options,
	);
}

async function snapshot(): Promise<Snapshot> {
	await page.evaluate(() => (window as unknown as FixtureWindow).fixture.settle());
	return page.evaluate(() => (window as unknown as FixtureWindow).fixture.snapshot());
}

async function waitForState(state: string): Promise<Snapshot> {
	await page.waitForFunction(
		(expected) => (window as unknown as FixtureWindow).fixture.snapshot().state === expected,
		{},
		state,
	);
	return snapshot();
}

/** The collapsed contract: block = reservation, body = arithmetic, row never moved. */
function collapsed(value: Snapshot, baseline?: Snapshot) {
	// Chromium quantizes layout coordinates to 1/64px.
	expect(Math.abs((value.blockHeight ?? -1) - value.collapsedHeight)).toBeLessThan(0.02);
	expect(Math.abs((value.bodyHeight ?? -1) - value.predictedBody)).toBeLessThan(0.02);
	expect(value.contained).toBe(true);
	// Whatever the body reported to the shell is the height it already had.
	for (const height of value.reported) expect(height).toBe(Math.round(value.predictedBody));
	if (baseline) expect(value.sentinelTop).toBe(baseline.sentinelTop);
	expect(errors).toEqual([]);
}

const SHORT = "flowchart TD\n  A-->B\n  B-->C";
const LONG = `flowchart TD\n${Array.from({ length: 80 }, (_, i) => `  N${i}-->N${i + 1}`).join("\n")}`;
const TALL = { width: 400, height: 900 };
const WIDE = { width: 2400, height: 120 };

test("the lazy chunk's loading fallback already has the collapsed height", async () => {
	// Must run first: React's lazy() resolves once per page, so only the first
	// mount ever shows the chunk-loading fallback. A long source is the case that
	// used to grow the row the most.
	const first = await mount({ width: 800, source: LONG, diagram: TALL });
	expect(first.state).toBe("loading");
	collapsed(first);
	const rendering = await waitForState("rendering");
	collapsed(rendering, first);
	await page.evaluate(() => (window as unknown as FixtureWindow).fixture.finishRender());
	collapsed(await waitForState("fit"), first);
});

test("late KaTeX fills fixed, scrollable slots beside an explicitly resizable diagram", async () => {
	const first = await mount({ width: 390, source: SHORT, diagram: TALL, coldMath: true });
	collapsed(first);
	await page.waitForFunction(() => document.querySelectorAll(".katex").length === 2);
	const scroll = await page.evaluate(() => {
		const display = document.querySelector<HTMLElement>(".vlist-math-display");
		const inline = document.querySelector<HTMLElement>('[data-vlist-math="inline"]');
		if (!display || !inline) throw new Error("missing math slots");
		display.scrollTop = display.scrollHeight;
		inline.scrollLeft = inline.scrollWidth;
		return { y: display.scrollTop, x: inline.scrollLeft };
	});
	expect(scroll.y).toBeGreaterThan(0);
	expect(scroll.x).toBeGreaterThan(0);
	collapsed(await snapshot(), first);
	await page.evaluate(() => (window as unknown as FixtureWindow).fixture.finishRender());
	collapsed(await waitForState("fit"), first);
	await page.evaluate(() => (window as unknown as FixtureWindow).fixture.toggleSize());
	expect((await waitForState("actual")).sentinelTop).toBeGreaterThan(first.sentinelTop);
	await page.evaluate(() => (window as unknown as FixtureWindow).fixture.toggleSize());
	expect((await waitForState("fit")).sentinelTop).toBe(first.sentinelTop);
}, 15_000);

for (const width of [390, 800]) {
	for (const [name, diagram] of [
		["tall", TALL],
		["wide", WIDE],
	] as const) {
		test(`${width}px ${name}: rendering → fit keeps the row; only the toggle resizes it`, async () => {
			const first = await mount({ width, source: SHORT, diagram });
			expect(["loading", "rendering"]).toContain(first.state ?? "");
			collapsed(first);
			const rendering = await waitForState("rendering");
			collapsed(rendering, first);
			await page.evaluate(() => (window as unknown as FixtureWindow).fixture.finishRender());
			const fit = await waitForState("fit");
			collapsed(fit, first);
			expect(fit.svgHeight ?? 0).toBeGreaterThan(0);

			// The reader's own action is the one thing allowed to change the height.
			await page.evaluate(() => (window as unknown as FixtureWindow).fixture.toggleSize());
			const actual = await waitForState("actual");
			if (name === "tall") {
				expect(actual.blockHeight ?? 0).toBeGreaterThan(fit.collapsedHeight);
				expect(actual.sentinelTop).toBeGreaterThan(first.sentinelTop);
			}
			await page.evaluate(() => (window as unknown as FixtureWindow).fixture.toggleSize());
			const back = await waitForState("fit");
			expect(Math.abs((back.blockHeight ?? -1) - back.collapsedHeight)).toBeLessThan(0.02);
			expect(back.sentinelTop).toBe(first.sentinelTop);
			expect(errors).toEqual([]);
		}, 15_000);
	}

	test(`${width}px: a failed render falls back to source inside the same box`, async () => {
		const first = await mount({ width, source: `${LONG}\n  FAIL`, diagram: TALL });
		collapsed(first);
		await waitForState("rendering");
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.finishRender());
		collapsed(await waitForState("fallback"), first);
	}, 15_000);

	test(`${width}px: an oversized diagram shows its source inside the same box`, async () => {
		const huge = `flowchart TD\n${Array.from({ length: 1200 }, (_, i) => `  Node${i}-->Node${i + 1}`).join("\n")}`;
		expect(huge.length).toBeGreaterThan(20_000);
		const first = await mount({ width, source: huge, diagram: TALL });
		collapsed(first);
		const fallback = await waitForState("fallback");
		collapsed(fallback, first);
		expect(await page.evaluate(() => (window as unknown as FixtureWindow).fixture.renders())).toBe(
			0,
		);
	}, 15_000);
}

/**
 * The collapsed box after the fence closed. The closing line lets the paragraph
 * after the fence in, so the body legitimately grows below the diagram; what must
 * not change is the diagram's own box.
 */
function closedBox(value: Snapshot) {
	expect(Math.abs((value.blockHeight ?? -1) - value.collapsedHeight)).toBeLessThan(0.02);
	expect(Math.abs((value.bodyHeight ?? -1) - value.predictedBody)).toBeLessThan(0.02);
	expect(value.contained).toBe(true);
	expect(errors).toEqual([]);
}

/** A diagram as the model writes it: each chunk is the fence content so far. */
const STREAM = [
	"flowchart TD\n  A-->",
	"flowchart TD\n  A-->B",
	"flowchart TD\n  A-->B\n  B-->",
	"flowchart TD\n  A-->B\n  B-->C",
	"flowchart TD\n  A-->B\n  B-->C\n  C-->",
	"flowchart TD\n  A-->B\n  B-->C\n  C-->D",
];

async function streamStep(source: string, closed: boolean): Promise<Snapshot> {
	await page.evaluate(
		(value) => (window as unknown as FixtureWindow).fixture.streamTo(value.source, value.closed),
		{ source, closed },
	);
	// Longer than the streaming render interval, so this chunk's render has run.
	await new Promise((resolve) => setTimeout(resolve, 300));
	return snapshot();
}

async function painted(): Promise<string[]> {
	return page.evaluate(() => (window as unknown as FixtureWindow).fixture.paintedStates());
}

for (const width of [390, 800]) {
	test(`${width}px: a streaming diagram never flashes the failure state, and keeps its height`, async () => {
		await page.setViewport({ width: width + 40, height: 900, deviceScaleFactor: 1 });
		const first = await page.evaluate(
			(value) => (window as unknown as FixtureWindow).fixture.renderStreaming(value),
			{ width, source: STREAM[0] as string, diagram: TALL },
		);
		collapsed(first);
		const streaming = await waitForState("streaming");
		collapsed(streaming, first);

		for (const chunk of STREAM.slice(1)) {
			const step = await streamStep(chunk, false);
			// Failing chunks in between leave the last good diagram up, in the same box.
			expect(step.state).toBe("fit");
			collapsed(step, first);
		}
		expect(await painted()).not.toContain("fallback");
		expect(await painted()).not.toContain("rendering");

		// The closing line arrives: the finished diagram, still the same box.
		const done = await streamStep(STREAM[5] as string, true);
		expect(done.state).toBe("fit");
		closedBox(done);
		expect(await painted()).not.toContain("fallback");
	}, 20_000);

	test(`${width}px: a broken diagram shows its failure only once its fence closes`, async () => {
		await page.setViewport({ width: width + 40, height: 900, deviceScaleFactor: 1 });
		const first = await page.evaluate(
			(value) => (window as unknown as FixtureWindow).fixture.renderStreaming(value),
			{ width, source: STREAM[1] as string, diagram: TALL },
		);
		collapsed(first);
		await waitForState("fit");
		const broken = `${STREAM[1]}\n  FAIL`;
		const open = await streamStep(broken, false);
		expect(open.state).toBe("fit");
		collapsed(open, first);

		const closed = await streamStep(broken, true);
		expect(closed.state).toBe("fallback");
		closedBox(closed);
	}, 20_000);
}

/**
 * "Actual size" survives the row leaving the list window.
 *
 * The reader's choice lived in the diagram's own state, so it went with the row
 * when the list unmounted it. The shell still held the row at the tall height the
 * diagram had reported; the remounted diagram came back collapsed and reported the
 * short height, and a row nobody touched shrank. The choice now lives in the
 * shell's view memory, and a remounted diagram paints at it from its first frame.
 */
type RowOptions = Fixture.RowOptions;
type RemountOptions = Fixture.RemountOptions;

async function mountRow(options: RowOptions): Promise<Snapshot> {
	await page.setViewport({ width: options.width + 40, height: 900, deviceScaleFactor: 1 });
	return page.evaluate(
		(value) => (window as unknown as FixtureWindow).fixture.renderRow(value),
		options,
	);
}

async function toggle(index = 0): Promise<void> {
	await page.evaluate(
		(value) => (window as unknown as FixtureWindow).fixture.toggleSize(value),
		index,
	);
}

async function waitForBlocks(states: string[]): Promise<Snapshot> {
	await page.waitForFunction(
		(expected) =>
			JSON.stringify(
				(window as unknown as FixtureWindow).fixture.snapshot().blocks.map((block) => block.state),
			) === JSON.stringify(expected),
		{},
		states,
	);
	return snapshot();
}

async function leaveWindow(): Promise<Snapshot> {
	const away = await page.evaluate(() => (window as unknown as FixtureWindow).fixture.unmountRow());
	expect(away.blocks).toEqual([]);
	return away;
}

/** The first committed frame after the row is back, then the settled one. */
async function comeBack(options: RemountOptions = {}): Promise<[Snapshot, Snapshot]> {
	const first = await page.evaluate(
		(value) => (window as unknown as FixtureWindow).fixture.remountRow(value),
		options,
	);
	return [first, await snapshot()];
}

/** The row is exactly as it was: same diagrams, same heights, nothing new reported. */
function unchanged(value: Snapshot, before: Snapshot) {
	expect(value.blocks.map((block) => block.state)).toEqual(
		before.blocks.map((block) => block.state),
	);
	value.blocks.forEach((block, index) => {
		expect(Math.abs(block.height - (before.blocks[index]?.height ?? -1))).toBeLessThan(0.02);
	});
	expect(Math.abs((value.bodyHeight ?? -1) - (before.bodyHeight ?? -2))).toBeLessThan(0.02);
	expect(Math.abs((value.rowHeight ?? -1) - (before.rowHeight ?? -2))).toBeLessThan(0.02);
	expect(value.sentinelTop).toBe(before.sentinelTop);
	// Whatever the body reports to the shell is the height the shell already holds.
	const held = Math.round(before.bodyHeight ?? -1);
	for (const height of value.reported) expect(height).toBe(held);
	expect(errors).toEqual([]);
}

for (const width of [390, 800]) {
	test(`${width}px: a diagram set to actual size is still actual after leaving the window`, async () => {
		const first = await mountRow({
			width,
			sources: [SHORT],
			diagram: TALL,
			rowKey: "msg-1-b0",
			lifecycleId: "blk:a",
		});
		expect(first.blocks.length).toBe(1);
		await waitForBlocks(["fit"]);
		await toggle();
		const actual = await waitForBlocks(["actual"]);
		expect(actual.blocks[0]?.height ?? 0).toBeGreaterThan(actual.collapsedHeight);

		await leaveWindow();
		const [back, settled] = await comeBack();
		unchanged(back, actual);
		unchanged(settled, actual);
		expect(await painted()).toEqual(["actual"]);

		// The reader can still go back to fit, and that sticks too.
		await toggle();
		const fit = await waitForBlocks(["fit"]);
		await leaveWindow();
		const [again, againSettled] = await comeBack();
		expect(again.blocks.map((block) => block.state)).toEqual(["fit"]);
		expect(Math.abs((againSettled.blocks[0]?.height ?? -1) - fit.collapsedHeight)).toBeLessThan(
			0.02,
		);
	}, 20_000);
}

test("several diagrams in one row each keep their own size", async () => {
	await mountRow({
		width: 800,
		sources: [SHORT, `${SHORT}\n  C-->D`, `${SHORT}\n  C-->E`],
		diagram: TALL,
		rowKey: "msg-2-b0",
	});
	await waitForBlocks(["fit", "fit", "fit"]);
	await toggle(1);
	const before = await waitForBlocks(["fit", "actual", "fit"]);
	await leaveWindow();
	const [back, settled] = await comeBack();
	unchanged(back, before);
	unchanged(settled, before);
}, 20_000);

test("the live reply's diagram stays actual when the committed row replaces it", async () => {
	await mountRow({
		width: 800,
		sources: [SHORT],
		diagram: TALL,
		rowKey: "__streaming__-b0",
		lifecycleId: "blk:live",
	});
	await waitForBlocks(["fit"]);
	await toggle();
	const before = await waitForBlocks(["actual"]);
	await leaveWindow();
	// Same text block, new row key: the hand-off from the live row to the stored one.
	const [back, settled] = await comeBack({ rowKey: "msg-3-b0" });
	unchanged(back, before);
	unchanged(settled, before);
}, 20_000);

test("a diagram whose render was forgotten holds its actual height until it renders again", async () => {
	await mountRow({ width: 800, sources: [SHORT], diagram: TALL, rowKey: "msg-4-b0" });
	await waitForBlocks(["fit"]);
	await toggle();
	const before = await waitForBlocks(["actual"]);
	await leaveWindow();
	const [back] = await comeBack({ evictRenders: true, holdRenders: true });
	expect(back.blocks.map((block) => block.state)).toEqual(["rendering"]);
	expect(Math.abs((back.blocks[0]?.height ?? -1) - (before.blocks[0]?.height ?? -2))).toBeLessThan(
		0.02,
	);
	expect(back.sentinelTop).toBe(before.sentinelTop);
	await page.evaluate(() => (window as unknown as FixtureWindow).fixture.finishRender());
	unchanged(await waitForBlocks(["actual"]), before);
}, 20_000);

test("a streaming diagram comes back actual, showing the diagram it had on screen", async () => {
	await mountRow({
		width: 800,
		sources: [STREAM[1] as string],
		diagram: TALL,
		rowKey: "__streaming__-b0",
		lifecycleId: "blk:stream",
		streaming: true,
	});
	await waitForBlocks(["fit"]);
	await toggle();
	const before = await waitForBlocks(["actual"]);
	await leaveWindow();
	// The reply went on while the row was away; its newest source has not rendered.
	const [back] = await comeBack({
		sources: [STREAM[3] as string],
		streaming: true,
		holdRenders: true,
	});
	expect(back.blocks.map((block) => block.state)).toEqual(["actual"]);
	expect(back.blocks[0]?.stale).toBe(true);
	expect(Math.abs((back.blocks[0]?.height ?? -1) - (before.blocks[0]?.height ?? -2))).toBeLessThan(
		0.02,
	);
	expect(back.sentinelTop).toBe(before.sentinelTop);
	expect(errors).toEqual([]);
}, 20_000);

test("switching away forgets the choice together with the held height", async () => {
	await mountRow({ width: 800, sources: [SHORT], diagram: TALL, rowKey: "msg-5-b0" });
	await waitForBlocks(["fit"]);
	await toggle();
	await waitForBlocks(["actual"]);
	await leaveWindow();
	await page.evaluate(() => (window as unknown as FixtureWindow).fixture.forgetRowState());
	const [back, settled] = await comeBack();
	// Back to the arithmetic layout: collapsed from the first frame, nothing grows.
	expect(back.blocks.map((block) => block.state)).toEqual(["fit"]);
	expect(Math.abs((settled.blocks[0]?.height ?? -1) - settled.collapsedHeight)).toBeLessThan(0.02);
	for (const height of settled.reported) expect(height).toBe(Math.round(settled.predictedBody));
	expect(errors).toEqual([]);
}, 20_000);
