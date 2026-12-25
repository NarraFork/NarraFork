import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "@server/db";
import {
	artifacts,
	narratorMessageRefs,
	narratorMessages,
	narratorQuestions,
	narrators,
	narratorToolCalls,
	narratorToolOutputs,
	users,
} from "@server/db/schema";
import { localBackend } from "@server/lib/agent/execution/registry";
import { canvasTool } from "@server/lib/agent/tools/gen-ui";
import { createGenUiRoutes } from "@server/routes/gen-ui";
import { canvasHref } from "@shared/canvas";
import {
	GEN_UI_DIRECTORY,
	type GenUiFileReference,
	readGenUiFileReference,
} from "@shared/gen-ui-files";
import { eq } from "drizzle-orm";
import {
	addFileArtifact,
	createArtifactHandoff,
	recordCanvasArtifact,
	refreshCanvasArtifact,
	updateArtifact,
} from "../artifacts";
import * as store from "../artifacts-store";
import { resolveCanvasArtifact } from "../gen-ui/canvas-identity";
import { workspaceKey } from "../gen-ui/files";
import { getCanvasRequest } from "../gen-ui/input-request";
import { buildGenUiPreview } from "../gen-ui/preview";
import { workspaceContextService } from "../workspace-context-service";

const userId = "canvas-publisher";
const owner = { userId, isAdmin: false };
const author = { userId, narratorId: "publish-root" };
const child = { userId, narratorId: "publish-child" };
const target = { userId, narratorId: "publish-target" };
const createdAt = new Date().toISOString();
let cwd: string;
beforeAll(async () => {
	cwd = await realpath(await mkdtemp(join(tmpdir(), "nf-canvas-publish-")));
	db.insert(users)
		.values({ id: userId, username: userId, role: "user", passwordHash: "test", createdAt })
		.run();
	for (const { narratorId: id } of [author, child, target]) {
		const sub = id === child.narratorId;
		db.insert(narrators)
			.values({
				id,
				ownerUserId: userId,
				permissionMode: "bypassPermissions",
				visibility: "private",
				writeAudience: "owner",
				type: sub ? "subagent" : "primary",
				aclRootNarratorId: sub ? author.narratorId : null,
				cwd,
				createdAt,
				updatedAt: createdAt,
			})
			.run();
	}
});
afterAll(() => rm(cwd, { recursive: true, force: true }));

const call = (id: string) => ({ toolCallId: id, toolUseId: `use-${id}` });
const entry = (ref: GenUiFileReference) => join(ref.directory, ref.entry);
const edit = (ref: GenUiFileReference, text: string) =>
	writeFile(entry(ref), `export default () => <div>${text}</div>`);
async function app(name: string): Promise<GenUiFileReference> {
	const directory = join(cwd, GEN_UI_DIRECTORY, name);
	const reference = {
		version: 1 as const,
		...call(name),
		cwd,
		directory,
		entry: "App.tsx",
		title: name,
		deviceId: "local",
		workspaceKey: workspaceKey(await workspaceContextService.get(author.narratorId)),
	};
	await mkdir(directory, { recursive: true });
	await edit(reference, "initial");
	return reference;
}
const row = (id: string) => db.select().from(artifacts).where(eq(artifacts.id, id)).limit(1).get()!;
const handoff = (artifactId: string) => ({
	artifactId,
	handoffId: createArtifactHandoff(owner, artifactId, target.narratorId).handoffId,
});

// Freeze one read AFTER it captured the old bytes. Subsequent writes are real; no
// assumptions about worker completion order, filesystem timestamps, or sleeps.
function pauseRead(path: string) {
	const ready = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let reads = 0;
	const read = localBackend.readFileBytes.bind(localBackend);
	const spy = spyOn(localBackend, "readFileBytes").mockImplementation(async (file, options) => {
		const captured = await read(file, options);
		if (file === path && ++reads === 1) {
			ready.resolve();
			await release.promise;
		}
		return captured;
	});
	return {
		ready: ready.promise,
		resume: release.resolve,
		reads: () => reads,
		close: () => {
			release.resolve();
			spy.mockRestore();
		},
	};
}

test("concurrent first shows, repeated receipts and metadata updates reuse the same resource and snapshot", async () => {
	const reference = await app("concurrent");
	const receipts = await Promise.all(
		Array.from({ length: 6 }, (_, i) => {
			const id = call(`show-${i}`);
			return recordCanvasArtifact({
				...(i % 2 ? child : author),
				...id,
				reference: { ...reference, ...id },
			});
		}),
	);
	const first = receipts[0]!;
	expect(new Set(receipts.map((r) => r.id)).size).toBe(1);
	expect(new Set(receipts.map((r) => r.revision)).size).toBe(1);
	expect(new Set(receipts.map((r) => r.sourceHash)).size).toBe(1);
	expect(row(first.id)).toMatchObject({
		...call("show-5"),
		narratorId: child.narratorId,
		sourceHash: first.sourceHash,
	});
	updateArtifact(owner, first.id, { title: "Chosen name", usage: "long_term" });
	const again = await recordCanvasArtifact({ ...author, ...call("concurrent"), reference });
	expect(again).toMatchObject({
		id: first.id,
		revision: first.revision,
		title: "Chosen name",
		usage: "long_term",
	});
	expect(resolveCanvasArtifact({ rootId: target.narratorId }, reference)).toBeUndefined();
	await expect(
		recordCanvasArtifact({ ...author, ...call("concurrent"), reference, artifactId: first.id }),
	).rejects.toThrow("unavailable");
	await expect(
		recordCanvasArtifact({
			...author,
			...call("concurrent"),
			reference: { ...reference, canvasId: "invented" },
		}),
	).rejects.toThrow("unavailable");
}, 30000);

test("a late old build cannot win: pending windows merge, cancelling one leaves the other reader active", async () => {
	const ref = await app("ordered");
	const art = await recordCanvasArtifact({ ...author, ...call("ordered"), reference: ref });
	const reference = { ...ref, canvasId: art.id };
	await edit(ref, "old-bytes");
	const gate = pauseRead(entry(ref));
	try {
		const old = refreshCanvasArtifact({ ...author, reference });
		await gate.ready;
		await edit(ref, "new-bytes");
		const controller = new AbortController();
		const cancelled = refreshCanvasArtifact({ ...author, reference, signal: controller.signal });
		const first = refreshCanvasArtifact({ ...author, reference });
		const second = refreshCanvasArtifact({ ...author, reference });
		controller.abort(new Error("window closed"));
		await expect(cancelled).rejects.toThrow("window closed");
		expect(gate.reads()).toBe(1);
		gate.resume();
		const [prior, current, other] = await Promise.all([old, first, second]);
		expect(prior.js).toContain("old-bytes");
		expect(current.js).toContain("new-bytes");
		expect(other.sourceHash).toBe(current.sourceHash);
		expect(current.sourceHash).not.toBe(prior.sourceHash);
		expect(row(art.id).sourceHash).toBe(current.sourceHash!);
		expect(gate.reads()).toBe(2);
	} finally {
		gate.close();
	}
}, 30000);

test("a conditional private preview publishes before 304, reports a failed write and repairs it on retry", async () => {
	const reference = await app("conditional");
	const art = await recordCanvasArtifact({ ...author, ...call("conditional"), reference });
	await edit(reference, "repaired");
	const latest = await buildGenUiPreview(
		author.narratorId,
		userId,
		reference,
		AbortSignal.timeout(15000),
	);
	const headers = { "If-None-Match": `"${latest.sourceHash}"` };
	const url = `/${author.narratorId}/gen-ui/preview/${reference.toolUseId}?toolCallId=${reference.toolCallId}`;
	let selected = art.id;
	let previewOnly = false;
	const routes = createGenUiRoutes({
		authorize: async () => userId,
		tool: async () => ({
			...author,
			id: reference.toolCallId,
			toolUseId: reference.toolUseId,
			status: "success",
			toolName: "GenUI",
			outputJson: {
				_metadata: {
					genUi: { ...reference, ...(previewOnly ? { previewOnly } : { canvasId: selected }) },
					genUiShow: { version: 1, shownAt: createdAt, previewOnly },
				},
			},
		}),
	});
	const write = spyOn(store, "stageSnapshot").mockRejectedValueOnce(
		new Error("failed publication"),
	);
	try {
		const failure = await routes.request(url, { headers });
		expect(failure.status).toBe(200);
		expect(failure.headers.has("ETag")).toBe(false);
		expect(await failure.json()).toMatchObject({
			canvasId: art.id,
			publicationPending: true,
			sourceHash: latest.sourceHash,
			js: latest.js,
		});
		expect(row(art.id).revision).toBe(art.revision);
		// Lock contention is a transient write failure. Retry this publication, not a cached success.
		write.mockRejectedValueOnce(
			Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }),
		);
		const notModified = await routes.request(url, { headers });
		expect(notModified.status).toBe(304);
		expect(notModified.headers.get("X-Canvas-Id")).toBe(art.id);
		const repaired = row(art.id);
		expect(repaired.sourceHash).toBe(latest.sourceHash!);
		expect(repaired.revision).not.toBe(art.revision);
		expect((await routes.request(url, { headers })).status).toBe(304);
		expect(row(art.id).revision).toBe(repaired.revision);
		expect(write).toHaveBeenCalledTimes(3);
		selected = "unrelated";
		expect((await routes.request(url, { headers })).status).toBe(404);
		previewOnly = true;
		await edit(reference, "preview-only edit");
		const privateView = await routes.request(url);
		expect(privateView.status).toBe(200);
		const body = (await privateView.json()) as { js: string; canvasId?: string };
		expect(body.js).toContain("preview-only edit");
		expect(body.canvasId).toBeUndefined();
		expect(row(art.id).revision).toBe(repaired.revision);
		expect(write).toHaveBeenCalledTimes(3);
	} finally {
		write.mockRestore();
	}
}, 30000);

test("authorized handoff moves only the original id, refusing collisions, format changes, pending decisions and stale receipts", async () => {
	const original = await app("original");
	const ref = await app("destination");
	const other = await app("occupied");
	const first = await recordCanvasArtifact({ ...author, ...call("original"), reference: original });
	const occupied = await recordCanvasArtifact({ ...target, ...call("occupied"), reference: other });
	const editGrant = handoff(first.id);
	const move = { ...target, ...call("destination"), reference: ref, ...editGrant };
	await expect(
		recordCanvasArtifact({ ...target, ...call("occupied"), reference: other, ...editGrant }),
	).rejects.toMatchObject({ code: "ARTIFACT_TARGET_IN_USE" });
	await expect(
		recordCanvasArtifact({
			...target,
			...call("markup"),
			source: "<Text>Hello</Text>",
			...editGrant,
		}),
	).rejects.toMatchObject({ code: "ARTIFACT_FORMAT_CHANGED" });
	const narratorId = author.narratorId;
	db.insert(narratorMessages)
		.values({ id: "message", narratorId, role: "assistant", contentJson: [], createdAt })
		.run();
	db.insert(narratorToolCalls)
		.values({
			id: "ask",
			narratorId,
			messageId: "message",
			toolUseId: "ask-use",
			toolName: "GenUI",
			status: "success",
			inputJson: {},
			createdAt,
		})
		.run();
	db.insert(narratorQuestions)
		.values({
			id: "request",
			narratorId,
			toolCallId: "ask",
			toolUseId: "ask-use",
			origin: "input_request",
			canvasId: first.id,
			canvasToolCallId: "earlier",
			questionsJson: {},
			createdAt,
		})
		.run();
	await expect(recordCanvasArtifact(move)).rejects.toMatchObject({ code: "ARTIFACT_REQUEST_OPEN" });
	db.update(narratorQuestions)
		.set({ canvasId: null, canvasToolCallId: original.toolCallId })
		.where(eq(narratorQuestions.id, "request"))
		.run();
	await expect(recordCanvasArtifact(move)).rejects.toMatchObject({ code: "ARTIFACT_REQUEST_OPEN" });
	// An older, still visible pre-ID receipt may not be the artifact's most recent show.
	db.insert(narratorMessageRefs)
		.values({ id: "ref", narratorId, messageId: "message", seq: 1 })
		.run();
	db.insert(narratorToolCalls)
		.values({
			id: "earlier",
			narratorId,
			messageId: "message",
			toolUseId: "use-earlier",
			toolName: "GenUI",
			status: "success",
			inputJson: { action: "show", path: original.directory },
			createdAt,
		})
		.run();
	db.insert(narratorToolOutputs)
		.values({
			toolCallId: "earlier",
			outputJson: {
				_metadata: {
					genUi: { ...original, ...call("earlier") },
					genUiShow: { version: 1, shownAt: createdAt },
				},
			},
		})
		.run();
	db.update(narratorQuestions)
		.set({ canvasToolCallId: "earlier" })
		.where(eq(narratorQuestions.id, "request"))
		.run();
	await expect(recordCanvasArtifact(move)).rejects.toMatchObject({ code: "ARTIFACT_REQUEST_OPEN" });
	db.update(narratorQuestions)
		.set({ status: "withdrawn" })
		.where(eq(narratorQuestions.id, "request"))
		.run();
	const moved = await recordCanvasArtifact(move);
	expect(moved).toMatchObject({
		id: first.id,
		title: first.title,
		sourceHash: first.sourceHash,
		narratorId: target.narratorId,
	});
	expect(moved.revision).not.toBe(first.revision);
	expect(row(occupied.id).revision).toBe(occupied.revision);
	expect(resolveCanvasArtifact({ rootId: narratorId }, original)).toBeUndefined();
	expect(resolveCanvasArtifact({ rootId: target.narratorId }, ref)?.id).toBe(first.id);
	await expect(recordCanvasArtifact(move)).rejects.toMatchObject({
		code: "ARTIFACT_HANDOFF_UNAVAILABLE",
	});
	await edit(original, "retired");
	await expect(
		refreshCanvasArtifact({ ...author, reference: { ...original, canvasId: first.id } }),
	).rejects.toThrow("unavailable");
	await refreshCanvasArtifact({ ...author, reference: original });
	expect(row(first.id).revision).toBe(moved.revision);
}, 30000);

test("markup publication keeps a stable content version but moves its receipt on an explicit handoff", async () => {
	const input = { ...author, ...call("inline"), source: "<Text>First</Text>" };
	const original = await recordCanvasArtifact(input);
	const repeat = await recordCanvasArtifact(input);
	expect(repeat).toMatchObject({
		id: original.id,
		sourceHash: original.sourceHash,
		revision: original.revision,
	});
	const moved = await recordCanvasArtifact({
		...target,
		...call("copy"),
		...handoff(original.id),
		source: "<Text>Updated</Text>",
	});
	expect(moved).toMatchObject({ id: original.id, narratorId: target.narratorId });
	expect(moved.sourceHash).not.toBe(original.sourceHash);
	expect(row(original.id)).toMatchObject({ ...call("copy"), sourceHash: moved.sourceHash });
});

test("the real tool keeps one decision across redisplays, canonical URLs and legacy receipts", async () => {
	const ref = await app("end-to-end");
	let seq = 10;
	// Use the real tool schema, disk compiler, snapshot store and question reader. Only
	// the agent loop's persistence of tool calls and their private metadata is simulated.
	async function invoke(narratorId: string, id: string, input: Record<string, unknown>) {
		const messageId = `message-${id}`;
		const { toolUseId, toolCallId } = call(id);
		db.insert(narratorMessages)
			.values({ id: messageId, narratorId, role: "assistant", contentJson: [], createdAt })
			.run();
		db.insert(narratorMessageRefs)
			.values({ id: `ref-${id}`, narratorId, messageId, seq: seq++ })
			.run();
		db.insert(narratorToolCalls)
			.values({
				id: toolCallId,
				narratorId,
				messageId,
				toolUseId,
				toolName: "GenUI",
				inputJson: input,
				status: "running",
				executionIdentityVersion: 1,
				executionAttempt: 1,
				createdAt,
			})
			.run();
		const path = await localBackend.resolvePathIdentity(
			input.action === "show" ? ref.directory : join(cwd, GEN_UI_DIRECTORY),
		);
		const result = await canvasTool.execute(input, {
			narratorId,
			userId,
			cwd,
			locale: "en",
			signal: AbortSignal.timeout(15000),
			currentToolUseId: toolUseId,
			toolCallBinding: { toolCallId, attempt: 1 },
			workspaceContext: await workspaceContextService.get(narratorId),
			executionTarget: {
				deviceId: "local",
				backendKind: "local",
				cwd,
				pathFlavor: localBackend.pathFlavor,
				lexicalPath: path.lexicalPath,
				canonicalPath: path.canonicalPath,
				runtimeGeneration: localBackend.runtimeGeneration,
				selectionSource: "local_default",
			},
			resolveBackend: () => localBackend,
			requestPermission: async () => ({ behavior: "allow" }),
		});
		db.update(narratorToolCalls)
			.set({ status: result.isError ? "fail" : "success", completedAt: createdAt })
			.where(eq(narratorToolCalls.id, id))
			.run();
		db.insert(narratorToolOutputs)
			.values({ toolCallId, outputJson: { text: result.output, _metadata: result.metadata } })
			.run();
		return result;
	}
	const show = { action: "show", path: ref.directory };
	const first = await invoke(author.narratorId, "display-1", show);
	const id = readGenUiFileReference(first.metadata?.genUi)?.canvasId;
	if (!id) throw new Error(first.output);
	const href = canvasHref({ canvasId: id });
	expect(first.output).toContain(href);
	const before = row(id);
	const request = await invoke(author.narratorId, "decision-1", {
		action: "request",
		canvas: href,
	});
	if (request.isError) throw new Error(request.output);
	const question = (request.metadata?.genUiRequest as { requestId: string }).requestId;
	await edit(ref, "new choices");
	const next = await invoke(child.narratorId, "display-2", show);
	expect(next.output).toContain(href);
	expect(readGenUiFileReference(next.metadata?.genUi)?.canvasId).toBe(id);
	const current = row(id);
	expect(current.sourceHash).not.toBe(before.sourceHash);
	expect(current.revision).not.toBe(before.revision);
	const legacy = { narratorId: author.narratorId, ...call("display-1") };
	const oldPreview = await refreshCanvasArtifact({
		...author,
		reference: { ...ref, ...call("display-1") },
	});
	expect(oldPreview.canvasId).toBe(id);
	expect(oldPreview.sourceHash).toBe(current.sourceHash ?? undefined);
	for (const canvas of [{ canvasId: id }, legacy]) {
		const detail = await getCanvasRequest({ ...author, canvas, signal: AbortSignal.timeout(5000) });
		expect(detail).toMatchObject({
			requestId: question,
			assignmentVersion: 1,
			contentVersion: current.sourceHash,
			canvas: { canvasId: id, narratorId: child.narratorId, ...call("display-2") },
		});
	}
	const duplicate = await invoke(child.narratorId, "decision-2", {
		action: "request",
		canvas: canvasHref(legacy),
	});
	expect(duplicate.isError).toBe(true);
	expect(
		db
			.select({ id: narratorQuestions.id })
			.from(narratorQuestions)
			.where(eq(narratorQuestions.canvasId, id))
			.limit(2)
			.all(),
	).toEqual([{ id: question }]);
}, 30000);

test("revalidate handoff at commit, even when the original changed during an authorized read", async () => {
	await writeFile(join(cwd, "before.csv"), "first");
	await writeFile(join(cwd, "after.csv"), "proposed");
	const original = await addFileArtifact({ ...author, path: "before.csv" });
	const proposed = { ...target, path: "after.csv", ...handoff(original.id) };
	const gate = pauseRead(join(cwd, "after.csv"));
	try {
		const saving = addFileArtifact(proposed);
		await gate.ready;
		await writeFile(join(cwd, "before.csv"), "newer");
		const winner = await addFileArtifact({ ...author, path: "before.csv" });
		gate.resume();
		await expect(saving).rejects.toMatchObject({ code: "ARTIFACT_HANDOFF_UNAVAILABLE" });
		expect(row(original.id).revision).toBe(winner.revision);
		const moved = await addFileArtifact({ ...proposed, ...handoff(original.id) });
		expect(moved).toMatchObject({
			id: original.id,
			narratorId: target.narratorId,
			title: original.title,
		});
	} finally {
		gate.close();
	}
}, 30000);
