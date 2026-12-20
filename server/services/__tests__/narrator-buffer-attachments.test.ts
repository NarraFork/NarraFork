import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
/**
 * Attachments of a queued (buffered) message: what clients can see, and what an
 * in-place edit does to the files on disk.
 *
 * The user-visible gap this pins: images and text files were fully persisted, but
 * the queue summary reported only `imageCount`, so nobody could tell what was
 * attached to a pending message — let alone change it. Editing then had to grow
 * real file handling, which is where the invariants below start to matter.
 *
 * The most important one is the LAST test: the normal end-of-loop cleanup path
 * (`dbClearAllBuffered`) runs AFTER the queue was consumed, when the images have
 * already become content of persisted history messages. Deleting uploads there
 * would turn every `imageId` in that history into a permanent dead link, so that
 * path must never touch image files.
 *
 * NOTE — test isolation: this file exercises the REAL narrator-buffer,
 * narrator-session-state, subagent-executor, and lib/uploads modules. Sibling
 * suites (spec-edit-interject, subagent-resume, edit-regen-revert,
 * loop-danger-reflection-failure) register process-global doubles of those same
 * modules, and Bun's mock.module re-patches the shared module's live bindings
 * across the whole process — so when a full-directory run co-schedules them, the
 * doubles reach this file's bindings and these assertions fail even though the
 * production code is correct. This is a known Bun test-infra limitation, not a
 * defect under test: run this file on its own
 * (`bun test server/services/__tests__/narrator-buffer-attachments.test.ts`) to
 * see the authoritative green result.
 */
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { getTestDb } from "../../../tests/setup";
import { narratorBufferedMessages, narrators } from "../../db/schema";
import * as pool from "../../lib/db-worker/pool";
import type { PostgresRuntimeQueue } from "../agent-runtime/postgres-runtime-queue";
import { bindRuntimeQueue } from "../agent-runtime/runtime-queue-port";
import { captureWorkerRejectionThrower, getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

// Isolate ~/.narrafork so buffered-files and uploads land in a temp tree.
const HOME = mkdtempSync(join(tmpdir(), "nf-buffer-attach-"));
process.env.NARRAFORK_HOME = HOME;

// This file binds the REAL narrator-buffer, narrator-session-state, and
// subagent-executor modules at module scope, exactly like the sibling
// narrator-buffer-admission.test.ts. The destructured references are captured at
// import time; later mock.module registrations by other suites replace the
// REGISTRY entry, not these already-bound references. So the doubles that
// spec-edit-interject / subagent-resume / edit-regen-revert register globally do
// not reach this file's bindings — as long as this file does NOT re-import them
// after such a double is active. That is why there is deliberately no
// beforeEach re-import here.
const {
	cleanupBufferedTextFiles,
	cleanupBufferedTextFilesAsync,
	clearBufferedMessages,
	enqueueBufferedMessage,
	projectMailboxUserMessage,
	releaseBufferedMessage,
	reorderBufferedMessages,
	dbClearAllBuffered,
	deleteBufferedTextFile,
	getBufferedMessages,
	persistAdditionalBufferedTextFiles,
	pushBufferedMessage,
	removeBufferedMessage,
	retryBufferedMessage,
	reconcileBufferedStaging,
	toBufferSummary,
	updateBufferedMessage,
} = await import("../narrator-buffer");
const { activeNarrators } = await import("../narrator-session-state");
const { getImagePath, saveUploadedImage, setUploadsDirForTests } =
	await import("../../lib/uploads");
// Staging resolves its root from NARRAFORK_HOME (set to HOME above), so staged
// uploads in these tests land in the same isolated temp tree.
const { findStagedAttachment, stageAttachment, stagedAttachmentAsFile } =
	await import("../../lib/attachment-staging");

test("composer layout survives cold durable queue projection, summary stays small, and legacy edits clear it", async () => {
	const document = {
		version: 1 as const,
		paragraphs: [{ children: [{ type: "text" as const, text: "rich" }] }],
		assets: [],
	};
	const result = await enqueueBufferedMessage(
		NARRATOR_ID,
		"rich",
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		"back",
		undefined,
		undefined,
		"fifo",
		undefined,
		undefined,
		document,
	);
	const row = db
		.select()
		.from(narratorBufferedMessages)
		.where(eq(narratorBufferedMessages.id, result.id))
		.get();
	if (!row) throw new Error("Missing buffered row");
	const projected = projectMailboxUserMessage(row);
	expect(projected.composerDocument).toEqual(document);
	const descriptors = Object.getOwnPropertyDescriptors(projected);
	Object.defineProperty(projected, "composerDocument", {
		get() {
			throw new Error("summary read full document");
		},
		configurable: true,
	});
	expect(JSON.stringify(toBufferSummary([projected]))).not.toContain("paragraphs");
	Object.defineProperties(projected, descriptors);
	expect(await updateBufferedMessage(NARRATOR_ID, result.id, "legacy")).toBe(true);
	const changed = db
		.select()
		.from(narratorBufferedMessages)
		.where(eq(narratorBufferedMessages.id, result.id))
		.get();
	if (!changed) throw new Error("Missing edited row");
	expect(projectMailboxUserMessage(changed).composerDocument).toBeUndefined();
	expect(
		await captureWorkerRejectionThrower(
			enqueueBufferedMessage(
				NARRATOR_ID,
				"mismatch",
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"back",
				undefined,
				undefined,
				"fifo",
				undefined,
				undefined,
				document,
			),
		),
	).toThrow("does not match");
	await removeBufferedMessage(NARRATOR_ID, result.id);
});

test("ZIP MIME alias survives durable queue reload and editing a kept attachment", async () => {
	const zip = new File(["PK archive bytes"], "archive.zip", {
		type: "application/x-zip-compressed",
	});
	const body = new FormData();
	body.append("textFiles", new File([zip], zip.name, { type: "application/zip" }));
	const parsed = await new Request("http://localhost", { method: "POST", body }).formData();
	const files = parsed.getAll("textFiles") as File[];
	const document = {
		version: 1 as const,
		paragraphs: [{ children: [{ type: "attachment" as const, id: "node", assetId: "asset" }] }],
		assets: [
			{
				id: "asset",
				kind: "textFile" as const,
				name: zip.name,
				size: zip.size,
				mimeType: zip.type,
			},
		],
	};
	const result = await enqueueBufferedMessage(
		NARRATOR_ID,
		"",
		undefined,
		undefined,
		undefined,
		undefined,
		files,
		"back",
		undefined,
		undefined,
		"fifo",
		undefined,
		undefined,
		document,
	);
	const [reloaded] = await getBufferedMessages(NARRATOR_ID);
	expect(reloaded.composerDocument).toEqual(document);
	expect(reloaded.textFiles?.[0].type).toBe("application/zip");
	expect(
		await updateBufferedMessage(NARRATOR_ID, result.id, "", { composerDocument: document }),
	).toBe(true);
	const [edited] = await getBufferedMessages(NARRATOR_ID);
	expect(edited.composerDocument).toEqual(document);
	expect(edited.textFiles?.[0].type).toBe("application/zip");
	await removeBufferedMessage(NARRATOR_ID, result.id);
});

const NARRATOR_ID = "buffer-attach-narrator";
const SUBAGENT_ID = "buffer-attach-subagent";
for (const id of [NARRATOR_ID, SUBAGENT_ID]) {
	db.insert(narrators)
		.values({ id, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
		.run();
}

beforeAll(() => {
	setUploadsDirForTests(join(HOME, "uploads"));
});

afterAll(async () => {
	await fixture.close();
	setUploadsDirForTests(null);
	rmSync(HOME, { recursive: true, force: true });
});

/** A narrator must be busy for the queue to accept anything. */
function registerLiveLoop(narratorId: string): void {
	activeNarrators.set(narratorId, {
		narratorId,
		alive: true,
		_loopRunning: true,
	} as unknown as NonNullable<ReturnType<typeof activeNarrators.get>>);
}

/** Minimal valid 1×1 PNG, so the upload pipeline's content sniffing accepts it. */
const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/wFPqZqPAAAAAElFTkSuQmCC",
	"base64",
);

function pngFile(name: string): File {
	return new File([PNG_1X1], name, { type: "image/png" });
}

function textFile(name: string, body = "hello"): File {
	return new File([body], name, { type: "text/plain" });
}

async function readImagesJson(messageId: string): Promise<unknown> {
	const row = await db
		.select({ imagesJson: narratorBufferedMessages.imagesJson })
		.from(narratorBufferedMessages)
		.where(eq(narratorBufferedMessages.id, messageId))
		.get();
	return row?.imagesJson ? JSON.parse(row.imagesJson) : null;
}

async function readTextFilePathsJson(
	messageId: string,
): Promise<Array<{ filename: string; path: string; size: number }> | null> {
	const row = await db
		.select({ json: narratorBufferedMessages.textFilePathsJson })
		.from(narratorBufferedMessages)
		.where(eq(narratorBufferedMessages.id, messageId))
		.get();
	return row?.json ? JSON.parse(row.json) : null;
}

afterEach(async () => {
	bindRuntimeQueue(undefined);
	activeNarrators.clear();
	await clearBufferedMessages(SUBAGENT_ID);
	sqlite.run("DELETE FROM narrator_buffered_messages");
});

test("clearing fifty attachments batches ownership reads with two read workers", async () => {
	const previousConcurrency = process.env.NARRAFORK_DB_WORKER_CONCURRENCY;
	process.env.NARRAFORK_DB_WORKER_CONCURRENCY = "2";
	await pool.resetDbWorkerPoolForTest();
	let probe: ReturnType<typeof spyOn> | undefined;
	try {
		expect(pool.getConfiguredConcurrency()).toBe(2);
		const directories: string[] = [];
		for (let i = 0; i < 50; i++) {
			await enqueueBufferedMessage(NARRATOR_ID, `message ${i}`, undefined, null, null, null, [
				textFile(`${i}.md`, "attachment"),
			]);
		}
		for (const row of db.select().from(narratorBufferedMessages).all()) {
			const stagingId = JSON.parse(row.metadataJson ?? "{}").stagingId;
			if (stagingId) directories.push(join(HOME, "buffered-files", stagingId));
		}
		expect(directories).toHaveLength(50);
		const original = pool.runReadTask;
		let reads = 0;
		probe = spyOn(pool, "runReadTask").mockImplementation(((path, params, options) => {
			reads++;
			return original(path, params, options);
		}) as typeof pool.runReadTask);
		await clearBufferedMessages(NARRATOR_ID);
		expect(reads).toBeLessThanOrEqual(4);
		expect(directories.every((path) => !existsSync(path))).toBe(true);
		expect(await getBufferedMessages(NARRATOR_ID)).toEqual([]);
	} finally {
		probe?.mockRestore();
		if (previousConcurrency === undefined) delete process.env.NARRAFORK_DB_WORKER_CONCURRENCY;
		else process.env.NARRAFORK_DB_WORKER_CONCURRENCY = previousConcurrency;
		await pool.resetDbWorkerPoolForTest();
	}
});

test("a cleanup Worker failure after cancellation remains retryable", async () => {
	await enqueueBufferedMessage(NARRATOR_ID, "retry cleanup", undefined, null, null, null, [
		textFile("retry.md", "attachment"),
	]);
	const row = db.select().from(narratorBufferedMessages).get();
	if (!row) throw new Error("Missing buffered row");
	db.update(narratorBufferedMessages)
		.set({ dedupeExpiresAt: "2000-01-01T00:00:00.000Z" })
		.where(eq(narratorBufferedMessages.id, row.id))
		.run();
	const { createMailboxStore } = await import("../agent-runtime/mailbox");
	const store = createMailboxStore(db);
	const directory = join(HOME, "buffered-files", JSON.parse(row.metadataJson ?? "{}").stagingId);
	const original = pool.runReadTask;
	const failure = new pool.DbReadTaskTimeoutError("cleanup timed out");
	let reads = 0;
	const probe = spyOn(pool, "runReadTask").mockImplementation(((path, params, options) => {
		if (++reads === 2) return Promise.reject(failure);
		return original(path, params, options);
	}) as typeof pool.runReadTask);
	try {
		expect(await captureWorkerRejectionThrower(clearBufferedMessages(NARRATOR_ID))).toThrow(
			"cleanup timed out",
		);
	} finally {
		probe.mockRestore();
	}
	expect(db.select().from(narratorBufferedMessages).get()?.state).toBe("cancelled");
	expect(store.collectTombstones([row.id], () => true)).toBe(0);
	expect(existsSync(directory)).toBe(true);
	await clearBufferedMessages(NARRATOR_ID);
	expect(existsSync(directory)).toBe(false);
	expect(db.select().from(narratorBufferedMessages).get()?.metadataJson).toBeNull();
	expect(store.collectTombstones([row.id], () => true)).toBe(1);
	await clearBufferedMessages(NARRATOR_ID);
});

test("a filesystem cleanup failure retains cancelled staging for the next clear", async () => {
	await enqueueBufferedMessage(NARRATOR_ID, "retry unlink", undefined, null, null, null, [
		textFile("retry.md", "attachment"),
	]);
	const row = db.select().from(narratorBufferedMessages).get();
	if (!row) throw new Error("Missing buffered row");
	const directory = join(HOME, "buffered-files", JSON.parse(row.metadataJson ?? "{}").stagingId);
	const original = fs.rmSync;
	const probe = spyOn(fs, "rmSync").mockImplementation((...args) => {
		if (String(args[0]) === directory) throw new Error("unlink denied");
		return original(...args);
	});
	try {
		expect(await captureWorkerRejectionThrower(clearBufferedMessages(NARRATOR_ID))).toThrow(
			"unlink denied",
		);
	} finally {
		probe.mockRestore();
	}
	expect(existsSync(directory)).toBe(true);
	expect(db.select().from(narratorBufferedMessages).get()?.state).toBe("cancelled");
	await clearBufferedMessages(NARRATOR_ID);
	expect(existsSync(directory)).toBe(false);
	expect(db.select().from(narratorBufferedMessages).get()?.metadataJson).toBeNull();
});

describe("toBufferSummary — attachments are visible to clients", () => {
	test("reports full image metadata and sized, positionally-keyed text files", async () => {
		registerLiveLoop(NARRATOR_ID);
		const imageA = await saveUploadedImage(NARRATOR_ID, pngFile("a.png"));
		const imageB = await saveUploadedImage(NARRATOR_ID, pngFile("b.png"));

		const pushed = await pushBufferedMessage(
			NARRATOR_ID,
			"look at these",
			[imageA, imageB],
			null,
			null,
			null,
			[textFile("notes.md", "0123456789")],
		);
		expect(pushed.ok).toBe(true);

		const [summary] = toBufferSummary(await getBufferedMessages(NARRATOR_ID));

		expect(summary.imageCount).toBe(2);
		expect(summary.images).toEqual([
			{
				imageId: imageA.imageId,
				filename: "a.png",
				mediaType: "image/png",
				width: 1,
				height: 1,
				uploadNarratorId: NARRATOR_ID,
			},
			{
				imageId: imageB.imageId,
				filename: "b.png",
				mediaType: "image/png",
				width: 1,
				height: 1,
				uploadNarratorId: NARRATOR_ID,
			},
		]);
		expect(summary.textFiles).toEqual([{ index: 0, filename: "notes.md", size: 10 }]);
	});

	test("a queue durably preserves same-named attachment contents", async () => {
		await enqueueBufferedMessage(SUBAGENT_ID, "queued", undefined, null, null, null, [
			textFile("dup.md", "aa"),
			textFile("dup.md", "bbbb"),
		]);

		const [summary] = toBufferSummary(await getBufferedMessages(SUBAGENT_ID));

		// Same filename twice: only the index tells them apart, which is why the
		// keep key is positional rather than name-based.
		expect(summary.textFiles).toEqual([
			{ index: 0, filename: "dup.md", size: 2 },
			{ index: 1, filename: expect.stringMatching(/^dup_.+\.md$/), size: 4 },
		]);
	});

	test("a message with no attachments reports empty arrays, not undefined", async () => {
		registerLiveLoop(NARRATOR_ID);
		await pushBufferedMessage(NARRATOR_ID, "plain text");

		const [summary] = toBufferSummary(await getBufferedMessages(NARRATOR_ID));

		expect(summary.imageCount).toBe(0);
		expect(summary.images).toEqual([]);
		expect(summary.textFiles).toEqual([]);
	});
});

describe("updateBufferedMessage — editing attachments", () => {
	test("replaces the image set in memory and in the DB row", async () => {
		registerLiveLoop(NARRATOR_ID);
		const kept = await saveUploadedImage(NARRATOR_ID, pngFile("kept.png"));
		const dropped = await saveUploadedImage(NARRATOR_ID, pngFile("dropped.png"));
		const pushed = await pushBufferedMessage(NARRATOR_ID, "before", [kept, dropped]);
		const added = await saveUploadedImage(NARRATOR_ID, pngFile("added.png"));

		const ok = await updateBufferedMessage(NARRATOR_ID, pushed.id, "after", {
			images: [kept, added],
		});

		expect(ok).toBe(true);
		const [message] = await getBufferedMessages(NARRATOR_ID);
		expect(message.text).toBe("after");
		expect(message.images?.map((i) => i.imageId)).toEqual([kept.imageId, added.imageId]);
		expect(await readImagesJson(pushed.id)).toMatchObject([
			{ imageId: kept.imageId },
			{ imageId: added.imageId },
		]);
	});

	test("clearing every image nulls the DB column rather than storing an empty array", async () => {
		registerLiveLoop(NARRATOR_ID);
		const image = await saveUploadedImage(NARRATOR_ID, pngFile("only.png"));
		const pushed = await pushBufferedMessage(NARRATOR_ID, "text and image", [image]);

		await updateBufferedMessage(NARRATOR_ID, pushed.id, "text only", { images: [] });

		expect((await getBufferedMessages(NARRATOR_ID))[0].images).toBeUndefined();
		expect(await readImagesJson(pushed.id)).toBeNull();
	});

	test("omitting the attachment options leaves attachments untouched", async () => {
		registerLiveLoop(NARRATOR_ID);
		const image = await saveUploadedImage(NARRATOR_ID, pngFile("keep.png"));
		const pushed = await pushBufferedMessage(NARRATOR_ID, "before", [image], null, null, null, [
			textFile("keep.md"),
		]);

		// This is the long-standing text-only path (WS `update_buffer`); it must not
		// drop attachments the caller never mentioned.
		await updateBufferedMessage(NARRATOR_ID, pushed.id, "after");

		const [message] = await getBufferedMessages(NARRATOR_ID);
		expect(message.text).toBe("after");
		expect(message.images?.map((i) => i.imageId)).toEqual([image.imageId]);
		expect(message._savedFiles?.map((f) => f.filename)).toEqual(["keep.md"]);
		expect(await readImagesJson(pushed.id)).toMatchObject([{ imageId: image.imageId }]);
	});

	test("a removed text file is deleted from disk while kept ones survive", async () => {
		registerLiveLoop(NARRATOR_ID);
		const pushed = await pushBufferedMessage(
			NARRATOR_ID,
			"two files",
			undefined,
			null,
			null,
			null,
			[textFile("kept.md"), textFile("dropped.md")],
		);
		const saved = (await getBufferedMessages(NARRATOR_ID))[0]._savedFiles ?? [];
		expect(saved).toHaveLength(2);
		const [keptFile, droppedFile] = saved;
		expect(existsSync(keptFile.path)).toBe(true);
		expect(existsSync(droppedFile.path)).toBe(true);

		await updateBufferedMessage(NARRATOR_ID, pushed.id, "one file", {
			textFiles: [],
			savedFiles: [keptFile],
		});
		await deleteBufferedTextFile(droppedFile);

		expect(existsSync(keptFile.path)).toBe(true);
		expect(existsSync(droppedFile.path)).toBe(false);
		expect(await readTextFilePathsJson(pushed.id)).toEqual([keptFile]);
	});

	test("a newly attached file cannot overwrite a kept file of the same name", async () => {
		registerLiveLoop(NARRATOR_ID);
		const pushed = await pushBufferedMessage(NARRATOR_ID, "one file", undefined, null, null, null, [
			textFile("notes.md", "original"),
		]);
		const [keptFile] = (await getBufferedMessages(NARRATOR_ID))[0]._savedFiles ?? [];

		const created = await persistAdditionalBufferedTextFiles(
			pushed.id,
			[textFile("notes.md", "replacement")],
			[keptFile.filename],
		);

		expect(created).toHaveLength(1);
		expect(created[0].path).not.toBe(keptFile.path);
		expect(await Bun.file(keptFile.path).text()).toBe("original");
		expect(await Bun.file(created[0].path).text()).toBe("replacement");
	});

	test("returns false for an unknown message id", async () => {
		registerLiveLoop(NARRATOR_ID);
		await pushBufferedMessage(NARRATOR_ID, "queued");

		expect(await updateBufferedMessage(NARRATOR_ID, "no-such-id", "edited")).toBe(false);
		expect(await updateBufferedMessage("no-such-narrator", "no-such-id", "edited")).toBe(false);
	});
});

describe("updateBufferedMessage — attachment overwrite", () => {
	test("replaces images and text files", async () => {
		const queued = await enqueueBufferedMessage(
			SUBAGENT_ID,
			"before",
			[{ imageId: "old", filename: "old.png", mediaType: "image/png" }],
			null,
			null,
			null,
			[textFile("old.md")],
		);

		const savedFiles = await persistAdditionalBufferedTextFiles(
			queued.id,
			[textFile("new.md")],
			[],
		);
		const ok = await updateBufferedMessage(SUBAGENT_ID, queued.id, "after", {
			images: [{ imageId: "new", filename: "new.png", mediaType: "image/png" }],
			savedFiles,
		});

		expect(ok).toBe(true);
		const [message] = await getBufferedMessages(SUBAGENT_ID);
		expect(message.text).toBe("after");
		expect(message.images?.map((i) => i.imageId)).toEqual(["new"]);
		expect(message._savedFiles?.map((f) => f.filename)).toEqual(["new.md"]);
	});

	test("a text-only edit leaves attachments in place", async () => {
		const queued = await enqueueBufferedMessage(SUBAGENT_ID, "before", [
			{ imageId: "keep", filename: "keep.png", mediaType: "image/png" },
		]);

		await updateBufferedMessage(SUBAGENT_ID, queued.id, "after");

		expect((await getBufferedMessages(SUBAGENT_ID))[0].images?.map((i) => i.imageId)).toEqual([
			"keep",
		]);
	});
});

describe("queue teardown must not delete uploaded images", () => {
	test("dbClearAllBuffered leaves image files on disk", async () => {
		// This runs at the END of a loop, after the queue was consumed into real
		// history messages. Those messages reference the same imageId, so removing
		// the file here would break already-persisted history irreversibly.
		registerLiveLoop(NARRATOR_ID);
		const image = await saveUploadedImage(NARRATOR_ID, pngFile("consumed.png"));
		await pushBufferedMessage(NARRATOR_ID, "consumed message", [image]);
		const imagePath = getImagePath(NARRATOR_ID, image.imageId);
		expect(imagePath).not.toBeNull();

		await dbClearAllBuffered(NARRATOR_ID);

		expect(existsSync(imagePath as string)).toBe(true);
	});

	test("removeBufferedMessage also leaves image files alone", async () => {
		registerLiveLoop(NARRATOR_ID);
		const image = await saveUploadedImage(NARRATOR_ID, pngFile("cancelled.png"));
		const pushed = await pushBufferedMessage(NARRATOR_ID, "cancel me", [image]);
		const imagePath = getImagePath(NARRATOR_ID, image.imageId);

		expect(await removeBufferedMessage(NARRATOR_ID, pushed.id)).toBe(true);

		// Image orphan collection on cancel is deliberately out of scope here: only
		// the edit path, where exclusivity is certain, deletes uploads.
		expect(existsSync(imagePath as string)).toBe(true);
	});

	test("dbClearAllBuffered still removes persisted text files", async () => {
		registerLiveLoop(NARRATOR_ID);
		await pushBufferedMessage(NARRATOR_ID, "with file", undefined, null, null, null, [
			textFile("temp.md"),
		]);
		const [savedFile] = (await getBufferedMessages(NARRATOR_ID))[0]._savedFiles ?? [];
		expect(existsSync(savedFile.path)).toBe(true);

		await dbClearAllBuffered(NARRATOR_ID);

		// Unlike images, these live in a queue-owned scratch directory and are
		// copied into the worktree on consumption, so nothing else references them.
		expect(existsSync(savedFile.path)).toBe(false);
	});
});

describe("failed user recovery", () => {
	test("failed payload stays visible, explicit retry preserves identity and materializes once", async () => {
		const { createMailboxStore } = await import("../agent-runtime/mailbox");
		const { narratorMessages, narratorMessageRefs } = await import("../../db/schema");
		const store = createMailboxStore(db);
		const accepted = await enqueueBufferedMessage(NARRATOR_ID, "retry me");
		let oldClaim: Parameters<typeof store.failClaim>[0] | undefined;
		for (let attempt = 0; attempt < 5; attempt++) {
			const [row] = store.claimBatch(NARRATOR_ID, {
				token: `owner-${attempt}`,
				epoch: `epoch-${attempt}`,
			});
			const claim = projectMailboxUserMessage(row)._mailboxClaim;
			if (!claim) throw new Error("missing claim");
			oldClaim = claim;
			store.failClaim(claim, "attachment preparation failed");
		}
		expect(toBufferSummary(await getBufferedMessages(NARRATOR_ID))[0]).toMatchObject({
			state: "failed",
			error: "attachment preparation failed",
			text: "retry me",
		});
		expect(store.claimBatch(NARRATOR_ID, { token: "blocked", epoch: "blocked" })).toHaveLength(0);
		expect(await updateBufferedMessage(NARRATOR_ID, accepted.id, "fixed")).toBe(true);
		expect((await getBufferedMessages(NARRATOR_ID))[0].state).toBe("failed");
		expect(await retryBufferedMessage(NARRATOR_ID, accepted.id)).toBe(true);
		expect(await retryBufferedMessage(NARRATOR_ID, accepted.id)).toBe(false);
		const [row] = store.claimBatch(NARRATOR_ID, { token: "new-owner", epoch: "new-epoch" });
		const claim = projectMailboxUserMessage(row)._mailboxClaim;
		if (!claim || !oldClaim) throw new Error("missing claim");
		expect(() => store.failClaim(oldClaim, "stale")).toThrow();
		store.materialize(claim, (tx, current) => {
			const messageId = current.recipientMessageId as string;
			const refId = `failed-test-${messageId}`;
			tx.insert(narratorMessages)
				.values({
					id: messageId,
					narratorId: NARRATOR_ID,
					role: "user",
					contentText: current.text,
					contentJson: [{ type: "text", text: current.text }],
					createdAt: new Date().toISOString(),
				})
				.run();
			tx.insert(narratorMessageRefs)
				.values({ id: refId, narratorId: NARRATOR_ID, messageId, seq: 1 })
				.run();
			return { messageId, refId };
		});
		expect(await getBufferedMessages(NARRATOR_ID)).toHaveLength(0);
		expect((await store.getByDelivery(row.deliveryId as string))?.state).toBe("materialized");
		expect(store.claimBatch(NARRATOR_ID, { token: "again", epoch: "again" })).toHaveLength(0);
	});

	test("missing failed attachment cannot retry and cancel retains shared uploads", async () => {
		const { createMailboxStore } = await import("../agent-runtime/mailbox");
		const store = createMailboxStore(db);
		const image = await saveUploadedImage(NARRATOR_ID, pngFile("shared.png"));
		const pushed = await enqueueBufferedMessage(NARRATOR_ID, "missing", [image], null, null, null, [
			textFile("gone.md"),
		]);
		const message = (await getBufferedMessages(NARRATOR_ID))[0];
		for (let attempt = 0; attempt < 5; attempt++) {
			const [row] = store.claimBatch(NARRATOR_ID, { token: "owner", epoch: `missing-${attempt}` });
			const claim = projectMailboxUserMessage(row)._mailboxClaim;
			if (!claim) throw new Error("missing claim");
			store.failClaim(claim, "file missing");
		}
		const saved = message._savedFiles?.[0];
		if (!saved) throw new Error("missing saved file");
		rmSync(saved.path);
		expect(
			await captureWorkerRejectionThrower(retryBufferedMessage(NARRATOR_ID, pushed.id)),
		).toThrow("missing");
		expect((await getBufferedMessages(NARRATOR_ID))[0].state).toBe("failed");
		expect(await removeBufferedMessage(NARRATOR_ID, pushed.id)).toBe(true);
		expect(existsSync(getImagePath(NARRATOR_ID, image.imageId) as string)).toBe(true);
		expect(existsSync(join(HOME, "buffered-files", message._stagingId as string))).toBe(false);
	});
});

describe("persistent staging ownership", () => {
	test("ordinary-only reorder preserves guidance and agrees with display, peek and claim", async () => {
		const { createMailboxStore } = await import("../agent-runtime/mailbox");
		const { peekInbox } = await import("../agent-runtime/inbox");
		const store = createMailboxStore(db);
		const normal = await enqueueBufferedMessage(NARRATOR_ID, "normal");
		const priority = await enqueueBufferedMessage(
			NARRATOR_ID,
			"priority",
			undefined,
			null,
			null,
			null,
			undefined,
			"front",
		);
		const later = await enqueueBufferedMessage(NARRATOR_ID, "later");
		expect((await getBufferedMessages(NARRATOR_ID)).map((row) => row.id)).toEqual([
			priority.id,
			normal.id,
			later.id,
		]);
		expect((await peekInbox(NARRATOR_ID))?.id).toBe(priority.id);
		expect(await reorderBufferedMessages(NARRATOR_ID, [normal.id, priority.id, later.id])).toBe(
			false,
		);
		const desired = [priority.id, later.id, normal.id];
		expect(await reorderBufferedMessages(NARRATOR_ID, desired)).toBe(true);
		expect((await getBufferedMessages(NARRATOR_ID)).map((row) => row.id)).toEqual(desired);
		expect(
			toBufferSummary(await getBufferedMessages(NARRATOR_ID)).map((row) => row.queueMode),
		).toEqual(["tool", "turn", "turn"]);
		for (const id of desired) {
			expect((await peekInbox(NARRATOR_ID))?.id).toBe(id);
			const [claimed] = store.claimBatch(
				NARRATOR_ID,
				{ token: "sort", epoch: "sort" },
				{ count: 1 },
			);
			expect(claimed.id).toBe(id);
		}
	});
	test("back inputs retain global arrival order across task notices", async () => {
		const { createMailboxStore } = await import("../agent-runtime/mailbox");
		const store = createMailboxStore(db);
		const old = await enqueueBufferedMessage(NARRATOR_ID, "old");
		await removeBufferedMessage(NARRATOR_ID, old.id);
		store.enqueue({
			narratorId: NARRATOR_ID,
			kind: "task_notice",
			noticeKind: "agent",
			sourceKey: "global-order",
			text: "notice",
			projectedByteSize: 6,
		});
		await enqueueBufferedMessage(NARRATOR_ID, "later user");
		const [row] = store.claimBatch(
			NARRATOR_ID,
			{ token: "global-order", epoch: "global-order" },
			{ count: 1 },
		);
		expect(row.kind).toBe("task_notice");
		expect(row.text).toBe("notice");
	});
	test("partial File preparation failure rolls back files and never enqueues", async () => {
		const root = join(HOME, "buffered-files");
		const before = existsSync(root) ? readdirSync(root).sort() : [];
		const { MAX_TEXT_FILE_SIZE } = await import("@shared/text-file-types");
		// Just past the ceiling: the check is on the declared size and runs before
		// the write, so the payload stays a few bytes of real data.
		const tooLarge = textFile("too-large.md");
		Object.defineProperty(tooLarge, "size", { value: MAX_TEXT_FILE_SIZE + 1 });
		expect(
			await captureWorkerRejectionThrower(
				enqueueBufferedMessage(NARRATOR_ID, "failed", undefined, null, null, null, [
					textFile("first.md"),
					tooLarge,
				]),
			),
		).toThrow("size limit");
		expect(await getBufferedMessages(NARRATOR_ID)).toEqual([]);
		expect(readdirSync(root).sort()).toEqual(before);
	});

	// A staged upload only becomes the message's attachment once the mailbox row
	// commits. Releasing it at copy time meant a full queue (or a DB error) deleted
	// the upload the user's retry needed to claim.
	async function stagedFile(name: string) {
		const staged = await stageAttachment(new Blob(["staged body"]).stream(), {
			narratorId: NARRATOR_ID,
			filename: name,
		});
		return { staged, file: stagedAttachmentAsFile(staged) };
	}

	test("a full queue keeps the staged original for the retry", async () => {
		const { staged, file } = await stagedFile("big.log");
		bindRuntimeQueue({
			backend: "postgres",
			queue: {
				mailbox: {
					admitUserBuffered: async () => ({ status: "full" }),
					getByStagingId: async () => undefined,
				},
			} as unknown as PostgresRuntimeQueue,
		});
		const result = await enqueueBufferedMessage(
			NARRATOR_ID,
			"queued",
			undefined,
			null,
			null,
			null,
			[file],
		);
		expect(result).toMatchObject({ ok: false, full: true });
		expect(existsSync(staged.path)).toBe(true);
		expect(findStagedAttachment(NARRATOR_ID, staged.uploadId)?.size).toBe(staged.size);
	});

	test("an admission error keeps the staged original for the retry", async () => {
		const { staged, file } = await stagedFile("big.log");
		bindRuntimeQueue({
			backend: "postgres",
			queue: {
				mailbox: {
					admitUserBuffered: async () => {
						throw new Error("transaction rolled back");
					},
					getByStagingId: async () => undefined,
				},
			} as unknown as PostgresRuntimeQueue,
		});
		expect(
			await captureWorkerRejectionThrower(
				enqueueBufferedMessage(NARRATOR_ID, "queued", undefined, null, null, null, [file]),
			),
		).toThrow("transaction rolled back");
		expect(existsSync(staged.path)).toBe(true);
	});

	test("an accepted enqueue releases the staged original and keeps the mailbox copy", async () => {
		const { staged, file } = await stagedFile("big.log");
		const result = await enqueueBufferedMessage(
			NARRATOR_ID,
			"queued",
			undefined,
			null,
			null,
			null,
			[file],
		);
		expect(result.ok).toBe(true);
		expect(existsSync(staged.path)).toBe(false);
		const [message] = await getBufferedMessages(NARRATOR_ID);
		const [saved] = message?._savedFiles ?? [];
		expect(saved?.originalName).toBe("big.log");
		expect(saved && (await Bun.file(saved.path).text())).toBe("staged body");
	});

	test("clear cancels only pending user rows and preserves notice and tombstone", async () => {
		const { createMailboxStore } = await import("../agent-runtime/mailbox");
		const store = createMailboxStore(db);
		const notice = store.enqueue({
			narratorId: NARRATOR_ID,
			kind: "task_notice",
			noticeKind: "agent",
			sourceKey: "notice-clear",
			text: "completed",
			projectedByteSize: 9,
		});
		expect(notice.status).toBe("accepted");
		const removed = await enqueueBufferedMessage(NARRATOR_ID, "removed");
		await removeBufferedMessage(NARRATOR_ID, removed.id);
		await enqueueBufferedMessage(NARRATOR_ID, "pending");
		await dbClearAllBuffered(NARRATOR_ID);
		const rows = db
			.select()
			.from(narratorBufferedMessages)
			.where(eq(narratorBufferedMessages.narratorId, NARRATOR_ID))
			.all();
		expect(rows.find((row) => row.kind === "task_notice")?.state).toBe("queued");
		expect(rows.find((row) => row.id === removed.id)?.state).toBe("cancelled");
		expect(
			rows.filter((row) => row.kind === "user_input").every((row) => row.state === "cancelled"),
		).toBe(true);
	});
	test("row ids differ from staging ids and cancel removes the actual directory", async () => {
		const pushed = await enqueueBufferedMessage(NARRATOR_ID, "cold", undefined, null, null, null, [
			textFile("cold.md", "durable"),
		]);
		const [message] = await getBufferedMessages(NARRATOR_ID);
		expect(message.id).toBe(pushed.id);
		expect(message._stagingId).not.toBe(message.id);
		const path = message._savedFiles?.[0].path as string;
		expect(await message.textFiles?.[0].text()).toBe("durable");
		// A staging id without its marker cannot establish ownership. Retain the
		// payload without scanning mailbox metadata; cancellation uses the row id.
		rmSync(join(HOME, "buffered-files", message._stagingId as string, ".mailbox-owner.json"), {
			force: true,
		});
		await cleanupBufferedTextFiles(message._stagingId as string);
		expect(existsSync(path)).toBe(true);
		writeFileSync(
			join(HOME, "buffered-files", message._stagingId as string, ".mailbox-owner.json"),
			JSON.stringify({ rowId: message.id }),
		);
		expect(await removeBufferedMessage(NARRATOR_ID, pushed.id)).toBe(true);
		expect(existsSync(path)).toBe(false);
		const row = db
			.select()
			.from(narratorBufferedMessages)
			.where(eq(narratorBufferedMessages.id, pushed.id))
			.get();
		expect(row?.state).toBe("cancelled");
	});

	function observeCleanupReads() {
		const queries: string[] = [];
		const original = pool.runReadTask;
		const probe = spyOn(pool, "runReadTask").mockImplementation(((path, params, options) => {
			if (params.kind === "selectRows" || params.kind === "selectValues") queries.push(params.sql);
			return original(path, params, options);
		}) as typeof pool.runReadTask);
		return { queries, probe };
	}
	function expectOwnershipQueries(queries: string[], count: number) {
		expect(queries).toHaveLength(count);
		for (const query of queries) {
			expect(query).toContain('where "narrator_buffered_messages"."id" = ? limit ?');
			expect(query).not.toContain('"text",');
			expect(query).not.toContain('"images_json"');
		}
	}
	test("cleanup of an absent directory performs only a narrow primary-key lookup", async () => {
		const { queries, probe } = observeCleanupReads();
		try {
			await cleanupBufferedTextFiles("absent-staging-directory");
			expectOwnershipQueries(queries, 1);
		} finally {
			probe.mockRestore();
		}
	});

	test.each(
		(["queued", "claimed", "failed", "materialized", "cancelled"] as const).flatMap((state) =>
			(["row", "staging"] as const).map((identity) => [state, identity] as const),
		),
	)(
		"cleanup of %s by %s id uses only owner primary keys and respects leases",
		async (state, identity) => {
			const pushed = await enqueueBufferedMessage(
				NARRATOR_ID,
				"cleanup",
				undefined,
				null,
				null,
				null,
				[textFile("cleanup.md", "leased payload")],
			);
			const [message] = await getBufferedMessages(NARRATOR_ID);
			const stagingId = message._stagingId as string;
			const directory = join(HOME, "buffered-files", stagingId);
			db.update(narratorBufferedMessages)
				.set({ state })
				.where(eq(narratorBufferedMessages.id, pushed.id))
				.run();
			const { queries, probe } = observeCleanupReads();
			try {
				await cleanupBufferedTextFiles(identity === "row" ? pushed.id : stagingId);
				expectOwnershipQueries(queries, identity === "row" ? 1 : 2);
				expect(existsSync(directory)).toBe(["queued", "claimed", "failed"].includes(state));
			} finally {
				probe.mockRestore();
			}
		},
	);

	test.each(["missing", "null"])(
		"cleanup retains unknown %s-marker staging, but a terminal row id still cleans it",
		async (marker) => {
			const pushed = await enqueueBufferedMessage(
				NARRATOR_ID,
				"legacy",
				undefined,
				null,
				null,
				null,
				[textFile("legacy.md", "retained until owner is known")],
			);
			const [message] = await getBufferedMessages(NARRATOR_ID);
			const stagingId = message._stagingId as string;
			const directory = join(HOME, "buffered-files", stagingId);
			const markerPath = join(directory, ".mailbox-owner.json");
			if (marker === "missing") rmSync(markerPath);
			else writeFileSync(markerPath, JSON.stringify({ rowId: null }));
			db.update(narratorBufferedMessages)
				.set({ state: "materialized" })
				.where(eq(narratorBufferedMessages.id, pushed.id))
				.run();

			await cleanupBufferedTextFiles(stagingId);
			expect(existsSync(directory)).toBe(true);
			await cleanupBufferedTextFiles(pushed.id);
			expect(existsSync(directory)).toBe(false);
		},
	);

	test("legacy row-id staging without a marker still cleans after consumption", async () => {
		const pushed = await enqueueBufferedMessage(NARRATOR_ID, "legacy without attachments");
		db.update(narratorBufferedMessages)
			.set({ state: "materialized", metadataJson: null })
			.where(eq(narratorBufferedMessages.id, pushed.id))
			.run();
		const directory = join(HOME, "buffered-files", pushed.id);
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "legacy.md"), "old payload");
		await cleanupBufferedTextFiles(pushed.id);
		expect(existsSync(directory)).toBe(false);
	});

	test.each(["not-json", "null", "{}", '{"rowId":false}', '{"rowId":""}'])(
		"cleanup retains staging with an invalid owner marker: %s",
		async (marker) => {
			const stagingId = "invalid-owner-staging";
			const directory = join(HOME, "buffered-files", stagingId);
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, ".mailbox-owner.json"), marker);
			await cleanupBufferedTextFiles(stagingId);
			expect(existsSync(directory)).toBe(true);
		},
	);

	test("cleanup removes marked staging after its owner row has been removed", async () => {
		const stagingId = "removed-owner-staging";
		const directory = join(HOME, "buffered-files", stagingId);
		mkdirSync(directory, { recursive: true });
		writeFileSync(
			join(directory, ".mailbox-owner.json"),
			JSON.stringify({ rowId: "removed-owner" }),
		);
		await cleanupBufferedTextFiles(stagingId);
		expect(existsSync(directory)).toBe(false);
	});

	test("PG admission rollback removes staging only after DB confirms no row", async () => {
		rmSync(join(HOME, "buffered-files"), { recursive: true, force: true });
		mkdirSync(join(HOME, "buffered-files"), { recursive: true });
		const queue = {
			mailbox: {
				admitUserBuffered: async () => {
					throw new Error("transaction rolled back");
				},
				getByStagingId: async () => undefined,
			},
		} as unknown as PostgresRuntimeQueue;
		bindRuntimeQueue({ backend: "postgres", queue });

		expect(
			await captureWorkerRejectionThrower(
				enqueueBufferedMessage(NARRATOR_ID, "rollback", undefined, null, null, null, [
					textFile("rollback.md", "discard me"),
				]),
			),
		).toThrow("transaction rolled back");
		expect(readdirSync(join(HOME, "buffered-files"))).toEqual([]);
	});

	test("PG admission connection uncertainty retains null-owner staging for repeatable reconciliation", async () => {
		rmSync(join(HOME, "buffered-files"), { recursive: true, force: true });
		mkdirSync(join(HOME, "buffered-files"), { recursive: true });
		let lookupAvailable = false;
		let stagingId = "";
		const queue = {
			mailbox: {
				admitUserBuffered: async (input: { metadata?: Record<string, unknown> }) => {
					stagingId = String(input.metadata?.stagingId);
					throw new Error("connection reset");
				},
				getByStagingId: async () => {
					if (!lookupAvailable) throw new Error("connection reset");
					return undefined;
				},
			},
		} as unknown as PostgresRuntimeQueue;
		bindRuntimeQueue({ backend: "postgres", queue });

		expect(
			await captureWorkerRejectionThrower(
				enqueueBufferedMessage(NARRATOR_ID, "uncertain", undefined, null, null, null, [
					textFile("uncertain.md", "retain me"),
				]),
			),
		).toThrow("connection reset");
		const stagingPath = join(HOME, "buffered-files", stagingId);
		expect(existsSync(stagingPath)).toBe(true);
		expect(JSON.parse(await Bun.file(join(stagingPath, ".mailbox-owner.json")).text())).toEqual({
			rowId: null,
		});

		lookupAvailable = true;
		expect(await reconcileBufferedStaging(NARRATOR_ID, stagingId)).toBe("removed");
		expect(existsSync(stagingPath)).toBe(false);
	});

	test("post-commit marker failure repairs ownership without deleting committed payload", async () => {
		rmSync(join(HOME, "buffered-files"), { recursive: true, force: true });
		mkdirSync(join(HOME, "buffered-files"), { recursive: true });
		let row: Record<string, unknown> | undefined;
		let stagingId = "";
		const queue = {
			mailbox: {
				admitUserBuffered: async (input: { metadata?: Record<string, unknown> }) => {
					stagingId = String(input.metadata?.stagingId);
					row = {
						id: "pg-committed-row",
						kind: "user_input",
						state: "queued",
						metadataJson: JSON.stringify(input.metadata),
					};
					const marker = join(HOME, "buffered-files", stagingId, ".mailbox-owner.json");
					rmSync(marker, { force: true });
					mkdirSync(marker);
					return { status: "accepted", delivery: row };
				},
				getById: async (id: string) => (id === row?.id ? row : undefined),
				getByStagingId: async () => row,
			},
		} as unknown as PostgresRuntimeQueue;
		bindRuntimeQueue({ backend: "postgres", queue });

		expect(
			await captureWorkerRejectionThrower(
				enqueueBufferedMessage(NARRATOR_ID, "marker failure", undefined, null, null, null, [
					textFile("marker.md", "keep me"),
				]),
			),
		).toThrow();
		const stagingPath = join(HOME, "buffered-files", stagingId);
		expect(existsSync(stagingPath)).toBe(true);

		rmSync(join(stagingPath, ".mailbox-owner.json"), { recursive: true, force: true });
		expect(await reconcileBufferedStaging(NARRATOR_ID, stagingId, "stale-owner-id")).toBe("owned");
		expect(JSON.parse(await Bun.file(join(stagingPath, ".mailbox-owner.json")).text())).toEqual({
			rowId: "pg-committed-row",
		});
	});

	test("reconcile retains queued, claimed, and failed payloads after repairing the marker", async () => {
		const rows = new Map<string, Record<string, unknown>>();
		const queue = {
			mailbox: {
				getByStagingId: async (_narratorId: string, stagingId: string) =>
					(rows.get(stagingId) as never) ?? undefined,
				getById: async (id: string) =>
					[...rows.values()].find((candidate) => candidate.id === id) as never,
			},
		} as unknown as PostgresRuntimeQueue;
		bindRuntimeQueue({ backend: "postgres", queue });

		for (const state of ["queued", "claimed", "failed"] as const) {
			const stagingId = `retain-${state}`;
			const rowId = `retain-row-${state}`;
			const directory = join(HOME, "buffered-files", stagingId);
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, ".mailbox-owner.json"), JSON.stringify({ rowId: null }));
			rows.set(stagingId, {
				id: rowId,
				narratorId: NARRATOR_ID,
				kind: "user_input",
				state,
				metadataJson: JSON.stringify({ stagingId }),
			});

			expect(await reconcileBufferedStaging(NARRATOR_ID, stagingId)).toBe("owned");
			expect(existsSync(directory)).toBe(true);
			expect(JSON.parse(await Bun.file(join(directory, ".mailbox-owner.json")).text())).toEqual({
				rowId,
			});
		}
	});

	test("async cleanup uses the PostgreSQL queue port after mailbox consumption", async () => {
		const pushed = await enqueueBufferedMessage(
			NARRATOR_ID,
			"pg cleanup",
			undefined,
			null,
			null,
			null,
			[textFile("pg.md", "durable")],
		);
		const [message] = await getBufferedMessages(NARRATOR_ID);
		const stagingId = message._stagingId as string;
		const savedPath = message._savedFiles?.[0]?.path as string;
		const calls: string[] = [];
		const queue = {
			mailbox: {
				getById: async (id: string) => {
					calls.push(id);
					if (id === stagingId) return undefined;
					if (id === pushed.id)
						return {
							id: pushed.id,
							state: "materialized",
							kind: "user_input",
							metadataJson: JSON.stringify({ stagingId }),
						} as never;
					return undefined;
				},
			},
		} as unknown as PostgresRuntimeQueue;
		bindRuntimeQueue({ backend: "postgres", queue });

		await cleanupBufferedTextFilesAsync(stagingId);

		expect(calls).toEqual([stagingId, pushed.id]);
		expect(existsSync(savedPath)).toBe(false);
	});

	test("explicit PostgreSQL without a queue binding fails closed instead of using SQLite cleanup", async () => {
		await enqueueBufferedMessage(NARRATOR_ID, "pg poison", undefined, null, null, null, [
			textFile("poison.md", "retained"),
		]);
		const [message] = await getBufferedMessages(NARRATOR_ID);
		const stagingId = message._stagingId as string;
		const oldWrite = process.env.NF_WRITE_BACKEND;
		const oldRead = process.env.NF_READ_BACKEND;
		process.env.NF_WRITE_BACKEND = "postgres";
		process.env.NF_READ_BACKEND = "postgres";
		try {
			expect(await captureWorkerRejectionThrower(cleanupBufferedTextFilesAsync(stagingId))).toThrow(
				"unavailable",
			);
			expect(existsSync(message._savedFiles?.[0]?.path as string)).toBe(true);
		} finally {
			if (oldWrite === undefined) delete process.env.NF_WRITE_BACKEND;
			else process.env.NF_WRITE_BACKEND = oldWrite;
			if (oldRead === undefined) delete process.env.NF_READ_BACKEND;
			else process.env.NF_READ_BACKEND = oldRead;
		}
	});

	test("claim leases survive UI clear and cleanup; failed delivery returns the same files", async () => {
		const { createMailboxStore } = await import("../agent-runtime/mailbox");
		const store = createMailboxStore(db);
		await enqueueBufferedMessage(NARRATOR_ID, "claimed", undefined, null, null, null, [
			textFile("lease.md", "leased"),
		]);
		const [row] = store.claimBatch(NARRATOR_ID, { token: "owner", epoch: "epoch-1" }, { count: 1 });
		const message = projectMailboxUserMessage(row);
		const saved = message._savedFiles?.[0] as NonNullable<typeof message._savedFiles>[number];
		await dbClearAllBuffered(NARRATOR_ID);
		await cleanupBufferedTextFiles(message._stagingId as string);
		await deleteBufferedTextFile(saved);
		expect(existsSync(saved.path)).toBe(true);
		expect(await removeBufferedMessage(NARRATOR_ID, row.id)).toBe(false);
		expect(await getBufferedMessages(NARRATOR_ID)).toHaveLength(0);
		await releaseBufferedMessage(message, "retry preparation");
		expect((await getBufferedMessages(NARRATOR_ID))[0].id).toBe(row.id);
		expect(await (await getBufferedMessages(NARRATOR_ID))[0].textFiles?.[0].text()).toBe("leased");
		expect(await removeBufferedMessage(NARRATOR_ID, row.id)).toBe(true);
		expect(existsSync(saved.path)).toBe(false);
	});

	test("large immutable references survive cold projection and async edits", async () => {
		const snapshot = {
			type: "file_reference" as const,
			reference: { id: "ref", deviceId: "local", path: "/saved.ts", label: "saved.ts" },
			snapshotText: "x".repeat(32 * 1024),
			snapshotHash: "hash",
			capturedAt: new Date().toISOString(),
		};
		const pushed = await enqueueBufferedMessage(
			NARRATOR_ID,
			"reference",
			undefined,
			null,
			null,
			null,
			undefined,
			"back",
			null,
			[snapshot],
		);
		const row = db
			.select()
			.from(narratorBufferedMessages)
			.where(eq(narratorBufferedMessages.id, pushed.id))
			.get();
		expect(row?.fileReferencesJson).toBeNull();
		expect(JSON.parse(row?.metadataJson ?? "{}").fileReferencesPath).toBeString();
		expect((await getBufferedMessages(NARRATOR_ID))[0].fileReferences?.[0].snapshotText).toBe(
			snapshot.snapshotText,
		);
		const body = "b".repeat(300 * 1024);
		expect(
			await updateBufferedMessage(NARRATOR_ID, pushed.id, body, { fileReferences: [snapshot] }),
		).toBe(true);
		expect((await getBufferedMessages(NARRATOR_ID))[0].text).toBe(body);
		expect((await getBufferedMessages(NARRATOR_ID))[0].fileReferences?.[0].snapshotText).toBe(
			snapshot.snapshotText,
		);
		const staging = (await getBufferedMessages(NARRATOR_ID))[0]._stagingId as string;
		await removeBufferedMessage(NARRATOR_ID, pushed.id);
		expect(existsSync(join(HOME, "buffered-files", staging))).toBe(false);
	});

	test("long command and pre-prompt Bash survive the bounded row envelope", async () => {
		const command = `/new ${"x".repeat(100_000)}`;
		const bash = `echo ${"y".repeat(400_000)}`;
		const pushed = await enqueueBufferedMessage(
			NARRATOR_ID,
			"display",
			undefined,
			command,
			null,
			null,
			undefined,
			"back",
			bash,
		);
		const row = db
			.select()
			.from(narratorBufferedMessages)
			.where(eq(narratorBufferedMessages.id, pushed.id))
			.get();
		expect(row?.commandText).toBeNull();
		expect(row?.bashCommand).toBeNull();
		expect((await getBufferedMessages(NARRATOR_ID))[0].commandText).toBe(command);
		expect((await getBufferedMessages(NARRATOR_ID))[0].bashCommand).toBe(bash);
		await updateBufferedMessage(NARRATOR_ID, pushed.id, "edited display");
		expect((await getBufferedMessages(NARRATOR_ID))[0].commandText).toBe(command);
		expect((await getBufferedMessages(NARRATOR_ID))[0].bashCommand).toBe(bash);
		await removeBufferedMessage(NARRATOR_ID, pushed.id);
	});

	test("legacy rows initialize on removal and preserve saved files on cold read", async () => {
		const id = "legacy-buffer-row";
		const { persistBufferedTextFiles } = await import("../narrator-buffer");
		const files = await persistBufferedTextFiles(id, [textFile("old.md", "legacy")]);
		db.insert(narratorBufferedMessages)
			.values({
				id,
				narratorId: NARRATOR_ID,
				text: "old",
				seq: 0,
				bufferedAt: new Date().toISOString(),
				textFilePathsJson: JSON.stringify(files),
			})
			.run();
		expect(await (await getBufferedMessages(NARRATOR_ID))[0].textFiles?.[0].text()).toBe("legacy");
		expect(await removeBufferedMessage(NARRATOR_ID, id)).toBe(true);
		expect(existsSync(files[0].path)).toBe(false);
	});

	test("primary front is LIFO while subagent priority remains FIFO", async () => {
		for (const [id, frontOrder] of [
			[NARRATOR_ID, "stack"],
			[SUBAGENT_ID, "fifo"],
		] as const) {
			await enqueueBufferedMessage(id, "ordinary");
			await enqueueBufferedMessage(
				id,
				"first",
				undefined,
				null,
				null,
				null,
				undefined,
				"front",
				null,
				undefined,
				frontOrder,
			);
			await enqueueBufferedMessage(
				id,
				"second",
				undefined,
				null,
				null,
				null,
				undefined,
				"front",
				null,
				undefined,
				frontOrder,
			);
			const expected =
				frontOrder === "fifo" ? ["first", "second", "ordinary"] : ["second", "first", "ordinary"];
			expect((await getBufferedMessages(id)).map((message) => message.text)).toEqual(expected);
			const { createMailboxStore } = await import("../agent-runtime/mailbox");
			const [claimed] = createMailboxStore(db).claimBatch(
				id,
				{ token: "priority-owner", epoch: "priority-epoch" },
				{ count: 1 },
			);
			expect(claimed.text).toBe(expected[0]);
		}
	});

	test("reorder rejects duplicate identities without changing durable order", async () => {
		const a = await enqueueBufferedMessage(NARRATOR_ID, "a");
		const b = await enqueueBufferedMessage(NARRATOR_ID, "b");
		expect(await reorderBufferedMessages(NARRATOR_ID, [a.id, a.id])).toBe(false);
		expect((await getBufferedMessages(NARRATOR_ID)).map((m) => m.id)).toEqual([a.id, b.id]);
		expect(await reorderBufferedMessages(NARRATOR_ID, [b.id, a.id])).toBe(true);
		expect((await getBufferedMessages(NARRATOR_ID)).map((m) => m.id)).toEqual([b.id, a.id]);
	});
});

describe("native media mailbox durability", () => {
	const media = {
		mediaId: "audio-id",
		filename: "voice.wav",
		mediaType: "audio/wav",
		size: 60,
		uploadNarratorId: NARRATOR_ID,
	};
	async function enqueue(text = "") {
		return enqueueBufferedMessage(
			NARRATOR_ID,
			text,
			undefined,
			null,
			null,
			null,
			undefined,
			"back",
			undefined,
			undefined,
			"fifo",
			undefined,
			undefined,
			undefined,
			[media],
		);
	}
	async function row(id: string) {
		const stored = await db
			.select()
			.from(narratorBufferedMessages)
			.where(eq(narratorBufferedMessages.id, id))
			.get();
		if (!stored) throw new Error(`Missing buffered media row: ${id}`);
		return stored;
	}
	test("media-only admission stores metadata, projects summaries and survives cold restore", async () => {
		const accepted = await enqueue();
		expect(accepted.ok).toBe(true);
		const stored = await row(accepted.id);
		expect(JSON.parse(stored.mediaJson ?? "null")).toEqual([media]);
		activeNarrators.clear();
		const projected = projectMailboxUserMessage(stored);
		expect(projected.text).toBe("");
		expect(projected.media).toEqual([media]);
		expect(toBufferSummary([projected])[0].media).toEqual([media]);
	});
	test("text-only update preserves media; explicit empty list nulls durable column", async () => {
		const accepted = await enqueue("before");
		expect(await updateBufferedMessage(NARRATOR_ID, accepted.id, "after")).toBe(true);
		expect(JSON.parse((await row(accepted.id)).mediaJson ?? "null")).toEqual([media]);
		expect(await updateBufferedMessage(NARRATOR_ID, accepted.id, "without", { media: [] })).toBe(
			true,
		);
		expect((await row(accepted.id)).mediaJson).toBeNull();
		expect((await getBufferedMessages(NARRATOR_ID))[0].media).toBeUndefined();
	});
	test("appended refs survive reload and caller mutation cannot rewrite the admitted metadata", async () => {
		const accepted = await enqueue("before");
		const added = { ...media, mediaId: "added" };
		await updateBufferedMessage(NARRATOR_ID, accepted.id, "after", { media: [media, added] });
		added.filename = "mutated";
		expect(
			projectMailboxUserMessage(await row(accepted.id)).media?.map((ref) => ref.filename),
		).toEqual(["voice.wav", "voice.wav"]);
	});
	test("subagent uses the unified durable mailbox and preserves the original upload owner", async () => {
		const accepted = await enqueueBufferedMessage(
			SUBAGENT_ID,
			"",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			"tool",
			undefined,
			[media],
		);
		expect(accepted.ok).toBe(true);
		const [queued] = await getBufferedMessages(SUBAGENT_ID);
		expect(queued.media).toEqual([media]);
		expect(queued.queueMode).toBe("tool");
		const { createMailboxStore } = await import("../agent-runtime/mailbox");
		const [claimed] = createMailboxStore(db).claimBatch(
			SUBAGENT_ID,
			{ token: "media-owner", epoch: "media-epoch" },
			{ count: 1 },
		);
		expect(claimed.id).toBe(accepted.id);
		expect(projectMailboxUserMessage(claimed).media).toEqual([media]);
	});
	test("runtime extras never enter durable queue refs or client summaries", async () => {
		const dirty = { ...media, base64: "secret-bytes", source: { data: "embedded" } };
		const accepted = await enqueueBufferedMessage(
			NARRATOR_ID,
			"before",
			undefined,
			null,
			null,
			null,
			undefined,
			"back",
			undefined,
			undefined,
			"fifo",
			undefined,
			undefined,
			undefined,
			[dirty],
		);
		expect((await row(accepted.id))?.mediaJson).toBe(JSON.stringify([media]));
		await updateBufferedMessage(NARRATOR_ID, accepted.id, "after", { media: [dirty] });
		expect((await row(accepted.id))?.mediaJson).toBe(JSON.stringify([media]));
		expect(toBufferSummary(await getBufferedMessages(NARRATOR_ID))[0].media).toEqual([media]);
	});
	test("tracked schema upgrades an existing SQLite queue without ignored migration assets", async () => {
		const { sqlite: upgrade } = getTestDb();
		try {
			upgrade.run("ALTER TABLE narrator_buffered_messages DROP COLUMN media_json");
			upgrade.run(
				"INSERT INTO narrator_buffered_messages (id, narrator_id, text, seq, buffered_at) VALUES ('legacy', 'owner', 'keep me', 1, '2026-10-28')",
			);
			const { ensureColumns } = await import("../../db/ensure-columns");
			ensureColumns(upgrade);
			expect(
				upgrade
					.query("SELECT text, media_json FROM narrator_buffered_messages WHERE id = 'legacy'")
					.get(),
			).toEqual({ text: "keep me", media_json: null });
			upgrade.run("UPDATE narrator_buffered_messages SET media_json = ? WHERE id = 'legacy'", [
				JSON.stringify([media]),
			]);
			expect(
				upgrade
					.query("SELECT media_json FROM narrator_buffered_messages WHERE id = 'legacy'")
					.get(),
			).toEqual({ media_json: JSON.stringify([media]) });
		} finally {
			upgrade.close();
		}
	});
	test("PostgreSQL schema and generated coverage map mediaJson to media_json", async () => {
		const pg = await import("../../db/postgres-schema");
		expect(pg.narratorBufferedMessages.mediaJson.name).toBe("media_json");
		const table = pg.POSTGRES_SCHEMA_COVERAGE.tables.find(
			(entry) => entry.name === "narrator_buffered_messages",
		);
		expect(
			table?.columns.some(
				(column) => column.property === "mediaJson" && column.name === "media_json",
			),
		).toBe(true);
	});
});

describe("unrelated files are untouched", () => {
	test("deleteBufferedTextFile refuses a non-mailbox path", async () => {
		const dir = mkdtempSync(join(HOME, "single-"));
		const target = join(dir, "target.md");
		const neighbour = join(dir, "neighbour.md");
		writeFileSync(target, "a");
		writeFileSync(neighbour, "b");

		await deleteBufferedTextFile({ filename: "target.md", path: target, size: 1 });

		expect(existsSync(target)).toBe(true);
		expect(existsSync(neighbour)).toBe(true);
	});
});
