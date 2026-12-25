import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SHARE_HTML_MAX_BYTES } from "../../shared/share-preview";
import {
	closeSharePreviewHtmlWorkers,
	renderShareHtml,
	resetSharePreviewHtmlWorkersForTests,
	sharePreviewHtmlWorkerStats,
} from "./share-preview-html";
import { WorkerHandle } from "./worker-runtime/lifecycle";

const nativeThread = WorkerHandle.thread;
let directory: string;
let handles: ReturnType<typeof WorkerHandle.thread>[];
let spawns: ReturnType<typeof spyOn<typeof WorkerHandle, "thread">>;

beforeEach(async () => {
	await resetSharePreviewHtmlWorkersForTests();
	directory = await mkdtemp(join(tmpdir(), "nf-share-preview-"));
	handles = [];
	spawns = spyOn(WorkerHandle, "thread").mockImplementation((entry, options) => {
		const handle = nativeThread(entry, options);
		handles.push(handle);
		return handle;
	});
});
afterEach(async () => {
	await closeSharePreviewHtmlWorkers();
	spawns.mockRestore();
	for (const handle of handles) expect(typeof (await handle.exited)).toBe("number");
	expect(sharePreviewHtmlWorkerStats()).toMatchObject({ active: 0, queued: 0, workers: 0 });
	await resetSharePreviewHtmlWorkersForTests();
	await rm(directory, { recursive: true, force: true });
});
async function page(name: string, html: string) {
	const path = join(directory, name);
	await writeFile(path, html);
	return path;
}
async function workerFixture(body: string) {
	const path = join(directory, "fake-worker.ts");
	await writeFile(path, `import { parentPort } from "node:worker_threads";\n${body}`);
	spawns.mockImplementation((_entry, options) => {
		const handle = nativeThread(path, options);
		handles.push(handle);
		return handle;
	});
}

test("a clean preview returns its Worker for the next path; a failed one retires it", async () => {
	const first = await page("a.html", "<p>one<script>alert(1)</script></p>");
	const second = await page("b.html", "<b>two</b>");
	expect(await renderShareHtml(first, new AbortController().signal)).toMatchObject({
		html: "<p>one</p>",
	});
	expect(await renderShareHtml(second, new AbortController().signal)).toMatchObject({
		html: "<b>two</b>",
	});
	expect(spawns).toHaveBeenCalledTimes(1);
	expect(sharePreviewHtmlWorkerStats()).toMatchObject({ workers: 1, idle: 1, reused: 1 });
	const large = await page("large.html", "x".repeat(SHARE_HTML_MAX_BYTES + 1));
	await expect(renderShareHtml(large, new AbortController().signal)).rejects.toMatchObject({
		code: "SHARE_PREVIEW_FAILED",
	});
	expect(typeof (await handles[0]?.exited)).toBe("number");
	expect(sharePreviewHtmlWorkerStats()).toMatchObject({ workers: 0 });
	expect(await renderShareHtml(second, new AbortController().signal)).toMatchObject({
		html: "<b>two</b>",
	});
	expect(spawns).toHaveBeenCalledTimes(2);
});

test("worker creation failure rejects without sanitizing on the main thread", async () => {
	spawns.mockImplementation(() => {
		throw new Error("Worker creation unavailable");
	});
	const path = await page("a.html", "<p>one</p>");
	await expect(renderShareHtml(path, new AbortController().signal)).rejects.toThrow(
		"Worker creation unavailable",
	);
	expect(spawns).toHaveBeenCalledTimes(1);
	expect(sharePreviewHtmlWorkerStats()).toMatchObject({ workers: 0 });
});

test("a Worker that dies mid-preview is retired and never answered locally", async () => {
	await workerFixture(
		`parentPort.on("message", () => process.exit(3));\nparentPort.postMessage({ready:true});`,
	);
	const path = await page("a.html", "<p>one</p>");
	await expect(renderShareHtml(path, new AbortController().signal)).rejects.toThrow("exited");
	expect(handles).toHaveLength(1);
	expect(sharePreviewHtmlWorkerStats()).toMatchObject({ workers: 0 });
});

test("cancelling a running preview terminates the reused Worker", async () => {
	const path = await page("a.html", "<p>one</p>");
	expect(await renderShareHtml(path, new AbortController().signal)).toMatchObject({
		html: "<p>one</p>",
	});
	const warm = handles[0];
	const stalled = join(directory, "stalled.html");
	await writeFile(stalled, "<p>stalled</p>");
	// Hold the warm thread's next request so the caller's cancellation lands mid-run.
	const dispatched = Promise.withResolvers<void>();
	const post = spyOn(warm.resource, "postMessage").mockImplementation(() => {
		dispatched.resolve();
	});
	const controller = new AbortController();
	const running = renderShareHtml(stalled, controller.signal);
	try {
		await dispatched.promise;
		controller.abort(new Error("caller left"));
		await expect(running).rejects.toMatchObject({ code: "SHARE_PREVIEW_TIMEOUT" });
		expect(typeof (await warm.exited)).toBe("number");
		expect(spawns).toHaveBeenCalledTimes(1);
		expect(sharePreviewHtmlWorkerStats()).toMatchObject({ workers: 0 });
	} finally {
		post.mockRestore();
	}
});

test("a closed pool refuses previews without creating a Worker", async () => {
	await closeSharePreviewHtmlWorkers();
	const path = await page("a.html", "<p>one</p>");
	await expect(renderShareHtml(path, new AbortController().signal)).rejects.toMatchObject({
		code: "SHARE_PREVIEW_FAILED",
	});
	expect(spawns).not.toHaveBeenCalled();
});
