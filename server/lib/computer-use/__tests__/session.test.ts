import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventBus } from "../../event-bus";
import {
	callComputerUseSteps,
	callComputerUseTool,
	closeAllComputerUseSessions,
	closeComputerUseSession,
	getComputerUseSessionStatus,
	setComputerUseLimitsForTests,
	setComputerUsePlatformForTests,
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
	// Not what the machine running the tests happens to be.
	setComputerUsePlatformForTests("linux");
	setComputerUseSpawnOverrideForTests({ command: process.execPath, args: [FIXTURE, "mcp"] });
	setComputerUseLimitsForTests(null);
});

afterEach(async () => {
	await closeAllComputerUseSessions();
	setComputerUseLimitsForTests(null);
	setComputerUsePlatformForTests(null);
	delete process.env.FAKE_OCU_KEY_MS;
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

describe("ComputerUse key combinations on Windows", () => {
	beforeEach(() => setComputerUsePlatformForTests("win32"));

	const press = (key: string, app = "Notepad", signal?: AbortSignal) =>
		callComputerUseTool("n1", "press_key", { app, key }, signal ? { signal } : {});

	test("are pressed with real keys, and the state comes from the process whose indexes count", async () => {
		const main = pidOf(
			textOf(await callComputerUseTool("n1", "get_app_state", { app: "Notepad" })),
		);
		const outcome = await press("ctrl+a");
		expect(outcome.result.isError).toBeUndefined();
		expect(pidOf(textOf(outcome))).toBe(main);
		expect(textOf(outcome)).toContain("app=Notepad");
		expect(outcome.result.content.some((item) => item.type === "image")).toBe(true);
		expect(await loggedCalls()).toEqual([
			"get_app_state",
			"get_app_state",
			"press_key:ctrl+a",
			"released:ctrl+a",
			"get_app_state",
		]);
	});

	test("only the process that presses them may use the real mouse and keyboard", async () => {
		await press("ctrl+a");
		expect(textOf(await callComputerUseTool("n1", "env", {}))).toBe("real_input=false focus=1");
	});

	test("a single key, and any key elsewhere, takes the ordinary path", async () => {
		await callComputerUseTool("n1", "get_app_state", { app: "Notepad" });
		expect(textOf(await press("Return"))).toContain("pressed Return");
		expect(textOf(await press("+"))).toContain("Window messages");
		setComputerUsePlatformForTests("linux");
		expect((await press("ctrl+a")).result.isError).toBe(true);
		expect(await loggedCalls()).toEqual([
			"get_app_state",
			"press_key:Return",
			"press_key:+",
			"press_key:ctrl+a",
		]);
	});

	test("go to the window that was read last", async () => {
		await callComputerUseTool("n1", "get_app_state", { app: "Notepad", window_id: 7 });
		await press("ctrl+a", "notepad");
		expect((await loggedCalls()).filter((name) => name.startsWith("get_app_state"))).toEqual([
			"get_app_state@7",
			"get_app_state@7",
			"get_app_state@7",
		]);
		await callComputerUseTool("n1", "get_app_state", { app: "Notepad" });
		await press("ctrl+a");
		expect((await loggedCalls()).at(-1)).toBe("get_app_state");
	});

	test("a window that cannot come forward is reported with what to do", async () => {
		const outcome = await press("ctrl+a", "Behind");
		expect(outcome.result.isError).toBe(true);
		expect(textOf(outcome)).toContain("not foreground");
		expect(textOf(outcome)).toContain('"ctrl+a" was not pressed');
		expect(textOf(outcome)).toContain("SetFocus");
		expect(await loggedCalls()).not.toContain("released:ctrl+a");
	});

	test("a window the keys closed is no failed press", async () => {
		await callComputerUseTool("n1", "get_app_state", { app: "Closing" });
		const outcome = await press("alt+F4", "Closing");
		expect(outcome.result.isError).toBeUndefined();
		expect(textOf(outcome)).toContain('"alt+F4" was pressed in Closing');
		expect(textOf(outcome)).toContain("windowNotFound");
	});

	test("stopping never leaves a key held down", async () => {
		process.env.FAKE_OCU_KEY_MS = "300";
		await callComputerUseTool("n1", "get_app_state", { app: "Notepad" });
		const controller = new AbortController();
		const pending = press("ctrl+a", "Notepad", controller.signal).catch((e: Error) => e);
		const deadline = Date.now() + 10_000;
		while (!(await loggedCalls()).includes("press_key:ctrl+a")) {
			if (Date.now() > deadline) throw new Error("press_key never reached fake-ocu");
			await Bun.sleep(5);
		}
		controller.abort();
		expect(((await pending) as Error).message).toContain('"ctrl+a" was pressed in Notepad');
		expect(await loggedCalls()).toContain("released:ctrl+a");
	});

	test("the second process ends with the session and counts as part of it", async () => {
		await callComputerUseTool("n1", "get_app_state", { app: "Notepad" });
		await press("ctrl+a");
		expect(getComputerUseSessionStatus("n1").activeSessions).toBe(1);
		const calls = (await loggedCalls()).length;
		expect(await closeComputerUseSession("n1")).toBe(true);
		expect(await closeComputerUseSession("n1")).toBe(false);
		await press("ctrl+c");
		// Both processes are new, so the app is read again before the press.
		expect((await loggedCalls()).slice(calls)).toEqual([
			"get_app_state",
			"press_key:ctrl+c",
			"released:ctrl+c",
			"get_app_state",
		]);
	});
});

describe("ComputerUse steps", () => {
	const click = (index: number) => ({ name: "click", args: { element_index: String(index) } });
	const fill = (value: string) => ({ name: "set_value", args: { element_index: "3", value } });
	const run = (
		steps: Parameters<typeof callComputerUseSteps>[2],
		options?: Parameters<typeof callComputerUseSteps>[3],
	) => callComputerUseSteps("n1", "Form", steps, options);
	const stateText = (outcome: Awaited<ReturnType<typeof run>>) =>
		outcome.state?.content[0]?.text ?? "";
	/** What reached the elements, without the reads and the raw call names. */
	const acted = async () =>
		(await loggedCalls()).filter((name) => /^(clicked|set|released)\b/.test(name));

	beforeEach(async () => {
		await callComputerUseTool("n1", "get_app_state", { app: "Form" });
	});

	test("run in order and return the state once", async () => {
		const outcome = await run([fill("Ann"), click(4)]);
		expect(outcome.done).toBe(2);
		expect(outcome.failure).toBeUndefined();
		expect(await acted()).toEqual(["set edit Name", "clicked button Send"]);
		expect(stateText(outcome)).toContain("Value: Ann");
		// The actions returned it; no extra read.
		expect((await loggedCalls()).filter((name) => name === "get_app_state")).toHaveLength(1);
	});

	test("follow an element whose index a step moved", async () => {
		// "Add" pushes everything below it down by one.
		const outcome = await run([click(1), fill("Ann"), click(1), click(4)]);
		expect(outcome.done).toBe(4);
		expect(await acted()).toEqual([
			"clicked button Add",
			"set edit Name",
			"clicked button Add",
			"clicked button Send",
		]);
		// The next call counts from the state this one returned, where "Send" is number 6.
		expect(stateText(outcome)).toContain("6 button Send");
		await run([click(6)]);
		expect((await acted()).at(-1)).toBe("clicked button Send");
	});

	test("stop before an element that is gone, and hand back the state", async () => {
		const outcome = await run([click(2), click(4), fill("Ann")]);
		expect(outcome.done).toBe(1);
		expect(outcome.failure).toContain("element_index 4 was not sent");
		expect(await acted()).toEqual(["clicked button Remove"]);
		expect(stateText(outcome)).not.toContain("button Send");
	});

	test("stop at the first step that fails, and read the app again", async () => {
		const outcome = await run([click(1), click(5), click(4)]);
		expect(outcome.done).toBe(1);
		expect(outcome.failure).toBe("the slider cannot be clicked");
		expect(await acted()).toEqual(["clicked button Add", "clicked slider"]);
		expect(stateText(outcome)).toContain("1 text Added");
		expect((await loggedCalls()).at(-1)).toBe("get_app_state");
	});

	test("send nothing for an app this session has not read", async () => {
		const outcome = await callComputerUseSteps("n1", "Other", [click(1)]);
		expect(outcome).toMatchObject({ done: 0 });
		expect(outcome.failure).toContain("get_app_state");
		// Read under another name since, so these indexes may be from either tree.
		await callComputerUseTool("n1", "get_app_state", { app: "Form title" });
		expect((await run([click(1)])).failure).toContain("get_app_state");
		await closeComputerUseSession("n1");
		expect((await run([click(1)])).failure).toContain("get_app_state");
		expect(await acted()).toEqual([]);
	});

	test("keep the desktop to themselves until the last", async () => {
		process.env.FAKE_OCU_CLICK_MS = "100";
		await closeComputerUseSession("n1");
		await callComputerUseTool("n1", "get_app_state", { app: "Form" });
		const steps = run([click(4), click(4), click(4)]);
		const other = callComputerUseTool("n2", "list_apps", {});
		await Promise.all([steps, other]);
		const calls = await loggedCalls();
		expect(calls.indexOf("list_apps")).toBeGreaterThan(calls.lastIndexOf("clicked button Send"));
	});

	test("stopping ends the step under way and sends no other", async () => {
		process.env.FAKE_OCU_CLICK_MS = "300";
		await closeComputerUseSession("n1");
		await callComputerUseTool("n1", "get_app_state", { app: "Form" });
		const controller = new AbortController();
		const pending = run([fill("Ann"), click(4), click(4)], { signal: controller.signal });
		const deadline = Date.now() + 10_000;
		while (!(await loggedCalls()).includes("click")) {
			if (Date.now() > deadline) throw new Error("click never reached fake-ocu");
			await Bun.sleep(5);
		}
		controller.abort();
		const outcome = await pending;
		expect(outcome.done).toBe(1);
		expect(outcome.failure).toContain("outcome is unknown");
		await Bun.sleep(400);
		expect(await acted()).toEqual(["set edit Name"]);
	});

	test("permission is checked again before every step", async () => {
		let checks = 0;
		const outcome = await run([click(4), click(4), click(4)], {
			assertAllowed: () => {
				if (++checks > 2) throw new Error("switched off");
			},
		});
		expect(outcome).toMatchObject({ done: 2, failure: "switched off" });
		expect(await acted()).toHaveLength(2);
	});

	test("may press a combination on Windows", async () => {
		setComputerUsePlatformForTests("win32");
		const ctrlA = { name: "press_key", args: { key: "ctrl+a" } };
		const outcome = await run([click(1), ctrlA, click(4)]);
		expect(outcome.done).toBe(3);
		expect(await acted()).toEqual(["clicked button Add", "released:ctrl+a", "clicked button Send"]);
	});
});
