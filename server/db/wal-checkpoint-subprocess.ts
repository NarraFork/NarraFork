/**
 * Emergency WAL checkpoint, in its own process.
 *
 * The supervisor (`wal-checkpointer.ts`) spawns this when the background checkpointer thread is
 * not healthy and the WAL has passed its hard limit. One PASSIVE checkpoint runs here, so the
 * copy and its fsync never run on the server's JS thread, even while the thread is gone.
 *
 * Deliberately imports nothing from the app (no logger, no settings, no DB layer): those would
 * open the database through the server's startup paths. The connection is read-write only because
 * SQLite refuses a checkpoint on a read-only one; `query_only` stops any write to the database
 * itself.
 */

import { Database } from "bun:sqlite";
import {
	encodeWalCheckpointReport,
	WAL_CHECKPOINT_PATH_ENV,
	type WalCheckpointReport,
} from "./wal-checkpointer-protocol";

function runCheckpoint(): WalCheckpointReport {
	const started = performance.now();
	const duration = () => Math.round((performance.now() - started) * 100) / 100;
	const dbPath = process.env[WAL_CHECKPOINT_PATH_ENV]?.trim();
	if (!dbPath) {
		return {
			ok: false,
			busy: null,
			logFrames: null,
			checkpointedFrames: null,
			durationMs: 0,
			error: `${WAL_CHECKPOINT_PATH_ENV} is not set`,
		};
	}
	let db: Database | undefined;
	try {
		db = new Database(dbPath, { readwrite: true, create: false });
		db.run("PRAGMA query_only = ON");
		db.run("PRAGMA busy_timeout = 50");
		db.run("PRAGMA wal_autocheckpoint = 0");
		const row = db
			.query<{ busy: number; log: number; checkpointed: number }, []>(
				"PRAGMA wal_checkpoint(PASSIVE)",
			)
			.get();
		return {
			ok: true,
			busy: row ? row.busy === 1 : null,
			logFrames: row && row.log >= 0 ? row.log : null,
			checkpointedFrames: row && row.checkpointed >= 0 ? row.checkpointed : null,
			durationMs: duration(),
		};
	} catch (error) {
		return {
			ok: false,
			busy: null,
			logFrames: null,
			checkpointedFrames: null,
			durationMs: duration(),
			error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
		};
	} finally {
		try {
			db?.close();
		} catch {
			// The process exits next; the OS releases the file.
		}
	}
}

process.stdout.write(encodeWalCheckpointReport(runCheckpoint()));
process.exitCode = 0;
