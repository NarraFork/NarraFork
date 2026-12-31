import { describe, expect, it, jest } from "bun:test";
import {
	createNarratorForegroundRecoveryCoalescer,
	decideNarratorForegroundRecovery,
	NarratorWSManager,
} from "../../frontend/lib/narrator-ws-manager";

class FakeWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	static instances: FakeWebSocket[] = [];

	readonly url: string;
	readyState = FakeWebSocket.CONNECTING;
	onopen: ((event: Event) => void) | null = null;
	onmessage: ((event: MessageEvent) => void) | null = null;
	onclose: ((event: CloseEvent) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	sent: string[] = [];

	constructor(url: string | URL) {
		this.url = String(url);
		FakeWebSocket.instances.push(this);
	}

	open(): void {
		this.readyState = FakeWebSocket.OPEN;
		this.onopen?.(new Event("open"));
	}

	send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
		this.sent.push(String(data));
	}

	close(): void {
		this.readyState = FakeWebSocket.CLOSED;
	}

	/** Deliver a server frame, as `onmessage` would. */
	deliver(payload: unknown): void {
		this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
	}
}

function installBrowserHarness(initiallyOnline: boolean): {
	windowTarget: EventTarget;
	documentTarget: EventTarget & { visibilityState: DocumentVisibilityState };
	navigatorState: { onLine: boolean };
	restore: () => void;
} {
	const globalKeys = ["window", "document", "navigator", "localStorage", "WebSocket"] as const;
	const originalDescriptors = new Map(
		globalKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
	);
	const windowTarget = Object.assign(new EventTarget(), {
		location: {
			protocol: "http:",
			host: "localhost:7778",
			hostname: "localhost",
			port: "7778",
		},
	}) as EventTarget & { location: unknown };
	const documentTarget = Object.assign(new EventTarget(), {
		visibilityState: "visible" as DocumentVisibilityState,
	});
	const navigatorState = { onLine: initiallyOnline };
	const values = new Map<string, string>([["narrafork_token", "test-token"]]);
	const storage: Storage = {
		get length() {
			return values.size;
		},
		clear: () => values.clear(),
		getItem: (key) => values.get(key) ?? null,
		key: (index) => [...values.keys()][index] ?? null,
		removeItem: (key) => values.delete(key),
		setItem: (key, value) => values.set(key, value),
	};

	FakeWebSocket.instances = [];
	for (const [key, value] of [
		["window", windowTarget],
		["document", documentTarget],
		["navigator", navigatorState],
		["localStorage", storage],
		["WebSocket", FakeWebSocket],
	] as const) {
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}

	return {
		windowTarget,
		documentTarget,
		navigatorState,
		restore: () => {
			for (const key of globalKeys) {
				const descriptor = originalDescriptors.get(key);
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
			FakeWebSocket.instances = [];
		},
	};
}

function hasSubscribeFor(socket: FakeWebSocket, narratorId: string): boolean {
	return socket.sent.some((raw) => {
		const message = JSON.parse(raw) as { type?: string; narratorIds?: string[] };
		return message.type === "subscribe" && message.narratorIds?.includes(narratorId);
	});
}

function syncCheckCount(socket: FakeWebSocket): number {
	return socket.sent.filter((raw) => (JSON.parse(raw) as { type?: string }).type === "sync_check")
		.length;
}

/** `PageTransitionEvent` is unavailable here; only `persisted` is read. */
function pageTransition(type: "pagehide" | "pageshow", persisted: boolean): Event {
	return Object.assign(new Event(type), { persisted });
}

/** Timings small enough that the recovery sequences complete without real waiting. */
const FAST_TIMINGS = { foregroundCoalesceMs: 1, syncProbeTimeoutMs: 40 };

describe("narrator foreground recovery", () => {
	it("合并前台恢复仅通知在线 sync 路径，心跳和重连不重复通知", async () => {
		const harness = installBrowserHarness(true);
		const manager = new NarratorWSManager(FAST_TIMINGS);
		let recoveries = 0;
		const unsubscribe = manager.onControlPlaneRecovery(() => recoveries++);
		try {
			manager.connect();
			const socket = FakeWebSocket.instances[0];
			socket.open();
			expect(recoveries).toBe(0);
			harness.documentTarget.visibilityState = "hidden";
			harness.documentTarget.dispatchEvent(new Event("visibilitychange"));
			harness.documentTarget.visibilityState = "visible";
			harness.documentTarget.dispatchEvent(new Event("visibilitychange"));
			harness.windowTarget.dispatchEvent(new Event("focus"));
			harness.windowTarget.dispatchEvent(pageTransition("pageshow", false));
			await Bun.sleep(10);
			expect(recoveries).toBe(1);
			socket.deliver({ type: "ping" });
			socket.deliver({ type: "text_delta", narratorId: "narrator-1", text: "noise" });
			await Promise.resolve();
			expect(recoveries).toBe(1);

			// A discarded socket takes the reconnect branch; consumers reconcile
			// via connection events instead of a second control-plane signal.
			harness.windowTarget.dispatchEvent(pageTransition("pagehide", true));
			harness.windowTarget.dispatchEvent(pageTransition("pageshow", true));
			await Bun.sleep(10);
			FakeWebSocket.instances[1].open();
			expect(recoveries).toBe(1);

			unsubscribe();
			harness.windowTarget.dispatchEvent(new Event("focus"));
			await Bun.sleep(10);
			expect(recoveries).toBe(1);
		} finally {
			manager.disconnect();
			harness.restore();
		}
	});

	it("短时隐藏且连接正常时只执行同步", () => {
		expect(
			decideNarratorForegroundRecovery({
				hiddenElapsedMs: 5_000,
				socketState: "open",
				hasPendingReconnect: false,
			}),
		).toBe("sync");
	});

	it("长时隐藏后强制重连，即使旧连接仍显示为打开", () => {
		expect(
			decideNarratorForegroundRecovery({
				hiddenElapsedMs: 60_000,
				socketState: "open",
				hasPendingReconnect: true,
			}),
		).toBe("reconnect");
	});

	it("连接缺失且没有有效重连任务时立即重连", () => {
		expect(
			decideNarratorForegroundRecovery({
				hiddenElapsedMs: 1_000,
				socketState: "missing",
				hasPendingReconnect: false,
			}),
		).toBe("reconnect");
	});

	it("已有退避重连任务时不绕过定时器", () => {
		expect(
			decideNarratorForegroundRecovery({
				hiddenElapsedMs: 1_000,
				socketState: "missing",
				hasPendingReconnect: true,
			}),
		).toBe("none");
	});

	it("连接正在建立时不重复发起连接", () => {
		expect(
			decideNarratorForegroundRecovery({
				hiddenElapsedMs: 1_000,
				socketState: "connecting",
				hasPendingReconnect: false,
			}),
		).toBe("none");
	});

	it("连续前台事件只执行一次恢复动作", async () => {
		const coalescer = createNarratorForegroundRecoveryCoalescer(1);
		let recoveryCount = 0;
		expect(coalescer.schedule(() => recoveryCount++)).toBe(true);
		expect(coalescer.schedule(() => recoveryCount++)).toBe(false);
		await Bun.sleep(10);
		expect(recoveryCount).toBe(1);
		coalescer.cancel();
	});

	it("网络恢复时即使旧 socket 仍为 OPEN 也强制重连并恢复订阅", async () => {
		const harness = installBrowserHarness(true);
		const manager = new NarratorWSManager();
		const connectionChanges: Array<[boolean, boolean]> = [];
		manager.onConnectionChange((connected, isReconnect) => {
			connectionChanges.push([connected, isReconnect]);
		});

		try {
			manager.connect();
			const firstSocket = FakeWebSocket.instances[0];
			expect(firstSocket).toBeDefined();
			firstSocket.open();
			const subscription = manager.subscribe(["narrator-1"], { kind: "messages" });
			await Promise.resolve();
			expect(hasSubscribeFor(firstSocket, "narrator-1")).toBe(true);

			// Some browsers retain OPEN across a physical disconnect. The online event
			// must replace it rather than trusting readyState or sending sync_check to it.
			harness.windowTarget.dispatchEvent(new Event("online"));
			expect(firstSocket.readyState).toBe(FakeWebSocket.CLOSED);
			expect(FakeWebSocket.instances).toHaveLength(2);

			const recoveredSocket = FakeWebSocket.instances[1];
			recoveredSocket.open();
			await Promise.resolve();
			expect(hasSubscribeFor(recoveredSocket, "narrator-1")).toBe(true);
			expect(connectionChanges.at(-1)).toEqual([true, true]);

			manager.unsubscribe(subscription);
		} finally {
			manager.disconnect();
			harness.restore();
		}
	});

	it("浏览器明确丢弃连接时压过隐藏时长与退避判定", () => {
		// bfcache/freeze need not be preceded by a `visibilitychange`, so elapsed can
		// be 0; and the resurrected socket may still report OPEN. Both weaker inputs
		// would answer "sync" here, pushing a sync_check into a dead socket.
		expect(
			decideNarratorForegroundRecovery({
				hiddenElapsedMs: 0,
				socketState: "open",
				hasPendingReconnect: true,
				socketDiscarded: true,
			}),
		).toBe("reconnect");
	});

	it("BFCache 恢复时重建连接并恢复订阅", async () => {
		const harness = installBrowserHarness(true);
		const manager = new NarratorWSManager(FAST_TIMINGS);
		const connectionChanges: Array<[boolean, boolean]> = [];
		manager.onConnectionChange((connected, isReconnect) => {
			connectionChanges.push([connected, isReconnect]);
		});

		try {
			manager.connect();
			const firstSocket = FakeWebSocket.instances[0];
			firstSocket.open();
			const subscription = manager.subscribe(["narrator-1"], { kind: "messages" });
			await Promise.resolve();
			expect(hasSubscribeFor(firstSocket, "narrator-1")).toBe(true);

			// Entering the bfcache must detach the socket right away: on return it can
			// still report OPEN, and anything written to it is silently lost.
			harness.windowTarget.dispatchEvent(pageTransition("pagehide", true));
			expect(firstSocket.readyState).toBe(FakeWebSocket.CLOSED);
			expect(FakeWebSocket.instances).toHaveLength(1);

			harness.windowTarget.dispatchEvent(pageTransition("pageshow", true));
			await Bun.sleep(10);
			expect(FakeWebSocket.instances).toHaveLength(2);

			const restored = FakeWebSocket.instances[1];
			restored.open();
			await Promise.resolve();
			expect(hasSubscribeFor(restored, "narrator-1")).toBe(true);
			expect(connectionChanges.at(-1)).toEqual([true, true]);

			manager.unsubscribe(subscription);
		} finally {
			manager.disconnect();
			harness.restore();
		}
	});

	it("只收到 pagehide（无 visibilitychange）也能在恢复时强制重连", async () => {
		const harness = installBrowserHarness(true);
		const manager = new NarratorWSManager(FAST_TIMINGS);

		try {
			manager.connect();
			const firstSocket = FakeWebSocket.instances[0];
			firstSocket.open();
			const subscription = manager.subscribe(["narrator-1"], { kind: "messages" });
			await Promise.resolve();

			// iOS Safari commonly sends only `pagehide`. The old implementation recorded
			// nothing here, so the elapsed-time threshold could never fire.
			harness.windowTarget.dispatchEvent(pageTransition("pagehide", false));
			harness.windowTarget.dispatchEvent(pageTransition("pageshow", true));
			await Bun.sleep(10);

			expect(FakeWebSocket.instances).toHaveLength(2);
			FakeWebSocket.instances[1].open();
			await Promise.resolve();
			expect(hasSubscribeFor(FakeWebSocket.instances[1], "narrator-1")).toBe(true);

			manager.unsubscribe(subscription);
		} finally {
			manager.disconnect();
			harness.restore();
		}
	});

	it("sync_check 完全无响应时判定连接已死并重连", async () => {
		const harness = installBrowserHarness(true);
		const manager = new NarratorWSManager(FAST_TIMINGS);

		try {
			manager.connect();
			const firstSocket = FakeWebSocket.instances[0];
			firstSocket.open();
			const subscription = manager.subscribe(["narrator-1"], { kind: "messages" });
			await Promise.resolve();

			// A short hide with a socket that still reports OPEN takes the sync path.
			harness.documentTarget.visibilityState = "hidden";
			harness.documentTarget.dispatchEvent(new Event("visibilitychange"));
			harness.documentTarget.visibilityState = "visible";
			harness.documentTarget.dispatchEvent(new Event("visibilitychange"));
			await Bun.sleep(10);
			expect(syncCheckCount(firstSocket)).toBe(1);
			expect(FakeWebSocket.instances).toHaveLength(1);

			// Nothing answers — not even a heartbeat. Without the probe `_connected`
			// would stay true while the message stream is gone.
			await Bun.sleep(60);
			expect(FakeWebSocket.instances).toHaveLength(2);
			expect(firstSocket.readyState).toBe(FakeWebSocket.CLOSED);

			manager.unsubscribe(subscription);
		} finally {
			manager.disconnect();
			harness.restore();
		}
	});

	it("探测窗口内收到任意帧就保持连接", async () => {
		const harness = installBrowserHarness(true);
		const manager = new NarratorWSManager(FAST_TIMINGS);

		try {
			manager.connect();
			const firstSocket = FakeWebSocket.instances[0];
			firstSocket.open();
			const subscription = manager.subscribe(["narrator-1"], { kind: "messages" });
			await Promise.resolve();

			harness.documentTarget.visibilityState = "hidden";
			harness.documentTarget.dispatchEvent(new Event("visibilitychange"));
			harness.documentTarget.visibilityState = "visible";
			harness.documentTarget.dispatchEvent(new Event("visibilitychange"));
			await Bun.sleep(10);
			expect(syncCheckCount(firstSocket)).toBe(1);

			// A heartbeat is enough evidence: an idle narrator answers nothing else.
			firstSocket.deliver({ type: "ping" });
			await Bun.sleep(60);
			expect(FakeWebSocket.instances).toHaveLength(1);
			expect(manager.connected).toBe(true);

			manager.unsubscribe(subscription);
		} finally {
			manager.disconnect();
			harness.restore();
		}
	});

	it("没有消息订阅时不做存活探测", async () => {
		const harness = installBrowserHarness(true);
		const manager = new NarratorWSManager(FAST_TIMINGS);

		try {
			manager.connect();
			const firstSocket = FakeWebSocket.instances[0];
			firstSocket.open();
			// A list subscription never sends sync_check, so an unanswered probe here
			// would tear down a perfectly healthy socket.
			const subscription = manager.subscribe(["narrator-1"], { kind: "list" });
			await Promise.resolve();

			harness.documentTarget.visibilityState = "hidden";
			harness.documentTarget.dispatchEvent(new Event("visibilitychange"));
			harness.documentTarget.visibilityState = "visible";
			harness.documentTarget.dispatchEvent(new Event("visibilitychange"));
			await Bun.sleep(30);

			await Bun.sleep(40);
			expect(syncCheckCount(firstSocket)).toBe(0);
			expect(FakeWebSocket.instances).toHaveLength(1);
			expect(manager.connected).toBe(true);

			manager.unsubscribe(subscription);
		} finally {
			manager.disconnect();
			harness.restore();
		}
	});

	it("离线时关闭半开连接并暂停重试，online 后立即恢复", () => {
		const harness = installBrowserHarness(true);
		const manager = new NarratorWSManager();

		try {
			manager.connect();
			const firstSocket = FakeWebSocket.instances[0];
			firstSocket.open();

			harness.navigatorState.onLine = false;
			harness.windowTarget.dispatchEvent(new Event("offline"));
			expect(firstSocket.readyState).toBe(FakeWebSocket.CLOSED);
			expect(manager.connected).toBe(false);
			expect(manager.disconnected).toBe(true);

			// Manual/fallback retries while navigator reports offline must not create sockets.
			manager.reconnect();
			expect(FakeWebSocket.instances).toHaveLength(1);

			harness.navigatorState.onLine = true;
			harness.windowTarget.dispatchEvent(new Event("online"));
			expect(FakeWebSocket.instances).toHaveLength(2);
			FakeWebSocket.instances[1].open();
			expect(manager.connected).toBe(true);
			expect(manager.disconnected).toBe(false);
		} finally {
			manager.disconnect();
			harness.restore();
		}
	});
});

/** Runs the manager on a fake clock, so the real deadlines can be asserted without waiting. */
function withFakeClock(
	run: (tab: {
		manager: NarratorWSManager;
		harness: ReturnType<typeof installBrowserHarness>;
		hide: () => void;
		show: () => void;
		sockets: () => FakeWebSocket[];
	}) => void,
): void {
	const harness = installBrowserHarness(true);
	jest.useFakeTimers();
	const manager = new NarratorWSManager();
	const setVisibility = (state: DocumentVisibilityState) => {
		harness.documentTarget.visibilityState = state;
		harness.documentTarget.dispatchEvent(new Event("visibilitychange"));
	};
	try {
		run({
			manager,
			harness,
			hide: () => setVisibility("hidden"),
			show: () => setVisibility("visible"),
			sockets: () => FakeWebSocket.instances,
		});
	} finally {
		manager.disconnect();
		jest.useRealTimers();
		harness.restore();
	}
}

/** The server or a proxy closed this socket. */
function dropSocket(socket: FakeWebSocket): void {
	socket.readyState = FakeWebSocket.CLOSED;
	socket.onclose?.({ code: 1006, reason: "" } as CloseEvent);
}

describe("回到前台时换掉卡死的握手", () => {
	it("后台发起、已经卡住的握手在回来时立即换新，不等满 30 秒", () => {
		withFakeClock(({ manager, hide, show, sockets }) => {
			manager.connect();
			jest.advanceTimersByTime(100);
			sockets()[0].open();
			hide();
			dropSocket(sockets()[0]);
			jest.advanceTimersByTime(11_000);
			expect(sockets()).toHaveLength(2);

			show();
			jest.advanceTimersByTime(300);
			expect(sockets()).toHaveLength(3);
			// 不留宽限：Chromium 对同一地址一次只放行一个握手，旧的不关，新的就排队。
			expect(sockets()[1].readyState).toBe(FakeWebSocket.CLOSED);
			sockets()[2].open();
			expect(manager.connected).toBe(true);
		});
	});

	it("回来时网络还没恢复，第一次握手卡住后几秒内再试", () => {
		withFakeClock(({ manager, hide, show, sockets }) => {
			manager.connect();
			jest.advanceTimersByTime(100);
			sockets()[0].open();
			hide();
			jest.advanceTimersByTime(70_000);
			show();
			jest.advanceTimersByTime(300);
			const pending = sockets().length;
			expect(sockets().at(-1)?.readyState).toBe(FakeWebSocket.CONNECTING);
			jest.advanceTimersByTime(3_000);
			expect(sockets()).toHaveLength(pending + 1);
		});
	});

	it("连续卡住时期限翻倍，握手慢的服务器仍能连上", () => {
		// Chromium 把每次提前关掉的握手记为失败，累积十来次后会推迟这个标签页之后的握手。
		withFakeClock(({ manager, hide, show, sockets }) => {
			manager.connect();
			jest.advanceTimersByTime(100);
			sockets()[0].open();
			hide();
			jest.advanceTimersByTime(70_000);
			show();
			jest.advanceTimersByTime(300);
			const before = sockets().length;
			jest.advanceTimersByTime(60_000);
			expect(sockets().length - before).toBeLessThanOrEqual(4);
		});
	});

	it("上次握手就很慢时按那次的耗时放宽，不提前掐断", () => {
		withFakeClock(({ manager, hide, show, sockets }) => {
			manager.connect();
			jest.advanceTimersByTime(12_000);
			sockets()[0].open();
			hide();
			dropSocket(sockets()[0]);
			jest.advanceTimersByTime(1_000);
			show();
			jest.advanceTimersByTime(25_000);
			expect(sockets()).toHaveLength(2);
			expect(sockets()[1].readyState).toBe(FakeWebSocket.CONNECTING);
		});
	});

	it("只是窗口获得焦点、标签页没离开过时，不动正在进行的握手", () => {
		withFakeClock(({ manager, harness, sockets }) => {
			manager.connect();
			jest.advanceTimersByTime(100);
			sockets()[0].open();
			dropSocket(sockets()[0]);
			jest.advanceTimersByTime(1_000);
			for (let i = 0; i < 5; i++) {
				jest.advanceTimersByTime(4_000);
				harness.windowTarget.dispatchEvent(new Event("focus"));
			}
			expect(sockets()).toHaveLength(2);
			expect(sockets()[1].readyState).toBe(FakeWebSocket.CONNECTING);
		});
	});

	it("回来时正在退避等待，就立即重试", () => {
		withFakeClock(({ manager, hide, show, sockets }) => {
			manager.connect();
			jest.advanceTimersByTime(100);
			sockets()[0].open();
			hide();
			for (let i = 0; i < 5; i++) {
				const socket = sockets().at(-1);
				if (socket) dropSocket(socket);
				if (i < 4) jest.advanceTimersByTime(1_000 * 2 ** i);
			}
			const before = sockets().length;
			show();
			jest.advanceTimersByTime(300);
			expect(sockets()).toHaveLength(before + 1);
		});
	});
});

describe("短时离开后探测还显示为打开的连接", () => {
	const openWindow = (manager: NarratorWSManager, socket: FakeWebSocket) => {
		const phases: string[] = [];
		manager.subscribe(["narrator-1"], {
			kind: "messages",
			onHistoryRecovery: (phase) => phases.push(phase),
		});
		socket.open();
		const { requestId } = JSON.parse(socket.sent[0]) as { requestId: string };
		socket.deliver({
			type: "streaming_snapshot",
			narratorId: "narrator-1",
			subscriptionRequestId: requestId,
		});
		return phases;
	};

	it("会话窗口也发探测帧，没有回应就换连接", () => {
		withFakeClock(({ manager, hide, show, sockets }) => {
			manager.connect();
			openWindow(manager, sockets()[0]);
			hide();
			jest.advanceTimersByTime(20_000);
			show();
			jest.advanceTimersByTime(300);
			expect(syncCheckCount(sockets()[0])).toBe(1);
			expect(sockets()).toHaveLength(1);
			jest.advanceTimersByTime(3_000);
			expect(sockets()).toHaveLength(2);
		});
	});

	it("探测的回应只证明连接还活着，不会让窗口重读历史", () => {
		withFakeClock(({ manager, hide, show, sockets }) => {
			manager.connect();
			const phases = openWindow(manager, sockets()[0]);
			const received: unknown[] = [];
			manager.addListener({ narratorIds: "*" }, (frame) => received.push(frame.type));
			hide();
			jest.advanceTimersByTime(20_000);
			show();
			jest.advanceTimersByTime(300);
			const probe = JSON.parse(sockets()[0].sent.at(-1) ?? "{}") as { requestId: string };
			phases.length = 0;
			sockets()[0].deliver({
				type: "full_reload",
				narratorId: "narrator-1",
				subscriptionRequestId: probe.requestId,
			});
			jest.advanceTimersByTime(5_000);
			expect(sockets()).toHaveLength(1);
			expect(phases).toEqual([]);
			expect(received).toEqual([]);
		});
	});
});
