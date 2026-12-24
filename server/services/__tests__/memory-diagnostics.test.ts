import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { hotSafe } from "../../lib/hot-safe";
import { registerMemoryHolder } from "../../lib/memory/holders";
import { WorkerHandle } from "../../lib/worker-runtime/lifecycle";
import { collectMemoryReport, recordMemorySample } from "../memory-diagnostics";

const MIB = 1024 * 1024;
const text = (bytes: number) => Buffer.alloc(bytes, 97).toString("latin1");
const handles: WorkerHandle<unknown>[] = [];

async function startWorker(source: string) {
	const handle = WorkerHandle.thread(source, { eval: true });
	handles.push(handle);
	await new Promise((resolve) => handle.resource.once("message", resolve));
	return handle;
}

afterEach(async () => {
	await Promise.all(handles.splice(0).map((handle) => handle.close()));
});

test("a report names caches, sessions and threads, and its parts add up", async () => {
	hotSafe("test.memory.pinned", () => ({ text: text(3 * MIB) }));
	registerMemoryHolder({
		name: "Test cache",
		perSession: true,
		limitBytes: 64 * MIB,
		read: () => [
			["narrator-a", { secretKey: text(5 * MIB) }],
			["narrator-b", { secretKey: text(2 * MIB) }],
		],
	});
	await startWorker(`
		const { parentPort } = require("node:worker_threads");
		globalThis.kept = Buffer.alloc(${8 * MIB}, 98).toString("latin1");
		Bun.gc(true);
		parentPort.on("message", () => {});
		parentPort.postMessage("ready");
	`);
	await recordMemorySample();

	const report = await collectMemoryReport({ gc: true });
	const parts = Object.values(report.account.parts);
	expect(parts.reduce((sum, bytes) => sum + bytes, 0)).toBe(report.account.totalBytes);
	expect(report.account.totalBytes).toBeGreaterThan(8 * MIB);
	expect(report.gc?.before.totalBytes).toBeGreaterThan(0);

	const held = new Map(report.holders.items.map((item) => [item.name, item]));
	expect(held.get("Test cache")).toMatchObject({ entries: 2, limitBytes: 64 * MIB });
	expect(held.get("Test cache")?.bytes).toBeGreaterThan(7 * MIB);
	expect(held.get("test.memory.pinned")?.bytes).toBeGreaterThan(3 * MIB);
	expect(report.sessions[0].narratorId).toBe("narrator-a");
	expect(report.sessions[0].holders["Test cache"]).toBeGreaterThan(5 * MIB);

	const worker = report.workers.find(({ name }) => name === "inline");
	expect(worker).toMatchObject({ messages: 1 });
	expect(worker?.heap?.usedBytes).toBeGreaterThan(8 * MIB);
	expect(report.account.parts.workerHeaps).toBeGreaterThan(8 * MIB);
	expect(report.samples.at(-1)?.totalBytes).toBeGreaterThan(0);
	// Meant to be pasted into a bug report: names and sizes, never contents or property names.
	const copied = JSON.stringify(report);
	expect(copied).not.toContain("aaaaaaaa");
	expect(copied).not.toContain("secretKey");
});

test("pages cached by SQLite connections are told apart", async () => {
	const db = new Database(":memory:");
	db.run("CREATE TABLE t (b TEXT)");
	const before = (await collectMemoryReport({ gc: false })).account.parts.sqlitePages;
	db.run(
		"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) INSERT INTO t SELECT hex(zeroblob(2000)) FROM n",
	);
	const after = (await collectMemoryReport({ gc: false })).account.parts.sqlitePages;
	db.close();
	expect(after - before).toBeGreaterThan(6 * MIB);
});

test("a thread too busy to answer is listed without a heap, and a second report is refused", async () => {
	const worker = await startWorker(`
		const { parentPort } = require("node:worker_threads");
		parentPort.on("message", () => { const end = Date.now() + 2500; while (Date.now() < end); });
		parentPort.postMessage("ready");
	`);
	worker.resource.postMessage("spin");
	await Bun.sleep(100);
	const running = collectMemoryReport({ gc: false });
	await expect(collectMemoryReport({ gc: false })).rejects.toMatchObject({
		code: "MEMORY_REPORT_BUSY",
	});
	const report = await running;
	expect(report.workers.find(({ name }) => name === "inline")?.heap).toBeNull();
	await collectMemoryReport({ gc: false });
});
