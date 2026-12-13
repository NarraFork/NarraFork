import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { aclGrants, narrators, users } from "../../../db/schema";
import { RECALL_LIMITS } from "../../../lib/recall-contract";
import { getNarratorWorkerTestDb } from "../../__tests__/narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
mock.module("../../../db", () => ({
	db,
	sqlite,
	activeDatabaseBackend: "sqlite",
	postgresRuntime: null,
}));
const { listRecallConversations } = await import("../recall-conversations");
afterAll(() => fixture.close());

const OLD = "2026-10-01T11:59:59.999Z";
const TIED = "2026-10-01T12:00:00.000Z";
const NEW = "2026-10-01T12:00:00.001Z";
const reader = { userId: "alice", isAdmin: false };
const admin = { userId: "admin", isAdmin: true };

beforeEach(() => {
	db.delete(aclGrants).run();
	db.delete(narrators).run();
	db.delete(users).run();
	db.insert(users)
		.values(
			["alice", "bob"].map((id) => ({ id, username: id, passwordHash: "x", createdAt: TIED })),
		)
		.run();
});

function add(
	id: string,
	createdAt: string,
	options: Partial<Omit<typeof narrators.$inferInsert, "id" | "createdAt" | "updatedAt">> = {},
) {
	db.insert(narrators)
		.values({ id, createdAt, updatedAt: TIED, visibility: "public", ...options })
		.run();
}

const list = (input: Parameters<typeof listRecallConversations>[0], principal = reader) =>
	listRecallConversations(input, principal, new AbortController().signal);

function cursorAt(rows: Awaited<ReturnType<typeof list>>, index: number) {
	const row = rows[index];
	if (!row) throw new Error(`Missing cursor at index ${index}`);
	return { createdAt: row.createdAt, narratorId: row.narratorId };
}

test("orders creation times and ties descending, including both bounds with a strict cursor", async () => {
	add("r-a", TIED, { status: "archived", title: "归档" });
	add("r-B", TIED);
	add("new", NEW);
	add("old", OLD);
	add("r-z", TIED);
	const first = await list({ limit: 2, from: TIED, to: NEW });
	expect(first).toEqual([
		{ narratorId: "new", title: null, createdAt: NEW },
		{ narratorId: "r-z", title: null, createdAt: TIED },
		{ narratorId: "r-a", title: "归档", createdAt: TIED },
	]);
	const second = await list({ limit: 2, from: TIED, to: NEW, cursor: cursorAt(first, 1) });
	expect(second.map((row) => row.narratorId)).toEqual(["r-a", "r-B"]);
	expect(await list({ limit: 2, from: TIED, to: NEW, cursor: cursorAt(second, 1) })).toEqual([]);
	expect((await list({ limit: 4, from: TIED, to: TIED })).map((row) => row.narratorId)).toEqual([
		"r-z",
		"r-a",
		"r-B",
	]);
});

test("filters invisible rows before the page limit and reevaluates a revoked grant", async () => {
	add("private", NEW, { visibility: "private", ownerUserId: "bob" });
	add("hidden", NEW, { hiddenFromLists: true });
	add("trace", NEW, { traits: ["modeltrace"] });
	add("subagent", NEW, { type: "subagent", variant: "subagent:general" });
	add("owned", TIED, { visibility: "private", ownerUserId: "alice" });
	add("granted", TIED, { visibility: "private", ownerUserId: "bob" });
	add("later-page", OLD, { status: "archived" });
	db.insert(aclGrants)
		.values({
			id: "grant",
			scopeType: "narrator",
			scopeId: "granted",
			principalType: "user",
			principalId: "alice",
			capability: "read",
			createdAt: TIED,
		})
		.run();
	const first = await list({ limit: 1 });
	expect(first.map((row) => row.narratorId)).toEqual(["owned", "granted"]);
	db.delete(aclGrants).where(eq(aclGrants.id, "grant")).run();
	expect(
		(await list({ limit: 1, cursor: cursorAt(first, 0) })).map((row) => row.narratorId),
	).toEqual(["later-page"]);
	expect((await list({ limit: 10 }, admin)).map((row) => row.narratorId)).toEqual([
		"private",
		"owned",
		"granted",
		"later-page",
	]);
});

test("matches title substrings literally, folding only ASCII letters", async () => {
	add("literal", TIED, { title: "归档：迁移aBc%_!\\计划" });
	add("wildcard-shaped", NEW, { title: "归档：迁移ABCxy!\\计划" });
	add("slash-only", NEW, { title: "另一个\\计划" });
	add("accented", TIED, { title: "Été" });
	add("null-title", TIED);
	for (const [title, expected] of [
		["迁移ABC%_", ["literal"]],
		["%", ["literal"]],
		["_", ["literal"]],
		["!\\", ["wildcard-shaped", "literal"]],
	] as const) {
		expect((await list({ limit: 5, title })).map((row) => row.narratorId)).toEqual([...expected]);
	}
	expect((await list({ limit: 5, title: "ÉT" })).map((row) => row.narratorId)).toEqual([
		"accented",
	]);
	expect(await list({ limit: 5, title: "ét" })).toEqual([]);
});

test("matches a long stored title before capping the returned display title", async () => {
	const displayTitle = "界".repeat(512);
	add("long", TIED, { title: `${displayTitle}needle` });
	expect(await list({ limit: 1, title: "needle" })).toEqual([
		{ narratorId: "long", title: displayTitle, createdAt: TIED },
	]);
	await expect(list({ limit: RECALL_LIMITS.maxResults + 1 })).rejects.toThrow(RangeError);
});

test("does not read a page for an already canceled request", async () => {
	const reason = new Error("canceled");
	await expect(
		listRecallConversations({ limit: 1 }, reader, AbortSignal.abort(reason)),
	).rejects.toBe(reason);
});
