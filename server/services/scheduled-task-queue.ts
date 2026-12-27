/**
 * The prompts of a scheduled task that still wait in a session's inbox. The run's row decides
 * whether one may start (`isScheduledRunOpen`); these keep what a person sees in the queue in step
 * with it. So both are best effort: an entry that is being edited, or is just taken, stays.
 */
import { logger } from "../lib/logger";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import {
	getBufferedMessagesAsync,
	removeBufferedMessage,
	toBufferSummary,
	updateBufferedMessage,
} from "./narrator-buffer";
import type { BufferedMessage } from "./narrator-session-state";

async function changeQueued(
	narratorId: string,
	taskId: string,
	change: (entry: BufferedMessage) => Promise<boolean>,
): Promise<number> {
	let changed = 0;
	try {
		for (const entry of await getBufferedMessagesAsync(narratorId))
			if (entry.executionIntent?.scheduledTaskId === taskId && (await change(entry))) changed++;
		if (changed > 0)
			broadcastToNarrator(narratorId, {
				type: "buffer_set",
				narratorId,
				messages: toBufferSummary(await getBufferedMessagesAsync(narratorId)),
			});
	} catch (error) {
		logger.warn("Queued scheduled prompt not changed", {
			narratorId,
			taskId,
			error: String(error),
		});
	}
	return changed;
}

export function removeQueuedPrompt(narratorId: string, taskId: string): Promise<number> {
	return changeQueued(narratorId, taskId, (entry) => removeBufferedMessage(narratorId, entry.id));
}

export function replaceQueuedPrompt(
	narratorId: string,
	taskId: string,
	prompt: string,
): Promise<number> {
	return changeQueued(narratorId, taskId, (entry) =>
		updateBufferedMessage(narratorId, entry.id, prompt),
	);
}
