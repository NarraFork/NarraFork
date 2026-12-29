// This worker must never import db/index: no bootstrap, migrations or main-thread DB handle.
// db/connection is fine: it only opens a connection with the shared PRAGMAs.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { parentPort } from "node:worker_threads";
import { SQL } from "bun";
import { assertNotRealDatabaseInTests, openDatabase } from "../db/connection";
import { PREFIX_SNAPSHOT_STORE_DDL } from "../db/prefix-snapshot-store";
import { logger } from "../lib/logger";
import type { ConnectionClosedMessage } from "../lib/worker-runtime/close-connection";
import {
	PrefixSnapshotCollector,
	type PrefixSnapshotGcOptions,
} from "./narrator-prefix-snapshot-gc";
import { isPrefixToolsManifest, PREFIX_TOOLS_FORMAT } from "./narrator-prefix-snapshot-values";

/**
 * SQLite `path` is the main database: messages, blocks and asset rows (the GC's references).
 * With `storePath`, snapshot rows live in that separate file instead (see
 * db/prefix-snapshot-store.ts); without it they live in the main database's table.
 */
export type PrefixSnapshotBackend =
	{ backend: "sqlite"; path: string; storePath?: string } | { backend: "postgres"; url: string };
export type PrefixSnapshotOperation =
	| "putText"
	| "getText"
	| "putJson"
	| "getJson"
	| "putJsonBatch"
	| "getJsonBatch"
	| "touch"
	| "lease"
	| "collect"
	| "drainLegacy"
	| "importArchive";
export interface PrefixSnapshotRequest {
	action: "task";
	requestId: string;
	backend: PrefixSnapshotBackend;
	operation: PrefixSnapshotOperation;
	value: unknown;
	deadline: number;
}

/** `close`: finish the running task, close the connection and answer, then expect termination. */
export interface PrefixSnapshotControl {
	action: "ping" | "close";
}

const port = parentPort;
let sqlite: Database | undefined;
let postgres: SQL | undefined;
let collector: PrefixSnapshotCollector | undefined;
let backendIdentity: PrefixSnapshotBackend | undefined;
/**
 * Separate-store mode only: the main database's old snapshot table, read through the
 * read-only-by-convention `app` attachment. Rows found only there are copied into the store
 * on first use, and the maintenance drain moves the rest (the main thread deletes them).
 */
let legacyTable: string | undefined;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * This connection writes to the main NarraFork database, so it comes from `openDatabase()`
 * like every other writable main-DB handle (see db/connection.ts), keeping the shared PRAGMAs
 * and the test-database guard. It used to be a bare `new Database()`, which left
 * `synchronous` at SQLite's default FULL: every GC delete / touch / put then fsynced the WAL
 * while still holding the write lock. A main-thread store transaction that had already read
 * (a deferred reader upgrading to a writer, which SQLite does not let wait in the busy
 * handler) hit that window and failed with "database is locked".
 * Only the lock wait and page cache are tuned down for this background connection.
 */
export function openPrefixSnapshotSqlite(path: string): Database {
	// openDatabase creates a missing file; this worker never should (the old `create: false`).
	if (!existsSync(path)) throw new Error("Prefix snapshot database is missing");
	const db = openDatabase(path);
	db.run("PRAGMA busy_timeout = 50");
	db.run("PRAGMA cache_size = -4096");
	return db;
}

/**
 * Separate-store mode: the connection's own (main) database is the snapshot file, and the main
 * NarraFork database is attached as `app` for the GC's reference scans. Unqualified table names
 * resolve to the store first, so every write in this worker lands in the store file; nothing
 * here writes an `app.` table.
 *
 * Only autocommit statements run on this connection. `BEGIN IMMEDIATE`, including a
 * `db.transaction()` that runs as immediate, takes the write lock on every attached database,
 * the main one included, which is exactly the contention this file split removes.
 */
export function openPrefixSnapshotStoreSqlite(storePath: string, mainPath: string): Database {
	if (!existsSync(mainPath)) throw new Error("Prefix snapshot database is missing");
	// The attachment bypasses openDatabase, so apply its real-database test guard here.
	assertNotRealDatabaseInTests(mainPath);
	// The store file itself is created on first use.
	const db = openDatabase(storePath);
	// Every commit here is synced before the worker reports it. The main database's references
	// (new messages, and the drain's delete of the old rows) are committed only after that
	// report, and the two files are not checkpointed in order: with NORMAL a power loss could
	// keep the main database's change and lose the store row it depends on.
	db.run("PRAGMA synchronous = FULL");
	db.run("PRAGMA busy_timeout = 50");
	db.run("PRAGMA cache_size = -4096");
	db.run(PREFIX_SNAPSHOT_STORE_DDL);
	db.run("ATTACH DATABASE ? AS app", [mainPath]);
	return db;
}

/** A write statement taking longer than this is logged: it held the database write lock. */
const SLOW_WRITE_MS = 25;
const WRITE_STATEMENT = /^\s*(INSERT|UPDATE|DELETE)\b(?:\s+INTO|\s+FROM)?\s+(\w+)/i;

async function connect(request: PrefixSnapshotRequest): Promise<void> {
	if (
		backendIdentity &&
		(backendIdentity.backend !== request.backend.backend ||
			(backendIdentity.backend === "sqlite" &&
				request.backend.backend === "sqlite" &&
				(backendIdentity.path !== request.backend.path ||
					backendIdentity.storePath !== request.backend.storePath)) ||
			(backendIdentity.backend === "postgres" &&
				request.backend.backend === "postgres" &&
				backendIdentity.url !== request.backend.url))
	)
		throw new Error("Prefix snapshot database identity changed");
	backendIdentity ??= { ...request.backend };
	if (request.backend.backend === "sqlite") {
		if (sqlite) return;
		if (!request.backend.path || request.backend.path === ":memory:")
			throw new Error("Prefix snapshots require a file-backed SQLite database");
		if (request.backend.storePath) {
			if (request.backend.storePath === request.backend.path)
				throw new Error("Prefix snapshot store must be a separate file");
			sqlite = openPrefixSnapshotStoreSqlite(request.backend.storePath, request.backend.path);
			const legacy = sqlite
				.query(
					"SELECT 1 AS present FROM app.sqlite_master WHERE type = 'table' AND name = 'narrator_text_snapshots'",
				)
				.get();
			legacyTable = legacy ? "app.narrator_text_snapshots" : undefined;
		} else sqlite = openPrefixSnapshotSqlite(request.backend.path);
	} else if (!postgres) {
		postgres = new SQL(request.backend.url, { max: 1, connectTimeout: 5 });
		await postgres.unsafe("SET statement_timeout = '110s'");
		await postgres.unsafe("SET lock_timeout = '250ms'");
	}
}

async function query<T>(statement: string, parameters: Array<string | number>): Promise<T[]> {
	if (sqlite) {
		const started = performance.now();
		const rows = sqlite.query(statement).all(...parameters) as T[];
		const elapsedMs = performance.now() - started;
		if (elapsedMs > SLOW_WRITE_MS) {
			// Autocommit: the statement's duration is how long the main connection was locked
			// out (plus any time it waited for the lock itself, up to busy_timeout).
			const write = WRITE_STATEMENT.exec(statement);
			if (write) {
				try {
					logger.warn("Prefix snapshot write held the database write lock", {
						statement: `${write[1].toUpperCase()} ${write[2]}`,
						elapsedMs: Math.round(elapsedMs),
						rows: rows.length,
					});
				} catch {
					// Logging a completed write must not turn it into a failed/replayed operation.
				}
			}
		}
		return rows;
	}
	if (!postgres) throw new Error("Prefix snapshot connection unavailable");
	let index = 0;
	return (await postgres.unsafe(
		statement.replace(/\?/g, () => `$${++index}`),
		parameters,
	)) as T[];
}

async function retry<T>(request: PrefixSnapshotRequest, action: () => Promise<T>): Promise<T> {
	let attempts = 0;
	while (Date.now() < request.deadline) {
		try {
			return await action();
		} catch (error) {
			const code = (error as { code?: string }).code;
			// BUSY_SNAPSHOT/RECOVERY read the same "database is locked" but carry a suffixed
			// code. Every statement here is autocommit, so a retry opens a fresh snapshot.
			if (!code?.startsWith("SQLITE_BUSY") && code !== "SQLITE_LOCKED" && code !== "55P03")
				throw error;
			await Bun.sleep(Math.min(250, 10 * 2 ** Math.min(attempts++, 5)));
		}
	}
	throw new Error("Prefix snapshot operation timed out");
}

const placeholders = (count: number) => Array.from({ length: count }, () => "?").join(",");

/**
 * Copy rows that exist only in the main database's old table into the store, keeping their
 * created_at. A no-op without a separate store. Called on a miss, so the hit path costs nothing.
 */
async function adoptLegacy(request: PrefixSnapshotRequest, hashes: string[]): Promise<void> {
	const legacy = legacyTable;
	if (!legacy) return;
	for (let start = 0; start < hashes.length; start += 64) {
		const chunk = hashes.slice(start, start + 64);
		await retry(request, () =>
			query(
				`INSERT INTO narrator_text_snapshots (sha256, text, byte_size, created_at) SELECT sha256, text, byte_size, created_at FROM ${legacy} WHERE sha256 IN (${placeholders(chunk.length)}) ON CONFLICT (sha256) DO NOTHING`,
				chunk,
			),
		);
	}
}

/** Bounded rows moved per drain slice; rows can be MiB each, copied inside SQLite. */
const DRAIN_LIMIT_MAX = 64;

async function execute(request: PrefixSnapshotRequest): Promise<unknown> {
	await connect(request);
	if (request.operation === "collect") {
		collector ??= new PrefixSnapshotCollector(query, { legacyTable });
		const current = collector;
		const result = await retry(request, () =>
			current.step(request.value as PrefixSnapshotGcOptions),
		);
		return result;
	}
	if (request.operation === "drainLegacy") {
		// Copy a slice of the main database's old rows into the store and report their hashes;
		// the main thread, which owns main-database writes, then deletes them there. Until the
		// old table is empty the collector sweeps nothing (see PrefixSnapshotCollector).
		const legacy = legacyTable;
		if (!legacy) return [];
		const limit = Math.max(1, Math.min(DRAIN_LIMIT_MAX, Number(request.value) || 1));
		const rows = await retry(request, () =>
			query<{ sha256: string }>(`SELECT sha256 FROM ${legacy} ORDER BY sha256 LIMIT ?`, [limit]),
		);
		const hashes = rows.map((row) => row.sha256);
		if (!hashes.length) return [];
		await retry(request, () =>
			query(
				`INSERT INTO narrator_text_snapshots (sha256, text, byte_size, created_at) SELECT sha256, text, byte_size, created_at FROM ${legacy} WHERE sha256 IN (${placeholders(hashes.length)}) ON CONFLICT (sha256) DO UPDATE SET created_at = MAX(narrator_text_snapshots.created_at, excluded.created_at)`,
				hashes,
			),
		);
		const copied = await retry(request, () =>
			query<{ sha256: string }>(
				`SELECT sha256 FROM narrator_text_snapshots WHERE sha256 IN (${placeholders(hashes.length)})`,
				hashes,
			),
		);
		return copied.map((row) => row.sha256);
	}
	if (request.operation === "importArchive") {
		// An export archive's snapshot rows, merged into this connection's own table. Every row
		// gets a fresh publication grace: the import writes references to them right after.
		if (!sqlite) throw new Error("Prefix snapshot import requires SQLite");
		const archive = request.value;
		if (typeof archive !== "string" || !archive || !existsSync(archive))
			throw new Error("Prefix snapshot import archive is missing");
		const db = sqlite;
		db.run("ATTACH DATABASE ? AS incoming", [archive]);
		try {
			const columns = (
				db.query("PRAGMA incoming.table_info(narrator_text_snapshots)").all() as Array<{
					name: string;
				}>
			).map((column) => column.name);
			if (!columns.includes("sha256")) return 0;
			const result = await retry(request, async () =>
				db
					.query(
						"INSERT INTO main.narrator_text_snapshots (sha256, text, byte_size, created_at) SELECT sha256, text, byte_size, ? FROM incoming.narrator_text_snapshots WHERE true ON CONFLICT (sha256) DO UPDATE SET created_at = MAX(narrator_text_snapshots.created_at, excluded.created_at)",
					)
					.run(new Date().toISOString()),
			);
			return Number(result.changes);
		} finally {
			db.run("DETACH DATABASE incoming");
		}
	}
	if (request.operation === "lease") {
		const roots = request.value as string[];
		const hashes = new Set(roots);
		for (const hash of roots) {
			const probe = () =>
				retry(request, () =>
					query<{ prefix: string }>(
						"SELECT substr(text, 1, 1) AS prefix FROM narrator_text_snapshots WHERE sha256 = ?",
						[hash],
					),
				);
			let rows = await probe();
			if (!rows[0] && legacyTable) {
				await adoptLegacy(request, [hash]);
				rows = await probe();
			}
			if (!rows[0]) throw new Error("Prefix snapshot publication target is missing");
			if (/^[{\s]$/.test(rows[0].prefix)) {
				const [content] = await retry(request, () =>
					query<{ text: string }>("SELECT text FROM narrator_text_snapshots WHERE sha256 = ?", [
						hash,
					]),
				);
				if (!content) throw new Error("Prefix snapshot publication target is missing");
				let manifest: unknown;
				try {
					manifest = JSON.parse(content.text);
				} catch {
					/* A text snapshot need not be JSON. */
				}
				if (
					manifest &&
					typeof manifest === "object" &&
					(manifest as { format?: unknown }).format === PREFIX_TOOLS_FORMAT
				) {
					if (!isPrefixToolsManifest(manifest))
						throw new Error("Prefix snapshot manifest is malformed");
					for (const child of manifest.definitions) hashes.add(child);
				}
			}
		}
		const all = [...hashes];
		for (let start = 0; start < all.length; start += 64) {
			const chunk = all.slice(start, start + 64);
			const touched = (await execute({
				...request,
				operation: "touch",
				value: chunk,
			})) as unknown[];
			if (touched.length !== chunk.length)
				throw new Error("Prefix snapshot publication child is missing");
		}
		return true;
	}
	if (request.operation === "touch") {
		const hashes = request.value as string[];
		if (!hashes.length) return [];
		const touch = (targets: string[]) =>
			retry(request, () =>
				query<{ sha256: string }>(
					`UPDATE narrator_text_snapshots SET created_at = ? WHERE sha256 IN (${placeholders(targets.length)}) RETURNING sha256`,
					[new Date().toISOString(), ...targets],
				),
			);
		const touched = await touch(hashes);
		if (touched.length === hashes.length || !legacyTable) return touched;
		const found = new Set(touched.map((row) => row.sha256));
		const missing = hashes.filter((hash) => !found.has(hash));
		await adoptLegacy(request, missing);
		return [...touched, ...(await touch(missing))];
	}
	if (request.operation === "putJsonBatch") {
		const values = request.value as unknown[];
		const entries = values.map((value) => {
			const text = JSON.stringify(value);
			if (typeof text !== "string") throw new Error("Prefix snapshot value is not JSON/text");
			return { text, hash: digest(text), byteSize: Buffer.byteLength(text) };
		});
		if (!entries.length) return [];
		const existing = await retry(request, () =>
			query<{ sha256: string }>(
				`SELECT sha256 FROM narrator_text_snapshots WHERE sha256 IN (${entries.map(() => "?").join(",")})`,
				entries.map((entry) => entry.hash),
			),
		);
		const present = new Set(existing.map((row) => row.sha256));
		const missing = entries.filter((entry) => !present.has(entry.hash));
		if (missing.length) {
			await retry(request, () =>
				query(
					`INSERT INTO narrator_text_snapshots (sha256, text, byte_size, created_at) VALUES ${missing.map(() => "(?, ?, ?, ?)").join(",")} ON CONFLICT (sha256) DO NOTHING`,
					missing.flatMap((entry) => [
						entry.hash,
						entry.text,
						entry.byteSize,
						new Date().toISOString(),
					]),
				),
			);
		}
		// Only rows that already existed need their publication grace renewed; a fresh insert
		// already carries the current time. One fewer write per put on the common path.
		if (present.size) await execute({ ...request, operation: "touch", value: [...present] });
		return entries.map(({ hash, byteSize }) => ({ hash, byteSize }));
	}
	if (request.operation === "getJsonBatch") {
		const hashes = request.value as string[];
		if (!hashes.length) return [];
		const readMetadata = () =>
			retry(request, () =>
				query<{ sha256: string; byte_size: number }>(
					`SELECT sha256, byte_size FROM narrator_text_snapshots WHERE sha256 IN (${placeholders(hashes.length)})`,
					hashes,
				),
			);
		let metadata = await readMetadata();
		if (metadata.length < new Set(hashes).size && legacyTable) {
			const found = new Set(metadata.map((row) => row.sha256));
			await adoptLegacy(
				request,
				hashes.filter((hash) => !found.has(hash)),
			);
			metadata = await readMetadata();
		}
		const sizes = new Map(metadata.map((row) => [row.sha256, Number(row.byte_size)]));
		const selected: string[] = [];
		let bytes = 0;
		for (const hash of hashes) {
			const size = sizes.get(hash);
			if (size === undefined) throw new Error("Prefix snapshot not found");
			if (selected.length && bytes + size > 512 * 1024) break;
			bytes += size;
			selected.push(hash);
		}
		const rows = await retry(request, () =>
			query<{ sha256: string; text: string; byte_size: number }>(
				`SELECT sha256, text, byte_size FROM narrator_text_snapshots WHERE sha256 IN (${selected.map(() => "?").join(",")})`,
				selected,
			),
		);
		const decoded = new Map<string, { json: unknown; byteSize: number }>();
		for (const row of rows) {
			if (digest(row.text) !== row.sha256 || Buffer.byteLength(row.text) !== Number(row.byte_size))
				throw new Error("Prefix snapshot integrity mismatch");
			decoded.set(row.sha256, { json: JSON.parse(row.text), byteSize: Number(row.byte_size) });
		}
		return selected.map((hash) => {
			const value = decoded.get(hash);
			if (!value) throw new Error("Prefix snapshot not found");
			return value;
		});
	}
	if (request.operation === "putText" || request.operation === "putJson") {
		const text = request.operation === "putJson" ? JSON.stringify(request.value) : request.value;
		if (typeof text !== "string") throw new Error("Prefix snapshot value is not JSON/text");
		const hash = digest(text);
		const byteSize = Buffer.byteLength(text);
		// A tiny existence probe prevents rebinding a multi-MiB value for a duplicate put.
		const existed = (
			await retry(request, () =>
				query("SELECT sha256 FROM narrator_text_snapshots WHERE sha256 = ?", [hash]),
			)
		).length;
		if (!existed) {
			await retry(request, () =>
				query(
					"INSERT INTO narrator_text_snapshots (sha256, text, byte_size, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (sha256) DO NOTHING",
					[hash, text, byteSize, new Date().toISOString()],
				),
			);
		}
		// created_at is also the durable publication-grace clock; content/hash never change.
		// A row inserted just now already carries the current time.
		if (existed) await execute({ ...request, operation: "touch", value: [hash] });
		return hash;
	}
	const hash = request.value;
	if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))
		throw new Error("Prefix snapshot hash is invalid");
	const read = () =>
		retry(request, () =>
			query<{ text: string; byte_size: number }>(
				"SELECT text, byte_size FROM narrator_text_snapshots WHERE sha256 = ?",
				[hash],
			),
		);
	let rows = await read();
	if (!rows[0] && legacyTable) {
		await adoptLegacy(request, [hash]);
		rows = await read();
	}
	if (!rows[0]) throw new Error("Prefix snapshot not found");
	const text = rows[0].text;
	if (digest(text) !== hash || Buffer.byteLength(text) !== Number(rows[0].byte_size))
		throw new Error("Prefix snapshot integrity mismatch");
	return request.operation === "getJson"
		? { json: JSON.parse(text), byteSize: Buffer.byteLength(text) }
		: text;
}

// The actor admits one task at a time. Reject a broken client rather than interleave PG awaits
// or run two collector slices against the same scratch tables.
let busy = false;
let closeRequested = false;

/** See lib/worker-runtime/close-connection.ts: ending with it open would lock the main database. */
function closeConnection(): void {
	try {
		sqlite?.close(true);
	} catch (error) {
		logger.warn("Prefix snapshot connection did not close", { error: String(error) });
	}
	sqlite = undefined;
	port?.postMessage({ closed: true } satisfies ConnectionClosedMessage);
}

port?.on("message", async (request: PrefixSnapshotRequest | PrefixSnapshotControl) => {
	if (request?.action === "ping") {
		port.postMessage({ ready: true });
		return;
	}
	if (request?.action === "close") {
		closeRequested = true;
		if (!busy) closeConnection();
		return;
	}
	if (closeRequested) return;
	if (!request || request.action !== "task" || typeof request.requestId !== "string") return;
	if (busy) {
		port.postMessage({ requestId: request.requestId, error: "Prefix snapshot actor is busy" });
		return;
	}
	busy = true;
	try {
		if (!Number.isFinite(request.deadline) || Date.now() >= request.deadline)
			throw new Error("Prefix snapshot operation timed out");
		port.postMessage({ requestId: request.requestId, value: await execute(request) });
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		// SQL/driver failures can contain credentials or snapshot text; do not forward them.
		port.postMessage({
			requestId: request.requestId,
			error: message.startsWith("Prefix snapshot") ? message : "Prefix snapshot worker failed",
		});
	} finally {
		busy = false;
		if (closeRequested) closeConnection();
	}
});
