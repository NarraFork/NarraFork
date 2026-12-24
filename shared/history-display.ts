export const HISTORY_DETAIL_MAX_BYTES = 512 * 1024;

/** Optional beforeSeq negotiation. Rows are units of the reader's compact line height. */
export interface OlderHistoryTarget {
	lod: 1 | 2;
	visibleRows: number;
}
export const OLDER_HISTORY_MAX_REFS = 500;
export const OLDER_HISTORY_MAX_VISIBLE_ROWS = 512;
export const ACTIVITY_VISIBLE_SUFFIX = 10;
/** Only the display protocol can carry this marker. It is never stored as message text. */
export interface HistoryFallback {
	reason: "budget" | "invalid";
	bodyRevision: number;
	stateRevision: number;
}

/** Authorized, read-only detail for a row that cannot fit the normal display projection. */
export interface HistoryDetailPage {
	text: string | null;
	nextOffset: number | null;
	tools: Array<{ id: string; toolUseId: string; toolName: string; status: string }>;
	nextToolId: string | null;
}
