import type { TreeMessage } from "@frontend/lib/api/types";
import { OLDER_HISTORY_MAX_VISIBLE_ROWS } from "@shared/history-display";
import {
	capturePretextLayoutAnchor,
	type PretextLayoutAnchor,
	type PretextLayoutIndex,
	type PretextLayoutManifest,
	restorePretextLayoutAnchor,
} from "@shared/pretext-layout";
import { resetPreparedMarkdownCache } from "@shared/pretext-layout/prepared-markdown-cache";
import { bareRowMetrics } from "@shared/pretext-layout/row-metrics";
import { getTypographyRevision } from "@shared/pretext-layout/typography";
import { MessageSegmentationCache } from "../message/message-segments";
import { isNestedRow } from "../message/nested-rows";
import type { NarratorMsg } from "../narrator-panel-types";
import { withCommittedToolFrames } from "./committed-tool-frame";
import {
	ensureKatexLoaded,
	getFontRevision,
	getKatexRevision,
	isKatexReady,
	isKatexRequested,
} from "./katex-runtime";
import { measureCache } from "./measure-cache";
import { withStableKatexLayout } from "./measure/math-support";
import {
	collectMathCandidateTexts,
	collectNewMathCandidateTexts,
	createMathScanCursor,
	type MathScanCursor,
} from "./message-math-text";
import type { RenderLod } from "./prepared-block";
import {
	invalidateCachedPretextDocument,
	peekCachedPretextDocument,
	writeCachedPretextDocument,
} from "./pretext-document-cache";
import {
	buildPretextDocumentLayout,
	type BuildPretextDocumentLayoutOptions,
} from "./pretext-document-layout";
import {
	firstScreenPageSizeForLod,
	invalidatePretextDocumentTail,
	loadPretextDocumentAround,
	loadPretextDocumentNewer,
	loadPretextDocumentOlder,
	loadPretextDocumentTail,
	type PretextDocumentInput,
	type PretextDocumentLoadOptions,
	refreshPretextDocumentWindow,
} from "./pretext-document-loader";
import { onPretextSessionChange, pretextSessionEpoch } from "./pretext-session-scope";
import { resetWindowChoices } from "./pretext-window-choices";
import { HistoryRecovery, joinAtSeam, mergeRecoveryPatches } from "./pretext-window-recovery";
import { RecentHistoryReads } from "./recent-history-reads";
import { createScopedMeasureElement } from "./registry";
import { StreamingBlockCache } from "./streaming-block-cache";
import { projectPendingReasoning, projectStreamingDocument } from "./streaming-handoff";
import { askInPassingBlock, syncAskInPassingMessage } from "./vlist-ask-in-passing-sync";
import { trimClockNow, trimLoadedHead } from "./vlist-head-trim";
import {
	appendLoadedMessage,
	mergeCatchUpWindow,
	upsertLoadedMessage,
} from "./vlist-message-append";
import { insertLoadedMessage } from "./vlist-message-insert";
import { removeLoadedMessages } from "./vlist-message-remove";
import { type ReplaceAliases, replaceLoadedMessage } from "./vlist-message-replace";
import type { VListItem } from "./vlist-pipeline";
import type { ResizePermissionResolver } from "./vlist-resize-permission";
import { indexWithHeightOverrides, previewResize } from "./vlist-resize-preview";

export type PretextLayoutCoordinatorStatus = "idle" | "loading" | "computing" | "ready" | "error";

/** Live scroll state read at commit time for prepend correction. */
export interface PrependView {
	scrollTop: number;
	pinnedToBottom: boolean;
	viewportHeight: number;
}

export interface PretextLayoutCoordinatorSnapshot {
	status: PretextLayoutCoordinatorStatus;
	input?: PretextDocumentInput;
	/**
	 * The live streaming message currently appended to the document, if any.
	 *
	 * Kept OUTSIDE `input` on purpose: `input` is the persisted, paginated snapshot
	 * (its `messages.length`, `oldestLoadedSeq`, `hasPrev` and version drive
	 * `loadOlder`'s prepend arithmetic and its version consistency checks).
	 * A synthetic, unpersisted row must not participate in any of that.
	 */
	streamingMessage?: TreeMessage | null;
	manifest?: PretextLayoutManifest;
	index?: PretextLayoutIndex;
	items?: readonly VListItem[];
	/** Last full-build semantics, unchanged by width-only preview frames. */
	semanticItems?: readonly VListItem[];
	semanticManifest?: PretextLayoutManifest;
	/** Mixed per-item widths, present only while the resize preview is painted. */
	resizePreview?: boolean;
	resizeWidth?: number;
	resizeMeasuredCount?: number;
	/** Every preview is an atomic geometry + scroll correction, even at the same top. */
	resizeRevision?: number;
	scrollTop?: number;
	scrollTopAnchorKind?: PretextLayoutAnchor["kind"];
	/**
	 * Present (and true) only when this correction answers TAIL GROWTH — a streaming
	 * row growing, a message appended, a live patch resizing a card at the tail —
	 * so the shell may glide the pinned viewport to the new bottom instead of
	 * snapping (vlist-smooth-follow). Every other correction (prepend re-pin, fold,
	 * LOD, removal, truncation, restore) omits it and stays instant: those mean
	 * "keep what the reader sees", not "new content arrived", and the fold/LOD
	 * transitions own their own FLIP geometry.
	 */
	scrollTopSmoothFollow?: boolean;
	/** More (older) messages exist above the loaded window. */
	hasPrev?: boolean;
	/** More (newer) messages exist below the loaded window (detached historical slice). */
	hasNext?: boolean;
	/** An older-page fetch is in flight (drives the load indicator). */
	loadingOlder?: boolean;
	/** A newer-page fetch is in flight (drives the downward load indicator). */
	loadingNewer?: boolean;
	/**
	 * Wall-clock cost (ms) of the most recent layout build.
	 *
	 * DIAGNOSTIC ONLY. It deliberately drives no behaviour: it times the measurement
	 * pass, and using it to decide whether a resize could "afford" a rebuild is exactly
	 * what made the drag freeze inert (a realistic window measures ~2ms while its
	 * mounted DOM takes an order of magnitude longer to rebuild). See
	 * vlist-width-settle for why no cost estimate is consulted at all.
	 */
	lastBuildMs?: number;
	error?: Error;
	historyRetrying?: boolean;
}

export interface PretextLayoutBuildOptions extends Omit<
	BuildPretextDocumentLayoutOptions,
	"layoutRevision" | "documentRevision" | "lod"
> {
	lod: RenderLod;
	/** Active session: the latest empty reasoning may still hide ongoing thought. */
	keepEmptyReasoningLive?: boolean;
	isSubagent?: boolean;
}

/**
 * Capture the scroll anchor for a rebuild: the bottom distance when pinned,
 * otherwise the item under the FOCUS POINT plus the offset into it. Restoring it
 * after the rebuild (restorePretextLayoutAnchor) keeps that point's content fixed
 * even when an item's height changed.
 *
 * `view.focusOffset` (document px) is the point the user is pointing at — the
 * mouse for alt+wheel, the pinch center for two fingers. Absent (live patches,
 * width changes) it defaults to the viewport top, which is the behavior every
 * non-gesture rebuild wants.
 *
 * Lives here (rather than in the hook) because BOTH the hook's rebuild path and
 * the coordinator's own live-patch path must capture identically — two copies
 * would be free to drift and silently reintroduce viewport jumps.
 */
/** Monotonic clock, falling back to Date.now in environments without performance. */
function now(): number {
	return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export function captureCoordinatorAnchor(
	index: PretextLayoutIndex,
	view: {
		scrollTop: number;
		viewportHeight: number;
		pinnedToBottom: boolean;
		focusOffset?: number;
	},
): PretextLayoutAnchor {
	return capturePretextLayoutAnchor(
		index,
		view.scrollTop,
		view.viewportHeight,
		view.pinnedToBottom,
		{ focusOffset: view.focusOffset },
	);
}

// Limit extra location reads per recovery. Each verified interval also
// includes intervening inserts, irrespective of HTTP/WS delivery order.
const MAX_ENDPOINT_ASKS = 8;
export class PretextLayoutCoordinator {
	private readonly streamingBlockCache = new StreamingBlockCache();
	private readonly segmentationCache = new MessageSegmentationCache();
	private committedTypography = -1;
	private committedNarrator: string | undefined;
	private readonly measure = withCommittedToolFrames(
		withStableKatexLayout(createScopedMeasureElement(this.streamingBlockCache), (key) => {
			if (this.committedNarrator !== this.narratorId) return undefined;
			const row = this.current.index?.itemByKey(key);
			return row && this.current.items?.[row.index]?.measured;
		}),
		(key, lod) => {
			if (
				this.committedNarrator !== this.narratorId ||
				this.current.manifest?.lod !== lod ||
				this.committedTypography !== getTypographyRevision()
			)
				return undefined;
			const row = this.current.index?.itemByKey(key);
			return row && this.current.items?.[row.index];
		},
	);
	private generation = 0;
	private readonly sessionEpoch = pretextSessionEpoch();
	private input: PretextDocumentInput | undefined;
	private deletedMessageIds = new Set<string>();
	/** Only ids, not card bodies. Several inserts at one source arrive out of order. */
	private readonly detachedAsks = new Set<string>();
	/** Seq projection version, separate from the layout cache's messageVersion. */
	private structureVersion: number | undefined;
	private recovery?: HistoryRecovery;
	private readonly recentReads = new RecentHistoryReads();
	private pendingBarrierCheck?: ReturnType<typeof setTimeout>;
	private recoveryView?: () => PrependView;
	private awaitingHistoryBarrier = false;
	private recoveryNeedsRounds = false;
	private narrowRecovery = false;
	/** First row of the newest page that is already current while recovery still
	 * verifies the rows above it. From here on live events apply normally. */
	private liveSeamId: string | undefined;
	private pendingWindowRefresh:
		| {
				promise: Promise<boolean>;
				controller: AbortController;
				narratorId: string;
				generation: number;
				sessionEpoch: number;
		  }
		| undefined;
	/** Includes declined canonical events, which do not advance layout generation. */
	private askMutationEpoch = 0;
	private current: PretextLayoutCoordinatorSnapshot = { status: "idle" };
	private readonly listeners = new Set<() => void>();
	/** Retained so loadOlder can fetch subsequent pages without re-plumbing them. */
	private narratorId: string | undefined;
	private loadOptions: PretextDocumentLoadOptions = {};
	private loadingOlder = false;
	// A short first screen must not hammer a failing cursor on every ready→idle cycle.
	private failedFillCursor: number | null = null;
	private loadingNewer = false;
	private suspended = false;
	private olderController: AbortController | undefined;
	private newerController: AbortController | undefined;
	private aroundController: AbortController | undefined;
	/**
	 * The in-flight upward page, so a second caller can AWAIT it instead of being
	 * told "0 prepended" and looping against a window that is about to grow.
	 *
	 * Only the awaitable jump path needs this. `loadOlder`'s fire-and-forget callers
	 * (the scroll gate, first-screen fill) are content with the early return, but a
	 * jump that pages toward a target must not mistake "someone else is already
	 * fetching this page" for "there is nothing more to load".
	 */
	private pendingOlder: Promise<number> | null = null;
	private pendingNewer: Promise<number> | null = null;
	/**
	 * Last committed build options + viewport, retained so an out-of-band mutation
	 * (e.g. a compact_progress tick that patches an already-loaded message in place)
	 * can rebuild the layout without the shell re-plumbing the current build params.
	 */
	private lastBuildOptions: PretextLayoutBuildOptions | undefined;
	private lastViewportHeight = 0;
	private resizeRevision = 0;
	/** Width changes survive full commits clearing the mixed-width preview flags. */
	private resizeEpoch = 0;
	/**
	 * Live streaming message, appended to the document at build time.
	 *
	 * This is what replaced the old streaming OVERLAY. Rendering live output as a
	 * separate block below the canvas meant it had its own layout, its own scroll
	 * arithmetic, and a retirement handshake that could clear it while the real card
	 * had not arrived yet (the "output vanishes when you scroll up" bug). As a
	 * regular trailing message it shares one coordinate system with everything else.
	 */
	private streamingMessage: TreeMessage | null = null;
	/**
	 * How far the per-frame math scan has already read each body.
	 *
	 * Lives on the coordinator (not module scope) so it dies with the document: its
	 * keys are message ids, and two narrators can hold the same id only by accident
	 * of a shared prefix after a fork — where treating the body as "already scanned"
	 * would be wrong.
	 */
	private mathScanCursor: MathScanCursor = createMathScanCursor();
	/**
	 * Full payloads for cards that expand WITHOUT user input. Resolved on the async
	 * boundary below (beside KaTeX) so the first build already measures the real
	 * body — an auto-expanded card must never grow after paint. Cards the user
	 * expands later keep the on-demand path in the shell.
	 */
	/**
	 * In-flight tail load. Its fetch is width/LOD-independent, so a build-option
	 * change during it (e.g. the initial ResizeObserver pass) must NOT start a
	 * second fetch — it only updates the params the single fetch commits with.
	 */
	private pendingLoad: {
		controller: AbortController;
		narratorId: string;
		generation: number;
		buildOptions: PretextLayoutBuildOptions;
		anchor?: PretextLayoutAnchor;
		viewportHeight: number;
		restoreOverrides?: ReadonlyMap<string, number>;
		promise: Promise<PretextLayoutCoordinatorSnapshot>;
	} | null = null;

	getSnapshot = (): PretextLayoutCoordinatorSnapshot => this.current;

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	async load(
		narratorId: string,
		buildOptions: PretextLayoutBuildOptions,
		loadOptions: PretextDocumentLoadOptions = {},
		anchor?: PretextLayoutAnchor,
		viewportHeight = 0,
		opts: { forceReload?: boolean; restoreOverrides?: ReadonlyMap<string, number> } = {},
	): Promise<PretextLayoutCoordinatorSnapshot> {
		if (this.suspended || this.sessionEpoch !== pretextSessionEpoch())
			throw new DOMException("Coordinator suspended or session retired", "AbortError");
		// Coalesce: reuse an in-flight tail fetch for the same narrator instead of
		// issuing a duplicate request. Re-target it to the latest build options so
		// it commits once at the final width/LOD. forceReload always restarts.
		const pending = this.pendingLoad;
		if (pending && !opts.forceReload && pending.narratorId === narratorId) {
			if (pending.buildOptions.contentWidth !== buildOptions.contentWidth)
				pending.restoreOverrides = undefined;
			pending.buildOptions = buildOptions;
			pending.anchor = anchor;
			pending.viewportHeight = viewportHeight;
			if (opts.restoreOverrides) pending.restoreOverrides = opts.restoreOverrides;
			this.loadOptions = loadOptions;
			return pending.promise;
		}

		this.stopRecovery();
		this.detachedAsks.clear();
		pending?.controller.abort();
		this.failedFillCursor = null;
		this.olderController?.abort();
		this.newerController?.abort();
		this.aroundController?.abort();
		this.aroundController = undefined;
		const generation = this.advanceGeneration();
		if (this.narratorId !== narratorId) {
			this.mathScanCursor = createMathScanCursor();
			this.releaseTransientCaches();
		}
		this.narratorId = narratorId;
		this.loadOptions = loadOptions;
		this.current = { ...this.current, status: "loading", error: undefined, historyRetrying: false };
		this.emit();
		const controller = new AbortController();
		const entry: NonNullable<PretextLayoutCoordinator["pendingLoad"]> = {
			controller,
			narratorId,
			generation,
			buildOptions,
			anchor,
			viewportHeight,
			restoreOverrides: opts.restoreOverrides,
			promise: undefined as unknown as Promise<PretextLayoutCoordinatorSnapshot>,
		};
		// Size the first-screen fetch by the initiating LOD (an explicit
		// firstScreenPageSize in loadOptions always wins). The fetch size is fixed
		// at initiation: a coalesced LOD change re-targets the layout build, not the
		// number of rows fetched, so it never triggers a second request.
		const tailLoadOptions: PretextDocumentLoadOptions = {
			...loadOptions,
			signal: loadOptions.signal
				? AbortSignal.any([loadOptions.signal, controller.signal])
				: controller.signal,
			firstScreenPageSize:
				loadOptions.firstScreenPageSize ?? firstScreenPageSizeForLod(buildOptions.lod),
		};
		const run = async (): Promise<PretextLayoutCoordinatorSnapshot> => {
			try {
				// First screen: the newest (tail) page only. Older messages are pulled
				// lazily by loadOlder so long histories never fetch the whole document.
				const input = await loadPretextDocumentTail(narratorId, tailLoadOptions);
				if (generation !== this.generation) return this.current;
				// Math needs KaTeX before heights can be measured exactly (see
				// prepareKatex); no-ops for documents without formulas.
				//
				// Truncated bodies need NO equivalent pre-pass: a truncated body reserves
				// its full cap (measure-tool-call's cappedBodyHeight), so its first
				// painted height is already its final one. That is what removed the
				// build-time payload prefetch this used to await.
				await this.prepareKatex(input);
				if (generation !== this.generation) return this.current;
				this.input = input;
				this.structureVersion = input.messageVersion;
				// Commit with the LATEST params (a resize during the fetch updates them).
				return this.commitLayout(
					input,
					entry.buildOptions,
					entry.anchor,
					entry.viewportHeight,
					generation,
					undefined,
					"ready",
					entry.restoreOverrides,
				);
			} catch (error) {
				if (this.pendingLoad === entry && !controller.signal.aborted)
					this.checkAccessFailure(narratorId, error);
				if (generation !== this.generation) return this.current;
				this.current = {
					...this.current,
					status: "error",
					error: error instanceof Error ? error : new Error(String(error)),
				};
				this.emit();
				throw error;
			} finally {
				if (this.pendingLoad === entry) this.pendingLoad = null;
			}
		};
		entry.promise = run();
		this.pendingLoad = entry;
		return entry.promise;
	}

	/** Keep automatic fill subordinate to canonical revalidation. An explicit
	 * navigation may supersede pending work, but never silently abandon a warm
	 * window check because a budget-limited page happened to be short. */
	async loadOlder(
		buildOptions: PretextLayoutBuildOptions,
		getView: () => PrependView = () => ({ scrollTop: 0, pinnedToBottom: false, viewportHeight: 0 }),
		getHeightOverrides?: () => ReadonlyMap<string, number> | undefined,
		automatic = false,
	): Promise<number> {
		if (automatic && this.pendingWindowRefresh) {
			const refresh = this.pendingWindowRefresh;
			try {
				if (!(await refresh.promise)) return 0;
			} catch {
				return 0; // Revalidation owns failure reporting and authorization.
			}
			if (
				this.generation !== refresh.generation ||
				this.pendingWindowRefresh ||
				!getView().pinnedToBottom
			)
				return 0;
			buildOptions = this.lastBuildOptions ?? buildOptions;
		}
		const previous = this.input;
		if (this.suspended || !previous?.hasPrev || this.narratorId == null) return 0;
		// Join the in-flight page rather than reporting "nothing prepended": the
		// awaitable jump path uses the resolved count to decide whether to page
		// again, and a premature 0 would end the jump one page short of its target.
		if (
			automatic &&
			this.failedFillCursor !== null &&
			previous.oldestLoadedSeq === this.failedFillCursor
		)
			return 0;
		if (this.loadingOlder) return this.pendingOlder ?? 0;
		// Paging changes the canonical window, unlike a geometry rebuild.
		this.pendingWindowRefresh?.controller.abort();
		this.pendingWindowRefresh = undefined;
		this.loadingOlder = true;
		const promise = this.runLoadOlder(previous, buildOptions, getView, getHeightOverrides);
		this.pendingOlder = promise;
		return promise;
	}

	private async runLoadOlder(
		previous: PretextDocumentInput,
		buildOptions: PretextLayoutBuildOptions,
		getView: () => PrependView,
		getHeightOverrides?: () => ReadonlyMap<string, number> | undefined,
	): Promise<number> {
		if (this.narratorId == null) return 0;
		const generation = this.generation;
		const previousTotalHeight = this.current.index?.totalHeight ?? 0;
		const resizeEpoch = this.resizeEpoch;
		const controller = new AbortController();
		this.olderController = controller;
		const signal = this.loadOptions.signal
			? AbortSignal.any([this.loadOptions.signal, controller.signal])
			: controller.signal;
		this.current = { ...this.current, loadingOlder: true };
		this.emit();
		try {
			// Negotiate once, before the request. Never use a post-layout height check
			// to walk consecutive transport pages across a remote connection.
			const { lod } = buildOptions;
			const compact =
				(lod === 1 || lod === 2) &&
				!this.loadOptions.fetchPage &&
				this.loadOptions.pageSize == null;
			const height = compact ? getView().viewportHeight : 0;
			const next = await loadPretextDocumentOlder(
				this.narratorId,
				previous,
				{ ...this.loadOptions, signal },
				compact && height > 0
					? {
							lod,
							visibleRows: Math.min(
								OLDER_HISTORY_MAX_VISIBLE_ROWS,
								Math.ceil((3 * height) / bareRowMetrics().height),
							),
						}
					: undefined,
			);
			if (generation !== this.generation) return 0;
			// An older page may introduce the document's first formula; resolved before
			// the prepend commits so the newly prepended rows are never re-measured.
			await this.prepareKatex(next);
			if (generation !== this.generation) return 0;
			this.failedFillCursor = null;
			const added = next.messages.length - previous.messages.length;
			this.input = next;
			this.structureVersion = undefined;
			if (added <= 0) {
				// Nothing prepended (server reported no older rows); just refresh flags.
				this.current = { ...this.current, input: next, hasPrev: next.hasPrev };
				this.emit();
				return 0;
			}
			// Anchor a scrollable document by the row actually on screen, not the
			// total delta (a group can straddle the boundary). A short, unpinned
			// canvas has no scroll range and retains the prepend arithmetic.
			const view = getView();
			const resized = resizeEpoch !== this.resizeEpoch || this.current.resizePreview === true;
			const targetBuild = resized ? (this.lastBuildOptions ?? buildOptions) : buildOptions;
			const heightOverrides = getHeightOverrides?.();
			let anchor: PretextLayoutAnchor | undefined;
			const index = this.current.index;
			if (index && (resized || index.totalHeight > view.viewportHeight)) {
				const visible = indexWithHeightOverrides(index, heightOverrides);
				// A normal rebuild keeps leading padding at zero. On prepend, the
				// previous first row moves: keep its screen offset instead. The shell
				// separately honors an explicit jump to the new loaded top.
				const first = visible.itemStarts[0];
				anchor = captureCoordinatorAnchor(
					visible,
					first != null && view.scrollTop < first ? { ...view, focusOffset: first } : view,
				);
			}
			const restoreOverrides = resized
				? this.heightOverridesAtWidth(targetBuild.contentWidth, heightOverrides)
				: heightOverrides;
			this.commitPrependLayout(
				next,
				targetBuild,
				view,
				previousTotalHeight,
				generation,
				anchor,
				restoreOverrides,
			);
			return added;
		} catch (error) {
			if (this.olderController === controller && !controller.signal.aborted)
				this.checkAccessFailure(this.narratorId, error);
			if (generation !== this.generation) return 0;
			this.failedFillCursor = previous.oldestLoadedSeq;
			// A FAILED UPWARD PAGE MUST NOT DISABLE THE LIST.
			//
			// This used to set `status: "error"`, which was self-defeating: `loadOlder`
			// only runs while the status is "ready", so one failure permanently disabled
			// upward paging — and because the already-loaded canvas kept rendering, the
			// reader saw no error at all, just history that had silently stopped loading.
			//
			// The loaded window is still perfectly valid (nothing was mutated before the
			// throw), so the recoverable outcome is to stay "ready" and let the next
			// upward gesture retry. The error is retained for diagnostics only.
			this.current = {
				...this.current,
				error: error instanceof Error ? error : new Error(String(error)),
			};
			this.emit();
			throw error;
		} finally {
			if (this.olderController === controller) {
				this.olderController = undefined;
				this.loadingOlder = false;
				this.pendingOlder = null;
				// Never let a retired page clear a newer page's spinner.
				if (this.current.loadingOlder) {
					this.current = { ...this.current, loadingOlder: false };
					this.emit();
				}
			}
		}
	}

	/**
	 * Replace the loaded window with a bounded slice centered around `targetSeq`.
	 * Used by long-range jumps so reaching an early message in a deep session does
	 * not fetch or measure intermediate/tail pages.
	 */
	async loadAround(
		targetSeq: number,
		buildOptions: PretextLayoutBuildOptions,
		viewportHeight = 0,
	): Promise<PretextLayoutCoordinatorSnapshot> {
		if (this.suspended || this.sessionEpoch !== pretextSessionEpoch())
			throw new DOMException("Coordinator suspended or session retired", "AbortError");
		const narratorId = this.narratorId;
		if (!narratorId) return this.current;
		// Preserve the tail snapshot in cache before detaching to a historical slice.
		if (this.input && !this.input.hasNext) this.publishDocumentSnapshot();
		// Abort the old *read*, not the document's obligation to reconcile.
		// A failed jump keeps the previous document and still needs its missed events.
		this.pendingWindowRefresh?.controller.abort();
		this.pendingWindowRefresh = undefined;
		this.pendingLoad?.controller.abort();
		this.pendingLoad = null;
		this.olderController?.abort();
		this.newerController?.abort();
		this.aroundController?.abort();
		const controller = new AbortController();
		this.aroundController = controller;
		const resizeEpoch = this.resizeEpoch;
		const aroundLoadOptions: PretextDocumentLoadOptions = {
			...this.loadOptions,
			signal: this.loadOptions.signal
				? AbortSignal.any([this.loadOptions.signal, controller.signal])
				: controller.signal,
			firstScreenPageSize:
				this.loadOptions.firstScreenPageSize ?? firstScreenPageSizeForLod(buildOptions.lod),
		};
		// Live tail output (streaming deltas, appends, resizes) while the around
		// fetch is in flight bumps `this.generation` but must NOT cancel an explicit
		// jump away from the tail. Only abort/reset/load/suspend or a newer jump
		// supersedes `this.aroundController`.
		const isAroundCurrent = () =>
			!controller.signal.aborted &&
			this.aroundController === controller &&
			!this.suspended &&
			this.sessionEpoch === pretextSessionEpoch();
		try {
			const input = await loadPretextDocumentAround(narratorId, targetSeq, aroundLoadOptions);
			if (!isAroundCurrent()) return this.current;
			await this.prepareKatex(input);
			if (!isAroundCurrent()) return this.current;
			const commitGeneration = this.advanceGeneration();
			this.input = input;
			this.detachedAsks.clear();
			this.structureVersion = input.messageVersion;
			const resized = resizeEpoch !== this.resizeEpoch || this.current.resizePreview === true;
			const targetBuild = resized ? (this.lastBuildOptions ?? buildOptions) : buildOptions;
			return this.commitLayout(
				input,
				targetBuild,
				undefined,
				viewportHeight,
				commitGeneration,
				undefined,
				"ready",
			);
		} catch (error) {
			if (!isAroundCurrent()) return this.current;
			this.checkAccessFailure(narratorId, error);
			this.current = {
				...this.current,
				error: error instanceof Error ? error : new Error(String(error)),
			};
			this.emit();
			throw error;
		} finally {
			if (this.aroundController === controller) {
				this.aroundController = undefined;
				if (this.recoveryView && !this.awaitingHistoryBarrier && !this.suspended)
					void this.historyRecovery("ready", this.recoveryView);
			}
		}
	}

	/**
	 * Fetch the next newer page (downward pagination) for a detached historical
	 * window and append it without shifting the reader's current scroll position.
	 */
	async loadNewer(
		buildOptions: PretextLayoutBuildOptions,
		getView: () => PrependView = () => ({ scrollTop: 0, pinnedToBottom: false, viewportHeight: 0 }),
		getHeightOverrides?: () => ReadonlyMap<string, number> | undefined,
	): Promise<number> {
		if (this.loadingNewer) return this.pendingNewer ?? 0;
		const previous = this.input;
		const narratorId = this.narratorId;
		if (
			this.suspended ||
			this.sessionEpoch !== pretextSessionEpoch() ||
			this.current.status !== "ready" ||
			!previous ||
			!narratorId ||
			!previous.hasNext
		) {
			return 0;
		}
		this.pendingWindowRefresh?.controller.abort();
		this.pendingWindowRefresh = undefined;
		const run = this.runLoadNewer(narratorId, previous, buildOptions, getView, getHeightOverrides);
		this.pendingNewer = run;
		return run;
	}

	private async runLoadNewer(
		narratorId: string,
		previous: PretextDocumentInput,
		buildOptions: PretextLayoutBuildOptions,
		getView: () => PrependView,
		getHeightOverrides?: () => ReadonlyMap<string, number> | undefined,
	): Promise<number> {
		const generation = this.generation;
		const resizeEpoch = this.resizeEpoch;
		const controller = new AbortController();
		this.newerController = controller;
		this.loadingNewer = true;
		this.current = { ...this.current, loadingNewer: true };
		this.emit();
		try {
			const next = await loadPretextDocumentNewer(narratorId, previous, {
				...this.loadOptions,
				signal: this.loadOptions.signal
					? AbortSignal.any([this.loadOptions.signal, controller.signal])
					: controller.signal,
			});
			if (generation !== this.generation) return 0;
			const added = next.messages.length - previous.messages.length;
			await this.prepareKatex(next);
			if (generation !== this.generation) return 0;
			this.input = next;
			if (added === 0) {
				this.current = { ...this.current, input: next, hasNext: next.hasNext };
				this.emit();
				return 0;
			}
			const view = getView();
			const resized = resizeEpoch !== this.resizeEpoch || this.current.resizePreview === true;
			const targetBuild = resized ? (this.lastBuildOptions ?? buildOptions) : buildOptions;
			const heightOverrides = resized ? getHeightOverrides?.() : undefined;
			const anchor =
				resized && this.current.index
					? captureCoordinatorAnchor(
							indexWithHeightOverrides(this.current.index, heightOverrides),
							view,
						)
					: undefined;
			const restoreOverrides = resized
				? this.heightOverridesAtWidth(targetBuild.contentWidth, heightOverrides)
				: undefined;
			this.commitLayout(
				next,
				targetBuild,
				anchor,
				view.viewportHeight,
				generation,
				undefined,
				"ready",
				restoreOverrides,
			);
			return added;
		} catch (error) {
			if (this.newerController === controller && !controller.signal.aborted)
				this.checkAccessFailure(narratorId, error);
			if (generation !== this.generation) return 0;
			this.current = {
				...this.current,
				error: error instanceof Error ? error : new Error(String(error)),
			};
			this.emit();
			throw error;
		} finally {
			if (this.newerController === controller) {
				this.newerController = undefined;
				this.loadingNewer = false;
				this.pendingNewer = null;
				if (this.current.loadingNewer) {
					this.current = { ...this.current, loadingNewer: false };
					this.emit();
				}
			}
		}
	}

	rebuild(
		buildOptions: PretextLayoutBuildOptions,
		anchor?: PretextLayoutAnchor,
		viewportHeight = 0,
	): PretextLayoutCoordinatorSnapshot {
		if (!this.input) throw new Error("cannot rebuild layout before document input is loaded");
		const generation = this.advanceGeneration(true);
		this.current = { ...this.current, status: "computing", error: undefined };
		this.emit();
		return this.commitLayout(this.input, buildOptions, anchor, viewportHeight, generation);
	}

	/**
	 * A width-only frame. It never changes the full-build params or cancels an
	 * in-flight page/KaTeX load; a later semantic commit replaces this snapshot and
	 * the resize controller previews that NEW document on its next frame.
	 */
	previewWidth(
		width: number,
		getView: () => PrependView,
		heightOverrides?: ReadonlyMap<string, number>,
		options?: {
			dirtyKeys?: ReadonlySet<string>;
			resolvePermissionForm?: ResizePermissionResolver;
			onMeasuredKeys?: (keys: ReadonlySet<string>) => void;
			compactUsageLines?: boolean;
		},
	): boolean {
		const current = this.current;
		if (
			(current.status !== "ready" && current.status !== "loading") ||
			!current.input ||
			!current.index ||
			!current.items ||
			!this.lastBuildOptions
		)
			return false;
		const result = previewResize({
			index: current.index,
			items: current.items,
			committedWidth: this.lastBuildOptions.contentWidth,
			width,
			lod: this.lastBuildOptions.lod,
			view: getView(),
			heightOverrides,
			dirtyKeys: options?.dirtyKeys,
			resolvePermissionForm: options?.resolvePermissionForm,
			compactUsageLines: options?.compactUsageLines,
			measure: this.measure,
		});
		const targetWidth = Math.max(1, Math.round(width));
		if (result.changedKeys.size === 0) {
			// Display geometry (group frames/footer) follows the gesture even when the
			// reader has scrolled into an already-current window. Do NOT replay either
			// the last preview's correction or a fresh capture over their real scroll.
			if ((current.resizeWidth ?? this.lastBuildOptions.contentWidth) === targetWidth)
				return result.needsMore;
			this.resizeEpoch++;
			this.current = {
				...current,
				resizePreview: true,
				resizeWidth: targetWidth,
				resizeMeasuredCount: 0,
				resizeRevision: ++this.resizeRevision,
				scrollTop: undefined,
				scrollTopAnchorKind: undefined,
				scrollTopSmoothFollow: false,
			};
			this.emit();
			return result.needsMore;
		}
		options?.onMeasuredKeys?.(result.changedKeys);
		this.resizeEpoch++;
		this.current = {
			...current,
			manifest: result.index.manifest,
			index: result.index,
			items: result.items,
			resizePreview: true,
			resizeWidth: targetWidth,
			resizeMeasuredCount: result.changedKeys.size,
			resizeRevision: ++this.resizeRevision,
			scrollTop: result.scrollTop,
			scrollTopAnchorKind: result.anchorKind,
			scrollTopSmoothFollow: false,
		};
		this.emit();
		return result.needsMore;
	}

	private heightOverridesAtWidth(
		width: number,
		heightOverrides?: ReadonlyMap<string, number>,
	): ReadonlyMap<string, number> {
		const restoreOverrides = new Map<string, number>();
		for (const [key, height] of heightOverrides ?? []) {
			const index = this.current.index?.itemByKey(key)?.index;
			if (index != null && this.current.items?.[index]?.contentWidth === width) {
				restoreOverrides.set(key, height);
			}
		}
		return restoreOverrides;
	}

	/** Explicit finish: equal widths do not imply the off-screen frames are current. */
	finishResize(
		buildOptions: PretextLayoutBuildOptions,
		view: PrependView,
		heightOverrides?: ReadonlyMap<string, number>,
	): PretextLayoutCoordinatorSnapshot {
		const index = this.current.index;
		const anchor = index
			? captureCoordinatorAnchor(indexWithHeightOverrides(index, heightOverrides), view)
			: undefined;
		// Only final-width DOM heights remain valid in the target index. Keeping them
		// effective on both sides prevents the settle handoff jumping back to raw heights.
		const restoreOverrides = this.heightOverridesAtWidth(
			buildOptions.contentWidth,
			heightOverrides,
		);
		// Width settlement is not a data mutation: keep upward pages and tail loads
		// on their fetch generation. Semantic rebuilds still invalidate them normally.
		const generation = this.generation;
		const pending = this.pendingLoad?.generation === generation ? this.pendingLoad : null;
		this.resizeEpoch++;
		if (pending) {
			pending.buildOptions = buildOptions;
			pending.anchor = anchor;
			pending.viewportHeight = view.viewportHeight;
			pending.restoreOverrides = restoreOverrides;
		}
		if (!this.input) {
			if (pending) return this.current;
			throw new Error("cannot rebuild layout before document input is loaded");
		}
		if (!pending) {
			this.current = { ...this.current, status: "computing", error: undefined };
			this.emit();
		}
		return this.commitLayout(
			this.input,
			buildOptions,
			anchor,
			view.viewportHeight,
			generation,
			undefined,
			pending ? "loading" : "ready",
			restoreOverrides,
		);
	}

	/**
	 * Apply a LIVE LIFECYCLE patch to the loaded document without a refetch.
	 *
	 * This is the update channel for events that mutate an already-loaded message
	 * in place: a tool call finishing, a reflection gate resolving, a permission
	 * being decided, a subagent's activity summary advancing. The server does not
	 * re-broadcast the owning message for any of these (and reflections do not even
	 * bump `messageVersion`), so without this path the card renders its stale
	 * "running" / "reflecting" state until an unrelated structural reload happens.
	 *
	 * This keeps `messageVersion` and the message COUNT unchanged — it is a field
	 * patch, not a structural change — so the rebuild reuses every untouched item's
	 * cached measurement and only the patched card is re-measured.
	 *
	 * It MUST anchor. A status transition changes the card's height (a detail body
	 * appears, a status row changes), and the exact
	 * list's protected invariant is that a committed row never visually jumps
	 * without a user action. Capturing the anchor before the rebuild and restoring
	 * scrollTop after keeps the viewport content pinned across the resize; the
	 * caller supplies the live view so a scroll in flight cannot desync it.
	 *
	 * No-ops when nothing is loaded, no build options exist yet, or the patch
	 * reports no change (an event for a tool outside the loaded window).
	 */
	applyLivePatch(
		patch: (messages: readonly TreeMessage[]) => {
			readonly messages: readonly TreeMessage[];
			changed: boolean;
		},
		getView?: () => PrependView,
	): boolean {
		if (!this.input || !this.lastBuildOptions) return false;
		const result = patch(this.input.messages);
		if (!result.changed) return false;
		// A read already on its way may answer without this change, and then replaces the
		// patched row, so the row object alone does not show that it is out of date.
		const before = this.input.messages;
		this.recentReads.changed(
			result.messages.filter((row, index) => row !== before[index]).map((row) => row.id),
		);
		// The patch result is readonly by contract (its no-change branch hands back
		// this very array). This coordinator is the owner that adopts it as the new
		// loaded document, so the cast is confined to exactly one place.
		this.input = { ...this.input, messages: result.messages as TreeMessage[] };
		const view = getView?.();
		const anchor =
			view && this.current.index ? captureCoordinatorAnchor(this.current.index, view) : undefined;
		// Keep the latest live tool evidence and rebase it before publishing REST.
		const generation = this.advanceGeneration(!!this.loadOptions.fetchManifest);
		// A live patch resizes a card at the tail (a tool completes and grows its
		// output body): tail growth, so a pinned reader may glide to the new bottom.
		this.commitLayout(
			this.input,
			this.lastBuildOptions,
			anchor,
			view?.viewportHeight ?? this.lastViewportHeight,
			generation,
			true,
		);
		return true;
	}

	/**
	 * Append a newly broadcast message to the loaded window IN PLACE.
	 *
	 * This replaces answering an arriving message with a tail refetch (40-100
	 * messages plus a full re-measure, coalesced over 120ms-1s and DEFERRED entirely
	 * while the reader was scrolled up). The message body arrives in the event, so
	 * the round trip bought nothing; appending costs one row's measurement because an
	 * append perturbs at most one committed item (the previous card's trailing
	 * divider when it stops being its run's last).
	 *
	 * Only tail-extending, non-restructuring messages qualify — `resolveMessageAppend`
	 * owns that judgement and everything else still falls back to a reload.
	 *
	 * Like every other in-place path this keeps `messageVersion` fixed (it is the
	 * measurement-cache generation for the rows on screen) and anchors the rebuild so
	 * a reader who has scrolled up is not moved.
	 *
	 * Returns false when nothing was appended, so the caller can decide to reload.
	 */
	appendMessage(message: TreeMessage, getView?: () => PrependView): boolean {
		if (!this.input || !this.lastBuildOptions) return false;
		this.recentReads.changed([message.id]);
		if (this.deferDuringRecovery()) return true;
		// Detached historical slice: newly arriving tail messages live beyond
		// `hasNext`, so ignore them without appending a gap or forcing a reload.
		if (this.input.hasNext) return true;
		const result = appendLoadedMessage(this.input.messages, message);
		if (!result.appended) return false;
		this.structureVersion = undefined;
		const messageSeq = typeof message.seq === "number" ? message.seq : null;
		this.input = {
			...this.input,
			messages: result.messages as TreeMessage[],
			...(messageSeq != null &&
			(this.input.newestLoadedSeq == null || messageSeq > this.input.newestLoadedSeq)
				? { newestLoadedSeq: messageSeq }
				: {}),
		};
		// The persisted form of a streamed answer arrives here, so it is the second
		// place a document's first formula can appear with no fetch to await.
		this.scheduleKatexForSyncPath([message]);
		const view = getView?.();
		const anchor =
			view && this.current.index ? captureCoordinatorAnchor(this.current.index, view) : undefined;
		const generation = this.advanceGeneration();
		// A new message landing at the tail is tail growth: a pinned reader may
		// glide to the new bottom instead of being snapped to it.
		this.commitLayout(
			this.input,
			this.lastBuildOptions,
			anchor,
			view?.viewportHeight ?? this.lastViewportHeight,
			generation,
			true,
		);
		return true;
	}

	/**
	 * Apply a realtime/catch-up canonical message exactly once by id + seq.
	 * Existing rows are replaced in place so delivery-state transitions repaint without
	 * creating a second bubble; genuinely new tail rows use the append path's geometry.
	 */
	upsertMessage(message: TreeMessage, getView?: () => PrependView): boolean {
		const ask = askInPassingBlock(message);
		if (!this.input || !this.lastBuildOptions) return false;
		if (ask && this.deletedMessageIds.has(message.id)) return true;
		// HTTP and WS both enter here, even if an earlier recovery still owns
		// the window. The follow-up must not stop one row before the new card.
		const endpointAsk =
			ask &&
			this.loadOptions.fetchManifest &&
			this.input.hasNext &&
			this.input.messages.findLast((row) => !isNestedRow(row))?.id === ask.sourceMessageId;
		if (endpointAsk && this.detachedAsks.size < MAX_ENDPOINT_ASKS)
			this.detachedAsks.add(message.id);
		this.recentReads.changed([message.id]);
		if (this.deferDuringRecovery(message)) return true;
		if (ask) this.askMutationEpoch++;
		const existed = this.input.messages.some((row) => row.id === message.id);
		const askAnchoredInWindow =
			!!ask && this.input.messages.some((row) => row.id === ask.sourceMessageId);
		// Detached historical slice: new messages beyond `newestLoadedSeq` belong to
		// the unloaded tail; keep the reader anchored in their historical window.
		// Exception: an Ask in Passing card anchored to a loaded row (including the
		// last loaded row, where the card receives seq = newestLoadedSeq + 1) must
		// still be synced into the window.
		if (this.input.hasNext && !existed && !askAnchoredInWindow) {
			const messageSeq = typeof message.seq === "number" ? message.seq : null;
			if (
				messageSeq == null ||
				this.input.newestLoadedSeq == null ||
				messageSeq > this.input.newestLoadedSeq
			) {
				return true;
			}
		}
		const askResult = ask
			? syncAskInPassingMessage(this.input.messages, message, this.structureVersion)
			: undefined;
		// A declined ask is structurally ambiguous: never fall through to a generic
		// append just because its stale seq happens to exceed our tail.
		if (ask && !askResult) return false;
		if (askResult) this.detachedAsks.delete(message.id);
		const result = askResult ?? upsertLoadedMessage(this.input.messages, message);
		if (askResult && !existed) this.structureVersion = message.askInsertVersion;
		else if (result.changed && !ask) this.structureVersion = undefined;
		if (!result.changed)
			return !!askResult || (existed && "reason" in result && result.reason === "duplicate");
		let nextNewestLoadedSeq = this.input.newestLoadedSeq ?? null;
		// Only an insertion that resequences existing rows needs to re-scan the
		// window. A nested row's seq is never the document cursor.
		const candidates = askResult || nextNewestLoadedSeq == null ? result.messages : [message];
		for (const row of candidates) {
			if (!row.parentMessageId && typeof row.seq === "number" && Number.isFinite(row.seq)) {
				if (nextNewestLoadedSeq == null || row.seq > nextNewestLoadedSeq) {
					nextNewestLoadedSeq = row.seq;
				}
			}
		}
		this.input = {
			...this.input,
			messages: result.messages as TreeMessage[],
			newestLoadedSeq: nextNewestLoadedSeq,
		};
		this.scheduleKatexForSyncPath([message]);
		const view = getView?.();
		const anchor =
			view && this.current.index ? captureCoordinatorAnchor(this.current.index, view) : undefined;
		const generation = this.advanceGeneration(!!this.liveSeamId);
		this.commitLayout(
			this.input,
			this.lastBuildOptions,
			anchor,
			view?.viewportHeight ?? this.lastViewportHeight,
			generation,
			result.appended,
		);
		return true;
	}

	/** A catch-up frame is one transaction, not N append/rebuilds. Only the
	 * validated contiguous tail or exact replays may enter this fast path. */
	applyCatchUp(messages: readonly TreeMessage[], getView: () => PrependView): boolean {
		if (!this.input || !this.lastBuildOptions || this.suspended || this.input.hasNext) return false;
		if (!messages.length) return true;
		this.recentReads.changed(messages.map((message) => message.id));
		if (this.deferDuringRecovery(...messages)) return true;
		const batch = mergeCatchUpWindow(this.input.messages, messages);
		if (!batch) return false;
		if (batch.messages === this.input.messages) return true;
		const view = getView();
		const anchor = this.current.index
			? captureCoordinatorAnchor(this.current.index, view)
			: undefined;
		this.input = {
			...this.input,
			messages: batch.messages,
			newestLoadedSeq: batch.newestLoadedSeq,
		};
		this.structureVersion = undefined;
		this.scheduleKatexForSyncPath(messages);
		this.commitLayout(
			this.input,
			this.lastBuildOptions,
			anchor,
			view.viewportHeight,
			this.advanceGeneration(!!this.liveSeamId),
			batch.appended,
		);
		return true;
	}

	/**
	 * Resolve ambiguous ask insertion without moving the reader to its source.
	 * Captures the LIVE viewport only after fetching. Concurrent document changes
	 * invalidate the result; callers can retry on the next canonical event.
	 */
	private advanceGeneration(preserveWindowRefresh = false): number {
		if (!preserveWindowRefresh) {
			this.pendingWindowRefresh?.controller.abort();
			this.pendingWindowRefresh = undefined;
		}
		const generation = ++this.generation;
		// Geometry is not canonical invalidation: retarget the pending read's commit
		// fence while keeping its transport and live getView anchor intact.
		if (preserveWindowRefresh && this.pendingWindowRefresh)
			this.pendingWindowRefresh.generation = generation;
		return generation;
	}

	private checkAccessFailure(narratorId: string, error: unknown) {
		const status = (error as { status?: number })?.status;
		if (
			this.sessionEpoch === pretextSessionEpoch() &&
			this.narratorId === narratorId &&
			(status === 401 || status === 403 || (status === 404 && !!this.loadOptions.fetchManifest))
		) {
			this.denyCachedWindow(narratorId, error);
			throw error;
		}
	}
	private denyCachedWindow(narratorId: string, error: unknown): void {
		// Never leave unauthorized cached text visible, nor reuse its tail handoff.
		invalidateCachedPretextDocument(narratorId);
		invalidatePretextDocumentTail(narratorId);
		this.cancel();
		this.input = undefined;
		this.structureVersion = undefined;
		this.streamingMessage = null;
		this.releaseTransientCaches();
		this.mathScanCursor = createMathScanCursor();
		this.current = {
			status: "error",
			error: error instanceof Error ? error : new Error("Window access denied"),
		};
		this.emit();
	}

	private setHistoryRetrying(retrying: boolean) {
		if (this.current.historyRetrying === retrying) return;
		this.current = { ...this.current, historyRetrying: retrying };
		this.emit();
	}

	private stopRecovery() {
		clearTimeout(this.pendingBarrierCheck);
		this.recovery?.stop();
		this.recovery = undefined;
		this.recentReads.forget();
		this.recoveryView = undefined;
		this.recoveryNeedsRounds = false;
		this.awaitingHistoryBarrier = false;
		this.narrowRecovery = false;
		this.liveSeamId = undefined;
	}

	/** While membership is uncertain keep the streamed tail separate. Do not
	 * admit an unverified C into A's permanent layout batch or the warm cache. */
	private deferDuringRecovery(...messages: readonly TreeMessage[]) {
		if (!this.recovery) return false;
		if (messages.length && messages.every((message) => this.belongsToLiveTail(message)))
			return false;
		this.recovery.invalidate();
		return true;
	}

	/** At or below the seam membership is certain: an existing row there, or an append. */
	private belongsToLiveTail(message: TreeMessage): boolean {
		if (!this.liveSeamId || !this.input || askInPassingBlock(message)) return false;
		const { messages, newestLoadedSeq } = this.input;
		const seam = messages.findIndex((row) => row.id === this.liveSeamId);
		if (seam < 0) return false;
		const owner = isNestedRow(message) ? message.parentMessageId : message.id;
		const at = messages.findIndex((row) => row.id === owner);
		if (at >= 0) return at >= seam;
		return (
			!isNestedRow(message) &&
			typeof message.seq === "number" &&
			newestLoadedSeq != null &&
			message.seq > newestLoadedSeq
		);
	}

	historyRecovery(
		phase: "begin" | "ready" | "recheck" | "denied" | "check",
		getView: () => PrependView,
	): Promise<boolean> {
		const id = this.narratorId;
		if (
			!id ||
			!this.loadOptions.fetchManifest ||
			this.sessionEpoch !== pretextSessionEpoch() ||
			this.suspended
		)
			return Promise.resolve(false);
		if (phase === "denied") {
			this.denyCachedWindow(
				id,
				Object.assign(new Error("Narrator access denied"), { status: 403 }),
			);
			return Promise.resolve(false);
		}
		if (!this.input || !this.lastBuildOptions) return Promise.resolve(false);
		if (phase === "begin") {
			// Replace the reader, not the visible sync state. A new subscription
			// isn't proof of recovery; only a complete post-barrier read is.
			this.stopRecovery();
			this.awaitingHistoryBarrier = true;
			// REST can still validate a warm cache when an intermediary blocks
			// WebSocket entirely. This is NOT a subscription acknowledgment.
			const verifyWhileWaiting = () => {
				if (
					!this.awaitingHistoryBarrier ||
					this.sessionEpoch !== pretextSessionEpoch() ||
					this.suspended ||
					this.narratorId !== id
				)
					return;
				const owner = this.recovery;
				void this.refreshCurrentWindow(getView)
					.catch(() => false)
					.then(() => {
						if (owner !== this.recovery || !this.awaitingHistoryBarrier) return;
						this.setHistoryRetrying(true);
						if (owner === this.recovery)
							this.pendingBarrierCheck = setTimeout(verifyWhileWaiting, 15_000);
					});
			};
			this.pendingBarrierCheck = setTimeout(verifyWhileWaiting, 1_000);
			this.pendingWindowRefresh?.controller.abort();
			this.pendingWindowRefresh = undefined;
		}
		// Only a recheck says the subscription held and nothing in particular is suspected.
		// Every other reason to come here is a change that could not be placed on a row.
		if (phase !== "recheck" || this.awaitingHistoryBarrier) this.recentReads.forget();
		const subscribed = phase === "ready" || phase === "recheck";
		if (subscribed && this.awaitingHistoryBarrier) {
			clearTimeout(this.pendingBarrierCheck);
			this.awaitingHistoryBarrier = false;
			// Never join a read that may have started before subscription.
			this.pendingWindowRefresh?.controller.abort();
			this.pendingWindowRefresh = undefined;
		}
		if (subscribed) this.recoveryNeedsRounds = true;
		this.recoveryView = getView;
		if (phase === "check" && this.awaitingHistoryBarrier) {
			// Manual retry may refresh the visible rows while the socket is down.
			// It must not release the subscription barrier or cancel its timer.
			return this.current.historyRetrying
				? this.refreshCurrentWindow(getView).catch(() => false)
				: Promise.resolve(false);
		}
		if (!this.recovery) {
			const owner = new HistoryRecovery(
				() => {
					if (
						this.sessionEpoch !== pretextSessionEpoch() ||
						this.suspended ||
						this.narratorId !== id ||
						this.loadOptions.signal?.aborted
					) {
						this.stopRecovery();
						return Promise.resolve(false);
					}
					if (this.loadingOlder || this.loadingNewer || this.aroundController)
						return Promise.resolve(false);
					return this.refreshCurrentWindow(this.recoveryView ?? getView);
				},
				(complete) => {
					if (this.recovery !== owner) return;
					if (complete) {
						this.recovery = undefined;
						if (this.recoveryNeedsRounds) {
							this.recoveryNeedsRounds = false;
							this.loadOptions.onRecoveredRounds?.(id, this.input?.rounds);
						}
					}
					this.setHistoryRetrying(!complete);
				},
			);
			this.recovery = owner;
		}
		return this.awaitingHistoryBarrier ? Promise.resolve(false) : this.recovery.ready();
	}
	refreshAskInPassing(getView: () => PrependView): Promise<boolean> {
		if (this.loadOptions.fetchManifest) return this.historyRecovery("check", getView);
		return this.refreshCurrentWindow(getView);
	}

	/** Revalidate canonical data independently of geometry-only commits. */
	refreshCurrentWindow(getView: () => PrependView, windowTimeoutMs = 10_000): Promise<boolean> {
		if (this.suspended || this.sessionEpoch !== pretextSessionEpoch())
			return Promise.reject(
				new DOMException("Coordinator suspended or session retired", "AbortError"),
			);
		const input = this.input;
		const narratorId = this.narratorId;
		const generation = this.generation;
		const sessionEpoch = pretextSessionEpoch();
		const askMutationEpoch = this.askMutationEpoch;
		const recoveryAskIds = [...this.detachedAsks];
		if (!input || !narratorId || !this.lastBuildOptions) return Promise.resolve(false);
		const previous = this.pendingWindowRefresh;
		if (
			previous &&
			!previous.controller.signal.aborted &&
			previous.narratorId === narratorId &&
			previous.generation === generation &&
			previous.sessionEpoch === sessionEpoch
		)
			return previous.promise;
		previous?.controller.abort();
		// This read replaces the newest page as well: until it is committed again,
		// events racing it have to be read back rather than applied under it.
		this.liveSeamId = undefined;
		const controller = new AbortController();
		const loadOptions = this.loadOptions;
		const parentSignal = loadOptions.signal;
		const parentAbort = () => controller.abort(parentSignal?.reason);
		const unsubscribeSession = onPretextSessionChange(() => controller.abort());
		if (parentSignal?.aborted) parentAbort();
		else parentSignal?.addEventListener("abort", parentAbort, { once: true });
		const entry: NonNullable<PretextLayoutCoordinator["pendingWindowRefresh"]> = {
			controller,
			narratorId,
			generation,
			sessionEpoch,
			promise: undefined as unknown as Promise<boolean>,
		};
		this.pendingWindowRefresh = entry;
		const current = () =>
			this.pendingWindowRefresh === entry &&
			!controller.signal.aborted &&
			!this.suspended &&
			this.narratorId === narratorId &&
			this.generation === entry.generation &&
			pretextSessionEpoch() === sessionEpoch;
		const superseded = () => new DOMException("Window refresh superseded", "AbortError");
		let base = input;
		let seamId: string | undefined;
		// The newest page is what a pinned reader looks at. Show it as soon as it is
		// read; the rows above it stay on screen as they were until they are verified.
		const commitFreshTail = async (window: PretextDocumentInput, id: string) => {
			await this.prepareKatex(window);
			if (!current() || askMutationEpoch !== this.askMutationEpoch) throw superseded();
			const view = getView();
			if (!this.input || !this.current.index || !this.lastBuildOptions) throw superseded();
			const next = mergeRecoveryPatches(
				base,
				this.input,
				loadOptions.finalizeRefreshWindow?.(window) ?? window,
			);
			const anchor = captureCoordinatorAnchor(this.current.index, view);
			this.input = next;
			this.structureVersion = undefined;
			base = next;
			this.commitLayout(
				next,
				this.lastBuildOptions,
				anchor,
				view.viewportHeight,
				this.advanceGeneration(true),
			);
			// Persisted events deferred while this page was read may be missing from it.
			seamId = id;
			if (this.recovery?.takeInvalidation()) return false;
			// Before the subscription is confirmed nothing vouches for the live tail.
			if (this.recovery) this.liveSeamId = id;
			return true;
		};
		entry.promise = (async () => {
			let committing = false;
			try {
				let next = loadOptions.refreshWindow
					? await loadOptions.refreshWindow({
							narratorId,
							window: input,
							signal: controller.signal,
						})
					: await refreshPretextDocumentWindow(narratorId, input, {
							...loadOptions,
							signal: controller.signal,
							windowTimeoutMs,
							recoveryAskIds,
							recoveryPinned: () => getView().pinnedToBottom,
							recoverSlice: this.narrowRecovery,
							recoveryAnchor: () => {
								const index = this.current.index;
								if (!index) return;
								const anchor = captureCoordinatorAnchor(index, getView());
								return anchor.kind === "item" ? anchor.sourceMessageIds?.[0] : undefined;
							},
							onRecoveryDrift: () => this.recovery?.invalidate(),
							// Before the subscription is confirmed a later change may go unannounced.
							recentReads: this.awaitingHistoryBarrier ? undefined : this.recentReads,
							onFreshTail: commitFreshTail,
						});
				if (!current()) throw superseded();
				if (askMutationEpoch !== this.askMutationEpoch) return false;
				if (!next && loadOptions.fetchManifest) this.narrowRecovery = true;
				if (!next && loadOptions.refreshFailurePolicy === "retain")
					throw new Error("Canonical window could not be recovered");
				if (!next || !this.current.index || !this.lastBuildOptions) return false;
				await this.prepareKatex(next);
				if (!current()) throw superseded();
				if (askMutationEpoch !== this.askMutationEpoch) return false;
				// A delete may arrive while preparation is awaiting. Overlay the host's
				// latest barriers synchronously, leaving no await between projection and commit.
				next = loadOptions.finalizeRefreshWindow?.(next) ?? next;
				if (loadOptions.fetchManifest && this.input) {
					next = mergeRecoveryPatches(base, this.input, next);
					const joined = seamId ? joinAtSeam(next, this.input, seamId) : next;
					if (!joined) return false;
					next = joined;
				}
				if (!current()) throw superseded();
				if (askMutationEpoch !== this.askMutationEpoch) return false;
				const view = getView();
				if (!current() || !this.current.index || !this.lastBuildOptions) throw superseded();
				if (askMutationEpoch !== this.askMutationEpoch) return false;
				const anchor = captureCoordinatorAnchor(this.current.index, view);
				this.input = next;
				// A multi-page range is not a narrator-wide revision certificate.
				this.structureVersion = loadOptions.fetchManifest ? undefined : next.messageVersion;
				committing = true;
				const commitGeneration = this.advanceGeneration(true);
				this.commitLayout(
					next,
					this.lastBuildOptions,
					anchor,
					view.viewportHeight,
					commitGeneration,
				);
				if (!current() || this.askMutationEpoch !== askMutationEpoch) throw superseded();
				for (const id of recoveryAskIds) this.detachedAsks.delete(id);
				this.narrowRecovery = false;
				return true;
			} catch (error) {
				if (committing) throw error;
				if (!current()) throw superseded();
				const status = (error as { status?: number })?.status;
				if (
					loadOptions.fetchManifest &&
					(status === 413 || (error as { name?: string }).name === "TimeoutError")
				)
					this.narrowRecovery = true;
				this.checkAccessFailure(narratorId, error);
				if ((error as { name?: string })?.name === "AbortError") throw error;
				if (
					loadOptions.refreshFailurePolicy === "retain" ||
					loadOptions.refreshWindow ||
					loadOptions.fetchManifest
				) {
					this.current = {
						...this.current,
						status: "ready",
						error: error instanceof Error ? error : new Error(String(error)),
					};
					this.emit();
					loadOptions.onRefreshError?.(error);
					throw error;
				}
				// Narrator default: a bad boundary/409 may recover through one canonical tail.
				return false;
			} finally {
				unsubscribeSession();
				parentSignal?.removeEventListener("abort", parentAbort);
				if (this.pendingWindowRefresh === entry) this.pendingWindowRefresh = undefined;
			}
		})();
		return entry.promise;
	}

	/**
	 * Insert a mid-window structural marker into the loaded window IN PLACE.
	 *
	 * The counterpart to `appendMessage` for a marker that is NOT at the tail: a
	 * segment-compact marker lands at the seq of the first message it compresses,
	 * and a custom compact with a `beforeMessageId` lands mid-history. Answering
	 * either with a reload means the marker only appears when the reader scrolls
	 * back to the bottom — and a reader who just selected a segment to compact is
	 * by construction looking at it, not at the bottom. The event carries the
	 * body and its seq, so the refetch buys nothing.
	 *
	 * Like every other in-place path this keeps `messageVersion` fixed and anchors
	 * the rebuild, so a reader above the insert point is not moved.
	 *
	 * Returns false when nothing was inserted, so the caller can decide to reload.
	 */
	insertMessage(message: TreeMessage, getView?: () => PrependView): boolean {
		if (!this.input || !this.lastBuildOptions) return false;
		// A marker positioned above the loaded window's fetch bound cannot be placed
		// in place, for two independent reasons — so the test is on the bound ALONE,
		// deliberately NOT gated on `hasPrev`:
		//
		//  - While older history is still unfetched (`hasPrev`), the next loadOlder
		//    page would hand the same marker back: paging is keyed by `beforeSeq` and
		//    knows nothing of a locally inserted row.
		//  - Even with `hasPrev` false — the head can have been dropped by
		//    `trimLoadedHead` — a seq below the bound has no correct slot in the
		//    array. `insertLoadedMessage` legitimately answers `insertAt = 0`, which
		//    puts the marker at the very TOP of the window: a position it does not
		//    belong to, above rows that are older than it.
		//
		// The structural reload owns both cases; the cost is one extra reload in a
		// rare window.
		const seq =
			typeof message.seq === "number" && Number.isFinite(message.seq) ? message.seq : null;
		if (seq != null && this.input.oldestLoadedSeq != null && seq < this.input.oldestLoadedSeq) {
			return false;
		}
		this.recentReads.changed([message.id]);
		const result = insertLoadedMessage(this.input.messages, message);
		if (!result.inserted) return false;
		this.structureVersion = undefined;
		this.input = { ...this.input, messages: result.messages as TreeMessage[] };
		// A mid-window marker (a compact summary) can carry math of its own.
		this.scheduleKatexForSyncPath([message]);
		const view = getView?.();
		const anchor =
			view && this.current.index ? captureCoordinatorAnchor(this.current.index, view) : undefined;
		const generation = this.advanceGeneration();
		this.commitLayout(
			this.input,
			this.lastBuildOptions,
			anchor,
			view?.viewportHeight ?? this.lastViewportHeight,
			generation,
		);
		return true;
	}

	/**
	 * Drop deleted messages from the loaded window IN PLACE.
	 *
	 * The counterpart to `appendMessage`, and for the same reason: the event carries
	 * everything needed (the ids), so answering a deletion with a tail refetch bought
	 * nothing — and worse, a structural reload is DEFERRED while the reader is
	 * scrolled up (`vlist-reload-policy.ts`), which is precisely where a reader who
	 * right-clicked a message in history always is. That deferral is what made a
	 * rollback appear not to happen until the reader scrolled back to the bottom.
	 *
	 * `removeLoadedMessages` owns the judgement of what may be dropped locally;
	 * anything it declines still falls back to the reload, which is always correct.
	 *
	 * Like every in-place path this keeps `messageVersion` fixed — it is the measure
	 * cache generation for the rows on screen, and the surviving rows' content did
	 * not change — and anchors the rebuild so nobody is scrolled around. Cache
	 * correctness rests on `spec.key`: removed rows' keys simply stop appearing.
	 *
	 * Returns false when nothing was removed, so the caller can decide to reload.
	 */
	removeMessages(deletedIds: readonly string[], getView?: () => PrependView): boolean {
		if (deletedIds.length) this.recentReads.forget();
		// A deletion for an as-yet unloaded B must fence a stale page too.
		if (this.recovery && deletedIds.length) {
			this.recovery.invalidate();
			this.pendingWindowRefresh?.controller.abort();
			this.pendingWindowRefresh = undefined;
		}
		const alreadyDeleted =
			deletedIds.length > 0 && deletedIds.every((id) => this.deletedMessageIds.has(id));
		for (const id of deletedIds) {
			this.deletedMessageIds.add(id);
			this.detachedAsks.delete(id);
		}
		// Bound replay protection to this document's recent mutations.
		while (this.deletedMessageIds.size > 2048) {
			const oldest = this.deletedMessageIds.values().next().value;
			if (oldest === undefined) break;
			this.deletedMessageIds.delete(oldest);
		}
		if (!this.input || !this.lastBuildOptions) return false;
		const result = removeLoadedMessages(this.input.messages, deletedIds);
		// Preserve the legacy full-history deletion reload contract. Only cancelling
		// an all-ask window may empty the document in this narrow live channel.
		if (
			result.removed &&
			!this.recovery &&
			result.messages.length === 0 &&
			this.input.messages.some((row) => !askInPassingBlock(row))
		)
			return false;
		if (!result.removed) return alreadyDeleted || !!this.recovery;
		this.structureVersion = undefined;
		// `oldestLoadedSeq` and `hasPrev` are deliberately NOT recomputed. They
		// describe the upper bound of what has been FETCHED ("I hold seq >= this"),
		// not the oldest message currently held, and their only consumer is
		// loadPretextDocumentOlder's `beforeSeq` + overlap check. Deleting rows does
		// not make the server grow older history, so the bound has not moved.
		// Recomputing it from the survivors would push the bound forward after the
		// oldest loaded message is deleted, and the next upward page would then skip
		// the span in between — a silent hole in history. Keeping the old value costs
		// at most one overlapping page, which the loader already rejects.
		this.input = { ...this.input, messages: result.messages as TreeMessage[] };
		const view = getView?.();
		const anchor =
			view && this.current.index ? captureCoordinatorAnchor(this.current.index, view) : undefined;
		const generation = this.advanceGeneration();
		this.commitLayout(
			this.input,
			this.lastBuildOptions,
			anchor,
			view?.viewportHeight ?? this.lastViewportHeight,
			generation,
		);
		return true;
	}

	/**
	 * Drop the oldest loaded messages so a long session's window stays bounded.
	 *
	 * The exact list virtualizes its DOM but the DATA layer never shrank: within one
	 * narrator session `input.messages` only grew, and every streaming delta rebuilds
	 * the whole window, so per-frame cost rose linearly with history (measured: 3.4ms
	 * at 90 messages, 35.7ms at 6000) along with the build products' memory.
	 *
	 * `resolveHeadTrim` owns WHEN this is allowed — notably never while a streaming
	 * row is live, where a trim can destroy un-persisted output (see its "streaming"
	 * rejection). This method only executes a decision already made.
	 *
	 * Unlike `removeMessages`, `oldestLoadedSeq` IS recomputed and `hasPrev` forced
	 * true. The distinction is load-bearing and the two paths look deceptively alike:
	 * a deletion does not change what the server holds, so its fetch bound stays put,
	 * whereas a trim hands fetched history BACK and must retreat the cursor with it —
	 * leaving it forward would make the next upward page start below the gap just
	 * created, a hole no later fetch repairs. Same contract as `truncateInput` in
	 * pretext-document-cache.ts.
	 *
	 * `messageVersion` stays fixed like every other in-place path (CONTRACT.md §4.5
	 * constraint 2): the surviving rows' content did not change, so invalidating
	 * their cached measurements would re-measure the whole window for nothing.
	 *
	 * Returns false when nothing was dropped, so the caller can skip its follow-up
	 * work (the cache sweep) by result.
	 */
	trimHead(dropCount: number, getView?: () => PrependView): boolean {
		if (!this.input || !this.lastBuildOptions || this.input.hasNext) return false;
		const result = trimLoadedHead(this.input.messages, dropCount);
		if (result.messages === this.input.messages) return false;
		this.input = {
			...this.input,
			messages: result.messages as TreeMessage[],
			oldestLoadedSeq: result.oldestKeptSeq ?? this.input.oldestLoadedSeq,
			// We dropped history we had already fetched, so older messages certainly
			// exist upstream regardless of what the last page reported.
			hasPrev: true,
		};
		// Same clock the shell's cooldown reads (see trimClockNow's note on mixing
		// performance/Date epochs).
		this.lastTrimAt = trimClockNow();
		const view = getView?.();
		const anchor =
			view && this.current.index ? captureCoordinatorAnchor(this.current.index, view) : undefined;
		const generation = this.advanceGeneration();
		this.commitLayout(
			this.input,
			this.lastBuildOptions,
			anchor,
			view?.viewportHeight ?? this.lastViewportHeight,
			generation,
		);
		return true;
	}

	/**
	 * When the most recent trim happened, or 0 if never.
	 *
	 * Read by the shell's first-screen fill loop, which re-fetches older pages while
	 * pinned and short of canvas: without a cooldown a trim could be answered by an
	 * immediate re-fetch, which re-grows the window, which permits the next trim —
	 * a trim/refetch loop issuing a request per round. `resolveHeadTrim`'s height
	 * factor is the primary guard; this is the second one.
	 */
	getLastTrimAt(): number {
		return this.lastTrimAt;
	}

	/**
	 * Apply a `message_updated` event IN PLACE when it is a trailing-block
	 * truncation.
	 *
	 * This is the second half of a rollback: after deleting the messages below the
	 * target, the server drops the target's own blocks past the rollback point and
	 * broadcasts the rewritten message. Without this path those blocks stay on screen
	 * until a structural reload — deferred, again, exactly when the reader is
	 * scrolled up — so the rollback looked half-applied.
	 *
	 * Only a truncation is accepted, and `replaceLoadedMessage` owns that judgement:
	 * because `messageVersion` stays fixed, a surviving block keeping its
	 * `${msg.id}-b${bi}` key while its content changed would be served the height
	 * measured from the OLD content (CONTRACT.md §4.5 constraint 3). Truncation is
	 * the one shape where every surviving key still denotes the same block. Every
	 * other update keeps the reload, which replaces the window and its version
	 * together.
	 *
	 * Returns false when nothing was replaced, so the caller can decide to reload.
	 */
	replaceMessage(
		message: TreeMessage,
		aliasesOrView?: ReplaceAliases | (() => PrependView),
		maybeView?: () => PrependView,
	): boolean {
		if (!this.input || !this.lastBuildOptions) return false;
		this.recentReads.forget();
		if (this.recovery) {
			this.recovery.invalidate();
			this.pendingWindowRefresh?.controller.abort();
			this.pendingWindowRefresh = undefined;
			return true;
		}
		const aliases = typeof aliasesOrView === "function" ? undefined : aliasesOrView;
		const getView = typeof aliasesOrView === "function" ? aliasesOrView : maybeView;
		const result = replaceLoadedMessage(this.input.messages, message, aliases);
		if (!result.replaced) return false;
		this.input = { ...this.input, messages: result.messages as TreeMessage[] };
		// Replacement is prefix-truncation only (see above), so the math was usually
		// already seen — but a manual edit can introduce a formula, and the scan is
		// free once the runtime is loaded.
		this.scheduleKatexForSyncPath([message]);
		const view = getView?.();
		const anchor =
			view && this.current.index ? captureCoordinatorAnchor(this.current.index, view) : undefined;
		const generation = this.advanceGeneration();
		this.commitLayout(
			this.input,
			this.lastBuildOptions,
			anchor,
			view?.viewportHeight ?? this.lastViewportHeight,
			generation,
		);
		return true;
	}

	/**
	 * Publish (or clear) the LIVE STREAMING message as the document's last row.
	 *
	 * This is the replacement for the old streaming overlay. Because the row is part
	 * of the ordinary document there is a single scroll coordinate system, the
	 * committed rows above keep their cached measurements, and — crucially — there is
	 * no window in which live output is neither in the overlay nor in the document.
	 *
	 * Contract, mirroring applyLivePatch (see CONTRACT.md §4.5):
	 * - `messageVersion` and the PERSISTED message set are untouched, so every
	 *   unchanged committed row remains eligible for a cache hit. The window's
	 *   published card borders do not change at a new run boundary.
	 * - The rebuild MUST anchor: a streaming row grows continuously, and a reader who
	 *   has scrolled up may not be pushed around by it.
	 *
	 * Returns false when nothing changed (so callers can skip a needless commit).
	 */
	setStreamingMessage(message: TreeMessage | null, getView?: () => PrependView): boolean {
		const next = message ?? null;
		if (this.streamingMessage === next) return false;
		// Identity comparison is enough: the accumulator hands over a NEW object for
		// every render version, and clearing passes null.
		this.streamingMessage = next;
		// Live output is the main surface LaTeX appears on, and it never goes through
		// an async boundary — so this is where the runtime gets requested for a
		// streaming formula. Started before the early return below so a row published
		// while the initial load is still in flight also triggers it.
		if (next) this.scheduleKatexForSyncPath([next]);
		// Nothing to lay out yet (initial load in flight), or viewing a detached
		// historical slice where live tail output does not belong at the bottom.
		if (!this.input || !this.lastBuildOptions || this.input.hasNext) {
			this.current = { ...this.current, streamingMessage: next };
			this.emit();
			return true;
		}
		const view = getView?.();
		const anchor =
			view && this.current.index ? captureCoordinatorAnchor(this.current.index, view) : undefined;
		// This overlay is not part of the persistent input. Revalidation can
		// commit against the latest live tail, even if it changes on every frame.
		const generation = this.advanceGeneration(true);
		// The streaming row IS the tail growing: a pinned reader glides to the new
		// bottom rather than watching every committed row jump up per delta.
		this.commitLayout(
			this.input,
			this.lastBuildOptions,
			anchor,
			view?.viewportHeight ?? this.lastViewportHeight,
			generation,
			true,
			"ready",
			undefined,
			true,
		);
		return true;
	}

	/** Drop only this surface's transient preparation, preserving its published window. */
	releaseTransientCaches(): void {
		this.streamingBlockCache.clear();
		this.segmentationCache.clear();
	}

	/** Suspend transport without retiring the loaded document or its scroll anchor. */
	setSuspended(suspended: boolean): void {
		if (this.suspended === suspended) return;
		this.suspended = suspended;
		if (!suspended) return;
		this.cancel();
		this.current = {
			...this.current,
			status: this.input ? "ready" : "idle",
			loadingOlder: false,
			historyRetrying: false,
		};
		this.emit();
	}

	setLoadOptions(options: PretextDocumentLoadOptions = {}): void {
		this.loadOptions = options;
	}

	cancel(): void {
		this.stopRecovery();
		this.detachedAsks.clear();
		this.advanceGeneration();
		this.pendingLoad?.controller.abort();
		this.olderController?.abort();
		this.olderController = undefined;
		this.newerController?.abort();
		this.newerController = undefined;
		this.aroundController?.abort();
		this.aroundController = undefined;
		this.loadingOlder = false;
		this.loadingNewer = false;
		this.pendingOlder = null;
		this.pendingNewer = null;
		// A later same-narrator load must not join a superseded transport.
		this.pendingLoad = null;
	}

	/**
	 * Abandon the loaded document (narrator switch / teardown), publishing it to
	 * the cross-switch document cache first so a return visit can restore it
	 * without a refetch (see `restore`).
	 *
	 * The PREPARED cache is deliberately NOT released here any more.
	 *
	 * It used to be, to stop a long SPA session accumulating the union of every
	 * document ever opened. But its keys are the body TEXT (plus the KaTeX/font
	 * generations) — they carry no narrator identity — so its entries are exactly
	 * as valid after a switch as before one, and it already bounds itself at 4M
	 * source chars with a bulk-clear. Dropping it on switch therefore bought no
	 * correctness and forced the returning document to re-parse every body
	 * (measured at 94% of a full measure), which is the single largest cost in
	 * repainting a first screen. `measureCache` was already left alone for the same
	 * reason: keyed by `documentRevision`, its stale entries are unreachable rather
	 * than wrong.
	 */
	reset(): void {
		resetWindowChoices(this.segmentationCache);
		this.publishDocumentSnapshot();
		this.releaseTransientCaches();
		this.cancel();
		this.input = undefined;
		this.failedFillCursor = null;
		this.narratorId = undefined;
		this.loadingOlder = false;
		this.loadingNewer = false;
		this.streamingMessage = null;
		// Dropped with the document: message ids are only unique within one narrator,
		// so carrying scan progress across a switch could mark another document's body
		// as already examined.
		this.mathScanCursor = createMathScanCursor();
		// Cleared with the document: a stale timestamp would make the NEXT narrator's
		// first-screen fill loop think it had just trimmed and skip a legitimate page.
		this.lastTrimAt = 0;
		this.current = { status: "idle" };
		this.emit();
	}

	/**
	 * Publish the loaded window to the cross-switch cache.
	 *
	 * Called on `reset` (the narrator switch / teardown path) and directly by the
	 * hook on unmount, because an unmount does not necessarily route through
	 * `reset`. Writing the same snapshot twice is harmless — the cache's
	 * `shouldReplace` gate keeps the wider/newer one.
	 */
	publishDocumentSnapshot(): void {
		if (!this.narratorId || !this.input || this.sessionEpoch !== pretextSessionEpoch()) return;
		if (this.recovery) return;
		writeCachedPretextDocument({ narratorId: this.narratorId, input: this.input });
	}

	/**
	 * Adopt a cached document for `narratorId` and commit its layout synchronously.
	 *
	 * This is the fast path for revisiting a narrator: the tail page (283KB-1.3MB on
	 * long histories) is already in hand, so the first screen paints from a single
	 * measure pass that hits `measureCache` for every row whose `messageVersion` and
	 * geometry are unchanged. A `diff` reconcile against the server still has to
	 * confirm the window is current — that is the caller's job (it triggers a
	 * background reload), because a restore is an optimisation and never authority.
	 *
	 * Returns false when nothing was cached, so the caller falls back to `load`.
	 */
	restore(
		narratorId: string,
		buildOptions: PretextLayoutBuildOptions,
		loadOptions: PretextDocumentLoadOptions = {},
		viewportHeight = 0,
	): boolean {
		if (this.sessionEpoch !== pretextSessionEpoch()) return false;
		// An unpositioned dock pane is not a corrupt document. Defer adoption
		// without touching the snapshot; never turn width zero into a 1px layout.
		if (!Number.isFinite(buildOptions.contentWidth) || buildOptions.contentWidth <= 0) return false;
		const cached = peekCachedPretextDocument(narratorId);
		if (!cached) return false;
		this.stopRecovery();
		this.current = { ...this.current, historyRetrying: false };
		this.advanceGeneration();
		const generation = this.generation;
		this.pendingLoad = null;
		if (this.narratorId !== narratorId) {
			this.mathScanCursor = createMathScanCursor();
			this.releaseTransientCaches();
		}
		this.narratorId = narratorId;
		this.loadOptions = loadOptions;
		this.loadingOlder = false;
		this.streamingMessage = null;
		this.input = cached;
		this.detachedAsks.clear();
		// Cached input can contain version-neutral live mutations: its measure-cache
		// version is not proof of the current seq projection version.
		this.structureVersion = undefined;
		try {
			// No anchor: a restore establishes the document rather than perturbing an
			// existing one, and the shell opens pinned to the bottom (see
			// PretextExactMessageList's `pinnedToBottom` initial state).
			this.scheduleKatexForSyncPath(cached.messages);
			this.commitLayout(
				cached,
				{ ...buildOptions, isolateRestoredRows: !!loadOptions.fetchManifest },
				undefined,
				viewportHeight,
				generation,
			);
			this.lastBuildOptions = buildOptions;
			return true;
		} catch {
			// A restore must never be able to wedge the list: drop the suspect entry
			// and report failure so the caller performs a normal load. The error is
			// already recorded on the snapshot by commitLayout.
			invalidateCachedPretextDocument(narratorId);
			this.input = undefined;
			this.narratorId = undefined;
			this.current = { status: "idle" };
			this.emit();
			return false;
		}
	}

	/**
	 * Drop every cached measurement and prepared body, then rebuild at the last
	 * committed params.
	 *
	 * Serves both generations that invalidate BAKED PIXEL WIDTHS (see the
	 * `documentRevision` note):
	 *  - FONT — a face resolved mid-session, so prepared handles carry widths
	 *    measured against the previous face.
	 *  - TYPOGRAPHY — the reader changed font scale / letter spacing / block
	 *    spacing, which are measurement inputs, not presentation.
	 *
	 * In both cases the prepared handles cannot be reused and the heights derived
	 * from them are already on screen. The rebuild anchors so the reader is not
	 * moved by the corrected geometry.
	 *
	 * No-ops before the first commit — the first build will use the new generation
	 * anyway.
	 */
	invalidateFontDependentLayout(getView?: () => PrependView): boolean {
		resetPreparedMarkdownCache();
		measureCache.clear();
		if (!this.input || !this.lastBuildOptions) return false;
		const view = getView?.();
		const anchor =
			view && this.current.index ? captureCoordinatorAnchor(this.current.index, view) : undefined;
		const generation = this.advanceGeneration(true);
		this.commitLayout(
			this.input,
			this.lastBuildOptions,
			anchor,
			view?.viewportHeight ?? this.lastViewportHeight,
			generation,
		);
		return true;
	}

	/**
	 * Messages to lay out: the persisted window plus the live streaming row.
	 *
	 * The streaming row is appended here rather than stored in `input.messages` so
	 * pagination and version checks only ever see persisted content.
	 */
	private layoutMessages(
		input: PretextDocumentInput,
		buildOptions: PretextLayoutBuildOptions,
	): readonly TreeMessage[] {
		const liveStreaming = input.hasNext ? null : this.streamingMessage;
		return projectPendingReasoning(
			projectStreamingDocument(input.messages, liveStreaming),
			buildOptions.keepEmptyReasoningLive === true,
		);
	}

	/**
	 * Cost (ms) of the last completed build, exposed on the snapshot so the shell can
	 * size its resize strategy from measurement rather than a guess.
	 */
	private lastBuildMs = 0;

	/** Timestamp of the last `trimHead`; see {@link getLastTrimAt}. */
	private lastTrimAt = 0;

	/** Build the exact layout for the loaded input (shared by every commit path). */
	private buildLayout(
		input: PretextDocumentInput,
		buildOptions: PretextLayoutBuildOptions,
		reuseMessageSegments = false,
	) {
		// Only a streaming-only update can promise the historical inputs were not
		// edited in place. Other mutation/rebuild entries explicitly invalidate.
		if (!reuseMessageSegments) this.segmentationCache.invalidate();
		const startedAt = now();
		this.streamingBlockCache.beginBuild();
		try {
			const built = this.buildLayoutInner(input, buildOptions);
			this.committedTypography = getTypographyRevision();
			this.committedNarrator = this.narratorId;
			this.lastBuildMs = now() - startedAt;
			return built;
		} finally {
			// Prune retired/hidden streaming rows only after a full build. A resize
			// preview measures a subset and must not sweep the other active rows.
			this.streamingBlockCache.endBuild();
		}
	}

	private buildLayoutInner(input: PretextDocumentInput, buildOptions: PretextLayoutBuildOptions) {
		const messages = this.layoutMessages(input, buildOptions);
		return buildPretextDocumentLayout(messages as unknown as NarratorMsg[], {
			...buildOptions,
			// Team mode (the coordinator's own session only) places dividers against the loaded window: events
			// older than its first message wait for the page that holds them.
			...(buildOptions.teamConversation
				? { teamConversation: { ...buildOptions.teamConversation, hasPrev: input.hasPrev } }
				: {}),
			segmentationCache: this.segmentationCache,
			layoutNarratorId: this.narratorId,
			measure: this.measure,
			// The loaded-message count keeps the revision distinct as the window
			// grows upward within one document version (prepended older pages).
			layoutRevision: `${input.messageVersion}:${input.messages.length}:${buildOptions.widthBucket}:${buildOptions.lod}:k${getKatexRevision()}:f${getFontRevision()}:t${getTypographyRevision()}`,
			// Keep the runtime revision on the measure cache's document key: a new
			// window can use exact geometry once ready. withStableKatexLayout separately
			// preserves slots already committed on synchronous paths.
			//
			// The FONT generation rides along for the same reason, one level broader:
			// every prepared fragment carries a baked pixel width measured against the
			// then-available face, so a face swap invalidates heights on math-free
			// documents too (see prepared-markdown-cache's FONT REVISION note).
			//
			// The TYPOGRAPHY generation is the user-driven counterpart: the reader's own
			// font-scale / letter-spacing / block-spacing settings are measurement
			// inputs, so a change makes every cached height describe a document that is
			// no longer the one being painted.
			documentRevision: `${input.messageVersion}~k:${getKatexRevision()}~f:${getFontRevision()}~t:${getTypographyRevision()}`,
		});
	}

	/**
	 * Load KaTeX before measuring, when the fetched messages contain math.
	 *
	 * The prepared/measure layers are synchronous, so this async boundary is the
	 * only place the 584KB KaTeX bundle can be awaited. Documents without math
	 * skip it entirely. A failed load is non-fatal: formulas fall back to their
	 * source text rather than blocking the whole document.
	 */
	private async prepareKatex(input: PretextDocumentInput): Promise<void> {
		if (isKatexReady()) return;
		// Reads the CONTENT BLOCKS, not just `contentText`: see message-math-text.
		const texts = collectMathCandidateTexts(input.messages);
		if (texts.length === 0) return;
		try {
			await ensureKatexLoaded(texts);
		} catch {
			// Rendering degrades to source text; never block the document.
		}
	}

	/**
	 * WS, live streams and cached restores commit immediately. Prewarm only:
	 * mounted formula slots subscribe to paint, never to a second layout commit.
	 * The cursor keeps the common math-free append path proportional to the delta.
	 */
	private scheduleKatexForSyncPath(messages: readonly (TreeMessage | null | undefined)[]): void {
		if (isKatexRequested()) return;
		const texts = collectNewMathCandidateTexts(messages, this.mathScanCursor);
		if (texts.length > 0) void ensureKatexLoaded(texts);
	}

	private commitLayout(
		input: PretextDocumentInput,
		buildOptions: PretextLayoutBuildOptions,
		anchor: PretextLayoutAnchor | undefined,
		viewportHeight: number,
		generation: number,
		smoothFollow?: boolean,
		status: "ready" | "loading" = "ready",
		restoreOverrides?: ReadonlyMap<string, number>,
		reuseMessageSegments = false,
	): PretextLayoutCoordinatorSnapshot {
		if (generation !== this.generation) return this.current;
		try {
			this.lastBuildOptions = buildOptions;
			this.lastViewportHeight = viewportHeight;
			const built = this.buildLayout(input, buildOptions, reuseMessageSegments);
			if (generation !== this.generation) return this.current;
			const previous = this.current.index;
			let scrollTop: number | undefined;
			if (previous && anchor) {
				scrollTop = restorePretextLayoutAnchor(
					anchor,
					indexWithHeightOverrides(built.index, restoreOverrides),
					viewportHeight,
				);
			}
			this.current = {
				status,
				historyRetrying: this.current.historyRetrying ?? false,
				input,
				streamingMessage: this.streamingMessage,
				manifest: built.manifest,
				index: built.index,
				items: built.items,
				semanticItems: built.items,
				semanticManifest: built.manifest,
				resizeRevision: ++this.resizeRevision,
				hasPrev: input.hasPrev,
				hasNext: input.hasNext ?? false,
				loadingOlder: this.loadingOlder,
				loadingNewer: this.loadingNewer,
				lastBuildMs: this.lastBuildMs,
				// A successful commit clears any retained diagnostic error. loadOlder
				// deliberately stays "ready" after a failed upward page and keeps its
				// error for diagnostics; without clearing it here that error would ride
				// along on every later healthy snapshot forever.
				error: undefined,
				...(scrollTop == null
					? {}
					: {
							scrollTop,
							scrollTopAnchorKind: anchor?.kind ?? "item",
							...(smoothFollow === true && anchor?.kind === "bottom"
								? { scrollTopSmoothFollow: true }
								: {}),
						}),
			};
			this.emit();
			return this.current;
		} catch (error) {
			this.current = {
				...this.current,
				status: "error",
				error: error instanceof Error ? error : new Error(String(error)),
			};
			this.emit();
			throw error;
		}
	}

	/**
	 * On prepend, restore the visible item or bottom anchor when available.
	 * Short canvases without an anchor use the exact height delta or re-pin
	 * the newest content during first-screen fill.
	 */
	private commitPrependLayout(
		input: PretextDocumentInput,
		buildOptions: PretextLayoutBuildOptions,
		view: PrependView,
		previousTotalHeight: number,
		generation: number,
		anchor?: PretextLayoutAnchor,
		restoreOverrides?: ReadonlyMap<string, number>,
	): PretextLayoutCoordinatorSnapshot {
		if (generation !== this.generation) return this.current;
		try {
			this.lastBuildOptions = buildOptions;
			const built = this.buildLayout(input, buildOptions);
			if (generation !== this.generation) return this.current;
			let scrollTop: number;
			let scrollTopAnchorKind: PretextLayoutAnchor["kind"];
			if (anchor) {
				// Preview/settle changed geometry while the fetch was in flight. Capture
				// from the live index; stable keys fall back to source ids after regrouping.
				scrollTop = restorePretextLayoutAnchor(
					anchor,
					indexWithHeightOverrides(built.index, restoreOverrides),
					view.viewportHeight,
				);
				scrollTopAnchorKind = anchor.kind;
			} else if (view.pinnedToBottom) {
				// First-screen fill: keep the newest content pinned to the bottom.
				scrollTop = Math.max(0, built.index.totalHeight - Math.max(0, view.viewportHeight));
				scrollTopAnchorKind = "bottom";
			} else {
				// The whole existing document moved down by the height added above it.
				const heightDelta = built.index.totalHeight - previousTotalHeight;
				scrollTop = Math.max(0, view.scrollTop + heightDelta);
				scrollTopAnchorKind = "item";
			}
			this.current = {
				status: "ready",
				historyRetrying: this.current.historyRetrying ?? false,
				input,
				streamingMessage: this.streamingMessage,
				manifest: built.manifest,
				index: built.index,
				items: built.items,
				semanticItems: built.items,
				semanticManifest: built.manifest,
				resizeRevision: ++this.resizeRevision,
				hasPrev: input.hasPrev,
				hasNext: input.hasNext ?? false,
				loadingOlder: this.loadingOlder,
				loadingNewer: this.loadingNewer,
				lastBuildMs: this.lastBuildMs,
				// Same contract as commitLayout: a successful page clears the retained
				// error of an earlier failed one.
				error: undefined,
				scrollTop,
				scrollTopAnchorKind,
			};
			this.emit();
			return this.current;
		} catch (error) {
			this.current = {
				...this.current,
				status: "error",
				error: error instanceof Error ? error : new Error(String(error)),
			};
			this.emit();
			throw error;
		}
	}

	private emit(): void {
		for (const listener of this.listeners) listener();
	}
}
