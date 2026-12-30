/**
 * Real Chromium: drag over a message, press copy, paste, and get the author's characters.
 *
 * The rows wrap with the browser's own fonts, so the wraps fall where a reader sees them. The
 * unit cases (render/copy-fidelity.test.tsx) cover more sources and more cards; this one proves
 * that a real selection, the real clipboard and a real paste keep the text intact.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type * as Fixture from "./vlist-copy.browser-fixture";

type FixtureWindow = Window & { fixture: typeof Fixture };

let browser: Browser | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let page: Page;
const errors: string[] = [];

beforeAll(async () => {
	const executablePath = process.env.NF_TEST_CHROMIUM_PATH;
	if (!executablePath) throw new Error("需要通过 NF_TEST_CHROMIUM_PATH 指定可启动的 Chromium");
	if (!existsSync(executablePath)) throw new Error(`Chromium unavailable: ${executablePath}`);
	const bundle = await Bun.build({
		entrypoints: [join(import.meta.dir, "vlist-copy.browser-fixture.tsx")],
		target: "browser",
		format: "esm",
		splitting: true,
		define: { "process.env.NODE_ENV": '"production"' },
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const assets = new Map(bundle.outputs.map((output) => [`/${basename(output.path)}`, output]));
	const entry = bundle.outputs.find((output) => output.kind === "entry-point");
	if (!entry) throw new Error("vlist copy fixture entry missing");
	const css = [...assets.keys()].filter((path) => path.endsWith(".css"));
	const html = `<!doctype html><html><head><meta charset="utf-8">${css.map((path) => `<link rel="stylesheet" href="${path}">`).join("")}</head><body><div id="root"></div><script type="module">window.fixture=await import(${JSON.stringify(`/${basename(entry.path)}`)});</script></body></html>`;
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
	});
	page = await browser.newPage();
	page.setDefaultTimeout(10_000);
	page.on("pageerror", (error) => errors.push(String(error)));
	await page.setViewport({ width: 900, height: 1600, deviceScaleFactor: 1 });
	await page.goto(`http://127.0.0.1:${server.port}/`);
	await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture);
	await page.evaluate(async () => {
		await document.fonts.ready;
	});
}, 60_000);

afterAll(async () => {
	await browser?.close();
	server?.stop(true);
});

const WIDTH = 420;

async function render(rows: Fixture.FixtureRow[]) {
	await page.evaluate(
		(value, width) => (window as unknown as FixtureWindow).fixture.render(value, width),
		rows,
		WIDTH,
	);
}

/** Copy the current selection with the keyboard, then paste it into both editors. */
async function copyAndPaste() {
	const quote = await page.evaluate(() => (window as unknown as FixtureWindow).fixture.quote());
	await page.keyboard.down("Control");
	await page.keyboard.press("KeyC", { commands: ["Copy"] });
	await page.keyboard.up("Control");
	for (const id of ["#plain", "#rich"]) {
		await page.focus(id);
		await page.keyboard.down("Control");
		await page.keyboard.press("KeyV", { commands: ["Paste"] });
		await page.keyboard.up("Control");
	}
	const pasted = await page.evaluate(() => (window as unknown as FixtureWindow).fixture.pasted());
	expect(errors).toEqual([]);
	return { ...pasted, quote };
}

async function drag(row: number, from: string, to: string) {
	const points = await page.evaluate(
		(...args) => (window as unknown as FixtureWindow).fixture.dragPoints(...args),
		row,
		from,
		to,
	);
	await page.mouse.move(points.from.x, points.from.y);
	await page.mouse.down();
	await page.mouse.move(points.to.x, points.to.y, { steps: 12 });
	await page.mouse.up();
}

const INNER = `exec 3<>/dev/ttyVVS2; stty raw -echo <&3; timeout 3 cat <&3 & sleep 1; printf "r 0x1000\\r" >&3; wait`;

test("a command dragged over in a user bubble pastes and quotes without a break", async () => {
	await render([{ kind: "user", text: `su -c '${INNER}'呢` }]);
	expect(
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.paintedLines(0)),
	).toBeGreaterThan(1);
	await drag(0, "exec", "wait");
	expect(await copyAndPaste()).toEqual({ plain: INNER, rich: INNER, quote: INNER });
});

const SOURCES: Record<string, Fixture.FixtureRow & { shown?: string }> = {
	"a URL": { kind: "user", text: `https://example.com/${"abcdef0123456789".repeat(12)}?q=1` },
	"CJK text": {
		kind: "user",
		text: "没有空格也没有换行的中文，折行处不该多出任何字符。".repeat(6),
	},
	"indentation, blank lines and runs of spaces": {
		kind: "user",
		text: `if (x) {\n\n    ${"a  b   ".repeat(24)}end\n\tdone\n}`,
	},
	"a system card": { kind: "system", text: `${"notice words ".repeat(16)}end\nsecond line` },
	"a fenced block": {
		kind: "assistant",
		text: `\`\`\`sh\n${INNER}\n\n    ${INNER}\n\`\`\``,
		shown: `sh\n${INNER}\n\n    ${INNER}`,
	},
	"markdown with inline code": {
		kind: "assistant",
		text: "Set `alpha` **beta** and `gamma` then ".repeat(8).trimEnd(),
		shown: "Set alpha beta and gamma then ".repeat(8).trimEnd(),
	},
};

for (const [name, row] of Object.entries(SOURCES)) {
	test(`${name}: selected whole, pasted unchanged`, async () => {
		await render([row]);
		expect(
			await page.evaluate(() => (window as unknown as FixtureWindow).fixture.paintedLines(0)),
		).toBeGreaterThan(2);
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.selectAll());
		const expected = row.shown ?? row.text;
		expect(await copyAndPaste()).toMatchObject({ plain: expected, rich: expected });
	});
}

test("a selection across two messages keeps one newline between them", async () => {
	const user = "wrapped user words ".repeat(12).trimEnd();
	const answer = "wrapped answer words ".repeat(12).trimEnd();
	await render([
		{ kind: "user", text: user },
		{ kind: "assistant", text: answer },
	]);
	await page.evaluate(() => (window as unknown as FixtureWindow).fixture.selectAll());
	expect((await copyAndPaste()).plain).toBe(`${user}\n${answer}`);
});

type Point = { x: number; y: number };

/** Drag between two points; the selection's text, or null when nothing was selected. */
async function dragBetween(from: Point, to: Point) {
	await page.evaluate(() => getSelection()?.removeAllRanges());
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 6 });
	await page.mouse.up();
	return page.evaluate(() => (window as unknown as FixtureWindow).fixture.quote());
}

/** `last` is on the bubble's last line; `leftEdge` is that line up to it, when it is not alone. */
const BUBBLES: Record<string, { row: Fixture.FixtureRow; last: string; leftEdge?: string }> = {
	"a short message": { row: { kind: "user", text: "提交", header: true }, last: "提交" },
	"a message of several lines": {
		row: { kind: "user", text: `${"wrapped words ".repeat(12)}\n\nlast`, header: true },
		last: "last",
	},
	"text around a quote chip": {
		row: {
			kind: "user",
			text: "before\n> [quote] chip @@m:msg1234\n> quoted\n\nlast",
			header: true,
		},
		last: "last",
		leftEdge: "beforechiplast",
	},
	"a Markdown chat message": {
		row: { kind: "user", text: "**bold** words\n\nlast", header: true, markdown: true },
		last: "last",
	},
};

for (const [name, { row, last, leftEdge = last }] of Object.entries(BUBBLES)) {
	test(`${name}: a drag from the blank part of the bubble selects the text`, async () => {
		await render([row]);
		const { bubble, text } = await page.evaluate(
			(needle) => (window as unknown as FixtureWindow).fixture.bubbleBoxes(0, needle),
			last,
		);
		const start = { x: text.left, y: text.y };
		const end = { x: text.right, y: text.y };
		const below = bubble.bottom - 3;
		const drags: Record<string, [Point, Point]> = {
			"right of the text, leftwards": [{ x: text.right + 25, y: text.y }, start],
			"right edge, leftwards": [{ x: bubble.right - 3, y: text.y }, start],
			"below the text, leftwards": [{ x: text.right + 8, y: below }, start],
			"left edge, rightwards": [{ x: bubble.left + 3, y: text.y }, end],
			"text to the right blank": [start, { x: text.right + 25, y: text.y }],
			"text to the blank below": [start, { x: text.right + 25, y: below }],
		};
		const got: Record<string, string | null> = {};
		for (const [label, [from, to]] of Object.entries(drags))
			got[label] = await dragBetween(from, to);
		expect(got).toEqual({
			...Object.fromEntries(Object.keys(drags).map((label) => [label, last])),
			"left edge, rightwards": leftEdge,
		});
	});
}

test("the name and time row is never selected, and a drag that drifts onto it keeps the text", async () => {
	await render([
		{ kind: "assistant", text: "earlier answer" },
		{ kind: "user", text: "提交", header: true },
	]);
	const { bubble, text } = await page.evaluate(() =>
		(window as unknown as FixtureWindow).fixture.bubbleBoxes(1, "提交"),
	);
	const right = { x: text.right + 25, y: text.y };
	const name = { x: bubble.left + 50, y: bubble.top + 20 };
	expect(await dragBetween(right, name)).toBe("提交");
	expect(await dragBetween(name, right)).toBe("提交");
	expect(await dragBetween(name, { x: bubble.right - 20, y: name.y })).toBeNull();
	await page.evaluate(() => (window as unknown as FixtureWindow).fixture.selectAll());
	expect((await copyAndPaste()).plain).toBe("earlier answer\n提交");
});
