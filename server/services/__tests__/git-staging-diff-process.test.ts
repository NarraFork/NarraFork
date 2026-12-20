import { afterEach, expect, spyOn, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import * as compiled from "../../lib/compiled-worker";
import { WorkerHandle } from "../../lib/worker-runtime/lifecycle";
import { TextOwnershipError } from "../git-changelist-ownership";
import { GitStagingDiffProcess } from "../git-staging-diff-process";
import { closeGitStagingWorkers, executeGitStagingWork } from "../git-staging-lists-service";
import { observeStagingChildren } from "../git-staging-process";

const input = {
	fileId: "a",
	baseText: "first\r\nanchor\nlast\r",
	workText: "\ud800\r\nanchor\nnew\udfff",
	activeGroupId: "main",
};
const restores: Array<() => void> = [];
afterEach(() => {
	for (const restore of restores.splice(0)) restore();
	observeStagingChildren(() => {});
});

function watchCaller() {
	const arrays = spyOn(Bun.diff, "arrays"),
		hunks = spyOn(Bun.diff, "hunks");
	restores.push(
		() => arrays.mockRestore(),
		() => hunks.mockRestore(),
	);
	return () => {
		expect(arrays).not.toHaveBeenCalled();
		expect(hunks).not.toHaveBeenCalled();
	};
}

function injectChild(source: string, onEntered?: () => void, ready = true) {
	const spawn = WorkerHandle.subprocess;
	const substitute: typeof spawn = (_cmd, options, stop) =>
		spawn(
			[
				process.execPath,
				"--no-env-file",
				"--eval",
				ready ? `${source}\n;process.send("ready");` : source,
			],
			{
				...options,
				ipc(message, child) {
					if (message === "entered") onEntered?.();
					else options?.ipc?.(message, child);
				},
			},
			stop,
		);
	const factory = spyOn(WorkerHandle, "subprocess").mockImplementation(substitute);
	restores.push(() => factory.mockRestore());
	return factory;
}

test("a lazy CPU child handles every gap and file, preserving UTF-16 and line endings", async () => {
	const assertIsolated = watchCaller();
	const events: [number, boolean][] = [];
	observeStagingChildren((pid, active) => events.push([pid, active]));
	const child = new GitStagingDiffProcess();
	expect(events).toEqual([]);
	try {
		const first = await child.run("create", input);
		expect(first.baseText).toBe(input.baseText);
		expect(first.workText).toBe(input.workText);
		expect(first.units.map((unit) => unit.insertedLines)).toEqual([["\ud800\r\n"], ["new\udfff"]]);
		const second = await child.run("update", first, {
			...input,
			workText: "first\r\nanchor\nnew\udfff",
		});
		expect(second.units[0].id).toBe(first.units[1].id);
		const preview = await child.run("preview", "old\r\n", "new\r\n", "f", "f", "a");
		expect(preview).toContain("-old\r\n+new\r\n");
		expect(events).toHaveLength(1);
		assertIsolated();
	} finally {
		await child.close();
	}
	expect(events).toEqual([
		[events[0][0], true],
		[events[0][0], false],
	]);
});

test("a child ownership budget failure retains its error class and code across IPC", async () => {
	const assertIsolated = watchCaller();
	const child = new GitStagingDiffProcess();
	try {
		const result = child.run("create", { ...input, limits: { timeoutMs: 0 } });
		await expect(result).rejects.toBeInstanceOf(TextOwnershipError);
		await expect(result).rejects.toMatchObject({ code: "diffBudgetExceeded" });
		assertIsolated();
	} finally {
		await child.close();
	}
});

test("slow startup does not spend the first diff budget or receive work before ready", async () => {
	injectChild(
		`import {serialize} from "bun:jsc";
		let ready = false;
		process.on("message", ({id}) => {
			process.send({id,payload:serialize(ready ? "ok" : "too early",{binaryType:"nodebuffer"})});
		});
		setTimeout(() => { ready = true; process.send("ready"); }, 600);`,
		undefined,
		false,
	);
	const child = new GitStagingDiffProcess();
	try {
		expect(await child.run("preview", "a", "b", "f", "f", "g")).toBe("ok");
	} finally {
		await child.close();
	}
});

for (const reason of ["timeout", "cancel"] as const) {
	test(`a child that never becomes ready is reaped on startup ${reason}`, async () => {
		const assertIsolated = watchCaller();
		const controller = new AbortController();
		const timer = spyOn(globalThis, "setTimeout");
		restores.push(() => timer.mockRestore());
		const factory = injectChild("setInterval(() => {}, 1000)", undefined, false);
		const child = new GitStagingDiffProcess(controller.signal);
		try {
			const running = child.run("create", input).catch((e) => e);
			const handle = factory.mock.results[0].value as WorkerHandle<Bun.Subprocess>;
			if (reason === "cancel") controller.abort();
			else {
				const watchdog = timer.mock.calls.find(
					([, ms]) => Number(ms) > 500 && Number(ms) <= 5_000,
				)?.[0];
				if (typeof watchdog !== "function") throw new Error("Missing startup watchdog");
				watchdog();
			}
			expect(await running).toMatchObject({
				code: reason === "cancel" ? "GIT_STAGING_ABORTED" : "GIT_STAGING_WORKER_UNAVAILABLE",
			});
			expect(handle.resource.exitCode ?? handle.resource.signalCode).not.toBeNull();
			assertIsolated();
		} finally {
			await child.close();
		}
	});

	test(`native CPU child is killed and reaped before ${reason} is reported`, async () => {
		const assertIsolated = watchCaller();
		const controller = new AbortController();
		let entered = false;
		const factory = injectChild(
			`
			process.on("message", () => {
				let seed = 888;
				const next = () => String((seed = (Math.imul(seed,1664525)+1013904223) >>> 0) >>> 31);
				const a = Array.from({length:100000},next), b = Array.from({length:100000},next);
				process.send("entered");
				const deadline = performance.now() + 6000;
				do { Bun.diff.arrays(a,b,{maxEditLength:20000}); } while (performance.now() < deadline);
				process.exit(12);
			});`,
			() => {
				entered = true;
				if (reason === "cancel") controller.abort();
			},
		);
		const child = new GitStagingDiffProcess(controller.signal);
		const started = performance.now();
		try {
			const error = await child.run("create", input).catch((e) => e);
			expect(error).toMatchObject({
				code: reason === "timeout" ? "GIT_STAGING_LIMIT" : "GIT_STAGING_ABORTED",
			});
			expect(entered).toBe(true);
			expect(performance.now() - started).toBeLessThan(3000);
			const handle = factory.mock.results[0].value as WorkerHandle<Bun.Subprocess>;
			expect(handle.closed).toBe(true);
			expect(handle.resource.exitCode ?? handle.resource.signalCode).not.toBeNull();
			if (process.platform !== "win32") expect(handle.resource.signalCode).toBe("SIGKILL");
			await expect(child.run("create", input)).rejects.toThrow();
			expect(factory).toHaveBeenCalledTimes(1);
			assertIsolated();
		} finally {
			await child.close();
		}
	});
}

for (const reason of ["disabled", "creation", "exit", "disconnect", "invalid frame"] as const) {
	test(`Git diff ${reason} fails without calling Bun.diff in the owning thread`, async () => {
		const assertIsolated = watchCaller();
		const disabled = process.env.NARRAFORK_DISABLE_GIT_STAGING_WORKER;
		if (reason === "disabled") process.env.NARRAFORK_DISABLE_GIT_STAGING_WORKER = "1";
		const factory = injectChild(
			reason === "invalid frame"
				? 'process.on("message", ({id}) => process.send({id,payload:"bad"}))'
				: reason === "disconnect"
					? 'process.on("message", () => process.disconnect()); setInterval(()=>{},1000);'
					: "process.exit(17)",
		);
		if (reason === "creation")
			factory.mockImplementation(() => {
				throw new Error("injected creation failure");
			});
		const child = new GitStagingDiffProcess();
		try {
			await expect(child.run("preview", "a", "b", "f", "f", "g")).rejects.toMatchObject({
				code: "GIT_STAGING_WORKER_UNAVAILABLE",
			});
			expect(factory).toHaveBeenCalledTimes(reason === "disabled" ? 0 : 1);
			assertIsolated();
		} finally {
			if (disabled === undefined) delete process.env.NARRAFORK_DISABLE_GIT_STAGING_WORKER;
			else process.env.NARRAFORK_DISABLE_GIT_STAGING_WORKER = disabled;
			await child.close();
		}
	});
}

test("a previous request's timer and reply cannot affect the next request", async () => {
	const timer = spyOn(globalThis, "setTimeout");
	restores.push(() => timer.mockRestore());
	injectChild(`import {serialize} from "bun:jsc";
		process.on("message", ({id}) => {
			if(id === 2) process.send({id:1,code:"late",message:"stale"});
			process.send({id,payload:serialize("ok" + id,{binaryType:"nodebuffer"})});
		});`);
	const child = new GitStagingDiffProcess();
	const run = () => child.run("preview", "a", "b", "f", "f", "g");
	try {
		expect(await run()).toBe("ok1");
		const stale = timer.mock.calls.find(([, ms]) => ms === 500)?.[0];
		if (typeof stale !== "function") throw new Error("Missing diff watchdog");
		const next = run();
		stale();
		await expect(run()).rejects.toThrow("previous computation still active");
		expect(await next).toBe("ok2");
	} finally {
		await child.close();
	}
});

test("shutdown stops admission and waits for an active staging diff PID and thread to exit", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "git-staging-shutdown-"));
	const lifecycle = new URL("../../lib/worker-runtime/lifecycle.ts", import.meta.url);
	const entry = new URL("../git-staging-worker.ts", import.meta.url);
	const connect = compiled.connectCompiledWorker;
	const request = {
		cwd,
		workspaceKey: cwd,
		method: "action",
		request: { action: "init" },
	} as const;
	let pid = 0;
	let retired = false;
	let atDrain: Promise<{ retired: boolean; pidExited: boolean }> | undefined;
	let refused: Promise<unknown> | undefined;
	const factory = spyOn(compiled, "connectCompiledWorker").mockImplementation(
		async (_, options) => {
			const program = `import {parentPort} from "node:worker_threads";
			import {WorkerHandle} from ${JSON.stringify(lifecycle.href)};
			const start = WorkerHandle.subprocess;
			WorkerHandle.subprocess = (_, options) => start([process.execPath, "--eval",
				'process.on("message", () => { process.send("busy"); Bun.sleepSync(10000); }); process.send("ready")'], {
				...options, ipc(message, child) {
					if (message === "busy") parentPort.postMessage({action:"busy",pid:child.pid});
					else options.ipc(message, child);
				},
			});
			await import(${JSON.stringify(entry.href)});`;
			const connected = await connect([program], { ...options, workerOptions: { eval: true } });
			connected.worker.once("exit", () => {
				retired = true;
			});
			connected.worker.on("message", (m) => {
				if (m.action !== "busy") return;
				pid = m.pid;
				atDrain = closeGitStagingWorkers().then(() => {
					try {
						process.kill(pid, 0);
						return { retired, pidExited: false };
					} catch (e) {
						return { retired, pidExited: (e as NodeJS.ErrnoException).code === "ESRCH" };
					}
				});
				refused = executeGitStagingWork(request).catch((error) => error);
			});
			return connected;
		},
	);
	try {
		await promisify(execFile)("git", ["init", "--quiet"], { cwd, timeout: 5000, maxBuffer: 16384 });
		await writeFile(join(cwd, "file"), "hello\n");
		const result = await executeGitStagingWork(request).catch((error) => error);
		expect(result).toMatchObject({ code: "GIT_STAGING_ABORTED" });
		expect(pid).toBeGreaterThan(0);
		expect(await atDrain).toEqual({ retired: true, pidExited: true });
		expect(await refused).toMatchObject({
			code: "GIT_STAGING_WORKER_UNAVAILABLE",
			statusCode: 503,
		});
		expect(factory).toHaveBeenCalledTimes(1);
	} finally {
		factory.mockRestore();
		await closeGitStagingWorkers();
		await rm(cwd, { recursive: true, force: true });
	}
}, 15000);
