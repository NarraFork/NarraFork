import { settings } from "@server/lib/settings";

/**
 * Whether the outline system is switched on (`outline.enabled`, off by default while it is
 * built). Read on every request and WebSocket frame, so turning it off takes effect at once:
 * routes answer 404, page subscriptions end, navigation hides the entry.
 */
export function isOutlineEnabled(): boolean {
	return settings.outline?.enabled === true;
}

/**
 * Whether the file outline replaces Dynamic Spec (`outline.replaceSpec`, a person's choice in
 * Settings, off by default): sessions keep steps and goals (`services/agent-steps.ts`) instead of
 * `spec://tasks.json`, and what is worth keeping goes into files of the repository. Read live, like
 * the switch above, so turning it off brings `spec://` back as it was. A session whose tasks are
 * already in the block outline stays there.
 */
export function isSpecReplaced(): boolean {
	return settings.outline?.replaceSpec === true;
}
