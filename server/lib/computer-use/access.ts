import { personalActorId } from "../agent/personal-actor";
import type { AgentConfig } from "../agent/types";
import { settings } from "../settings";

/** The administrator switch (`agent.computerUse.enabled`); off unless explicitly turned on. */
export function isComputerUseEnabled(): boolean {
	return settings.agent.computerUse?.enabled === true;
}

export const COMPUTER_USE_DISABLED_MESSAGE =
	"ComputerUse is turned off on this server, so nothing was sent to the desktop. An administrator " +
	'can turn on "Allow ComputerUse to control the host desktop" in Settings > AI Agent > Safety guards.';

/**
 * Why this run may not use ComputerUse right now, or null. The administrator role is checked
 * separately (`ADMIN_ONLY_LOAD_TOOLS` and the final start gate).
 *
 * The desktop is the host user's own signed-in session, so only a run driven by a person's own
 * input in the app may touch it: an account a scheduled task, a bot or a subagent merely runs
 * under does not count.
 */
export function computerUseRefusal(config: AgentConfig): string | null {
	if (!isComputerUseEnabled()) return COMPUTER_USE_DISABLED_MESSAGE;
	if (personalActorId(config)) return null;
	const why = config.scheduledTaskId
		? "this run was started by a scheduled task"
		: config.bot
			? "this session is a bot"
			: config.parentNarratorId
				? "this session is a subagent"
				: "this run is not acting on a message an administrator typed in the NarraFork app (another " +
					"session, a background notice, an IM message or a restart continued it)";
	return (
		`ComputerUse was refused and nothing was sent to the desktop: ${why}. It only runs in a main ` +
		"session, right after an administrator sends a message there in the NarraFork app. Ask them to do that."
	);
}
