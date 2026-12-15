/**
 * Rows-only envelopes (docs/BLOCK_STORAGE-DESIGN.md §10.4, P3b): `content_json` holds `[]`
 * (a compact marker a lifecycle stub), `body_rows_only = 1`, and every reader, sync and
 * state write goes to the block rows — also while a ledger change has the envelope queued,
 * and also with the read switch off. Envelopes the sync queue builds from their column
 * become rows-only once it has.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { assembleContent } from "@shared/narrator-blocks/storage";
import { cleanDb } from "../../../tests/setup";
import { getWorkerTestDb } from "../../../tests/worker-test-db";

const { db, sqlite, disposeWorkerDb } = getWorkerTestDb();
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

// narrator-service must be imported before narrator-persistence (pre-existing cycle).
const { narratorService } = await import("../narrator-service");
const { narratorStore } = await import("../narrator-store");
const { narratorPersistence, recoverStaleCompactingMessages } = await import(
	"../narrator-persistence"
);
const { rowsOnlyColumn } = await import("../../lib/narrator-bodies");
const { settings } = await import("../../lib/settings");
const blockSync = await import("../narrator-block-sync");
const scans = await import("../narrator-block-scans");
const bodies = await import("../narrator-body-writes");
const { queryModelHistory, sqliteHistoryQuery } = await import(
	"../agent-runtime/model-history-query"
);
const { runDisplayPageQuery } = await import("../../lib/db-worker/display-page-query");
const { loadModelHistorySource } = await import("../agent-runtime/model-history-source");
const { exportBodiesFromBlocks } = await import("../narrator-export");

const NOW = "2026-10-01T00:00:00.000Z";

beforeEach(() => {
	cleanDb(sqlite);
	sqlite.run("INSERT INTO narrators (id, title, created_at, updated_at) VALUES ('n1', 'N', ?, ?)", [
		NOW,
		NOW,
	]);
	scans.noteRowsOnlyEnvelopes(undefined);
});
afterEach(() => {
	settings.narratorBlocks.read = true;
	scans.noteRowsOnlyEnvelopes(undefined);
});
afterAll(async () => {
	blockSync.stopBlockSyncSweep();
	mock.module("../../db", () => realDbModule);
	await disposeWorkerDb();
});

async function conversation() {
	const input = await narratorStore.appendInput("n1", "list the files");
	const step = await narratorStore.openStep("n1", { uuid: "u", session_id: "s" });
	await narratorStore.writeStepItem(step.id, "n1", {
		type: "reasoning",
		id: "r1",
		text: "thinking",
		completed: true,
		outputIndex: 0,
	});
	const toolCallId = await narratorStore.writeStepItem(step.id, "n1", {
		type: "tool_use",
		id: "c1",
		name: "Bash",
		input: { command: "ls" },
		outputIndex: 1,
	});
	await narratorStore.settleTool("c1", { output: "a.txt", status: "success" }, step.id, toolCallId);
	return { inputId: input.id, stepId: step.id, toolCallId };
}

function assembled(messageId: string): unknown[] {
	const rows = sqlite
		.prepare("SELECT payload, state FROM narrator_blocks WHERE message_id = ? ORDER BY ordinal")
		.all(messageId) as Array<{ payload: string; state: string | null }>;
	return assembleContent(
		rows.map((row) => ({
			payload: JSON.parse(row.payload),
			state: row.state === null ? null : JSON.parse(row.state),
		})),
	);
}

const column = (messageId: string) =>
	sqlite
		.prepare("SELECT content_json AS c, body_rows_only AS r FROM narrator_messages WHERE id = ?")
		.get(messageId) as { c: string; r: number };

const pending = (messageId: string) =>
	(
		sqlite
			.prepare("SELECT compact_pending AS p FROM narrator_messages WHERE id = ?")
			.get(messageId) as { p: number }
	).p;

const stateRevision = (messageId: string) =>
	(
		sqlite
			.prepare("SELECT state_revision AS s FROM narrator_messages WHERE id = ?")
			.get(messageId) as { s: number }
	).s;

/** What the clearing job does to one envelope: its projection goes, its rows stay. */
function makeRowsOnly(messageId: string): void {
	sqlite.run(
		`UPDATE narrator_messages SET content_json = '[]', body_rows_only = 1,
			state_revision = state_revision + 1 WHERE id = ?`,
		[messageId],
	);
	scans.noteRowsOnlyEnvelopes(true);
}

const queue = (messageId: string) =>
	sqlite.run("INSERT OR IGNORE INTO narrator_block_sync_queue (message_id) VALUES (?)", [
		messageId,
	]);

async function modelBodies(fromBlocks: boolean) {
	const source = await queryModelHistory(sqliteHistoryQuery(sqlite), {
		narratorId: "n1",
		versioned: true,
		bodiesFromBlocks: fromBlocks,
	});
	return new Map<string, unknown>(source.messages.map((row) => [row.id, row.contentJson]));
}

describe("rows-only envelopes", () => {
	test("every reader assembles them from their rows", async () => {
		const { inputId, stepId } = await conversation();
		const expected = new Map([inputId, stepId].map((id) => [id, assembled(id)]));
		makeRowsOnly(inputId);
		makeRowsOnly(stepId);
		expect(await modelBodies(true)).toEqual(expected);
		const page = runDisplayPageQuery(sqlite, {
			kind: "displayPageMessages",
			messageIds: [inputId, stepId],
			ioBudget: 1000,
			deadlineAt: Date.now() + 10_000,
			bodiesFromBlocks: true,
		});
		expect(new Map(page.messages.map((m) => [m.id, m.contentJson]))).toEqual(expected);
		expect(bodies.readEnvelopeBody(db, stepId)).toEqual(expected.get(stepId));
		// The page enriches tool_use elements with their ledger; the elements are the rows'.
		const pretext = await narratorService.getPretextDocumentPage("n1");
		const shape = (content: unknown) =>
			(content as Array<{ type: string; id?: string }>).map(({ type, id }) => ({ type, id }));
		expect(shape(pretext.messages.find((m) => m.id === stepId)?.contentJson)).toEqual(
			shape(expected.get(stepId)),
		);
	});

	test("a queued one still reads its rows, and its sync rebuilds from them", async () => {
		const { stepId } = await conversation();
		const body = assembled(stepId);
		makeRowsOnly(stepId);
		queue(stepId);
		expect(bodies.readEnvelopeBody(db, stepId)).toEqual(body);
		expect((await modelBodies(true)).get(stepId)).toEqual(body);
		blockSync.flushChangedEnvelopes();
		expect(assembled(stepId)).toEqual(body);
		expect(column(stepId)).toEqual({ c: "[]", r: 1 });
	});

	test("a ledger change on one re-derives its tool block from the rows", async () => {
		const { stepId, toolCallId } = await conversation();
		const body = assembled(stepId);
		makeRowsOnly(stepId);
		sqlite.run("UPDATE narrator_tool_calls SET status = 'fail' WHERE id = ?", [toolCallId ?? ""]);
		blockSync.flushChangedEnvelopes();
		expect(assembled(stepId)).toEqual(body);
		expect(
			sqlite
				.prepare("SELECT phase FROM narrator_blocks WHERE message_id = ? AND kind = 'tool'")
				.get(stepId),
		).toEqual({ phase: "done" });
	});

	test("a state write lands on the rows, queued or not", async () => {
		const { stepId } = await conversation();
		makeRowsOnly(stepId);
		queue(stepId);
		expect(
			await narratorPersistence.patchReasoningTranslation(stepId, 0, "pensando", {
				id: "r1",
				text: "thinking",
			}),
		).toBe(true);
		expect(assembled(stepId)[0]).toMatchObject({ id: "r1", translatedText: "pensando" });
	});

	test("the audit and a column resync leave them alone", async () => {
		const { stepId } = await conversation();
		const body = assembled(stepId);
		makeRowsOnly(stepId);
		expect(blockSync.auditRecentEnvelopes()).toEqual([]);
		db.transaction(() => blockSync.resyncFromColumn(stepId));
		expect(assembled(stepId)).toEqual(body);
	});

	test("a queued copy keeps its projection while rows-only writes are off", () => {
		const { compactJson } = settings.narratorBlocks;
		settings.narratorBlocks.compactJson = false;
		try {
			const body = [{ type: "text", text: "copied in bulk" }];
			db.transaction((tx) =>
				bodies.insertEnvelopeQueued(tx, {
					id: "copy",
					narratorId: "n1",
					role: "assistant",
					bodyFormat: 2,
					contentJson: body,
					contentText: "copied in bulk",
					createdAt: NOW,
				}),
			);
			sqlite.transaction(() => blockSync.flushChangedEnvelopes())();
			expect(column("copy")).toEqual({ c: JSON.stringify(body), r: 0 });
			expect(assembled("copy")).toEqual(body);
		} finally {
			settings.narratorBlocks.compactJson = compactJson;
		}
	});

	test("with the read switch off, they are still read from their rows", async () => {
		const { inputId, stepId } = await conversation();
		const body = assembled(stepId);
		makeRowsOnly(stepId);
		settings.narratorBlocks.read = false;
		expect(scans.blockReadsEnabled()).toBe(true);
		expect(bodies.readEnvelopeBody(db, stepId)).toEqual(body);
		// Readers that decide for themselves (model history, export) follow the same rule.
		const source = await loadModelHistorySource({ backend: "sqlite", sqlite }, "n1");
		expect<unknown>(source.messages.find((m) => m.id === stepId)?.contentJson).toEqual(body);
		expect(exportBodiesFromBlocks()).toBe(true);
		// Restore every rows-only envelope: inputs are rows-only by default as well.
		// Only once none remain can the read switch take effect again.
		for (const id of [inputId, stepId])
			sqlite.run("UPDATE narrator_messages SET content_json = ?, body_rows_only = 0 WHERE id = ?", [
				JSON.stringify(assembled(id)),
				id,
			]);
		scans.noteRowsOnlyEnvelopes(undefined);
		expect(scans.blockReadsEnabled()).toBe(false);
	});
});

describe("with compactJson on", () => {
	beforeEach(() => {
		settings.narratorBlocks.compactJson = true;
	});
	afterEach(() => {
		settings.narratorBlocks.compactJson = false;
	});

	test("new envelopes keep their body only in their rows", async () => {
		const { inputId, stepId } = await conversation();
		for (const id of [inputId, stepId]) expect(column(id)).toEqual({ c: "[]", r: 1 });
		expect(assembled(inputId)).toEqual([{ type: "text", text: "list the files" }]);
		const history = await modelBodies(true);
		expect(history.get(inputId)).toEqual(assembled(inputId));
		expect(history.get(stepId)).toEqual(assembled(stepId));
		expect((assembled(stepId) as Array<{ type: string }>).map((e) => e.type)).toEqual([
			"reasoning",
			"tool_use",
		]);
	});

	test("compact markers are rows-only with a stub of their lifecycle in the column", async () => {
		await narratorStore.appendInput("n1", "before the compact");
		const marker = await narratorPersistence.persistCompactingMessage("n1");
		expect(column(marker.id)).toEqual({
			c: JSON.stringify([
				{ type: "compact", status: "compacting", attempts: [{ status: "running" }] },
			]),
			r: 1,
		});
		expect(pending(marker.id)).toBe(1);
		await narratorPersistence.finalizeCompactingMessage(marker.id, "n1", "summary");
		// The summary lives in the rows only; the column keeps what compact_pending reads.
		expect(column(marker.id)).toEqual({
			c: JSON.stringify([
				{ type: "compact", status: "compacted", attempts: [{ status: "completed" }] },
			]),
			r: 1,
		});
		expect(pending(marker.id)).toBe(0);
		const body = bodies.readEnvelopeBody(db, marker.id) as Array<Record<string, unknown>>;
		expect(body[0]).toMatchObject({ type: "compact", status: "compacted", summary: "summary" });
		expect(body).toEqual(assembled(marker.id));
	});

	test("startup recovery finds a rows-only marker left compacting and fails it", async () => {
		const marker = await narratorPersistence.persistCompactingMessage("n1");
		expect(pending(marker.id)).toBe(1);
		expect(await recoverStaleCompactingMessages("restarted")).toEqual({
			preserved: 1,
			deleted: 0,
		});
		expect(pending(marker.id)).toBe(0);
		expect(column(marker.id).r).toBe(1);
		expect(assembled(marker.id)[0]).toMatchObject({ type: "compact", status: "failed" });
	});

	test("a marker's stub reads as its projection does for compact_pending", () => {
		const shapes: unknown[] = [
			{ type: "compact", status: "compacting", attempts: [{ status: "running", attempt: 1 }] },
			{ type: "compact", status: "compacted", attempts: [{ status: "completed" }] },
			{
				type: "compact",
				status: "failed",
				attempts: [{ status: "running" }, { status: "failed" }],
			},
			{
				type: "compact",
				status: "compacted",
				attempts: [{ status: "completed" }, { status: "running" }],
			},
			{ type: "compact", status: "running", summary: "legacy" },
			{ type: "compact", status: "compacting", attempts: [] },
			{ type: "compact", status: "compacted", attempts: ["running"] },
			{ type: "compact", attempts: [{ status: "running" }] },
			{ type: "compact", status: "compacted", attempts: { status: "running" } },
			{ type: "segment_compact", status: "compacting" },
			{ type: "text", text: "not a marker" },
		];
		sqlite.run(
			"INSERT INTO narrator_messages (id, narrator_id, role, content_json, created_at) VALUES ('probe', 'n1', 'system', '[]', ?)",
			[NOW],
		);
		const probe = (content: unknown) => {
			sqlite.run("UPDATE narrator_messages SET content_json = ? WHERE id = 'probe'", [
				JSON.stringify(content),
			]);
			return pending("probe");
		};
		const verdicts = shapes.map((first) => {
			const content = [first, { type: "text", text: "after" }];
			return [probe(content), probe(rowsOnlyColumn(content))];
		});
		for (const [full, stub] of verdicts) expect(stub).toBe(full);
		expect(verdicts.map(([full]) => full)).toEqual([1, 0, 0, 1, 1, 1, 0, 1, 0, 0, 0]);
	});

	test("a queued copy is rows-only once the queue has built its rows", () => {
		const body = [
			{ type: "text", text: "copied in bulk" },
			{ type: "text", text: "with a second part" },
		];
		db.transaction((tx) =>
			bodies.insertEnvelopeQueued(tx, {
				id: "copy",
				narratorId: "n1",
				role: "assistant",
				bodyFormat: 2,
				contentJson: body,
				contentText: "copied in bulk",
				createdAt: NOW,
			}),
		);
		expect(column("copy")).toEqual({ c: JSON.stringify(body), r: 0 });
		const before = stateRevision("copy");
		sqlite.transaction(() => blockSync.flushChangedEnvelopes())();
		expect(column("copy")).toEqual({ c: "[]", r: 1 });
		expect(assembled("copy")).toEqual(body);
		expect(bodies.readEnvelopeBody(db, "copy")).toEqual(body);
		// Dropping the column is a state-only write: nothing is queued again.
		expect(stateRevision("copy")).toBe(before + 1);
		expect(sqlite.prepare("SELECT count(*) AS n FROM narrator_block_sync_queue").get()).toEqual({
			n: 0,
		});
		expect(scans.rowsOnlyEnvelopesExist()).toBe(true);
	});

	test("a body rewritten in the column outside the store is rows-only again after its sync", async () => {
		const { inputId } = await conversation();
		const rewritten = [{ type: "text", text: "reverted" }];
		// What a revert's prepared statement does: the column holds the body again.
		sqlite.run(
			"UPDATE narrator_messages SET content_json = ?, content_text = 'reverted', body_rows_only = 0 WHERE id = ?",
			[JSON.stringify(rewritten), inputId],
		);
		expect(bodies.readEnvelopeBody(db, inputId)).toEqual(rewritten);
		sqlite.transaction(() => blockSync.flushChangedEnvelopes())();
		expect(column(inputId)).toEqual({ c: "[]", r: 1 });
		expect(assembled(inputId)).toEqual(rewritten);
		expect(bodies.readEnvelopeBody(db, inputId)).toEqual(rewritten);
	});

	test("a queued compact marker keeps only its lifecycle stub", () => {
		const marker = [
			{
				type: "compact",
				status: "compacting",
				attempts: [{ attempt: 1, model: "m", status: "running", startedAt: NOW }],
			},
		];
		db.transaction((tx) =>
			bodies.insertEnvelopeQueued(tx, {
				id: "marker",
				narratorId: "n1",
				role: "system",
				bodyFormat: 2,
				contentJson: marker,
				contentText: "[Compacting]",
				createdAt: NOW,
			}),
		);
		expect(pending("marker")).toBe(1);
		sqlite.transaction(() => blockSync.flushChangedEnvelopes())();
		expect(column("marker")).toEqual({ c: JSON.stringify(rowsOnlyColumn(marker)), r: 1 });
		expect(pending("marker")).toBe(1);
		expect(assembled("marker")).toEqual(marker);
	});

	test("a retention fence keeps its projection through a queued sync", async () => {
		const { inputId } = await conversation();
		const fence = [{ type: "text", text: "kept", historyToolsSuppressed: true }];
		sqlite.run("UPDATE narrator_messages SET content_json = ?, body_rows_only = 0 WHERE id = ?", [
			JSON.stringify(fence),
			inputId,
		]);
		sqlite.transaction(() => blockSync.flushChangedEnvelopes())();
		expect(column(inputId)).toEqual({ c: JSON.stringify(fence), r: 0 });
	});

	test("a copy of a shared rows-only envelope is rows-only and holds the same body", async () => {
		const { stepId } = await conversation();
		sqlite.run(
			"INSERT INTO narrators (id, title, created_at, updated_at) VALUES ('n2', 'B', ?, ?)",
			[NOW, NOW],
		);
		sqlite.run(
			"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES ('r2', 'n2', ?, 0)",
			[stepId],
		);
		const body = assembled(stepId);
		const copyId = await narratorPersistence.copyOnWriteMessage("n2", stepId, {
			contentText: "copied",
		});
		expect(copyId).not.toBe(stepId);
		expect(column(copyId)).toEqual({ c: "[]", r: 1 });
		expect(assembled(copyId)).toEqual(body);
	});

	test("edits and state writes keep a rows-only envelope rows-only", async () => {
		const { stepId } = await conversation();
		await narratorPersistence.patchReasoningTranslation(stepId, 0, "pensando", {
			id: "r1",
			text: "thinking",
		});
		expect(column(stepId)).toEqual({ c: "[]", r: 1 });
		expect(assembled(stepId)[0]).toMatchObject({ translatedText: "pensando" });
		await narratorService.deleteMessageBlock("n1", stepId, 0, { skipRevert: true });
		expect(column(stepId)).toEqual({ c: "[]", r: 1 });
		expect((assembled(stepId) as Array<{ type: string }>).map((e) => e.type)).toEqual(["tool_use"]);
	});

	test("once the switch is off, the next rewrite writes the projection back", async () => {
		const { inputId } = await conversation();
		expect(column(inputId).r).toBe(1);
		settings.narratorBlocks.compactJson = false;
		const edited = [{ type: "text", text: "edited" }];
		await narratorPersistence.copyOnWriteMessage("n1", inputId, {
			contentJson: edited,
			contentText: "edited",
		});
		expect(column(inputId)).toEqual({ c: JSON.stringify(edited), r: 0 });
		expect(assembled(inputId)).toEqual(edited);
	});

	test("the switch has no effect while block reads are off", async () => {
		settings.narratorBlocks.read = false;
		const { inputId } = await conversation();
		expect(column(inputId).r).toBe(0);
	});
});
