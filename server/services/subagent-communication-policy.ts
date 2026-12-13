import type { RuntimePolicy } from "./agent-runtime/policy";

export const SUBAGENT_AGENT_AWAIT_FORBIDDEN_ERROR =
	"Watch does not permit agent observations. Exchange results explicitly with Send.";

/** Kept for historical callers; a policy can never grant access to another session's reply. */
export function assertRuntimeCanAwaitAgent(_policy: RuntimePolicy): never {
	throw new Error(SUBAGENT_AGENT_AWAIT_FORBIDDEN_ERROR);
}
