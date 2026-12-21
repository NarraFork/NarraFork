import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_IMPORT_BYTES } from "@shared/storage-transfer";
import { MAX_BUNDLE_BYTES } from "../lib/credential-transfer/bundle";
import { hotSafe } from "../lib/hot-safe";
import { logger } from "../lib/logger";
import { isCompiledRuntime } from "../lib/runtime-target";
import { WorkerHandle } from "../lib/worker-runtime/lifecycle";
import { TaskQueue } from "../lib/worker-runtime/queue";
import {
	EXPORT_DIR_PREFIX,
	EXPORT_ZIP_FLAG,
	EXPORT_ZIP_JOB,
	EXPORT_ZIP_NAME,
	type ExportZipJob,
	MAX_SMALL_ENTRY_BYTES,
	SEALED_KEYS_ENTRY,
	ZIP_TIMEOUT_MS,
} from "./data-export-zip-protocol";
import type { ExportCounts } from "./data-portability";

// Admit before staging: queued requests retain only their selection and passphrase,
// never a second multi-GB snapshot. Include time spent preparing the snapshot in the deadline.
const queue = hotSafe(
	"narrafork.dataExportZip.queue",
	() =>
		new TaskQueue({
			concurrency: 1,
			maxQueued: 2,
			timeoutMs: 11 * 60_000,
		}),
);

interface ExportContents {
	snapshot: boolean;
	providers: string;
	manifest: string;
	sealedKeys: string | null;
	counts: ExportCounts;
}

async function packageZip(job: ExportZipJob, signal: AbortSignal, timeoutMs: number) {
	signal.throwIfAborted();
	const command = isCompiledRuntime()
		? [process.execPath, EXPORT_ZIP_FLAG]
		: [
				process.execPath,
				"--no-env-file",
				fileURLToPath(new URL("../index.ts", import.meta.url)),
				EXPORT_ZIP_FLAG,
			];
	const disconnected = Promise.withResolvers<void>();
	let report: string | undefined;
	const started = performance.now();
	const handle = WorkerHandle.subprocess(command, {
		env: { ...process.env, GOMAXPROCS: "4", [EXPORT_ZIP_JOB]: JSON.stringify(job) },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
		windowsHide: true,
		ipc(message: unknown) {
			report =
				!report && typeof message === "string" && message.length <= 1024
					? message
					: "Invalid ZIP report";
		},
		onDisconnect: disconnected.resolve,
	});
	// Archive.write has no cancellation API. Kill only this owned process; the slot and
	// staging files remain reserved until the OS has confirmed exit, including on abort.
	const stop = () => {
		// A cancelled job no longer needs a reply, even if IPC never drains.
		disconnected.resolve();
		void handle.close().catch(() => {});
	};
	const timer = setTimeout(stop, timeoutMs);
	signal.addEventListener("abort", stop, { once: true });
	try {
		if (signal.aborted) stop();
		// IPC may drain after exit. A signal or a missing reply is never success.
		const [code] = await Promise.all([handle.exited, disconnected.promise]);
		signal.throwIfAborted();
		const elapsedMs = Math.ceil(performance.now() - started);
		if (elapsedMs >= timeoutMs) throw new Error(`Export ZIP timed out after ${timeoutMs} ms`);
		const cause = handle.resource.signalCode ?? `exit ${code}`;
		if (handle.resource.signalCode || code !== 0 || report !== "ok")
			throw new Error(`Export ZIP failed (${cause}): ${report ?? "no report"}`);
		if (elapsedMs > 10_000)
			logger.warn("Slow data export ZIP", { elapsedMs, pid: handle.resource.pid });
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", stop);
		await handle.close();
	}
}

export function createExportZip(
	prepare: (snapshotPath: string, signal: AbortSignal) => Promise<ExportContents>,
	options: { signal?: AbortSignal; timeoutMs?: number } = {},
) {
	return queue.run(
		async ({ signal }) => {
			const dir = await mkdtemp(join(tmpdir(), EXPORT_DIR_PREFIX));
			const input = join(dir, "input");
			const zipPath = join(dir, EXPORT_ZIP_NAME);
			const cleanup = () =>
				rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch((error) => {
					logger.warn("Failed to remove data export directory", { dir, error: String(error) });
				});
			try {
				await mkdir(input, { mode: 0o700 });
				signal.throwIfAborted();
				const data = await prepare(join(input, "snapshot.db"), signal);
				const stage = async (name: string, content: string) => {
					signal.throwIfAborted();
					const limit = name === SEALED_KEYS_ENTRY ? MAX_BUNDLE_BYTES : MAX_SMALL_ENTRY_BYTES;
					if (Buffer.byteLength(content) > limit)
						throw new Error(`Export ZIP entry exceeds the import size limit: ${name}`);
					await writeFile(join(input, name), content, { flag: "wx", mode: 0o600, signal });
				};
				await stage("providers.json", data.providers);
				await stage("manifest.json", data.manifest);
				if (data.sealedKeys) await stage(SEALED_KEYS_ENTRY, data.sealedKeys);
				await packageZip(
					{ directory: basename(dir), snapshot: data.snapshot, sealed: !!data.sealedKeys },
					signal,
					options.timeoutMs ?? ZIP_TIMEOUT_MS,
				);
				const zip = await lstat(zipPath);
				if (!zip.isFile() || zip.nlink !== 1 || zip.size < 22 || zip.size > MAX_IMPORT_BYTES)
					throw new Error("Invalid export ZIP output");
				await rm(input, { recursive: true, force: true, maxRetries: 3 });
				signal.throwIfAborted();
				return { zipPath, counts: data.counts, cleanup };
			} catch (error) {
				await cleanup();
				throw error;
			}
		},
		{ signal: options.signal, waitTimeoutMs: 60_000 },
	);
}
