/**
 * settled-tool-broadcast.ts — announce tool calls that were ended outside the event loop.
 *
 * A tool call normally ends with a `tool_result` event, and the event handler broadcasts
 * `tool_completed` for it. Interrupts, plan-approval restarts, aborted permission waits and
 * the abandoned-row cleanup write the terminal status straight to the ledger instead. An
 * open page only learns a tool's status from its own frame (the owning message is not sent
 * again), so without this the card keeps showing "running" until the page is reloaded.
 */

import { narratorToolCalls } from "../db/schema";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import { DEFAULT_TOOL_IO_BUDGET, truncateJson } from "./narrator-messages";

/** `returning(...)` columns of the ledger write whose rows are announced below. */
export const settledToolCallColumns = {
	id: narratorToolCalls.id,
	toolUseId: narratorToolCalls.toolUseId,
	toolName: narratorToolCalls.toolName,
	executionAttempt: narratorToolCalls.executionAttempt,
};

export type SettledToolCall = Pick<
	typeof narratorToolCalls.$inferSelect,
	keyof typeof settledToolCallColumns
>;

/** Call after the ledger write has committed, with exactly the rows it changed. */
export function broadcastSettledToolCalls(
	narratorId: string,
	rows: readonly SettledToolCall[],
	result: { status: "success" | "fail"; output?: string },
): void {
	for (const row of rows) {
		broadcastToNarrator(narratorId, {
			type: "tool_completed",
			narratorId,
			toolCallId: row.id,
			executionAttempt: row.executionAttempt,
			toolUseId: row.toolUseId,
			toolName: row.toolName,
			status: result.status,
			...(result.output !== undefined
				? { output: truncateJson(result.output, DEFAULT_TOOL_IO_BUDGET) }
				: {}),
		});
	}
}
