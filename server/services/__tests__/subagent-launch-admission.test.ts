import { expect, test } from "bun:test";
import {
	SUBAGENT_LAUNCH_CONCURRENCY,
	subagentLaunchAdmissionStats,
	withSubagentLaunchSlot,
} from "../subagent-launch-admission";

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function settle() {
	for (let index = 0; index < 5; index++) await Promise.resolve();
}

test("a burst of agent starts runs a few at a time and every start finishes", async () => {
	const gate = deferred();
	let running = 0;
	let peak = 0;
	const starts = Array.from({ length: SUBAGENT_LAUNCH_CONCURRENCY * 3 }, (_, index) =>
		withSubagentLaunchSlot(new AbortController().signal, async () => {
			running++;
			peak = Math.max(peak, running);
			await gate.promise;
			running--;
			return index;
		}),
	);
	await settle();
	expect(running).toBe(SUBAGENT_LAUNCH_CONCURRENCY);
	expect(subagentLaunchAdmissionStats()).toMatchObject({
		active: SUBAGENT_LAUNCH_CONCURRENCY,
		queued: SUBAGENT_LAUNCH_CONCURRENCY * 2,
	});
	gate.resolve();
	expect(await Promise.all(starts)).toEqual(starts.map((_, index) => index));
	expect(peak).toBe(SUBAGENT_LAUNCH_CONCURRENCY);
	expect(subagentLaunchAdmissionStats()).toMatchObject({ active: 0, queued: 0 });
});

test("a start cancelled while waiting never runs and frees its place", async () => {
	const gate = deferred();
	const holders = Array.from({ length: SUBAGENT_LAUNCH_CONCURRENCY }, () =>
		withSubagentLaunchSlot(new AbortController().signal, () => gate.promise),
	);
	const controller = new AbortController();
	let ran = false;
	const waiting = withSubagentLaunchSlot(controller.signal, async () => {
		ran = true;
	});
	await settle();
	expect(subagentLaunchAdmissionStats()).toMatchObject({ queued: 1 });
	controller.abort(new Error("parent stopped"));
	await expect(waiting).rejects.toThrow("parent stopped");
	expect(subagentLaunchAdmissionStats()).toMatchObject({ queued: 0 });
	gate.resolve();
	await Promise.all(holders);
	expect(ran).toBe(false);
});

test("a failed start releases its slot for the next one", async () => {
	const failure = new Error("create failed");
	await expect(
		withSubagentLaunchSlot(new AbortController().signal, async () => {
			throw failure;
		}),
	).rejects.toBe(failure);
	expect(subagentLaunchAdmissionStats()).toMatchObject({ active: 0, queued: 0 });
	expect(await withSubagentLaunchSlot(new AbortController().signal, async () => "next")).toBe(
		"next",
	);
});
