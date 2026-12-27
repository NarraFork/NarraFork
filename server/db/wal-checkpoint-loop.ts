/**
 * When the background checkpointer copies the WAL back into the main database file.
 *
 * Runs on the checkpointer worker's own connection (see `wal-checkpointer-worker.ts`). The main
 * connection has `wal_autocheckpoint = 0`, so this loop is what keeps the WAL bounded; nothing in
 * here may ever run on the server's main thread except the hard-limit fallback in
 * `wal-checkpointer.ts`.
 *
 * Each poll is cheap: `PRAGMA data_version` (did anyone commit since the last look?) and one
 * `stat` of the `-wal` file. A PASSIVE checkpoint runs only when there is something to copy and
 * either the interval has passed or the WAL file grew by the threshold since the last checkpoint.
 *
 * Why growth of the FILE and not the WAL's frame count: bun:sqlite exposes no WAL hook, and the
 * frame count is only reported by a checkpoint itself. After a complete checkpoint the next writer
 * restarts the log at its start and overwrites old frames, so the file only grows while frames pile
 * up faster than they are copied back — exactly the case that should not wait for the interval.
 * `journal_size_limit` shrinks the file again after a restart; the baseline follows it down.
 *
 * PASSIVE never waits for readers or writers. A long reader (an export snapshot, the integrity
 * probe, a read-pool task) keeps the frames after its snapshot from being copied; the loop then
 * stays pending and copies them on a later poll, once the reader is gone, instead of leaving them
 * to some ordinary commit on the main thread.
 */

import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";

/** How often the worker looks at the WAL. */
export const WAL_CHECKPOINT_POLL_MS = 1_000;
/** A pending WAL is checkpointed at least this often. */
export const WAL_CHECKPOINT_INTERVAL_MS = 10_000;
/** A WAL file that grew this much since the last checkpoint is checkpointed without waiting. */
export const WAL_CHECKPOINT_GROWTH_BYTES = 4 * 1024 * 1024;

export interface WalCheckpointLoopTimings {
	readonly intervalMs: number;
	readonly growthBytes: number;
}

export interface WalCheckpointOutcome {
	readonly reason: "interval" | "growth";
	readonly ok: boolean;
	/** Another connection held the checkpoint lock, so nothing was copied this time. */
	readonly busy: boolean;
	/** Frames in the WAL, and how many of them are now in the database file (cumulative). */
	readonly logFrames: number | null;
	readonly checkpointedFrames: number | null;
	/** Frames a reader still needs; the loop stays pending while this is above zero. */
	readonly remainingFrames: number | null;
	readonly walBytes: number;
	readonly durationMs: number;
	readonly error?: string;
}

export interface WalCheckpointLoop {
	/** One poll. Returns the checkpoint it ran, or null when there was nothing to do yet. */
	tick(): WalCheckpointOutcome | null;
	/** This connection committed something, which `data_version` never tells the one that did. */
	noteOwnWrites(): void;
}

export function walFileBytes(walPath: string): number {
	try {
		return statSync(walPath).size;
	} catch {
		// No WAL file (yet, or after a TRUNCATE checkpoint on another connection) is an empty WAL.
		return 0;
	}
}

export function createWalCheckpointLoop(
	connection: Database,
	walPath: string,
	timings: WalCheckpointLoopTimings = {
		intervalMs: WAL_CHECKPOINT_INTERVAL_MS,
		growthBytes: WAL_CHECKPOINT_GROWTH_BYTES,
	},
	now: () => number = Date.now,
	walBytes: (path: string) => number = walFileBytes,
): WalCheckpointLoop {
	const dataVersion = connection.query<{ data_version: number }, []>("PRAGMA data_version");
	const checkpoint = connection.query<{ busy: number; log: number; checkpointed: number }, []>(
		"PRAGMA wal_checkpoint(PASSIVE)",
	);
	let lastVersion: number | undefined;
	let lastCheckpointAt = Number.NEGATIVE_INFINITY;
	// Unknown at start: whatever startup (migrations, backfills) left in the WAL is copied first.
	let pending = true;
	let baseline = walBytes(walPath);

	return {
		noteOwnWrites() {
			pending = true;
		},
		tick() {
			const version = dataVersion.get()?.data_version;
			if (version !== lastVersion) {
				lastVersion = version;
				pending = true;
			}
			const size = walBytes(walPath);
			if (size < baseline) baseline = size;
			if (!pending) return null;
			const at = now();
			const reason =
				size - baseline >= timings.growthBytes
					? "growth"
					: at - lastCheckpointAt >= timings.intervalMs
						? "interval"
						: null;
			if (!reason) return null;
			lastCheckpointAt = at;
			const started = performance.now();
			try {
				const row = checkpoint.get();
				const logFrames = row?.log ?? null;
				const checkpointedFrames = row?.checkpointed ?? null;
				const remainingFrames =
					logFrames !== null && checkpointedFrames !== null && logFrames >= 0
						? Math.max(0, logFrames - checkpointedFrames)
						: null;
				const busy = row?.busy === 1;
				pending = busy || remainingFrames === null || remainingFrames > 0;
				baseline = walBytes(walPath);
				return {
					reason,
					ok: true,
					busy,
					logFrames,
					checkpointedFrames,
					remainingFrames,
					walBytes: baseline,
					durationMs: Math.round((performance.now() - started) * 100) / 100,
				};
			} catch (error) {
				// Stay pending: the next poll after the interval tries again.
				return {
					reason,
					ok: false,
					busy: false,
					logFrames: null,
					checkpointedFrames: null,
					remainingFrames: null,
					walBytes: size,
					durationMs: Math.round((performance.now() - started) * 100) / 100,
					error: String(error).slice(0, 500),
				};
			}
		},
	};
}
