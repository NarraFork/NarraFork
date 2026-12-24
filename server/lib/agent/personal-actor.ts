import type { AgentConfig } from "./types";

/**
 * The signed-in person whose own app input this host run is acting on, or undefined.
 *
 * Bots, subagents, scheduled tasks, reflection loops and runs woken by an agent, a notice or an
 * IM message have none. The execution principal (`config.userId`) is not enough on its own:
 * those runs carry it too.
 */
export function personalActorId(
	config: Pick<
		AgentConfig,
		| "userId"
		| "bot"
		| "parentNarratorId"
		| "scheduledTaskId"
		| "reflectionLoop"
		| "getPersonalInputUserId"
	>,
): string | undefined {
	return config.getPersonalInputUserId?.() === config.userId &&
		!config.bot &&
		!config.parentNarratorId &&
		!config.scheduledTaskId &&
		!config.reflectionLoop
		? (config.userId ?? undefined)
		: undefined;
}
