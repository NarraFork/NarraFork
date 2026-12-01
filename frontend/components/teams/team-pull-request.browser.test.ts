/**
 * 「发起 PR」 from the team's 「等你处理」 card, in real Chromium against the shipped SPA
 * (`dist/frontend`, run `bun run build` first) and the real application server on the isolated
 * test database (`narrator-switch-budget.browser-fixture.ts`), with a fake gh on PATH
 * (`fake-gh.fixture.ts`) and a bare repository standing in for GitHub (the host's own `insteadOf`
 * sends `https://github.com/acme/app.git` there: the push is real).
 *
 * The pull request's first read is slow, so the board is read again (on `work.pr_opened`) while
 * the job still runs: the card spins and says 「检查中…」. The job then ends and the read lands
 * without writing an event; the card must still settle on 「查看 PR」 and an enabled 「合并 PR」,
 * without a reload (the summary's merge activity moves, and the board is read again).
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { db } from "../../../server/db";
import {
	narratorWorktreeResources,
	projects,
	teamWorkEvents,
	teamWorkItems,
} from "../../../server/db/schema";
import { generateId } from "../../../server/lib/id";
import {
	type FakeGh,
	installFakeGh,
	usableGh,
} from "../../../server/services/teams/__tests__/fake-gh.fixture";
import { setPinnedGithubTarget } from "../../../server/services/teams/team-github-pin";
import { hostingOf, setHostingSourceForTests } from "../../../server/services/teams/team-hosting";
import { settleMergeJobs } from "../../../server/services/teams/team-merge";
import { settlePullRequestWork } from "../../../server/services/teams/team-merge-pr";
import { createTeam } from "../../../server/services/teams/team-service";
import { testEnvironment } from "../../../tests/preload";
import {
	createSwitchBudgetFixture,
	frontendDist,
} from "../narrator/narrator-switch-budget.browser-fixture";

const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";

const GITHUB_URL = "https://github.com/acme/app.git";
const PR_URL = "https://github.com/acme/app/pull/775";
/** How long the pull request's first read takes: longer than the summary's 4 s poll. */
const SLOW_READ_MS = 8_000;

let fixture: Awaited<ReturnType<typeof createSwitchBudgetFixture>>;
let browser: Browser;
let fake: FakeGh;
let teamId: string;
let itemId: string;
const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
const savedNoSystem = process.env.GIT_CONFIG_NOSYSTEM;

function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", "-C", cwd, ...args], { env: { ...process.env } });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout.toString().trim();
}

beforeAll(async () => {
	if (process.platform === "win32") return;
	if (!existsSync(executablePath)) throw new Error(`Chromium required: ${executablePath}`);
	if (!existsSync(join(frontendDist, "index.html")))
		throw new Error("Run bun run build in this worktree first");
	fixture = await createSwitchBudgetFixture();
	const root = realpathSync(mkdtempSync(join(testEnvironment.isolatedHome, "team-pr-")));
	fake = await installFakeGh(root);
	fake.activate();
	// The host's own rewrite sends "GitHub" to the bare repository standing in for it.
	const origin = join(root, "origin.git");
	const globalConfig = join(root, "gitconfig");
	writeFileSync(
		globalConfig,
		`[user]\n\tname = Host\n\temail = host@e.test\n[commit]\n\tgpgsign = false\n[url "${origin}"]\n\tinsteadOf = ${GITHUB_URL}\n`,
	);
	process.env.GIT_CONFIG_GLOBAL = globalConfig;
	process.env.GIT_CONFIG_NOSYSTEM = "1";
	const repo = join(root, "repo");
	mkdirSync(repo);
	git(repo, "init", "-q", "-b", "main");
	writeFileSync(join(repo, ".gitignore"), ".worktrees/\n");
	writeFileSync(join(repo, "README.md"), "base\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "initial");
	git(root, "init", "-q", "--bare", "-b", "main", origin);
	git(repo, "remote", "add", "origin", GITHUB_URL);
	git(repo, "push", "-q", "origin", "main");
	git(repo, "fetch", "-q", "origin");
	setHostingSourceForTests(async () => GITHUB_URL);

	const projectId = generateId();
	const now = new Date().toISOString();
	db.insert(projects)
		.values({
			id: projectId,
			name: "Team PR project",
			gitPath: repo,
			defaultBranch: "main",
			ownerUserId: fixture.userId,
			visibility: "private",
			createdAt: now,
			updatedAt: now,
		})
		.run();
	teamId = (
		await createTeam({ projectId, name: "PR crew" }, { userId: fixture.userId, isAdmin: true })
	).id;

	// A ready item: its branch from main with one commit in its own worktree.
	itemId = generateId();
	const branch = "team/export-fix";
	const worktree = join(repo, ".worktrees", "export-fix");
	git(repo, "worktree", "add", "-q", "-b", branch, worktree, "main");
	writeFileSync(join(worktree, "export.txt"), "fixed\n");
	git(worktree, "add", "export.txt");
	git(worktree, "commit", "-qm", "Fix CSV export timezone");
	const head = git(worktree, "rev-parse", "HEAD");
	const mergeBase = git(repo, "merge-base", "main", head);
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
			title: "Fix CSV export timezone",
			state: "ready",
			branchName: branch,
			baseRef: "main",
			worktreeResourceId: resourceId,
			headSha: head,
			reviewRounds: 1,
			lastReview: "clear",
			changedPathsJson: ["export.txt"],
			changedPathsAtSha: head,
			createdAt: now,
			updatedAt: now,
		})
		.run();
	db.insert(teamWorkEvents)
		.values({
			id: generateId(),
			teamId,
			workItemId: itemId,
			kind: "work.ready",
			actorKind: "agent",
			actorId: teamId,
			detailJson: {
				head,
				changedPathCount: 1,
				mergeBase,
				diffStat: { added: 1, removed: 0, files: 1, binaryFiles: 0, truncated: false },
			},
			createdAt: now,
		})
		.run();

	// gh: usable, nothing open yet; 「发起 PR」 opens #775, whose first read is slow.
	const view = JSON.stringify({
		number: 775,
		url: PR_URL,
		state: "OPEN",
		isDraft: false,
		headRefOid: head,
		mergeable: "MERGEABLE",
		mergeStateStatus: "CLEAN",
		reviewDecision: null,
		mergedAt: null,
		mergeCommit: null,
		autoMergeRequest: null,
		baseRefName: "main",
	});
	await fake.setPlan({
		...usableGh(),
		"pr list": { stdout: "[]" },
		"pr create": { stdout: `${PR_URL}\n` },
		"pr view": { stdout: view, sleepMs: SLOW_READ_MS },
		"pr checks": { stdout: "[]" },
	});
	expect(await hostingOf(repo)).toMatchObject({ kind: "github", gh: { ok: true } });
	setPinnedGithubTarget(projectId, { host: "github.com", owner: "acme", repo: "app" }, null);

	browser = await puppeteer.launch({
		executablePath,
		headless: true,
		args: ["--no-sandbox", "--disable-dev-shm-usage"],
		timeout: 15_000,
	});
}, 90_000);

afterAll(async () => {
	await browser?.close();
	await settleMergeJobs();
	await settlePullRequestWork();
	await fixture?.close();
	fake?.restore();
	setHostingSourceForTests(null);
	if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
	else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
	if (savedNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
	else process.env.GIT_CONFIG_NOSYSTEM = savedNoSystem;
});

/** The 「等你处理」 card's merge controls as shown. */
function cardState(page: Page) {
	return page.evaluate(() => {
		const card = document.querySelector("[data-testid=team-attention]");
		if (!card) return null;
		const button = card.querySelector<HTMLButtonElement>("[data-testid=team-merge-button]");
		const merge = card.querySelector<HTMLButtonElement>("[data-testid=team-pr-merge]");
		return {
			mergeLabel: button?.getAttribute("data-merge-label") ?? null,
			spinning: !!button?.hasAttribute("data-loading") || !!merge?.hasAttribute("data-loading"),
			view: !!card.querySelector("[data-testid=team-pr-view]"),
			mergePr: merge ? !merge.disabled : null,
			labels: [...card.querySelectorAll("[data-testid=team-pr-label]")].map(
				(label) => label.textContent?.trim() ?? "",
			),
		};
	});
}

test.skipIf(process.platform === "win32")(
	"发起 PR: once the pull request is open and read, the card offers 查看 PR and 合并 PR, no spinner",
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
		// Each summary answer (numbered as it arrives, before the page can act on it) and, for each
		// work item size read, how many summaries had arrived when it was asked for: a size read
		// follows the summary that caused it.
		const summaries: { items: string; revision: string | null }[] = [];
		const statsAfter: number[] = [];
		page.on("response", (response) => {
			if (!/\/teams\/[^/]+\/summary(\?|$)/.test(new URL(response.url()).pathname)) return;
			const index = summaries.push({ items: "", revision: null }) - 1;
			void response
				.json()
				.then(
					(body: {
						lastEventId: string | null;
						columnCounts: unknown;
						mergeActivity?: { revision: string };
					}) => {
						summaries[index] = {
							items: JSON.stringify([body.lastEventId, body.columnCounts]),
							revision: body.mergeActivity?.revision ?? null,
						};
					},
				)
				.catch(() => {});
		});
		page.on("request", (request) => {
			if (new URL(request.url()).pathname.endsWith("/work-stats"))
				statsAfter.push(summaries.length);
		});
		await page.goto(`${fixture.url}/narrators/${teamId}`, {
			waitUntil: "domcontentloaded",
			timeout: 30_000,
		});
		const openPr = "[data-testid=team-attention] [data-testid=team-merge-button]";
		await page.waitForFunction(
			(selector) => {
				const button = document.querySelector<HTMLButtonElement>(selector);
				return button?.getAttribute("data-merge-label") === "openPr" && !button.disabled;
			},
			{ timeout: 30_000 },
			openPr,
		);
		await page.click(openPr);

		// 「已发起 PR」 is recorded and the board read while the job still reads the pull request:
		// the card spins and says 「检查中…」.
		await page.waitForFunction(
			() =>
				!!document.querySelector("[data-testid=team-attention] [data-testid=team-pr-view]") &&
				[
					...document.querySelectorAll("[data-testid=team-attention] [data-testid=team-pr-label]"),
				].some((label) => label.textContent?.includes("Checking")),
			{ timeout: 20_000 },
		);
		expect((await cardState(page))?.spinning).toBe(true);
		expect(
			db
				.select({ kind: teamWorkEvents.kind })
				.from(teamWorkEvents)
				.all()
				.some((row) => row.kind === "work.pr_opened"),
		).toBe(true);

		// The job ends and the read lands (no event): without a reload the card settles on
		// 「查看 PR」 and an enabled 「合并 PR」, nothing spinning, no 「检查中…」.
		await page.waitForFunction(
			() => {
				const card = document.querySelector("[data-testid=team-attention]");
				const merge = card?.querySelector<HTMLButtonElement>("[data-testid=team-pr-merge]");
				return (
					!!card?.querySelector("[data-testid=team-pr-view]") &&
					!!merge &&
					!merge.disabled &&
					!merge.hasAttribute("data-loading") &&
					!card.querySelector("[data-testid=team-merge-button]") &&
					![...card.querySelectorAll("[data-testid=team-pr-label]")].some((label) =>
						label.textContent?.includes("Checking"),
					)
				);
			},
			{ timeout: SLOW_READ_MS + 20_000 },
		);
		expect(await cardState(page)).toMatchObject({
			mergeLabel: null,
			spinning: false,
			view: true,
			mergePr: true,
		});
		// The summaries that moved only the merge activity (the job's phase and end, the read
		// landing) read the cards again, but not the work item sizes (git on the server).
		const activityOnly = summaries.flatMap((answer, index) => {
			const before = summaries[index - 1];
			return index > 0 &&
				before?.items &&
				answer.items === before.items &&
				answer.revision !== before.revision
				? [index + 1]
				: [];
		});
		expect(activityOnly.length).toBeGreaterThan(0);
		expect(statsAfter.length).toBeGreaterThan(0);
		expect(statsAfter.filter((count) => activityOnly.includes(count))).toEqual([]);
		expect(errors).toEqual([]);
		await page.close();
	},
	90_000,
);
