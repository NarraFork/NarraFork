import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { buildBrowserAssets } from "@frontend/components/gen-ui/browser-test-assets";
import { canvasHref } from "@shared/canvas";
import type { GenUiRequestDefinition, GenUiRequestSubmission } from "@shared/gen-ui-request";
import { sessionQuestionCursor } from "@shared/human-attention";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { cleanDb } from "../../../tests/setup";
import {
	artifacts,
	narratorMessageRefs,
	narratorMessages,
	narratorQuestionEvents,
	narratorQuestions,
	narrators,
	narratorToolCalls,
	narratorToolOutputs,
	users,
} from "../../db/schema";
import type { ToolContext } from "../../lib/agent/types";
import { captureWorkerRejectionThrower, getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const { canvasResourceKey, markupResourceKey } = await import("../gen-ui/canvas-identity");
const realPreview = { ...(await import("../gen-ui/preview")) };
const contentVersion = "a".repeat(64);
let buildVersion: string | undefined = contentVersion;
let lastBuild: { narratorId: string; userId: string; toolCallId: string } | undefined;
mock.module("../gen-ui/preview", () => ({
	...realPreview,
	async buildGenUiPreview(narratorId: string, userId: string, ref: { toolCallId: string }) {
		lastBuild = { narratorId, userId, toolCallId: ref.toolCallId };
		if (!buildVersion) throw new Error("build failed");
		return { sourceHash: buildVersion };
	},
}));
const service = await import("../narrator-question-service");
const { bindNarratorMessageRefs } = await import("../narrator-refs/store");
const { openGenUiRequest, openCanvasRequest, getGenUiRequest, submitGenUiRequest } =
	await import("../gen-ui/input-request");
const { listHumanAttentionForPrincipal } = await import("../human-attention-service");
const { createGenUiRoutes } = await import("../../routes/gen-ui");
const { deliverInjection } = await import("../narrator-injection");
const { executeGenUiTool } = await import("../gen-ui/runtime");
const { localBackend } = await import("../../lib/agent/execution/local-backend");
const app = new Hono();
app.use("*", async (c, next) => {
	const sub = c.req.header("x-reader") ?? "owner";
	c.set("user", { sub, iat: 0, exp: 9999999999, role: sub === "admin" ? "admin" : "user" });
	await next();
});
app.route("/", createGenUiRoutes());
const actor = { narratorId: "source", userId: "owner" };
const definition: GenUiRequestDefinition = {
	version: 1,
	title: "Pick the label",
	context: "Use this for the primary action.",
	source: '<Stack><TextInput bind="note"/><Button onClick={submit("Done")}>OK</Button></Stack>',
};
const answer: GenUiRequestSubmission = {
	status: "submitted",
	submissionId: "client-winner",
	assignmentVersion: 1,
	revision: 1,
	message: "Done",
	fields: { note: "Start now" },
};
let ctx: ToolContext;
let scheduled: string[] = [];
let notice: { narratorId: string; userId: string | null | undefined; content: string } | undefined;
let beforePersist: (() => void) | undefined;
let afterPersist: (() => void) | undefined;
let failSchedule = false;
const previous = service.setQuestionServiceSeam({
	isLoopRunning: () => false,
	broadcastToNarrator: () => {},
	deliverInjection: async (n, options) => {
		beforePersist?.();
		const result = await deliverInjection(n, options);
		afterPersist?.();
		return result;
	},
	scheduleQuestionAnswerDelivery: async (n, id, content, principal) => {
		if (failSchedule) throw new Error("injected queue failure");
		scheduled.push(id);
		notice = { narratorId: n, userId: principal?.userId, content };
		return { ready: true, started: false };
	},
});
beforeEach(async () => {
	cleanDb(sqlite);
	buildVersion = contentVersion;
	lastBuild = undefined;
	scheduled = [];
	notice = undefined;
	beforePersist = undefined;
	afterPersist = undefined;
	failSchedule = false;
	const now = new Date().toISOString();
	for (const id of ["owner", "admin"])
		db.insert(users)
			.values({
				id,
				username: id,
				passwordHash: "unused",
				createdAt: now,
				role: id === "admin" ? "admin" : "user",
			})
			.run();
	for (const id of [actor.narratorId, "other"])
		db.insert(narrators)
			.values({
				id,
				ownerUserId: "owner",
				visibility: "private",
				writeAudience: "owner",
				createdAt: now,
				updatedAt: now,
			})
			.run();
	db.insert(narratorMessages)
		.values({
			id: "msg",
			narratorId: actor.narratorId,
			role: "assistant",
			contentText: "",
			contentJson: [],
			createdAt: now,
		})
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: "ref", narratorId: actor.narratorId, messageId: "msg", seq: 1 })
		.run();
	db.insert(narratorToolCalls)
		.values({
			id: "row",
			narratorId: actor.narratorId,
			messageId: "msg",
			toolUseId: "use",
			toolName: "Canvas",
			status: "running",
			executionAttempt: 1,
			executionIdentityVersion: 1,
			createdAt: now,
			inputJson: {
				action: "request",
				source: definition.source,
				title: definition.title,
				context: definition.context,
			},
		})
		.run();
	const cwd = process.cwd();
	const path = await localBackend.resolvePathIdentity(cwd);
	ctx = {
		...actor,
		currentToolUseId: "use",
		toolCallBinding: { toolCallId: "row", attempt: 1 },
		signal: new AbortController().signal,
		cwd,
		locale: "en",
		workspaceContext: {
			revision: 1,
			deviceId: "local",
			cwd,
			pathFlavor: localBackend.pathFlavor === "windows" ? "windows" : "posix",
			contextKey: "fixture",
			capabilities: { switchDirectory: true },
		},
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
	};
});
afterAll(async () => {
	service.setQuestionServiceSeam(previous);
	mock.module("../gen-ui/preview", () => realPreview);
	mock.module("../../db", () => realDb);
	mock.restore();
	await fixture.close();
});
async function open() {
	return { ...actor, requestId: (await openGenUiRequest(ctx, definition)).requestId };
}
function api(requestId: string, body?: unknown, reader = "owner", session = actor.narratorId) {
	return app.request(`/${session}/gen-ui/requests/${requestId}`, {
		headers: { "x-reader": reader, "Content-Type": "application/json" },
		...(body !== undefined ? { method: "POST", body: JSON.stringify(body) } : {}),
	});
}

const canvasId = "published-canvas";
const canvasAnswer = { ...answer, contentVersion };
const canvas = { narratorId: "designer", toolUseId: "show-use", toolCallId: "show-call" };
const shown = {
	genUi: {
		version: 1,
		toolUseId: canvas.toolUseId,
		toolCallId: canvas.toolCallId,
		workspaceKey: "fixture",
		deviceId: "local",
		cwd: "/project",
		directory: "/project/.narrafork/gen_ui/prototype",
		entry: "App.tsx",
		title: "Login prototype",
	},
	genUiShow: { version: 1, size: "md", shownAt: new Date().toISOString() },
} as const;
function showCanvas() {
	const now = new Date().toISOString();
	db.insert(narrators)
		.values({
			id: canvas.narratorId,
			ownerUserId: "owner",
			type: "subagent",
			parentNarratorId: actor.narratorId,
			aclRootNarratorId: actor.narratorId,
			createdAt: now,
			updatedAt: now,
		})
		.run();
	db.insert(narratorMessages)
		.values({
			id: "show-msg",
			narratorId: canvas.narratorId,
			role: "assistant",
			contentJson: [],
			createdAt: now,
		})
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: "show-ref", narratorId: canvas.narratorId, messageId: "show-msg", seq: 1 })
		.run();
	db.insert(narratorToolCalls)
		.values({
			id: canvas.toolCallId,
			narratorId: canvas.narratorId,
			messageId: "show-msg",
			toolUseId: canvas.toolUseId,
			toolName: "Canvas",
			status: "success",
			executionIdentityVersion: 1,
			executionAttempt: 1,
			inputJson: { action: "show", path: shown.genUi.directory },
			createdAt: now,
			completedAt: now,
		})
		.run();
	db.insert(narratorToolOutputs)
		.values({ toolCallId: canvas.toolCallId, outputJson: { _metadata: shown } })
		.run();
	db.insert(artifacts)
		.values({
			id: canvasId,
			resourceKey: canvasResourceKey(actor.narratorId, shown.genUi),
			rootId: actor.narratorId,
			...canvas,
			ownerUserId: actor.userId,
			creatorId: actor.userId,
			title: shown.genUi.title,
			usage: "temporary",
			description: "",
			format: "canvas",
			revision: "publication-1",
			sourceHash: contentVersion,
			createdAt: now,
			updatedAt: now,
		})
		.run();
	db.update(narratorToolCalls)
		.set({ inputJson: { action: "request", canvas } })
		.where(eq(narratorToolCalls.id, "row"))
		.run();
}
function nextRequestContext() {
	db.insert(narratorToolCalls)
		.values({
			id: "next-row",
			narratorId: canvas.narratorId,
			messageId: "show-msg",
			toolUseId: "next-use",
			toolName: "Canvas",
			status: "running",
			executionIdentityVersion: 1,
			executionAttempt: 1,
			inputJson: { action: "request", canvas },
			createdAt: new Date().toISOString(),
		})
		.run();
	return {
		...ctx,
		narratorId: canvas.narratorId,
		currentToolUseId: "next-use",
		toolCallBinding: { toolCallId: "next-row", attempt: 1 },
	};
}
const query = "toolUseId=show-use&toolCallId=show-call";
const lookup = (params = query, reader = "owner") =>
	app.request(`/designer/gen-ui/canvas-request?${params}`, { headers: { "x-reader": reader } });

function showAgain() {
	const newer = { narratorId: actor.narratorId, toolCallId: "later-call", toolUseId: "later-use" };
	const now = new Date().toISOString();
	db.insert(narratorToolCalls)
		.values({
			id: newer.toolCallId,
			narratorId: newer.narratorId,
			toolUseId: newer.toolUseId,
			messageId: "msg",
			toolName: "Canvas",
			status: "success",
			executionIdentityVersion: 1,
			executionAttempt: 1,
			createdAt: now,
			completedAt: now,
			inputJson: { action: "show", path: shown.genUi.directory },
		})
		.run();
	db.insert(narratorToolOutputs)
		.values({
			toolCallId: newer.toolCallId,
			outputJson: {
				_metadata: {
					...shown,
					genUi: {
						...shown.genUi,
						toolUseId: newer.toolUseId,
						toolCallId: newer.toolCallId,
						canvasId,
						title: "Newer title",
					},
				},
			},
		})
		.run();
	db.update(artifacts).set(newer).where(eq(artifacts.id, canvasId)).run();
	return { ...newer, canvasId };
}

test("only a new canvas request notifies its source, without leaking question details", async () => {
	const { eventBus } = await import("@server/lib/event-bus");
	const frames: unknown[] = [];
	const listen = (event: import("@server/lib/event-bus").NarraForkEvent) => {
		if (event.type === "narrator:ws_broadcast" && event.message.type === "canvas_request_changed")
			frames.push(event.message);
	};
	eventBus.on("narrator:ws_broadcast", listen);
	try {
		showCanvas();
		await openCanvasRequest(ctx, { canvasId });
		await openCanvasRequest(ctx, { canvasId });
		expect(frames).toEqual([
			{ type: "canvas_request_changed", narratorId: canvas.narratorId, canvasId },
		]);
	} finally {
		eventBus.off("narrator:ws_broadcast", listen);
	}
});

test("the permanent ID follows another session's show without moving the answer or the first evidence", async () => {
	showCanvas();
	const receipt = await openCanvasRequest(ctx, { canvasId });
	const { requestId } = receipt;
	const newer = showAgain();
	expect(await openCanvasRequest(ctx, { canvasId })).toEqual(receipt);
	const next = nextRequestContext();
	for (const address of [canvas, newer, { canvasId }]) {
		expect(await captureWorkerRejectionThrower(openCanvasRequest(next, address))).toThrow(
			"already has an open",
		);
	}
	expect(db.select().from(narratorQuestions).all()).toMatchObject([
		{ id: requestId, canvasId, canvasToolCallId: canvas.toolCallId },
	]);
	const expected = {
		request: { requestId, canvas: newer, title: shown.genUi.title, revision: 1, contentVersion },
	};
	for (const result of [
		await lookup(),
		await lookup(`canvasId=${canvasId}`),
		await app.request(`/source/gen-ui/canvas-request?toolUseId=later-use&toolCallId=later-call`),
	]) {
		expect(await result.json()).toMatchObject(expected);
	}
	db.delete(narratorMessageRefs).where(eq(narratorMessageRefs.id, "show-ref")).run();
	db.update(narratorQuestions).set({ assignmentVersion: 2 }).run();
	expect(await (await lookup(`canvasId=${canvasId}`)).json()).toMatchObject(expected);
	const page = await listHumanAttentionForPrincipal({ userId: "owner", isAdmin: false });
	expect(page.items).toMatchObject([
		{ requestId, canvas: newer, assignmentVersion: 2, narratorId: actor.narratorId },
	]);
	expect((await api(requestId, canvasAnswer)).status).toBe(409);
	expect((await api(requestId, { ...canvasAnswer, assignmentVersion: 2 })).status).toBe(200);
	expect(lastBuild).toEqual({ ...actor, toolCallId: newer.toolCallId });
	expect(notice).toMatchObject(actor);
});

test("a private preview cannot borrow an existing publication by directory or replace its link", async () => {
	showCanvas();
	const published = showAgain();
	db.update(narratorToolOutputs)
		.set({
			outputJson: {
				_metadata: { ...shown, genUiShow: { ...shown.genUiShow, previewOnly: true } },
			},
		})
		.where(eq(narratorToolOutputs.toolCallId, canvas.toolCallId))
		.run();
	for (const locator of [canvas, { ...canvas, canvasId }]) {
		expect(await captureWorkerRejectionThrower(openCanvasRequest(ctx, locator))).toThrow(
			"interactive canvas",
		);
	}
	expect(db.select().from(narratorQuestions).all()).toEqual([]);
	const { requestId } = await openCanvasRequest(ctx, { canvasId });
	expect(await (await lookup(`canvasId=${canvasId}`)).json()).toMatchObject({
		request: { requestId, canvas: published },
	});
});

test("a pre-ID open request deduplicates against later shows and upgrades by its exact authorized receipt", async () => {
	showCanvas();
	const { requestId } = await openCanvasRequest(ctx, canvas);
	const frozen = { version: 1, title: shown.genUi.title, context: "", canvas };
	db.update(narratorQuestions).set({ canvasId: null, questionsJson: frozen }).run();
	const newer = showAgain();
	expect(
		await captureWorkerRejectionThrower(openCanvasRequest(nextRequestContext(), { canvasId })),
	).toThrow("already has an open");
	expect(await (await lookup(`canvasId=${canvasId}`, "admin")).json()).toEqual({ request: null });
	expect(db.select().from(narratorQuestions).get()?.canvasId).toBeNull();
	expect(await (await lookup(`canvasId=${canvasId}`)).json()).toMatchObject({
		request: { requestId, canvas: newer, contentVersion },
	});
	expect(db.select().from(narratorQuestions).get()).toMatchObject({
		canvasId,
		questionsJson: frozen,
		canvasToolCallId: canvas.toolCallId,
	});
	expect((await api(requestId, canvasAnswer)).status).toBe(200);
});

test("missing, stale, failed, and in-flight changes never place answers; retries recover the first receipt", async () => {
	showCanvas();
	const { requestId } = await openCanvasRequest(ctx, { canvasId });
	expect(lastBuild).toEqual({
		narratorId: canvas.narratorId,
		userId: actor.userId,
		toolCallId: canvas.toolCallId,
	});
	const changed = "b".repeat(64);
	const dismiss = {
		status: "closed",
		revision: 1,
		assignmentVersion: 1,
		submissionId: "close-window",
	};
	for (const body of [answer, dismiss, { ...canvasAnswer, contentVersion: changed }]) {
		expect((await api(requestId, body)).status).toBe(409);
	}
	expect((await api(requestId, { ...answer, contentVersion: "" })).status).toBe(400);
	buildVersion = undefined;
	expect((await api(requestId, canvasAnswer)).status).toBe(422);
	buildVersion = changed;
	expect((await api(requestId, canvasAnswer)).status).toBe(409);
	buildVersion = contentVersion;
	beforePersist = () => db.update(artifacts).set({ sourceHash: changed }).run();
	expect((await api(requestId, canvasAnswer)).status).toBe(409);
	beforePersist = undefined;
	expect(scheduled).toEqual([]);
	expect(db.select().from(narratorQuestionEvents).all()).toEqual([]);
	expect(db.select().from(narratorMessages).all()).toHaveLength(2);
	expect(await (await api(requestId)).json()).toMatchObject({
		status: "open",
		revision: 1,
		contentVersion: changed,
	});
	buildVersion = changed;
	expect((await api(requestId, { ...dismiss, contentVersion })).status).toBe(409);
	const body = { ...canvasAnswer, contentVersion: changed };
	const saved = await (await api(requestId, body)).json();
	expect(saved).toMatchObject({ status: "answered" });
	buildVersion = undefined;
	db.delete(artifacts).run();
	expect(await (await api(requestId, body)).json()).toEqual(saved);
	expect(scheduled).toHaveLength(1);
});

test("replacing just the permanent binding during answer placement aborts the claim and message", async () => {
	showCanvas();
	const { requestId } = await openCanvasRequest(ctx, { canvasId });
	beforePersist = () => db.update(narratorQuestions).set({ canvasId: "another-resource" }).run();
	expect((await api(requestId, canvasAnswer)).status).toBe(409);
	expect(db.select().from(narratorQuestions).get()).toMatchObject({
		status: "open",
		canvasId: "another-resource",
		canvasToolCallId: canvas.toolCallId,
		answerMessageId: null,
	});
	expect(db.select().from(narratorQuestionEvents).all()).toEqual([]);
	expect(db.select().from(narratorMessages).all()).toHaveLength(2);
	expect(scheduled).toEqual([]);
});

test("creation requires a published, authorized, buildable resource and rechecks it inside the transaction", async () => {
	showCanvas();
	const changed = "b".repeat(64);
	buildVersion = undefined;
	expect(await captureWorkerRejectionThrower(openCanvasRequest(ctx, { canvasId }))).toThrow(
		"build failed",
	);
	buildVersion = changed;
	expect(await captureWorkerRejectionThrower(openCanvasRequest(ctx, { canvasId }))).toThrow(
		"changed",
	);
	buildVersion = contentVersion;
	const interrupted = {
		...ctx,
		recheckAuthorization: async () => {
			db.update(artifacts).set({ sourceHash: changed }).run();
		},
	};
	expect(await captureWorkerRejectionThrower(openCanvasRequest(interrupted, { canvasId }))).toThrow(
		"changed",
	);
	db.update(artifacts).set({ sourceHash: contentVersion, resourceKey: "not-this-directory" }).run();
	for (const address of [{ canvasId }, canvas, { ...canvas, canvasId: "wrong" }]) {
		expect(await captureWorkerRejectionThrower(openCanvasRequest(ctx, address))).toThrow(
			"interactive canvas",
		);
	}
	db.delete(artifacts).run();
	expect(await captureWorkerRejectionThrower(openCanvasRequest(ctx, canvas))).toThrow(
		"interactive canvas",
	);
	expect(db.select().from(narratorQuestions).all()).toEqual([]);
});

test("a queued plain message freezes the authorized show, not a caller hint or a later publication", async () => {
	showCanvas();
	const { acceptUserMessage } = await import("../narrator-session");
	const { claimInboxHead, inboxClaim, persistClaimedUserInput, withInboxOwner } =
		await import("../agent-runtime/inbox");
	const { projectMailboxUserMessage, toBufferSummary } = await import("../narrator-buffer");
	const text = "Use this palette";
	const options = {
		userId: actor.userId,
		queueOnly: true,
		canvasAdmission: { canvas: { canvasId } },
		submission: { clientSubmissionId: "ui-action", fingerprint: "once" },
	};
	const accepted = await acceptUserMessage(actor.narratorId, text, options);
	expect(accepted.buffered).toBe(true);
	showAgain();
	await withInboxOwner(actor.narratorId, async () => {
		const row = await claimInboxHead(actor.narratorId, () => true);
		if (!row) throw new Error("Missing canvas message");
		const source = { origin: "canvas", canvasId, sourceNarratorId: canvas.narratorId } as const;
		expect(JSON.parse(row.metadataJson ?? "{}").canvasOrigin).toEqual(source);
		expect(row.metadataJson).not.toContain(shown.genUi.directory);
		expect(inboxClaim(row).canvasOrigin).toEqual(source);
		const buffered = projectMailboxUserMessage(row);
		const [summary] = toBufferSummary([buffered]);
		expect(summary.originLabel).toBe("canvas");
		expect(JSON.stringify(summary)).not.toContain(canvasId);
		const saved = await persistClaimedUserInput({
			claim: buffered._mailboxClaim!,
			narratorId: actor.narratorId,
			text: buffered.text,
			createdBy: buffered.createdBy,
			contentBlocks: [{ type: "text", text: buffered.text }],
		});
		const expected = {
			origin: "user",
			role: "user",
			createdBy: actor.userId,
			originLabel: `canvas:v1:${canvas.narratorId}:${canvasId}`,
		};
		expect(saved).toMatchObject({
			...expected,
			contentText: text,
			contentJson: [{ type: "text", text }],
		});
		expect(
			db.select().from(narratorMessages).where(eq(narratorMessages.id, saved.id)).get(),
		).toMatchObject(expected);
	});
	expect(await acceptUserMessage(actor.narratorId, text, options)).toMatchObject({
		...accepted,
		duplicate: true,
	});
	const { assertCanvasAccessTx } = await import("../gen-ui/input-request");
	expect(assertCanvasAccessTx({ ...actor, canvas }, db)).toEqual({
		origin: "canvas",
		canvasId,
		sourceNarratorId: actor.narratorId,
	});
	db.delete(artifacts).run();
	expect(assertCanvasAccessTx({ ...actor, canvas }, db)).toEqual({
		origin: "canvas",
		canvasId: null,
		sourceNarratorId: canvas.narratorId,
	});
});

test("a verified inline publication can open a view but cannot collect a file app decision", async () => {
	showCanvas();
	const resourceKey = markupResourceKey(actor.narratorId, canvas.narratorId, canvas.toolCallId);
	db.update(artifacts).set({ resourceKey }).run();
	db.update(narratorToolOutputs)
		.set({ outputJson: { _metadata: { genUiInline: { version: 1, canvasId } } } })
		.run();
	const view = (query: string) =>
		app.request(`/designer/gen-ui/canvas-view?canvasId=${canvasId}&${query}`);
	expect((await view("conversationId=source")).status).toBe(200);
	const { assertCanvasAccessTx } = await import("../gen-ui/input-request");
	const admit = () => assertCanvasAccessTx({ ...actor, canvas: { canvasId } }, db);
	expect(admit()).toEqual({ origin: "canvas", canvasId, sourceNarratorId: canvas.narratorId });
	expect((await view("conversationId=other")).status).toBe(404);
	expect((await view("conversationId=source&canvasId=wrong")).status).toBe(400);
	expect(await (await lookup(`canvasId=${canvasId}`)).json()).toEqual({ request: null });
	expect(await captureWorkerRejectionThrower(openCanvasRequest(ctx, { canvasId }))).toThrow(
		"interactive canvas",
	);
	for (const genUiInline of [
		{ version: 1, canvasId: "wrong" },
		{ version: 1, previewOnly: true },
	]) {
		db.update(narratorToolOutputs)
			.set({ outputJson: { _metadata: { genUiInline } } })
			.run();
		expect((await view("conversationId=source")).status).toBe(404);
		expect(admit).toThrow("interactive canvas");
	}
});

test("PostgreSQL admission uses its own transaction for both identities and never requires question delivery", async () => {
	showCanvas();
	const { assertCanvasAccessPg } = await import("../gen-ui/input-request");
	const { PgDialect } = await import("drizzle-orm/pg-core");
	// Run the actual ACL and joins against the isolated fixture, adapting only
	// the PG driver placeholders and text casts. No production fallback.
	const tx = {
		async execute(statement: import("drizzle-orm").SQL) {
			const query = new PgDialect().sqlToQuery(statement);
			return sqlite
				.query(query.sql.replace(/\$\d+/g, "?").replaceAll("::text", ""))
				.all(...(query.params as string[]));
		},
	} as unknown as Parameters<typeof assertCanvasAccessPg>[1];
	bindNarratorMessageRefs({ backend: "postgres", port: {} as never });
	try {
		const expected = { origin: "canvas", canvasId, sourceNarratorId: canvas.narratorId } as const;
		expect(await assertCanvasAccessPg({ ...actor, canvas: { canvasId } }, tx)).toEqual(expected);
		expect(await assertCanvasAccessPg({ ...actor, canvas }, tx)).toEqual(expected);
		expect(await (await lookup(`canvasId=${canvasId}`)).json()).toEqual({ request: null });
		expect((await api("not-deliverable")).status).toBe(503);
		await expect(
			assertCanvasAccessPg({ ...actor, narratorId: "other", canvas: { canvasId } }, tx),
		).rejects.toThrow("interactive canvas");
		showAgain();
		expect(await assertCanvasAccessPg({ ...actor, canvas }, tx)).toEqual({
			...expected,
			sourceNarratorId: actor.narratorId,
		});
		db.update(artifacts).set({ resourceKey: "wrong" }).run();
		await expect(assertCanvasAccessPg({ ...actor, canvas: { canvasId } }, tx)).rejects.toThrow(
			"interactive canvas",
		);
		db.update(narratorToolCalls).set({ outputCleared: true }).run();
		await expect(assertCanvasAccessPg({ ...actor, canvas }, tx)).rejects.toThrow(
			"interactive canvas",
		);
	} finally {
		bindNarratorMessageRefs(undefined);
	}
});

test("a message may leave the canvas's tree for a session its sender can drive; views may not", async () => {
	showCanvas();
	const { assertCanvasAccessPg, assertCanvasAccessTx, assertCanvasMessageTx } =
		await import("../gen-ui/input-request");
	const { PgDialect } = await import("drizzle-orm/pg-core");
	const tx = {
		async execute(statement: import("drizzle-orm").SQL) {
			const query = new PgDialect().sqlToQuery(statement);
			return sqlite
				.query(query.sql.replace(/\$\d+/g, "?").replaceAll("::text", ""))
				.all(...(query.params as string[]));
		},
	} as unknown as Parameters<typeof assertCanvasAccessPg>[1];
	const expected = { origin: "canvas", canvasId, sourceNarratorId: canvas.narratorId } as const;
	for (const locator of [canvas, { canvasId }]) {
		const args = { ...actor, narratorId: "other", canvas: locator };
		expect(() => assertCanvasAccessTx(args, db)).toThrow("interactive canvas");
		expect(assertCanvasMessageTx(args, db)).toEqual(expected);
		expect(await assertCanvasAccessPg(args, tx, true)).toEqual(expected);
	}
	const refused = async (args: typeof actor) => {
		const message = { ...args, canvas: { canvasId } };
		expect(() => assertCanvasMessageTx(message, db)).toThrow();
		await expect(assertCanvasAccessPg(message, tx, true)).rejects.toThrow();
	};
	const now = new Date().toISOString();
	db.insert(users)
		.values({ id: "guest", username: "guest", passwordHash: "x", createdAt: now, role: "user" })
		.run();
	const guests = { ownerUserId: "guest", visibility: "private", writeAudience: "owner" } as const;
	db.insert(narrators)
		.values({ id: "guests", ...guests, createdAt: now, updatedAt: now })
		.run();
	// Neither end may be someone else's: not the destination, not the session of the canvas.
	await refused({ ...actor, narratorId: "guests" });
	await refused({ narratorId: "guests", userId: "guest" });
	db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "other")).run();
	await refused({ ...actor, narratorId: "other" });
});

test("canvas discovery uses the original asker's identity, not the display session or message target", async () => {
	showCanvas();
	expect(await (await lookup()).json()).toEqual({ request: null });
	const receipt = await openCanvasRequest(ctx, canvas);
	const { requestId } = receipt;
	expect(await openCanvasRequest(ctx, canvas)).toEqual(receipt);
	expect(
		await captureWorkerRejectionThrower(openCanvasRequest(ctx, canvas, "Different decision")),
	).toThrow("changed");
	expect(await captureWorkerRejectionThrower(openGenUiRequest(ctx, definition))).toThrow("changed");
	const detail = {
		requestId,
		narratorId: actor.narratorId,
		toolCallId: "row",
		toolUseId: "use",
		canvas,
		title: shown.genUi.title,
		status: "open",
		revision: 1,
		assignmentVersion: 1,
	};
	const found = await lookup();
	expect(found.status).toBe(200);
	expect(found.headers.get("cache-control")).toBe("no-store");
	expect(await found.json()).toMatchObject({ request: detail });
	const direct = await (await api(requestId)).json();
	expect(direct).toMatchObject(detail);
	expect(direct).not.toHaveProperty("source");
	const page = await listHumanAttentionForPrincipal({ userId: "owner", isAdmin: false });
	expect(page.items).toMatchObject([
		{
			requestId,
			toolName: "Canvas",
			summary: shown.genUi.title,
			narratorId: actor.narratorId,
			messageId: "msg",
			canvas,
		},
	]);
	expect(JSON.stringify(page)).not.toContain(shown.genUi.directory);
	expect(await (await lookup(query, "admin")).json()).toEqual({ request: null });
	expect((await api(requestId, answer, "admin")).status).toBe(404);
	expect((await api(requestId, answer, "owner", canvas.narratorId)).status).toBe(404);
	const dynamic = {
		...canvasAnswer,
		message: "Use this palette",
		fields: { colors: ["blue", null, 3, true], intensity: 0.3 },
	};
	const [a, b] = await Promise.all([api(requestId, dynamic), api(requestId, dynamic)]);
	expect([a.status, b.status]).toEqual([200, 200]);
	const saved = (await a.json()) as { answerMessageId: string };
	expect(await b.json()).toEqual(saved);
	expect(scheduled).toEqual([saved.answerMessageId]);
	expect(notice).toMatchObject(actor);
	expect(notice?.content).toContain("Use this palette");
	expect(notice?.content).toContain("blue");
	expect(await (await lookup()).json()).toEqual({ request: null });
	expect((await listHumanAttentionForPrincipal({ userId: "owner", isAdmin: false })).items).toEqual(
		[],
	);
	db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, canvas.narratorId)).run();
	expect(await (await api(requestId, dynamic)).json()).toEqual(saved);
	expect((await api(requestId, answer)).status).toBe(409);
	expect(scheduled).toHaveLength(1);
});

test("the tool returns a receipt, not an answer; the same canvas has one open decision across its tree", async () => {
	showCanvas();
	const next = nextRequestContext();
	const link = canvasHref({ ...canvas, targetNarratorId: canvas.narratorId });
	const result = await executeGenUiTool(
		{ action: "request", canvas: link, title: "Choose a palette", context: "Feedback" },
		ctx,
	);
	const { requestId } = result.metadata?.genUiRequest as { requestId: string };
	expect(requestId).toBeTruthy();
	expect(scheduled).toEqual([]);
	expect(await captureWorkerRejectionThrower(openCanvasRequest(next, canvas))).toThrow(
		"already has an open",
	);
	const principal = { userId: actor.userId, isAdmin: false };
	const mine = await listHumanAttentionForPrincipal(principal, {
		cursor: sessionQuestionCursor(actor.narratorId),
	});
	expect(mine.items).toMatchObject([{ requestId, canvas, summary: "Choose a palette" }]);
	const { getHumanAttentionForPrincipal } = await import("../human-attention-service");
	expect((await getHumanAttentionForPrincipal(principal, `question:${requestId}`)).item).toEqual(
		mine.items[0]!,
	);
	expect(
		(
			await listHumanAttentionForPrincipal(principal, {
				cursor: sessionQuestionCursor(canvas.narratorId),
			})
		).items,
	).toEqual([]);
	for (const patch of [
		{ fields: {} },
		{ fields: { nested: [{}] } },
		{ fields: { __nf0: 1 } },
		{ targetNarratorId: canvas.narratorId },
	]) {
		expect((await api(requestId, { ...answer, ...patch })).status).toBe(400);
	}
	expect((await api(requestId, { ...answer, assignmentVersion: 2 })).status).toBe(409);
	const saved = await submitGenUiRequest({ ...actor, requestId, submission: canvasAnswer });
	const nextId = (await openCanvasRequest(next, canvas)).requestId;
	expect(nextId).not.toBe(requestId);
	expect(await submitGenUiRequest({ ...actor, requestId, submission: canvasAnswer })).toEqual(
		saved,
	);
	const { reconcileQuestionHistoryInTransaction } = await import("../narrator-question-history");
	const history = db.transaction((tx) =>
		reconcileQuestionHistoryInTransaction(tx, actor.narratorId, {
			deletedMessageIds: [saved.answerMessageId],
		}),
	);
	expect(history.withdrawnQuestionIds).toEqual([requestId]);
	expect((await api(requestId, answer)).status).toBe(409);
	expect(await (await lookup()).json()).toMatchObject({
		request: { requestId: nextId, narratorId: canvas.narratorId },
	});
	expect(scheduled).toEqual([saved.answerMessageId]);
	expect((await service.withdrawAsyncQuestions(canvas.narratorId, [nextId])).withdrawn).toEqual([
		nextId,
	]);
	expect(await (await lookup()).json()).toEqual({ request: null });
});

test("canvas navigation checks the opener and any explicit destination, not just access to the file", async () => {
	showCanvas();
	const view = (params: string) => app.request(`/designer/gen-ui/canvas-view?${query}&${params}`);
	expect(await (await view("conversationId=source&targetNarratorId=designer")).json()).toEqual({
		ok: true,
		canvasId,
	});
	expect((await view("conversationId=source&targetNarratorId=other")).status).toBe(404);
	expect((await view("conversationId=other")).status).toBe(404);
	for (const params of [
		"targetNarratorId=source",
		"conversationId=source&targetNarratorId=",
		"conversationId=source&conversationId=other",
		"conversationId=source&path=app",
	])
		expect((await view(params)).status).toBe(400);
	for (const params of [
		"toolUseId=show-use",
		`${query}&toolCallId=show-call`,
		`${query}&path=private`,
		`${query}&conversationId=source`,
	])
		expect((await lookup(params)).status).toBe(400);
	db.update(narrators)
		.set({ aclRootNarratorId: "other" })
		.where(eq(narrators.id, canvas.narratorId))
		.run();
	expect(await captureWorkerRejectionThrower(openCanvasRequest(ctx, canvas))).toThrow("agent tree");
	expect((await view("conversationId=source")).status).toBe(404);
	expect(db.select().from(narratorQuestions).all()).toEqual([]);
});

test("creation rejects stale or invisible shows, exchanged IDs, markup, creates, waits and COW copies", async () => {
	showCanvas();
	const reject = async () =>
		expect(await captureWorkerRejectionThrower(openCanvasRequest(ctx, canvas))).toThrow(
			"interactive canvas",
		);
	for (const ref of [
		{ ...canvas, toolUseId: "wrong" },
		{ ...canvas, toolCallId: "row" },
		{ ...canvas, narratorId: actor.narratorId },
	])
		expect(await captureWorkerRejectionThrower(openCanvasRequest(ctx, ref))).toThrow(
			"interactive canvas",
		);
	for (const change of [
		{ status: "running" },
		{ status: "fail" },
		{ toolName: "Bash" },
		{ executionOriginToolCallId: "origin" },
		{ outputCleared: true },
	] as const) {
		db.update(narratorToolCalls)
			.set({
				status: "success",
				toolName: "Canvas",
				executionOriginToolCallId: null,
				outputCleared: false,
				...change,
			})
			.where(eq(narratorToolCalls.id, canvas.toolCallId))
			.run();
		await reject();
	}
	db.update(narratorToolCalls).set({ outputCleared: false }).run();
	for (const metadata of [
		{ genUiInline: { version: 1 } },
		{ genUi: shown.genUi },
		{ ...shown, genUiForm: { version: 1, status: "submitted" } },
		{ ...shown, genUi: { ...shown.genUi, toolUseId: "wrong" } },
		{ ...shown, genUi: { ...shown.genUi, toolCallId: "wrong" } },
		{ ...shown, overBudget: "x".repeat(65536) },
	]) {
		db.update(narratorToolOutputs)
			.set({ outputJson: { _metadata: metadata } })
			.run();
		await reject();
	}
	db.update(narratorToolOutputs)
		.set({ outputJson: { _metadata: shown } })
		.run();
	db.delete(narratorMessageRefs).where(eq(narratorMessageRefs.id, "show-ref")).run();
	await reject();
	expect(db.select().from(narratorQuestions).all()).toEqual([]);
});

test("moving the source to a different tree before commit rolls back the message, answer and wake", async () => {
	showCanvas();
	const { requestId } = await openCanvasRequest(ctx, canvas);
	expect(await (await lookup(query.replace("show-use", "other-use"))).json()).toEqual({
		request: null,
	});
	beforePersist = () =>
		db
			.update(narrators)
			.set({ aclRootNarratorId: "other" })
			.where(eq(narrators.id, canvas.narratorId))
			.run();
	expect((await api(requestId, canvasAnswer)).status).toBe(404);
	expect((await api(requestId)).status).toBe(404);
	expect(
		(await listHumanAttentionForPrincipal({ userId: actor.userId, isAdmin: false })).items,
	).toMatchObject([
		{ requestId, canAct: false, canvasUnavailable: true, summary: "", assignmentVersion: 1 },
	]);
	expect(db.select().from(narratorQuestions).get()).toMatchObject({
		status: "open",
		answerMessageId: null,
	});
	expect(db.select().from(narratorQuestionEvents).all()).toHaveLength(0);
	expect(db.select().from(narratorMessages).all()).toHaveLength(2);
	expect(scheduled).toEqual([]);
});

test("the real tool returns before an answer, survives row recycling and only offers the frozen form to the initiator", async () => {
	const { version: _, ...input } = definition;
	const result = await executeGenUiTool({ action: "request", ...input }, ctx);
	expect(result.isError).toBeFalsy();
	const { requestId } = result.metadata?.genUiRequest as { requestId: string };
	expect(requestId).toBeTruthy();
	expect(result.output).not.toContain("Start now");
	expect(await openGenUiRequest(ctx, definition)).toEqual({ status: "open", requestId });
	db.update(narratorToolCalls)
		.set({ inputJson: { action: "request", source: "changed" }, status: "success" })
		.run();
	const page = await listHumanAttentionForPrincipal({ userId: "owner", isAdmin: false });
	expect(page.items).toMatchObject([
		{ requestId, toolName: "Canvas", summary: definition.title, canAct: true },
	]);
	expect(JSON.stringify(page)).not.toContain("TextInput");
	expect((await listHumanAttentionForPrincipal({ userId: "admin", isAdmin: true })).items).toEqual(
		[],
	);
	const response = await api(requestId);
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toMatchObject({
		requestId,
		source: definition.source,
		status: "open",
		assignmentVersion: 1,
		revision: 1,
	});
	expect((await api(requestId, undefined, "admin")).status).toBe(404);
	expect((await api(requestId, answer, "admin")).status).toBe(404);
	expect((await api(requestId, answer, "owner", "other")).status).toBe(404);
	expect(scheduled).toEqual([]);
});

test("two windows race: the same operation gets the same receipt, another decision or payload conflicts", async () => {
	const args = await open();
	const submit = () => submitGenUiRequest({ ...args, submission: answer });
	const [a, b] = await Promise.all([submit(), submit()]);
	expect(a).toEqual(b);
	expect(a).toMatchObject({
		ok: true,
		requestId: args.requestId,
		status: "answered",
		submissionId: answer.submissionId,
	});
	expect(await submit()).toEqual(a);
	expect((await api(args.requestId, { ...answer, submissionId: "other-window" })).status).toBe(409);
	expect((await api(args.requestId, { ...answer, fields: { note: "different" } })).status).toBe(
		409,
	);
	expect(scheduled).toEqual([a.answerMessageId]);
	expect(notice).toMatchObject(actor);
	expect(notice?.content).toContain("Start now");
	expect(notice?.content).not.toContain("<TextInput");
	expect(db.select().from(narratorQuestionEvents).all()).toHaveLength(1);
	expect(
		db
			.select()
			.from(narratorMessageRefs)
			.where(eq(narratorMessageRefs.messageId, a.answerMessageId))
			.all(),
	).toHaveLength(1);
	const saved = await getGenUiRequest(args);
	expect(saved).toMatchObject({
		status: "answered",
		answerMessageId: a.answerMessageId,
		submissionId: a.submissionId,
	});
	expect(saved).not.toHaveProperty("source");
	const detail = await service.getBoundedQuestionDetail(args.requestId, {
		narratorId: args.narratorId,
	});
	expect(detail.record?.answers?.form).toContain("Start now");
	expect(JSON.stringify(detail)).not.toContain("TextInput");
	expect(JSON.stringify(detail)).not.toContain(answer.submissionId);
	const resolution = { id: args.requestId, narratorId: args.narratorId, note: "Use this label" };
	expect((await service.resolveAsyncQuestion({ ...resolution, answerMessageId: "wrong" })).ok).toBe(
		false,
	);
	expect(
		(await service.resolveAsyncQuestion({ ...resolution, answerMessageId: a.answerMessageId })).ok,
	).toBe(true);
	expect(await submit()).toEqual(a);
	expect(scheduled).toHaveLength(1);
	expect(
		(await listHumanAttentionForPrincipal({ userId: "owner", isAdmin: false })).items,
	).toHaveLength(0);
});

test("a skipped request is not approved; different concurrent submissions have exactly one winner", async () => {
	const { requestId } = await open();
	const close = {
		status: "closed",
		submissionId: "other-window",
		revision: 1,
		assignmentVersion: 1,
	};
	const results = await Promise.all([api(requestId, close), api(requestId, answer)]);
	expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
	const winner = results[0].ok ? close : answer;
	const again = await api(requestId, winner);
	expect(await again.json()).toMatchObject({
		status: winner === close ? "dismissed" : "answered",
		submissionId: winner.submissionId,
	});
	expect(scheduled).toHaveLength(1);
});

test("legacy questionnaire routes cannot answer, ignore, dismiss or supplement a typed request", async () => {
	const { requestId } = await open();
	expect(
		(await service.answerAsyncQuestion(requestId, { ...actor, answers: { form: "wrong" } })).ok,
	).toBe(false);
	expect((await service.dismissAsyncQuestion(requestId, actor)).ok).toBe(false);
	expect((await service.ignoreAsyncQuestion(requestId, actor)).ok).toBe(false);
	expect((await service.listAsyncQuestions(actor)).items).toHaveLength(0);
	expect(await service.countOpenAsyncQuestions(actor.narratorId)).toBe(1);
	expect(await service.countOpenAsyncQuestions(actor.narratorId, { questionnaireOnly: true })).toBe(
		0,
	);
	expect(await service.buildPendingQuestionHint(actor.narratorId)).toContain(requestId);
	expect((await api(requestId, answer)).ok).toBe(true);
	expect((await service.supplementAsyncQuestion(requestId, { ...actor, text: "changed" })).ok).toBe(
		false,
	);
	expect(scheduled).toHaveLength(1);
});

test("invalid, oversized and stale submissions leave the form open; withdrawal prevents late delivery", async () => {
	const args = await open();
	const send = (patch: object) => api(args.requestId, { ...answer, ...patch });
	for (const changes of [
		{ fields: { extra: 1 } },
		{ fields: { note: true } },
		{ message: "invented" },
		{ userId: "admin" },
		{ submissionId: "" },
	])
		expect((await send(changes)).status).toBe(400);
	expect((await send({ fields: { note: "a".repeat(30000) } })).status).toBe(413);
	expect((await send({ revision: 2 })).status).toBe(409);
	db.update(narratorQuestions).set({ assignmentVersion: 3 }).run();
	expect((await send({})).status).toBe(409);
	expect(
		(await service.withdrawAsyncQuestions(actor.narratorId, [args.requestId], "No longer needed"))
			.withdrawn,
	).toEqual([args.requestId]);
	expect((await send({ assignmentVersion: 3 })).status).toBe(409);
	expect(scheduled).toHaveLength(0);
});

test("revocation during message placement aborts the whole transaction, including the history row", async () => {
	const args = await open();
	beforePersist = () =>
		db
			.update(narrators)
			.set({ ownerUserId: "admin" })
			.where(eq(narrators.id, actor.narratorId))
			.run();
	expect(
		await captureWorkerRejectionThrower(submitGenUiRequest({ ...args, submission: answer })),
	).toThrow("Input request not found");
	expect(db.select().from(narratorQuestions).get()?.status).toBe("open");
	expect(db.select().from(narratorQuestionEvents).all()).toHaveLength(0);
	expect(db.select().from(narratorMessages).all()).toHaveLength(1);
	expect(scheduled).toHaveLength(0);
});

test("an archived conversation stops offering the form without declaring a decision", async () => {
	const args = await open();
	db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, args.narratorId)).run();
	expect(
		(await listHumanAttentionForPrincipal({ userId: actor.userId, isAdmin: false })).items,
	).toEqual([]);
	expect((await api(args.requestId)).status).toBe(404);
	expect((await api(args.requestId, answer)).status).toBe(404);
	expect(scheduled).toHaveLength(0);
	expect(db.select().from(narratorQuestions).get()?.status).toBe("open");
});

test("a disconnect before commit rolls back the form and its message", async () => {
	const args = await open();
	const controller = new AbortController();
	beforePersist = () => controller.abort(new Error("disconnected"));
	expect(
		await captureWorkerRejectionThrower(
			submitGenUiRequest({ ...args, submission: answer, signal: controller.signal }),
		),
	).toThrow("disconnected");
	expect(db.select().from(narratorQuestions).get()?.status).toBe("open");
	expect(db.select().from(narratorQuestionEvents).all()).toHaveLength(0);
	expect(db.select().from(narratorMessages).all()).toHaveLength(1);
	expect(scheduled).toEqual([]);
});

test("a disconnect just after commit still schedules the original receipt once", async () => {
	const args = await open();
	const controller = new AbortController();
	afterPersist = () => controller.abort();
	const receipt = await submitGenUiRequest({
		...args,
		submission: answer,
		signal: controller.signal,
	});
	expect(controller.signal.aborted).toBe(true);
	expect(await submitGenUiRequest({ ...args, submission: answer })).toEqual(receipt);
	expect(scheduled).toEqual([receipt.answerMessageId]);
	expect(notice).toMatchObject(actor);
	expect(notice?.content).toContain("Start now");
	expect(db.select().from(narratorQuestionEvents).all()).toHaveLength(1);
});

test("scheduler failure leaves a committed receipt; explicit retry uses the original message", async () => {
	const args = await open();
	failSchedule = true;
	const response = await api(args.requestId, answer);
	expect(response.status).toBe(200);
	const receipt = (await response.json()) as { answerMessageId: string };
	failSchedule = false;
	expect((await service.retryQuestionAnswerDelivery(actor.narratorId, args.requestId)).ready).toBe(
		true,
	);
	expect(scheduled).toEqual([receipt.answerMessageId]);
	expect(db.select().from(narratorQuestionEvents).all()).toHaveLength(1);
});

test("cloned, stale, unowned or unsupported attempts cannot create phantom work", async () => {
	for (const overrides of [
		{ bot: true },
		{ userId: null },
		{ toolCallBinding: { toolCallId: "row", attempt: 2 } },
		{ currentToolUseId: "other" },
	])
		expect(
			await captureWorkerRejectionThrower(openGenUiRequest({ ...ctx, ...overrides }, definition)),
		).toThrow();
	bindNarratorMessageRefs({ backend: "postgres", port: {} as never });
	try {
		await expect(open()).rejects.toThrow("not available");
	} finally {
		bindNarratorMessageRefs(undefined);
	}
	db.update(narratorToolCalls).set({ executionOriginToolCallId: "original" }).run();
	expect(await captureWorkerRejectionThrower(open())).toThrow("changed");
	expect(db.select().from(narratorQuestions).all()).toHaveLength(0);
});

// Exercise the actual inbox, request sandbox, ACL, and SQLite writer together. Only
// login and the final model wake are fixtures. No live server or external connection.
const chrome = process.env.BROWSER_EXECUTABLE ?? process.env.NF_TEST_CHROMIUM_PATH;
(chrome ? test : test.skip)(
	"Chrome: desktop and phone race in Pending; only the winner recovers its lost receipt and advances",
	async () => {
		const { requestId } = await open();
		const { narratorRoutes } = await import("../../routes/narrators");
		const { launch } = await import("puppeteer-core");
		const asset = await buildBrowserAssets(
			"../notifications/NotificationCenter.browser-fixture.tsx",
			"",
		);
		const { NotFoundError } = await import("../../lib/errors");
		const client = new Hono();
		client.onError((error, c) => {
			// Like the main router, report a just-decided item's removal as HTTP 404.
			if (error instanceof NotFoundError) return c.json({ code: error.code }, 404);
			if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
			throw error;
		});
		client.use("/api/*", async (c, next) => {
			if (c.req.header("Authorization") !== "Bearer test-input-owner") return c.body(null, 403);
			c.set("user", { sub: "owner", role: "user", iat: 0, exp: 9999999999 });
			await next();
		});
		client.route("/api/narrators", createGenUiRoutes());
		client.route("/api/narrators", narratorRoutes);
		const bothPosted = Promise.withResolvers<void>();
		let writes = 0;
		const statuses: number[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			maxRequestBodySize: 32 * 1024,
			async fetch(req) {
				const path = new URL(req.url).pathname;
				if (path === "/request-inbox")
					return new Response(
						'<!doctype html><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script>',
						{ headers: { "Content-Type": "text/html" } },
					);
				const file = asset(path);
				if (file) return file;
				if (path === `/api/narrators/source/gen-ui/requests/${requestId}`) {
					if (req.method === "POST") {
						// Reach the real handler together, regardless of browser scheduling.
						if (++writes === 2) bothPosted.resolve();
						await bothPosted.promise;
						const response = await client.fetch(req);
						statuses.push(response.status);
						return response.ok ? new Response(null, { status: 502 }) : response;
					}
					return client.fetch(req);
				}
				if (req.method === "GET" && path.startsWith("/api/narrators/human-attention"))
					return client.fetch(req);
				return new Response(null, { status: 404 });
			},
		});
		let browser: Awaited<ReturnType<typeof launch>> | undefined;
		try {
			browser = await launch({
				executablePath: chrome,
				headless: true,
				args: ["--no-sandbox", "--disable-dev-shm-usage"],
			});
			const entries = [];
			for (const [width, note] of [
				[390, "Start now"],
				[1280, "Start later"],
			] as const) {
				const page = await (await browser.createBrowserContext()).newPage();
				page.setDefaultTimeout(10000);
				await page.setViewport({ width, height: 760 });
				await page.goto(`http://127.0.0.1:${server.port}/request-inbox`);
				await page.waitForSelector("[data-attention-start]");
				expect(await page.$("iframe")).toBeNull();
				await page.locator("[data-attention-start]").click();
				const frame = await (
					await page.waitForSelector('iframe[title="Pick the label"]')
				)?.contentFrame();
				if (!frame) throw new Error("Missing assigned request");
				await frame.waitForSelector("input");
				await frame.type("input", note);
				entries.push({ page, frame, note });
			}
			const results = await Promise.all(
				entries.map(async ({ page, frame, note }) => {
					const reply = (method: string) =>
						page.waitForResponse(
							(r) => r.request().method() === method && r.url().endsWith(`/requests/${requestId}`),
						);
					// A focus refresh before the submit may be aborted. Only observe the
					// reconciliation GET after the POST response, not that earlier request.
					const posted = reply("POST");
					const [post, check] = await Promise.all([
						posted,
						posted.then(() => reply("GET")),
						frame.click("button"),
					]);
					const sent = JSON.parse(post.request().postData() ?? "{}");
					expect(sent.fields).toEqual({ note });
					expect(check.status()).toBe(200);
					// Chrome may release the network body as soon as the card unmounts.
					// Compare the actual submitted ID with the winner recorded in SQLite.
					const saved = db
						.select({
							status: narratorQuestions.status,
							submissionId: narratorQuestions.submissionId,
						})
						.from(narratorQuestions)
						.where(eq(narratorQuestions.id, requestId))
						.get();
					expect(saved?.status).toBe("answered");
					const won = saved?.submissionId === sent.submissionId;
					expect(post.status()).toBe(won ? 502 : 409);
					if (won) await page.waitForFunction(() => document.body.innerText.includes("Handled: 1"));
					else {
						// The round now owns the notice after the private form has disappeared.
						await page.waitForFunction(() =>
							document.body.innerText.includes("Already answered. Your submission was not saved."),
						);
						expect(await page.evaluate(() => document.body.innerText)).not.toContain("Handled: 1");
					}
					expect(await page.$("iframe")).toBeNull();
					return won ? note : null;
				}),
			);
			expect(statuses.sort()).toEqual([200, 409]);
			expect(scheduled).toHaveLength(1);
			expect(db.select().from(narratorQuestionEvents).all()).toHaveLength(1);
			expect(db.select().from(narratorMessages).all()).toHaveLength(2); // prompt + one answer
			expect(db.select().from(narratorQuestions).get()).toMatchObject({
				answerMessageId: scheduled[0],
				answersJson: { message: "Done", fields: { note: results.find(Boolean) } },
			});
			expect(
				(await listHumanAttentionForPrincipal({ userId: "owner", isAdmin: false })).items,
			).toEqual([]);
			for (const { page } of entries) {
				await page.reload();
				await page.waitForFunction(() =>
					document.body.textContent?.includes("Nothing waiting for a human decision."),
				);
				expect(await page.$("[data-attention-start], iframe")).toBeNull();
			}
			expect(writes).toBe(2);
		} finally {
			bothPosted.resolve();
			await browser?.close();
			await server.stop(true);
		}
	},
	90000,
);
