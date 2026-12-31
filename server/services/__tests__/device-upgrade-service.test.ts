import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { EXECUTOR_MANIFEST_FILENAME, EXECUTOR_PLATFORMS } from "@shared/executor";
import { EXECUTOR_UPGRADE_FEATURE } from "@shared/executor-protocol";
import { eq } from "drizzle-orm";
import { buildExecutorManifest } from "../../../scripts/lib/executor-manifest";
import { db } from "../../db";
import { remoteDevices } from "../../db/schema";
import { DEVICE_PROTOCOL_VERSION } from "../../lib/agent/execution/rpc-types";
import { resetExecutorManifestCache } from "../../lib/executor-binaries";
import { HELPER_BIN_DIR } from "../../lib/helper-binaries";
import { generateId } from "../../lib/id";
import { setOutboundFetchOverrideForTest } from "../../lib/net/outbound-fetch";
import { settings } from "../../lib/settings";
import { BUILD_EXECUTOR_DISTRIBUTION } from "../../lib/version";
import { handleDeviceWS } from "../device-connection-service";
import { hashDeviceToken } from "../device-service";
import {
	getDeviceUpgrade,
	resetDeviceUpgradesForTests,
	startDeviceUpgrade,
} from "../device-upgrade-service";

const VERSION = BUILD_EXECUTOR_DISTRIBUTION.version;
const TAG = BUILD_EXECUTOR_DISTRIBUTION.tag;
const REPOSITORY = "fixture/device-upgrade";
const TOKEN = "device-upgrade-test-token";
const originalUpdate = settings.update;

// A structural ELF fixture, never executed; random so it stays several chunks compressed.
const PROGRAM = randomBytes(1_300_000);
PROGRAM.writeUInt32BE(0x7f454c46, 0);
PROGRAM[4] = 2;
PROGRAM[5] = 1;
PROGRAM.writeUInt16LE(62, 18);
const SHA256 = createHash("sha256").update(PROGRAM).digest("hex");

type Socket = Parameters<typeof handleDeviceWS.message>[0];
type Rpc = { type: string; id: string; method: string; params: Record<string, unknown> };
type Answer = { result?: unknown; error?: string } | "none";

let deviceId: string;
let open: Socket[] = [];

/** A device executor answering the server's calls with `answer`. */
async function connect(
	agentVersion: string,
	answer: (method: string, params: Record<string, unknown>) => Answer,
	features = [EXECUTOR_UPGRADE_FEATURE],
): Promise<Socket> {
	const socket = {
		readyState: 1,
		data: {
			channel: "device",
			connectedAt: Date.now(),
			lastPongAt: Date.now(),
			authenticated: false,
		},
		send(data: string) {
			const frame = JSON.parse(data) as Rpc;
			if (frame.type !== "rpc") return data.length;
			queueMicrotask(() => {
				const reply = answer(frame.method, frame.params);
				if (reply === "none") return;
				void handleDeviceWS.message(socket, {
					type: "rpc_result",
					id: frame.id,
					ok: reply.error === undefined,
					...reply,
				});
			});
			return data.length;
		},
		close() {},
	} as unknown as Socket;
	await handleDeviceWS.message(socket, {
		type: "hello",
		protocolVersion: DEVICE_PROTOCOL_VERSION,
		deviceRef: deviceId,
		token: TOKEN,
		agentVersion,
		platform: { os: "linux", arch: "amd64" },
		capabilities: { features },
	});
	open.push(socket);
	return socket;
}

function disconnect(socket: Socket) {
	open = open.filter((s) => s !== socket);
	handleDeviceWS.close(socket);
}

/** Receives a program as the executor does; `onCommit` decides what the switch does. */
function receiver(onCommit: () => Answer) {
	const received: Buffer[] = [];
	const calls: string[] = [];
	let program: Buffer | undefined;
	return {
		calls,
		program: () => program,
		answer(method: string, params: Record<string, unknown>): Answer {
			calls.push(method);
			if (method === "executor.upgradeBegin") {
				expect(params).toEqual({ version: VERSION, sha256: SHA256, size: PROGRAM.length });
				return { result: { ready: true } };
			}
			if (method === "executor.upgradeChunk") {
				const offset = received.reduce((sum, chunk) => sum + chunk.length, 0);
				if (params.offset !== offset) return { error: `wrong offset ${params.offset}` };
				received.push(Buffer.from(String(params.dataBase64), "base64"));
				return { result: {} };
			}
			if (method === "executor.upgradeCommit") {
				const bytes = Buffer.concat(received);
				program = params.gzip ? gunzipSync(bytes) : bytes;
				return onCommit();
			}
			return { result: {} };
		},
	};
}

async function settled() {
	const deadline = Date.now() + 4000;
	for (;;) {
		const upgrade = getDeviceUpgrade(deviceId);
		if (upgrade?.status !== "running" || Date.now() > deadline) return upgrade;
		await Bun.sleep(20);
	}
}

beforeAll(() => {
	const envelope = {
		schemaVersion: 1,
		repository: REPOSITORY,
		tag: TAG,
		commit: "a".repeat(40),
		manifest: buildExecutorManifest({
			version: VERSION,
			protocolVersion: BUILD_EXECUTOR_DISTRIBUTION.protocolVersion,
			releasedAt: new Date().toISOString(),
			artifacts: EXECUTOR_PLATFORMS.map((platform) => ({
				platform,
				bytes: new Uint8Array(PROGRAM),
			})),
		}),
		licenses: [{ name: "LICENSE.txt", size: 10, sha256: "a".repeat(64) }],
	};
	setOutboundFetchOverrideForTest(async (input) => {
		const filename = new URL(String(input)).pathname.split("/").at(-1);
		return filename === EXECUTOR_MANIFEST_FILENAME
			? Response.json(envelope)
			: new Response(new Uint8Array(PROGRAM));
	});
});

afterAll(() => {
	setOutboundFetchOverrideForTest(null);
	settings.update = originalUpdate;
});

beforeEach(async () => {
	resetExecutorManifestCache();
	resetDeviceUpgradesForTests();
	rmSync(HELPER_BIN_DIR, { recursive: true, force: true });
	mkdirSync(HELPER_BIN_DIR, { recursive: true });
	settings.update = {
		...originalUpdate,
		source: "update-server",
		githubRepository: REPOSITORY,
		product: "device-upgrade",
		serverUrl: "http://localhost:9",
		proxy: { mode: "direct" },
	} as typeof settings.update;
	deviceId = generateId();
	const now = new Date().toISOString();
	await db.insert(remoteDevices).values({
		id: deviceId,
		name: "Upgrade test",
		slug: deviceId,
		tokenHash: hashDeviceToken(TOKEN),
		tokenPrefix: "test",
		connectionMode: "reverse",
		status: "offline",
		scope: "global",
		createdBy: "upgrade-test",
		createdAt: now,
		updatedAt: now,
	});
});

afterEach(async () => {
	for (const socket of [...open]) disconnect(socket);
	await db.delete(remoteDevices).where(eq(remoteDevices.id, deviceId));
});

test("sends the released program and succeeds once the device is back with that version", async () => {
	const device = receiver(() => {
		// The connection drops as the device switches, before its answer arrives.
		setTimeout(async () => {
			disconnect(socket);
			await connect(VERSION, () => ({ result: {} }));
		}, 20);
		return "none";
	});
	const socket = await connect("0.1.0", device.answer);

	const started = await startDeviceUpgrade(deviceId);
	expect(started).toMatchObject({
		started: true,
		upgrade: { status: "running", version: VERSION },
	});
	// A second click joins the upgrade under way.
	expect(await startDeviceUpgrade(deviceId)).toMatchObject({ started: true });

	const upgrade = await settled();
	expect(upgrade).toMatchObject({ status: "succeeded", step: "switch" });
	expect(upgrade?.sentBytes).toBe(upgrade?.totalBytes);
	expect(device.program()?.equals(PROGRAM)).toBe(true);
	expect(device.calls.filter((m) => m === "executor.upgradeBegin")).toHaveLength(1);
	expect(device.calls.filter((m) => m === "executor.upgradeChunk").length).toBeGreaterThan(1);
	await expect(startDeviceUpgrade(deviceId)).rejects.toThrow("already runs");
});

test("a queued switch succeeds when the device reports the new version", async () => {
	const device = receiver(() => ({ result: { queued: true } }));
	const socket = await connect("0.1.0", device.answer);
	await startDeviceUpgrade(deviceId);
	expect(await settled()).toMatchObject({ status: "queued" });
	disconnect(socket);
	expect(getDeviceUpgrade(deviceId)?.status).toBe("queued");
	await connect(VERSION, () => ({ result: {} }));
	expect(getDeviceUpgrade(deviceId)?.status).toBe("succeeded");
});

test("a failed switch says what the device said, and can be tried again", async () => {
	const device = receiver(() => ({ error: "the received program does not match its digest" }));
	const socket = await connect("0.1.0", device.answer);
	await startDeviceUpgrade(deviceId);
	expect(await settled()).toMatchObject({
		status: "failed",
		step: "switch",
		error: "the received program does not match its digest",
	});
	disconnect(socket);

	// It answers and reconnects, but still as the old version.
	await connect("0.1.0", receiver(() => ({ result: { queued: false } })).answer);
	expect(await startDeviceUpgrade(deviceId, { reconnectTimeoutMs: 50 })).toMatchObject({
		started: true,
	});
	expect((await settled())?.error).toContain("back with executor v0.1.0");
});

test("a device that cannot switch by itself says why, and nothing is sent", async () => {
	const calls: string[] = [];
	const blocked = await connect("0.1.0", (method) => {
		calls.push(method);
		return { result: { ready: false, blocker: "shell_disabled", detail: "shell is off" } };
	});
	expect(await startDeviceUpgrade(deviceId)).toEqual({
		started: false,
		blocker: "shell_disabled",
		detail: "shell is off",
	});
	expect(getDeviceUpgrade(deviceId)).toBeNull();
	expect(calls).toEqual(["executor.upgradeBegin"]);
	disconnect(blocked);

	const old = await connect("0.1.0", () => ({ error: "unknown method" }), []);
	expect(await startDeviceUpgrade(deviceId)).toEqual({
		started: false,
		blocker: "executor_too_old",
	});
	disconnect(old);

	await expect(startDeviceUpgrade(deviceId)).rejects.toMatchObject({ code: "DEVICE_OFFLINE" });
	// A device a newer NarraFork upgraded is not moved back.
	await connect("999.0.0", () => ({ result: {} }));
	await expect(startDeviceUpgrade(deviceId)).rejects.toThrow("already runs executor v999.0.0");
});
