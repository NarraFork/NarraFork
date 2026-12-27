import { type DisplayPageMessagesParams, DisplayPageReadError } from "./display-page-protocol";

// Soft targets account for JSON field names, nulls and row overhead. They only
// choose a range, never the shape of a row. The actual payload, allocation and
// row ceilings are independently enforced after selection, on the same snapshot.
const TARGET_BYTES = 512 * 1024;
const MAX_WINDOW_BYTES = 1024 * 1024;
const WINDOW_READ_BYTES = 2 * MAX_WINDOW_BYTES;
export const ROW_OVERHEAD = 1536;
export const MAX_HISTORY_TOOLS = 500;

export function displayOutputLimit(request: DisplayPageMessagesParams, ceiling: number): number {
	return request.boundedHistory ? Math.min(ceiling, MAX_WINDOW_BYTES) : ceiling;
}

/** Tail and before grow left, after grows right. Around reserves roughly a
 * quarter for context, but always starts with the target, even in a hole. */
export function* historyWindowOrder(length: number, anchor: number) {
	yield anchor;
	let left = anchor - 1;
	let right = anchor + 1;
	for (let count = 1; count < length; count++) {
		if (right >= length || (left >= 0 && count % 4 === 1)) yield left--;
		else yield right++;
	}
}

export function smallerHistoryWindow<T>(rows: T[], anchor: number) {
	const size = Math.max(1, Math.floor(rows.length / 2));
	let start = anchor;
	let taken = 0;
	for (const index of historyWindowOrder(rows.length, anchor)) {
		start = Math.min(start, index);
		if (++taken === size) break;
	}
	return { rows: rows.slice(start, start + size), anchor: anchor - start };
}

function exceeded(reason: string): never {
	throw new DisplayPageReadError("DISPLAY_PAGE_BUDGET_EXCEEDED", `Display page exceeded ${reason}`);
}

/** Both SQL dialects preflight identical, authorized ids before materializing
 * bodies. Only the top-level REST timeline opts in to partial admission. */
export class DisplayWindow {
	private readonly costs = new Map<string, { bytes: number; tools: number; estimate: number }>();
	private elements = 0;

	/** A small array of tiny objects can still become thousands of v2 blocks.
	 * Bound fan-out before returning to the HTTP thread. */
	checkBody(body: unknown) {
		if (!this.request.boundedHistory) return;
		if (
			!Array.isArray(body) ||
			body.some((item) => !item || typeof item !== "object" || Array.isArray(item))
		)
			throw new DisplayPageReadError("DISPLAY_PAGE_INVALID_JSON", "Invalid history message body");
		this.elements += body.length;
		if (this.elements > 2048) exceeded("the display element budget");
		// Enrichment attaches one ledger record to every matching tool_use. Never
		// let a broken envelope multiply a single payload outside worker accounting.
		const seen = new Set<string>();
		for (const block of body) {
			if (block.type !== "tool_use" || typeof block.id !== "string") continue;
			if (seen.has(block.id))
				throw new DisplayPageReadError(
					"DISPLAY_PAGE_INVALID_JSON",
					"Repeated tool identity in message",
				);
			seen.add(block.id);
		}
	}

	constructor(
		private readonly request: DisplayPageMessagesParams,
		private readonly maxRawBytes: number,
	) {}

	add(messageId: string, bytes: number, tool = false) {
		if (!Number.isSafeInteger(bytes) || bytes < 0) exceeded("invalid storage byte accounting");
		const cost = this.costs.get(messageId) ?? { bytes: 0, tools: 0, estimate: 0 };
		cost.bytes += bytes;
		// A typical Read/Bash result is a single large text leaf. Predict a leaf
		// plus some room for labels and metadata, rather than costing the complete
		// stored output as wire bytes. Never discount the hard raw/JSON limits.
		cost.estimate += ROW_OVERHEAD + (tool ? Math.min(bytes, this.request.ioBudget * 1.5) : bytes);
		if (tool) cost.tools++;
		this.costs.set(messageId, cost);
	}

	select() {
		const { historyAnchor, messageIds } = this.request;
		let start = historyAnchor ?? 0;
		let length = 0;
		let rawBytes = 0;
		let toolCount = 0;
		let estimated = 0;
		const windowCeiling = Math.min(WINDOW_READ_BYTES, this.maxRawBytes);
		for (const index of historyWindowOrder(messageIds.length, start)) {
			const cost = this.costs.get(messageIds[index]);
			if (!cost)
				throw new DisplayPageReadError("DISPLAY_PAGE_REFERENCES_CHANGED", "Missing display row");
			const bytes = rawBytes + cost.bytes;
			const tools = toolCount + cost.tools;
			if (
				historyAnchor !== undefined &&
				length > 0 &&
				(estimated + cost.estimate > TARGET_BYTES ||
					bytes > windowCeiling ||
					tools > MAX_HISTORY_TOOLS)
			)
				break;
			if (bytes > this.maxRawBytes) exceeded("the raw UTF-8 byte budget");
			if (this.request.boundedHistory && tools > MAX_HISTORY_TOOLS)
				exceeded("the tool metadata budget");
			if (this.request.boundedHistory && cost.bytes > WINDOW_READ_BYTES)
				exceeded("the message byte budget");
			start = Math.min(start, index);
			length++;
			rawBytes = bytes;
			estimated += cost.estimate;
			toolCount = tools;
		}
		return { ids: messageIds.slice(start, start + length), rawBytes, toolCount };
	}
}
