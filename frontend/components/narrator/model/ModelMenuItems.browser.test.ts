import { afterAll, beforeAll, expect, test } from "bun:test";
import { basename } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
const main = "[data-model-menu-scroll]";
const aside = "[data-model-menu-aside]";
const search = `${main} input`;
const row = '[data-model-option="auto:model-16"]';
const source = '[data-model-sources="auto:model-16"]';

beforeAll(async () => {
	const bundle = await Bun.build({
		entrypoints: [new URL("./ModelMenuItems.browser-fixture.tsx", import.meta.url).pathname],
		format: "esm",
		target: "browser",
		define: { "process.env.NODE_ENV": '"production"' },
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const files = new Map(bundle.outputs.map((file) => [`/${basename(file.path)}`, file]));
	const css = [...files.keys()].filter((path) => path.endsWith(".css"));
	const js = [...files.keys()].find((path) => path.endsWith(".js"));
	if (!css.length || !js) throw new Error("Model menu browser fixture missing CSS or JS");
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/")
				return new Response(
					`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">${css.map((path) => `<link rel="stylesheet" href="${path}">`).join("")}<div id="root"></div><script type="module" src="${js}"></script>`,
					{ headers: { "Content-Type": "text/html" } },
				);
			return files.has(path) ? new Response(files.get(path)) : new Response(null, { status: 404 });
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
		args: ["--no-sandbox"],
		headless: true,
		timeout: 15000,
	});
}, 60000);

afterAll(async () => {
	try {
		await browser?.close();
	} finally {
		server?.stop(true);
	}
});

async function start(width: number, hasTouch = false) {
	const page = await browser.newPage();
	page.setDefaultTimeout(4000);
	await page.setViewport({ width, height: 720, hasTouch });
	await page.evaluateOnNewDocument(() => localStorage.clear());
	await page.goto(server.url.origin);
	await page.waitForSelector("[data-trigger]");
	await page.click("[data-trigger]");
	await page.waitForSelector(search, { visible: true });
	await page.waitForFunction(
		(selector) => {
			const item = document.querySelector(selector)!;
			const { left, top, height } = item.getBoundingClientRect();
			return item.contains(document.elementFromPoint(left + 12, top + height / 2));
		},
		{},
		row,
	);
	// Headless Chromium reports hover:none: like a touch user, explicitly focus search.
	await page.click(search);
	return page;
}
const result = (page: Page) => page.$eval("output", (output) => output.textContent);

// Exercise the real Mantine dropdown: Escape, tab capture, scroll clipping, and the
// virtual keyboard cannot be validated with a detached row and synthetic geometry.
test("wide, right-aligned picker: model, source and quick menus have independent focus and bounds", async () => {
	const page = await start(1040);
	try {
		const before = await page.$eval(source, (item) => item.getBoundingClientRect().left);
		await page.hover(row);
		expect(await page.$eval(source, (item) => item.getBoundingClientRect().left)).toBe(before);
		await page.click(source);
		await page.waitForSelector(`${aside}[data-floating] [data-model-source]:focus`);
		const rect = await page.evaluate(
			({ main, aside }) => {
				const a = document.querySelector(main)!.getBoundingClientRect();
				const b = document.querySelector(aside)!.getBoundingClientRect();
				return {
					gap: b.left - a.right,
					margin: innerWidth - b.right,
					top: b.top,
					bottom: b.bottom,
				};
			},
			{ main, aside },
		);
		expect(rect.gap).toBeGreaterThan(4);
		expect(rect.margin).toBeGreaterThan(4);
		expect(rect.top).toBeGreaterThanOrEqual(0);
		expect(rect.bottom).toBeLessThanOrEqual(720);
		expect(await page.$$(`${aside} [data-routing-priority]`)).toHaveLength(1);
		await page.keyboard.down("Shift");
		await page.keyboard.press("F10");
		await page.keyboard.up("Shift");
		await page.waitForSelector('[data-model-role-actions="one:model-16"]');
		await page.keyboard.press("Escape");
		expect(await page.$("[data-model-role-actions]")).toBeNull();
		await page.keyboard.press("ArrowLeft");
		await page.waitForSelector(`${row}:focus`);
		await page.keyboard.press("ArrowRight");
		await page.waitForSelector(`${aside} [data-model-source]:focus`);
		await page.keyboard.press("Escape");
		await page.waitForSelector(`${row}:focus`);
		expect(await result(page)).toBe("");
		await page.keyboard.press("Enter");
		expect(await result(page)).toBe("use one:model-16");
	} finally {
		await page.close();
	}
}, 15000);

// Page zoom makes the visual viewport fractional. The side pane then asks for a fractional
// margin, which layout rounds: re-placing until it matched exactly froze the page for good.
test.each([1040 / 1.1, 1040.4])(
	"wide, right-aligned picker settles in a fractional viewport (%p)",
	async (width) => {
		const page = await browser.newPage();
		try {
			await page.setViewport({ width: Math.ceil(width), height: 720 });
			await page.evaluateOnNewDocument((width) => {
				localStorage.setItem(
					"narrafork_model_menu_layout",
					JSON.stringify({ providers: true, last: "one" }),
				);
				Object.defineProperty(window.visualViewport, "width", { get: () => width });
			}, width);
			await page.goto(server.url.origin);
			await page.waitForSelector("[data-trigger]");
			// A frozen page answers nothing, not even the click: fail here instead of hanging the run.
			const settled = page.click("[data-trigger]").then(async () => {
				await page.waitForSelector(`${aside}[data-floating]`);
				return page.evaluate(
					({ main, aside }) => ({
						gap:
							document.querySelector(aside)!.getBoundingClientRect().left -
							document.querySelector(main)!.getBoundingClientRect().right,
						right: document.querySelector(aside)!.getBoundingClientRect().right,
					}),
					{ main, aside },
				);
			});
			settled.catch(() => {});
			const rect = await Promise.race([settled, Bun.sleep(5000).then(() => "frozen" as const)]);
			if (rect === "frozen") throw new Error("The page froze while placing the side pane");
			expect(rect.gap).toBeGreaterThan(4);
			expect(rect.right).toBeLessThan(width);
		} finally {
			await page.close();
		}
	},
	15000,
);

test("narrow: preserve search and scroll, ignore IME confirmation and remember the provider", async () => {
	const page = await start(375);
	try {
		await page.keyboard.type("model-");
		await page.$eval(search, (input) => {
			input.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
			);
		});
		expect(await result(page)).toBe("");
		await page.$eval(source, (item) => item.scrollIntoView({ block: "center" }));
		const position = await page.$eval(main, (node) => node.scrollTop);
		expect(position).toBeGreaterThan(0);
		await page.click(source);
		await page.waitForSelector(`${aside} [data-model-source]:focus`);
		expect(await page.$(`${aside}[data-floating]`)).toBeNull();
		await page.keyboard.press("Escape");
		await page.waitForSelector(`${row}:focus`);
		expect(await page.$eval(main, (node) => node.scrollTop)).toBe(position);
		expect(await page.$eval(search, (node) => (node as HTMLInputElement).value)).toBe("model-");
		await page.click("[data-model-menu-mode]");
		await page.click('[data-provider="three"]');
		await page.waitForSelector('[data-model-menu-aside="three"]');
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("Enter");
		expect(await result(page)).toBe("use three:model-1");
		await page.click("[data-trigger]");
		await page.waitForSelector('[data-model-menu-aside="three"] [data-model-source]:focus');
		await page.keyboard.press("ArrowLeft");
		await page.waitForSelector('[data-provider="three"]:focus');
	} finally {
		await page.close();
	}
}, 15000);

test("search and keyboard navigation enter providers and return to filtered models", async () => {
	const page = await start(980);
	try {
		await page.click("[data-model-menu-mode]");
		await page.click(search);
		await page.keyboard.type("two:model-26");
		await page.keyboard.press("ArrowRight");
		await page.waitForSelector('[data-model-source="two:model-26"]:focus');
		await page.keyboard.press("ArrowLeft");
		await page.waitForSelector('[data-provider="two"]:focus');
		await page.click('[data-model-menu-mode="providers"]');
		await page.click(search);
		await page.keyboard.press("Enter");
		expect(await result(page)).toBe("use two:model-26");
	} finally {
		await page.close();
	}
}, 15000);

test("search highlights one enabled candidate for Enter, Down + Enter and Right, without role rows", async () => {
	const page = await start(960);
	try {
		for (const down of [false, true]) {
			await page.keyboard.type("gpt");
			expect(await page.$$(`${main} [data-role]`)).toHaveLength(0);
			const first = await page.$eval("[data-model-candidate]", (item) => ({
				value: item.getAttribute("data-model-option"),
				background: getComputedStyle(item.closest("[data-model-row]")!).backgroundColor,
			}));
			expect(first.value).toBe("auto:gpt-6-astra");
			expect(first.background).not.toBe("rgba(0, 0, 0, 0)");
			if (down) await page.keyboard.press("ArrowDown");
			await page.keyboard.press("ArrowRight");
			await page.waitForSelector(
				'[data-model-menu-aside="auto:gpt-6-astra"] [data-model-auto]:focus',
			);
			expect(await page.$("[data-model-reasons]")).toBeNull();
			await page.keyboard.press("Tab");
			await page.waitForSelector("[data-model-routing-info]:focus");
			await page.keyboard.press("Enter");
			const text = await page.$eval("[data-model-reasons]", (info) => info.textContent);
			expect(text).toContain("预计 Geek · 按优先级");
			expect(text).toContain("上次使用 · other · 沿用上次");
			await page.keyboard.press("Escape");
			expect(await page.$("[data-model-reasons]")).toBeNull();
			await page.keyboard.press("ArrowLeft");
			await page.click(search);
			if (down) await page.keyboard.press("ArrowDown");
			await page.keyboard.press("Enter");
			await page.waitForSelector(main, { hidden: true });
			expect(await result(page)).toBe("use auto:gpt-6-astra");
			if (!down) {
				await page.click("[data-trigger]");
				await page.waitForSelector(search, { visible: true });
				await page.click(search);
			}
		}
	} finally {
		await page.close();
	}
}, 15000);

test("Right stays on a fixed first result rather than jumping to a later model with sources", async () => {
	const page = await start(860);
	try {
		await page.keyboard.type("mixed");
		expect(
			await page.$eval("[data-model-candidate]", (item) => item.getAttribute("data-model-option")),
		).toBe("other:mixed-fixed");
		expect(await page.$('[data-model-sources="auto:mixed-logical"]')).not.toBeNull();
		await page.keyboard.press("ArrowRight");
		expect(await page.$(aside)).toBeNull();
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("ArrowRight");
		expect(await page.$(aside)).toBeNull();
		await page.keyboard.press("Enter");
		expect(await result(page)).toBe("use other:mixed-fixed");
	} finally {
		await page.close();
	}
}, 15000);

test("provider searches commit the shown fixed source, never the logical model's preferred provider", async () => {
	const page = await start(380, true);
	try {
		for (const query of ["nug2", "nug2 opus", "nug2:kiro:claude-opus-5-5"]) {
			if (query !== "nug2") {
				await page.click("[data-trigger]");
				await page.waitForSelector(search, { visible: true });
				await page.click(search);
			}
			await page.keyboard.type(query);
			expect(
				await page.$$eval(`${main} [data-menu-item]`, (rows) =>
					rows.map((item) => item.getAttribute("data-model-option")),
				),
			).toEqual(["nug2:kiro:claude-opus-5-5"]);
			expect(await page.$eval("[data-model-row]", (item) => item.textContent)).toContain(
				"nug2 · kiro",
			);
			await page.keyboard.press("ArrowRight");
			expect(await page.$(aside)).toBeNull();
			await page.keyboard.press("Enter");
			await page.waitForSelector(main, { hidden: true });
			expect(await result(page)).toBe("use nug2:kiro:claude-opus-5-5");
		}
	} finally {
		await page.close();
	}
}, 15000);

test("touch can inspect routing without committing; an unavailable result cannot be selected", async () => {
	const page = await start(390, true);
	try {
		await page.keyboard.type("gpt");
		await page.tap('[data-model-sources="auto:gpt-6-astra"]');
		await page.tap("[data-model-routing-info]");
		expect(await page.$eval("[data-model-reasons]", (node) => node.textContent)).toContain(
			"按优先级",
		);
		await page.tap("[data-model-routing-info]");
		await page.keyboard.press("Escape");
		await page.click(search);
		await page.keyboard.press("End");
		await page.keyboard.type("-unavailable");
		expect(await page.$("[data-model-candidate]")).toBeNull();
		await page.keyboard.press("ArrowRight");
		expect(await page.$(aside)).toBeNull();
		await page.keyboard.press("Enter");
		expect(await result(page)).toBe("");
		expect(await page.$(main)).not.toBeNull();
		await page.click('[data-model-option="auto:gpt-unavailable"]', { button: "right" });
		await page.waitForSelector('[data-quick="details"]');
		expect(await page.$('[data-quick="default"]')).toBeNull();
		expect(await page.$('[data-quick="summary"]')).toBeNull();
	} finally {
		await page.close();
	}
}, 15000);

test("a long press opens the same quick menu without committing the synthetic click", async () => {
	const page = await start(390, true);
	try {
		const point = await page.$eval(row, (item) => {
			const rect = item.getBoundingClientRect();
			return { x: rect.left + 35, y: rect.top + rect.height / 2 };
		});
		await page.touchscreen.touchStart(point.x, point.y);
		await page.waitForSelector('[data-model-role-actions="one:model-16"]');
		await page.touchscreen.touchEnd();
		expect(await result(page)).toBe("");
		await page.click("[data-quick=contextWindow]");
		expect(await result(page)).toBe("contextWindow one:model-16");
	} finally {
		await page.close();
	}
}, 15000);

test("editing a manual-only binding does not change the automatic global role", async () => {
	const page = await start(840);
	try {
		await page.keyboard.type("model-12");
		const target = '[data-model-option="auto:model-12"]';
		await page.click(target, { button: "right" });
		const scope = '[data-model-role-actions="auto:model-12"]';
		await page.waitForSelector(scope);
		await page.select(`${scope} select`, "three:model-12");
		await page.click("[data-quick=summary]");
		expect(await result(page)).toBe("summary auto:model-12");
		await page.click("[data-trigger]");
		await page.waitForSelector(search);
		await page.click(search);
		await page.keyboard.type("model-12");
		await page.hover(target);
		await page.click('[data-model-quick="auto:model-12"]');
		await page.select(`${scope} select`, "three:model-12");
		await page.click("[data-quick=reasoningLevels]");
		expect(await result(page)).toBe("reasoningLevels three:model-12");
	} finally {
		await page.close();
	}
}, 15000);
