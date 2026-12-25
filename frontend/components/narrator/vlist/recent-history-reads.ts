import type { PretextDocumentPageResult, TreeMessage } from "@frontend/lib/api/types";
import { messageBody } from "@shared/narrator-blocks/message-blocks";
import { isActiveReflectionPermissionLike } from "@shared/pretext-layout/reflection";
import { TERMINAL_TOOL_ROW_STATUSES } from "@shared/tool-row-status";

/** Past this age a row is read again even if nothing announced a change to it. */
export const RECENT_READ_MAX_AGE_MS = 5 * 60_000;

/** Body elements whose content is entirely covered by the message's own revisions. */
const REVISIONED_ELEMENTS = new Set(["text", "reasoning", "thinking", "redacted_thinking"]);
/** Calls whose card also shows another session or a delivery, which move on their own. */
const SESSION_TOOLS = new Set(["Agent", "Task", "Send", "Await"]);

/**
 * Whether the row can no longer change without either its revision moving or an event
 * naming it. A tool's result lives in its own table and does not move the message's
 * revision, so only a call that has finished, and whose card shows nothing but that
 * call, qualifies. Anything not recognised here is simply read again.
 */
function isSettledRow(row: TreeMessage): boolean {
	const body = messageBody(row);
	return (
		!row.historyFallback &&
		!row.toolCalls?.length &&
		!row.deliveryId &&
		body.length > 0 &&
		row.blocks.every((block) => block.named && block.phase !== "open") &&
		body.every(
			(element) =>
				REVISIONED_ELEMENTS.has(element.type) ||
				(element.type === "tool_use" &&
					!!element.tcId &&
					!SESSION_TOOLS.has(element.name ?? "") &&
					TERMINAL_TOOL_ROW_STATUSES.has(element.status ?? "") &&
					!element._subagentActivity &&
					!element._sendDeliveryTargets &&
					!isActiveReflectionPermissionLike(element)),
		)
	);
}

interface ReadStart {
	order: number;
	at: number;
}

/**
 * Rows one document read from the server moments ago, under the subscription it still
 * holds.
 *
 * A history check re-reads the whole loaded window, and it runs again whenever an event
 * arrives while it is reading, or the window gets focus. For a long session that is the
 * same megabytes several times over. While the subscription is unbroken, a change to a
 * row is announced, so a row read after the subscription started, and not named by any
 * event since, is still what the server holds. The caller additionally compares the
 * manifest's revisions, which catches a body change whose event was lost.
 *
 * Proof follows the row object: a live patch replaces the object, so a patched row can
 * never inherit it.
 */
export class RecentHistoryReads {
	private reads = new WeakMap<TreeMessage, ReadStart>();
	private changes = new Map<string, ReadStart>();
	/** Clocks are too coarse to order a request and an event of the same instant. */
	private order = 0;
	/** A request that left before this knows nothing that can be relied on. */
	private forgottenAt = 0;

	constructor(private readonly now: () => number = () => performance.now()) {}

	/** Take before the request leaves: anything later may be missing from the response. */
	start(): ReadStart {
		return { order: ++this.order, at: this.now() };
	}

	remember(page: PretextDocumentPageResult, start: ReadStart) {
		if (start.order < this.forgottenAt) return;
		for (const row of page.messages) this.reads.set(row, start);
	}

	/** An event named these rows, whether or not it could be applied here. */
	changed(ids: Iterable<string>) {
		const mark = this.start();
		for (const [id, seen] of this.changes) {
			// Reads that old have expired, so the mark no longer decides anything. Marks are
			// kept in time order, so the first one that still counts ends the sweep.
			if (mark.at - seen.at <= RECENT_READ_MAX_AGE_MS) break;
			this.changes.delete(id);
		}
		for (const id of ids) {
			this.changes.delete(id);
			this.changes.set(id, mark);
		}
	}

	/** The subscription broke, or something changed without saying which row. */
	forget() {
		this.reads = new WeakMap();
		this.changes.clear();
		this.forgottenAt = ++this.order;
	}

	isCurrent(row: TreeMessage): boolean {
		const read = this.reads.get(row);
		if (!read || this.now() - read.at > RECENT_READ_MAX_AGE_MS) return false;
		return (this.changes.get(row.id)?.order ?? 0) < read.order && isSettledRow(row);
	}
}
