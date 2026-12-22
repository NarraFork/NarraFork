import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { type Browser, launch } from "puppeteer-core";
import narratorEn from "../../locales/en/narrator.json";

async function chromePath() {
	const configured = process.env.NF_TEST_CHROMIUM_PATH ?? process.env.PUPPETEER_EXECUTABLE_PATH;
	if (configured) return configured;
	const cache = process.env.PUPPETEER_CACHE_DIR ?? join(homedir(), ".cache", "puppeteer");
	if (existsSync(cache)) {
		for await (const path of new Bun.Glob("chrome/*/**/chrome").scan({
			cwd: cache,
			absolute: true,
		}))
			return path;
	}
	return ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find(
		existsSync,
	);
}
const chrome = await chromePath();
if (!chrome) console.warn("SKIP notification focus regression: Chrome is unavailable");

(chrome ? test : test.skip)(
	"notification focus, drafts, layered navigation and accidental repeat clicks in Chrome",
	async () => {
		const build = await Bun.build({
			entrypoints: [join(import.meta.dir, "NotificationCenter.browser-fixture.tsx")],
			target: "browser",
			minify: true,
			define: { "process.env.NODE_ENV": '"production"' },
		});
		if (!build.success) throw new Error(build.logs.map(String).join("\n").slice(0, 8_000));
		if (build.outputs.reduce((bytes, output) => bytes + output.size, 0) > 32 * 1024 * 1024)
			throw new Error("Notification fixture exceeds 32MiB");
		const assets = new Map(build.outputs.map((output) => [`/${basename(output.path)}`, output]));
		const html = `<!doctype html><html><head>${build.outputs
			.filter((output) => output.path.endsWith(".css"))
			.map((output) => `<link rel="stylesheet" href="/${basename(output.path)}">`)
			.join("")}</head><body><div id="root"></div>${build.outputs
			.filter((output) => output.kind === "entry-point" && output.path.endsWith(".js"))
			.map((output) => `<script type="module" src="/${basename(output.path)}"></script>`)
			.join("")}</body></html>`;
		// Isolated loopback fixture: never touch the running application or user data.
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			maxRequestBodySize: 1024,
			fetch(request) {
				if (request.method !== "GET") return new Response(null, { status: 405 });
				const path = new URL(request.url).pathname;
				if (path === "/" || path === "/session")
					return new Response(html, { headers: { "content-type": "text/html" } });
				return new Response(assets.get(path) ?? null, { status: assets.has(path) ? 200 : 404 });
			},
		});
		let browser: Browser | undefined;
		try {
			browser = await launch({
				executablePath: chrome,
				headless: true,
				args: ["--no-sandbox", "--disable-dev-shm-usage"],
				timeout: 15_000,
			});
			const page = await browser.newPage();
			page.setDefaultTimeout(5_000);
			const origin = `http://127.0.0.1:${server.port}`;
			await page.setViewport({ width: 390, height: 844 });
			for (const scheme of ["light", "dark"]) {
				await page.goto(`${origin}/session`);
				await page.evaluate(
					(value) => localStorage.setItem("mantine-color-scheme-value", value),
					scheme,
				);
				for (const path of ["/session", "/"]) {
					await page.goto(origin + path + (scheme === "dark" ? "?lang=zh-CN" : ""));
					await page.locator("[data-handle-canvas]").wait();
					await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)));
					if (path === "/") {
						expect(await page.$('[data-task-filters],input[type="search"]')).toBeNull();
						const positions = await page.$$eval("[data-attention-id]", (rows) =>
							rows.map((row) => row.getBoundingClientRect().bottom),
						);
						expect(positions).toHaveLength(4);
						expect(Math.max(...positions)).toBeLessThan(440);
						await page.locator("[data-task-filter-toggle]").click();
						const filters = await page.$$eval("[data-task-filters] button", (buttons) =>
							buttons.map((button) => ({
								height: button.getBoundingClientRect().height,
								top: button.getBoundingClientRect().top,
								clipped: [...button.querySelectorAll("span")].some(
									(span) => span.scrollWidth > span.clientWidth,
								),
							})),
						);
						expect(filters).toHaveLength(6);
						expect(new Set(filters.map((filter) => filter.top)).size).toBe(2);
						expect(filters.every(({ height, clipped }) => height >= 36 && !clipped)).toBe(true);
						await page.locator("[data-task-filter-toggle]").click();
						expect(await page.$("[data-task-filters]")).toBeNull();
					}
					expect(
						await page.evaluate(() => document.documentElement.dataset.mantineColorScheme),
					).toBe(scheme);
					expect(
						await page.evaluate(() => {
							const root = document.querySelector('[role="dialog"], [data-session-questions]');
							const button = document.querySelector("[data-handle-canvas]");
							return (
								!!root &&
								!!button &&
								root.scrollWidth <= root.clientWidth &&
								button.getBoundingClientRect().right <= innerWidth
							);
						}),
					).toBe(true);
				}
			}
			// A lone item has no disclosure. The title is itself the answer target, even on narrow screens.
			await page.setViewport({ width: 280, height: 640 });
			await page.goto(`${origin}/session?ordinary&lang=zh-CN`);
			const question = "[data-session-question]";
			await page.locator(`${question} button`).wait();
			expect(await page.$(`${question} [aria-expanded], [role=dialog]`)).toBeNull();
			expect(await page.$$eval(`${question} button`, (nodes) => nodes.length)).toBe(1);
			await page.click(`${question} [title]`);
			await page.locator('[role="dialog"] input[type="radio"][value="A"]').wait();

			// Only a real list has a disclosure; closing it keeps the first answer usable.
			await page.goto(`${origin}/session?ordinary&long`);
			const toggle = `${question} [aria-expanded]`;
			const trayHeight = () => page.$eval("[data-session-questions]", (tray) => tray.clientHeight);
			await page.locator(`${question} [title="Extra question 0"]`).wait();
			const expandedHeight = await trayHeight();
			await page.click(toggle);
			await page.waitForSelector(`${question} [title="Extra question 0"]`, { hidden: true });
			expect(await trayHeight()).toBeLessThan(expandedHeight);
			expect(await page.$$eval(question, (rows) => rows.length)).toBe(1);
			await page.click(toggle);
			await page.locator(`${question} [title="Extra question 0"]`).wait();
			expect(await trayHeight()).toBeGreaterThan(32);
			await page.click(toggle);
			await page.click(`${question} [title="Browser question"]`);
			await page.locator('[role="dialog"] input[type="radio"][value="A"]').wait();
			await page.setViewport({ width: 390, height: 844 });
			await page.goto(`${origin}/?long`);
			await page.locator('[data-attention-id="question:extra-25"]').wait();
			const dialog = '[role="dialog"]';
			expect(
				await page.$eval(dialog, (drawer) => {
					drawer.scrollTop = drawer.scrollHeight;
					return drawer.scrollTop;
				}),
			).toBeGreaterThan(500);
			await page.locator("[data-task-filter-toggle]").click();
			expect(await page.$eval(dialog, (drawer) => drawer.scrollTop)).toBe(0);
			expect(
				await page.$eval(
					"[data-task-filters] select",
					(select) => document.activeElement === select,
				),
			).toBe(true);
			await page.keyboard.press("Escape");
			expect(await page.$("[data-task-filters]")).toBeNull();
			expect(
				await page.$eval(
					"[data-task-filter-toggle]",
					(toggle) => document.activeElement === toggle,
				),
			).toBe(true);
			await page.locator("[data-task-search]").click();
			await page.keyboard.press("Escape");
			expect(
				await page.$eval("[data-task-search]", (toggle) => document.activeElement === toggle),
			).toBe(true);
			expect(await page.evaluate(() => window.__notificationFixture.closed)).toBe(0);
			for (const [route, expected] of [
				["?single&canvas", "[data-handle-canvas]"],
				["?single", '[role="tab"][aria-selected="true"]'],
			] as const) {
				await page.goto(`${origin}/${route}`);
				await page.locator("[data-attention-start]").click();
				await page.locator("[data-perm-button]").click();
				await page.waitForFunction(
					() =>
						window.__notificationFixture.approvals.length === 1 &&
						!document.querySelector("[data-attention-id]"),
				);
				await page.keyboard.press("Escape");
				await page.waitForFunction(
					(selector) => document.activeElement?.matches(selector),
					{},
					expected,
				);
				await page.keyboard.press("Escape");
				expect(await page.evaluate(() => window.__notificationFixture.closed)).toBe(1);
			}
			await page.setViewport({ width: 1440, height: 900 });
			await page.goto(origin, { timeout: 15_000 });
			await page.locator("[data-task-search]").click();
			await page.locator('input[type="search"]').fill("Browser owner");
			await page.locator("[data-attention-start]").click();
			await page.waitForSelector('input[type="radio"]');
			const labels = (selector: string) =>
				page.$$eval(selector, (nodes) => nodes.map((node) => node.textContent?.trim()));
			expect(await labels("fieldset button")).toEqual([
				narratorEn.submitAnswer,
				narratorEn.moreActions,
			]);
			await page.locator('fieldset [aria-haspopup="menu"]').click();
			await page.waitForSelector('[role="menuitem"]');
			expect(await labels('[role="menuitem"]')).toEqual([
				narratorEn.asyncQuestionDismiss,
				narratorEn.asyncQuestionIgnore,
			]);
			await page.keyboard.press("Escape");
			await page.waitForSelector('[role="menuitem"]', { hidden: true });
			expect(await page.$("[data-attention-round]")).not.toBeNull();
			await page.evaluate(() => window.__notificationFixture.refresh());
			await page.waitForFunction(() => window.__notificationFixture.fetching());
			expect(await page.$eval("fieldset", (node) => node.disabled)).toBe(false);
			await page.locator('input[type="radio"][value="A"]').click();
			expect(
				await page.$eval('input[value="A"]', (input) => (input as HTMLInputElement).checked),
			).toBe(true);
			await page.locator('input[type="radio"][value="B"]').click();
			expect(
				await page.$eval('input[value="B"]', (input) => (input as HTMLInputElement).checked),
			).toBe(true);
			await page.locator("textarea").click();
			await page.keyboard.type("Half an answer");
			await page.evaluate(() => window.__notificationFixture.finish());
			await page.waitForFunction(() => !window.__notificationFixture.fetching());
			expect(await page.$eval("textarea", (input) => document.activeElement === input)).toBe(true);
			// A second refresh starts while typing, not only before focusing the form.
			await page.evaluate(() => window.__notificationFixture.refresh());
			await page.waitForFunction(() => window.__notificationFixture.fetching());
			await page.keyboard.type(" and the rest");
			expect(
				await page.$eval("textarea", (input) => ({
					focused: document.activeElement === input,
					value: input.value,
				})),
			).toEqual({ focused: true, value: "Half an answer and the rest" });
			await page.evaluate(() => window.__notificationFixture.finish());
			await page.waitForFunction(() => !window.__notificationFixture.fetching());
			await page.keyboard.press("Escape");
			await page.waitForSelector("[data-attention-start]");
			expect(
				await page.$eval('input[type="search"]', (input) => (input as HTMLInputElement).value),
			).toBe("Browser owner");
			expect(
				await page.$eval("[data-attention-start]", (button) => document.activeElement === button),
			).toBe(true);
			expect(await page.evaluate(() => window.__notificationFixture.closed)).toBe(0);
			await page.setViewport({ width: 390, height: 650 });
			await page.locator("[data-attention-start]").click();
			await page.waitForSelector("textarea");
			expect(await page.$eval("textarea", (input) => input.value)).toBe(
				"Half an answer and the rest",
			);
			expect(
				await page.$eval('[role="dialog"]', (drawer) => drawer.scrollWidth <= drawer.clientWidth),
			).toBe(true);
			await page.evaluate(() => window.__notificationFixture.back());
			await page.waitForSelector("[data-attention-start]");
			expect(await page.evaluate(() => window.__notificationFixture.closed)).toBe(0);
			// Use Chrome: linkedom runs React's delegated bubble listener before capture.
			await page.locator('input[type="search"]').fill("Approvals");
			await page.locator('[data-attention-start="approvals"]').click();
			await page.waitForSelector('[data-testid="permission-feedback"]');
			const blocked = await page.evaluate(async () => {
				const allow = (id: string) =>
					[
						...document.querySelectorAll<HTMLButtonElement>(
							`[data-attention-id="permission:${id}"] fieldset button`,
						),
					].find((button) => button.textContent?.trim() === "Allow");
				const first = allow("first");
				if (!first) throw new Error("Missing approval button");
				return new Promise<boolean>((resolve, reject) => {
					const timer = setTimeout(() => {
						observer.disconnect();
						reject(new Error("Missing next card"));
					}, 3000);
					const observer = new MutationObserver(() => {
						const next = allow("second");
						if (!next) return;
						observer.disconnect();
						clearTimeout(timer);
						resolve(
							!next.dispatchEvent(
								new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
							),
						);
					});
					observer.observe(document.body, { childList: true, subtree: true });
					first.click();
				});
			});
			expect(blocked).toBe(true);
			expect(await page.evaluate(() => window.__notificationFixture.approvals)).toEqual(["first"]);
			await page.evaluate(() => window.__notificationFixture.back());
			await page.waitForSelector('[data-attention-start="approvals"]');
			await page.evaluate(() => window.__notificationFixture.back());
			await page.waitForFunction(() => window.__notificationFixture.closed === 1);
		} finally {
			await browser?.close();
			await server.stop(true);
		}
	},
	30_000,
);
