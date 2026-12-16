/**
 * The bounded queries behind `TeamStatus`'s list actions, against a real database.
 *
 * Those listings used to be unbounded. A narrator that keeps working keeps
 * spawning subagents — which, unlike background task rows, are never reaped — and
 * keeps starting background bash tasks, so the tool's output grew for the lifetime
 * of the session until it dominated the turn it was meant to inform.
 *
 * The tool-level tests (`bash-stop-teamstatus.test.ts`) stub these two methods and
 * therefore cannot see a wrong query. These run the actual SQL: the ordering
 * expressions, the LIKE escaping and the bounded remainder count are all things
 * that read plausibly and are silently wrong.
 */

import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { cleanDb } from "../../../tests/setup";
import { narrators } from "../../db/schema";
import { delegationRegistration } from "../../lib/validators/runtime-registration";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
await fixture.ready;
const { db, sqlite } = fixture;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ db, sqlite }));

const { backgroundTaskService } = await import("../background-task-service");
const { narratorService } = await import("../narrator-service");
const workerRead = await import("../../db/worker-read");
const { backgroundOccupancyStore } = await import("../background-occupancy-store");
const { runtimePublication, flushRuntimePublications } = await import(
	"../agent-runtime/publication"
);
const { wakeInboxIfEligible } = await import("../agent-runtime/inbox");

runtimePublication.stop();
runtimePublication.setWake(() => {});

afterAll(async () => {
	runtimePublication.setWake(async (narratorId) => {
		await wakeInboxIfEligible(narratorId);
	});
	mock.module("../../db", () => realDbModule);
	mock.restore();
	await fixture.close();
});

afterEach(async () => {
	await flushRuntimePublications(PARENT);
	await backgroundTaskService.drainBashCollectors();
	await backgroundOccupancyStore.drain();
	cleanDb(sqlite);
});

const PARENT = "team-parent";
/** Delegated rows store their creator as controller; team membership is read from it. */
const MEMBER = { runtimeRegistrationJson: delegationRegistration(PARENT, "general") };

async function seedParent(): Promise<void> {
	const now = new Date().toISOString();
	await db
		.insert(narrators)
		.values({ id: PARENT, type: "primary", variant: "primary", createdAt: now, updatedAt: now });
}

async function seedSubagent(opts: {
	id: string;
	createdAt: string;
	status?: "idle" | "working" | "waiting" | "archived";
	title?: string | null;
	traits?: string[];
	lastMessageAt?: string;
	updatedAt?: string;
}): Promise<void> {
	await db.insert(narrators).values({
		id: opts.id,
		type: "subagent",
		variant: "subagent:general",
		parentNarratorId: PARENT,
		...MEMBER,
		status: opts.status ?? "idle",
		title: opts.title ?? `sub ${opts.id}`,
		traits: opts.traits ?? [],
		createdAt: opts.createdAt,
		updatedAt: opts.updatedAt ?? opts.createdAt,
		lastMessageAt: opts.lastMessageAt,
	});
}

/** `createdAt` decides the listing order, so it is set explicitly. */
async function seedBashTask(opts: {
	id: string;
	createdAt: string;
	command?: string;
	title?: string;
	alias?: string;
	completed?: boolean;
	parentNarratorId?: string;
}): Promise<void> {
	await backgroundTaskService.createBashTask({
		id: opts.id,
		parentNarratorId: opts.parentNarratorId ?? PARENT,
		command: opts.command ?? `cmd ${opts.id}`,
		title: opts.title,
		alias: opts.alias,
	});
	if (opts.completed) await backgroundTaskService.markCompleted(opts.id, "");
	const { backgroundTasks } = await import("../../db/schema");
	const { eq } = await import("drizzle-orm");
	await db
		.update(backgroundTasks)
		.set({ createdAt: opts.createdAt })
		.where(eq(backgroundTasks.id, opts.id));
}

function isoAt(seconds: number): string {
	return new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
}

describe("listSubagentsForBroadcast", () => {
	test("4000 historical members do not enter working/waiting targets or recent idle suggestions", async () => {
		await seedParent();
		for (let batch = 0; batch < 8; batch++) {
			await db.insert(narrators).values(
				Array.from({ length: 500 }, (_, i) => ({
					id: `old-${batch * 500 + i}`,
					type: "subagent" as const,
					variant: "subagent:general",
					parentNarratorId: PARENT,
					...MEMBER,
					status: "idle" as const,
					createdAt: isoAt(0),
					updatedAt: isoAt(0),
				})),
			);
		}
		await seedSubagent({ id: "working", status: "working", createdAt: isoAt(0) });
		await seedSubagent({ id: "waiting", status: "waiting", createdAt: isoAt(0) });
		await seedSubagent({ id: "recent", createdAt: isoAt(7199) });
		await seedSubagent({ id: "archived", status: "archived", createdAt: isoAt(7199) });
		const view = await narratorService.listSubagentsForBroadcast(
			PARENT,
			PARENT,
			Date.parse(isoAt(7200)),
		);
		expect(view.targets.map((n) => n.id).sort()).toEqual(["waiting", "working"]);
		expect(view.recentIdle.map((n) => n.id)).toEqual(["recent"]);
		expect(view.recentIdleTruncated).toBe(false);
		expect(Object.keys(view.targets[0] ?? {}).sort()).toEqual([
			"id",
			"status",
			"title",
			"traits",
			"variant",
		]);
	});
	test("recent idle uses last message activity, inclusive hour boundary, with legacy fallback", async () => {
		await seedParent();
		await seedSubagent({ id: "boundary", createdAt: isoAt(0), lastMessageAt: isoAt(3600) });
		await seedSubagent({ id: "recent", createdAt: isoAt(0), lastMessageAt: isoAt(7199) });
		await seedSubagent({
			id: "stale-message-new-settings",
			createdAt: isoAt(0),
			lastMessageAt: isoAt(3599),
			updatedAt: isoAt(7200),
		});
		await seedSubagent({ id: "legacy", createdAt: isoAt(0), updatedAt: isoAt(6000) });
		await seedSubagent({ id: "future", createdAt: isoAt(7201) });
		const view = await narratorService.listSubagentsForBroadcast(
			PARENT,
			PARENT,
			Date.parse(isoAt(7200)),
		);
		expect(view.recentIdle.map((n) => n.id)).toEqual(["recent", "legacy", "boundary"]);
		expect(view.recentIdle[0]?.lastActivityAt).toBe(isoAt(7199));
	});
	test("excludes sender, unrelated parent and non-subagent forks", async () => {
		await seedParent();
		await seedSubagent({ id: "self", status: "waiting", createdAt: isoAt(7199) });
		await db.insert(narrators).values([
			{
				id: "foreign",
				variant: "subagent:general",
				status: "working",
				createdAt: isoAt(7199),
				updatedAt: isoAt(7199),
			},
			{
				id: "fork",
				parentNarratorId: PARENT,
				variant: "primary",
				status: "working",
				createdAt: isoAt(7199),
				updatedAt: isoAt(7199),
			},
		]);
		const view = await narratorService.listSubagentsForBroadcast(
			PARENT,
			"self",
			Date.parse(isoAt(7200)),
		);
		expect(view.targets).toHaveLength(0);
		expect(view.recentIdle).toHaveLength(0);
	});
	test("bounds active candidates and recent idle suggestions independently", async () => {
		await seedParent();
		for (let i = 0; i < 105; i++) {
			await seedSubagent({ id: `live-${i}`, status: "working", createdAt: isoAt(0) });
			await seedSubagent({ id: `idle-${i}`, createdAt: isoAt(3600 + i) });
		}
		const view = await narratorService.listSubagentsForBroadcast(
			PARENT,
			PARENT,
			Date.parse(isoAt(7200)),
		);
		expect(view.targets).toHaveLength(101);
		expect(view.recentIdle).toHaveLength(100);
		expect(view.recentIdleTruncated).toBe(true);
		expect(view.recentIdle[0]?.id).toBe("idle-104");
	});
});
describe("listSubagentsForTeamView", () => {
	test("returns the newest members and reports the exact remainder", async () => {
		await seedParent();
		for (let i = 0; i < 12; i++) await seedSubagent({ id: `s${i}`, createdAt: isoAt(i) });

		const view = await narratorService.listSubagentsForTeamView({
			parentNarratorId: PARENT,
			limit: 5,
		});

		expect(view.subagents.map((s) => s.id)).toEqual(["s11", "s10", "s9", "s8", "s7"]);
		expect(view.omitted).toBe(7);
		expect(view.omittedCapped).toBe(false);
	});

	test("orders active members ahead of finished ones regardless of age", async () => {
		await seedParent();
		// The active member is the OLDEST, so plain createdAt ordering would bury it.
		await seedSubagent({ id: "live", createdAt: isoAt(0), status: "working" });
		await seedSubagent({ id: "waiting", createdAt: isoAt(1), status: "waiting" });
		for (let i = 0; i < 10; i++) {
			await seedSubagent({ id: `done-${i}`, createdAt: isoAt(10 + i) });
		}

		const view = await narratorService.listSubagentsForTeamView({
			parentNarratorId: PARENT,
			limit: 3,
		});

		expect(
			view.subagents
				.map((s) => s.id)
				.slice(0, 2)
				.sort(),
		).toEqual(["live", "waiting"]);
	});

	test("omitted stays correct under the active-first ordering", async () => {
		await seedParent();
		await seedSubagent({ id: "live", createdAt: isoAt(0), status: "working" });
		for (let i = 0; i < 4; i++) await seedSubagent({ id: `done-${i}`, createdAt: isoAt(10 + i) });

		const view = await narratorService.listSubagentsForTeamView({
			parentNarratorId: PARENT,
			limit: 2,
		});

		expect(view.subagents).toHaveLength(2);
		expect(view.omitted).toBe(3);
	});

	test("no omission is reported when the whole team fits", async () => {
		await seedParent();
		await seedSubagent({ id: "only", createdAt: isoAt(0) });

		const view = await narratorService.listSubagentsForTeamView({
			parentNarratorId: PARENT,
			limit: 20,
		});

		expect(view.subagents).toHaveLength(1);
		expect(view.omitted).toBe(0);
	});

	test("query matches title, alias trait and id prefix", async () => {
		await seedParent();
		await seedSubagent({
			id: "AbcdEfghIjkl",
			createdAt: isoAt(0),
			title: "Audit The Migrations",
		});
		await seedSubagent({
			id: "aliased-one",
			createdAt: isoAt(1),
			title: "Untitled work",
			traits: ["subagent-alias:trace-providers"],
		});
		for (let i = 0; i < 30; i++) await seedSubagent({ id: `noise-${i}`, createdAt: isoAt(10 + i) });

		const byTitle = await narratorService.listSubagentsForTeamView({
			parentNarratorId: PARENT,
			limit: 10,
			query: "audit",
		});
		expect(byTitle.subagents.map((s) => s.id)).toEqual(["AbcdEfghIjkl"]);

		const byAlias = await narratorService.listSubagentsForTeamView({
			parentNarratorId: PARENT,
			limit: 10,
			query: "trace-providers",
		});
		expect(byAlias.subagents.map((s) => s.id)).toEqual(["aliased-one"]);

		const byIdPrefix = await narratorService.listSubagentsForTeamView({
			parentNarratorId: PARENT,
			limit: 10,
			query: "AbcdEfgh",
		});
		expect(byIdPrefix.subagents.map((s) => s.id)).toEqual(["AbcdEfghIjkl"]);
	});

	// An unescaped `%` would match every row, turning "no results" into "the whole
	// team" — a wrong answer that looks like a working search.
	test("LIKE wildcards in a query are matched literally", async () => {
		await seedParent();
		await seedSubagent({ id: "plain", createdAt: isoAt(0), title: "plain worker" });
		await seedSubagent({ id: "literal", createdAt: isoAt(1), title: "100% coverage" });

		const wildcard = await narratorService.listSubagentsForTeamView({
			parentNarratorId: PARENT,
			limit: 10,
			query: "%",
		});
		expect(wildcard.subagents.map((s) => s.id)).toEqual(["literal"]);

		const underscore = await narratorService.listSubagentsForTeamView({
			parentNarratorId: PARENT,
			limit: 10,
			query: "_",
		});
		expect(underscore.subagents).toHaveLength(0);
	});

	test("members of other parents are never listed", async () => {
		await seedParent();
		const now = new Date().toISOString();
		await db.insert(narrators).values({
			id: "other-parent",
			type: "primary",
			variant: "primary",
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(narrators).values({
			id: "foreign",
			type: "subagent",
			variant: "subagent:general",
			parentNarratorId: "other-parent",
			runtimeRegistrationJson: delegationRegistration("other-parent", "general"),
			status: "working",
			createdAt: now,
			updatedAt: now,
		});
		await seedSubagent({ id: "mine", createdAt: isoAt(0) });

		const view = await narratorService.listSubagentsForTeamView({
			parentNarratorId: PARENT,
			limit: 10,
		});

		expect(view.subagents.map((s) => s.id)).toEqual(["mine"]);
		expect(view.omitted).toBe(0);
	});
});

describe("listTeamBashTasks", () => {
	test("keeps every running task and only a short tail of finished ones", async () => {
		await seedParent();
		for (let i = 0; i < 20; i++) {
			await seedBashTask({ id: `done-${i}`, createdAt: isoAt(i), completed: true });
		}
		for (let i = 0; i < 3; i++) {
			await seedBashTask({ id: `live-${i}`, createdAt: isoAt(30 + i) });
		}

		const view = await backgroundTaskService.listTeamBashTasks({
			parentNarratorIds: [PARENT],
			limit: 20,
			recentTerminalLimit: 5,
		});

		const ids = view.tasks.map((t) => t.id);
		expect(ids.filter((id) => id.startsWith("live-"))).toHaveLength(3);
		expect(ids.filter((id) => id.startsWith("done-"))).toHaveLength(5);
		// Newest finished first, so the tail is the recent one.
		expect(ids.filter((id) => id.startsWith("done-"))[0]).toBe("done-19");
		expect(view.omitted).toBe(15);
	});

	test("running tasks keep the budget when they exceed the limit", async () => {
		await seedParent();
		for (let i = 0; i < 8; i++) await seedBashTask({ id: `live-${i}`, createdAt: isoAt(i) });
		await seedBashTask({ id: "done-1", createdAt: isoAt(20), completed: true });

		const view = await backgroundTaskService.listTeamBashTasks({
			parentNarratorIds: [PARENT],
			limit: 3,
			recentTerminalLimit: 5,
		});

		expect(view.tasks).toHaveLength(3);
		expect(view.tasks.every((t) => t.status === "running")).toBe(true);
		expect(view.omitted).toBe(6);
	});

	test("agent rows are excluded — they are listed as narrators instead", async () => {
		await seedParent();
		await seedSubagent({ id: "agent-sub", createdAt: isoAt(0), status: "working" });
		await backgroundTaskService.createAgentTask({
			id: "agent-sub",
			subagentNarratorId: "agent-sub",
			subagentType: "general",
			binding: { deliverTo: { narratorId: PARENT, toolUseId: "test-tool-use" } },
		});
		await seedBashTask({ id: "bash-1", createdAt: isoAt(1) });

		const view = await backgroundTaskService.listTeamBashTasks({
			parentNarratorIds: [PARENT],
			limit: 20,
			recentTerminalLimit: 5,
		});

		expect(view.tasks.map((t) => t.id)).toEqual(["bash-1"]);
		// The excluded agent row must not inflate the remainder either.
		expect(view.omitted).toBe(0);
	});

	test("a query searches finished tasks past the recent tail", async () => {
		await seedParent();
		await seedBashTask({
			id: "needle",
			createdAt: isoAt(0),
			command: "bun run db:migrate",
			completed: true,
		});
		for (let i = 0; i < 20; i++) {
			await seedBashTask({ id: `noise-${i}`, createdAt: isoAt(10 + i), completed: true });
		}

		const unfiltered = await backgroundTaskService.listTeamBashTasks({
			parentNarratorIds: [PARENT],
			limit: 20,
			recentTerminalLimit: 5,
		});
		expect(unfiltered.tasks.map((t) => t.id)).not.toContain("needle");

		const found = await backgroundTaskService.listTeamBashTasks({
			parentNarratorIds: [PARENT],
			limit: 20,
			recentTerminalLimit: 5,
			query: "db:migrate",
		});
		expect(found.tasks.map((t) => t.id)).toEqual(["needle"]);
		expect(found.omitted).toBe(0);
	});

	test("query matches alias and title as well as command", async () => {
		await seedParent();
		await seedBashTask({
			id: "t1",
			createdAt: isoAt(0),
			command: "x",
			alias: "run-tests",
			title: "Suite",
		});
		await seedBashTask({ id: "t2", createdAt: isoAt(1), command: "y", title: "Build frontend" });

		const byAlias = await backgroundTaskService.listTeamBashTasks({
			parentNarratorIds: [PARENT],
			limit: 20,
			recentTerminalLimit: 5,
			query: "run-tests",
		});
		expect(byAlias.tasks.map((t) => t.id)).toEqual(["t1"]);

		const byTitle = await backgroundTaskService.listTeamBashTasks({
			parentNarratorIds: [PARENT],
			limit: 20,
			recentTerminalLimit: 5,
			query: "frontend",
		});
		expect(byTitle.tasks.map((t) => t.id)).toEqual(["t2"]);
	});

	test("LIKE wildcards in a query are matched literally", async () => {
		await seedParent();
		await seedBashTask({ id: "plain", createdAt: isoAt(0), command: "echo hi" });
		await seedBashTask({ id: "literal", createdAt: isoAt(1), command: "coverage 100% ok" });

		const view = await backgroundTaskService.listTeamBashTasks({
			parentNarratorIds: [PARENT],
			limit: 20,
			recentTerminalLimit: 5,
			query: "%",
		});

		expect(view.tasks.map((t) => t.id)).toEqual(["literal"]);
	});

	// The tool prints no output text, and the column stores up to 512 KB per row.
	test("the stored output column is never materialized", async () => {
		await seedParent();
		await backgroundTaskService.createBashTask({
			id: "big",
			parentNarratorId: PARENT,
			command: "generate",
		});
		await backgroundTaskService.markCompleted("big", "x".repeat(50_000));

		const view = await backgroundTaskService.listTeamBashTasks({
			parentNarratorIds: [PARENT],
			limit: 20,
			recentTerminalLimit: 5,
		});

		expect(view.tasks).toHaveLength(1);
		expect(view.tasks[0].output).toBeNull();
		// The true size is still reported, so a caller can tell output exists.
		expect(view.tasks[0].outputBytes).toBe(50_000);
	});

	test("an empty parent set short-circuits without querying", async () => {
		const view = await backgroundTaskService.listTeamBashTasks({
			parentNarratorIds: [],
			limit: 20,
			recentTerminalLimit: 5,
		});
		expect(view).toEqual({ tasks: [], omitted: 0, omittedCapped: false });
	});
});

describe("listTeamBashTasks team scope", () => {
	test("resolves thousands of members in SQL instead of binding one parameter each", async () => {
		await seedParent();
		for (let batch = 0; batch < 10; batch++) {
			await db.insert(narrators).values(
				Array.from({ length: 500 }, (_, i) => ({
					id: `member-${batch * 500 + i}`,
					type: "subagent" as const,
					variant: "subagent:general",
					parentNarratorId: PARENT,
					...MEMBER,
					createdAt: isoAt(0),
					updatedAt: isoAt(0),
				})),
			);
		}
		const now = new Date().toISOString();
		await db.insert(narrators).values({
			id: "stranger",
			type: "subagent",
			variant: "subagent:general",
			parentNarratorId: PARENT,
			runtimeRegistrationJson: delegationRegistration("someone-else", "general"),
			createdAt: now,
			updatedAt: now,
		});
		await seedBashTask({ id: "root-task", createdAt: isoAt(1) });
		await seedBashTask({
			id: "far-member-task",
			createdAt: isoAt(2),
			parentNarratorId: "member-4999",
		});
		await seedBashTask({ id: "stranger-task", createdAt: isoAt(3), parentNarratorId: "stranger" });

		const statements: Array<{ sql: string; bindings: number }> = [];
		const readQuery = workerRead.readQuery;
		const read = spyOn(workerRead, "readQuery").mockImplementation(((query, options) => {
			const compiled = query.toSQL();
			if (compiled.sql.includes("background_tasks"))
				statements.push({ sql: compiled.sql, bindings: compiled.params.length });
			return readQuery(query as Parameters<typeof workerRead.readQuery>[0], options);
		}) as typeof workerRead.readQuery);
		let view: Awaited<ReturnType<typeof backgroundTaskService.listTeamBashTasks>>;
		try {
			view = await backgroundTaskService.listTeamBashTasks({
				parentNarratorIds: [PARENT],
				teamRootId: PARENT,
				limit: 20,
				recentTerminalLimit: 5,
			});
		} finally {
			read.mockRestore();
		}

		expect(view.tasks.map((t) => t.id).sort()).toEqual(["far-member-task", "root-task"]);
		expect(statements.length).toBeGreaterThan(0);
		for (const statement of statements) expect(statement.bindings).toBeLessThan(20);
	});
});

describe("listTeamMembers", () => {
	test("returns every member across keyset pages, oldest first, with tied createdAt", async () => {
		await seedParent();
		// More than one 500-row page, and every row shares one createdAt so the page
		// boundary falls inside a tie that only the `id` tiebreaker can resolve.
		const createdAt = "2026-01-01T00:00:00.000Z";
		const ids = Array.from({ length: 1203 }, (_, i) => `m-${String(i).padStart(4, "0")}`);
		for (let start = 0; start < ids.length; start += 400) {
			await db.insert(narrators).values(
				ids.slice(start, start + 400).map((id) => ({
					id,
					type: "subagent" as const,
					variant: "subagent:general",
					parentNarratorId: PARENT,
					...MEMBER,
					status: "idle" as const,
					title: `sub ${id}`,
					traits: [],
					createdAt,
					updatedAt: createdAt,
				})),
			);
		}
		await seedSubagent({ id: "a-newest", createdAt: "2026-01-02T00:00:00.000Z" });

		const members = await narratorService.listTeamMembers(PARENT);

		expect(members.map((m) => m.id)).toEqual([...ids, "a-newest"]);
	});

	test("reads only the selector handles, never the large prompt columns", async () => {
		await seedParent();
		await seedSubagent({
			id: "big",
			createdAt: "2026-01-01T00:00:00.000Z",
			title: "Explore Payment Flow",
			traits: ["subagent-alias:payments"],
		});
		await db
			.update(narrators)
			.set({ legacySystemPrompt: "x".repeat(50_000), legacyContextSummary: "y".repeat(50_000) });

		const [member] = await narratorService.listTeamMembers(PARENT);

		expect(member).toEqual({
			id: "big",
			title: "Explore Payment Flow",
			traits: ["subagent-alias:payments"],
			createdAt: "2026-01-01T00:00:00.000Z",
		});
	});

	test("excludes the root and narrators outside the team", async () => {
		await seedParent();
		await seedSubagent({ id: "member", createdAt: "2026-01-01T00:00:00.000Z" });
		const now = new Date().toISOString();
		await db.insert(narrators).values({
			id: "stranger",
			type: "subagent",
			variant: "subagent:general",
			parentNarratorId: PARENT,
			runtimeRegistrationJson: delegationRegistration("someone-else", "general"),
			createdAt: now,
			updatedAt: now,
		});

		const members = await narratorService.listTeamMembers(PARENT);

		expect(members.map((m) => m.id)).toEqual(["member"]);
	});
});
