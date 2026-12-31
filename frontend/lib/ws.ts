/**
 * Build a WebSocket URL for the given path (e.g. "/ws/narrator").
 *
 * Bun's `node:http` compatibility layer does not correctly handle HTTP 101
 * upgrade responses, which breaks Vite's http-proxy WebSocket forwarding
 * when Vite runs under `bunx`.
 *
 * To work around this, in dev mode we detect whether the page is being
 * accessed directly via the Vite dev server (localhost + Vite port).  If so,
 * we rewrite the WS URL to point at the backend port directly, bypassing
 * Vite's broken proxy.
 *
 * When accessed through a reverse proxy (or in production), the URL is
 * derived from `window.location` so it always goes through the same host
 * the page was loaded from, and carries the app's mount prefix so a subpath
 * deployment (or code-server's `/proxy/<port>/`) reaches OUR socket.
 */

import { assetUrl } from "@frontend/lib/base-path";
import type { BusinessSocket } from "@shared/remote-access/business-transport";

declare const __DEV_VITE_PORT__: string | undefined;
declare const __DEV_BACKEND_PORT__: string | undefined;

export function buildWsUrl(path: string, query?: string): string {
	const suffix = query ? `?${query}` : "";

	// Dev mode: if we're hitting the Vite dev server directly on localhost,
	// bypass its broken WS proxy and connect to the backend port instead.
	//
	// No mount prefix here on purpose: this branch talks to the backend's own port
	// directly, where the app IS at the root.
	if (
		typeof __DEV_VITE_PORT__ === "string" &&
		typeof __DEV_BACKEND_PORT__ === "string" &&
		isLocalViteDirect(__DEV_VITE_PORT__)
	) {
		return `ws://${window.location.hostname}:${__DEV_BACKEND_PORT__}${path}${suffix}`;
	}

	// Production / reverse-proxy: derive from the page URL, including the mount
	// prefix. Without the prefix the handshake goes to the proxy's own `/ws/...`,
	// which for code-server is code-server's own WebSocket endpoint — it answers,
	// then closes, so this surfaces as a flapping connection rather than a 404.
	const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
	return `${protocol}//${window.location.host}${assetUrl(path)}${suffix}`;
}

/**
 * Returns true when the browser is talking directly to the Vite dev server
 * (i.e. localhost/127.0.0.1 on the expected Vite port).
 * When behind a reverse proxy the host/port will differ, so this returns false.
 */
function isLocalViteDirect(vitePort: string): boolean {
	const { hostname, port } = window.location;
	const isLocal = hostname === "localhost" || hostname === "127.0.0.1";
	return isLocal && port === vitePort;
}

/** The longest a handshake may stay pending before it is given up. */
export const CONNECT_TIMEOUT_MS = 30_000;
/** The shortest deadline, for a server known to answer quickly. */
const MIN_CONNECT_DEADLINE_MS = 3_000;
/** Misses older than this say nothing about the network the user is on now. */
const MISS_MEMORY_MS = 60_000;

/**
 * What this page knows about handshakes with its server. Shared by its sockets and kept
 * across manager instances: the terminal's manager is rebuilt every time the tab comes
 * back, and Chromium runs one handshake per address at a time, so a stuck handshake of
 * either socket holds up the other.
 */
export class HandshakeHistory {
	lastDurationMs: number | undefined;
	/** Per socket: handshakes given up in a row in front of the user. */
	readonly misses = new Map<string, { count: number; at: number }>();
}

export const pageHandshakes = new HandshakeHistory();

/**
 * Decides when a pending WebSocket handshake is given up.
 *
 * A handshake started while the network was down, or just before it came back, may never
 * complete. While the tab is visible the deadline therefore follows how long the last
 * handshake took. It grows with every miss until one succeeds, whatever the tab does in
 * between, so a server that became slow is still waited for.
 *
 * It must not simply be short: Chromium counts every socket closed before its handshake
 * finishes as a failure, per renderer process, and delays later handshakes from that process
 * (measured on Chrome 146: under 60ms after 10 failures with no success in between, 1 to 5s
 * from about 14). A reload keeps the process. Hidden tabs, and pages that never connected
 * and so know nothing, wait the full `CONNECT_TIMEOUT_MS`.
 */
export class HandshakeDeadline {
	private timer: ReturnType<typeof setTimeout> | undefined;
	private startedAt: number | undefined;
	private startedHidden = false;

	/**
	 * `onExpire` gets the misses in a row when someone is watching: retry at once. It gets
	 * undefined when nobody is, or nothing is known about the server: back off.
	 */
	constructor(
		private readonly history: HandshakeHistory,
		private readonly socket: string,
		private readonly onExpire: (misses: number | undefined) => void,
	) {}

	start(): void {
		this.startedAt = Date.now();
		this.startedHidden = isPageHidden();
		this.arm(0);
	}

	/** The handshake succeeded. */
	opened(): void {
		// One that spanned time in the background measures the tab's absence, not the server.
		const watched = !this.startedHidden && !isPageHidden();
		if (this.startedAt !== undefined && (watched || this.history.lastDurationMs === undefined))
			this.history.lastDurationMs = Date.now() - this.startedAt;
		this.history.misses.delete(this.socket);
		this.stop();
	}

	stop(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		this.startedAt = undefined;
	}

	/** The tab was hidden, shown or focused: judge a pending handshake by the clock again. */
	rejudge(): void {
		if (this.startedAt !== undefined) this.arm(Math.max(0, Date.now() - this.startedAt));
	}

	private misses(): number {
		const misses = this.history.misses.get(this.socket);
		return misses && Date.now() - misses.at <= MISS_MEMORY_MS ? misses.count : 0;
	}

	private limitMs(): number {
		const { lastDurationMs } = this.history;
		if (lastDurationMs === undefined || isPageHidden()) return CONNECT_TIMEOUT_MS;
		// The second try gets no more time than the first: right after coming back the
		// likeliest reason for a miss is a network that needed a moment longer than the tab.
		return Math.min(
			CONNECT_TIMEOUT_MS,
			Math.max(MIN_CONNECT_DEADLINE_MS, lastDurationMs * 3) * 2 ** Math.max(0, this.misses() - 1),
		);
	}

	private arm(elapsedMs: number): void {
		clearTimeout(this.timer);
		this.timer = setTimeout(
			() => {
				this.stop();
				if (this.history.lastDurationMs === undefined || isPageHidden()) {
					this.onExpire(undefined);
					return;
				}
				// One left over from the background says nothing about the network now.
				if (!this.startedHidden)
					this.history.misses.set(this.socket, { count: this.misses() + 1, at: Date.now() });
				this.onExpire(this.misses());
			},
			Math.max(0, this.limitMs() - elapsedMs),
		);
	}
}

function isPageHidden(): boolean {
	return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/**
 * Close a socket whose handshake ran out of time. Unlike `safeCloseWs` it leaves no grace
 * period, because Chromium holds back the next handshake until this one is closed.
 */
export function abandonHandshake(ws: BusinessSocket): void {
	ws.onopen = null;
	ws.onmessage = null;
	ws.onerror = null;
	ws.onclose = null;
	ws.close();
}

/**
 * Safely close a WebSocket, suppressing the "closed before established" warning
 * that occurs when React StrictMode unmounts during the CONNECTING phase.
 *
 * Detaches all handlers first, then either closes immediately (if OPEN) or
 * allows a CONNECTING socket one second to open before closing it anyway.
 */
export function safeCloseWs(
	ws: BusinessSocket | null,
	beforeClose?: (ws: BusinessSocket) => void,
): void {
	if (!ws) return;
	ws.onmessage = null;
	ws.onerror = null;
	if (ws.readyState === 0) {
		const timer = setTimeout(() => {
			ws.onopen = null;
			ws.onclose = null;
			if (ws.readyState === 0) ws.close();
		}, 1000);
		ws.onopen = () => {
			clearTimeout(timer);
			ws.onopen = null;
			ws.close();
		};
		ws.onclose = () => {
			clearTimeout(timer);
			ws.onopen = null;
			ws.onclose = null;
		};
	} else {
		ws.onopen = null;
		ws.onclose = null;
		if (ws.readyState === 1) {
			beforeClose?.(ws);
		}
		ws.close();
	}
}
