export const HISTORY_DETAIL_MAX_BYTES = 512 * 1024;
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
