import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { executorSessionCleanups, remoteDevices } from "../../db/schema";
import {
	DEVICE_PROTOCOL_VERSION,
	SESSION_DURABLE_FEATURE,
} from "../../lib/agent/execution/rpc-types";
import { eventBus } from "../../lib/event-bus";
import { generateId } from "../../lib/id";
import {
	HELD_BY_PREDECESSOR_ERROR,
	handleDeviceWS,
	isDeviceOnline,
	MAX_REMOTE_PREDECESSOR_ROUTES,
	remotePredecessorConnectionId,
	sendRpc,
	sessionEndpointOf,
} from "../device-connection-service";
import { hashDeviceToken } from "../device-service";
import { stopExecutorSession } from "../executor-session-cleanup";

type Socket = Parameters<typeof handleDeviceWS.message>[0];
type Frame = { type: string; id?: string; method?: string; params?: Record<string, unknown> };
interface FakeExecutor {
	socket: Socket;
	sent: Frame[];
	closed: boolean;
}

const TOKEN = "predecessor-routing-test-token";
let deviceId: string;
let executors: FakeExecutor[];
let outstanding: Promise<unknown>[];

async function connect(draining: boolean): Promise<FakeExecutor> {
	const executor: FakeExecutor = {
		socket: undefined as unknown as Socket,
		sent: [],
		closed: false,
	};
	executor.socket = {
		readyState: 1,
		data: {
			channel: "device",
			connectedAt: Date.now(),
			lastPongAt: Date.now(),
			authenticated: false,
		},
		send(data: string) {
			executor.sent.push(JSON.parse(data));
			return data.length;
		},
		close() {
			executor.closed = true;
		},
	} as unknown as Socket;
	await handleDeviceWS.message(executor.socket, {
		type: "hello",
		protocolVersion: DEVICE_PROTOCOL_VERSION,
		deviceRef: deviceId,
		token: TOKEN,
		agentVersion: "test",
		platform: { os: "windows", arch: "amd64" },
		capabilities: { git: true, pty: true, features: [SESSION_DURABLE_FEATURE] },
		...(draining ? { draining: true } : {}),
	});
	executors.push(executor);
	return executor;
}

function disconnect(executor: FakeExecutor) {
	executor.closed = true;
	handleDeviceWS.close(executor.socket);
}

function calls(executor: FakeExecutor, method?: string) {
	return executor.sent.filter((f) => f.type === "rpc" && (!method || f.method === method));
}

async function answer(
	executor: FakeExecutor,
	frame: Frame,
	reply: { result?: unknown; error?: string },
) {
	await handleDeviceWS.message(executor.socket, {
		type: "rpc_result",
		id: frame.id,
		ok: reply.error === undefined,
		result: reply.result,
		error: reply.error,
	});
}

function info(sessionId: string) {
	const promise = sendRpc(deviceId, "session.info", { sessionId });
	outstanding.push(promise.catch(() => {}));
	return promise;
}

async function deviceStatus(): Promise<string | undefined> {
	const [row] = await db
		.select({ status: remoteDevices.status })
		.from(remoteDevices)
		.where(eq(remoteDevices.id, deviceId));
	return row?.status;
}

beforeEach(async () => {
	deviceId = generateId();
	executors = [];
	outstanding = [];
	const now = new Date().toISOString();
	await db.insert(remoteDevices).values({
		id: deviceId,
		name: "Predecessor routing test",
		slug: deviceId,
		tokenHash: hashDeviceToken(TOKEN),
		tokenPrefix: "test",
		connectionMode: "reverse",
		status: "offline",
		scope: "global",
		createdBy: "predecessor-test",
		createdAt: now,
		updatedAt: now,
	});
});

afterEach(async () => {
	for (const executor of executors) if (!executor.closed) disconnect(executor);
	await Promise.all(outstanding);
	await db.delete(executorSessionCleanups).where(eq(executorSessionCleanups.deviceId, deviceId));
	await db.delete(remoteDevices).where(eq(remoteDevices.id, deviceId));
});

async function waitFor(what: string, done: () => boolean | Promise<boolean>) {
	const deadline = Date.now() + 5_000;
	while (!(await done())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(10);
	}
}

async function pendingCleanups(): Promise<string[]> {
	const rows = await db
		.select({ sessionId: executorSessionCleanups.sessionId })
		.from(executorSessionCleanups)
		.where(eq(executorSessionCleanups.deviceId, deviceId));
	return rows.map((row) => row.sessionId);
}

describe("a remote device's previous executor", () => {
	test("connects beside the device's executor and serves the sessions it lists", async () => {
		const successor = await connect(false);
		const predecessor = await connect(true);
		expect(successor.closed).toBe(false);
		expect(isDeviceOnline(deviceId)).toBe(true);
		expect(isDeviceOnline(remotePredecessorConnectionId(deviceId))).toBe(true);

		const routed = new Promise<void>((resolve) => {
			const onRoutes = (event: { deviceId: string }) => {
				if (event.deviceId !== deviceId || sessionEndpointOf(deviceId, "kept") === deviceId) return;
				eventBus.off("device:session_routes", onRoutes);
				resolve();
			};
			eventBus.on("device:session_routes", onRoutes);
		});
		const [list] = calls(predecessor, "session.list");
		expect(list).toBeDefined();
		await answer(predecessor, list, { result: { sessions: [{ sessionId: "kept" }] } });
		await routed;

		const kept = info("kept");
		const [keptCall] = calls(predecessor, "session.info");
		expect(keptCall?.params).toEqual({ sessionId: "kept" });
		await answer(predecessor, keptCall, { result: { state: "running" } });
		expect(await kept).toEqual({ state: "running" });

		const other = info("new");
		const [otherCall] = calls(successor, "session.info");
		expect(otherCall?.params).toEqual({ sessionId: "new" });
		await answer(successor, otherCall, { result: { state: "running" } });
		expect(await other).toEqual({ state: "running" });
	});

	test("a session the device says it holds is sent to it, and then directly", async () => {
		const successor = await connect(false);
		const predecessor = await connect(true);
		await answer(predecessor, calls(predecessor, "session.list")[0], { result: { sessions: [] } });

		const first = info("unlisted");
		await answer(successor, calls(successor, "session.info")[0], {
			error: HELD_BY_PREDECESSOR_ERROR,
		});
		await Bun.sleep(0);
		const [forwarded] = calls(predecessor, "session.info");
		expect(forwarded?.params).toEqual({ sessionId: "unlisted" });
		await answer(predecessor, forwarded, { result: { state: "exited" } });
		expect(await first).toEqual({ state: "exited" });

		const again = info("unlisted");
		expect(calls(successor, "session.info")).toHaveLength(1);
		await answer(predecessor, calls(predecessor, "session.info")[1], {
			result: { state: "exited" },
		});
		expect(await again).toEqual({ state: "exited" });
	});

	test("while it is not connected, its sessions read as offline", async () => {
		const successor = await connect(false);
		const call = info("held");
		await answer(successor, calls(successor, "session.info")[0], {
			error: HELD_BY_PREDECESSOR_ERROR,
		});
		await expect(call).rejects.toMatchObject({ name: "DeviceOfflineError" });
		// Not remembered: the device is asked again next time.
		expect(sessionEndpointOf(deviceId, "held")).toBe(deviceId);
	});

	test("its disconnect forgets its sessions and leaves the device online", async () => {
		const successor = await connect(false);
		const predecessor = await connect(true);
		await answer(predecessor, calls(predecessor, "session.list")[0], {
			result: { sessions: [{ sessionId: "kept" }] },
		});
		await Bun.sleep(0);
		expect(sessionEndpointOf(deviceId, "kept")).toBe(remotePredecessorConnectionId(deviceId));
		const pending = info("kept");
		await Bun.sleep(10);
		expect(await deviceStatus()).toBe("online");

		disconnect(predecessor);
		await expect(pending).rejects.toMatchObject({ name: "DeviceOfflineError" });
		expect(sessionEndpointOf(deviceId, "kept")).toBe(deviceId);
		expect(isDeviceOnline(deviceId)).toBe(true);
		await Bun.sleep(10);
		expect(await deviceStatus()).toBe("online");

		const after = info("kept");
		await answer(successor, calls(successor, "session.info")[0], { error: "session not found" });
		await expect(after).rejects.toThrow("session not found");
	});

	test("a stop is delivered to it while the device's executor is not connected", async () => {
		const predecessor = await connect(true);
		expect(isDeviceOnline(deviceId)).toBe(false);
		await stopExecutorSession(deviceId, "kept");
		await stopExecutorSession(deviceId, "elsewhere");
		await answer(predecessor, calls(predecessor, "session.list")[0], {
			result: { sessions: [{ sessionId: "kept" }] },
		});
		await waitFor(
			"the stop on the previous executor",
			() => calls(predecessor, "session.kill").length > 0,
		);
		const [kill] = calls(predecessor, "session.kill");
		expect(kill.params).toEqual({ sessionId: "kept", release: true });
		await answer(predecessor, kill, { result: {} });
		// The other one waits for the device's executor without holding this one back.
		await waitFor("the delivered stop to be forgotten", async () => {
			const pending = await pendingCleanups();
			return pending.length === 1 && pending[0] === "elsewhere";
		});
	});

	test("what it can make the server remember is bounded", async () => {
		await connect(false);
		const predecessor = await connect(true);
		const listed = Array.from({ length: MAX_REMOTE_PREDECESSOR_ROUTES + 10 }, (_, i) => ({
			sessionId: `s${i}`,
		}));
		const long = "x".repeat(300);
		await answer(predecessor, calls(predecessor, "session.list")[0], {
			result: { sessions: [{ sessionId: long }, ...listed] },
		});
		await Bun.sleep(0);
		const predecessorId = remotePredecessorConnectionId(deviceId);
		expect(sessionEndpointOf(deviceId, "s0")).toBe(predecessorId);
		expect(sessionEndpointOf(deviceId, `s${MAX_REMOTE_PREDECESSOR_ROUTES - 1}`)).toBe(
			predecessorId,
		);
		expect(sessionEndpointOf(deviceId, `s${MAX_REMOTE_PREDECESSOR_ROUTES}`)).toBe(deviceId);
		expect(sessionEndpointOf(deviceId, long)).toBe(deviceId);
	});
});
