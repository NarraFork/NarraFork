import { AppError } from "../lib/errors";
import { hotSafe } from "../lib/hot-safe";
import { TaskQueue, TaskQueueError } from "../lib/worker-runtime/queue";

/**
 * Starting an agent reads the database dozens of times (parent row, traits, model, alias,
 * receipts) before the child runs. A parent that fans out many agents at once, or several
 * people doing so together, used to put all of those reads into the shared read queue in one
 * burst. Starts are admitted a few at a time; running agents are not limited by this.
 */
export const SUBAGENT_LAUNCH_CONCURRENCY = 8;
/** Waiting starts hold no worker or row; the count only bounds memory of a runaway caller. */
export const SUBAGENT_LAUNCH_MAX_QUEUED = 4096;

const admission = hotSafe(
	"narrafork.subagentLaunchAdmission",
	() =>
		new TaskQueue({
			concurrency: SUBAGENT_LAUNCH_CONCURRENCY,
			maxQueued: SUBAGENT_LAUNCH_MAX_QUEUED,
		}),
);

export class SubagentLaunchOverloadedError extends AppError {
	constructor() {
		super("Too many agents are starting at once", 503, "SUBAGENT_LAUNCH_OVERLOADED");
	}
}

/**
 * Runs one agent start once a start slot is free. Waiting ends only when the caller's signal
 * aborts; there is no separate wait budget, because the caller's own run deadline applies.
 */
export async function withSubagentLaunchSlot<T>(
	signal: AbortSignal,
	start: () => Promise<T>,
): Promise<T> {
	try {
		return await admission.run(() => start(), {
			signal,
			deadlineAt: Number.POSITIVE_INFINITY,
		});
	} catch (error) {
		if (error instanceof TaskQueueError && error.code === "TASK_QUEUE_FULL")
			throw new SubagentLaunchOverloadedError();
		throw error;
	}
}

export function subagentLaunchAdmissionStats() {
	return admission.stats;
}
