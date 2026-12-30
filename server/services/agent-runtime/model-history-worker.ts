// Never import db/index: this thread has only an independent read-only connection.

import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { SQL } from "bun";
import { safeSqliteCode, workerFailureDetails } from "../../lib/db-worker/failure";
import { RUNTIME_BUILD_ID } from "../../lib/runtime-target";
import type { ConnectionClosedMessage } from "../../lib/worker-runtime/close-connection";
import { type ModelHistoryManifest, queryModelHistoryDelta } from "./model-history-delta";
import {
	type ModelHistoryCounters,
	type ModelHistoryQueryOptions,
	postgresHistorySql,
	queryModelHistory,
	sqliteHistoryQuery,
} from "./model-history-query";
import {
	type ModelHistorySignature,
	readPostgresModelHistorySignature,
	readSqliteModelHistorySignature,
} from "./model-history-revision";
import { MODEL_HISTORY_REVISION_CONTRACT } from "./model-history-revision-sql";

declare const self: Worker;

type Request = Omit<ModelHistoryQueryOptions, "signal"> & {
	previous?: ModelHistoryManifest;
	previousCatalogIdentity?: string;
} & (
		| { backend: "sqlite"; path: string; cancelled?: Int32Array }
		| { backend: "postgres"; url: string }
	);
/**
 * The pool reuses this thread for later steps, so it keeps ONE read-only connection between
 * requests: the SQLite file (pinned to the inode it opened) or the PostgreSQL URL it last
 * served. A different path/URL/backend, a replaced database file, or any failed request
 * closes it; each request still runs in its own snapshot (BEGIN...COMMIT / READ ONLY tx).
 */
type CachedConnection =
	| { backend: "sqlite"; path: string; dev: number; ino: number; connection: Database }
	| { backend: "postgres"; url: string; sql: SQL };
let cached: CachedConnection | undefined;
async function dropConnection(): Promise<void> {
	const previous = cached;
	cached = undefined;
	try {
		if (previous?.backend === "sqlite") {
			if (previous.connection.inTransaction) previous.connection.run("ROLLBACK");
			previous.connection.close(true);
		} else if (previous) await previous.sql.close();
	} catch {
		/* a broken connection is discarded either way */
	}
}
async function sqliteConnection(path: string): Promise<Database> {
	// The identity check runs before every request: a restored/imported database replaces the
	// file, and a connection still bound to the old inode would serve stale history.
	let identity: { dev: number; ino: number } | undefined;
	try {
		identity = statSync(path);
	} catch {
		// Let SQLite report a missing/unreadable file itself (SQLITE_CANTOPEN), as before pooling.
	}
	if (
		identity &&
		cached?.backend === "sqlite" &&
		cached.path === path &&
		cached.dev === identity.dev &&
		cached.ino === identity.ino
	)
		return cached.connection;
	await dropConnection();
	const connection = new Database(path, { readonly: true });
	try {
		connection.run("PRAGMA busy_timeout = 50");
		connection.run("PRAGMA cache_size = -4096");
	} catch (error) {
		connection.close();
		throw error;
	}
	// Without an identity the connection is never matched again: the next request reopens.
	cached = {
		backend: "sqlite",
		path,
		dev: identity?.dev ?? -1,
		ino: identity?.ino ?? -1,
		connection,
	};
	return connection;
}
async function postgresConnection(url: string): Promise<SQL> {
	if (cached?.backend === "postgres" && cached.url === url) return cached.sql;
	await dropConnection();
	const sql = new SQL(url, { max: 1, connectTimeout: 2 });
	cached = { backend: "postgres", url, sql };
	return sql;
}

let acknowledge: (() => void) | undefined;
const sendPage = (message: unknown) =>
	new Promise<void>((resolve) => {
		acknowledge = resolve;
		postMessage(message);
	});
/**
 * SQLite pages go out without waiting for the parent's ack. The whole read runs inside one read
 * transaction (one WAL snapshot), and waiting on the main thread between pages kept that snapshot
 * open for as long as the main thread was busy — holding back every WAL checkpoint meanwhile.
 * Now the snapshot lasts only as long as the queries themselves. The parent keeps every page it
 * receives anyway, so not waiting changes when the pages arrive, not how much the parent holds;
 * the read stays bounded by MODEL_HISTORY_MAX_BYTES. Its acks still arrive and are ignored.
 */
const postPage = (message: unknown): Promise<void> => {
	postMessage(message);
	return Promise.resolve();
};
self.onmessage = async (event: MessageEvent<Request | { type: "ack" | "close" }>) => {
	const request = event.data;
	if ("type" in request) {
		if (request.type === "close") {
			// See lib/worker-runtime/close-connection.ts. A PostgreSQL connection just ends with us.
			if (cached?.backend === "sqlite") await dropConnection();
			postMessage({ closed: true } satisfies ConnectionClosedMessage);
			return;
		}
		acknowledge?.();
		acknowledge = undefined;
		return;
	}
	try {
		let completed:
			| {
					counters: ModelHistoryCounters;
					compactSeq?: number | null;
					signature?: ModelHistorySignature;
			  }
			| undefined;
		// The first read pins the transaction snapshot, so the signature labels exactly the rows
		// read after it. Writes landing meanwhile belong to the next snapshot, not to this one.
		const pin = (signature: ModelHistorySignature) => {
			if (request.previous && signature.catalogIdentity !== request.previousCatalogIdentity)
				throw new Error("Model history delta structure changed");
			return signature;
		};
		if (request.backend === "sqlite") {
			const connection = await sqliteConnection(request.path);
			connection.run("BEGIN");
			const signature = request.versioned
				? pin(readSqliteModelHistorySignature(connection, request.narratorId))
				: undefined;
			const query = sqliteHistoryQuery(connection);
			const options: ModelHistoryQueryOptions = {
				...request,
				signal: {
					throwIfAborted() {
						if (request.cancelled && Atomics.load(request.cancelled, 0))
							throw new Error("Model history preparation cancelled");
					},
				},
			};
			completed = {
				...(request.previous
					? await queryModelHistoryDelta(query, options, request.previous, postPage)
					: await queryModelHistory(
							query,
							options,
							(rows) => postPage({ type: "page", rows }),
							(rows) => postPage({ type: "tools", rows }),
						)),
				signature,
			};
			connection.run("COMMIT");
		} else {
			const sql = await postgresConnection(request.url);
			completed = await sql.begin(async (tx) => {
				await tx.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
				const signature = request.versioned
					? pin(await readPostgresModelHistorySignature(tx, request.narratorId))
					: undefined;
				const query = async <T>(statement: string, parameters: unknown[] = []) =>
					(await tx.unsafe(postgresHistorySql(statement), parameters as string[])) as T[];
				return {
					...(request.previous
						? await queryModelHistoryDelta(query, request, request.previous, sendPage)
						: await queryModelHistory(
								query,
								request,
								(rows) => sendPage({ type: "page", rows }),
								(rows) => sendPage({ type: "tools", rows }),
							)),
					signature,
				};
			});
		}
		if (!completed) throw new Error("Model history worker did not complete");
		// The snapshot is committed; the connection stays open for this thread's next request.
		postMessage({
			type: "done",
			counters: completed.counters,
			compactSeq: completed.compactSeq,
			signature: completed.signature,
		});
	} catch (error) {
		// Never carry a connection (or an open snapshot) across a failed request. The parent also
		// retires this thread after any error, so this only matters until termination.
		await dropConnection();
		// PG driver errors may contain connection secrets. Only forward our fixed budget errors.
		const message = error instanceof Error ? error.message : "";
		const diagnostic = workerFailureDetails(error, false);
		postMessage({
			type: "error",
			code: request.backend === "sqlite" ? safeSqliteCode(error) : undefined,
			diagnostic: { errorType: diagnostic.errorType, code: diagnostic.code },
			message: message.startsWith("Model history")
				? message
				: "Model history read-only worker failed",
		});
	}
};

// Identity is embedded in this worker's code, never copied from the parent's request/environment.
// The contract is the one this code trusts; the parent refuses a thread that trusts another.
postMessage({
	type: "ready",
	buildId: RUNTIME_BUILD_ID,
	contract: MODEL_HISTORY_REVISION_CONTRACT,
});
