import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { buildBrowserAssets } from "@frontend/components/gen-ui/browser-test-assets";
import type { GenUiRequestDefinition, GenUiRequestSubmission } from "@shared/gen-ui-request";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { cleanDb } from "../../../tests/setup";
import {
	narratorMessageRefs,
	narratorMessages,
	narratorQuestionEvents,
	narratorQuestions,
	narrators,
	narratorToolCalls,
	users,
} from "../../db/schema";
import type { ToolContext } from "../../lib/agent/types";
import { captureWorkerRejectionThrower, getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const service = await import("../narrator-question-service");
const { bindNarratorMessageRefs } = await import("../narrator-refs/store");
const { openGenUiRequest, getGenUiRequest, submitGenUiRequest } = await import(
	"../gen-ui/input-request"
);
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
			toolName: "GenUI",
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
		{ requestId, toolName: "GenUI", summary: definition.title, canAct: true },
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
