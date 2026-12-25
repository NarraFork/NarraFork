import {
	isParallelSafeToolExecution,
	type ToolExecutionGroupItem,
} from "@shared/tool-parallel-groups";

/** Parallel calls beyond this wait; a script can start hundreds at once. */
const MAX_PARALLEL_CALLS = 8;

/**
 * Starts a script's calls in the order it made them, by the rule for calls of one
 * response (tool-parallel-groups.ts): calls that may run together do, and any other
 * call runs alone, after everything before it and before everything after it.
 */
export function createCallQueue() {
	const waiting: { parallel: boolean; start: () => void }[] = [];
	let running = 0;
	let exclusive = false;
	const pump = () => {
		while (waiting.length) {
			const next = waiting[0];
			if (exclusive || running >= MAX_PARALLEL_CALLS || (!next.parallel && running > 0)) return;
			waiting.shift();
			running++;
			exclusive = !next.parallel;
			next.start();
		}
	};
	return async <T>(call: ToolExecutionGroupItem, run: () => Promise<T>): Promise<T> => {
		await new Promise<void>((start) => {
			waiting.push({ parallel: isParallelSafeToolExecution(call), start });
			pump();
		});
		try {
			return await run();
		} finally {
			running--;
			exclusive = false;
			pump();
		}
	};
}
