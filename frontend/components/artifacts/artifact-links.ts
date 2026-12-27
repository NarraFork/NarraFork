import { getAppBase } from "@frontend/lib/base-path";
import { createContext } from "react";

/**
 * Opens a saved artifact from a link in a conversation. Only an interactive chat provides it, so
 * the same link in a shared transcript or an export stays plain text.
 */
export const ArtifactLinkContext = createContext<((id: string) => void) | null>(null);

/** The same preview on a page of its own, for a new tab. */
export function artifactBrowserHref(id: string) {
	return `${getAppBase()}artifacts?open=${encodeURIComponent(id)}`;
}
