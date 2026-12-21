/**
 * Lazy fork refs: a fork materializes only the refs the model still needs (those
 * after the parent's last history compact) and pulls older ones in on demand.
 *
 * These tests pin the properties that make that safe:
 *   - the model's view of history is byte-identical before and after the change
 *   - everything older is still *reachable*, just not copied up front
 *   - the client is told more history exists, so its upward scroll continues
 *   - the chain works across several generations of forks
 */
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { narratorMessageRefs, narratorMessages, narrators } from "../../db/schema";
import { messageVersionOf } from "../narrator-runtime-counters";
import {
	captureWorkerRejection,
	captureWorkerRejectionThrower,
	getNarratorWorkerTestDb,
} from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ db, sqlite }));

const { narratorService } = await import("../narrator-service");
const { drainNarratorPurge } = await import("../narrator-purge");
const { narratorMessageQueries } = await import("../narrator-messages");
const {
	ensureAllRefsMaterialized,
	ensureRefsCoverSeq,
	ensureRefsCoverMessage,
	hasUnmaterializedRefsBelow,
	prepareLazyChildrenForHistoryRewrite,
	prepareRevertRefs,
	assertNoLazyChildrenForHistoryRewriteTx,
	requireSqliteLazyRefsBackfill,
	resolveLazyLineage,
} = await import("../narrator-refs-backfill");

const now = "2026-07-30T10:00:00.000Z";

function seedNarrator(id: string) {
	sqlite
		.prepare(
			`INSERT INTO narrators (id, traits, created_at, updated_at) VALUES (?, '["standalone"]', ?, ?)`,
		)
		.run(id, now, now);
}

async function seedMessage(params: {
	id: string;
	narratorId: string;
	seq: number;
	role?: "user" | "assistant" | "system";
	contentText?: string;
	contentJson?: unknown;
	isCompact?: boolean;
}) {
	await db.insert(narratorMessages).values({
		id: params.id,
		narratorId: params.narratorId,
		role: params.role ?? "assistant",
		contentJson: params.contentJson ?? [{ type: "text", text: params.contentText ?? params.id }],
		contentText: params.contentText ?? params.id,
		createdAt: now,
	});
	await db.insert(narratorMessageRefs).values({
		id: `ref-${params.narratorId}-${params.id}`,
		narratorId: params.narratorId,
		messageId: params.id,
		seq: params.seq,
		isCompact: params.isCompact ? 1 : 0,
	});
}

/** A compact marker that is finished, so a fork may legitimately share it. */
const STABLE_COMPACT = [{ type: "compact", status: "compacted", summary: "summary" }];

/**
 * Seed a parent with history spanning a compact boundary:
 *   seq 0..3  pre-compact turns
 *   seq 4     the compact marker
 *   seq 5..8  post-compact turns
 */
async function seedParentWithCompact(parentId = "parent") {
	seedNarrator(parentId);
	for (let seq = 0; seq <= 3; seq++) {
		await seedMessage({ id: `${parentId}-old-${seq}`, narratorId: parentId, seq });
	}
	await seedMessage({
		id: `${parentId}-compact`,
		narratorId: parentId,
		seq: 4,
		role: "system",
		contentText: "[Compact] summary",
		contentJson: STABLE_COMPACT,
		isCompact: true,
	});
	for (let seq = 5; seq <= 8; seq++) {
		await seedMessage({ id: `${parentId}-new-${seq}`, narratorId: parentId, seq });
	}
	return { tailMessageId: `${parentId}-new-8` };
}

async function refsOf(narratorId: string) {
	return db
		.select({ messageId: narratorMessageRefs.messageId, seq: narratorMessageRefs.seq })
		.from(narratorMessageRefs)
		.where(eq(narratorMessageRefs.narratorId, narratorId))
		.orderBy(narratorMessageRefs.seq);
}

async function lazyStateOf(narratorId: string) {
	return db.query.narrators.findFirst({
		where: eq(narrators.id, narratorId),
		columns: { refsInheritedFrom: true, refsBackfillCursor: true },
	});
}

beforeEach(() => cleanDb(sqlite));

afterAll(async () => {
	mock.module("../../db", () => realDbModule);
	mock.restore();
	cleanDb(sqlite);
	await fixture.close();
});

describe("fork materializes only post-compact refs", () => {
	test("full fork inherits cached characters while fresh fork stays zero without backfilling legacy messages", async () => {
		const { tailMessageId } = await seedParentWithCompact();
		await db
			.update(narrators)
			.set({
				legacyContextSummary: "legacy summary",
				contextSummaryChars: 4,
				contextSystemChars: 20,
				contextToolsChars: 30,
			})
			.where(eq(narrators.id, "parent"));
		const chars = { segments: [{ category: "assistant" as const, chars: 12 }] };
		await db
			.update(narratorMessages)
			.set({ contextCharsJson: chars })
			.where(eq(narratorMessages.id, tailMessageId));
		const full = await narratorService.forkNarrator("parent", null, {
			inheritMode: "full",
		});
		expect(full.contextSummaryChars).toBe(4);
		expect(full.contextSystemChars).toBe(20);
		expect(full.contextToolsChars).toBe(30);
		const sharedMessage = await db.query.narratorMessages.findFirst({
			where: eq(narratorMessages.id, tailMessageId),
		});
		expect(sharedMessage?.contextCharsJson).toEqual(chars);
		const legacyMessage = await db.query.narratorMessages.findFirst({
			where: eq(narratorMessages.id, "parent-new-5"),
		});
		expect(legacyMessage?.contextCharsJson).toBeNull();
		const fresh = await narratorService.forkNarrator("parent", null, {
			inheritMode: "fresh",
		});
		expect(fresh.contextSummaryChars).toBe(0);
		expect(fresh.contextSystemChars).toBe(0);
		expect(fresh.contextToolsChars).toBe(0);
	});

	test("copies the post-compact tail and records the backfill boundary", async () => {
		const { tailMessageId } = await seedParentWithCompact();

		const child = await narratorService.forkNarrator("parent", null, {
			inheritMode: "full",
			forkMessageId: tailMessageId,
		});

		const childRefs = await refsOf(child.id);
		// Only seq 5..8 — the compact marker at 4 and everything before it stays put.
		expect(childRefs.map((r) => r.messageId)).toEqual([
			"parent-new-5",
			"parent-new-6",
			"parent-new-7",
			"parent-new-8",
		]);
		// seq is inherited verbatim, not renumbered from 0: this is what lets a later
		// backfill splice older rows in without shifting anything.
		expect(childRefs.map((r) => r.seq)).toEqual([5, 6, 7, 8]);

		const state = await lazyStateOf(child.id);
		expect(state?.refsInheritedFrom).toBe("parent");
		expect(state?.refsBackfillCursor).toBe(5);
	});

	test("the model's history is identical before and after the fork", async () => {
		const { tailMessageId } = await seedParentWithCompact();
		const parentHistory = await narratorMessageQueries.getModelHistorySinceLastCompact("parent");

		const child = await narratorService.forkNarrator("parent", null, {
			inheritMode: "full",
			forkMessageId: tailMessageId,
		});
		const childHistory = await narratorMessageQueries.getModelHistorySinceLastCompact(child.id);

		// The whole premise of the optimization: refs left behind are display-only, so
		// the context the model receives must be unchanged.
		expect(childHistory.map((m) => m.id)).toEqual(parentHistory.map((m) => m.id));
	});

	test("a parent with no compact is copied whole and is not lazy", async () => {
		seedNarrator("plain");
		for (let seq = 0; seq <= 3; seq++) {
			await seedMessage({ id: `plain-${seq}`, narratorId: "plain", seq });
		}

		const child = await narratorService.forkNarrator("plain", null, {
			inheritMode: "full",
			forkMessageId: "plain-3",
		});

		const childRefs = await refsOf(child.id);
		expect(childRefs.map((r) => r.messageId)).toEqual(["plain-0", "plain-1", "plain-2", "plain-3"]);
		const state = await lazyStateOf(child.id);
		expect(state?.refsInheritedFrom).toBeNull();
		expect(state?.refsBackfillCursor).toBeNull();
	});
});

describe("older history stays reachable", () => {
	test("hasUnmaterializedRefsBelow reports the hidden history", async () => {
		const { tailMessageId } = await seedParentWithCompact();
		const child = await narratorService.forkNarrator("parent", null, {
			inheritMode: "full",
			forkMessageId: tailMessageId,
		});

		expect(await hasUnmaterializedRefsBelow(child.id, 5)).toBeTrue();
		// Nothing hidden below the very start of history.
		expect(await hasUnmaterializedRefsBelow(child.id, 0)).toBeFalse();
		// A narrator that owns all its refs never reports hidden history.
		expect(await hasUnmaterializedRefsBelow("parent", 5)).toBeFalse();
	});

	test("the exact-layout tail page keeps hasPrev true while history is un-materialized", async () => {
		const { tailMessageId } = await seedParentWithCompact();
		const child = await narratorService.forkNarrator("parent", null, {
			inheritMode: "full",
			forkMessageId: tailMessageId,
		});

		const tail = await narratorMessageQueries.getPretextDocumentPage(child.id);
		// Without the lazy-aware probe this would be false (only 4 local rows, well
		// under the limit) and the client would stop scrolling at the fork boundary.
		expect(tail.hasPrev).toBeTrue();

		// Walking older pulls the hidden refs in and yields the parent's history.
		const older = await narratorMessageQueries.getPretextDocumentPage(child.id, {
			beforeSeq: tail.minSeq ?? undefined,
			limit: 50,
		});
		expect(older.messages.map((m) => m.id)).toContain("parent-old-0");
		// Fully materialized now: the walk has reached actual start of history.
		expect(older.hasPrev).toBeFalse();
	});

	test("backfilling yields exactly the parent's visible history", async () => {
		const { tailMessageId } = await seedParentWithCompact();
		const child = await narratorService.forkNarrator("parent", null, {
			inheritMode: "full",
			forkMessageId: tailMessageId,
		});

		await ensureAllRefsMaterialized(child.id);

		const childRefs = await refsOf(child.id);
		const parentRefs = await refsOf("parent");
		expect(childRefs).toEqual(parentRefs);

		// Fully caught up: the link is dropped so later reads skip the lineage walk.
		const state = await lazyStateOf(child.id);
		expect(state?.refsInheritedFrom).toBeNull();
		expect(state?.refsBackfillCursor).toBeNull();
		expect(await hasUnmaterializedRefsBelow(child.id, 9)).toBeFalse();
	});

	test("a partial backfill advances the cursor without over-copying", async () => {
		const { tailMessageId } = await seedParentWithCompact();
		const child = await narratorService.forkNarrator("parent", null, {
			inheritMode: "full",
			forkMessageId: tailMessageId,
		});

		// Ask only for seq >= 3: seq 0..2 must remain in the parent.
		await ensureRefsCoverSeq(child.id, 3);

		const childRefs = await refsOf(child.id);
		expect(childRefs.map((r) => r.seq)).toEqual([3, 4, 5, 6, 7, 8]);
		const state = await lazyStateOf(child.id);
		expect(state?.refsInheritedFrom).toBe("parent");
		expect(state?.refsBackfillCursor).toBe(3);
		expect(await hasUnmaterializedRefsBelow(child.id, 3)).toBeTrue();
	});

	test("backfill is idempotent under concurrent callers", async () => {
		const { tailMessageId } = await seedParentWithCompact();
		const child = await narratorService.forkNarrator("parent", null, {
			inheritMode: "full",
			forkMessageId: tailMessageId,
		});

		await Promise.all([
			ensureRefsCoverSeq(child.id, 0),
			ensureRefsCoverSeq(child.id, 0),
			ensureRefsCoverSeq(child.id, 2),
		]);

		const childRefs = await refsOf(child.id);
		// No duplicate rows despite three overlapping backfills.
		expect(childRefs.map((r) => r.messageId)).toEqual(
			(await refsOf("parent")).map((r) => r.messageId),
		);
		expect(new Set(childRefs.map((r) => r.messageId)).size).toBe(childRefs.length);
	});
});

describe("chained forks", () => {
	/**
	 * parent (0..8, compact at 4)
	 *   └─ child   inherits 5..8, then gets its own turn at 9 and a compact at 10
	 *        └─ grandchild inherits 11..12
	 */
	async function seedChain() {
		const { tailMessageId } = await seedParentWithCompact();
		const child = await narratorService.forkNarrator("parent", null, {
			inheritMode: "full",
			forkMessageId: tailMessageId,
		});
		await seedMessage({ id: "child-own-9", narratorId: child.id, seq: 9 });
		await seedMessage({
			id: "child-compact-10",
			narratorId: child.id,
			seq: 10,
			role: "system",
			contentText: "[Compact] child",
			contentJson: STABLE_COMPACT,
			isCompact: true,
		});
		await seedMessage({ id: "child-own-11", narratorId: child.id, seq: 11 });
		await seedMessage({ id: "child-own-12", narratorId: child.id, seq: 12 });

		const grandchild = await narratorService.forkNarrator(child.id, null, {
			inheritMode: "full",
			forkMessageId: "child-own-12",
		});
		return { childId: child.id, grandchildId: grandchild.id };
	}

	test("the grandchild only materializes its own post-compact tail", async () => {
		const { grandchildId } = await seedChain();
		const refs = await refsOf(grandchildId);
		expect(refs.map((r) => r.messageId)).toEqual(["child-own-11", "child-own-12"]);
	});

	test("the lineage walk narrows the bound at each generation", async () => {
		const { childId, grandchildId } = await seedChain();
		const lineage = await resolveLazyLineage(grandchildId);

		expect(lineage.map((s) => s.parentNarratorId)).toEqual([childId, "parent"]);
		// The grandchild inherits from seq 11 down; it can never see more of the
		// original parent than its own parent was entitled to.
		expect(lineage[0].upperBoundSeq).toBe(11);
		expect(lineage[1].upperBoundSeq).toBeLessThanOrEqual(11);
	});

	test("backfill walks through two generations to the original history", async () => {
		const { grandchildId } = await seedChain();

		await ensureAllRefsMaterialized(grandchildId);

		const refs = await refsOf(grandchildId);
		// Reaches all the way back to the parent's oldest pre-compact turn.
		expect(refs.map((r) => r.messageId)).toContain("parent-old-0");
		expect(refs.map((r) => r.messageId)).toContain("child-own-9");
		expect(refs.map((r) => r.seq)).toEqual([...refs].map((r) => r.seq).sort((a, b) => a - b));
		expect(await hasUnmaterializedRefsBelow(grandchildId, 13)).toBeFalse();
	});
});

/**
 * The lineage is what widens search across a fork's ancestry — the scopes it
 * produces are consumed by `searchService.searchNarratorMessages`, whose own
 * behaviour is covered in tests/server/services/narrator-message-search.test.ts
 * (that file owns the FTS setup). Here we only pin the scopes themselves.
 */
describe("lineage scopes handed to search", () => {
	test("bounds the ancestor at the seq the child inherited from", async () => {
		const { tailMessageId } = await seedParentWithCompact();
		const child = await narratorService.forkNarrator("parent", null, {
			inheritMode: "full",
			forkMessageId: tailMessageId,
		});

		// The parent keeps working after the fork diverged.
		await seedMessage({ id: "parent-after-fork", narratorId: "parent", seq: 20 });

		const lineage = await resolveLazyLineage(child.id);
		expect(lineage).toEqual([
			{ narratorId: child.id, parentNarratorId: "parent", upperBoundSeq: 5 },
		]);
		// The bound is the child's own floor, so the parent's post-fork seq 20 — and its
		// compact marker at 4 — can never enter the child's search scope.
		expect(lineage[0].upperBoundSeq).toBeLessThan(20);
	});

	test("a non-lazy narrator produces no scopes at all", async () => {
		seedNarrator("solo");
		await seedMessage({ id: "solo-1", narratorId: "solo", seq: 0 });
		expect(await resolveLazyLineage("solo")).toEqual([]);
	});
});

describe("bounded inherited range preparation", () => {
	async function lazyFork() {
		await seedParentWithCompact();
		return narratorService.forkNarrator("parent", null, { inheritMode: "full" });
	}
	test("recent range does not load unrelated older history; an old point loads its continuous suffix", async () => {
		const child = await lazyFork();
		const before = await refsOf(child.id);
		await prepareRevertRefs(child.id, { kind: "from_seq", minSeq: 6 });
		expect(await refsOf(child.id)).toEqual(before);
		const version = db
			.select({ version: messageVersionOf(narrators) })
			.from(narrators)
			.where(eq(narrators.id, child.id))
			.get()?.version;
		await ensureRefsCoverMessage(child.id, "parent-old-2");
		expect((await refsOf(child.id)).map((ref) => ref.seq)).toEqual([2, 3, 4, 5, 6, 7, 8]);
		expect((await lazyStateOf(child.id))?.refsBackfillCursor).toBe(2);
		expect(
			db
				.select({ version: messageVersionOf(narrators) })
				.from(narrators)
				.where(eq(narrators.id, child.id))
				.get()?.version,
		).toBe(version);
	});

	test("same-seq ties are copied as a whole, or rejected before any part of that group", async () => {
		const child = await lazyFork();
		db.transaction(() => {
			for (let index = 0; index < 450; index++) {
				const id = `tie-${index}`;
				db.insert(narratorMessages)
					.values({
						id,
						narratorId: "parent",
						role: "assistant",
						contentJson: [{ type: "text", text: id }],
						createdAt: now,
					})
					.run();
				db.insert(narratorMessageRefs)
					.values({ id: `ref-${id}`, narratorId: "parent", messageId: id, seq: 4 })
					.run();
			}
		});
		await expect(
			await captureWorkerRejection(ensureRefsCoverSeq(child.id, 4, { maxRows: 450 })),
		).toMatchObject({
			code: "HISTORY_REFS_BUDGET_EXCEEDED",
		});
		expect(await refsOf(child.id)).toHaveLength(4);
		expect((await lazyStateOf(child.id))?.refsBackfillCursor).toBe(5);
		await ensureRefsCoverSeq(child.id, 4, { maxRows: 451 });
		expect((await refsOf(child.id)).filter((ref) => ref.seq === 4)).toHaveLength(451);
		expect((await lazyStateOf(child.id))?.refsBackfillCursor).toBe(4);
	});

	test("an older history page crosses a hidden segment instead of returning a stuck cursor", async () => {
		const child = await lazyFork();
		for (const seq of [2, 3]) {
			db.update(narratorMessageRefs)
				.set({ segmentCompactId: "parent-compact" })
				.where(eq(narratorMessageRefs.id, `ref-parent-parent-old-${seq}`))
				.run();
		}
		const older = await narratorMessageQueries.getPretextDocumentPage(child.id, {
			beforeSeq: 4,
			limit: 1,
		});
		expect(older).toMatchObject({ minSeq: 1, maxSeq: 1, hasPrev: true, hasNext: true });
		expect(older.messages.map((row) => row.id)).toEqual(["parent-old-1"]);
		const first = await narratorMessageQueries.getPretextDocumentPage(child.id, {
			beforeSeq: 1,
			limit: 1,
		});
		expect(first).toMatchObject({ minSeq: 0, maxSeq: 0, hasPrev: false });
	});

	test("hidden compacted refs consume bounded scan rows but are never copied into the child", async () => {
		const child = await lazyFork();
		db.update(narratorMessageRefs)
			.set({ segmentCompactId: "parent-compact" })
			.where(eq(narratorMessageRefs.id, "ref-parent-parent-old-3"))
			.run();
		await expect(
			await captureWorkerRejection(ensureRefsCoverSeq(child.id, 3, { maxRows: 1 })),
		).toMatchObject({
			code: "HISTORY_REFS_BUDGET_EXCEEDED",
		});
		expect(await refsOf(child.id)).toHaveLength(4);
		await ensureRefsCoverSeq(child.id, 3, { maxRows: 2 });
		expect((await lazyStateOf(child.id))?.refsBackfillCursor).toBe(3);
		expect((await refsOf(child.id)).map((ref) => ref.seq)).toEqual([4, 5, 6, 7, 8]);
	});

	test("cancellation, deadline, row and page exhaustion explicitly fail", async () => {
		const child = await lazyFork();
		const controller = new AbortController();
		controller.abort(new Error("cancelled before preparation"));
		await expect(
			await captureWorkerRejectionThrower(
				ensureRefsCoverSeq(child.id, 0, { signal: controller.signal }),
			),
		).toThrow("cancelled");
		await expect(
			await captureWorkerRejection(ensureRefsCoverSeq(child.id, 0, { deadlineAt: Date.now() - 1 })),
		).toMatchObject({ code: "HISTORY_REFS_TIMEOUT" });
		await expect(
			await captureWorkerRejection(ensureRefsCoverSeq(child.id, 0, { maxRows: 1 })),
		).toMatchObject({
			code: "HISTORY_REFS_BUDGET_EXCEEDED",
		});
		expect(await refsOf(child.id)).toHaveLength(4);
		let timerRan = false;
		const timer = setTimeout(() => {
			timerRan = true;
		}, 0);
		try {
			await expect(
				await captureWorkerRejection(ensureRefsCoverSeq(child.id, 0, { maxPages: 1, pageSize: 1 })),
			).toMatchObject({ code: "HISTORY_REFS_BUDGET_EXCEEDED" });
			expect(timerRan).toBe(true);
		} finally {
			clearTimeout(timer);
		}
		expect((await lazyStateOf(child.id))?.refsBackfillCursor).toBe(4);
	});

	test("an exhausted zero cursor clears atomically, but a half-null cursor fails explicitly", async () => {
		const child = await lazyFork();
		db.update(narrators).set({ refsBackfillCursor: 0 }).where(eq(narrators.id, child.id)).run();
		await ensureAllRefsMaterialized(child.id);
		expect(await lazyStateOf(child.id)).toEqual({
			refsInheritedFrom: null,
			refsBackfillCursor: null,
		});
		db.update(narrators)
			.set({ refsInheritedFrom: "parent", refsBackfillCursor: null })
			.where(eq(narrators.id, child.id))
			.run();
		await expect(await captureWorkerRejection(ensureAllRefsMaterialized(child.id))).toMatchObject({
			code: "HISTORY_REFS_INCOMPLETE",
		});
		expect((await lazyStateOf(child.id))?.refsInheritedFrom).toBe("parent");
	});

	test("a cyclic lineage fails without deadlock or losing the inheritance link", async () => {
		const child = await lazyFork();
		db.update(narrators)
			.set({ refsInheritedFrom: child.id, refsBackfillCursor: 5 })
			.where(eq(narrators.id, "parent"))
			.run();
		await expect(await captureWorkerRejection(ensureRefsCoverSeq(child.id, 0))).toMatchObject({
			code: "HISTORY_REFS_LINEAGE_CYCLE",
		});
		await expect(await captureWorkerRejection(resolveLazyLineage(child.id))).toMatchObject({
			code: "HISTORY_REFS_LINEAGE_CYCLE",
		});
		expect((await lazyStateOf(child.id))?.refsInheritedFrom).toBe("parent");
		expect(await refsOf(child.id)).toHaveLength(4);
	});

	test("preservation copies only the affected continuous suffix and its guard detects a new dependent", async () => {
		const child = await lazyFork();
		await prepareLazyChildrenForHistoryRewrite("parent", 3);
		expect((await refsOf(child.id)).map((ref) => ref.seq)).toEqual([3, 4, 5, 6, 7, 8]);
		expect((await lazyStateOf(child.id))?.refsBackfillCursor).toBe(3);
		expect(() =>
			db.transaction((tx) => assertNoLazyChildrenForHistoryRewriteTx(tx, "parent", 3)),
		).not.toThrow();
		await narratorService.forkNarrator("parent", null, { inheritMode: "full" });
		expect(() =>
			db.transaction((tx) => assertNoLazyChildrenForHistoryRewriteTx(tx, "parent", 3)),
		).toThrow(/Derived history readers changed/);
	});
});

describe("source history rewrites retain lazy readers", () => {
	test("source deletion retains the old suffix through two fork generations", async () => {
		await seedParentWithCompact();
		const child = await narratorService.forkNarrator("parent", null, { inheritMode: "full" });
		const grandchild = await narratorService.forkNarrator(child.id, null, { inheritMode: "full" });
		await narratorMessageQueries.deleteMessage("parent", "parent-old-2", { skipRevert: true });
		expect((await refsOf("parent")).map((ref) => ref.seq)).toEqual([0, 1]);
		expect((await lazyStateOf(child.id))?.refsBackfillCursor).toBe(2);
		await ensureAllRefsMaterialized(grandchild.id);
		await ensureAllRefsMaterialized(child.id);
		const expected = [0, 1, 2, 3, 4, 5, 6, 7, 8];
		for (const id of [child.id, grandchild.id]) {
			const refs = await refsOf(id);
			expect(refs.map((ref) => ref.seq)).toEqual(expected);
			expect(new Set(refs.map((ref) => ref.messageId)).size).toBe(9);
		}
	});

	test("history-only deletion retries outside its transaction when a lazy child appears during preparation", async () => {
		await seedParentWithCompact();
		await narratorService.forkNarrator("parent", null, { inheritMode: "full" });
		const tail = (await refsOf("parent")).filter((ref) => ref.seq >= 5);
		let created = false;
		const timer = setTimeout(() => {
			db.transaction(() => {
				seedNarrator("late-child");
				db.update(narrators)
					.set({ refsInheritedFrom: "parent", refsBackfillCursor: 5 })
					.where(eq(narrators.id, "late-child"))
					.run();
				for (const ref of tail)
					db.insert(narratorMessageRefs)
						.values({ id: `late-${ref.messageId}`, narratorId: "late-child", ...ref })
						.run();
			});
			created = true;
		}, 0);
		try {
			await narratorMessageQueries.deleteMessage("parent", "parent-old-2", { skipRevert: true });
			expect(created).toBe(true);
			expect((await lazyStateOf("late-child"))?.refsBackfillCursor).toBe(2);
			await ensureAllRefsMaterialized("late-child");
			expect((await refsOf("late-child")).map((ref) => ref.seq)).toEqual([
				0, 1, 2, 3, 4, 5, 6, 7, 8,
			]);
			expect((await refsOf("parent")).map((ref) => ref.seq)).toEqual([0, 1]);
		} finally {
			clearTimeout(timer);
		}
	});

	test("block COW does not create A/B duplicate history when a lazy child later backfills", async () => {
		await seedParentWithCompact();
		await db
			.update(narratorMessages)
			.set({
				contentJson: [
					{ type: "text", text: "original" },
					{ type: "text", text: "keep" },
				],
			})
			.where(eq(narratorMessages.id, "parent-old-2"));
		const child = await narratorService.forkNarrator("parent", null, { inheritMode: "full" });
		await narratorMessageQueries.deleteMessageBlock("parent", "parent-old-2", 0, {
			skipRevert: true,
		});
		const parentRef = (await refsOf("parent")).find((ref) => ref.seq === 2);
		expect(parentRef?.messageId).not.toBe("parent-old-2");
		expect((await refsOf(child.id)).find((ref) => ref.seq === 2)?.messageId).toBe("parent-old-2");
		await ensureAllRefsMaterialized(child.id);
		expect((await refsOf(child.id)).filter((ref) => ref.seq === 2)).toEqual([
			{ messageId: "parent-old-2", seq: 2 },
		]);
		expect(await narratorMessageQueries.getMessages(child.id)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "parent-old-2",
					contentJson: [
						{ type: "text", text: "original" },
						{ type: "text", text: "keep" },
					],
				}),
			]),
		);
	});

	test.each(["update", "delete"])(
		"compact %s retains the lazy child's original marker",
		async (action) => {
			await seedParentWithCompact();
			const child = await narratorService.forkNarrator("parent", null, { inheritMode: "full" });
			if (action === "update")
				await narratorMessageQueries.updateCompactSummary("parent", "parent-compact", "changed");
			else await narratorMessageQueries.deleteCompactMessage("parent", "parent-compact");
			expect((await lazyStateOf(child.id))?.refsBackfillCursor).toBe(4);
			await ensureAllRefsMaterialized(child.id);
			const refs = await refsOf(child.id);
			expect(refs.filter((ref) => ref.seq === 4)).toEqual([
				{ messageId: "parent-compact", seq: 4 },
			]);
			expect(
				await narratorMessageQueries.getCompactSummary(child.id, "parent-compact"),
			).toMatchObject({ summary: "summary" });
		},
	);

	test("a child revert reservation prevents source deletion without changing child refs/cursor", async () => {
		await seedParentWithCompact();
		const child = await narratorService.forkNarrator("parent", null, { inheritMode: "full" });
		const { reserveNarratorRevertAdmission } = await import("../narrator-session-state");
		const admission = reserveNarratorRevertAdmission(child.id);
		const release = await admission.acquire(new AbortController().signal, () => false);
		const before = await refsOf(child.id);
		try {
			await expect(
				await captureWorkerRejection(
					narratorMessageQueries.deleteMessage("parent", "parent-old-2", { skipRevert: true }),
				),
			).toMatchObject({ code: "NARRATOR_REVERT_IN_PROGRESS" });
			expect(await refsOf(child.id)).toEqual(before);
			expect((await lazyStateOf(child.id))?.refsBackfillCursor).toBe(5);
			expect(await refsOf("parent")).toHaveLength(9);
		} finally {
			release();
			admission.release();
		}
	});

	test("a reservation arriving between pages freezes the child's refs and cursor immediately", async () => {
		await seedParentWithCompact();
		const child = await narratorService.forkNarrator("parent", null, { inheritMode: "full" });
		const { reserveNarratorRevertAdmission } = await import("../narrator-session-state");
		let admission: ReturnType<typeof reserveNarratorRevertAdmission> | undefined;
		let atReservation: Awaited<ReturnType<typeof refsOf>> = [];
		let cursor: number | null | undefined;
		const timer = setTimeout(() => {
			admission = reserveNarratorRevertAdmission(child.id);
			atReservation = db
				.select({ messageId: narratorMessageRefs.messageId, seq: narratorMessageRefs.seq })
				.from(narratorMessageRefs)
				.where(eq(narratorMessageRefs.narratorId, child.id))
				.orderBy(narratorMessageRefs.seq)
				.all();
			cursor = db
				.select({ cursor: narrators.refsBackfillCursor })
				.from(narrators)
				.where(eq(narrators.id, child.id))
				.get()?.cursor;
		}, 0);
		try {
			await expect(
				await captureWorkerRejection(ensureRefsCoverSeq(child.id, 0, { pageSize: 1 })),
			).toMatchObject({
				code: "NARRATOR_REVERT_IN_PROGRESS",
			});
			expect(admission).toBeDefined();
			expect(await refsOf(child.id)).toEqual(atReservation);
			expect((await lazyStateOf(child.id))?.refsBackfillCursor).toBe(cursor);
		} finally {
			clearTimeout(timer);
			admission?.release();
		}
	});

	test("an oversized tied preservation window cannot partially commit source history", async () => {
		await seedParentWithCompact();
		const child = await narratorService.forkNarrator("parent", null, { inheritMode: "full" });
		db.transaction(() => {
			for (let index = 0; index < 2001; index++) {
				const id = `oversized-tie-${index}`;
				db.insert(narratorMessages)
					.values({
						id,
						narratorId: "parent",
						role: "assistant",
						contentJson: [{ type: "text", text: id }],
						createdAt: now,
					})
					.run();
				db.insert(narratorMessageRefs)
					.values({ id: `ref-${id}`, narratorId: "parent", messageId: id, seq: 4 })
					.run();
			}
		});
		await expect(
			await captureWorkerRejection(
				narratorMessageQueries.deleteMessage("parent", "parent-old-2", { skipRevert: true }),
			),
		).toMatchObject({ code: "HISTORY_REFS_BUDGET_EXCEEDED" });
		expect(await refsOf("parent")).toHaveLength(2010);
		expect(await refsOf(child.id)).toHaveLength(4);
		expect((await lazyStateOf(child.id))?.refsBackfillCursor).toBe(5);
	}, 15_000);

	test("cancellation during child preparation does not commit source history", async () => {
		await seedParentWithCompact();
		const child = await narratorService.forkNarrator("parent", null, { inheritMode: "full" });
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error("stop preservation")), 0);
		try {
			await expect(
				await captureWorkerRejectionThrower(
					narratorMessageQueries.deleteMessage("parent", "parent-old-2", {
						skipRevert: true,
						signal: controller.signal,
					}),
				),
			).toThrow(/stop preservation|aborted/);
			expect(await refsOf("parent")).toHaveLength(9);
			await ensureAllRefsMaterialized(child.id);
			expect(await refsOf(child.id)).toEqual(await refsOf("parent"));
		} finally {
			clearTimeout(timer);
		}
	});
});

describe("PostgreSQL lazy-ref admission", () => {
	test("refuses before querying or mutating the SQLite-shaped store", () => {
		expect(() => requireSqliteLazyRefsBackfill("Lazy narrator refs fallback", "postgres")).toThrow(
			/503|PostgreSQL backend/,
		);
		expect(() =>
			requireSqliteLazyRefsBackfill("Lazy narrator refs fallback", "sqlite"),
		).not.toThrow();
	});
});

describe("detaching lazy forks before their ancestor disappears", () => {
	/**
	 * `narratorService.remove` normally cascades into descendants via
	 * `parentNarratorId`, so a lazy fork is deleted along with its ancestor. This
	 * guard covers the case where the two links diverge (a child that exhausted its
	 * parent and relinked to a grandparent): the ancestor's removal must not leave a
	 * dangling `refsInheritedFrom`, which both violates the FK and would silently
	 * hide the child's older history.
	 */
	test("materializeChildrenOf preserves history and clears the link", async () => {
		const { tailMessageId } = await seedParentWithCompact();
		const child = await narratorService.forkNarrator("parent", null, {
			inheritMode: "full",
			forkMessageId: tailMessageId,
		});
		expect((await lazyStateOf(child.id))?.refsInheritedFrom).toBe("parent");

		const { materializeChildrenOf } = await import("../narrator-refs-backfill");
		const detached = await materializeChildrenOf("parent");

		expect(detached).toEqual([child.id]);
		const state = await lazyStateOf(child.id);
		expect(state?.refsInheritedFrom).toBeNull();
		expect(state?.refsBackfillCursor).toBeNull();
		// The pre-compact history was copied over before the link was cut.
		const refs = await refsOf(child.id);
		expect(refs.map((r) => r.messageId)).toContain("parent-old-0");
		expect(refs).toEqual(await refsOf("parent"));
	});

	test("removing a parent preserves independent fork children and their materialized refs", async () => {
		const { tailMessageId } = await seedParentWithCompact();
		const child = await narratorService.forkNarrator("parent", null, {
			inheritMode: "full",
			forkMessageId: tailMessageId,
		});

		await narratorService.remove("parent");
		// The delete tombstones; the purge job removes the rows.
		await drainNarratorPurge();

		// Primary forks are independent owners; only actual subagents cascade.
		expect(await db.query.narrators.findFirst({ where: eq(narrators.id, child.id) })).toMatchObject(
			{ parentNarratorId: null, refsInheritedFrom: null, refsBackfillCursor: null },
		);
		expect((await refsOf(child.id)).map((row) => row.messageId)).toContain("parent-old-0");
		expect(
			await db.query.narrators.findFirst({ where: eq(narrators.id, "parent") }),
		).toBeUndefined();
	});
});
