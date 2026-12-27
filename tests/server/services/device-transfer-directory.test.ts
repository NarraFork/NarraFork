import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeChunkFrame, encodeChunkFrame } from "../../../server/lib/agent/execution/rpc-types";
import { settings } from "../../../server/lib/settings";

const CONNECTION_MODULE = "../../../server/services/device-connection-service";
const realConnection = { ...(await import(CONNECTION_MODULE)) };
const DEVICE_ID = "directory-transfer-test";

type RemoteEntry = { relPath: string; size: number; mtimeMs: number };
type RemoteFile = { content: Buffer; mtimeMs: number };

let remoteEntries: RemoteEntry[] = [];
let remoteFiles = new Map<string, RemoteFile>();
let receiveChunk: ((deviceId: string, bytes: Uint8Array) => Promise<void>) | null = null;
// Hook run at the top of every transfer.begin, so a test can delay or fail it.
let onBegin: ((params: Record<string, unknown>) => Promise<void>) | null = null;
let rpcCalls: { method: string; params: Record<string, unknown> }[] = [];
let uploadedFrames: { transferId: string; chunkIndex: number; payload: Buffer }[] = [];
let pending: Promise<unknown>[] = [];
let fileRoot: string;

function track<T>(work: Promise<T>): Promise<T> {
	pending.push(work.catch(() => {}));
	return work;
}

mock.module(CONNECTION_MODULE, () => ({
	...realConnection,
	isDeviceOnline: () => true,
	getConnectedDeviceHello: () => ({ platform: { os: "linux", arch: "x64" } }),
	hasDeviceProtocolFeature: () => true,
	deviceBufferedAmount: () => 0,
	setChunkFrameHandler: (handler: typeof receiveChunk) => {
		receiveChunk = handler;
	},
	sendChunkFrame: (_deviceId: string, frame: Uint8Array) => {
		const decoded = decodeChunkFrame(frame);
		if (decoded) {
			uploadedFrames.push({
				transferId: decoded.header.transferId,
				chunkIndex: decoded.header.chunkIndex,
				payload: Buffer.from(decoded.payload),
			});
		}
		return true;
	},
	sendRpc: async (deviceId: string, method: string, params: Record<string, unknown>) => {
		rpcCalls.push({ method, params });
		if (method === "transfer.stat") {
			const path = String(params.path);
			if (params.recursive === true) {
				return {
					exists: true,
					isDirectory: true,
					size: 0,
					mtimeMs: 0,
					entries: remoteEntries,
				};
			}
			const file = remoteFiles.get(path);
			return file
				? { exists: true, isDirectory: false, size: file.content.byteLength, mtimeMs: file.mtimeMs }
				: { exists: false, isDirectory: false, size: 0, mtimeMs: 0 };
		}
		if (method === "transfer.begin") {
			await onBegin?.(params);
			const transferId = String(params.transferId);
			const remotePath = String(params.remotePath);
			if (params.direction === "download") {
				const file = remoteFiles.get(remotePath);
				if (!file) throw new Error(`missing remote file ${remotePath}`);
				if (!receiveChunk) throw new Error("download receiver was not registered");
				const chunkSize = Number(params.chunkSize);
				const handler = receiveChunk;
				for (let index = 0; index * chunkSize < file.content.byteLength; index++) {
					const payload = file.content.subarray(index * chunkSize, (index + 1) * chunkSize);
					track(
						Promise.resolve(
							handler(deviceId, encodeChunkFrame({ transferId, chunkIndex: index }, payload)),
						),
					);
				}
			}
			return { completedChunks: [], restarted: false };
		}
		if (method === "transfer.complete") return { ok: true, fileSize: 0 };
		return {};
	},
}));

const service = await import("../../../server/services/device-transfer-service");
const { downloadDirectory, uploadDirectory, initDeviceTransferService } = service;
type DirectoryCompletedFile =
	import("../../../server/services/device-transfer-service").DirectoryCompletedFile;
type DirectoryTransferResume =
	import("../../../server/services/device-transfer-service").DirectoryTransferResume;

let originalDevices: typeof settings.devices;

beforeAll(() => initDeviceTransferService());
beforeEach(() => {
	fileRoot = mkdtempSync(join(tmpdir(), "narrafork-directory-transfer-"));
	remoteEntries = [];
	remoteFiles = new Map();
	onBegin = null;
	rpcCalls = [];
	uploadedFrames = [];
	pending = [];
	originalDevices = settings.devices;
	settings.devices = {
		...settings.devices,
		transferChunkBytes: 4,
		transferConcurrency: 1,
		transferVerify: "none",
	} as NonNullable<typeof settings.devices>;
});
afterEach(async () => {
	await Promise.all(pending);
	settings.devices = originalDevices;
	rmSync(fileRoot, { recursive: true, force: true });
});
afterAll(() => {
	mock.module(CONNECTION_MODULE, () => realConnection);
	mock.restore();
});

function resumeState(entries: Record<string, DirectoryCompletedFile>): DirectoryTransferResume & {
	recorded: { relPath: string; file: DirectoryCompletedFile }[];
} {
	const completed = new Map(Object.entries(entries));
	const recorded: { relPath: string; file: DirectoryCompletedFile }[] = [];
	return {
		completed,
		recorded,
		async record(relPath, file) {
			recorded.push({ relPath, file });
			completed.set(relPath, file);
		},
	};
}

function begins(): string[] {
	return rpcCalls
		.filter((call) => call.method === "transfer.begin")
		.map((call) => String(call.params.remotePath));
}

function resumeStats(): string[] {
	return rpcCalls
		.filter(
			(call) =>
				call.method === "transfer.stat" &&
				call.params.recursive !== true &&
				!String(call.params.path).endsWith(".nfmeta"),
		)
		.map((call) => String(call.params.path));
}

test("download skips files a previous run already completed", async () => {
	const localDir = join(fileRoot, "download");
	await mkdir(localDir);
	await writeFile(join(localDir, "a.txt"), "hello-a");
	const localA = await stat(join(localDir, "a.txt"));
	remoteEntries = [
		{ relPath: "a.txt", size: 7, mtimeMs: 111 },
		{ relPath: "b.txt", size: 5, mtimeMs: 222 },
	];
	remoteFiles.set("/remote/dir/a.txt", { content: Buffer.from("hello-a"), mtimeMs: 111 });
	remoteFiles.set("/remote/dir/b.txt", { content: Buffer.from("12345"), mtimeMs: 222 });
	const resume = resumeState({
		"a.txt": { size: 7, mtimeMs: 111, localMtimeMs: localA.mtimeMs },
	});

	const result = await downloadDirectory({
		deviceId: DEVICE_ID,
		remoteDir: "/remote/dir",
		localDir,
		remotePlatformOs: "linux",
		resume,
	});

	expect(result).toEqual({ filesTransferred: 2, bytesTransferred: 12 });
	expect(begins()).toEqual(["/remote/dir/b.txt"]);
	expect(await readFile(join(localDir, "a.txt"), "utf8")).toBe("hello-a");
	expect(await readFile(join(localDir, "b.txt"), "utf8")).toBe("12345");
	const localB = await stat(join(localDir, "b.txt"));
	expect(resume.recorded).toEqual([
		{ relPath: "b.txt", file: { size: 5, mtimeMs: 222, localMtimeMs: localB.mtimeMs } },
	]);
});

test("download re-transfers a recorded file the local destination changed", async () => {
	const localDir = fileRoot;
	await writeFile(join(localDir, "a.txt"), "hello-a");
	const localA = await stat(join(localDir, "a.txt"));
	remoteEntries = [{ relPath: "a.txt", size: 7, mtimeMs: 111 }];
	remoteFiles.set("/remote/dir/a.txt", { content: Buffer.from("hello-a"), mtimeMs: 111 });
	const resume = resumeState({
		"a.txt": { size: 7, mtimeMs: 111, localMtimeMs: localA.mtimeMs - 1 },
	});

	const result = await downloadDirectory({
		deviceId: DEVICE_ID,
		remoteDir: "/remote/dir",
		localDir,
		remotePlatformOs: "linux",
		resume,
	});

	expect(result).toEqual({ filesTransferred: 1, bytesTransferred: 7 });
	expect(begins()).toEqual(["/remote/dir/a.txt"]);
	expect(resume.recorded.map((entry) => entry.relPath)).toEqual(["a.txt"]);
});

test("download re-transfers a recorded file when the remote source changed", async () => {
	const localDir = fileRoot;
	await writeFile(join(localDir, "a.txt"), "hello-a");
	const localA = await stat(join(localDir, "a.txt"));
	remoteEntries = [{ relPath: "a.txt", size: 7, mtimeMs: 999 }];
	remoteFiles.set("/remote/dir/a.txt", { content: Buffer.from("hello-a"), mtimeMs: 999 });
	const resume = resumeState({
		"a.txt": { size: 7, mtimeMs: 111, localMtimeMs: localA.mtimeMs },
	});

	await downloadDirectory({
		deviceId: DEVICE_ID,
		remoteDir: "/remote/dir",
		localDir,
		remotePlatformOs: "linux",
		resume,
	});

	expect(begins()).toEqual(["/remote/dir/a.txt"]);
});

test("upload skips recorded files that are unchanged locally and present remotely", async () => {
	const localDir = fileRoot;
	await writeFile(join(localDir, "a.txt"), "aaaa");
	await writeFile(join(localDir, "b.txt"), "bbbb");
	const localA = await stat(join(localDir, "a.txt"));
	const localB = await stat(join(localDir, "b.txt"));
	remoteFiles.set("/remote/dir/a.txt", { content: Buffer.from("aaaa"), mtimeMs: 1 });
	const resume = resumeState({
		"a.txt": { size: 4, mtimeMs: localA.mtimeMs },
		"b.txt": { size: 4, mtimeMs: localB.mtimeMs },
	});

	const result = await uploadDirectory({
		deviceId: DEVICE_ID,
		localDir,
		remoteDir: "/remote/dir",
		remotePlatformOs: "linux",
		resume,
	});

	expect(result).toEqual({ filesTransferred: 2, bytesTransferred: 8 });
	// Both files are probed concurrently, so only the set of probes is fixed.
	expect(resumeStats().sort()).toEqual(["/remote/dir/a.txt", "/remote/dir/b.txt"]);
	expect(begins()).toEqual(["/remote/dir/b.txt"]);
	expect(Buffer.concat(uploadedFrames.map((frame) => frame.payload)).toString()).toBe("bbbb");
	expect(resume.recorded).toEqual([
		{ relPath: "b.txt", file: { size: 4, mtimeMs: localB.mtimeMs } },
	]);
});

function multiFileEntries(count: number): { relPath: string; size: number; mtimeMs: number }[] {
	return Array.from({ length: count }, (_, index) => ({
		relPath: `file-${index}.bin`,
		size: 4,
		mtimeMs: 1000 + index,
	}));
}

test("directory download runs a bounded number of files at once", async () => {
	const localDir = join(fileRoot, "concurrent-download");
	await mkdir(localDir);
	const count = 8;
	for (const entry of multiFileEntries(count)) {
		remoteEntries.push(entry);
		remoteFiles.set(`/remote/dir/${entry.relPath}`, {
			content: Buffer.from(`c${entry.relPath.slice(5, 6)}00`),
			mtimeMs: entry.mtimeMs,
		});
	}
	let active = 0;
	let maxActive = 0;
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	onBegin = async () => {
		active++;
		maxActive = Math.max(maxActive, active);
		if (active === 4) release();
		await gate;
		active--;
	};
	const progressBytes: number[] = [];

	const result = await downloadDirectory({
		deviceId: DEVICE_ID,
		remoteDir: "/remote/dir",
		localDir,
		remotePlatformOs: "linux",
		onProgress: (update) => progressBytes.push(update.bytesTransferred),
	});

	expect(result).toEqual({ filesTransferred: count, bytesTransferred: count * 4 });
	expect(maxActive).toBe(4);
	for (const entry of remoteEntries) {
		expect(await readFile(join(localDir, entry.relPath), "utf8")).toMatch(/^c[0-7]00$/);
	}
	expect(progressBytes.length).toBeGreaterThan(0);
	for (let i = 1; i < progressBytes.length; i++) {
		expect(progressBytes[i]).toBeGreaterThanOrEqual(progressBytes[i - 1]);
	}
	expect(progressBytes.at(-1)).toBe(count * 4);
});

test("a failed directory file aborts its siblings and stops scheduling", async () => {
	const localDir = join(fileRoot, "failed-download");
	await mkdir(localDir);
	const count = 8;
	for (const entry of multiFileEntries(count)) {
		remoteEntries.push(entry);
		remoteFiles.set(`/remote/dir/${entry.relPath}`, {
			content: Buffer.from(`c${entry.relPath.slice(5, 6)}00`),
			mtimeMs: entry.mtimeMs,
		});
	}
	let othersArrived = 0;
	let releaseFailing!: () => void;
	let releaseOthers!: () => void;
	const failingCanStart = new Promise<void>((resolve) => {
		releaseFailing = resolve;
	});
	const othersCanFinish = new Promise<void>((resolve) => {
		releaseOthers = resolve;
	});
	onBegin = async (params) => {
		if (String(params.remotePath).endsWith("file-2.bin")) {
			await failingCanStart;
			releaseOthers();
			throw new Error("begin failed");
		}
		if (++othersArrived === 3) releaseFailing();
		await othersCanFinish;
	};

	await expect(
		downloadDirectory({
			deviceId: DEVICE_ID,
			remoteDir: "/remote/dir",
			localDir,
			remotePlatformOs: "linux",
		}),
	).rejects.toThrow("begin failed");
	// Only the first batch started; nothing after the failure was scheduled.
	expect(begins().sort()).toEqual([
		"/remote/dir/file-0.bin",
		"/remote/dir/file-1.bin",
		"/remote/dir/file-2.bin",
		"/remote/dir/file-3.bin",
	]);
});

test("directory upload runs files concurrently and sums progress", async () => {
	const localDir = fileRoot;
	const count = 6;
	for (let index = 0; index < count; index++) {
		await writeFile(join(localDir, `up-${index}.bin`), `u${index}00`);
	}
	let active = 0;
	let maxActive = 0;
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	onBegin = async (params) => {
		if (params.direction !== "upload") return;
		active++;
		maxActive = Math.max(maxActive, active);
		if (active === 4) release();
		await gate;
		active--;
	};
	const progress: number[] = [];

	const result = await uploadDirectory({
		deviceId: DEVICE_ID,
		localDir,
		remoteDir: "/remote/up",
		remotePlatformOs: "linux",
		onProgress: (update) => progress.push(update.bytesTransferred),
	});

	expect(result).toEqual({ filesTransferred: count, bytesTransferred: count * 4 });
	expect(maxActive).toBe(4);
	expect(uploadedFrames).toHaveLength(count);
	expect(progress.at(-1)).toBe(count * 4);
	for (let i = 1; i < progress.length; i++) {
		expect(progress[i]).toBeGreaterThanOrEqual(progress[i - 1]);
	}
});

test("download acks carry chunk indices only", async () => {
	// The ack batch advances the sender's flow-control window; the retired
	// per-chunk CRC array must not come back.
	const content = Buffer.alloc(80, 7); // 20 chunks at the 4-byte test chunk size
	remoteFiles.set("/remote/ack.bin", { content, mtimeMs: 1 });
	const result = await service.downloadFile({
		deviceId: DEVICE_ID,
		remotePath: "/remote/ack.bin",
		localDest: join(fileRoot, "ack.bin"),
		remoteSize: content.byteLength,
		remoteMtimeMs: 1,
		remotePlatformOs: "linux",
	});

	expect(result.bytes).toBe(80);
	const acks = rpcCalls.filter((call) => call.method === "transfer.ack");
	expect(acks.some((call) => (call.params.chunkIndices as number[]).length === 16)).toBe(true);
	for (const ack of acks) expect("crc32c" in ack.params).toBe(false);
});

test("upload re-sends a recorded file whose local source changed without asking the device", async () => {
	const localDir = fileRoot;
	await writeFile(join(localDir, "a.txt"), "aaaa");
	const localA = await stat(join(localDir, "a.txt"));
	remoteFiles.set("/remote/dir/a.txt", { content: Buffer.from("aaaa"), mtimeMs: 1 });
	const resume = resumeState({
		"a.txt": { size: 4, mtimeMs: localA.mtimeMs - 1 },
	});

	const result = await uploadDirectory({
		deviceId: DEVICE_ID,
		localDir,
		remoteDir: "/remote/dir",
		remotePlatformOs: "linux",
		resume,
	});

	expect(result).toEqual({ filesTransferred: 1, bytesTransferred: 4 });
	// The local fingerprint already failed, so no remote probe is issued.
	expect(resumeStats()).toEqual([]);
	expect(begins()).toEqual(["/remote/dir/a.txt"]);
	expect(resume.recorded).toEqual([
		{ relPath: "a.txt", file: { size: 4, mtimeMs: localA.mtimeMs } },
	]);
});
