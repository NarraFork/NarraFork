import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { type ContextComposition, groupContextSegments } from "@shared/context-composition";
import { type Browser, launch } from "puppeteer-core";

async function chromePath() {
	if (process.env.PUPPETEER_EXECUTABLE_PATH) return process.env.PUPPETEER_EXECUTABLE_PATH;
	const cache = process.env.PUPPETEER_CACHE_DIR ?? join(homedir(), ".cache", "puppeteer");
	if (existsSync(cache)) {
		for await (const path of new Bun.Glob("chrome/*/**/chrome").scan({
			cwd: cache,
			absolute: true,
		}))
			return path;
	}
	return ["/usr/bin/chromium", "/usr/bin/google-chrome"].find(existsSync);
}
const chrome = await chromePath();
const totalChars = 1_200_000;
const quarter = totalChars / 4;
const segments = [
	{ category: "system" as const, chars: quarter },
	{ category: "user" as const, chars: quarter },
	{
		category: "toolDefinition" as const,
		chars: quarter,
		tools: [
			...Array.from({ length: 10 }, (_, i) => ({ name: `Tool${i}`, chars: quarter / 20 })),
			{ name: "Read", chars: quarter / 2 },
		],
	},
	{ category: "user" as const, chars: quarter - 42 },
	{ category: "toolCall" as const, chars: 42, tools: [{ name: "Glob", chars: 42 }] },
];
const data: ContextComposition = {
	generation: "fixture",
	segments,
	totals: groupContextSegments(segments),
	totalChars,
	nextCursor: null,
	pending: false,
	usage: {
		requestId: "fixture-request",
		startedAt: "2026-01-01",
		source: "upstream",
		percentage: 40,
		contextWindow: 1_000_000,
		occupiedTokens: 400_000,
		inputCharacters: { totalChars, systemChars: quarter, toolsChars: quarter },
		composition: {
			generation: "fixture",
			revision: "1",
			pageCount: 1,
			totalChars,
			totals: groupContextSegments(segments),
		},
	},
};
(chrome ? test : test.skip)(
	"真实浏览器：一次点开圆环即可查看，菜单内切换刷新不关闭且无独立弹窗",
	async () => {
		const build = await Bun.build({
			entrypoints: [join(import.meta.dir, "ContextCompositionMenu.browser-fixture.tsx")],
			target: "browser",
			minify: true,
			define: { "process.env.NODE_ENV": '"production"' },
		});
		if (!build.success) throw new Error(build.logs.map(String).join("\n").slice(0, 8000));
		if (build.outputs.reduce((bytes, output) => bytes + output.size, 0) > 16 * 1024 * 1024)
			throw new Error("Fixture bundle exceeds budget");
		const assets = new Map(build.outputs.map((output) => [`/${basename(output.path)}`, output]));
		const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${[
			...assets.keys(),
		]
			.filter((path) => path.endsWith(".css"))
			.map((path) => `<link rel="stylesheet" href="${path}">`)
			.join("")}</head><body style="margin:0"><div id="root"></div>${build.outputs
			.filter((output) => output.kind === "entry-point" && output.path.endsWith(".js"))
			.map((output) => `<script type="module" src="/${basename(output.path)}"></script>`)
			.join("")}</body></html>`;
		let requests = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			maxRequestBodySize: 1024,
			fetch(request) {
				if (request.method !== "GET") return new Response(null, { status: 405 });
				const path = new URL(request.url).pathname;
				if (path === "/") return new Response(html, { headers: { "content-type": "text/html" } });
				if (path === "/api/narrators/fixture/context-composition") {
					requests++;
					return Response.json(data);
				}
				const asset = assets.get(path);
				return asset ? new Response(asset) : new Response(null, { status: 404 });
			},
		});
		let browser: Browser | undefined;
		try {
			browser = await launch({
				executablePath: chrome,
				headless: true,
				args: ["--no-sandbox", "--disable-dev-shm-usage"],
				timeout: 15000,
			});
			const page = await browser.newPage();
			await page.emulateCPUThrottling(4);
			for (const language of ["zh-CN", "en"]) {
				for (const [width, height] of [
					[360, 800],
					[360, 480],
					[1100, 800],
				]) {
					await page.setViewport({ width, height });
					const before = requests;
					await page.goto(`http://127.0.0.1:${server.port}/?lang=${language}`, { timeout: 15000 });
					await page.waitForSelector('[data-testid="context-ring"]', { visible: true });
					expect(requests).toBe(before);
					await page.click('[data-testid="context-ring"]');
					await page.waitForSelector('[data-testid="context-composition-bar"]', {
						visible: true,
						timeout: 5000,
					});
					// Loaded content resizes the popup; Floating UI repositions it asynchronously.
					// A visible bar alone does not mean the opening transition/position has settled.
					await page.waitForFunction(
						() => {
							const popup = document.querySelector('[data-testid="context-composition-menu"]');
							if (
								!popup ||
								popup.getAnimations().some((animation) => animation.playState === "running")
							)
								return false;
							const bounds = popup.getBoundingClientRect();
							return (
								bounds.left >= 0 &&
								bounds.right <= innerWidth &&
								bounds.top >= 0 &&
								bounds.bottom <= innerHeight
							);
						},
						{ timeout: 5000 },
					);
					const layout = await page.evaluate(() => {
						const bar = document.querySelector('[data-testid="context-composition-bar"]');
						if (!bar) throw new Error("Missing character bar");
						const bounds = bar.getBoundingClientRect();
						const popup = document
							.querySelector('[data-testid="context-composition-menu"]')
							?.getBoundingClientRect();
						return {
							noDialog: !document.querySelector('[role="dialog"]'),
							popupContained: Boolean(
								popup &&
								popup.left >= 0 &&
								popup.right <= innerWidth &&
								popup.top >= 0 &&
								popup.bottom <= innerHeight,
							),
							count: bar.querySelectorAll("button").length,
							width: bounds.width,
							contained: bounds.left >= 0 && bounds.right <= innerWidth,
							filled:
								Array.from(bar.querySelectorAll("button")).reduce(
									(total, button) => total + button.getBoundingClientRect().width,
									0,
								) / bounds.width,
							noThreshold: !document.querySelector('[data-testid="context-composition-threshold"]'),
							headerTokens: document.querySelector('[data-testid="context-composition-total"]')
								?.textContent,
							firstTokens: bar.querySelector("button")?.getAttribute("aria-label"),
							oneWave: document.body.innerText.match(/~/g)?.length === 1,
							noCharacters: !/(字符|characters)/i.test(document.body.innerText),
							noDisclaimer: !/(估算|不完整|免责声明|estimated|incomplete|tokens)/i.test(
								document.body.innerText,
							),
						};
					});
					expect(layout.count).toBe(4);
					expect(layout.width).toBeGreaterThan(200);
					expect(layout.contained).toBe(true);
					expect(layout.noDialog).toBe(true);
					expect(layout.popupContained).toBe(true);
					expect(layout.filled).toBeCloseTo(1, 2);
					expect(layout.noThreshold).toBe(true);
					expect(layout.noDisclaimer).toBe(true);
					expect(layout.noCharacters).toBe(true);
					expect(layout.oneWave).toBe(true);
					expect(layout.headerTokens).toBe("~400K");
					expect(layout.firstTokens).toContain("≈100K · 25.0%");
					const sequenceId = await page.$eval('input[value="sequence"]', (input) => input.id);
					await page.click(`label[for="${sequenceId}"]`);
					await page.waitForFunction(
						() =>
							document.querySelectorAll('[data-testid="context-composition-bar"] button').length ===
							5,
					);
					await page.focus('[data-testid="context-composition-bar"] button');
					await page.keyboard.press("Enter");
					await page.waitForSelector('[role="status"]', { visible: true, timeout: 5000 });
					const selection = await page.$eval('[role="status"]', (node) => node.textContent);
					expect(selection).toContain("≈100K · 25.0%");
					expect(selection).not.toContain(
						language === "zh-CN" ? "并非各分类的实测 token" : "not measured per category",
					);
					await page.waitForSelector('[data-testid="context-composition-menu"]', { visible: true });
					await page.waitForFunction(
						() =>
							!(
								document.querySelector(
									'[data-testid="context-composition-refresh"]',
								) as HTMLButtonElement
							)?.disabled,
					);
					const [refreshResponse] = await Promise.all([
						page.waitForResponse(
							(response) =>
								new URL(response.url()).pathname === "/api/narrators/fixture/context-composition",
						),
						page.click('[data-testid="context-composition-refresh"]'),
					]);
					expect(refreshResponse.status()).toBe(200);
					await page.waitForSelector('[data-testid="context-composition-menu"]', { visible: true });
					await page.waitForFunction(
						() =>
							document.querySelectorAll('[data-testid="context-composition-bar"] button').length ===
								5 &&
							!!document.querySelector('[data-testid="context-composition-refresh"]') &&
							!(
								document.querySelector(
									'[data-testid="context-composition-refresh"]',
								) as HTMLButtonElement
							)?.disabled,
					);
					expect(requests).toBe(before + 2);
					for (const [tokens, percentage, source, label] of [
						[926_000, 92.6, "upstream", "~926K"],
						[510_800, 51.08, "usage", "~510.8K"],
						[400_000, 40, "estimate", "~400K"],
					] as const) {
						await page.evaluate(
							(usage) =>
								window.dispatchEvent(new CustomEvent("fixture-context", { detail: usage })),
							{
								...data.usage,
								source,
								occupiedTokens: tokens,
								percentage,
							},
						);
						await page.waitForFunction(
							(value) =>
								document.querySelector('[data-testid="context-composition-total"]')?.textContent ===
								value,
							{},
							label,
						);
						const compositionBar = await page.$eval(
							'[data-testid="context-composition-bar"]',
							(bar) => {
								const buttons = Array.from(bar.querySelectorAll("button"));
								const width = bar.getBoundingClientRect().width;
								return {
									firstTokens: buttons[0]?.getAttribute("aria-label"),
									firstWidth: (buttons[0]?.getBoundingClientRect().width ?? 0) / width,
									filled:
										buttons.reduce(
											(total, button) => total + button.getBoundingClientRect().width,
											0,
										) / width,
									background: getComputedStyle(bar).backgroundColor,
									noMore: !bar.querySelector('[data-testid="context-composition-more"]'),
								};
							},
						);
						expect(compositionBar.firstTokens).toContain(
							source === "upstream"
								? "≈231.5K · 25.0%"
								: source === "usage"
									? "≈127.7K · 25.0%"
									: "≈100K · 25.0%",
						);
						expect(compositionBar.firstWidth).toBeCloseTo(0.25, 3);
						expect(compositionBar.filled).toBeCloseTo(1, 3);
						expect(compositionBar.background).not.toBe("rgba(0, 0, 0, 0)");
						expect(compositionBar.noMore).toBe(true);
						expect(await page.evaluate(() => document.body.innerText.match(/~/g)?.length)).toBe(1);
					}
					await page.waitForSelector('[data-testid="context-composition-menu"]', { visible: true });
					await page.click('[data-testid="context-composition-bar"] button[aria-expanded]');
					await page.waitForSelector('[role="region"] tbody tr', { visible: true, timeout: 5000 });
					const detail = await page.$eval('[role="region"]', (region) => ({
						first: Array.from(
							region.querySelectorAll("tbody tr:first-child > *"),
							(cell) => cell.textContent,
						),
						scrollable: region.scrollHeight > region.clientHeight,
						fits: region.scrollWidth <= region.clientWidth,
					}));
					expect(detail.first).toEqual(["Read", "≈50K", "50.0%", "12.5%"]);
					expect(detail.scrollable).toBe(true);
					expect(detail.fits).toBe(true);
					// A 42-character call is narrower than one screen pixel. Native selection must
					// target the same original segment as the bar, even when Chromium rounds it away.
					const picker = '[data-testid="context-composition-panel"] select';
					expect(
						await page.$eval(picker, (node) => node.getBoundingClientRect().height),
					).toBeGreaterThanOrEqual(44);
					expect(await page.$eval(picker, (node) => node.value)).toBe("2");
					const tiny = '[data-testid="context-composition-bar"] button:last-child';
					expect(await page.$eval(tiny, (node) => node.getBoundingClientRect().width)).toBeLessThan(
						1,
					);
					// select() dispatches events without moving focus or the pointer. Leave the
					// segment's tooltip before testing Escape on the menu, as a user would.
					await page.mouse.move(0, 0);
					await page.focus(picker);
					await page.select(picker, "4");
					await page.waitForSelector('[role="tooltip"]', { hidden: true, timeout: 5000 });
					await page.waitForSelector(`${tiny}[aria-expanded="true"]`, { timeout: 5000 });
					expect(
						await page.$eval("tbody tr", (node) =>
							Array.from(node.children, (cell) => cell.textContent),
						),
					).toEqual(["Glob", "≈14", "100.0%", "<0.01%"]);
					expect(requests).toBe(before + 2);
					await page.keyboard.press("Escape");
					await page.waitForSelector('[data-testid="context-composition-menu"]', { hidden: true });
					const [reopenResponse] = await Promise.all([
						page.waitForResponse(
							(response) =>
								new URL(response.url()).pathname === "/api/narrators/fixture/context-composition",
						),
						page.click('[data-testid="context-ring"]'),
					]);
					expect(reopenResponse.status()).toBe(200);
					await page.waitForSelector('[data-testid="context-composition-bar"]', { visible: true });
					await page.waitForFunction(
						() =>
							!(
								document.querySelector(
									'[data-testid="context-composition-refresh"]',
								) as HTMLButtonElement
							)?.disabled,
					);
					await page.click('[data-testid="compact-action"]');
					await page.waitForSelector('[data-testid="context-composition-menu"]', { hidden: true });
					expect(await page.evaluate(() => document.body.dataset.compactClicked)).toBe("yes");
				}
			}
			expect(requests).toBe(18);
		} finally {
			await browser?.close();
			server.stop(true);
		}
	},
	60000,
);
