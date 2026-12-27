import { expect, test } from "bun:test";
import { createCallQueue } from "../call-queue";

const read = { name: "Read", input: { file_path: "/a" } };
const write = { name: "Write", input: { file_path: "/a", content: "" } };

test("reads share the queue, a write waits for them and holds back later calls", async () => {
	const inOrder = createCallQueue();
	const log: string[] = [];
	const call = (name: string, item: typeof read | typeof write) =>
		inOrder(item, async () => {
			log.push(`+${name}`);
			await Bun.sleep(5);
			log.push(`-${name}`);
		});
	await Promise.all([call("a", read), call("b", read), call("w", write), call("c", read)]);
	expect(log.slice(0, 2)).toEqual(["+a", "+b"]);
	expect(log.slice(4)).toEqual(["+w", "-w", "+c", "-c"]);
});

test("at most eight run together, and a failed call lets the next one start", async () => {
	const inOrder = createCallQueue();
	let running = 0;
	let most = 0;
	const results = await Promise.allSettled(
		Array.from({ length: 30 }, (_, index) =>
			inOrder(read, async () => {
				most = Math.max(most, ++running);
				await Bun.sleep(1);
				running--;
				if (index === 3) throw new Error("failed");
			}),
		),
	);
	expect(most).toBe(8);
	expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
});
