import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LogFileSink } from "../logger";

const dirs: string[] = [];
function tempLog() {
	const dir = mkdtempSync(join(tmpdir(), "nf-logger-"));
	dirs.push(dir);
	return join(dir, "server.log");
}
const read = (path: string) => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
};
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("buffered lines are not written on the caller's stack and land in order", async () => {
	const path = tempLog();
	const sink = new LogFileSink({ path, maxBytes: 0, maxFiles: 0, buffered: true });
	sink.write("a\n");
	sink.write("b\n");
	expect(read(path)).toBe("");
	expect(sink.queuedBytes).toBe(4);
	await sink.flush();
	sink.write("c\n");
	await sink.flush();
	expect(read(path)).toBe("a\nb\nc\n");
});

test("the flush timer writes buffered lines without an explicit flush", async () => {
	const path = tempLog();
	const sink = new LogFileSink({
		path,
		maxBytes: 0,
		maxFiles: 0,
		buffered: true,
		flushIntervalMs: 5,
	});
	sink.write("timer\n");
	const deadline = Date.now() + 2000;
	while (!read(path) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
	expect(read(path)).toBe("timer\n");
});

test("the flush timer stays out of code that wraps or counts globalThis.setTimeout", async () => {
	const path = tempLog();
	const sink = new LogFileSink({ path, maxBytes: 0, maxFiles: 0, buffered: true });
	const timers = spyOn(globalThis, "setTimeout");
	try {
		sink.write("quiet\n");
		expect(timers).not.toHaveBeenCalled();
	} finally {
		timers.mockRestore();
	}
	await sink.flush();
	expect(read(path)).toBe("quiet\n");
});

test("an error line flushes everything before it synchronously", () => {
	const path = tempLog();
	const sink = new LogFileSink({ path, maxBytes: 0, maxFiles: 0, buffered: true });
	sink.write("info\n");
	sink.write("fatal\n", true);
	expect(read(path)).toBe("info\nfatal\n");
});

test("an error during an in-flight append is flushed right after it, in order", async () => {
	const path = tempLog();
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const sink = new LogFileSink({
		path,
		maxBytes: 0,
		maxFiles: 0,
		buffered: true,
		appendAsync: async (file, text) => {
			await gate;
			await appendFile(file, text);
		},
	});
	sink.write("first\n");
	const draining = sink.flush();
	sink.write("fatal\n", true);
	expect(read(path)).toBe("");
	release();
	await draining;
	expect(read(path)).toBe("first\nfatal\n");
});

test("flushSync writes queued and unconfirmed lines, as the exit hook does", () => {
	const path = tempLog();
	const sink = new LogFileSink({ path, maxBytes: 0, maxFiles: 0, buffered: true });
	sink.write("one\n");
	sink.write("two\n");
	sink.flushSync();
	expect(read(path)).toBe("one\ntwo\n");
	expect(sink.queuedBytes).toBe(0);
});

test("rotation still applies to batched appends", async () => {
	const path = tempLog();
	const sink = new LogFileSink({ path, maxBytes: 8, maxFiles: 2, buffered: true });
	sink.write("12345\n");
	await sink.flush();
	sink.write("67890\n");
	await sink.flush();
	expect(read(path)).toBe("67890\n");
	expect(read(`${path}.1`)).toBe("12345\n");
});

test("unbuffered sinks append each line immediately", () => {
	const path = tempLog();
	const sink = new LogFileSink({ path, maxBytes: 0, maxFiles: 0, buffered: false });
	sink.write("now\n");
	expect(read(path)).toBe("now\n");
});

test("the module exit hook keeps the last buffered lines of a process that exits", async () => {
	const dir = mkdtempSync(join(tmpdir(), "nf-logger-exit-"));
	dirs.push(dir);
	const script = join(dir, "exit.ts");
	const home = join(dir, "home");
	await Bun.write(
		script,
		`import { logger } from ${JSON.stringify(join(import.meta.dir, "..", "logger.ts"))};
logger.info("before exit");
process.exit(3);
`,
	);
	const result = spawnSync(process.execPath, [script], {
		env: { ...process.env, NARRAFORK_HOME: home, NARRAFORK_LOG_SYNC: "" },
		timeout: 20_000,
	});
	expect(result.status).toBe(3);
	expect(read(join(home, "server.log"))).toContain('"msg":"before exit"');
});
