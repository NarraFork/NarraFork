import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import puppeteer, { type Page } from "puppeteer-core";
import { db } from "../../../server/db";
import * as schema from "../../../server/db/schema";
import { seedSwitchBudgetMessages } from "../../../server/services/__tests__/narrator-switch-budget-seed.fixture";
import { backgroundOccupancyStore } from "../../../server/services/background-occupancy-store";
import { ensureCommunicationNodeTx } from "../../../server/services/narrator-communication/store";
import { narratorService } from "../../../server/services/narrator-service";
import { createSwitchBudgetFixture, frontendDist } from "./narrator-switch-budget.browser-fixture";

const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";

const row = (key: string) => `.mantine-AppShell-navbar [data-tab-sort-id="${key}"]`;

/** Wait until the sidebar row's own icon is (or is not) the unread green. */
async function waitForUnread(page: Page, key: string, unread: boolean) {
	await page.waitForFunction(
		(selector, expected) => {
			const icon = document.querySelector(
				`${selector} .tabler-icon-robot, ${selector} [class*="tabler-icon-message-circle"]`,
			);
			return !!icon && icon.outerHTML.includes("--mantine-color-green-6") === expected;
		},
		{ timeout: 15_000 },
		row(key),
		unread,
	);
}

async function open(page: Page, key: string, id: string) {
	await page.click(`${row(key)} .mantine-NavLink-root`);
	await page.waitForFunction((expected) => location.pathname.endsWith(expected), {}, id);
}

const substatusOf = (id: string) =>
	db
		.select({ substatus: schema.narrators.substatus })
		.from(schema.narrators)
		.where(eq(schema.narrators.id, id))
		.get()?.substatus;

/** The server has stored the read mark. */
async function waitForStoredRead(id: string) {
	for (let left = 100; left > 0 && substatusOf(id)?.includes("unread"); left--)
		await Bun.sleep(100);
	expect(substatusOf(id)).not.toContain("unread");
}

async function finishTurn(id: string) {
	await narratorService.updateStatus(id, "working", { setTurnStart: true });
	await narratorService.updateStatus(id, "idle", { substatus: ["unread"] });
}

test("opening a finished session or subagent clears its unread mark in the sidebar and the DB", async () => {
	if (!existsSync(executablePath)) throw new Error(`Chromium required: ${executablePath}`);
	if (!existsSync(join(frontendDist, "index.html")))
		throw new Error("Run bun run build in this worktree first");
	const fixture = await createSwitchBudgetFixture();
	const [session, elsewhere] = fixture.ids;
	const subagent = `mark-read-child-${crypto.randomUUID().slice(0, 8)}`;
	const now = new Date().toISOString();
	db.insert(schema.narrators)
		.values({
			id: subagent,
			title: "Finished subagent",
			type: "subagent",
			variant: "subagent:general",
			parentNarratorId: session,
			ownerUserId: fixture.userId,
			visibility: "private",
			writeAudience: "owner",
			cwd: fixture.repo,
			lastMessageAt: now,
			// Finished and stuck unread before this version: opening it must work too.
			status: "idle",
			substatus: '["unread"]',
			createdAt: now,
			updatedAt: now,
		})
		.run();
	db.insert(schema.narratorRuntime).values({ narratorId: subagent, messageCount: 0 }).run();
	ensureCommunicationNodeTx(db, subagent, session);
	db.insert(schema.userRecentTabs)
		.values({
			id: `tab-${subagent}`,
			userId: fixture.userId,
			tabKey: `subagent:${subagent}`,
			section: "work",
			type: "subagent",
			entityId: subagent,
			narratorId: subagent,
			representedNarratorId: subagent,
			parentNarratorId: session,
			title: "Finished subagent",
			sortOrder: 2,
			lastVisitedAt: Date.now(),
			createdAt: now,
			updatedAt: now,
		})
		.run();
	seedSwitchBudgetMessages(subagent, "B", now);
	backgroundOccupancyStore.refreshNarrators([subagent]);
	const browser = await puppeteer.launch({
		executablePath,
		headless: true,
		args: ["--no-sandbox"],
		timeout: 15_000,
	});
	try {
		const page = await browser.newPage();
		await page.setViewport({ width: 1440, height: 1000 });
		await page.evaluateOnNewDocument((token) => {
			localStorage.setItem("narrafork_token", token);
			localStorage.setItem("i18nextLng", "en");
		}, fixture.token);
		await page.goto(`${fixture.url}/narrators/${elsewhere}`, { waitUntil: "domcontentloaded" });
		await page.waitForSelector('[contenteditable="true"]', { visible: true, timeout: 30_000 });
		await waitForUnread(page, `subagent:${subagent}`, true);

		for (const [key, id] of [
			[`narrator:${session}`, session],
			[`subagent:${subagent}`, subagent],
		] as const) {
			// A result that arrives while the reader is elsewhere is news.
			await finishTurn(id);
			await waitForUnread(page, key, true);
			await open(page, key, id);
			await waitForUnread(page, key, false);
			await waitForStoredRead(id);
			// One that finishes in front of them is read right away.
			await finishTurn(id);
			await waitForStoredRead(id);
			await open(page, `narrator:${elsewhere}`, elsewhere);
			await waitForUnread(page, key, false);
		}

		await page.reload({ waitUntil: "domcontentloaded" });
		await page.waitForSelector('[contenteditable="true"]', { visible: true, timeout: 30_000 });
		await waitForUnread(page, `subagent:${subagent}`, false);
		// The next result still shows.
		await finishTurn(subagent);
		await waitForUnread(page, `subagent:${subagent}`, true);
		expect(substatusOf(subagent)).toBe('["unread"]');
	} finally {
		await browser.close();
		await fixture.close();
	}
}, 120_000);
