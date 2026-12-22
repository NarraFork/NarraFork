/**
 * The Git panel's branch bar in Chromium (`git-branch-bar.browser-fixture.tsx`).
 *
 * The branch button used to grow like the spacer before the remote actions, so the two split
 * the free width and the copy button floated in the middle of the bar. At every panel width
 * the copy button now sits right after the name, fetch and push stay at the right edge, and a
 * long name takes the free width before it truncates.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type * as Fixture from "./git-branch-bar.browser-fixture";

const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";

const LONG_BRANCH = "feature/a-branch-name-long-enough-to-never-fit-in-a-narrow-git-panel";
/** The bar's own gap (6px) plus subpixel layout. */
const ADJACENT = 6.5;

let browser: Browser;
let page: Page;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
	if (!existsSync(executablePath)) throw new Error(`Chromium unavailable: ${executablePath}`);
	const bundle = await Bun.build({
		entrypoints: [new URL("./git-branch-bar.browser-fixture.tsx", import.meta.url).pathname],
		target: "browser",
		format: "esm",
		splitting: true,
		define: {
			"process.env.NODE_ENV": '"production"',
			"import.meta.env": '{"DEV":false,"PROD":true}',
		},
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const assets = new Map(bundle.outputs.map((output) => [`/${basename(output.path)}`, output]));
	const entry = bundle.outputs.find((output) => output.kind === "entry-point");
	if (!entry) throw new Error("fixture bundle missing");
	const script = `/${basename(entry.path)}`;
	const styles = [...assets.keys()].filter((path) => path.endsWith(".css"));
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/")
				return new Response(
					`<!doctype html><html><head><meta charset="utf-8">${styles.map((s) => `<link rel="stylesheet" href="${s}">`).join("")}<style>html,body{margin:0}</style></head><body><div id="root"></div><script type="module">window.fixture=await import(${JSON.stringify(script)});</script></body></html>`,
					{ headers: { "content-type": "text/html" } },
				);
			const asset = assets.get(url.pathname);
			return asset ? new Response(asset) : new Response("Not found", { status: 404 });
		},
	});
	browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
	page = await browser.newPage();
	await page.setViewport({ width: 1280, height: 720 });
	await page.goto(server.url.origin);
	await page.waitForFunction("window.fixture?.ready()");
}, 60_000);

afterAll(async () => {
	try {
		await browser?.close();
	} finally {
		server?.stop(true);
	}
});

async function openBar(width: number, branch: string, ahead = 0, behind = 0) {
	await page.evaluate(
		`window.fixture.open(${width}, ${JSON.stringify(branch)}, ${ahead}, ${behind})`,
	);
	await page.waitForFunction(
		(name, badges) =>
			document.querySelector("#root [title]")?.textContent === name &&
			document.querySelectorAll("#root .mantine-Badge-root").length === badges,
		{ timeout: 10_000 },
		branch,
		(ahead > 0 ? 1 : 0) + (behind > 0 ? 1 : 0),
	);
	await page.evaluate(
		() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
	);
	const bar = (await page.evaluate("window.fixture.measure()")) as ReturnType<
		typeof Fixture.measure
	>;
	const at = `${width}px ${branch}: ${JSON.stringify(bar)}`;
	const { picker, chevron, copy, fetch, push } = bar;
	if (!picker || !chevron || !copy || !fetch || !push) throw new Error(`bar incomplete: ${at}`);

	// The copy button follows the chevron, not the end of a stretched button.
	expect(copy.left - chevron.right, at).toBeGreaterThanOrEqual(0);
	expect(copy.left - chevron.right, at).toBeLessThanOrEqual(ADJACENT);
	// Then the counts, then the remote actions at the right edge; nothing overlaps.
	const row = [picker, copy, ...bar.badges, fetch, push];
	for (let i = 1; i < row.length; i++)
		expect(row[i]?.left, at).toBeGreaterThanOrEqual((row[i - 1]?.right ?? 0) - 0.5);
	expect(fetch.width, at).toBeGreaterThan(20);
	expect(width - push.right, at).toBeGreaterThanOrEqual(0);
	expect(width - push.right, at).toBeLessThanOrEqual(12);
	return { ...bar, copy, fetch, at };
}

test("the copy button sits right after a short branch name at every width", async () => {
	for (const width of [240, 320, 680, 1100]) {
		const bar = await openBar(width, "main");
		expect(bar.nameTruncated, bar.at).toBe(false);
	}
}, 60_000);

test("the ahead and behind counts follow the copy button", async () => {
	for (const width of [240, 680]) {
		const bar = await openBar(width, "main", 2, 1);
		expect((bar.badges[0]?.left ?? 0) - bar.copy.right, bar.at).toBeLessThanOrEqual(ADJACENT);
	}
}, 60_000);

test("a long branch name truncates only once the free width is used up", async () => {
	for (const width of [240, 320]) {
		const bar = await openBar(width, LONG_BRANCH);
		expect(bar.nameTruncated, bar.at).toBe(true);
		// The spacer is empty: only its two gaps are left before fetch.
		expect(bar.fetch.left - bar.copy.right, bar.at).toBeLessThanOrEqual(2 * ADJACENT);
	}
	const wide = await openBar(1100, LONG_BRANCH);
	expect(wide.nameTruncated, wide.at).toBe(false);
}, 60_000);
