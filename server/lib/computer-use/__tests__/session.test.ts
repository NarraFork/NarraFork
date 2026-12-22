import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	callComputerUseTool,
	closeAllComputerUseSessions,
	closeComputerUseSession,
	getComputerUseSessionStatus,
	setComputerUseLimitsForTests,
	setComputerUseSpawnOverrideForTests,
} from "../session";

const FIXTURE = join(import.meta.dir, "fixtures", "fake-ocu.ts");
let dir: string;
let callLog: string;
const savedLog = process.env.FAKE_OCU_CALL_LOG;
const savedClickMs = process.env.FAKE_OCU_CLICK_MS;

function textOf(outcome: Awaited<ReturnType<typeof callComputerUseTool>>): string {
	return outcome.result.content
		.filter((item) => item.type === "text")
		.map((item) => item.text ?? "")
		.join("\n");
}

function pidOf(text: string): number {
	const match = /pid=(\d+)/.exec(text);
	if (!match) throw new Error(`no pid in ${text}`);
	return Number(match[1]);
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitForExit(pid: number, timeoutMs = 6000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isAlive(pid)) return true;
		await Bun.sleep(25);
	}
	return !isAlive(pid);
}

async function loggedCalls(): Promise<string[]> {
	try {
		return (await readFile(callLog, "utf8")).split("\n").filter(Boolean);
	} catch {
		return [];
	}
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "nf-ocu-session-"));
	callLog = join(dir, "calls.log");
	// The child inherits process.env via envWithAmbientProxy.
	process.env.FAKE_OCU_CALL_LOG = callLog;
	delete process.env.FAKE_OCU_CLICK_MS;
	setComputerUseSpawnOverrideForTests({ command: process.execPath, args: [FIXTURE, "mcp"] });
	setComputerUseLimitsForTests(null);
});

afterEach(async () => {
	await closeAllComputerUseSessions();
	setComputerUseLimitsForTests(null);
	await rm(dir, { recursive: true, force: true });
});

afterAll(() => {
	setComputerUseSpawnOverrideForTests(null);
	if (savedLog === undefined) delete process.env.FAKE_OCU_CALL_LOG;
	else process.env.FAKE_OCU_CALL_LOG = savedLog;
	if (savedClickMs === undefined) delete process.env.FAKE_OCU_CLICK_MS;
	else process.env.FAKE_OCU_CLICK_MS = savedClickMs;
});

describe("ComputerUse sessions", () => {
	test("start lazily, reuse one process per narrator, and disable the visual cursor", async () => {
		expect(getComputerUseSessionStatus("n1").running).toBe(false);
		const first = await callComputerUseTool("n1", "list_apps", {});
		const second = await callComputerUseTool("n1", "get_app_state", { app: "TextEdit" });
		expect(pidOf(textOf(first))).toBe(pidOf(textOf(second)));
		expect(textOf(first)).toContain("visual_cursor=0");
		expect(second.result.content.some((item) => item.type === "image")).toBe(true);
		const status = getComputerUseSessionStatus("n1");
		expect(status.running).toBe(true);
		expect(status.pid).toBe(pidOf(textOf(first)));
	});

	test("different narrators get different processes", async () => {
		const a = await callComputerUseTool("n1", "list_apps", {});
		const b = await callComputerUseTool("n2", "list_apps", {});
		expect(pidOf(textOf(a))).not.toBe(pidOf(textOf(b)));
	});

	test("calls of one narrator run one at a time", async () => {
		process.env.FAKE_OCU_CLICK_MS = "150";
		await callComputerUseTool("n1", "list_apps", {});
		const order: string[] = [];
		const first = callComputerUseTool("n1", "click", { app: "A", element_index: "1" }).then(() =>
			order.push("click"),
		);
		const second = callComputerUseTool("n1", "list_apps", {}).then(() => order.push("list"));
		await Promise.all([first, second]);
		// The quick list_apps waited for the slow click instead of overtaking it.
		expect(order).toEqual(["click", "list"]);
	});

	test("a timed-out call reports an unknown outcome and is not retried", async () => {
		setComputerUseLimitsForTests({ callTimeoutMs: 300 });
		const error = await callComputerUseTool("n1", "hang", {}).catch((e: Error) => e);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("outcome is unknown");
		expect((error as Error).message).toContain("get_app_state");
		expect((await loggedCalls()).filter((name) => name === "hang")).toHaveLength(1);
		// The process survives a timeout and keeps serving.
		const after = await callComputerUseTool("n1", "list_apps", {});
		expect(textOf(after)).toContain("pid=");
	});

	test("a cancelled call reports an unknown outcome", async () => {
		const controller = new AbortController();
		const pending = callComputerUseTool("n1", "hang", {}, { signal: controller.signal });
		await Bun.sleep(1500);
		controller.abort();
		const error = await pending.catch((e: Error) => e);
		expect((error as Error).message).toContain("cancelled");
		expect((error as Error).message).toContain("outcome is unknown");
	}, 15_000);

	test("a crash reports stderr, and the next call starts a new process", async () => {
		const before = pidOf(textOf(await callComputerUseTool("n1", "list_apps", {})));
		const error = await callComputerUseTool("n1", "crash", {}).catch((e: Error) => e);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("exited unexpectedly");
		expect((error as Error).message).toContain("about to crash on purpose");
		expect(getComputerUseSessionStatus("n1").running).toBe(false);
		const after = pidOf(textOf(await callComputerUseTool("n1", "list_apps", {})));
		expect(after).not.toBe(before);
	});

	test("close and closeAll stop the processes", async () => {
		const a = pidOf(textOf(await callComputerUseTool("n1", "list_apps", {})));
		const b = pidOf(textOf(await callComputerUseTool("n2", "list_apps", {})));
		expect(await closeComputerUseSession("n1")).toBe(true);
		expect(await closeComputerUseSession("n1")).toBe(false);
		expect(await waitForExit(a)).toBe(true);
		await closeAllComputerUseSessions();
		expect(await waitForExit(b)).toBe(true);
		expect(getComputerUseSessionStatus("n2").running).toBe(false);
	});

	test("beyond the limit the least recently used process is closed and its narrator told", async () => {
		setComputerUseLimitsForTests({ maxSessions: 2 });
		const first = pidOf(textOf(await callComputerUseTool("n1", "list_apps", {})));
		await Bun.sleep(5);
		await callComputerUseTool("n2", "list_apps", {});
		await Bun.sleep(5);
		await callComputerUseTool("n3", "list_apps", {});
		expect(await waitForExit(first)).toBe(true);
		expect(getComputerUseSessionStatus("n1").running).toBe(false);
		expect(getComputerUseSessionStatus("n3").activeSessions).toBe(2);
		const again = await callComputerUseTool("n1", "list_apps", {});
		expect(again.notice).toContain("no longer valid");
		// Told once only.
		expect((await callComputerUseTool("n1", "list_apps", {})).notice).toBeUndefined();
	});

	test("an idle process is closed after the TTL", async () => {
		setComputerUseLimitsForTests({ idleTtlMs: 200 });
		const pid = pidOf(textOf(await callComputerUseTool("n1", "list_apps", {})));
		expect(await waitForExit(pid)).toBe(true);
		expect(getComputerUseSessionStatus("n1").running).toBe(false);
		expect((await callComputerUseTool("n1", "list_apps", {})).notice).toContain("without use");
	});

	test("a start failure reports the command and sends nothing", async () => {
		setComputerUseSpawnOverrideForTests({
			command: join(dir, "does-not-exist"),
			args: ["mcp"],
		});
		const error = await callComputerUseTool("n1", "list_apps", {}).catch((e: Error) => e);
		expect((error as Error).message).toContain("failed to start");
		expect((error as Error).message).toContain("Nothing was sent");
		expect(getComputerUseSessionStatus("n1").running).toBe(false);
	});
});
