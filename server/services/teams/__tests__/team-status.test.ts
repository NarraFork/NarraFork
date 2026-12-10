/**
 * The coordinator's team status (docs/PROJECT_TEAMS-PLAN.md §二.2, P2; slimmed in P4): a
 * deterministic `sys` row in the history — at run start, right after a compaction, and at most
 * every ten minutes of a long run — never in the system prompt; at most 6 KB, with a small
 * `teamStatus` body of counts beside it for the transcript's folded row. The team brief is in the
 * coordinator's system prompt instead (P4), never in the status.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTeamRepo } from "./team-repo.fixture";

const previousHome = process.env.NARRAFORK_HOME;
const testHome = mkdtempSync(join(tmpdir(), "narrafork-team-status-"));
process.env.NARRAFORK_HOME = testHome;
process.env.NARRAFORK_ALLOW_MULTIPLE = "1";

const { db, sqlite } = await import("../../../db");
const { and, eq } = await import("drizzle-orm");
const {
	narratorMessageRefs,
	narratorMessages,
	narrators,
	projects,
	teamWorkEvents,
	teamWorkItems,
	users,
} = await import("../../../db/schema");
const { generateId } = await import("../../../lib/id");
const { TEAM_TRAIT } = await import("../../../lib/narrator-utils");
const { narratorService } = await import("../../narrator-service");
const { pendingPermissions } = await import("../../narrator-session-state");
const { runtimeBasePrompt } = await import("../../agent-runtime/orchestrator");
const { teamBriefForSession } = await import("../team-membership");
const { resolveRuntimePolicy } = await import("../../agent-runtime/policy");
const { createTeam, updateTeam } = await import("../team-service");
const status = await import("../team-status");
const {
	forgetTeamStatus,
	readTeamStatus,
	setTeamStatusDelivery,
	TEAM_STATUS_SOURCE,
	teamWeekStart,
	writeTeamStatusAtBoundary,
	writeTeamStatusAtPass,
} = status;
const { TEAM_STATUS_CADENCE_MS, TEAM_STATUS_MAX_BYTES } = await import("@shared/project-teams");
const { teamStatusSummary } = await import("@shared/pretext-layout/team-status-notice");
const { readTestMessageContent } = await import("../../../../tests/setup");

const OWNER = "status-owner";
const OWNER_NAME = `${OWNER}-${Date.now()}`;
const repo = join(testHome, "repo");
let projectId: string;
let teamId: string;
let workerId: string;
let strangerId: string;
const principal = { userId: OWNER, isAdmin: false };

// Wednesday 2026-11-18 12:00 UTC; its week starts on Monday 2026-11-16.
const NOW = Date.UTC(2026, 10, 18, 12, 0, 0);

afterAll(() => {
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	rmSync(testHome, { recursive: true, force: true });
});

beforeAll(async () => {
	initTeamRepo(repo);
	const now = new Date().toISOString();
	await db.insert(users).values({
		id: OWNER,
		username: OWNER_NAME,
		passwordHash: "x",
		role: "user",
		createdAt: now,
	});
	projectId = generateId();
	await db.insert(projects).values({
		id: projectId,
		name: "status project",
		gitPath: repo,
		defaultBranch: "main",
		ownerUserId: OWNER,
		visibility: "private",
		createdAt: now,
		updatedAt: now,
	});
	const team = await createTeam(
		{ projectId, name: "Status team", brief: "Always run the targeted tests." },
		principal,
	);
	teamId = team.id;
	const worker = await narratorService.create({ title: "worker one", cwd: repo });
	workerId = worker.id;
	await db
		.update(narrators)
		.set({ type: "subagent", aclRootNarratorId: teamId, parentNarratorId: teamId })
		.where(eq(narrators.id, workerId));
	const stranger = await narratorService.create({ title: "someone else", cwd: repo });
	strangerId = stranger.id;
});

const addedPermissions: string[] = [];
function addPermission(narratorId: string, toolName: string, input: Record<string, unknown>) {
	const key = `perm-${String(addedPermissions.length).padStart(4, "0")}`;
	pendingPermissions.set(key, {
		narratorId,
		toolName,
		input,
		toolUseId: `tu-${key}`,
		signal: new AbortController().signal,
	} as never);
	addedPermissions.push(key);
	return key;
}

function addItem(title: string, state: string, extra: Record<string, unknown> = {}) {
	const at = new Date(NOW - 1000 + addedItems.length).toISOString();
	const id = generateId();
	db.insert(teamWorkItems)
		.values({
			id,
			teamId,
			projectId,
			title,
			state: state as never,
			createdAt: at,
			updatedAt: at,
			...extra,
		})
		.run();
	addedItems.push(id);
	return id;
}
const addedItems: string[] = [];

function addEvent(kind: string, createdAt: string, detail: Record<string, unknown> | null = null) {
	db.insert(teamWorkEvents)
		.values({
			id: generateId(),
			teamId,
			workItemId: null,
			kind,
			actorKind: "agent",
			actorId: teamId,
			detailJson: detail,
			createdAt,
		})
		.run();
}

function resetState() {
	for (const key of addedPermissions.splice(0)) pendingPermissions.delete(key);
	for (const id of addedItems.splice(0))
		db.delete(teamWorkItems).where(eq(teamWorkItems.id, id)).run();
	db.delete(teamWorkEvents)
		.where(and(eq(teamWorkEvents.teamId, teamId)))
		.run();
	forgetTeamStatus();
}

beforeEach(resetState);
afterEach(() => {
	setTeamStatusDelivery(null);
});

const read = (locale: "en" | "zh-CN" = "en", contextPercent?: number) =>
	readTeamStatus(teamId, locale, { now: NOW, contextPercent }).then(
		(status) => status?.text as string,
	);

describe("the status text", () => {
	test("names the team and every section; the brief is not in it (P4)", async () => {
		addItem("Build the parser", "in_progress", {
			branchName: "team/parser",
			workerNarratorId: workerId,
		});
		addItem("Review the API", "in_review");
		addItem("Old thing", "merged");
		addPermission(workerId, "Bash", { command: "git push origin team/parser" });
		addPermission(teamId, "Edit", { file_path: "src/app.ts" });
		addPermission(strangerId, "Bash", { command: "rm -rf /elsewhere" });
		addEvent("coordinator.overrun.editLines", "2026-11-17T09:00:00.000Z", { size: 80 });
		addEvent("coordinator.overrun.editLines", "2026-11-16T00:00:00.000Z", { size: 40 });
		addEvent("coordinator.overrun.bashOutputBytes", "2026-11-18T08:00:00.000Z", { size: 9000 });
		// Last week: not counted.
		addEvent("coordinator.overrun.readLines", "2026-11-15T23:59:59.999Z", { size: 900 });
		addEvent("team.decision", "2026-11-17T10:00:00.000Z", {
			summary: "Chose SQLite for the cache",
		});
		const text = await read();
		expect(text).toBe(
			[
				'[Team status] Team "Status team", base branch main. Written by the system, not by a person.',
				"",
				"Your suggested limits were exceeded 3 times this week (since 2026-11-16, UTC): edit size 2, command output 1.",
				"",
				"Waiting for a person's approval: 2.",
				"- Bash by worker one: git push origin team/parser",
				"- Edit by you: src/app.ts",
				"",
				"Work items: in progress 1, in review 1, 1 finished.",
				"- [in progress] Build the parser — branch team/parser — worker one",
				"- [in review] Review the API",
				"",
				`People (members 1, onlookers 0): ${OWNER_NAME} (owner); everyone with write access to the project is a member.`,
				"",
				"Recent decisions you took on people's behalf (they can overturn them):",
				"- 2026-11-17: Chose SQLite for the cache",
			].join("\n"),
		);
		expect(text).not.toContain("elsewhere");
		expect(text).not.toContain("Always run the targeted tests.");
		expect(text).not.toMatch(/brief/i);
	});

	test("the counts beside the text: small, and what the section heads say", async () => {
		addItem("Build the parser", "in_progress");
		addItem("Also in progress", "in_progress");
		addItem("Waiting", "queued");
		addItem("Old thing", "merged");
		addItem("Dropped", "cancelled");
		addPermission(workerId, "Bash", { command: "git status" });
		const status = await readTeamStatus(teamId, "en", { now: NOW });
		expect(status?.body).toEqual({
			kind: "teamStatus",
			items: { queued: 1, in_progress: 2 },
			finished: 2,
			approvals: 1,
			overlaps: 0,
			people: 1,
			base: "main",
		});
		expect(Buffer.byteLength(JSON.stringify(status?.body), "utf8")).toBeLessThanOrEqual(200);
		// Deterministic like the text.
		expect((await readTeamStatus(teamId, "en", { now: NOW }))?.body).toEqual(status?.body);
	});

	test("counts past the cap: the body stops one past it and both views say 1000+", () => {
		const state = {
			name: "Busy",
			baseBranch: "main",
			contextLimit: 60,
			openItems: [],
			openCounts: { queued: 1001, in_progress: 3 },
			openTotal: 1004,
			finished: 1001,
			approvals: [],
			weekStart: "2026-11-16",
			overruns: {},
			overrunTotal: 0,
			decisions: [],
			overlap: null,
			people: null,
		};
		const body = status.teamStatusBody(state);
		expect(body.items).toEqual({ queued: 1001, in_progress: 3 });
		expect(body.finished).toBe(1001);
		const text = status.renderTeamStatus(state, "en");
		expect(text).toContain("Work items: queued 1000+, in progress 3, 1000+ finished.");
		const summary = teamStatusSummary(body, undefined);
		expect(summary).toContain("queued 1000+");
		expect(summary).toContain("finished 1000+");
		expect(summary).toContain("in progress 3");
		const huge = status.teamStatusBody({ ...state, openCounts: { queued: 1e7 }, finished: 1e7 });
		expect(huge.items.queued).toBe(1001);
		expect(Buffer.byteLength(JSON.stringify(huge), "utf8")).toBeLessThanOrEqual(200);
	});

	test("an item on a base of its own names it; one on the team's base does not (P3a)", async () => {
		addItem("Stacked", "in_progress", { branchName: "team/stacked", baseRef: "team/parser" });
		addItem("On the team base", "queued", { branchName: "team/plain", baseRef: "main" });
		addItem("Old ref form", "queued", { branchName: "team/old", baseRef: "refs/heads/main" });
		const text = await read();
		expect(text).toContain("- [in progress] Stacked — branch team/stacked — base team/parser");
		expect(text).toContain("- [queued] On the team base — branch team/plain\n");
		expect(text).toContain("- [queued] Old ref form — branch team/old");
		expect(text).not.toContain("base main");
		expect(await read("zh-CN")).toContain("— 分支 team/stacked — 基线 team/parser");
	});

	test("a long base of an item's own is named whole, never clipped", async () => {
		const base = `release/${"customer-migration-".repeat(8)}end`;
		addItem("Long base", "in_progress", { branchName: "team/long", baseRef: base });
		const text = await read();
		expect(text).toContain(`— base ${base}`);
		expect(text).not.toContain("…");
	});

	test("an open item shows the latest pull request the server opened for it (P1a)", async () => {
		const item = addItem("Ship the parser", "ready", { branchName: "team/ship" });
		const recorded = (
			kind: "work.pr_opened" | "work.pr_closed",
			pr: number,
			createdAt: string,
			repository = "github.com/acme/app",
		) =>
			db
				.insert(teamWorkEvents)
				.values({
					id: generateId(),
					teamId,
					workItemId: item,
					kind,
					actorKind: kind === "work.pr_opened" ? "person" : "system",
					actorId: kind === "work.pr_opened" ? "someone" : null,
					detailJson: { pr, url: `https://${repository}/pull/${pr}`, repository },
					createdAt,
				})
				.run();
		recorded("work.pr_opened", 4, "2026-11-17T09:00:00.000Z");
		recorded("work.pr_opened", 9, "2026-11-17T10:00:00.000Z");
		expect(await read()).toContain(
			"- [ready] Ship the parser — branch team/ship — PR https://github.com/acme/app/pull/9",
		);
		expect(await read("zh-CN")).toContain("PR https://github.com/acme/app/pull/9");
		const { listWorkItems } = await import("../work-items");
		const listed = () => listWorkItems(teamId).items.find((row) => row.id === item)?.pullRequest;
		expect(listed()).toEqual({ pr: 9, url: "https://github.com/acme/app/pull/9" });
		// Same number closed in another repository: still this one's.
		recorded("work.pr_closed", 9, "2026-11-17T10:30:00.000Z", "github.com/other/app");
		expect(listed()).toEqual({ pr: 9, url: "https://github.com/acme/app/pull/9" });
		// Closed (or retargeted) on GitHub since: never offered for reuse.
		recorded("work.pr_closed", 9, "2026-11-17T11:00:00.000Z");
		expect(listed()).toBeUndefined();
		expect(await read()).not.toContain("pull/9");
		expect(await read()).toContain("- [ready] Ship the parser — branch team/ship");
		// Reopened (recorded opened again after the closing): offered again.
		recorded("work.pr_opened", 9, "2026-11-17T12:00:00.000Z");
		expect(listed()).toEqual({ pr: 9, url: "https://github.com/acme/app/pull/9" });
		expect(await read()).toContain("PR https://github.com/acme/app/pull/9");
	});

	test("zh-CN", async () => {
		const text = await read("zh-CN");
		expect(text).toContain("[团队状态] 团队「Status team」，基线分支 main。");
		expect(text).toContain("工作项：还没有。");
		expect(text).toContain("本周（自 2026-11-16 起，UTC）没有超出建议上限。");
	});

	test("byte-identical for identical state; different when the state changes", async () => {
		addItem("One", "queued");
		addPermission(workerId, "Read", { file_path: "a.ts" });
		const first = await read();
		expect(await read()).toBe(first);
		addItem("Two", "queued");
		const second = await read();
		expect(second).not.toBe(first);
		expect(await read()).toBe(second);
	});

	test("a context note above the team's suggested share only", async () => {
		expect(await read("en", 59)).not.toContain("Context use");
		expect(await read("en", 60)).toContain(
			"Context use is above the team's suggested 60%: compact when the work allows.",
		);
	});

	test("capped at 6 KB: lists are cut and counted, a long brief changes nothing", async () => {
		const brief = "规".repeat(1365); // 4,095 bytes
		await updateTeam(teamId, principal, { brief });
		try {
			for (let i = 0; i < 45; i++)
				addItem(`${"长".repeat(78)} ${i}`, i % 2 ? "in_progress" : "queued", {
					branchName: `team/${"b".repeat(150)}-${i}`,
				});
			for (let i = 0; i < 30; i++)
				addPermission(workerId, "Bash", { command: `${"x".repeat(300)} ${i}` });
			for (let i = 0; i < 8; i++)
				addEvent("team.decision", `2026-11-17T10:00:0${i}.000Z`, { summary: "d".repeat(400) });
			const text = await read();
			expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(TEAM_STATUS_MAX_BYTES);
			expect(text).not.toContain("规");
			expect(text).toContain("Waiting for a person's approval: 30.");
			expect(text).toContain("Work items: queued 23, in progress 22.");
			expect(text).toMatch(/- … and \d+ more/);
			// The people line keeps its place.
			expect(text).toContain(
				`People (members 1, onlookers 0): ${OWNER_NAME} (owner); everyone with write access to the project is a member.`,
			);
			expect(await read()).toBe(text);
		} finally {
			await updateTeam(teamId, principal, { brief: "Always run the targeted tests." });
		}
	});

	test("a team-less narrator has no status", async () => {
		expect(await readTeamStatus(strangerId, "en", { now: NOW })).toBeNull();
	});

	test("the week starts on Monday, UTC", () => {
		expect(teamWeekStart(NOW).toISOString()).toBe("2026-11-16T00:00:00.000Z");
		expect(teamWeekStart(Date.UTC(2026, 10, 16, 0, 0, 0)).toISOString()).toBe(
			"2026-11-16T00:00:00.000Z",
		);
		expect(teamWeekStart(Date.UTC(2026, 10, 22, 23, 59, 59)).toISOString()).toBe(
			"2026-11-16T00:00:00.000Z",
		);
	});
});

describe("when the status is written", () => {
	interface Row {
		content: string;
		schedule: string;
	}
	let rows: Row[];
	let bodies: unknown[];
	let inHistory: Set<string>;

	function seam() {
		rows = [];
		bodies = [];
		inHistory = new Set();
		setTeamStatusDelivery({
			async deliver(_narratorId, row) {
				const messageId = `m${rows.length}`;
				rows.push({ content: row.content, schedule: row.schedule });
				bodies.push(row.body);
				inHistory.add(messageId);
				return { messageId, turnText: row.schedule === "onNextTurn" ? row.content : null };
			},
			async stillInHistory(_narratorId, messageId) {
				return inHistory.has(messageId);
			},
		});
	}

	const pass = (runStart: boolean, compactSeq: number | null, now = NOW) =>
		writeTeamStatusAtPass({ narratorId: teamId, locale: "en", compactSeq, runStart, now });
	const boundary = (now: number) =>
		writeTeamStatusAtBoundary({ narratorId: teamId, locale: "en", now });

	test("at run start, before the history is read (a plain row)", async () => {
		seam();
		expect(await pass(true, null)).toBe(true);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.schedule).toBe("none");
		expect(rows[0]?.content).toContain("[Team status]");
	});

	test("a later pass of the same run with no compaction writes nothing", async () => {
		seam();
		await pass(true, null);
		expect(await pass(false, null)).toBe(false);
		expect(rows).toHaveLength(1);
	});

	test("right after a compaction or a clear, even mid-run and with nothing changed", async () => {
		seam();
		await pass(true, 4);
		expect(await pass(false, 9)).toBe(true);
		expect(rows).toHaveLength(2);
		expect(rows[1]?.content).toBe(rows[0]?.content);
		expect(rows[1]?.schedule).toBe("none");
	});

	test("a new run with the same text already in context writes nothing; changes are written", async () => {
		seam();
		await pass(true, 4);
		expect(await pass(true, 4)).toBe(false);
		addItem("New work", "queued");
		expect(await pass(true, 4)).toBe(true);
		expect(rows).toHaveLength(2);
		// The earlier row left the history (a rewind): written again even though unchanged.
		inHistory.clear();
		expect(await pass(true, 4)).toBe(true);
		expect(rows).toHaveLength(3);
	});

	test("a new process (nothing remembered) writes at its first pass", async () => {
		seam();
		await pass(true, 4);
		forgetTeamStatus(teamId);
		expect(await pass(false, 4)).toBe(true);
	});

	test("at tool boundaries: at most every ten minutes, and only when the text changed", async () => {
		seam();
		await pass(true, null, NOW);
		addItem("Changed", "queued");
		expect(await boundary(NOW + TEAM_STATUS_CADENCE_MS - 1)).toBeNull();
		const due = await boundary(NOW + TEAM_STATUS_CADENCE_MS);
		expect(due?.turnText).toContain("Changed");
		expect(rows.at(-1)?.schedule).toBe("onNextTurn");
		// Ten more minutes with nothing new: nothing written.
		expect(await boundary(NOW + 2 * TEAM_STATUS_CADENCE_MS)).toBeNull();
		// A change right after that look waits for the next ten minutes.
		addItem("Changed again", "queued");
		expect(await boundary(NOW + 2 * TEAM_STATUS_CADENCE_MS + 1000)).toBeNull();
		expect(await boundary(NOW + 3 * TEAM_STATUS_CADENCE_MS)).not.toBeNull();
		expect(rows).toHaveLength(3);
	});

	test("the row carries its counts; a changed brief alone writes no row (P4)", async () => {
		seam();
		await pass(true, 4);
		expect(bodies[0]).toMatchObject({ kind: "teamStatus", base: "main" });
		await updateTeam(teamId, principal, { brief: "A new rule." });
		try {
			expect(await pass(true, 4)).toBe(false);
			expect(rows).toHaveLength(1);
		} finally {
			await updateTeam(teamId, principal, { brief: "Always run the targeted tests." });
		}
	});

	test("a session that never had a status (not a coordinator) is never looked at", async () => {
		seam();
		expect(
			await writeTeamStatusAtBoundary({ narratorId: strangerId, locale: "en", now: NOW * 2 }),
		).toBeNull();
		expect(rows).toHaveLength(0);
	});
});

describe("through the real injection path", () => {
	test("a team_status sys row with its counts; the system prompt holds the brief and never the status", async () => {
		const policy = resolveRuntimePolicy([]);
		const promptOf = async () => {
			const row = await narratorService.getById(teamId);
			expect(row.traits).toContain(TEAM_TRAIT);
			return runtimeBasePrompt(row, "en", policy, teamBriefForSession(row));
		};
		const before = await promptOf();
		// P4: the coordinator's own brief is in its system prompt, after its duties.
		expect(before).toContain(
			"Team brief: these are the rules every member of the team shares; follow them.\n\nAlways run the targeted tests.",
		);
		expect(
			await writeTeamStatusAtPass({
				narratorId: teamId,
				locale: "en",
				compactSeq: null,
				runStart: true,
				now: NOW,
			}),
		).toBe(true);
		const refs = db
			.select({ messageId: narratorMessageRefs.messageId })
			.from(narratorMessageRefs)
			.where(eq(narratorMessageRefs.narratorId, teamId))
			.all();
		const statusIds = refs
			.map((ref) => ref.messageId)
			.filter((id) =>
				readTestMessageContent(sqlite, id).some(
					(block) =>
						(block as { type?: string }).type === "system_injection" &&
						(block as { source?: string }).source === TEAM_STATUS_SOURCE,
				),
			);
		expect(statusIds).toHaveLength(1);
		const message = db
			.select({ role: narratorMessages.role })
			.from(narratorMessages)
			.where(eq(narratorMessages.id, statusIds[0] as string))
			.get();
		expect(message?.role).toBe("sys");
		const blocks = readTestMessageContent(sqlite, statusIds[0] as string);
		const injection = blocks.find(
			(block) => (block as { type?: string }).type === "system_injection",
		) as { modelText?: string; body?: unknown } | undefined;
		// The model gets the text; the transcript gets the counts beside it.
		expect(injection?.modelText).toContain("[Team status]");
		expect(injection?.modelText).not.toContain("Always run the targeted tests.");
		expect(injection?.body).toMatchObject({ kind: "teamStatus", approvals: 0, base: "main" });
		expect(injection?.modelText).toBe(
			(await readTeamStatus(teamId, "en", { now: NOW }))?.text as string,
		);
		// The same state at the next run start: the row is still in history, nothing new.
		expect(
			await writeTeamStatusAtPass({
				narratorId: teamId,
				locale: "en",
				compactSeq: null,
				runStart: true,
				now: NOW,
			}),
		).toBe(false);
		addItem("Something new", "queued");
		expect(
			await writeTeamStatusAtPass({
				narratorId: teamId,
				locale: "en",
				compactSeq: null,
				runStart: true,
				now: NOW,
			}),
		).toBe(true);
		const after = await promptOf();
		expect(after).toBe(before);
		expect(after ?? "").not.toContain("[Team status]");
		// Editing the brief changes the prompt (from the next request on), nothing else does.
		await updateTeam(teamId, principal, { brief: "Run the full suite." });
		try {
			const edited = await promptOf();
			expect(edited).toContain("Run the full suite.");
			expect(edited).not.toContain("Always run the targeted tests.");
		} finally {
			await updateTeam(teamId, principal, { brief: "Always run the targeted tests." });
		}
	});

	test("the orchestrator writes it before the pass reads its history, coordinators only", async () => {
		const { readFileSync } = await import("node:fs");
		const source = readFileSync(
			join(import.meta.dir, "../../agent-runtime/orchestrator.ts"),
			"utf8",
		);
		const write = source.indexOf("await writeTeamStatusAtPass({");
		expect(write).toBeGreaterThan(-1);
		expect(write).toBeLessThan(
			source.indexOf("const preparedPrefix = await preparePrefixRequest("),
		);
		expect(source.slice(source.indexOf("const teamCoordinator ="), write)).toContain(
			'freshNarrator.type === "primary" && isTeamNarrator(freshNarrator.traits)',
		);
		const session = readFileSync(join(import.meta.dir, "../../narrator-session.ts"), "utf8");
		expect(session).toContain("await writeTeamStatusAtBoundary({");
	});
});

describe("the reader's label", () => {
	test("team_status rows are headed 'Team status' / '团队状态'", async () => {
		const { readFileSync } = await import("node:fs");
		const root = join(import.meta.dir, "../../../..");
		const adapter = readFileSync(join(root, "shared/pretext-layout/segment-adapter.ts"), "utf8");
		expect(adapter).toContain('team_status: "sidecarSourceTeamStatus",');
		expect(adapter).toContain('sidecarSourceTeamStatus: "Team status",');
		const labels = readFileSync(
			join(root, "frontend/components/narrator/vlist/useVListLabels.ts"),
			"utf8",
		);
		expect(labels).toContain('sidecarSourceTeamStatus: t("sidecar.sources.team_status"),');
		for (const [locale, text] of [
			["en", "Team status"],
			["zh-CN", "团队状态"],
		]) {
			const json = JSON.parse(
				readFileSync(join(root, `frontend/locales/${locale}/narrator.json`), "utf8"),
			);
			expect(json.sidecar.sources.team_status).toBe(text);
		}
	});
});
