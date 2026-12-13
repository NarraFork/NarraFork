/**
 * 「合并」 (P1a) from the team's 「等你处理」 card, in real Chromium against the shipped SPA
 * (`dist/frontend`, run `bun run build` first) and the real application server on the isolated
 * test database (`narrator-switch-budget.browser-fixture.ts`).
 *
 * Merging moved to the agents: the card offers one 合并 (no server merge, pull request or
 * fast-forward control, whatever the item's hosting), and clicking it sends the coordinator the
 * localized merge request as the signed-in person's own message through the ordinary message
 * route, with a toast. The server's merge and pull request jobs are never started.
 *
 * (Replaces `team-pull-request.browser.test.ts`, which drove the server's 「发起 PR」 flow from
 * this card: that control is gone, and the server code behind it is removed in P1b.)
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser } from "puppeteer-core";
import { db, sqlite } from "../../../server/db";
import {
	narratorMessages,
	narratorWorktreeResources,
	projects,
	teamWorkEvents,
	teamWorkItems,
} from "../../../server/db/schema";
import { generateId } from "../../../server/lib/id";
import { createTeam } from "../../../server/services/teams/team-service";
import { testEnvironment } from "../../../tests/preload";
import { readTestMessageContent } from "../../../tests/setup";
import {
	createSwitchBudgetFixture,
	frontendDist,
} from "../narrator/narrator-switch-budget.browser-fixture";

const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";

const TITLE = "Fix CSV export timezone";
const BRANCH = "team/export-fix";

let fixture: Awaited<ReturnType<typeof createSwitchBudgetFixture>>;
let browser: Browser;
let teamId: string;
let itemId: string;

function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(
		["git", "-C", cwd, "-c", "user.name=T", "-c", "user.email=t@e.test", ...args],
		{ env: { ...process.env } },
	);
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout.toString().trim();
}

beforeAll(async () => {
	if (process.platform === "win32") return;
	if (!existsSync(executablePath)) throw new Error(`Chromium required: ${executablePath}`);
	if (!existsSync(join(frontendDist, "index.html")))
		throw new Error("Run bun run build in this worktree first");
	fixture = await createSwitchBudgetFixture();
	const root = realpathSync(mkdtempSync(join(testEnvironment.isolatedHome, "team-merge-")));
	const repo = join(root, "repo");
	mkdirSync(repo);
	git(repo, "init", "-q", "-b", "main");
	writeFileSync(join(repo, ".gitignore"), ".worktrees/\n");
	writeFileSync(join(repo, "README.md"), "base\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "initial");

	const projectId = generateId();
	const now = new Date().toISOString();
	db.insert(projects)
		.values({
			id: projectId,
			name: "Team merge project",
			gitPath: repo,
			defaultBranch: "main",
			ownerUserId: fixture.userId,
			visibility: "private",
			createdAt: now,
			updatedAt: now,
		})
		.run();
	teamId = (
		await createTeam({ projectId, name: "Merge crew" }, { userId: fixture.userId, isAdmin: true })
	).id;

	// A ready item: its branch from main with one commit in its own worktree.
	itemId = generateId();
	const worktree = join(repo, ".worktrees", "export-fix");
	git(repo, "worktree", "add", "-q", "-b", BRANCH, worktree, "main");
	writeFileSync(join(worktree, "export.txt"), "fixed\n");
	git(worktree, "add", "export.txt");
	git(worktree, "commit", "-qm", TITLE);
	const head = git(worktree, "rev-parse", "HEAD");
	const resourceId = generateId();
	db.insert(narratorWorktreeResources)
		.values({
			id: resourceId,
			ownerNarratorId: teamId,
			deviceId: "local",
			repositoryKey: "repository",
			worktreePath: worktree,
			state: "ready",
			createRequestId: `team-${itemId}`,
		})
		.run();
	db.insert(teamWorkItems)
		.values({
			id: itemId,
			teamId,
			projectId,
			title: TITLE,
			state: "ready",
			branchName: BRANCH,
			baseRef: "main",
			worktreeResourceId: resourceId,
			headSha: head,
			reviewRounds: 0,
			lastReview: null,
			changedPathsJson: ["export.txt"],
			changedPathsAtSha: head,
			createdAt: now,
			updatedAt: now,
		})
		.run();

	browser = await puppeteer.launch({
		executablePath,
		headless: true,
		args: ["--no-sandbox", "--disable-dev-shm-usage"],
		timeout: 15_000,
	});
}, 90_000);

afterAll(async () => {
	await browser?.close();
	await fixture?.close();
});

/** The texts of the coordinator's messages from people. */
function coordinatorUserTexts(): string[] {
	return db
		.select({ id: narratorMessages.id, narratorId: narratorMessages.narratorId })
		.from(narratorMessages)
		.all()
		.filter((row) => row.narratorId === teamId)
		.map((row) => JSON.stringify(readTestMessageContent(sqlite, row.id)));
}

test.skipIf(process.platform === "win32")(
	"合并 sends the coordinator the merge request as the person's message; no server merge runs",
	async () => {
		const page = await (await browser.createBrowserContext()).newPage();
		await page.setViewport({ width: 1440, height: 900 });
		await page.evaluateOnNewDocument((token) => {
			localStorage.setItem("narrafork_token", token);
			localStorage.setItem("i18nextLng", "en");
			localStorage.setItem("narrafork_lang", "en");
		}, fixture.token);
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(String(error)));
		const posted: { body: string | null; status: number }[] = [];
		page.on("response", (response) => {
			const request = response.request();
			if (
				request.method() === "POST" &&
				new URL(response.url()).pathname === `/api/narrators/${teamId}/messages`
			)
				posted.push({ body: request.postData() ?? null, status: response.status() });
		});
		await page.goto(`${fixture.url}/narrators/${teamId}`, {
			waitUntil: "domcontentloaded",
			timeout: 30_000,
		});
		const ask = "[data-testid=team-attention] [data-testid=team-ask-merge]";
		await page.waitForFunction(
			(selector) => {
				const button = document.querySelector<HTMLButtonElement>(selector);
				return !!button && !button.disabled;
			},
			{ timeout: 30_000 },
			ask,
		);
		// One 合并: no server merge, pull request or fast-forward control on the card.
		expect(
			await page.evaluate(() => {
				const card = document.querySelector("[data-testid=team-attention]");
				return {
					label: card?.querySelector("[data-testid=team-ask-merge]")?.textContent?.trim(),
					server: [
						"team-merge-button",
						"team-pr-merge",
						"team-pr-view",
						"team-merge-open-prepared",
					].filter((id) => !!card?.querySelector(`[data-testid=${id}]`)),
				};
			}),
		).toEqual({ label: "Merge", server: [] });

		await page.click(ask);
		const expected = `Please merge “${TITLE}” (${itemId}, branch ${BRANCH}) into main.`;
		await page.waitForFunction(
			() => document.body.textContent?.includes("Merge request sent to the coordinator"),
			{
				timeout: 20_000,
			},
		);
		expect(posted).toHaveLength(1);
		expect(posted[0]?.status).toBeLessThan(300);
		expect(posted[0]?.body ?? "").toContain(JSON.stringify(expected).slice(1, -1));
		// Stored as a message of the coordinator from the signed-in person.
		expect(coordinatorUserTexts().some((text) => text.includes(expected))).toBe(true);
		// No server merge or pull request job was asked for.
		expect(
			db
				.select({ kind: teamWorkEvents.kind })
				.from(teamWorkEvents)
				.all()
				.filter((row) => row.kind.startsWith("work.merge") || row.kind.startsWith("work.pr_")),
		).toEqual([]);
		expect(errors).toEqual([]);
		await page.close();
	},
	90_000,
);
