/**
 * block-index-rewrite-worker.ts — the thread that runs the block index rewrite
 * (`block-index-rewrite-core.ts`) on its own connection to the main database, so its FTS5
 * writes and merges never run on the main thread. One step at a time, as `block-index-rewrite.ts`
 * asks; `stop` ends a running step at its next transaction boundary, then closes the connection.
 */

import type { Database } from "bun:sqlite";
import { parentPort } from "node:worker_threads";
import { openDatabase } from "../db/connection";
import type { ConnectionClosedMessage } from "../lib/worker-runtime/close-connection";
import {
	newRewritePacing,
	type RewritePacing,
	runBlockIndexRewriteStep,
} from "./block-index-rewrite-core";

export type BlockIndexRewriteWorkerRequest =
	| { action: "ping" }
	| { action: "init"; id: number; dbPath: string }
	| { action: "step"; id: number }
	| { action: "stop" };

export type BlockIndexRewriteWorkerResponse =
	{ id: number; ran: boolean } | { id: number; error: string };

let sqlite: Database | undefined;
let stepping = false;
let pacing: RewritePacing = newRewritePacing();
const stopping = new AbortController();

/** See lib/worker-runtime/close-connection.ts: ending with it open would lock the main database. */
function closeConnection(): void {
	try {
		sqlite?.close();
	} catch {
		// The thread ends next; nothing else can be done with it here.
	}
	sqlite = undefined;
	parentPort?.postMessage({ closed: true } satisfies ConnectionClosedMessage);
}

/** A pause between transactions that a `stop` cuts short. */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		if (stopping.signal.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			stopping.signal.removeEventListener("abort", done);
			resolve();
		}
		stopping.signal.addEventListener("abort", done, { once: true });
	});
}

parentPort?.on("message", async (message: BlockIndexRewriteWorkerRequest) => {
	if (message.action === "ping") {
		parentPort?.postMessage({ ready: true });
		return;
	}
	if (message.action === "stop") {
		stopping.abort();
		if (!stepping) closeConnection();
		return;
	}
	stepping = true;
	try {
		let ran = false;
		if (message.action === "init") {
			if (sqlite) throw new Error("Block index rewrite worker already initialized");
			sqlite = openDatabase(message.dbPath);
			// This connection waits briefly for the lock and backs off; the main thread does not
			// wait on it for longer than one of its short transactions.
			sqlite.run("PRAGMA busy_timeout = 50");
			pacing = newRewritePacing();
		} else if (!sqlite) throw new Error("Block index rewrite worker not initialized");
		else if (!stopping.signal.aborted)
			ran = await runBlockIndexRewriteStep(sqlite, pacing, { sleep, signal: stopping.signal });
		parentPort?.postMessage({ id: message.id, ran } satisfies BlockIndexRewriteWorkerResponse);
	} catch (error) {
		parentPort?.postMessage({
			id: message.id,
			error: error instanceof Error ? error.message : String(error),
		} satisfies BlockIndexRewriteWorkerResponse);
	} finally {
		stepping = false;
		if (stopping.signal.aborted) closeConnection();
	}
});
