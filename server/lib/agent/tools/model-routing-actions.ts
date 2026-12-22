/** Shared by the tool schema and permission gates. Unknown actions never get read access. */
const READ_ACTIONS = ["list", "get", "explain", "history", "preview"] as const;
const WRITE_ACTIONS = ["set", "reset", "undo"] as const;
export const MODEL_ROUTING_ACTIONS = [...READ_ACTIONS, ...WRITE_ACTIONS] as const;

/** A new action must be deliberately admitted to personal write grants. */
export function isModelRoutingWriteAction(
	action: unknown,
): action is (typeof WRITE_ACTIONS)[number] {
	return WRITE_ACTIONS.some((name) => name === action);
}

export function isModelRoutingReadAction(action: unknown): action is (typeof READ_ACTIONS)[number] {
	return READ_ACTIONS.some((name) => name === action);
}
