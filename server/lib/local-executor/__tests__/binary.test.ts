import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLocalExecutorBinary } from "../binary";
import { buildExecutor, executorSourceDigest, hostGoPlatform } from "../build";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "nf-local-exec-"));
	dirs.push(dir);
	return dir;
}

/** A minimal executor source tree. */
async function sourceTree(): Promise<string> {
	const root = await tempDir();
	const base = join(root, "executor");
	await mkdir(join(base, "cmd/narrafork-executor"), { recursive: true });
	await mkdir(join(base, "dist"), { recursive: true });
	await writeFile(join(base, "go.mod"), "module example\n");
	await writeFile(join(base, "cmd/narrafork-executor/main.go"), "package main\nfunc main() {}\n");
	return root;
}

/** A fake `go` that writes "built <n>" to its -o argument (or fails). */
async function fakeGo(dir: string, fail = false): Promise<string> {
	const script = join(dir, "go");
	await writeFile(
		script,
		fail
			? '#!/bin/sh\necho "cannot compile" >&2\nexit 2\n'
			: '#!/bin/sh\nwhile [ "$1" != "-o" ]; do shift; done\nprintf "built %s %s" "$GOOS" "$GOARCH" > "$2"\n',
	);
	await chmod(script, 0o755);
	return script;
}

const platform = hostGoPlatform();
const unixHost = platform !== null && platform.goos !== "windows";

describe("executor source digest", () => {
	test("covers module files, non-test Go sources and embedded scripts, nothing else", async () => {
		const root = await sourceTree();
		const p = { goos: "linux", goarch: "amd64" } as const;
		const base = await executorSourceDigest(root, p);
		expect(await executorSourceDigest(root, p)).toBe(base);
		// Tests, build output and other files do not change the program.
		await writeFile(join(root, "executor/cmd/narrafork-executor/main_test.go"), "package main");
		await writeFile(join(root, "executor/dist/narrafork-executor"), "old build");
		await writeFile(join(root, "executor/README.md"), "docs");
		expect(await executorSourceDigest(root, p)).toBe(base);
		// A source change, or another platform, does.
		expect(await executorSourceDigest(root, { goos: "darwin", goarch: "arm64" })).not.toBe(base);
		// JavaScript in the tree is embedded in the program.
		const script = join(root, "executor/cmd/narrafork-executor/prelude.js");
		await writeFile(script, "1");
		expect(await executorSourceDigest(root, p)).not.toBe(base);
		await rm(script);
		await writeFile(
			join(root, "executor/cmd/narrafork-executor/main.go"),
			"package main\nfunc main() { println() }\n",
		);
		expect(await executorSourceDigest(root, p)).not.toBe(base);
	});
});

describe.if(unixHost)("building the executor", () => {
	test("writes the program atomically with the published flags' platform", async () => {
		const root = await sourceTree();
		const output = join(await tempDir(), "out", "narrafork-executor");
		await buildExecutor({
			root,
			platform: { goos: "linux", goarch: "arm64" },
			output,
			version: "0.9.9-local",
			commit: "abc123",
			go: await fakeGo(root),
		});
		expect(await readFile(output, "utf8")).toBe("built linux arm64");
		expect((await stat(output)).mode & 0o111).not.toBe(0);
	});

	test("keeps the module cache removable without overriding saved GOFLAGS", async () => {
		const root = await sourceTree();
		const script = join(root, "go");
		// Record the arguments and whether GOFLAGS was set for the build.
		await writeFile(
			script,
			'#!/bin/sh\nargs="$*"\nflags=unset\nif env | grep -q "^GOFLAGS="; then flags="$GOFLAGS"; fi\nwhile [ "$1" != "-o" ]; do shift; done\nprintf "%s|%s" "$args" "$flags" > "$2"\n',
		);
		await chmod(script, 0o755);
		const output = join(await tempDir(), "narrafork-executor");
		const saved = process.env.GOFLAGS;
		delete process.env.GOFLAGS;
		try {
			await buildExecutor({
				root,
				platform: { goos: "linux", goarch: "amd64" },
				output,
				version: "0.9.9-local",
				commit: "abc123",
				go: script,
			});
		} finally {
			if (saved !== undefined) process.env.GOFLAGS = saved;
		}
		const [args, goflags] = (await readFile(output, "utf8")).split("|");
		expect(args?.split(" ")).toContain("-modcacherw");
		// Unset, so Go still applies flags saved with `go env -w`.
		expect(goflags).toBe("unset");
	});

	test("a failed build reports the compiler's output and leaves nothing behind", async () => {
		const root = await sourceTree();
		const output = join(await tempDir(), "narrafork-executor");
		const build = buildExecutor({
			root,
			platform: { goos: "linux", goarch: "amd64" },
			output,
			version: "0.9.9-local",
			commit: "abc123",
			go: await fakeGo(root, true),
		});
		await expect(build).rejects.toThrow(/exit 2.*cannot compile/);
		expect(await stat(output).catch(() => null)).toBeNull();
	});
});

describe.if(unixHost)("resolving the local executor", () => {
	test("from source: builds once per source digest, then reuses the build", async () => {
		const root = await sourceTree();
		const cacheDir = await tempDir();
		let builds = 0;
		const go = await fakeGo(root);
		const build: typeof buildExecutor = async (options) => {
			builds++;
			await buildExecutor(options);
		};
		const first = await resolveLocalExecutorBinary({ compiled: false, root, cacheDir, go, build });
		const second = await resolveLocalExecutorBinary({ compiled: false, root, cacheDir, go, build });
		expect(first.status).toBe("ready");
		expect(second).toEqual(first);
		expect(builds).toBe(1);
		await writeFile(
			join(root, "executor/cmd/narrafork-executor/main.go"),
			"package main\nfunc main() { println() }\n",
		);
		const changed = await resolveLocalExecutorBinary({
			compiled: false,
			root,
			cacheDir,
			go,
			build,
		});
		expect(builds).toBe(2);
		expect(changed.status === "ready" && changed.path).not.toBe(
			first.status === "ready" && first.path,
		);
	});

	test("a version change alone builds again: the version is linked into the program", async () => {
		const root = await sourceTree();
		const cacheDir = await tempDir();
		let builds = 0;
		const go = await fakeGo(root);
		const build: typeof buildExecutor = async (options) => {
			builds++;
			await buildExecutor(options);
		};
		const base = { compiled: false, root, cacheDir, go, build } as const;
		await resolveLocalExecutorBinary({ ...base, version: "0.9.9-local" });
		await resolveLocalExecutorBinary({ ...base, version: "0.9.9-local" });
		const bumped = await resolveLocalExecutorBinary({ ...base, version: "0.9.10-local" });
		expect(builds).toBe(2);
		expect(bumped.status === "ready" && bumped.path).toContain("0.9.10-local");
	});

	test("from source without Go or without sources it is unavailable, with the reason", async () => {
		const root = await sourceTree();
		expect(
			await resolveLocalExecutorBinary({
				compiled: false,
				root,
				cacheDir: await tempDir(),
				go: null,
			}),
		).toEqual({ status: "unavailable", reason: expect.stringContaining("Go is not installed") });
		expect(
			await resolveLocalExecutorBinary({ compiled: false, root: await tempDir(), go: "go" }),
		).toEqual({ status: "unavailable", reason: "executor sources are not present" });
	});

	test("compiled: the embedded program is copied out, verified and reused", async () => {
		if (!platform) throw new Error("unsupported host");
		const dir = await tempDir();
		const program = join(dir, "embedded");
		await writeFile(program, "embedded program");
		const sha256 = createHash("sha256").update("embedded program").digest("hex");
		const embedded = { path: program, sha256, ...platform, version: "0.9.9" };
		const cacheDir = await tempDir();
		const first = await resolveLocalExecutorBinary({
			compiled: true,
			cacheDir,
			loadEmbedded: async () => embedded,
		});
		if (first.status !== "ready") throw new Error(first.reason);
		expect(first.source).toBe("embedded");
		expect(await readFile(first.path, "utf8")).toBe("embedded program");
		// A tampered copy is replaced from the embedded program.
		await writeFile(first.path, "tampered");
		const again = await resolveLocalExecutorBinary({
			compiled: true,
			cacheDir,
			loadEmbedded: async () => embedded,
		});
		expect(again).toEqual(first);
		expect(await readFile(first.path, "utf8")).toBe("embedded program");
	});

	test("compiled: none embedded, a wrong digest or another platform is unavailable", async () => {
		if (!platform) throw new Error("unsupported host");
		const cacheDir = await tempDir();
		expect(
			await resolveLocalExecutorBinary({
				compiled: true,
				cacheDir,
				loadEmbedded: async () => null,
			}),
		).toEqual({ status: "unavailable", reason: "this build does not include an executor" });
		const program = join(cacheDir, "embedded");
		await writeFile(program, "embedded program");
		const wrong = await resolveLocalExecutorBinary({
			compiled: true,
			cacheDir,
			loadEmbedded: async () => ({
				path: program,
				sha256: "0".repeat(64),
				...platform,
				version: "x",
			}),
		});
		expect(wrong).toEqual({
			status: "unavailable",
			reason: expect.stringContaining("does not match"),
		});
		const other = await resolveLocalExecutorBinary({
			compiled: true,
			cacheDir,
			loadEmbedded: async () => ({
				path: program,
				sha256: "0".repeat(64),
				goos: platform.goos === "linux" ? "darwin" : "linux",
				goarch: platform.goarch,
				version: "x",
			}),
		});
		expect(other).toEqual({
			status: "unavailable",
			reason: expect.stringContaining("embedded executor is for"),
		});
	});
});
