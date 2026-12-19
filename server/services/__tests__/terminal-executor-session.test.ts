import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { db, sqlite } from "../../db";
import { backgroundTasks, executorSessionCleanups, narrators, terminals } from "../../db/schema";
import { eventBus } from "../../lib/event-bus";
import { resetLocalExecutorAvailability } from "../../lib/local-executor/availability";
import { LOCAL_EXECUTOR_ENDPOINT_ID } from "../../lib/local-executor/endpoint";
import * as supervisorModule from "../../lib/local-executor/supervisor";
import { logger } from "../../lib/logger";
import { settings } from "../../lib/settings";
import { BufferManager } from "../../terminal/buffer-manager";
import { HeldOutputBudget, HeldOutputQueue } from "../../terminal/held-output";
import { backgroundTaskService } from "../background-task-service";
import type { SendRpcOptions } from "../device-connection-service";
import * as deviceConnections from "../device-connection-service";
import * as deviceService from "../device-service";
import { terminalService } from "../terminal-service";
import * as terminalWatches from "../terminal-watch-service";

const now = "2026-01-01T00:00:00.000Z";
const calls: {
	method: string;
	params: Record<string, unknown>;
	options?: SendRpcOptions;
	endpoint?: string;
}[] = [];

let endAttach: ((result: unknown) => void) | undefined;
let attachStream: SendRpcOptions["onStream"];
/** Terminal row status at the moment each session.kill was sent. */
const killSeenStatus: (string | undefined)[] = [];
const defaultRpc: typeof deviceConnections.sendRpc = (endpoint, method, params, options) => {
	calls.push({ method, params, options, endpoint });
	// attach stays open like a live session; everything else succeeds.
	if (method === "session.attach")
		return new Promise((resolve) => {
			attachStream = options?.onStream;
			endAttach = resolve;
		});
	if (method === "session.kill") {
		const id = String(params.sessionId).replace(/^nf-term-/, "");
		killSeenStatus.push(db.select().from(terminals).where(eq(terminals.id, id)).get()?.status);
	}
	return Promise.resolve({});
};
const sendRpc = spyOn(deviceConnections, "sendRpc").mockImplementation(defaultRpc);
let deviceOnline = true;
const online = spyOn(deviceConnections, "isDeviceOnline").mockImplementation(() => deviceOnline);
const info = spyOn(logger, "info").mockImplementation(() => {});
let features = ["pty.ready-stream.v1", "session.durable.v1"];
const hello = spyOn(deviceConnections, "getConnectedDeviceHello").mockImplementation(
	() =>
		({
			platform: { os: "linux", arch: "amd64", shellPath: "/bin/bash" },
			defaultCwd: "/home/dev",
			capabilities: { pty: true, features },
		}) as unknown as ReturnType<typeof deviceConnections.getConnectedDeviceHello>,
);
const authorize = spyOn(deviceService, "requireAuthorizedDeviceForProject").mockResolvedValue(
	{} as Awaited<ReturnType<typeof deviceService.requireAuthorizedDeviceForProject>>,
);

function insertTerminal(id: string, values: Partial<typeof terminals.$inferInsert>) {
	db.insert(terminals)
		.values({ id, name: "T", status: "running", createdAt: now, ...values })
		.run();
}

async function saveSnapshot(id: string, text: string, streamSeq?: number) {
	const buffer = new BufferManager(id);
	buffer.append(text, streamSeq);
	await buffer.saveToDisk();
	await buffer.dispose();
}

function row(id: string) {
	return db.select().from(terminals).where(eq(terminals.id, id)).get();
}

async function until(cond: () => boolean) {
	const deadline = Date.now() + 2_000;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error("condition not reached");
		await Bun.sleep(5);
	}
}

beforeEach(() => {
	calls.length = 0;
	killSeenStatus.length = 0;
	deviceOnline = true;
	endAttach = undefined;
	attachStream = undefined;
	features = ["pty.ready-stream.v1", "session.durable.v1"];
	sendRpc.mockImplementation(defaultRpc);
});

function cleanups() {
	return db.select().from(executorSessionCleanups).all();
}

function goOnline(deviceId = "dev-1") {
	deviceOnline = true;
	eventBus.emit({ type: "device:status", deviceId, status: "online" });
}

afterEach(async () => {
	// Going offline ends any cleanup retry a test left scheduled.
	deviceOnline = false;
	for (const deviceId of ["dev-1", "dev-2", "dev-3"])
		eventBus.emit({ type: "device:status", deviceId, status: "offline" });
	await terminalService.shutdownAll().catch(() => {});
	terminalWatches.resetRestoredWatchAnchorsForTests();
	for (const id of ["t-durable", "t-unnumbered", "t-legacy"])
		await new BufferManager(id).deleteFromDisk();
	cleanDb(sqlite);
});

afterAll(() => {
	sendRpc.mockRestore();
	online.mockRestore();
	info.mockRestore();
	hello.mockRestore();
	authorize.mockRestore();
});

function barrier() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

/** Observe the actual service queue, without replacing admission or accounting. */
function captureHeldQueue(beforeAdmission?: (budget: HeldOutputBudget) => void) {
	let queue: HeldOutputQueue | undefined;
	let budget: HeldOutputBudget | undefined;
	const createQueue = HeldOutputBudget.prototype.createQueue;
	const spy = spyOn(HeldOutputBudget.prototype, "createQueue").mockImplementation(function (
		this: HeldOutputBudget,
	) {
		budget = this;
		queue = createQueue.call(this);
		beforeAdmission?.(this);
		return queue;
	});
	return {
		spy,
		get queue() {
			if (!queue) throw new Error("service did not create a held-output queue");
			return queue;
		},
		get budget() {
			if (!budget) throw new Error("service did not use a held-output budget");
			return budget;
		},
	};
}

const encode = (text: string) => new TextEncoder().encode(text);
const attaches = () => calls.filter((call) => call.method === "session.attach");
const gapNotice = (missing: number) =>
	`\r\n\x1b[2m[NarraFork: ${missing} bytes of output were not retained by the device]\x1b[0m\r\n`;

/** Send just over one terminal's budget; callbacks after abort must be ignored. */
function saturateWithData() {
	const stream = attaches().at(-1)?.options?.onStream;
	const chunk = encode(`${"x".repeat(32 * 1024 - 2)}\r\n`);
	for (let i = 0; i < 13; i++) stream?.("session.data", chunk);
	return chunk;
}

async function startHeldTerminal() {
	insertTerminal("t-durable", { deviceId: "dev-1", executorSessionId: "nf-term-t-durable" });
	await terminalService.recoverOnStartup();
	await until(() => attachStream !== undefined);
	attachStream?.("session.gap", encode(JSON.stringify({ from: 0, to: 40 })));
}

async function expectSavedOutput(text: string, streamSeq: number) {
	const saved = new BufferManager("t-durable");
	const expected = new BufferManager("t-legacy");
	try {
		expect(await saved.loadFromDisk()).toBe(true);
		expected.append(text, streamSeq);
		expect(await saved.getContents()).toBe(await expected.getContents());
		expect(saved.restoredStreamSeq).toBe(streamSeq);
	} finally {
		await saved.dispose();
		await expected.dispose();
	}
}

describe("remote terminals backed by executor sessions", () => {
	test("capacity aborts only the reader and replays from the last admitted byte", async () => {
		const gate = barrier();
		const held = captureHeldQueue();
		const handling = spyOn(terminalWatches, "interruptTextWatchesForGap").mockImplementation(
			() => gate.promise,
		);
		try {
			await startHeldTerminal();
			const reader = attaches()[0];
			const noticeCost = gapNotice(40).length * 2 + 128;
			const chunk = saturateWithData();
			const chunkCost = chunk.length * 3 + 128;
			const workCost = 128;
			const accepted = Math.floor((1024 * 1024 - workCost - noticeCost) / chunkCost);
			expect(held.queue.snapshot()).toEqual({
				bytes: workCost + noticeCost + accepted * chunkCost,
				items: 2 + accepted,
			});
			expect(held.queue.snapshot().bytes).toBeLessThanOrEqual(1024 * 1024);
			expect(held.queue.snapshot().items).toBeLessThanOrEqual(1024);
			expect(reader.options?.signal?.aborted).toBe(true);
			expect(attaches()).toHaveLength(1);
			expect(row("t-durable")?.status).toBe("running");
			expect(calls.some((call) => call.method === "session.kill")).toBe(false);
			gate.release();
			await until(() => attaches().length === 2);
			const since = 40 + accepted * chunk.length;
			expect(attaches()[1].params.since).toBe(since);
			// The stale transport can still invoke its callback after cancellation.
			reader.options?.onStream?.("session.data", encode("STALE"));
			const tail = "REPLAYED_EXACTLY_ONCE\r\n";
			attachStream?.("session.data", encode(tail));
			await terminalService.shutdownAll();
			await expectSavedOutput(
				gapNotice(40) + new TextDecoder().decode(chunk).repeat(accepted) + tail,
				since + encode(tail).length,
			);
			expect(held.queue.snapshot()).toEqual({ bytes: 0, items: 0 });
			expect(held.budget.snapshot()).toEqual({ bytes: 0, items: 0 });
		} finally {
			gate.release();
			handling.mockRestore();
			held.spy.mockRestore();
		}
	});

	test("retention lost during capacity pause fails a watch before the gap notice and tail", async () => {
		const gate = barrier();
		const originalGap = terminalWatches.interruptTextWatchesForGap;
		let gapCalls = 0;
		let watchId: string | undefined;
		let frozenStatus: string | undefined;
		let restoreFinish = () => {};
		let settledBeforeNotice = false;
		const handling = spyOn(terminalWatches, "interruptTextWatchesForGap").mockImplementation(
			async (id, buffer, missing) => {
				if (++gapCalls === 1) return gate.promise;
				await originalGap(id, buffer, missing);
				// The watch freezes synchronously; its durable publication may finish later.
				expect(frozenStatus).toBe("failed");
				const contents = await buffer.getContents();
				expect(contents).not.toContain("777 bytes");
				expect(contents).not.toContain("MATCH_AFTER_LOSS");
				settledBeforeNotice = true;
			},
		);
		try {
			await startHeldTerminal();
			saturateWithData();
			expect(attaches()[0].options?.signal?.aborted).toBe(true);
			gate.release();
			await until(() => attaches().length === 2);
			const buffer = terminalService.getActiveBuffer("t-durable");
			if (!buffer) throw new Error("no active buffer");
			terminalWatches.resumeTerminalWatchesForTests();
			db.insert(narrators)
				.values({
					id: "held-watch",
					variant: "primary",
					status: "idle",
					createdAt: now,
					updatedAt: now,
				})
				.run();
			const marker = await buffer.markCursorRow();
			if (!marker) throw new Error("no watch marker");
			const watch = await terminalWatches.startTerminalWatch({
				narratorId: "held-watch",
				terminalId: "t-durable",
				terminalName: "T",
				pattern: "MATCH_AFTER_LOSS",
				timeoutMs: 60_000,
				buffer,
				marker,
				start: { kind: "offset", offset: 0 },
			});
			if (watch.status !== "started") throw new Error(watch.message);
			watchId = watch.taskId;
			const finish = watch.observation.finish;
			watch.observation.finish = (result) => {
				frozenStatus = result.status;
				return finish(result);
			};
			restoreFinish = () => {
				watch.observation.finish = finish;
			};
			const since = Number(attaches()[1].params.since);
			attachStream?.("session.gap", encode(JSON.stringify({ from: since, to: since + 777 })));
			attachStream?.("session.data", encode("MATCH_AFTER_LOSS\r\n"));
			await until(() => settledBeforeNotice);
			await until(
				() =>
					db.select().from(backgroundTasks).where(eq(backgroundTasks.id, watch.taskId)).get()
						?.status === "failed",
			);
			await terminalService.shutdownAll();
			const saved = new BufferManager("t-durable");
			try {
				expect(await saved.loadFromDisk()).toBe(true);
				const contents = await saved.getContents();
				expect(contents.indexOf("777 bytes")).toBeLessThan(contents.indexOf("MATCH_AFTER_LOSS"));
				expect(contents).toContain("MATCH_AFTER_LOSS");
				expect(saved.restoredStreamSeq).toBe(since + 777 + encode("MATCH_AFTER_LOSS\r\n").length);
				expect(
					db.select().from(backgroundTasks).where(eq(backgroundTasks.id, watchId)).get()?.status,
				).toBe("failed");
			} finally {
				await saved.dispose();
			}
		} finally {
			gate.release();
			restoreFinish();
			handling.mockRestore();
		}
	});

	for (const action of ["kill", "shutdown", "delete"] as const) {
		test(`${action} while capacity-paused releases the queue and never reattaches`, async () => {
			const gate = barrier();
			const held = captureHeldQueue();
			const handling = spyOn(terminalWatches, "interruptTextWatchesForGap").mockImplementation(
				() => gate.promise,
			);
			try {
				await saveSnapshot("t-durable", "BEFORE", 6);
				await startHeldTerminal();
				saturateWithData();
				expect(attaches()[0].options?.signal?.aborted).toBe(true);
				expect(held.queue.snapshot().items).toBeGreaterThan(0);
				if (action === "kill") await terminalService.kill("t-durable");
				else if (action === "shutdown") await terminalService.shutdownAll();
				else await terminalService.releaseDeletedTerminals(["t-durable"]);
				expect(held.queue.disposed).toBe(true);
				expect(held.queue.snapshot()).toEqual({ bytes: 0, items: 0 });
				expect(held.budget.snapshot()).toEqual({ bytes: 0, items: 0 });
				gate.release();
				goOnline();
				// Let resolved capacity and gap continuations run, without a timing-based sleep.
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(attaches()).toHaveLength(1);
				if (action === "shutdown") {
					expect(calls.some((call) => call.method === "session.kill")).toBe(false);
					await expectSavedOutput("BEFORE", 6);
				}
			} finally {
				gate.release();
				handling.mockRestore();
				held.spy.mockRestore();
			}
		});
	}

	test("tiny gap controls hit the item budget and replay in FIFO order", async () => {
		const gate = barrier();
		const held = captureHeldQueue();
		const missingSeen: number[] = [];
		const handling = spyOn(terminalWatches, "interruptTextWatchesForGap").mockImplementation(
			async (_id, _buffer, missing) => {
				missingSeen.push(missing);
				if (missingSeen.length === 1) await gate.promise;
			},
		);
		try {
			await startHeldTerminal();
			const first = attaches()[0];
			for (let i = 1; i <= 520; i++) {
				first.options?.onStream?.(
					"session.gap",
					encode(JSON.stringify({ to: 40 + (i * (i + 1)) / 2 })),
				);
			}
			expect(first.options?.signal?.aborted).toBe(true);
			expect(held.queue.snapshot().items).toBe(1024);
			expect(held.queue.snapshot().bytes).toBeLessThan(1024 * 1024);
			// The leased first work and its notice count, followed by 511 work/notice pairs.
			const admittedGaps = 511;
			const lastSeq = 40 + (admittedGaps * (admittedGaps + 1)) / 2;
			gate.release();
			await until(() => attaches().length === 2);
			expect(attaches()[1].params.since).toBe(lastSeq);
			attachStream?.("session.gap", encode(JSON.stringify({ to: lastSeq + 999 })));
			attachStream?.("session.data", encode("CONTROL_TAIL\r\n"));
			await until(() => missingSeen.length === admittedGaps + 2);
			await terminalService.shutdownAll();
			expect(missingSeen).toEqual([
				40,
				...Array.from({ length: admittedGaps }, (_, i) => i + 1),
				999,
			]);
			await expectSavedOutput(
				`${[40, ...Array.from({ length: admittedGaps }, (_, i) => i + 1), 999]
					.map(gapNotice)
					.join("")}CONTROL_TAIL\r\n`,
				lastSeq + 999 + encode("CONTROL_TAIL\r\n").length,
			);
			expect(held.budget.snapshot()).toEqual({ bytes: 0, items: 0 });
		} finally {
			gate.release();
			handling.mockRestore();
			held.spy.mockRestore();
		}
	});
	test("startup recovery resumes reading at the snapshot's position and keeps the row running", async () => {
		insertTerminal("t-durable", { deviceId: "dev-1", executorSessionId: "nf-term-t-durable" });
		await saveSnapshot("t-durable", "hello", 5);

		await terminalService.recoverOnStartup();

		expect(terminalService.isAttached("t-durable")).toBe(true);
		expect(row("t-durable")?.status).toBe("running");
		await until(() => calls.some((call) => call.method === "session.attach"));
		const attach = calls.find((call) => call.method === "session.attach");
		expect(attach?.params).toEqual({ sessionId: "nf-term-t-durable", since: 5 });
		expect(attach?.options?.longLived).toBe(true);
		expect(calls.some((call) => call.method === "session.open")).toBe(false);
	});

	test("a snapshot without a stream position is replaced by the device's retained output", async () => {
		insertTerminal("t-unnumbered", {
			deviceId: "dev-1",
			executorSessionId: "nf-term-t-unnumbered",
		});
		await saveSnapshot("t-unnumbered", "old text");

		await terminalService.recoverOnStartup();

		await until(() => calls.some((call) => call.method === "session.attach"));
		expect(calls.find((call) => call.method === "session.attach")?.params.since).toBe(0);
	});

	test("shutdown detaches without killing the remote shell and saves the position", async () => {
		insertTerminal("t-durable", { deviceId: "dev-1", executorSessionId: "nf-term-t-durable" });
		await saveSnapshot("t-durable", "hello", 5);
		await terminalService.recoverOnStartup();
		await until(() => calls.some((call) => call.method === "session.attach"));
		const attach = calls.find((call) => call.method === "session.attach");
		// Output arriving after the restart advances the saved position.
		attach?.options?.onStream?.("session.data", new TextEncoder().encode(" world"));

		await terminalService.shutdownAll();

		expect(calls.some((call) => call.method === "session.kill")).toBe(false);
		expect(row("t-durable")?.status).toBe("running");
		const reloaded = new BufferManager("t-durable");
		expect(await reloaded.loadFromDisk()).toBe(true);
		expect(reloaded.restoredStreamSeq).toBe(11);
		await reloaded.dispose();
	});

	test("killing a recovered terminal stops its executor session", async () => {
		insertTerminal("t-durable", { deviceId: "dev-1", executorSessionId: "nf-term-t-durable" });
		await terminalService.recoverOnStartup();
		await terminalService.kill("t-durable");
		await until(() => calls.some((call) => call.method === "session.kill"));
		expect(calls.find((call) => call.method === "session.kill")?.params).toEqual({
			sessionId: "nf-term-t-durable",
			release: true,
		});
		expect(row("t-durable")?.status).toBe("exited");
		await until(() => cleanups().length === 0);
	});

	test("a stop requested while the device is away is kept until the device confirms it", async () => {
		insertTerminal("t-durable", { deviceId: "dev-1", executorSessionId: "nf-term-t-durable" });
		await terminalService.recoverOnStartup();
		deviceOnline = false;
		await terminalService.kill("t-durable");
		expect(row("t-durable")?.status).toBe("exited");
		expect(cleanups()).toMatchObject([{ deviceId: "dev-1", sessionId: "nf-term-t-durable" }]);
		expect(calls.some((call) => call.method === "session.kill")).toBe(false);
		// Deleting the terminal row (narrator cleanup) must not drop the stop.
		db.delete(terminals).where(eq(terminals.id, "t-durable")).run();
		goOnline();
		await until(() => cleanups().length === 0);
		expect(calls.find((call) => call.method === "session.kill")?.params).toEqual({
			sessionId: "nf-term-t-durable",
			release: true,
		});
	});

	test("a pending stop left by a previous process is delivered when the device connects", async () => {
		db.insert(executorSessionCleanups)
			.values({ deviceId: "dev-2", sessionId: "nf-term-old", createdAt: now })
			.run();
		sendRpc.mockImplementation((_deviceId, method, params, options) => {
			calls.push({ method, params, options });
			// The executor restarted meanwhile: the session is gone, which settles it too.
			return Promise.reject(new Error("session not found"));
		});
		goOnline("dev-2");
		await until(() => cleanups().length === 0);
		expect(calls.map((call) => call.method)).toEqual(["session.kill"]);
	});

	test("a stop the device cannot confirm stays pending", async () => {
		db.insert(executorSessionCleanups)
			.values({ deviceId: "dev-3", sessionId: "nf-term-x", createdAt: now })
			.run();
		sendRpc.mockImplementation((_deviceId, method, params, options) => {
			calls.push({ method, params, options });
			return Promise.reject(new deviceConnections.DeviceOfflineError("dev-3"));
		});
		goOnline("dev-3");
		await until(() => calls.length === 1);
		await Bun.sleep(20);
		expect(cleanups()).toHaveLength(1);
	});

	test("a stop that fails while the device stays online is retried without a reconnect", async () => {
		db.insert(executorSessionCleanups)
			.values({ deviceId: "dev-3", sessionId: "nf-term-retry", createdAt: now })
			.run();
		let failures = 1;
		sendRpc.mockImplementation((_deviceId, method, params, options) => {
			calls.push({ method, params, options });
			// A transient failure: the executor is reachable but did not confirm in time.
			if (failures-- > 0) return Promise.reject(new Error("RPC timed out"));
			return Promise.resolve({});
		});
		goOnline("dev-3");
		await until(() => calls.length === 2);
		await until(() => cleanups().length === 0);
		expect(calls.map((call) => call.params)).toEqual([
			{ sessionId: "nf-term-retry", release: true },
			{ sessionId: "nf-term-retry", release: true },
		]);
	});

	test("a late offline event from a replaced connection keeps the retry", async () => {
		db.insert(executorSessionCleanups)
			.values({ deviceId: "dev-3", sessionId: "nf-term-late", createdAt: now })
			.run();
		let failures = 1;
		sendRpc.mockImplementation((_deviceId, method, params, options) => {
			calls.push({ method, params, options });
			if (failures-- > 0) return Promise.reject(new Error("RPC timed out"));
			return Promise.resolve({});
		});
		goOnline("dev-3");
		await until(() => calls.length === 1);
		// The old socket's offline status is published after the new one connected.
		eventBus.emit({ type: "device:status", deviceId: "dev-3", status: "offline" });
		await until(() => cleanups().length === 0);
		expect(calls).toHaveLength(2);
	});

	test("an exited shell is released only after its final state is persisted", async () => {
		insertTerminal("t-durable", { deviceId: "dev-1", executorSessionId: "nf-term-t-durable" });
		await terminalService.recoverOnStartup();
		await until(() => endAttach !== undefined);
		endAttach?.({ exitCode: 7, endSeq: 0 });
		await until(() => calls.some((call) => call.method === "session.kill"));
		expect(killSeenStatus).toEqual(["exited"]);
		expect(row("t-durable")?.exitCode).toBe(7);
		expect(calls.some((call) => call.method === "session.release")).toBe(false);
		await until(() => cleanups().length === 0);
	});

	test("output held behind a gap is persisted before the exit disposes the buffer", async () => {
		let resumeGap: (() => void) | undefined;
		const gapHandling = spyOn(terminalWatches, "interruptTextWatchesForGap").mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					resumeGap = resolve;
				}),
		);
		try {
			insertTerminal("t-durable", { deviceId: "dev-1", executorSessionId: "nf-term-t-durable" });
			await terminalService.recoverOnStartup();
			await until(() => attachStream !== undefined);
			const encode = (text: string) => new TextEncoder().encode(text);
			attachStream?.("session.gap", encode(JSON.stringify({ from: 0, to: 40 })));
			attachStream?.("session.data", encode("AFTER_THE_GAP\r\n"));
			endAttach?.({ exitCode: 0, endSeq: 55 });
			// The exit waits for gap handling instead of dropping the held output.
			await Bun.sleep(30);
			expect(row("t-durable")?.status).toBe("running");
			resumeGap?.();
			await until(() => row("t-durable")?.status === "exited");
			const saved = new BufferManager("t-durable");
			expect(await saved.loadFromDisk()).toBe(true);
			expect(await saved.getContents()).toContain("AFTER_THE_GAP");
			expect(saved.restoredStreamSeq).toBe(55);
			await saved.dispose();
		} finally {
			gapHandling.mockRestore();
		}
	});

	test("an executor restart settles text watches before its notice reaches the buffer", async () => {
		const settled: Array<{ outcome: string; content: string }> = [];
		const restartHandling = spyOn(
			terminalWatches,
			"interruptTextWatchesForRestart",
		).mockImplementation(async (_id, buffer, outcome) => {
			settled.push({ outcome, content: await buffer.getContents() });
		});
		try {
			insertTerminal("t-durable", { deviceId: "dev-1", executorSessionId: "nf-term-t-durable" });
			await terminalService.recoverOnStartup();
			await until(() => attachStream !== undefined);
			attachStream?.("session.data", new TextEncoder().encode("REPLAYED\r\n"));
			endAttach?.({ exitCode: 0, endSeq: 10, outputIncomplete: true });
			await until(() => row("t-durable")?.status === "exited");
			// Watches saw the replayed output, not the notice that followed it.
			expect(settled).toHaveLength(1);
			expect(settled[0].outcome).toBe("incomplete");
			expect(settled[0].content).toContain("REPLAYED");
			expect(settled[0].content).not.toContain("part of it is missing");
			const saved = new BufferManager("t-durable");
			expect(await saved.loadFromDisk()).toBe(true);
			expect(await saved.getContents()).toContain("part of it is missing");
			await saved.dispose();
		} finally {
			restartHandling.mockRestore();
		}
	});

	test("replayed output waits until the snapshot's text watches are resumed", async () => {
		insertTerminal("t-durable", { deviceId: "dev-1", executorSessionId: "nf-term-t-durable" });
		const source = new BufferManager("t-durable");
		source.append("$ ", 2);
		const cursor = await source.markReadCursor();
		if (!cursor) throw new Error("no cursor");
		const data = { version: 2, pattern: "READY", kind: "offset", checkpoint: { skip: 2 } };
		expect(source.setDurableAnchor("bash_w1", cursor, () => data)).toBe(true);
		await source.saveToDisk();
		await source.dispose();

		await terminalService.recoverOnStartup();
		// Recovery can finish registering the terminal without starting an unreadable stream.
		expect(attaches()).toHaveLength(0);
		const buffer = terminalService.getActiveBuffer("t-durable");
		if (!buffer) throw new Error("no buffer");
		expect(await buffer.getContents()).not.toContain("READY");
		terminalWatches.closeRestoredWatchAnchors();
		await until(() => attachStream !== undefined);
		attachStream?.("session.data", new TextEncoder().encode("READY\r\n"));
		expect(await buffer.getContents()).toContain("READY");
	});

	test("a globally blocked first drain resumes after its last text watch disappears", async () => {
		const fillers: HeldOutputQueue[] = [];
		const held = captureHeldQueue((budget) => {
			if (fillers.length) return;
			// Saturate the real shared item budget with small controls, not large payloads.
			const noop = () => Promise.resolve();
			for (let i = 0; i < 8; i++) {
				const queue = new HeldOutputQueue(budget);
				fillers.push(queue);
				for (let j = 0; j < 1024; j++) {
					if (queue.tryPushWork(noop)) throw new Error("global fixture unexpectedly blocked");
				}
			}
		});
		try {
			insertTerminal("t-durable", {
				deviceId: "dev-1",
				executorSessionId: "nf-term-t-durable",
			});
			await terminalService.recoverOnStartup();
			await until(() => attachStream !== undefined);
			const buffer = terminalService.getActiveBuffer("t-durable");
			if (!buffer) throw new Error("no active buffer");
			terminalWatches.resumeTerminalWatchesForTests();
			db.insert(narrators)
				.values({
					id: "held-watch",
					variant: "primary",
					status: "idle",
					createdAt: now,
					updatedAt: now,
				})
				.run();
			const marker = await buffer.markCursorRow();
			if (!marker) throw new Error("no watch marker");
			const watch = await terminalWatches.startTerminalWatch({
				narratorId: "held-watch",
				terminalId: "t-durable",
				terminalName: "T",
				pattern: "NEVER_MATCH",
				timeoutMs: 60_000,
				buffer,
				marker,
				start: { kind: "offset", offset: 0 },
			});
			if (watch.status !== "started") throw new Error(watch.message);
			const text = "RETRIED_WITHOUT_WATCH\r\n";
			attachStream?.("session.data", encode(text));
			expect(attaches()[0].options?.signal?.aborted).toBe(true);
			expect(held.queue.snapshot()).toEqual({ bytes: 0, items: 0 });
			expect(held.budget.snapshot()).toEqual({ bytes: 8192 * 128, items: 8192 });
			expect(await backgroundTaskService.cancel(watch.taskId)).toBe(true);
			expect(terminalWatches.hasTextWatches("t-durable", buffer)).toBe(false);
			for (const queue of fillers) queue.dispose();
			await until(() => attaches().length === 2);
			expect(attaches()[1].params.since).toBe(0);
			attachStream?.("session.data", encode(text));
			await until(() => held.queue.snapshot().items === 0);
			expect(await buffer.getContents()).toContain("RETRIED_WITHOUT_WATCH");
			expect(held.budget.snapshot()).toEqual({ bytes: 0, items: 0 });
			await terminalService.shutdownAll();
			await expectSavedOutput(text, encode(text).length);
		} finally {
			for (const queue of fillers) queue.dispose();
			held.spy.mockRestore();
		}
	});

	for (const readyInSnapshot of [true, false]) {
		test(`gap-free replay checks READY in the ${readyInSnapshot ? "snapshot" : "first batch"} before scrollback eviction`, async () => {
			const gate = barrier();
			const held = captureHeldQueue();
			const originalCheck = terminalWatches.checkTextWatchesNow;
			const checked: string[] = [];
			const checkNow = spyOn(terminalWatches, "checkTextWatchesNow").mockImplementation(
				async (id, buffer) => {
					checked.push(await buffer.getContents());
					if (checked.length === 1) await gate.promise;
					await originalCheck(id, buffer);
				},
			);
			try {
				const snapshot = readyInSnapshot ? "$ READY" : "$ ";
				await saveSnapshot("t-durable", snapshot, encode(snapshot).length);
				insertTerminal("t-durable", {
					deviceId: "dev-1",
					executorSessionId: "nf-term-t-durable",
				});
				await terminalService.recoverOnStartup();
				await until(() => attachStream !== undefined);
				const buffer = terminalService.getActiveBuffer("t-durable");
				if (!buffer) throw new Error("no active buffer");
				terminalWatches.resumeTerminalWatchesForTests();
				db.insert(narrators)
					.values({
						id: "held-watch",
						variant: "primary",
						status: "idle",
						createdAt: now,
						updatedAt: now,
					})
					.run();
				const marker = await buffer.markCursorRow();
				if (!marker) throw new Error("no watch marker");
				const watch = await terminalWatches.startTerminalWatch({
					narratorId: "held-watch",
					terminalId: "t-durable",
					terminalName: "T",
					pattern: "READY",
					timeoutMs: 60_000,
					buffer,
					marker,
					start: { kind: "offset", offset: 0 },
				});
				if (watch.status !== "started") throw new Error(watch.message);
				const replay = `${readyInSnapshot ? "" : "READY"}\r\n${Array.from({ length: 5_100 }, (_, i) => `line ${i}\r\n`).join("")}`;
				const bytes = encode(replay);
				// One synchronous transport callback, no session.gap and no opportunity for a timer check.
				attachStream?.("session.data", bytes);
				await until(() => checked.length === 1);
				expect(held.queue.snapshot()).toEqual({
					bytes: 128 + bytes.length * 3 + Math.ceil(bytes.length / (32 * 1024)) * 128,
					items: 1 + Math.ceil(bytes.length / (32 * 1024)),
				});
				expect(checked[0]).toBe(snapshot);
				gate.release();
				await until(
					() =>
						db.select().from(backgroundTasks).where(eq(backgroundTasks.id, watch.taskId)).get()
							?.status === "completed",
				);
				await until(() => held.queue.snapshot().items === 0);
				const contents = await buffer.getContents();
				expect(contents).toContain("line 5099");
				expect(contents).not.toContain("READY");
				expect(checked.some((text) => text.includes("READY") && !text.includes("line 5099"))).toBe(
					true,
				);
				expect(held.budget.snapshot()).toEqual({ bytes: 0, items: 0 });
				expect(attaches()).toHaveLength(1);
				await terminalService.shutdownAll();
				await expectSavedOutput(snapshot + replay, encode(snapshot).length + bytes.length);
			} finally {
				gate.release();
				checkNow.mockRestore();
				held.spy.mockRestore();
			}
		});
	}

	test("a gap reported while output is held is handled after the output before it", async () => {
		const seen: string[] = [];
		let releaseFirst: (() => void) | undefined;
		const gapHandling = spyOn(terminalWatches, "interruptTextWatchesForGap").mockImplementation(
			async (_id, buffer) => {
				seen.push(await buffer.getContents());
				if (seen.length === 1)
					await new Promise<void>((resolve) => {
						releaseFirst = resolve;
					});
			},
		);
		try {
			insertTerminal("t-durable", { deviceId: "dev-1", executorSessionId: "nf-term-t-durable" });
			await terminalService.recoverOnStartup();
			await until(() => attachStream !== undefined);
			const encode = (text: string) => new TextEncoder().encode(text);
			attachStream?.("session.gap", encode(JSON.stringify({ from: 0, to: 10 })));
			attachStream?.("session.data", encode("MIDDLE\r\n"));
			attachStream?.("session.gap", encode(JSON.stringify({ from: 30, to: 40 })));
			attachStream?.("session.data", encode("AFTER\r\n"));
			await until(() => releaseFirst !== undefined);
			releaseFirst?.();
			await until(() => seen.length === 2);
			// The second gap's watches saw the output before it, never the output after it.
			expect(seen[1]).toContain("MIDDLE");
			expect(seen[1]).not.toContain("AFTER");
			const buffer = terminalService.getActiveBuffer("t-durable");
			await Bun.sleep(10);
			expect(await buffer?.getContents()).toContain("AFTER");
		} finally {
			gapHandling.mockRestore();
		}
	});

	test("held output is written back in batches that text watches check in turn", async () => {
		const lastLineSeen: number[] = [];
		let savedMidChunk: { seq: number; lines: number } | undefined;
		let releaseGap: (() => void) | undefined;
		const gapHandling = spyOn(terminalWatches, "interruptTextWatchesForGap").mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					releaseGap = resolve;
				}),
		);
		const hasWatches = spyOn(terminalWatches, "hasTextWatches").mockReturnValue(true);
		const checkNow = spyOn(terminalWatches, "checkTextWatchesNow").mockImplementation(
			async (_id, buffer) => {
				const lines = [...(await buffer.getContents()).matchAll(/line (\d+)/g)];
				lastLineSeen.push(lines.length ? Number(lines.at(-1)?.[1]) : -1);
				// A save between pieces records exactly the position of what it contains.
				if (lastLineSeen.length === 2) {
					await buffer.saveToDisk();
					const mid = new BufferManager("t-durable");
					await mid.loadFromDisk();
					savedMidChunk = {
						seq: mid.restoredStreamSeq ?? -1,
						lines: [...(await mid.getContents()).matchAll(/line (\d+)/g)].length,
					};
					await mid.dispose();
				}
			},
		);
		try {
			insertTerminal("t-durable", { deviceId: "dev-1", executorSessionId: "nf-term-t-durable" });
			await terminalService.recoverOnStartup();
			await until(() => attachStream !== undefined);
			const encode = (text: string) => new TextEncoder().encode(text);
			attachStream?.("session.gap", encode(JSON.stringify({ from: 0, to: 10 })));
			// More than the 5000-line scrollback, in one chunk.
			let replay = "";
			for (let i = 0; i < 5_100; i++) replay += `line ${i}\r\n`;
			attachStream?.("session.data", encode(replay));
			await until(() => releaseGap !== undefined);
			releaseGap?.();
			await until(() => (lastLineSeen.at(-1) ?? -1) >= 4_000);
			// The first check runs before any held output; no batch exceeds 1000 rows.
			expect(lastLineSeen[0]).toBe(-1);
			for (let i = 1; i < lastLineSeen.length; i++)
				expect(lastLineSeen[i] - lastLineSeen[i - 1]).toBeLessThanOrEqual(1_000);
			await Bun.sleep(10);
			const buffer = terminalService.getActiveBuffer("t-durable");
			expect(await buffer?.getContents()).toContain("line 5099");
			const lineBytes = (count: number) =>
				new TextEncoder().encode(replay.split("\r\n").slice(0, count).join("\r\n")).length + 2;
			expect(savedMidChunk?.lines).toBeGreaterThan(0);
			expect(savedMidChunk?.lines).toBeLessThan(5_100);
			// Past the 10-byte gap, exactly the lines the snapshot holds.
			expect(savedMidChunk?.seq).toBe(10 + lineBytes(savedMidChunk?.lines ?? 0));
			// Once the chunk is complete, its text and position are saved together.
			await buffer?.saveToDisk();
			const saved = new BufferManager("t-durable");
			await saved.loadFromDisk();
			// Past the 10-byte gap, then the whole chunk.
			expect(saved.restoredStreamSeq).toBe(10 + new TextEncoder().encode(replay).length);
			await saved.dispose();
		} finally {
			gapHandling.mockRestore();
			hasWatches.mockRestore();
			checkNow.mockRestore();
		}
	});

	test("a shutdown inside a split chunk saves where it is, anchors included", async () => {
		let releaseGap: (() => void) | undefined;
		let shutdown: Promise<void> | undefined;
		let calls = 0;
		const gapHandling = spyOn(terminalWatches, "interruptTextWatchesForGap").mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					releaseGap = resolve;
				}),
		);
		const hasWatches = spyOn(terminalWatches, "hasTextWatches").mockReturnValue(true);
		const checkNow = spyOn(terminalWatches, "checkTextWatchesNow").mockImplementation(
			async (_id, buffer) => {
				if (++calls !== 2) return;
				// A watch registered between pieces, then a graceful shutdown.
				const cursor = await buffer.markReadCursor();
				if (!cursor) throw new Error("no cursor");
				buffer.setDurableAnchor("bash_new", cursor, () => ({ version: 2 }));
				shutdown = terminalService.shutdownAll();
			},
		);
		try {
			insertTerminal("t-durable", { deviceId: "dev-1", executorSessionId: "nf-term-t-durable" });
			await terminalService.recoverOnStartup();
			await until(() => attachStream !== undefined);
			const encode = (text: string) => new TextEncoder().encode(text);
			attachStream?.("session.gap", encode(JSON.stringify({ from: 0, to: 10 })));
			let replay = "";
			for (let i = 0; i < 5_100; i++) replay += `line ${i}\r\n`;
			attachStream?.("session.data", encode(replay));
			await until(() => releaseGap !== undefined);
			releaseGap?.();
			await until(() => shutdown !== undefined);
			await shutdown;
			// Saved at once, inside the chunk: the unchecked rest stays in the replay.
			const saved = new BufferManager("t-durable");
			await saved.loadFromDisk();
			const contents = await saved.getContents();
			const lines = [...contents.matchAll(/line (\d+)/g)].length;
			expect(contents).not.toContain("line 5099");
			expect(saved.restoredStreamSeq).toBe(
				10 + encode(replay.split("\r\n").slice(0, lines).join("\r\n")).length + 2,
			);
			expect((await saved.takeRestoredAnchors()).map((anchor) => anchor.id)).toEqual(["bash_new"]);
			await saved.dispose();
		} finally {
			gapHandling.mockRestore();
			hasWatches.mockRestore();
			checkNow.mockRestore();
		}
	});

	test("held output is cut only where each piece decodes as in the whole chunk", async () => {
		const { outputPieces } = await import("../terminal-service");
		const encode = (text: string) => new TextEncoder().encode(text);
		// Multibyte characters, an emoji, and an invalid byte, over many short lines.
		const parts: Uint8Array[] = [];
		for (let i = 0; i < 3_000; i++) parts.push(encode(`ü ${i} 😀\r\n`));
		parts.push(new Uint8Array([0xff, 0x0a]));
		for (let i = 0; i < 1_500; i++) parts.push(encode(`β${"x".repeat(200)}`));
		const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
		let at = 0;
		for (const part of parts) {
			bytes.set(part, at);
			at += part.length;
		}
		const text = new TextDecoder().decode(bytes);
		const end = 1_000 + bytes.length;
		const pieces = outputPieces(text, end, bytes, 80);
		expect(pieces.length).toBeGreaterThan(2);
		expect(pieces.map((piece) => piece.text).join("")).toBe(text);
		// Each piece ends at the exact byte position of the text up to it.
		let consumed = 1_000;
		for (const piece of pieces) {
			consumed += encode(piece.text.replaceAll("\ufffd", "")).length;
			if (piece.text.includes("\ufffd")) consumed += 1;
			expect(piece.streamSeq).toBe(consumed);
		}
		expect(pieces.at(-1)?.streamSeq).toBe(end);
		// Without the bytes the chunk stays whole.
		expect(outputPieces(text, end, undefined, 80)).toEqual([{ text, streamSeq: end }]);
	});

	for (const startSeq of [0, 100]) {
		test(`a byte-order mark at stream position ${startSeq} permits bounded output pieces`, async () => {
			const { outputPieces } = await import("../terminal-service");
			const bytes = encode(`\ufeff${"\n".repeat(32_765)}`);
			expect(bytes.length).toBe(32 * 1024);
			// The logical stream omits only its initial BOM, not one at a replay boundary.
			const text = new TextDecoder("utf-8", { ignoreBOM: startSeq !== 0 }).decode(bytes);
			const end = startSeq + bytes.length;
			const pieces = outputPieces(text, end, bytes, 80);
			expect(pieces.length).toBeGreaterThan(1);
			expect(pieces.map((piece) => piece.text).join("")).toBe(text);
			for (const piece of pieces) {
				expect(piece.text.split("\n").length - 1).toBeLessThanOrEqual(1_000);
			}
			expect(pieces.at(-1)?.streamSeq).toBe(end);
		});
	}

	test("a byte-order mark at a piece boundary does not keep the chunk whole", async () => {
		const { outputPieces } = await import("../terminal-service");
		const encode = (text: string) => new TextEncoder().encode(text);
		// 1000 lines, then a mark starting line 1001, then more lines than the scrollback.
		let body = "";
		for (let i = 0; i < 1_000; i++) body += `a${i}\n`;
		const head = encode(body);
		let tail = "";
		for (let i = 0; i < 6_000; i++) tail += `b${i}\n`;
		const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
		const rest = encode(tail);
		const bytes = new Uint8Array(head.length + bom.length + rest.length);
		bytes.set(head);
		bytes.set(bom, head.length);
		bytes.set(rest, head.length + bom.length);
		// remote-session decodes the whole chunk in one call: only a leading mark is dropped.
		const text = new TextDecoder().decode(bytes);
		expect(text).toContain("\ufeffb0");
		const pieces = outputPieces(text, bytes.length, bytes, 80);
		expect(pieces.length).toBeGreaterThan(2);
		expect(pieces[1]?.text.startsWith("\ufeffb0")).toBe(true);
		expect(pieces.map((piece) => piece.text).join("")).toBe(text);
	});

	test("a closing terminal records its stop before the row is marked exited", async () => {
		insertTerminal("t-durable", { deviceId: "dev-1", executorSessionId: "nf-term-t-durable" });
		await terminalService.recoverOnStartup();
		deviceOnline = false;
		const pendingAtExit: number[] = [];
		const onExited = () => {
			pendingAtExit.push(cleanups().length);
		};
		eventBus.on("terminal:exited", onExited);
		try {
			await terminalService.kill("t-durable");
		} finally {
			eventBus.off("terminal:exited", onExited);
		}
		// An interruption right after the row turned exited still leaves the stop behind.
		expect(pendingAtExit).toEqual([1]);
	});

	test("a legacy remote terminal (pty.open) is still marked exited on startup", async () => {
		insertTerminal("t-legacy", { deviceId: "dev-1" });
		await terminalService.recoverOnStartup();
		expect(terminalService.isAttached("t-legacy")).toBe(false);
		expect(row("t-legacy")?.status).toBe("exited");
		expect(calls).toEqual([]);
	});

	test("a new remote terminal on a capable device runs in a durable executor session", async () => {
		const terminal = await terminalService.create({ deviceId: "dev-1" });
		const sessionId = `nf-term-${terminal.id}`;
		expect(terminal.executorSessionId).toBe(sessionId);
		const open = calls.find((call) => call.method === "session.open");
		expect(open?.params).toMatchObject({
			sessionId,
			kind: "pty",
			cmd: ["/bin/bash", "-l"],
			cwd: "/home/dev",
		});
		await until(() => calls.some((call) => call.method === "session.attach"));
		expect(calls.find((call) => call.method === "session.attach")?.params.since).toBe(0);
		expect(calls.some((call) => call.method === "pty.open")).toBe(false);
		await terminalService.kill(terminal.id);
		await new BufferManager(terminal.id).deleteFromDisk();
	});

	test("an executor without durable sessions keeps the legacy pty.open terminal", async () => {
		features = ["pty.ready-stream.v1"];
		sendRpc.mockImplementation((_deviceId, method, params, options) => {
			calls.push({ method, params, options });
			if (method === "pty.open") {
				options?.onStream?.("pty_ready", new Uint8Array());
				return new Promise(() => {});
			}
			return Promise.resolve({});
		});
		try {
			const terminal = await terminalService.create({ deviceId: "dev-1" });
			expect(terminal.executorSessionId).toBeNull();
			expect(calls.some((call) => call.method === "pty.open")).toBe(true);
			expect(calls.some((call) => call.method.startsWith("session."))).toBe(false);
			await terminalService.kill(terminal.id);
			await new BufferManager(terminal.id).deleteFromDisk();
		} finally {
			sendRpc.mockImplementation((_deviceId, method, params, options) => {
				calls.push({ method, params, options });
				if (method === "session.attach") return new Promise(() => {});
				return Promise.resolve({});
			});
		}
	});

	test("an open whose reply was lost is adopted when the device returns", async () => {
		let opens = 0;
		sendRpc.mockImplementation((_deviceId, method, params, options) => {
			calls.push({ method, params, options });
			if (method === "session.open") {
				opens++;
				if (opens === 1) {
					deviceOnline = false;
					setTimeout(() => goOnline(), 20);
					return Promise.reject(new deviceConnections.DeviceOfflineError("dev-1"));
				}
				return Promise.reject(new Error("session already exists"));
			}
			if (method === "session.attach") return new Promise(() => {});
			return Promise.resolve({});
		});
		const terminal = await terminalService.create({ deviceId: "dev-1" });
		expect(terminal.status).toBe("running");
		expect(opens).toBe(2);
		expect(cleanups()).toEqual([]);
		await terminalService.kill(terminal.id);
		await new BufferManager(terminal.id).deleteFromDisk();
	});
});

describe("local terminals backed by the local executor", () => {
	const supervisor = supervisorModule.localExecutorSupervisor();
	let ensure: ReturnType<typeof spyOn<typeof supervisor, "ensure">> | undefined;
	let feature: ReturnType<typeof spyOn<typeof deviceConnections, "hasDeviceProtocolFeature">>;

	beforeEach(() => {
		settings.workspace.localExecutor = true;
		// Each test answers for itself, not after an earlier one's "unavailable".
		resetLocalExecutorAvailability();
		ensure = spyOn(supervisor, "ensure").mockResolvedValue({
			status: "ready",
			endpointId: LOCAL_EXECUTOR_ENDPOINT_ID,
			started: false,
		});
		feature = spyOn(deviceConnections, "hasDeviceProtocolFeature").mockReturnValue(true);
	});
	afterEach(() => {
		settings.workspace.localExecutor = false;
		ensure?.mockRestore();
		feature.mockRestore();
	});

	test("a new local terminal runs its shell in a local executor session", async () => {
		const terminal = await terminalService.create({ name: "local" });
		const open = calls.find((call) => call.method === "session.open");
		expect(open?.endpoint).toBe(LOCAL_EXECUTOR_ENDPOINT_ID);
		expect(open?.params).toMatchObject({
			sessionId: `nf-term-${terminal.id}`,
			cmd: [expect.any(String), "-l"],
			cols: 80,
			rows: 24,
		});
		// The whole environment, replacing the (possibly older) executor's own.
		expect(open?.params.freshEnv).toBe(true);
		const env = open?.params.env as Record<string, string>;
		expect(env.TERM).toBe("xterm-256color");
		expect(env.HISTFILE).toBe("");
		expect(Object.values(env).every((value) => typeof value === "string")).toBe(true);
		// Not a device: no device id, but the session is recorded for recovery.
		expect(row(terminal.id)).toMatchObject({
			deviceId: null,
			executorSessionId: `nf-term-${terminal.id}`,
			dtachSocket: null,
		});

		await terminalService.kill(terminal.id);
		await until(() => calls.some((call) => call.method === "session.kill"));
		expect(calls.find((call) => call.method === "session.kill")?.endpoint).toBe(
			LOCAL_EXECUTOR_ENDPOINT_ID,
		);
		await new BufferManager(terminal.id).deleteFromDisk();
	});

	test("startup recovery reattaches a local executor terminal", async () => {
		insertTerminal("t-durable", { executorSessionId: "nf-term-t-durable" });
		await saveSnapshot("t-durable", "hello", 5);

		await terminalService.recoverOnStartup();

		await until(() => calls.some((call) => call.method === "session.attach"));
		const attach = calls.find((call) => call.method === "session.attach");
		expect(attach?.endpoint).toBe(LOCAL_EXECUTOR_ENDPOINT_ID);
		expect(attach?.params).toEqual({ sessionId: "nf-term-t-durable", since: 5 });
		expect(row("t-durable")?.status).toBe("running");
	});

	test("without a ready local executor the terminal does not use it", async () => {
		ensure?.mockResolvedValue({ status: "unavailable", reason: "Go is not installed" });
		const terminal = await terminalService.create({ name: "fallback" });
		expect(calls.some((call) => call.method === "session.open")).toBe(false);
		expect(row(terminal.id)?.executorSessionId).toBeNull();
		await terminalService.kill(terminal.id);
		await new BufferManager(terminal.id).deleteFromDisk();
	});

	test("a local executor that cannot start the shell leaves the terminal to the other paths", async () => {
		sendRpc.mockImplementation((endpoint, method, params, options) => {
			if (method === "session.open") return Promise.reject(new Error("session limit reached"));
			return defaultRpc(endpoint, method, params, options);
		});
		const terminal = await terminalService.create({ name: "retry" });
		expect(row(terminal.id)?.executorSessionId).toBeNull();
		expect(terminalService.isAttached(terminal.id)).toBe(true);
		await terminalService.kill(terminal.id);
		await new BufferManager(terminal.id).deleteFromDisk();
	});

	test("a terminal set to run only on the executor fails instead of opening directly", async () => {
		settings.workspace.executorRoutes = { terminal: "executor" };
		try {
			sendRpc.mockImplementation((endpoint, method, params, options) => {
				if (method === "session.open") return Promise.reject(new Error("session limit reached"));
				return defaultRpc(endpoint, method, params, options);
			});
			const before = (await db.select().from(terminals)).length;
			await expect(terminalService.create({ name: "forced" })).rejects.toThrow(
				"set to run only there",
			);
			expect((await db.select().from(terminals)).length).toBe(before);
		} finally {
			settings.workspace.executorRoutes = undefined;
		}
	});

	test("a terminal the route refuses starts nothing", async () => {
		settings.workspace.executorRoutes = { terminal: "executor" };
		ensure?.mockResolvedValue({ status: "unavailable", reason: "Go is not installed" });
		const flush = spyOn(BufferManager.prototype, "startPeriodicFlush");
		try {
			await expect(terminalService.create({ name: "refused" })).rejects.toThrow(
				"set to run only there",
			);
			expect(flush).not.toHaveBeenCalled();
		} finally {
			flush.mockRestore();
			settings.workspace.executorRoutes = undefined;
		}
	});

	test("a local terminal reports its shell's pid; a device's session never does", async () => {
		sendRpc.mockImplementation((endpoint, method, params, options) => {
			if (method === "session.open" || method === "session.info")
				return Promise.resolve({ sessionId: params.sessionId, pid: process.pid });
			return defaultRpc(endpoint, method, params, options);
		});
		const terminal = await terminalService.create({ name: "pid" });
		expect(await terminalService.getShellPid(terminal.id)).toBe(process.pid);
		await terminalService.kill(terminal.id);
		await new BufferManager(terminal.id).deleteFromDisk();

		// Recovered: the pid comes from session.info before the reattach.
		insertTerminal("t-durable", { executorSessionId: "nf-term-t-durable" });
		await terminalService.recoverOnStartup();
		await until(() => calls.some((call) => call.method === "session.attach"));
		expect(await terminalService.getShellPid("t-durable")).toBe(process.pid);

		insertTerminal("t-legacy", { deviceId: "dev-1", executorSessionId: "nf-term-t-legacy" });
		await terminalService.recoverOnStartup();
		await until(
			() =>
				calls.filter((call) => call.method === "session.attach" && call.endpoint === "dev-1")
					.length > 0,
		);
		expect(await terminalService.getShellPid("t-legacy")).toBeNull();
		expect(calls.some((call) => call.method === "session.info" && call.endpoint === "dev-1")).toBe(
			false,
		);
	});

	test("the setting turns it off", async () => {
		settings.workspace.localExecutor = false;
		const terminal = await terminalService.create({ name: "off" });
		expect(ensure).not.toHaveBeenCalled();
		expect(row(terminal.id)?.executorSessionId).toBeNull();
		await terminalService.kill(terminal.id);
		await new BufferManager(terminal.id).deleteFromDisk();
	});
});
