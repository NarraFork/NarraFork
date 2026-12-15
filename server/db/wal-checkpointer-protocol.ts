import type { WalCheckpointOutcome } from "./wal-checkpoint-loop";

/** Parent → checkpointer thread. */
export type ToWalCheckpointer = {
	type: "start";
	dbPath: string;
	pollMs: number;
	intervalMs: number;
	growthBytes: number;
	/** The thread reports at least this often, so the parent can tell a stalled thread apart. */
	heartbeatMs: number;
};

/** Checkpointer thread → parent. */
export type FromWalCheckpointer =
	| { ready: true }
	| { type: "started" }
	| { type: "failed"; error: string }
	| { type: "heartbeat"; checkpoints: number; lastCheckpoint?: WalCheckpointOutcome };
