import { expect, test } from "bun:test";
import { activeDbWriters } from "../../db/write-lock-probe";
import { closeConnectionBeforeExit } from "./close-connection";
import { WorkerHandle } from "./lifecycle";

const dataUrl = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;
const node = (source: string) =>
	WorkerHandle.thread(
		new URL(dataUrl(`import { parentPort } from "node:worker_threads"; ${source}`)),
	);

/** Close it, and say whether it was named to the write-lock probe on the way. */
async function close(
	handle: ReturnType<typeof node> | ReturnType<typeof WorkerHandle.bunThread>,
	timeoutMs = 5_000,
) {
	const stop = handle.close.bind(handle);
	let named: string[] = [];
	handle.close = () => {
		named = activeDbWriters();
		return stop();
	};
	const started = performance.now();
	await closeConnectionBeforeExit(handle.resource, handle, "close", "reader", timeoutMs);
	expect(activeDbWriters()).toEqual([]);
	await handle.exited;
	return { named, ms: performance.now() - started };
}

test("a worker that says its connection is closed is stopped at once, on either worker API", async () => {
	const answer = "postMessage({ closed: true })";
	for (const handle of [
		node(`parentPort.on("message", () => parentPort.${answer})`),
		WorkerHandle.bunThread(dataUrl(`self.onmessage = () => ${answer}`)),
	]) {
		const { named, ms } = await close(handle);
		expect(named).toEqual([]);
		expect(ms).toBeLessThan(4_000);
	}
}, 20_000);

test("a worker that exits by itself needs no answer", async () => {
	const { named, ms } = await close(node('parentPort.on("message", () => process.exit(0))'));
	expect(named).toEqual([]);
	expect(ms).toBeLessThan(4_000);
}, 20_000);

test("a silent worker is stopped anyway, and named while its connection may still hold the lock", async () => {
	const { named } = await close(node('parentPort.on("message", () => {})'), 50);
	expect(named).toEqual(["reader:exit"]);
}, 20_000);
