/**
 * Changing the directory of a session's device on a plain-HTTP LAN address, where the
 * browser provides no `crypto.randomUUID`. The page is served from a non-localhost
 * `http://` origin, so Chromium itself withholds the secure-context APIs; nothing is stubbed.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { switchWorkingDirectorySchema } from "@server/lib/validators/workspace-context";
import puppeteer, { type Browser, type Page } from "puppeteer-core";

const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";
const LAN_HOST = "narrafork-lan.test";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const START = "C:\\Users\\Fixture";
const NEXT = "C:\\Users\\Fixture\\Desktop";

let browser: Browser | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let switches: unknown[] = [];

const workspace = (cwd: string, revision: number) => ({
	revision,
	deviceId: "remote",
	cwd,
	contextKey: `remote:${revision}`,
});

async function answerApi(path: string, request: Request): Promise<Response> {
	if (path === "/api/narrators/n1/workspace-context") return Response.json(workspace(START, 1));
	if (path === "/api/narrators/n1/workspace-context/switch") {
		const input = await request.json();
		switches.push(input);
		const current = workspace(input.target.cwd, 2);
		return Response.json({ changed: true, previous: workspace(START, 1), current });
	}
	if (path === "/api/narrators/n1/execution-devices")
		return Response.json({
			defaultDeviceId: "remote",
			devices: [{ id: "remote", name: "CloudStack", online: true }],
			directories: { remote: { cwd: START, pathFlavor: "windows" } },
		});
	if (path === "/api/narrators/n1/device-browse")
		return Response.json({
			path: NEXT,
			parent: START,
			sep: "\\",
			truncated: false,
			entries: [],
		});
	return Response.json({ error: "Not in this fixture", code: "NOT_FOUND" }, { status: 404 });
}

beforeAll(async () => {
	if (!existsSync(executablePath))
		throw new Error(`Chromium unavailable at ${executablePath}; set NF_TEST_CHROMIUM_PATH`);
	const bundle = await Bun.build({
		entrypoints: [
			new URL("./workspace-directory-http.browser-fixture.tsx", import.meta.url).pathname,
		],
		target: "browser",
		format: "esm",
		define: { "process.env.NODE_ENV": '"production"' },
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const assets = new Map(bundle.outputs.map((output) => [`/${basename(output.path)}`, output]));
	const script = [...assets.keys()].find((path) => path.endsWith(".js"));
	if (!script) throw new Error("Browser fixture bundle has no JavaScript output");
	const styles = [...assets.keys()].filter((path) => path.endsWith(".css"));
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path.startsWith("/api/")) return answerApi(path, request);
			if (path === "/")
				return new Response(
					`<!doctype html><html><head><meta charset="utf-8">
					<meta name="viewport" content="width=device-width,initial-scale=1">
					${styles.map((style) => `<link rel="stylesheet" href="${style}">`).join("")}
					</head><body><div id="root"></div>
					<script type="module" src="${script}"></script></body></html>`,
					{ headers: { "Content-Type": "text/html" } },
				);
			const asset = assets.get(path);
			return asset ? new Response(asset) : new Response("Not found", { status: 404 });
		},
	});
	browser = await puppeteer.launch({
		executablePath,
		headless: true,
		args: ["--no-sandbox", "--no-proxy-server", `--host-resolver-rules=MAP ${LAN_HOST} 127.0.0.1`],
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

beforeEach(() => {
	switches = [];
});

async function openOverHttp(view: "panel" | "dialog") {
	if (!browser || !server) throw new Error("Browser fixture not initialized");
	const page = await browser.newPage();
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(String(error)));
	await page.setViewport({ width: 390, height: 844 });
	await page.goto(`http://${LAN_HOST}:${server.port}/?view=${view}`, { timeout: 30_000 });
	// The premise: a real insecure origin, not a stub.
	expect(await page.evaluate(() => [isSecureContext, typeof crypto.randomUUID])).toEqual([
		false,
		"undefined",
	]);
	return { page, errors };
}

async function clickButton(page: Page, label: string) {
	await page.waitForFunction(
		(text) => {
			const button = [...document.querySelectorAll("button")].find(
				(item) => item.textContent?.trim() === text && !item.disabled,
			);
			button?.click();
			return !!button;
		},
		{ timeout: 10_000 },
		label,
	);
}

async function expectOneSwitch({ page, errors }: { page: Page; errors: string[] }) {
	const failure = () =>
		page.evaluate(() => /[^\n]*is not a function/.exec(document.body.innerText)?.[0] ?? null);
	const deadline = Date.now() + 5_000;
	while (!switches.length && !errors.length && !(await failure()) && Date.now() < deadline)
		await Bun.sleep(20);
	expect(await failure()).toBeNull();
	expect(errors).toEqual([]);
	expect(switches).toHaveLength(1);
	const input = switchWorkingDirectorySchema.parse(switches[0]);
	expect(input.target).toEqual({ deviceId: "remote", cwd: NEXT });
	expect(input.requestId).toMatch(UUID_V4);
}

test("the details panel saves a device directory over plain HTTP", async () => {
	const opened = await openOverHttp("panel");
	const { page } = opened;
	try {
		await page.waitForFunction(
			(cwd) => [...document.querySelectorAll("input")].some((input) => input.value === cwd),
			{ timeout: 10_000 },
			START,
		);
		await page.evaluate((cwd) => {
			const input = [...document.querySelectorAll("input")].find((item) => item.value === cwd);
			input?.focus();
			input?.select();
		}, START);
		await page.keyboard.type(NEXT);
		await clickButton(page, "Save");
		await expectOneSwitch(opened);
	} finally {
		await page.close();
	}
}, 30_000);

test("the header's device directory dialog switches over plain HTTP", async () => {
	const opened = await openOverHttp("dialog");
	const { page } = opened;
	try {
		await clickButton(page, "Select This Directory");
		await clickButton(page, "Switch to CloudStack");
		await expectOneSwitch(opened);
	} finally {
		await page.close();
	}
}, 30_000);
