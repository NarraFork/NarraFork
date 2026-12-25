import { narratorsApi } from "@frontend/lib/api/narrators";
import type { PretextDocumentPageResult, TreeMessage } from "@frontend/lib/api/types";
import { narratorLoadingMetrics } from "@frontend/lib/narrator-loading-metrics";
import { OLDER_HISTORY_MAX_REFS, type OlderHistoryTarget } from "@shared/history-display";
import type { NarratorRoundsPage } from "@shared/narrator-rounds";
import { endOfNestedRows, isNestedRow } from "../message/nested-rows";
import { peekCachedPretextDocument } from "./pretext-document-cache";
import { onPretextSessionChange, pretextSessionEpoch } from "./pretext-session-scope";
import {
	IncompleteWindow,
	reconcileHistoryWindow,
	rememberHistoryPage,
	resolveRecoveryBounds,
} from "./pretext-window-recovery";
import type { RecentHistoryReads } from "./recent-history-reads";

export type PretextDocumentFetchPage = (
	narratorId: string,
	opts: {
		afterSeq?: number;
		beforeSeq?: number;
		olderTarget?: OlderHistoryTarget;
		aroundSeq?: number;
		limit: number;
		messageVersion?: number;
		signal?: AbortSignal;
		maxResponseBytes?: number;
		onResponseBytes?: (bytes: number) => void;
	},
) => Promise<PretextDocumentPageResult>;

export interface PretextDocumentLoadOptions {
	/** Number of transport pages requested at a time; never a scroll coordinate. */
	pageSize?: number;
	/**
	 * Tail (first-screen) page size. Kept separate from `pageSize` because the
	 * first screen should measure only enough messages to fill the viewport — an
	 * LOD-aware value (see {@link firstScreenPageSizeForLod}) — while older pages
	 * fetched during upward scroll use the larger `pageSize` to cut round-trips.
	 */
	firstScreenPageSize?: number;
	/** Hard safety bound for one exact-layout build. */
	maxMessages?: number;
	fetchPage?: PretextDocumentFetchPage;
	/** Acknowledged Ask in Passing cards anchored at the detached endpoint. */
	recoveryAskIds?: readonly string[];
	recoveryAnchor?: () => string | undefined;
	/** After a budget failure, replace only the current reader's bounded slice. */
	recoverSlice?: boolean;
	/** Re-resolved at the end of the first manifest scan, not captured at mount. */
	recoveryPinned?: () => boolean;
	onRecoveryDrift?: () => void;
	/** Lets a repeated check skip rows it read moments ago; absent before the subscription. */
	recentReads?: RecentHistoryReads;
	/**
	 * A pinned reader's newest page, read after the subscription and joined to the
	 * loaded rows above it, before those rows are verified. `seamId` is its first
	 * row. Return false when persisted events raced the read, to read it once more.
	 */
	onFreshTail?: (window: PretextDocumentInput, seamId: string) => Promise<boolean>;
	onRecoveredRounds?: (narratorId: string, page?: NarratorRoundsPage) => void;
	/** Only native narrator documents use the private scoped history handshake. */
	fetchManifest?: typeof narratorsApi.getPretextWindowManifest;
	locateMessage?: (
		narratorId: string,
		messageId: string,
		signal?: AbortSignal,
	) => Promise<{ seq: number }>;
	/** Host-owned canonical recovery (e.g. chat ACK + fixed seq interval). */
	refreshWindow?: (args: {
		narratorId: string;
		window: PretextDocumentInput;
		signal: AbortSignal;
	}) => Promise<PretextDocumentInput>;
	/** Synchronous final barrier projection after async preparation, immediately before commit. */
	finalizeRefreshWindow?: (window: PretextDocumentInput) => PretextDocumentInput;
	/** Never replace retained history with a tail after a temporary recovery failure. */
	refreshFailurePolicy?: "retain";
	onRefreshError?: (error: unknown) => void;
	onProgress?: (loadedMessages: number) => void;
	/** Explicit structural reloads supersede a pending transport, never a normal mount. */
	forceTailReload?: boolean;
	/** Restore retries share this remaining budget, always capped at 10 seconds. */
	windowTimeoutMs?: number;
	/** Cancel only this waiter; other panels/preloaders keep the shared request alive. */
	signal?: AbortSignal;
}

export interface PretextDocumentInput {
	messages: TreeMessage[];
	messageVersion: number;
	/** Smallest loaded top-level seq; the `beforeSeq` cursor for the next older page. */
	oldestLoadedSeq: number | null;
	/** Largest loaded top-level seq; the `afterSeq` cursor for the next newer page. */
	newestLoadedSeq?: number | null;
	/** More (older) top-level messages exist above the loaded window. */
	hasPrev: boolean;
	/** More (newer) top-level messages exist below the loaded window (detached historical slice). */
	hasNext?: boolean;
	/** Optional initial round index piggybacked on tail load to avoid an extra cold-start HTTP request. */
	rounds?: NarratorRoundsPage;
}

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 100;
const DEFAULT_MAX_MESSAGES = 50_000;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
const MAX_WINDOW_PAGES = 100;
const MAX_WINDOW_ROWS = 10_000;
const MAX_WINDOW_BYTES = 32 * 1024 * 1024;
/** Newest-page reads in one pass while persisted events keep racing them. */
const MAX_FRESH_TAIL_READS = 3;
/**
 * Sentinel `afterSeq` for "from the very start". Top-level ref seq is always >= 0
 * (allocated as `(max ?? -1) + 1`), and no cursor now means the tail page, so the
 * full forward walk must anchor before the first message with an explicit value.
 */
const FROM_START_AFTER_SEQ = -1;

function resolvePageSize(pageSize = DEFAULT_PAGE_SIZE): number {
	if (!Number.isFinite(pageSize)) return DEFAULT_PAGE_SIZE;
	return Math.min(Math.max(Math.trunc(pageSize), 1), MAX_PAGE_SIZE);
}

function resolveMaxMessages(maxMessages = DEFAULT_MAX_MESSAGES): number {
	if (!Number.isFinite(maxMessages)) return DEFAULT_MAX_MESSAGES;
	return Math.max(1, Math.trunc(maxMessages));
}

/**
 * LOD-aware first-screen page size, calibrated against real narrators of varied
 * content profiles (heavy tool trees, subagent-dense, plain text). It is the
 * count that fills the viewport + overscan in ONE page for the common case, so
 * the shell fill-loop rarely needs a follow-up fetch:
 *
 * - LOD 1/2: activity folds to trace rows / count-lines, so many messages are
 *   needed to fill the viewport — but each measures almost nothing (~1ms/100), so
 *   a large page has negligible cost.
 * - LOD 3-5: cards expand and each message is tall, so few are needed; capping at
 *   40 keeps the expensive high-LOD measurement bounded (≈2x faster first paint)
 *   while still filling the viewport for every profile measured.
 */
export function firstScreenPageSizeForLod(lod: number): number {
	return lod <= 2 ? 100 : 40;
}

const defaultFetchPage: PretextDocumentFetchPage = (id, opts) =>
	narratorsApi.getPretextDocumentPage(id, opts);
function resolveFetchPage(
	fetchPage: PretextDocumentFetchPage | undefined,
): PretextDocumentFetchPage {
	return fetchPage ?? defaultFetchPage;
}

function assertValidMessageVersion(version: number): void {
	if (!Number.isSafeInteger(version) || version < 0)
		throw new Error("pretext document page has an invalid message version");
}

/**
 * The server can shorten a page at any top-level row. Never advance past an
 * unreturned row on the strength of the requested limit or a claimed bound.
 * Gaps in seq are legal (e.g. compacted history); nested rows are not cursors.
 */
function pageRange(page: PretextDocumentPageResult, limit: number) {
	let minSeq: number | undefined;
	let maxSeq = FROM_START_AFTER_SEQ;
	let rows = 0;
	const ids = new Set<string>();
	for (const message of page.messages) {
		if (!message.id || ids.has(message.id)) return undefined;
		if (isNestedRow(message)) {
			if (!ids.has(message.parentMessageId as string)) return undefined;
		} else {
			const seq = message.seq;
			if (seq == null || !Number.isSafeInteger(seq) || seq <= maxSeq || ++rows > limit)
				return undefined;
			minSeq ??= seq;
			maxSeq = seq;
		}
		ids.add(message.id);
	}
	if (minSeq == null || minSeq !== page.minSeq || maxSeq !== page.maxSeq) return undefined;
	return { minSeq, maxSeq, ids };
}

function oldestSeqOf(messages: readonly TreeMessage[]): number | null {
	let min: number | null = null;
	for (const message of messages) {
		const seq = typeof message.seq === "number" ? message.seq : null;
		if (seq == null || isNestedRow(message)) continue;
		if (min == null || seq < min) min = seq;
	}
	return min;
}

function newestSeqOf(messages: readonly TreeMessage[]): number | null {
	let max: number | null = null;
	for (const message of messages) {
		const seq = typeof message.seq === "number" ? message.seq : null;
		if (seq == null || isNestedRow(message)) continue;
		if (max == null || seq > max) max = seq;
	}
	return max;
}

/**
 * Load the newest (tail) transport page — the first screen of the exact layout.
 *
 * Unlike {@link loadPretextDocument} this does NOT walk the whole history. It
 * returns one bounded page plus the cursor/flags the coordinator needs to lazily
 * extend the loaded window upward (reverse infinite scroll) without ever
 * re-measuring committed rows.
 */
interface TailRequest {
	narratorId: string;
	fetchPage: PretextDocumentFetchPage;
	epoch: number;
	controller: AbortController;
	promise: Promise<PretextDocumentInput>;
	waiters: number;
	settled: boolean;
	consumed: boolean;
	reusable: boolean;
	timer?: ReturnType<typeof setTimeout>;
}
// Active grid panels are not cache entries: a fifth panel must never cancel the
// first panel's transport. Bound admission separately from idle handoff retention.
const MAX_ACTIVE_TAIL_REQUESTS = 32;
const MAX_TAIL_HANDOFFS = 4;
const TAIL_DEADLINE_MS = 15_000;
const activeTailRequests = new Set<TailRequest>();
const tailHandoffs = new Set<TailRequest>();
function dropTail(entry: TailRequest) {
	activeTailRequests.delete(entry);
	tailHandoffs.delete(entry);
	entry.reusable = false;
	clearTimeout(entry.timer);
}
function retainTailHandoff(entry: TailRequest) {
	activeTailRequests.delete(entry);
	tailHandoffs.add(entry);
	entry.timer = setTimeout(() => dropTail(entry), TAIL_DEADLINE_MS);
	while (tailHandoffs.size > MAX_TAIL_HANDOFFS) {
		const oldest = tailHandoffs.values().next().value;
		if (oldest) dropTail(oldest);
	}
}
const unsubscribeTailSession = onPretextSessionChange(() => {
	for (const entry of [...activeTailRequests, ...tailHandoffs]) {
		entry.controller.abort();
		dropTail(entry);
	}
});
export function invalidatePretextDocumentTail(narratorId: string): void {
	for (const entry of [...activeTailRequests, ...tailHandoffs]) {
		if (entry.narratorId !== narratorId) continue;
		entry.controller.abort();
		dropTail(entry);
	}
}
function abortTailError() {
	return new DOMException("Tail request cancelled", "AbortError");
}
function sharedTail(
	narratorId: string,
	options: PretextDocumentLoadOptions,
	preload: boolean,
): Promise<PretextDocumentInput> {
	if (options.signal?.aborted) return Promise.reject(abortTailError());
	const epoch = pretextSessionEpoch();
	const fetchPage = resolveFetchPage(options.fetchPage);
	if (options.forceTailReload) {
		for (const previous of [...activeTailRequests, ...tailHandoffs]) {
			if (previous.narratorId !== narratorId || previous.fetchPage !== fetchPage) continue;
			// Supersede lookup, not another consumer's transport or its active budget.
			previous.reusable = false;
			if (previous.settled && previous.waiters === 0) dropTail(previous);
		}
	}
	let entry = options.forceTailReload
		? undefined
		: [...activeTailRequests, ...tailHandoffs].find(
				(item) =>
					item.reusable &&
					item.narratorId === narratorId &&
					item.fetchPage === fetchPage &&
					item.epoch === epoch,
			);
	if (!entry) {
		if (activeTailRequests.size >= MAX_ACTIVE_TAIL_REQUESTS)
			return Promise.reject(new Error("Too many active tail requests (limit 32)"));
		const controller = new AbortController();
		entry = {
			narratorId,
			fetchPage,
			epoch,
			controller,
			promise: undefined as unknown as Promise<PretextDocumentInput>,
			waiters: 0,
			settled: false,
			consumed: false,
			reusable: true,
		};
		const request = entry;
		const metricToken = narratorLoadingMetrics.current(narratorId);
		if (metricToken) narratorLoadingMetrics.mark(metricToken, "tail-start");
		activeTailRequests.add(request);
		const deadline = setTimeout(() => controller.abort(), TAIL_DEADLINE_MS);
		let rejectAbort: () => void = () => {};
		const aborted = new Promise<never>((_resolve, reject) => {
			rejectAbort = () => reject(abortTailError());
			controller.signal.addEventListener("abort", rejectAbort, { once: true });
		});
		request.promise = (async () => {
			try {
				// Enforce the shared deadline even when a custom fetcher ignores abort.
				const page = await Promise.race([
					fetchPage(narratorId, {
						limit: resolvePageSize(options.firstScreenPageSize ?? options.pageSize),
						signal: controller.signal,
						maxResponseBytes: MAX_PAGE_BYTES,
					}),
					aborted,
				]);
				if (controller.signal.aborted || epoch !== pretextSessionEpoch()) throw abortTailError();
				assertValidMessageVersion(page.messageVersion);
				rememberHistoryPage(page);
				const oldestLoadedSeq = oldestSeqOf(page.messages);
				if (page.hasNext || (page.hasPrev && oldestLoadedSeq == null))
					throw new Error("pretext document tail has invalid sequence bounds");
				if (metricToken)
					narratorLoadingMetrics.mark(metricToken, "tail-ready", { rows: page.messages.length });
				return {
					messages: [...page.messages],
					messageVersion: page.messageVersion,
					oldestLoadedSeq,
					newestLoadedSeq: newestSeqOf(page.messages),
					hasPrev: page.hasPrev,
					hasNext: false,
					...(page.rounds ? { rounds: page.rounds } : {}),
				};
			} catch (error) {
				dropTail(request);
				throw error;
			} finally {
				clearTimeout(deadline);
				controller.signal.removeEventListener("abort", rejectAbort);
				request.settled = true;
			}
		})();
	}
	const request = entry;
	// Adopting an idle handoff makes it a live shared entry until its consumers
	// finish; it is no longer a candidate for cache eviction or TTL expiry.
	if (tailHandoffs.delete(request)) {
		clearTimeout(request.timer);
		activeTailRequests.add(request);
	}
	request.waiters++;
	if (!preload) request.consumed = true;
	return new Promise((resolve, reject) => {
		let active = true;
		const finish = () => {
			if (!active) return false;
			active = false;
			options.signal?.removeEventListener("abort", cancel);
			if (--request.waiters === 0) {
				if (!request.settled) {
					request.controller.abort();
					dropTail(request);
				} else if (request.consumed || !request.reusable) dropTail(request);
				else retainTailHandoff(request);
			}
			return true;
		};
		const cancel = () => {
			if (finish()) reject(abortTailError());
		};
		options.signal?.addEventListener("abort", cancel, { once: true });
		request.promise.then(
			(input) => {
				if (!finish()) return;
				if (request.controller.signal.aborted || request.epoch !== pretextSessionEpoch()) {
					reject(abortTailError());
					return;
				}
				options.onProgress?.(input.messages.length);
				resolve(input);
			},
			(error) => {
				if (finish()) reject(error);
			},
		);
	});
}
export function loadPretextDocumentTail(
	narratorId: string,
	options: PretextDocumentLoadOptions = {},
): Promise<PretextDocumentInput> {
	return sharedTail(narratorId, options, false);
}
export function preloadPretextDocumentTail(
	narratorId: string,
	options: PretextDocumentLoadOptions = {},
): Promise<PretextDocumentInput> {
	if (options.signal?.aborted) return Promise.reject(abortTailError());
	// A warm window is adopted synchronously and revalidated canonically by the
	// coordinator. Do not race it with another unsolicited tail transport.
	if (!options.forceTailReload) {
		const cached = peekCachedPretextDocument(narratorId);
		if (cached) return Promise.resolve(cached);
	}
	return sharedTail(narratorId, options, true);
}
if (import.meta.hot) import.meta.hot.dispose(unsubscribeTailSession);

function windowAbortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error || signal.reason instanceof DOMException
		? signal.reason
		: new DOMException("Window refresh cancelled", "AbortError");
}
function readWithinWindowBudget<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(windowAbortReason(signal));
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(windowAbortReason(signal));
		signal.addEventListener("abort", abort, { once: true });
		Promise.resolve()
			.then(() => {
				if (signal.aborted) throw windowAbortReason(signal);
				return read();
			})
			.then(
				(value) => {
					signal.removeEventListener("abort", abort);
					if (signal.aborted) reject(windowAbortReason(signal));
					else resolve(value);
				},
				(error) => {
					signal.removeEventListener("abort", abort);
					reject(error);
				},
			);
	});
}

function isDocumentChangedError(error: unknown): boolean {
	const failure = error as { status?: number; data?: { code?: unknown } } | null;
	return failure?.status === 409 && failure.data?.code === "PRETEXT_DOCUMENT_CHANGED";
}

// Narrator HTTP reports streamed bytes. Embedders without a byte callback still
// pay for their payload, but never allocate a second copy of a page or window.
function unreportedPageBytes(page: PretextDocumentPageResult, budget: number): number {
	const encoder = new TextEncoder();
	const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
	let size = bytes({ ...page, messages: [] }) + Math.max(0, page.messages.length - 1);
	for (const row of page.messages) {
		if (size > budget) break;
		size += bytes(row);
	}
	return size;
}

/**
 * Re-read the current window by stable message IDs, not their shifted seqs.
 * Only publish a complete revision. A lost boundary or a pinned 409 tells the
 * coordinator to perform a structural reload; other transport failures propagate.
 */
export async function refreshPretextDocumentWindow(
	narratorId: string,
	previous: PretextDocumentInput,
	options: PretextDocumentLoadOptions = {},
): Promise<PretextDocumentInput | undefined> {
	if (
		!options.fetchManifest &&
		(!previous.messages[0]?.id || previous.messages.length > MAX_WINDOW_ROWS)
	)
		return undefined;
	try {
		return await readForwardWindow(narratorId, options, previous);
	} catch (error) {
		if (error instanceof IncompleteWindow || isDocumentChangedError(error)) return undefined;
		throw error;
	}
}

/**
 * Window and legacy full-document reads share one deadline, byte allowance and
 * 100-request ceiling. Bound growth separately in rows, not expected full pages:
 * a budget-limited page may contain just one real conversation row.
 */
async function readForwardWindow(
	narratorId: string,
	options: PretextDocumentLoadOptions,
	previous?: PretextDocumentInput,
): Promise<PretextDocumentInput> {
	const pageSize = resolvePageSize(options.pageSize);
	// Retain the original 500-row minimum allowance and 100 mutation slots.
	const maxMessages = previous
		? Math.min(
				resolveMaxMessages(options.maxMessages),
				MAX_WINDOW_ROWS,
				Math.max(500, previous.messages.length + 100),
			)
		: resolveMaxMessages(options.maxMessages);
	let detachedEnd = previous?.hasNext
		? previous.messages.findLast((message) => !isNestedRow(message))?.id
		: undefined;
	if (previous?.hasNext && !detachedEnd && !options.fetchManifest)
		throw new IncompleteWindow("missing detached boundary");
	let remainingBytes = MAX_WINDOW_BYTES;
	const controller = new AbortController();
	const parentAbort = () => controller.abort(options.signal?.reason);
	if (options.signal?.aborted) parentAbort();
	else options.signal?.addEventListener("abort", parentAbort, { once: true });
	const timeoutMs = Number.isFinite(options.windowTimeoutMs)
		? Math.min(10_000, Math.max(1, options.windowTimeoutMs as number))
		: 10_000;
	const deadline = performance.now() + timeoutMs;
	const timeout = () =>
		controller.abort(new DOMException("Window refresh timed out", "TimeoutError"));
	const timer = setTimeout(timeout, timeoutMs);
	const checkDeadline = () => {
		// A run of already-resolved custom reads can otherwise starve the timer.
		if (performance.now() >= deadline) timeout();
		if (controller.signal.aborted) throw windowAbortReason(controller.signal);
	};
	try {
		const fetchManifest = options.fetchManifest;
		let usedPages = 0;
		let afterSeq = FROM_START_AFTER_SEQ;
		let expectedHead = previous?.messages[0]?.id;
		if (previous && fetchManifest) {
			const fetchPage = resolveFetchPage(options.fetchPage);
			const locate = options.locateMessage ?? narratorsApi.getMessageLocation;
			const read = async <T>(
				request: (budget: {
					signal: AbortSignal;
					maxResponseBytes: number;
					onResponseBytes: (size: number) => void;
				}) => Promise<T>,
				cost: (result: T) => number,
			) => {
				checkDeadline();
				if (usedPages++ >= MAX_WINDOW_PAGES || remainingBytes <= 0)
					throw new IncompleteWindow("Narrator recovery exceeded its request budget");
				let reported: number | undefined;
				const result = await readWithinWindowBudget(
					() =>
						request({
							signal: controller.signal,
							maxResponseBytes: Math.min(remainingBytes, MAX_PAGE_BYTES),
							onResponseBytes: (size) => {
								reported = size;
							},
						}),
					controller.signal,
				);
				checkDeadline();
				const bytes = reported ?? cost(result);
				if (
					!Number.isSafeInteger(bytes) ||
					bytes <= 0 ||
					bytes > remainingBytes ||
					bytes > MAX_PAGE_BYTES
				)
					throw new IncompleteWindow("Narrator recovery exceeded its byte budget");
				remainingBytes -= bytes;
				return result;
			};
			const recent = options.recentReads;
			const tail = async (limit = pageSize) => {
				const startedAt = recent?.start();
				const page = await read(
					(budget) => fetchPage(narratorId, { ...budget, limit }),
					(value) => unreportedPageBytes(value, remainingBytes),
				);
				assertValidMessageVersion(page.messageVersion);
				if (page.hasNext || (page.messages.length ? !pageRange(page, limit) : page.hasPrev))
					throw new IncompleteWindow("Invalid narrator tail");
				rememberHistoryPage(page);
				if (startedAt) recent?.remember(page, startedAt);
				return { ...page, oldestLoadedSeq: page.minSeq, newestLoadedSeq: page.maxSeq };
			};
			const locateSeq = async (id: string) => {
				checkDeadline();
				if (usedPages++ >= MAX_WINDOW_PAGES)
					throw new IncompleteWindow("Narrator recovery exceeded its request budget");
				return (
					await readWithinWindowBudget(
						() => locate(narratorId, id, controller.signal),
						controller.signal,
					)
				).seq;
			};
			// A bound must cause a smaller next read, not an infinite retry of
			// identical work. Preserve the visible message if the reader is detached.
			if (
				options.recoverSlice ||
				previous.messages.length > MAX_WINDOW_ROWS ||
				(previous.hasNext && !detachedEnd)
			) {
				if ((!previous.hasNext && options.recoveryPinned?.()) || !previous.messages.length)
					return tail();
				const anchorId = options.recoveryAnchor?.();
				const anchor = previous.messages.find((row) => row.id === anchorId) ?? previous.messages[0];
				// If a previous walk could not reach a pending form, center the
				// bounded retry on the form rather than silently losing the ACK.
				let aroundSeq = anchor?.seq;
				let targetId: string | undefined;
				for (const id of [...(options.recoveryAskIds ?? []), anchor.id]) {
					try {
						aroundSeq = await locateSeq(id);
						if (id !== anchor.id) targetId = id;
						break;
					} catch (error) {
						if ((error as { status?: number }).status !== 404) throw error;
					}
				}
				if (aroundSeq == null || !Number.isSafeInteger(aroundSeq) || aroundSeq < 0)
					throw new IncompleteWindow("Missing recovery anchor");
				const page = await read(
					(budget) => fetchPage(narratorId, { ...budget, aroundSeq, limit: pageSize }),
					(value) => unreportedPageBytes(value, remainingBytes),
				);
				assertValidMessageVersion(page.messageVersion);
				if (targetId && !page.messages.some((row) => row.id === targetId))
					throw new IncompleteWindow("Narrator ask moved during slice recovery");
				if (!page.messages.length) return tail();
				const range = pageRange(page, pageSize);
				if (!range) throw new IncompleteWindow("Invalid narrator recovery slice");
				rememberHistoryPage(page);
				return {
					messages: page.messages,
					oldestLoadedSeq: range.minSeq,
					newestLoadedSeq: range.maxSeq,
					messageVersion: page.messageVersion,
					hasPrev: page.hasPrev,
					hasNext: page.hasNext,
				};
			}
			// The newest page first: it is what a pinned reader looks at, and one fresh
			// post-subscription page certifies its own membership and bodies. Walking
			// the loaded rows oldest first would hold it back until every page is read.
			let verify = previous;
			let newest: PretextDocumentInput | undefined;
			let attempt = 1;
			for (
				;
				!previous.hasNext && previous.messages.length > 0 && options.recoveryPinned?.();
				attempt++
			) {
				// A window that starts at the first message may fit one whole page.
				const fresh = await tail(
					previous.hasPrev ? Math.min(pageSize, previous.messages.length) : pageSize,
				);
				if (!options.recoveryPinned()) break;
				const first = fresh.messages[0];
				const above = previous.messages.findIndex((row) => row.id === first?.id);
				// It covers everything that was loaded: nothing is left to verify.
				if (!fresh.hasPrev || !first || above === 0) return fresh;
				if (!options.onFreshTail) break;
				// Join it to the rows it touches. Across a gap it stands alone until the
				// rows in between are read: an old prefix is never spliced onto it.
				const prefix = previous.messages.slice(0, Math.max(0, above));
				const joined = prefix.length
					? {
							...fresh,
							messages: [...prefix, ...fresh.messages],
							oldestLoadedSeq: previous.oldestLoadedSeq,
							hasPrev: previous.hasPrev,
						}
					: fresh;
				const settled = await options.onFreshTail(joined, first.id);
				if (!settled && attempt < MAX_FRESH_TAIL_READS) continue;
				// Events keep racing it. Still verify the rows above, or a busy session would
				// never correct them, and have the caller read once more afterwards.
				if (!settled) options.onRecoveryDrift?.();
				newest = fresh;
				if (prefix.length) verify = { ...previous, messages: prefix };
				break;
			}
			// The reader scrolled up after a raced page was shown; that page needs another read.
			if (!newest && attempt > 1) options.onRecoveryDrift?.();
			const bounds = await resolveRecoveryBounds(
				verify,
				locateSeq,
				newest ? [] : options.recoveryAskIds,
			);
			if (newest) {
				// Up to and including the seam, so a row inserted right above it cannot hide.
				bounds.end = newest.oldestLoadedSeq as number;
				bounds.endId = newest.messages[0].id;
			}
			const recovered = await reconcileHistoryWindow(verify, {
				pageSize,
				get pinned() {
					return !newest && (options.recoveryPinned?.() ?? false);
				},
				changed: () => options.onRecoveryDrift?.(),
				maxRows: maxMessages,
				tail,
				recent,
				bounds,
				manifest: (afterSeq, throughSeq, limit) =>
					read(
						(budget) => fetchManifest(narratorId, { ...budget, afterSeq, throughSeq, limit }),
						(value) => new TextEncoder().encode(JSON.stringify(value)).byteLength,
					),
				page: async (afterSeq, limit) => {
					const startedAt = recent?.start();
					const page = await read(
						(budget) => fetchPage(narratorId, { ...budget, afterSeq, limit }),
						(value) => unreportedPageBytes(value, remainingBytes),
					);
					assertValidMessageVersion(page.messageVersion);
					const range = pageRange(page, limit);
					if (!range || range.minSeq <= afterSeq)
						throw new IncompleteWindow("Invalid narrator recovery page");
					rememberHistoryPage(page);
					if (startedAt) recent?.remember(page, startedAt);
					return page;
				},
			});
			// Too much is missing above the newest page to read it in one pass. Keep that
			// page alone; the reader can page up from it.
			if (recovered && newest && !recovered.messages.some((row) => row.id === bounds.endId))
				return newest;
			if (recovered) return recovered;
			// A v2-only peer ignored the new parameter. Use the existing pinned walk.
			if (!previous.messages.length) return tail();
			afterSeq = bounds.start;
			expectedHead = bounds.headId;
			if (previous.hasNext) {
				// Losing the end does not imply losing the reader's anchor. Let the
				// bounded slice retry check it before falling back to the live tail.
				if (!bounds.endId) throw new IncompleteWindow("Missing detached recovery endpoint");
				detachedEnd = bounds.endId;
			}
		} else if (previous) {
			const locate = options.locateMessage ?? narratorsApi.getMessageLocation;
			const location = await readWithinWindowBudget(
				() => locate(narratorId, previous.messages[0].id, controller.signal),
				controller.signal,
			);
			if (!Number.isSafeInteger(location.seq) || location.seq < 0)
				throw new IncompleteWindow("invalid head location");
			afterSeq = location.seq - 1;
		}
		const fetchPage = resolveFetchPage(options.fetchPage);
		let version: number | undefined;
		let hasPrev = false;
		const messages: TreeMessage[] = [];
		const messageIds = new Set<string>();
		for (let pageIndex = 0; pageIndex + usedPages < MAX_WINDOW_PAGES; pageIndex++) {
			checkDeadline();
			if (remainingBytes <= 0) throw new IncompleteWindow("pretext document exceeds byte budget");
			let reportedBytes: number | undefined;
			const page = await readWithinWindowBudget(
				() =>
					fetchPage(narratorId, {
						afterSeq,
						limit: pageSize,
						messageVersion: version,
						signal: controller.signal,
						maxResponseBytes: remainingBytes,
						onResponseBytes: (bytes) => {
							reportedBytes = bytes;
						},
					}),
				controller.signal,
			);
			const pageBytes = reportedBytes ?? unreportedPageBytes(page, remainingBytes);
			if (!Number.isSafeInteger(pageBytes) || pageBytes <= 0 || pageBytes > remainingBytes)
				throw new IncompleteWindow("pretext document exceeds byte budget");
			remainingBytes -= pageBytes;
			checkDeadline();
			assertValidMessageVersion(page.messageVersion);
			if (version != null && version !== page.messageVersion)
				throw new IncompleteWindow("pretext document changed during pagination");
			version = page.messageVersion;
			if (!previous && pageIndex === 0 && !page.messages.length && !page.hasNext)
				return {
					messages,
					messageVersion: version,
					oldestLoadedSeq: null,
					newestLoadedSeq: null,
					hasPrev,
					hasNext: false,
				};
			rememberHistoryPage(page);
			const range = pageRange(page, pageSize);
			if (!range || range.minSeq <= afterSeq)
				throw new IncompleteWindow("pretext document pages overlap or did not advance");
			if (previous && pageIndex === 0) {
				// A concurrent insertion between locate and fetch can shift the boundary.
				if (expectedHead && (page.messages[0].id !== expectedHead || range.minSeq !== afterSeq + 1))
					throw new IncompleteWindow("pretext document head changed");
				hasPrev = page.hasPrev;
			}
			for (const id of range.ids) {
				if (messageIds.has(id)) throw new IncompleteWindow("pretext document pages overlap");
				messageIds.add(id);
			}
			// A detached end can move after edits. Stop at its actual row (including
			// its children), not a stale seq or the end of an arbitrary transport page.
			const end = detachedEnd
				? page.messages.findIndex((row) => row.id === detachedEnd && !isNestedRow(row))
				: -1;
			const take = end < 0 ? page.messages.length : endOfNestedRows(page.messages, end);
			const count = messages.length + take;
			if (count > maxMessages || (count === maxMessages && page.hasNext && end < 0))
				throw new IncompleteWindow(
					`pretext document exceeds the ${maxMessages}-message exact-layout limit`,
				);
			for (let i = 0; i < take; i++) messages.push(page.messages[i]);
			if (!previous) options.onProgress?.(messages.length);
			checkDeadline();
			if (!page.hasNext || end >= 0) {
				if (detachedEnd && end < 0) throw new IncompleteWindow("pretext document end changed");
				return {
					messages,
					messageVersion: version,
					oldestLoadedSeq: oldestSeqOf(messages),
					newestLoadedSeq: newestSeqOf(messages),
					hasPrev,
					hasNext: page.hasNext || take < page.messages.length,
				};
			}
			afterSeq = range.maxSeq;
		}
		throw new IncompleteWindow("pretext document exceeds page budget");
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", parentAbort);
	}
}

/**
 * Fetch the page immediately older than `beforeSeq` and prepend it to the
 * existing input.
 *
 * Why this does NOT pin `messageVersion`
 * -------------------------------------
 * It used to send the loaded version and throw when the server's differed. That
 * looked like a safety check but was a live-lock: the server bumps
 * `messageVersion` on every message insert AND on tool completion, while a live
 * lifecycle patch deliberately keeps the client's version fixed (CONTRACT.md §4.5
 * — moving it would invalidate every committed row's cached measurement). So after
 * any tool finished, the two had drifted by construction and the next upward scroll
 * got a 409 that put the coordinator into `error`, where `loadOlder` early-returns
 * forever: older history became silently unloadable, with no visible error because
 * the canvas kept rendering the pages it already had.
 *
 * The version was never the property that mattered here. Prepending is safe as long
 * as the incoming page is STRICTLY OLDER than what is loaded, checked below.
 * Atomicity of the page
 * itself is enforced server-side (it re-checks its own version mid-build), so a page
 * spanning a mutation is still rejected there.
 *
 * A version difference is therefore informational: newer tail content the loaded
 * window does not have yet, which the structural reload path owns.
 */
export async function loadPretextDocumentOlder(
	narratorId: string,
	previous: PretextDocumentInput,
	options: PretextDocumentLoadOptions = {},
	olderTarget?: OlderHistoryTarget,
): Promise<PretextDocumentInput> {
	return loadAdjacentPage(narratorId, previous, options, "older", olderTarget);
}

async function loadAdjacentPage(
	narratorId: string,
	previous: PretextDocumentInput,
	options: PretextDocumentLoadOptions,
	direction: "older" | "newer",
	olderTarget?: OlderHistoryTarget,
): Promise<PretextDocumentInput> {
	if (options.signal?.aborted) throw abortTailError();
	const older = direction === "older";
	if (!(older ? previous.hasPrev : previous.hasNext)) return previous;
	const cursor = older
		? (previous.oldestLoadedSeq ?? oldestSeqOf(previous.messages))
		: (previous.newestLoadedSeq ?? newestSeqOf(previous.messages));
	if (cursor == null || !Number.isSafeInteger(cursor) || cursor < 0)
		throw new Error("pretext document is missing a valid page cursor");
	const maxMessages = resolveMaxMessages(options.maxMessages);
	// Only negotiated reads accept a larger contiguous page. An older server
	// simply clamps the requested limit to 100 and ignores the optional hint.
	const pageSize = olderTarget
		? Math.min(OLDER_HISTORY_MAX_REFS, Math.max(1, maxMessages - previous.messages.length))
		: resolvePageSize(options.pageSize);
	const fetchPage = resolveFetchPage(options.fetchPage);
	const page = await fetchPage(narratorId, {
		...(older ? { beforeSeq: cursor } : { afterSeq: cursor }),
		...(olderTarget && { olderTarget }),
		limit: pageSize,
		signal: options.signal,
		maxResponseBytes: MAX_PAGE_BYTES,
	});
	if (options.signal?.aborted) throw abortTailError();
	assertValidMessageVersion(page.messageVersion);
	if (!page.messages.length) {
		// A contradictory empty page must stay retryable, not latch off paging.
		if (older ? page.hasPrev : page.hasNext)
			throw new Error("pretext document pagination did not advance");
		return older
			? { ...previous, hasPrev: false }
			: { ...previous, newestLoadedSeq: cursor, hasNext: false };
	}
	rememberHistoryPage(page);
	const range = pageRange(page, pageSize);
	if (
		!range ||
		(older ? range.maxSeq >= cursor : range.minSeq <= cursor) ||
		previous.messages.some((row) => range.ids.has(row.id))
	)
		throw new Error(`pretext document pages overlap or are not strictly ${direction}`);
	if (previous.messages.length + page.messages.length > maxMessages)
		throw new Error(`pretext document exceeds the ${maxMessages}-message exact-layout limit`);
	const messages = older
		? [...page.messages, ...previous.messages]
		: [...previous.messages, ...page.messages];
	options.onProgress?.(messages.length);
	return {
		...previous,
		messages,
		oldestLoadedSeq: older ? range.minSeq : (previous.oldestLoadedSeq ?? oldestSeqOf(messages)),
		newestLoadedSeq: older ? (previous.newestLoadedSeq ?? newestSeqOf(messages)) : range.maxSeq,
		hasPrev: older ? page.hasPrev : previous.hasPrev,
		hasNext: older ? (previous.hasNext ?? false) : page.hasNext,
	};
}

/**
 * Load a bounded window centered around `targetSeq` without fetching intermediate
 * or tail messages. Used for long-range navigator/search jumps in deep histories.
 */
export async function loadPretextDocumentAround(
	narratorId: string,
	targetSeq: number,
	options: PretextDocumentLoadOptions = {},
): Promise<PretextDocumentInput> {
	if (options.signal?.aborted) throw abortTailError();
	if (!Number.isSafeInteger(targetSeq) || targetSeq < 0)
		throw new Error("pretext document has an invalid target sequence");
	const pageSize = resolvePageSize(options.firstScreenPageSize ?? options.pageSize);
	const fetchPage = resolveFetchPage(options.fetchPage);
	const page = await fetchPage(narratorId, {
		aroundSeq: targetSeq,
		limit: pageSize,
		signal: options.signal,
		maxResponseBytes: MAX_PAGE_BYTES,
	});
	if (options.signal?.aborted) throw abortTailError();
	assertValidMessageVersion(page.messageVersion);
	rememberHistoryPage(page);
	const range = pageRange(page, pageSize);
	if (!range || !page.messages.some((row) => !isNestedRow(row) && row.seq === targetSeq))
		throw new Error("pretext document page does not contain the target row");
	options.onProgress?.(page.messages.length);
	return {
		messages: [...page.messages],
		messageVersion: page.messageVersion,
		oldestLoadedSeq: range.minSeq,
		newestLoadedSeq: range.maxSeq,
		hasPrev: page.hasPrev,
		hasNext: page.hasNext,
	};
}

/**
 * Fetch the page immediately newer than `newestLoadedSeq` and append it to the
 * existing detached window. Mirrors {@link loadPretextDocumentOlder} in the
 * downward direction and keeps `messageVersion` stable so committed rows retain
 * their cached measurements.
 */
export async function loadPretextDocumentNewer(
	narratorId: string,
	previous: PretextDocumentInput,
	options: PretextDocumentLoadOptions = {},
): Promise<PretextDocumentInput> {
	return loadAdjacentPage(narratorId, previous, options, "newer");
}

/**
 * Load the complete ordered message input required to compute one exact layout.
 *
 * Retained as a fallback (and for tests): it walks every transport page from the
 * start. Interactive first-screen rendering uses {@link loadPretextDocumentTail}
 * plus {@link loadPretextDocumentOlder} instead so long histories do not fetch
 * the entire document up front.
 */
export async function loadPretextDocument(
	narratorId: string,
	options: PretextDocumentLoadOptions = {},
): Promise<PretextDocumentInput> {
	return readForwardWindow(narratorId, options);
}
