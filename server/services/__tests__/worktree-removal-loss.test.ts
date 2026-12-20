import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs, { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanGitEnv, GIT_NO_EXEC_CONFIG, gitConfigEnv } from "../../lib/git-exec-hardening";
import { safeSpawn, type SafeSpawnResult } from "../../lib/spawn";
import { auditWorktreeRemovalLoss, type WorktreeLossGitRunner } from "../worktree-removal-loss";

let root: string;
let checkout: string;
const signal = () => new AbortController().signal;

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "nf-removal-loss-")));
	checkout = join(root, "checkout");
});

afterEach(async () => {
	await rm(root, { force: true, recursive: true });
});

function gitEnv() {
	return {
		...cleanGitEnv(),
		...gitConfigEnv(GIT_NO_EXEC_CONFIG),
		HOME: root,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: join(root, "unused"),
	};
}

const run: WorktreeLossGitRunner = (args, signal, stdoutStream) =>
	safeSpawn({
		cmd: ["git", "-C", checkout, ...args],
		env: gitEnv(),
		signal,
		stdoutStream,
		timeout: 10_000,
		maxOutputBytes: 128 * 1024,
		killProcessTree: true,
	});

async function git(...args: string[]) {
	const result = await run(args, signal());
	if (result.exitCode !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
}

async function commit() {
	await git("-c", "user.name=F", "-c", "user.email=f@e.test", "commit", "-m", "fixture");
}

const audit = (trusted?: ReadonlySet<string>) =>
	auditWorktreeRemovalLoss(checkout, signal(), run, trusted);

describe("worktree removal loss in a real linked checkout", () => {
	beforeEach(async () => {
		checkout = join(root, "main");
		await mkdir(checkout);
		await git("init", "-q", "-b", "main");
		await writeFile(
			join(checkout, ".gitignore"),
			".env*\n.narrafork/\nignored/\ndist/\nnode_modules/\n",
		);
		for (const file of ["a", "b", "c"]) await writeFile(join(checkout, file), "base\n");
		await git("add", ".");
		await commit();
		await git("worktree", "add", "-b", "feature", join(root, "checkout"));
		checkout = join(root, "checkout");
	});

	test("empty managed directories are harmless; ignore rules, cache names and sensitive exemptions are not", async () => {
		for (const path of [".narrafork/attachments", "node_modules/pkg", "dist", "ignored"])
			await mkdir(join(checkout, path), { recursive: true });
		const clean = await audit();
		expect(clean).toMatchObject({
			dirtyFileCount: 0,
			dirtyExact: true,
			ignoredFileCount: 0,
			hiddenFileCount: 0,
			submodules: false,
		});
		expect(clean.lossDigest).toMatch(/^[a-f0-9]{64}$/);
		const sensitive = [
			".env.local",
			"ignored/app.sqlite3-wal",
			".narrafork/attachments/local.png",
			"node_modules/pkg/state.db",
		];
		const outputs = ["dist/build.js", "dist/build.css"];
		for (const path of [...sensitive, ...outputs]) await writeFile(join(checkout, path), "private");
		expect(await git("status", "--porcelain")).toBe("");
		expect(await audit()).toMatchObject({ dirtyFileCount: 0, ignoredFileCount: 6 });
		const grants = new Set([...sensitive, "dist/", "dist/*", outputs[0]]);
		const trusted = await audit(grants);
		expect(trusted.ignoredFileCount).toBe(5);
		expect(trusted.ignoredSamples.sort()).toEqual([...sensitive, outputs[1]].sort());
		expect(JSON.stringify(trusted)).not.toContain("private");
		grants.delete(outputs[0]);
		grants.add(outputs[1]);
		const changed = await audit(grants);
		expect(changed.ignoredFileCount).toBe(trusted.ignoredFileCount);
		expect(changed.lossDigest).not.toBe(trusted.lossDigest);
	});

	test("assume-unchanged and skip-worktree are separate risks even with an empty status", async () => {
		await git("update-index", "--assume-unchanged", "a");
		await git("update-index", "--skip-worktree", "b");
		for (const file of ["a", "b"]) await writeFile(join(checkout, file), "secret edit\n");
		expect(await git("status", "--porcelain")).toBe("");
		expect(await audit()).toMatchObject({
			dirtyFileCount: 0,
			ignoredFileCount: 0,
			hiddenFileCount: 2,
		});
	});

	test("same-length overwrites invalidate consent with identical Git status, including ignored and hidden files", async () => {
		await git("update-index", "--assume-unchanged", "a");
		await git("update-index", "--skip-worktree", "b");
		const files = [".env.local", "untracked", "a", "b", "c"];
		for (const name of files) {
			const path = join(checkout, name);
			await writeFile(path, "first");
			// Also deterministic on filesystems with coarse timestamps.
			await fs.utimes(path, 1_700_000_000, 1_700_000_000);
		}
		const status = () => git("status", "--porcelain=v1", "-z", "-uall", "--ignored=traditional");
		const initial = await status();
		let before = await audit();
		expect(before).toMatchObject({ dirtyFileCount: 2, hiddenFileCount: 2, ignoredFileCount: 1 });
		for (const name of files) {
			await writeFile(join(checkout, name), "other");
			expect(await status()).toBe(initial);
			const next = await audit();
			expect(next.lossDigest).not.toBe(before.lossDigest);
			expect({ ...next, lossDigest: before.lossDigest }).toEqual(before);
			before = next;
		}
		expect(await audit()).toEqual(before);
	});

	test("rename source and explicit deletions are not missing version failures", async () => {
		await git("mv", "a", "renamed");
		await rm(join(checkout, "b"));
		await git("rm", "c");
		const changes = await audit();
		expect(changes.dirtyFileCount).toBe(3);
		expect(await audit()).toEqual(changes);
	});

	test("counts a rename once, and binds equal counts to paths and statuses including unsampled ignored entries", async () => {
		await git("mv", "a", "renamed");
		await writeFile(join(checkout, "b"), "edited\n");
		await mkdir(join(checkout, "ignored"));
		for (let i = 0; i < 6; i++) await writeFile(join(checkout, "ignored", `file${i}`), "local");
		const before = await audit();
		expect(before).toMatchObject({ dirtyFileCount: 2, ignoredFileCount: 6 });
		expect(before.ignoredSamples).toHaveLength(5);
		expect((await audit()).lossDigest).toBe(before.lossDigest);
		await rename(join(checkout, "ignored/file5"), join(checkout, "ignored/file6"));
		const swapped = await audit();
		expect(swapped.ignoredSamples).toEqual(before.ignoredSamples);
		expect(swapped.lossDigest).not.toBe(before.lossDigest);
		await git("add", "b");
		const staged = await audit();
		expect(staged.dirtyFileCount).toBe(before.dirtyFileCount);
		expect(staged.lossDigest).not.toBe(swapped.lossDigest);
		await git("mv", "renamed", "different");
		expect((await audit()).lossDigest).not.toBe(staged.lossDigest);
	});

	test("gitlinks without .gitmodules are inspected, including an unreported nonempty checkout", async () => {
		const head = await git("rev-parse", "HEAD");
		await git("update-index", "--add", "--cacheinfo", `160000,${head},sub`);
		await commit();
		await mkdir(join(checkout, "sub"));
		expect((await audit()).submodules).toBe(false);
		await writeFile(join(checkout, "sub", "ignored-local-file"), "secret");
		expect((await audit()).submodules).toBe(true);
	});
});

const ok = { exitCode: 0, stdout: "", stderr: "" };
const normal = `H 100644 ${"a".repeat(40)} 0\ta\0`;

/** Inject the same streamed protocol as safeSpawn, never a buffered stdout stand-in. */
function fixture(index: string, status: string, chunkBytes?: number): WorktreeLossGitRunner {
	return async ([command], _, stream) => {
		if (command === "rev-parse") return { ...ok, stdout: `${join(root, ".git")}\n` };
		if (!stream) throw new Error("Expected bounded stdout stream");
		const data = Buffer.from(command === "ls-files" ? index : status);
		for (let i = 0; i < data.length; i += chunkBytes ?? data.length)
			await stream.onChunk(data.subarray(i, i + (chunkBytes ?? data.length)));
		return ok;
	};
}

describe("streamed evidence", () => {
	beforeEach(async () => {
		await mkdir(checkout);
	});
	test("NUL framing is independent of UTF-8 boundaries, newlines and rename source prefixes", async () => {
		const long = `${"x".repeat(150)}/${"y".repeat(150)}`;
		const name = process.platform === "win32" ? "new-file" : "new\nfile";
		const nested = process.platform === "win32" ? "资料/私密-档案" : "资料/私密\n档案";
		await mkdir(join(checkout, "资料"));
		await mkdir(join(checkout, "x".repeat(150)));
		for (const path of [name, nested, long]) await writeFile(join(checkout, path), "version");
		const status = `R  ${name}\0!! old\0!! ${nested}\0!! ${long}\0`;
		const oneByte = await auditWorktreeRemovalLoss(checkout, signal(), fixture(normal, status, 1));
		expect(oneByte).toEqual(
			await auditWorktreeRemovalLoss(checkout, signal(), fixture(normal, status)),
		);
		expect(oneByte).toMatchObject({ dirtyFileCount: 1, ignoredFileCount: 2 });
		expect(oneByte.ignoredSamples[0]).toContain("资料/私密");
		expect(oneByte.ignoredSamples[0]).not.toContain("\n");
		expect(oneByte.ignoredSamples[1]).toHaveLength(256);
	});

	test("only explicitly trusted outputs are disposable; credentials stay protected even if listed", async () => {
		const trusted = new Set(["bundle.js", "deps/.ssh/id_ed25519", "credentials.json"]);
		await mkdir(join(checkout, "deps/.ssh"), { recursive: true });
		for (const path of trusted) await writeFile(join(checkout, path), "version");
		const inspect = (status: string) =>
			auditWorktreeRemovalLoss(checkout, signal(), fixture(normal, status), trusted);
		expect((await inspect("!! bundle.js\0")).ignoredFileCount).toBe(0);
		expect((await inspect("!! deps/.ssh/id_ed25519\0!! credentials.json\0")).ignoredFileCount).toBe(
			2,
		);
	});

	test("skip-worktree encodes absence, never treating it as a missing unflagged file", async () => {
		for (const flag of ["S", "s"]) {
			const inspect = () =>
				auditWorktreeRemovalLoss(checkout, signal(), fixture(normal.replace(/^H/, flag), ""));
			const absent = await inspect();
			expect(absent.hiddenFileCount).toBe(1);
			expect(await inspect()).toEqual(absent);
			await writeFile(join(checkout, "a"), "restored");
			const present = await inspect();
			expect(present.hiddenFileCount).toBe(1);
			expect(present.lossDigest).not.toBe(absent.lossDigest);
			await rm(join(checkout, "a"));
		}
	});
	test("an inaccessible skip-worktree path is not proof of sparse absence", async () => {
		const original = fs.lstat;
		const denied = Object.assign(new Error("access denied"), { code: "EACCES" });
		const mock = spyOn(fs, "lstat").mockImplementation((async (
			...args: Parameters<typeof fs.lstat>
		) => {
			if (typeof args[0] === "string" && args[0].endsWith(join("/", "a"))) throw denied;
			return original(...args);
		}) as typeof fs.lstat);
		try {
			const result = await auditWorktreeRemovalLoss(
				checkout,
				signal(),
				fixture(normal.replace(/^H/, "S"), ""),
			).catch((error: unknown) => error);
			expect(result).toBe(denied);
		} finally {
			mock.mockRestore();
		}
	});
	test("missing version evidence is never clean, even for an exact trusted name", async () => {
		for (const [index, status] of [
			[normal, "!! bundle.js\0"],
			[normal, "?? missing\0"],
			[normal, " M a\0"],
			[normal.replace(/^H/, "h"), ""],
		]) {
			await expect(
				auditWorktreeRemovalLoss(
					checkout,
					signal(),
					fixture(index, status),
					new Set(["bundle.js"]),
				),
			).rejects.toThrow("Cannot verify discarded file");
		}
		await mkdir(join(checkout, "bundle.js"));
		await expect(
			auditWorktreeRemovalLoss(
				checkout,
				signal(),
				fixture(normal, "!! bundle.js/\0"),
				new Set(["bundle.js"]),
			),
		).rejects.toThrow("Cannot verify discarded file");
	});

	test("a directory link cannot redirect a trusted artifact outside the checkout", async () => {
		const outside = join(root, "outside");
		await mkdir(outside);
		await writeFile(join(outside, "bundle.js"), "user data");
		await symlink(
			outside,
			join(checkout, "dist"),
			process.platform === "win32" ? "junction" : "dir",
		);
		await expect(
			auditWorktreeRemovalLoss(
				checkout,
				signal(),
				fixture(normal, "!! dist/bundle.js\0"),
				new Set(["dist/bundle.js"]),
			),
		).rejects.toThrow();
	});

	test.skipIf(process.platform === "win32")(
		"link versions do not follow targets or inherit trusted-file exemptions",
		async () => {
			const outside = join(root, "outside");
			await writeFile(outside, "user data");
			await symlink(outside, join(checkout, "bundle.js"));
			const inspect = () =>
				auditWorktreeRemovalLoss(
					checkout,
					signal(),
					fixture(normal, "!! bundle.js\0"),
					new Set(["bundle.js"]),
				);
			const original = await inspect();
			expect(original.ignoredFileCount).toBe(1);
			await rm(outside);
			expect(await inspect()).toEqual(original);
		},
	);

	test.skipIf(process.platform !== "linux")(
		"rejects even same-device bind mounts before asking Git to walk a directory",
		async () => {
			const path = join(root, "mountinfo");
			const target = `${checkout}/nested mount`.replaceAll(" ", "\\040");
			await writeFile(
				path,
				`1 0 8:1 / / rw - ext4 /dev/test rw\n2 1 8:1 /data ${target} rw - ext4 /dev/test rw\n`,
			);
			const original = fs.open;
			const mock = spyOn(fs, "open").mockImplementation(((file, flags) =>
				original(file === "/proc/self/mountinfo" ? path : file, flags)) as typeof fs.open);
			let reads = 0;
			try {
				await expect(
					auditWorktreeRemovalLoss(checkout, signal(), async () => {
						reads++;
						return ok;
					}),
				).rejects.toThrow("nested mount");
				expect(reads).toBe(0);
			} finally {
				mock.mockRestore();
			}
		},
	);

	test("version reads are backpressured and reject incomplete metadata and device changes", async () => {
		await writeFile(join(checkout, "bundle.js"), "data");
		const original = fs.lstat;
		let active = 0;
		let peak = 0;
		let fault: "dev" | "mtimeNs" | undefined;
		const mock = spyOn(fs, "lstat").mockImplementation((async (
			...args: Parameters<typeof fs.lstat>
		) => {
			peak = Math.max(peak, ++active);
			try {
				const info = await original(...args);
				if (fault && info?.isFile())
					Object.defineProperty(info, fault, { value: fault === "dev" ? -1n : undefined });
				return info;
			} finally {
				active--;
			}
		}) as typeof fs.lstat);
		const inspect = () =>
			auditWorktreeRemovalLoss(checkout, signal(), fixture(normal, "!! bundle.js\0".repeat(256)));
		try {
			expect((await inspect()).ignoredFileCount).toBe(256);
			expect(peak).toBeGreaterThan(1);
			expect(peak).toBeLessThanOrEqual(32);
			fault = "dev";
			await expect(inspect()).rejects.toThrow("Cannot verify discarded file");
			fault = "mtimeNs";
			await expect(inspect()).rejects.toThrow("Missing discarded file version");
		} finally {
			mock.mockRestore();
		}
	});

	test("large ordinary streams consume one shared byte budget and retain only a bounded summary", async () => {
		await mkdir(join(checkout, "ignored"));
		await writeFile(join(checkout, "ignored/unreviewed-output"), "version");
		const index = normal.repeat(10_000);
		const status = "!! ignored/unreviewed-output\0".repeat(20_000);
		const read = fixture(index, status, 32768);
		const result = await auditWorktreeRemovalLoss(checkout, signal(), (args, probe, stream) => {
			if (stream)
				expect(stream.maxBytes).toBe(128 * 1024 * 1024 - (args[0] === "status" ? index.length : 0));
			return read(args, probe, stream);
		});
		expect(result.ignoredFileCount).toBe(20_000);
		expect(result.ignoredSamples).toHaveLength(5);
		expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(256 * 1024);
	});

	test("missing records, malformed framing and bounded gitlink overflow reject rather than report clean", async () => {
		for (const [index, status] of [
			[normal.slice(0, -1), ""],
			["invalid\0", ""],
			[normal, "!! ignored"],
			[normal, "!! ../private\0"],
			[normal, "!! /elsewhere\0"],
			[normal.replace("100644", "160000").replace("a\0", "../nested\0"), ""],
			[normal, "R  new\0"],
			[normal, "!x bad\0"],
			[normal, "\0"],
			[normal, "x".repeat(8193)],
			[normal.replace("100644", "160000").repeat(129), ""],
			[
				normal
					.replace("100644", "160000")
					.replace("a\0", `${"a".repeat(4096)}\0`)
					.repeat(64),
				"",
			],
		])
			await expect(
				auditWorktreeRemovalLoss(checkout, signal(), fixture(index, status)),
			).rejects.toThrow();
	});

	test("timeout, truncated stdout or stderr, unreadable directories and unstreamed output all invalidate evidence", async () => {
		const failures: Partial<SafeSpawnResult>[] = [
			{ terminationReason: "timeout" },
			{ terminationReason: "output-limit" },
			{ exitCode: 143 },
			{ stdoutTruncated: true },
			{ stderrTruncated: true },
			{ stderr: "warning: could not open directory: Permission denied" },
			{ stdout: normal },
		];
		for (const failure of failures) {
			const failed: WorktreeLossGitRunner = async () => ({ ...ok, ...failure });
			await expect(auditWorktreeRemovalLoss(checkout, signal(), failed)).rejects.toThrow();
		}
	});

	test("the ten-second deadline aborts even a reader that does not settle", async () => {
		const timer = spyOn(globalThis, "setTimeout");
		try {
			let child: AbortSignal | undefined;
			const pending = auditWorktreeRemovalLoss(checkout, signal(), (_, probe) => {
				child = probe;
				const expire = timer.mock.calls.find(([, ms]) => ms === 10_000)?.[0];
				if (typeof expire !== "function") throw new Error("Missing audit timer");
				expire();
				return new Promise(() => {});
			});
			await expect(pending).rejects.toThrow("timed out");
			expect(child?.aborted).toBe(true);
		} finally {
			timer.mockRestore();
		}
	});

	test("cancellation is forwarded to the reader and releases a caller even if a probe hangs", async () => {
		const controller = new AbortController();
		let calls = 0;
		let child: AbortSignal | undefined;
		const started = Promise.withResolvers<void>();
		const stuck: WorktreeLossGitRunner = (_, probe) => {
			calls++;
			child = probe;
			started.resolve();
			return new Promise(() => {});
		};
		const pending = auditWorktreeRemovalLoss(checkout, controller.signal, stuck);
		await started.promise;
		controller.abort(new Error("cancelled by user"));
		await expect(pending).rejects.toThrow("cancelled by user");
		expect(child?.aborted).toBe(true);
		await expect(auditWorktreeRemovalLoss(checkout, controller.signal, stuck)).rejects.toThrow(
			"cancelled by user",
		);
		expect(calls).toBe(1);
	});
});
