import type { PlannerStatisticsOutcome } from "./planner-statistics";
import type { WalCheckpointOutcome } from "./wal-checkpoint-loop";

/** Parent → checkpointer thread. */
export type ToWalCheckpointer =
	| {
			type: "start";
			dbPath: string;
			pollMs: number;
			intervalMs: number;
			growthBytes: number;
			/** The thread reports at least this often, so the parent can tell a stalled thread apart. */
			heartbeatMs: number;
	  }
	/** Refresh the planner statistics; answered with one `statistics` message. */
	| { type: "statistics"; source: string };

/** Checkpointer thread → parent. */
export type FromWalCheckpointer =
	| { ready: true }
	| { type: "started" }
	| { type: "failed"; error: string }
	| { type: "heartbeat"; checkpoints: number; lastCheckpoint?: WalCheckpointOutcome }
	| { type: "statistics"; outcome: PlannerStatisticsOutcome };

/**
 * Argument that makes `server/index.ts` run the emergency checkpoint subprocess
 * (`wal-checkpoint-subprocess.ts`) instead of the server. It must be dispatched before `./main`,
 * which would open the database read-write and take the instance lock.
 */
export const WAL_CHECKPOINT_SUBPROCESS_FLAG = "--narrafork-wal-checkpoint";
/** Database path for the emergency checkpoint subprocess. */
export const WAL_CHECKPOINT_PATH_ENV = "NARRAFORK_WAL_CHECKPOINT_DB";
/** The report is the one stdout line that starts with this marker. */
const WAL_CHECKPOINT_REPORT_MARKER = "NARRAFORK_WAL_CHECKPOINT_REPORT ";

/** What one emergency PASSIVE checkpoint did. */
export interface WalCheckpointReport {
	readonly ok: boolean;
	readonly busy: boolean | null;
	readonly logFrames: number | null;
	readonly checkpointedFrames: number | null;
	readonly durationMs: number;
	readonly error?: string;
}

export function encodeWalCheckpointReport(report: WalCheckpointReport): string {
	return `${WAL_CHECKPOINT_REPORT_MARKER}${JSON.stringify(report)}\n`;
}

/** The report in a subprocess's stdout, or undefined when there is none or it is malformed. */
export function decodeWalCheckpointReport(stdout: string): WalCheckpointReport | undefined {
	const line = stdout.split("\n").find((value) => value.startsWith(WAL_CHECKPOINT_REPORT_MARKER));
	if (!line) return undefined;
	try {
		const value = JSON.parse(line.slice(WAL_CHECKPOINT_REPORT_MARKER.length)) as unknown;
		if (!value || typeof value !== "object") return undefined;
		const report = value as Record<string, unknown>;
		const count = (field: unknown) => (typeof field === "number" ? field : null);
		if (typeof report.ok !== "boolean") return undefined;
		return {
			ok: report.ok,
			busy: typeof report.busy === "boolean" ? report.busy : null,
			logFrames: count(report.logFrames),
			checkpointedFrames: count(report.checkpointedFrames),
			durationMs: typeof report.durationMs === "number" ? report.durationMs : 0,
			error: typeof report.error === "string" ? report.error.slice(0, 500) : undefined,
		};
	} catch {
		return undefined;
	}
}
