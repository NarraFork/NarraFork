import type { ContentBlock, NarratorMsg } from "../narrator-panel-types";

/** The calls a script made, oldest first, in the form of a message's own enriched tool blocks. */
export function scriptCallBlocks(
	msg: NarratorMsg,
	scriptToolCallId: string | undefined,
): ContentBlock[] {
	if (!scriptToolCallId) return [];
	return (msg.toolCalls ?? [])
		.filter((call) => call.scriptToolCallId === scriptToolCallId)
		.map((call) => ({
			_metadata: (call.outputJson as { _metadata?: unknown } | null | undefined)?._metadata,
			...call,
			type: "tool_use",
			id: call.toolUseId,
			name: call.toolName,
			tcId: call.id,
			tcCreatedAt: call.createdAt,
		})) as unknown as ContentBlock[];
}
