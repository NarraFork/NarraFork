import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { supported } from "@server/db/backend";
import * as connection from "@server/db/connection";
import * as pool from "@server/lib/db-worker/pool";
import {
	assertSessionPreviewBudget,
	SESSION_PREVIEW_MAX_ID_ENTRIES,
	SESSION_PREVIEW_MAX_ID_LENGTH,
	SESSION_PREVIEW_MAX_RELATION_FIELD_LENGTH,
	SESSION_PREVIEW_MAX_RELATIONS,
	type StorageScanSessionPreviewParams,
} from "@server/lib/db-worker/protocol";
import * as scanRunner from "@server/lib/db-worker/storage-scan-runner";
import { narratorService } from "@server/services/narrator-service";

// Each test gets a dedicated file visible to its real read workers. A previous test's readonly
// connection must never hold a lock while the next test resets its fixture. Keep raw_dump_json in
// this legacy schema to pin honest byte accounting; neither connection touches the user's database.
const homes: string[] = [];
let home: string;
let dbPath: string;
let sqlite: Database;
// Bun materializes mocked exports, so a getter alone would capture the initially undefined value.
// Keep one stable facade and forward every access to the current test's real connection instead.
const sqliteFacade = new Proxy({} as Database, {
	get(_target, property) {
		const value = Reflect.get(sqlite, property);
		return typeof value === "function" ? value.bind(sqlite) : value;
	},
});
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, sqlite: sqliteFacade }));
const { databaseCleanupService } = await import("../database-cleanup-service");
const old = "2020-01-01T00:00:00.000Z";
const savedWorkerSetting = process.env.NARRAFORK_DB_WORKER;

function seedNarrator(id: string, status = "archived", parentId: string | null = null): void {
	sqlite
		.prepare(
			`INSERT INTO narrators
		(id, parent_narrator_id, title, status, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)`,
		)
		.run(id, parentId, id, status, old, old);
}

/** The service may read plan metadata, but no payload aggregate or sample on this connection. */
function forbidMainThreadPayloadReads() {
	const prepare = sqlite.prepare.bind(sqlite);
	return spyOn(sqlite, "prepare").mockImplementation((sql, ...args) => {
		if (/\b(SUM|length|raw_dump_json|content_json|input_json|output_json)\b/i.test(sql)) {
			throw new Error("Forbidden main-thread payload scan");
		}
		return prepare(sql, ...args);
	});
}

beforeEach(async () => {
	mock.restore();
	await pool.resetDbWorkerPoolForTest();
	delete process.env.NARRAFORK_DB_WORKER;
	home = mkdtempSync(join(tmpdir(), "narrafork-cleanup-workers-"));
	homes.push(home);
	dbPath = join(home, "fixture.db");
	sqlite = new Database(dbPath);
	sqlite.run("PRAGMA journal_mode = WAL");
	sqlite.exec(`
		CREATE TABLE narrators (
			id TEXT PRIMARY KEY, parent_narrator_id TEXT, type TEXT DEFAULT 'primary',
			variant TEXT DEFAULT 'primary', traits TEXT, title TEXT, status TEXT,
			message_count INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT,
			last_message_at TEXT, is_background INTEGER DEFAULT 0, background_status TEXT,
			deleted_at TEXT
		);
		CREATE TABLE narrator_runtime (narrator_id TEXT PRIMARY KEY, message_count INTEGER);
		CREATE TABLE terminals (id TEXT PRIMARY KEY, narrator_id TEXT, status TEXT);
		CREATE TABLE team_work_items (id TEXT PRIMARY KEY, team_id TEXT, state TEXT,
			worktree_resource_id TEXT);
		CREATE INDEX idx_terminals_narrator ON terminals (narrator_id);
		CREATE TABLE narrator_messages (id TEXT PRIMARY KEY, narrator_id TEXT, content_json TEXT);
		CREATE TABLE narrator_message_refs (narrator_id TEXT, message_id TEXT);
		CREATE TABLE narrator_tool_calls (
			id TEXT PRIMARY KEY, narrator_id TEXT, input_json TEXT, output_json TEXT,
			created_at TEXT, is_file_history_checkpoint INTEGER DEFAULT 0, tool_name TEXT DEFAULT 'Bash'
		);
		CREATE TABLE narrator_questions (id TEXT PRIMARY KEY, tool_call_id TEXT, canvas_id TEXT,
			canvas_tool_call_id TEXT, status TEXT, origin TEXT);
		CREATE TABLE artifacts (id TEXT PRIMARY KEY, tool_call_id TEXT);
		CREATE TABLE narrator_tool_outputs (tool_call_id TEXT PRIMARY KEY, output_json TEXT);
		CREATE TABLE api_requests (id TEXT PRIMARY KEY, narrator_id TEXT, raw_dump_json TEXT);
	`);
	spyOn(connection, "getDbPath").mockReturnValue(dbPath);
});
afterEach(async () => {
	mock.restore();
	await pool.shutdownDbWorkerPool();
	sqlite.close();
	if (savedWorkerSetting === undefined) delete process.env.NARRAFORK_DB_WORKER;
	else process.env.NARRAFORK_DB_WORKER = savedWorkerSetting;
});
afterAll(() => {
	mock.module("../../db", () => realDbModule);
	for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("tool payload cleanup read workers", () => {
	for (const failure of [
		new Error("spawn failed"),
		new Error("worker crashed"),
		new Error("worker timed out"),
		new pool.WorkersUnavailableError("disabled"),
	]) {
		test(`rejects rather than scanning on the main thread: ${failure.message}`, async () => {
			const main = forbidMainThreadPayloadReads();
			spyOn(pool, "runReadTask").mockRejectedValue(failure);
			const error = await databaseCleanupService
				.previewCleanup("toolCallPayloads")
				.catch((error: unknown) => error);
			expect(error).toBe(failure);
			expect(main).not.toHaveBeenCalled();
		});
	}
});

describe("session cleanup read workers", () => {
	test("preview plans on the worker and honors running terminals without inline scans", async () => {
		sqlite.transaction(() => {
			for (let i = 0; i < 258; i++) seedNarrator(`session-${String(i).padStart(3, "0")}`);
			sqlite.run("INSERT INTO terminals VALUES ('live', 'session-257', 'running')");
		})();
		const prepare = spyOn(sqlite, "prepare").mockImplementation(() => {
			throw new Error("unexpected inline cleanup context read");
		});
		const preview = await databaseCleanupService.previewCleanup("archivedSessions");
		expect(preview.counts.sessions).toBe(257);
		expect(preview.blockedCount).toBe(1);
		expect(prepare).not.toHaveBeenCalled();
	}, 30_000);

	test("a large installation still gets its preview and storage breakdown", async () => {
		// Past both former context caps (50,000 rows, 8 MiB of rows), which failed the preview and
		// the whole database category with "Database cleanup context exceeds its budget".
		const total = 50_001;
		const title = "t".repeat(200);
		sqlite.transaction(() => {
			const insert = sqlite.prepare(
				`INSERT INTO narrators (id, title, status, created_at, updated_at)
				VALUES (?, ?, 'archived', ?, ?)`,
			);
			for (let i = 0; i < total; i++) insert.run(`session-${i}`, title, old, old);
			sqlite.run("INSERT INTO terminals VALUES ('live', 'session-0', 'running')");
		})();
		forbidMainThreadPayloadReads();

		const preview = await databaseCleanupService.previewCleanup("archivedSessions");
		expect(preview.counts.sessions).toBe(total - 1);
		expect(preview.counts.narrators).toBe(total - 1);
		expect(preview.oldestAt).toBe(old);
		expect(preview.samples).toHaveLength(10);
		expect(preview.blockedCount).toBe(1);
		expect(preview.blocked).toEqual([
			expect.objectContaining({ narratorId: "session-0", reasonCode: "runningTerminal" }),
		]);
		expect(preview.warningCodes).toEqual(["deletesUsageHistory"]);
		expect(preview.approxBytes).toBeGreaterThan((total - 1) * title.length);

		sqlite.exec("ALTER TABLE api_requests DROP COLUMN raw_dump_json");
		const { cleanupCandidates } = await databaseCleanupService.scanDatabaseBreakdown();
		expect(cleanupCandidates.archivedSessions).toMatchObject({
			count: total - 1,
			blockedCount: 1,
			oldestAt: old,
		});
		expect(cleanupCandidates.archivedSessions.approxBytes).toBeGreaterThan(total * title.length);
		expect(cleanupCandidates.staleSessions).toMatchObject({ count: 0, retentionDays: 90 });
	}, 60_000);

	test("a preview without statistics answers with the plan and measures nothing", async () => {
		seedNarrator("root");
		seedNarrator("child", "archived", "root");
		const shared = spyOn(pool, "runReadTask");
		const preview = await databaseCleanupService.previewCleanup("archivedSessions", {
			statistics: false,
		});
		expect(preview.counts).toMatchObject({ sessions: 1, narrators: 2, descendantNarrators: 1 });
		// Not measured on request is not a failure to measure.
		expect(preview.warningCodes).toEqual(["deletesUsageHistory"]);
		expect(shared.mock.calls.map(([, params]) => params.kind)).toEqual(["databaseCleanupPlan"]);
	}, 30_000);

	test("cancelled preview skips both context and statistics reads", async () => {
		const mainReads = spyOn(sqlite, "prepare");
		const shared = spyOn(pool, "runReadTask");
		const ephemeral = spyOn(pool, "runEphemeralReadTask");
		const controller = new AbortController();
		controller.abort();
		await expect(
			databaseCleanupService.previewCleanup("archivedSessions", { signal: controller.signal }),
		).rejects.toThrow();
		expect(shared.mock.calls.map(([, params]) => params.kind)).toEqual(["databaseCleanupPlan"]);
		expect(ephemeral).not.toHaveBeenCalled();
		expect(mainReads).not.toHaveBeenCalled();
	});

	test("worker measures counts, legacy dump bytes and samples without main-thread payload reads", async () => {
		seedNarrator("root");
		seedNarrator("child", "archived", "root");
		seedNarrator("survivor", "running");
		sqlite.exec(`INSERT INTO narrator_messages VALUES ('owned', 'root', 'hello'), ('shared', 'root', 'shared');
			INSERT INTO narrator_message_refs VALUES ('root', 'owned'), ('root', 'shared'), ('survivor', 'shared');
			INSERT INTO narrator_tool_calls VALUES ('tc', 'child', '{}', 'output', '${old}', 0, 'Bash')`);
		const raw = "x".repeat(256 * 1024);
		sqlite.prepare("INSERT INTO api_requests VALUES ('request', 'root', ?)").run(raw);
		forbidMainThreadPayloadReads();
		const preview = await databaseCleanupService.previewCleanup("archivedSessions");
		expect(preview.counts).toEqual({
			sessions: 1,
			narrators: 2,
			descendantNarrators: 1,
			messages: 1,
			toolCalls: 1,
			apiRequests: 1,
		});
		expect(preview.approxBytes).toBeGreaterThan(raw.length);
		expect(preview.samples).toHaveLength(1);
		expect(preview.samples[0].approxBytes).toBe(preview.approxBytes);
		expect(preview.warningCodes).toEqual(["deletesUsageHistory"]);
	}, 30_000);

	test("stale preview retains total counts but caps worker samples at ten", async () => {
		for (let i = 0; i < 12; i++) seedNarrator(`stale-${i}`, "idle");
		forbidMainThreadPayloadReads();
		const preview = await databaseCleanupService.previewCleanup("staleSessions", {
			sampleLimit: 100,
		});
		expect(preview.counts.sessions).toBe(12);
		expect(preview.counts.narrators).toBe(12);
		expect(preview.samples).toHaveLength(10);
		expect(preview.samples.every((sample) => sample.approxBytes > 0)).toBe(true);
	}, 30_000);

	test("disabled shared pool still measures on an ephemeral worker", async () => {
		seedNarrator("archived");
		process.env.NARRAFORK_DB_WORKER = "off";
		forbidMainThreadPayloadReads();
		const preview = await databaseCleanupService.previewCleanup("archivedSessions");
		expect(preview.counts.narrators).toBe(1);
		expect(preview.approxBytes).toBeGreaterThan(0);
	}, 30_000);

	test("worker rejects more than ten sample groups instead of expanding scan work", async () => {
		await expect(
			pool.runReadTask(dbPath, {
				kind: "storageScanSessionPreview",
				narratorIds: [],
				sampleNarratorIds: Array.from({ length: 11 }, () => []),
				relations: [],
			}),
		).rejects.toThrow("sample limit exceeded");
	}, 30_000);

	test("budget accepts exact bounds without mutating or truncating input", () => {
		const params: StorageScanSessionPreviewParams = {
			kind: "storageScanSessionPreview",
			narratorIds: Array.from({ length: SESSION_PREVIEW_MAX_ID_ENTRIES / 2 }, () =>
				"n".repeat(SESSION_PREVIEW_MAX_ID_LENGTH),
			),
			sampleNarratorIds: [
				Array.from({ length: SESSION_PREVIEW_MAX_ID_ENTRIES / 2 }, () => "sample"),
			],
			relations: Array.from({ length: SESSION_PREVIEW_MAX_RELATIONS }, () => ({
				tableName: "t".repeat(SESSION_PREVIEW_MAX_RELATION_FIELD_LENGTH),
				alias: "a".repeat(SESSION_PREVIEW_MAX_RELATION_FIELD_LENGTH),
				narratorColumn: "c".repeat(SESSION_PREVIEW_MAX_RELATION_FIELD_LENGTH),
			})),
		};
		const before = JSON.stringify(params);
		expect(() => assertSessionPreviewBudget(params)).not.toThrow();
		expect(JSON.stringify(params)).toBe(before);
	});

	const overBudgetCases: Array<{
		name: string;
		partial: Partial<StorageScanSessionPreviewParams>;
		error: string;
	}> = [
		{
			name: "total ids",
			partial: { narratorIds: Array(SESSION_PREVIEW_MAX_ID_ENTRIES + 1).fill("n") },
			error: "id entry limit exceeded",
		},
		{
			name: "one sample id list",
			partial: { sampleNarratorIds: [Array(SESSION_PREVIEW_MAX_ID_ENTRIES + 1).fill("n")] },
			error: "id entry limit exceeded",
		},
		{
			name: "combined total and sample ids",
			partial: {
				narratorIds: Array(SESSION_PREVIEW_MAX_ID_ENTRIES).fill("n"),
				sampleNarratorIds: [["n"]],
			},
			error: "id entry limit exceeded",
		},
		{
			name: "id length",
			partial: { narratorIds: ["n".repeat(SESSION_PREVIEW_MAX_ID_LENGTH + 1)] },
			error: "id length limit exceeded",
		},
		{
			name: "sample id length",
			partial: { sampleNarratorIds: [["n".repeat(SESSION_PREVIEW_MAX_ID_LENGTH + 1)]] },
			error: "id length limit exceeded",
		},
		{
			name: "relation count",
			partial: {
				relations: Array.from({ length: SESSION_PREVIEW_MAX_RELATIONS + 1 }, () => ({
					tableName: "narrators",
					alias: "n",
					narratorColumn: "id",
				})),
			},
			error: "relation or id list limit exceeded",
		},
		...["tableName", "alias", "narratorColumn"].map((field) => ({
			name: `relation ${field} length`,
			partial: {
				relations: [
					{
						tableName: "narrators",
						alias: "n",
						narratorColumn: "id",
						[field]: "x".repeat(SESSION_PREVIEW_MAX_RELATION_FIELD_LENGTH + 1),
					},
				],
			},
			error: "relation field length limit exceeded",
		})),
	];
	for (const { name, partial, error } of overBudgetCases) {
		test(`worker rejects oversized ${name} before opening the database`, async () => {
			const params: StorageScanSessionPreviewParams = {
				kind: "storageScanSessionPreview",
				narratorIds: [],
				sampleNarratorIds: [],
				relations: [],
				...partial,
			};
			expect(() => assertSessionPreviewBudget(params)).toThrow(error);
			await expect(pool.runReadTask(join(home, "must-not-open.db"), params)).rejects.toMatchObject({
				code: "DATABASE_CLEANUP_PREVIEW_BUDGET_EXCEEDED",
				message: `Session cleanup preview ${error}`,
			});
		}, 30_000);
	}

	function spyOnMaintenance(): void {
		spyOn(realDbModule.databaseMaintenance, "checkpoint").mockReturnValue(supported({ ok: true }));
		spyOn(realDbModule.databaseMaintenance, "refreshPlannerStatistics").mockReturnValue(
			supported({ ok: true }),
		);
	}

	test("over-budget plan skips worker statistics but still previews and deletes", async () => {
		seedNarrator("n".repeat(SESSION_PREVIEW_MAX_ID_LENGTH + 1));
		forbidMainThreadPayloadReads();
		spyOnMaintenance();
		const shared = spyOn(pool, "runReadTask");
		const ephemeral = spyOn(pool, "runEphemeralReadTask");
		const remove = spyOn(narratorService, "remove").mockResolvedValue(undefined);
		const preview = await databaseCleanupService.previewCleanup("archivedSessions");
		expect(preview.counts.sessions).toBe(1);
		expect(preview.counts.narrators).toBe(1);
		expect(preview.approxBytes).toBe(0);
		expect(preview.warningCodes).toEqual(["deletesUsageHistory", "statisticsUnavailable"]);
		const result = await databaseCleanupService.executeCleanup("archivedSessions");
		expect(result.changed).toBe(true);
		expect(result.warningCodes).toContain("statisticsUnavailable");
		expect(remove).toHaveBeenCalledTimes(1);
		expect(shared.mock.calls.map(([, params]) => params.kind)).toEqual(["databaseCleanupPlan"]);
		expect(ephemeral).not.toHaveBeenCalled();
	});

	test("both workers unavailable degrades preview statistics and never scans synchronously", async () => {
		seedNarrator("archived");
		const mainReads = forbidMainThreadPayloadReads();
		const run = pool.runReadTask;
		spyOn(pool, "runReadTask").mockImplementation((...args) =>
			args[1].kind === "databaseCleanupPlan"
				? run(...args)
				: Promise.reject(new pool.WorkersUnavailableError("disabled")),
		);
		const ephemeral = spyOn(pool, "runEphemeralReadTask").mockRejectedValue(
			new Error("spawn failed"),
		);
		const preview = await databaseCleanupService.previewCleanup("archivedSessions");
		expect(preview.counts.sessions).toBe(1);
		expect(preview.warningCodes).toContain("statisticsUnavailable");
		expect(ephemeral).toHaveBeenCalledTimes(1);
		expect(mainReads.mock.calls.every(([sql]) => !/\bSUM\b/i.test(sql))).toBe(true);
	});

	test("storage candidate failure is explicit even when the object scan succeeds", async () => {
		seedNarrator("archived");
		forbidMainThreadPayloadReads();
		spyOn(pool, "runReadTask").mockRejectedValue(new pool.WorkersUnavailableError("disabled"));
		spyOn(pool, "runEphemeralReadTask").mockRejectedValue(new Error("spawn failed"));
		const objects = spyOn(scanRunner, "runParallelObjectStorageScan").mockResolvedValue({
			executedOn: "workers",
			workerCount: 1,
			durationMs: 0,
			pageSize: 4096,
			pageCount: 1,
			freelistBytes: 0,
			objectBytes: 4096,
			scanMode: "approximate",
			categories: [],
			topTables: [],
			readFailures: { tableCount: 0, tableNames: [] },
		});
		await expect(databaseCleanupService.scanDatabaseBreakdown()).rejects.toMatchObject({
			statusCode: 503,
			code: "DATABASE_CLEANUP_WORKERS_UNAVAILABLE",
		});
		expect(objects).toHaveBeenCalledTimes(1);
	});

	test("cleanup watchdog does not restart the payload scan and preview still degrades", async () => {
		seedNarrator("archived");
		forbidMainThreadPayloadReads();
		const run = pool.runReadTask;
		const read = spyOn(pool, "runReadTask").mockImplementation((...args) =>
			args[1].kind === "databaseCleanupPlan"
				? run(...args)
				: Promise.reject(new pool.DbReadTaskTimeoutError("cleanup read timed out")),
		);
		const ephemeral = spyOn(pool, "runEphemeralReadTask");
		const preview = await databaseCleanupService.previewCleanup("archivedSessions");
		expect(preview.warningCodes).toContain("statisticsUnavailable");
		expect(preview.counts.sessions).toBe(1);
		expect(read.mock.calls.map(([, params]) => params.kind)).toEqual([
			"databaseCleanupPlan",
			"storageScanSessionPreview",
		]);
		expect(ephemeral).not.toHaveBeenCalled();
	});

	test("storage summary and unavailable-worker fallback share the object scan deadline", async () => {
		seedNarrator("archived");
		// Use today's request schema here; the legacy dump-presence metadata probe is unrelated.
		sqlite.exec("ALTER TABLE api_requests DROP COLUMN raw_dump_json");
		forbidMainThreadPayloadReads();
		let now = 1000;
		spyOn(Date, "now").mockImplementation(() => now);
		const read = spyOn(pool, "runReadTask").mockImplementation(() => {
			now += 40_000;
			return Promise.reject(new pool.WorkersUnavailableError("disabled"));
		});
		const ephemeral = spyOn(pool, "runEphemeralReadTask").mockResolvedValue({
			archivedSessions: { count: 0, approxBytes: 0, blockedCount: 0, oldestAt: null },
			staleSessions: { count: 0, approxBytes: 0, blockedCount: 0, oldestAt: null },
			toolCalls: { count: 0, approxBytes: 0, oldestAt: null },
		});
		const objects = spyOn(scanRunner, "runParallelObjectStorageScan").mockResolvedValue({
			executedOn: "workers",
			workerCount: 1,
			durationMs: 0,
			pageSize: 4096,
			pageCount: 1,
			freelistBytes: 0,
			objectBytes: 4096,
			scanMode: "dbstat",
			categories: [],
			topTables: [],
			readFailures: { tableCount: 0, tableNames: [] },
		});
		await databaseCleanupService.scanDatabaseBreakdown();
		expect(read.mock.calls.map(([, , options]) => options?.timeoutMs)).toEqual([300_000]);
		expect(ephemeral.mock.calls[0][2]?.timeoutMs).toBe(260_000);
		expect(objects.mock.calls[0][0].budgetMs).toBe(260_000);
	});

	test("object scan failure cancels the concurrent cleanup statistics worker", async () => {
		seedNarrator("archived");
		forbidMainThreadPayloadReads();
		let cleanupSignal: AbortSignal | undefined;
		spyOn(pool, "runReadTask").mockImplementation((_path, _params, options) => {
			cleanupSignal = options?.signal;
			return new Promise<never>((_resolve, reject) => {
				cleanupSignal?.addEventListener("abort", () => reject(new Error("aborted")), {
					once: true,
				});
			});
		});
		const ephemeral = spyOn(pool, "runEphemeralReadTask");
		const error = new pool.DbReadTaskTimeoutError("object scan timed out");
		spyOn(scanRunner, "runParallelObjectStorageScan").mockRejectedValue(error);
		await expect(databaseCleanupService.scanDatabaseBreakdown()).rejects.toBe(error);
		expect(cleanupSignal?.aborted).toBe(true);
		expect(ephemeral).not.toHaveBeenCalled();
	});

	test("cleanup statistics failure cancels the concurrent object scan", async () => {
		seedNarrator("archived");
		forbidMainThreadPayloadReads();
		spyOn(pool, "runReadTask").mockRejectedValue(new pool.WorkersUnavailableError("disabled"));
		spyOn(pool, "runEphemeralReadTask").mockRejectedValue(new Error("spawn failed"));
		let objectSignal: AbortSignal | undefined;
		spyOn(scanRunner, "runParallelObjectStorageScan").mockImplementation((options) => {
			objectSignal = options.signal;
			return new Promise<never>((_resolve, reject) => {
				objectSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		});
		await expect(databaseCleanupService.scanDatabaseBreakdown()).rejects.toMatchObject({
			code: "DATABASE_CLEANUP_WORKERS_UNAVAILABLE",
		});
		expect(objectSignal?.aborted).toBe(true);
	});

	test("cleanup waits for the worker re-preview before removing a root", async () => {
		seedNarrator("archived");
		forbidMainThreadPayloadReads();
		const remove = spyOn(narratorService, "remove").mockResolvedValue(undefined);
		spyOnMaintenance();
		const run = pool.runReadTask;
		let release!: () => void;
		let started!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ready = new Promise<void>((resolve) => {
			started = resolve;
		});
		spyOn(pool, "runReadTask").mockImplementation(async (...args) => {
			started();
			await gate;
			return run(...args);
		});
		const cleanup = databaseCleanupService.executeCleanup("archivedSessions");
		await ready;
		expect(remove).not.toHaveBeenCalled();
		release();
		const result = await cleanup;
		expect(result.counts.narrators).toBe(1);
		expect(result.changed).toBe(true);
		expect(result.samples).toEqual([]);
		expect(remove).toHaveBeenCalledWith("archived");
	}, 30_000);

	for (const change of ["resumed", "new-descendant", "running-terminal", "recent-activity"]) {
		test(`cleanup revalidates eligibility after worker measurement: ${change}`, async () => {
			const target = change === "recent-activity" ? "staleSessions" : "archivedSessions";
			seedNarrator("root", target === "staleSessions" ? "idle" : "archived");
			forbidMainThreadPayloadReads();
			const remove = spyOn(narratorService, "remove").mockResolvedValue(undefined);
			const run = pool.runReadTask;
			spyOn(pool, "runReadTask").mockImplementation(
				async <T>(...args: Parameters<typeof run>): Promise<T> => {
					const result = await run<T>(...args);
					// The scan observed the old plan, but the main thread stayed available for changes.
					if (change === "resumed") {
						sqlite.run("UPDATE narrators SET status='running' WHERE id='root'");
					} else if (change === "new-descendant") {
						seedNarrator("new-child", "archived", "root");
					} else if (change === "running-terminal") {
						sqlite.run("INSERT INTO terminals VALUES ('terminal', 'root', 'running')");
					} else {
						sqlite
							.prepare("UPDATE narrators SET last_message_at=? WHERE id='root'")
							.run(new Date().toISOString());
					}
					return result;
				},
			);
			const result = await databaseCleanupService.executeCleanup(target);
			expect(result.skippedSessions).toBe(1);
			expect(result.changed).toBe(false);
			expect(remove).not.toHaveBeenCalled();
			expect(sqlite.prepare("SELECT id FROM narrators WHERE id='root'").get()).toEqual({
				id: "root",
			});
		}, 30_000);
	}

	test("cleanup still deletes when statistics workers fail", async () => {
		seedNarrator("archived");
		forbidMainThreadPayloadReads();
		spyOnMaintenance();
		const remove = spyOn(narratorService, "remove").mockResolvedValue(undefined);
		spyOn(pool, "runReadTask").mockRejectedValue(new pool.WorkersUnavailableError("disabled"));
		spyOn(pool, "runEphemeralReadTask").mockRejectedValue(new Error("spawn failed"));
		const result = await databaseCleanupService.executeCleanup("archivedSessions");
		expect(result.changed).toBe(true);
		expect(result.warningCodes).toContain("statisticsUnavailable");
		expect(remove).toHaveBeenCalledWith("archived");
	});

	test("cleanup re-checks each root right before removing it", async () => {
		seedNarrator("first");
		seedNarrator("second");
		forbidMainThreadPayloadReads();
		spyOnMaintenance();
		const removed: string[] = [];
		spyOn(narratorService, "remove").mockImplementation(async (id: string) => {
			removed.push(id);
			// While the first removal awaits, the second session is resumed.
			sqlite.run("UPDATE narrators SET status='running' WHERE id='second'");
		});
		const result = await databaseCleanupService.executeCleanup("archivedSessions");
		expect(removed).toEqual(["first"]);
		expect(result.skippedSessions).toBe(1);
		expect(result.changed).toBe(true);
	}, 30_000);

	test("stopping a cleanup keeps the sessions it has not reached and reports progress", async () => {
		for (const id of ["a", "b", "c"]) seedNarrator(id);
		spyOnMaintenance();
		const controller = new AbortController();
		const removed: string[] = [];
		spyOn(narratorService, "remove").mockImplementation(async (id: string) => {
			removed.push(id);
			if (removed.length === 2) controller.abort();
		});
		const progress: Array<{ done: number; total: number }> = [];
		const measure = spyOn(pool, "runReadTask");
		const result = await databaseCleanupService.executeCleanup("archivedSessions", {
			statistics: false,
			signal: controller.signal,
			onProgress: ({ done, total }) => progress.push({ done, total }),
		});
		expect(removed).toEqual(["a", "b"]);
		expect(result.changed).toBe(true);
		expect(progress).toEqual([
			{ done: 0, total: 3 },
			{ done: 1, total: 3 },
			{ done: 2, total: 3 },
		]);
		expect(measure).not.toHaveBeenCalled();
	});

	test("stale preview caps blocked samples like narrator samples", async () => {
		for (let i = 0; i < 12; i++) seedNarrator(`busy-${i}`, "running");
		const preview = await databaseCleanupService.previewCleanup("staleSessions", {
			sampleLimit: 25,
		});
		expect(preview.blockedCount).toBe(0);
		for (let i = 0; i < 12; i++) {
			sqlite.run("INSERT INTO terminals VALUES (?, ?, 'running')", [`t-${i}`, `idle-${i}`]);
			seedNarrator(`idle-${i}`, "idle");
		}
		const blocked = await databaseCleanupService.previewCleanup("staleSessions", {
			sampleLimit: 25,
		});
		expect(blocked.blockedCount).toBe(12);
		expect(blocked.blocked).toHaveLength(10);
	}, 30_000);

	test("clears retained legacy request dumps in batches and reports them gone", async () => {
		spyOnMaintenance();
		const insert = sqlite.prepare("INSERT INTO api_requests VALUES (?, NULL, ?)");
		for (let i = 0; i < 70; i++) insert.run(`dump-${i}`, i % 7 === 0 ? null : "x".repeat(1024));
		const result = await databaseCleanupService.clearLegacyRequestDumps();
		expect(result.cleared).toBe(60);
		expect(result.restartRequired).toBe(true);
		expect(
			sqlite.prepare("SELECT 1 FROM api_requests WHERE raw_dump_json IS NOT NULL").get(),
		).toBeNull();
		expect(sqlite.prepare("SELECT COUNT(*) AS n FROM api_requests").get()).toEqual({ n: 70 });
	}, 30_000);

	test("pool shutdown does not start an ephemeral reader during maintenance", async () => {
		seedNarrator("archived");
		forbidMainThreadPayloadReads();
		spyOn(pool, "runReadTask").mockRejectedValue(new pool.WorkersUnavailableError("pool_shutdown"));
		const ephemeral = spyOn(pool, "runEphemeralReadTask");
		await expect(databaseCleanupService.previewCleanup("archivedSessions")).rejects.toThrow(
			"pool_shutdown",
		);
		expect(ephemeral).not.toHaveBeenCalled();
	});
});
