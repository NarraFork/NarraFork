import { afterAll, beforeAll, expect, test } from "bun:test";
import { basename } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";

let server: ReturnType<typeof Bun.serve>;
let browser: Browser;
const trigger = "[data-draft-model]";
const menu = "[data-model-menu-scroll]";
const aside = "[data-model-menu-aside]";
const model = "auto:falcon";
const sourceButton = `[data-model-sources="${model}"]`;
const providers = [
	{ id: "a", prefix: "one", name: "One" },
	{ id: "b", prefix: "two", name: "Two" },
];
const agent = { defaultModel: model, summaryModel: "one:falcon", defaultStartInPlanMode: true };

// No running application or real credentials. Keep the real API client, hooks, scroll areas,
// focus traps and create mutation so a leaked catalog request or an accidental write is visible.
async function api(path: string, query: URLSearchParams, request: Request) {
	switch (path) {
		case "/api/settings/runtime":
			return { revision: 1, agent };
		case "/api/settings":
			return {
				agent,
				openaiProviders: providers,
				openaiModelsGrouped: providers.map(({ id, name }) => ({
					providerId: id,
					providerName: name,
					models: [{ id: "falcon" }],
				})),
			};
		case "/api/model-catalog/runtime": {
			const value = query.get("model");
			const target =
				value === "__default__" ? model : value === "__summary__" ? agent.summaryModel : value;
			const provider = providers.find((p) => target?.startsWith(`${p.prefix}:`));
			return {
				selection: { value, target, label: value },
				state: provider ? "configured" : "not-observed",
				concreteValue: provider ? target : null,
				provider,
				settingsRevision: 1,
				revision: "1",
				reasoning: {},
			};
		}
		case "/api/model-catalog/source-preview":
			return { value: "two:falcon", provider: "two", name: "Two", reason: "subscription" };
		case "/api/model-catalog/auto":
			return {
				models: [
					{
						value: model,
						modelId: "falcon",
						name: "Falcon",
						sources: providers.map(({ prefix }) => ({
							provider: prefix,
							value: `${prefix}:falcon`,
							available: true,
							subscription: prefix === "two",
						})),
					},
				],
			};
		case "/api/model-catalog/models": {
			const { models } = (await request.json()) as { models: string[] };
			return {
				models: models.map((model) => ({
					model,
					matchedVia: "exact",
					effective: {},
					automatic: { contextWindow: 128_000 },
				})),
				revision: 1,
			};
		}
		case "/api/auth/me":
			return { id: "tester", username: "tester", role: "admin" };
		case "/api/fs/project-dir":
			return { state: "valid", path: "/work" };
		case "/api/fs/shortcuts":
			return { shortcuts: [] };
		case "/api/fs/browse":
			return { path: "/", entries: [] };
		case "/api/quota-snapshots":
			return { entries: [] };
		case "/api/favorites":
			return [];
		case "/api/narrators/workspace-devices":
			return { devices: [] };
		case "/api/narrators":
			return { id: "created", title: "New" };
		default:
			return {};
	}
}

beforeAll(async () => {
	const bundle = await Bun.build({
		entrypoints: [new URL("./ModelPickerMenu.browser-fixture.tsx", import.meta.url).pathname],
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
	const js = [...files.keys()].find((path) => path.endsWith(".js"));
	if (!css || !js) throw new Error("Missing model picker fixture CSS or JS");
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 15,
		maxRequestBodySize: 64 * 1024,
		async fetch(request) {
			const { pathname, searchParams } = new URL(request.url);
			if (pathname === "/")
				return new Response(
					`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${css}<div id="root"></div><script type="module" src="${js}"></script>`,
					{ headers: { "Content-Type": "text/html" } },
				);
			if (pathname.startsWith("/api/"))
				return Response.json(await api(pathname, searchParams, request));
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

async function start(mobile = false, lazy = false) {
	const page = await browser.newPage();
	page.setDefaultTimeout(5000);
	const requests: string[] = [];
	page.on("request", (request) => requests.push(new URL(request.url()).pathname));
	page.on("pageerror", (err) => console.error(err));
	await page.setViewport({
		width: mobile ? 375 : 1180,
		height: 800,
		isMobile: mobile,
		hasTouch: mobile,
	});
	await page.evaluateOnNewDocument(() => localStorage.clear());
	const url = new URL(server.url.origin);
	if (mobile) url.searchParams.set("initial", "one:falcon");
	if (lazy) url.searchParams.set("lazy", "true");
	await page.goto(url.href);
	await page.waitForFunction(
		(source) => document.querySelector("[data-draft-source]")?.textContent === source,
		{},
		mobile ? "One" : "Expected: Two",
	);
	expect(
		await page.$eval(trigger, (button) => (button as HTMLButtonElement).labels?.[0]?.textContent),
	).toBe("Model");
	expect(requests).not.toContain("/api/settings");
	expect(requests).not.toContain("/api/model-catalog/auto");
	expect(requests.includes("/api/model-catalog/source-preview")).toBe(!mobile);
	return { page, requests };
}

async function submit(page: Page, requests: string[], value: string) {
	await page.waitForSelector(`[data-draft-model="${value}"]`);
	expect(requests).not.toContain("/api/narrators");
	const button = await page.evaluateHandle(() => {
		const action = [...document.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Create Narrator",
		);
		if (!action || action.disabled) throw new Error(`Cannot create: ${document.body.innerText}`);
		return action;
	});
	const [submission] = await Promise.all([
		page.waitForRequest(
			(request) =>
				request.method() === "POST" && new URL(request.url()).pathname === "/api/narrators",
		),
		button.click(),
	]);
	expect(JSON.parse(submission.postData()!)).toMatchObject({
		model: value,
		cwd: "/work",
		startInPlanMode: true,
	});
}

test("create form: keyboard reaches an unclipped source panel and Escape leaves the draft open", async () => {
	const { page, requests } = await start();
	try {
		await page.focus(trigger);
		await page.keyboard.press("ArrowDown");
		await page.waitForSelector(sourceButton, { visible: true });
		await page.click(sourceButton);
		const first = `${aside}[data-floating] [data-model-source="one:falcon"]`;
		await page.waitForFunction(
			(selector) => {
				const item = document.querySelector(selector);
				if (!item) return false;
				const { left, top, right, height } = item.getBoundingClientRect();
				return (
					right <= innerWidth &&
					item.contains(document.elementFromPoint(left + 12, top + height / 2))
				);
			},
			{},
			first,
		);
		await page.keyboard.press("Escape");
		await page.waitForSelector(`[data-model-option="${model}"]:focus`);
		await page.keyboard.press("ArrowRight");
		await page.waitForSelector(`${aside} [data-model-auto]:focus`);
		await page.keyboard.press("ArrowDown");
		await page.waitForSelector(`${first}:focus`);
		await page.keyboard.press("Enter");
		await page.waitForSelector(menu, { hidden: true });
		await submit(page, requests, "one:falcon");
	} finally {
		await page.close();
	}
}, 20_000);

test("create form: mobile provider browsing commits a concrete draft, not the predicted auto route", async () => {
	const { page, requests } = await start(true);
	try {
		await page.tap(trigger);
		await page.waitForSelector(sourceButton, { visible: true });
		await page.tap("[data-model-menu-mode]");
		await page.tap('[data-provider="two"]');
		const target = `${aside} [data-model-source="two:falcon"]`;
		await page.waitForSelector(target, { visible: true });
		expect(await page.$(`${aside}[data-floating]`)).toBeNull();
		await page.tap(target);
		await page.waitForSelector(menu, { hidden: true });
		await submit(page, requests, "two:falcon");
	} finally {
		await page.close();
	}
}, 20_000);

test("create form: dismiss search without closing the form and submit the summary reference intact", async () => {
	const { page, requests } = await start();
	try {
		await page.click(trigger);
		await page.waitForSelector(sourceButton, { visible: true });
		await page.focus(`${menu} input`);
		await page.keyboard.press("Escape");
		await page.waitForSelector(menu, { hidden: true });
		await page.waitForSelector('[data-draft-model="__default__"]', { visible: true });
		await page.click(trigger);
		await page.locator('[data-model-option="__summary__"]').click();
		await page.waitForSelector(menu, { hidden: true });
		expect(await page.$eval("[data-draft-source]", (node) => node.textContent)).toBe("One");
		await submit(page, requests, "__summary__");
	} finally {
		await page.close();
	}
}, 20_000);

test.each([false, true])(
	"create form (lazy: %s): dismissing parameter editing preserves the entire draft",
	async (lazy) => {
		const { page, requests } = await start(false, lazy);
		try {
			await page.focus(trigger);
			await page.keyboard.down("Shift");
			await page.keyboard.press("F10");
			await page.keyboard.up("Shift");
			const edit = '[data-quick="contextWindow"]';
			await page.waitForSelector(edit, { visible: true });
			expect(await page.$(menu)).toBeNull();
			await page.click(edit);
			await page.waitForSelector('[data-model-field="contextWindow"] input:focus');
			await page.keyboard.press("Escape");
			await page.waitForSelector('[data-model-field="contextWindow"]', { hidden: true });
			await page.waitForSelector(`${trigger}:focus`);
			await submit(page, requests, "__default__");
		} finally {
			await page.close();
		}
	},
	20_000,
);
