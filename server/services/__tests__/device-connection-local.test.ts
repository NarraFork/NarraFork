import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { remoteDevices } from "../../db/schema";
import {
	createDeviceAuthProof,
	DEVICE_AUTH_VERSION,
	deviceAuthKeyFromTokenHash,
	generateDeviceAuthNonce,
	verifyDeviceAuthProof,
} from "../../lib/agent/execution/device-auth";
import { ExecutionTargetError, resolveBackend } from "../../lib/agent/execution/registry";
import {
	DEVICE_PROTOCOL_VERSION,
	type DeviceAuthChallengeFrame,
} from "../../lib/agent/execution/rpc-types";
import { wasRpcNotSent } from "../../lib/device-rpc-not-sent";
import { eventBus } from "../../lib/event-bus";
import {
	LOCAL_EXECUTOR_DEVICE_REF,
	LOCAL_EXECUTOR_ENDPOINT_ID,
	LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID,
} from "../../lib/local-executor/endpoint";
import {
	localExecutorCredential,
	localExecutorSocketUrl,
} from "../../lib/local-executor/supervisor";
import {
	initDeviceConnectionService,
	isDeviceOnline,
	reconcileDirectDials,
	sendRpc,
	setLocalExecutorPredecessorSessions,
	startDirectDial,
	startLocalExecutorDial,
	stopLocalExecutorDial,
} from "../device-connection-service";

type FakeSocket = { send(data: string): number; close(code?: number, reason?: string): void };

interface FakeExecutor {
	url: string;
	closed: Promise<{ code: number; reason: string }>;
	acknowledged: Promise<Record<string, unknown>>;
	stop(): void;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	stopLocalExecutorDial();
	stopLocalExecutorDial(LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID);
	setLocalExecutorPredecessorSessions([]);
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	await Bun.sleep(10);
});

/**
 * The executor side of the direct handshake on a Unix socket, keyed by `token`
 * (what the real executor reads from --token-file).
 */
async function startFakeLocalExecutor(options: {
	token: string;
	deviceRef?: string;
	/** Prove with a different key than the one the server expects. */
	proofToken?: string;
	/** Named in its RPC results, to tell two executors apart. */
	name?: string;
	/** Calls of this method get no answer. */
	holdMethod?: string;
}): Promise<FakeExecutor> {
	const dir = await mkdtemp("/tmp/nfl-test-");
	const socket = join(dir, "executor.sock");
	const deviceRef = options.deviceRef ?? LOCAL_EXECUTOR_DEVICE_REF;
	const key = deviceAuthKeyFromTokenHash(localExecutorCredential(options.token).tokenHash);
	const proofKey = deviceAuthKeyFromTokenHash(
		localExecutorCredential(options.proofToken ?? options.token).tokenHash,
	);
	if (!key || !proofKey) throw new Error("invalid test key");
	const executorNonce = generateDeviceAuthNonce();
	const { promise: closed, resolve: onClosed } = Promise.withResolvers<{
		code: number;
		reason: string;
	}>();
	const { promise: acknowledged, resolve: onAck } =
		Promise.withResolvers<Record<string, unknown>>();
	const respond = (ws: FakeSocket, frame: Record<string, unknown>) => {
		if (frame.type === "auth_challenge") {
			const challenge = frame as unknown as DeviceAuthChallengeFrame;
			const transcript = {
				authVersion: DEVICE_AUTH_VERSION,
				deviceRef,
				executorNonce,
				serverNonce: challenge.serverNonce,
			};
			if (!verifyDeviceAuthProof(key, { ...transcript, role: "server" }, challenge.proof)) {
				ws.close(1008, "server authentication failed");
				return;
			}
			ws.send(
				JSON.stringify({
					type: "auth_proof",
					...transcript,
					proof: createDeviceAuthProof(proofKey, { ...transcript, role: "executor" }),
				}),
			);
			ws.send(
				JSON.stringify({
					type: "hello",
					protocolVersion: DEVICE_PROTOCOL_VERSION,
					deviceRef,
					agentVersion: "local-test",
					platform: { os: "linux", arch: "amd64" },
					capabilities: { git: true, ripgrep: true, pty: true, features: ["session.durable.v1"] },
				}),
			);
		} else if (frame.type === "hello_ack") {
			onAck(frame);
		} else if (frame.type === "rpc" && frame.method !== options.holdMethod) {
			ws.send(
				JSON.stringify({
					type: "rpc_result",
					id: frame.id,
					ok: true,
					result: {
						method: frame.method,
						...(options.name ? { by: options.name } : {}),
					},
				}),
			);
		}
	};
	const server = Bun.serve({
		unix: socket,
		fetch(request, bunServer) {
			if (bunServer.upgrade(request, { data: undefined })) return;
			return new Response("upgrade required", { status: 426 });
		},
		websocket: {
			open(ws) {
				ws.send(
					JSON.stringify({
						type: "auth_init",
						authVersion: DEVICE_AUTH_VERSION,
						deviceRef,
						executorNonce,
					}),
				);
			},
			message(ws, message) {
				respond(ws, JSON.parse(String(message)) as Record<string, unknown>);
			},
			close(_ws, code, reason) {
				onClosed({ code, reason });
			},
		},
	});
	const stop = () => server.stop(true);
	cleanups.push(async () => {
		stop();
		await rm(dir, { recursive: true, force: true });
	});
	return { url: localExecutorSocketUrl(socket), closed, acknowledged, stop };
}

function nextStatus(
	status: "online" | "offline",
	endpointId = LOCAL_EXECUTOR_ENDPOINT_ID,
): Promise<void> {
	return new Promise((resolve) => {
		const listener = (event: { deviceId: string; status: string }) => {
			if (event.deviceId !== endpointId || event.status !== status) return;
			eventBus.off("device:status", listener);
			resolve();
		};
		eventBus.on("device:status", listener);
	});
}

async function deviceRowCount(): Promise<number> {
	return (await db.select({ id: remoteDevices.id }).from(remoteDevices)).length;
}

describe("local executor connection", () => {
	test("authenticates with the supervisor's credential and serves RPC without a device row", async () => {
		initDeviceConnectionService();
		const rowsBefore = await deviceRowCount();
		const token = "nfl_local-connection-test";
		const fake = await startFakeLocalExecutor({ token });
		const online = nextStatus("online");
		startLocalExecutorDial(fake.url, localExecutorCredential(token));
		await online;
		expect(await fake.acknowledged).toMatchObject({
			ok: true,
			sessionId: LOCAL_EXECUTOR_ENDPOINT_ID,
		});
		expect(isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID)).toBe(true);
		expect(await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.list", {})).toEqual({
			method: "session.list",
		});

		// It is not a device: nothing is stored, and agent tools cannot route to it.
		expect(await deviceRowCount()).toBe(rowsBefore);
		expect(
			await db.select().from(remoteDevices).where(eq(remoteDevices.id, LOCAL_EXECUTOR_ENDPOINT_ID)),
		).toEqual([]);
		expect(() => resolveBackend({ requested: LOCAL_EXECUTOR_ENDPOINT_ID })).toThrow(
			ExecutionTargetError,
		);
		expect(() => startDirectDial(LOCAL_EXECUTOR_ENDPOINT_ID, fake.url)).toThrow();

		// Reconciling direct devices with the database leaves its loop alone.
		await reconcileDirectDials();
		expect(isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID)).toBe(true);

		const offline = nextStatus("offline");
		fake.stop();
		await offline;
		expect(isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID)).toBe(false);
		expect(await deviceRowCount()).toBe(rowsBefore);
	});

	test("calls refused before sending are told apart from calls a disconnect broke", async () => {
		initDeviceConnectionService();
		const token = "nfl_local-not-sent-test";
		const fake = await startFakeLocalExecutor({ token, holdMethod: "fs.stat" });
		const online = nextStatus("online");
		startLocalExecutorDial(fake.url, localExecutorCredential(token));
		await online;
		const lacking = await sendRpc(
			LOCAL_EXECUTOR_ENDPOINT_ID,
			"session.list",
			{},
			{ requiredFeatures: ["not.a.feature.v1"] },
		).catch((error: unknown) => error);
		expect(lacking).toMatchObject({ name: "DeviceCapabilityError" });
		expect(wasRpcNotSent(lacking)).toBe(true);

		const inFlight = sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "fs.stat", { path: "/" }).catch(
			(error: unknown) => error,
		);
		const offline = nextStatus("offline");
		fake.stop();
		await offline;
		const broken = await inFlight;
		expect(broken).toMatchObject({ name: "DeviceOfflineError" });
		expect(wasRpcNotSent(broken)).toBe(false);

		const unsent = await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.list", {}).catch(
			(error: unknown) => error,
		);
		expect(unsent).toMatchObject({ name: "DeviceOfflineError" });
		expect(wasRpcNotSent(unsent)).toBe(true);
	});

	test("an executor holding a different token never comes online", async () => {
		const fake = await startFakeLocalExecutor({ token: "nfl_the-executors-token" });
		startLocalExecutorDial(fake.url, localExecutorCredential("nfl_another-token"));
		expect((await fake.closed).reason).toBe("server authentication failed");
		expect(isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID)).toBe(false);
	});

	test("an executor that cannot prove the token is refused", async () => {
		const token = "nfl_expected-token";
		const fake = await startFakeLocalExecutor({ token, proofToken: "nfl_forged" });
		startLocalExecutorDial(fake.url, localExecutorCredential(token));
		expect((await fake.closed).reason).toBe("executor authentication failed");
		expect(isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID)).toBe(false);
	});

	test("an executor presenting another identity is refused", async () => {
		const token = "nfl_identity-token";
		const fake = await startFakeLocalExecutor({ token, deviceRef: "someone-else" });
		startLocalExecutorDial(fake.url, localExecutorCredential(token));
		expect((await fake.closed).reason).toBe("device identity mismatch");
		expect(isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID)).toBe(false);
	});
});

/*
Windows upgrades: the previous executor drains beside the new one. Calls about a
session it holds must reach it, under the one local endpoint id the rows record.
*/
describe("the draining predecessor", () => {
	test("gets the calls about the sessions it holds; everything else goes to the new executor", async () => {
		initDeviceConnectionService();
		const token = "nfl_succession-test";
		const old = await startFakeLocalExecutor({ token, name: "old" });
		const current = await startFakeLocalExecutor({ token, name: "new" });
		const both = Promise.all([
			nextStatus("online", LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID),
			nextStatus("online"),
		]);
		startLocalExecutorDial(
			old.url,
			localExecutorCredential(token),
			LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID,
		);
		startLocalExecutorDial(current.url, localExecutorCredential(token));
		await both;
		expect(await old.acknowledged).toMatchObject({
			ok: true,
			sessionId: LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID,
		});
		setLocalExecutorPredecessorSessions(["held"]);

		const by = async (method: "session.info" | "session.list", params: Record<string, unknown>) =>
			((await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, method, params)) as { by: string }).by;
		expect(await by("session.info", { sessionId: "held" })).toBe("old");
		expect(await by("session.info", { sessionId: "fresh" })).toBe("new");
		expect(await by("session.list", {})).toBe("new");

		// Gone without being forgotten: the call fails as offline rather than reaching
		// the new executor, which would report the session unknown and so lost.
		const offline = nextStatus("offline", LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID);
		old.stop();
		await offline;
		expect(isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID)).toBe(true);
		await expect(
			sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.info", { sessionId: "held" }),
		).rejects.toMatchObject({ name: "DeviceOfflineError" });

		setLocalExecutorPredecessorSessions([]);
		expect(await by("session.info", { sessionId: "held" })).toBe("new");
	});
});
