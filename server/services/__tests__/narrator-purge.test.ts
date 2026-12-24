/**
 * Deleting a session tombstones it at once and the purge job removes its rows in shards
 * (narrator-purge.ts): what is hidden right after the delete, what the purge keeps for other
 * sessions, and that a purge interrupted half-way resumes on what is left.
 */
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, inArray } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import {
	apiRequests,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	narratorTurns,
	users,
} from "../../db/schema";
import { NotFoundError } from "../../lib/errors";
import { generateId } from "../../lib/id";
import { setUploadsDirForTests } from "../../lib/uploads";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const dbFixture = getNarratorWorkerTestDb();
const { db, sqlite } = dbFixture;
await dbFixture.ready;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));
const { narratorService } = await import("../narrator-service");
const { drainNarratorPurge } = await import("../narrator-purge");
const { canReadNarrator, isTombstonedNarrator } = await import("../narrator-acl");
const home = mkdtempSync(join(tmpdir(), "nf-purge-"));
setUploadsDirForTests(home);
const now = new Date().toISOString();
const owner = "purge-owner";

beforeEach(() => {
	cleanDb(sqlite);
	db.insert(users).values({ id: owner, username: owner, passwordHash: "x", createdAt: now }).run();
});
afterAll(async () => {
	setUploadsDirForTests(null);
	mock.module("../../db", () => realDbModule);
	mock.restore();
	cleanDb(sqlite);
	rmSync(home, { recursive: true, force: true });
	await dbFixture.close();
});

function addNarrator(values: Partial<typeof narrators.$inferInsert> = {}) {
	const id = generateId();
	db.insert(narrators)
		.values({ id, ownerUserId: owner, cwd: home, createdAt: now, updatedAt: now, ...values })
		.run();
	return id;
}

/** `count` messages owned and referenced by `narratorId`, each with a tool call and a request. */
function addHistory(narratorId: string, count: number): string[] {
	const ids: string[] = [];
	sqlite.transaction(() => {
		for (let seq = 0; seq < count; seq++) {
			const id = generateId();
			ids.push(id);
			db.insert(narratorMessages)
				.values({
					id,
					narratorId,
					role: "user",
					contentJson: [{ type: "text", text: `m${seq}` }],
					contentText: `m${seq}`,
					createdAt: now,
				})
				.run();
			db.insert(narratorMessageRefs)
				.values({ id: generateId(), narratorId, messageId: id, seq })
				.run();
			db.insert(narratorToolCalls)
				.values({
					id: generateId(),
					narratorId,
					messageId: id,
					toolName: "Read",
					toolUseId: generateId(),
					status: "success",
					createdAt: now,
				})
				.run();
			db.insert(apiRequests)
				.values({ id: generateId(), narratorId, messageId: id, createdAt: now })
				.run();
		}
	})();
	return ids;
}

function rowCount(table: string, column: string, id: string): number {
	return (
		sqlite.query(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ?`).get(id) as {
			n: number;
		}
	).n;
}

test("a delete hides the session at once and leaves its rows to the purge", async () => {
	const id = addNarrator({ handle: "Purged", handleFold: "purged", traits: ["named"] });
	addHistory(id, 3);
	db.insert(narratorTurns)
		.values({ id: generateId(), narratorId: id, status: "completed", startedAt: now })
		.run();

	await narratorService.remove(id);

	const row = db.select().from(narrators).where(eq(narrators.id, id)).get();
	expect(row?.deletedAt).toBeString();
	expect(row?.handleFold).toBeNull();
	expect(isTombstonedNarrator(row ?? {})).toBe(true);
	// Missing to every reader, an admin included; its history is still there.
	// Settle the worker read before matching: `expect(pending).rejects` on a still-pending
	// worker read did not settle within the test timeout here.
	const missing = await narratorService.getById(id).then(
		() => null,
		(error: unknown) => error,
	);
	expect(missing).toBeInstanceOf(NotFoundError);
	expect(await canReadNarrator(row as never, { userId: owner, isAdmin: true })).toBe(false);
	expect(await narratorService.getByHandle("purged")).toBeNull();
	expect(rowCount("narrator_messages", "narrator_id", id)).toBe(3);
	// A second delete of the same session is a no-op.
	await narratorService.remove(id);

	expect(await drainNarratorPurge()).toEqual([id]);
	expect(db.select().from(narrators).where(eq(narrators.id, id)).get()).toBeUndefined();
	for (const [table, column] of [
		["narrator_messages", "narrator_id"],
		["narrator_message_refs", "narrator_id"],
		["narrator_tool_calls", "narrator_id"],
		["api_requests", "narrator_id"],
		["narrator_turns", "narrator_id"],
	] as const)
		expect(rowCount(table, column, id)).toBe(0);
});

test("the purge removes a history larger than a shard and keeps what another session reads", async () => {
	const source = addNarrator();
	const reader = addNarrator();
	const messages = addHistory(source, 700);
	// The reader shares the first ten messages (a fork's refs).
	for (const [seq, messageId] of messages.slice(0, 10).entries())
		db.insert(narratorMessageRefs)
			.values({ id: generateId(), narratorId: reader, messageId, seq })
			.run();

	await narratorService.remove(source);
	expect(await drainNarratorPurge()).toEqual([source]);

	const kept = db
		.select({ id: narratorMessages.id, owner: narratorMessages.narratorId })
		.from(narratorMessages)
		.where(inArray(narratorMessages.id, messages))
		.all();
	expect(kept).toHaveLength(10);
	expect(new Set(kept.map((row) => row.owner))).toEqual(new Set([reader]));
	// Their tool rows moved with them, without execution authority.
	const tools = db
		.select({
			owner: narratorToolCalls.narratorId,
			origin: narratorToolCalls.executionOriginToolCallId,
		})
		.from(narratorToolCalls)
		.where(inArray(narratorToolCalls.messageId, messages.slice(0, 10)))
		.all();
	expect(tools).toHaveLength(10);
	for (const tool of tools) {
		expect(tool.owner).toBe(reader);
		expect(tool.origin).not.toBeNull();
	}
	expect(rowCount("narrator_message_refs", "narrator_id", reader)).toBe(10);
	expect(rowCount("api_requests", "narrator_id", source)).toBe(0);
});

test("subagents are deleted with their parent and purged before it; a fork survives", async () => {
	const parent = addNarrator();
	const sub = addNarrator({
		type: "subagent",
		parentNarratorId: parent,
		aclRootNarratorId: parent,
	});
	const fork = addNarrator({ parentNarratorId: parent });
	addHistory(sub, 2);

	await narratorService.remove(parent);
	const rows = db
		.select({
			id: narrators.id,
			deletedAt: narrators.deletedAt,
			parent: narrators.parentNarratorId,
		})
		.from(narrators)
		.all();
	expect(rows.find((row) => row.id === sub)?.deletedAt).toBeString();
	expect(rows.find((row) => row.id === fork)).toMatchObject({ deletedAt: null, parent: null });

	expect(await drainNarratorPurge()).toEqual([sub, parent]);
	expect(db.select({ id: narrators.id }).from(narrators).all()).toEqual([{ id: fork }]);
});

test("purge detaches deliveries in resumable shards with their last root owner", async () => {
	const next = "purge-new-owner";
	db.insert(users).values({ id: next, username: next, passwordHash: "x", createdAt: now }).run();
	const root = addNarrator();
	const child = addNarrator({ type: "subagent", parentNarratorId: root, aclRootNarratorId: root });
	sqlite.run(
		`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i < 501)
		INSERT INTO artifacts (id, resource_key, narrator_id, root_id, owner_user_id, creator_id,
			title, description, usage, format, revision, created_at, updated_at)
		SELECT 'purge-'||i, 'key-'||i, ?, ?, ?, ?, 'Report', '', 'long_term', 'document', 'live', 'now', 'now' FROM ids`,
		[child, root, owner, owner],
	);
	const { transferNarratorOwner } = await import("../narrator-sharing");
	await transferNarratorOwner(root, next, { userId: owner, isAdmin: false });
	await narratorService.remove(root);
	// Fail in the second transaction. A single unbounded FK cascade would roll back all 501.
	sqlite.run(`CREATE TEMP TRIGGER interrupt_detach BEFORE UPDATE OF root_id ON artifacts
		WHEN OLD.root_id IS NOT NULL AND (SELECT count(*) FROM artifacts WHERE root_id IS NULL) = 250
		BEGIN SELECT RAISE(ABORT, 'pause purge'); END`);
	try {
		await expect(drainNarratorPurge()).rejects.toThrow("pause purge");
		expect(rowCount("artifacts", "owner_user_id", next)).toBe(250);
		expect(rowCount("artifacts", "root_id", root)).toBe(251);
		expect(rowCount("artifacts", "narrator_id", child)).toBe(0);
	} finally {
		sqlite.run("DROP TRIGGER interrupt_detach");
	}
	expect(await drainNarratorPurge()).toEqual([root]);
	expect(rowCount("artifacts", "owner_user_id", next)).toBe(501);
	expect(rowCount("artifacts", "creator_id", owner)).toBe(501);
});

test("an ownerless root cannot restore its former owner's artifacts on purge", async () => {
	const root = addNarrator({ ownerUserId: null });
	sqlite.run(
		`INSERT INTO artifacts (id, resource_key, narrator_id, root_id, owner_user_id, creator_id,
		title, description, usage, format, revision, created_at, updated_at)
		VALUES ('unowned', 'key', ?, ?, ?, ?, 'Report', '', 'long_term', 'document', 'live', 'now', 'now')`,
		[root, root, owner, owner],
	);
	await narratorService.remove(root);
	expect(await drainNarratorPurge()).toEqual([root]);
	expect(
		sqlite
			.query("SELECT owner_user_id, root_id, narrator_id FROM artifacts WHERE id='unowned'")
			.get(),
	).toEqual({ owner_user_id: null, root_id: null, narrator_id: null });
});

test("a purge cut off half-way resumes on what is left", async () => {
	const id = addNarrator();
	addHistory(id, 300);
	await narratorService.remove(id);
	// As if a previous process had removed part of the history and stopped.
	sqlite.run(
		`DELETE FROM narrator_message_refs WHERE rowid IN (
			SELECT rowid FROM narrator_message_refs WHERE narrator_id = '${id}' LIMIT 120)`,
	);
	expect(await drainNarratorPurge()).toEqual([id]);
	expect(rowCount("narrator_messages", "narrator_id", id)).toBe(0);
	expect(db.select().from(narrators).where(eq(narrators.id, id)).get()).toBeUndefined();
});

test("a deleted lazy fork is purged before the deleted source a live fork still inherits through it", async () => {
	// A ← B ← C: B and C lazily inherit A's first five messages. A and B are deleted, C is kept.
	const a = addNarrator();
	const messages = addHistory(a, 5);
	const b = addNarrator({ refsInheritedFrom: a, refsBackfillCursor: 5 });
	const c = addNarrator({ refsInheritedFrom: b, refsBackfillCursor: 5 });

	await narratorService.remove(a);
	await narratorService.remove(b);
	expect(await drainNarratorPurge()).toEqual([b, a]);

	expect(
		db
			.select({ id: narrators.id })
			.from(narrators)
			.all()
			.map((row) => row.id),
	).toEqual([c]);
	const refs = db
		.select({ messageId: narratorMessageRefs.messageId, seq: narratorMessageRefs.seq })
		.from(narratorMessageRefs)
		.where(eq(narratorMessageRefs.narratorId, c))
		.orderBy(narratorMessageRefs.seq)
		.all();
	expect(refs.map((ref) => ref.messageId)).toEqual(messages);
	expect(
		db
			.select({ id: narratorMessages.id })
			.from(narratorMessages)
			.where(inArray(narratorMessages.id, messages))
			.all(),
	).toHaveLength(5);
});

test("a session with more children than one read deletes: forks detach and subagents go with it", async () => {
	const parent = addNarrator();
	const subagents = [
		addNarrator({
			type: "subagent",
			variant: "subagent:general",
			parentNarratorId: parent,
			aclRootNarratorId: parent,
			policySourceNarratorId: parent,
		}),
		addNarrator({
			type: "subagent",
			variant: "subagent:explore",
			parentNarratorId: parent,
			aclRootNarratorId: parent,
			policySourceNarratorId: parent,
		}),
	];
	const forkIds = Array.from({ length: 1001 }, () => generateId());
	const insertFork = sqlite.query(
		"INSERT INTO narrators (id, owner_user_id, cwd, parent_narrator_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
	);
	sqlite.transaction(() => {
		for (const id of forkIds) insertFork.run(id, owner, home, parent, now, now);
	})();

	// The old single read rejected more than 1000 children outright.
	await narratorService.remove(parent);

	const rows = db
		.select({
			id: narrators.id,
			deletedAt: narrators.deletedAt,
			parent: narrators.parentNarratorId,
		})
		.from(narrators)
		.all();
	expect(rows.find((row) => row.id === parent)?.deletedAt).toBeString();
	for (const sub of subagents) expect(rows.find((row) => row.id === sub)?.deletedAt).toBeString();
	const forkIdSet = new Set(forkIds);
	const forks = rows.filter((row) => forkIdSet.has(row.id));
	expect(forks).toHaveLength(1001);
	for (const fork of forks) expect(fork).toMatchObject({ deletedAt: null, parent: null });

	const purged = await drainNarratorPurge();
	expect(new Set(purged.slice(0, -1))).toEqual(new Set(subagents));
	expect(purged.at(-1)).toBe(parent);
	expect(db.select({ id: narrators.id }).from(narrators).all()).toHaveLength(1001);
});

test("deleting a policy source skips tombstoned dependents and pages live ones", async () => {
	const source = addNarrator();
	const tombstonedIds = Array.from({ length: 1001 }, () => generateId());
	const liveIds = Array.from({ length: 250 }, () => generateId());
	const insertDependent = sqlite.query(
		"INSERT INTO narrators (id, owner_user_id, cwd, policy_source_narrator_id, deleted_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
	);
	sqlite.transaction(() => {
		for (const id of tombstonedIds) insertDependent.run(id, owner, home, source, now, now, now);
		for (const id of liveIds) insertDependent.run(id, owner, home, source, null, now, now);
	})();

	await narratorService.remove(source);

	const rows = db
		.select({
			id: narrators.id,
			deletedAt: narrators.deletedAt,
			policySource: narrators.policySourceNarratorId,
		})
		.from(narrators)
		.all();
	for (const id of liveIds) {
		expect(rows.find((row) => row.id === id)).toMatchObject({
			deletedAt: null,
			policySource: null,
		});
	}
	// Tombstoned dependents keep their link until the source's row is purged (FK SET NULL).
	for (const id of tombstonedIds) {
		expect(rows.find((row) => row.id === id)?.policySource).toBe(source);
	}
});

test("a source with more than 1000 lazy forks pages inherited readers and purges", async () => {
	const source = addNarrator();
	const [messageId] = addHistory(source, 1);
	const childIds = Array.from({ length: 1001 }, () => generateId());
	const insertChild = sqlite.query(
		"INSERT INTO narrators (id, owner_user_id, cwd, parent_narrator_id, refs_inherited_from, refs_backfill_cursor, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
	);
	sqlite.transaction(() => {
		for (const id of childIds) insertChild.run(id, owner, home, source, source, 1, now, now);
	})();

	await narratorService.remove(source);
	expect(await drainNarratorPurge()).toEqual([source]);
	expect(db.select().from(narrators).where(eq(narrators.id, source)).get()).toBeUndefined();
	expect(rowCount("narrator_message_refs", "message_id", messageId)).toBe(1001);
	expect(
		db
			.select({ id: narratorMessages.id })
			.from(narratorMessages)
			.where(eq(narratorMessages.id, messageId))
			.get(),
	).toBeDefined();
	expect(
		db
			.select({ id: narrators.id })
			.from(narrators)
			.where(eq(narrators.refsInheritedFrom, source))
			.all(),
	).toHaveLength(0);
}, 60_000);
