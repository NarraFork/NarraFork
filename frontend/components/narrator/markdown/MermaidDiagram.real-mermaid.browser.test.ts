/**
 * Real Chromium + real mermaid: a diagram that re-renders while streaming.
 *
 * mermaid finds its target <svg> by id in the whole document. When every render of
 * one diagram reused the same id, the second render drew into the SVG already on
 * screen and returned the empty sandbox copy: the finished diagram came out blank,
 * and a failed chunk could paint mermaid's error over the last good diagram.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type * as Fixture from "./MermaidDiagram.real-mermaid.browser-fixture";

type FixtureWindow = Window & { fixture: typeof Fixture };
type Snapshot = ReturnType<typeof Fixture.snapshot>;

let browser: Browser | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let page: Page;
const errors: string[] = [];

beforeAll(async () => {
	const executablePath = process.env.NF_TEST_CHROMIUM_PATH;
	if (!executablePath) throw new Error("需要通过 NF_TEST_CHROMIUM_PATH 指定可启动的 Chromium");
	if (!existsSync(executablePath)) throw new Error(`Chromium unavailable: ${executablePath}`);
	const bundle = await Bun.build({
		entrypoints: [
			fileURLToPath(new URL("./MermaidDiagram.real-mermaid.browser-fixture.tsx", import.meta.url)),
		],
		target: "browser",
		format: "esm",
		splitting: true,
		define: { "process.env.NODE_ENV": '"production"' },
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
					`<!doctype html><html><head><meta charset="utf-8">${css.map((path) => `<link rel="stylesheet" href="${path}">`).join("")}<style>html,body{margin:0}</style></head><body><div id="root"></div><script type="module">window.fixture=await import(${JSON.stringify(`/${basename(entry.path)}`)});</script></body></html>`,
					{ headers: { "content-type": "text/html" } },
				);
			const asset = assets.get(url.pathname);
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
	page.setDefaultTimeout(15_000);
	page.on("pageerror", (error) => errors.push(String(error)));
	await page.setViewport({ width: 900, height: 900, deviceScaleFactor: 1 });
	await page.goto(`http://127.0.0.1:${server.port}/`);
	await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture);
}, 60_000);

afterAll(async () => {
	await browser?.close();
	server?.stop(true);
});

async function show(code: string, provisional: boolean): Promise<void> {
	await page.evaluate(
		(value, flag) => (window as unknown as FixtureWindow).fixture.show(value, flag),
		code,
		provisional,
	);
}

async function waitFor(check: string): Promise<Snapshot> {
	// `check` is a predicate over the snapshot, evaluated in the page.
	await page.waitForFunction(
		(body) =>
			new Function("s", `return ${body}`)((window as unknown as FixtureWindow).fixture.snapshot()),
		{},
		check,
	);
	return page.evaluate(() => (window as unknown as FixtureWindow).fixture.snapshot());
}

test("each chunk's nodes reach the screen, and a failed chunk leaves the last diagram alone", async () => {
	await show("flowchart TD\n  A-->B", true);
	const first = await waitFor("s.state === 'fit' && s.labels.length === 2 && !s.stale");
	expect(first.labels).toEqual(["A", "B"]);

	// An incomplete statement fails to parse; the diagram on screen must not change.
	await show("flowchart TD\n  A-->B\n  B-->", true);
	await waitFor("s.stale");
	await Bun.sleep(300);
	const during = await page.evaluate(() => (window as unknown as FixtureWindow).fixture.snapshot());
	expect(during.state).toBe("fit");
	expect(during.labels).toEqual(["A", "B"]);
	expect(during.errorText).toBeNull();
	expect(during.svgId).toBe(first.svgId);

	await show("flowchart TD\n  A-->B\n  B-->C", true);
	const grown = await waitFor("s.labels.length === 3 && !s.stale");
	expect(grown.labels).toEqual(["A", "B", "C"]);
	expect(grown.svgId).not.toBe(first.svgId);

	// The fence closes: the final source renders once more and must not come out blank.
	await show("flowchart TD\n  A-->B\n  B-->C\n  C-->D", false);
	const done = await waitFor("s.labels.length === 4 && !s.stale");
	expect(done.labels).toEqual(["A", "B", "C", "D"]);
	expect(done.svgInDom).toBe(1);
	expect(errors).toEqual([]);
}, 60_000);
