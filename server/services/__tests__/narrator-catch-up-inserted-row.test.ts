/**
 * Reconnect catch-up replays only rows above the client's anchor (`seq > anchor`).
 * A compact marker is persisted at its boundary, mid-history, shifting every later
 * seq; a client that was disconnected while it was written never got its broadcast
 * and could never get it from a delta either. Catch-up must answer that case with a
 * full reload (`hitLimit`) instead of an empty delta, which the socket turns into
 * `sync_ok` and leaves the marker missing from the loaded document.
 */

import type { SQLQueryBindings } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { cleanDb } from "../../../tests/setup";
import { getWorkerTestDb } from "../../../tests/worker-test-db";

const { db, sqlite, disposeWorkerDb } = getWorkerTestDb();
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

// narrator-service must be imported before narrator-persistence (pre-existing cycle).
const { narratorService } = await import("../narrator-service");
const { narratorStore } = await import("../narrator-store");
const { narratorPersistence } = await import("../narrator-persistence");
const blockSync = await import("../narrator-block-sync");
const { settings } = await import("../../lib/settings");

const NOW = "2026-10-01T00:00:00.000Z";
const ID = "n1";

beforeEach(() => {
	settings.narratorBlocks.compactJson = false;
	cleanDb(sqlite);
	sqlite.run("INSERT INTO narrators (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)", [
		ID,
		"Narrator",
		NOW,
		NOW,
	]);
});
afterAll(async () => {
	blockSync.stopBlockSyncSweep();
	mock.module("../../db", () => realDbModule);
	await disposeWorkerDb();
});

/**
 * Six rows the client has already loaded. Their timestamps are pinned before
 * anything the test writes next, as they would be for history written earlier.
 */
async function history(): Promise<string[]> {
	const ids: string[] = [];
	for (let i = 1; i <= 6; i++) {
		const row = await narratorStore.appendInput(ID, `turn ${i}`);
		ids.push(row.id);
	}
	for (const [index, id] of ids.entries()) {
		const at = new Date(Date.parse(NOW) + index * 1000).toISOString();
		sqlite.run("UPDATE narrator_messages SET created_at = ? WHERE id = ?", [at, id]);
	}
	return ids;
}

function seqOf(messageId: string): number {
	const row = sqlite
		.prepare("SELECT seq FROM narrator_message_refs WHERE narrator_id = ? AND message_id = ?")
		.get(ID, messageId) as { seq: number } | null;
	if (!row) throw new Error(`no ref for ${messageId}`);
	return row.seq;
}

/** Every SQL statement `run` executes, with its bindings. */
async function traceQueries<T>(run: () => Promise<T>) {
	const queries: Array<{ query: string; params: SQLQueryBindings[] }> = [];
	const prepare = sqlite.prepare.bind(sqlite);
	const spy = spyOn(sqlite, "prepare").mockImplementation(
		<R, P extends SQLQueryBindings | SQLQueryBindings[]>(query: string, bindings?: P) => {
			const statement = prepare<R, P>(query, bindings);
			const values = statement.values.bind(statement);
			statement.values = (...params) => {
				queries.push({ query, params });
				return values(...params);
			};
			return statement;
		},
	);
	try {
		return { result: await run(), queries };
	} finally {
		spy.mockRestore();
	}
}

function queryPlan(query: string, params: SQLQueryBindings[]) {
	return sqlite
		.query<{ detail: string }, SQLQueryBindings[]>(`EXPLAIN QUERY PLAN ${query}`)
		.all(...params)
		.map((row) => row.detail)
		.join("\n");
}

describe("catch-up after a row was inserted below the anchor", () => {
	test("a compact marker written mid-history while away forces a full reload", async () => {
		const rows = await history();
		const anchor = rows[rows.length - 1] as string;
		const boundary = rows[2] as string;
		const anchorSeqBefore = seqOf(anchor);

		// Written while the client's socket was gone: placed at the boundary row's seq.
		const marker = await narratorPersistence.persistCompactingMessage(ID, boundary);
		expect(seqOf(marker.id)).toBeLessThan(seqOf(anchor));
		expect(seqOf(anchor)).toBe(anchorSeqBefore + 1);

		const result = await narratorService.getMessagesAfter(ID, { parentLastMessageId: anchor });
		expect(result.hitLimit).toBe(true);
		expect(result.topLevel).toEqual([]);

		// Still true once the compaction has finished (the marker is copied on finalize).
		await narratorPersistence.finalizeCompactingMessage(marker.id, ID, "summary");
		const after = await narratorService.getMessagesAfter(ID, { parentLastMessageId: anchor });
		expect(after.hitLimit).toBe(true);
	});

	test("an anchor at the marker catches up normally", async () => {
		const rows = await history();
		const marker = await narratorPersistence.persistCompactingMessage(ID, rows[2]);
		const next = await narratorStore.appendInput(ID, "after the compact");

		// A client that saw the marker live names it as its anchor: nothing written
		// after it sits below it, so the rows above it are an ordinary delta.
		const result = await narratorService.getMessagesAfter(ID, { parentLastMessageId: marker.id });
		expect(result.hitLimit).toBe(false);
		expect(result.topLevel.map((row: { id: string }) => row.id)).toEqual([
			...rows.slice(2),
			next.id,
		]);
	});

	test("a plain tail append after the anchor is not mistaken for an insert", async () => {
		const rows = await history();
		const next = await narratorStore.appendInput(ID, "new turn");
		const result = await narratorService.getMessagesAfter(ID, {
			parentLastMessageId: rows[rows.length - 1],
		});
		expect(result.hitLimit).toBe(false);
		expect(result.topLevel.map((row: { id: string }) => row.id)).toEqual([next.id]);
	});

	test("the probe seeks the rows written since the anchor, not every ref below it", async () => {
		const rows = await history();
		await narratorStore.appendInput(ID, "new turn");
		const { result, queries } = await traceQueries(() =>
			narratorService.getMessagesAfter(ID, { parentLastMessageId: rows[rows.length - 1] }),
		);
		expect(result.hitLimit).toBe(false);
		const probe = queries.find(
			(row) =>
				row.query.includes('cross join "narrator_message_refs"') &&
				row.query.includes('"created_at" >'),
		);
		if (!probe) throw new Error("missing below-anchor probe");
		const plan = queryPlan(probe.query, probe.params);
		expect(plan).toMatch(
			/SEARCH narrator_messages USING (COVERING )?INDEX idx_messages_(narrator|toplevel)/,
		);
		expect(plan).toContain("idx_narrator_refs_unique");
		expect(plan).not.toContain("idx_narrator_refs_seq");
	});
});
