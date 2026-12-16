/**
 * The connection-lost banner in a real browser (`WSConnectionAlert.browser-fixture.tsx`):
 * its layout on phones and desktops, the reconnect button's feedback, closing it for one
 * outage, and stepping aside while the phone drawer is open.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type * as Fixture from "./WSConnectionAlert.browser-fixture";

const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
	if (!existsSync(executablePath)) throw new Error(`Chromium unavailable: ${executablePath}`);
	const bundle = await Bun.build({
		entrypoints: [new URL("./WSConnectionAlert.browser-fixture.tsx", import.meta.url).pathname],
		target: "browser",
		format: "esm",
		define: { "process.env.NODE_ENV": '"production"' },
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
					`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styles.map((s) => `<link rel="stylesheet" href="${s}">`).join("")}<style>html,body{margin:0}</style></head><body><div id="root"></div><script type="module">window.fixture=await import(${JSON.stringify(script)});</script></body></html>`,
					{ headers: { "content-type": "text/html" } },
				);
			const asset = assets.get(url.pathname);
			return asset ? new Response(asset) : new Response("Not found", { status: 404 });
		},
	});
	browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
}, 60_000);

afterAll(async () => {
	await browser?.close();
	server?.stop(true);
});

function call<T>(page: Page, fn: (f: typeof Fixture, ...args: never[]) => T, ...args: unknown[]) {
	return page.evaluate(
		`(${fn.toString()})(window.fixture, ...${JSON.stringify(args)})`,
	) as Promise<T>;
}

async function until(page: Page, what: string, fn: (f: typeof Fixture) => boolean) {
	try {
		await page.waitForFunction(`(${fn.toString()})(window.fixture)`, {
			timeout: 5_000,
			polling: 20,
		});
	} catch (error) {
		throw new Error(`until ${what}: ${String(error)}`);
	}
}

async function open(width: number, lang: string): Promise<Page> {
	const page = await browser.newPage();
	await page.setViewport({ width, height: 844 });
	await page.goto(`${server.url.origin}/?lang=${lang}`);
	await page.waitForFunction(() => (window as unknown as { fixture?: unknown }).fixture);
	return page;
}

for (const width of [320, 390, 1440]) {
	for (const lang of ["en", "zh-CN"]) {
		test(`${width}px ${lang}: one tidy row with reachable reconnect and close buttons`, async () => {
			const page = await open(width, lang);
			try {
				await call(page, (f) => f.setConnection("narrator", false));
				await until(page, "banner", (f) => f.banner() !== null);
				const banner = await call(page, (f) => f.banner());
				if (!banner) throw new Error("banner missing");
				const mobile = width < 768;
				expect(banner.mode).toBe(mobile ? "mobile" : "desktop");
				expect(banner.overflow).toBe(false);
				expect(banner.buttons.map((button) => button.reached)).toEqual([true, true]);
				expect(banner.right).toBeLessThanOrEqual(width);
				if (mobile) {
					// One compact line that starts right of the phone's menu button.
					expect(banner.left).toBeGreaterThanOrEqual(64);
					expect(banner.height).toBeLessThanOrEqual(44);
				} else {
					expect(banner.right - banner.left).toBeLessThanOrEqual(500);
					expect(Math.abs((banner.left + banner.right) / 2 - width / 2)).toBeLessThanOrEqual(1);
				}
			} finally {
				await page.close();
			}
		}, 20_000);
	}
}

test("reconnect asks only the lost connections, shows it is working, and the banner leaves once they are back", async () => {
	const page = await open(1440, "zh-CN");
	try {
		await call(page, (f) => {
			f.setConnection("narrator", false);
			f.setConnection("terminal", false);
			f.setConnection("other", true);
		});
		await until(page, "banner", (f) => f.banner() !== null);
		await page.click("[data-ws-connection-alert] .mantine-Button-root");
		expect(await call(page, (f) => f.reconnectRequests())).toEqual(["narrator", "terminal"]);
		await until(page, "busy", (f) => f.banner()?.buttons[0]?.busy === true);
		expect((await call(page, (f) => f.banner()))?.text).toContain("正在重连");

		// One connection back is not enough; the banner stays until both are.
		await call(page, (f) => f.setConnection("narrator", true));
		expect(await call(page, (f) => f.banner())).not.toBeNull();
		await call(page, (f) => f.setConnection("terminal", true));
		await until(page, "gone", (f) => f.banner() === null);
	} finally {
		await page.close();
	}
}, 20_000);

test("a failed reconnect stops spinning so the button can be pressed again", async () => {
	const page = await open(1440, "en");
	try {
		await call(page, (f) => f.setConnection("narrator", false));
		await until(page, "banner", (f) => f.banner() !== null);
		await page.click("[data-ws-connection-alert] .mantine-Button-root");
		await until(page, "busy", (f) => f.banner()?.buttons[0]?.busy === true);
		// WS_RECONNECT_FEEDBACK_MS is 5s.
		await page.waitForFunction(
			() =>
				!document
					.querySelector("[data-ws-connection-alert] .mantine-Button-root")
					?.hasAttribute("data-loading"),
			{ timeout: 8_000, polling: 100 },
		);
		expect((await call(page, (f) => f.banner()))?.text).toContain("Real-time connection lost");
	} finally {
		await page.close();
	}
}, 20_000);

test("closing hides the banner for this outage only", async () => {
	const page = await open(390, "zh-CN");
	try {
		await call(page, (f) => f.setConnection("narrator", false));
		await until(page, "banner", (f) => f.banner() !== null);
		await page.click("[data-ws-connection-alert] .mantine-Alert-closeButton");
		await until(page, "closed", (f) => f.banner() === null);

		// Still the same outage: another connection dropping does not bring it back.
		await call(page, (f) => f.setConnection("terminal", false));
		expect(await call(page, (f) => f.banner())).toBeNull();

		// Everything recovers, then a new outage starts: the banner is back.
		await call(page, (f) => {
			f.setConnection("narrator", true);
			f.dropConnection("terminal");
		});
		await call(page, (f) => f.setConnection("narrator", false));
		await until(page, "back", (f) => f.banner() !== null);
	} finally {
		await page.close();
	}
}, 20_000);

test("on a phone the banner steps aside while the navigation drawer is open", async () => {
	const page = await open(390, "zh-CN");
	try {
		await call(page, (f) => f.setConnection("narrator", false));
		await until(page, "banner", (f) => f.banner() !== null);
		await call(page, (f) => f.setNavOpened(true));
		await until(page, "hidden", (f) => f.banner() === null);
		await call(page, (f) => f.setNavOpened(false));
		await until(page, "shown", (f) => f.banner() !== null);
	} finally {
		await page.close();
	}
}, 20_000);
