/**
 * Global singleton WebSocket manager for all narrator-related communication.
 *
 * Every hook that previously created its own `/ws/narrator` connection now goes
 * through this manager instead.  The manager maintains a single WebSocket,
 * reference-counted narrator subscriptions, presence tracking, and fan-out
 * message dispatch to registered listeners.
 *
 * Terminal WebSocket (`/ws/terminal`) is NOT managed here — it keeps its own
 * dedicated connection via `useTerminalWS`.
 */

import { businessTransport } from "@frontend/lib/business-transport";
import { messageBody, type MessageBodySource } from "@shared/narrator-blocks/message-blocks";
import type { CatchUpChildAnchor, CatchUpCursor } from "@shared/narrator-catch-up";
import { MAX_CATCH_UP_CHILD_ANCHORS } from "@shared/narrator-catch-up";
import {
	NARRATOR_WS_MAX_SUBSCRIPTIONS_PER_CONNECTION,
	RECENT_TABS_WS_BATCH_SIZE,
} from "@shared/recent-tabs";
import type { BusinessSocket } from "@shared/remote-access/business-transport";
import { getToken } from "./api";
import { getAuthSnapshot, onTokenChange } from "./api/client";
import { decodeBlockFrame } from "./block-protocol";
import { observePageLifecycle } from "./page-lifecycle";
import { retryStalledReads, trackReads } from "./stalled-reads";
import { dispatchTokenDanceRecovery } from "./tokendance-recovery";
import {
	abandonHandshake,
	HandshakeDeadline,
	HandshakeHistory,
	pageHandshakes,
	safeCloseWs,
} from "./ws";
import { removeWSStatus, setWSStatus } from "./ws-status";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * `activity` is the lightest level: the server sends only status, title and a
 * one-line projection of top-level tool calls (see `narrator-activity-projection`).
 * A narrator stays at that level only while every handle on it is `activity`.
 */
export type NarratorSubscriptionKind = "list" | "panel" | "messages" | "activity";

/**
 * Max chat room ids per `chat_subscribe` frame. Matches the server-side Zod cap
 * in `validators/websocket.ts`, which is also the per-connection ceiling.
 */
export const CHAT_ROOM_SUBSCRIBE_BATCH_SIZE = 50;

/** REST-derived message coordinate used only by a subscription's first actual send. */
export interface NarratorMessageSnapshot {
	cursor?: CatchUpCursor;
	messageVersion?: number;
}

/** Opaque handle returned by `subscribe()` — pass to `unsubscribe()`. */
export interface SubscriptionHandle {
	/** @internal */ _id: number;
	/** @internal */ _narratorIds: string[];
	/** @internal */ _kind: NarratorSubscriptionKind;
}

/** Opaque handle returned by `addListener()` — pass to `removeListener()`. */
export interface ListenerHandle {
	/** @internal */ _id: number;
}

export type MessageCallback = (data: Record<string, unknown>) => void;

export interface ListenerOptions {
	/** Only receive messages whose `narratorId` is in this set.  `"*"` = all. */
	narratorIds?: string[] | "*";
	/** Only receive messages whose `type` matches one of these prefixes. */
	typePrefixes?: string[];
	/** Only receive messages whose `type` exactly matches one of these. */
	types?: string[];
	/** Do not receive messages whose `type` exactly matches one of these. */
	excludeTypes?: readonly string[];
	/** Receive request-scoped snapshot/catch-up frames for this subscription only. */
	subscriptionId?: number;
}

/**
 * `begin`: a new subscription is on its way. `ready`: it is confirmed, or its frames are
 * known to be incomplete; read the history again. `recheck`: the subscription never
 * broke, this is only a look for something missed (window focus, after a send).
 */
export type HistoryRecoveryPhase = "begin" | "ready" | "recheck";
export type HistoryRecoveryCallback = (phase: HistoryRecoveryPhase) => void;

interface SubscriptionRecord {
	id: number;
	narratorIds: string[];
	kind: NarratorSubscriptionKind;
	activeRequestIds: Set<string>;
	/** Unset for manual manager subscriptions; hooks may acquire a snapshot after mount. */
	ownsMessageSnapshot?: () => boolean;
	/** Consumed only after the first messages subscribe frame is actually sent. */
	initialMessageSnapshot?: NarratorMessageSnapshot;
	onHistoryRecovery?: HistoryRecoveryCallback;
	/** Per document, never per narrator. Undefined until the first subscribe is sent. */
	historyReady?: boolean;
	historyTimer?: ReturnType<typeof setTimeout>;
}

function usesCatchUp(record: SubscriptionRecord): boolean {
	return (
		record.kind === "messages" &&
		!record.onHistoryRecovery &&
		record.ownsMessageSnapshot?.() !== false
	);
}

interface RequestMessageVersionSnapshot {
	messageVersionEpochs: Map<string, number>;
}

interface ListenerEntry {
	id: number;
	opts: ListenerOptions;
	cb: MessageCallback;
	statusRevisions: Map<string, number>;
}

interface NarratorStatusVersion {
	statusEpoch: string;
	statusRevision: number;
}

function readStatusVersion(data: Record<string, unknown>): NarratorStatusVersion | undefined {
	if (
		typeof data.statusEpoch !== "string" ||
		data.statusEpoch.length === 0 ||
		typeof data.statusRevision !== "number" ||
		!Number.isSafeInteger(data.statusRevision) ||
		data.statusRevision < 0
	)
		return undefined;
	return { statusEpoch: data.statusEpoch, statusRevision: data.statusRevision };
}

type ConnectionChangeCallback = (connected: boolean, isReconnect: boolean) => void;

type MinimalTreeMessage = MessageBodySource & {
	id?: unknown;
	narratorId?: unknown;
	parentToolUseId?: unknown;
	toolCalls?: unknown;
};

/**
 * Input accepted from a catch-up or realtime event. A cursor and an authoritative
 * version are kept together by `stageCatchUpState`; unversioned realtime events
 * retain their epoch instead of pretending the cursor belongs to a known version.
 */
export interface StagedCatchUpState {
	cursor?: CatchUpCursor;
	messageVersion?: number;
	realtimeEpoch?: number;
}

/** One cursor coordinate; the version and epoch identify the same snapshot/event. */
interface CatchUpCoordinate {
	cursor?: CatchUpCursor;
	messageVersion?: number;
	realtimeEpoch: number;
	reconcileGeneration: number;
}

interface StagedCatchUpRecord {
	/** A cursor paired with an authoritative server messageVersion. */
	versioned?: CatchUpCoordinate;
	/** A cursor received without an authoritative version; never merged into `versioned`. */
	realtime?: CatchUpCoordinate;
}

/** Snapshot used to reject a manifest response that crossed a coordinate-changing event. */
export interface MessageReconcileToken {
	generation: number;
	structuralEpoch: number;
	/** Realtime epoch at which this reconcile request started. */
	realtimeEpoch?: number;
}

function upsertChildAnchor(cursor: CatchUpCursor, anchor: CatchUpChildAnchor): CatchUpCursor {
	const anchors = new Map<string, CatchUpChildAnchor>();
	for (const item of cursor.childAnchors ?? []) {
		if (!item.parentToolUseId) continue;
		anchors.set(item.parentToolUseId, item);
	}
	const existing = anchors.get(anchor.parentToolUseId);
	anchors.delete(anchor.parentToolUseId);
	anchors.set(anchor.parentToolUseId, {
		parentToolUseId: anchor.parentToolUseId,
		narratorId: anchor.narratorId ?? existing?.narratorId,
		lastMessageId: anchor.lastMessageId ?? existing?.lastMessageId,
	});
	return { ...cursor, childAnchors: [...anchors.values()].slice(-MAX_CATCH_UP_CHILD_ANCHORS) };
}

function normalizeCatchUpCursor(cursor: CatchUpCursor): CatchUpCursor {
	let normalized: CatchUpCursor = { parentLastMessageId: cursor.parentLastMessageId };
	for (const anchor of cursor.childAnchors ?? []) {
		if (anchor.parentToolUseId) normalized = upsertChildAnchor(normalized, anchor);
	}
	return normalized;
}

function extractToolUseIds(message: MinimalTreeMessage): string[] {
	const ids = new Set<string>();
	if (Array.isArray(message.toolCalls)) {
		for (const tc of message.toolCalls) {
			if (tc && typeof tc === "object") {
				const toolUseId = (tc as { toolUseId?: unknown }).toolUseId;
				if (typeof toolUseId === "string") ids.add(toolUseId);
			}
		}
	}
	for (const block of messageBody(message)) {
		if (block && typeof block === "object") {
			const record = block as { type?: unknown; id?: unknown };
			if (record.type === "tool_use" && typeof record.id === "string") ids.add(record.id);
		}
	}
	return [...ids];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 30_000;
const DISCONNECTED_THRESHOLD = 3;
const CLIENT_PING_TIMEOUT_MS = 60_000;
/** Server close code for "the session token that opened this socket expired". */
const SESSION_EXPIRED_CLOSE_CODE = 4001;
/** Server close code for graceful shutdown ("Going Away") — the common case is a restart. */
const SERVER_SHUTDOWN_CLOSE_CODE = 1001;
const WS_STATUS_ID = "narrator-global";
const MAX_CATCH_UP_CURSORS = 100;
/**
 * How long the tab must be hidden before we force a full reconnect on return.
 *
 * Chosen to sit between the server heartbeat interval (30s) and its timeout
 * (90s, see ws-handler.ts): within this window the connection is almost always
 * still alive, so we prefer a lightweight sync_check over tearing down and
 * rebuilding the shared socket (which re-subscribes every handle and can stampede
 * catch-up queries). Past the threshold a clean reconnect is safer. Staying below
 * the 90s server timeout guarantees a genuinely dead connection is still rebuilt.
 */
const VISIBILITY_RECONNECT_THRESHOLD_MS = 60_000;
const FOREGROUND_RECOVERY_COALESCE_MS = 250;
/**
 * How long a foreground `sync_check` may go completely unanswered before the
 * socket is treated as dead.
 *
 * A browser can hand back a socket that still reports `readyState === OPEN`
 * after it stopped delivering anything. Without this probe `_connected` stays
 * true, the UI claims a healthy connection, and the message stream is silently
 * gone until the user navigates. Any inbound frame — including a heartbeat
 * `ping` — clears it, so a live-but-idle narrator never trips it.
 */
const SYNC_PROBE_TIMEOUT_MS = 5_000;

export function chunkNarratorIds(
	narratorIds: readonly string[],
	batchSize = RECENT_TABS_WS_BATCH_SIZE,
): string[][] {
	if (batchSize <= 0) return [];
	const batches: string[][] = [];
	for (let index = 0; index < narratorIds.length; index += batchSize) {
		batches.push(narratorIds.slice(index, index + batchSize));
	}
	return batches;
}

export function limitNarratorSubscriptionIds(
	currentlySubscribed: ReadonlySet<string>,
	requestedIds: readonly string[],
	maxSubscriptions = NARRATOR_WS_MAX_SUBSCRIPTIONS_PER_CONNECTION,
): { accepted: string[]; dropped: string[] } {
	const accepted: string[] = [];
	const dropped: string[] = [];
	const seen = new Set<string>();
	let uniqueCount = currentlySubscribed.size;
	for (const narratorId of requestedIds) {
		if (seen.has(narratorId)) continue;
		seen.add(narratorId);
		if (currentlySubscribed.has(narratorId)) {
			accepted.push(narratorId);
			continue;
		}
		if (uniqueCount < maxSubscriptions) {
			accepted.push(narratorId);
			uniqueCount++;
		} else {
			dropped.push(narratorId);
		}
	}
	return { accepted, dropped };
}

/** Persisted history events advance the live-event epoch before any listener runs. */
const REALTIME_HISTORY_EVENT_TYPES = new Set([
	"reasoning_translation_patch",
	"message",
	"user_message",
	"catch_up",
	"messages_deleted",
	"message_updated",
	"tool_started",
	"tool_completed",
	"tool_long_running",
	"timeout_updated",
	"permission_request",
	"permission_resolved",
	"danger_reflection_started",
	"danger_reflection_resolved",
	"danger_reflection_stopped",
	"plan_reflection_started",
	"plan_reflection_resolved",
	"plan_reflection_stopped",
	"task_reflection_started",
	"task_reflection_resolved",
	"task_reflection_stopped",
	"question_reflection_started",
	"question_reflection_resolved",
	"question_reflection_stopped",
	"compact_done",
	"compact_failed",
	"segment_compact_hide",
	"full_reload",
]);

/** Legacy hints only. A checkpoint + final frame need not represent two writes. */
const MESSAGE_VERSION_EVENT_TYPES = new Set([
	"message",
	"user_message",
	"tool_completed",
	"messages_deleted",
	"message_updated",
]);

/** Events that can change top-level manifest coordinates, not just live card fields. */
const STRUCTURAL_HISTORY_EVENT_TYPES = new Set([
	"message",
	"user_message",
	"catch_up",
	"messages_deleted",
	"compact_done",
	"compact_failed",
	"segment_compact_hide",
	"full_reload",
]);

export type NarratorForegroundSocketState = "missing" | "connecting" | "open" | "closed";
export type NarratorForegroundRecoveryAction = "none" | "reconnect" | "sync";

export interface NarratorForegroundRecoveryCoalescer {
	schedule(callback: () => void): boolean;
	cancel(): void;
}

export function createNarratorForegroundRecoveryCoalescer(
	delayMs = FOREGROUND_RECOVERY_COALESCE_MS,
): NarratorForegroundRecoveryCoalescer {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return {
		schedule(callback) {
			if (timer !== undefined) return false;
			timer = setTimeout(() => {
				timer = undefined;
				callback();
			}, delayMs);
			return true;
		},
		cancel() {
			clearTimeout(timer);
			timer = undefined;
		},
	};
}

export function decideNarratorForegroundRecovery(opts: {
	hiddenElapsedMs: number;
	socketState: NarratorForegroundSocketState;
	/**
	 * The browser told us it discarded this page's connections (restored from the
	 * back/forward cache, or resumed from a freeze).
	 *
	 * This outranks every other input on purpose. `hiddenElapsedMs` can be 0
	 * because bfcache/freeze need not be preceded by a `visibilitychange`, and
	 * `socketState` can still read `"open"` for a socket the browser already
	 * killed — trusting either would answer `"sync"` and push a `sync_check` into
	 * a dead socket.
	 */
	socketDiscarded?: boolean;
}): NarratorForegroundRecoveryAction {
	if (opts.socketDiscarded) return "reconnect";
	// A pending handshake is left to `HandshakeDeadline`, which has just judged it again.
	// Replacing it here could kill one that is about to finish.
	if (opts.socketState === "connecting") return "none";
	if (opts.hiddenElapsedMs >= VISIBILITY_RECONNECT_THRESHOLD_MS) return "reconnect";
	// With no socket a retry is usually pending, up to 30s away. Someone is looking now.
	return opts.socketState === "open" ? "sync" : "reconnect";
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

// ── Share-auth mode ─────────────────────────────────────────────────────────
// The anonymous public-share page rides THIS manager (same /ws/narrator channel,
// same event fan-out) but authenticates with the share credential instead of the
// session token. The mode is process-wide and deliberately trivial: the public
// route never mounts the authenticated shell, so the two modes never coexist.
let shareAuth: { shareId: string; token: string } | null = null;

/**
 * Switch the manager's credential to a public share (or back to the session token
 * with `null`). Reconnects so the socket re-opens under the new credential.
 */
export function setNarratorWSShareAuth(auth: { shareId: string; token: string } | null): void {
	const changed = shareAuth?.shareId !== auth?.shareId || shareAuth?.token !== auth?.token;
	shareAuth = auth;
	if (changed) narratorWSManager.reconnect();
}

export class NarratorWSManager {
	private ws: BusinessSocket | null = null;
	private handshake: HandshakeDeadline;
	private _connected = false;
	private _disconnected = false;
	private credentialIdentity = 0;
	private credentialIds = new Map<string, number>();
	private connectionCredentialIdentity: number | undefined;
	private connectionAuthGeneration: number | undefined;
	private unsubscribeTokenChange: (() => void) | undefined;
	private hasConnectedOnce = false;
	private networkOffline = false;
	private reconnectAttempts = 0;
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private pingTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
	private syncProbeTimer: ReturnType<typeof setTimeout> | undefined;
	private syncProbeRequestId: string | undefined;
	/**
	 * The previous connection went silent or the browser had it suspended, so requests sent
	 * over its siblings may never be answered either. Consumed when the next socket opens.
	 */
	private lostSilently = false;
	private foregroundRecovery: NarratorForegroundRecoveryCoalescer;
	private syncProbeTimeoutMs: number;
	private cancelled = false;

	/**
	 * Timings are injectable so tests can drive the recovery sequences without
	 * waiting out the real coalesce/probe windows.
	 */
	constructor(opts?: {
		foregroundCoalesceMs?: number;
		syncProbeTimeoutMs?: number;
		handshakes?: HandshakeHistory;
	}) {
		this.handshake = new HandshakeDeadline(
			opts?.handshakes ?? new HandshakeHistory(),
			"narrator",
			(misses) => this._abandonHandshake(misses),
		);
		this.foregroundRecovery = createNarratorForegroundRecoveryCoalescer(
			opts?.foregroundCoalesceMs ?? FOREGROUND_RECOVERY_COALESCE_MS,
		);
		this.syncProbeTimeoutMs = opts?.syncProbeTimeoutMs ?? SYNC_PROBE_TIMEOUT_MS;
	}

	// --- Subscription ref-counting ---
	// narratorId → Set of subscription handle IDs
	private narratorRefCounts = new Map<string, Set<number>>();
	private subscriptions = new Map<number, SubscriptionRecord>();
	private requestToSubscription = new Map<string, number>();
	private requestMessageVersionSnapshots = new Map<string, RequestMessageVersionSnapshot>();

	// --- Presence ref-counting ---
	// narratorId → Set of handle IDs that requested presence
	private presenceRefCounts = new Map<string, Set<number>>();

	/** roomId → handle ids watching it. Same ref-counting shape as presence. */
	private chatRoomRefCounts = new Map<string, Set<number>>();

	// --- Compound catch-up cursors for top-level + subagent child streams ---
	private catchUpCursors = new Map<string, CatchUpCursor>();
	/** Cursors retained across a last unsubscribe, but not yet proven to match this version lifecycle. */
	private legacyCatchUpCursors = new Set<string>();

	// --- Message version tracking for sync_check ---
	/** Optimistic current version: authoritative baseline plus realtime frames observed locally. */
	private messageVersions = new Map<string, number>();
	/** Last accepted server-authoritative version, used to reject genuinely stale responses. */
	private authoritativeMessageVersions = new Map<string, number>();
	/** Monotonic count of raw frames that optimistically advance messageVersion. */
	private messageVersionEpochs = new Map<string, number>();
	/** Monotonic epoch of persisted realtime events observed by this manager. */
	private realtimeEpochs = new Map<string, number>();
	/** Monotonic epoch of events that can change manifest coordinates. */
	private structuralEpochs = new Map<string, number>();
	/** Generation changes whenever a narrator enters a new reconcile window. */
	private reconcileGenerations = new Map<string, number>();
	/** Narrators whose chunk manifest is being reconciled; suppress stale sync checks. */
	private pendingMessageReconciles = new Set<string>();
	/** Catch-up coordinates received during a structural reconcile, committed atomically on success. */
	private stagedCatchUpStates = new Map<string, StagedCatchUpRecord>();

	// --- Listeners ---
	private nextId = 1;
	private listeners = new Map<number, ListenerEntry>();
	private statusEpoch: string | undefined;
	private liveStatusRevisions = new Map<string, number>();

	// --- Connection change callbacks ---
	private connectionChangeCallbacks = new Set<ConnectionChangeCallback>();
	private controlPlaneRecoveryCallbacks = new Set<() => void>();
	/** Receivers of binary frames (outline live sessions); text frames never reach them. */
	private binaryListeners = new Set<(bytes: Uint8Array) => void>();

	// --- Microtask dispatch batching ---
	// Non-latency-sensitive messages are queued and flushed in a single
	// microtask so that multiple WS frames arriving in the same event-loop
	// turn only trigger one round of listener callbacks.
	private pendingDispatchQueue: Record<string, unknown>[] = [];
	private dispatchScheduled = false;

	// -----------------------------------------------------------------------
	// ID allocation (for presence handles etc.)
	// -----------------------------------------------------------------------

	/** Allocate a unique numeric ID (same counter as subscriptions/listeners). */
	allocateId(): number {
		return this.nextId++;
	}

	// -----------------------------------------------------------------------
	// Lifecycle
	// -----------------------------------------------------------------------

	connect(): void {
		if (this.ws) return; // already connected / connecting
		this.cancelled = false;
		this.unsubscribeTokenChange ??= onTokenChange(() => {
			if (!shareAuth) this.reconnect();
		});
		this._listenVisibility();
		this._listenNetwork();
		this.networkOffline = this._browserReportsOffline();
		this._doConnect();
	}

	disconnect(): void {
		this.handshake.stop();
		this.cancelled = true;
		this.unsubscribeTokenChange?.();
		this.unsubscribeTokenChange = undefined;
		this._unlistenVisibility();
		this._unlistenNetwork();
		clearTimeout(this.reconnectTimer);
		clearTimeout(this.pingTimeoutTimer);
		this._clearSyncProbe();
		this.foregroundRecovery.cancel();
		this.reconnectTimer = undefined;
		this.pingTimeoutTimer = undefined;
		this._socketDiscarded = false;
		this._clearStatusVersionState();
		this.pendingDispatchQueue = [];
		this.dispatchScheduled = false;
		removeWSStatus(WS_STATUS_ID);
		const ws = this.ws;
		this.ws = null;
		if (ws) {
			safeCloseWs(ws, (w) => {
				// Send unsubscribe + presence_leave for everything
				const allIds = [...this.narratorRefCounts.keys()];
				if (allIds.length) {
					for (const id of this.presenceRefCounts.keys()) {
						w.send(JSON.stringify({ type: "presence_leave", narratorId: id }));
					}
					for (const narratorIds of chunkNarratorIds(allIds)) {
						w.send(JSON.stringify({ type: "unsubscribe", narratorIds }));
					}
				}
			});
		}
		this._setConnected(false, false);
		this.hasConnectedOnce = false;
		this.networkOffline = false;
	}

	// -----------------------------------------------------------------------
	// Subscriptions (ref-counted)
	// -----------------------------------------------------------------------

	/**
	 * Subscribe to one or more narrator IDs. Returns a handle that MUST be
	 * passed to `unsubscribe()` when the consumer unmounts.
	 *
	 * A single messages subscription may seed its canonical catch-up cursor.
	 */
	subscribe(
		narratorIds: string[],
		opts?: {
			catchUpCursor?: CatchUpCursor;
			kind?: NarratorSubscriptionKind;
			initialMessageSnapshot?: NarratorMessageSnapshot;
			/** A hook without a document snapshot observes live frames only. */
			ownsMessageSnapshot?: () => boolean;
			/** Window documents verify via REST after a scoped streaming snapshot. */
			onHistoryRecovery?: HistoryRecoveryCallback;
		},
	): SubscriptionHandle {
		const id = this.nextId++;
		const kind = opts?.kind ?? "list";
		const { accepted, dropped } = limitNarratorSubscriptionIds(
			new Set(this.narratorRefCounts.keys()),
			narratorIds,
		);
		if (dropped.length > 0 && import.meta.env.DEV) {
			console.warn(
				`[NarratorWSManager] Dropped ${dropped.length} ${kind} subscription(s); unique limit is ${NARRATOR_WS_MAX_SUBSCRIPTIONS_PER_CONNECTION}`,
			);
		}
		const handle: SubscriptionHandle = { _id: id, _narratorIds: accepted, _kind: kind };
		const singleDocument = kind === "messages" && accepted.length === 1;
		const onHistoryRecovery = singleDocument ? opts?.onHistoryRecovery : undefined;
		const snapshot =
			singleDocument && !onHistoryRecovery ? opts?.initialMessageSnapshot : undefined;
		const record: SubscriptionRecord = {
			id,
			narratorIds: accepted,
			kind,
			activeRequestIds: new Set(),
			ownsMessageSnapshot: snapshot ? () => true : opts?.ownsMessageSnapshot,
			initialMessageSnapshot: snapshot && { ...snapshot },
			onHistoryRecovery,
		};
		this.subscriptions.set(id, record);

		for (const nId of accepted) {
			let refs = this.narratorRefCounts.get(nId);
			if (!refs) {
				refs = new Set();
				this.narratorRefCounts.set(nId, refs);
			}
			refs.add(id);
		}

		if (kind === "messages" && dropped.length && !accepted.length) {
			// A locally refused subscription still needs the REST-only retry path.
			opts?.onHistoryRecovery?.("begin");
		}
		if (onHistoryRecovery) {
			// Arm the document in the mounting effect, even when there is no socket yet.
			this._notifyHistoryRecovery(record, "begin");
		} else if (singleDocument && opts?.catchUpCursor && usesCatchUp(record)) {
			this.seedCatchUpCursor(accepted[0], opts.catchUpCursor);
		}

		// Send the request in a microtask so hooks can register their listener in the
		// same effect before request-scoped snapshots/catch-up frames can arrive.
		this._scheduleSubscribe(handle, accepted);

		return handle;
	}

	/**
	 * Release a subscription.  When the last subscriber for a narratorId is
	 * removed, an `unsubscribe` message is sent to the server.
	 */
	unsubscribe(handle: SubscriptionHandle): void {
		const removedIds: string[] = [];
		this._clearRequestsForHandle(handle._id);
		this.subscriptions.delete(handle._id);
		for (const nId of handle._narratorIds) {
			const refs = this.narratorRefCounts.get(nId);
			if (!refs) continue;
			refs.delete(handle._id);
			if (refs.size === 0) {
				this.narratorRefCounts.delete(nId);
				this._clearMessageVersionState(nId);
				this._clearNarratorStatusVersions(nId);
				if (this.catchUpCursors.has(nId)) this.legacyCatchUpCursors.add(nId);
				this.realtimeEpochs.delete(nId);
				this.structuralEpochs.delete(nId);
				this.reconcileGenerations.delete(nId);
				this.pendingMessageReconciles.delete(nId);
				this.stagedCatchUpStates.delete(nId);
				// Keep the catch-up cursor so that re-subscribe (page navigation back)
				// can still trigger server-side catch-up. The map is bounded by
				// _trimCatchUpState so it never grows unbounded.
				removedIds.push(nId);
			}
		}
		if (removedIds.length && this.ws?.readyState === 1) {
			for (const narratorIds of chunkNarratorIds(removedIds)) {
				this.ws.send(JSON.stringify({ type: "unsubscribe", narratorIds }));
			}
		}
		if (handle._kind !== "activity") this._downgradeToActivity(handle._narratorIds);
	}

	/** Whether any non-`activity` handle still holds this narrator. */
	private _hasFullSubscription(narratorId: string): boolean {
		for (const handleId of this.narratorRefCounts.get(narratorId) ?? []) {
			if (this.subscriptions.get(handleId)?.kind !== "activity") return true;
		}
		return false;
	}

	/**
	 * After a full handle let go, narrators still held only by `activity` handles
	 * fall back to the activity stream (the server keeps the last level it was told).
	 */
	private _downgradeToActivity(narratorIds: string[]): void {
		for (const narratorId of narratorIds) {
			const refs = this.narratorRefCounts.get(narratorId);
			if (!refs?.size || this._hasFullSubscription(narratorId)) continue;
			const holder = [...refs][0];
			const record = holder == null ? undefined : this.subscriptions.get(holder);
			if (!record) continue;
			this._scheduleSubscribe(
				{ _id: record.id, _narratorIds: record.narratorIds, _kind: record.kind },
				[narratorId],
				{ downgrade: true },
			);
		}
	}

	/**
	 * Update the set of narrator IDs for an existing subscription handle.
	 * Sends incremental subscribe/unsubscribe for the diff.
	 */
	updateSubscription(handle: SubscriptionHandle, newNarratorIds: string[]): void {
		const desired = [...new Set(newNarratorIds)];
		const desiredSet = new Set(desired);
		const oldSet = new Set(handle._narratorIds);
		const toRemove = handle._narratorIds.filter((id) => !desiredSet.has(id));

		const actuallyRemoved: string[] = [];
		for (const narratorId of toRemove) {
			const refs = this.narratorRefCounts.get(narratorId);
			if (!refs) continue;
			refs.delete(handle._id);
			if (refs.size === 0) {
				this.narratorRefCounts.delete(narratorId);
				this._clearMessageVersionState(narratorId);
				this._clearNarratorStatusVersions(narratorId);
				if (this.catchUpCursors.has(narratorId)) this.legacyCatchUpCursors.add(narratorId);
				this.realtimeEpochs.delete(narratorId);
				this.structuralEpochs.delete(narratorId);
				this.reconcileGenerations.delete(narratorId);
				this.pendingMessageReconciles.delete(narratorId);
				this.stagedCatchUpStates.delete(narratorId);
				actuallyRemoved.push(narratorId);
			}
		}

		const kept = new Set(
			desired.filter((narratorId) => this.narratorRefCounts.get(narratorId)?.has(handle._id)),
		);
		const candidates = desired.filter((narratorId) => !oldSet.has(narratorId));
		const { accepted, dropped } = limitNarratorSubscriptionIds(
			new Set(this.narratorRefCounts.keys()),
			candidates,
		);
		if (dropped.length > 0 && import.meta.env.DEV) {
			console.warn(
				`[NarratorWSManager] Dropped ${dropped.length} ${handle._kind} subscription update(s); unique limit is ${NARRATOR_WS_MAX_SUBSCRIPTIONS_PER_CONNECTION}`,
			);
		}
		for (const narratorId of accepted) {
			let refs = this.narratorRefCounts.get(narratorId);
			if (!refs) {
				refs = new Set();
				this.narratorRefCounts.set(narratorId, refs);
			}
			refs.add(handle._id);
		}

		const acceptedNew = new Set(accepted);
		const acceptedNarratorIds = desired.filter(
			(narratorId) => kept.has(narratorId) || acceptedNew.has(narratorId),
		);
		handle._narratorIds = acceptedNarratorIds;
		const record = this.subscriptions.get(handle._id);
		if (record) record.narratorIds = acceptedNarratorIds;

		if (this.ws?.readyState === 1) {
			for (const narratorIds of chunkNarratorIds(actuallyRemoved)) {
				this.ws.send(JSON.stringify({ type: "unsubscribe", narratorIds }));
			}
			if (accepted.length) this._scheduleSubscribe(handle, accepted);
		}
		if (handle._kind !== "activity") this._downgradeToActivity(toRemove);
	}

	// -----------------------------------------------------------------------
	// Presence (ref-counted)
	// -----------------------------------------------------------------------

	joinPresence(narratorId: string, handleId: number): void {
		let refs = this.presenceRefCounts.get(narratorId);
		if (!refs) {
			refs = new Set();
			this.presenceRefCounts.set(narratorId, refs);
			// First joiner — send to server
			if (this.ws?.readyState === 1) {
				this.ws.send(JSON.stringify({ type: "presence_join", narratorId }));
			}
		}
		refs.add(handleId);
	}

	leavePresence(narratorId: string, handleId: number): void {
		const refs = this.presenceRefCounts.get(narratorId);
		if (!refs) return;
		refs.delete(handleId);
		if (refs.size === 0) {
			this.presenceRefCounts.delete(narratorId);
			if (this.ws?.readyState === 1) {
				this.ws.send(JSON.stringify({ type: "presence_leave", narratorId }));
			}
		}
	}

	// -----------------------------------------------------------------------
	// Chat rooms (ref-counted, same shape as presence)
	// -----------------------------------------------------------------------

	/**
	 * Subscribe this connection to a chat room's live messages.
	 *
	 * Ref-counted per room so several panels (the dock panel and the /messages
	 * page can both show the same narrator room) share one server subscription,
	 * and replayed on reconnect by `_restoreSubscriptions`.
	 */
	joinChatRoom(roomId: string, handleId: number, requestId?: string): void {
		let refs = this.chatRoomRefCounts.get(roomId);
		const first = !refs;
		if (!refs) {
			refs = new Set();
			this.chatRoomRefCounts.set(roomId, refs);
		}
		refs.add(handleId);
		// ACK requests re-authorize even when another visible reader owns a ref.
		if ((first || requestId) && this.ws?.readyState === 1) {
			this.ws.send(JSON.stringify({ type: "chat_subscribe", roomIds: [roomId], requestId }));
		}
	}

	leaveChatRoom(roomId: string, handleId: number): void {
		const refs = this.chatRoomRefCounts.get(roomId);
		if (!refs) return;
		refs.delete(handleId);
		if (refs.size === 0) {
			this.chatRoomRefCounts.delete(roomId);
			if (this.ws?.readyState === 1) {
				this.ws.send(JSON.stringify({ type: "chat_unsubscribe", roomIds: [roomId] }));
			}
		}
	}

	// -----------------------------------------------------------------------
	// Listeners
	// -----------------------------------------------------------------------

	addListener(opts: ListenerOptions, cb: MessageCallback): ListenerHandle {
		const id = this.nextId++;
		this.listeners.set(id, { id, opts, cb, statusRevisions: new Map() });
		return { _id: id };
	}

	removeListener(handle: ListenerHandle): void {
		this.listeners.delete(handle._id);
	}

	// -----------------------------------------------------------------------
	// Send arbitrary client message
	// -----------------------------------------------------------------------

	send(message: Record<string, unknown>): boolean {
		if (this.ws?.readyState !== 1) return false;
		this.ws.send(JSON.stringify(message));
		return true;
	}

	/** Send a binary frame (outline live sessions). False when the socket is not open. */
	sendBinary(bytes: Uint8Array): boolean {
		if (this.ws?.readyState !== 1) return false;
		this.ws.send(bytes as Uint8Array<ArrayBuffer>);
		return true;
	}

	/** Receive every binary frame of the socket. */
	addBinaryListener(listener: (bytes: Uint8Array) => void): () => void {
		this.binaryListeners.add(listener);
		return () => this.binaryListeners.delete(listener);
	}

	// -----------------------------------------------------------------------
	// Local (synthetic) frame injection — DEV/mock only
	// -----------------------------------------------------------------------

	/**
	 * Fan a synthetic frame out to listeners as if the server had sent it.
	 *
	 * Used ONLY by the temporary mock-stream panel
	 * (`components/narrator/mock/`), which replays scripted streaming output so
	 * the virtual list's measurement/animation work can be tuned without asking a
	 * real model for a turn.
	 *
	 * ⚠️ DELIBERATELY skips every piece of sync bookkeeping that
	 * `_dispatchImmediate` performs (`noteRealtimeEvent`, `bumpMessageVersion`,
	 * `noteStructuralEvent`). Mock content is never persisted, so counting it
	 * would leave the client's `messageVersion` ahead of the server's; the next
	 * `sync_check` would then answer with a `catch_up` or `full_reload` and
	 * disturb the REAL document. Mock frames are purely visual and disappear on
	 * reload.
	 *
	 * Delivery uses the same listener filter as real frames, so a mock frame
	 * reaches exactly the consumers a real one would.
	 */
	dispatchLocalFrame(data: Record<string, unknown>): void {
		const msgType = typeof data.type === "string" ? data.type : undefined;
		const narratorId = typeof data.narratorId === "string" ? data.narratorId : undefined;
		for (const entry of this.listeners.values()) {
			// No `subscriptionRequestId`: a synthetic frame is always a realtime
			// frame, never a response to a snapshot/catch-up request.
			if (!shouldDeliverToListener(entry.opts, msgType, narratorId, undefined, undefined)) {
				continue;
			}
			try {
				entry.cb(data);
			} catch {
				// listener error — ignore
			}
		}
	}

	// -----------------------------------------------------------------------
	// Last message ID tracking (for catch-up on reconnect)
	// -----------------------------------------------------------------------

	updateLastMessageId(narratorId: string, messageId: string): void {
		this.updateCatchUpCursor(narratorId, { parentLastMessageId: messageId });
	}

	/** Seed an initial REST-derived cursor without replacing live state from this lifecycle. */
	seedCatchUpCursor(narratorId: string, cursor: CatchUpCursor | undefined): boolean {
		if (!cursor) return false;
		const staged = this.stagedCatchUpStates.get(narratorId);
		if (staged?.realtime?.cursor || staged?.versioned?.cursor) return false;
		if (this.catchUpCursors.has(narratorId) && !this.legacyCatchUpCursors.has(narratorId)) {
			return false;
		}
		this._commitCatchUpCursor(narratorId, cursor);
		return true;
	}

	updateCatchUpCursor(narratorId: string, cursor: CatchUpCursor | undefined): void {
		if (!cursor) return;
		if (this.pendingMessageReconciles.has(narratorId)) {
			this.stageCatchUpState(narratorId, { cursor });
			return;
		}
		this._commitCatchUpCursor(narratorId, cursor);
	}

	/** Publish a catch-up cursor and version together when no structural gate is open. */
	updateCatchUpCoordinate(narratorId: string, incoming: StagedCatchUpState): void {
		if (this.pendingMessageReconciles.has(narratorId)) {
			this.stageCatchUpState(narratorId, incoming);
			return;
		}
		const cursor = incoming.cursor;
		if (
			incoming.messageVersion != null &&
			!this._commitAuthoritativeMessageVersion(narratorId, incoming.messageVersion)
		)
			return;
		if (cursor) this._commitCatchUpCursor(narratorId, cursor);
	}

	/** Stage the latest structural catch-up coordinates until manifest reconciliation succeeds. */
	stageCatchUpState(narratorId: string, incoming: StagedCatchUpState): void {
		if (
			incoming.messageVersion != null &&
			this._isStaleAuthoritativeVersion(narratorId, incoming.messageVersion)
		) {
			return;
		}
		if (!this.pendingMessageReconciles.has(narratorId)) {
			this.reconcileGenerations.set(
				narratorId,
				(this.reconcileGenerations.get(narratorId) ?? 0) + 1,
			);
			this.pendingMessageReconciles.add(narratorId);
		}

		const cursor = incoming.cursor ? normalizeCatchUpCursor(incoming.cursor) : undefined;
		if (!cursor && incoming.messageVersion == null) return;

		const coordinate: CatchUpCoordinate = {
			...(cursor ? { cursor } : {}),
			...(incoming.messageVersion != null ? { messageVersion: incoming.messageVersion } : {}),
			realtimeEpoch: incoming.realtimeEpoch ?? this.getRealtimeEpoch(narratorId),
			reconcileGeneration: this.reconcileGenerations.get(narratorId) ?? 0,
		};
		const record = this.stagedCatchUpStates.get(narratorId) ?? {};

		if (coordinate.messageVersion != null) {
			const previous = record.versioned;
			const previousVersion = previous?.messageVersion ?? Number.NEGATIVE_INFINITY;
			const isNewer =
				!previous ||
				coordinate.messageVersion > previousVersion ||
				(coordinate.messageVersion === previousVersion &&
					coordinate.realtimeEpoch >= previous.realtimeEpoch);
			if (isNewer) {
				// `sync_ok` is intentionally version-only. Keep the cursor from the
				// last versioned snapshot (including subagent childAnchors) instead of
				// replacing it with an empty coordinate and making the next sync fall
				// back to a full reload. An incoming cursor remains authoritative when
				// present; only the absent-cursor case inherits the previous anchor.
				const inheritedCursor = coordinate.cursor ?? previous?.cursor;
				record.versioned = {
					...previous,
					...coordinate,
					...(inheritedCursor ? { cursor: inheritedCursor } : {}),
				};
			}

			// A versioned catch-up carrying a newer cursor supersedes an older, unversioned
			// echo. Do not clear a newer realtime coordinate: it still needs the next
			// authoritative snapshot.
			if (
				record.realtime &&
				coordinate.cursor &&
				coordinate.messageVersion > (previous?.messageVersion ?? Number.NEGATIVE_INFINITY) &&
				coordinate.realtimeEpoch >= record.realtime.realtimeEpoch
			) {
				record.realtime = undefined;
			}
		} else {
			// A realtime cursor has no server version. Keep it in a separate coordinate so
			// it can never overwrite a versioned cursor while this reconcile is open.
			const previous = record.realtime;
			if (!previous || coordinate.realtimeEpoch >= previous.realtimeEpoch) {
				record.realtime = {
					...coordinate,
					cursor: coordinate.cursor ?? previous?.cursor,
				};
			}
		}

		this.stagedCatchUpStates.set(narratorId, record);
		this._trimCatchUpState();
	}

	/** Check whether a manifest response is still eligible to publish its coordinates. */
	canCommitMessageReconcile(
		narratorId: string,
		authoritativeVersion: number,
		token?: MessageReconcileToken,
	): boolean {
		if (!this.pendingMessageReconciles.has(narratorId)) return false;
		if (token && !this.isMessageReconcileTokenCurrent(narratorId, token)) return false;
		const staged = this.stagedCatchUpStates.get(narratorId);
		const committedVersion = this.authoritativeMessageVersions.get(narratorId);
		if (committedVersion != null && authoritativeVersion < committedVersion) return false;
		const versioned = staged?.versioned;
		if (versioned?.messageVersion != null && versioned.messageVersion > authoritativeVersion)
			return false;

		const realtime = staged?.realtime;
		if (!realtime) return true;
		const requestEpoch = token?.realtimeEpoch ?? this.getRealtimeEpoch(narratorId);
		const currentGeneration = this.reconcileGenerations.get(narratorId) ?? 0;
		if (realtime.reconcileGeneration >= currentGeneration) return false;
		if (realtime.realtimeEpoch > requestEpoch) return false;
		// If the authoritative snapshot has not advanced past the versioned coordinate,
		// an unversioned cursor cannot be attached to it. The next reconcile must fetch
		// the snapshot that includes that realtime event.
		if (
			versioned?.messageVersion != null &&
			versioned.messageVersion >= authoritativeVersion &&
			realtime.realtimeEpoch > versioned.realtimeEpoch
		)
			return false;
		if (!versioned && committedVersion != null && authoritativeVersion <= committedVersion)
			return false;
		return true;
	}

	/** Atomically publish staged coordinates and the manifest's authoritative version. */
	commitMessageReconcile(
		narratorId: string,
		authoritativeVersion: number,
		token?: MessageReconcileToken,
		fallbackCursor?: CatchUpCursor,
	): boolean {
		if (!this.canCommitMessageReconcile(narratorId, authoritativeVersion, token)) return false;
		const staged = this.stagedCatchUpStates.get(narratorId);
		const versioned = staged?.versioned;
		const realtime = staged?.realtime;
		const requestEpoch = token?.realtimeEpoch ?? this.getRealtimeEpoch(narratorId);
		let coordinate = versioned;

		// Once a subsequent reconcile starts after the realtime event, its authoritative
		// manifest version can safely pair with that separately staged cursor.
		if (
			realtime &&
			realtime.reconcileGeneration < (this.reconcileGenerations.get(narratorId) ?? 0) &&
			realtime.realtimeEpoch <= requestEpoch &&
			(!versioned?.cursor ||
				(versioned.messageVersion ?? Number.NEGATIVE_INFINITY) < authoritativeVersion) &&
			(!versioned || realtime.realtimeEpoch >= versioned.realtimeEpoch)
		) {
			coordinate = { ...realtime, messageVersion: authoritativeVersion };
		}

		const committedCursor = this.catchUpCursors.get(narratorId);
		const cursor =
			coordinate?.cursor ??
			(this.legacyCatchUpCursors.has(narratorId)
				? fallbackCursor
				: (committedCursor ?? fallbackCursor));
		if (!this._commitAuthoritativeMessageVersion(narratorId, authoritativeVersion)) return false;
		if (cursor) {
			this._commitCatchUpCursor(narratorId, cursor);
		} else if (this.legacyCatchUpCursors.delete(narratorId)) {
			// An authoritative empty snapshot must not retain an anchor from the
			// previous subscription lifecycle beside its new version.
			this.catchUpCursors.delete(narratorId);
		}
		this.stagedCatchUpStates.delete(narratorId);
		this.pendingMessageReconciles.delete(narratorId);
		return true;
	}

	/** Drop only committed sync anchors before falling back to a full manifest reload. */
	clearCommittedCatchUpAnchor(narratorId: string): void {
		this.catchUpCursors.delete(narratorId);
		this.legacyCatchUpCursors.delete(narratorId);
		this._clearMessageVersionState(narratorId);
	}

	private _clearMessageVersionState(narratorId: string): void {
		this.messageVersions.delete(narratorId);
		this.authoritativeMessageVersions.delete(narratorId);
		this.messageVersionEpochs.delete(narratorId);
	}

	clearCatchUpState(narratorId: string): void {
		this.clearCommittedCatchUpAnchor(narratorId);
		this.stagedCatchUpStates.delete(narratorId);
		this.pendingMessageReconciles.delete(narratorId);
		this.reconcileGenerations.set(narratorId, (this.reconcileGenerations.get(narratorId) ?? 0) + 1);
	}

	private _commitCatchUpCursor(narratorId: string, cursor: CatchUpCursor): void {
		const normalized = normalizeCatchUpCursor(cursor);
		this.catchUpCursors.delete(narratorId);
		this.catchUpCursors.set(narratorId, normalized);
		this.legacyCatchUpCursors.delete(narratorId);
		this._trimCatchUpState();
	}

	private _trimCatchUpState(): void {
		while (this.catchUpCursors.size > MAX_CATCH_UP_CURSORS) {
			const oldest = this.catchUpCursors.keys().next().value;
			if (oldest === undefined) break;
			this.catchUpCursors.delete(oldest);
			this.legacyCatchUpCursors.delete(oldest);
		}
		while (this.stagedCatchUpStates.size > MAX_CATCH_UP_CURSORS) {
			const oldest = this.stagedCatchUpStates.keys().next().value;
			if (oldest === undefined) break;
			this.stagedCatchUpStates.delete(oldest);
			this.pendingMessageReconciles.delete(oldest);
		}
	}

	private _clearRequestsForHandle(handleId: number): void {
		const record = this.subscriptions.get(handleId);
		for (const requestId of record?.activeRequestIds ?? []) {
			this.requestToSubscription.delete(requestId);
			this.requestMessageVersionSnapshots.delete(requestId);
		}
		record?.activeRequestIds.clear();
		clearTimeout(record?.historyTimer);
	}

	private _registerRequest(handle: SubscriptionHandle): string | undefined {
		if (handle._kind === "list") return undefined;
		const record = this.subscriptions.get(handle._id);
		if (!record) return undefined;
		this._clearRequestsForHandle(handle._id);
		const requestId = `${handle._kind}-${handle._id}-${Date.now()}-${this.nextId++}`;
		record.activeRequestIds.add(requestId);
		this.requestToSubscription.set(requestId, handle._id);
		if (record.onHistoryRecovery) {
			const socket = this.ws;
			// A healthy sibling can keep delivering heartbeats while this document
			// never received a subscription barrier. Retire the exact stuck request.
			record.historyTimer = setTimeout(() => {
				if (
					this.cancelled ||
					this.ws !== socket ||
					!record.activeRequestIds.has(requestId) ||
					record.historyReady !== false
				)
					return;
				this.reconnect();
			}, 15_000);
		}
		if (!usesCatchUp(record)) return requestId;
		this.requestMessageVersionSnapshots.set(requestId, {
			messageVersionEpochs: new Map(
				record.narratorIds.map((narratorId) => [
					narratorId,
					this.messageVersionEpochs.get(narratorId) ?? 0,
				]),
			),
		});
		return requestId;
	}

	noteMessage(narratorId: string, message: MinimalTreeMessage | undefined): void {
		if (!message || typeof message.id !== "string") return;
		const staged = this.stagedCatchUpStates.get(narratorId);
		let cursor =
			staged?.realtime?.cursor ??
			staged?.versioned?.cursor ??
			this.catchUpCursors.get(narratorId) ??
			{};
		if (typeof message.parentToolUseId === "string" && message.parentToolUseId) {
			cursor = upsertChildAnchor(cursor, {
				parentToolUseId: message.parentToolUseId,
				narratorId: typeof message.narratorId === "string" ? message.narratorId : undefined,
				lastMessageId: message.id,
			});
		} else {
			cursor = { ...cursor, parentLastMessageId: message.id };
			for (const toolUseId of extractToolUseIds(message)) {
				cursor = upsertChildAnchor(cursor, { parentToolUseId: toolUseId });
			}
		}
		this.updateCatchUpCursor(narratorId, cursor);
	}

	/** Keep a bounded activity-only anchor for a loaded parent SubagentCard. */
	noteSubagentActivityAnchor(
		narratorId: string,
		parentToolUseId: string,
		subagentNarratorId?: string,
	): void {
		if (!parentToolUseId) return;
		const staged = this.stagedCatchUpStates.get(narratorId);
		const cursor =
			staged?.realtime?.cursor ??
			staged?.versioned?.cursor ??
			this.catchUpCursors.get(narratorId) ??
			{};
		this.updateCatchUpCursor(
			narratorId,
			upsertChildAnchor(cursor, {
				parentToolUseId,
				narratorId: subagentNarratorId,
			}),
		);
	}

	// -----------------------------------------------------------------------
	// Message version tracking (for sync_check)
	// -----------------------------------------------------------------------

	/** Record one persisted realtime event before its consumer runs. */
	noteRealtimeEvent(narratorId: string): number {
		const epoch = (this.realtimeEpochs.get(narratorId) ?? 0) + 1;
		this.realtimeEpochs.set(narratorId, epoch);
		return epoch;
	}

	getRealtimeEpoch(narratorId: string): number {
		return this.realtimeEpochs.get(narratorId) ?? 0;
	}

	/** Record one event that can invalidate manifest coordinates. */
	noteStructuralEvent(narratorId: string): number {
		const epoch = (this.structuralEpochs.get(narratorId) ?? 0) + 1;
		this.structuralEpochs.set(narratorId, epoch);
		return epoch;
	}

	getStructuralEpoch(narratorId: string): number {
		return this.structuralEpochs.get(narratorId) ?? 0;
	}

	getMessageVersion(narratorId: string): number | undefined {
		return this.messageVersions.get(narratorId);
	}

	updateMessageVersion(
		narratorId: string,
		version: number,
		options?: { requestId?: string; preserveOptimisticCurrent?: boolean },
	): void {
		if (this._isStaleAuthoritativeVersion(narratorId, version)) return;
		const requestEpoch = options?.requestId
			? this.requestMessageVersionSnapshots
					.get(options.requestId)
					?.messageVersionEpochs.get(narratorId)
			: undefined;
		const crossedPersistedFrame =
			requestEpoch != null && (this.messageVersionEpochs.get(narratorId) ?? 0) > requestEpoch;
		const preserveOptimisticCurrent =
			options?.preserveOptimisticCurrent === true || crossedPersistedFrame;
		if (this.pendingMessageReconciles.has(narratorId) && !preserveOptimisticCurrent) {
			this.stageCatchUpState(narratorId, { messageVersion: version });
			return;
		}
		this._commitAuthoritativeMessageVersion(narratorId, version, {
			preserveOptimisticCurrent,
		});
	}

	private _isStaleAuthoritativeVersion(narratorId: string, version: number): boolean {
		const authoritative = this.authoritativeMessageVersions.get(narratorId);
		return authoritative != null && version < authoritative;
	}

	private _commitAuthoritativeMessageVersion(
		narratorId: string,
		version: number,
		options?: { preserveOptimisticCurrent?: boolean },
	): boolean {
		if (this._isStaleAuthoritativeVersion(narratorId, version)) return false;
		this.authoritativeMessageVersions.set(narratorId, version);
		const current = this.messageVersions.get(narratorId);
		// A request response that crossed a newer persisted frame is still useful as
		// an authoritative floor, but must not erase the optimistic frame already seen.
		if (!options?.preserveOptimisticCurrent || current == null || version >= current) {
			this.messageVersions.set(narratorId, version);
		}
		return true;
	}

	markMessageReconcilePending(
		narratorId: string,
		options?: { restart?: boolean },
	): MessageReconcileToken {
		// Preserve idempotent marking for callers that only need the gate. A request
		// restart explicitly advances the generation so staged realtime coordinates
		// participate in the next snapshot instead of the current one.
		if (!this.pendingMessageReconciles.has(narratorId) || options?.restart) {
			this.reconcileGenerations.set(
				narratorId,
				(this.reconcileGenerations.get(narratorId) ?? 0) + 1,
			);
		}
		this.pendingMessageReconciles.add(narratorId);
		return this.getMessageReconcileToken(narratorId);
	}

	getMessageReconcileToken(narratorId: string): MessageReconcileToken {
		return {
			generation: this.reconcileGenerations.get(narratorId) ?? 0,
			structuralEpoch: this.getStructuralEpoch(narratorId),
			realtimeEpoch: this.getRealtimeEpoch(narratorId),
		};
	}

	isMessageReconcileTokenCurrent(narratorId: string, token: MessageReconcileToken): boolean {
		if (!this.pendingMessageReconciles.has(narratorId)) return false;
		const current = this.getMessageReconcileToken(narratorId);
		return (
			current.generation === token.generation && current.structuralEpoch === token.structuralEpoch
		);
	}

	clearMessageReconcilePending(narratorId: string): void {
		this.pendingMessageReconciles.delete(narratorId);
		this.stagedCatchUpStates.delete(narratorId);
		this.reconcileGenerations.set(narratorId, (this.reconcileGenerations.get(narratorId) ?? 0) + 1);
	}

	isMessageReconcilePending(narratorId: string): boolean {
		return this.pendingMessageReconciles.has(narratorId);
	}

	/**
	 * Optimistically increment the current version for one raw persisted-history frame.
	 *
	 * This runs once in the manager before listener fan-out. The counter remains only a
	 * best-effort sync hint; accepted server-authoritative responses may correct it in either
	 * direction, while the separate authoritative baseline rejects genuinely older responses.
	 */
	bumpMessageVersion(narratorId: string): void {
		const current = this.messageVersions.get(narratorId) ?? 0;
		this.messageVersions.set(narratorId, current + 1);
		this.messageVersionEpochs.set(narratorId, (this.messageVersionEpochs.get(narratorId) ?? 0) + 1);
	}

	private _notifyHistoryRecovery(record: SubscriptionRecord, phase: HistoryRecoveryPhase): void {
		try {
			record.onHistoryRecovery?.(phase);
		} catch (error) {
			// A single failing panel must not interrupt restoration of the shared socket.
			console.error(
				`[NarratorWS] History recovery ${phase} failed for ${record.narratorIds[0]}`,
				error,
			);
		}
	}

	private _recheckWindow(record: SubscriptionRecord, phase: "ready" | "recheck"): void {
		// Until the subscribe barrier arrives its upcoming verification covers this check.
		if (!record.historyReady || this.ws?.readyState !== 1) return;
		// Do not restart the subscription generation for coalescible REST retries.
		this._notifyHistoryRecovery(record, phase);
	}

	/**
	 * Recheck every ready window locally. Only a legacy history owner needs a
	 * sync_check frame; a local REST check must not arm the WS liveness timeout.
	 * Returns whether a frame was actually written to the socket.
	 *
	 * `framesLost`: a frame is known to have been dropped, so nothing read earlier under
	 * this subscription may be trusted.
	 */
	checkSync(narratorId: string, framesLost = false): boolean {
		if (this.ws?.readyState !== 1) return false;
		let handle: SubscriptionRecord | undefined;
		let hasWindow = false;
		for (const id of this.narratorRefCounts.get(narratorId) ?? []) {
			const record = this.subscriptions.get(id);
			if (!record) continue;
			if (record.onHistoryRecovery) {
				hasWindow = true;
				this._recheckWindow(record, framesLost ? "ready" : "recheck");
			} else if (usesCatchUp(record) && !handle?.ownsMessageSnapshot) {
				// Prefer a snapshot owner over the first manual handle.
				if (!handle || record.ownsMessageSnapshot) handle = record;
			}
		}
		if (!handle || hasWindow || this.pendingMessageReconciles.has(narratorId)) return false;
		const version = this.messageVersions.get(narratorId) ?? 0;
		const cursor = this.catchUpCursors.get(narratorId);
		const requestId = this._registerRequest({
			_id: handle.id,
			_narratorIds: handle.narratorIds,
			_kind: handle.kind,
		});
		const msg: Record<string, unknown> = {
			type: "sync_check",
			narratorId,
			version,
			kind: "messages",
			...(requestId ? { requestId } : {}),
		};
		if (cursor) msg.catchUpCursor = cursor;
		this.ws.send(JSON.stringify(msg));
		return true;
	}

	/**
	 * Send sync_check for all currently subscribed narrators.
	 * Called on window focus to detect any missed messages.
	 *
	 * Returns how many checks were sent, so a caller can distinguish "nothing to
	 * ask" from "asked and waiting" before arming a liveness timeout.
	 */
	checkAllSubscribedSync(): number {
		if (this.ws?.readyState !== 1) return 0;
		const ids = new Set<string>();
		for (const record of this.subscriptions.values()) {
			if (record.kind !== "messages") continue;
			for (const narratorId of record.narratorIds) ids.add(narratorId);
		}
		let sent = 0;
		for (const narratorId of ids) {
			if (this.checkSync(narratorId)) sent++;
		}
		return sent;
	}

	// -----------------------------------------------------------------------
	// Connection state
	// -----------------------------------------------------------------------

	get connected(): boolean {
		return this._connected;
	}

	get disconnected(): boolean {
		return this._disconnected;
	}

	onConnectionChange(cb: ConnectionChangeCallback): () => void {
		this.connectionChangeCallbacks.add(cb);
		return () => this.connectionChangeCallbacks.delete(cb);
	}

	/**
	 * Reconcile small HTTP control-plane snapshots after a coalesced foreground
	 * recovery that kept the live socket. Reconnects use onConnectionChange;
	 * ordinary frames and heartbeat traffic never trigger this signal.
	 */
	onControlPlaneRecovery(callback: () => void): () => void {
		this.controlPlaneRecoveryCallbacks.add(callback);
		return () => this.controlPlaneRecoveryCallbacks.delete(callback);
	}

	/** Read-only gate for lightweight list snapshots; they must not advance detail watermarks. */
	isStatusVersionStale(narratorId: string, data: Record<string, unknown>): boolean {
		const version = readStatusVersion(data);
		if (!version) return false; // Compatibility with older servers/sparse producers.
		return (
			(this.statusEpoch !== undefined && version.statusEpoch !== this.statusEpoch) ||
			version.statusRevision < (this.liveStatusRevisions.get(narratorId) ?? -1)
		);
	}

	private _clearStatusVersionState(): void {
		this.statusEpoch = undefined;
		this.liveStatusRevisions.clear();
		for (const entry of this.listeners.values()) entry.statusRevisions.clear();
	}

	private _clearNarratorStatusVersions(narratorId: string): void {
		this.liveStatusRevisions.delete(narratorId);
		for (const entry of this.listeners.values()) entry.statusRevisions.delete(narratorId);
	}

	/** Opaque credential identity: equal credential values reuse the same private identity. */
	getCredentialIdentity(): number | undefined {
		const token = getToken();
		const credentialKey = shareAuth
			? `share:${shareAuth.shareId}:${shareAuth.token}`
			: token
				? `token:${token}`
				: undefined;
		if (!credentialKey) return undefined;
		let identity = this.credentialIds.get(credentialKey);
		if (identity === undefined) {
			identity = ++this.credentialIdentity;
			this.credentialIds.set(credentialKey, identity);
		}
		return identity;
	}
	onCredentialChange(callback: () => void): () => void {
		return onTokenChange(() => callback());
	}
	getConnectionCredentialIdentity(): number | undefined {
		return this._connected ? this.connectionCredentialIdentity : undefined;
	}
	getConnectionAuthGeneration(): number | undefined {
		return this._connected && this.ws ? this.connectionAuthGeneration : undefined;
	}
	/**
	 * Force a reconnect (token change, network back, foreground recovery).
	 *
	 * `manual` is the user's own request (the connection banner's button, or coming back to
	 * the tab): it opens a socket even when the browser claims to be offline. `navigator.onLine` is only a
	 * hint, and some webviews and network setups report `false` while the server is
	 * reachable; honouring it here made the button do nothing at all.
	 */
	reconnect(opts?: { manual?: boolean }): void {
		this.pendingDispatchQueue = [];
		this.handshake.stop();
		clearTimeout(this.reconnectTimer);
		clearTimeout(this.pingTimeoutTimer);
		this._clearSyncProbe();
		this.foregroundRecovery.cancel();
		this.reconnectTimer = undefined;
		this.pingTimeoutTimer = undefined;
		const ws = this.ws;
		this.ws = null;
		if (ws) {
			safeCloseWs(ws);
		}
		// Notify listeners that we're disconnected so reconnect-aware effects
		// (e.g. getPendingPermissions, invalidateQueries) fire when the new
		// connection opens.  Without this, _connected stays true and the
		// onopen _setConnected(true) is a no-op (no change → no notification).
		if (this._connected) {
			this._setConnected(false, false);
		}
		this.reconnectAttempts = 0;
		// A manual/foreground reconnect should recover even if an earlier offline
		// event was observed but its matching online event was missed.
		this.networkOffline = opts?.manual ? false : this._browserReportsOffline();
		this._doConnect(opts?.manual === true);
	}

	// -----------------------------------------------------------------------
	// Internal
	// -----------------------------------------------------------------------

	private _doConnect(ignoreOffline = false): void {
		if (this.cancelled) return;
		this.reconnectTimer = undefined;
		this._clearSyncProbe();
		// An error may have left the old socket without a close event. Retire it only
		// when the fallback reconnect actually wins, so close-code handling still has
		// priority when the browser delivers onclose in time.
		const staleWs = this.ws;
		this.handshake.stop();
		if (staleWs) {
			this.ws = null;
			safeCloseWs(staleWs);
		}
		if (!ignoreOffline && this._isNetworkOffline()) {
			this.networkOffline = true;
			this._setConnected(false, false, true);
			// Do not rely solely on the browser's `online` event. Some browsers and
			// embedded webviews miss that event after a transient network outage, which
			// would otherwise strand the manager forever with no socket or timer.
			this._scheduleReconnect();
			return;
		}

		const token = getToken();
		if (!token && !shareAuth) {
			// No token yet — retry after a short delay
			this.reconnectTimer = setTimeout(() => {
				this.reconnectTimer = undefined;
				this._doConnect();
			}, 1000);
			return;
		}

		// Share-auth mode connects with the public credential instead of the JWT
		// (server/ws verifies it at the upgrade boundary, scoped at subscribe time).
		// The JWT branch only runs when `token` is present (the guard above).
		const tokenQuery = shareAuth
			? `share=${encodeURIComponent(shareAuth.shareId)}&token=${encodeURIComponent(shareAuth.token)}`
			: `token=${encodeURIComponent(token ?? "")}`;
		this.connectionCredentialIdentity = this.getCredentialIdentity();
		const authGeneration = shareAuth ? undefined : getAuthSnapshot().generation;
		this.connectionAuthGeneration = authGeneration;
		const isCurrentAuth = () =>
			authGeneration === undefined || authGeneration === getAuthSnapshot().generation;
		const ws = businessTransport.openSocket("/ws/narrator", tokenQuery);
		// Binary frames (outline live sessions) arrive as bytes, not Blobs.
		ws.binaryType = "arraybuffer";
		this.ws = ws;
		this.handshake.start();

		ws.onopen = () => {
			if (this.cancelled || this.ws !== ws || !isCurrentAuth()) {
				ws.close();
				return;
			}
			this.handshake.opened();
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = undefined;
			const isReconnect = this.hasConnectedOnce || this.reconnectAttempts > 0;
			// Epochs belong to this socket's server process. Never replay queued
			// frames from the previous connection after adopting a new epoch.
			this.pendingDispatchQueue = [];
			this._clearStatusVersionState();
			this.hasConnectedOnce = true;
			this.reconnectAttempts = 0;
			this._resetPingTimeout();
			trackReads();
			if (this.lostSilently) {
				this.lostSilently = false;
				// Before anyone hears about the connection and queues behind stalled requests.
				retryStalledReads();
			}
			// Restore subscriptions before announcing the connection. Consumers such as
			// RecentTabs use the reconnect callback to reconcile REST state; sending the
			// subscribe frames first prevents that reconciliation from racing the first
			// request-scoped snapshot after a reconnect.
			this._restoreSubscriptions();
			this._setConnected(true, isReconnect);
		};

		ws.onmessage = (event) => {
			if (this.cancelled || this.ws !== ws || !isCurrentAuth()) return;
			// Any inbound frame proves the socket still delivers, including a
			// heartbeat `ping` on an otherwise idle narrator.
			this._clearSyncProbe();
			if (typeof event.data !== "string") {
				const bytes = new Uint8Array(event.data as ArrayBuffer);
				for (const listener of this.binaryListeners) {
					try {
						listener(bytes);
					} catch (error) {
						console.error("[NarratorWS] binary listener error", error);
					}
				}
				return;
			}
			try {
				const data = JSON.parse(event.data);
				if (data.type === "ping") {
					ws.send(JSON.stringify({ type: "pong" }));
					this._resetPingTimeout();
					return;
				}
				// The answer to `_probeReadyWindow`; it is not addressed to any window.
				if (data.subscriptionRequestId && data.subscriptionRequestId === this.syncProbeRequestId)
					return;
				// Global events that aren't narrator-scoped — dispatch as DOM events
				if (data.type === "summary_model_unavailable") {
					window.dispatchEvent(
						new CustomEvent("narrafork:summary-model-unavailable", {
							detail: { model: data.model, error: data.error },
						}),
					);
					return;
				}
				if (data.type === "summary_model_error") {
					window.dispatchEvent(
						new CustomEvent("narrafork:summary-model-error", {
							detail: { model: data.model, error: data.error },
						}),
					);
					return;
				}
				// Startup recovery found narrators pinned to an unusable model. Only the
				// summary travels over WS; the full list is fetched on demand.
				if (data.type === "broken_model_narrators_detected") {
					window.dispatchEvent(
						new CustomEvent("narrafork:broken-model-narrators", {
							detail: {
								totalBroken: data.totalBroken,
								totalSuspect: data.totalSuspect,
								providerPrefixes: data.providerPrefixes,
								truncated: data.truncated,
							},
						}),
					);
					return;
				}
				if (data.type === "provider_baseurl_fix_suggested") {
					window.dispatchEvent(
						new CustomEvent("narrafork:provider-baseurl-fix", {
							detail: {
								providerId: data.providerId,
								providerPrefix: data.providerPrefix,
								providerName: data.providerName,
								currentBaseUrl: data.currentBaseUrl,
								suggestedBaseUrl: data.suggestedBaseUrl,
							},
						}),
					);
					return;
				}
				// Plugin lifecycle events pushed by the host: new pending permission
				// requests, approvals/denials, and contribution catalog changes. The
				// plugin management panel listens for these to invalidate its queries.
				if (
					data.type === "plugin:permission_request" ||
					data.type === "plugin:permission_resolved" ||
					data.type === "plugin:contributions_changed"
				) {
					window.dispatchEvent(
						new CustomEvent("narrafork:plugin-event", {
							detail: {
								type: data.type,
								pluginId: typeof data.pluginId === "string" ? data.pluginId : undefined,
								requestId: typeof data.requestId === "string" ? data.requestId : undefined,
								capability: typeof data.capability === "string" ? data.capability : undefined,
								status: typeof data.status === "string" ? data.status : undefined,
								source: typeof data.source === "string" ? data.source : undefined,
							},
						}),
					);
					return;
				}
				// The shared NUG availability poller refreshed a provider's model list
				// (a suspended narrator is waiting for recovery). Signal model pickers
				// to re-fetch so the available/unavailable state updates live.
				if (data.type === "nug_model_availability_changed") {
					window.dispatchEvent(
						new CustomEvent("narrafork:nug-model-availability-changed", {
							detail: { providerId: data.providerId },
						}),
					);
					return;
				}
				dispatchTokenDanceRecovery(data);
				// Block-keyed (v2) frames reach listeners as the v1 frames they stand for.
				for (const frame of decodeBlockFrame(data)) this._dispatch(frame);
			} catch {
				if (import.meta.env.DEV) {
					console.warn("[NarratorWSManager] Failed to parse WS message");
				}
			}
		};

		ws.onclose = (ev) => {
			if (this.cancelled || this.ws !== ws) return;
			this.handshake.stop();
			this.ws = null;
			clearTimeout(this.pingTimeoutTimer);
			this.pingTimeoutTimer = undefined;
			this._clearSyncProbe();
			this._setConnected(
				false,
				false,
				ev.code === SERVER_SHUTDOWN_CLOSE_CODE ? true : this._disconnected,
			);
			// 1001 = Going Away — the server closed gracefully (shutdown / restart).
			// A restart is by far the common case (auto-update, manual restart, crash
			// supervisor), and it is usually back within seconds, so run a fresh
			// backoff cycle instead of stranding the client until a visibility or
			// network event happens to fire.
			// 4001 = the session this socket was opened with ended. Retry immediately
			// with whatever is in localStorage: after a re-login that is the new token,
			// otherwise the upgrade fails and the app falls back to its login flow.
			if (
				ev.code === SESSION_EXPIRED_CLOSE_CODE ||
				ev.code === SERVER_SHUTDOWN_CLOSE_CODE ||
				(ev.code === 1000 && ev.reason === "heartbeat timeout")
			) {
				clearTimeout(this.reconnectTimer);
				this.reconnectTimer = undefined;
				this.reconnectAttempts = 0;
			}
			this._scheduleReconnect();
		};

		ws.onerror = () => {
			// Browsers normally deliver close after error, but a half-open proxy can
			// omit it. Keep onclose attached so a meaningful close code is still used;
			// _doConnect closes this failed socket if the fallback timer wins first.
			if (this.cancelled || this.ws !== ws) return;
			clearTimeout(this.pingTimeoutTimer);
			this.pingTimeoutTimer = undefined;
			this._clearSyncProbe();
			this._setConnected(false, false, true);
			this._scheduleReconnect();
		};
	}

	private _scheduleReconnect(): void {
		if (this.cancelled || this.reconnectTimer !== undefined) return;
		if (this._isNetworkOffline()) {
			this.networkOffline = true;
			this._setConnected(false, false, true);
			// Keep a capped probe running even when `online` is missed. The next
			// attempt will re-check navigator state before opening a socket.
		}
		if (this.reconnectAttempts >= DISCONNECTED_THRESHOLD && !this._disconnected) {
			this._setConnected(false, false, true);
		}
		// Never give up for good. The delay simply saturates at the 30s cap, so a
		// long server outage (large update, maintenance, a machine that wakes after
		// the client) still recovers on its own. A capped-interval probe is cheap;
		// a silently dead message stream that needs a manual reconnect is not.
		const delay = Math.min(
			RECONNECT_BASE_DELAY_MS * 2 ** this.reconnectAttempts,
			RECONNECT_MAX_DELAY_MS,
		);
		this.reconnectAttempts++;
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined;
			// Re-check the browser instead of trusting the flag an earlier `offline`
			// event left behind. When the matching `online` event is missed, the
			// sticky flag kept every probe from opening a socket, so the manager never
			// recovered by itself and the banner stayed up.
			if (!this._browserReportsOffline()) this.networkOffline = false;
			this._doConnect();
		}, delay);
	}

	private _resetPingTimeout(): void {
		clearTimeout(this.pingTimeoutTimer);
		this.pingTimeoutTimer = setTimeout(() => {
			const ws = this.ws;
			if (!this.cancelled && ws?.readyState === 1) {
				// Do not wait for browsers to deliver `close` for a half-open socket.
				// Detach it and schedule the next connection ourselves; otherwise a stale
				// OPEN socket can leave the entire application without a retry trigger.
				this.ws = null;
				this.lostSilently = true;
				this.pingTimeoutTimer = undefined;
				this._setConnected(false, false, true);
				safeCloseWs(ws);
				this._scheduleReconnect();
			}
		}, CLIENT_PING_TIMEOUT_MS);
	}

	private _abandonHandshake(misses: number | undefined): void {
		const ws = this.ws;
		if (this.cancelled || ws?.readyState !== 0) return;
		this.ws = null;
		this.lostSilently = true;
		abandonHandshake(ws);
		// One miss after coming back is routine (the network wakes up later than the tab);
		// a second one is an outage worth the banner.
		if (misses === undefined || misses > 1) this._setConnected(false, false, true);
		if (misses === undefined) this._scheduleReconnect();
		else this._doConnect();
	}

	private _setConnected(
		connected: boolean,
		isReconnect: boolean,
		disconnected = connected ? false : this._disconnected,
	): void {
		const changed = this._connected !== connected || this._disconnected !== disconnected;
		if (this._connected && !connected) {
			// Some transports deliver an error without closing the socket. Invalidate
			// the barrier before disconnect callbacks can kick off another check.
			for (const record of this.subscriptions.values()) {
				if (record.historyReady === undefined) continue;
				record.historyReady = false;
				this._clearRequestsForHandle(record.id);
			}
		}
		this._connected = connected;
		this._disconnected = disconnected;
		this._syncGlobalStatus();
		if (changed) {
			for (const cb of this.connectionChangeCallbacks) {
				try {
					cb(connected, isReconnect);
				} catch {
					// listener error — ignore
				}
			}
		}
	}

	private _syncGlobalStatus(): void {
		if (this.cancelled) {
			removeWSStatus(WS_STATUS_ID);
			return;
		}
		setWSStatus(WS_STATUS_ID, {
			label: "Narrator",
			connected: this._connected || !this._disconnected,
			reconnect: () => this.reconnect({ manual: true }),
		});
	}

	/**
	 * After (re)connect, re-send all active subscriptions and presence joins.
	 */
	private _restoreSubscriptions(): void {
		const ws = this.ws;
		if (!ws || ws.readyState !== 1) return;

		// Restore every handle, not just every narrator. Request-scoped snapshots
		// (panel runtime / message catch-up) must be delivered to the consumer that
		// asked for them, and multiple panels may watch the same narrator.
		for (const record of this.subscriptions.values()) {
			if (record.narratorIds.length === 0) continue;
			// All listeners for an existing handle survive the socket lifecycle, so the
			// restore path can send immediately. The microtask deferral remains necessary
			// for a brand-new subscribe() call, where the hook registers its listener just
			// after creating the handle.
			this._sendSubscribe(
				{ _id: record.id, _narratorIds: record.narratorIds, _kind: record.kind },
				record.narratorIds,
			);
		}

		// Presence
		for (const narratorId of this.presenceRefCounts.keys()) {
			ws.send(JSON.stringify({ type: "presence_join", narratorId }));
		}

		// Chat rooms. The server re-authorizes each room on subscribe, so a room the
		// user lost access to while offline simply never re-enters the index. Chunked
		// to the server's per-frame cap.
		const chatRoomIds = [...this.chatRoomRefCounts.keys()];
		for (let i = 0; i < chatRoomIds.length; i += CHAT_ROOM_SUBSCRIBE_BATCH_SIZE) {
			ws.send(
				JSON.stringify({
					type: "chat_subscribe",
					roomIds: chatRoomIds.slice(i, i + CHAT_ROOM_SUBSCRIBE_BATCH_SIZE),
				}),
			);
		}
	}

	// -----------------------------------------------------------------------
	// Browser network changes — recover half-open sockets immediately
	// -----------------------------------------------------------------------

	private _boundOnlineHandler: (() => void) | null = null;
	private _boundOfflineHandler: (() => void) | null = null;

	private _browserReportsOffline(): boolean {
		return typeof navigator !== "undefined" && navigator.onLine === false;
	}

	private _isNetworkOffline(): boolean {
		return this.networkOffline || this._browserReportsOffline();
	}

	private _listenNetwork(): void {
		if (this._boundOnlineHandler || this._boundOfflineHandler) return;
		this._boundOnlineHandler = () => this._handleNetworkOnline();
		this._boundOfflineHandler = () => this._handleNetworkOffline();
		window.addEventListener("online", this._boundOnlineHandler);
		window.addEventListener("offline", this._boundOfflineHandler);
	}

	private _unlistenNetwork(): void {
		if (this._boundOnlineHandler) {
			window.removeEventListener("online", this._boundOnlineHandler);
			this._boundOnlineHandler = null;
		}
		if (this._boundOfflineHandler) {
			window.removeEventListener("offline", this._boundOfflineHandler);
			this._boundOfflineHandler = null;
		}
	}

	private _handleNetworkOffline(): void {
		if (this.cancelled) return;
		this.handshake.stop();
		this.networkOffline = true;
		clearTimeout(this.reconnectTimer);
		clearTimeout(this.pingTimeoutTimer);
		this._clearSyncProbe();
		this.foregroundRecovery.cancel();
		this.reconnectTimer = undefined;
		this.pingTimeoutTimer = undefined;

		// Browsers may keep readyState=OPEN after the physical network disappears.
		// Detach that half-open socket now so no sync or permission messages are sent to it.
		const ws = this.ws;
		this.ws = null;
		safeCloseWs(ws);
		this._setConnected(false, false, true);
	}

	private _handleNetworkOnline(): void {
		if (this.cancelled) return;
		this.networkOffline = false;
		// A handshake still in flight already runs on the network that just came back,
		// and closing it would count as a failed handshake against this tab (see
		// HandshakeDeadline). Its own deadline still applies.
		if (this.ws?.readyState === 0) return;
		// Never trust the old readyState of an open socket after a network transition.
		// A clean socket guarantees _restoreSubscriptions() runs and catch-up snapshots
		// are requested.
		this.reconnect();
	}

	// -----------------------------------------------------------------------
	// Page lifecycle — recover from background throttling, freeze and bfcache
	// -----------------------------------------------------------------------

	private _unobservePageLifecycle: (() => void) | null = null;
	private _hiddenAt = 0;
	/** Set when the browser told us it discarded this page's connections. */
	private _socketDiscarded = false;

	private _listenVisibility(): void {
		if (this._unobservePageLifecycle) return;
		this._unobservePageLifecycle = observePageLifecycle({
			onHidden: (info) => this._handlePageHidden(info),
			onRestoredFromCache: () => this._handleRestoredFromCache(),
			onForeground: () => this._handleForeground(),
		});
	}

	private _unlistenVisibility(): void {
		this.foregroundRecovery.cancel();
		this._unobservePageLifecycle?.();
		this._unobservePageLifecycle = null;
	}

	/**
	 * When the tab returns to the foreground after being hidden for a while,
	 * browsers may have throttled timers and frozen the WS data flow.
	 *
	 * We track how long the tab was hidden.  If it exceeds the threshold
	 * (one server heartbeat interval), we force a full reconnect so that
	 * `_restoreSubscriptions` runs cleanly on a fresh connection — this
	 * avoids duplicate streaming snapshots or catch-up races on a stale
	 * connection that may have silently lost messages.
	 *
	 * Short tab switches (< threshold) trigger a lightweight sync_check
	 * for all subscribed narrators — this detects missed messages without
	 * the overhead of a full reconnect.
	 */
	private _handlePageHidden(info: { persisted: boolean }): void {
		if (this.cancelled) return;
		if (!this._hiddenAt) this._hiddenAt = Date.now();
		this.handshake.rejudge();
		this.foregroundRecovery.cancel();
		if (!info.persisted) return;

		// The page is entering the back/forward cache or being frozen: this socket
		// will not survive, and on return it may still report OPEN. Detach it now so
		// the recovery decision sees a clean "missing" state and no sync_check or
		// permission decision is ever written into a dead socket.
		this._socketDiscarded = true;
		this.handshake.stop();
		this._clearSyncProbe();
		clearTimeout(this.pingTimeoutTimer);
		this.pingTimeoutTimer = undefined;
		const ws = this.ws;
		this.ws = null;
		safeCloseWs(ws);
	}

	private _handleRestoredFromCache(): void {
		if (this.cancelled) return;
		// Recorded as state rather than reconnecting inline: a plain foreground
		// recovery may already be queued in the coalescer, and `schedule` returns
		// false while a timer is pending. Dropping the signal there would let the
		// weaker readyState/elapsed heuristics decide for a connection the browser
		// has already told us is gone.
		this._socketDiscarded = true;
		this._handleForeground();
	}

	private _handleForeground(): void {
		if (this.cancelled) return;

		// `visibilitychange`, `focus`, `pageshow` and `resume` commonly fire together
		// when a frozen tab resumes. Coalesce them so one foreground transition
		// performs at most one reconnect/sync cycle.
		this.foregroundRecovery.schedule(() => {
			if (this.cancelled) return;
			// A discarded connection must be rebuilt regardless of what the document
			// currently reports; the flag survives until it is consumed.
			if (!this._socketDiscarded && document.visibilityState !== "visible") return;
			this._recoverForeground();
		});
	}

	private _recoverForeground(): void {
		const elapsed = this._hiddenAt ? Date.now() - this._hiddenAt : 0;
		this._hiddenAt = 0;
		const socketDiscarded = this._socketDiscarded;
		this._socketDiscarded = false;
		this.handshake.rejudge();
		const socketState: NarratorForegroundSocketState = !this.ws
			? "missing"
			: this.ws.readyState === 1
				? "open"
				: this.ws.readyState === 0
					? "connecting"
					: "closed";
		const action = decideNarratorForegroundRecovery({
			hiddenElapsedMs: elapsed,
			socketState,
			socketDiscarded,
		});

		if (action === "reconnect") {
			this.lostSilently = true;
			// Coming back is as good as pressing the banner's button.
			this.reconnect({ manual: true });
			return;
		}
		// Only arm the liveness probe when a check was actually sent. With no
		// messages subscription there is nothing to answer, and an unanswered
		// probe would tear down a perfectly healthy socket.
		if (action === "sync") {
			if (this.checkAllSubscribedSync() > 0 || this._probeReadyWindow()) this._armSyncProbe();
			if (this._connected) {
				for (const callback of this.controlPlaneRecoveryCallbacks) {
					try {
						callback();
					} catch (error) {
						console.error("[NarratorWS] Control-plane recovery callback failed", error);
					}
				}
			}
		}
	}

	// -----------------------------------------------------------------------
	// Foreground liveness probe
	// -----------------------------------------------------------------------

	/**
	 * Windows verify their history over REST and send no `sync_check`, which says
	 * nothing about the socket. Ask through one the server has confirmed on this
	 * socket, so an answer is certain while it lives; the answer itself is dropped.
	 */
	private _probeReadyWindow(): boolean {
		for (const record of this.subscriptions.values()) {
			if (!record.historyReady || this.ws?.readyState !== 1) continue;
			const narratorId = record.narratorIds[0];
			this.syncProbeRequestId = `probe-${this.nextId++}`;
			this.ws.send(
				JSON.stringify({
					type: "sync_check",
					narratorId,
					version: this.messageVersions.get(narratorId) ?? 0,
					kind: "messages",
					requestId: this.syncProbeRequestId,
				}),
			);
			return true;
		}
		return false;
	}

	private _armSyncProbe(): void {
		this._clearSyncProbe();
		this.syncProbeTimer = setTimeout(() => {
			this.syncProbeTimer = undefined;
			if (this.cancelled || this._isNetworkOffline()) return;
			// The socket accepted a sync_check and then answered nothing at all — not
			// even a heartbeat. Treat it as dead rather than leaving the UI claiming a
			// live connection whose message stream has stopped.
			this.lostSilently = true;
			this.reconnect();
		}, this.syncProbeTimeoutMs);
	}

	private _clearSyncProbe(): void {
		clearTimeout(this.syncProbeTimer);
		this.syncProbeTimer = undefined;
	}

	private _scheduleSubscribe(
		handle: SubscriptionHandle,
		narratorIds: string[],
		opts?: { downgrade?: boolean },
	): void {
		if (narratorIds.length === 0) return;
		// When the socket isn't OPEN there's nothing to send now; reconnect replays
		// every active handle via `_restoreSubscriptions`, so we simply drop this.
		const ws = this.ws;
		if (ws?.readyState !== 1) return;
		queueMicrotask(() => {
			// A replacement socket has its own synchronous restore; never supersede it.
			if (this.ws === ws) this._sendSubscribe(handle, narratorIds, opts);
		});
	}

	/**
	 * `downgrade` only matters for `activity`: such a frame never lowers a narrator
	 * the server already streams in full unless the client says the full handles are
	 * gone. Without it, the frame just requests the activity snapshot.
	 */
	private _sendSubscribe(
		handle: SubscriptionHandle,
		narratorIds: string[],
		opts?: { downgrade?: boolean },
	): void {
		const ws = this.ws;
		if (!ws || ws.readyState !== 1) return;
		const record = this.subscriptions.get(handle._id);
		if (!record) return;
		const activeNarratorIds = narratorIds.filter((nId) => {
			const refs = this.narratorRefCounts.get(nId);
			return refs?.has(handle._id) && record.narratorIds.includes(nId);
		});
		if (activeNarratorIds.length === 0) return;
		const kind = record.kind;
		if (record.onHistoryRecovery) {
			// Mount already emitted begin, including mounts while offline. Every
			// subsequent request needs a new barrier before any live frames arrive.
			const restoring = record.historyReady !== undefined;
			record.historyReady = false;
			if (restoring) this._notifyHistoryRecovery(record, "begin");
			if (this.ws !== ws || !this.subscriptions.has(record.id)) return;
		}
		const requestId = this._registerRequest(handle);

		if (usesCatchUp(record) && activeNarratorIds.length === 1) {
			const narratorId = activeNarratorIds[0];
			const initialSnapshot = record.initialMessageSnapshot;
			// The first subscribe frame must report one REST snapshot coordinate. Never
			// fill a missing half from the shared manager: a sibling subscription may
			// already have advanced its optimistic cursor/version beyond this document.
			const cursor = initialSnapshot ? initialSnapshot.cursor : this.catchUpCursors.get(narratorId);
			const version = initialSnapshot
				? initialSnapshot.messageVersion
				: this.messageVersions.get(narratorId);
			const msg: Record<string, unknown> = {
				type: "subscribe",
				narratorIds: activeNarratorIds,
				kind,
				...(requestId ? { requestId } : {}),
			};
			if (cursor) msg.catchUpCursor = cursor;
			// Report the last-known version so the server can short-circuit to
			// sync_ok when nothing changed since we last synced (skips catch-up).
			if (version != null) msg.version = version;
			ws.send(JSON.stringify(msg));
			// Consume only after an OPEN socket accepted the frame. If subscribe was
			// created while disconnected, reconnect's first restore still uses it.
			if (initialSnapshot) record.initialMessageSnapshot = undefined;
			return;
		}

		const downgrade =
			kind === "activity" &&
			opts?.downgrade === true &&
			activeNarratorIds.every((nId) => !this._hasFullSubscription(nId));
		for (const narratorIds of chunkNarratorIds(activeNarratorIds)) {
			ws.send(
				JSON.stringify({
					type: "subscribe",
					narratorIds,
					kind,
					...(requestId ? { requestId } : {}),
					...(downgrade ? { downgrade: true } : {}),
				}),
			);
		}
	}

	// Message types that are latency-sensitive and must be dispatched immediately
	// (they already have their own RAF-based batching in consumers).
	private static IMMEDIATE_TYPES = new Set([
		// Preserve the subscription barrier and revocation order even if a transport
		// delivers several frames, including immediate live messages, in one task.
		"streaming_snapshot",
		"subscribe_denied",
		"full_reload",
		"stream_event",
		"tool_use_chunk",
		"message",
		"user_message",
	]);

	private _dispatch(data: Record<string, unknown>): void {
		const msgType = data.type as string | undefined;
		// Authorized topology frames are bounded and ordered; in particular an access
		// invalidation must clear sensitive cache synchronously, not wait behind queued data.
		if (msgType?.startsWith("communication_")) {
			this._dispatchImmediate(data);
			return;
		}

		// Latency-sensitive messages (streaming) are dispatched immediately —
		// their consumers already have RAF-based batching.
		// Source snapshot/seal watermarks must not be overtaken by immediate live deltas.
		if (data.inputDocument || (msgType && NarratorWSManager.IMMEDIATE_TYPES.has(msgType))) {
			this._dispatchImmediate(data);
			return;
		}

		// Non-latency-sensitive messages are queued and flushed together
		// in a microtask, so multiple WS frames in the same event-loop turn
		// only trigger one round of listener callbacks.
		this.pendingDispatchQueue.push(data);
		if (!this.dispatchScheduled) {
			this.dispatchScheduled = true;
			queueMicrotask(() => {
				this.dispatchScheduled = false;
				const queue = this.pendingDispatchQueue;
				this.pendingDispatchQueue = [];
				for (const msg of queue) {
					this._dispatchImmediate(msg);
				}
			});
		}
	}

	private _dispatchImmediate(data: Record<string, unknown>): void {
		const msgType = typeof data.type === "string" ? data.type : undefined;
		const narratorId = typeof data.narratorId === "string" ? data.narratorId : undefined;
		// A denial may carry requestId rather than subscriptionRequestId. Ignore
		// a retired request; a current refusal is also observed by unscoped
		// metadata listeners. An unsolicited revocation still reaches all panels.
		const denialId =
			msgType === "subscribe_denied" && typeof data.requestId === "string"
				? data.requestId
				: undefined;
		if (denialId && !this.requestToSubscription.has(denialId)) return;
		const subscriptionRequestId =
			typeof data.subscriptionRequestId === "string" ? data.subscriptionRequestId : undefined;
		const targetSubscriptionId = subscriptionRequestId
			? this.requestToSubscription.get(subscriptionRequestId)
			: undefined;
		if (narratorId && msgType === "streaming_snapshot" && targetSubscriptionId !== undefined) {
			const record = this.subscriptions.get(targetSubscriptionId);
			if (
				record?.historyReady === false &&
				record.narratorIds.includes(narratorId) &&
				this.ws?.readyState === 1
			) {
				clearTimeout(record.historyTimer);
				record.historyReady = true;
				this._notifyHistoryRecovery(record, "ready");
			}
		}
		if (narratorId && (msgType === "full_reload" || msgType === "subscribe_denied")) {
			// Buffer overflow and access revocation can affect every panel on the
			// socket. A request-scoped failure belongs only to its own subscription.
			for (const id of this.narratorRefCounts.get(narratorId) ?? []) {
				if (subscriptionRequestId && id !== targetSubscriptionId) continue;
				const record = this.subscriptions.get(id);
				if (!record?.onHistoryRecovery) continue;
				if (msgType === "full_reload") this._recheckWindow(record, "ready");
				else {
					record.historyReady = false;
					this._clearRequestsForHandle(id);
				}
			}
		}
		const statusVersion =
			(msgType === "status_change" || msgType === "substatus_change") &&
			typeof data.status === "string"
				? readStatusVersion(data)
				: undefined;
		if (narratorId && statusVersion) {
			if (subscriptionRequestId && targetSubscriptionId === undefined) return;
			if (this.isStatusVersionStale(narratorId, data)) {
				// State and completion intent are separate: a done broadcast may
				// finish its occupancy probe after a newer label-only commit. Never
				// replay its old state; let the notification consumer revalidate the
				// current turn before using the original suppression flag.
				if (
					!subscriptionRequestId &&
					statusVersion.statusEpoch === this.statusEpoch &&
					msgType === "status_change" &&
					data.status === "idle" &&
					typeof data.turnStartedAt === "string" &&
					Array.isArray(data.substatus) &&
					data.substatus.includes("unread")
				) {
					this._dispatchImmediate({ ...data, type: "status_notification" });
				}
				return;
			}
			this.statusEpoch ??= statusVersion.statusEpoch;
			// A request-scoped snapshot was not seen by sibling listeners. It may
			// advance only its recipient's watermark, never the shared live one.
			if (!subscriptionRequestId) {
				this.liveStatusRevisions.set(narratorId, statusVersion.statusRevision);
			}
		}
		if (narratorId && msgType && REALTIME_HISTORY_EVENT_TYPES.has(msgType)) {
			// Advance before fan-out so listeners observe this frame in the live-event epoch.
			this.noteRealtimeEvent(narratorId);
		}
		if (narratorId && msgType && MESSAGE_VERSION_EVENT_TYPES.has(msgType)) {
			// Count the raw WS frame once, regardless of how many matching listeners receive it.
			this.bumpMessageVersion(narratorId);
		}
		if (narratorId && msgType === "compact_done" && typeof data.messageVersion === "number") {
			// Compact completion summarizes the final persisted coordinate. Preserve any
			// newer frame that raced ahead of this broadcast instead of blindly bumping.
			this.updateMessageVersion(narratorId, data.messageVersion, {
				preserveOptimisticCurrent: true,
			});
		}
		if (narratorId && msgType && STRUCTURAL_HISTORY_EVENT_TYPES.has(msgType)) {
			// Tool/permission field updates are replayable and intentionally do not cross this barrier.
			this.noteStructuralEvent(narratorId);
		}

		for (const entry of this.listeners.values()) {
			if (
				!shouldDeliverToListener(
					entry.opts,
					msgType,
					narratorId,
					subscriptionRequestId,
					targetSubscriptionId,
				)
			)
				continue;
			if (narratorId && statusVersion) {
				if (statusVersion.statusRevision < (entry.statusRevisions.get(narratorId) ?? -1)) continue;
				entry.statusRevisions.set(narratorId, statusVersion.statusRevision);
			}
			try {
				entry.cb(data);
			} catch (err) {
				// A consumer that fails on a persisted-history frame has silently missed
				// content while the version counters above already advanced — the next
				// sync_check would compare equal and the server would never replay the
				// lost frame. Drop the committed sync anchors so the following sync
				// distrusts the local view and forces a catch-up / full reload, then
				// nudge that sync immediately (gated internally by reconcile state).
				console.warn(
					`[NarratorWSManager] Listener failed on "${msgType}" for narrator ${narratorId}; ` +
						"committed sync anchors were reset so the next sync re-fetches from the server.",
					err,
				);
				if (narratorId && msgType && REALTIME_HISTORY_EVENT_TYPES.has(msgType)) {
					this.clearCommittedCatchUpAnchor(narratorId);
					const recoveryNarratorId = narratorId;
					queueMicrotask(() => {
						if (!this.cancelled) this.checkSync(recoveryNarratorId, true);
					});
				}
			}
		}
	}
}

/** Type/narrator filter used by both real-time and request-scoped dispatch. */
export function matchesListenerFilter(
	opts: ListenerOptions,
	msgType: string | undefined,
	narratorId: string | undefined,
): boolean {
	// Check type filters first (if specified)
	if (opts.excludeTypes && msgType && opts.excludeTypes.includes(msgType)) return false;
	if (opts.types && msgType) {
		if (!opts.types.includes(msgType)) return false;
	}
	if (opts.typePrefixes && msgType) {
		const matched = opts.typePrefixes.some((p) => msgType.startsWith(p));
		if (!matched) return false;
	}
	// If both types and typePrefixes are unset, no type filtering

	// Check narratorId filter
	if (opts.narratorIds) {
		if (opts.narratorIds === "*") return true;
		if (!narratorId) {
			// Message has no narratorId — only match if type filters already
			// narrowed it down (e.g. typePrefixes: ["container:"]).
			// Without type filters, a specific-narrator listener should NOT
			// receive unrelated broadcast messages.
			return !!(opts.types || opts.typePrefixes);
		}
		return opts.narratorIds.includes(narratorId);
	}

	// No narratorId filter — match all
	return true;
}

/**
 * Decide whether a dispatched frame should reach a given listener.
 *
 * Request-scoped frames (snapshot / catch-up carrying `subscriptionRequestId`) are
 * delivered ONLY to the listener bound to the subscription handle that issued the
 * request, so a later panel/chunk mount cannot reset sibling consumers watching
 * the same narrator on the same socket. Frames without a `subscriptionRequestId`
 * fall back to the normal type/narrator filter.
 */
export function shouldDeliverToListener(
	opts: ListenerOptions,
	msgType: string | undefined,
	narratorId: string | undefined,
	subscriptionRequestId: string | undefined,
	targetSubscriptionId: number | undefined,
): boolean {
	if (subscriptionRequestId) {
		if (targetSubscriptionId == null || opts.subscriptionId !== targetSubscriptionId) return false;
	}
	return matchesListenerFilter(opts, msgType, narratorId);
}

export const narratorWSManager = new NarratorWSManager({ handshakes: pageHandshakes });
