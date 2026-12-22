/**
 * Real bar, panel content and AsyncQuestionDetail in Chromium. In-memory API responses only;
 * this suite does not exercise the Dockview host, Virtual List recycling or server authorization.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import narrator from "@frontend/locales/en/narrator.json";
import narratorZh from "@frontend/locales/zh-CN/narrator.json";
import { type Browser, launch, type Page } from "puppeteer-core";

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
const executablePath = await chromePath();
const browserTest = executablePath ? test : test.skip;
if (!executablePath) console.warn("SKIP session attention: set NF_TEST_CHROMIUM_PATH");
let server: ReturnType<typeof Bun.serve>;
let browser: Browser;
let page: Page;
const errors: string[] = [];

beforeAll(async () => {
	if (!executablePath) return;
	const build = await Bun.build({
		entrypoints: [join(import.meta.dir, "SessionAttention.browser-fixture.tsx")],
		target: "browser",
		minify: true,
		define: { "process.env.NODE_ENV": '"production"' },
	});
	if (!build.success) throw new Error(build.logs.map(String).join("\n").slice(0, 8000));
	if (build.outputs.reduce((size, output) => size + output.size, 0) > 32 * 1024 * 1024)
		throw new Error("Session fixture exceeds 32MiB");
	const assets = new Map(build.outputs.map((output) => [`/${basename(output.path)}`, output]));
	const script = [...assets.keys()].find((path) => path.endsWith(".js"));
	if (!script) throw new Error("Missing session fixture script");
	const styles = [...assets.keys()].filter((path) => path.endsWith(".css"));
	const html = `<!doctype html><html><head><meta charset="utf-8">${styles
		.map((path) => `<link rel="stylesheet" href="${path}">`)
		.join(
			"",
		)}</head><body><div id="root"></div><script type="module" src="${script}"></script></body></html>`;
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		maxRequestBodySize: 1024,
		fetch(request) {
			if (request.method !== "GET") return new Response(null, { status: 405 });
			const path = new URL(request.url).pathname;
			if (path === "/")
				return new Response(html, {
					headers: {
						"content-type": "text/html",
						"content-security-policy":
							"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'",
					},
				});
			const asset = assets.get(path);
			return asset ? new Response(asset) : new Response(null, { status: 404 });
		},
	});
	browser = await launch({
		executablePath,
		headless: true,
		defaultViewport: { width: 1200, height: 800 },
		args: ["--no-sandbox", "--disable-dev-shm-usage"],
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
beforeEach(async () => {
	if (!executablePath) return;
	errors.length = 0;
	page = await browser.newPage();
	page.setDefaultTimeout(4000);
	page.on("pageerror", (error) => errors.push(String(error)));
});
afterEach(async () => {
	if (!page || page.isClosed()) return;
	try {
		expect(errors).toEqual([]);
		expect(await page.evaluate(() => window.__sessionAttention.unexpected)).toEqual([]);
	} finally {
		await page.close();
	}
});

const bar = "[data-session-questions]";
const panel = "[data-session-attention-panel]";
const history = '#history [data-question-detail="q1"]';
const option = `${bar} [data-question-option]`;
const field = `${bar} [data-question-custom]`;
const items = `${bar} [aria-label="${narrator.attentionBar.items}"]`;
const next = `${bar} [aria-label="${narrator.attentionBar.next}"]`;
const previous = `${bar} [aria-label="${narrator.attentionBar.previous}"]`;
const open = (query: string) => page.goto(`http://127.0.0.1:${server.port}/?${query}`);
const answers = () => page.evaluate(() => window.__sessionAttention.answers);
const firstAnswer = (value: string): Window["__sessionAttention"]["answers"] => [
	["review-session", "q1", { answers: { "decision-1": value } }],
];
const waitForQuestion = (index: number) =>
	page.waitForSelector(`[data-session-question="question:q${index}"]`, { visible: true });

browserTest(
	"01/03: a new question leaves reading and typing alone; one click answers the full prompt",
	async () => {
		await open("lang=zh-CN&late");
		await page.locator("#composer").fill("unsent");
		await page.$eval("#history", (node) => {
			node.scrollTop = 415;
		});
		expect(await page.$(bar)).toBeNull();
		await page.evaluate(() => window.__sessionAttention.publish());
		await page.locator(option).wait();
		expect(await page.$eval(`${bar} [data-question-prompt]`, (el) => el.textContent)).toContain(
			"是否合并 PR #1056？",
		);
		expect(await page.evaluate(() => document.activeElement?.id)).toBe("composer");
		expect(await page.$eval("#history", (node) => node.scrollTop)).toBe(415);
		expect(
			await page.$(
				`${panel}, [role=dialog], ${bar} [aria-label="${narratorZh.attentionBar.items}"]`,
			),
		).toBeNull();
		expect(
			await page.$$eval(option, (buttons) => buttons.map((button) => button.textContent)),
		).toEqual(["合并", "暂不"]);
		await page.click(option);
		await page.waitForSelector(bar, { hidden: true });
		expect(await page.$(`${bar}, ${panel}, [role=dialog]`)).toBeNull();
		expect(await answers()).toEqual(firstAnswer("合并"));
		expect(await page.$eval("#composer", (node) => (node as HTMLInputElement).value)).toBe(
			"unsent",
		);
	},
	10_000,
);

browserTest(
	"04: eight items use a single editor; picker, previous, next and later are navigation only",
	async () => {
		await open("case=queue");
		await page.locator(option).wait();
		await waitForQuestion(1);
		expect(await page.$eval(items, (el) => el.textContent?.replace(/\s/g, ""))).toBe("1/8");
		await page.click(items);
		await page.locator("::-p-text(Review 7)").wait();
		expect(await page.$$eval("[data-session-question]", (nodes) => nodes.length)).toBe(1);
		expect(await page.$$eval("[data-compact-question]", (nodes) => nodes.length)).toBe(1);
		expect(
			await page.evaluate(() => new Set(window.__sessionAttention.details).size),
		).toBeLessThanOrEqual(2);
		await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)));
		const choice = '[data-attention-choice="question:q7"]';
		expect(await page.$eval(choice, (button) => button.textContent)).toBe("Review 7");
		await page.locator(choice).click();
		await waitForQuestion(7);
		await page.click(previous);
		await waitForQuestion(6);
		await page.click(next);
		await waitForQuestion(7);
		await page.click(`${bar} [aria-label="${narrator.attentionBar.more}"]`);
		await page.locator("[data-attention-later]").wait();
		expect(await page.$eval("[data-attention-later]", (el) => el.textContent)).toContain(
			narrator.attentionBar.later,
		);
		await page.locator("[data-attention-later]").click();
		await waitForQuestion(8);
		await page.click(previous);
		await waitForQuestion(7);
		expect(await answers()).toEqual([]);
	},
	12_000,
);

browserTest(
	"05: a new blocking permission does not displace the second question's editor",
	async () => {
		await open("case=queue");
		await page.locator(next).click();
		await waitForQuestion(2);
		await page.locator(field).fill("finish checking the changelog");
		await page.evaluate(() => window.__sessionAttention.publish(true));
		await page.waitForFunction(
			(selector) => document.querySelector(selector)?.textContent?.includes("9"),
			{},
			items,
		);
		await waitForQuestion(2);
		expect(
			await page.$eval(field, (el) => ({
				focused: el === document.activeElement,
				text: (el as HTMLTextAreaElement).value,
			})),
		).toEqual({ focused: true, text: "finish checking the changelog" });
		expect(await answers()).toEqual([]);
	},
	10_000,
);

browserTest(
	"05: a pointer resting on the bar holds its question only while it is there",
	async () => {
		await open("case=queue");
		await page.locator(option).wait();
		await page.hover(`${bar} [data-question-prompt]`);
		await page.evaluate(() => window.__sessionAttention.publish(true));
		await page.waitForFunction(
			(selector) => document.querySelector(selector)?.textContent?.includes("9"),
			{},
			items,
		);
		await waitForQuestion(1);
		await page.mouse.move(1, 1);
		await page.waitForSelector('[data-session-question="permission:gate"]', { visible: true });
		expect(await answers()).toEqual([]);
	},
	10_000,
);

browserTest(
	"06/07/12/13: inline, bar and panel share edits and lock; close keeps draft, success leaves empty panel",
	async () => {
		await open("case=shared&inline&outcome=hold");
		const boxes = 'input[type="checkbox"]';
		const checked = (scope: string, count: number) =>
			page.waitForFunction(
				(selector, n) => document.querySelectorAll(selector).length === n,
				{},
				`${scope} ${boxes}:checked`,
				count,
			);
		await page.locator(`${history} ${boxes}`).click();
		await checked(bar, 1);
		await page.click("#toggle-panel");
		await checked(panel, 1);
		const [, second] = await page.$$(`${panel} ${boxes}`);
		await second.click();
		await checked(history, 2);
		await checked(bar, 2);
		await page.click("#toggle-panel");
		await page.waitForSelector(panel, { hidden: true });
		await checked(bar, 2);
		expect(await answers()).toEqual([]);
		await page.click("#toggle-panel");
		await checked(panel, 2);
		// The real inline detail can scroll out of this fixture's history; the bar is still usable.
		await page.$eval("#history", (node) => {
			node.scrollTop = node.scrollHeight;
		});
		expect(await page.$eval(history, (node) => node.getBoundingClientRect().bottom)).toBeLessThan(
			0,
		);
		await page.locator(`${bar} [data-question-submit]`).click();
		await page.waitForFunction(() => window.__sessionAttention.answers.length === 1);
		await page.waitForFunction(
			(selector) => {
				const inputs = document.querySelectorAll(selector);
				return (
					inputs.length === 4 && Array.from(inputs).every((input) => input.matches(":disabled"))
				);
			},
			{},
			`${history} ${boxes}, ${panel} ${boxes}`,
		);
		await page.locator("#composer").fill("still editable");
		await page.evaluate(() => window.__sessionAttention.release());
		await page.waitForSelector(bar, { hidden: true });
		await page.waitForFunction(
			(selector, label) => document.querySelector(selector)?.textContent?.includes(label),
			{},
			panel,
			narrator.attentionBar.complete,
		);
		await page.waitForFunction(
			(selector, label) => document.querySelector(selector)?.textContent?.includes(label),
			{},
			history,
			narrator.asyncQuestionPending,
		);
		expect(await page.$(bar)).toBeNull();
		expect(await answers()).toEqual(firstAnswer("Docs, Design"));
	},
	15_000,
);

for (const lang of ["en", "zh-CN"]) {
	browserTest(
		`08: long ${lang} questions and options fit a narrow session on a wide desktop`,
		async () => {
			await open(`case=long&lang=${lang}`);
			await page.locator(option).wait();
			const question = await page.evaluate(() => window.__sessionAttention.question);
			if (!question.options || !question.description) throw new Error("Incomplete long question");
			const labels = question.options.map((item) => item.header);
			expect(await page.$eval(`${bar} [data-question-prompt]`, (el) => el.textContent)).toContain(
				question.description,
			);
			expect(
				await page.$$eval(option, (buttons) => buttons.map((button) => button.textContent)),
			).toEqual(labels);
			// Check glyph bounds too: clipping inside a button can leave its container width unchanged.
			const fits = await page.$eval(bar, (root) => {
				const area = root.getBoundingClientRect();
				if (area.width > 284 || root.scrollWidth > root.clientWidth) return false;
				return [...root.querySelectorAll("[data-question-prompt],[data-question-option]")].every(
					(el) => {
						const box = el.getBoundingClientRect();
						const range = document.createRange();
						range.selectNodeContents(el);
						return (
							box.height > 0 &&
							box.left >= area.left &&
							box.right <= area.right &&
							[...range.getClientRects()].every(
								(rect) =>
									rect.left >= box.left - 1 &&
									rect.right <= box.right + 1 &&
									rect.top >= box.top - 1 &&
									rect.bottom <= box.bottom + 1,
							)
						);
					},
				);
			});
			expect(fits).toBe(true);
			const [, last] = await page.$$(option);
			await last.click();
			await page.waitForSelector(bar, { hidden: true });
			expect(await answers()).toEqual(firstAnswer(labels[1]));
		},
		10_000,
	);
}

browserTest(
	"12: a collapsed edited bar observes the same answer from the full form",
	async () => {
		await open("case=shared&inline");
		await page.locator(`${bar} input[type=checkbox]`).click();
		await page.waitForSelector(`${history} input[type=checkbox]:checked`);
		await page.locator(`${bar} [aria-label="${narrator.attentionBar.collapse}"]`).click();
		await page.waitForSelector(`${bar} [data-question-submit]`, { hidden: true });
		expect(await answers()).toHaveLength(0);
		await page.locator(`${history} [data-question-submit]`).click();
		expect(await answers()).toEqual(firstAnswer("Docs"));
		await page.waitForSelector(bar, { hidden: true });
		expect(await page.$(bar)).toBeNull();
	},
	12_000,
);
browserTest(
	"09: a real double click and its trailing click cannot answer the replacement item",
	async () => {
		await open("case=repeat");
		await page.locator(option).wait();
		const point = await page.$eval(option, (el) => {
			const { left, top, width, height } = el.getBoundingClientRect();
			return { x: left + width / 2, y: top + height / 2 };
		});
		await page.mouse.click(point.x, point.y, { count: 2 });
		await waitForQuestion(2);
		await page.locator(option).wait();
		await page.mouse.click(point.x, point.y);
		await page.evaluate(
			() =>
				new Promise<void>((resolve) =>
					requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
				),
		);
		expect(await answers()).toEqual(firstAnswer("Merge"));
		await waitForQuestion(2);
		// A separate gesture on a different target must still work immediately.
		await page.click(`${bar} [data-question-other]`);
		await page.waitForSelector(field, { visible: true });
		expect(await answers()).toEqual(firstAnswer("Merge"));
	},
	10_000,
);

browserTest(
	"10: offline answer and manual status check never resend or claim success",
	async () => {
		await open("outcome=offline");
		await page.locator(option).click();
		const unknown = `${bar} [data-question-result="unknown"]`;
		await page.locator(`${unknown} button`).click();
		await page.waitForFunction(() => window.__sessionAttention.reads.length >= 2);
		expect(await page.evaluate(() => window.__sessionAttention.reads)).toEqual(["q1", "q1"]);
		expect(await answers()).toEqual(firstAnswer("Merge"));
		await page.locator(unknown).wait();
	},
	10_000,
);

browserTest(
	"10: a lost receipt reconciles the original answer rather than posting twice",
	async () => {
		await open("outcome=lost");
		await page.locator(option).click();
		await page.waitForSelector(bar, { hidden: true });
		expect(await page.evaluate(() => window.__sessionAttention.reads)).toContain("q1");
		expect(await answers()).toEqual(firstAnswer("Merge"));
	},
	10_000,
);

browserTest(
	"10: another person's answer is not treated as our own success",
	async () => {
		await open("outcome=other");
		await page.locator(option).click();
		await page.waitForFunction(
			(selector, changed) => {
				const root = document.querySelector(selector);
				return (
					!!root?.querySelector('[data-question-result="closed"]') ||
					root?.textContent?.includes(changed)
				);
			},
			{},
			bar,
			narrator.attentionBar.changed,
		);
		expect(await page.evaluate(() => window.__sessionAttention.reads)).toContain("q1");
		expect(await answers()).toEqual(firstAnswer("Merge"));
		expect(await page.$(`${option}:enabled`)).toBeNull();
	},
	10_000,
);

browserTest(
	"11: a workspace switch leaves an answer in progress, its editor and the focus alone",
	async () => {
		await open("case=queue");
		await page.locator(next).click();
		await waitForQuestion(2);
		await page.locator(field).fill("half an answer");
		const editor = await page.$(field);
		if (!editor) throw new Error("Missing answer editor");
		await editor.focus();
		await page.evaluate(() => window.__sessionAttention.loadInitialContext());
		await page.evaluate(() => window.__sessionAttention.switchScope("workspace"));
		// The switch also re-reads the list; the row must survive both.
		await page.evaluate(() => window.__sessionAttention.publish());
		await page.keyboard.type(", finished");
		expect(
			await editor.evaluate((el) => [
				el.isConnected,
				el === document.activeElement,
				(el as HTMLTextAreaElement).value,
			]),
		).toEqual([true, true, "half an answer, finished"]);
		await page.locator(`${bar} [data-question-submit]`).click();
		await page.waitForFunction(() => window.__sessionAttention.answers.length === 1);
		expect(await answers()).toEqual([
			["review-session", "q2", { answers: { "decision-2": "half an answer, finished" } }],
		]);
	},
	10_000,
);

for (const change of ["session", "account"] as const) {
	browserTest(
		`11: ${change} change isolates selection and draft even with repeated question ids`,
		async () => {
			await open("case=queue");
			await page.locator(next).click();
			await waitForQuestion(2);
			await page.locator(field).fill("do not cross contexts");
			expect(await page.$eval(field, (el) => (el as HTMLTextAreaElement).value)).toBe(
				"do not cross contexts",
			);
			await page.evaluate((mode) => window.__sessionAttention.switchScope(mode), change);
			await waitForQuestion(1);
			await page.locator(next).click();
			await waitForQuestion(2);
			await page.locator(field).wait();
			expect(await page.$eval(field, (el) => (el as HTMLTextAreaElement).value)).toBe("");
			expect(await answers()).toEqual([]);
		},
		10_000,
	);
}

for (const scope of ["account", "workspace"] as const) {
	browserTest(
		`11: a permission visible in both contexts never imports feedback after a ${scope} switch`,
		async () => {
			await open("case=permission");
			const feedback = `${panel} [data-testid="permission-feedback"]`;
			const first = await page.waitForSelector(feedback, { visible: true });
			if (!first) throw new Error("Missing permission editor");
			await page.locator(feedback).fill("private draft before switch");
			expect(await first.evaluate((el) => (el as HTMLTextAreaElement).value)).toBe(
				"private draft before switch",
			);
			await page.evaluate((change) => window.__sessionAttention.switchScope(change), scope);
			await page.waitForFunction((el) => !el.isConnected, {}, first);
			await page.waitForSelector(feedback, { visible: true });
			expect(await page.$eval(feedback, (el) => (el as HTMLTextAreaElement).value)).toBe("");
		},
		10_000,
	);
}

browserTest(
	"10: a failed team answer stays editable after reopening and requires explicit retry",
	async () => {
		await open("case=team");
		const show = '[data-testid="team-question-answer"]';
		const submit = '[role="dialog"] [data-question-submit]';
		const attempts = () => page.evaluate(() => window.__sessionAttention.approvals);
		await page.locator(show).click();
		await page.locator('[role="dialog"] input[type=radio]').click();
		await page.locator(submit).click();
		await page.waitForSelector('[data-question-result="failed"]', { visible: true });
		expect(await attempts()).toEqual([["gate", { answers: { PR: "Merge" } }]]);
		await page.keyboard.press("Escape");
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		await page.locator(show).click();
		await page.waitForSelector(`${submit}:enabled`, { visible: true });
		expect(await page.$('[data-question-result="success"]')).toBeNull();
		expect(await page.$('[role="dialog"] input[type=radio]:checked')).not.toBeNull();
		expect(await attempts()).toHaveLength(1);
		await page.locator(submit).click();
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		expect(await attempts()).toEqual(Array(2).fill(["gate", { answers: { PR: "Merge" } }]));
		expect(await answers()).toEqual([]);
	},
	12_000,
);

browserTest(
	"first workspace hydration keeps the original answer and pending lock",
	async () => {
		await open("case=shared&outcome=hold");
		const box = `${bar} input[type=checkbox]`;
		await page.locator(box).click();
		await page.locator(`${bar} [data-question-submit]`).click();
		await page.waitForFunction(() => window.__sessionAttention.answers.length === 1);
		await page.evaluate(() => window.__sessionAttention.loadInitialContext());
		await page.locator("#toggle-panel").click();
		await page.waitForSelector(`${panel} input[type=checkbox]:checked:disabled`);
		expect(await page.$(`${box}:checked:disabled`)).not.toBeNull();
		await page.$$eval("[data-question-submit]", (controls) => {
			for (const el of controls) (el as HTMLButtonElement).click();
		});
		expect(await answers()).toHaveLength(1);
		await page.evaluate(() => window.__sessionAttention.release());
		await page.waitForSelector(bar, { hidden: true });
	},
	12000,
);

browserTest(
	"a standalone panel retains only the post-switch draft after reload",
	async () => {
		await open("case=permission&login=workspace-review");
		const feedback = `${panel} [data-testid=permission-feedback]`;
		await page.locator(feedback).fill("Old workspace");
		await page.evaluate(() => window.__sessionAttention.loadInitialContext());
		expect(await page.$eval(feedback, (el) => (el as HTMLTextAreaElement).value)).toBe(
			"Old workspace",
		);
		await page.evaluate(() => window.__sessionAttention.switchScope("workspace"));
		await page.waitForFunction(
			(selector) => document.querySelector<HTMLTextAreaElement>(selector)?.value === "",
			{},
			feedback,
		);
		await page.locator(feedback).fill("After switch");
		await page.evaluate(() => window.__sessionAttention.flush());
		await page.reload();
		await page.waitForSelector(feedback);
		expect(await page.$eval(feedback, (el) => (el as HTMLTextAreaElement).value)).toBe(
			"After switch",
		);
	},
	15000,
);
browserTest(
	"reload preserves this login's draft without reviving a previous login",
	async () => {
		const feedback = `${panel} [data-testid=permission-feedback]`;
		const read = async () => {
			await page.waitForSelector(feedback);
			return page.$eval(feedback, (el) => (el as HTMLTextAreaElement).value);
		};
		await open("case=permission&login=first-review");
		await page.locator(feedback).fill("Previous private draft");
		await page.evaluate(() => window.__sessionAttention.flush());
		await page.reload();
		expect(await read()).toBe("Previous private draft");
		await page.evaluate(() => window.__sessionAttention.logout());
		await open("case=permission&login=second-review");
		expect(await read()).toBe("");
		await page.reload();
		expect(await read()).toBe("");
	},
	15000,
);

browserTest(
	"panel plan edits reach the original tool and lock both until confirmed",
	async () => {
		await open("case=plan");
		const clickButton = async (selector: string, label: string) => {
			await page.waitForFunction(
				(selector, label) =>
					Array.from(document.querySelectorAll(`${selector} button`)).some((b) =>
						b.textContent?.includes(label),
					),
				{},
				selector,
				label,
			);
			await page.evaluate(
				(selector, label) =>
					Array.from(document.querySelectorAll<HTMLButtonElement>(`${selector} button`))
						.find((b) => b.textContent?.includes(label))
						?.click(),
				selector,
				label,
			);
		};
		await clickButton(panel, narrator.planEdit);
		const edit = 'textarea:not([data-testid="permission-feedback"]):not([aria-hidden])';
		await page.$eval(`${panel} ${edit}`, (el) => (el as HTMLTextAreaElement).select());
		await page.keyboard.sendCharacter("Edited from panel");
		expect(
			await page.evaluate(
				(selector) =>
					Array.from(document.querySelectorAll<HTMLTextAreaElement>(selector), (el) => [
						el.closest("#transcript") ? "original" : "panel",
						el.value,
					]),
				edit,
			),
		).toEqual([
			["original", "Edited from panel"],
			["panel", "Edited from panel"],
		]);
		await clickButton(panel, narrator.planEditDone);
		await clickButton(panel, narrator.planExecute);
		await page.waitForFunction(() => window.__sessionAttention.approvals.length === 1);
		await page.waitForSelector('#transcript [data-testid="permission-feedback"]:disabled');
		await page.$$eval("#transcript button", (buttons) => {
			for (const el of buttons) (el as HTMLButtonElement).click();
		});
		expect(await page.evaluate(() => window.__sessionAttention.approvals)).toMatchObject([
			["gate", { updatedPlan: "Edited from panel" }],
		]);
		await page.evaluate(() => window.__sessionAttention.release());
		await waitForQuestion(1);
	},
	15000,
);

browserTest(
	"kit removal before confirmation keeps the cursor until the approval arrives",
	async () => {
		await open("case=kit");
		await page.locator(`${bar} button::-p-text(${narrator.genUi.kit.confirm})`).click();
		await page.waitForFunction(() => window.__sessionAttention.kitPosts === 1);
		await page.evaluate(() => window.__sessionAttention.remove());
		await page.waitForFunction(
			(selector, label) => document.querySelector(selector)?.textContent?.includes(label),
			{},
			bar,
			narrator.attentionBar.submitting,
		);
		await page.evaluate(() => window.__sessionAttention.release());
		await page.waitForSelector(bar, { hidden: true });
		expect(await page.evaluate(() => window.__sessionAttention.kitPosts)).toBe(1);
	},
	12000,
);
