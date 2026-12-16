/**
 * `command` prefix and restart notice of ContextBrief background tasks. Lives in its
 * own module so background-task-service can recognise brief rows without importing
 * context-ask-service (which imports it back).
 */
export const CONTEXT_BRIEF_COMMAND_PREFIX = "[context-brief]";

/** A brief is read-only and was not rerun: say so instead of the generic command text. */
export const CONTEXT_BRIEF_RESTART_NOTICE =
	"ContextBrief was interrupted by a server restart and was not rerun. It only reads the target, so nothing changed there; call ContextBrief again if the brief is still needed.";
