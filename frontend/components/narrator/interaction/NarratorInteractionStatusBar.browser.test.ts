import { afterAll, beforeAll, expect, test } from "bun:test";
import { basename } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type { StatusBarFixtureOptions } from "./NarratorInteractionStatusBar.browser-fixture";

let server: ReturnType<typeof Bun.serve>;
let browser: Browser;

const agent = { defaultModel: "relay:gpt-5.5", summaryModel: "relay:gpt-5.5" };
const providers = [{ id: "a", prefix: "relay", name: "nugjp1-long-relay-name" }];

function api(path: string) {
	switch (path) {
		case "/api/settings/runtime":
			return { revision: 1, agent };
		case "/api/settings":
			return { agent, openaiProviders: providers, openaiModelsGrouped: [] };
		case "/api/model-catalog/auto":
			return { library: { revision: "first", canUndo: false, models: [] }, models: [] };
		case "/api/model-catalog/models":
			return { models: [], revision: 1 };
		case "/api/auth/me":
			return { id: "tester", username: "tester", role: "admin" };
		case "/api/quota-snapshots":
			return { entries: [] };
		default:
			return {};
	}
}

beforeAll(async () => {
	const bundle = await Bun.build({
		entrypoints: [
			new URL("./NarratorInteractionStatusBar.browser-fixture.tsx", import.meta.url).pathname,
		],
		target: "browser",
		format: "esm",
		minify: true,
		define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n").slice(0, 8_000));
	const files = new Map(bundle.outputs.map((file) => [`/${basename(file.path)}`, file]));
	const css = [...files.keys()]
		.filter((path) => path.endsWith(".css"))
		.map((path) => `<link rel="stylesheet" href="${path}">`)
		.join("");
	const entry = bundle.outputs.find(
		(file) => file.kind === "entry-point" && file.path.endsWith(".js"),
	);
	if (!css || !entry) throw new Error("Missing status bar fixture CSS or JS");
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 15,
		maxRequestBodySize: 64 * 1024,
		fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname === "/")
				return new Response(
					`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${css}<body style="margin:0"><div id="root"></div><script type="module" src="/${basename(entry.path)}"></script>`,
					{ headers: { "Content-Type": "text/html" } },
				);
			if (pathname.startsWith("/api/")) return Response.json(api(pathname));
			const file = files.get(pathname);
			return file ? new Response(file) : new Response(null, { status: 404 });
		},
	});
	const executablePath =
		process.env.NF_TEST_CHROMIUM_PATH ??
		process.env.PUPPETEER_EXECUTABLE_PATH ??
		Bun.which("chromium") ??
		Bun.which("google-chrome");
	if (!executablePath) throw new Error("Chromium unavailable; set NF_TEST_CHROMIUM_PATH");
	browser = await puppeteer.launch({
		executablePath,
		headless: true,
		args: ["--no-sandbox"],
		timeout: 15_000,
	});
}, 60_000);

afterAll(async () => {
	try {
		await browser?.close();
	} finally {
		server?.stop(true);
	}
});

async function open(viewport: { width: number; mobile?: boolean }) {
	const page = await browser.newPage();
	page.setDefaultTimeout(5000);
	page.on("pageerror", (err) => console.error(err));
	await page.setViewport({
		width: viewport.width,
		height: 800,
		isMobile: viewport.mobile,
		hasTouch: viewport.mobile,
	});
	await page.goto(server.url.origin);
	await page.waitForFunction(() => Boolean(window.__statusBarFixture));
	return page;
}

/** Apply options, then wait out the toolbar's coalesced measurement frames. */
async function apply(page: Page, options: Partial<StatusBarFixtureOptions>) {
	await page.evaluate((next) => window.__statusBarFixture?.setOptions(next), options);
	await page.evaluate(
		() =>
			new Promise<void>((resolve) => {
				let remaining = 4;
				const frame = () => (--remaining === 0 ? resolve() : requestAnimationFrame(frame));
				requestAnimationFrame(frame);
			}),
	);
}

/** Every painted control in the row, left to right, plus what the model trigger shows. */
function layout(page: Page) {
	return page.evaluate(() => {
		const row = document.querySelector('[data-testid="narrator-status-bar-content"]')!;
		const controls = [...row.querySelectorAll<HTMLElement>("button, select")]
			.filter((control) => {
				const { width } = control.getBoundingClientRect();
				return width > 0 && getComputedStyle(control).visibility !== "hidden";
			})
			.map((control) => {
				const { left, right, top, height } = control.getBoundingClientRect();
				const hit = document.elementFromPoint((left + right) / 2, top + height / 2);
				return {
					name: control.getAttribute("aria-label") ?? control.tagName,
					left,
					right,
					center: top + height / 2,
					uncovered: !!hit && (control.contains(hit) || hit.contains(control)),
				};
			})
			.sort((a, b) => a.left - b.left);
		const bounds = row.getBoundingClientRect();
		const trigger = [...row.querySelectorAll<HTMLElement>("[data-model-trigger]")].find(
			(node) => node.getBoundingClientRect().width > 0,
		)!;
		const elapsed = [...row.querySelectorAll<HTMLElement>("button")].find((node) =>
			/^1:2\d:\d\d,/.test(node.getAttribute("aria-label") ?? ""),
		)!.firstElementChild as HTMLElement;
		const fits = (node: HTMLElement) => node.scrollWidth <= node.clientWidth;
		return {
			row: {
				left: bounds.left,
				right: bounds.right,
				height: bounds.height,
				center: bounds.top + bounds.height / 2,
			},
			controls,
			text: trigger.textContent ?? "",
			triggerWidth: trigger.getBoundingClientRect().width,
			elapsedFits: fits(elapsed),
		};
	});
}

/** One centre line for the whole row: a control on the text baseline paints a few pixels off. */
function expectAligned(result: Awaited<ReturnType<typeof layout>>) {
	for (const control of result.controls)
		expect(
			Math.abs(control.center - result.row.center),
			`${control.name} ${JSON.stringify(result)}`,
		).toBeLessThanOrEqual(0.5);
}

function expectNoOverlap(result: Awaited<ReturnType<typeof layout>>) {
	const detail = JSON.stringify(result);
	expect(result.controls.length, detail).toBeGreaterThan(5);
	result.controls.forEach((control, index) => {
		const previous = index ? result.controls[index - 1]!.right : result.row.left;
		expect(control.left, `${control.name} ${detail}`).toBeGreaterThanOrEqual(previous - 0.5);
		expect(control.uncovered, `${control.name} ${detail}`).toBe(true);
	});
	expect(result.controls.at(-1)!.right, detail).toBeLessThanOrEqual(result.row.right + 0.5);
	expect(result.row.height, detail).toBe(30);
	expect(result.elapsedFits, detail).toBe(true);
}

test("a narrow split pane shows the model as one letter and keeps the usage ring clear", async () => {
	// A wide viewport on purpose: the pane, not the window, is what runs out of room.
	const page = await open({ width: 1200 });
	try {
		await apply(page, { compact: true });
		for (const target of ["relay:gpt-5.5", "relay:a-very-long-model-name-20261224-thinking"])
			for (const width of [280, 300, 340, 420, 600]) {
				await apply(page, { target, width });
				const result = await layout(page);
				expectNoOverlap(result);
				expectAligned(result);
				expect(result.text).toBe("D");
				expect(result.triggerWidth).toBe(22);
			}
	} finally {
		await page.close();
	}
}, 30_000);

test("right click on the letter still opens the quick actions", async () => {
	const page = await open({ width: 1200 });
	try {
		await apply(page, { compact: true, width: 340 });
		await page.click('[data-model-trigger="mobile"]', { button: "right" });
		await page.waitForSelector("[data-model-role-actions]", { visible: true });
	} finally {
		await page.close();
	}
}, 20_000);

test("phones show the letter and keep the usage ring clear", async () => {
	for (const width of [320, 360, 390, 430]) {
		const page = await open({ width, mobile: true });
		try {
			await apply(page, {});
			const result = await layout(page);
			expectNoOverlap(result);
			expectAligned(result);
			expect(result.text).toBe("D");
		} finally {
			await page.close();
		}
	}
}, 40_000);

test("the wide controls shrink the model picker instead of overlapping", async () => {
	const page = await open({ width: 1200 });
	try {
		await apply(page, { target: "relay:a-very-long-model-name-20261224-thinking" });
		for (const width of [640, 720, 1000]) {
			await apply(page, { width });
			const result = await layout(page);
			expectNoOverlap(result);
			expectAligned(result);
		}
	} finally {
		await page.close();
	}
}, 20_000);
