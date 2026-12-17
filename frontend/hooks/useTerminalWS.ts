/**
 * Terminal WebSocket hook — singleton connection, subscribe/unsubscribe model.
 *
 * A single WS connection to /ws/terminal manages all terminal subscriptions.
 * Components call useTerminalConnection(terminalId, callbacks) to subscribe
 * to a specific terminal's output.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { getToken } from "../lib/api";
import { observePageLifecycle } from "../lib/page-lifecycle";
import { buildWsUrl, safeCloseWs } from "../lib/ws";
import { removeWSStatus, setWSStatus } from "../lib/ws-status";

// === Types ===

interface TerminalWSCallbacks {
	onOutput?: (data: string) => void;
	onScrollback?: (data: string, dims: { cols: number; rows: number }) => void;
	onExit?: (code: number) => void;
	onError?: (message: string) => void;
	onRequestResize?: () => void;
	onBufferState?: (state: { mouseTracking: boolean; cursorVisible: boolean }) => void;
}

type Listener = {
	callbacks: TerminalWSCallbacks;
};

function terminalDiagnosticMessage(
	msg: Record<string, unknown>,
	fallback = "Terminal error",
): string {
	for (const key of ["reason", "message", "error", "code"]) {
		const value = msg[key];
		if (typeof value === "string" && value.trim()) return value;
	}
	return fallback;
}

// === Singleton WS Manager ===

const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 30_000;
/** After this many fast retries, we consider the connection "disconnected" (show UI). */
const DISCONNECTED_THRESHOLD = 3;
/** Server close code for "the session token that opened this socket expired". */
const SESSION_EXPIRED_CLOSE_CODE = 4001;
/**
 * The server closes every socket with 1001 when it shuts down, and refuses new ones
 * with 1012 while it is still shutting down. Both mean "back soon": a restart
 * (auto-update, manual restart, crash supervisor) is by far the common case.
 */
const SERVER_RESTART_CLOSE_CODES = new Set([1001, 1012]);
/** Close the connection if no server ping is received within this window. */
const CLIENT_PING_TIMEOUT_MS = 60_000;
/**
 * How long a handshake may stay pending. Kept generous, and a pending handshake is
 * never aborted for anything weaker, because Chromium counts each one closed early
 * as a failure for the whole tab, and that penalty survives a reload.
 */
export const CONNECT_TIMEOUT_MS = 30_000;
/**
 * How long the tab must be hidden before we force a reconnect on return.
 * Matches the server heartbeat interval — if we missed at least one ping
 * cycle, the connection state is unreliable.
 */
const VISIBILITY_RECONNECT_THRESHOLD_MS = 30_000;

export class TerminalWSManager {
	private ws: WebSocket | null = null;
	private connectTimer: ReturnType<typeof setTimeout> | undefined;
	private connectingAt = 0;
	private onOnline = () => {
		// An open socket is kept, and so is a pending handshake: it already runs on the
		// network that came back, and closing it would count as a failed handshake.
		if (!this.disposed && !this.ws) this.resetReconnect();
	};
	private listeners = new Map<string, Set<Listener>>();
	private reconnectAttempts = 0;
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private pingTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
	private disposed = false;
	private _connected = false;
	private _disconnected = false;
	private statusListeners = new Set<() => void>();

	// --- Page lifecycle tracking ---
	private _unobservePageLifecycle: (() => void) | null = null;
	private _hiddenAt = 0;

	get connected() {
		return this._connected;
	}
	get disconnected() {
		return this._disconnected;
	}

	connect() {
		// Guard: prevent duplicate connections when already connected or connecting
		if (this.ws || this.disposed) return;

		this._listenVisibility();

		const token = getToken();
		if (!token) {
			// No token yet — retry after a short delay instead of connecting
			// with empty credentials (which would waste reconnect attempts).
			this.reconnectTimer = setTimeout(() => {
				this.reconnectTimer = undefined;
				this.connect();
			}, 1000);
			return;
		}

		const tokenQuery = `token=${encodeURIComponent(token)}`;
		const ws = new WebSocket(buildWsUrl("/ws/terminal", tokenQuery));
		this.ws = ws;
		this.connectingAt = Date.now();
		this.connectTimer = setTimeout(() => {
			if (this.disposed || this.ws !== ws || ws.readyState !== WebSocket.CONNECTING) return;
			this.detachSocket();
			this._connected = false;
			this._disconnected = true;
			this.notifyStatus();
			this.syncGlobalStatus();
			this.scheduleReconnect();
		}, CONNECT_TIMEOUT_MS);

		ws.onopen = () => {
			if (this.disposed || this.ws !== ws) {
				ws.close();
				return;
			}
			this._connected = true;
			this.clearConnectTimeout();
			this._disconnected = false;
			this.reconnectAttempts = 0;
			// Defensive: a live socket must not leave a retry armed behind it.
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = undefined;
			this.notifyStatus();
			this.syncGlobalStatus();
			this.resetPingTimeout();
			// Re-subscribe all active terminals
			const ids = [...this.listeners.keys()];
			if (ids.length > 0) {
				this.send({ type: "subscribe", terminalIds: ids });
			}
		};

		ws.onmessage = (event) => {
			if (this.disposed || this.ws !== ws) return;
			try {
				const msg = JSON.parse(event.data);
				// Respond to server heartbeat ping
				if (msg.type === "ping") {
					ws.send(JSON.stringify({ type: "pong" }));
					this.resetPingTimeout();
					return;
				}
				this.handleMessage(msg);
			} catch {
				// ignore parse errors
			}
		};

		ws.onclose = (ev) => {
			if (this.disposed || this.ws !== ws) return;
			this.clearConnectTimeout();
			this.ws = null;
			clearTimeout(this.pingTimeoutTimer);
			this._connected = false;
			const serverRestart = SERVER_RESTART_CLOSE_CODES.has(ev.code);
			if (serverRestart) this._disconnected = true;
			this.notifyStatus();
			this.syncGlobalStatus();
			// A server restart starts a fresh backoff cycle, the same as the narrator
			// socket. Returning here instead left the terminal socket dead after every
			// restart while everything else came back, and its entry kept the global
			// "connection lost" banner up although the app worked again.
			// 4001 = the session this socket was opened with ended. Retry immediately
			// with whatever is in localStorage: after a re-login that is the new token,
			// otherwise the upgrade fails and the app falls back to its login flow.
			if (serverRestart || ev.code === SESSION_EXPIRED_CLOSE_CODE) {
				clearTimeout(this.reconnectTimer);
				this.reconnectTimer = undefined;
				this.reconnectAttempts = 0;
			}
			this.scheduleReconnect();
		};

		ws.onerror = () => {
			// onclose will fire after this — no need to schedule reconnect here
		};
	}

	private scheduleReconnect() {
		if (this.disposed || this.reconnectTimer !== undefined) return;
		if (this.reconnectAttempts >= DISCONNECTED_THRESHOLD && !this._disconnected) {
			this._disconnected = true;
			this.notifyStatus();
			this.syncGlobalStatus();
		}
		// Never give up for good. The delay saturates at the 30s cap, so a long
		// server outage still recovers on its own instead of leaving a dead terminal
		// (and a stuck banner) until the tab happens to be refocused.
		const delay = Math.min(
			RECONNECT_BASE_DELAY_MS * 2 ** this.reconnectAttempts,
			RECONNECT_MAX_DELAY_MS,
		);
		this.reconnectAttempts++;
		// Cleared as it fires. Leaving a stale handle here is what disabled
		// _handleForeground's "retries exhausted" branch: clearTimeout does not
		// falsify the handle, so `!this.reconnectTimer` was never true again after the
		// first retry, and refocusing the tab stopped reviving a dead terminal.
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined;
			this.connect();
		}, delay);
	}

	/**
	 * Reset retry counter and reconnect immediately.
	 *
	 * `_disconnected` is left as it is: it clears when the new socket opens. Clearing
	 * it here made every retry look like a recovery, so a dismissed banner came back
	 * as a "new" outage when the retry failed again.
	 */
	resetReconnect() {
		clearTimeout(this.reconnectTimer);
		this.reconnectTimer = undefined;
		clearTimeout(this.pingTimeoutTimer);
		this.reconnectAttempts = 0;
		this._connected = false;
		this.notifyStatus();
		this.syncGlobalStatus();
		this.detachSocket();
		this.connect();
	}

	private clearConnectTimeout() {
		clearTimeout(this.connectTimer);
		this.connectTimer = undefined;
		this.connectingAt = 0;
	}

	private detachSocket() {
		this.clearConnectTimeout();
		clearTimeout(this.pingTimeoutTimer);
		const ws = this.ws;
		this.ws = null;
		safeCloseWs(ws);
	}

	// -----------------------------------------------------------------------
	// Ping timeout — detect half-open connections
	// -----------------------------------------------------------------------

	private resetPingTimeout(): void {
		clearTimeout(this.pingTimeoutTimer);
		this.pingTimeoutTimer = setTimeout(() => {
			if (!this.disposed && this.ws?.readyState === WebSocket.OPEN) {
				this.detachSocket();
				this._connected = false;
				this._disconnected = true;
				this.notifyStatus();
				this.syncGlobalStatus();
				this.scheduleReconnect();
			}
		}, CLIENT_PING_TIMEOUT_MS);
	}

	// -----------------------------------------------------------------------
	// Page lifecycle — recover from background throttling, freeze and bfcache
	// -----------------------------------------------------------------------

	private _listenVisibility(): void {
		if (this._unobservePageLifecycle) return;
		window.addEventListener("online", this.onOnline);
		this._unobservePageLifecycle = observePageLifecycle({
			// `pagehide` / `freeze` also mean "gone", and neither is guaranteed to be
			// preceded by a `visibilitychange`. Without them the elapsed time below
			// reads 0 and the threshold never triggers.
			onHidden: () => {
				if (!this._hiddenAt) this._hiddenAt = Date.now();
			},
			// Restored from the back/forward cache or resumed from a freeze: the socket
			// is definitively gone even if it still reports OPEN. Reconnect
			// unconditionally, which also clears an exhausted retry counter.
			onRestoredFromCache: () => {
				if (this.disposed) return;
				this._hiddenAt = 0;
				this.resetReconnect();
			},
			onForeground: () => this._handleForeground(),
		});
	}

	private _unlistenVisibility(): void {
		window.removeEventListener("online", this.onOnline);
		this._unobservePageLifecycle?.();
		this._unobservePageLifecycle = null;
	}

	private _handleForeground(): void {
		if (this.disposed) return;
		if (
			this.ws?.readyState === WebSocket.CONNECTING &&
			Date.now() - this.connectingAt >= CONNECT_TIMEOUT_MS
		) {
			this.resetReconnect();
			return;
		}

		const elapsed = this._hiddenAt ? Date.now() - this._hiddenAt : 0;
		this._hiddenAt = 0;

		// No socket means we are between retries (the backoff saturates at 30s), so
		// try again right away when the user comes back to the tab instead of leaving
		// them looking at a dead terminal until the next scheduled attempt.
		if (!this.ws) {
			this.resetReconnect();
			return;
		}

		// Only act if the tab was hidden long enough for messages to be lost. A pending
		// handshake is left to its own deadline (see CONNECT_TIMEOUT_MS).
		if (elapsed < VISIBILITY_RECONNECT_THRESHOLD_MS) return;
		if (this.ws.readyState === WebSocket.CONNECTING) return;

		// Force a clean reconnect
		this.resetReconnect();
	}

	private syncGlobalStatus() {
		if (this.listeners.size === 0) {
			removeWSStatus("terminal");
			return;
		}
		setWSStatus("terminal", {
			label: "Terminal",
			connected: this._connected || !this._disconnected,
			reconnect: () => this.resetReconnect(),
		});
	}

	private handleMessage(msg: Record<string, unknown>) {
		const type = msg.type as string;
		const terminalId = msg.terminalId as string | undefined;

		if (!terminalId) return;
		const listeners = this.listeners.get(terminalId);
		if (!listeners) return;

		for (const listener of listeners) {
			const { callbacks } = listener;
			switch (type) {
				case "output":
					callbacks.onOutput?.(msg.data as string);
					break;
				case "scrollback":
					callbacks.onScrollback?.(msg.data as string, {
						cols: (msg.cols as number) || 80,
						rows: (msg.rows as number) || 24,
					});
					break;
				case "exit":
					callbacks.onExit?.(msg.code as number);
					break;
				case "error":
					callbacks.onError?.(terminalDiagnosticMessage(msg));
					break;
				case "requestResize":
					callbacks.onRequestResize?.();
					break;
				case "bufferState":
					callbacks.onBufferState?.({
						mouseTracking: msg.mouseTracking as boolean,
						cursorVisible: msg.cursorVisible as boolean,
					});
					break;
			}
		}
	}

	subscribe(terminalId: string, listener: Listener): () => void {
		this.ensureConnected();
		let set = this.listeners.get(terminalId);
		if (!set) {
			set = new Set();
			this.listeners.set(terminalId, set);
			// First subscriber for this terminal — send subscribe message
			if (this._connected) {
				this.send({ type: "subscribe", terminalIds: [terminalId] });
			}
		}
		set.add(listener);

		return () => {
			set?.delete(listener);
			if (set?.size === 0) {
				this.listeners.delete(terminalId);
				if (this._connected) {
					this.send({ type: "unsubscribe", terminalIds: [terminalId] });
				}
			}
			disposeManagerIfIdle(this);
		};
	}

	sendInput(terminalId: string, data: string) {
		this.send({ type: "input", terminalId, data });
	}

	sendResize(terminalId: string, cols: number, rows: number) {
		this.send({ type: "resize", terminalId, cols, rows });
	}

	onStatusChange(cb: () => void): () => void {
		this.statusListeners.add(cb);
		return () => this.statusListeners.delete(cb);
	}

	private ensureConnected() {
		if (!this.ws || this.ws.readyState >= WebSocket.CLOSING) {
			this.detachSocket();
			this.connect();
		}
	}

	private send(msg: Record<string, unknown>) {
		if (this.ws?.readyState === WebSocket.OPEN) {
			this.ws.send(JSON.stringify(msg));
		}
	}

	private notifyStatus() {
		for (const cb of this.statusListeners) cb();
	}

	hasListeners() {
		return this.listeners.size > 0;
	}

	releaseConnection() {
		clearTimeout(this.reconnectTimer);
		this.reconnectTimer = undefined;
		clearTimeout(this.pingTimeoutTimer);
		this._unlistenVisibility();
		this.reconnectAttempts = 0;
		this._connected = false;
		this._disconnected = false;
		this.detachSocket();
		removeWSStatus("terminal");
	}

	dispose() {
		this.disposed = true;
		this.releaseConnection();
		this.statusListeners.clear();
	}
}

// Module-level singleton
let manager: TerminalWSManager | null = null;

function getManager(): TerminalWSManager {
	if (!manager) {
		manager = new TerminalWSManager();
		manager.connect();
	}
	return manager;
}

function disposeManagerIfIdle(target: TerminalWSManager) {
	if (target.hasListeners()) return;
	target.dispose();
	if (manager === target) {
		manager = null;
	}
}

// === React Hooks ===

/**
 * Subscribe to a terminal's output via the singleton WS connection.
 * Drop-in replacement for the old per-terminal useTerminalWS hook.
 */
export function useTerminalWS(terminalId: string | undefined, callbacks: TerminalWSCallbacks) {
	const callbacksRef = useRef(callbacks);
	callbacksRef.current = callbacks;
	const [connected, setConnected] = useState(false);
	const [disconnected, setDisconnected] = useState(false);

	useEffect(() => {
		if (!terminalId) return;
		const mgr = getManager();

		const listener: Listener = {
			callbacks: {
				onOutput: (data) => callbacksRef.current.onOutput?.(data),
				onScrollback: (data, dims) => callbacksRef.current.onScrollback?.(data, dims),
				onExit: (code) => callbacksRef.current.onExit?.(code),
				onError: (msg) => callbacksRef.current.onError?.(msg),
				onRequestResize: () => callbacksRef.current.onRequestResize?.(),
				onBufferState: (state) => callbacksRef.current.onBufferState?.(state),
			},
		};

		const unsubscribe = mgr.subscribe(terminalId, listener);
		const unsubStatus = mgr.onStatusChange(() => {
			setConnected(mgr.connected);
			setDisconnected(mgr.disconnected);
		});
		setConnected(mgr.connected);
		setDisconnected(mgr.disconnected);

		return () => {
			unsubStatus();
			unsubscribe();
		};
	}, [terminalId]);

	const write = useCallback(
		(data: string) => {
			if (terminalId) getManager().sendInput(terminalId, data);
		},
		[terminalId],
	);

	const resize = useCallback(
		(cols: number, rows: number) => {
			if (terminalId) getManager().sendResize(terminalId, cols, rows);
		},
		[terminalId],
	);

	return { connected, disconnected, write, resize };
}

/** Access the singleton manager for imperative operations (sendInput/sendResize) */
export function getTerminalWSManager(): TerminalWSManager {
	return getManager();
}
