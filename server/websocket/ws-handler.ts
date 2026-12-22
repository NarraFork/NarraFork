import { Buffer } from "node:buffer";
import { isLiveFrame } from "@shared/outline-live-protocol";
import type { ServerWebSocket } from "bun";
import { isChunkFrame } from "../lib/agent/execution/rpc-types";
import { resolveLiveSession } from "../lib/auth";
import { eventBus } from "../lib/event-bus";
import { hotSafe, hotTimer, hotTimerClear } from "../lib/hot-safe";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import {
	describeCurrentMainThreadEntry,
	isMainThreadEntryTimingEnabled,
	runMainThreadEntry,
} from "../lib/main-thread/entries";
import { runReadFanoutWebSocketScope } from "../lib/read-fanout-diagnostics";
import { settings } from "../lib/settings";
import { isUnattendedShutdownFenced } from "../lib/shutdown-activity";
import { currentSqlTraceSpan, runInSqlTraceSpan, startSqlTraceSpan } from "../lib/sql-trace";
import type { VNetClientMessage } from "../lib/vnet/types";
import {
	type DeviceWSData,
	getDeviceConnections,
	handleDeviceWS,
} from "../services/device-connection-service";
import type { VerifiedPublicShare } from "../services/public-narrator-share-service";
import {
	handleExternalNarratorWS,
	rejectOversizedExternalNarratorFrame,
} from "./external-narrator-ws";
import type { ExternalNarratorWSData } from "./external-narrator-ws-types";
import {
	getNarratorConnections,
	handleNarratorWS,
	type NarratorClientMessage,
	type NarratorWSData,
} from "./narrator-ws";
import {
	closeAllExternalNarratorConnections,
	closeExternalNarratorConnectionForAuthLoss,
	type ExternalNarratorWS,
	getExternalNarratorConnections,
	sendExternalNarratorFrame,
} from "./oauth-connection-registry";
import { drainOutlineLive, handleOutlineLiveBinary } from "./outline-live-ws";
import { SessionRevalidation } from "./session-revalidation";
import {
	dropUnauthorizedTerminalSubscriptions,
	getTerminalConnections,
	handleTerminalWS,
	type TerminalWSData,
} from "./terminal-ws";
import { getVNetConnections, handleVNetWS, type VNetWSData } from "./vnet-ws";

// === Unified WS data type ===

/**
 * The session a socket was opened with.
 *
 * The upgrade verifies the session token once and the socket then lives as long as
 * the TCP connection does, so the server re-checks the session itself: when the known
 * expiry passes (the session may have slid forward meanwhile) and whenever the user's
 * authorization changes (logout, revocation, role change).
 */
export interface SessionWSAuth {
	/** Last known expiry (unix seconds) of the session. */
	sessionExp?: number;
	/** `auth_sessions.id`, for re-checking the session. */
	sessionId?: string;
	/** `sub` of that token, for logging when the connection is dropped. */
	sessionUserId?: string;
}

export type WSData =
	| ({ channel: "narrator" } & NarratorWSData & SessionWSAuth)
	| ({ channel: "external-narrator" } & ExternalNarratorWSData)
	| ({ channel: "terminal" } & TerminalWSData & SessionWSAuth)
	| ({ channel: "vnet" } & VNetWSData)
	| ({ channel: "device" } & DeviceWSData);

const POSTGRES_UNSUPPORTED_NARRATOR_WS_PATHS = new Set([
	"/ws/narrator",
	"/ws/external/v1/narrators",
]);

/**
 * Refuse narrator WebSocket upgrades while their subscribe/send paths still depend on the
 * SQLite-shaped narrator domain. This is called at the Bun upgrade boundary before JWT/OAuth
 * validation, user lookup, ticket consumption, or `server.upgrade`; unrelated WS channels remain
 * available on PostgreSQL.
 */
export function narratorWebSocketBackendRefusal(
	pathname: string,
	backend: string,
): Response | null {
	if (backend !== "postgres" || !POSTGRES_UNSUPPORTED_NARRATOR_WS_PATHS.has(pathname)) return null;
	return Response.json(
		{
			error: "Narrator WebSocket is not yet supported on the PostgreSQL backend",
			code: "POSTGRES_UNSUPPORTED",
		},
		{ status: 503 },
	);
}

let acceptingWebSocketMessages = true;
const activeWebSocketHandlers = new Set<Promise<void>>();

export function hasActiveWebSocketHandlers(): boolean {
	return activeWebSocketHandlers.size > 0;
}

function trackWebSocketHandler(work: Promise<void>, onError: (error: unknown) => void): void {
	const tracked = work.catch(onError);
	// The message's SQL trace span (see `message()`) ends once its handler has settled.
	const sqlSpan = currentSqlTraceSpan();
	if (sqlSpan?.kind === "ws" && !sqlSpan.claimed) {
		sqlSpan.claimed = true;
		void tracked.then(() => sqlSpan.end());
	}
	activeWebSocketHandlers.add(tracked);
	void tracked.then(
		() => activeWebSocketHandlers.delete(tracked),
		() => activeWebSocketHandlers.delete(tracked),
	);
}

/** Wait until every application-level WS message handler that started before shutdown settles. */
export async function waitForWebSocketActivityDrain(): Promise<void> {
	while (activeWebSocketHandlers.size > 0) {
		await Promise.allSettled([...activeWebSocketHandlers]);
	}
}

/**
 * Determine channel from the upgrade URL path and build initial WSData.
 * Returns null if the path doesn't match any known WS endpoint.
 */
export function resolveExternalNarratorWSData(
	authSnapshot: ExternalNarratorWSData["authSnapshot"],
): WSData {
	return {
		channel: "external-narrator",
		connectedAt: Date.now(),
		lastPongAt: Date.now(),
		connectionId: `oauth-ws:${generateId()}`,
		integrationSubscriptions: new Map(),
		toolSubscriptions: new Map(),
		authSnapshot,
		controlTokens: 40,
		writeTokens: 10,
		rateUpdatedAt: Date.now(),
		controlLimited: false,
		writeLimited: false,
	};
}

export function resolveWSData(
	url: URL,
	userInfo?: {
		userId: string;
		username: string;
		avatarColor: string | null;
		avatarImageId: string | null;
		/** Live role, used by the narrator subscribe path's admin short-circuit. */
		role?: string;
	},
	vnetAuth?: VNetWSData["auth"],
	sessionAuth?: SessionWSAuth,
	/** Anonymous public-share credential (verified at the upgrade boundary). */
	publicShare?: VerifiedPublicShare,
): WSData | null {
	if (url.pathname === "/ws/narrator" || url.pathname.startsWith("/ws/narrator?")) {
		return {
			channel: "narrator",
			connectedAt: Date.now(),
			lastPongAt: Date.now(),
			subscribedNarrators: new Set(),
			catchingUpNarrators: new Map(),
			catchUpBuffers: new Map(),
			subscribedChatRooms: new Set(),
			userId: userInfo?.userId,
			username: userInfo?.username,
			avatarColor: userInfo?.avatarColor,
			avatarImageId: userInfo?.avatarImageId,
			userRole: userInfo?.role,
			...(publicShare ? { publicShare } : {}),
			sessionExp: sessionAuth?.sessionExp,
			sessionId: sessionAuth?.sessionId,
			sessionUserId: sessionAuth?.sessionUserId,
		};
	}
	if (url.pathname === "/ws/terminal" || url.pathname.startsWith("/ws/terminal?")) {
		return {
			channel: "terminal",
			connectedAt: Date.now(),
			lastPongAt: Date.now(),
			subscribedTerminals: new Set(),
			userId: userInfo?.userId,
			userRole: userInfo?.role,
			sessionExp: sessionAuth?.sessionExp,
			sessionId: sessionAuth?.sessionId,
			sessionUserId: sessionAuth?.sessionUserId,
		};
	}
	if (url.pathname === "/ws/vnet" || url.pathname.startsWith("/ws/vnet?")) {
		return {
			channel: "vnet",
			connectedAt: Date.now(),
			lastPongAt: Date.now(),
			auth: vnetAuth ?? { kind: "anonymous" },
		};
	}
	if (url.pathname === "/ws/device" || url.pathname.startsWith("/ws/device?")) {
		return {
			channel: "device",
			connectedAt: Date.now(),
			lastPongAt: Date.now(),
			authenticated: false,
		};
	}
	return null;
}

// === Heartbeat ===

const HEARTBEAT_INTERVAL_MS = 30_000;
const HEARTBEAT_TIMEOUT_MS = 90_000;

const pingPayload = JSON.stringify({ type: "ping" });

const HEARTBEAT_KEY = "narrafork.heartbeatTimer";

/**
 * Close code for "your credential expired, reconnect with a fresh one".
 * Mirrors the external OAuth narrator channel so clients have one convention.
 */
const SESSION_EXPIRED_CLOSE_CODE = 4001;

/**
 * Whether a session-authenticated socket has outlived the token that opened it.
 *
 * Connections opened before this snapshot existed (or by paths that do not carry
 * a session token) have no `sessionExp` and are left alone — the heartbeat timeout
 * still governs them.
 */
function isSessionWSExpired(data: SessionWSAuth, nowSeconds: number): boolean {
	const exp = data.sessionExp;
	if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= 0) return false;
	return exp <= nowSeconds;
}

type SessionSocket = ServerWebSocket<WSData & { channel: "narrator" | "terminal" }>;

function closeFinishedSessionSocket(ws: SessionSocket): void {
	sessionRevalidation.forget(ws);
	logger.debug("Closing WS whose session ended", {
		channel: ws.data.channel,
		userId: ws.data.sessionUserId,
		connectedAt: ws.data.connectedAt,
	});
	// Delegate to the channel handler so subscriptions / presence are cleaned up.
	if (ws.data.channel === "narrator") {
		handleNarratorWS.close(ws as ServerWebSocket<WSData & { channel: "narrator" }>);
	} else {
		handleTerminalWS.close(ws as ServerWebSocket<WSData & { channel: "terminal" }>);
	}
	try {
		ws.close(SESSION_EXPIRED_CLOSE_CODE, "session ended");
	} catch {
		// already dead
	}
}

/**
 * Re-read the session behind each socket: close the ones whose session ended, and
 * refresh the expiry and live role of the rest. A storage failure keeps the socket —
 * it must not read as "your session is gone".
 */
function reportSessionRevalidationFailure(error: unknown): void {
	try {
		logger.warn("WS session revalidation round failed", {
			errorType: error instanceof Error ? "Error" : typeof error,
		});
	} catch {
		// Background diagnostics must not create an unhandled rejection.
	}
}

/** Subscription checks share the session round's identity, epoch and stop guard. */
function revalidateTerminalSubscriptions(
	ws: SessionSocket,
	isCurrent: () => boolean,
): Promise<void> | undefined {
	if (ws.data.channel !== "terminal") return;
	const terminal = ws as ServerWebSocket<WSData & { channel: "terminal" }>;
	return dropUnauthorizedTerminalSubscriptions([terminal], isCurrent).then(() => {});
}

const sessionRevalidationOptions = {
	onRoundError: reportSessionRevalidationFailure,
	read: resolveLiveSession,
	afterReadFailure: revalidateTerminalSubscriptions,
	apply(
		ws: SessionSocket,
		session: Awaited<ReturnType<typeof resolveLiveSession>>,
		isCurrent: () => boolean,
	) {
		if (!session || session.sub !== ws.data.sessionUserId) {
			closeFinishedSessionSocket(ws);
			return;
		}
		ws.data.sessionExp = session.exp;
		// Both channels authorize with the live role (a demoted admin loses its shortcut).
		ws.data.userRole = session.role;
		return revalidateTerminalSubscriptions(ws, isCurrent);
	},
	withoutSession(ws: SessionSocket, isCurrent: () => boolean) {
		if (isSessionWSExpired(ws.data, Math.floor(Date.now() / 1000))) {
			closeFinishedSessionSocket(ws);
			return;
		}
		return revalidateTerminalSubscriptions(ws, isCurrent);
	},
	onError(ws: SessionSocket, error: unknown) {
		logger.warn("Failed to re-check WS session", {
			userId: ws.data.sessionUserId,
			error: error instanceof Error ? error.name : "UnknownError",
		});
	},
};
const sessionRevalidation = hotSafe(
	"narrafork.wsSessionRevalidation",
	() => new SessionRevalidation(sessionRevalidationOptions),
);
Object.setPrototypeOf(sessionRevalidation, SessionRevalidation.prototype);
sessionRevalidation.configure(sessionRevalidationOptions);

export function revalidateSessionSockets(sockets: readonly SessionSocket[]): Promise<void> {
	return sessionRevalidation.revalidate(sockets);
}

/** Re-check a user's session sockets whenever their authorization changes. */
const authChangeWatch = hotSafe("narrafork.wsAuthChangeWatch", () => ({
	handler: null as ((event: { userId?: string }) => void) | null,
}));

function watchAuthChanges(): void {
	if (authChangeWatch.handler) eventBus.off("auth:changed", authChangeWatch.handler);
	authChangeWatch.handler = (event) => {
		const affected: SessionSocket[] = [];
		for (const ws of getNarratorConnections()) {
			if (!event.userId || ws.data.sessionUserId === event.userId) affected.push(ws);
		}
		for (const ws of getTerminalConnections()) {
			if (!event.userId || ws.data.sessionUserId === event.userId) affected.push(ws);
		}
		void sessionRevalidation
			.invalidate(affected, (ws) => !event.userId || ws.data.sessionUserId === event.userId)
			.catch(reportSessionRevalidationFailure);
	};
	eventBus.on("auth:changed", authChangeWatch.handler);
}

export function startHeartbeat() {
	sessionRevalidation.start();
	watchAuthChanges();
	hotTimer(HEARTBEAT_KEY, () =>
		setInterval(() => {
			const now = Date.now();
			const staleNarrator: Array<ServerWebSocket<WSData & { channel: "narrator" }>> = [];
			const staleExternalNarrator: ExternalNarratorWS[] = [];
			const staleTerminal: Array<ServerWebSocket<WSData & { channel: "terminal" }>> = [];
			const staleVNet: Array<ServerWebSocket<WSData & { channel: "vnet" }>> = [];
			const staleDevice: Array<ServerWebSocket<WSData & { channel: "device" }>> = [];
			const expiredSession: Array<ServerWebSocket<WSData & { channel: "narrator" | "terminal" }>> =
				[];
			const nowSeconds = Math.floor(now / 1000);

			for (const ws of getNarratorConnections()) {
				if (isSessionWSExpired(ws.data, nowSeconds)) {
					expiredSession.push(ws);
					continue;
				}
				if (now - ws.data.lastPongAt > HEARTBEAT_TIMEOUT_MS) {
					staleNarrator.push(ws);
					continue;
				}
				try {
					ws.send(pingPayload);
				} catch {
					staleNarrator.push(ws);
				}
			}

			for (const ws of getExternalNarratorConnections()) {
				if (Date.parse(ws.data.authSnapshot.oauth.expiresAt) <= now) {
					closeExternalNarratorConnectionForAuthLoss(
						ws,
						"TOKEN_EXPIRED",
						"OAuth access token has expired",
						4001,
					);
					continue;
				}
				if (now - ws.data.lastPongAt > HEARTBEAT_TIMEOUT_MS) {
					staleExternalNarrator.push(ws);
					continue;
				}
				if (!sendExternalNarratorFrame(ws, { type: "ping" })) {
					staleExternalNarrator.push(ws);
				}
			}

			for (const ws of getTerminalConnections()) {
				if (isSessionWSExpired(ws.data, nowSeconds)) {
					expiredSession.push(ws);
					continue;
				}
				if (now - ws.data.lastPongAt > HEARTBEAT_TIMEOUT_MS) {
					staleTerminal.push(ws);
					continue;
				}
				try {
					ws.send(pingPayload);
				} catch {
					staleTerminal.push(ws);
				}
			}

			for (const ws of getVNetConnections()) {
				if (now - ws.data.lastPongAt > HEARTBEAT_TIMEOUT_MS) {
					staleVNet.push(ws);
					continue;
				}
				try {
					ws.send(pingPayload);
				} catch {
					staleVNet.push(ws);
				}
			}

			for (const ws of getDeviceConnections()) {
				if (now - ws.data.lastPongAt > HEARTBEAT_TIMEOUT_MS) {
					staleDevice.push(ws);
					continue;
				}
				try {
					ws.send(pingPayload);
				} catch {
					staleDevice.push(ws);
				}
			}

			// The known expiry passed, but the session may have slid forward since: re-check.
			if (expiredSession.length > 0) {
				void revalidateSessionSockets(expiredSession).catch(reportSessionRevalidationFailure);
			}

			for (const ws of staleNarrator) {
				// Delegate to the channel handler so presence / stats are cleaned up
				handleNarratorWS.close(ws);
				try {
					ws.close(1000, "heartbeat timeout");
				} catch {
					// already dead
				}
			}

			for (const ws of staleExternalNarrator) {
				handleExternalNarratorWS.close(ws);
				try {
					ws.close(1000, "heartbeat timeout");
				} catch {
					// already dead
				}
			}

			for (const ws of staleTerminal) {
				logger.debug("Closing stale terminal WS (heartbeat timeout)", {
					connectedAt: ws.data.connectedAt,
					lastPongAt: ws.data.lastPongAt,
				});
				// Delegate to the channel handler so subscriptions are cleaned up
				handleTerminalWS.close(ws);
				try {
					ws.close(1000, "heartbeat timeout");
				} catch {
					// already dead
				}
			}

			for (const ws of staleVNet) {
				logger.debug("Closing stale VNet WS (heartbeat timeout)", {
					connectedAt: ws.data.connectedAt,
					lastPongAt: ws.data.lastPongAt,
				});
				handleVNetWS.close(ws);
				try {
					ws.close(1000, "heartbeat timeout");
				} catch {
					// already dead
				}
			}

			for (const ws of staleDevice) {
				logger.debug("Closing stale device WS (heartbeat timeout)", {
					connectedAt: ws.data.connectedAt,
					lastPongAt: ws.data.lastPongAt,
				});
				handleDeviceWS.close(ws);
				try {
					ws.close(1000, "heartbeat timeout");
				} catch {
					// already dead
				}
			}
		}, HEARTBEAT_INTERVAL_MS),
	);
}

export function stopHeartbeat() {
	hotTimerClear(HEARTBEAT_KEY);
	sessionRevalidation.stop();
	if (authChangeWatch.handler) eventBus.off("auth:changed", authChangeWatch.handler);
	authChangeWatch.handler = null;
}

/**
 * Explicitly close every active WebSocket connection with a 1001 "Going Away"
 * close frame.  Called during server shutdown so that clients receive a proper
 * TCP FIN and don't leave connections stuck in CLOSE_WAIT / FIN_WAIT_2
 * (especially problematic on Windows where Bun's `server.stop(true)` alone
 * may not send close frames to each peer).
 */
export function closeAllConnections() {
	acceptingWebSocketMessages = false;
	stopHeartbeat();
	closeAllExternalNarratorConnections();
	for (const ws of getNarratorConnections()) {
		try {
			ws.close(1001, "server shutting down");
		} catch {
			// already dead — ignore
		}
	}
	for (const ws of getTerminalConnections()) {
		try {
			ws.close(1001, "server shutting down");
		} catch {
			// already dead — ignore
		}
	}
	for (const ws of getVNetConnections()) {
		try {
			ws.terminate();
		} catch {
			// already dead — ignore
		}
	}
	for (const ws of getDeviceConnections()) {
		try {
			ws.close(1001, "server shutting down");
		} catch {
			// already dead — ignore
		}
	}
}

// === Bun WebSocket handlers ===

/** Route one parsed JSON frame to its channel handler. */
function dispatchParsedMessage(
	ws: ServerWebSocket<WSData>,
	channel: WSData["channel"],
	parsed: unknown,
): void {
	if (channel === "narrator") {
		trackWebSocketHandler(
			runReadFanoutWebSocketScope(channel, (parsed as { type: unknown }).type, () =>
				handleNarratorWS.message(
					ws as ServerWebSocket<WSData & { channel: "narrator" }>,
					parsed as NarratorClientMessage,
				),
			),
			(err) => {
				logger.warn("Narrator WS message handler error", { error: String(err) });
				try {
					ws.send(JSON.stringify({ type: "error", message: "Internal error" }));
				} catch {
					// connection may be dead
				}
			},
		);
	} else if (channel === "external-narrator") {
		trackWebSocketHandler(
			runReadFanoutWebSocketScope(channel, (parsed as { type: unknown }).type, () =>
				handleExternalNarratorWS.message(ws as ExternalNarratorWS, parsed),
			),
			(err) => {
				logger.warn("External narrator WS message handler error", { error: String(err) });
				try {
					ws.send(
						JSON.stringify({
							type: "error",
							code: "INTERNAL_ERROR",
							message: "Internal error",
						}),
					);
				} catch {
					// connection may be dead
				}
			},
		);
	} else if (channel === "terminal") {
		trackWebSocketHandler(
			runReadFanoutWebSocketScope(channel, (parsed as { type: unknown }).type, () =>
				Promise.resolve(
					handleTerminalWS.message(ws as ServerWebSocket<WSData & { channel: "terminal" }>, parsed),
				),
			),
			(err) => logger.warn("Terminal WS message handler error", { error: String(err) }),
		);
	} else if (channel === "vnet") {
		trackWebSocketHandler(
			runReadFanoutWebSocketScope(channel, (parsed as { type: unknown }).type, () =>
				handleVNetWS.message(
					ws as ServerWebSocket<WSData & { channel: "vnet" }>,
					parsed as VNetClientMessage,
				),
			),
			(err) => {
				logger.warn("VNet WS message handler error", { error: String(err) });
				try {
					ws.send(JSON.stringify({ type: "error", message: "Internal error" }));
				} catch {
					// connection may be dead
				}
			},
		);
	} else if (channel === "device") {
		trackWebSocketHandler(
			runReadFanoutWebSocketScope(channel, (parsed as { type: unknown }).type, () =>
				handleDeviceWS.message(ws as ServerWebSocket<WSData & { channel: "device" }>, parsed),
			),
			(err) => logger.warn("Device WS message handler error", { error: String(err) }),
		);
	}
}

const handlers = {
	open(ws: ServerWebSocket<WSData>) {
		if (!acceptingWebSocketMessages || isUnattendedShutdownFenced()) {
			try {
				ws.close(1012, "server shutting down");
			} catch {
				// already dead
			}
			return;
		}
		const { channel } = ws.data;

		if (channel === "narrator") {
			handleNarratorWS.open(ws as ServerWebSocket<WSData & { channel: "narrator" }>);
		} else if (channel === "external-narrator") {
			handleExternalNarratorWS.open(ws as ExternalNarratorWS);
		} else if (channel === "terminal") {
			handleTerminalWS.open(ws as ServerWebSocket<WSData & { channel: "terminal" }>);
		} else if (channel === "vnet") {
			handleVNetWS.open(ws as ServerWebSocket<WSData & { channel: "vnet" }>);
		} else if (channel === "device") {
			handleDeviceWS.open(ws as ServerWebSocket<WSData & { channel: "device" }>);
		}
	},

	message(ws: ServerWebSocket<WSData>, message: string | Buffer) {
		if (isUnattendedShutdownFenced() && acceptingWebSocketMessages) {
			try {
				ws.close(1013, "server checking shutdown readiness");
			} catch {
				// already dead — ignore
			}
			return;
		}
		if (!acceptingWebSocketMessages) {
			try {
				ws.close(1012, "server shutting down");
			} catch {
				// already dead
			}
			return;
		}
		const { channel } = ws.data;

		if (
			channel === "external-narrator" &&
			rejectOversizedExternalNarratorFrame(ws as ExternalNarratorWS, message)
		) {
			return;
		}

		// Narrator channel: binary frames carrying the outline magic byte are outline live
		// session frames (Yjs updates as raw bytes), routed without the JSON parse below.
		if (channel === "narrator" && typeof message !== "string") {
			const bytes = new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
			if (isLiveFrame(bytes)) {
				const narratorWs = ws as ServerWebSocket<WSData & { channel: "narrator" }>;
				narratorWs.data.lastPongAt = Date.now();
				try {
					runReadFanoutWebSocketScope(channel, "outline_binary", () =>
						handleOutlineLiveBinary(narratorWs, bytes),
					);
				} catch (error) {
					logger.warn("Outline live frame handler error", { error: String(error) });
				}
				return;
			}
		}

		// Device channel: binary messages are file-transfer chunk frames. Route
		// them straight to the transfer receiver without JSON parsing. A binary
		// message is one Bun delivers as a Buffer whose first byte is the frame
		// magic; everything else on this channel is JSON text control.
		if (channel === "device" && typeof message !== "string") {
			const bytes = new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
			if (isChunkFrame(bytes)) {
				const maxChunkBytes = (settings.devices?.transferChunkBytes ?? 1024 * 1024) + 64 * 1024;
				if (bytes.byteLength > maxChunkBytes) {
					logger.warn("Device chunk frame rejected: too large", {
						size: bytes.byteLength,
						maxChunkBytes,
					});
					try {
						ws.close(1009, "chunk too large");
					} catch {
						// dead
					}
					return;
				}
				trackWebSocketHandler(
					runReadFanoutWebSocketScope(channel, "binary", () =>
						handleDeviceWS.binaryMessage(
							ws as ServerWebSocket<WSData & { channel: "device" }>,
							bytes,
						),
					),
					(err) => logger.warn("Device WS binary handler error", { error: String(err) }),
				);
				return;
			}
		}

		if (channel === "vnet") {
			const rawBytes =
				typeof message === "string" ? Buffer.byteLength(message) : message.byteLength;
			const maxBytes = settings.vnet?.maxMessageBytes ?? 1024 * 1024;
			if (rawBytes > maxBytes) {
				logger.warn("VNet WS message rejected before parsing: payload too large", {
					rawBytes,
					maxBytes,
				});
				try {
					ws.send(
						JSON.stringify({
							type: "error",
							code: "MESSAGE_TOO_LARGE",
							message: "Message is too large",
						}),
					);
					ws.close(1009, "message too large");
				} catch {
					// connection may be dead
				}
				return;
			}
		} else if (channel === "device") {
			// Device frames carry base64 file/exec payloads. Cap at the configured
			// RPC byte budget, allowing for base64 (~4/3) + framing overhead.
			const rawBytes =
				typeof message === "string" ? Buffer.byteLength(message) : message.byteLength;
			const maxRpcBytes = settings.devices?.maxRpcBytes ?? 10 * 1024 * 1024;
			const maxBytes = Math.ceil(maxRpcBytes * 1.4) + 4096;
			if (rawBytes > maxBytes) {
				logger.warn("Device WS message rejected before parsing: payload too large", {
					rawBytes,
					maxBytes,
				});
				try {
					ws.send(JSON.stringify({ type: "error", code: "MESSAGE_TOO_LARGE" }));
					ws.close(1009, "message too large");
				} catch {
					// connection may be dead
				}
				return;
			}
		}

		const text = typeof message === "string" ? message : new TextDecoder().decode(message);

		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
			if (typeof parsed !== "object" || parsed === null || !("type" in parsed)) {
				logger.warn("Invalid WebSocket message: missing type field", {
					channel,
					text: text.slice(0, 200),
				});
				try {
					ws.send(
						JSON.stringify(
							channel === "external-narrator"
								? { type: "error", code: "INVALID_FRAME", message: "Missing message type" }
								: { type: "error", message: "Missing message type" },
						),
					);
				} catch {
					// connection may be dead
				}
				return;
			}
		} catch {
			logger.warn("Invalid WebSocket JSON", { channel, text: text.slice(0, 200) });
			try {
				ws.send(
					JSON.stringify(
						channel === "external-narrator"
							? { type: "error", code: "INVALID_JSON", message: "Invalid message format" }
							: { type: "error", message: "Invalid message format" },
					),
				);
			} catch {
				// connection may be dead
			}
			return;
		}

		const messageType = (parsed as { type?: unknown }).type;
		if (isMainThreadEntryTimingEnabled()) {
			const narratorId = (parsed as { narratorId?: unknown }).narratorId;
			describeCurrentMainThreadEntry({
				label: `ws ${channel} ${typeof messageType === "string" ? messageType.slice(0, 64) : "?"}`,
				narratorId: typeof narratorId === "string" ? narratorId.slice(0, 64) : undefined,
			});
		}
		const sqlSpan = startSqlTraceSpan(
			"ws",
			`ws ${channel} ${typeof messageType === "string" ? messageType.slice(0, 64) : "?"}`,
		);
		runInSqlTraceSpan(sqlSpan, () => dispatchParsedMessage(ws, channel, parsed));
		if (sqlSpan && !sqlSpan.claimed) sqlSpan.end();
	},

	/** The socket's send buffer drained: outline live sessions resume a participant that lagged. */
	drain(ws: ServerWebSocket<WSData>) {
		if (ws.data.channel === "narrator") {
			drainOutlineLive(ws as ServerWebSocket<WSData & { channel: "narrator" }>);
		}
	},

	close(ws: ServerWebSocket<WSData>, _code: number, _reason: string) {
		const { channel } = ws.data;
		if (channel === "narrator" || channel === "terminal") {
			sessionRevalidation.forget(ws as SessionSocket);
		}

		if (channel === "narrator") {
			handleNarratorWS.close(ws as ServerWebSocket<WSData & { channel: "narrator" }>);
		} else if (channel === "external-narrator") {
			handleExternalNarratorWS.close(ws as ExternalNarratorWS);
		} else if (channel === "terminal") {
			handleTerminalWS.close(ws as ServerWebSocket<WSData & { channel: "terminal" }>);
		} else if (channel === "vnet") {
			handleVNetWS.close(ws as ServerWebSocket<WSData & { channel: "vnet" }>);
		} else if (channel === "device") {
			handleDeviceWS.close(ws as ServerWebSocket<WSData & { channel: "device" }>);
		}
	},
};

/** Bun's WebSocket callbacks, each one a main-thread entry for the profiler. */
export const wsHandlers: typeof handlers = {
	...handlers,
	open: (ws) =>
		runMainThreadEntry(
			"ws",
			() => `ws ${ws.data.channel} open`,
			() => handlers.open(ws),
		),
	message: (ws, message) =>
		runMainThreadEntry(
			"ws",
			() => `ws ${ws.data.channel}`,
			() => handlers.message(ws, message),
		),
	drain: (ws) =>
		runMainThreadEntry(
			"ws",
			() => `ws ${ws.data.channel} drain`,
			() => handlers.drain(ws),
		),
	close: (ws, code, reason) =>
		runMainThreadEntry(
			"ws",
			() => `ws ${ws.data.channel} close`,
			() => handlers.close(ws, code, reason),
		),
};
