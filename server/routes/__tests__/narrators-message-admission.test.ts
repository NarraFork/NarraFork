import { describe, expect, mock, test } from "bun:test";
import { canvasHref, canvasLocator, parseCanvasHref } from "@shared/canvas";
import type { ComposerDocument } from "@shared/composer-document";
import { type FileReference, fileReferenceMessageForDisplay } from "@shared/file-reference";
import { REQUEST_FIELD_LIMITS } from "@shared/gen-ui-request";
import { MAX_MEDIA_ATTACHMENTS } from "@shared/media-attachments";
import { parseModelSelection } from "@shared/model-selection";
import {
	MAX_EDIT_IMAGES_PER_MESSAGE,
	MAX_EDIT_TEXT_FILES_PER_MESSAGE,
	MAX_STAGED_ATTACHMENTS_TOTAL_BYTES,
} from "@shared/text-file-types";
import { Hono } from "hono";
import { buildAppErrorResponse } from "../../lib/app-error-response";
import { digestAttachment } from "../../lib/attachment-digest";
import {
	bindComposerDocumentReferences,
	bindComposerMediaProjection,
	parseOptionalComposerDocument,
	restoreMultipartComposerText,
	validateComposerAssets,
	validateComposerProjection,
} from "../../lib/composer-document";
import { DbReadTaskOverloadedError } from "../../lib/db-worker/pool";
import { AppError, catalogError, ValidationError } from "../../lib/errors";
import { parseFileReferenceInput } from "../../lib/file-reference-input";
import {
	bufferQueueModeSchema,
	clientSubmissionIdSchema,
	sendMessageSchema,
} from "../../lib/validators/narrators";
import {
	assertUserSubmissionReplay,
	submissionFingerprint,
	USER_SUBMISSION_WINDOW_MS,
} from "../../services/agent-runtime/user-submission";
import { narratorSurfaceReadOptions } from "../../services/narrator-surface-reads";

// Run the real parser/HTTP handler with injected service boundaries, without
// initializing the database or mocking process-global agent modules.
const source = await Bun.file(new URL("../narrators.ts", import.meta.url)).text();
function section(start: string, end: string) {
	const from = source.indexOf(start);
	const to = source.indexOf(end, from + start.length);
	if (from < 0 || to < 0) throw new Error(`Missing route boundary: ${start}`);
	return source.slice(from, to);
}
const compiled = new Bun.Transpiler({ loader: "ts" }).transformSync(
	[
		section("function parseNewCommand(", "export const narratorRoutes"),
		section('narratorRoutes.post("/:id/messages"', "// Retry last user message"),
		section('narratorRoutes.get("/:id/submissions/', 'narratorRoutes.route("/:id/file-references"'),
	]
		.join("\n")
		.replaceAll("export async function", "async function")
		.replaceAll("export function", "function")
		.replaceAll("export interface", "interface"),
);

function fixture(
	options: {
		status?: "idle" | "working" | "waiting";
		busy?: boolean;
		runtimeBusy?: boolean;
		buffered?: boolean;
		subagent?: boolean;
		compact?: boolean;
		modelOverride?: boolean | string;
		expandedCommand?: boolean;
		control?: "bash" | "load" | "unload" | "block" | "unblock" | "save";
		reject?: boolean;
		languageReadError?: Error;
		canvasError?: Error;
		replyInUserLanguage?: boolean;
		canonicalPrefix?: string;
		lookupSubmission?: (
			narratorId: string,
			userId: string,
			submissionId: string,
		) => Promise<unknown>;
		/** The session's task backend (outline P2). */
		taskBackend?: "spec" | "outline";
	} = {},
) {
	let status = options.status ?? "idle";
	const deletedImages: string[] = [];
	const readMessageLanguagePreferences = mock(async (_userId: string, _signal: AbortSignal) => {
		if (options.languageReadError) throw options.languageReadError;
		return { locale: "zh-CN", replyInUserLanguage: options.replyInUserLanguage ?? true };
	});
	const userMsg = {
		id: "user-message",
		role: "user",
		contentText: "hello",
		contentJson: [{ type: "text", text: "hello" }],
	};
	const accept = mock(async (_id: string, _prompt: string, _options: Record<string, unknown>) => {
		if (options.reject) throw new ValidationError("Message queue is full");
		return options.buffered
			? { buffered: true, id: "queued-message", bufferedAt: "now" }
			: {
					buffered: false,
					userMsg: {
						...userMsg,
						contentJson: [
							...((_options.fileReferences ?? []) as unknown[]),
							...userMsg.contentJson,
						],
					},
				};
	});
	const legacySend = mock(() => {
		throw new Error("Primary admission bypassed");
	});
	const legacyPush = mock(() => {
		throw new Error("Primary admission bypassed");
	});
	const updateModel = mock(async () => {});
	const modelBroadcast = mock(() => {});
	const restoreModel = mock(async () => {});
	const broadcast = mock(() => {});
	const saveRecording = mock(async (_id: string) => ({
		id: "saved-recording",
		narratorId: "session",
		partial: true,
	}));
	const routes = new Hono();
	const assertCanvasAccess = mock(async (_actor: unknown, _use?: string) => {
		if (options.canvasError) throw options.canvasError;
	});
	const bindings = {
		assertCanvasAccess,
		parseCanvasHref,
		canvasLocator,
		REQUEST_FIELD_LIMITS,
		saveRequestRecording: saveRecording,
		narratorRoutes: routes,
		ValidationError,
		parseFileReferenceInput,
		parseOptionalComposerDocument,
		bindComposerDocumentReferences,
		bindComposerMediaProjection,
		restoreMultipartComposerText,
		validateComposerProjection,
		validateComposerAssets,
		sendMessageSchema,
		bufferQueueModeSchema,
		clientSubmissionIdSchema,
		submissionFingerprint,
		USER_SUBMISSION_WINDOW_MS,
		assertUserSubmissionReplay,
		readUserSubmission: options.lookupSubmission ?? (async () => undefined),
		MAX_MEDIA_ATTACHMENTS,
		MAX_EDIT_IMAGES_PER_MESSAGE,
		MAX_EDIT_TEXT_FILES_PER_MESSAGE,
		MAX_STAGED_ATTACHMENTS_TOTAL_BYTES,
		// Staged attachments need a real store; these tests never send any, so the
		// bindings only have to exist for the helper's code path to be reachable.
		findStagedAttachment: () => null,
		discardStagedAttachment: () => {},
		digestAttachment,
		stagedAttachmentAsFile: () => {
			throw new Error("no staged attachments in this fixture");
		},
		fileReferenceMessageForDisplay,
		captureFileReferences: async (_id: string, _userId: string, refs: FileReference[]) =>
			refs.map((reference) => ({
				type: "file_reference",
				reference: options.canonicalPrefix
					? { ...reference, path: `${options.canonicalPrefix}${reference.path}` }
					: reference,
				snapshotText: "private snapshot bytes",
				snapshotHash: "a".repeat(64),
				capturedAt: "2026-09-21T00:00:00.000Z",
			})),
		validateTextFile: () => {},
		validateUploadedImage: () => {},
		saveUploadedImage: async () => ({ imageId: "saved-image", mediaType: "image/png" }),
		deleteUploadedImage: (_id: string, imageId: string) => deletedImages.push(imageId),
		narratorService: {
			getById: async () => ({
				id: "session",
				status,
				variant: options.subagent ? "subagent" : "primary",
				model: "original",
			}),
			updateModel,
		},
		isLoopRunning: () => !!options.busy,
		isNarratorRuntimeBusy: () => options.runtimeBusy ?? !!options.busy,
		getQueueDuringCompaction: () => true,
		isCompactInProgress: () => !!options.compact,
		reconcileRunningStatus: async () => {
			status = options.busy ? "working" : "idle";
		},
		resolveCommand: async (message: string) =>
			options.control
				? {
						resolved: true,
						rawCommand: message,
						...{
							bash: { bashCommand: "pwd" },
							load: { loadTool: "Read" },
							unload: { unloadTool: "Read" },
							block: { blockAllSkills: true },
							unblock: { unblockAllSkills: true },
							save: { saveDump: true },
						}[options.control],
					}
				: message.startsWith("/goal")
					? { resolved: true, specGoal: true, objective: "do work", rawCommand: message }
					: options.modelOverride
						? {
								resolved: true,
								expandedPrompt: "expanded",
								rawCommand: message,
								bashCommand: "pwd",
								command: {
									name: "custom",
									modelOverride: {
										model:
											typeof options.modelOverride === "string"
												? options.modelOverride
												: "replacement",
										mode: "temporary",
									},
								},
							}
						: options.expandedCommand
							? {
									resolved: true,
									expandedPrompt: "expanded skill instructions",
									rawCommand: message,
								}
							: { resolved: false },
		getUserLanguage: async () => "zh-CN",
		getUserReplyInLanguage: async () => true,
		readMessageLanguagePreferences,
		narratorSurfaceReadOptions,
		readQueryFirst: async (query: Promise<unknown[]>) => (await query)[0],
		acceptUserMessage: accept,
		sendMessage: legacySend,
		pushBufferedMessage: legacyPush,
		toBufferSummary: (items: unknown[]) => items,
		broadcastToNarrator: broadcast,
		setTemporaryModelRestore: restoreModel,
		updateNarratorModel: modelBroadcast,
		db: {
			query: {
				users: {
					findMany: async () => [
						{ id: "owner", username: "Alice", avatarColor: "blue", avatarImageId: null },
					],
					findFirst: async () => ({
						id: "owner",
						username: "Alice",
						avatarColor: "blue",
						avatarImageId: null,
					}),
				},
			},
		},
		users: { id: "id" },
		eq: () => undefined,
		logger: { warn: () => {} },
		resolveTaskBackend: async () => options.taskBackend ?? "spec",
		// Only an outline subagent refuses `/goal` (outline P2 PR 5).
		isRefusedOutlineGoal: async (_id: string, text: string) =>
			options.taskBackend === "outline" && !!options.subagent && text.startsWith("/goal"),
		catalogError,
		parseRuntimeModelSelection: parseModelSelection,
	};
	new Function(...Object.keys(bindings), compiled)(...Object.values(bindings));
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", { sub: "owner", role: "user", iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	app.onError(
		(error, c) =>
			buildAppErrorResponse(error, c) ??
			new Response(JSON.stringify({ error: error.message }), {
				status: error instanceof AppError ? error.statusCode : 500,
			}),
	);
	app.route("/narrators", routes);
	return {
		readMessageLanguagePreferences,
		saveRecording,
		accept,
		legacySend,
		legacyPush,
		deletedImages,
		updateModel,
		modelBroadcast,
		restoreModel,
		broadcast,
		receipt: (submissionId = "snapshot") =>
			app.request(`http://localhost/narrators/session/submissions/${submissionId}`),
		assertCanvasAccess,
		postCanvas: (href: string, body: Record<string, unknown> = {}) =>
			app.request("http://localhost/narrators/session/messages", {
				method: "POST",
				headers: { "content-type": "application/json", "X-NarraFork-Canvas": href },
				body: JSON.stringify({ message: "change the palette", ...body }),
			}),
		post: (body: FormData | Record<string, unknown>, signal?: AbortSignal) =>
			app.request("http://localhost/narrators/session/messages", {
				method: "POST",
				signal,
				...(body instanceof FormData
					? { body }
					: { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
			}),
	};
}

test("a forged or redirected canvas link is rejected before message admission", async () => {
	const f = fixture();
	const canvas = {
		narratorId: "designer",
		toolCallId: "row",
		toolUseId: "show",
		targetNarratorId: "another",
	};
	for (const href of ["not-a-link", canvasHref(canvas), `${canvasHref(canvas)}&target=session`]) {
		expect((await f.postCanvas(href)).status).toBe(400);
	}
	expect(f.accept).not.toHaveBeenCalled();
});

test("only the canvas locator, not a decision or target hint, reaches ordinary admission", async () => {
	for (const canvas of [
		{ canvasId: "palette" },
		{ narratorId: "designer", toolCallId: "row", toolUseId: "show" },
	]) {
		const f = fixture({ buffered: true, control: "save" });
		const link = canvasHref({
			...canvas,
			targetNarratorId: "session",
			requestId: "question",
			assignmentVersion: 2,
		});
		expect((await f.postCanvas(link)).status).toBe(202);
		const signal = f.readMessageLanguagePreferences.mock.calls[0][1];
		expect(f.assertCanvasAccess.mock.calls).toEqual([
			[{ narratorId: "session", userId: "owner", canvas, signal }, "message"],
		]);
		expect(f.accept.mock.calls[0]?.[2]?.canvasAdmission).toEqual({ canvas, signal });
		expect(f.saveRecording).not.toHaveBeenCalled();
	}
});

test("receipt replay binds to the canvas locator, never body-supplied attribution or view options", async () => {
	const f = fixture({ buffered: true });
	const body = { message: "Apply palette", clientSubmissionId: "palette-confirm" };
	const canvas = { canvasId: "palette", targetNarratorId: "session" };
	expect((await f.postCanvas(canvasHref(canvas), body)).status).toBe(202);
	const admitted = f.accept.mock.calls[0][2];
	expect(admitted.executionIntent).toEqual({ literal: true });
	const { fingerprint } = admitted.submission as { fingerprint: string };
	const replay = fixture({
		lookupSubmission: async () => ({
			id: "existing",
			bufferedAt: "then",
			metadataJson: JSON.stringify({ submissionFingerprint: fingerprint }),
		}),
	});
	expect(
		(
			await replay.postCanvas(
				canvasHref({ ...canvas, requestId: "other", assignmentVersion: 3 }),
				body,
			)
		).status,
	).toBe(202);
	expect((await replay.postCanvas(canvasHref({ ...canvas, canvasId: "other" }), body)).status).toBe(
		409,
	);
	expect((await replay.post(body)).status).toBe(409);
	expect(replay.accept).not.toHaveBeenCalled();
	const plain = fixture();
	expect(
		(
			await plain.post({
				message: body.message,
				origin: "canvas",
				originLabel: "canvas:v1:design:palette",
				canvasAdmission: { canvas },
			})
		).status,
	).toBe(201);
	expect(plain.accept.mock.calls[0][2].canvasAdmission).toBeUndefined();
	expect(plain.accept.mock.calls[0][2].origin).toBeUndefined();
});

test("canvas preflight must succeed asynchronously; controls and oversized messages never enter admission", async () => {
	const link = canvasHref({ canvasId: "palette", targetNarratorId: "session" });
	const denied = fixture({
		canvasError: new AppError("Access revoked", 404, "UI_REFERENCE_NOT_FOUND"),
	});
	expect((await denied.postCanvas(link)).status).toBe(404);
	expect(denied.accept).not.toHaveBeenCalled();
	const f = fixture();
	for (const body of [
		{ message: "  /new ignore" },
		{ message: "a".repeat(REQUEST_FIELD_LIMITS.text + 1) },
		{ priority: true },
		{ interrupt: true },
		{ queueMode: "tool" },
	])
		expect((await f.postCanvas(link, body)).status).toBe(400);
	expect(f.accept).not.toHaveBeenCalled();
});

test("message language uses the caller and passes the request signal before message admission", async () => {
	const f = fixture({ replyInUserLanguage: false });
	const request = new AbortController();
	expect((await f.post({ message: "hello" }, request.signal)).status).toBe(201);
	expect(f.readMessageLanguagePreferences).toHaveBeenCalledTimes(1);
	const [userId, signal] = f.readMessageLanguagePreferences.mock.calls[0] ?? [];
	expect(userId).toBe("owner");
	request.abort();
	expect(signal?.aborted).toBe(true);
	expect(f.accept.mock.calls[0]?.[2]?.humanReplyContext).toEqual({
		locale: "zh-CN",
		replyInUserLanguage: false,
	});
});

test("language admission failure returns 503 without accepting the message or retaining uploads", async () => {
	const f = fixture({ languageReadError: new DbReadTaskOverloadedError() });
	const response = await f.post(multipart());
	expect(response.status).toBe(503);
	expect(await response.json()).toMatchObject({ code: "DATABASE_READ_UNAVAILABLE" });
	expect(f.accept).not.toHaveBeenCalled();
	expect(f.deletedImages).toEqual(["saved-image"]);
});

test.each([false, true])(
	"subagent expanded commands discard obsolete text-only layout (busy=%s)",
	async (busy) => {
		const f = fixture({ subagent: true, busy, buffered: busy, expandedCommand: true });
		const document = {
			version: 1,
			paragraphs: [{ children: [{ type: "text", text: "/skill explain" }] }],
			assets: [],
		};
		const response = await f.post({ message: "/skill explain", composerDocument: document });
		expect(response.status).toBe(busy ? 202 : 201);
		// Every session takes the one admission; the expanded text replaces the layout.
		const [, prompt, input] = f.accept.mock.calls[0] ?? [];
		expect(input?.composerDocument).toBeUndefined();
		expect(prompt).toBe("expanded skill instructions");
		expect(input?.commandText).toBe("/skill explain");
	},
);

function multipart(interrupt?: string) {
	const body = new FormData();
	body.set("message", "hello");
	body.append("images", new File(["image"], "image.png", { type: "image/png" }));
	body.append("textFiles", new File(["text"], "note.txt", { type: "text/plain" }));
	if (interrupt !== undefined) body.set("interrupt", interrupt);
	return body;
}

describe("save_dump immediate HTTP control", () => {
	test.each([false, true])(
		"save does not admit or interrupt a model turn (subagent=%s)",
		async (subagent) => {
			const f = fixture({
				control: "save",
				busy: true,
				status: "working",
				subagent,
				compact: true,
			});
			const response = await f.post({
				message: "/save_dump",
				interrupt: true,
				queueMode: "interrupt",
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				id: "saved-recording",
				narratorId: "session",
				partial: true,
			});
			expect(f.saveRecording).toHaveBeenCalledWith("session");
			expect(f.accept).not.toHaveBeenCalled();
			expect(f.legacySend).not.toHaveBeenCalled();
			expect(f.legacyPush).not.toHaveBeenCalled();
			expect(f.broadcast).not.toHaveBeenCalled();
		},
	);
	test("save cleans up unused multipart uploads", async () => {
		const f = fixture({ control: "save", busy: true, status: "working" });
		const body = multipart("true");
		body.set("message", "/save_dump");
		expect((await f.post(body)).status).toBe(200);
		expect(f.deletedImages).toEqual(["saved-image"]);
	});
	test("file references cannot silently disappear into a save control", async () => {
		const f = fixture({ control: "save" });
		const response = await f.post({
			message: "/save_dump",
			fileReferences: [{ id: "ref", deviceId: "local", path: "/test/file", label: "file" }],
		});
		expect(response.status).toBe(400);
		expect(f.saveRecording).not.toHaveBeenCalled();
		expect(f.accept).not.toHaveBeenCalled();
	});
});

describe("primary HTTP message admission", () => {
	test("semantic document is validated and passed intact to durable admission", async () => {
		const f = fixture({ buffered: true });
		const document = {
			version: 1,
			paragraphs: [{ children: [{ type: "text", text: "rich" }] }],
			assets: [],
		};
		expect((await f.post({ message: "rich", composerDocument: document })).status).toBe(202);
		expect(f.accept.mock.calls[0]?.[2].composerDocument).toEqual(document);
		expect((await f.post({ message: "different", composerDocument: document })).status).toBe(400);
		expect(
			(await f.post({ message: "rich", composerDocument: { ...document, version: 9 } })).status,
		).toBe(400);
	});
	test("multipart CRLF normalization keeps a pasted-image document in sync", async () => {
		const f = fixture({ buffered: true });
		const document = {
			version: 1,
			paragraphs: [
				{ children: [{ type: "text", text: "line one" }] },
				{
					children: [
						{ type: "text", text: "line two" },
						{ type: "attachment", id: "node", assetId: "asset" },
					],
				},
			],
			assets: [{ id: "asset", kind: "image", name: "image.png", size: 5, mimeType: "image/png" }],
		};
		const body = new FormData();
		body.set("message", "line one\nline two");
		body.append("images", new File(["image"], "image.png", { type: "image/png" }));
		body.set("composerDocument", JSON.stringify(document));
		expect((await f.post(body)).status).toBe(202);
		expect(f.accept.mock.calls[0]?.[1]).toBe("line one\nline two");
		expect(f.accept.mock.calls[0]?.[2].composerDocument).toEqual(document);
	});
	test("ZIP MIME alias survives HTTP parsing and downstream attachment validation", async () => {
		const f = fixture({ buffered: true });
		const zip = new File(["PK archive bytes"], "archive.zip", {
			type: "application/x-zip-compressed",
		});
		const document: ComposerDocument = {
			version: 1,
			paragraphs: [{ children: [{ type: "attachment", id: "node", assetId: "asset" }] }],
			assets: [
				{ id: "asset", kind: "textFile", name: zip.name, size: zip.size, mimeType: zip.type },
			],
		};
		const body = new FormData();
		body.set("message", "");
		body.set("composerDocument", JSON.stringify(document));
		body.append("textFiles", new File([zip], zip.name, { type: "application/zip" }));
		expect((await f.post(body)).status).toBe(202);
		const admission = f.accept.mock.calls[0]?.[2] as {
			composerDocument: ComposerDocument;
			textFiles: File[];
		};
		expect(admission.composerDocument).toEqual(document);
		expect(admission.textFiles[0].type).toBe("application/zip");
		validateComposerAssets(admission.composerDocument, [], admission.textFiles);
	});
	test("document adopts canonical file reference metadata from capture", async () => {
		const f = fixture({ buffered: true, canonicalPrefix: "/private" });
		const reference = { id: "ref", deviceId: "local", path: "/tmp/a.ts", label: "a.ts" };
		const document = {
			version: 1,
			paragraphs: [
				{
					children: [
						{ type: "text", text: "see " },
						{ type: "fileReference", id: "node", reference },
					],
				},
			],
			assets: [],
		};
		const message = "see #file:a.ts";
		const response = await f.post({
			message,
			fileReferences: [{ ...reference, inputRange: [4, message.length] }],
			composerDocument: document,
		});
		expect(response.status).toBe(202);
		const admission = f.accept.mock.calls[0]?.[2] as {
			composerDocument: ComposerDocument;
			fileReferences: { reference: FileReference }[];
		};
		const node = admission.composerDocument.paragraphs[0]?.children[1];
		expect(node?.type === "fileReference" && node.reference.path).toBe("/private/tmp/a.ts");
		// Durable admission re-validates against the captured snapshots.
		expect(() =>
			validateComposerProjection(
				admission.composerDocument,
				message,
				admission.fileReferences.map((snapshot) => snapshot.reference),
			),
		).not.toThrow();
	});
	test.each(["turn", "tool", "interrupt"] as const)(
		"explicit JSON mode %s overrides legacy flags",
		async (queueMode) => {
			const f = fixture({ buffered: true });
			expect(
				(await f.post({ message: "hello", queueMode, priority: true, interrupt: true })).status,
			).toBe(202);
			const admission = f.accept.mock.calls[0]?.[2];
			expect(admission?.queueMode).toBe(queueMode);
			expect(admission?.priority).toBe(queueMode !== "turn");
			expect(admission?.interrupt).toBe(queueMode === "interrupt");
		},
	);
	test("multipart explicit turn survives parsing and disables urgent flags", async () => {
		const f = fixture({ buffered: true });
		const body = multipart("true");
		body.set("queueMode", "turn");
		body.set("priority", "true");
		expect((await f.post(body)).status).toBe(202);
		expect(f.accept.mock.calls[0]?.[2].queueMode).toBe("turn");
		expect(f.accept.mock.calls[0]?.[2].interrupt).toBe(false);
		expect(f.accept.mock.calls[0]?.[2].priority).toBe(false);
	});
	test("invalid multipart mode is rejected before upload writes", async () => {
		const f = fixture();
		const body = multipart();
		body.set("queueMode", "urgent");
		expect((await f.post(body)).status).toBe(400);
		expect(f.accept).not.toHaveBeenCalled();
	});
	test.each([true, false, undefined])(
		"JSON preserves interrupt=%s and implies priority only when true",
		async (interrupt) => {
			const f = fixture({ buffered: true });
			const response = await f.post({ message: "hello", interrupt });
			expect(response.status).toBe(202);
			const admission = f.accept.mock.calls[0]?.[2];
			expect(admission?.interrupt).toBe(interrupt);
			expect(!!admission?.priority).toBe(interrupt === true);
			expect(f.legacySend).not.toHaveBeenCalled();
			expect(f.legacyPush).not.toHaveBeenCalled();
		},
	);

	test("JSON rejects a string interrupt instead of coercing it", async () => {
		const f = fixture();
		expect((await f.post({ message: "hello", interrupt: "true" })).status).toBe(400);
		expect(f.accept).not.toHaveBeenCalled();
	});

	test.each(["true", "false", undefined])(
		"multipart parses interrupt=%s without dropping attachments",
		async (interrupt) => {
			const f = fixture({ buffered: true });
			const response = await f.post(multipart(interrupt));
			expect(response.status).toBe(202);
			expect(await response.json()).toEqual({
				buffered: true,
				id: "queued-message",
				bufferedAt: "now",
			});
			const admission = f.accept.mock.calls[0]?.[2];
			expect(!!admission?.interrupt).toBe(interrupt === "true");
			expect(!!admission?.priority).toBe(interrupt === "true");
			expect(admission?.images).toEqual([{ imageId: "saved-image", mediaType: "image/png" }]);
			expect((admission?.textFiles as File[])[0]?.name).toBe("note.txt");
			expect(f.deletedImages).toEqual([]);
		},
	);

	test.each(["idle", "working", "waiting"] as const)(
		"%s status may accept behind a backlog with 202, never a busy error",
		async (status) => {
			const f = fixture({ status, buffered: true });
			expect((await f.post(multipart())).status).toBe(202);
			expect(f.accept).toHaveBeenCalledTimes(1);
			expect(f.deletedImages).toEqual([]);
			expect(f.broadcast).not.toHaveBeenCalled();
		},
	);

	test.each(["idle", "working"] as const)(
		"%s status can return a direct 201 and retain images",
		async (status) => {
			const f = fixture({ status });
			const response = await f.post(multipart());
			expect(response.status).toBe(201);
			expect(await response.json()).toMatchObject({ id: "user-message", contentText: "hello" });
			expect(f.deletedImages).toEqual([]);
			expect(f.accept.mock.calls[0]?.[2]).toMatchObject({
				userId: "owner",
				locale: "zh-CN",
				replyInUserLanguage: true,
				creator: { id: "owner", username: "Alice", avatarColor: "blue", avatarImageId: null },
			});
		},
	);

	test.each([false, true])(
		"file references reach admission but only display metadata reaches HTTP (buffered=%s)",
		async (buffered) => {
			const f = fixture({ buffered });
			const reference = {
				id: "ref",
				deviceId: "local",
				path: "/workspace/file.ts",
				label: "file.ts",
			};
			const response = await f.post({ message: "hello", fileReferences: [reference] });
			expect(response.status).toBe(buffered ? 202 : 201);
			expect(f.accept.mock.calls[0]?.[2].fileReferences).toEqual([
				expect.objectContaining({ reference, snapshotText: "private snapshot bytes" }),
			]);
			const payload = await response.json();
			expect(JSON.stringify(payload)).not.toContain("private snapshot bytes");
			if (!buffered) expect(payload.contentJson[0]).toEqual({ type: "file_reference", reference });
		},
	);

	test("rejected admission still cleans uploads", async () => {
		const f = fixture({ reject: true });
		expect((await f.post(multipart())).status).toBe(400);
		expect(f.deletedImages).toEqual(["saved-image"]);
	});

	test("busy interrupt reaches atomic admission without an HTTP-side interrupt or enqueue", async () => {
		const f = fixture({ status: "working", busy: true, buffered: true });
		expect(
			(await f.post({ message: "replacement", priority: false, interrupt: true })).status,
		).toBe(202);
		expect(f.accept.mock.calls[0]).toEqual([
			"session",
			"replacement",
			expect.objectContaining({ interrupt: true, priority: true }),
		]);
		expect(f.accept).toHaveBeenCalledTimes(1);
		expect(f.legacySend).not.toHaveBeenCalled();
		expect(f.legacyPush).not.toHaveBeenCalled();
	});

	test("ordinary priority remains a soft-boundary intent", async () => {
		const f = fixture({ buffered: true });
		expect((await f.post({ message: "hello", priority: true })).status).toBe(202);
		expect(f.accept.mock.calls[0]?.[2]).toMatchObject({ priority: true, interrupt: undefined });
	});

	test("compaction queues without waiting; interrupt opts out", async () => {
		for (const interrupt of [false, true]) {
			const f = fixture({ compact: true, buffered: true });
			expect((await f.post({ message: "hello", interrupt })).status).toBe(202);
			expect(f.accept.mock.calls[0]?.[2].queueOnly).toBe(!interrupt);
		}
	});

	test("queued /goal response preserves the UI flag", async () => {
		const f = fixture({ status: "working", busy: true, buffered: true });
		const response = await f.post({ message: "/goal do work" });
		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({
			buffered: true,
			id: "queued-message",
			bufferedAt: "now",
			specGoalQueued: true,
			objective: "do work",
		});
		expect(f.accept.mock.calls[0]?.[2].commandText).toBe("/goal do work");
	});

	test("a busy outline session queues /goal like a spec session, saying where its task goes", async () => {
		const f = fixture({ status: "working", busy: true, buffered: true, taskBackend: "outline" });
		const response = await f.post({ message: "/goal do work" });
		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({
			buffered: true,
			id: "queued-message",
			bufferedAt: "now",
			specGoalQueued: true,
			objective: "do work",
			taskBackend: "outline",
		});
		expect(f.accept.mock.calls[0]?.[2].commandText).toBe("/goal do work");
	});

	test.each([false, true])(
		"/goal to an outline subagent is refused before anything is persisted (busy=%s)",
		async (busy) => {
			const f = fixture({
				status: busy ? "working" : "idle",
				busy,
				buffered: busy,
				subagent: true,
				taskBackend: "outline",
			});
			const response = await f.post({ message: "/goal do work" });
			expect(response.status).toBe(409);
			expect(((await response.json()) as { error: string }).error).toContain("/goal");
			expect(f.accept).not.toHaveBeenCalled();
			expect(f.broadcast).not.toHaveBeenCalled();
		},
	);

	test.each([false, true])("model override travels with admission (busy=%s)", async (busy) => {
		const f = fixture({
			busy,
			status: busy ? "working" : "idle",
			buffered: busy,
			modelOverride: true,
		});
		expect((await f.post({ message: "/custom" })).status).toBe(busy ? 202 : 201);
		expect(f.updateModel).not.toHaveBeenCalled();
		expect(f.restoreModel).not.toHaveBeenCalled();
		expect(f.modelBroadcast).not.toHaveBeenCalled();
		expect(f.accept.mock.calls[0]?.[2].executionIntent).toEqual({
			modelOverride: { model: "replacement", mode: "temporary" },
		});
		expect(f.accept.mock.calls[0]).toEqual([
			"session",
			"expanded",
			expect.objectContaining({ preBashCommand: "pwd", commandText: "/custom" }),
		]);
	});

	test.each(["__agg__:old", "__unavailable__:old"])(
		"a command whose model was retired (%s) is refused by name before admission",
		async (modelOverride) => {
			for (const busy of [false, true]) {
				const f = fixture({ busy, status: busy ? "working" : "idle", modelOverride });
				const response = await f.post({ message: "/custom" });
				expect(response.status).toBe(400);
				expect(await response.json()).toMatchObject({
					messageCode: "COMMAND_MODEL_UNAVAILABLE",
					messageParams: { command: "custom" },
				});
				expect(f.accept).not.toHaveBeenCalled();
			}
		},
	);

	test("loop-less runtime owner with stale idle status does not receive a model override", async () => {
		const f = fixture({ runtimeBusy: true, buffered: true, modelOverride: true });
		expect((await f.post({ message: "/custom" })).status).toBe(202);
		expect(f.accept).toHaveBeenCalledTimes(1);
		expect(f.updateModel).not.toHaveBeenCalled();
		expect(f.restoreModel).not.toHaveBeenCalled();
		expect(f.modelBroadcast).not.toHaveBeenCalled();
	});

	test("stale busy model override is still owned by admission", async () => {
		const f = fixture({ status: "working", modelOverride: true });
		expect((await f.post({ message: "/custom" })).status).toBe(201);
		expect(f.updateModel).not.toHaveBeenCalled();
	});

	test.each(["bash", "load", "unload", "block", "unblock"] as const)(
		"interrupting %s control is admitted instead of directly executing",
		async (control) => {
			const f = fixture({ control, busy: true, status: "working", buffered: true });
			const response = await f.post({ message: `/${control} pwd`, interrupt: true });
			expect(response.status).toBe(202);
			expect(f.accept.mock.calls[0]?.[2]).toMatchObject({
				interrupt: true,
				executionIntent: { controlCommand: true },
				userId: "owner",
			});
		},
	);
});

// A delegated session is sent to through the same admission as any session: the same
// queue, the same intent scheduling, the same status codes. 201 = the input was claimed
// and delivered now (response is the persisted user message); 202 = it was accepted
// into the session's mailbox and will be consumed by the running/next run.
describe("subagent HTTP compatibility", () => {
	test.each([false, true])(
		"busy session queues and schedules interrupt intent identically (subagent=%s)",
		async (subagent) => {
			const f = fixture({ subagent, status: "working", busy: true, buffered: true });
			const response = await f.post(multipart("true"));
			expect(response.status).toBe(202);
			expect(await response.json()).toEqual({
				buffered: true,
				id: "queued-message",
				bufferedAt: "now",
			});
			expect(f.accept).toHaveBeenCalledTimes(1);
			// Interrupt intent reaches admission for every session; admission cancels the
			// current activity and handles this input next, inside the same run.
			expect(f.accept.mock.calls[0]?.[2]).toMatchObject({ interrupt: true, priority: true });
			expect(f.accept.mock.calls[0]?.[2].queueOnly).toBe(false);
			expect(f.legacySend).not.toHaveBeenCalled();
			expect(f.legacyPush).not.toHaveBeenCalled();
			// The mailbox owns the uploads now.
			expect(f.deletedImages).toEqual([]);
		},
	);

	test("explicit subagent priority is still passed through", async () => {
		const f = fixture({ subagent: true, status: "working", busy: true, buffered: true });
		expect((await f.post({ message: "hello", priority: true })).status).toBe(202);
		expect(f.accept.mock.calls[0]?.[2]).toMatchObject({ priority: true, interrupt: undefined });
	});

	test("idle subagent send is delivered immediately (201)", async () => {
		const f = fixture({ subagent: true });
		const response = await f.post({ message: "hello" });
		expect(response.status).toBe(201);
		expect((await response.json()).id).toBe("user-message");
		expect(f.accept).toHaveBeenCalledTimes(1);
	});

	test("idle compacting subagent queues behind the compaction; interrupt opts out", async () => {
		for (const interrupt of [false, true]) {
			const f = fixture({ subagent: true, compact: true, buffered: true });
			expect((await f.post({ message: "hello", interrupt })).status).toBe(202);
			// queueOnly: accepted durably, consumed by the post-compact drain, not now.
			expect(f.accept.mock.calls[0]?.[2]).toMatchObject({ queueOnly: !interrupt });
			expect(f.accept.mock.calls[0]?.[2].interrupt).toBe(interrupt);
		}
	});
});

describe("submission receipt HTTP contract", () => {
	test("200 exposes exactly the accepted receipt and not internal fingerprint or attachment metadata", async () => {
		const receipt = {
			status: "accepted",
			id: "mailbox-id",
			bufferedAt: "2026-11-24T00:00:00.000Z",
			state: "queued",
			messageId: null,
			dedupeExpiresAt: "2026-12-01T00:00:00.000Z",
		};
		const f = fixture({
			lookupSubmission: async () => ({
				...receipt,
				metadataJson: JSON.stringify({
					submissionFingerprint: "private",
					submissionAttachments: [],
				}),
			}),
		});
		const response = await f.receipt();
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(receipt);
	});
	test("unseen IDs are 404 with the known dedupe window, not guessed expired", async () => {
		const response = await fixture().receipt("random-unseen-id");
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ status: "not_found", dedupeWindowMs: 604800000 });
	});
	test("proven expiry is a 410 without automatic resubmission", async () => {
		const f = fixture({
			lookupSubmission: async () => {
				throw new AppError(
					"Submission receipt expired; explicitly send again with a new ID",
					410,
					"SUBMISSION_EXPIRED",
				);
			},
		});
		const response = await f.receipt();
		expect(response.status).toBe(410);
		expect(await response.json()).toMatchObject({ code: "SUBMISSION_EXPIRED" });
		expect(f.accept).not.toHaveBeenCalled();
	});
});

describe("client submission replay", () => {
	test("multipart upload retry returns old 202 receipt before creating another upload or readmitting", async () => {
		let fingerprint: string | undefined;
		const f = fixture({
			buffered: true,
			lookupSubmission: async () =>
				fingerprint
					? {
							id: "old-admission",
							bufferedAt: "original-time",
							metadataJson: JSON.stringify({ submissionFingerprint: fingerprint }),
							dedupeExpiresAt: new Date(Date.now() + 100_000).toISOString(),
						}
					: undefined,
		});
		const first = multipart("true");
		first.set("clientSubmissionId", "stable-upload-snapshot");
		expect((await f.post(first)).status).toBe(202);
		fingerprint = (f.accept.mock.calls[0]?.[2].submission as { fingerprint: string }).fingerprint;
		const replay = multipart("true");
		replay.set("clientSubmissionId", "stable-upload-snapshot");
		const response = await f.post(replay);
		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({
			buffered: true,
			id: "old-admission",
			bufferedAt: "original-time",
		});
		expect(f.accept).toHaveBeenCalledTimes(1);
		expect(f.deletedImages).toEqual([]);
	});
	test.each(["different-bytes", "different-channel"] as const)(
		"same attachment metadata with %s conflicts before new admission",
		async (change) => {
			let fingerprint: string | undefined;
			const f = fixture({
				buffered: true,
				lookupSubmission: async () =>
					fingerprint
						? {
								id: "old",
								bufferedAt: "then",
								metadataJson: JSON.stringify({ submissionFingerprint: fingerprint }),
								dedupeExpiresAt: new Date(Date.now() + 100_000).toISOString(),
							}
						: undefined,
			});
			const first = new FormData();
			first.set("message", "hello");
			first.set("clientSubmissionId", "attachment-identity");
			first.append("images", new File(["bytes-a"], "same.png", { type: "image/png" }));
			expect((await f.post(first)).status).toBe(202);
			fingerprint = (f.accept.mock.calls[0]?.[2].submission as { fingerprint: string }).fingerprint;
			const replay = new FormData();
			replay.set("message", "hello");
			replay.set("clientSubmissionId", "attachment-identity");
			replay.append(
				change === "different-channel" ? "textFiles" : "images",
				new File([change === "different-bytes" ? "bytes-b" : "bytes-a"], "same.png", {
					type: "image/png",
				}),
			);
			const response = await f.post(replay);
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({ code: "SUBMISSION_CONFLICT" });
			expect(f.accept).toHaveBeenCalledTimes(1);
			expect(f.deletedImages).toEqual([]);
		},
	);
	test("a consumed stage retries using its own immutable receipt digest instead of missing upload bytes", async () => {
		const content = {
			channel: "textFiles",
			name: "large.txt",
			size: 7,
			type: "text/plain",
			digest: await digestAttachment(new Blob(["bytes-a"])),
		};
		const fingerprint = submissionFingerprint({
			message: "hello",
			composerDocument: undefined,
			fileReferences: undefined,
			queueMode: undefined,
			priority: null,
			interrupt: null,
			attachments: [content],
		});
		const f = fixture({
			lookupSubmission: async () => ({
				id: "old-stage",
				bufferedAt: "then",
				metadataJson: JSON.stringify({
					submissionFingerprint: fingerprint,
					submissionAttachments: [{ ...content, uploadId: "consumed-stage" }],
				}),
				dedupeExpiresAt: new Date(Date.now() + 100_000).toISOString(),
			}),
		});
		const replay = new FormData();
		replay.set("message", "hello");
		replay.set("clientSubmissionId", "stage-snapshot");
		replay.set("stagedAttachments", JSON.stringify([{ uploadId: "consumed-stage", index: 0 }]));
		const response = await f.post(replay);
		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({ buffered: true, id: "old-stage", bufferedAt: "then" });
		expect(f.accept).not.toHaveBeenCalled();
	});
	test("same submission with different message or interrupt mode conflicts before admission", async () => {
		const fingerprint = submissionFingerprint({ message: "hello", queueMode: "turn" });
		const f = fixture({
			lookupSubmission: async () => ({
				id: "old",
				bufferedAt: "then",
				metadataJson: JSON.stringify({ submissionFingerprint: fingerprint }),
				dedupeExpiresAt: new Date(Date.now() + 100_000).toISOString(),
			}),
		});
		for (const message of ["changed", "hello"]) {
			const response = await f.post({
				message,
				clientSubmissionId: "stable",
				queueMode: "interrupt",
			});
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({
				error: "Client submission ID was already used for different content",
				code: "SUBMISSION_CONFLICT",
			});
		}
		expect(f.accept).not.toHaveBeenCalled();
	});
});
