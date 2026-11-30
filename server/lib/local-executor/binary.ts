/**
 * Where the local executor's program comes from.
 *
 * - A compiled NarraFork carries one in `@server/generated/embedded-executor`
 *   (null when the build could not include it); it is copied out to the cache,
 *   verified by its SHA-256, and reused while the digest matches.
 * - From source, the executor is built for this platform only, keyed by a
 *   digest of its sources; unchanged sources reuse the previous build.
 *
 * When neither is possible the result says why; callers then keep using their
 * previous terminal and background-command paths (local mode is used when it
 * is available, not required).
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import componentVersions from "../../../shared/component-versions.json";
import { getNarraforkPath } from "../narrafork-home";
import { isCompiledRuntime } from "../runtime-target";
import {
	buildExecutor,
	executorFileName,
	executorSourceDigest,
	type GoPlatform,
	hostGoPlatform,
	isRegularFile,
} from "./build";

export type LocalExecutorBinary =
	| { status: "ready"; path: string; source: "embedded" | "built"; digest: string }
	| { status: "unavailable"; reason: string };

/** Shape of `@server/generated/embedded-executor`. */
export interface EmbeddedExecutor {
	/** $bunfs path of the embedded program. */
	path: string;
	sha256: string;
	goos: GoPlatform["goos"];
	goarch: GoPlatform["goarch"];
	version: string;
}

export interface LocalExecutorDeps {
	compiled?: boolean;
	loadEmbedded?: () => Promise<EmbeddedExecutor | null>;
	/** Repository root of a source checkout. */
	root?: string;
	/** Where cached programs live. */
	cacheDir?: string;
	/** The go binary, or null when Go is not installed. */
	go?: string | null;
	version?: string;
	build?: typeof buildExecutor;
}

const SOURCE_ROOT = resolve(import.meta.dir, "..", "..", "..");

async function defaultLoadEmbedded(): Promise<EmbeddedExecutor | null> {
	try {
		const mod = await import("@server/generated/embedded-executor");
		return mod.embeddedExecutor;
	} catch {
		return null;
	}
}

async function sha256File(path: string): Promise<string> {
	return createHash("sha256")
		.update(await readFile(path))
		.digest("hex");
}

/** Copy the embedded program out (verified), or reuse an earlier verified copy. */
async function extractEmbedded(embedded: EmbeddedExecutor, cacheDir: string): Promise<string> {
	if (!/^[0-9a-f]{64}$/.test(embedded.sha256)) throw new Error("Invalid embedded executor digest");
	const target = join(
		cacheDir,
		`embedded-${embedded.sha256.slice(0, 16)}`,
		executorFileName(embedded),
	);
	if ((await isRegularFile(target)) && (await sha256File(target)) === embedded.sha256)
		return target;
	// Read through Bun's embedded filesystem ($bunfs); copyFile cannot read from it.
	const bytes = await readFile(embedded.path);
	if (createHash("sha256").update(bytes).digest("hex") !== embedded.sha256)
		throw new Error("Embedded executor does not match its digest");
	await mkdir(join(target, ".."), { recursive: true });
	const temporary = `${target}.${process.pid}.tmp`;
	try {
		await writeFile(temporary, bytes, { mode: 0o700 });
		await chmod(temporary, 0o755);
		await rename(temporary, target);
	} finally {
		await rm(temporary, { force: true });
	}
	return target;
}

let inflight: Promise<LocalExecutorBinary> | undefined;

/**
 * The local executor program for this machine. Concurrent callers share one
 * build; injected dependencies (tests) bypass the shared result.
 */
export function resolveLocalExecutorBinary(deps?: LocalExecutorDeps): Promise<LocalExecutorBinary> {
	if (deps) return resolveOnce(deps);
	inflight ??= resolveOnce({}).finally(() => {
		inflight = undefined;
	});
	return inflight;
}

async function resolveOnce(deps: LocalExecutorDeps): Promise<LocalExecutorBinary> {
	const platform = hostGoPlatform();
	if (!platform)
		return {
			status: "unavailable",
			reason: `unsupported platform ${process.platform}/${process.arch}`,
		};
	if (platform.goos === "windows")
		return { status: "unavailable", reason: "the local executor does not support Windows yet" };
	const cacheDir = deps.cacheDir ?? getNarraforkPath("cache", "executor");
	if (deps.compiled ?? isCompiledRuntime()) {
		const embedded = await (deps.loadEmbedded ?? defaultLoadEmbedded)();
		if (!embedded)
			return { status: "unavailable", reason: "this build does not include an executor" };
		if (embedded.goos !== platform.goos || embedded.goarch !== platform.goarch)
			return {
				status: "unavailable",
				reason: `the embedded executor is for ${embedded.goos}/${embedded.goarch}`,
			};
		try {
			const path = await extractEmbedded(embedded, cacheDir);
			return { status: "ready", path, source: "embedded", digest: embedded.sha256 };
		} catch (error) {
			return { status: "unavailable", reason: `embedded executor: ${String(error)}` };
		}
	}
	const root = deps.root ?? SOURCE_ROOT;
	if (!(await isRegularFile(join(root, "remote-executor", "go.mod"))))
		return { status: "unavailable", reason: "executor sources are not present" };
	const go = deps.go === undefined ? Bun.which("go") : deps.go;
	if (!go)
		return {
			status: "unavailable",
			reason: "Go is not installed (needed to build the executor from source)",
		};
	try {
		const digest = await executorSourceDigest(root, platform);
		const version = deps.version ?? `${componentVersions.executor.version}-local`;
		// The version is linked into the program, so it is part of the cache key.
		const path = join(
			cacheDir,
			`${digest.slice(0, 16)}-${platform.goos}-${platform.goarch}-${version}`,
			executorFileName(platform),
		);
		if (!(await isRegularFile(path)))
			await (deps.build ?? buildExecutor)({
				root,
				platform,
				output: path,
				version,
				commit: digest,
				go,
			});
		return { status: "ready", path, source: "built", digest };
	} catch (error) {
		return {
			status: "unavailable",
			reason: String(error instanceof Error ? error.message : error),
		};
	}
}

/**
 * One line for the startup log: whether this process can run a local executor.
 * Cheap and without side effects (no copy, no build). It is also what keeps
 * the embedded program in a compiled build: Bun packages a generated module
 * only when something in the application imports it.
 */
export async function describeLocalExecutorAvailability(
	deps: Pick<LocalExecutorDeps, "compiled" | "loadEmbedded"> = {},
): Promise<string> {
	if (deps.compiled ?? isCompiledRuntime()) {
		const embedded = await (deps.loadEmbedded ?? defaultLoadEmbedded)();
		return embedded
			? `embedded ${embedded.goos}/${embedded.goarch} ${embedded.version} (${embedded.sha256.slice(0, 12)})`
			: "not included in this build";
	}
	return Bun.which("go") ? "built from source on first use" : "unavailable (Go is not installed)";
}
