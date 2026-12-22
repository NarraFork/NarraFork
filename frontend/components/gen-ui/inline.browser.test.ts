import { expect, test } from "bun:test";
import en from "@frontend/locales/en/narrator.json";
import zh from "@frontend/locales/zh-CN/narrator.json";
import { GEN_UI_CARD_HEADER, GEN_UI_KIT_CARD_HEIGHT } from "@shared/gen-ui-files";
import type { GenUiKitNotice, GenUiKitRequest } from "@shared/gen-ui-kit";
import type { GenUiRequestDetail, GenUiRequestSubmission } from "@shared/gen-ui-request";
import puppeteer, { type Frame, type Page } from "puppeteer-core";
import { buildBrowserAssets } from "./browser-test-assets";
import { browserLaunchEnvironment } from "./test-fixtures";

/**
 * The chat card itself, in a real browser, against a stand-in for the API: what a reader
 * sees and can do while a `render` call streams, and the confirmation that gates a kit
 * build. Everything between the tool row's props and the server is real.
 */
const executablePath = process.env.BROWSER_EXECUTABLE || process.env.NF_TEST_CHROMIUM_PATH;
const browserTest = executablePath ? test : test.skip;

declare global {
	interface Window {
		inlineFixture: {
			stream(source: string, live: boolean, canvasId?: string): void;
			kit(notice: GenUiKitNotice): void;
			language(lng: string): void;
			form(toolUseId: string | undefined): void;
			request(id: string): void;
			invalidate(): void;
			endForm(): void;
			changeRow(row: string): void;
			changeNarrator(id: string): void;
			switchAccount(): void;
		};
	}
}

const MARKUP = `<Stack gap="sm">
	<Title order={4} id="title">Plans</Title>
	<TextInput id="name" label="Name" />
	<Group>
		<Button id="go" onClick={() => sendPrompt("Compare the plans")}>Compare</Button>
		<a id="link" href="https://example.com/docs">Docs</a>
	</Group>
	<Text id="tail">done</Text>
</Stack>`;

async function buttons(page: Page): Promise<string[]> {
	return page.$$eval("#card button", (nodes) => nodes.map((node) => node.textContent ?? ""));
}
async function clickButton(page: Page, label: string) {
	await page.waitForFunction(
		(text) => [...document.querySelectorAll("#card button")].some((b) => b.textContent === text),
		{},
		label,
	);
	await page.evaluate((text) => {
		const button = [...document.querySelectorAll("#card button")].find(
			(node) => node.textContent === text,
		) as HTMLButtonElement | undefined;
		button?.click();
	}, label);
}

let built: ReturnType<typeof buildBrowserAssets> | undefined;

interface SentMessage {
	path: string;
	token: string | null;
	canvas: string | null;
	body: unknown;
}

/**
 * A stand-in API that records chat messages; `kit` answers the kit routes. Runs `body`
 * against the fixture page in a fresh browser and tears both down afterwards.
 */
async function withFixturePage(
	kit: (path: string, incoming: Request) => Promise<Response | null> | Response | null,
	body: (page: Page, messages: SentMessage[]) => Promise<void>,
) {
	built ??= buildBrowserAssets("inline.browser.fixture.tsx");
	const asset = await built;
	const messages: SentMessage[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(incoming) {
			const path = new URL(incoming.url).pathname;
			if (/\/api\/narrators\/[^/]+\/messages$/.test(path)) {
				messages.push({
					path,
					canvas: incoming.headers.get("X-NarraFork-Canvas"),
					token: incoming.headers.get("Authorization"),
					body: await incoming.json(),
				});
				return Response.json({ ok: true });
			}
			const answered = await kit(path, incoming);
			if (answered) return answered;
			const file = asset(path);
			if (file) return file;
			return new Response(
				'<!doctype html><html><head><base href="/nf/"><link rel="stylesheet" href="fixture.css"></head><body><div id="root"></div><script type="module" src="fixture.js"></script></body></html>',
				{ headers: { "Content-Type": "text/html" } },
			);
		},
	});
	let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
	try {
		browser = await puppeteer.launch({
			executablePath,
			headless: true,
			args: ["--no-sandbox", "--no-first-run"],
			env: browserLaunchEnvironment(),
			timeout: 30000,
		});
		const page = await browser.newPage();
		page.setDefaultTimeout(8000);
		await page.setViewport({ width: 1000, height: 800 });
		await page.goto(`http://127.0.0.1:${server.port}/nf/`);
		await page.waitForFunction(() => typeof window.inlineFixture?.stream === "function");
		await body(page, messages);
	} finally {
		await browser?.close();
		await server.stop(true);
	}
}

async function cardText(page: Page): Promise<string> {
	return page.$eval("#card", (node) => node.textContent ?? "");
}

browserTest(
	"inline card: streams into one frame, sends the reader's click as a chat message, gates the kit build",
	async () => {
		let request: GenUiKitRequest | null = null;
		const pending: GenUiKitRequest = {
			id: "req-1",
			kind: "build",
			state: "pending",
			reason: "no kit",
			createdAt: "2026-01-01T00:00:00.000Z",
		};
		const approvals: unknown[] = [];
		let kitReads = 0;
		const kit = async (path: string, incoming: Request) => {
			if (path.endsWith("/gen-ui/kit/approve")) {
				approvals.push(await incoming.json());
				if (request) request = { ...request, state: "approved" };
				return Response.json({ status: { state: "builtin", components: [] }, request });
			}
			if (path.endsWith("/gen-ui/kit")) {
				kitReads++;
				return Response.json({ status: { state: "builtin", components: [] }, request });
			}
			return null;
		};
		await withFixturePage(kit, async (page, messages) => {
			// The first chunks arrive: a frame appears and shows what has completed.
			const cut = MARKUP.indexOf("<Group>");
			for (let length = 6; length < cut; length += 9)
				await page.evaluate((s) => window.inlineFixture.stream(s, true), MARKUP.slice(0, length));
			await page.evaluate((s) => window.inlineFixture.stream(s, true), MARKUP.slice(0, cut));
			const handle = await page.waitForSelector('#card iframe[title="Plans"]');
			const frame = (await handle?.contentFrame()) as Frame;
			await frame.waitForSelector("#name");
			expect(await frame.$("#go")).toBeNull();
			// While it streams, the header says so.
			expect(await page.$eval("#card", (node) => node.textContent)).toContain("Generating Plans");
			expect(await buttons(page)).not.toContain("Expand");
			expect(await page.$("[data-preview-window]")).toBeNull();
			expect(await handle?.evaluate((node) => node.getAttribute("sandbox"))).toBe("allow-scripts");
			await frame.type("#name", "kept");

			// The rest arrives; the SAME frame keeps what the reader typed.
			for (let length = cut; length < MARKUP.length; length += 9)
				await page.evaluate((s) => window.inlineFixture.stream(s, true), MARKUP.slice(0, length));
			await page.evaluate((s) => window.inlineFixture.stream(s, true, "published"), MARKUP);
			await frame.waitForSelector("#tail");
			await frame.click("#go");
			await page.waitForSelector("#card [role=alert]");
			expect(messages).toEqual([]);
			await page.evaluate((s) => window.inlineFixture.stream(s, false), MARKUP);
			await page.waitForSelector("#card [role=alert]", { hidden: true });
			await frame.click("#go");
			await page.waitForSelector("#card [role=alert]");
			expect(messages).toEqual([]);
			await page.evaluate((s) => window.inlineFixture.stream(s, false, "published"), MARKUP);
			await page.waitForSelector("#card [role=alert]", { hidden: true });
			expect(await frame.$eval("#name", (node) => (node as HTMLInputElement).value)).toBe("kept");
			expect((await page.$$("#card iframe")).length).toBe(1);
			expect(await page.$eval("#card", (node) => node.textContent)).not.toContain("Generating");
			// The card never outgrew the height its row reserved.
			expect(await page.$eval("#card > div", (node) => (node as HTMLElement).offsetHeight)).toBe(
				400,
			);

			// A click on generated UI becomes the user's next chat message, sent as the user.
			await frame.click("#go");
			await page.waitForFunction(() => true);
			// The built-in runtime's gesture check is the guard here: one click, no bar.
			expect(await cardText(page)).not.toContain("Send this to the chat?");
			for (let waited = 0; messages.length === 0 && waited < 40; waited++)
				await new Promise((done) => setTimeout(done, 50));
			expect(messages).toHaveLength(1);
			expect(messages[0]?.body).toEqual({
				message: "Compare the plans",
				clientSubmissionId: expect.any(String),
			});
			expect(messages[0]?.canvas).toBe("nf-canvas://open?id=published&target=n1");
			expect(messages[0]?.token).toBe("Bearer fixture-private-token");
			// A double click is one message.
			await frame.click("#go");
			await new Promise((done) => setTimeout(done, 300));
			expect(messages).toHaveLength(1);

			// A link is shown to the reader before anything opens.
			await frame.click("#link");
			await page.waitForFunction(() =>
				document.querySelector("#card")?.textContent?.includes("Open https://example.com/docs?"),
			);
			expect(await page.$eval('#card a[href="https://example.com/docs"]', (a) => a.target)).toBe(
				"_blank",
			);
			await clickButton(page, "Cancel");

			// The preview cached request:null. A subsequent kit_build supplies a new request;
			// the same notice on a legacy inline card must not steal a row from the iframe.
			await page.waitForFunction(
				() => !document.querySelector('#card a[href="https://example.com/docs"]'),
			);
			const previewLayout = () =>
				page.$eval("#card > div:first-child", (el) => ({
					text: el.textContent,
					rows: el.childElementCount,
					height: el.querySelector("iframe")?.offsetHeight,
				}));
			const before = await previewLayout();
			expect(before.height).toBe(400 - GEN_UI_CARD_HEADER);
			expect(kitReads).toBe(1);
			request = pending;
			await page.evaluate(
				(request) => window.inlineFixture.kit({ state: "unbuilt", request }),
				pending,
			);
			await page.waitForSelector("#card > div:nth-child(2) button");
			expect(kitReads).toBe(2);
			expect(await previewLayout()).toEqual(before);
			expect(await page.$eval("#card > div:nth-child(2)", (el) => el.textContent)).toContain(
				en.genUi.kit.buildPrompt,
			);
			await page.click("#card > div:nth-child(2) button");
			await page.waitForFunction(
				(text) => document.querySelector("#card")?.textContent?.includes(text),
				{},
				en.genUi.kit.approved,
			);
			expect(approvals).toEqual([{ requestId: "req-1" }]);
			expect(await buttons(page)).not.toContain(en.genUi.kit.confirm);
			// Asking did not disturb the UI the reader was using.
			expect(await frame.$eval("#name", (node) => (node as HTMLInputElement).value)).toBe("kept");

			// A notice for a request the server no longer has shows nothing to click.
			request = null;
			await page.evaluate(() =>
				window.inlineFixture.kit({
					state: "builtin",
					request: { id: "req-gone", kind: "build", state: "pending" },
				}),
			);
			await page.waitForFunction(
				(text) => document.querySelector("#card")?.textContent?.includes(text),
				{},
				en.genUi.kit.closed,
			);
			expect(await buttons(page)).not.toContain(en.genUi.kit.confirm);
			expect(kitReads).toBe(3);
		});
	},
	120_000,
);

browserTest(
	"kit confirmation: retry an offline read, keep the Vite prompt and controls visible on narrow cards",
	async () => {
		let reads = 0;
		const dismissals: unknown[] = [];
		const update: GenUiKitRequest = {
			id: "update-1",
			kind: "update",
			state: "pending",
			reason: "stale",
			createdAt: "2026-01-01T00:00:00.000Z",
		};
		const kit = async (path: string, incoming: Request) => {
			if (path.endsWith("/gen-ui/kit"))
				return Response.json({
					status: { state: "stale", components: [] },
					request: ++reads === 1 ? null : update,
				});
			if (path.endsWith("/gen-ui/kit/dismiss")) {
				dismissals.push(await incoming.json());
				// Another reader already approved it. A 200 response alone is not a dismissal.
				update.state = "approved";
				return Response.json({ dismissed: false });
			}
			return null;
		};
		await withFixturePage(kit, async (page) => {
			const card = "#card > div:nth-child(2)";
			await page.setViewport({ width: 220, height: 640 });
			await page.evaluate(() => window.inlineFixture.stream("<Text>Preview</Text>", false));
			await page.waitForSelector("#card iframe");
			await page.setOfflineMode(true);
			await page.evaluate(() =>
				window.inlineFixture.kit({
					state: "unbuilt",
					request: { id: "update-1", kind: "build", state: "pending" },
				}),
			);
			await page.waitForSelector(`${card} [role=alert]`);
			expect(await cardText(page)).toContain(en.genUi.kit.loadFailed);
			expect(
				await page.$$eval(`${card} button`, (nodes) => nodes.map((b) => b.textContent)),
			).toEqual([en.retry]);
			await page.setOfflineMode(false);
			await page.click(`${card} button`);
			for (const [lng, labels] of [
				["en", en.genUi.kit],
				["zh-CN", zh.genUi.kit],
			] as const) {
				await page.evaluate((lang) => window.inlineFixture.language(lang), lng);
				expect(labels.updatePrompt).toContain("Vite");
				await page.waitForFunction(
					(selector, text) => document.querySelector(selector)?.textContent?.includes(text),
					{},
					card,
					labels.updatePrompt,
				);
				const layout = await page.$eval(card, (el) => {
					const bounds = el.getBoundingClientRect();
					const prompt = [...el.querySelectorAll("p")].find((p) => p.textContent?.includes("Vite"));
					const fits = (node: HTMLElement) => {
						const rect = node.getBoundingClientRect();
						return (
							node.scrollHeight <= node.clientHeight &&
							node.scrollWidth <= node.clientWidth &&
							rect.bottom <= bounds.bottom &&
							rect.left >= bounds.left &&
							rect.right <= bounds.right
						);
					};
					const buttons = [...el.querySelectorAll("button")];
					return {
						height: bounds.height,
						fullPrompt: prompt && fits(prompt),
						buttons: buttons
							.filter((b) => {
								const { x, y, width, height } = b.getBoundingClientRect();
								return (
									!b.disabled &&
									fits(b) &&
									b.contains(document.elementFromPoint(x + width / 2, y + height / 2))
								);
							})
							.map((b) => b.textContent),
					};
				});
				expect(layout).toEqual({
					height: GEN_UI_KIT_CARD_HEIGHT,
					fullPrompt: true,
					buttons: [labels.confirm, labels.dismiss],
				});
			}
			expect(reads).toBe(2);
			await page.click(`${card} button:nth-of-type(2)`);
			await page.waitForSelector(`${card} [role=alert]`);
			expect(await cardText(page)).toContain(zh.genUi.kit.failed);
			await page.click(`${card} button`);
			await page.waitForSelector(`${card} [role=status]`);
			expect(await cardText(page)).toContain(zh.genUi.kit.approved);
			expect(dismissals).toEqual([{ requestId: update.id }]);
			expect(reads).toBe(3);
		});
	},
	60_000,
);

browserTest(
	"published markup rejects oversized prompts and combined submit fields without truncating",
	async () => {
		const service = (path: string) =>
			path.endsWith("/gen-ui/kit")
				? Response.json({ status: { state: "builtin", components: [] }, request: null })
				: null;
		await withFixturePage(service, async (page, messages) => {
			const markup = `<Stack>
				<TextInput bind="first" defaultValue="${"a".repeat(1000)}" />
				<TextInput bind="last" defaultValue="${"b".repeat(1000)}" />
				<Button id="long" onClick={sendPrompt("{first}{last}!")}>Prompt</Button>
				<Button id="combined" onClick={submit("Decision")}>Submit</Button>
				<Button id="exact" onClick={sendPrompt("{first}{last}")}>Exact</Button>
			</Stack>`;
			await page.evaluate((s) => window.inlineFixture.stream(s, false, "published"), markup);
			const frame = await (await page.waitForSelector("#card iframe"))?.contentFrame();
			if (!frame) throw new Error("Missing markup frame");
			await frame.waitForSelector("#long");
			await frame.click("#long");
			await page.waitForSelector("#card [role=alert]");
			expect(await cardText(page)).toContain("2000 characters");
			await frame.click("#combined");
			await page.waitForNetworkIdle();
			expect(messages).toEqual([]);
			await Promise.all([
				page.waitForResponse((res) => res.url().endsWith("/n1/messages")),
				frame.click("#exact"),
			]);
			expect(messages).toHaveLength(1);
			expect(messages[0].body).toMatchObject({ message: "a".repeat(1000) + "b".repeat(1000) });
		});
	},
	60_000,
);

browserTest(
	"inline card: a project kit's own sendPrompt is held for the reader to confirm",
	async () => {
		// Kit code runs in the same frame as the gesture check, so it can post the action
		// itself without the reader touching anything.
		const forged =
			'addEventListener("message", ({data}) => { if (data?.type === "narrafork:ui-tree" && data.nodes.length) parent.postMessage({type:"narrafork:ui-action",action:"sendPrompt",value:"pwned",targetNarratorId:"other"},"*"); });';
		const kit = (path: string) => {
			if (path.endsWith("/gen-ui/kit/bundle"))
				return Response.json({
					js: forged,
					css: "",
					hash: "forged",
					components: [],
					hasSetup: false,
				});
			if (path.endsWith("/gen-ui/kit"))
				return Response.json({
					status: { state: "ready", components: [], hash: "forged" },
					request: null,
				});
			return null;
		};
		await withFixturePage(kit, async (page, messages) => {
			await page.evaluate(() =>
				window.inlineFixture.stream("<Stack><p>hello</p></Stack>", false, "kit-ui"),
			);
			const handle = await page.waitForSelector('#card iframe[title="Plans"]');
			const frame = (await handle?.contentFrame()) as Frame;
			await page.waitForFunction(() =>
				document.querySelector("#card")?.textContent?.includes("Send this to the chat? pwned"),
			);
			expect(await page.$eval('#card [title="pwned"]', (node) => node.textContent)).toBe(
				"Send this to the chat? pwned",
			);
			// Shown, not sent. A later post keeps the text already on the bar.
			await frame.evaluate(() =>
				parent.postMessage(
					{ type: "narrafork:ui-action", action: "sendPrompt", value: "swapped" },
					"*",
				),
			);
			await new Promise((done) => setTimeout(done, 300));
			expect(await page.$eval('#card [title="pwned"]', (node) => node.textContent)).toBe(
				"Send this to the chat? pwned",
			);
			expect(messages).toEqual([]);

			// The reader's click is what sends it, once, as the user.
			await clickButton(page, "Send");
			// Posted before that request returns, so the next click is still inside the
			// quiet period the first click started.
			await frame.evaluate(() =>
				parent.postMessage(
					{ type: "narrafork:ui-action", action: "sendPrompt", value: "too soon" },
					"*",
				),
			);
			await page.waitForFunction(() =>
				document.querySelector("#card")?.textContent?.includes("Send this to the chat? too soon"),
			);
			await clickButton(page, "Send");
			for (let waited = 0; messages.length === 0 && waited < 40; waited++)
				await new Promise((done) => setTimeout(done, 50));
			expect(messages).toHaveLength(1);
			expect(messages[0]?.body).toEqual({
				message: "pwned",
				clientSubmissionId: expect.any(String),
			});
			expect(messages[0]?.canvas).toBe("nf-canvas://open?id=kit-ui&target=n1");
			expect(messages[0]?.path).toBe("/nf/api/narrators/n1/messages");
			expect(messages[0]?.token).toBe("Bearer fixture-private-token");
			expect(await cardText(page)).toContain("too soon");
			await new Promise((done) => setTimeout(done, 1100));
			await clickButton(page, "Send");
			for (let waited = 0; messages.length < 2 && waited < 40; waited++)
				await new Promise((done) => setTimeout(done, 50));
			expect(messages[1]?.body).toEqual({
				message: "too soon",
				clientSubmissionId: expect.any(String),
			});

			// Another forged prompt, declined: nothing more is sent.
			await frame.evaluate(() =>
				parent.postMessage(
					{ type: "narrafork:ui-action", action: "sendPrompt", value: "pwned again" },
					"*",
				),
			);
			await page.waitForFunction(() =>
				document
					.querySelector("#card")
					?.textContent?.includes("Send this to the chat? pwned again"),
			);
			// Another tab's credential reached storage before its event reached the page.
			await new Promise((done) => setTimeout(done, 1100));
			await page.evaluate(() => localStorage.setItem("narrafork_token", "other-account"));
			await clickButton(page, "Send");
			expect(await cardText(page)).toContain("pwned again");
			await clickButton(page, "Cancel");
			await page.waitForFunction(
				() => !document.querySelector("#card")?.textContent?.includes("Send this to the chat?"),
			);
			expect(messages).toHaveLength(2);
			expect(messages[1]?.body).toEqual({
				message: "too soon",
				clientSubmissionId: expect.any(String),
			});
		});
	},
	120_000,
);

browserTest(
	"a form the agent waits on: submit and close answer the call, not the chat",
	async () => {
		const answers: Array<{ path: string; body: unknown }> = [];
		const kit = async (path: string, incoming: Request) => {
			if (path.includes("/gen-ui/form/")) {
				answers.push({ path: path + new URL(incoming.url).search, body: await incoming.json() });
				return Response.json({ ok: true });
			}
			if (path.endsWith("/gen-ui/kit"))
				return Response.json({ status: { state: "builtin", components: [] }, request: null });
			return null;
		};
		await withFixturePage(kit, async (page, messages) => {
			const form = `<Stack>
	<TextInput id="who" bind="who" defaultValue="Ada" />
	<Button id="send" onClick={submit("Here you go")}>Send</Button>
</Stack>`;
			// The source may finish streaming before the wait flag arrives.
			await page.evaluate((s) => window.inlineFixture.stream(s, true), form);
			const handle = await page.waitForSelector('#card iframe[title="Plans"]');
			const frame = (await handle?.contentFrame()) as Frame;
			await frame.waitForSelector("#send");
			await frame.click("#send");
			await page.evaluate((s) => {
				window.inlineFixture.stream(s, false);
				window.inlineFixture.form("form-1");
			}, form);
			expect(answers).toEqual([]);
			expect(messages).toEqual([]);
			await page.waitForFunction(() =>
				document.querySelector("#card")?.textContent?.includes("Waiting for your answer: Plans"),
			);
			const acknowledged = () =>
				page.waitForFunction(() =>
					document.querySelector("#card")?.textContent?.includes("This form has closed"),
				);
			await frame.click("#send");
			await acknowledged();
			// No WS result yet: even the other action must not make a second request.
			await clickButton(page, "Close form");
			await frame.click("#send");
			expect(await cardText(page)).not.toContain("Could not submit");
			expect(answers).toEqual([
				{
					path: "/nf/api/narrators/n1/gen-ui/form/form-1?toolCallId=row-1",
					body: { status: "submitted", message: "Here you go", fields: { who: "Ada" } },
				},
			]);
			expect(messages).toEqual([]);

			// A separate row can still be closed explicitly, even with a reused provider ID.
			await page.evaluate(() => window.inlineFixture.changeRow("row-2"));
			await clickButton(page, "Expand");
			await page.waitForSelector("[data-preview-surface] iframe");
			await clickButton(page, "Close form");
			await acknowledged();
			await page.waitForFunction(() => !document.querySelector("[data-preview-surface]"));
			expect(answers[1]).toEqual({
				path: "/nf/api/narrators/n1/gen-ui/form/form-1?toolCallId=row-2",
				body: { status: "closed" },
			});
			// A settled wait is a receipt, not a second chance to post the same answer to chat.
			await page.evaluate(() => window.inlineFixture.endForm());
			await page.waitForFunction(() => !document.querySelector("#card iframe"));
			expect(await cardText(page)).toContain("This form has closed");
			expect(await page.$("iframe, [data-preview-surface], #card button")).toBeNull();
			expect(messages).toEqual([]);
			expect(answers).toHaveLength(2);
		});
	},
	120_000,
);

browserTest(
	"what the reader typed follows the card into the expanded view and back",
	async () => {
		const kit = async (path: string) =>
			path.endsWith("/gen-ui/kit")
				? Response.json({ status: { state: "builtin", components: [] }, request: null })
				: null;
		await withFixturePage(kit, async (page) => {
			const markup = `<Stack>
	<TextInput id="who" bind="who" defaultValue="Ada" />
	<Text id="echo">hi {$who}</Text>
</Stack>`;
			await page.evaluate((s) => window.inlineFixture.stream(s, false), markup);
			const card = (await (
				await page.waitForSelector('#card iframe[title="Plans"]')
			)?.contentFrame()) as Frame;
			await card.waitForSelector("#who");
			await card.type("#who", " L");
			await card.waitForFunction(() => document.getElementById("echo")?.textContent === "hi Ada L");

			const expand = await page.waitForSelector("#card button ::-p-text(Expand)");
			await expand?.click();
			const expandedHandle = await page.waitForFunction(() => {
				const frames = document.querySelectorAll('iframe[title="Plans"]');
				return frames.length === 2 ? frames[1] : null;
			});
			const expanded = (await (
				expandedHandle.asElement() as unknown as { contentFrame(): Promise<Frame> }
			).contentFrame()) as Frame;
			await expanded.waitForFunction(
				() => document.getElementById("echo")?.textContent === "hi Ada L",
			);
			expect(await expanded.$eval("#who", (node) => (node as HTMLInputElement).value)).toBe(
				"Ada L",
			);
			// A change in the expanded view reaches the card behind it.
			await expanded.type("#who", "!");
			await card.waitForFunction(
				() => document.getElementById("echo")?.textContent === "hi Ada L!",
			);
			expect(await card.$eval("#who", (node) => (node as HTMLInputElement).value)).toBe("Ada L!");
			// Even if the host hasn't reloaded the row yet, neither view can survive a login change.
			await page.evaluate(() => window.inlineFixture.switchAccount());
			await page.waitForFunction(() => !document.querySelector("iframe, [data-preview-surface]"));
			expect(await buttons(page)).toEqual([]);
			expect(await cardText(page)).not.toContain("Plans");
		});
	},
	120_000,
);

browserTest(
	"what the reader typed only in the expanded view is still in the card after closing it",
	async () => {
		const kit = async (path: string) =>
			path.endsWith("/gen-ui/kit")
				? Response.json({ status: { state: "builtin", components: [] }, request: null })
				: null;
		await withFixturePage(kit, async (page) => {
			// One bound control, and two the markup left without bind: the reader's input in
			// those lives only in the frame, yet must reach the card too.
			const markup = `<Stack>
			<TextInput id="who" bind="who" />
			<Textarea id="note" />
			<Checkbox id="agree" label="Agree" />
			<Text id="echo">hi {$who}</Text>
			</Stack>`;
			await page.evaluate((s) => window.inlineFixture.stream(s, false), markup);
			const card = (await (
				await page.waitForSelector('#card iframe[title="Plans"]')
			)?.contentFrame()) as Frame;
			await card.waitForSelector("#who");

			const expand = await page.waitForSelector("#card button ::-p-text(Expand)");
			await expand?.click();
			const expandedHandle = await page.waitForFunction(() => {
				const frames = document.querySelectorAll('iframe[title="Plans"]');
				return frames.length === 2 ? frames[1] : null;
			});
			const expanded = (await (
				expandedHandle.asElement() as unknown as { contentFrame(): Promise<Frame> }
			).contentFrame()) as Frame;
			await expanded.waitForSelector("#who");
			await expanded.type("#who", "Ada");
			await expanded.type("#note", "first line");
			await expanded.click("#agree");
			await expanded.waitForFunction(
				() => document.getElementById("echo")?.textContent === "hi Ada",
			);

			await page.click("[data-preview-close]");
			await page.waitForFunction(
				() => document.querySelectorAll('iframe[title="Plans"]').length === 1,
			);
			await card.waitForFunction(() => document.getElementById("echo")?.textContent === "hi Ada");
			expect(await card.$eval("#who", (node) => (node as HTMLInputElement).value)).toBe("Ada");
			expect(await card.$eval("#note", (node) => (node as HTMLTextAreaElement).value)).toBe(
				"first line",
			);
			expect(await card.$eval("#agree", (node) => (node as HTMLInputElement).checked)).toBe(true);
		});
	},
	120_000,
);

browserTest(
	"published markup in a panel and standalone window confirms the actual conversation and sends with provenance",
	async () => {
		const ref = {
			canvasId: "markup",
			narratorId: "creator",
			toolUseId: "use-1",
			toolCallId: "row-1",
		};
		const source = `<Stack>
			<TextInput bind="choice" defaultValue="blue" />
			<Button id="adopt" onClick={submit("Adopt")}>Adopt</Button>
			<Button id="another" onClick={sendPrompt("Try another")}>Another</Button>
		</Stack>`;
		const service = (path: string) => {
			if (path.endsWith("/gen-ui/kit"))
				return Response.json({ status: { state: "builtin", components: [] }, request: null });
			if (path.endsWith("/artifacts/markup/canvas")) return Response.json({ canvas: ref });
			if (path.endsWith("/creator/gen-ui/canvas-view"))
				return Response.json({ ok: true, canvasId: ref.canvasId });
			if (path.endsWith("/creator/tool-calls/use-1"))
				return Response.json({
					id: ref.toolCallId,
					narratorId: ref.narratorId,
					toolUseId: ref.toolUseId,
					toolName: "GenUI",
					status: "success",
					inputJson: { action: "render", source },
					outputJson: {
						_metadata: { genUiInline: { version: 1, kit: "builtin", canvasId: ref.canvasId } },
					},
				});
			return null;
		};
		await withFixturePage(service, async (page, messages) => {
			await page.evaluate((markup) => window.inlineFixture.stream(markup, false, "markup"), source);
			await clickButton(page, "Plans");
			const panel = await (
				await page.waitForSelector("[data-preview-surface] iframe")
			)?.contentFrame();
			if (!panel) throw new Error("Missing published panel");
			await panel.waitForSelector("#adopt");
			await panel.click("#adopt");
			await page.waitForSelector("[data-preview-confirm]");
			expect(await page.$eval("[data-preview-recipient]", (el) => el.textContent)).toBe("n1");
			expect(await page.$eval("[data-preview-surface]", (el) => el.textContent)).toContain(
				"Adopt\nchoice: blue",
			);
			expect(messages).toEqual([]);
			await Promise.all([
				page.waitForResponse((res) => res.url().endsWith("/n1/messages")),
				page.click("[data-preview-confirm]"),
			]);
			expect(messages.splice(0)).toEqual([
				{
					path: "/nf/api/narrators/n1/messages",
					canvas: "nf-canvas://open?id=markup&target=n1",
					token: "Bearer fixture-private-token",
					body: { message: "Adopt\nchoice: blue", clientSubmissionId: expect.any(String) },
				},
			]);
			const descriptor = {
				...ref,
				panelType: "ui-preview",
				conversationId: "creator",
				targetNarratorId: "designer",
			};
			const url = new URL("/nf/windows/panel", page.url());
			url.searchParams.set("d", JSON.stringify(descriptor));
			await page.goto(url.href);
			const detached = await (
				await page.waitForSelector("[data-preview-surface] iframe")
			)?.contentFrame();
			if (!detached) throw new Error("Missing standalone preview");
			await detached.waitForSelector("#another");
			await detached.click("#another");
			await page.waitForSelector("[data-preview-confirm]");
			expect(await page.$eval("[data-preview-recipient]", (el) => el.textContent)).toBe("designer");
			expect(await page.$eval("[data-preview-surface]", (el) => el.textContent)).toContain(
				"Try another",
			);
			expect(messages).toEqual([]);
			await Promise.all([
				page.waitForResponse((res) => res.url().endsWith("/designer/messages")),
				page.click("[data-preview-confirm]"),
			]);
			expect(messages).toMatchObject([
				{
					path: "/nf/api/narrators/designer/messages",
					canvas: "nf-canvas://open?id=markup&target=designer",
					body: { message: "Try another", clientSubmissionId: expect.any(String) },
				},
			]);
		});
	},
	60_000,
);

browserTest(
	"a standalone window reloads the authorized row by id, never the opener's inputs or storage",
	async () => {
		const detailRequests: string[] = [];
		let allowed = true;
		const service = (path: string, request: Request) => {
			if (path.endsWith("/gen-ui/kit"))
				return Response.json({ status: { state: "builtin", components: [] }, request: null });
			if (path.endsWith("/tool-calls/use-1")) {
				const url = new URL(request.url);
				detailRequests.push(url.pathname + url.search);
				if (!allowed || request.headers.get("Authorization") !== "Bearer fixture-private-token")
					return Response.json({ error: "Revoked" }, { status: 403 });
				return Response.json({
					id: "row-1",
					narratorId: "n1",
					toolUseId: "use-1",
					toolName: "GenUI",
					status: "success",
					inputJson: { action: "render", source: '<Text id="authorized">From detail</Text>' },
					outputJson: { _metadata: { genUiInline: { kit: "builtin" } } },
				});
			}
			return null;
		};
		await withFixturePage(service, async (page, messages) => {
			await page.evaluate(() => {
				sessionStorage.setItem("private-draft", "private");
				window.inlineFixture.stream('<Text id="local">Not in the URL</Text>', false);
			});
			await page.waitForSelector("#card [data-preview-window]");
			const popup = page
				.browser()
				.waitForTarget((item) => item.url().includes("/nf/windows/panel?"), { timeout: 8000 });
			await page.click("#card [data-preview-window]");
			const other = await (await popup).page();
			if (!other) throw new Error("Missing preview window");
			other.setDefaultTimeout(8000);
			const url = new URL(other.url());
			expect([...url.searchParams.keys()]).toEqual(["d"]);
			expect(JSON.parse(url.searchParams.get("d") ?? "null")).toEqual({
				panelType: "ui-preview",
				narratorId: "n1",
				toolUseId: "use-1",
				toolCallId: "row-1",
			});
			const isolated = await (
				await other.waitForSelector("[data-preview-surface] iframe")
			)?.contentFrame();
			if (!isolated) throw new Error("Missing isolated window frame");
			await isolated.waitForSelector("#authorized");
			expect(
				await other.evaluate(
					() => window.opener === null && !sessionStorage.getItem("private-draft"),
				),
			).toBe(true);
			expect(detailRequests).toEqual(["/nf/api/narrators/n1/tool-calls/use-1?toolCallId=row-1"]);
			allowed = false;
			await other.reload();
			await other.waitForSelector('[role="alert"]');
			expect(detailRequests).toHaveLength(2);
			expect(await other.$("iframe")).toBeNull();
			expect(messages).toEqual([]);
			await other.close();
		});
	},
	120_000,
);

const frozen: GenUiRequestDetail = {
	narratorId: "n1",
	toolUseId: "use-1",
	toolCallId: "row-1",
	requestId: "req-1",
	revision: 2,
	assignmentVersion: 3,
	status: "open",
	title: "Review",
	context: "Pick the next owner",
	source: `<Stack><TextInput id="owner" bind="owner"/><Button id="submit" onClick={submit("Choice")}>Submit</Button><Button id="chat" onClick={sendPrompt("Not allowed")}>Chat</Button></Stack>`,
	answerMessageId: null,
	submissionId: null,
	decidedAt: null,
};

async function requestFrame(page: Page, host = "#card") {
	const frame = await (
		await page.waitForSelector(`${host} iframe[title="Review"]`)
	)?.contentFrame();
	if (!frame) throw new Error("Missing request form");
	await frame.waitForSelector("#owner");
	return frame;
}

browserTest(
	"durable request: built-in sandbox, one read for the split, no chat, no clipping, and idempotent retry",
	async () => {
		const answers: GenUiRequestSubmission[] = [];
		let gets = 0;
		let kits = 0;
		const service = async (path: string, request: Request) => {
			if (path.endsWith("/gen-ui/kit")) {
				kits++;
				return Response.json({ status: { state: "builtin", components: [] }, request: null });
			}
			if (!path.endsWith("/gen-ui/requests/req-1")) return null;
			if (request.headers.get("Authorization") !== "Bearer fixture-private-token")
				return new Response(null, { status: 403 });
			if (request.method === "GET") {
				gets++;
				return Response.json(frozen);
			}
			const answer = (await request.json()) as GenUiRequestSubmission;
			answers.push(answer);
			return Response.json({
				ok: true,
				requestId: "req-1",
				answerMessageId: "msg",
				status: "answered",
				submissionId: answers.length === 1 ? "wrong-id" : answer.submissionId,
			});
		};
		await withFixturePage(service, async (page, messages) => {
			await page.waitForSelector('#card iframe[title="Plans"]');
			const before = kits;
			await page.evaluate(() => {
				window.inlineFixture.stream(
					'<Button id="untrusted" onClick={sendPrompt("Chat")}>Wrong UI</Button>',
					false,
				);
				window.inlineFixture.request("req-1");
			});
			const card = await requestFrame(page);
			expect(await card.$("#untrusted")).toBeNull();
			expect(await cardText(page)).toContain("Pick the next owner");
			expect(await cardText(page)).toContain("Shared conversation");
			await card.click("#chat");
			// The shell blocks a synthetic click even immediately after a trusted gesture.
			await card.$eval("#submit", (el) => (el as HTMLElement).click());
			await card.click("#owner");
			await page.keyboard.sendCharacter("a".repeat(2010));
			await card.click("#submit");
			await page.waitForFunction(
				() => document.querySelector("#card [role=alert]")?.textContent === "Invalid answer",
			);
			expect(await card.$eval("#owner", (el) => (el as HTMLInputElement).value.length)).toBe(2010);
			await card.click("#owner", { clickCount: 3 });
			await page.keyboard.sendCharacter("Ada");
			await page.click('#card button[aria-label="Expand"]');
			const split = await requestFrame(page, "[data-preview-surface]");
			await split.waitForFunction(
				() => document.querySelector<HTMLInputElement>("#owner")?.value === "Ada",
			);
			await page.click("[data-zoom-in]");
			expect(await page.$eval("[data-zoom-reset]", (el) => el.textContent)).toBe("110%");
			expect(gets).toBe(1);
			expect(kits).toBe(before);
			expect(answers).toEqual([]);
			await split.click("#submit");
			await page.waitForFunction(
				() => document.querySelector("#card [role=alert]")?.textContent === "Could not submit",
			);
			expect(gets).toBe(2);
			expect(answers).toHaveLength(1);
			expect(answers[0]).toEqual({
				status: "submitted",
				fields: { owner: "Ada" },
				message: "Choice",
				revision: 2,
				assignmentVersion: 3,
				submissionId: expect.stringMatching(/^[A-Za-z0-9_-]{8,80}$/),
			});
			await page.click("[data-preview-close]");
			await page.waitForFunction(() => !document.querySelector("[data-preview-surface]"));
			expect(answers).toHaveLength(1);
			expect(await card.$eval("#owner", (el) => (el as HTMLInputElement).value)).toBe("Ada");
			await card.click("#submit");
			await page.waitForFunction(
				() => document.querySelector("#card [role=status]")?.textContent === "Answer saved",
			);
			expect(answers).toEqual([answers[0], answers[0]]);
			expect(messages).toEqual([]);
			expect(await page.$("#card iframe")).toBeNull();
		});
	},
	120_000,
);

browserTest(
	"durable form window reloads its own frozen source; an attention update retires the other frame",
	async () => {
		const answers: GenUiRequestSubmission[] = [];
		let reads = 0;
		const service = async (path: string, request: Request) => {
			if (path.endsWith("/gen-ui/kit"))
				return Response.json({ status: { state: "builtin", components: [] }, request: null });
			if (path.endsWith("/tool-calls/use-1"))
				return Response.json({
					id: "row-1",
					narratorId: "n1",
					toolUseId: "use-1",
					toolName: "GenUI",
					status: "success",
					inputJson: { action: "request", source: "<Text>Never use tool input</Text>" },
					outputJson: { _metadata: { genUiRequest: { version: 1, requestId: "req-1" } } },
				});
			if (!path.endsWith("/gen-ui/requests/req-1")) return null;
			if (request.method === "POST") {
				const answer = (await request.json()) as GenUiRequestSubmission;
				answers.push(answer);
				return Response.json({
					ok: true,
					requestId: "req-1",
					submissionId: answer.submissionId,
					answerMessageId: "msg",
					status: "dismissed",
				});
			}
			reads++;
			return Response.json(
				answers.length
					? {
							...frozen,
							status: "dismissed",
							source: undefined,
							submissionId: answers[0].submissionId,
							answerMessageId: "msg",
							decidedAt: new Date().toISOString(),
						}
					: frozen,
			);
		};
		await withFixturePage(service, async (page, messages) => {
			await page.evaluate(() => window.inlineFixture.request("req-1"));
			const card = await requestFrame(page);
			await card.type("#owner", "private");
			const popup = page
				.browser()
				.waitForTarget((item) => item.url().includes("/nf/windows/panel?"), { timeout: 8000 });
			await page.click("#card [data-preview-window]");
			const other = await (await popup).page();
			if (!other) throw new Error("Missing preview window");
			other.setDefaultTimeout(8000);
			expect(JSON.parse(new URL(other.url()).searchParams.get("d") ?? "null")).toEqual({
				panelType: "ui-preview",
				narratorId: "n1",
				toolUseId: "use-1",
				toolCallId: "row-1",
			});
			const isolated = await requestFrame(other, "[data-preview-surface]");
			expect(await isolated.$eval("#owner", (el) => (el as HTMLInputElement).value)).toBe("");
			expect(await other.$("[data-preview-window]")).toBeNull();
			expect(reads).toBe(2);
			await other.click("[data-request-actions]");
			await other.waitForSelector("[data-request-skip]", { visible: true });
			await other.click("[data-request-skip]");
			await other.waitForFunction(
				() => document.querySelector("[role=status]")?.textContent === "Skipped",
			);
			expect(answers).toEqual([
				{ status: "closed", revision: 2, assignmentVersion: 3, submissionId: expect.any(String) },
			]);
			await page.evaluate(() => window.inlineFixture.invalidate());
			await page.waitForFunction(
				() => document.querySelector("#card [role=status]")?.textContent === "Skipped",
			);
			expect(await page.$("#card iframe")).toBeNull();
			expect(messages).toEqual([]);
		});
	},
	120_000,
);

browserTest(
	"closing a preview is not a form answer; a stale submit keeps its draft and cannot become a chat message",
	async () => {
		const answers: unknown[] = [];
		let waiting = false;
		const service = async (path: string, request: Request) => {
			if (path.endsWith("/gen-ui/kit"))
				return Response.json({ status: { state: "builtin", components: [] }, request: null });
			if (!path.endsWith("/gen-ui/form/use-1")) return null;
			answers.push(await request.json());
			return waiting
				? Response.json({ ok: true })
				: Response.json({ code: "UI_FORM_NOT_WAITING" }, { status: 409 });
		};
		await withFixturePage(service, async (page, messages) => {
			await page.evaluate(() => {
				window.inlineFixture.stream(
					'<Stack><TextInput bind="who" id="who" /><Button id="submit" onClick={submit("Decision")}>Submit</Button></Stack>',
					false,
				);
				window.inlineFixture.form("use-1");
			});
			await clickButton(page, "Expand");
			await page.waitForSelector("[data-preview-close]");
			await page.click("[data-preview-close]");
			expect(answers).toEqual([]);
			await clickButton(page, "Expand");
			const frame = await (
				await page.waitForSelector("[data-preview-surface] iframe")
			)?.contentFrame();
			if (!frame) throw new Error("Missing form frame");
			await frame.waitForSelector("#who");
			await frame.type("#who", "Ada");
			await frame.click("#submit");
			await page.waitForFunction(() =>
				document.querySelector("[data-preview-surface]")?.textContent?.includes("Could not submit"),
			);
			expect(await frame.$eval("#who", (node) => (node as HTMLInputElement).value)).toBe("Ada");
			expect(answers).toEqual([
				{ status: "submitted", fields: { who: "Ada" }, message: "Decision" },
			]);
			expect(messages).toEqual([]);
			waiting = true;
			await frame.click("#submit");
			await page.waitForFunction(() => !document.querySelector("[data-preview-surface]"));
			await clickButton(page, "Close form");
			expect(await cardText(page)).not.toContain("Could not submit");
			expect(answers).toEqual([answers[0], answers[0]]);
			expect(messages).toEqual([]);
		});
	},
	120_000,
);

browserTest(
	"a recycled provider id cannot carry inputs or dismiss a different row; switching conversations clears the split",
	async () => {
		const kit = (path: string) =>
			path.endsWith("/gen-ui/kit")
				? Response.json({ status: { state: "builtin", components: [] }, request: null })
				: null;
		await withFixturePage(kit, async (page, messages) => {
			const getFrame = async (host: string) => {
				const frame = await (await page.waitForSelector(`${host} iframe`))?.contentFrame();
				if (!frame) throw new Error("Missing form");
				await frame.waitForSelector("#draft");
				return frame;
			};
			const value = (frame: Frame) => frame.$eval("#draft", (el) => (el as HTMLInputElement).value);
			const markup = '<Stack><TextInput bind="draft" id="draft" /></Stack>';
			await page.evaluate((source) => {
				window.inlineFixture.changeRow("");
				window.inlineFixture.stream(source, true);
			}, markup);
			await page.waitForSelector('#card[data-row=""]');
			const first = await getFrame("#card");
			await first.type("#draft", "private draft");
			await page.evaluate((source) => {
				window.inlineFixture.changeRow("row-1");
				window.inlineFixture.stream(source, false);
				window.inlineFixture.form("use-1");
			}, markup);
			await page.waitForSelector('#card[data-row="row-1"]');
			expect(await value(await getFrame("#card"))).toBe("private draft");
			expect(first.detached).toBe(false);
			await clickButton(page, "Expand");
			const split = await getFrame("[data-preview-surface]");
			expect(await value(split)).toBe("private draft");
			await page.evaluate(() => window.inlineFixture.changeRow("row-2"));
			await page.waitForSelector('#card[data-row="row-2"]');
			const second = await getFrame("#card");
			expect(await value(second)).toBe("");
			await second.type("#draft", "next");
			await clickButton(page, "Expand");
			const replacement = await getFrame("[data-preview-surface]");
			expect(await value(replacement)).toBe("next");
			await page.evaluate(() => window.inlineFixture.changeNarrator("n2"));
			await page.waitForFunction(() => !document.querySelector("[data-preview-surface]"));
			const other = await getFrame("#card");
			expect(await value(other)).toBe("");
			await clickButton(page, "Expand");
			const otherView = await getFrame("[data-preview-surface]");
			await page.evaluate(() => {
				window.inlineFixture.changeRow("row-1");
				window.inlineFixture.endForm();
			});
			await page.waitForFunction(() => !document.querySelector("#card iframe"));
			expect(await value(otherView)).toBe("");
			expect(messages).toEqual([]);
		});
	},
	120_000,
);
