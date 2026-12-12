import { describe, expect, test } from "bun:test";
import { eventBus } from "../lib/event-bus";
import {
	DeviceOfflineError,
	DeviceRpcTimeoutError,
	type SendRpcOptions,
} from "../services/device-connection-service";
import {
	LOST_REASON,
	RemoteSessionOpenUnknownError,
	spawnRemoteSession,
	terminalSessionId,
	utf8IncompleteTail,
} from "./remote-session";

const DEVICE = "device-1";

/**
 * A fake executor with the Go session semantics: byte-sequenced output with a
 * retention window, attach from `since`, writeId dedupe, and a connection that
 * can drop (pending and new RPCs fail with DeviceOfflineError) and return.
 */
function fakeExecutor(retain = 1 << 20) {
	interface Attacher {
		pos: number;
		onStream: NonNullable<SendRpcOptions["onStream"]>;
		resolve: (value: unknown) => void;
		reject: (error: Error) => void;
	}
	const state = {
		online: true,
		output: new Uint8Array(0),
		firstSeq: 0,
		endSeq: 0,
		exitCode: undefined as number | undefined,
		opened: false,
		input: [] as string[],
		seen: new Set<string>(),
		calls: [] as { method: string; params: Record<string, unknown> }[],
		attachers: new Set<Attacher>(),
		/** Apply the next write but lose its acknowledgement (connection drops). */
		loseNextWriteAck: false,
		/** Start the session but lose the open's reply (connection drops). */
		loseNextOpenAck: false,
		/** The next open starts the session but its answer misses the RPC deadline, after this long. */
		timeOutNextOpen: false,
		openTimeoutAfterMs: 0,
		/** Lookups and repeated opens answer "still starting" this many more times. */
		stillStarting: 0,
		/**
		 * Writes fail as offline while the endpoint still counts as online (the
		 * connection that serves the session is not the endpoint's own).
		 */
		writesUnreachable: false,
	};
	const pump = (a: Attacher) => {
		if (a.pos < state.firstSeq) {
			a.onStream(
				"session.gap",
				new TextEncoder().encode(JSON.stringify({ from: a.pos, to: state.firstSeq })),
			);
			a.pos = state.firstSeq;
		}
		if (a.pos < state.endSeq) {
			a.onStream("session.data", state.output.slice(a.pos - state.firstSeq));
			a.pos = state.endSeq;
		}
		if (state.exitCode !== undefined) {
			state.attachers.delete(a);
			a.resolve({ exitCode: state.exitCode, endSeq: state.endSeq });
		}
	};
	const exec = {
		state,
		emit(bytes: Uint8Array | string) {
			const chunk = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
			const joined = new Uint8Array(state.output.length + chunk.length);
			joined.set(state.output);
			joined.set(chunk, state.output.length);
			state.endSeq += chunk.length;
			const drop = Math.max(0, joined.length - retain);
			state.output = joined.slice(drop);
			state.firstSeq += drop;
			if (state.online) for (const a of [...state.attachers]) pump(a);
		},
		exit(code: number) {
			state.exitCode = code;
			if (state.online) for (const a of [...state.attachers]) pump(a);
		},
		disconnect() {
			state.online = false;
			for (const a of [...state.attachers]) a.reject(new DeviceOfflineError(DEVICE));
			state.attachers.clear();
			eventBus.emit({ type: "device:status", deviceId: DEVICE, status: "offline" });
		},
		reconnect() {
			state.online = true;
			eventBus.emit({ type: "device:status", deviceId: DEVICE, status: "online" });
		},
		isDeviceOnline: () => state.online,
		sendRpc: (
			_deviceId: string,
			method: string,
			params: Record<string, unknown>,
			options?: SendRpcOptions,
		): Promise<unknown> => {
			state.calls.push({ method, params });
			if (!state.online) return Promise.reject(new DeviceOfflineError(DEVICE));
			switch (method) {
				case "session.open":
					if (state.opened && state.stillStarting > 0) {
						state.stillStarting--;
						return Promise.reject(new Error("session is still starting"));
					}
					if (state.opened) return Promise.reject(new Error("session already exists"));
					state.opened = true;
					if (state.timeOutNextOpen) {
						state.timeOutNextOpen = false;
						return Bun.sleep(state.openTimeoutAfterMs).then(() =>
							Promise.reject(
								new DeviceRpcTimeoutError("RPC session.open to device timed out after 120000ms"),
							),
						);
					}
					if (state.loseNextOpenAck) {
						state.loseNextOpenAck = false;
						exec.disconnect();
						return Promise.reject(new DeviceOfflineError(DEVICE));
					}
					return Promise.resolve({ sessionId: params.sessionId });
				case "session.attach": {
					if (!state.opened) return Promise.reject(new Error("session not found"));
					const since = params.since as number;
					if (since > state.endSeq)
						return Promise.reject(new Error("sequence is beyond the end of output"));
					return new Promise((resolve, reject) => {
						const a: Attacher = {
							pos: since,
							onStream: options?.onStream ?? (() => {}),
							resolve,
							reject,
						};
						state.attachers.add(a);
						options?.signal?.addEventListener("abort", () => {
							state.attachers.delete(a);
							reject(new Error("aborted"));
						});
						pump(a);
					});
				}
				case "session.info":
					if (state.opened && state.stillStarting > 0) {
						state.stillStarting--;
						return Promise.reject(new Error("session is still starting"));
					}
					if (!state.opened) return Promise.reject(new Error("session not found"));
					return Promise.resolve({ sessionId: params.sessionId, state: "running" });
				case "session.write": {
					if (state.writesUnreachable) return Promise.reject(new DeviceOfflineError(DEVICE));
					const id = params.writeId as string;
					if (!state.seen.has(id)) {
						state.seen.add(id);
						state.input.push(Buffer.from(params.dataB64 as string, "base64").toString());
					}
					if (state.loseNextWriteAck) {
						state.loseNextWriteAck = false;
						exec.disconnect();
						return Promise.reject(new DeviceOfflineError(DEVICE));
					}
					return Promise.resolve({ duplicate: false });
				}
				default:
					return Promise.resolve({});
			}
		},
	};
	return exec;
}

async function until(cond: () => boolean) {
	const deadline = Date.now() + 2_000;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error("condition not reached");
		await Bun.sleep(5);
	}
}

function capture() {
	const chunks: { text: string; seq: number }[] = [];
	return {
		chunks,
		onData: (text: string, seq: number) => {
			chunks.push({ text, seq });
		},
		text: () => chunks.map((c) => c.text).join(""),
		lastSeq: () => chunks.at(-1)?.seq,
	};
}

const openOpts = { cmd: ["/bin/sh", "-l"], cwd: "/home", env: {}, cols: 80, rows: 24 };

describe("utf8IncompleteTail", () => {
	test("counts only an unfinished trailing sequence", () => {
		const euro = new TextEncoder().encode("€"); // 3 bytes
		expect(utf8IncompleteTail(new TextEncoder().encode("ab"))).toBe(0);
		expect(utf8IncompleteTail(euro)).toBe(0);
		expect(utf8IncompleteTail(euro.slice(0, 1))).toBe(1);
		expect(utf8IncompleteTail(euro.slice(0, 2))).toBe(2);
		expect(utf8IncompleteTail(new Uint8Array([0x61, 0xf0, 0x9f, 0x98]))).toBe(3);
	});
});

describe("spawnRemoteSession", () => {
	test("opens, streams with byte positions, and keeps split characters whole", async () => {
		const exec = fakeExecutor();
		const out = capture();
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{ open: openOpts, since: 0, onData: out.onData },
			exec,
		);
		await runtime.ready;
		const euro = new TextEncoder().encode("€");
		exec.emit("a");
		exec.emit(euro.slice(0, 2));
		await until(() => out.text() === "a");
		// The incomplete character is held back and not counted as delivered.
		expect(out.lastSeq()).toBe(1);
		exec.emit(euro.slice(2));
		await until(() => out.text() === "a€");
		expect(out.lastSeq()).toBe(4);
		expect(exec.state.calls[0]).toMatchObject({
			method: "session.open",
			params: { sessionId: "s1", kind: "pty", cwd: "/home" },
		});
		runtime.detach();
	});

	test("survives a dropped connection and resumes with exactly the unseen bytes", async () => {
		const exec = fakeExecutor();
		const out = capture();
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{ open: openOpts, since: 0, onData: out.onData },
			exec,
		);
		await runtime.ready;
		exec.emit("one ");
		await until(() => out.text() === "one ");
		exec.disconnect();
		exec.emit("two "); // produced while NarraFork could not read
		exec.emit("three");
		let settled = false;
		void runtime.exited.then(() => {
			settled = true;
		});
		await Bun.sleep(30);
		expect(settled).toBe(false);
		exec.reconnect();
		await until(() => out.text() === "one two three");
		const attaches = exec.state.calls.filter((c) => c.method === "session.attach");
		expect(attaches.at(-1)?.params.since).toBe(4);
		exec.exit(0);
		expect(await runtime.exited).toBe(0);
		// The terminal service releases only after persisting the final state.
		expect(exec.state.calls.some((c) => c.method.match(/session\.(release|kill)/))).toBe(false);
	});

	test("input is ordered and applied once across a lost acknowledgement", async () => {
		const exec = fakeExecutor();
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{ open: openOpts, since: 0, onData: () => {} },
			exec,
		);
		await runtime.ready;
		exec.state.loseNextWriteAck = true;
		runtime.write("rm -rf build\n");
		runtime.write("make\n");
		await until(() => !exec.state.online);
		// Typed while the device is away: queued, not dropped.
		runtime.write("ls\n");
		exec.reconnect();
		await until(() => exec.state.input.length === 3);
		await Bun.sleep(20);
		expect(exec.state.input).toEqual(["rm -rf build\n", "make\n", "ls\n"]);
		const writes = exec.state.calls.filter((c) => c.method === "session.write");
		// The first write was retried with its original id.
		expect(writes[0].params.writeId).toBe(writes[1].params.writeId);
		runtime.detach();
	});

	test("input waits, without spinning, while its connection is down but the endpoint is online", async () => {
		const exec = fakeExecutor();
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{ open: openOpts, since: 0, onData: () => {} },
			exec,
		);
		await runtime.ready;
		exec.state.writesUnreachable = true;
		runtime.write("typed\n");
		runtime.resize(100, 30);
		// A loop that never yields would starve this timer.
		const started = Date.now();
		await Bun.sleep(300);
		expect(Date.now() - started).toBeLessThan(1_000);
		const attempts = exec.state.calls.filter((c) => c.method === "session.write").length;
		expect(attempts).toBeGreaterThan(0);
		expect(attempts).toBeLessThanOrEqual(3);
		exec.state.writesUnreachable = false;
		await until(() => exec.state.input.length === 1);
		expect(exec.state.input).toEqual(["typed\n"]);
		runtime.detach();
	});

	test("reports output the device no longer retains instead of skipping it", async () => {
		const exec = fakeExecutor(4);
		const out = capture();
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{ open: openOpts, since: 0, onData: out.onData },
			exec,
		);
		await runtime.ready;
		exec.disconnect();
		exec.emit("0123456789");
		exec.reconnect();
		await until(() => out.text().includes("6789"));
		expect(out.text()).toContain("6 bytes of output were not retained");
		expect(out.lastSeq()).toBe(10);
		runtime.detach();
	});

	test("resuming after a NarraFork restart starts at the saved position", async () => {
		const exec = fakeExecutor();
		exec.state.opened = true;
		exec.emit("before restart|after restart");
		const out = capture();
		const runtime = spawnRemoteSession(DEVICE, "s1", { since: 15, onData: out.onData }, exec);
		await until(() => out.text() === "after restart");
		expect(exec.state.calls.some((c) => c.method === "session.open")).toBe(false);
		runtime.detach();
	});

	test("a lost session (executor restarted) ends the terminal", async () => {
		const exec = fakeExecutor();
		const runtime = spawnRemoteSession(DEVICE, "s1", { since: 0, onData: () => {} }, exec);
		expect(await runtime.exited).toBeNull();
	});

	test("detach stops reading but never stops the shell", async () => {
		const exec = fakeExecutor();
		const out = capture();
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{ open: openOpts, since: 0, onData: out.onData },
			exec,
		);
		await runtime.ready;
		runtime.detach();
		exec.emit("ignored");
		await Bun.sleep(20);
		expect(out.text()).toBe("");
		expect(exec.state.calls.some((c) => c.method === "session.kill")).toBe(false);
	});

	test("kill stops reading and leaves stopping the session to the terminal service", async () => {
		const exec = fakeExecutor();
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{ open: openOpts, since: 0, onData: () => {} },
			exec,
		);
		await runtime.ready;
		runtime.kill();
		expect(await runtime.exited).toBe(-1);
		await Bun.sleep(20);
		expect(exec.state.calls.some((c) => c.method === "session.kill")).toBe(false);
	});

	test("an open whose reply was lost is adopted once the device returns", async () => {
		const exec = fakeExecutor();
		exec.state.loseNextOpenAck = true;
		const out = capture();
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{ open: openOpts, since: 0, onData: out.onData },
			exec,
		);
		await until(() => !exec.state.online);
		exec.reconnect();
		await runtime.ready;
		expect(exec.state.calls.filter((c) => c.method === "session.open")).toHaveLength(2);
		exec.emit("adopted");
		await until(() => out.text() === "adopted");
		runtime.detach();
	});

	test("an open that stays unconfirmed is reported as possibly started", async () => {
		const exec = fakeExecutor();
		exec.state.loseNextOpenAck = true;
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{ open: openOpts, since: 0, onData: () => {} },
			{ ...exec, openTimeoutMs: 50 },
		);
		await expect(runtime.ready).rejects.toBeInstanceOf(RemoteSessionOpenUnknownError);
		expect(await runtime.exited).toBeNull();
	});

	test("a gap is reported before its notice and later output", async () => {
		const exec = fakeExecutor(4);
		const events: string[] = [];
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{
				open: openOpts,
				since: 0,
				onData: (text) => {
					events.push(`data:${text.includes("not retained") ? "notice" : text}`);
				},
				onGap: (missing, seq) => {
					events.push(`gap:${missing}@${seq}`);
				},
			},
			exec,
		);
		await runtime.ready;
		exec.disconnect();
		exec.emit("0123456789");
		exec.reconnect();
		await until(() => events.includes("data:6789"));
		expect(events).toEqual(["gap:6@6", "data:notice", "data:6789"]);
		runtime.detach();
	});

	test("an exec session opens with its command and delivers raw bytes with positions", async () => {
		const exec = fakeExecutor(4);
		const chunks: { bytes: Uint8Array; seq: number }[] = [];
		const lost: string[] = [];
		const runtime = spawnRemoteSession(
			DEVICE,
			"nf-bash-1",
			{
				open: { kind: "exec", command: "make", cwd: "/w", timeoutMs: 5_000 },
				since: 0,
				onBytes: (bytes, seq) => chunks.push({ bytes, seq }),
				onLost: (reason) => lost.push(reason),
			},
			exec,
		);
		await runtime.ready;
		expect(exec.state.calls[0]).toEqual({
			method: "session.open",
			params: {
				sessionId: "nf-bash-1",
				kind: "exec",
				command: "make",
				cwd: "/w",
				timeoutMs: 5_000,
				reportStarting: true,
			},
		});
		// A split character is passed through untouched: bytes are not decoded here.
		exec.emit(new Uint8Array([0xe4, 0xb8]));
		await until(() => chunks.length === 1);
		expect([...chunks[0].bytes]).toEqual([0xe4, 0xb8]);
		expect(chunks[0].seq).toBe(2);
		exec.disconnect();
		exec.emit("0123456789");
		exec.reconnect();
		exec.exit(3);
		expect(await runtime.exited).toBe(3);
		const text = new TextDecoder().decode(
			Buffer.concat(chunks.slice(1).map((chunk) => Buffer.from(chunk.bytes))),
		);
		expect(text).toBe("\n[NarraFork: 6 bytes of output were not retained by the device]\n6789");
		expect(chunks.at(-1)?.seq).toBe(12);
		expect(lost).toEqual([]);
	});

	test("a command whose open reply was lost is confirmed, never sent twice", async () => {
		const exec = fakeExecutor();
		exec.state.loseNextOpenAck = true;
		const runtime = spawnRemoteSession(
			DEVICE,
			"nf-bash-2",
			{ open: { kind: "exec", command: "deploy", cwd: "/w" }, since: 0, onBytes: () => {} },
			{ ...exec, openTimeoutMs: 2_000 },
		);
		await Bun.sleep(20);
		exec.reconnect();
		await runtime.ready;
		const methods = exec.state.calls.map((call) => call.method);
		expect(methods.filter((method) => method === "session.open")).toHaveLength(1);
		expect(methods).toContain("session.info");
		runtime.detach();
	});

	test("a timed-out open is adopted like a lost one, even after longer than the recovery window", async () => {
		const exec = fakeExecutor();
		exec.state.timeOutNextOpen = true;
		// The first answer is missed only after the whole recovery window would have passed.
		exec.state.openTimeoutAfterMs = 120;
		const seen: Array<SendRpcOptions | undefined> = [];
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{ open: openOpts, since: 0, onData: () => {} },
			{
				...exec,
				openTimeoutMs: 60,
				sendRpc: (deviceId, method, params, options) => {
					if (method === "session.open") seen.push(options);
					return exec.sendRpc(deviceId, method, params, options);
				},
			},
		);
		await runtime.ready;
		expect(exec.state.calls.filter((c) => c.method === "session.open")).toHaveLength(2);
		// The retry is bounded by the recovery window, not the default RPC timeout.
		expect(seen[0]?.timeoutMs).toBeUndefined();
		expect(seen[1]?.timeoutMs).toBeLessThanOrEqual(60);
		runtime.detach();
	});

	test("a retried open waits while the executor is still starting the shell", async () => {
		const exec = fakeExecutor();
		exec.state.timeOutNextOpen = true;
		exec.state.stillStarting = 2;
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{ open: openOpts, since: 0, onData: () => {} },
			{ ...exec, openTimeoutMs: 2_000 },
		);
		await runtime.ready;
		// Two "still starting" answers, then "already exists": adopted only once it runs.
		const opens = exec.state.calls.filter((c) => c.method === "session.open");
		expect(opens).toHaveLength(4);
		expect(opens.every((c) => c.params.reportStarting === true)).toBe(true);
		expect(exec.state.stillStarting).toBe(0);
		runtime.detach();
	});

	test("a command still starting when its open timed out is confirmed once it runs", async () => {
		const exec = fakeExecutor();
		exec.state.timeOutNextOpen = true;
		exec.state.stillStarting = 2;
		const runtime = spawnRemoteSession(
			DEVICE,
			"nf-bash-4",
			{ open: { kind: "exec", command: "deploy", cwd: "/w" }, since: 0, onBytes: () => {} },
			{ ...exec, openTimeoutMs: 2_000 },
		);
		await runtime.ready;
		const methods = exec.state.calls.map((call) => call.method);
		expect(methods.filter((method) => method === "session.open")).toHaveLength(1);
		expect(methods.filter((method) => method === "session.info")).toHaveLength(3);
		runtime.detach();
	});

	test("a command whose open timed out is confirmed, never sent twice", async () => {
		const exec = fakeExecutor();
		exec.state.timeOutNextOpen = true;
		const runtime = spawnRemoteSession(
			DEVICE,
			"nf-bash-3",
			{ open: { kind: "exec", command: "deploy", cwd: "/w" }, since: 0, onBytes: () => {} },
			exec,
		);
		await runtime.ready;
		const methods = exec.state.calls.map((call) => call.method);
		expect(methods.filter((method) => method === "session.open")).toHaveLength(1);
		expect(methods).toContain("session.info");
		runtime.detach();
	});

	test("an executor that lost the command after a lost open reply leaves the start unknown", async () => {
		const exec = fakeExecutor();
		exec.state.loseNextOpenAck = true;
		const runtime = spawnRemoteSession(
			DEVICE,
			"nf-bash-3",
			{ open: { kind: "exec", command: "deploy", cwd: "/w" }, since: 0, onBytes: () => {} },
			{ ...exec, openTimeoutMs: 2_000 },
		);
		await Bun.sleep(20);
		// The executor restarted: it no longer knows the session.
		exec.state.opened = false;
		exec.reconnect();
		const error = await (runtime.ready ?? Promise.resolve()).then(
			() => null,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(RemoteSessionOpenUnknownError);
		expect(exec.state.calls.filter((call) => call.method === "session.open")).toHaveLength(1);
	});

	test("the executor's own deadline is reported with the exit", async () => {
		const exec = fakeExecutor();
		const exits: unknown[] = [];
		const runtime = spawnRemoteSession(
			DEVICE,
			"nf-bash-4",
			{
				open: { kind: "exec", command: "sleep 9", cwd: "/w", timeoutMs: 10 },
				since: 0,
				onBytes: () => {},
				onExit: (exit) => exits.push(exit),
			},
			{
				...exec,
				sendRpc: (deviceId, method, params, options) =>
					method === "session.attach"
						? Promise.resolve({ exitCode: 137, endSeq: 0, timedOut: true })
						: exec.sendRpc(deviceId, method, params, options),
			},
		);
		expect(await runtime.exited).toBe(137);
		expect(exits).toEqual([{ exitCode: 137, timedOut: true, outputIncomplete: false }]);
	});

	test("a session lost to an executor restart delivers its recorded output, then ends", async () => {
		const exec = fakeExecutor();
		exec.state.opened = true;
		const out = capture();
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{ since: 0, onData: out.onData },
			{
				...exec,
				sendRpc: (deviceId, method, params, options) => {
					if (method !== "session.attach") return exec.sendRpc(deviceId, method, params, options);
					options?.onStream?.("session.data", new TextEncoder().encode("recorded output\r\n"));
					return Promise.resolve({ exitCode: -1, endSeq: 17, lost: true });
				},
			},
		);
		expect(await runtime.exited).toBeNull();
		expect(out.text()).toStartWith("recorded output\r\n");
		expect(out.text()).toContain("executor restarted while this was running");
	});

	test("a lost command reports the restart to its owner instead of a terminal notice", async () => {
		const exec = fakeExecutor();
		exec.state.opened = true;
		const chunks: string[] = [];
		const lost: string[] = [];
		const runtime = spawnRemoteSession(
			DEVICE,
			"nf-bash-5",
			{
				since: 0,
				onBytes: (bytes) => chunks.push(new TextDecoder().decode(bytes)),
				onLost: (reason) => lost.push(reason),
			},
			{
				...exec,
				sendRpc: (deviceId, method, params, options) => {
					if (method !== "session.attach") return exec.sendRpc(deviceId, method, params, options);
					options?.onStream?.("session.data", new TextEncoder().encode("step 1\n"));
					return Promise.resolve({ exitCode: -1, endSeq: 7, lost: true });
				},
			},
		);
		expect(await runtime.exited).toBeNull();
		expect(chunks.join("")).toBe("step 1\n");
		expect(lost).toEqual([LOST_REASON]);
	});

	test("a session the executor no longer has is reported as lost", async () => {
		const exec = fakeExecutor();
		const lost: string[] = [];
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{ since: 0, onBytes: () => {}, onLost: (reason) => lost.push(reason) },
			exec,
		);
		expect(await runtime.exited).toBeNull();
		expect(lost).toEqual(["session not found"]);
	});

	test("backpressure aborts large frames, preserves UTF-8, and ignores late attach output", async () => {
		const exec = fakeExecutor();
		exec.state.opened = true;
		const ready = Promise.withResolvers<void>();
		let full = false;
		let unlimited = false;
		const chunks: string[] = [];
		const sizes: number[] = [];
		const readers: SendRpcOptions[] = [];
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{
				since: 0,
				onData: (text, _seq, bytes) => {
					if (full && !unlimited) return { retryAfter: ready.promise };
					chunks.push(text);
					sizes.push(bytes?.length ?? 0);
					full = true;
				},
			},
			{
				...exec,
				sendRpc: (device, method, params, options) => {
					if (method === "session.attach" && options) readers.push(options);
					return exec.sendRpc(device, method, params, options);
				},
			},
		);
		await until(() => readers.length === 1);
		// The first frame leaves a UTF-8 carry. The next giant frame must be
		// replayed without either dropping or duplicating that character.
		exec.emit(new Uint8Array([0x61, 0xe4]));
		const rest = new TextEncoder().encode(`中${"z".repeat(70_000)}`).subarray(1);
		exec.emit(rest);
		expect(readers[0].signal?.aborted).toBe(true);
		expect(runtime.consumedSeq).toBe(2);
		readers[0].onStream?.("session.data", new TextEncoder().encode("late"));
		expect(runtime.consumedSeq).toBe(2);
		let ended = false;
		void runtime.exited.then(() => {
			ended = true;
		});
		exec.exit(7);
		await Bun.sleep(5);
		expect(ended).toBe(false);
		unlimited = true;
		ready.resolve();
		expect(await runtime.exited).toBe(7);
		expect(exec.state.calls.filter((c) => c.method === "session.attach")[1].params.since).toBe(2);
		expect(chunks.join("")).toBe(`a中${"z".repeat(70_000)}`);
		expect(sizes.every((size) => size <= 32 * 1024)).toBe(true);
		expect(exec.state.calls.some((c) => c.method === "session.kill")).toBe(false);
	});

	test("a partially accepted giant frame resumes exactly at its bounded block", async () => {
		const exec = fakeExecutor();
		exec.state.opened = true;
		const gate = Promise.withResolvers<void>();
		let accepted = 0;
		let released = false;
		const readers: SendRpcOptions[] = [];
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{
				since: 0,
				onData: (_text, _seq, bytes) => {
					if (accepted && !released) return { retryAfter: gate.promise };
					accepted += bytes?.length ?? 0;
				},
			},
			{
				...exec,
				sendRpc: (device, method, params, options) => {
					if (method === "session.attach" && options) readers.push(options);
					return exec.sendRpc(device, method, params, options);
				},
			},
		);
		await until(() => exec.state.attachers.size === 1);
		exec.emit("x".repeat(100_000));
		expect(runtime.consumedSeq).toBe(32 * 1024);
		expect(exec.state.attachers.size).toBe(0);
		eventBus.emit({ type: "device:status", deviceId: DEVICE, status: "online" });
		await Bun.sleep(5);
		expect(readers).toHaveLength(1);
		released = true;
		gate.resolve();
		await until(() => runtime.consumedSeq === 100_000);
		expect(accepted).toBe(100_000);
		readers[0].onStream?.("session.data", new Uint8Array([120]));
		readers[0].onStream?.("session.gap", new TextEncoder().encode('{"to":200000}'));
		expect(runtime.consumedSeq).toBe(100_000);
		expect(accepted).toBe(100_000);
		expect(exec.state.calls.filter((c) => c.method === "session.attach")[1].params.since).toBe(
			32 * 1024,
		);
		runtime.detach();
	});

	for (const stop of ["detach", "kill", "revoked"] as const) {
		test(`${stop} cancels a capacity pause without reattaching or stopping the shell`, async () => {
			const exec = fakeExecutor();
			exec.state.opened = true;
			const gate = Promise.withResolvers<void>();
			const runtime = spawnRemoteSession(
				DEVICE,
				"s1",
				{
					since: 0,
					onData: () => ({ retryAfter: gate.promise }),
				},
				exec,
			);
			await until(() => exec.state.attachers.size === 1);
			exec.emit("blocked");
			await Bun.sleep(5);
			if (stop === "revoked") eventBus.emit({ type: "device:revoked", deviceId: DEVICE });
			else runtime[stop]();
			if (stop !== "detach") await runtime.exited;
			gate.resolve();
			await Bun.sleep(5);
			expect(runtime.consumedSeq).toBe(0);
			expect(exec.state.calls.filter((c) => c.method === "session.attach")).toHaveLength(1);
			expect(exec.state.calls.some((c) => c.method === "session.kill")).toBe(false);
		});
	}

	test("gap control and notice pause independently, without replaying accepted control", async () => {
		const exec = fakeExecutor();
		exec.state.opened = true;
		exec.emit("abcdef");
		exec.state.output = exec.state.output.slice(4);
		exec.state.firstSeq = 4;
		const controlGate = Promise.withResolvers<void>();
		const noticeGate = Promise.withResolvers<void>();
		let controlReady = false;
		let noticeReady = false;
		let controlCalls = 0;
		const order: string[] = [];
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{
				since: 0,
				onGap: () => {
					controlCalls++;
					if (!controlReady) return { retryAfter: controlGate.promise };
					order.push("gap");
				},
				onData: (text) => {
					if (text.includes("not retained") && !noticeReady)
						return { retryAfter: noticeGate.promise };
					order.push(text.includes("not retained") ? "notice" : text);
				},
			},
			exec,
		);
		await until(() => controlCalls === 1);
		expect(runtime.consumedSeq).toBe(0);
		controlReady = true;
		controlGate.resolve();
		await until(() => runtime.consumedSeq === 4);
		expect(order).toEqual(["gap"]);
		expect(controlCalls).toBe(2);
		noticeReady = true;
		noticeGate.resolve();
		await until(() => runtime.consumedSeq === 6);
		expect(order).toEqual(["gap", "notice", "ef"]);
		expect(controlCalls).toBe(2);
		runtime.detach();
	});

	for (const outcome of ["lost", "incomplete"] as const) {
		test(`${outcome} waits for terminal control and notice before completing`, async () => {
			const control = Promise.withResolvers<void>();
			const notice = Promise.withResolvers<void>();
			let controlReady = false;
			let noticeReady = false;
			let calls = 0;
			let ended = false;
			const order: string[] = [];
			const runtime = spawnRemoteSession(
				DEVICE,
				"s1",
				{
					since: 0,
					onRestartInterrupted: () => {
						calls++;
						if (!controlReady) return { retryAfter: control.promise };
						order.push("control");
					},
					onData: () => {
						if (!noticeReady) return { retryAfter: notice.promise };
						order.push("notice");
					},
					onExit: () => {
						order.push("exit");
					},
				},
				{
					isDeviceOnline: () => true,
					sendRpc: async () => ({
						exitCode: 3,
						lost: outcome === "lost",
						outputIncomplete: outcome === "incomplete",
					}),
				},
			);
			void runtime.exited.then(() => {
				ended = true;
			});
			await until(() => calls === 1);
			expect(ended).toBe(false);
			controlReady = true;
			control.resolve();
			await until(() => order.length === 1);
			expect(ended).toBe(false);
			noticeReady = true;
			notice.resolve();
			await runtime.exited;
			expect(calls).toBe(2);
			expect(order).toEqual(
				outcome === "lost" ? ["control", "notice"] : ["control", "notice", "exit"],
			);
		});
	}

	for (const prefixLength of [0, 32 * 1024, 32 * 1024 - 1]) {
		for (const pauseAtBom of [false, true]) {
			test(`BOM survives block/replay boundaries (${prefixLength}, pause=${pauseAtBom})`, async () => {
				const exec = fakeExecutor();
				exec.state.opened = true;
				const gate = Promise.withResolvers<void>();
				let released = !pauseAtBom;
				let rejected = false;
				const chunks: string[] = [];
				const runtime = spawnRemoteSession(
					DEVICE,
					"s1",
					{
						since: 0,
						onData: (text) => {
							if (!released && (prefixLength === 0 || text.includes("\uFEFF"))) {
								rejected = true;
								return { retryAfter: gate.promise };
							}
							chunks.push(text);
						},
					},
					exec,
				);
				await until(() => exec.state.attachers.size === 1);
				exec.emit(`${"x".repeat(prefixLength)}\uFEFFend`);
				if (pauseAtBom) {
					await until(() => rejected);
					expect(runtime.consumedSeq).toBe(prefixLength ? 32 * 1024 : 0);
					released = true;
					gate.resolve();
				}
				exec.exit(0);
				await runtime.exited;
				expect(chunks.join("")).toBe(
					`${"x".repeat(prefixLength)}${prefixLength ? "\uFEFF" : ""}end`,
				);
			});
		}
	}

	for (const where of ["data", "gap", "notice-retry", "restart", "exit"] as const) {
		test(`throwing ${where} callback stops reading and releases paused work`, async () => {
			const exec = fakeExecutor();
			exec.state.opened = true;
			const gate = Promise.withResolvers<void>();
			let noticeReady = false;
			const lost: string[] = [];
			const runtime = spawnRemoteSession(
				DEVICE,
				"s1",
				{
					since: 0,
					onData: () => {
						if (where === "data") throw new Error("data failed");
						if (where === "notice-retry") {
							if (!noticeReady) return { retryAfter: gate.promise };
							throw new Error("notice-retry failed");
						}
					},
					onGap: () => {
						if (where === "gap") throw new Error("gap failed");
					},
					onRestartInterrupted: () => {
						if (where === "restart") throw new Error("restart failed");
					},
					onExit: () => {
						if (where === "exit") throw new Error("exit failed");
					},
					onLost: (reason) => {
						lost.push(reason);
					},
				},
				{
					...exec,
					sendRpc: (device, method, params, options) => {
						if (method === "session.attach" && (where === "restart" || where === "exit"))
							return Promise.resolve({ exitCode: 0, outputIncomplete: where === "restart" });
						return exec.sendRpc(device, method, params, options);
					},
				},
			);
			if (where === "data" || where === "gap" || where === "notice-retry") {
				await until(() => exec.state.attachers.size === 1);
				if (where === "data") exec.emit("data");
				else {
					const reader = [...exec.state.attachers][0];
					reader.onStream("session.gap", new TextEncoder().encode('{"to":5}'));
					if (where === "notice-retry") {
						await Bun.sleep(5);
						noticeReady = true;
						gate.resolve();
					}
				}
			}
			await runtime.exited;
			expect(lost).toEqual([`${where} failed`]);
			expect(exec.state.attachers.size).toBe(0);
		});
	}

	for (const open of [false, true]) {
		test(`read readiness delays attach but not runtime.ready (open=${open})`, async () => {
			const exec = fakeExecutor();
			exec.state.opened = !open;
			exec.emit("saved");
			const gate = Promise.withResolvers<void>();
			const out = capture();
			const runtime = spawnRemoteSession(
				DEVICE,
				"s1",
				{
					since: 2,
					open: open ? openOpts : undefined,
					readReady: gate.promise,
					onData: out.onData,
				},
				exec,
			);
			await runtime.ready;
			await Bun.sleep(5);
			expect(exec.state.calls.filter((c) => c.method === "session.attach")).toHaveLength(0);
			expect(runtime.consumedSeq).toBe(2);
			gate.resolve();
			await until(() => runtime.consumedSeq === 5);
			expect(out.text()).toBe("ved");
			expect(exec.state.calls.find((c) => c.method === "session.attach")?.params.since).toBe(2);
			runtime.detach();
		});
	}

	for (const stop of ["detach", "kill", "revoked"] as const) {
		test(`${stop} cancels read readiness without attaching`, async () => {
			const exec = fakeExecutor();
			exec.state.opened = true;
			const gate = Promise.withResolvers<void>();
			const runtime = spawnRemoteSession(
				DEVICE,
				"s1",
				{
					since: 12,
					readReady: gate.promise,
				},
				exec,
			);
			await runtime.ready;
			if (stop === "revoked") eventBus.emit({ type: "device:revoked", deviceId: DEVICE });
			else runtime[stop]();
			if (stop !== "detach") await runtime.exited;
			gate.resolve();
			await Bun.sleep(5);
			expect(exec.state.calls.filter((c) => c.method === "session.attach")).toHaveLength(0);
			expect(runtime.consumedSeq).toBe(12);
		});
	}

	test("rejected read readiness ends explicitly without attaching", async () => {
		const exec = fakeExecutor();
		exec.state.opened = true;
		const gate = Promise.withResolvers<void>();
		const lost: string[] = [];
		const runtime = spawnRemoteSession(
			DEVICE,
			"s1",
			{
				since: 0,
				readReady: gate.promise,
				onLost: (reason) => {
					lost.push(reason);
				},
			},
			exec,
		);
		await runtime.ready;
		gate.reject(new Error("consumer unavailable"));
		expect(await runtime.exited).toBeNull();
		expect(lost).toEqual(["output read readiness failed: consumer unavailable"]);
		expect(exec.state.calls.filter((c) => c.method === "session.attach")).toHaveLength(0);
	});

	test("terminal session ids are stable and valid executor ids", () => {
		expect(terminalSessionId("abc_DEF-123")).toBe("nf-term-abc_DEF-123");
		expect(terminalSessionId("abc_DEF-123")).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
	});
});
