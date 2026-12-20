import { createHash } from "node:crypto";
import { lstat, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { localPathSemantics } from "../lib/agent/execution/path-semantics";
import { logger } from "../lib/logger";
import type { SafeSpawnOptions, SafeSpawnResult } from "../lib/spawn";

const TIMEOUT_MS = 10_000;
const MAX_STREAM_BYTES = 128 * 1024 * 1024;
const MAX_SUMMARY_BYTES = 256 * 1024;
const MAX_FIELD_BYTES = 8192;
const MAX_GITLINKS = 128;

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
function nulRecords(consume: (record: string) => void) {
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const partial = new Uint8Array(MAX_FIELD_BYTES);
	let length = 0;
	return {
		write(chunk: Uint8Array) {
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
				consume(decoder.decode(field));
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

async function inspectSubmodules(
	worktreePath: string,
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
		await lstat(join(gitDir, "modules"));
		return true;
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
	}
	// Git status can omit everything below a gitlink, even without .gitmodules or a
	// nested .git. An absent or empty uninitialized checkout is harmless. Never recurse.
	for (const link of gitlinks) {
		signal.throwIfAborted();
		checkRelativePath(link);
		const path = join(worktreePath, link);
		const info = await lstat(path).catch((cause) => {
			if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw cause;
		});
		if (!info) continue;
		if (!info.isDirectory() || !localPathSemantics.equals(await realpath(path), path)) return true;
		const dir = await opendir(path, { bufferSize: 1 });
		try {
			if (await dir.read()) return true;
		} finally {
			await dir.close();
		}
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
	const digest = createHash("sha256").update("worktree-removal-v1\0");
	const scan = async (args: string[], consume: (record: string) => void) => {
		probe.throwIfAborted();
		const records = nulRecords(consume);
		digest.update(args[0]).update("\0");
		const result = await run(args, probe, {
			maxBytes: MAX_STREAM_BYTES - bytes,
			onChunk(chunk) {
				probe.throwIfAborted();
				bytes += chunk.byteLength;
				if (bytes >= MAX_STREAM_BYTES) throw new Error("Git removal listing hit the output limit");
				digest.update(chunk);
				records.write(chunk);
				return true;
			},
		});
		probe.throwIfAborted();
		requireComplete(args[0], result);
		if (result.stdout) throw new Error(`git ${args[0]} did not stream the listing`);
		records.finish();
		digest.update("\0");
	};

	const measure = async (): Promise<WorktreeRemovalLoss> => {
		let hiddenFileCount = 0;
		const gitlinks: string[] = [];
		let retainedBytes = 0;
		await scan(["ls-files", "-v", "--stage", "-z"], (record) => {
			const prefix =
				/^([HhSsMm]) (100644|100755|120000|160000) (?:[a-f0-9]{40}|[a-f0-9]{64}) [0-3]\t/.exec(
					record,
				);
			if (!prefix || record.length === prefix[0].length)
				throw new Error("Invalid Git index record");
			// Lowercase: assume-unchanged. S/s: skip-worktree. Neither proves the file
			// matches the index; do not silently trust even a clean porcelain listing.
			if (/[a-zS]/.test(prefix[1])) hiddenFileCount++;
			if (prefix[2] !== "160000") return;
			const link = record.slice(prefix[0].length);
			retainedBytes += Buffer.byteLength(record);
			// Reserve half the budget for UTF-16 expansion, samples and parser state.
			if (gitlinks.length >= MAX_GITLINKS || retainedBytes > MAX_SUMMARY_BYTES / 2)
				throw new Error("Gitlink summary exceeds the removal audit budget");
			gitlinks.push(link);
		});

		let dirtyFileCount = 0;
		let ignoredFileCount = 0;
		const ignoredSamples: string[] = [];
		const approved = createHash("sha256");
		let needsSource = false;
		// With -uall, traditional reports ignored files individually (not just their
		// parent directories). Empty managed directories have no records to discard.
		await scan(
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
				checkRelativePath(path);
				if (!record.startsWith("!! ")) {
					dirtyFileCount++;
					needsSource = /[RC]/.test(record.slice(0, 2));
					return;
				}
				if (disposable(path, trustedArtifacts)) {
					approved.update(path).update("\0");
					return;
				}
				ignoredFileCount++;
				if (ignoredSamples.length < 5)
					ignoredSamples.push(path.replace(/[\p{Cc}\p{Cf}]/gu, "\uFFFD").slice(0, 256));
			},
		);
		if (needsSource) throw new Error("Missing original path for a Git rename or copy");
		const submodules = await inspectSubmodules(worktreePath, gitlinks, run, probe);
		probe.throwIfAborted();
		return {
			dirtyFileCount,
			dirtyExact: true,
			ignoredFileCount,
			hiddenFileCount,
			ignoredSamples,
			submodules,
			lossDigest: digest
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
