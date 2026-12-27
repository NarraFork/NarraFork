/**
 * Building the executor for this machine (general-executor phase 2).
 *
 * A NarraFork running from source builds the executor for the current platform
 * only, keyed by a digest of the executor's sources: unchanged sources reuse
 * the previous build (Go's own package cache makes a changed build fast too).
 * Release and local runtime builds embed one built the same way. The flags are
 * the published executor's (scripts/lib/helper-build.ts:buildExecutorPlatform),
 * so the same sources produce the same program.
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** Go platform names (GOOS/GOARCH). */
export interface GoPlatform {
	goos: "linux" | "darwin" | "windows";
	goarch: "amd64" | "arm64";
}

export function hostGoPlatform(): GoPlatform | null {
	const goos =
		process.platform === "linux" || process.platform === "darwin"
			? process.platform
			: process.platform === "win32"
				? "windows"
				: null;
	const goarch = process.arch === "x64" ? "amd64" : process.arch === "arm64" ? "arm64" : null;
	return goos && goarch ? { goos, goarch } : null;
}

export function executorFileName(platform: GoPlatform): string {
	return platform.goos === "windows" ? "narrafork-executor.exe" : "narrafork-executor";
}

/** Bounds on what the digest reads, so a stray tree cannot make it unbounded. */
const MAX_SOURCE_FILES = 4_000;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;

/** Inputs that change the built program: module files, non-test Go sources, embedded files. */
function isBuildInput(path: string): boolean {
	if (path === "go.mod" || path === "go.sum") return true;
	if (path.endsWith(".js")) return true;
	return path.endsWith(".go") && !path.endsWith("_test.go");
}

const SKIPPED_DIRS = new Set(["dist", "testdata", ".git", "node_modules"]);

/**
 * SHA-256 over the executor's build inputs (paths and contents), plus the
 * platform: the cache key of a source build.
 */
export async function executorSourceDigest(root: string, platform: GoPlatform): Promise<string> {
	const base = join(root, "executor");
	const files: string[] = [];
	const pending = [base];
	for (let dir = pending.pop(); dir; dir = pending.pop()) {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!SKIPPED_DIRS.has(entry.name)) pending.push(path);
			} else if (entry.isFile()) {
				const rel = relative(base, path).split(sep).join("/");
				if (isBuildInput(rel)) files.push(rel);
				if (files.length > MAX_SOURCE_FILES)
					throw new Error("Executor source tree is larger than expected");
			}
		}
	}
	files.sort();
	const hash = createHash("sha256").update(`${platform.goos}/${platform.goarch}\0`);
	let bytes = 0;
	for (const rel of files) {
		const content = await readFile(join(base, rel));
		bytes += content.length;
		if (bytes > MAX_SOURCE_BYTES) throw new Error("Executor sources are larger than expected");
		hash.update(`${rel}\0${content.length}\0`).update(content);
	}
	return hash.digest("hex");
}

export interface ExecutorBuildOptions {
	root: string;
	platform: GoPlatform;
	/** Written atomically: a crash never leaves a partial binary here. */
	output: string;
	/** Reported by the executor (buildinfo.Version). */
	version: string;
	/** Reported by the executor (buildinfo.Commit): the source digest for local builds. */
	commit: string;
	/** Overrides the go binary; tests inject a fake. */
	go?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
}

const BUILD_TIMEOUT_MS = 10 * 60_000;
const MAX_BUILD_LOG_BYTES = 64 * 1024;

/** Collects at most `limit` bytes of a stream, then keeps draining it. */
async function boundedText(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
	const chunks: Uint8Array[] = [];
	let kept = 0;
	for await (const chunk of stream) {
		if (kept >= limit) continue;
		const part = chunk.subarray(0, limit - kept);
		chunks.push(part);
		kept += part.length;
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** Build the executor with the published executor's flags. */
export async function buildExecutor(options: ExecutorBuildOptions): Promise<void> {
	if (!/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(options.version))
		throw new Error("Invalid executor build version");
	if (!/^[0-9A-Za-z]{1,64}$/.test(options.commit)) throw new Error("Invalid executor build commit");
	const dir = join(options.output, "..");
	await mkdir(dir, { recursive: true });
	const temporary = `${options.output}.${process.pid}.${Date.now()}.tmp`;
	const pkg = "github.com/narrafork/executor/internal/buildinfo";
	const proc = Bun.spawn(
		[
			options.go ?? "go",
			"build",
			// Go makes downloaded modules read-only; a cache it creates for us must stay
			// removable by an unprivileged user. An argument rather than GOFLAGS, which
			// would replace flags saved with `go env -w`. Cache permissions only.
			"-modcacherw",
			"-trimpath",
			"-buildvcs=false",
			"-ldflags",
			`-s -w -X ${pkg}.Version=${options.version} -X ${pkg}.Commit=${options.commit} -X ${pkg}.BuildTime=1970-01-01T00:00:00Z`,
			"-o",
			temporary,
			"./cmd/narrafork-executor",
		],
		{
			cwd: join(options.root, "executor"),
			env: {
				...process.env,
				CGO_ENABLED: "0",
				GOOS: options.platform.goos,
				GOARCH: options.platform.goarch,
				GOAMD64: "v1",
				GOARM64: "v8.0",
				GOTOOLCHAIN: "local",
			},
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const stop = () => proc.kill();
	const timer = setTimeout(stop, options.timeoutMs ?? BUILD_TIMEOUT_MS);
	options.signal?.addEventListener("abort", stop, { once: true });
	try {
		const [, log, code] = await Promise.all([
			boundedText(proc.stdout, MAX_BUILD_LOG_BYTES),
			boundedText(proc.stderr, MAX_BUILD_LOG_BYTES),
			proc.exited,
		]);
		if (code !== 0) throw new Error(`Executor build failed (exit ${code}): ${log.trim()}`);
		await chmod(temporary, 0o755);
		await rename(temporary, options.output);
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", stop);
		await rm(temporary, { force: true });
	}
}

export async function isRegularFile(path: string): Promise<boolean> {
	return stat(path).then(
		(info) => info.isFile(),
		() => false,
	);
}
