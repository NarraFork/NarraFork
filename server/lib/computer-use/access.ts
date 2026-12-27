import { settings } from "../settings";

/**
 * The one ComputerUse switch (`agent.computerUse.enabled`): off until an administrator turns it
 * on, in Settings or on the card a ComputerUse call shows in the conversation, and on until an
 * administrator turns it off. While it is on, desktop calls ask nobody and are not reflected on.
 */
export function isComputerUseEnabled(): boolean {
	return settings.agent.computerUse?.enabled === true;
}

export const COMPUTER_USE_DISABLED_MESSAGE =
	"ComputerUse is turned off on this server, so nothing was sent to the desktop. An administrator " +
	'can turn on "Allow ComputerUse to control the host desktop" in Settings > Agent behavior > Permissions & safety.';
