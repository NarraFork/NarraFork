/**
 * The people of the coordinator's team status (docs/PROJECT_TEAMS-PLAN.md §二.2, §二.12; M1,
 * slimmed in P4): one line naming members and onlookers from the coordinator's ACL, at most 12
 * named and the rest counted, inside the 6 KB budget; no times, so a member speaking never
 * writes another status row.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTeamRepo } from "./team-repo.fixture";

const previousHome = process.env.NARRAFORK_HOME;
const testHome = mkdtempSync(join(tmpdir(), "narrafork-team-status-members-"));
process.env.NARRAFORK_HOME = testHome;
process.env.NARRAFORK_ALLOW_MULTIPLE = "1";

const { db } = await import("../../../db");
const { and, eq, inArray } = await import("drizzle-orm");
const { aclGrants, narratorMessages, narrators, projects, users } = await import(
	"../../../db/schema"
);
const { generateId } = await import("../../../lib/id");
const { createTeam } = await import("../team-service");
const {
	forgetTeamStatus,
	readTeamStatus,
	renderTeamStatus,
	setTeamStatusDelivery,
	writeTeamStatusAtPass,
} = await import("../team-status");
const { readTeamMembers, readLastSpoken } = await import("../team-members");
const { TEAM_STATUS_MAX_BYTES, TEAM_STATUS_MEMBERS_LIMIT } = await import("@shared/project-teams");

const OWNER = "people-owner";
const ALICE = "people-alice";
const BOB = "people-bob";
const CAROL = "people-carol";
const DAVE = "people-dave";
const repo = join(testHome, "repo");
let teamId: string;
const NOW = Date.UTC(2026, 10, 18, 12, 0, 0);

afterAll(() => {
	setTeamStatusDelivery(null);
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	rmSync(testHome, { recursive: true, force: true });
});

let projectId: string;

/** A user who can reach the project (the gate); access to the team is then the coordinator's. */
async function user(id: string, username = id) {
	await db.insert(users).values({
		id,
		username,
		passwordHash: "x",
		role: "user",
		createdAt: new Date().toISOString(),
	});
	if (projectId && id !== OWNER)
		await db.insert(aclGrants).values({
			id: generateId(),
			scopeType: "project",
			scopeId: projectId,
			principalType: "user",
			principalId: id,
			capability: "read",
			createdAt: new Date().toISOString(),
		});
}

async function grant(userId: string, capability: "read" | "write") {
	const id = generateId();
	await db.insert(aclGrants).values({
		id,
		scopeType: "narrator",
		scopeId: teamId,
		principalType: "user",
		principalId: userId,
		capability,
		createdAt: new Date().toISOString(),
	});
	return id;
}

const spokenIds: string[] = [];
async function speak(userId: string, createdAt: string, extra: Record<string, unknown> = {}) {
	const id = generateId();
	await db.insert(narratorMessages).values({
		id,
		narratorId: teamId,
		role: "user",
		contentJson: [{ type: "text", text: "hello" }],
		createdBy: userId,
		origin: "user",
		createdAt,
		...extra,
	});
	spokenIds.push(id);
}

beforeAll(async () => {
	initTeamRepo(repo);
	await user(OWNER);
	projectId = generateId();
	const now = new Date().toISOString();
	await db.insert(projects).values({
		id: projectId,
		name: "people project",
		gitPath: repo,
		defaultBranch: "main",
		ownerUserId: OWNER,
		visibility: "private",
		createdAt: now,
		updatedAt: now,
	});
	for (const id of [ALICE, BOB, CAROL, DAVE]) await user(id);
	const team = await createTeam(
		{ projectId, name: "People team" },
		{ userId: OWNER, isAdmin: false },
	);
	teamId = team.id;
	// Only explicit grants decide here: the coordinator is private to its owner otherwise.
	await db
		.update(narrators)
		.set({ visibility: "private", writeAudience: "owner" })
		.where(eq(narrators.id, teamId));
	await grant(ALICE, "write");
	await grant(BOB, "write");
	await grant(CAROL, "read");
});

beforeEach(async () => {
	forgetTeamStatus();
	if (spokenIds.length)
		await db.delete(narratorMessages).where(inArray(narratorMessages.id, spokenIds.splice(0)));
});

const statusText = async (locale: "en" | "zh-CN" = "en") =>
	(await readTeamStatus(teamId, locale, { now: NOW }))?.text as string;

describe("the people of a team", () => {
	test("members (write) and onlookers (read) from the coordinator's ACL, owner first", async () => {
		const read = await readTeamMembers(teamId);
		expect(read?.members.map((m) => [m.userId, m.role, m.owner])).toEqual([
			[OWNER, "member", true],
			[ALICE, "member", false],
			[BOB, "member", false],
			[CAROL, "onlooker", false],
		]);
		// No access at all: not listed.
		expect(read?.members.some((m) => m.userId === DAVE)).toBe(false);
	});

	test("last spoke: a person's own top-level messages among the window, newest wins", async () => {
		await speak(ALICE, "2026-11-18T09:31:40.000Z");
		await speak(ALICE, "2026-11-18T10:05:00.000Z");
		await speak(BOB, "2026-11-17T23:59:00.000Z");
		// Not speaking: a system row written for someone, a subagent card's message.
		await speak(OWNER, "2026-11-18T11:00:00.000Z", { role: "sys", origin: "system" });
		await speak(OWNER, "2026-11-18T11:01:00.000Z", { parentToolUseId: "tool-use" });
		const spoken = readLastSpoken(teamId);
		expect(spoken.get(ALICE)).toBe("2026-11-18T10:05:00.000Z");
		expect(spoken.get(BOB)).toBe("2026-11-17T23:59:00.000Z");
		expect(spoken.has(OWNER)).toBe(false);
		// The window is bounded: outside the latest N messages a person reads as not recent.
		expect(readLastSpoken(teamId, 1).has(BOB)).toBe(false);
	});
});

describe("the status section", () => {
	test("one line of names, owner first, onlookers marked; no times; deterministic", async () => {
		await speak(ALICE, "2026-11-18T09:31:40.000Z");
		const text = await statusText();
		expect(text).toContain(
			`People (members 3, onlookers 1): ${OWNER} (owner), ${ALICE}, ${BOB}, ${CAROL} (onlooker).`,
		);
		expect(text).not.toContain(DAVE);
		expect(text).not.toMatch(/UTC\)?\.?\n.*spoke|last spoke|ago|刚刚/);
		expect(text.split("\n").filter((line) => line.includes(ALICE))).toHaveLength(1);
		expect(await statusText()).toBe(text);
	});

	test("zh-CN", async () => {
		await speak(BOB, "2026-11-18T08:00:00.000Z");
		const text = await statusText("zh-CN");
		expect(text).toContain(
			`团队里的人（成员 3 人，旁观者 1 人）：${OWNER}（所有者）、${ALICE}、${BOB}、${CAROL}（旁观者）。`,
		);
	});

	test("a revoked person leaves the line", async () => {
		const id = await grant(DAVE, "write");
		expect(await statusText()).toContain(`, ${DAVE}, ${CAROL} (onlooker).`);
		await db.delete(aclGrants).where(eq(aclGrants.id, id));
		expect(await statusText()).not.toContain(DAVE);
	});

	test("capped: at most 12 named and the rest counted, inside 6 KB", async () => {
		const ids: string[] = [];
		for (let i = 0; i < 30; i++) {
			const id = `people-many-${String(i).padStart(2, "0")}`;
			await user(id, `${"名".repeat(50)}-${String(i).padStart(2, "0")}`);
			ids.push(await grant(id, "write"));
		}
		try {
			const text = await statusText();
			expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(TEAM_STATUS_MAX_BYTES);
			const line = text.split("\n").find((l) => l.startsWith("People (members 33, onlookers 1)"));
			expect(line).toBeDefined();
			// The names, after the counts, joined by ", " and followed by how many are not named.
			const names = line
				?.slice(line.indexOf("): ") + 3)
				.split(", and ")[0]
				?.split(", ");
			expect(names).toHaveLength(TEAM_STATUS_MEMBERS_LIMIT);
			expect(line).toEndWith(`, and ${34 - TEAM_STATUS_MEMBERS_LIMIT} more not named here.`);
		} finally {
			await db.delete(aclGrants).where(inArray(aclGrants.id, ids));
		}
	});

	test("capped by bytes too: a huge people list never pushes the status past 6 KB", () => {
		const list = Array.from({ length: 40 }, (_, i) => ({
			name: `${"長".repeat(60)}${i}`,
			role: (i % 3 ? "member" : "onlooker") as "member" | "onlooker",
			owner: i === 0,
		}));
		const state = {
			name: "Big",
			baseBranch: "main",
			contextLimit: 60,
			openItems: Array.from({ length: 30 }, (_, i) => ({
				state: "queued" as const,
				title: `${"长".repeat(78)} ${i}`,
				branch: `team/${"b".repeat(150)}-${i}`,
				worker: null,
			})),
			openCounts: { queued: 30 },
			openTotal: 30,
			finished: 0,
			approvals: [],
			weekStart: "2026-11-16",
			overruns: {},
			overrunTotal: 0,
			decisions: [],
			overlap: null,
			people: { list, more: true, counts: { members: 26, onlookers: 14 } },
		};
		const text = renderTeamStatus(state, "en");
		expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(TEAM_STATUS_MAX_BYTES);
		// True totals of the people found, and a plain note that more may have access.
		const line = text.split("\n").find((l) => l.startsWith("People ("));
		expect(line).toStartWith("People (members 26, onlookers 14, maybe more): ");
		expect(line).toMatch(/, and \d+ more not named here\.$/);
		expect(text).not.toMatch(/\d\+/);
		// With no room left at all the line still says who is there, by count.
		const crowded = renderTeamStatus(
			{
				...state,
				openItems: state.openItems.map((item) => ({ ...item, title: "长".repeat(80) })),
				approvals: Array.from({ length: 10 }, (_, i) => ({
					key: `k${i}`,
					tool: "Bash",
					who: null,
					summary: "x".repeat(120),
				})),
			},
			"en",
		);
		expect(Buffer.byteLength(crowded, "utf8")).toBeLessThanOrEqual(TEAM_STATUS_MAX_BYTES);
		expect(crowded).toContain("People (members 26, onlookers 14, maybe more): ");
	});

	test("speaking never writes another row; a change to the people does", async () => {
		const rows: string[] = [];
		const kept = new Set<string>();
		setTeamStatusDelivery({
			async deliver(_id, row) {
				const messageId = `row-${rows.length}`;
				rows.push(row.content);
				kept.add(messageId);
				return { messageId, turnText: null };
			},
			async stillInHistory(_id, messageId) {
				return kept.has(messageId);
			},
		});
		const pass = () =>
			writeTeamStatusAtPass({
				narratorId: teamId,
				locale: "en",
				compactSeq: null,
				runStart: true,
				now: NOW,
			});
		await speak(ALICE, "2026-11-18T09:00:00.000Z");
		expect(await pass()).toBe(true);
		// Alice speaks again: nothing in the status moved, so the next run writes nothing.
		await speak(ALICE, "2026-11-18T09:45:00.000Z");
		expect(await pass()).toBe(false);
		expect(rows).toHaveLength(1);
		// Someone joins: written.
		const id = await grant(DAVE, "read");
		try {
			expect(await pass()).toBe(true);
			expect(rows[1]).toContain(`${DAVE} (onlooker)`);
			expect(rows[1]).toContain("onlookers 2");
		} finally {
			await db.delete(aclGrants).where(and(eq(aclGrants.id, id)));
		}
	});

	test("read grants never crowd a member out: 150 onlookers ahead of one writer", async () => {
		const readers: string[] = [];
		for (let i = 0; i < 150; i++) {
			const id = `people-a-reader-${String(i).padStart(3, "0")}`;
			await user(id);
			readers.push(await grant(id, "read"));
		}
		// Sorts after every reader by id: only "members first" puts it inside the limit.
		const writer = "people-zz-writer";
		await user(writer);
		const writerGrant = await grant(writer, "write");
		try {
			for (const limit of [40, 50, 100]) {
				const read = await readTeamMembers(teamId, { limit });
				expect(read?.members.some((m) => m.userId === writer && m.role === "member")).toBe(true);
				expect(read?.more).toBe(true);
			}
			// The notification fan-out's read (members only, 50 per source).
			const { readTeamMemberIds } = await import("../team-members");
			expect(await readTeamMemberIds(teamId, 50)).toContain(writer);
			expect((await readTeamMemberIds(teamId, 50)).some((id) => id.includes("reader"))).toBe(false);
			// The status names them (members are listed before onlookers).
			const text = await statusText();
			expect(text).toContain(`, ${writer}, `);
			expect(text).toContain(", maybe more): ");
		} finally {
			await db.delete(aclGrants).where(inArray(aclGrants.id, [...readers, writerGrant]));
		}
	});

	test("a coordinator readable outside the project names nobody found only through it", async () => {
		// A project member with no grant on the coordinator.
		const projectOnly = "people-project-only";
		await user(projectOnly);
		await db
			.update(aclGrants)
			.set({ capability: "write" })
			.where(and(eq(aclGrants.scopeType, "project"), eq(aclGrants.principalId, projectOnly)));
		try {
			await db
				.update(narrators)
				.set({ visibility: "project", writeAudience: "project" })
				.where(eq(narrators.id, teamId));
			expect(await statusText()).toContain(`, ${projectOnly}`);
			await db
				.update(narrators)
				.set({ visibility: "public", writeAudience: "project" })
				.where(eq(narrators.id, teamId));
			const text = await statusText();
			expect(text).not.toContain(projectOnly);
			expect(text).toMatch(
				/, and \d+ more not named here; everyone with write access to the project is a member\./,
			);
		} finally {
			await db
				.update(narrators)
				.set({ visibility: "private", writeAudience: "owner" })
				.where(eq(narrators.id, teamId));
			await db.delete(aclGrants).where(eq(aclGrants.principalId, projectOnly));
		}
	});

	test("a broad write audience is said once at the end of the line, both locales", async () => {
		const names = `${OWNER} (owner), ${ALICE}, ${BOB}, ${CAROL} (onlooker)`;
		const audience = (writeAudience: "owner" | "project" | "public") =>
			db
				.update(narrators)
				.set({ visibility: "private", writeAudience })
				.where(eq(narrators.id, teamId));
		try {
			await audience("public");
			const en = await statusText();
			// A public write audience also lets project read grants speak: more people may show up.
			const peopleLine = (text: string) =>
				text.split("\n").filter((line) => /^(People|团队里的人)/.test(line));
			expect(peopleLine(en)).toHaveLength(1);
			expect(peopleLine(en)[0]).toMatch(
				/\): people-owner \(owner\), .*; anyone signed in may also speak\.$/,
			);
			expect(await statusText()).toBe(en);
			const zh = peopleLine(await statusText("zh-CN"));
			expect(zh[0]).toMatch(/）：people-owner（所有者）、.*；任何登录的人也都可以说话。$/);
			await audience("project");
			expect(await statusText()).toContain(
				"; everyone with write access to the project is a member.",
			);
			expect(await statusText("zh-CN")).toContain("；对项目有写权限的人也都是成员。");
			await audience("owner");
			const plain = await statusText();
			expect(plain).toContain(`: ${names}.`);
			expect(plain).not.toMatch(/signed in|write access to the project/);
		} finally {
			await audience("owner");
		}
	});

	test("the people read is cheap: 100 candidates (measured)", async () => {
		const ids: string[] = [];
		for (let i = 0; i < 100; i++) {
			const id = `people-cost-${String(i).padStart(3, "0")}`;
			await user(id);
			ids.push(await grant(id, i % 2 ? "write" : "read"));
		}
		try {
			await readTeamMembers(teamId); // warm up statements
			const members: number[] = [];
			const statuses: number[] = [];
			for (let run = 0; run < 5; run++) {
				let started = performance.now();
				await readTeamMembers(teamId);
				members.push(performance.now() - started);
				started = performance.now();
				await statusText();
				statuses.push(performance.now() - started);
			}
			const median = (values: number[]) => [...values].sort((a, b) => a - b)[2] ?? 0;
			console.log(
				`readTeamMembers (100 grants + owner): median ${median(members).toFixed(2)} ms; readTeamStatus: median ${median(statuses).toFixed(2)} ms`,
			);
			expect(median(members)).toBeLessThan(100);
		} finally {
			await db.delete(aclGrants).where(inArray(aclGrants.id, ids));
		}
	});

	test("public write audience: a project read grant makes a member, and members-only reads find them", async () => {
		// A project and team of its own, so nothing other tests leave behind changes the answer.
		const reader = "people-public-reader";
		const freshOwner = "people-public-owner";
		const now = new Date().toISOString();
		for (const id of [reader, freshOwner])
			await db
				.insert(users)
				.values({ id, username: id, passwordHash: "x", role: "user", createdAt: now });
		const freshRepo = join(testHome, "public-repo");
		initTeamRepo(freshRepo);
		const freshProject = generateId();
		await db.insert(projects).values({
			id: freshProject,
			name: "public project",
			gitPath: freshRepo,
			defaultBranch: "main",
			ownerUserId: freshOwner,
			visibility: "private",
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(aclGrants).values({
			id: generateId(),
			scopeType: "project",
			scopeId: freshProject,
			principalType: "user",
			principalId: reader,
			capability: "read",
			createdAt: now,
		});
		const team = await createTeam(
			{ projectId: freshProject, name: "Public team" },
			{ userId: freshOwner, isAdmin: false },
		);
		await db
			.update(narrators)
			.set({ visibility: "public", writeAudience: "public" })
			.where(eq(narrators.id, team.id));
		const { canWriteNarrator, NARRATOR_ACL_COLUMNS } = await import("../../narrator-acl");
		const { readTeamMemberIds } = await import("../team-members");
		const row = await db.query.narrators.findFirst({
			where: eq(narrators.id, team.id),
			columns: NARRATOR_ACL_COLUMNS,
		});
		expect(row && (await canWriteNarrator(row, { userId: reader, isAdmin: false }))).toBe(true);
		const drawer = await readTeamMembers(team.id);
		expect(drawer?.members.map((m) => [m.userId, m.role])).toEqual([
			[freshOwner, "member"],
			[reader, "member"],
		]);
		// The notification fan-out's read (members only).
		expect((await readTeamMemberIds(team.id, 50)).sort()).toEqual([freshOwner, reader].sort());
	});
});
