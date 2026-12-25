/**
 * Session cleanup as a server-side background job.
 *
 * Deleting thousands of sessions outlives an HTTP request, so the page starts the job and polls
 * it: leaving the page neither stops the cleanup nor loses its result. One job runs at a time and
 * its state lives in memory. Every deleted session is its own commit, so a restart only means the
 * remaining ones are still there to clean.
 */
import { logger } from "../lib/logger";
import { databaseCleanupService } from "./database-cleanup-service";
import type { SessionCleanupTarget } from "./database-cleanup-utils";
import { storageService } from "./storage-service";

export interface SessionCleanupJob {
	id: number;
	target: SessionCleanupTarget;
	olderThanDays?: number;
	status: "running" | "complete" | "cancelled" | "error";
	/** Stop was requested; the session being deleted still finishes. */
	cancelling: boolean;
	/** Sessions looked at so far, out of `total`. `total` is null until the plan is ready. */
	done: number;
	total: number | null;
	removed: number;
	/** Planned sessions kept because they changed, or gained team work, before their turn. */
	kept: number;
	error: string | null;
	startedAt: number;
	finishedAt: number | null;
}

let current: { job: SessionCleanupJob; controller: AbortController } | null = null;
let lastId = 0;

export function getSessionCleanupJob(): SessionCleanupJob | null {
	return current ? { ...current.job } : null;
}

/** Start a cleanup. `started` is false when one is already running; `job` is then that one. */
export function startSessionCleanup(
	target: SessionCleanupTarget,
	olderThanDays?: number,
): { started: boolean; job: SessionCleanupJob } {
	if (current?.job.status === "running") return { started: false, job: { ...current.job } };
	const job: SessionCleanupJob = {
		id: ++lastId,
		target,
		olderThanDays,
		status: "running",
		cancelling: false,
		done: 0,
		total: null,
		removed: 0,
		kept: 0,
		error: null,
		startedAt: Date.now(),
		finishedAt: null,
	};
	const controller = new AbortController();
	current = { job, controller };
	void run(job, controller.signal);
	return { started: true, job: { ...job } };
}

export function cancelSessionCleanup(): SessionCleanupJob | null {
	if (current?.job.status === "running") {
		current.job.cancelling = true;
		current.controller.abort();
	}
	return getSessionCleanupJob();
}

async function run(job: SessionCleanupJob, signal: AbortSignal): Promise<void> {
	try {
		await databaseCleanupService.executeCleanup(job.target, {
			olderThanDays: job.olderThanDays,
			statistics: false,
			signal,
			onProgress: (progress) => Object.assign(job, progress),
		});
		// A stop that arrived with nothing left to delete stopped nothing.
		job.status = job.done < (job.total ?? 0) ? "cancelled" : "complete";
	} catch (error) {
		job.status = "error";
		job.error = error instanceof Error ? error.message : String(error);
		logger.error("Session cleanup failed", {
			target: job.target,
			done: job.done,
			total: job.total,
			removed: job.removed,
			error: job.error,
		});
	} finally {
		job.cancelling = false;
		job.finishedAt = Date.now();
		// A failed or stopped cleanup has deleted sessions too.
		storageService.invalidateStorageCache();
	}
}
