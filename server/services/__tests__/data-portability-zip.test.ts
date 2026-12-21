import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { lstat, readdir, symlink, truncate, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MAX_IMPORT_BYTES, MAX_SNAPSHOT_UNCOMPRESSED_BYTES } from "@shared/storage-transfer";
import { MAX_BUNDLE_BYTES } from "../../lib/credential-transfer/bundle";
import { readZipArchive, readZipEntry } from "../../lib/zip-archive";
import { createExportZip } from "../data-export-zip";
import {
	EXPORT_ZIP_JOB,
	EXPORT_ZIP_NAME,
	MAX_SMALL_ENTRY_BYTES,
	SEALED_KEYS_ENTRY,
} from "../data-export-zip-protocol";

const counts = { sessions: 3, requests: 2, providers: 1 };
const data = {
	snapshot: false,
	providers: JSON.stringify({ customApiProviders: [{ apiKey: "", name: "例子" }] }),
	sealedKeys: "synthetic-sealed-keys",
	manifest: JSON.stringify({ version: 3, counts }),
	counts,
};
const realSpawn = Bun.spawn;
const dirs: string[] = [];
async function prepare(snapshotPath: string) {
	dirs.push(dirname(dirname(snapshotPath)));
	return data;
}

afterEach(() => {
	mock.restore();
	for (const dir of dirs.splice(0)) expect(existsSync(dir)).toBe(false);
});

describe("isolated export ZIP writer", () => {
	test("source dispatch packs only the fixed entries, with private permissions and no parent compression", async () => {
		const original = process.env.GOMAXPROCS;
		const inline = spyOn(Bun.Archive, "write");
		const result = await createExportZip(async (path) => {
			await prepare(path);
			await writeFile(path, "synthetic snapshot");
			await writeFile(join(dirname(path), "not-for-export"), "ignored");
			return { ...data, snapshot: true };
		});
		try {
			expect(inline).not.toHaveBeenCalled();
			expect(process.env.GOMAXPROCS).toBe(original);
			expect(await readdir(dirs[0])).toEqual([EXPORT_ZIP_NAME]);
			if (process.platform !== "win32") {
				expect((await lstat(dirs[0])).mode & 0o777).toBe(0o700);
				expect((await lstat(result.zipPath)).mode & 0o777).toBe(0o600);
			}
			const { entries } = await readZipArchive(result.zipPath);
			expect(entries).toHaveLength(4);
			expect(entries.every((entry) => entry.unixMode === 0o600)).toBe(true);
			for (const [name, expected] of Object.entries({
				"snapshot.db": "synthetic snapshot",
				"manifest.json": data.manifest,
				"providers.json": data.providers,
				[SEALED_KEYS_ENTRY]: data.sealedKeys,
			})) {
				const entry = await readZipEntry(result.zipPath, name, 1024);
				expect(Buffer.from(entry.bytes).toString()).toBe(expected);
			}
		} finally {
			await result.cleanup();
		}
	});

	test("rejects oversized metadata and sealed credentials before starting compression", async () => {
		const spawn = spyOn(Bun, "spawn");
		for (const extra of [
			{ providers: "x".repeat(MAX_SMALL_ENTRY_BYTES + 1) },
			{ sealedKeys: "x".repeat(MAX_BUNDLE_BYTES + 1) },
		]) {
			await expect(
				createExportZip(async (path) => ({ ...(await prepare(path)), ...extra })),
			).rejects.toThrow("size limit");
		}
		expect(spawn).not.toHaveBeenCalled();
	});

	test("passes a fresh path to Archive.write and never overwrites a late destination", async () => {
		const worker = new URL("../data-export-zip-worker.ts", import.meta.url).href;
		spyOn(Bun, "spawn").mockImplementationOnce(
			(_command, options?: Parameters<typeof Bun.spawn>[1]) => {
				const target = join(dirs[0], EXPORT_ZIP_NAME);
				const code = `import {lstatSync, writeFileSync} from "node:fs";
				const write = Bun.Archive.write.bind(Bun.Archive);
				Bun.Archive.write = async (path, ...args) => {
					if (lstatSync(path, {throwIfNoEntry:false})) throw new Error("destination was precreated");
					if (path === ${JSON.stringify(target)}) throw new Error("cannot write the public target directly");
					writeFileSync(${JSON.stringify(target)}, "occupied", { flag: "wx" });
					await write(path, ...args);
				};
				await import(${JSON.stringify(worker)});`;
				return realSpawn([process.execPath, "-e", code], options as never) as ReturnType<
					typeof Bun.spawn
				>;
			},
		);
		await expect(createExportZip(prepare)).rejects.toThrow("EEXIST");
	});

	test("rejects an existing ZIP rather than copying over it", async () => {
		await expect(
			createExportZip(async (path) => {
				await prepare(path);
				await writeFile(join(dirs[0], EXPORT_ZIP_NAME), "occupied");
				return data;
			}),
		).rejects.toThrow("Export ZIP target already exists");
	});

	test.skipIf(process.platform === "win32")(
		"rejects linked inputs, dangling or live output links and oversized sparse snapshots",
		async () => {
			for (const fault of ["symlink", "output", "dangling", "oversize"]) {
				const output = fault === "output" || fault === "dangling";
				const result = createExportZip(async (path) => {
					await prepare(path);
					if (fault === "symlink") await symlink("providers.json", path);
					else if (output)
						await symlink(
							fault === "output" ? "input/providers.json" : "absent",
							join(dirs.at(-1)!, EXPORT_ZIP_NAME),
						);
					else {
						await writeFile(path, "");
						await truncate(path, MAX_SNAPSHOT_UNCOMPRESSED_BYTES + 1);
					}
					return { ...data, snapshot: !output };
				});
				await expect(result).rejects.toThrow(
					output
						? "Export ZIP target already exists"
						: /Unsafe export ZIP input|Invalid export ZIP input size/,
				);
			}
		},
	);

	test("rejects unsafe paths and a wrongly configured worker rather than running inline", async () => {
		const inline = spyOn(Bun.Archive, "write");
		const spawn = spyOn(Bun, "spawn").mockImplementation(
			(command, options?: Parameters<typeof Bun.spawn>[1]) => {
				const env = { ...options?.env };
				if (dirs.length === 1)
					env[EXPORT_ZIP_JOB] = JSON.stringify({
						directory: "../other",
						snapshot: false,
						sealed: false,
					});
				else env.GOMAXPROCS = "8";
				return realSpawn(command as string[], { ...options, env } as never) as ReturnType<
					typeof Bun.spawn
				>;
			},
		);
		await expect(createExportZip(prepare)).rejects.toThrow("Invalid export ZIP request");
		await expect(createExportZip(prepare)).rejects.toThrow("exit 1");
		expect(spawn).toHaveBeenCalledTimes(2);
		expect(inline).not.toHaveBeenCalled();
	});

	test("startup failure, missing report, crash and hung process leave no files or live children", async () => {
		const inline = spyOn(Bun.Archive, "write");
		const children: ReturnType<typeof Bun.spawn>[] = [];
		const scripts = [
			"process.exit(0)",
			"process.send('ok');process.kill(process.pid, 'SIGKILL')",
			"await Bun.sleep(60000)",
		];
		spyOn(Bun, "spawn").mockImplementation(
			(_command, options?: Parameters<typeof Bun.spawn>[1]) => {
				if (dirs.length === 1) throw new Error("spawn denied");
				const proc = realSpawn(
					[process.execPath, "-e", scripts.shift()!],
					options as never,
				) as ReturnType<typeof Bun.spawn>;
				children.push(proc);
				return proc;
			},
		);
		await expect(createExportZip(prepare)).rejects.toThrow("spawn denied");
		await expect(createExportZip(prepare)).rejects.toThrow("no report");
		await expect(createExportZip(prepare)).rejects.toThrow("Export ZIP failed");
		await expect(createExportZip(prepare, { timeoutMs: 100 })).rejects.toThrow("timed out");
		expect(children).toHaveLength(3);
		for (const child of children)
			expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
		expect(inline).not.toHaveBeenCalled();
	});

	test.skipIf(process.platform === "win32")(
		"rejects oversized output even if a child reports success",
		async () => {
			spyOn(Bun, "spawn").mockImplementationOnce(
				(_command, options?: Parameters<typeof Bun.spawn>[1]) => {
					const path = join(dirs[0], EXPORT_ZIP_NAME);
					const code = `import {truncate} from "node:fs/promises";
				await Bun.write(${JSON.stringify(path)}, "fake");
				await truncate(${JSON.stringify(path)}, ${MAX_IMPORT_BYTES + 1});
				process.send("ok"); process.exit(0);`;
					return realSpawn([process.execPath, "-e", code], options as never) as ReturnType<
						typeof Bun.spawn
					>;
				},
			);
			await expect(createExportZip(prepare)).rejects.toThrow("Invalid export ZIP output");
		},
	);

	test("losing the private parent channel retires the worker and its staging area", async () => {
		const remaining = Promise.withResolvers<boolean>();
		spyOn(Bun, "spawn").mockImplementationOnce(
			(command, options?: Parameters<typeof Bun.spawn>[1]) => {
				const proc = realSpawn(command as string[], options as never) as ReturnType<
					typeof Bun.spawn
				>;
				void proc.exited.then(() => remaining.resolve(existsSync(dirs[0])));
				proc.disconnect();
				return proc;
			},
		);
		await expect(createExportZip(prepare, { timeoutMs: 3000 })).rejects.toThrow(
			"Export ZIP failed",
		);
		expect(await remaining.promise).toBe(false);
	});

	test("queue bounds staging, cancels waiters and does not reuse a slot before exit", async () => {
		const active = new AbortController();
		const waiting = new AbortController();
		const started = Promise.withResolvers<void>();
		const killed = Promise.withResolvers<void>();
		const exited = Promise.withResolvers<number>();
		spyOn(Bun, "spawn").mockImplementationOnce(() => {
			started.resolve();
			return {
				exited: exited.promise,
				kill() {
					// Simulate a broken IPC channel that never reports disconnection.
					killed.resolve();
				},
			} as unknown as ReturnType<typeof Bun.spawn>;
		});
		const running = createExportZip(prepare, { signal: active.signal });
		await started.promise;
		const queued = createExportZip(prepare, { signal: waiting.signal });
		const next = createExportZip(prepare);
		try {
			await expect(createExportZip(prepare)).rejects.toMatchObject({ code: "TASK_QUEUE_FULL" });
			waiting.abort(new Error("cancel queued"));
			await expect(queued).rejects.toThrow("cancel queued");
			active.abort(new Error("cancel active"));
			await killed.promise;
			expect(dirs).toHaveLength(1);
			expect(existsSync(dirs[0])).toBe(true);
		} finally {
			exited.resolve(137);
		}
		await expect(running).rejects.toThrow("cancel active");
		const output = await next;
		await output.cleanup();
		expect(dirs).toHaveLength(2);
	});
});
