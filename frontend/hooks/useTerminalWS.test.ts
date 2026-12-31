import { expect, jest, spyOn, test } from "bun:test";
import { withSocketTimers } from "../lib/ws-test-utils";
import { CONNECT_TIMEOUT_MS, TerminalWSManager } from "./useTerminalWS";

class Socket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static instances: Socket[] = [];
	readyState = 0;
	onopen: (() => void) | null = null;
	onclose: ((event: { code: number }) => void) | null = null;
	onmessage = null;
	onerror = null;
	constructor() {
		Socket.instances.push(this);
	}
	send() {}
	close() {
		this.readyState = 3;
	}
	open() {
		this.readyState = 1;
		this.onopen?.();
	}
}

function withManager(run: (manager: TerminalWSManager, window: EventTarget) => void) {
	const window = Object.assign(new EventTarget(), {
		location: { protocol: "https:", hostname: "example.test", host: "example.test", port: "" },
	});
	const replacements = {
		window,
		document: Object.assign(new EventTarget(), { visibilityState: "visible" }),
		localStorage: { getItem: () => "test-token" },
		WebSocket: Socket,
	};
	const originals = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries(replacements)) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	Socket.instances = [];
	const manager = new TerminalWSManager();
	try {
		manager.connect();
		run(manager, window);
	} finally {
		manager.dispose();
		for (const [key, descriptor] of originals) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
}

test("silent terminal handshake expires and retries", () => {
	withSocketTimers((fire) =>
		withManager((manager) => {
			fire(CONNECT_TIMEOUT_MS);
			expect(manager.disconnected).toBe(true);
			fire(1000);
			expect(Socket.instances[0]?.readyState).toBe(3);
			expect(Socket.instances).toHaveLength(2);
		}),
	);
});

test("terminal watchdog retries without a close event", () => {
	withSocketTimers((fire) =>
		withManager((manager) => {
			Socket.instances[0]?.open();
			fire(CONNECT_TIMEOUT_MS);
			expect(manager.connected).toBe(true);
			fire(60_000);
			expect(manager.connected).toBe(false);
			fire(1000);
			expect(Socket.instances).toHaveLength(2);
		}),
	);
});

test("online keeps a pending handshake and an open socket", () => {
	// Closing a pending handshake counts as a failure against the whole tab in
	// Chromium, and that penalty survives a reload.
	withSocketTimers((fire) =>
		withManager((manager, window) => {
			fire(CONNECT_TIMEOUT_MS - 1000);
			window.dispatchEvent(new Event("online"));
			expect(Socket.instances).toHaveLength(1);
			expect(Socket.instances[0]?.readyState).toBe(0);
			Socket.instances[0]?.open();
			window.dispatchEvent(new Event("online"));
			expect(Socket.instances).toHaveLength(1);
			expect(manager.connected).toBe(true);
		}),
	);
});

test("online retries at once when no socket is left", () => {
	withSocketTimers(() =>
		withManager((_manager, window) => {
			const socket = Socket.instances[0];
			if (!socket) throw new Error("Missing socket");
			socket.readyState = 3;
			socket.onclose?.({ code: 1006 });
			window.dispatchEvent(new Event("online"));
			expect(Socket.instances).toHaveLength(2);
		}),
	);
});

test("coming back after a long hide leaves a pending handshake alone", () => {
	let now = 1_000_000;
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	try {
		withSocketTimers((fire) =>
			withManager((_manager, window) => {
				const doc = document as unknown as EventTarget & { visibilityState: string };
				doc.visibilityState = "hidden";
				doc.dispatchEvent(new Event("visibilitychange"));
				now += 120_000;
				// The first socket dropped while hidden; its retry is a fresh handshake.
				const first = Socket.instances[0];
				if (!first) throw new Error("Missing socket");
				first.readyState = 3;
				first.onclose?.({ code: 1006 });
				fire(1000);
				expect(Socket.instances).toHaveLength(2);
				doc.visibilityState = "visible";
				doc.dispatchEvent(new Event("visibilitychange"));
				window.dispatchEvent(new Event("focus"));
				expect(Socket.instances).toHaveLength(2);
				expect(Socket.instances[1]?.readyState).toBe(0);
				// A handshake past its deadline is still replaced on return.
				now += CONNECT_TIMEOUT_MS;
				window.dispatchEvent(new Event("focus"));
				expect(Socket.instances).toHaveLength(3);
			}),
		);
	} finally {
		clock.mockRestore();
	}
});

test("coming back to the tab retries at once while backing off after many failures", () => {
	withSocketTimers((fire) =>
		withManager((_manager, window) => {
			for (let attempt = 0; attempt <= 50; attempt++) {
				const socket = Socket.instances.at(-1);
				if (!socket) throw new Error("Missing socket");
				socket.readyState = 3;
				socket.onclose?.({ code: 1006 });
				if (attempt < 50) fire(Math.min(1000 * 2 ** attempt, 30_000));
			}
			// The last failure left a capped 30s retry pending and no socket.
			const count = Socket.instances.length;
			window.dispatchEvent(new Event("pageshow"));
			expect(Socket.instances).toHaveLength(count + 1);
		}),
	);
});

for (const code of [1001, 1012]) {
	test(`a server restart (close ${code}) reconnects instead of leaving the terminal dead`, () => {
		withSocketTimers((fire) =>
			withManager((manager) => {
				Socket.instances[0]?.open();
				const socket = Socket.instances[0];
				if (!socket) throw new Error("Missing socket");
				socket.readyState = 3;
				socket.onclose?.({ code });
				expect(manager.disconnected).toBe(true);
				// Fresh backoff: the first retry comes after the base delay.
				fire(1000);
				expect(Socket.instances).toHaveLength(2);
				Socket.instances[1]?.open();
				expect(manager.connected).toBe(true);
				expect(manager.disconnected).toBe(false);
			}),
		);
	});
}

test("retries never stop: past 50 failures a capped retry is still scheduled", () => {
	withSocketTimers((fire) =>
		withManager(() => {
			for (let attempt = 0; attempt < 60; attempt++) {
				const socket = Socket.instances.at(-1);
				if (!socket) throw new Error("Missing socket");
				socket.readyState = 3;
				socket.onclose?.({ code: 1006 });
				fire(Math.min(1000 * 2 ** attempt, 30_000));
			}
			expect(Socket.instances).toHaveLength(61);
		}),
	);
});

test("a manual retry keeps the lost state until the new socket opens", () => {
	withSocketTimers((fire) =>
		withManager((manager) => {
			fire(CONNECT_TIMEOUT_MS);
			expect(manager.disconnected).toBe(true);
			manager.resetReconnect();
			// Still lost while the retry is under way, so a dismissed banner stays dismissed.
			expect(manager.disconnected).toBe(true);
			Socket.instances.at(-1)?.open();
			expect(manager.disconnected).toBe(false);
		}),
	);
});

test("coming back replaces a terminal handshake that is already stuck, then allows it more time", () => {
	jest.useFakeTimers();
	try {
		withManager(() => {
			const doc = document as unknown as EventTarget & { visibilityState: string };
			const setVisibility = (state: string) => {
				doc.visibilityState = state;
				doc.dispatchEvent(new Event("visibilitychange"));
			};
			jest.advanceTimersByTime(100);
			const first = Socket.instances[0];
			if (!first) throw new Error("Missing socket");
			first.open();
			setVisibility("hidden");
			first.readyState = 3;
			first.onclose?.({ code: 1006 });
			jest.advanceTimersByTime(11_000);
			expect(Socket.instances).toHaveLength(2);
			setVisibility("visible");
			jest.advanceTimersByTime(1);
			expect(Socket.instances).toHaveLength(3);
			expect(Socket.instances[1]?.readyState).toBe(3);
			// The replacement hangs as well: each further one gets twice the time.
			jest.advanceTimersByTime(60_000);
			expect(Socket.instances.length).toBeLessThanOrEqual(6);
		});
	} finally {
		jest.useRealTimers();
	}
});
