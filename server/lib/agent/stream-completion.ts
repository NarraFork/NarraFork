import type { ParsedStreamEvent } from "./provider";

export function isToolCallStopReason(reason?: string): boolean {
	return /^(tool_use|tool_calls|function_call|requires_action)$/i.test(reason?.trim() ?? "");
}

export function attemptedToolCall(event: ParsedStreamEvent): boolean {
	return !!(
		event.toolUses?.length ||
		event.toolUseChunk ||
		event.webSearch ||
		event.imageGeneration ||
		isToolCallStopReason(event.stopReason)
	);
}

/** A clean SSE EOF alone is not evidence of a complete text response. */
export async function* requireTextCompletion(
	events: AsyncIterable<ParsedStreamEvent>,
	protocol: "Gemini" | "Chat Completions" | "Anthropic" | "Antigravity",
): AsyncGenerator<ParsedStreamEvent> {
	let ended = false;
	for await (const event of events) {
		if (event.invalidState || event.silentDisconnect || event.stopReason) ended = true;
		if (
			event.stopReason &&
			!event.invalidState &&
			!/^(stop|completed|end_turn|stop_sequence)$/i.test(event.stopReason) &&
			!attemptedToolCall(event)
		) {
			yield {
				...event,
				invalidState: {
					reason: event.stopReason,
					message: `${protocol} text response ended with ${event.stopReason}`,
				},
			};
		} else {
			yield event;
		}
	}
	if (!ended) yield { silentDisconnect: true };
}
