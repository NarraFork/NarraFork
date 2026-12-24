import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventBus } from "../../event-bus";
import {
	callComputerUseTool,
	closeAllComputerUseSessions,
	closeComputerUseSession,
	getComputerUseSessionStatus,
	setComputerUseLimitsForTests,
	setComputerUseSpawnOverrideForTests,
} from "../session";

const FIXTURE = join(import.meta.dir, "fixtures", "fake-ocu.ts");
const LAUNCHER = join(import.meta.dir, "fixtures", "fake-launcher.ts");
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
		expect((error as Error).message).toContain("element_index values are no longer valid");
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

	/** Wait until fake-ocu logged `name`, i.e. the call reached the "desktop". */
	async function reached(name: string): Promise<void> {
		const deadline = Date.now() + 10_000;
		while (!(await loggedCalls()).includes(name)) {
			if (Date.now() > deadline) throw new Error(`${name} never reached fake-ocu`);
			await Bun.sleep(5);
		}
	}

	test("only one narrator uses the desktop at a time, reading included", async () => {
		process.env.FAKE_OCU_CLICK_MS = "300";
		await callComputerUseTool("n1", "list_apps", {});
		await callComputerUseTool("n2", "list_apps", {});
		const order: string[] = [];
		const click = callComputerUseTool("n1", "click", { app: "A", element_index: "1" }).then(() =>
			order.push("click"),
		);
		await reached("click");
		const read = callComputerUseTool("n2", "get_app_state", { app: "A" }).then(() =>
			order.push("read"),
		);
		await Bun.sleep(100);
		expect(await loggedCalls()).not.toContain("get_app_state");
		await Promise.all([click, read]);
		expect(order).toEqual(["click", "read"]);
	});

	test("a wait for the desktop ends by itself or by cancelling, without letting others overtake", async () => {
		setComputerUseLimitsForTests({ desktopWaitMs: 100 });
		process.env.FAKE_OCU_CLICK_MS = "600";
		await callComputerUseTool("n1", "list_apps", {});
		const order: string[] = [];
		const click = callComputerUseTool("n1", "click", { app: "A", element_index: "1" }).then(() =>
			order.push("click"),
		);
		await reached("click");
		const tooLong = callComputerUseTool("n2", "get_app_state", { app: "A" }).catch((e: Error) => e);
		setComputerUseLimitsForTests(null);
		const controller = new AbortController();
		const cancelled = callComputerUseTool(
			"n3",
			"get_app_state",
			{ app: "A" },
			{ signal: controller.signal },
		).catch((e: Error) => e);
		const behind = callComputerUseTool("n4", "no_such_tool", {})
			.catch(() => undefined)
			.then(() => order.push("behind"));
		controller.abort();
		expect(((await cancelled) as Error).message).toContain("nothing reached the desktop");
		expect(((await tooLong) as Error).message).toContain("another session");
		expect(((await tooLong) as Error).message).toContain("nothing was sent");
		// Both gave up while the click was still running, and started nothing.
		expect(order).toEqual([]);
		expect(getComputerUseSessionStatus("n2").running).toBe(false);
		await Promise.all([click, behind]);
		expect(order).toEqual(["click", "behind"]);
		expect(await loggedCalls()).not.toContain("get_app_state");
	});

	test("close stops a running action at once and never waits for the desktop", async () => {
		await callComputerUseTool("n1", "list_apps", {});
		await callComputerUseTool("n2", "list_apps", {});
		const running = callComputerUseTool("n1", "hang", {}).catch((e: Error) => e);
		await reached("hang");
		// Another narrator's close and status, then the acting narrator's own close.
		expect(getComputerUseSessionStatus("n1").running).toBe(true);
		expect(await closeComputerUseSession("n2")).toBe(true);
		expect(await closeComputerUseSession("n1")).toBe(true);
		expect(((await running) as Error).message).toContain("was closed (explicit)");
	});

	test.each(["timeout", "cancel"] as const)(
		"after a %s the whole process tree is dead and the next call starts afresh",
		async (how) => {
			setComputerUseSpawnOverrideForTests({ command: process.execPath, args: [LAUNCHER, "mcp"] });
			const actor = pidOf(textOf(await callComputerUseTool("n1", "list_apps", {})));
			const launcher = getComputerUseSessionStatus("n1").pid as number;
			// The launcher is what NarraFork started; the program that acts is its child.
			expect(actor).not.toBe(launcher);
			if (how === "timeout") setComputerUseLimitsForTests({ callTimeoutMs: 300 });
			const controller = new AbortController();
			const pending = callComputerUseTool("n1", "keep_acting", {}, { signal: controller.signal });
			const settled = pending.catch((e: Error) => e);
			await reached("tick");
			if (how === "cancel") controller.abort();
			expect(((await settled) as Error).message).toContain("outcome is unknown");
			// It has stopped acting by the time the call reports back, not some seconds later.
			const ticks = (await loggedCalls()).length;
			await Bun.sleep(100);
			expect((await loggedCalls()).length).toBe(ticks);
			expect(await waitForExit(actor)).toBe(true);
			expect(await waitForExit(launcher)).toBe(true);
			setComputerUseLimitsForTests(null);
			const after = await callComputerUseTool("n1", "list_apps", {});
			expect(pidOf(textOf(after))).not.toBe(actor);
			expect(after.notice).toContain("no longer valid");
		},
	);

	test("permission is checked again after the wait, before anything is started", async () => {
		await callComputerUseTool("n1", "list_apps", {});
		const blocked = await callComputerUseTool(
			"n2",
			"get_app_state",
			{ app: "A" },
			{
				assertAllowed: () => {
					throw new Error("revoked while waiting");
				},
			},
		).catch((e: Error) => e);
		expect((blocked as Error).message).toBe("revoked while waiting");
		expect(getComputerUseSessionStatus("n2").running).toBe(false);
		expect(await loggedCalls()).not.toContain("get_app_state");
		// The desktop was handed on.
		expect(textOf(await callComputerUseTool("n1", "list_apps", {}))).toContain("pid=");
	});

	test("archiving or deleting a session ends its process", async () => {
		const archived = pidOf(textOf(await callComputerUseTool("n1", "list_apps", {})));
		const deleted = pidOf(textOf(await callComputerUseTool("n2", "list_apps", {})));
		const other = pidOf(textOf(await callComputerUseTool("n3", "list_apps", {})));
		eventBus.emit({ type: "narrator:status_changed", narratorId: "n3", status: "idle" });
		eventBus.emit({ type: "narrator:status_changed", narratorId: "n1", status: "archived" });
		eventBus.emit({ type: "narrator:deleted", narratorId: "n2", title: null });
		expect(await waitForExit(archived)).toBe(true);
		expect(await waitForExit(deleted)).toBe(true);
		expect(isAlive(other)).toBe(true);
		expect(getComputerUseSessionStatus("n3").activeSessions).toBe(1);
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
