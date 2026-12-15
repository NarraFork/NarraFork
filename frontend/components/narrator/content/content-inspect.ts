/**
 * content-inspect.ts — what a row hands the "what the model saw" inspector.
 *
 * Most rows already hold the model-facing text (`text`). A host `context_update` row holds
 * only the names of the parts it changed: the text it gave the model lives in its prefix
 * snapshot on the server, so the row names itself (`contextUpdate`) and the inspector reads
 * that text when it opens, showing `text` while it loads or when the read fails.
 */

export interface InspectContent {
	/** What produced the content (e.g. the localized source label). */
	title: string;
	/** The verbatim model-facing text the row holds. */
	text: string;
	/** A host `context_update` row whose full text the inspector reads on open. */
	contextUpdate?: { narratorId: string; messageId: string };
}

/** Same inspector request: the row state compares by value, not by object identity. */
export function sameInspectContent(a?: InspectContent, b?: InspectContent): boolean {
	return (
		a?.title === b?.title &&
		a?.text === b?.text &&
		a?.contextUpdate?.narratorId === b?.contextUpdate?.narratorId &&
		a?.contextUpdate?.messageId === b?.contextUpdate?.messageId
	);
}
