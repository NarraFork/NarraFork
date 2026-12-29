/**
 * Device connection manager.
 *
 * Owns the live WebSocket sessions to remote executor devices and the RPC
 * request/response correlation on top of them. Exposes `sendRpc` (used by
 * ExecutorBackend) and registers a ExecutorBackend resolver with the execution
 * registry so tools can route to online devices.
 *
 * Pinned to globalThis via hotSafe so hot reloads don't orphan live sockets.
 */
import type { ServerWebSocket } from "bun";
import { and, eq, isNull, notInArray } from "drizzle-orm";
import { db } from "../db";
import { remoteDevices } from "../db/schema";
import { readQuery, readQueryFirst } from "../db/worker-read";
import {
	createDeviceAuthProof,
	DEVICE_AUTH_VERSION,
	deviceAuthKeyFromTokenHash,
	generateDeviceAuthNonce,
	isValidDeviceAuthNonce,
	verifyDeviceAuthProof,
} from "../lib/agent/execution/device-auth";
import { setExecutorBackendResolver } from "../lib/agent/execution/registry";
import type {
	DeviceAuthInitFrame,
	DeviceAuthProofFrame,
	DeviceHelloFrame,
	RpcMethod,
	RpcResultFrame,
	RpcStreamFrame,
} from "../lib/agent/execution/rpc-types";
import {
	DEVICE_PROTOCOL_VERSION,
	FS_READ_ATOMIC_RESOLVED_PATH_FEATURE,
	FS_STAT_RESOLVED_PATH_FEATURE,
	FS_WRITE_ATOMIC_RESOLVED_PATH_FEATURE,
} from "../lib/agent/execution/rpc-types";
import { decodeBase64 } from "../lib/base64";
import { markRpcNotSent } from "../lib/device-rpc-not-sent";
import { eventBus } from "../lib/event-bus";
import { hotSafe } from "../lib/hot-safe";
import {
	isLocalExecutorEndpoint,
	LOCAL_EXECUTOR_ENDPOINT_ID,
	LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID,
} from "../lib/local-executor/endpoint";
import { logger } from "../lib/logger";
import { settings } from "../lib/settings";
import {
	deviceHasFeature,
	isDeviceAuthorized,
	type RemoteDeviceRow,
	verifyDeviceToken,
} from "./device-service";
import { createExecutorBackend, type ExecutorBackend } from "./executor-backend";
import { resolveOAuthDeviceRuntimeAuthorization } from "./oauth-device-runtime-policy";

export interface DeviceWSData {
	connectedAt: number;
	lastPongAt: number;
	/** Set once the hello handshake authenticates this socket. */
	deviceId?: string;
	authenticating?: boolean;
	authenticated: boolean;
}

type DeviceWS = ServerWebSocket<DeviceWSData & { channel: "device" }>;

/**
 * Minimal transport the RPC machinery writes to. Both the inbound Bun
 * ServerWebSocket (reverse-dial) and an outbound client WebSocket (direct mode)
 * implement this, so the connection/RPC logic is identical for both directions.
 */
export interface DeviceTransport {
	send(data: string): void;
	/** Send a raw binary frame (file transfer chunks). */
	sendBinary(data: Uint8Array): void;
	/** Current outbound send-buffer size in bytes (for backpressure), if known. */
	bufferedAmount?(): number;
	/** Detect a closed socket even when its close callback has not run yet. */
	isOpen?(): boolean;
	close(code: number, reason: string): void;
}

interface PendingRpc {
	resolve: (result: unknown) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout> | null;
	removeAbortListener?: () => void;
	onStream?: (channel: string, chunk: Uint8Array) => void;
	longLived?: boolean;
	/** Optional so pending calls surviving a hot reload remain readable. No params are retained. */
	method?: RpcMethod;
	startedAt?: number;
	timeoutMs?: number;
}

interface DeviceConnection {
	transport: DeviceTransport;
	deviceId: string;
	pending: Map<string, PendingRpc>;
	/** Count of in-flight long-lived RPCs (e.g. pty.open), excluded from the cap. */
	longLivedCount: number;
	rpcSeq: number;
	connectedAt: number;
	/** Monotonic identity for this authenticated transport generation. */
	generation?: number;
	hello?: DeviceHelloFrame;
	lastRpcLimitLogAt?: number;
}

/** deviceId → live connection. Survives hot reloads. */
const connections = hotSafe(
	"narrafork:deviceConnections",
	() => new Map<string, DeviceConnection>(),
);
const connectionGenerationState = hotSafe("narrafork:deviceConnectionGeneration", () => ({
	next: 1,
}));

function ensureConnectionGeneration(conn: DeviceConnection): number {
	if (conn.generation === undefined) {
		conn.generation = connectionGenerationState.next++;
	}
	return conn.generation;
}

/** All open device sockets (for heartbeat sweeps), including pre-auth ones. */
const sockets = hotSafe("narrafork:deviceSockets", () => new Set<DeviceWS>());

const DEVICE_HANDSHAKE_TIMEOUT_MS = 10_000;
/** Methods allowed to bypass the short-RPC quota and timeout (they end on kill/abort). */
const LONG_LIVED_RPC_METHODS: ReadonlySet<string> = new Set(["pty.open", "session.attach"]);
/**
 * Separate ceiling for long-lived calls: exempting them from the short-RPC quota
 * must not make them unbounded. Generous — each is one open remote terminal.
 */
const MAX_LONG_LIVED_RPC_PER_DEVICE = 256;
const reverseHandshakeTimers = new WeakMap<DeviceWS, ReturnType<typeof setTimeout>>();

export function getDeviceConnections(): Set<DeviceWS> {
	return sockets;
}

export function isDeviceOnline(deviceId: string): boolean {
	return connections.has(deviceId);
}

/**
 * How long a device that dropped counts as reconnecting. A NarraFork restart drops every
 * device; they dial back on their own backoff, usually within seconds.
 */
export const DEVICE_RECONNECT_GRACE_MS = 120_000;

/** deviceId → when it was last known connected (ms), kept across a restart via the device row. */
const lastConnectedAt = hotSafe("narrafork:deviceLastConnectedAt", () => new Map<string, number>());

/**
 * Whether an offline device went away only moments ago (a restart, a network blip), so the
 * tools that need it are not reported as gone while it dials back.
 */
export function isDeviceReconnecting(deviceId: string, now = Date.now()): boolean {
	if (connections.has(deviceId)) return false;
	const at = lastConnectedAt.get(deviceId);
	return at !== undefined && now - at < DEVICE_RECONNECT_GRACE_MS;
}

/** Test seam: record when a device was last connected. */
export function noteDeviceLastConnectedForTests(deviceId: string, at: number | undefined): void {
	if (at === undefined) lastConnectedAt.delete(deviceId);
	else lastConnectedAt.set(deviceId, at);
}

export function getConnectedDeviceHello(deviceId: string): DeviceHelloFrame | null {
	return connections.get(deviceId)?.hello ?? null;
}

export function hasDeviceProtocolFeature(deviceId: string, feature: string): boolean {
	return deviceHasFeature(connections.get(deviceId)?.hello?.capabilities, feature);
}

/** Current authenticated transport generation, used to bind ExecutorBackend instances. */
export function getDeviceConnectionGeneration(deviceId: string): number | null {
	const conn = connections.get(deviceId);
	return conn ? ensureConnectionGeneration(conn) : null;
}

/** Copy a Uint8Array view into a standalone ArrayBuffer (satisfies WS.send typing). */
function toArrayBuffer(data: Uint8Array): ArrayBuffer {
	const out = new ArrayBuffer(data.byteLength);
	new Uint8Array(out).set(data);
	return out;
}

// ── Binary chunk frames (file transfer data plane) ──────────────────────────

/** Handler invoked when a transfer chunk frame arrives from a device. */
type ChunkFrameHandler = (deviceId: string, bytes: Uint8Array) => Promise<void>;
let chunkFrameHandler: ChunkFrameHandler | null = null;

/** Register the transfer service's chunk-frame receiver (avoids a circular import). */
export function setChunkFrameHandler(handler: ChunkFrameHandler | null): void {
	chunkFrameHandler = handler;
}

/** Send a raw binary chunk frame to a device. Returns false when offline. */
export function sendChunkFrame(deviceId: string, frame: Uint8Array): boolean {
	const conn = connections.get(deviceId);
	if (!conn) return false;
	try {
		conn.transport.sendBinary(frame);
		return true;
	} catch {
		return false;
	}
}

/** Current WebSocket send buffer backpressure for a device, in bytes (0 when unknown). */
export function deviceBufferedAmount(deviceId: string): number {
	const conn = connections.get(deviceId);
	return conn?.transport.bufferedAmount?.() ?? 0;
}

/** Route an inbound binary frame to the transfer service. */
async function handleBinaryFrame(deviceId: string, bytes: Uint8Array): Promise<void> {
	await chunkFrameHandler?.(deviceId, bytes);
}

/**
 * Build the DeviceSummary list a narrator session may route to: all non-revoked
 * devices authorized for the project (global scope + this project), with live
 * online status. Project-scoped devices for other projects are excluded.
 */
export async function getSessionDevices(
	projectId: string | null | undefined,
	/**
	 * Acting user, for the device owner axis. Without it, `private` devices are
	 * excluded — a session that cannot prove who is driving it must not be handed
	 * someone's personal machine.
	 */
	actingUserId?: string | null,
): Promise<import("../lib/agent/execution/backend").DeviceSummary[]> {
	const rows = await readQuery(
		db.query.remoteDevices.findMany({
			where: isNull(remoteDevices.revokedAt),
		}),
		{ executionPolicy: "worker-required" },
	);
	const summaries: import("../lib/agent/execution/backend").DeviceSummary[] = [];
	for (const row of rows) {
		if (!isDeviceAuthorized(row, { projectId, userId: actingUserId })) continue;
		const authorization = await resolveOAuthDeviceRuntimeAuthorization(row).catch(() => ({
			oauthOwned: true,
			allowed: false,
		}));
		if (!authorization.allowed) continue;
		summaries.push({
			id: row.id,
			name: row.name,
			slug: row.slug,
			description: row.description,
			online: connections.has(row.id),
			platform: row.platformOs
				? {
						os: row.platformOs,
						arch: row.platformArch ?? "",
						shellPath: row.shellPath ?? undefined,
					}
				: undefined,
			defaultCwd: row.defaultCwd,
			// "private" means the row is scoped to its creator, and authorization
			// above already proved the acting user is that creator.
			ownedByActingUser: row.ownerScope === "private" && !!actingUserId,
			// Carried through so injection can tell an admin-blessed global device
			// from a project device any user could have registered.
			scope: row.scope,
		});
	}
	return summaries;
}

// ── RPC ──────────────────────────────────────────────────────────────────────

export interface SendRpcOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Called for each streaming chunk (exec output). */
	onStream?: (channel: string, chunk: Uint8Array) => void;
	/** Reject instead of silently switching this RPC to a reconnected executor. */
	expectedConnectionGeneration?: number;
	/** Capabilities that must still be present on the bound live connection. */
	requiredFeatures?: readonly string[];
	/**
	 * Exempt this call from the per-device concurrency cap. Used for long-lived
	 * RPCs (e.g. pty.open) that would otherwise permanently occupy a slot.
	 */
	longLived?: boolean;
}

export class DeviceOfflineError extends Error {
	constructor(deviceId: string) {
		super(`Remote device ${deviceId} is offline`);
		this.name = "DeviceOfflineError";
	}
}

export class DeviceConnectionChangedError extends Error {
	constructor(deviceId: string, expected: number, actual: number) {
		super(
			`Remote device ${deviceId} connection changed ` +
				`(expected generation ${expected}, current generation ${actual})`,
		);
		this.name = "DeviceConnectionChangedError";
	}
}

/** The device answered the call with an error: it was received and refused. */
export class DeviceRpcError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DeviceRpcError";
	}
}

/**
 * The call was sent but no answer came in time. The device may still carry it
 * out: cancelling does not undo work it already started.
 */
export class DeviceRpcTimeoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DeviceRpcTimeoutError";
	}
}

export class DeviceCapabilityError extends Error {
	constructor(deviceId: string, feature: string) {
		super(`Remote device ${deviceId} connection lacks required feature ${feature}`);
		this.name = "DeviceCapabilityError";
	}
}

export interface DeviceRpcDiagnostics {
	maxConcurrent: number;
	total: number;
	shortLived: number;
	longLived: number;
	/** At most eight oldest short calls; never includes commands, paths or RPC params. */
	oldest: Array<{ id: string; method: string; ageMs: number | null; timeoutMs: number | null }>;
}

function rpcConcurrencyLimit(): number {
	const value = settings.devices?.maxConcurrentRpcPerDevice;
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.max(1, Math.floor(value))
		: 64;
}

function rpcDiagnostics(conn: DeviceConnection): DeviceRpcDiagnostics {
	const now = Date.now();
	const oldest: DeviceRpcDiagnostics["oldest"] = [];
	let shortLived = 0;
	for (const [id, pending] of conn.pending) {
		if (pending.longLived) continue;
		shortLived++;
		if (oldest.length < 8) {
			oldest.push({
				id,
				method: pending.method ?? "unknown",
				ageMs: pending.startedAt === undefined ? null : Math.max(0, now - pending.startedAt),
				timeoutMs: pending.timeoutMs ?? null,
			});
		}
	}
	return {
		maxConcurrent: rpcConcurrencyLimit(),
		total: conn.pending.size,
		shortLived,
		longLived: conn.pending.size - shortLived,
		oldest,
	};
}
/**
 * Sessions the previous local executor still holds (Windows, during an upgrade;
 * see `server/lib/local-executor/supervisor.ts`). Kept across hot reloads, like
 * the connections.
 */
const localPredecessorSessions = hotSafe("narrafork:localExecutorPredecessorSessions", () => ({
	ids: new Set<string>(),
}));

/**
 * A remote device's previous executor (`narrafork-executor supervise`, during an
 * upgrade): its connection is kept under this id beside the device's own, and
 * calls about a session it holds go to it. The sessions are learned from its
 * `session.list` when it connects and from the device's answer "session held
 * by the previous executor"; they are forgotten when it disconnects.
 */
export function remotePredecessorConnectionId(deviceId: string): string {
	return `${deviceId}${REMOTE_PREDECESSOR_SUFFIX}`;
}

const REMOTE_PREDECESSOR_SUFFIX = "~draining";

/** The device whose previous executor this connection id is, or null. */
function remotePredecessorDevice(connectionId: string): string | null {
	return connectionId.endsWith(REMOTE_PREDECESSOR_SUFFIX)
		? connectionId.slice(0, -REMOTE_PREDECESSOR_SUFFIX.length)
		: null;
}

/** What the device answers for a session its previous executor holds. */
export const HELD_BY_PREDECESSOR_ERROR = "session held by the previous executor";

const remotePredecessorRoutes = hotSafe(
	"narrafork:remotePredecessorRoutes",
	() => new Map<string, Set<string>>(),
);

/**
 * Bounds on what a device can make the server remember. Past them calls still
 * reach the previous executor, each after the device's "held" answer.
 */
export const MAX_REMOTE_PREDECESSOR_ROUTES = 4096;
const MAX_ROUTED_SESSION_ID_LENGTH = 256;

function routeToRemotePredecessor(deviceId: string, sessionIds: Iterable<string>): void {
	let routes = remotePredecessorRoutes.get(deviceId);
	if (!routes) {
		routes = new Set();
		remotePredecessorRoutes.set(deviceId, routes);
	}
	const before = routes.size;
	for (const id of sessionIds) {
		if (routes.size >= MAX_REMOTE_PREDECESSOR_ROUTES) break;
		if (id.length > 0 && id.length <= MAX_ROUTED_SESSION_ID_LENGTH) routes.add(id);
	}
	if (routes.size !== before) eventBus.emit({ type: "device:session_routes", deviceId });
}

/**
 * The connections that may serve the endpoint's sessions: its own, and that of
 * its previous executor during an upgrade.
 */
export function servingConnectionIds(endpointId: string): string[] {
	if (endpointId === LOCAL_EXECUTOR_ENDPOINT_ID)
		return [endpointId, LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID];
	if (isLocalExecutorEndpoint(endpointId)) return [endpointId];
	return [endpointId, remotePredecessorConnectionId(endpointId)];
}

/** Ask a just-connected previous executor which sessions it holds. */
async function learnRemotePredecessorSessions(
	deviceId: string,
	transport: DeviceTransport,
): Promise<void> {
	const connectionId = remotePredecessorConnectionId(deviceId);
	try {
		const result = (await sendRpcOn(connectionId, "session.list", {}, { timeoutMs: 30_000 })) as {
			sessions?: Array<{ sessionId?: unknown }>;
		};
		if (connections.get(connectionId)?.transport !== transport) return;
		const ids = (result?.sessions ?? [])
			.map((session) => session?.sessionId)
			.filter((id): id is string => typeof id === "string");
		routeToRemotePredecessor(deviceId, ids);
	} catch (error) {
		// Learned call by call instead, from the device's answers.
		logger.debug("Could not list the previous executor's sessions", {
			deviceId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** Route calls for these local sessions to the previous executor; empty: none. */
export function setLocalExecutorPredecessorSessions(sessionIds: Iterable<string>): void {
	localPredecessorSessions.ids = new Set(sessionIds);
	eventBus.emit({ type: "device:session_routes", deviceId: LOCAL_EXECUTOR_ENDPOINT_ID });
}

/**
 * The connection that serves a session of `endpointId`: the endpoint itself,
 * or for a session the draining predecessor still holds, the predecessor.
 * Whether the session is reachable is whether this one is online.
 */
export function sessionEndpointOf(endpointId: string, sessionId: string): string {
	return routeCall(endpointId, { sessionId });
}

function routeCall(endpointId: string, params: Record<string, unknown>): string {
	if (isLocalExecutorEndpoint(endpointId)) return routeLocalExecutorCall(endpointId, params);
	const { sessionId } = params;
	return typeof sessionId === "string" && remotePredecessorRoutes.get(endpointId)?.has(sessionId)
		? remotePredecessorConnectionId(endpointId)
		: endpointId;
}

/**
 * Where a call to the local executor goes: a call about a session the previous
 * executor holds goes to it, even while it is offline (the session is not in
 * the current executor, which would report it unknown and so lost).
 */
function routeLocalExecutorCall(endpointId: string, params: Record<string, unknown>): string {
	if (endpointId !== LOCAL_EXECUTOR_ENDPOINT_ID) return endpointId;
	const { sessionId } = params;
	return typeof sessionId === "string" && localPredecessorSessions.ids.has(sessionId)
		? LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID
		: endpointId;
}

/**
 * Send an RPC to a device and await its terminal result. Rejects on timeout,
 * disconnect, or an abort signal (which also sends a cancel frame).
 *
 * A call about a session the device's previous executor holds goes to that
 * executor: directly once known, otherwise after the device answers that the
 * previous executor holds it. While that executor is not connected the call
 * fails as offline.
 */
export function sendRpc(
	endpointId: string,
	method: RpcMethod,
	params: Record<string, unknown>,
	opts: SendRpcOptions = {},
): Promise<unknown> {
	const target = routeCall(endpointId, params);
	if (target !== endpointId) {
		// The generation a caller holds is the device connection's, not this one's.
		return sendRpcOn(target, method, params, { ...opts, expectedConnectionGeneration: undefined });
	}
	const first = sendRpcOn(target, method, params, opts);
	const { sessionId } = params;
	if (isLocalExecutorEndpoint(endpointId) || typeof sessionId !== "string") return first;
	return first.catch((error: unknown) => {
		if (!(error instanceof DeviceRpcError) || error.message !== HELD_BY_PREDECESSOR_ERROR) {
			throw error;
		}
		const predecessor = remotePredecessorConnectionId(endpointId);
		// Not connected (yet, or any more): the device is asked again later, and
		// answers "not found" once the previous executor no longer holds it.
		if (!connections.has(predecessor)) throw new DeviceOfflineError(predecessor);
		if (opts.signal?.aborted) throw new Error("RPC aborted");
		routeToRemotePredecessor(endpointId, [sessionId]);
		return sendRpcOn(predecessor, method, params, {
			...opts,
			expectedConnectionGeneration: undefined,
		});
	});
}

function sendRpcOn(
	deviceId: string,
	method: RpcMethod,
	params: Record<string, unknown>,
	opts: SendRpcOptions,
): Promise<unknown> {
	const conn = connections.get(deviceId);
	if (!conn) return Promise.reject(markRpcNotSent(new DeviceOfflineError(deviceId)));
	if (conn.transport.isOpen?.() === false) {
		teardownConnection(deviceId, conn.transport);
		return Promise.reject(markRpcNotSent(new DeviceOfflineError(deviceId)));
	}
	const connectionGeneration = ensureConnectionGeneration(conn);
	if (
		opts.expectedConnectionGeneration !== undefined &&
		opts.expectedConnectionGeneration !== connectionGeneration
	) {
		return Promise.reject(
			markRpcNotSent(
				new DeviceConnectionChangedError(
					deviceId,
					opts.expectedConnectionGeneration,
					connectionGeneration,
				),
			),
		);
	}
	for (const feature of opts.requiredFeatures ?? []) {
		if (!deviceHasFeature(conn.hello?.capabilities, feature)) {
			return Promise.reject(markRpcNotSent(new DeviceCapabilityError(deviceId, feature)));
		}
	}

	if (opts.signal?.aborted) return Promise.reject(new Error("RPC aborted"));

	if (opts.longLived) {
		// longLived bypasses both the short-RPC quota and the timeout, so it is only
		// for calls that genuinely stay open until killed. Bind it to the method so no
		// caller can opt an ordinary RPC out of those limits.
		if (!LONG_LIVED_RPC_METHODS.has(method)) {
			return Promise.reject(
				new Error(`RPC ${method} cannot be long-lived; only ${[...LONG_LIVED_RPC_METHODS]}`),
			);
		}
		if (conn.longLivedCount >= MAX_LONG_LIVED_RPC_PER_DEVICE) {
			return Promise.reject(
				new Error(
					`Device ${deviceId} long-lived RPC limit reached (${MAX_LONG_LIVED_RPC_PER_DEVICE} open sessions)`,
				),
			);
		}
	} else {
		const maxConcurrent = rpcConcurrencyLimit();
		let shortLivedPending = 0;
		for (const pending of conn.pending.values()) if (!pending.longLived) shortLivedPending++;
		if (shortLivedPending >= maxConcurrent) {
			const rpc = rpcDiagnostics(conn);
			const now = Date.now();
			if (conn.lastRpcLimitLogAt === undefined || now - conn.lastRpcLimitLogAt >= 30_000) {
				conn.lastRpcLimitLogAt = now;
				logger.warn("Device RPC concurrency limit reached", {
					deviceId,
					generation: connectionGeneration,
					rpc,
				});
			}
			const summary = rpc.oldest
				.map(
					(call) =>
						`${call.method} age=${call.ageMs ?? "unknown"}ms timeout=${call.timeoutMs ?? "unknown"}ms`,
				)
				.join(", ");
			return Promise.reject(
				markRpcNotSent(
					new Error(
						`Device ${deviceId} RPC concurrency limit reached (${maxConcurrent}); pending=${rpc.shortLived}; oldest: ${summary}`,
					),
				),
			);
		}
	}

	const id = `rpc_${conn.rpcSeq++}`;
	// An explicit per-call deadline that is already spent (<= 0, e.g. a remaining
	// budget) must fail fast, not silently become the 120s default.
	if (
		!opts.longLived &&
		typeof opts.timeoutMs === "number" &&
		Number.isFinite(opts.timeoutMs) &&
		opts.timeoutMs <= 0
	) {
		return Promise.reject(
			new Error(`RPC ${method} to device ${deviceId} timed out after 0ms (deadline already spent)`),
		);
	}
	const configuredTimeout = opts.timeoutMs ?? settings.devices?.rpcTimeoutMs;
	// Never let NaN/Infinity or timer overflow silently turn a deadline into an
	// unbounded wait (or a 1ms timeout). Long-lived calls opt out explicitly below.
	const timeoutMs =
		typeof configuredTimeout === "number" &&
		Number.isFinite(configuredTimeout) &&
		configuredTimeout > 0
			? Math.min(2_147_483_647, Math.max(1, Math.floor(configuredTimeout)))
			: 120_000;

	return new Promise<unknown>((resolve, reject) => {
		// Long-lived RPCs (PTY sessions) have no timeout — they end on kill/abort
		// or when the remote reports completion.
		const timer = opts.longLived
			? null
			: setTimeout(() => {
					cleanupPending(conn, id);
					sendCancel(conn, id);
					reject(
						new DeviceRpcTimeoutError(
							`RPC ${method} to device ${deviceId} timed out after ${timeoutMs}ms`,
						),
					);
				}, timeoutMs);

		const pending: PendingRpc = {
			resolve,
			reject,
			timer,
			onStream: opts.onStream,
			longLived: opts.longLived,
			method,
			startedAt: Date.now(),
			timeoutMs: opts.longLived ? undefined : timeoutMs,
		};
		conn.pending.set(id, pending);
		if (opts.longLived) conn.longLivedCount++;

		if (opts.signal) {
			const abortListener = () => {
				if (conn.pending.has(id)) {
					cleanupPending(conn, id);
					sendCancel(conn, id);
					reject(new Error("RPC aborted"));
				}
			};
			if (opts.signal.aborted) {
				abortListener();
				return;
			}
			opts.signal.addEventListener("abort", abortListener, { once: true });
			pending.removeAbortListener = () => opts.signal?.removeEventListener("abort", abortListener);
		}

		try {
			conn.transport.send(JSON.stringify({ type: "rpc", id, method, params }));
		} catch (err) {
			cleanupPending(conn, id);
			reject(markRpcNotSent(err instanceof Error ? err : new Error(String(err))));
		}
	});
}

function cleanupPending(conn: DeviceConnection, id: string): PendingRpc | undefined {
	const pending = conn.pending.get(id);
	if (!pending) return undefined;
	conn.pending.delete(id);
	if (pending.timer) clearTimeout(pending.timer);
	pending.timer = null;
	pending.removeAbortListener?.();
	pending.removeAbortListener = undefined;
	if (pending.longLived) conn.longLivedCount = Math.max(0, conn.longLivedCount - 1);
	return pending;
}

function rejectConnectionPending(conn: DeviceConnection, error: Error): void {
	for (const id of [...conn.pending.keys()]) {
		const pending = cleanupPending(conn, id);
		pending?.reject(error);
	}
	conn.longLivedCount = 0;
}

function sendCancel(conn: DeviceConnection, id: string): void {
	try {
		conn.transport.send(JSON.stringify({ type: "rpc_cancel", id }));
	} catch {
		// socket may be dead
	}
}

// ── Shared frame processing (transport-agnostic) ────────────────────────────────

/**
 * Handle a decoded frame from an authenticated connection. Returns false when
 * the frame required authentication but the device wasn't registered (caller
 * decides whether to close). Ping/pong and hello are handled by the callers.
 */
function processAuthenticatedFrame(
	deviceId: string,
	transport: DeviceTransport,
	frame: { type?: string },
): void {
	const conn = connections.get(deviceId);
	// A replaced socket may still deliver buffered frames. Never route those into
	// the current connection's pending map, whose RPC ids restart from zero.
	if (!conn || conn.transport !== transport) return;
	if (frame.type === "rpc_stream") {
		handleRpcStream(conn, frame as unknown as RpcStreamFrame);
	} else if (frame.type === "rpc_result") {
		handleRpcResult(conn, frame as unknown as RpcResultFrame);
	}
}

/**
 * Register an authenticated device connection over the given transport. Shared
 * by the inbound (reverse-dial) and outbound (direct) paths. Returns the
 * resolved device id, or null when auth/protocol checks fail (transport closed).
 *
 * Reverse-dial passes no row, so the hello token is verified here. Direct mode
 * passes a row only after the nonce/HMAC exchange has mutually authenticated
 * both peers with that row's token hash.
 */
async function registerConnection(
	transport: DeviceTransport,
	hello: DeviceHelloFrame,
	authenticatedRow?: RemoteDeviceRow,
	onAuthorizationDenied?: (reason: string) => void,
): Promise<string | null> {
	if (hello.protocolVersion !== DEVICE_PROTOCOL_VERSION) {
		sendHelloAck(transport, false, `Unsupported protocol version ${hello.protocolVersion}`);
		transport.close(1002, "protocol version mismatch");
		return null;
	}

	const row = authenticatedRow ?? (await verifyDeviceToken(hello.deviceRef, hello.token ?? ""));
	if (!row) {
		sendHelloAck(transport, false, "Invalid device token");
		transport.close(1008, "auth failed");
		return null;
	}
	// Defense-in-depth: both callers already exclude revoked devices
	// (verifyDeviceToken and getDeviceRowForDial), but re-check here so a revoked
	// device can never register regardless of how the row was resolved.
	if (row.revokedAt) {
		sendHelloAck(transport, false, "Device revoked");
		transport.close(1008, "device revoked");
		return null;
	}
	const authorization = await resolveOAuthDeviceRuntimeAuthorization(row);
	if (!authorization.allowed) {
		const reason = authorization.reason ?? "OAuth device authorization is inactive";
		onAuthorizationDenied?.(reason);
		sendHelloAck(transport, false, reason);
		transport.close(1008, "oauth device authorization inactive");
		return null;
	}

	// The previous executor during an upgrade: kept beside the device's
	// connection, which belongs to its successor. Only reverse connections
	// drain (`supervise` does not listen).
	if (hello.draining === true && !authenticatedRow) {
		const connectionId = remotePredecessorConnectionId(row.id);
		publishConnection(connectionId, transport, hello);
		sendHelloAck(transport, true, undefined, row.id);
		logger.info("Previous executor connected", {
			deviceId: row.id,
			agentVersion: hello.agentVersion,
		});
		eventBus.emit({ type: "device:session_routes", deviceId: row.id });
		void learnRemotePredecessorSessions(row.id, transport);
		return connectionId;
	}

	// Replace any previous connection for this device with a new transport generation.
	publishConnection(row.id, transport, hello);

	// Queue hello_ack before the first async yield after publishing the
	// connection, so the executor never observes an RPC before its ack.
	sendHelloAck(transport, true, undefined, row.id);
	await markOnline(row.id, hello);
	logger.info("Device authenticated", {
		deviceId: row.id,
		slug: row.slug,
		os: hello.platform.os,
		arch: hello.platform.arch,
	});
	return row.id;
}

/** Publish a connection under `id`, replacing (and failing the calls of) any previous one. */
function publishConnection(id: string, transport: DeviceTransport, hello: DeviceHelloFrame): void {
	const generation = connectionGenerationState.next++;
	const previous = connections.get(id);
	if (previous && previous.transport !== transport) {
		rejectConnectionPending(
			previous,
			new DeviceConnectionChangedError(id, ensureConnectionGeneration(previous), generation),
		);
		try {
			previous.transport.close(1000, "replaced by new connection");
		} catch {
			// dead
		}
	}
	connections.set(id, {
		transport,
		deviceId: id,
		pending: new Map(),
		longLivedCount: 0,
		rpcSeq: 0,
		connectedAt: Date.now(),
		generation,
		hello,
	});
}

/**
 * Register the local executor after the nonce/HMAC exchange authenticated it with
 * the supervisor's credential. It has no device row: nothing is written to the
 * database, and only the status event announces it.
 */
function registerLocalConnection(
	endpointId: string,
	transport: DeviceTransport,
	hello: DeviceHelloFrame,
): boolean {
	if (hello.protocolVersion !== DEVICE_PROTOCOL_VERSION) {
		sendHelloAck(transport, false, `Unsupported protocol version ${hello.protocolVersion}`);
		transport.close(1002, "protocol version mismatch");
		return false;
	}
	publishConnection(endpointId, transport, hello);
	sendHelloAck(transport, true, undefined, endpointId);
	eventBus.emit({ type: "device:status", deviceId: endpointId, status: "online" });
	logger.info("Local executor connected", { endpointId, agentVersion: hello.agentVersion });
	return true;
}

/** Tear down a connection and reject its in-flight RPCs. */
function teardownConnection(deviceId: string, transport: DeviceTransport): void {
	const conn = connections.get(deviceId);
	if (conn && conn.transport === transport) {
		rejectConnectionPending(conn, new DeviceOfflineError(deviceId));
		connections.delete(deviceId);
		lastConnectedAt.set(deviceId, Date.now());
		const predecessorOf = remotePredecessorDevice(deviceId);
		if (predecessorOf !== null) {
			// Its sessions are asked of the device again: held still (it comes
			// back), or not found (it is gone).
			remotePredecessorRoutes.delete(predecessorOf);
			eventBus.emit({ type: "device:session_routes", deviceId: predecessorOf });
			logger.info("Previous executor disconnected", { deviceId: predecessorOf });
		} else if (isLocalExecutorEndpoint(deviceId)) {
			eventBus.emit({ type: "device:status", deviceId, status: "offline" });
			logger.info("Local executor disconnected", { endpointId: deviceId });
		} else {
			void markOffline(deviceId);
			logger.info("Device disconnected", { deviceId });
		}
	}
}

// ── Inbound WebSocket lifecycle (reverse-dial) ──────────────────────────────────

function clearReverseHandshakeTimer(ws: DeviceWS): void {
	const timer = reverseHandshakeTimers.get(ws);
	if (timer) clearTimeout(timer);
	reverseHandshakeTimers.delete(ws);
}

function rejectPreAuthFrame(transport: DeviceTransport, frameType: string): void {
	sendHelloAck(transport, false, `${frameType} is not allowed before authentication`);
	transport.close(1008, "not authenticated");
}

export const handleDeviceWS = {
	open(ws: DeviceWS) {
		sockets.add(ws);
		clearReverseHandshakeTimer(ws);
		reverseHandshakeTimers.set(
			ws,
			setTimeout(() => {
				if (ws.data.authenticated) return;
				wsTransport(ws).close(1008, "handshake timeout");
			}, DEVICE_HANDSHAKE_TIMEOUT_MS),
		);
		logger.debug("Device WS opened (awaiting hello)");
	},

	async message(ws: DeviceWS, raw: unknown) {
		const frame = raw as { type?: string };
		if (!frame || typeof frame.type !== "string") return;

		if (frame.type === "pong" || frame.type === "ping") {
			ws.data.lastPongAt = Date.now();
			if (frame.type === "ping") {
				try {
					ws.send(JSON.stringify({ type: "pong" }));
				} catch {
					// dead
				}
			}
			return;
		}

		if (frame.type === "hello") {
			const transport = wsTransport(ws);
			if (ws.data.authenticated || ws.data.authenticating) {
				transport.close(1002, "duplicate hello");
				return;
			}
			ws.data.authenticating = true;
			try {
				const deviceId = await registerConnection(transport, frame as unknown as DeviceHelloFrame);
				if (deviceId) {
					clearReverseHandshakeTimer(ws);
					ws.data.deviceId = deviceId;
					ws.data.authenticated = true;
					ws.data.lastPongAt = Date.now();
				}
			} finally {
				ws.data.authenticating = false;
			}
			return;
		}

		// All data/control frames other than heartbeat require authentication.
		if (!ws.data.authenticated || !ws.data.deviceId) {
			rejectPreAuthFrame(wsTransport(ws), frame.type);
			return;
		}

		processAuthenticatedFrame(ws.data.deviceId, wsTransport(ws), frame);
	},

	/** Binary WebSocket message (transfer chunk frames). */
	async binaryMessage(ws: DeviceWS, bytes: Uint8Array) {
		if (!ws.data.authenticated || !ws.data.deviceId) {
			rejectPreAuthFrame(wsTransport(ws), "binary");
			return;
		}
		await handleBinaryFrame(ws.data.deviceId, bytes);
	},

	close(ws: DeviceWS) {
		clearReverseHandshakeTimer(ws);
		sockets.delete(ws);
		const deviceId = ws.data.deviceId;
		if (!deviceId) return;
		teardownConnection(deviceId, wsTransport(ws));
	},
};

/** Adapt a Bun ServerWebSocket to the DeviceTransport interface (memoised). */
const wsTransportCache = new WeakMap<DeviceWS, DeviceTransport>();
function wsTransport(ws: DeviceWS): DeviceTransport {
	let t = wsTransportCache.get(ws);
	if (!t) {
		const send = (data: string | Uint8Array) => {
			// Bun returns 0 for a dropped frame, -1 for an accepted/buffered frame.
			// A dropped RPC must use the existing send-failure cleanup, not wait for
			// a result from a request the executor never received.
			if (ws.readyState !== 1 || ws.send(data) === 0) {
				throw new Error("Device WebSocket frame was not accepted");
			}
		};
		t = {
			send,
			sendBinary: send,
			isOpen: () => ws.readyState === 1,
			bufferedAmount: () => {
				try {
					return (ws as unknown as { getBufferedAmount?: () => number }).getBufferedAmount?.() ?? 0;
				} catch {
					return 0;
				}
			},
			close: (code: number, reason: string) => {
				try {
					ws.close(code, reason);
				} catch {
					// dead
				}
			},
		};
		wsTransportCache.set(ws, t);
	}
	return t;
}

function sendHelloAck(
	transport: DeviceTransport,
	ok: boolean,
	error?: string,
	deviceId?: string,
): void {
	try {
		transport.send(
			JSON.stringify({
				type: "hello_ack",
				ok,
				error,
				sessionId: deviceId,
				limits: ok
					? {
							maxRpcBytes: settings.devices?.maxRpcBytes ?? 10 * 1024 * 1024,
							rpcTimeoutMs: settings.devices?.rpcTimeoutMs ?? 120_000,
						}
					: undefined,
			}),
		);
	} catch {
		// dead
	}
}

function handleRpcStream(conn: DeviceConnection, frame: RpcStreamFrame): void {
	const pending = conn.pending.get(frame.id);
	if (!pending?.onStream) return;
	try {
		const bytes = decodeBase64(frame.chunkB64);
		pending.onStream(frame.channel ?? "stdout", bytes);
	} catch (err) {
		logger.warn("Failed to decode rpc_stream chunk", {
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

function handleRpcResult(conn: DeviceConnection, frame: RpcResultFrame): void {
	const pending = conn.pending.get(frame.id);
	if (!pending) return;
	cleanupPending(conn, frame.id);
	if (frame.ok) {
		pending.resolve(frame.result);
	} else {
		pending.reject(new DeviceRpcError(frame.error ?? "Remote RPC failed"));
	}
}

// ── DB status updates ──────────────────────────────────────────────────────────

/**
 * Interprets the path rules a device reported at handshake.
 *
 * Three states have to stay distinguishable, because the UI draws a "not applied"
 * badge from this and a wrong answer would either cry wolf or hide real drift:
 *
 * - `null`  — the executor did not report (predates the field). Show nothing.
 * - `[]`    — reported explicitly as unrestricted.
 * - rules   — reported as enforcing that ordered list.
 *
 * Values are filtered rather than trusted: this arrives from a remote peer, and a
 * malformed entry should degrade the display, not corrupt the stored JSON.
 */
export function normalizeReportedPathRules(
	hello: DeviceHelloFrame,
): Array<{ action: "allow" | "deny"; path: string }> | null {
	if (!Array.isArray(hello.pathRules)) {
		return hello.pathRulesUnrestricted === true ? [] : null;
	}
	return hello.pathRules
		.filter(
			(rule): rule is { action: "allow" | "deny"; path: string } =>
				!!rule &&
				(rule.action === "allow" || rule.action === "deny") &&
				typeof rule.path === "string" &&
				rule.path.length > 0,
		)
		.map((rule) => ({ action: rule.action, path: rule.path }));
}

async function markOnline(deviceId: string, hello: DeviceHelloFrame): Promise<void> {
	const now = new Date().toISOString();
	await db
		.update(remoteDevices)
		.set({
			status: "online",
			lastSeenAt: now,
			platformOs: hello.platform.os,
			platformArch: hello.platform.arch,
			shellPath: hello.platform.shellPath ?? null,
			defaultCwd: hello.defaultCwd ?? null,
			agentVersion: hello.agentVersion,
			capabilitiesJson: hello.capabilities,
			reportedPathRulesJson: normalizeReportedPathRules(hello),
			updatedAt: now,
		})
		.where(eq(remoteDevices.id, deviceId));
	eventBus.emit({ type: "device:status", deviceId, status: "online" });
}

async function markOffline(deviceId: string): Promise<void> {
	const now = new Date().toISOString();
	await db
		.update(remoteDevices)
		.set({ status: "offline", lastSeenAt: now, updatedAt: now })
		.where(and(eq(remoteDevices.id, deviceId)));
	eventBus.emit({ type: "device:status", deviceId, status: "offline" });
}

/** Force-disconnect a device (on revoke or token rotation). */
export function disconnectDevice(deviceId: string, reason: string): void {
	for (const id of [deviceId, remotePredecessorConnectionId(deviceId)]) {
		const conn = connections.get(id);
		if (!conn) continue;
		try {
			conn.transport.close(1000, reason);
		} catch {
			// dead
		}
	}
	// Stop connected, reconnect-waiting, and in-progress direct dials alike.
	stopDirectDial(deviceId);
}

// ── Direct mode (server dials the executor) ─────────────────────────────────────

interface DirectAuthState {
	/** The device row; null for the local executor, which has none. */
	row: RemoteDeviceRow | null;
	deviceRef: string;
	executorNonce: string;
	serverNonce: string;
	key: Uint8Array;
	executorVerified: boolean;
}

/** What authenticates the local executor in place of a device row. */
export interface LocalExecutorCredential {
	deviceRef: string;
	/** Hex SHA-256 of the token the executor was started with (the HMAC key). */
	tokenHash: string;
}

interface DirectDialState {
	deviceId: string;
	url: string;
	/** Set for the local executor: no row lookup, OAuth policy or DB status. */
	local?: LocalExecutorCredential;
	stopped: boolean;
	ws: WebSocket | null;
	reconnectTimer: ReturnType<typeof setTimeout> | null;
	handshakeTimer: ReturnType<typeof setTimeout> | null;
	authenticating: boolean;
	auth: DirectAuthState | null;
	backoffMs: number;
	lastError: string | null;
	lastEventAt: number;
}

const directDials = hotSafe(
	"narrafork:deviceDirectDials",
	() => new Map<string, DirectDialState>(),
);

const DIRECT_DIAL_MIN_BACKOFF_MS = 2_000;
const DIRECT_DIAL_MAX_BACKOFF_MS = 60_000;

/** Begin (or restart) an outbound connection loop to a direct-mode device. */
export function startDirectDial(deviceId: string, url: string): void {
	if (isLocalExecutorEndpoint(deviceId)) throw new Error("Use startLocalExecutorDial");
	beginDirectDial(deviceId, url);
}

/**
 * Begin (or restart) the connection loop to the local executor's Unix socket
 * (`ws+unix://<socket>:/ws/device`), or its loopback address on Windows. It
 * reconnects with backoff like a direct device until {@link stopLocalExecutorDial}.
 * `endpointId` is the local executor's, or (Windows, during an upgrade) the
 * previous executor's.
 */
export function startLocalExecutorDial(
	url: string,
	credential: LocalExecutorCredential,
	endpointId = LOCAL_EXECUTOR_ENDPOINT_ID,
): void {
	if (!isLocalExecutorEndpoint(endpointId)) throw new Error(`Not a local executor: ${endpointId}`);
	beginDirectDial(endpointId, url, credential);
}

export function stopLocalExecutorDial(endpointId = LOCAL_EXECUTOR_ENDPOINT_ID): void {
	if (!isLocalExecutorEndpoint(endpointId)) throw new Error(`Not a local executor: ${endpointId}`);
	stopDirectDial(endpointId);
}

/** Connection-loop state of the local executor, for its supervisor. */
export function getLocalExecutorDialState(endpointId = LOCAL_EXECUTOR_ENDPOINT_ID): {
	dialing: boolean;
	lastError: string | null;
	lastEventAt: number;
} {
	const state = directDials.get(endpointId);
	return {
		dialing: !!state && !state.stopped,
		lastError: state?.lastError ?? null,
		lastEventAt: state?.lastEventAt ?? 0,
	};
}

function beginDirectDial(deviceId: string, url: string, local?: LocalExecutorCredential): void {
	stopDirectDial(deviceId);
	const state: DirectDialState = {
		deviceId,
		url,
		...(local ? { local } : {}),
		stopped: false,
		ws: null,
		reconnectTimer: null,
		handshakeTimer: null,
		authenticating: false,
		auth: null,
		backoffMs: DIRECT_DIAL_MIN_BACKOFF_MS,
		lastError: null,
		lastEventAt: Date.now(),
	};
	directDials.set(deviceId, state);
	void dialDirect(state);
}

/** Stop the outbound connection loop for a device and close any live socket. */
export function stopDirectDial(deviceId: string): void {
	const state = directDials.get(deviceId);
	if (!state) return;
	state.stopped = true;
	if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
	if (state.handshakeTimer) clearTimeout(state.handshakeTimer);
	state.reconnectTimer = null;
	state.handshakeTimer = null;
	state.authenticating = false;
	state.auth = null;
	try {
		state.ws?.close();
	} catch {
		// dead
	}
	directDials.delete(deviceId);
}

function haltUnauthorizedDirectDial(
	state: DirectDialState,
	reason: string,
	closeSocket = true,
): void {
	state.stopped = true;
	state.lastError = reason;
	state.lastEventAt = Date.now();
	if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
	if (state.handshakeTimer) clearTimeout(state.handshakeTimer);
	state.reconnectTimer = null;
	state.handshakeTimer = null;
	state.authenticating = false;
	state.auth = null;
	if (closeSocket) {
		try {
			state.ws?.close(1008, "oauth device authorization inactive");
		} catch {
			// dead
		}
	}
}

export interface DeviceConnectionDiagnostics {
	deviceId: string;
	mode: "reverse" | "direct";
	online: boolean;
	rpc?: DeviceRpcDiagnostics;
	stage:
		| "ready"
		| "waiting_for_executor"
		| "idle"
		| "connecting"
		| "waiting_auth_init"
		| "authenticating"
		| "waiting_hello"
		| "reconnect_wait"
		| "offline";
	directUrl?: string | null;
	socketState?: "connecting" | "open" | "closing" | "closed";
	lastError?: string | null;
	lastEventAt?: number;
	lastSeenAt?: string | null;
	agentVersion?: string;
	protocolVersion?: number;
	platform?: DeviceHelloFrame["platform"];
	capabilities?: DeviceHelloFrame["capabilities"];
	defaultCwd?: string | null;
}

export interface DeviceConnectionTestResult {
	ok: boolean;
	stage: string;
	latencyMs?: number;
	message?: string;
	diagnostics: DeviceConnectionDiagnostics;
}

function socketStateLabel(
	readyState: number | undefined,
): DeviceConnectionDiagnostics["socketState"] {
	switch (readyState) {
		case 0:
			return "connecting";
		case 1:
			return "open";
		case 2:
			return "closing";
		case 3:
			return "closed";
		default:
			return undefined;
	}
}

function persistedDiagnosticFields(
	row: RemoteDeviceRow,
): Pick<
	DeviceConnectionDiagnostics,
	"lastSeenAt" | "agentVersion" | "platform" | "capabilities" | "defaultCwd"
> {
	return {
		lastSeenAt: row.lastSeenAt,
		agentVersion: row.agentVersion ?? undefined,
		platform: row.platformOs
			? {
					os: row.platformOs,
					arch: row.platformArch ?? "",
					shellPath: row.shellPath ?? undefined,
				}
			: undefined,
		capabilities: (row.capabilitiesJson as DeviceHelloFrame["capabilities"] | null) ?? undefined,
		defaultCwd: row.defaultCwd,
	};
}

export async function getDeviceConnectionDiagnostics(
	deviceId: string,
): Promise<DeviceConnectionDiagnostics | null> {
	const row = await readQueryFirst(
		db.query.remoteDevices.findMany({
			limit: 1,
			where: and(eq(remoteDevices.id, deviceId), isNull(remoteDevices.revokedAt)),
		}),
		{ executionPolicy: "worker-required" },
	);
	if (!row) return null;
	const persisted = persistedDiagnosticFields(row);
	const conn = connections.get(deviceId);
	if (conn) {
		return {
			deviceId,
			mode: row.connectionMode,
			online: true,
			stage: "ready",
			rpc: rpcDiagnostics(conn),
			directUrl: row.directUrl,
			...persisted,
			lastEventAt: conn.connectedAt,
			agentVersion: conn.hello?.agentVersion ?? row.agentVersion ?? undefined,
			protocolVersion: conn.hello?.protocolVersion,
			platform: conn.hello?.platform ?? persisted.platform,
			capabilities: conn.hello?.capabilities ?? persisted.capabilities,
			defaultCwd: conn.hello?.defaultCwd ?? row.defaultCwd,
		};
	}
	if (row.connectionMode === "reverse") {
		return {
			deviceId,
			mode: "reverse",
			online: false,
			stage: "waiting_for_executor",
			...persisted,
		};
	}
	const state = directDials.get(deviceId);
	if (!state) {
		return {
			deviceId,
			mode: "direct",
			online: false,
			stage: "idle",
			directUrl: row.directUrl,
			...persisted,
		};
	}
	const readyState = state.ws?.readyState;
	let stage: DeviceConnectionDiagnostics["stage"] = "offline";
	if (readyState === 0) stage = "connecting";
	else if (readyState === 1 && state.auth?.executorVerified) stage = "waiting_hello";
	else if (readyState === 1 && state.authenticating) stage = "authenticating";
	else if (readyState === 1) stage = "waiting_auth_init";
	else if (state.reconnectTimer) stage = "reconnect_wait";
	return {
		deviceId,
		mode: "direct",
		online: false,
		stage,
		directUrl: row.directUrl,
		socketState: socketStateLabel(readyState),
		lastError: state.lastError,
		lastEventAt: state.lastEventAt,
		...persisted,
	};
}

export async function testDeviceConnection(
	deviceId: string,
): Promise<DeviceConnectionTestResult | null> {
	const row = await readQueryFirst(
		db.query.remoteDevices.findMany({
			limit: 1,
			where: and(eq(remoteDevices.id, deviceId), isNull(remoteDevices.revokedAt)),
		}),
		{ executionPolicy: "worker-required" },
	);
	if (!row) return null;
	const startedAt = Date.now();
	if (!connections.has(deviceId) && row.connectionMode === "direct" && row.directUrl) {
		startDirectDial(deviceId, row.directUrl);
		const deadline = Date.now() + DEVICE_HANDSHAKE_TIMEOUT_MS;
		while (!connections.has(deviceId) && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}

	const diagnostics = await getDeviceConnectionDiagnostics(deviceId);
	if (!diagnostics) return null;
	if (!connections.has(deviceId)) {
		return {
			ok: false,
			stage: diagnostics.stage,
			latencyMs: Date.now() - startedAt,
			message: row.connectionMode === "direct" ? (diagnostics.lastError ?? undefined) : undefined,
			diagnostics,
		};
	}

	try {
		await sendRpc(deviceId, "system.ping", {}, { timeoutMs: 5_000 });
		return {
			ok: true,
			stage: "rpc_ready",
			latencyMs: Date.now() - startedAt,
			diagnostics: (await getDeviceConnectionDiagnostics(deviceId)) ?? diagnostics,
		};
	} catch (err) {
		return {
			ok: false,
			stage: "rpc_failed",
			latencyMs: Date.now() - startedAt,
			message: err instanceof Error ? err.message : String(err),
			diagnostics: (await getDeviceConnectionDiagnostics(deviceId)) ?? diagnostics,
		};
	}
}

function scheduleDirectReconnect(state: DirectDialState): void {
	if (state.stopped) return;
	if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
	const delay = state.backoffMs;
	state.backoffMs = Math.min(state.backoffMs * 2, DIRECT_DIAL_MAX_BACKOFF_MS);
	state.reconnectTimer = setTimeout(() => void dialDirect(state), delay);
}

async function dialDirect(state: DirectDialState): Promise<void> {
	if (state.stopped) return;
	state.reconnectTimer = null;
	if (!state.local) {
		if (!(await authorizeDirectDial(state))) return;
	}
	await openDirectSocket(state);
}

/** A direct device's row and OAuth policy still allow dialing it. */
async function authorizeDirectDial(state: DirectDialState): Promise<boolean> {
	try {
		const row = await getDeviceRowForDial(state.deviceId);
		if (state.stopped) return false;
		if (!row) {
			haltUnauthorizedDirectDial(
				state,
				"Device is revoked or no longer configured for direct dial",
			);
			return false;
		}
		const authorization = await resolveOAuthDeviceRuntimeAuthorization(row);
		if (state.stopped) return false;
		if (!authorization.allowed) {
			haltUnauthorizedDirectDial(
				state,
				authorization.reason ?? "OAuth device authorization is inactive",
			);
			return false;
		}
		return true;
	} catch (err) {
		state.lastError = err instanceof Error ? err.message : String(err);
		state.lastEventAt = Date.now();
		logger.warn("Direct device authorization check failed", {
			deviceId: state.deviceId,
			error: state.lastError,
		});
		scheduleDirectReconnect(state);
		return false;
	}
}

async function openDirectSocket(state: DirectDialState): Promise<void> {
	let ws: WebSocket;
	try {
		ws = new WebSocket(state.url);
	} catch (err) {
		state.lastError = err instanceof Error ? err.message : String(err);
		state.lastEventAt = Date.now();
		logger.warn("Direct dial failed to open", {
			deviceId: state.deviceId,
			error: state.lastError,
		});
		scheduleDirectReconnect(state);
		return;
	}
	if (state.stopped) {
		ws.close();
		return;
	}
	state.ws = ws;

	const send = (data: string | ArrayBuffer) => {
		if (ws.readyState !== WebSocket.OPEN) {
			throw new Error("Device WebSocket frame was not accepted: socket is not open");
		}
		ws.send(data);
	};
	const transport: DeviceTransport = {
		send,
		sendBinary: (data: Uint8Array) => send(toArrayBuffer(data)),
		isOpen: () => ws.readyState === WebSocket.OPEN,
		bufferedAmount: () => ws.bufferedAmount ?? 0,
		close: (code: number, reason: string) => {
			try {
				ws.close(code, reason);
			} catch {
				// dead
			}
		},
	};

	ws.addEventListener("open", () => {
		if (state.ws !== ws || state.stopped) return;
		logger.info("Direct dial connected", { deviceId: state.deviceId, url: state.url });
		state.backoffMs = DIRECT_DIAL_MIN_BACKOFF_MS;
		state.authenticating = false;
		state.auth = null;
		state.lastError = null;
		state.lastEventAt = Date.now();
		if (state.handshakeTimer) clearTimeout(state.handshakeTimer);
		state.handshakeTimer = setTimeout(() => {
			if (state.ws !== ws || connections.get(state.deviceId)?.transport === transport) return;
			transport.close(1008, "handshake timeout");
		}, DEVICE_HANDSHAKE_TIMEOUT_MS);
	});

	ws.addEventListener("message", (ev: MessageEvent) => {
		void handleDirectMessage(state, ws, transport, ev.data).catch((err: unknown) => {
			state.lastError = err instanceof Error ? err.message : String(err);
			state.lastEventAt = Date.now();
			logger.warn("Direct device handshake/message failed", {
				deviceId: state.deviceId,
				error: state.lastError,
			});
			transport.close(1011, "device message failed");
		});
	});

	ws.addEventListener("close", (event: CloseEvent) => {
		const deviceId = state.deviceId;
		state.lastError =
			event.reason || (event.code ? `WebSocket closed (${event.code})` : "WebSocket closed");
		state.lastEventAt = Date.now();
		teardownConnection(deviceId, transport);
		if (state.ws !== ws) return;
		if (state.handshakeTimer) clearTimeout(state.handshakeTimer);
		state.handshakeTimer = null;
		state.authenticating = false;
		state.auth = null;
		state.ws = null;
		if (!state.stopped) scheduleDirectReconnect(state);
	});

	ws.addEventListener("error", () => {
		// The close handler drives reconnect; retain a concise diagnostic for the UI.
		state.lastError = "WebSocket connection error";
		state.lastEventAt = Date.now();
		logger.debug("Direct dial socket error", { deviceId: state.deviceId });
	});
}

async function handleDirectMessage(
	state: DirectDialState,
	ws: WebSocket,
	transport: DeviceTransport,
	raw: unknown,
): Promise<void> {
	if (state.stopped || state.ws !== ws) return;
	const liveConnection = connections.get(state.deviceId);
	const authenticated = liveConnection?.transport === transport;

	// Binary transfer data is forbidden until the final hello_ack has been sent.
	// Browser WebSocket implementations usually expose ArrayBuffer/Blob, while
	// Bun may deliver Buffer/Uint8Array (ArrayBufferView) for the same frame.
	if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
		if (!authenticated) {
			transport.close(1008, "binary before authentication");
			return;
		}
		const bytes =
			raw instanceof ArrayBuffer
				? new Uint8Array(raw)
				: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
		await handleBinaryFrame(state.deviceId, bytes);
		return;
	}
	if (typeof Blob !== "undefined" && raw instanceof Blob) {
		if (!authenticated) {
			transport.close(1008, "binary before authentication");
			return;
		}
		await handleBinaryFrame(state.deviceId, new Uint8Array(await raw.arrayBuffer()));
		return;
	}

	let frame: { type?: string };
	try {
		const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw as ArrayBuffer);
		frame = JSON.parse(text);
	} catch {
		transport.close(1002, "invalid JSON frame");
		return;
	}
	if (!frame || typeof frame.type !== "string") {
		transport.close(1002, "invalid frame");
		return;
	}

	if (frame.type === "ping" || frame.type === "pong") {
		if (frame.type === "ping") {
			try {
				transport.send(JSON.stringify({ type: "pong" }));
			} catch {
				// dead
			}
		}
		return;
	}

	if (authenticated) {
		if (frame.type === "auth_init" || frame.type === "auth_proof" || frame.type === "hello") {
			transport.close(1002, "duplicate handshake frame");
			return;
		}
		processAuthenticatedFrame(state.deviceId, transport, frame);
		return;
	}

	if (
		frame.type === "rpc" ||
		frame.type === "rpc_cancel" ||
		frame.type === "rpc_result" ||
		frame.type === "rpc_stream"
	) {
		transport.close(1008, `${frame.type} before authentication`);
		return;
	}

	if (frame.type === "auth_init") {
		await handleDirectAuthInit(state, ws, transport, frame as unknown as DeviceAuthInitFrame);
		return;
	}
	if (frame.type === "auth_proof") {
		handleDirectAuthProof(state, transport, frame as unknown as DeviceAuthProofFrame);
		return;
	}
	if (frame.type === "hello") {
		const auth = state.auth;
		if (!auth?.executorVerified) {
			transport.close(1008, "hello before mutual authentication");
			return;
		}
		const hello = frame as unknown as DeviceHelloFrame;
		if (hello.deviceRef !== auth.deviceRef) {
			transport.close(1008, "hello device mismatch");
			return;
		}
		const registered = auth.row
			? await registerConnection(transport, hello, auth.row, (reason) => {
					haltUnauthorizedDirectDial(state, reason, false);
				})
			: state.local
				? registerLocalConnection(state.deviceId, transport, hello)
				: null;
		if (registered) {
			if (state.handshakeTimer) clearTimeout(state.handshakeTimer);
			state.handshakeTimer = null;
			state.auth = null;
		}
		return;
	}

	transport.close(1002, "unexpected pre-authentication frame");
}

async function handleDirectAuthInit(
	state: DirectDialState,
	ws: WebSocket,
	transport: DeviceTransport,
	frame: DeviceAuthInitFrame,
): Promise<void> {
	if (state.auth || state.authenticating) {
		transport.close(1002, "duplicate auth init");
		return;
	}
	if (
		frame.authVersion !== DEVICE_AUTH_VERSION ||
		!frame.deviceRef ||
		!isValidDeviceAuthNonce(frame.executorNonce)
	) {
		transport.close(1008, "invalid auth init");
		return;
	}

	state.authenticating = true;
	try {
		let row: RemoteDeviceRow | null = null;
		let tokenHash: string;
		if (state.local) {
			if (frame.deviceRef !== state.local.deviceRef) {
				transport.close(1008, "device identity mismatch");
				return;
			}
			tokenHash = state.local.tokenHash;
		} else {
			row = await getDeviceRowForDial(state.deviceId);
			if (state.stopped || state.ws !== ws) return;
			if (!row || (frame.deviceRef !== row.slug && frame.deviceRef !== row.id)) {
				transport.close(1008, "device identity mismatch");
				return;
			}
			tokenHash = row.tokenHash;
		}
		const key = deviceAuthKeyFromTokenHash(tokenHash);
		if (!key) {
			logger.error("Direct device has invalid token hash", { deviceId: state.deviceId });
			transport.close(1011, "invalid server credential");
			return;
		}
		const serverNonce = generateDeviceAuthNonce();
		state.auth = {
			row,
			deviceRef: frame.deviceRef,
			executorNonce: frame.executorNonce,
			serverNonce,
			key,
			executorVerified: false,
		};
		const proof = createDeviceAuthProof(key, {
			authVersion: DEVICE_AUTH_VERSION,
			deviceRef: frame.deviceRef,
			executorNonce: frame.executorNonce,
			serverNonce,
			role: "server",
		});
		transport.send(
			JSON.stringify({
				type: "auth_challenge",
				authVersion: DEVICE_AUTH_VERSION,
				deviceRef: frame.deviceRef,
				executorNonce: frame.executorNonce,
				serverNonce,
				proof,
			}),
		);
	} finally {
		state.authenticating = false;
	}
}

function handleDirectAuthProof(
	state: DirectDialState,
	transport: DeviceTransport,
	frame: DeviceAuthProofFrame,
): void {
	const auth = state.auth;
	if (
		!auth ||
		auth.executorVerified ||
		frame.authVersion !== DEVICE_AUTH_VERSION ||
		frame.deviceRef !== auth.deviceRef ||
		frame.executorNonce !== auth.executorNonce ||
		frame.serverNonce !== auth.serverNonce
	) {
		transport.close(1008, "invalid auth proof context");
		return;
	}
	const valid = verifyDeviceAuthProof(
		auth.key,
		{
			authVersion: DEVICE_AUTH_VERSION,
			deviceRef: auth.deviceRef,
			executorNonce: auth.executorNonce,
			serverNonce: auth.serverNonce,
			role: "executor",
		},
		frame.proof,
	);
	if (!valid) {
		transport.close(1008, "executor authentication failed");
		return;
	}
	auth.executorVerified = true;
}

/** Fetch the configured, non-revoked direct device row for a dial. */
async function getDeviceRowForDial(deviceId: string) {
	const row = await readQueryFirst(
		db.query.remoteDevices.findMany({ limit: 1, where: eq(remoteDevices.id, deviceId) }),
		{ executionPolicy: "worker-required" },
	);
	return row && !row.revokedAt && row.connectionMode === "direct" ? row : null;
}

/**
 * Reconcile direct-mode dials with the DB: start dials for direct devices that
 * aren't yet dialing, and stop dials for devices that no longer qualify.
 */
export async function reconcileDirectDials(): Promise<void> {
	const rows = await readQuery(
		db.query.remoteDevices.findMany({
			where: isNull(remoteDevices.revokedAt),
		}),
		{ executionPolicy: "worker-required" },
	);
	const wanted = new Map<string, string>();
	for (const row of rows) {
		if (row.connectionMode === "direct" && row.directUrl) {
			wanted.set(row.id, row.directUrl);
		}
	}
	// Start/refresh wanted dials.
	for (const [deviceId, url] of wanted) {
		const existing = directDials.get(deviceId);
		if (!existing || existing.url !== url) {
			startDirectDial(deviceId, url);
		}
	}
	// Stop dials no longer wanted.
	for (const deviceId of [...directDials.keys()]) {
		// The local executor's loop belongs to its supervisor, not to device rows.
		if (!wanted.has(deviceId) && !isLocalExecutorEndpoint(deviceId)) stopDirectDial(deviceId);
	}
}

// ── Startup wiring ─────────────────────────────────────────────────────────────

/**
 * The executor backend for a connected endpoint, or null when it is not connected.
 * Feeds the handshake platform, default cwd and capability declaration into the
 * backend so tools can resolve paths on the executor's machine without treating a
 * legacy executor's lexical path as canonical.
 */
export function executorBackendFor(endpointId: string): ExecutorBackend | null {
	const conn = connections.get(endpointId);
	if (!conn) return null;
	const hello = conn.hello;
	const platform = hello
		? {
				os: hello.platform.os,
				arch: hello.platform.arch,
				shellPath: hello.platform.shellPath,
				shellType: hello.platform.shellType,
				shellLoginWrap: hello.platform.shellLoginWrap,
			}
		: undefined;
	const supportsFsStatResolvedPath = hello
		? deviceHasFeature(hello.capabilities, FS_STAT_RESOLVED_PATH_FEATURE)
		: undefined;
	const supportsFsReadAtomicResolvedPath = hello
		? deviceHasFeature(hello.capabilities, FS_READ_ATOMIC_RESOLVED_PATH_FEATURE)
		: undefined;
	const supportsFsWriteAtomicResolvedPath = hello
		? deviceHasFeature(hello.capabilities, FS_WRITE_ATOMIC_RESOLVED_PATH_FEATURE)
		: undefined;
	return createExecutorBackend(endpointId, {
		connectionGeneration: ensureConnectionGeneration(conn),
		platform,
		defaultCwd: hello?.defaultCwd ?? null,
		supportsFsStatResolvedPath,
		supportsFsReadAtomicResolvedPath,
		supportsFsWriteAtomicResolvedPath,
	});
}

let initialized = false;

/**
 * Register the device executor backend resolver + lifecycle listeners. Called once during
 * server startup. On boot, all devices are marked offline until they reconnect.
 */
export function initDeviceConnectionService(): void {
	if (initialized) return;
	initialized = true;

	// The local executor serves sessions only; agent tools never route to it.
	setExecutorBackendResolver((deviceId) =>
		isLocalExecutorEndpoint(deviceId) ? null : executorBackendFor(deviceId),
	);

	eventBus.on("device:revoked", ({ deviceId }) => disconnectDevice(deviceId, "device revoked"));
	eventBus.on("device:token-rotated", ({ deviceId }) =>
		disconnectDevice(deviceId, "token rotated"),
	);
	// Any device create/update may add, remove, or repoint a direct-mode URL.
	eventBus.on("device:changed", () => {
		void reconcileDirectDials();
	});

	// Reset stale online flags left over from a previous process. A device that was online
	// then, or seen shortly before, is reconnecting rather than gone (`isDeviceReconnecting`).
	const bootAt = Date.now();
	void readQuery(
		db.query.remoteDevices.findMany({
			columns: { id: true, status: true, lastSeenAt: true },
			where: isNull(remoteDevices.revokedAt),
		}),
	)
		.then((rows) => {
			for (const row of rows) {
				if (connections.has(row.id) || lastConnectedAt.has(row.id)) continue;
				const seen = row.status === "online" ? bootAt : Date.parse(row.lastSeenAt ?? "");
				if (Number.isFinite(seen)) lastConnectedAt.set(row.id, seen);
			}
		})
		.catch((error) =>
			logger.warn("Device reconnect grace could not be seeded", { error: String(error) }),
		)
		.then(() => {
			// A device that dialed in while the read ran is live; leave its row alone.
			const live = [...connections.keys()];
			const stale = eq(remoteDevices.status, "online");
			return db
				.update(remoteDevices)
				.set({ status: "offline" })
				.where(live.length ? and(stale, notInArray(remoteDevices.id, live)) : stale);
		})
		.then(() => {
			// Start outbound dials for any direct-mode devices.
			void reconcileDirectDials();
		});
}
