import { expect, test } from "bun:test";
import { ArtifactAdmission } from "./artifacts-admission";

test("a burst from one owner waits without locking out another user or public link", async () => {
	const admission = new ArtifactAdmission();
	const gate = Promise.withResolvers<void>();
	const signal = AbortSignal.timeout(3000);
	const started: string[] = [];
	const run = (owner: string) =>
		admission.run(owner, signal, async () => {
			started.push(owner);
			await gate.promise;
		});
	const all = [
		...Array.from({ length: 6 }, () => run("user:one")),
		run("share:other"),
		run("user:two"),
	];
	await Promise.resolve();
	expect(started).toEqual(["user:one", "user:one", "share:other", "user:two"]);
	gate.resolve();
	await Promise.all(all);
	expect(started).toHaveLength(8);
});

test("queued operations preserve per-resource FIFO, abort promptly and expire without starting", async () => {
	const admission = new ArtifactAdmission(100);
	const signal = AbortSignal.timeout(3000);
	const gate = Promise.withResolvers<void>();
	const order: string[] = [];
	const first = admission.run("a", signal, () => gate.promise, "same");
	const cancelled = new AbortController();
	const second = admission.run("b", cancelled.signal, async () => order.push("cancelled"), "same");
	cancelled.abort(new Error("closed"));
	await expect(second).rejects.toThrow("closed");
	await expect(
		admission.run("a", signal, async () => order.push("late"), "same"),
	).rejects.toMatchObject({ code: "ARTIFACT_BUSY" });
	const third = admission.run("c", signal, async () => order.push("third"), "same");
	const fourth = admission.run("d", signal, async () => order.push("fourth"), "same");
	await admission.run("a", signal, async () => order.push("unrelated"), "other");
	gate.resolve();
	await Promise.all([first, third, fourth]);
	expect(order).toEqual(["unrelated", "third", "fourth"]);
});
