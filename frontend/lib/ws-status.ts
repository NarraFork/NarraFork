/**
 * Global WebSocket connection status tracker.
 *
 * Components register their WS connection state here.
 * The WSConnectionAlert component subscribes to changes and
 * shows a banner when any connection is lost.
 *
 * An *outage* is one stretch of time during which at least one registered
 * connection is down. Each new outage gets a fresh number, so dismissing the
 * banner hides it for the current outage only: once every connection is back
 * and one drops again, the banner returns.
 */

type ConnectionEntry = {
	label: string;
	connected: boolean;
	/** Reconnect now, as the user asked for it (the banner's button). */
	reconnect?: () => void;
};

type Listener = () => void;

const connections = new Map<string, ConnectionEntry>();
const listeners = new Set<Listener>();
/** Number of the current (or last) outage; 0 before the first one. */
let outage = 0;
let inOutage = false;
/** Outage the user dismissed the banner for; it stays hidden until a new one starts. */
let dismissedOutage = 0;

function emit() {
	for (const cb of listeners) cb();
}

function notify() {
	const down = hasDisconnected();
	if (down && !inOutage) outage++;
	inOutage = down;
	emit();
}

/** Register or update a WS connection's status. */
export function setWSStatus(id: string, entry: ConnectionEntry) {
	connections.set(id, entry);
	notify();
}

/** Remove a WS connection (e.g. on unmount). */
export function removeWSStatus(id: string) {
	connections.delete(id);
	notify();
}

/** Get all disconnected entries. */
export function getDisconnected(): Array<{ id: string } & ConnectionEntry> {
	const result: Array<{ id: string } & ConnectionEntry> = [];
	for (const [id, entry] of connections) {
		if (!entry.connected) result.push({ id, ...entry });
	}
	return result;
}

/** Check if any connection is disconnected. */
export function hasDisconnected(): boolean {
	for (const entry of connections.values()) {
		if (!entry.connected) return true;
	}
	return false;
}

/**
 * The outage the banner should show, or 0 when it should be hidden: nothing is
 * down, or the user dismissed the banner for this outage.
 */
export function getVisibleOutage(): number {
	if (!inOutage) return 0;
	return outage === dismissedOutage ? 0 : outage;
}

/** Hide the banner until every connection is back and a new outage starts. */
export function dismissWSOutage(): void {
	if (!inOutage || dismissedOutage === outage) return;
	dismissedOutage = outage;
	emit();
}

/** Ask every disconnected connection to reconnect now (the banner's button). */
export function reconnectDisconnected(): void {
	for (const entry of getDisconnected()) entry.reconnect?.();
}

/** Subscribe to status changes. Returns unsubscribe function. */
export function onWSStatusChange(cb: Listener): () => void {
	listeners.add(cb);
	return () => listeners.delete(cb);
}

/** Test-only: forget every connection and outage. */
export function resetWSStatusForTests(): void {
	connections.clear();
	outage = 0;
	inOutage = false;
	dismissedOutage = 0;
	emit();
}
