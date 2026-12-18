import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	isValidTableRetentionValue,
	TABLE_RETENTION_SETTING_BOUNDS,
	TABLE_RETENTION_SETTING_FIELDS,
} from "@shared/table-retention";
import { cleanDb } from "../../../tests/setup";
import { db, sqlite } from "../../db";
import {
	aclEvents,
	fileChangeExecutionSegments,
	fileChangeOperations,
	integrationAuditEvents,
	narrators,
	oauthAccessTokens,
	oauthAuthorizationCodes,
	oauthSecurityEvents,
	runtimePublicationOutbox,
	scheduledTaskRuns,
	scheduledTasks,
	users,
} from "../../db/schema";
import { settings } from "../../lib/settings";
import {
	resetTableRetentionCursors,
	runTableRetentionTick,
	startTableRetentionMaintenance,
	stopTableRetentionMaintenance,
	type TableRetentionRuleName,
	tableRetentionShards,
} from "../table-retention-maintenance";
import {
	effectiveTableRetention,
	scheduledTaskRunCutoff,
	TABLE_RETENTION,
	tableRetentionCutoffs,
	tableRetentionDefaults,
} from "../table-retention-policy";

const DAY = 86_400_000;
let now = Date.now();
const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
/** Ids left in a table, sorted. */
function remaining(table: string): string[] {
	const rows = sqlite.query(`SELECT id FROM ${table} ORDER BY id`).all() as Array<{ id: string }>;
	return rows.map((row) => row.id);
}

/** Runs one rule's shards until it reports no more work (bounded, so a bug cannot hang CI). */
function drain(rule: TableRetentionRuleName, limit = 500): number {
	const cutoffs = tableRetentionCutoffs(now);
	let deleted = 0;
	for (let i = 0; i < 100; i++) {
		const shard = tableRetentionShards[rule](cutoffs, limit);
		deleted += shard.deleted;
		if (!shard.more) return deleted;
	}
	throw new Error(`${rule} did not finish`);
}

function narrator(id: string) {
	db.insert(narrators)
		.values({ id, createdAt: iso(0), updatedAt: iso(0) })
		.run();
}

beforeEach(async () => {
	await stopTableRetentionMaintenance();
	cleanDb(sqlite);
	resetTableRetentionCursors();
	now = Date.now();
});
const savedWindows = structuredClone(settings.tableRetention);
afterEach(async () => {
	await stopTableRetentionMaintenance();
	settings.tableRetention = structuredClone(savedWindows);
});
afterAll(() => {
	cleanDb(sqlite);
});

describe("retention policy", () => {
	test("cutoffs are the configured windows before now", () => {
		const fixed = Date.parse("2026-12-15T00:00:00.000Z");
		const c = tableRetentionCutoffs(fixed);
		expect(c.aclEvents).toBe(new Date(fixed - TABLE_RETENTION.aclEventsDays * DAY).toISOString());
		expect(c.oauthTokens).toBe("2026-12-08T00:00:00.000Z");
		expect(c.orphans).toBe("2026-12-14T00:00:00.000Z");
		// Audit logs are never kept for less than 90 days.
		for (const days of [
			TABLE_RETENTION.aclEventsDays,
			TABLE_RETENTION.integrationAuditDays,
			TABLE_RETENTION.oauthSecurityEventsDays,
		])
			expect(days).toBeGreaterThanOrEqual(90);
	});

	test("adjustable windows default to TABLE_RETENTION, within their bounds; orphan grace stays internal", () => {
		const defaults = tableRetentionDefaults();
		expect(Object.keys(defaults).sort()).toEqual([...TABLE_RETENTION_SETTING_FIELDS].sort());
		expect(defaults).not.toHaveProperty("orphanGraceDays");
		for (const field of TABLE_RETENTION_SETTING_FIELDS) {
			expect(defaults[field]).toBe(TABLE_RETENTION[field]);
			expect(isValidTableRetentionValue(field, defaults[field])).toBe(true);
		}
		// Audit logs can never be configured below 90 days either.
		for (const field of [
			"aclEventsDays",
			"integrationAuditDays",
			"oauthSecurityEventsDays",
		] as const)
			expect(TABLE_RETENTION_SETTING_BOUNDS[field].min).toBeGreaterThanOrEqual(90);
		expect(isValidTableRetentionValue("oauthTokenGraceDays", 0)).toBe(false);
		expect(isValidTableRetentionValue("scheduledTaskRunsKeepLatest", 0)).toBe(false);
		expect(isValidTableRetentionValue("aclEventsDays", 90.5)).toBe(false);
	});

	test("cutoffs follow the given windows; the orphan cutoff does not", () => {
		const fixed = Date.parse("2026-12-15T00:00:00.000Z");
		const c = tableRetentionCutoffs(fixed, {
			...tableRetentionDefaults(),
			aclEventsDays: 100,
			oauthTokenGraceDays: 2,
			scheduledTaskRunsKeepLatest: 50,
		});
		expect(c.aclEvents).toBe(new Date(fixed - 100 * DAY).toISOString());
		expect(c.oauthTokens).toBe("2026-12-13T00:00:00.000Z");
		expect(c.scheduledTaskRunsKeepLatest).toBe(50);
		expect(c.orphans).toBe("2026-12-14T00:00:00.000Z");
	});

	test("scheduled run cutoff is the earlier of the age cutoff and the keep boundary", () => {
		expect(scheduledTaskRunCutoff("2026-11-15", null)).toBeNull();
		expect(scheduledTaskRunCutoff("2026-11-15", "2026-10-01")).toBe("2026-10-01");
		expect(scheduledTaskRunCutoff("2026-11-15", "2026-12-01")).toBe("2026-11-15");
	});
});

describe("audit tables", () => {
	test("only rows past the window go, in shards of the given size", () => {
		const acl = (id: string, ageDays: number) =>
			db
				.insert(aclEvents)
				.values({
					id,
					eventType: "grant_added",
					scopeType: "project",
					outcome: "granted",
					createdAt: iso(-ageDays * DAY),
				})
				.run();
		for (let i = 0; i < 5; i++) acl(`old${i}`, 400 + i);
		for (let i = 0; i < 2; i++) acl(`new${i}`, 300 + i);
		const first = tableRetentionShards.aclEvents(tableRetentionCutoffs(now), 3);
		expect(first).toEqual({ deleted: 3, more: true });
		expect(drain("aclEvents")).toBe(2);
		expect(remaining("acl_events")).toEqual(["new0", "new1"]);

		for (const [id, ageDays] of [
			["i-old", 200],
			["i-new", 100],
		] as const)
			db.insert(integrationAuditEvents)
				.values({
					id,
					principalType: "user",
					transport: "http",
					operationId: "op",
					outcome: "allowed",
					createdAt: iso(-ageDays * DAY),
				})
				.run();
		expect(drain("integrationAudit")).toBe(1);
		expect(remaining("integration_audit_events")).toEqual(["i-new"]);

		for (const [id, ageDays] of [
			["s-old", 91],
			["s-new", 89],
		] as const)
			db.insert(oauthSecurityEvents)
				.values({
					id,
					eventType: "rate_limited",
					endpoint: "/oauth/token",
					bucketType: "ip",
					retryAfterSeconds: 1,
					createdAt: iso(-ageDays * DAY),
				})
				.run();
		expect(drain("oauthSecurityEvents")).toBe(1);
		expect(remaining("oauth_security_events")).toEqual(["s-new"]);
	});
});

describe("OAuth credentials", () => {
	test("a token goes only once access, refresh and family expiry are all past the grace", () => {
		db.insert(users)
			.values({ id: "u", username: "u", passwordHash: "x", createdAt: iso(0) })
			.run();
		const long = -40 * DAY;
		const token = (
			id: string,
			fields: Partial<typeof oauthAccessTokens.$inferInsert> = {},
		): typeof oauthAccessTokens.$inferInsert => ({
			id,
			tokenHash: `hash-${id}`,
			refreshTokenHash: `refresh-${id}`,
			clientId: "client",
			userId: "u",
			expiresAt: iso(long),
			refreshExpiresAt: iso(long),
			refreshFamilyId: id,
			refreshFamilyExpiresAt: iso(long),
			createdAt: iso(long),
			...fields,
		});
		db.insert(oauthAccessTokens)
			.values([
				token("dead"),
				token("dead-revoked", { revokedAt: iso(long) }),
				// Pre-family row: no refresh token, access long expired.
				token("legacy", {
					refreshTokenHash: null,
					refreshExpiresAt: null,
					refreshFamilyId: null,
					refreshFamilyExpiresAt: null,
				}),
				// Revoked, but its family can still be presented: reuse detection needs the row.
				token("revoked-live-family", {
					revokedAt: iso(-DAY),
					refreshExpiresAt: iso(10 * DAY),
					refreshFamilyExpiresAt: iso(10 * DAY),
				}),
				token("refreshable", { refreshExpiresAt: iso(DAY), refreshFamilyExpiresAt: iso(DAY) }),
				// Expired, but inside the grace window.
				token("recent", {
					expiresAt: iso(-DAY),
					refreshExpiresAt: iso(-DAY),
					refreshFamilyExpiresAt: iso(-DAY),
				}),
				// Own refresh expiry passed but the family's has not.
				token("family-live", { refreshFamilyExpiresAt: iso(DAY) }),
			])
			.run();
		expect(drain("oauthTokens")).toBe(3);
		expect(remaining("oauth_access_tokens")).toEqual([
			"family-live",
			"recent",
			"refreshable",
			"revoked-live-family",
		]);
	});

	test("authorization codes go a day after expiry", () => {
		db.insert(users)
			.values({ id: "u", username: "u", passwordHash: "x", createdAt: iso(0) })
			.run();
		const code = (id: string, expiresAt: string) => ({
			id,
			codeHash: `hash-${id}`,
			clientId: "client",
			userId: "u",
			redirectUri: "https://example.invalid/cb",
			codeChallenge: "challenge",
			expiresAt,
			createdAt: expiresAt,
		});
		db.insert(oauthAuthorizationCodes)
			.values([code("old", iso(-2 * DAY)), code("fresh", iso(-60_000)), code("live", iso(60_000))])
			.run();
		expect(drain("oauthCodes")).toBe(1);
		expect(remaining("oauth_authorization_codes")).toEqual(["fresh", "live"]);
	});
});

describe("scheduled task runs", () => {
	test("keeps the newest runs of every task and everything younger than the window", () => {
		const keep = TABLE_RETENTION.scheduledTaskRunsKeepLatest;
		const task = (id: string, runs: number, ageDays: number) => {
			db.insert(scheduledTasks)
				.values({
					id,
					name: id,
					cronExpr: "* * * * *",
					prompt: "p",
					createdAt: iso(0),
					updatedAt: iso(0),
				})
				.run();
			const rows = Array.from({ length: runs }, (_, i) => ({
				id: `${id}-${i.toString().padStart(5, "0")}`,
				taskId: id,
				status: "success" as const,
				runContext: "standalone" as const,
				// i = 0 is the oldest; distinct timestamps keep the boundary exact.
				createdAt: iso(-ageDays * DAY + i * 1000),
			}));
			for (let i = 0; i < rows.length; i += 200) {
				const chunk = rows.slice(i, i + 200);
				db.insert(scheduledTaskRuns).values(chunk).run();
			}
		};
		const count = (taskId: string) =>
			remaining("scheduled_task_runs").filter((id) => id.startsWith(`${taskId}-`)).length;
		task("busy-old", keep + 3, 60);
		task("sparse-old", 10, 60);
		task("busy-recent", keep + 3, 1);
		expect(drain("scheduledTaskRuns")).toBe(3);
		expect(count("busy-old")).toBe(keep);
		expect(count("sparse-old")).toBe(10);
		expect(count("busy-recent")).toBe(keep + 3);
		// The three oldest went.
		expect(remaining("scheduled_task_runs")).not.toContain("busy-old-00002");
		expect(remaining("scheduled_task_runs")).toContain("busy-old-00003");
	});
});

describe("orphan sweeps", () => {
	test("outbox rows of a deleted recipient go once idle; a live producer keeps its slot", () => {
		narrator("live");
		const old = iso(-2 * DAY);
		const row = (
			id: string,
			recipientId: string,
			fields: Partial<typeof runtimePublicationOutbox.$inferInsert> = {},
		): typeof runtimePublicationOutbox.$inferInsert => ({
			id,
			producerKind: "agent",
			taskId: "gone-producer",
			logicalRunId: id,
			eventKind: "completed",
			recipientId,
			state: "failed",
			deliveryId: id,
			dedupeKey: id,
			createdAt: old,
			updatedAt: old,
			...fields,
		});
		db.insert(runtimePublicationOutbox)
			.values([
				row("failed-orphan", "gone"),
				row("pending-orphan", "gone", { state: "pending" }),
				row("recent-orphan", "gone", { updatedAt: iso(0) }),
				row("reserved-live-producer", "gone", { state: "reserved", taskId: "live" }),
				row("started-live-producer", "gone", {
					state: "pending",
					eventKind: "started",
					taskId: "live",
				}),
				row("started-dead-producer", "gone", { state: "pending", eventKind: "started" }),
				row("reserved-dead-producer", "gone", { state: "reserved" }),
				row("reserved-dead-bash", "gone", { state: "reserved", producerKind: "bash" }),
				row("live-recipient", "live"),
			])
			.run();
		expect(drain("orphanOutbox")).toBe(5);
		expect(remaining("runtime_publication_outbox")).toEqual([
			"live-recipient",
			"recent-orphan",
			"reserved-live-producer",
			"started-live-producer",
		]);
	});

	test("segments of a deleted narrator go unless an operation or a child needs them", () => {
		narrator("live");
		const old = iso(-2 * DAY);
		const segment = (id: string, narratorId: string, parentSegmentId: string | null = null) => ({
			id,
			narratorId,
			parentSegmentId,
			sourceToolCallId: `call-${id}`,
			sourceExecutionAttempt: 1,
			createdAt: old,
		});
		db.insert(fileChangeExecutionSegments)
			.values([
				segment("leaf", "gone"),
				segment("with-op", "gone"),
				segment("parent-of-live", "gone"),
				segment("live-child", "live", "parent-of-live"),
				{ ...segment("recent", "gone"), createdAt: iso(0) },
				segment("live-own", "live"),
				segment("chain-root", "gone"),
				segment("chain-leaf", "gone", "chain-root"),
			])
			.run();
		db.insert(fileChangeOperations)
			.values({
				id: "op",
				executionSegmentId: "with-op",
				sourceInstanceId: "instance",
				sourceKind: "tool",
				sourceId: "source",
				attempt: 1,
				actorSubjectKey: "n",
				actorJson: {
					kind: "primary",
					subjectKey: "n",
					narratorId: "gone",
					userId: null,
					label: null,
					deleted: true,
					parentSubjectKey: null,
				},
				startedAt: old,
				updatedAt: old,
			})
			.run();
		// A parent is still a parent while its child is in the same window; it goes on a later pass.
		expect(drain("orphanSegments")).toBe(2);
		expect(remaining("file_change_execution_segments")).toEqual([
			"chain-root",
			"live-child",
			"live-own",
			"parent-of-live",
			"recent",
			"with-op",
		]);
		expect(drain("orphanSegments")).toBe(1);
		expect(remaining("file_change_execution_segments")).toEqual([
			"live-child",
			"live-own",
			"parent-of-live",
			"recent",
			"with-op",
		]);
	});
});

describe("maintenance tick", () => {
	test("runs only between start and stop and reports what it removed", async () => {
		db.insert(oauthSecurityEvents)
			.values({
				id: "old",
				eventType: "rate_limited",
				endpoint: "/oauth/token",
				bucketType: "ip",
				retryAfterSeconds: 1,
				createdAt: iso(-100 * DAY),
			})
			.run();
		expect((await runTableRetentionTick(now)).skipped).toBe(true);
		startTableRetentionMaintenance();
		// Each tick starts with the next rule, so under a slow runner the budget can end a tick
		// before this rule; within one rotation every rule has gone first once.
		let deleted = 0;
		for (let i = 0; i < 8 && !deleted; i++) {
			const result = await runTableRetentionTick(now);
			expect(result.skipped).toBe(false);
			deleted += result.deleted.oauthSecurityEvents ?? 0;
		}
		expect(deleted).toBe(1);
		expect(remaining("oauth_security_events")).toEqual([]);
		await stopTableRetentionMaintenance();
		expect((await runTableRetentionTick(now)).skipped).toBe(true);
	});

	test("each tick reads the current settings, so a changed window moves the cutoff without a restart", async () => {
		const acl = (id: string, ageDays: number) =>
			db
				.insert(aclEvents)
				.values({
					id,
					eventType: "grant_added",
					scopeType: "project",
					outcome: "granted",
					createdAt: iso(-ageDays * DAY),
				})
				.run();
		acl("a200", 200);
		acl("a120", 120);
		acl("a60", 60);
		startTableRetentionMaintenance();
		const tickUntilAcl = async () => {
			let deleted = 0;
			for (let i = 0; i < 8; i++)
				deleted += (await runTableRetentionTick(now)).deleted.aclEvents ?? 0;
			return deleted;
		};
		// Default 365 days: nothing is old enough.
		expect(await tickUntilAcl()).toBe(0);
		settings.tableRetention = { ...settings.tableRetention, aclEventsDays: 180 };
		expect(await tickUntilAcl()).toBe(1);
		expect(remaining("acl_events")).toEqual(["a120", "a60"]);
		settings.tableRetention = { ...settings.tableRetention, aclEventsDays: 90 };
		expect(await tickUntilAcl()).toBe(1);
		expect(remaining("acl_events")).toEqual(["a60"]);
	});

	test("the keep-latest count comes from settings too", async () => {
		db.insert(scheduledTasks)
			.values({
				id: "t",
				name: "t",
				cronExpr: "* * * * *",
				prompt: "p",
				createdAt: iso(0),
				updatedAt: iso(0),
			})
			.run();
		db.insert(scheduledTaskRuns)
			.values(
				Array.from({ length: 15 }, (_, i) => ({
					id: `t-${i.toString().padStart(2, "0")}`,
					taskId: "t",
					status: "success" as const,
					runContext: "standalone" as const,
					createdAt: iso(-60 * DAY + i * 1000),
				})),
			)
			.run();
		settings.tableRetention = {
			...settings.tableRetention,
			scheduledTaskRunsKeepLatest: 10,
			scheduledTaskRunsMinDays: 30,
		};
		startTableRetentionMaintenance();
		let deleted = 0;
		for (let i = 0; i < 8; i++)
			deleted += (await runTableRetentionTick(now)).deleted.scheduledTaskRuns ?? 0;
		expect(deleted).toBe(5);
		expect(remaining("scheduled_task_runs")).toEqual(
			Array.from({ length: 10 }, (_, i) => `t-${(i + 5).toString().padStart(2, "0")}`),
		);
	});

	test("a missing or out-of-bounds window keeps the most it can and never stalls the job", async () => {
		const acl = (id: string, ageDays: number) =>
			db
				.insert(aclEvents)
				.values({
					id,
					eventType: "grant_added",
					scopeType: "project",
					outcome: "granted",
					createdAt: iso(-ageDays * DAY),
				})
				.run();
		const integration = (id: string, ageDays: number) =>
			db
				.insert(integrationAuditEvents)
				.values({
					id,
					principalType: "user",
					transport: "http",
					operationId: "op",
					outcome: "allowed",
					createdAt: iso(-ageDays * DAY),
				})
				.run();
		acl("a400", 400);
		integration("i400", 400);
		// As a reset that deleted the field in place and then failed to save would leave it.
		const broken = { ...settings.tableRetention } as Partial<typeof settings.tableRetention>;
		delete broken.aclEventsDays;
		broken.oauthTokenGraceDays = -5;
		settings.tableRetention = broken as typeof settings.tableRetention;
		const longest = {
			...tableRetentionDefaults(),
			aclEventsDays: TABLE_RETENTION_SETTING_BOUNDS.aclEventsDays.max,
			oauthTokenGraceDays: TABLE_RETENTION_SETTING_BOUNDS.oauthTokenGraceDays.max,
		};
		expect(effectiveTableRetention(broken)).toEqual(longest);
		startTableRetentionMaintenance();
		const deleted: Record<string, number> = {};
		for (let i = 0; i < 8; i++) {
			const tick = await runTableRetentionTick(now);
			expect(tick.skipped).toBe(false);
			for (const [rule, count] of Object.entries(tick.deleted))
				deleted[rule] = (deleted[rule] ?? 0) + (count ?? 0);
		}
		// The broken window keeps its rows; the other rules still run.
		expect(remaining("acl_events")).toEqual(["a400"]);
		expect(deleted.integrationAudit).toBe(1);
	});
});
