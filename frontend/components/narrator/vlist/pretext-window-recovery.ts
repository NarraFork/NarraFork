import type { PretextDocumentPageResult, TreeMessage } from "@frontend/lib/api/types";
import { mapRowElements, messageBody } from "@shared/narrator-blocks/message-blocks";
import {
	NARRATOR_WINDOW_MANIFEST_LIMIT,
	type NarratorWindowManifest,
	type NarratorWindowRow,
	windowDisplayKey,
} from "@shared/narrator-window";
import { IN_FLIGHT_TOOL_ROW_STATUSES } from "@shared/tool-row-status";
import { mergeToolRecordWithSubagentActivity } from "../message/message-tree-utils";
import { isNestedRow } from "../message/nested-rows";
import type { PretextDocumentInput } from "./pretext-document-loader";
import type { RecentHistoryReads } from "./recent-history-reads";
import { matchToolSnapshot } from "./vlist-tool-occurrence";

// Proof follows immutable REST objects, not ids or seqs. A live upsert, a patch,
// or a synthetic row cannot inherit eligibility by copying the revision fields.
const restRows = new WeakSet<TreeMessage>();
export function rememberHistoryPage(page: PretextDocumentPageResult) {
	for (const row of page.messages) restRows.add(row);
}

export class IncompleteWindow extends Error {}

interface WindowReader {
	pinned: boolean;
	maxRows: number;
	pageSize: number;
	changed: () => void;
	bounds: RecoveryBounds;
	manifest: (
		after: number,
		through: number | undefined,
		limit: number,
	) => Promise<NarratorWindowManifest | null>;
	page: (after: number, limit: number) => Promise<PretextDocumentPageResult>;
	tail: () => Promise<PretextDocumentInput>;
	/** Rows this document read moments ago under the same subscription. */
	recent?: RecentHistoryReads;
}

function validSeq(seq: number) {
	return Number.isSafeInteger(seq) && seq >= 0;
}

async function readRefs(reader: WindowReader, start: number, end?: number) {
	let through = end;
	let cursor = start;
	const rows: NarratorWindowRow[] = [];
	const ids = new Set<string>();
	for (;;) {
		const limit = Math.min(NARRATOR_WINDOW_MANIFEST_LIMIT, reader.maxRows - rows.length);
		const page = await reader.manifest(cursor, through, limit);
		if (page === null && rows.length === 0) return null;
		if (
			!page ||
			page.kind !== "narrator-window" ||
			!Array.isArray(page.rows) ||
			page.rows.length > limit ||
			typeof page.hasNext !== "boolean" ||
			!validSeq(page.messageVersion) ||
			(page.throughSeq !== -1 && !validSeq(page.throughSeq)) ||
			(through != null && page.throughSeq !== through)
		)
			throw new IncompleteWindow("Invalid narrator manifest bounds");
		through = page.throughSeq;
		for (const row of page.rows) {
			if (
				!row ||
				typeof row.id !== "string" ||
				!row.id ||
				ids.has(row.id) ||
				!validSeq(row.seq) ||
				row.seq <= cursor ||
				row.seq > through ||
				!validSeq(row.bodyRevision) ||
				!validSeq(row.stateRevision) ||
				typeof row.reusable !== "boolean"
			)
				throw new IncompleteWindow("Invalid narrator manifest membership");
			ids.add(row.id);
			rows.push(row);
			cursor = row.seq;
		}
		if (!page.hasNext) {
			// A server-selected ceiling is the last visible ref, not an estimate.
			if (end === undefined && through > start && cursor !== through)
				throw new IncompleteWindow("Missing narrator manifest endpoint");
			return { rows, through, more: false, version: page.messageVersion };
		}
		if (!page.rows.length || cursor >= through)
			throw new IncompleteWindow("Non-advancing narrator manifest");
		// A large offline gap is a detached window. Never splice the tail onto
		// an incomplete prefix; the normal newer-page controls own the next part.
		if (rows.length === reader.maxRows)
			return { rows, through: cursor, more: true, version: page.messageVersion };
	}
}

function canReuse(row: TreeMessage | undefined, ref: NarratorWindowRow) {
	return (
		!!row &&
		restRows.has(row) &&
		!row.historyFallback &&
		!row.toolCalls?.length &&
		ref.reusable &&
		ref.displayKey !== undefined &&
		row.seq === ref.seq &&
		row.bodyRevision === ref.bodyRevision &&
		row.stateRevision === ref.stateRevision &&
		row.blocks?.length === 1 &&
		row.blocks[0].named &&
		row.blocks[0].phase === "done" &&
		messageBody(row).length > 0 &&
		messageBody(row).every((element) => element.type === "text") &&
		windowDisplayKey(row) === ref.displayKey
	);
}

function sameRevision(row: TreeMessage, ref: NarratorWindowRow) {
	return (
		row.seq === ref.seq &&
		row.bodyRevision === ref.bodyRevision &&
		row.stateRevision === ref.stateRevision
	);
}

export interface RecoveryBounds {
	start: number;
	headId?: string;
	end?: number;
	endId?: string;
}

/** Resolve both endpoints once, even when the peer turns out to be v2-only.
 * A missing location is not an access decision: the document read still
 * authorizes the holder. Never use an acknowledged ask's possibly stale seq. */
export async function resolveRecoveryBounds(
	previous: PretextDocumentInput,
	locate: (id: string) => Promise<number>,
	asks: readonly string[] = [],
): Promise<RecoveryBounds> {
	const position = async (id: string) => {
		try {
			const seq = await locate(id);
			if (!validSeq(seq)) throw new IncompleteWindow("Invalid narrator history location");
			return seq;
		} catch (error) {
			if ((error as { status?: number }).status === 404) return undefined;
			throw error;
		}
	};
	const bounds: RecoveryBounds = { start: -1 };
	const first = previous.messages.find((row) => !isNestedRow(row));
	if (previous.hasPrev && first) {
		const current = await position(first.id);
		const seq = current ?? first.seq;
		if (seq == null || !validSeq(seq))
			throw new IncompleteWindow("Missing narrator head coordinate");
		bounds.start = seq - 1;
		if (current != null) bounds.headId = first.id;
	}
	if (previous.hasNext) {
		const last = previous.messages.findLast((row) => !isNestedRow(row));
		if (!last) throw new IncompleteWindow("Missing narrator end coordinate");
		const current = await position(last.id);
		const end = current ?? last.seq;
		if (end == null || !validSeq(end))
			throw new IncompleteWindow("Invalid narrator end coordinate");
		bounds.end = end;
		if (current != null) bounds.endId = last.id;
		for (const id of asks) {
			const seq = await position(id);
			if (seq == null || seq <= bounds.end) continue;
			bounds.end = seq;
			bounds.endId = id;
		}
	}
	return bounds;
}

/** Compare membership twice around bounded, unpinned REST pages. Appends past
 * the first ceiling cannot invalidate this read. A changed ref *inside* the
 * interval must never be smuggled in by a stale page or a cached suffix. */
export async function reconcileHistoryWindow(
	previous: PretextDocumentInput,
	reader: WindowReader,
): Promise<PretextDocumentInput | null> {
	const last = previous.messages.findLast((row) => !isNestedRow(row));
	const { start, end, endId, headId } = reader.bounds;
	const initial = await readRefs(reader, start, end);
	if (!initial) return null;
	const { rows, through, more, version } = initial;
	if (more && endId && endId !== last?.id)
		throw new IncompleteWindow("Pending ask exceeds recovery range");
	if ((headId && rows[0]?.id !== headId) || (!more && endId && rows.at(-1)?.id !== endId))
		throw new IncompleteWindow("Narrator recovery boundary moved");
	// A reader at the live edge should not be stranded on the first 500
	// missed messages. A fresh tail is a contiguous window, never a splice.
	if (more && reader.pinned && !previous.hasNext) return reader.tail();
	const cached = new Map<string, TreeMessage>();
	for (const [index, row] of previous.messages.entries()) {
		if (
			row === last ||
			isNestedRow(row) ||
			(previous.messages[index + 1] && isNestedRow(previous.messages[index + 1]))
		)
			continue;
		cached.set(row.id, row);
	}
	// Rows this pass takes at their word: just read here, or read moments ago. If the
	// closing manifest has moved past one, the next pass reads it; the others stand.
	const hydrated = new Map<string, TreeMessage>();
	const reused = rows.map((ref) => {
		const row = cached.get(ref.id);
		if (canReuse(row, ref)) return row;
		if (!row || !restRows.has(row) || !sameRevision(row, ref) || !reader.recent?.isCurrent(row))
			return undefined;
		hydrated.set(row.id, row);
		return row;
	});
	const messages: TreeMessage[] = [];
	const ids = new Set<string>();
	const append = (row: TreeMessage) => {
		if (ids.has(row.id) || messages.length >= reader.maxRows)
			throw new IncompleteWindow("Overlapping or oversized history window");
		ids.add(row.id);
		messages.push(row);
	};
	let hasPrev = previous.hasPrev;
	let messageVersion = version;
	let index = 0;
	while (index < rows.length) {
		const existing = reused[index];
		if (existing) {
			append(existing);
			index++;
			continue;
		}
		// Merge close misses into a single transport page. A run of alternating
		// tools and text should not turn a single read into hundreds of RPCs.
		let until = index + 1;
		let lastMiss = index;
		while (until < rows.length && until - index < reader.pageSize && until - lastMiss <= 4) {
			if (!reused[until]) lastMiss = until;
			until++;
		}
		until = lastMiss + 1;
		const page = await reader.page(rows[index].seq - 1, until - index);
		if (index === 0) hasPrev = page.hasPrev;
		messageVersion = page.messageVersion;
		const before = index;
		for (const row of page.messages) {
			if (!isNestedRow(row)) {
				hydrated.set(row.id, row);
				const ref = rows[index++];
				if (!ref || ref.id !== row.id || ref.seq !== row.seq)
					throw new IncompleteWindow("Narrator membership changed during hydration");
			}
			append(row);
		}
		if (index === before) throw new IncompleteWindow("Non-advancing narrator history page");
	}
	if (rows.length) {
		const check = await readRefs(reader, start, through);
		if (
			!check ||
			check.more ||
			check.rows.length !== rows.length ||
			check.rows.some((ref, i) => {
				const old = rows[i];
				const actual = hydrated.get(ref.id);
				if (old.id !== ref.id || old.seq !== ref.seq) return true;
				if (!actual) return !canReuse(reused[i], ref);
				// If a page overtook the first header, compare it with the second
				// observation. A changed mutable row stays dirty without discarding
				// unrelated completed rows or pinning the narrator-wide counter.
				if (actual.bodyRevision !== ref.bodyRevision || actual.stateRevision !== ref.stateRevision)
					reader.changed();
				return false;
			})
		)
			throw new IncompleteWindow("Narrator window changed during recovery");
	}
	// No visible survivors above a deleted head: fetch one authoritative page
	// rather than leaving an empty, cursorless window that cannot page upwards.
	if (!rows.length && (start >= 0 || previous.hasNext)) return reader.tail();
	return {
		messages,
		messageVersion,
		oldestLoadedSeq: rows[0]?.seq ?? null,
		newestLoadedSeq: rows.at(-1)?.seq ?? null,
		hasPrev: !!rows.length && hasPrev,
		hasNext: !!rows.length && (more || !!previous.hasNext),
	};
}

/** Membership and all durable fields come from the fresh projection. Carry only
 * live evidence for the same ledger occurrence; never apply an old WS body or
 * replay a callback (patch closures may consume queues). */
export function mergeRecoveryPatches(
	base: PretextDocumentInput,
	live: PretextDocumentInput,
	fresh: PretextDocumentInput,
): PretextDocumentInput {
	// An earlier successful pass may have retained a quiet tool's output
	// already. Preserve it across subsequent coalesced passes, too.
	const changed = new Map<string, TreeMessage>();
	for (const [index, row] of live.messages.entries()) {
		if (
			row !== base.messages[index] ||
			messageBody(row).some(
				(block) => block._streamingOutput !== undefined || block._structuredProgress !== undefined,
			)
		)
			changed.set(row.id, row);
	}
	if (!changed.size) return fresh;
	const messages = fresh.messages.map((row) => {
		const previous = changed.get(row.id);
		if (!previous || row.historyFallback || previous.historyFallback) return row;
		const prior = matchToolSnapshot(previous, row);
		if (!prior.elements.size) return row;
		return mapRowElements(row, (element, index) => {
			const old = prior.elements.get(index);
			if (
				!old ||
				!element.tcId ||
				old.tcId !== element.tcId ||
				old.executionAttempt !== element.executionAttempt ||
				!IN_FLIGHT_TOOL_ROW_STATUSES.has(element.status ?? "")
			)
				return element;
			const merged = mergeToolRecordWithSubagentActivity(old, element);
			if (!IN_FLIGHT_TOOL_ROW_STATUSES.has(merged.status ?? "")) return merged;
			return {
				...merged,
				...(old._streamingOutput !== undefined && { _streamingOutput: old._streamingOutput }),
				...(old._structuredProgress !== undefined && {
					_structuredProgress: old._structuredProgress,
				}),
			};
		});
	});
	return { ...fresh, messages };
}

/** Verified rows above the seam, live rows from the seam on. The newest page was
 * committed earlier and has followed the subscription since, so an older copy of
 * it in the verified read must not win. Undefined when the seam is gone. */
export function joinAtSeam(
	verified: PretextDocumentInput,
	live: PretextDocumentInput,
	seamId: string,
): PretextDocumentInput | undefined {
	const above = verified.messages.findIndex((row) => row.id === seamId);
	const from = live.messages.findIndex((row) => row.id === seamId);
	if (above < 0 || from < 0) return undefined;
	return {
		...live,
		messages: [...verified.messages.slice(0, above), ...live.messages.slice(from)],
		oldestLoadedSeq: verified.oldestLoadedSeq,
		hasPrev: verified.hasPrev,
	};
}

/** One owner per document window. Persisted events racing an authoritative
 * read dirty the next pass instead of retaining an unbounded frame queue.
 * A retry is scoped to this instance and cannot cross an explicit navigation. */
export class HistoryRecovery {
	private flight?: Promise<boolean>;
	private retry?: ReturnType<typeof setTimeout>;
	private failures = 0;
	private dirty = false;
	private retired = false;
	constructor(
		private readonly read: () => Promise<boolean>,
		private readonly finish: (complete: boolean) => void,
	) {}
	invalidate() {
		this.dirty = true;
	}
	/** Consume the mark right before a read that will cover whatever set it. */
	takeInvalidation(): boolean {
		const dirty = this.dirty;
		this.dirty = false;
		return dirty;
	}
	stop() {
		this.retired = true;
		clearTimeout(this.retry);
	}
	ready(): Promise<boolean> {
		if (this.retired) return Promise.resolve(false);
		if (this.flight) {
			this.dirty = true;
			return this.flight;
		}
		clearTimeout(this.retry);
		this.dirty = false;
		const work = this.read()
			.catch(() => false)
			.then((ok) => {
				if (this.retired) return false;
				this.flight = undefined;
				if (ok && !this.dirty) {
					this.finish(true);
					return true;
				}
				// A completed prefix remains published even under continuous writes.
				// Retry transient failures without waiting for an unrelated WS event.
				this.failures = ok ? 0 : this.failures + 1;
				if (!ok) this.finish(false);
				const delay = ok ? 120 : Math.min(15_000, 250 * 2 ** Math.min(this.failures - 1, 6));
				if (!this.retired) this.retry = setTimeout(() => void this.ready(), delay);
				return ok;
			});
		this.flight = work;
		return work;
	}
}
