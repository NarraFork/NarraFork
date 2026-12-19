import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import type { OutlineAnswerHttpInput, OutlineQuestionView } from "@shared/outline-api";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type * as Fixture from "./outline-ask-inline.browser-fixture";

type FixtureWindow = Window & { fixture: typeof Fixture };
const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let page: Page;
const requests: string[] = [];
const submissions: OutlineAnswerHttpInput[][] = [];
const errors: string[] = [];
const releaseQuestions = Promise.withResolvers<void>();
let answered = false;
function question(id: string): OutlineQuestionView {
	const submitted = submissions[0]?.find((answer) => answer.blockId === id);
	return {
		blockId: id,
		spaceId: "space",
		sid: id,
		address: `space/${id}`,
		parentId: id === "child" ? "first" : "shared-task",
		alias: id,
		text: `Current ${id} question?`,
		options: ["Yes", "No"],
		recommend: { option: 1, text: null, reason: "Recommended" },
		proceed: false,
		state: answered ? "answered" : "open",
		to: { userId: "alice", name: "Alice" },
		answer: answered
			? {
					option: submitted?.option ?? null,
					text: "Saved answer",
					adopted: false,
					by: { userId: "alice", name: "Alice" },
					at: "2026-11-10T00:00:00Z",
					relayed: false,
					relayedVia: null,
				}
			: null,
		askedBy: { narratorId: "n", title: "Worker", hidden: false },
		createdAt: "2026-11-10T00:00:00Z",
		canAnswer: !answered,
		versionSeq: 1,
	};
}
beforeAll(async () => {
	if (!existsSync(executablePath)) throw new Error(`Chromium unavailable: ${executablePath}`);
	const bundle = await Bun.build({
		entrypoints: [join(import.meta.dir, "outline-ask-inline.browser-fixture.tsx")],
		target: "browser",
		format: "esm",
		splitting: true,
		define: { "process.env.NODE_ENV": '"production"' },
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const assets = new Map(bundle.outputs.map((output) => [`/${basename(output.path)}`, output]));
	const entry = bundle.outputs.find((output) => output.kind === "entry-point");
	if (!entry) throw new Error("Missing fixture");
	const styles = [...assets.keys()].filter((path) => path.endsWith(".css"));
	const html = `<!doctype html><html><head>${styles.map((path) => `<link rel="stylesheet" href="${path}">`).join("")}<style>html,body{margin:0}</style></head><body><div id="root"></div><script type="module">window.fixture=await import(${JSON.stringify(`/${basename(entry.path)}`)});</script></body></html>`;
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (path.startsWith("/api/")) requests.push(path);
			if (path === "/api/outline/questions/answer") {
				const body = (await request.json()) as { answers: OutlineAnswerHttpInput[] };
				submissions.push(body.answers);
				answered = true;
				return Response.json({ answered: body.answers.map((answer) => answer.blockId) });
			}
			const questionPath = path.match(/^\/api\/outline\/blocks\/([^/]+)\/questions$/);
			if (questionPath) {
				await releaseQuestions.promise;
				const id = questionPath[1];
				return Response.json({
					group: {
						blockId: id,
						spaceId: "space",
						spaceKey: "space",
						pageId: "page",
						title: "Questions",
						isQuestion: true,
					},
					questions: (id === "first" ? ["first", "child"] : ["second", "child", "foreign"]).map(
						question,
					),
					truncated: false,
				});
			}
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
	page.on("pageerror", (error) => errors.push(String(error)));
	await page.setViewport({ width: 420, height: 900 });
}, 60_000);
afterAll(async () => {
	await browser?.close();
	server?.stop(true);
});
async function load(enabled: boolean) {
	await page.goto(`http://127.0.0.1:${server.port}/`);
	await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture);
	await page.evaluate(
		(value) => (window as unknown as FixtureWindow).fixture.mount(value),
		enabled,
	);
}
async function readLayout() {
	const layout = await page.evaluate(async () => {
		// Include the autosizing textarea's layout effect and a painted frame.
		await new Promise<void>((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
		);
		const card = document.querySelector("[data-nf-card-surface]")?.getBoundingClientRect();
		const row = document.getElementById("ask-row")?.getBoundingClientRect();
		const canvas = document.getElementById("canvas");
		const following = document.getElementById("following")?.getBoundingClientRect();
		if (!card || !row || !canvas || !following) throw new Error("Ask row or neighbor missing");
		const frame = document.querySelector("#ask-row [data-nf-question-frame]");
		const viewport = frame?.getBoundingClientRect();
		const form = frame?.querySelector('[data-testid="outline-questions"]');
		return {
			outer: {
				measured: Number(canvas.dataset.height),
				rowHeight: row.height,
				cardHeight: card.height,
				cardBottom: card.bottom,
				frameTop: viewport?.top,
				frameHeight: viewport?.height ?? 0,
				followingTop: following.top,
			},
			formHeight: form?.getBoundingClientRect().height ?? 0,
			textareaHeight: form?.querySelector("textarea")?.getBoundingClientRect().height ?? 0,
			scrollHeight: frame?.scrollHeight ?? 0,
		};
	});
	const { measured, rowHeight, cardHeight, cardBottom, followingTop } = layout.outer;
	expect(Math.abs(measured - cardHeight)).toBeLessThanOrEqual(1);
	expect(Math.abs(measured - rowHeight)).toBeLessThanOrEqual(1);
	expect(Math.abs(followingTop - cardBottom - 8)).toBeLessThanOrEqual(1);
	return layout;
}

async function revealControl(selector: string) {
	const position = await page.$eval(selector, (node) => {
		const frame = node.closest("[data-nf-question-frame]");
		if (!frame) throw new Error("Control outside the measured question frame");
		node.scrollIntoView({ block: "center", behavior: "instant" });
		const box = frame.getBoundingClientRect();
		const control = node.getBoundingClientRect();
		const hit = document.elementFromPoint(
			control.left + control.width / 2,
			control.top + control.height / 2,
		);
		return {
			scrolled: frame.scrollTop,
			// Chromium rounds the scroll range to CSS pixels at DPR 1, while
			// line boxes can leave the final button at a fractional coordinate.
			top: Math.round(control.top) - Math.round(box.top),
			bottom: Math.round(box.bottom) - Math.round(control.bottom),
			hit: node.contains(hit),
			overflow: getComputedStyle(frame).overflowY,
		};
	});
	expect(position.overflow).toBe("auto");
	expect(position.scrolled).toBeGreaterThan(0);
	expect(position.hit, selector).toBe(true);
	expect(position.top, selector).toBeGreaterThanOrEqual(0);
	expect(position.bottom, selector).toBeGreaterThanOrEqual(0);
}

test("inline Ask grows and shrinks inside its fixed row, retains drafts and submits only this Ask", async () => {
	await load(true);
	let loading: Awaited<ReturnType<typeof readLayout>>;
	try {
		await page.waitForSelector("[data-nf-question-frame] .mantine-Loader-root", { timeout: 5000 });
		loading = await readLayout();
	} finally {
		releaseQuestions.resolve();
	}
	expect(loading.outer.frameHeight).toBeGreaterThan(0);
	expect(loading.formHeight).toBe(0);
	await page
		.waitForSelector('[data-testid="outline-questions-submit"]', { timeout: 5000 })
		.catch(async (error) => {
			throw new Error(
				`${String(error)}\n${JSON.stringify(errors)}\n${await page.$eval("#root", (node) => node.textContent)}`,
			);
		});
	expect(await page.$$eval('[data-testid="outline-questions"]', (nodes) => nodes.length)).toBe(1);
	expect(
		await page.$$eval('[data-testid="outline-questions"] textarea', (nodes) => nodes.length),
	).toBe(3);
	expect(await page.$('[data-testid="outline-question-foreign"]')).toBeNull();
	expect([...new Set(requests)]).toEqual([
		"/api/outline/blocks/first/questions",
		"/api/outline/blocks/second/questions",
	]);
	const initial = await readLayout();
	expect(initial.outer).toEqual(loading.outer);
	expect(initial.formHeight).toBeGreaterThan(initial.outer.frameHeight);
	expect(initial.textareaHeight).toBeGreaterThan(0);
	const selector = '[data-testid="outline-question-first"] textarea';
	const draft = "A deliberate custom answer\n".repeat(12).trim();
	await revealControl(selector);
	await page.type(selector, draft);
	const typed = await readLayout();
	expect(typed.textareaHeight).toBeGreaterThan(initial.textareaHeight);
	expect(typed.formHeight).toBeGreaterThan(initial.formHeight);
	expect(typed.scrollHeight).toBeGreaterThan(initial.scrollHeight);
	expect(typed.outer).toEqual(initial.outer);
	await page.click("#fold");
	await page.waitForFunction(
		() => !document.querySelector('[data-testid="outline-questions"] textarea'),
	);
	const folded = await readLayout();
	expect(folded.outer.frameHeight).toBe(0);
	expect(folded.outer.cardHeight).toBeLessThan(initial.outer.cardHeight);
	await page.click("#fold");
	await page.waitForSelector(selector);
	expect(await page.$eval(selector, (node) => (node as HTMLTextAreaElement).value)).toBe(draft);
	expect(await readLayout()).toEqual(typed);
	await page.click("#mount");
	await page.waitForFunction(
		() => !document.querySelector('[data-testid="outline-questions"] textarea'),
	);
	expect(await page.$("#ask-row")).toBeNull();
	expect(await page.$eval("#following", (node) => node.getBoundingClientRect().top)).toBe(
		initial.outer.followingTop,
	);
	await page.click("#mount");
	await page.waitForSelector(selector);
	expect(await page.$eval(selector, (node) => (node as HTMLTextAreaElement).value)).toBe(draft);
	expect(await readLayout()).toEqual(typed);
	for (const [id, text] of [
		["child", "Child answer"],
		["second", "Second answer"],
	] as const) {
		const field = `[data-testid="outline-question-${id}"] textarea`;
		await revealControl(field);
		await page.type(field, text);
	}
	const submit = '[data-testid="outline-questions-submit"]';
	await revealControl(submit);
	const beforeAnswer = await readLayout();
	expect(beforeAnswer.outer).toEqual(initial.outer);
	await page.click(submit);
	await page.waitForFunction(
		() => document.querySelectorAll('[data-state="answered"]').length === 3,
	);
	const saved = await readLayout();
	expect(saved.formHeight).toBeGreaterThan(0);
	expect(saved.formHeight).toBeLessThan(beforeAnswer.formHeight);
	expect(saved.scrollHeight).toBeLessThan(beforeAnswer.scrollHeight);
	expect(saved.outer).toEqual(initial.outer);
	expect(submissions).toEqual([
		[
			{ blockId: "first", versionSeq: 1, text: draft },
			{ blockId: "child", versionSeq: 1, text: "Child answer" },
			{ blockId: "second", versionSeq: 1, text: "Second answer" },
		],
	]);
	expect(await page.$('[data-testid="outline-questions"] textarea')).toBeNull();
	expect(await page.$('[data-testid="outline-questions-submit"]')).toBeNull();
	expect(errors).toEqual([]);
}, 30_000);
test("default/public replay makes no private outline requests", async () => {
	requests.length = 0;
	await load(false);
	await page.waitForSelector("[data-nf-card-surface]");
	await page.evaluate(
		() =>
			new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
			),
	);
	expect(await page.$('[data-testid="outline-questions"]')).toBeNull();
	expect(requests).toEqual([]);
	expect(errors).toEqual([]);
}, 15_000);
