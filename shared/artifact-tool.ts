import { CANVAS_TOOL_NAMES } from "./gen-ui-tool-policy";

/** Kept dependency-free so permission gates never load the artifact store. */
export const ARTIFACT_TOOL_NAME = "Artifact";
export const ARTIFACT_TOOL_ACTIONS = ["save", "update", "read", "list"] as const;
export type ArtifactToolAction = (typeof ARTIFACT_TOOL_ACTIONS)[number];

/** Reading a handoff and searching the library change nothing. Unknown actions fail closed. */
export function isArtifactReadAction(input: unknown): boolean {
	const action = (input as { action?: unknown } | null | undefined)?.action;
	return action === "read" || action === "list";
}

/**
 * Tools whose cards never leave the signed-in app: a Canvas card points at a live preview, an
 * Artifact card at someone's library. Public transcripts and exports keep a placeholder.
 */
export const PRIVATE_CARD_TOOL_NAMES = [...CANVAS_TOOL_NAMES, ARTIFACT_TOOL_NAME] as const;
/** The same list for raw SQL: `tool_name IN ${PRIVATE_CARD_TOOL_NAMES_SQL}`. */
export const PRIVATE_CARD_TOOL_NAMES_SQL = `('${PRIVATE_CARD_TOOL_NAMES.join("','")}')`;
export function isPrivateCardToolName(
	name: unknown,
): name is (typeof PRIVATE_CARD_TOOL_NAMES)[number] {
	return (PRIVATE_CARD_TOOL_NAMES as readonly unknown[]).includes(name);
}

/** Opens a preview inside the app. The address is a locator, never a grant. */
export const ARTIFACT_LINK_PREFIX = "nf-artifact://open?";
const ID = /^[A-Za-z0-9_-]{1,200}$/;
export function artifactHref(id: string): string {
	if (!ID.test(id)) throw new TypeError("Invalid artifact reference");
	return `${ARTIFACT_LINK_PREFIX}id=${id}`;
}
/** The artifact id, or null for anything but the exact shape `artifactHref` writes. */
export function parseArtifactHref(href: unknown): string | null {
	const start = `${ARTIFACT_LINK_PREFIX}id=`;
	if (typeof href !== "string" || !href.startsWith(start)) return null;
	const id = href.slice(start.length);
	return ID.test(id) ? id : null;
}
