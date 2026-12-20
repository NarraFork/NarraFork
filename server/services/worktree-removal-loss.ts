import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import fs, { type FileHandle, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, posix } from "node:path";
import { localPathSemantics } from "../lib/agent/execution/path-semantics";
import { logger } from "../lib/logger";
import type { SafeSpawnOptions, SafeSpawnResult } from "../lib/spawn";

const TIMEOUT_MS = 10_000;
const MAX_STREAM_BYTES = 128 * 1024 * 1024;
const MAX_SUMMARY_BYTES = 256 * 1024;
const MAX_FIELD_BYTES = 8192;
const MAX_GITLINKS = 128;
const VERSION_BATCH = 32;
const MAX_BATCH_BYTES = 32 * 1024;
const MAX_MOUNT_TABLE_BYTES = 4 * 1024 * 1024;

/** The caller supplies the same hardened, checkout-scoped read runner as worktree removal. */
export type WorktreeLossGitRunner = (
	args: string[],
	signal: AbortSignal,
	stdoutStream?: SafeSpawnOptions["stdoutStream"],
) => Promise<SafeSpawnResult>;

export interface WorktreeRemovalLoss {
	dirtyFileCount: number;
	dirtyExact: true;
	/** Ignored and index-hidden paths need separate consent, not Git's --force. */
	ignoredFileCount: number;
	hiddenFileCount: number;
	/** Display only for the person deciding; never use this sample for equality. */
	ignoredSamples: string[];
	lossDigest: string;
	submodules: boolean;
}

function requireComplete(command: string, result: SafeSpawnResult) {
	// Git can skip an unreadable directory with a warning and a successful exit code.
	if (result.terminationReason || result.stdoutTruncated || result.stderrTruncated)
		throw new Error(
			`Incomplete git ${command} listing: ${result.terminationReason ?? "truncated"}`,
		);
	if (result.exitCode !== 0 || result.stderr.trim())
		throw new Error(
			`git ${command} failed (exit ${result.exitCode}): ${result.stderr.slice(0, 160)}`,
		);
}

/** Keep only one partial record. Decode after framing, including when UTF-8 spans two chunks. */
function nulRecords() {
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const partial = new Uint8Array(MAX_FIELD_BYTES);
	let length = 0;
	return {
		*write(chunk: Uint8Array) {
			let start = 0;
			while (start < chunk.length) {
				const end = chunk.indexOf(0, start);
				let field = chunk.subarray(start, end === -1 ? chunk.length : end);
				if (length + field.length > MAX_FIELD_BYTES)
					throw new Error("Git removal record exceeds the byte limit");
				if (length || end === -1) {
					partial.set(field, length);
					length += field.length;
					if (end === -1) return;
					field = partial.subarray(0, length);
					length = 0;
				}
				if (!field.length) throw new Error("Empty Git removal record");
				yield decoder.decode(field);
				start = end + 1;
			}
		},
		finish() {
			if (length) throw new Error("Incomplete NUL-delimited Git removal record");
		},
	};
}

function checkRelativePath(path: string) {
	if (
		!path ||
		path.startsWith("/") ||
		/(?:^|\/)\.{1,2}(?:\/|$)|\/\//.test(path) ||
		(process.platform === "win32" && /[:\\]/.test(path))
	)
		throw new Error("Invalid relative path in Git removal listing");
}

/** No globs, directory grants, checkout-supplied manifests or sensitive-file exemptions. */
function disposable(path: string, trusted?: ReadonlySet<string>) {
	return (
		trusted?.has(path) &&
		!path.endsWith("/") &&
		!/[\\\p{Cc}]/u.test(path) &&
		!/(?:^|\/)(?:\.env[^/]*|\.narrafork|\.git|attachments?|uploads?|secrets?)(?:\/|$)/i.test(
			path,
		) &&
		!/(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.npmrc|\.netrc|credentials|id_rsa|id_ed25519)(?:[./]|$)/i.test(
			path,
		) &&
		!/\.(?:db\d*|sqlite\d*|duckdb|mdb|sql|pem|key|pfx|p12|kdbx)(?:[-_./]|$)/i.test(path)
	);
}

// A Linux bind mount can retain st_dev. Reject nested mounts before asking Git to
// walk the checkout, including empty mount points that have no status records.
async function checkMounts(root: string, signal: AbortSignal) {
	if (process.platform !== "linux") return;
	const table = await fs.open("/proc/self/mountinfo", "r");
	try {
		const buffer = Buffer.alloc(16 * 1024);
		const decoder = new TextDecoder("utf-8", { fatal: true });
		let bytes = 0;
		let pending = "";
		while (true) {
			signal.throwIfAborted();
			const { bytesRead } = await table.read(buffer);
			if (!bytesRead) break;
			bytes += bytesRead;
			if (bytes > MAX_MOUNT_TABLE_BYTES) throw new Error("Mount inventory exceeds audit budget");
			const lines = (
				pending + decoder.decode(buffer.subarray(0, bytesRead), { stream: true })
			).split("\n");
			pending = lines.pop() ?? "";
			if (pending.length > 64 * 1024) throw new Error("Mount record exceeds audit budget");
			for (const line of lines) {
				const target = line
					.split(" ", 5)[4]
					?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)));
				if (!target?.startsWith("/")) throw new Error("Invalid mount inventory");
				if (target === root || target.startsWith(`${root}/`))
					throw new Error("Cannot audit a mounted worktree or nested mount");
			}
		}
		if (!bytes || pending || decoder.decode()) throw new Error("Incomplete mount inventory");
	} finally {
		await table.close();
	}
}

function missing(cause: NodeJS.ErrnoException) {
	if (cause.code !== "ENOENT") throw cause;
	return null;
}

/** Visit only real same-device directories. On Linux pin each component so a
 * concurrent link replacement cannot redirect a batch to an external tree. */
async function withDirectory<T>(
	root: string,
	baseline: BigIntStats,
	directory: string,
	signal: AbortSignal,
	visit: (path: string) => Promise<T>,
) {
	let path = "";
	let pin: FileHandle | undefined;
	try {
		for (const part of directory === "." ? [root] : [root, ...directory.split("/")]) {
			signal.throwIfAborted();
			path = join(path, part);
			let info: BigIntStats | null;
			if (process.platform === "linux") {
				const next = await fs
					.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
					.catch(missing);
				if (!next) {
					if (part === root) throw new Error("Worktree audit root disappeared");
					return;
				}
				const previous = pin;
				pin = next;
				await previous?.close();
				info = await pin.stat({ bigint: true });
				path = `/proc/self/fd/${pin.fd}`;
			} else {
				info = await fs.lstat(path, { bigint: true }).catch(missing);
				if (!info) {
					if (part === root) throw new Error("Worktree audit root disappeared");
					return;
				}
			}
			if (
				!info.isDirectory() ||
				info.dev !== baseline.dev ||
				(part === root && info.ino !== baseline.ino)
			)
				throw new Error("Unsafe worktree directory boundary");
		}
		signal.throwIfAborted();
		return await visit(path);
	} finally {
		await pin?.close();
	}
}

interface LossPath {
	path: string;
	/** Only ENOENT is evidence of an expected absence, not a failed metadata read. */
	absentAs?: "deleted" | "sparse";
	ignored?: boolean;
	gitlink?: boolean;
}

/** Share ancestor checks across adjacent files without caching them across batches. */
async function readVersions(
	root: string,
	baseline: BigIntStats,
	batch: LossPath[],
	signal: AbortSignal,
) {
	const parents = new Map<string, number[]>();
	const versions = new Array<BigIntStats | null>(batch.length).fill(null);
	for (const [i, item] of batch.entries()) {
		const parent = posix.dirname(item.path);
		const group = parents.get(parent);
		if (group) group.push(i);
		else parents.set(parent, [i]);
	}
	await Promise.all(
		Array.from(parents, ([parent, indices]) =>
			withDirectory(root, baseline, parent, signal, async (directory) => {
				// Keep the directory pinned until *all* in-flight stats have finished.
				const results = await Promise.allSettled(
					indices.map((i) =>
						fs
							.lstat(join(directory, posix.basename(batch[i].path)), { bigint: true })
							.catch(missing),
					),
				);
				for (const [j, result] of results.entries()) {
					if (result.status === "rejected") throw result.reason;
					versions[indices[j]] = result.value;
				}
			}),
		),
	);
	signal.throwIfAborted();
	return versions;
}

async function inspectSubmodules(
	worktreePath: string,
	baseline: BigIntStats,
	gitlinks: string[],
	run: WorktreeLossGitRunner,
	signal: AbortSignal,
) {
	const result = await run(["rev-parse", "--absolute-git-dir"], signal);
	requireComplete("rev-parse", result);
	const gitDir = result.stdout.replace(/\r?\n$/, "");
	if (!isAbsolute(gitDir) || /[\p{Cc}\uFFFD]/u.test(gitDir) || gitDir.length > MAX_FIELD_BYTES)
		throw new Error("Git could not identify the worktree metadata directory");
	try {
		await fs.lstat(join(gitDir, "modules"));
		return true;
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
	}
	// Git status can omit everything below a gitlink, even without .gitmodules or a
	// nested .git. An absent or empty uninitialized checkout is harmless. Never recurse.
	for (const link of gitlinks) {
		signal.throwIfAborted();
		checkRelativePath(link);
		const populated = await withDirectory(worktreePath, baseline, link, signal, async (path) => {
			const dir = await opendir(path, { bufferSize: 1 });
			try {
				return !!(await dir.read());
			} finally {
				await dir.close();
			}
		});
		if (populated) return true;
	}
	return false;
}

/**
 * Deletion-only audit. A valid result is always exact; partial evidence must never be
 * converted to zero, even on an otherwise successful Git exit. trustedArtifacts, if
 * present, is a server-authorized set of disposable files for this exact workspace.
 * It must not come from the request, repository or its ignore rules.
 */
export async function auditWorktreeRemovalLoss(
	worktreePath: string,
	signal: AbortSignal,
	run: WorktreeLossGitRunner,
	trustedArtifacts?: ReadonlySet<string>,
): Promise<WorktreeRemovalLoss> {
	signal.throwIfAborted();
	const started = performance.now();
	const deadline = new AbortController();
	const probe = AbortSignal.any([signal, deadline.signal]);
	let bytes = 0;
	const digest = createHash("sha256").update("worktree-removal-v2\0");
	// Keep versions separate from the raw stream: Git chunking and asynchronous
	// completion order must never change the resulting confirmation digest.
	const versions = createHash("sha256");
	const approved = createHash("sha256");
	let ignoredFileCount = 0;
	const ignoredSamples: string[] = [];
	const scan = async (
		baseline: BigIntStats,
		args: string[],
		consume: (record: string) => LossPath | undefined,
	) => {
		probe.throwIfAborted();
		const records = nulRecords();
		const batch: LossPath[] = [];
		let batchBytes = 0;
		const flush = async () => {
			const stats = await readVersions(worktreePath, baseline, batch, probe);
			for (const [i, item] of batch.entries()) {
				const info = stats[i];
				versions.update(item.path).update("\0");
				if (!info && item.absentAs) {
					versions.update(item.absentAs).update("\0");
					continue;
				}
				if (
					!info ||
					info.dev !== baseline.dev ||
					!info.ino ||
					(!info.isFile() && !info.isSymbolicLink() && !(item.gitlink && info.isDirectory()))
				)
					throw new Error("Cannot verify discarded file identity or type");
				const version = [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs];
				if (version.some((field) => typeof field !== "bigint"))
					throw new Error("Missing discarded file version");
				versions.update(version.join(":")).update("\0");
				if (!item.ignored) continue;
				if (info.isFile() && disposable(item.path, trustedArtifacts)) {
					approved.update(item.path).update("\0");
					continue;
				}
				ignoredFileCount++;
				if (ignoredSamples.length < 5)
					ignoredSamples.push(item.path.replace(/[\p{Cc}\p{Cf}]/gu, "\uFFFD").slice(0, 256));
			}
			batch.length = 0;
			batchBytes = 0;
		};
		digest.update(args[0]).update("\0");
		const result = await run(args, probe, {
			maxBytes: MAX_STREAM_BYTES - bytes,
			async onChunk(chunk) {
				probe.throwIfAborted();
				bytes += chunk.byteLength;
				if (bytes >= MAX_STREAM_BYTES) throw new Error("Git removal listing hit the output limit");
				digest.update(chunk);
				for (const record of records.write(chunk)) {
					const item = consume(record);
					if (!item) continue;
					checkRelativePath(item.path);
					batch.push(item);
					batchBytes += Buffer.byteLength(item.path);
					if (batch.length >= VERSION_BATCH || batchBytes >= MAX_BATCH_BYTES) await flush();
				}
				return true;
			},
		});
		probe.throwIfAborted();
		requireComplete(args[0], result);
		if (result.stdout) throw new Error(`git ${args[0]} did not stream the listing`);
		records.finish();
		if (batch.length) await flush();
		digest.update("\0");
	};

	const measure = async (): Promise<WorktreeRemovalLoss> => {
		const root = await fs.lstat(worktreePath, { bigint: true });
		if (
			!root.isDirectory() ||
			!localPathSemantics.equals(await realpath(worktreePath), worktreePath)
		)
			throw new Error("Cannot verify worktree audit root");
		await checkMounts(worktreePath, probe);
		let hiddenFileCount = 0;
		const gitlinks: string[] = [];
		let retainedBytes = 0;
		await scan(root, ["ls-files", "-v", "--stage", "-z"], (record) => {
			const prefix =
				/^([HhSsMm]) (100644|100755|120000|160000) (?:[a-f0-9]{40}|[a-f0-9]{64}) [0-3]\t/.exec(
					record,
				);
			if (!prefix || record.length === prefix[0].length)
				throw new Error("Invalid Git index record");
			// Lowercase: assume-unchanged. S/s: skip-worktree. Neither proves the file
			// matches the index; do not silently trust even a clean porcelain listing.
			const hidden = /[a-zS]/.test(prefix[1]);
			const gitlink = prefix[2] === "160000";
			if (!hidden && !gitlink) return;
			const path = record.slice(prefix[0].length);
			if (gitlink) {
				retainedBytes += Buffer.byteLength(record);
				if (gitlinks.length >= MAX_GITLINKS || retainedBytes > MAX_SUMMARY_BYTES / 2)
					throw new Error("Gitlink summary exceeds the removal audit budget");
				gitlinks.push(path);
			}
			if (!hidden) return;
			hiddenFileCount++;
			// An excluded sparse path may have no file or parent. Keep it in the
			// hidden count and fingerprint its absence separately from a present file.
			return { path, gitlink, absentAs: /[Ss]/.test(prefix[1]) ? "sparse" : undefined };
		});

		let dirtyFileCount = 0;
		let needsSource = false;
		// With -uall, traditional reports ignored files individually (not just their
		// parent directories). Empty managed directories have no records to discard.
		await scan(
			root,
			[
				"status",
				"--porcelain=v1",
				"-z",
				"--untracked-files=all",
				"--ignore-submodules=none",
				"--ignored=traditional",
			],
			(record) => {
				if (needsSource) {
					checkRelativePath(record);
					needsSource = false;
					return;
				}
				if (!/^(?:!!|\?\?|[ MADRCUT]{2}) /.test(record) || record.startsWith("  "))
					throw new Error("Invalid Git status record");
				const path = record.slice(3);
				if (record.startsWith("!! ")) return { path, ignored: true };
				dirtyFileCount++;
				const status = record.slice(0, 2);
				needsSource = /[RC]/.test(status);
				return {
					path,
					absentAs: status.includes("D") ? "deleted" : undefined,
					gitlink: gitlinks.includes(path),
				};
			},
		);
		if (needsSource) throw new Error("Missing original path for a Git rename or copy");
		const submodules = await inspectSubmodules(worktreePath, root, gitlinks, run, probe);
		probe.throwIfAborted();
		return {
			dirtyFileCount,
			dirtyExact: true,
			ignoredFileCount,
			hiddenFileCount,
			ignoredSamples,
			submodules,
			lossDigest: digest
				.update(versions.digest())
				.update(approved.digest())
				.update(submodules ? "1" : "0")
				.digest("hex"),
		};
	};

	// Bound the whole measurement, including filesystem probes and a stuck read runner.
	const timer = setTimeout(
		() => deadline.abort(new Error("Worktree loss audit timed out")),
		TIMEOUT_MS,
	);
	const cancelled = Promise.withResolvers<never>();
	const abort = () => cancelled.reject(probe.reason);
	probe.addEventListener("abort", abort, { once: true });
	try {
		return await Promise.race([measure(), cancelled.promise]);
	} finally {
		clearTimeout(timer);
		probe.removeEventListener("abort", abort);
		const elapsedMs = Math.round(performance.now() - started);
		if (elapsedMs >= 1000)
			logger.warn("Slow worktree removal loss audit", { worktreePath, elapsedMs, bytes });
	}
}
