/**
 * The background WAL checkpointer thread. It also refreshes the planner statistics when asked to
 * (`planner-statistics.ts`), between its polls.
 *
 * Never import db/index here: that would run the bootstrap (migrations, the clean-shutdown marker,
 * a second upkeep timer) inside this thread. db/connection is fine: it only opens a connection with
 * the shared PRAGMAs and the real-database test guard.
 *
 * The connection is writable because SQLite refuses to checkpoint from a read-only one, but
 * `query_only` is on except during a statistics refresh, whose only writes are `sqlite_stat1` rows.
 * Otherwise the only statements are `PRAGMA data_version` and `PRAGMA wal_checkpoint(PASSIVE)` (see
 * wal-checkpoint-loop.ts).
 */

import type { Database } from "bun:sqlite";
import { parentPort } from "node:worker_threads";
import { logger } from "../lib/logger";
import { openDatabase } from "./connection";
import { refreshPlannerStatistics } from "./planner-statistics";
import {
	createWalCheckpointLoop,
	type WalCheckpointLoop,
	type WalCheckpointOutcome,
} from "./wal-checkpoint-loop";
import type { FromWalCheckpointer, ToWalCheckpointer } from "./wal-checkpointer-protocol";

/** A checkpoint slower than this is worth a warning: it shows how much the main thread saved. */
const SLOW_CHECKPOINT_MS = 100;

const port = parentPort;
let connection: Database | undefined;
let poll: ReturnType<typeof setInterval> | undefined;
let checkpoints: { loop: WalCheckpointLoop; heartbeat: () => void } | undefined;
let refreshing = false;

function send(message: FromWalCheckpointer): void {
	port?.postMessage(message);
}

function report(outcome: WalCheckpointOutcome): void {
	const data = { operation: "wal_checkpoint(PASSIVE)", source: "background", ...outcome };
	if (!outcome.ok) logger.warn("Background WAL checkpoint failed", data);
	else if (outcome.durationMs >= SLOW_CHECKPOINT_MS)
		logger.warn("SQLite maintenance completed", data);
}

function start(message: Extract<ToWalCheckpointer, { type: "start" }>): void {
	if (connection) throw new Error("WAL checkpointer already started");
	connection = openDatabase(message.dbPath);
	// Checkpoints write no row; they only read the WAL index and copy frames back.
	connection.run("PRAGMA query_only = ON");
	connection.run("PRAGMA wal_autocheckpoint = 0");
	connection.run("PRAGMA busy_timeout = 50");
	connection.run("PRAGMA cache_size = -1024");
	connection.run("PRAGMA mmap_size = 0");
	const loop = createWalCheckpointLoop(connection, `${message.dbPath}-wal`, {
		intervalMs: message.intervalMs,
		growthBytes: message.growthBytes,
	});
	let count = 0;
	let lastHeartbeatAt = 0;
	const heartbeat = (outcome?: WalCheckpointOutcome) => {
		const now = Date.now();
		if (!outcome && now - lastHeartbeatAt < message.heartbeatMs) return;
		lastHeartbeatAt = now;
		send({
			type: "heartbeat",
			checkpoints: count,
			...(outcome ? { lastCheckpoint: outcome } : {}),
		});
	};
	checkpoints = { loop, heartbeat };
	const tick = () => {
		let outcome: WalCheckpointOutcome | null = null;
		try {
			outcome = loop.tick();
		} catch (error) {
			// data_version itself failed (the file is being swapped, the disk is gone). The parent's
			// fallback and restart policy own what happens next; this thread just keeps polling.
			logger.warn("Background WAL checkpoint poll failed", { error: String(error).slice(0, 500) });
		}
		if (outcome) {
			count++;
			report(outcome);
		}
		heartbeat(outcome ?? undefined);
	};
	tick();
	poll = setInterval(tick, message.pollMs);
}

/** One at a time: a request during a refresh is dropped, since that refresh covers it. */
async function refreshStatistics(source: string): Promise<void> {
	if (!connection || !checkpoints || refreshing) return;
	const { loop, heartbeat } = checkpoints;
	refreshing = true;
	connection.run("PRAGMA query_only = OFF");
	const outcome = await refreshPlannerStatistics(connection, {
		source,
		onProgress: () => heartbeat(),
	});
	connection.run("PRAGMA query_only = ON");
	refreshing = false;
	// `data_version` moves for other connections' commits only.
	if (outcome.analyzed > 0) loop.noteOwnWrites();
	send({ type: "statistics", outcome });
}

port?.on("message", (message: ToWalCheckpointer | { action: "ping" }) => {
	if ("action" in message) {
		if (message.action === "ping") send({ ready: true });
		return;
	}
	if (message.type === "statistics") {
		void refreshStatistics(message.source);
		return;
	}
	if (message.type === "start") {
		try {
			start(message);
			send({ type: "started" });
		} catch (error) {
			if (poll) clearInterval(poll);
			poll = undefined;
			try {
				connection?.close();
			} catch {}
			connection = undefined;
			send({ type: "failed", error: String(error).slice(0, 500) });
		}
	}
});
