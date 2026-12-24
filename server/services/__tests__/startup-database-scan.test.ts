/**
 * Startup runs no database check and reads no table that grows with use from end to end:
 * nobody can act on a finding at that point, and the server is held up for as long as the
 * database is large. Checks are an administrator's request (Settings > Storage).
 *
 * Every statement startup issues, on this thread and on the read workers, is explained
 * against the real schema. A new one that walks such a table fails here whatever it is for:
 * give it an index, move it out of startup, or drop it.
 */

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { cleanDb } from "../../../tests/setup";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

// narrator-service must be imported before narrator-persistence (pre-existing cycle).
await import("../narrator-service");
const { recoverOnStartup } = await import("../narrator-session");
const { narratorStore } = await import("../narrator-store");
const { getDefaults, settings } = await import("../../lib/settings");
const { applySqliteDataBackfills } = await import("../../db/data-backfills");
const { ensureFts } = await import("../../db/fts");
const backfill = await import("../narrator-block-backfill");
const blockSync = await import("../narrator-block-sync");
const workerPool = await import("../../lib/db-worker/pool");
const { instrumentConnectionsForObserver, instrumentSqliteConnection, setSqlStatementObserver } =
	await import("../../lib/sql-trace");

const NOW = "2026-10-01T00:00:00.000Z";
let planner: Database;

/** Tables that grow with every message, tool call or model request. */
const GROWING_TABLES = new Set([
	"api_requests",
	"narrator_blocks",
	"narrator_context_blobs",
	"narrator_message_refs",
	"narrator_messages",
	"narrator_tool_calls",
	"narrator_tool_outputs",
	"narrator_turns",
]);

/** Partial indexes that hold only unfinished work: walking one is the bounded recovery. */
const UNFINISHED_WORK_INDEXES = new Set([
	"idx_blocks_open",
	"idx_messages_compact_pending",
	"idx_messages_legacy_body",
]);

/** Walks of a growing table that recovery needs, by the exact condition they look for. */
const RECOVERY_SCANS: Array<{ table: string; sql: RegExp }> = [
	// Runs the previous process left running: one small row per run, no bodies.
	{ table: "narrator_turns", sql: /FROM narrator_turns WHERE status = 'running'/ },
];

/** `alias -> table` for the names a query plan uses. */
function tableNames(sql: string): Map<string, string> {
	const names = new Map<string, string>();
	for (const [, table, alias] of sql.matchAll(
		/\b(?:FROM|JOIN|UPDATE|INTO)\s+["`]?(\w+)["`]?(?:\s+(?:AS\s+)?["`]?(\w+)["`]?)?/gi,
	)) {
		names.set(table, table);
		if (alias) names.set(alias, table);
	}
	return names;
}

/**
 * The end-to-end walks of growing tables in one statement's plan. Explained on a connection
 * of its own: an explained UPDATE stays pending on the one it ran on and blocks its commits.
 */
function longScans(sql: string): string[] {
	if (!/^\s*(SELECT|WITH|UPDATE|DELETE|INSERT)\b/i.test(sql)) return [];
	const plan = planner.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>;
	const names = tableNames(sql);
	return plan.flatMap(({ detail }) => {
		const scan = detail.match(/^SCAN (\w+)(?: USING (?:COVERING )?INDEX (\w+))?/);
		if (!scan) return [];
		const table = names.get(scan[1]) ?? scan[1];
		if (!GROWING_TABLES.has(table)) return [];
		if (scan[2] && UNFINISHED_WORK_INDEXES.has(scan[2])) return [];
		if (RECOVERY_SCANS.some((known) => known.table === table && known.sql.test(sql))) return [];
		return [`${detail}: ${sql.replace(/\s+/g, " ").trim()}`];
	});
}

const DATABASE_CHECK = /\b(quick_check|integrity_check|foreign_key_check|integrity-check)\b/i;

/** Every statement run while `work` runs, and the kinds of the worker tasks it started. */
async function statementsOf(work: () => Promise<void>) {
	const sql = new Set<string>();
	const tasks: string[] = [];
	setSqlStatementObserver((text) => sql.add(text));
	const { runReadTask } = workerPool;
	const worker = spyOn(workerPool, "runReadTask").mockImplementation(((
		path: string,
		params: { kind: string; sql?: string },
		options: never,
	) => {
		tasks.push(params.kind);
		if (params.sql) sql.add(params.sql);
		return runReadTask(path, params as never, options);
	}) as never);
	try {
		await work();
	} finally {
		worker.mockRestore();
		setSqlStatementObserver(null);
	}
	return { sql: [...sql], tasks };
}

beforeAll(async () => {
	instrumentConnectionsForObserver();
	instrumentSqliteConnection(sqlite);
	settings.narratorBlocks = getDefaults().narratorBlocks;
	cleanDb(sqlite);
	for (const id of ["n1", "n2"])
		sqlite.run(
			"INSERT INTO narrators (id, title, status, created_at, updated_at) VALUES (?, ?, 'idle', ?, ?)",
			[id, id, NOW, NOW],
		);
	for (let index = 0; index < 20; index++) await narratorStore.appendInput("n1", `input ${index}`);
	// An instance whose one-time block jobs finished long ago.
	backfill.blockBackfillStatus();
	sqlite.run("UPDATE narrator_block_backfill SET complete = 1, paused = 0 WHERE job != 'restore'");
	ensureFts(sqlite, { wasClean: true });
	planner = new Database(sqlite.filename, { readonly: true });
});
afterAll(async () => {
	blockSync.stopBlockSyncSweep();
	planner.close(true);
	mock.module("../../db", () => realDbModule);
	await fixture.close();
});

describe("startup database work", () => {
	test("the scan detector sees a walk of the message table, by any index or none", () => {
		// What the retired block audit ran: with bodies kept only in rows it read every message.
		expect(
			longScans(
				`SELECT id, content_json AS contentJson FROM narrator_messages
				 WHERE body_format = 2 AND body_rows_only = 0 ORDER BY rowid DESC LIMIT ?`,
			),
		).toHaveLength(1);
		expect(longScans("SELECT count(narrator_id) FROM narrator_messages m")).toHaveLength(1);
		expect(longScans("SELECT id FROM narrator_messages WHERE id = ?")).toEqual([]);
	});

	for (const wasClean of [true, false])
		test(`opening the database after ${wasClean ? "a clean" : "an unclean"} shutdown checks nothing`, async () => {
			const { sql } = await statementsOf(async () => {
				await applySqliteDataBackfills(sqlite);
				ensureFts(sqlite, { wasClean });
			});
			expect(sql.length).toBeGreaterThan(10);
			expect(sql.filter((text) => DATABASE_CHECK.test(text))).toEqual([]);
			expect(sql.flatMap(longScans)).toEqual([]);
		});

	test("session recovery and the block jobs' start check nothing and walk no growing table", async () => {
		const { sql, tasks } = await statementsOf(async () => {
			await recoverOnStartup();
			backfill.startBlockBackfill();
			for (;;) {
				const status = backfill.blockBackfillStatus();
				if (!status.running && !status.projectionRunning) return;
				await Bun.sleep(2);
			}
		});
		// Both sides were seen: recovery's own statements and its worker reads.
		expect(sql.some((text) => text.includes("phase = 'open'"))).toBe(true);
		expect(tasks).toContain("selectRows");
		expect(sql.filter((text) => DATABASE_CHECK.test(text))).toEqual([]);
		expect(sql.flatMap(longScans)).toEqual([]);
		// Block job slices read bodies; finished jobs have none to run.
		expect(tasks.filter((kind) => /slice/i.test(kind))).toEqual([]);
	});
});
