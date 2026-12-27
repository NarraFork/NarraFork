import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, truncateSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeChunkFrame } from "../../../server/lib/agent/execution/rpc-types";
import { settings } from "../../../server/lib/settings";

const CONNECTION_MODULE = "../../../server/services/device-connection-service";
const realConnection = { ...(await import(CONNECTION_MODULE)) };
const realFs = { ...(await import("node:fs/promises")) };
type ReadChunk = (
	buffer: Buffer,
	offset: number,
	length: number,
	position: number,
) => Promise<{ bytesRead: number; buffer: Buffer }>;
let readChunk: ((read: ReadChunk, ...args: Parameters<ReadChunk>) => ReturnType<ReadChunk>) | null;
let onBegin: ((signal?: AbortSignal) => Promise<void>) | null;
let onFrame: (() => void) | null;
// Whether the mocked receiver already holds a resumable checkpoint (.nfmeta).
let checkpoint: boolean;
let onAbort: (() => Promise<void>) | null;
let openError: Error | null;
let closeError: Error | null;
let source: string;
let sourceOpens: number;
// Source opens that belong to the up-front content-identity hash (resumable
// uploads only); they pass through unwrapped so fault injection targets the
// positional-read handle the upload itself uses.
let hashOpens: number;
let root: string;
let events: string[];
let frames: NonNullable<ReturnType<typeof decodeChunkFrame>>[];
let calls: { method: string; params: Record<string, unknown> }[];
let pending: Promise<unknown>[];
let releases: (() => void)[];
let originalDevices: typeof settings.devices;

mock.module("node:fs/promises", () => ({
	...realFs,
	open: async (...args: Parameters<typeof realFs.open>) => {
		if (String(args[0]) !== source) return realFs.open(...args);
		sourceOpens++;
		if (hashOpens > 0) {
			hashOpens--;
			return realFs.open(...args);
		}
		if (openError) throw openError;
		const handle = await realFs.open(...args);
		events.push("open");
		const read = handle.read.bind(handle) as ReadChunk;
		handle.read = ((...input: Parameters<ReadChunk>) =>
			readChunk ? readChunk(read, ...input) : read(...input)) as FileHandle["read"];
		const close = handle.close.bind(handle);
		handle.close = async () => {
			await close();
			events.push("close");
			if (closeError) throw closeError;
		};
		return handle;
	},
}));
mock.module(CONNECTION_MODULE, () => ({
	...realConnection,
	isDeviceOnline: () => true,
	getConnectedDeviceHello: () => ({ platform: { os: "linux", arch: "x64" } }),
	hasDeviceProtocolFeature: () => true,
	deviceBufferedAmount: () => 0,
	sendChunkFrame: (_deviceId: string, frame: Uint8Array) => {
		const decoded = decodeChunkFrame(frame);
		if (!decoded) throw new Error("invalid upload frame");
		frames.push(decoded);
		onFrame?.();
		return true;
	},
	sendRpc: async (
		_deviceId: string,
		method: string,
		params: Record<string, unknown>,
		options?: { signal?: AbortSignal },
	) => {
		calls.push({ method, params });
		events.push(method);
		if (method === "transfer.stat") {
			return checkpoint
				? { exists: true, isDirectory: false, size: 42, mtimeMs: 1 }
				: { exists: false, isDirectory: false, size: 0, mtimeMs: 0 };
		}
		if (method === "transfer.begin") {
			await onBegin?.(options?.signal);
			return { completedChunks: [] };
		}
		if (method === "transfer.abort") await onAbort?.();
		return { ok: true };
	},
}));
const { uploadFile, TRANSFER_CANCELLED_ABORT_REASON } =
	await import("../../../server/services/device-transfer-service");

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "narrafork-upload-"));
	source = join(root, "source.bin");
	sourceOpens = 0;
	hashOpens = 0;
	await realFs.writeFile(source, "abcdefghij");
	readChunk = null;
	onBegin = null;
	onFrame = null;
	checkpoint = false;
	onAbort = null;
	openError = null;
	closeError = null;
	events = [];
	frames = [];
	calls = [];
	pending = [];
	releases = [];
	originalDevices = settings.devices;
	settings.devices = {
		...settings.devices,
		transferChunkBytes: 4,
		transferConcurrency: 1,
		transferVerify: "none",
	} as NonNullable<typeof settings.devices>;
});
afterEach(async () => {
	for (const release of releases) release();
	await Promise.all(pending);
	settings.devices = originalDevices;
	rmSync(root, { recursive: true, force: true });
});
afterAll(() => {
	mock.module("node:fs/promises", () => realFs);
	mock.module(CONNECTION_MODULE, () => realConnection);
	mock.restore();
});

function sha256Hex(data: Buffer | string): string {
	return createHash("sha256").update(data).digest("hex");
}

function upload(signal?: AbortSignal, options: { resumable?: boolean } = {}) {
	const work = uploadFile({
		deviceId: "upload-read-test",
		localPath: source,
		remoteDest: "/remote/destination.bin",
		remotePlatformOs: "linux",
		signal,
		...(options.resumable ? { resumable: true } : {}),
	});
	pending.push(work.catch(() => {}));
	return work;
}
function gate() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	releases.push(release);
	return { promise, release };
}
async function waitFor(predicate: () => boolean) {
	const deadline = Date.now() + 2_000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("upload test did not reach its checkpoint");
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

test("upload fills segmented short reads and preserves the smaller final chunk", async () => {
	const reads: { offset: number; position: number; length: number }[] = [];
	readChunk = async (read, buffer, offset, length, position) => {
		reads.push({ offset, length, position });
		return read(buffer, offset, Math.min(2, length), position);
	};
	await expect(upload()).resolves.toMatchObject({ bytes: 10 });
	expect(frames.map((frame) => Buffer.from(frame.payload).toString())).toEqual([
		"abcd",
		"efgh",
		"ij",
	]);
	expect(reads.map((read) => read.position)).toEqual([0, 2, 4, 6, 8]);
	expect(reads.map((read) => read.offset)).toEqual([0, 2, 0, 2, 0]);
	expect(events.indexOf("open")).toBeLessThan(events.indexOf("transfer.begin"));
	// A one-off upload hashes the chunks it sends: one read of the source, no
	// contentIdentity on begin, and the digest still verified at complete.
	expect(sourceOpens).toBe(1);
	expect(calls.find((call) => call.method === "transfer.stat")?.params.path).toBe(
		"/remote/destination.bin.nfmeta",
	);
	expect(
		calls.find((call) => call.method === "transfer.begin")?.params.contentIdentity,
	).toBeUndefined();
	expect(calls.find((call) => call.method === "transfer.complete")?.params.sha256).toBe(
		sha256Hex("abcdefghij"),
	);
});

test("resumable upload binds the receiver checkpoint to the source digest up front", async () => {
	hashOpens = 1; // the identity pre-pass opens the source before the upload handle
	await expect(upload(undefined, { resumable: true })).resolves.toMatchObject({ bytes: 10 });
	expect(sourceOpens).toBe(2);
	const digest = calls.find((call) => call.method === "transfer.begin")?.params.contentIdentity as {
		algorithm: string;
		digest: string;
	};
	expect(digest).toEqual({ algorithm: "sha256", digest: sha256Hex("abcdefghij") });
	expect(calls.find((call) => call.method === "transfer.complete")?.params.sha256).toBe(
		digest.digest,
	);
});

test("concurrent out-of-order reads still hash the source in order", async () => {
	if (!settings.devices) throw new Error("missing transfer settings");
	settings.devices.transferConcurrency = 2;
	const held = gate();
	let laterChunkRead = false;
	readChunk = async (read, buffer, offset, length, position) => {
		if (position === 0) {
			await held.promise;
		} else if (position >= 4) {
			laterChunkRead = true;
		}
		return read(buffer, offset, length, position);
	};
	const work = upload();
	pending.push(work.catch(() => {}));
	await waitFor(() => laterChunkRead);
	held.release();
	await expect(work).resolves.toMatchObject({ bytes: 10 });
	expect(frames).toHaveLength(3);
	expect(calls.find((call) => call.method === "transfer.complete")?.params.sha256).toBe(
		sha256Hex("abcdefghij"),
	);
});

test("one-off upload binds the identity when the receiver still holds a checkpoint", async () => {
	checkpoint = true;
	hashOpens = 1;
	await expect(upload()).resolves.toMatchObject({ bytes: 10 });
	expect(sourceOpens).toBe(2);
	const identity = calls.find((call) => call.method === "transfer.begin")?.params
		.contentIdentity as { algorithm: string; digest: string };
	expect(identity).toEqual({ algorithm: "sha256", digest: sha256Hex("abcdefghij") });
});

test("one-off upload of an empty source completes with the empty digest", async () => {
	await realFs.writeFile(source, "");
	const work = upload();
	await expect(work).resolves.toMatchObject({ bytes: 0 });
	expect(calls.some((call) => call.method === "transfer.begin")).toBe(true);
	// No resume value in a file with no chunks, so no checkpoint probe either.
	expect(calls.some((call) => call.method === "transfer.stat")).toBe(false);
	expect(calls.find((call) => call.method === "transfer.complete")?.params.sha256).toBe(
		sha256Hex(""),
	);
});

for (const remaining of [0, 2]) {
	test(`upload rejects ${remaining}-byte truncated chunk without sending unread tail`, async () => {
		onFrame = () => truncateSync(source, 4 + remaining);
		await expect(upload()).rejects.toThrow("source ended");
		expect(frames).toHaveLength(1);
		expect(Buffer.from(frames[0].payload).toString()).toBe("abcd");
		expect(calls.some((call) => call.method === "transfer.complete")).toBe(false);
		// One-off uploads bind no contentIdentity, so the executor cannot write a
		// resumable manifest and abort must discard the partial file.
		expect(calls.find((call) => call.method === "transfer.abort")?.params.preservePartial).toBe(
			false,
		);
		expect(events).toContain("close");
	});
}

test("upload fails on an initial zero-byte EOF and sends no uninitialized buffer", async () => {
	readChunk = async (_read, buffer) => ({ bytesRead: 0, buffer });
	await expect(upload()).rejects.toThrow("source ended");
	expect(frames).toHaveLength(0);
	expect(calls.some((call) => call.method === "transfer.complete")).toBe(false);
});

test("failed workers drain actual reads before closing and release no late frame", async () => {
	if (!settings.devices) throw new Error("missing transfer settings");
	settings.devices.transferConcurrency = 2;
	const held = gate();
	let eof = false;
	readChunk = async (read, buffer, offset, length, position) => {
		if (position === 0) {
			await held.promise;
			return read(buffer, offset, length, position);
		}
		eof = true;
		return { bytesRead: 0, buffer };
	};
	let settled = false;
	const work = upload().finally(() => {
		settled = true;
	});
	pending.push(work.catch(() => {}));
	await waitFor(() => eof);
	expect(settled).toBe(false);
	expect(events).not.toContain("close");
	expect(calls.some((call) => call.method === "transfer.abort")).toBe(false);
	held.release();
	await expect(work).rejects.toThrow("source ended");
	expect(frames).toHaveLength(0);
	expect(events).toContain("close");
});

test("earlier chunk failure unblocks parked OrderedChunkHasher workers", async () => {
	if (!settings.devices) throw new Error("missing transfer settings");
	settings.devices.transferConcurrency = 2;
	const chunk0Held = gate();
	let chunk1Read = false;
	readChunk = async (read, buffer, offset, length, position) => {
		if (position === 0) {
			await chunk0Held.promise;
			return { bytesRead: 0, buffer };
		}
		const result = await read(buffer, offset, length, position);
		if (position === 4) chunk1Read = true;
		return result;
	};
	const work = upload();
	pending.push(work.catch(() => {}));
	await waitFor(() => chunk1Read);
	// Let chunk 1 park in OrderedChunkHasher waiting for chunk 0 before chunk 0 fails.
	await Bun.sleep(10);
	chunk0Held.release();
	await expect(work).rejects.toThrow("source ended");
	expect(frames).toHaveLength(0);
	expect(events).toContain("close");
	expect(calls.some((call) => call.method === "transfer.abort")).toBe(true);
});

test("aborting a concurrent upload unblocks parked OrderedChunkHasher workers", async () => {
	if (!settings.devices) throw new Error("missing transfer settings");
	settings.devices.transferConcurrency = 2;
	const chunk0Held = gate();
	let chunk1Read = false;
	readChunk = async (read, buffer, offset, length, position) => {
		if (position === 0) {
			await chunk0Held.promise;
			return read(buffer, offset, length, position);
		}
		const result = await read(buffer, offset, length, position);
		if (position === 4) chunk1Read = true;
		return result;
	};
	const controller = new AbortController();
	const work = upload(controller.signal);
	pending.push(work.catch(() => {}));
	await waitFor(() => chunk1Read);
	await Bun.sleep(10);
	controller.abort(TRANSFER_CANCELLED_ABORT_REASON);
	chunk0Held.release();
	await expect(work).rejects.toThrow("upload aborted");
	expect(frames).toHaveLength(0);
	expect(events).toContain("close");
	expect(calls.find((call) => call.method === "transfer.abort")?.params.preservePartial).toBe(
		false,
	);
});

test("checkpoint probe forwards remotePlatformOs override for Windows destinations", async () => {
	checkpoint = true;
	hashOpens = 1;
	await expect(
		uploadFile({
			deviceId: "upload-read-test",
			localPath: source,
			remoteDest: "C:\\remote\\destination.bin",
			remotePlatformOs: "windows",
		}),
	).resolves.toMatchObject({ bytes: 10 });
	expect(calls.find((call) => call.method === "transfer.stat")?.params.path).toBe(
		"C:\\remote\\destination.bin.nfmeta",
	);
	expect(calls.find((call) => call.method === "transfer.begin")?.params.contentIdentity).toEqual({
		algorithm: "sha256",
		digest: sha256Hex("abcdefghij"),
	});
});

test("local open failure never starts a remote receiver and can be retried", async () => {
	openError = new Error("injected open failure");
	await expect(upload()).rejects.toThrow("open failure");
	// The read-only checkpoint probe may already have run; nothing that starts or
	// mutates a receiver may have.
	expect(calls.filter((call) => call.method !== "transfer.stat")).toEqual([]);
	openError = null;
	await expect(upload()).resolves.toMatchObject({ bytes: 10 });
});

for (const reason of ["timeout", "pause", "cancel"]) {
	test(`failed begin (${reason}) closes and aborts before allowing retry`, async () => {
		const controller = new AbortController();
		hashOpens = 1;
		onBegin = async () => {
			if (reason !== "timeout") {
				controller.abort(reason === "cancel" ? TRANSFER_CANCELLED_ABORT_REASON : undefined);
			}
			throw new Error(`begin ${reason}`);
		};
		const work = upload(controller.signal, { resumable: true });
		await expect(work).rejects.toThrow(`begin ${reason}`);
		expect(events).toContain("close");
		expect(frames).toHaveLength(0);
		expect(calls.find((call) => call.method === "transfer.abort")?.params.preservePartial).toBe(
			reason !== "cancel",
		);
		onBegin = null;
		await expect(upload()).resolves.toMatchObject({ bytes: 10 });
	});
}

test("close failure cannot skip or outlive abort cleanup", async () => {
	const abort = gate();
	onBegin = async () => {
		throw new Error("begin timeout");
	};
	closeError = new Error("injected close failure");
	onAbort = () => abort.promise;
	let settled = false;
	const work = upload().finally(() => {
		settled = true;
	});
	pending.push(work.catch(() => {}));
	await waitFor(() => events.includes("close") && events.includes("transfer.abort"));
	expect(settled).toBe(false);
	abort.release();
	await expect(work).rejects.toThrow("close failure");
	onBegin = null;
	onAbort = null;
	closeError = null;
	await expect(upload()).resolves.toMatchObject({ bytes: 10 });
});
