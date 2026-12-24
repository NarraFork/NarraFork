import { expect, test } from "bun:test";
import type { MemorySideTable } from "./holders";
import { MemoryWalker } from "./walk";

const MIB = 1024 * 1024;
const text = (bytes: number, fill = 97) => Buffer.alloc(bytes, fill).toString("latin1");
const walker = (tables: MemorySideTable[] = [], maxVisited = 1_000_000) =>
	new MemoryWalker({ maxVisited, deadlineAt: Date.now() + 10_000 }, tables);

test("strings, nested containers and buffers are counted at their size", async () => {
	const held = await walker().measure(
		new Map<string, unknown>([
			["text", { rows: [{ text: text(MIB) }] }],
			["wide", new Set(["中".repeat(MIB / 2)])],
			["bytes", Buffer.alloc(MIB)],
			["view", new Uint8Array(new ArrayBuffer(MIB), 0, 8)],
		]),
	);
	expect(held.bytes).toBeGreaterThan(4 * MIB);
	expect(held.bytes).toBeLessThan(4.1 * MIB);
	expect(Math.round(held.stringBytes / MIB)).toBe(2);
	expect(Math.round(held.bufferBytes / MIB)).toBe(2);
});

test("what two holders share counts for the first one only", async () => {
	const shared = { text: text(MIB) };
	const walk = walker();
	expect((await walk.measure([shared])).bytes).toBeGreaterThan(MIB);
	expect((await walk.measure([shared, { copy: shared.text }])).bytes).toBeLessThan(1024);
});

test("functions are counted, because what they capture is not", async () => {
	const captured = text(MIB);
	const keep = () => captured;
	const held = await walker().measure([{ keep }, { again: keep }]);
	expect(held.functions).toBe(1);
	expect(held.bytes).toBeLessThan(1024);
});

test("getters and proxies are not run", async () => {
	let ran = 0;
	const lazy = Object.defineProperty({}, "value", { enumerable: true, get: () => ++ran });
	const proxy = new Proxy({}, { ownKeys: () => (++ran, []), get: () => ++ran });
	await walker().measure([lazy, proxy, Promise.resolve(text(MIB)), new WeakRef(shared)]);
	expect(ran).toBe(0);
});
const shared = {};

test("a side table is charged under its own name", async () => {
	const fragments = new WeakMap<object, unknown>();
	const row = { id: 1 };
	fragments.set(row, { text: text(MIB) });
	const walk = walker([{ name: "fragments", lookup: (owner) => fragments.get(owner) }]);
	expect((await walk.measure([row])).bytes).toBeLessThan(1024);
	expect(walk.sideTotals[0].name).toBe("fragments");
	expect(walk.sideTotals[0].held.bytes).toBeGreaterThan(MIB);
});

test("a large graph yields to the event loop and stops at its limit", async () => {
	const rows = Array.from({ length: 300_000 }, (_, id) => ({ id, tags: [`t${id}`] }));
	let ticks = 0;
	const timer = setInterval(() => ticks++, 1);
	const whole = walker();
	await whole.measure(rows);
	clearInterval(timer);
	expect(whole.stopped).toBeNull();
	expect(ticks).toBeGreaterThan(3);

	const limited = walker([], 1000);
	expect((await limited.measure(rows)).objects).toBeLessThanOrEqual(1000);
	expect(limited.stopped).toBe("objects");
});
