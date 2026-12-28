import { expect, test } from "bun:test";
import { SharedFreshRuns } from "./shared-fresh-runs";

/** Runs settle when the test says so. */
function controlled() {
	const started: { key: string; signal: AbortSignal; finish: PromiseWithResolvers<number> }[] = [];
	const runs = new SharedFreshRuns<number>((key, signal) => {
		const finish = Promise.withResolvers<number>();
		signal.addEventListener("abort", () => finish.reject(signal.reason), { once: true });
		started.push({ key, signal, finish });
		return finish.promise;
	});
	return { runs, started };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("callers of one moment share a run; later ones share a run that starts after they asked", async () => {
	const { runs, started } = controlled();
	const first = [runs.get("a"), runs.get("a"), runs.get("b")];
	await settle();
	expect(started.map((run) => run.key)).toEqual(["a", "b"]);

	const late = [runs.get("a"), runs.get("a")];
	await settle();
	expect(started).toHaveLength(2);
	started[0]?.finish.resolve(1);
	started[1]?.finish.resolve(2);
	expect(await Promise.all(first)).toEqual([1, 1, 2]);
	await settle();
	expect(started).toHaveLength(3);
	started[2]?.finish.resolve(3);
	expect(await Promise.all(late)).toEqual([3, 3]);

	const after = runs.get("a");
	await settle();
	started[3]?.finish.resolve(4);
	expect(await after).toBe(4);
});

test("a failed run rejects its own callers only", async () => {
	const { runs, started } = controlled();
	const failing = runs.get("a");
	await settle();
	const next = runs.get("a");
	started[0]?.finish.reject(new Error("broken"));
	await expect(failing).rejects.toThrow("broken");
	await settle();
	started[1]?.finish.resolve(2);
	expect(await next).toBe(2);
});

test("one caller giving up leaves the run to the others; the last one cancels it", async () => {
	const { runs, started } = controlled();
	const one = new AbortController();
	const two = new AbortController();
	const a = runs.get("a", one.signal);
	const b = runs.get("a", two.signal);
	await settle();
	one.abort(new Error("one left"));
	await expect(a).rejects.toThrow("one left");
	expect(started[0]?.signal.aborted).toBe(false);
	two.abort(new Error("two left"));
	await expect(b).rejects.toThrow("two left");
	expect(started[0]?.signal.aborted).toBe(true);

	const again = runs.get("a");
	await settle();
	started[1]?.finish.resolve(5);
	expect(await again).toBe(5);
});

test("a run abandoned before it starts never starts, and is not handed to a new caller", async () => {
	const { runs, started } = controlled();
	const first = runs.get("a");
	await settle();
	const controller = new AbortController();
	const abandoned = runs.get("a", controller.signal);
	controller.abort(new Error("left"));
	await expect(abandoned).rejects.toThrow("left");
	const next = runs.get("a");
	started[0]?.finish.resolve(1);
	expect(await first).toBe(1);
	await settle();
	expect(started).toHaveLength(2);
	started[1]?.finish.resolve(2);
	expect(await next).toBe(2);
});
