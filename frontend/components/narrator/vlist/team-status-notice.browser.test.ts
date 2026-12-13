/**
 * Team status rows laid out by Chromium (Project Teams P4): folded, a row is one line like a tool
 * call (icon, 「团队状态」, the counts), exactly as tall as the measure pass predicts and nothing in
 * it spilling past the line; unfolded, the row's text wraps below the heading and the card is
 * still exactly the measured height — at phone and desktop widths, light and dark, in zh-CN and
 * English, and at a typography the reader enlarged. A row written before the counts folds to its
 * heading alone.
 *
 * NF_TEAM_STATUS_SHOTS=<dir> also writes a screenshot of each case there.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type * as Fixture from "./team-status-notice.browser-fixture";

type FixtureWindow = Window & { fixture: typeof Fixture };

const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";
const shots = process.env.NF_TEAM_STATUS_SHOTS;

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let page: Page;

beforeAll(async () => {
	if (!existsSync(executablePath)) throw new Error(`Chromium unavailable: ${executablePath}`);
	const bundle = await Bun.build({
		entrypoints: [join(import.meta.dir, "team-status-notice.browser-fixture.tsx")],
		target: "browser",
		format: "esm",
		splitting: true,
		define: { "process.env.NODE_ENV": '"production"' },
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const assets = new Map(bundle.outputs.map((output) => [`/${basename(output.path)}`, output]));
	const entry = bundle.outputs.find((output) => output.kind === "entry-point");
	if (!entry) throw new Error("fixture bundle missing");
	const styles = [...assets.keys()].filter((path) => path.endsWith(".css"));
	const html = `<!doctype html><html><head><meta charset="utf-8">${styles.map((s) => `<link rel="stylesheet" href="${s}">`).join("")}<style>html,body{margin:0}</style></head><body><div id="root"></div><script type="module">window.fixture=await import(${JSON.stringify(`/${basename(entry.path)}`)});</script></body></html>`;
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
		args: ["--no-sandbox", "--disable-dev-shm-usage"],
	});
	page = await browser.newPage();
	await page.setViewport({ width: 900, height: 900, deviceScaleFactor: 2 });
	await page.goto(`http://127.0.0.1:${server.port}/`);
	await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture, {
		timeout: 20_000,
	});
}, 60_000);

afterAll(async () => {
	await browser?.close();
	server?.stop(true);
});

const ENLARGED = { fontScalePercent: 130, lineHeightScalePercent: 120 } as const;

const COPY = {
	"zh-CN": {
		title: "团队状态",
		summary: "进行中 3 · 就绪 1 · 待批 1 · 重叠 2 · 已结束 7 · 4 人 · 基线 main",
		quiet: "没有未结束的工作项 · 4 人 · 基线 main",
		marked: "待批 1",
		head: "[团队状态] 团队「重构鉴权」",
	},
	en: {
		title: "Team status",
		summary:
			"in progress 3 · ready 1 · approvals 1 · overlaps 2 · finished 7 · people 4 · base main",
		quiet: "no open work items · people 4 · base main",
		marked: "approvals 1",
		head: '[Team status] Team "Auth rework"',
	},
} as const;

async function run(options: Fixture.FixtureOptions): Promise<Fixture.CardReport[]> {
	await page.evaluate(async (o) => {
		await (window as unknown as FixtureWindow).fixture.render(o);
	}, options);
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
	if (shots) {
		mkdirSync(shots, { recursive: true });
		const shot = await page.$("#shot");
		const name = `team-status-${options.locale ?? "zh-CN"}-${options.width}-${options.expanded ? "open" : "folded"}-${options.scheme}${options.fontScalePercent ? "-enlarged" : ""}.png`;
		await shot?.screenshot({ path: join(shots, name) });
	}
	return page.evaluate(() => (window as unknown as FixtureWindow).fixture.report());
}

const CASES: Fixture.FixtureOptions[] = [];
for (const locale of ["zh-CN", "en"] as const)
	for (const width of [340, 720])
		for (const expanded of [false, true])
			CASES.push({ width, expanded, scheme: width === 720 ? "light" : "dark", locale });
CASES.push({ width: 720, expanded: false, scheme: "light", ...ENLARGED });
CASES.push({ width: 360, expanded: true, scheme: "dark", ...ENLARGED });

for (const options of CASES) {
	const name = `${options.locale ?? "zh-CN"} ${options.width}px ${options.expanded ? "unfolded" : "folded"} ${options.scheme}${options.fontScalePercent ? " enlarged" : ""}`;
	test(`team status rows: ${name}`, async () => {
		const cards = await run(options);
		const copy = COPY[options.locale ?? "zh-CN"];
		expect(cards.map((card) => card.kind)).toEqual([
			"team_status",
			"team_status",
			"team_status",
			"team_status",
		]);
		for (const card of cards) {
			// The measure pass is what is painted, with nothing past the box or the heading line.
			expect({ title: card.title, painted: card.painted }).toEqual({
				title: card.title,
				painted: card.measured,
			});
			expect(card.spill).toBeLessThanOrEqual(0.5);
			expect(card.slack).toBeLessThanOrEqual(1);
			expect(card.headOverflow).toBeLessThanOrEqual(0.5);
			expect(card.scrollWidth).toBeLessThanOrEqual(card.width);
			expect(card.title).toBe(copy.title);
			expect(card.expanded).toBe(options.expanded ? "true" : "false");
		}
		const [earlier, quiet, old, full] = cards;
		if (!earlier || !full || !quiet || !old) throw new Error("cards missing");
		expect(full.summary).toBe(copy.summary);
		expect(full.marked).toBe(copy.marked);
		// An earlier row: the same counts and box, its approvals not marked.
		expect(earlier.summary).toBe(copy.summary);
		expect(earlier.marked).toBe("");
		expect(earlier.measured).toBe(full.measured);
		expect(quiet.summary).toBe(copy.quiet);
		expect(quiet.marked).toBe("");
		// Written before the counts: the heading alone.
		expect(old.summary).toBe("");
		if (options.expanded) {
			// The text as the model got it, wrapped (never cut): every source line is there.
			for (const card of [full, old]) {
				expect(card.text.startsWith(copy.head)).toBe(true);
				expect(card.text.replace(/\s+/g, "")).toContain("server/lib/token.ts");
				expect(card.measured).toBeGreaterThan(full.headHeight * 10);
			}
			expect(full.measured).toBe(old.measured);
		} else {
			// One line each, the same height whatever the counts or the width.
			expect(new Set(cards.map((card) => card.measured)).size).toBe(1);
			for (const card of cards) {
				expect(card.text).toBe("");
				expect(card.measured).toBe(card.headHeight + 20);
			}
			// A phone cuts the counts at the end of the line; a desktop shows them all.
			if (options.width >= 720 && !options.fontScalePercent)
				expect(full.summaryTruncated).toBe(false);
			if (options.width < 400) expect(full.summaryTruncated).toBe(true);
		}
	});
}
