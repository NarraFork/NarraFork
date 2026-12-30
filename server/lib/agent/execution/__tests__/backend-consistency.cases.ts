/**
 * Implementation-agnostic cases for an ExecutionBackend (design §7.1).
 *
 * The same cases run against every implementation of a capability, so the in-process
 * TypeScript path and the executor cannot drift apart while both exist:
 *   - LocalBackend:            backend-consistency.local.test.ts (main CI)
 *   - local ExecutorBackend:   backend-consistency.executor.integration.ts (executor
 *                              workflow, real executor built from source)
 *
 * Only behaviour the tools rely on is asserted here. Where the two implementations
 * differ, the case says so and asserts only what they share. Known differences:
 *   - kill: LocalBackend resolves `exited`; ExecutorBackend rejects it (RPC aborted).
 *   - conditionalWriteFileBytes exists only on ExecutorBackend, so it has no case yet.
 *   - shell on Windows: the executor always runs PowerShell; LocalBackend picks a shell
 *     (Git Bash when it finds one), so the same command string can mean different things.
 * Commands come in two dialects: the executor runs foreground commands in PowerShell on
 * Windows and in the user's POSIX shell elsewhere, so the cases pick by `shell`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import type { ExecHandle, ExecutionBackend } from "../backend";

export interface BackendConsistencyOptions {
	/** Per-test timeout; the executor path needs more for its first round trips. */
	timeoutMs?: number;
	/** The shell the backend runs foreground commands in. */
	shell?: "posix" | "powershell";
}

const COMMANDS = {
	posix: {
		outputAndExit: "echo consistency-out; echo consistency-err 1>&2; exit 3",
		envAndCwd: 'echo "value=$NF_CONSISTENCY"; ls',
		// Writes survived.txt only if it outlives the kill.
		longRunning: "echo started; sleep 2; echo survived > survived.txt",
	},
	powershell: {
		outputAndExit:
			"Write-Output consistency-out; [Console]::Error.WriteLine('consistency-err'); exit 3",
		envAndCwd: 'Write-Output "value=$env:NF_CONSISTENCY"; Get-ChildItem -Name',
		longRunning: "Write-Output started; Start-Sleep -Seconds 2; Set-Content survived.txt survived",
	},
} as const;

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);

async function collect(handle: ExecHandle): Promise<{ code: number | null; output: string }> {
	let output = "";
	const decoder = new TextDecoder();
	handle.onData((chunk) => {
		output += decoder.decode(chunk, { stream: true });
	});
	const code = await handle.exited;
	await handle.whenSettled?.catch(() => undefined);
	await handle.afterTerminalCommitted?.();
	return { code, output: output + decoder.decode() };
}

export function describeBackendConsistency(
	name: string,
	backend: () => ExecutionBackend,
	options: BackendConsistencyOptions = {},
): void {
	const timeout = options.timeoutMs ?? 15_000;
	const commands = COMMANDS[options.shell ?? "posix"];
	describe(`${name} backend consistency`, () => {
		let root = "";
		const at = (...parts: string[]) => join(root, ...parts);

		beforeAll(() => {
			// The canonical path, so identity checks compare like with like on macOS (/private).
			root = realpathSync(mkdtempSync(join(tmpdir(), "nf-backend-consistency-")));
		});
		afterAll(() => {
			// A killed command's process can hold the directory open briefly on Windows.
			rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
		});

		describe("fs", () => {
			test(
				"a written file reads back whole with its stat and existence",
				async () => {
					const b = backend();
					await b.writeFileBytes(at("whole.txt"), bytes("hello consistency"));
					const read = await b.readFileBytes(at("whole.txt"));
					expect(text(read.bytes)).toBe("hello consistency");
					expect(read.truncated).toBe(false);
					expect(read.totalSize).toBe(17);
					expect(await b.statFile(at("whole.txt"))).toMatchObject({
						isFile: true,
						isDirectory: false,
						size: 17,
					});
					expect(await b.fileExists(at("whole.txt"))).toBe(true);
				},
				timeout,
			);

			test(
				"a bounded read from an offset reports truncation and the full size",
				async () => {
					const b = backend();
					await b.writeFileBytes(at("bounded.txt"), bytes("0123456789"));
					const read = await b.readFileBytes(at("bounded.txt"), { offset: 2, maxBytes: 3 });
					expect(text(read.bytes)).toBe("234");
					expect(read.truncated).toBe(true);
					expect(read.totalSize).toBe(10);
				},
				timeout,
			);

			test(
				"a line range is what splitting the whole file gives, undecoded",
				async () => {
					const b = backend();
					const contents: Record<string, Uint8Array> = {
						empty: bytes(""),
						newline: bytes("\n"),
						unterminated: bytes("a\nb"),
						crlf: bytes("a\r\nb\r\n"),
						bom: bytes("\uFEFFa\n\uFEFFb\n"),
						binary: new Uint8Array([0, 0xff, 10, 0xc4, 0xe3, 10, 10, 0]),
						// Longer than one read chunk, so ranges cross chunk boundaries.
						long: bytes(Array.from({ length: 9000 }, (_, i) => `line ${i} 中文 <&>`).join("\n")),
					};
					for (const [file, content] of Object.entries(contents)) {
						await b.writeFileBytes(at(`${file}.lines`), content);
						const all = Buffer.from(content).toString("latin1").split("\n");
						for (const startLine of [1, 2, 3, 4321, 9000, 9001])
							for (const maxLines of [undefined, 1, 2, 5000]) {
								const want = all.slice(startLine - 1, maxLines && startLine - 1 + maxLines);
								const read = await b.readLines(at(`${file}.lines`), {
									startLine,
									maxLines,
									maxBytes: 1024 * 1024,
								});
								expect({
									lines: read.lineCount && Buffer.from(read.bytes).toString("latin1").split("\n"),
									lineCount: read.lineCount,
									totalLines: read.totalLines,
									truncated: read.truncated,
									totalSize: read.totalSize,
								}).toEqual({
									lines: want.length && want,
									lineCount: want.length,
									totalLines: all.length,
									truncated: false,
									totalSize: content.byteLength,
								});
							}
					}
				},
				timeout,
			);

			test(
				"a line range stops at its byte limit",
				async () => {
					const b = backend();
					await b.writeFileBytes(at("limit.lines"), bytes("aaaa\nbbbb\ncccc\n"));
					const read = (startLine: number, maxBytes: number) =>
						b
							.readLines(at("limit.lines"), { startLine, maxBytes })
							.then((r) => [text(r.bytes), r.lineCount, r.totalLines, r.truncated]);
					expect(await read(1, 7)).toEqual(["aaaa\nbb", 2, 4, true]);
					expect(await read(1, 5)).toEqual(["aaaa\n", 2, 4, true]);
					expect(await read(1, 4)).toEqual(["aaaa", 1, 4, true]);
					expect(await read(3, 5)).toEqual(["cccc\n", 2, 4, false]);
				},
				timeout,
			);

			test(
				"long lines are shortened on request and reported with their whole length",
				async () => {
					const b = backend();
					const long = "x".repeat(200_000);
					await b.writeFileBytes(at("long.lines"), bytes(`short\n${long}\nabcd\n${long}`));
					const read = await b.readLines(at("long.lines"), {
						startLine: 1,
						maxBytes: 4096,
						maxLineBytes: 1024,
					});
					const kept = "x".repeat(1024);
					expect(text(read.bytes)).toBe(`short\n${kept}\nabcd\n${kept}`);
					expect(read).toMatchObject({ lineCount: 4, totalLines: 4, truncated: false });
					expect(read.cutLines).toEqual([
						{ line: 2, bytes: 200_000 },
						{ line: 4, bytes: 200_000 },
					]);
				},
				timeout,
			);

			test(
				"lines far into a large file are found, and the scan stops early only when more follow",
				async () => {
					const b = backend();
					// 100 bytes per line, 8 MB.
					const lines = 80_000;
					const row = (n: number) => `${n}`.padEnd(99, ".");
					await b.writeFileBytes(
						at("large.lines"),
						bytes(Array.from({ length: lines }, (_, i) => `${row(i + 1)}\n`).join("")),
					);
					const read = (startLine: number, maxLines: number) =>
						b.readLines(at("large.lines"), { startLine, maxLines, maxBytes: 1024 * 1024 });
					const head = await read(1, 2);
					expect(text(head.bytes)).toBe(`${row(1)}\n${row(2)}`);
					expect(head.totalLines).toBeUndefined();
					const deep = await read(79_999, 100);
					expect(text(deep.bytes)).toBe(`${row(79_999)}\n${row(80_000)}\n`);
					expect(deep).toMatchObject({ lineCount: 3, totalLines: lines + 1, truncated: false });
					expect(await read(lines + 2, 1)).toMatchObject({
						lineCount: 0,
						totalLines: lines + 1,
						truncated: false,
					});
				},
				timeout,
			);

			test(
				"the encoding is judged, and lines are found in every encoding",
				async () => {
					const b = backend();
					const line = (n: number) => `第 ${n} 行：这是用来判断编码的中文文本😀。`;
					const content = Array.from({ length: 5000 }, (_, i) => line(i + 1)).join("\n");
					// UTF-16 and UTF-32 come back as UTF-8.
					const encodings = {
						"utf-8": "utf-8",
						gb18030: "gb18030",
						"utf-16le": "utf-8",
						"utf-16be": "utf-8",
						"utf-32le": "utf-8",
						"utf-32be": "utf-8",
					};
					for (const [encoding, returned] of Object.entries(encodings)) {
						const file = at(`${encoding}.encoded`);
						await b.writeFileBytes(
							file,
							iconv.encode(content, encoding, { addBOM: encoding !== "gb18030" }),
						);
						for (const startLine of [1, 2, 4999]) {
							const read = await b.readLines(file, {
								startLine,
								maxLines: 2,
								maxBytes: 4096,
								detectEncoding: true,
							});
							expect({ encoding, returned: read.encoding, totalLines: read.totalLines }).toEqual({
								encoding,
								returned,
								totalLines: 5000,
							});
							expect(iconv.decode(Buffer.from(read.bytes), returned)).toBe(
								`${line(startLine)}\n${line(startLine + 1)}`,
							);
						}
						const whole = await b.readFileBytes(file, { detectEncoding: true });
						expect(whole.encoding ?? encoding).toBe(encoding);
					}
				},
				timeout,
			);

			test(
				"UTF-16BE line conversion keeps a surrogate pair split at 5 MiB",
				async () => {
					const b = backend();
					const file = at("split.utf16be");
					const second = "abcdefghi\u{1F600}z";
					await b.writeFileBytes(
						file,
						iconv.encode(`${"a".repeat(2_621_428)}\n${second}`, "utf-16be", { addBOM: true }),
					);
					const read = await b.readLines(file, {
						startLine: 2,
						maxLines: 1,
						maxBytes: 64,
						detectEncoding: true,
					});
					expect(read.encoding).toBe("utf-8");
					expect(text(read.bytes)).toBe(second);
				},
				timeout,
			);

			test(
				"a line range of a missing file, a directory or another file than expected is an error",
				async () => {
					const b = backend();
					await b.writeFileBytes(at("one.lines"), bytes("1"));
					await b.writeFileBytes(at("two.lines"), bytes("2"));
					const read = (name: string, expectedResolvedPath?: string) =>
						b.readLines(at(name), { startLine: 1, maxBytes: 10, expectedResolvedPath });
					const { canonicalPath: one } = await b.resolvePathIdentity(at("one.lines"));
					const { canonicalPath: two } = await b.resolvePathIdentity(at("two.lines"));
					expect(text((await read("one.lines", one)).bytes)).toBe("1");
					await expect(read("one.lines", two)).rejects.toThrow();
					await expect(read("absent.lines")).rejects.toThrow();
					await expect(read(".")).rejects.toThrow();
				},
				timeout,
			);

			test(
				"a missing path has no stat and does not exist",
				async () => {
					const b = backend();
					expect(await b.statFile(at("missing.txt"))).toBeNull();
					expect(await b.fileExists(at("missing.txt"))).toBe(false);
				},
				timeout,
			);

			test(
				"mkdirp makes nested directories that listDir reports",
				async () => {
					const b = backend();
					await b.mkdirp(at("tree", "a", "b"));
					await b.writeFileBytes(at("tree", "file.txt"), bytes("x"));
					const entries = await b.listDir(at("tree"));
					const shape = entries
						.map((e) => ({ name: e.name, isDirectory: e.isDirectory }))
						.sort((x, y) => x.name.localeCompare(y.name));
					expect(shape).toEqual([
						{ name: "a", isDirectory: true },
						{ name: "file.txt", isDirectory: false },
					]);
					expect(await b.statFile(at("tree", "a", "b"))).toMatchObject({ isDirectory: true });
				},
				timeout,
			);

			test(
				"removeFile removes a file and is quiet when it is already gone",
				async () => {
					const b = backend();
					await b.writeFileBytes(at("gone.txt"), bytes("x"));
					await b.removeFile(at("gone.txt"));
					expect(await b.fileExists(at("gone.txt"))).toBe(false);
					await b.removeFile(at("gone.txt"));
				},
				timeout,
			);

			test(
				"an exclusive write creates once and refuses an existing file",
				async () => {
					const b = backend();
					const path = at("exclusive.txt");
					const { canonicalPath } = await b.resolvePathIdentity(path);
					await b.writeFileBytes(path, bytes("first"), {
						exclusive: true,
						expectedResolvedPath: canonicalPath,
					});
					await expect(
						b.writeFileBytes(path, bytes("second"), {
							exclusive: true,
							expectedResolvedPath: canonicalPath,
						}),
					).rejects.toThrow();
					expect(text((await b.readFileBytes(path)).bytes)).toBe("first");
				},
				timeout,
			);

			test(
				"an exclusive mkdir reports whether it made the directory",
				async () => {
					const b = backend();
					if (!b.mkdirExclusive) return;
					const path = at("exclusive-dir");
					const { canonicalPath } = await b.resolvePathIdentity(path);
					expect(await b.mkdirExclusive(path, { expectedResolvedPath: canonicalPath })).toBe(true);
					expect(await b.mkdirExclusive(path, { expectedResolvedPath: canonicalPath })).toBe(false);
				},
				timeout,
			);
		});

		describe("search", () => {
			beforeAll(async () => {
				const b = backend();
				await b.mkdirp(at("search", "nested"));
				await b.writeFileBytes(at("search", "one.txt"), bytes("needle here\n"));
				await b.writeFileBytes(at("search", "nested", "two.txt"), bytes("no match\n"));
				await b.writeFileBytes(at("search", "nested", "three.md"), bytes("needle too\n"));
			});

			test(
				"glob returns matches relative to its cwd",
				async () => {
					const matches = await backend().glob("**/*.txt", { cwd: at("search") });
					const relative = [...matches].map((m) => m.replaceAll("\\", "/")).sort();
					expect(relative).toEqual(["nested/two.txt", "one.txt"]);
					expect(matches.truncated ?? false).toBe(false);
				},
				timeout,
			);

			test(
				"grep lists the files that match and exits 1 when nothing does",
				async () => {
					const b = backend();
					const params = {
						searchPath: at("search"),
						cwd: at("search"),
						outputMode: "files_with_matches" as const,
						showLineNumbers: false,
						maxBytes: 64 * 1024,
						timeoutMs: 10_000,
					};
					const hit = await b.grep({ ...params, pattern: "needle" });
					expect(hit.exitCode).toBe(0);
					const files = text(hit.stdoutBytes)
						.split(/\r?\n/)
						.filter(Boolean)
						.map((line) => line.replaceAll("\\", "/"))
						.map((line) => line.slice(line.lastIndexOf("search/") + "search/".length))
						.sort();
					expect(files).toEqual(["nested/three.md", "one.txt"]);
					const miss = await b.grep({ ...params, pattern: "absent-pattern" });
					expect(miss.exitCode).toBe(1);
					expect(miss.stdoutBytes.byteLength).toBe(0);
				},
				timeout,
			);
		});

		describe("exec", () => {
			test(
				"a foreground command reports its output and exit code",
				async () => {
					const handle = await backend().execCommand({
						command: commands.outputAndExit,
						cwd: root,
					});
					const { code, output } = await collect(handle);
					expect(code).toBe(3);
					expect(output).toContain("consistency-out");
					expect(output).toContain("consistency-err");
					expect(handle.isExited()).toBe(true);
				},
				timeout,
			);

			test(
				"a command runs in its cwd with the environment it is given",
				async () => {
					const handle = await backend().execCommand({
						command: commands.envAndCwd,
						cwd: at("search"),
						env: { NF_CONSISTENCY: "given" },
					});
					const { code, output } = await collect(handle);
					expect(code).toBe(0);
					expect(output).toContain("value=given");
					expect(output).toContain("one.txt");
				},
				timeout,
			);

			test(
				"killing a running command ends it",
				async () => {
					const handle = await backend().execCommand({
						command: commands.longRunning,
						cwd: root,
					});
					let output = "";
					handle.onData((chunk) => {
						output += text(chunk);
					});
					const deadline = Date.now() + 10_000;
					while (!output.includes("started") && Date.now() < deadline) await Bun.sleep(25);
					expect(output).toContain("started");
					await handle.kill();
					// Known difference: LocalBackend resolves `exited` with the signal's code
					// (or null); ExecutorBackend rejects it because kill cancels the exec RPC.
					// Callers treat both as "stopped"; only the ending itself is shared.
					const ended = await handle.exited.then(
						(code) => ({ code }),
						(error: unknown) => ({ error }),
					);
					if ("code" in ended) expect(ended.code).not.toBe(0);
					expect(handle.isExited()).toBe(true);
					await handle.afterTerminalCommitted?.();
					// The command itself must be gone, not just the caller's handle.
					await Bun.sleep(3_000);
					expect(existsSync(join(root, "survived.txt"))).toBe(false);
				},
				timeout,
			);
		});
	});
}
