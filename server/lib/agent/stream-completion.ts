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

/** Gemini text-only requests must not turn a clean SSE EOF into a successful partial summary. */
export async function* requireGeminiTextCompletion(
	events: AsyncIterable<ParsedStreamEvent>,
): AsyncGenerator<ParsedStreamEvent> {
	let ended = false;
	for await (const event of events) {
		if (event.invalidState || event.silentDisconnect || event.stopReason) ended = true;
		if (
			event.stopReason &&
			!event.invalidState &&
			!/^(stop|completed)$/i.test(event.stopReason) &&
			!attemptedToolCall(event)
		) {
			yield {
				...event,
				invalidState: {
					reason: event.stopReason,
					message: `Gemini text response ended with ${event.stopReason}`,
				},
			};
		} else {
			yield event;
		}
	}
	if (!ended) yield { silentDisconnect: true };
}
