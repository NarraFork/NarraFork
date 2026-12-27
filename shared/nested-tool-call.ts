/**
 * Tool calls a script made (`Script`, code mode). Each is a row of
 * `narrator_tool_calls` with its own approval, target and result, but not a block of
 * the conversation: the model and the message list see only the script that made it.
 *
 * The row belongs to the script's message and is marked `is_internal`. Which script
 * made it is recorded by its execution segment, whose parent is the script's segment.
 */

/** The tool that runs a script. */
export const SCRIPT_TOOL_NAME = "Script";

/** `tool_use_id` of a row made by a script; providers never issue such an id. */
export const NESTED_CALL_TOOL_USE_PREFIX = "nested_call_";

export function isNestedToolUseId(toolUseId: string): boolean {
	return toolUseId.startsWith(NESTED_CALL_TOOL_USE_PREFIX);
}
