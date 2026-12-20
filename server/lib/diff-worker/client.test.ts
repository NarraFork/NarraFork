import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { WorkerHandle } from "../worker-runtime/lifecycle";
import { diffWorkerStats, retireIdleDiffWorkers, runDiffTask } from "./client";

const request = { kind: "knowledge-diff", base: "a\n", proposed: "b\n" } as const;
const nativeThread = WorkerHandle.thread;
let handles: ReturnType<typeof nativeThread>[];
let start: ReturnType<typeof spyOn<typeof WorkerHandle, "thread">>;
let local: ReturnType<typeof spyOn<typeof Bun.diff, "hunks">>;

beforeEach(() => {
	handles = [];
	start = spyOn(WorkerHandle, "thread").mockImplementation((entry, options) => {
		const handle = nativeThread(entry, options);
		handles.push(handle);
		return handle;
	});
	local = spyOn(Bun.diff, "hunks");
});

afterEach(async () => {
	try {
		await retireIdleDiffWorkers();
		for (const handle of handles) expect(typeof (await handle.exited)).toBe("number");
		expect(diffWorkerStats()).toMatchObject({ workers: 0, active: 0, queued: 0, queuedBytes: 0 });
		expect(local).not.toHaveBeenCalled();
	} finally {
		start.mockRestore();
		local.mockRestore();
	}
});

test("one lazy worker serves all diff kinds, including genuine conflict and unknown statistics", async () => {
	expect(diffWorkerStats().workers).toBe(0);
	const draft = await runDiffTask(request);
	expect(diffWorkerStats().lastTask?.reused).toBe(false);
	expect(draft.hunks[0].lines).toEqual(["-a", "+b"]);
	expect(await runDiffTask({ ...request, kind: "knowledge-patch" })).toBe(draft.unified);
	expect(await runDiffTask({ ...request, kind: "knowledge-merge", currentMain: "z\n" })).toBe(
		false,
	);
	expect(await runDiffTask({ kind: "struct-sed", before: "a", after: "b" })).toMatchObject({
		linesAdded: 1,
		linesRemoved: 1,
		diffHunks: [{ oldText: "a", newText: "b" }],
	});
	expect(
		await runDiffTask({ kind: "file-stats", previous: "a", next: "b", occurrences: 3 }),
	).toEqual({ added: 3, removed: 3 });
	expect(
		await runDiffTask({ kind: "file-stats", previous: "a", next: "b".repeat(64_001) }),
	).toBeNull();
	expect(start).toHaveBeenCalledTimes(1);
	expect(diffWorkerStats()).toMatchObject({ idle: 1, lastTask: { reused: true, outcome: "ok" } });
});

test("disabled and over-budget tasks never create a worker or run locally", async () => {
	const previous = process.env.NARRAFORK_DISABLE_DIFF_WORKER;
	try {
		process.env.NARRAFORK_DISABLE_DIFF_WORKER = "1";
		await expect(runDiffTask(request)).rejects.toMatchObject({ code: "DIFF_WORKER_UNAVAILABLE" });
	} finally {
		if (previous === undefined) delete process.env.NARRAFORK_DISABLE_DIFF_WORKER;
		else process.env.NARRAFORK_DISABLE_DIFF_WORKER = previous;
	}
	await expect(runDiffTask({ ...request, base: "a".repeat(1_000_001) })).rejects.toMatchObject({
		code: "KNOWLEDGE_DIFF_LIMIT",
	});
	await expect(
		runDiffTask({ kind: "struct-sed", before: "x", after: "a".repeat(4_000_000) }),
	).rejects.toMatchObject({ code: "DIFF_INPUT_LIMIT" });
	await expect(runDiffTask(request, { deadlineAt: Date.now() - 1 })).rejects.toMatchObject({
		code: "DIFF_WORKER_TIMEOUT",
	});
	expect(start).not.toHaveBeenCalled();
});

test("worker construction failure is explicit, not a local retry", async () => {
	start.mockImplementationOnce(() => {
		throw new Error("injected startup failure");
	});
	await expect(runDiffTask(request)).rejects.toMatchObject({ code: "DIFF_WORKER_UNAVAILABLE" });
	expect(start).toHaveBeenCalledTimes(1);
});

test("a missing startup handshake consumes the same deadline and terminates the thread", async () => {
	start.mockImplementationOnce((entry, options) => {
		const handle = nativeThread(entry, options);
		handles.push(handle);
		spyOn(handle.resource, "postMessage").mockImplementation(() => {});
		return handle;
	});
	await expect(runDiffTask(request, { timeoutMs: 100 })).rejects.toMatchObject({
		code: "DIFF_WORKER_TIMEOUT",
	});
	expect(handles).toHaveLength(1);
	await handles[0].exited;
});

test("a crash after dispatch retires the thread without replay; a new request recovers", async () => {
	await runDiffTask(request);
	const warm = handles[0];
	spyOn(warm.resource, "postMessage").mockImplementationOnce(() => {
		void warm.close();
	});
	await expect(runDiffTask(request)).rejects.toMatchObject({ code: "DIFF_WORKER_UNAVAILABLE" });
	expect(diffWorkerStats().workers).toBe(0);
	expect(start).toHaveBeenCalledTimes(1);
	await runDiffTask(request);
	expect(start).toHaveBeenCalledTimes(2);
});

test("worker rejection is neither empty success nor a conflict", async () => {
	const error = await runDiffTask({
		...request,
		kind: "knowledge-merge",
		proposed: "x\n".repeat(100_001),
		currentMain: "changed",
	}).catch((e: unknown) => e);
	expect(error).toMatchObject({ code: "KNOWLEDGE_DIFF_LIMIT", statusCode: 413 });
	expect(diffWorkerStats().workers).toBe(0);
});

test("a timed-out task keeps its slot and cannot be borrowed until termination is confirmed", async () => {
	await runDiffTask(request);
	const warm = handles[0];
	const stopped = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const terminate = warm.resource.terminate.bind(warm.resource);
	spyOn(warm.resource, "postMessage").mockImplementationOnce(() => {});
	spyOn(warm.resource, "terminate").mockImplementationOnce(async () => {
		stopped.resolve();
		await release.promise;
		return terminate();
	});
	try {
		await expect(runDiffTask(request, { timeoutMs: 50 })).rejects.toMatchObject({
			code: "DIFF_WORKER_TIMEOUT",
		});
		await stopped.promise;
		expect(diffWorkerStats()).toMatchObject({ active: 1, retiring: 1, idle: 0 });
		await runDiffTask(request);
		expect(start).toHaveBeenCalledTimes(2);
		expect(diffWorkerStats()).toMatchObject({ active: 1, retiring: 1, idle: 1 });
	} finally {
		release.resolve();
		await warm.exited;
	}
});

test("admission bounds count and bytes, queued cancellation does not disturb active work", async () => {
	await Promise.all([runDiffTask(request), runDiffTask(request)]);
	expect(handles).toHaveLength(2);
	const activeController = new AbortController();
	const running = handles.map((handle) => {
		const dispatch = Promise.withResolvers<void>();
		spyOn(handle.resource, "postMessage").mockImplementation(() => dispatch.resolve());
		return dispatch.promise;
	});
	const busy = handles.map(() =>
		runDiffTask(request, { signal: activeController.signal }).catch((e: unknown) => e),
	);
	try {
		await Promise.all(running);
		for (const [count, task] of [
			[16, request],
			[4, { kind: "struct-sed", before: "a".repeat(2_000_000), after: "b".repeat(2_000_000) }],
		] as const) {
			const controller = new AbortController();
			const waiting = Array.from({ length: count }, () =>
				runDiffTask(task, { signal: controller.signal }).catch((e: unknown) => e),
			);
			try {
				expect(diffWorkerStats().queued).toBe(count);
				await expect(runDiffTask(task)).rejects.toMatchObject({ code: "DIFF_WORKER_BUSY" });
			} finally {
				controller.abort(new Error("queued cancellation"));
				for (const error of await Promise.all(waiting))
					expect(error).toBe(controller.signal.reason);
			}
			expect(diffWorkerStats()).toMatchObject({ active: 2, queued: 0, queuedBytes: 0 });
		}
		await expect(runDiffTask(request, { timeoutMs: 25 })).rejects.toMatchObject({
			code: "DIFF_WORKER_TIMEOUT",
		});
		expect(start).toHaveBeenCalledTimes(2);
	} finally {
		activeController.abort(new Error("active cancellation"));
		for (const error of await Promise.all(busy)) expect(error).toBe(activeController.signal.reason);
		await Promise.all(handles.map((handle) => handle.exited));
	}
});

test("mismatched reply identities retire the worker without publishing a result", async () => {
	await runDiffTask(request);
	const warm = handles[0].resource;
	spyOn(warm, "postMessage").mockImplementationOnce(() => {
		warm.emit("message", { requestId: "stale", kind: request.kind, ok: true, value: {} });
	});
	await expect(runDiffTask(request)).rejects.toMatchObject({ code: "DIFF_WORKER_UNAVAILABLE" });
	expect(diffWorkerStats().workers).toBe(0);
	expect(start).toHaveBeenCalledTimes(1);
});
