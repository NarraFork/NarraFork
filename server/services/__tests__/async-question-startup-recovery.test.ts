import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import {
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narratorQuestionEvents,
	narratorQuestions,
	narrators,
	narratorToolCalls,
	narratorTurns,
} from "../../db/schema";
import type { ActiveNarrator } from "../narrator-session-state";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
await fixture.ready;
const { db, sqlite } = fixture;
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const session = await import("../narrator-session");
const { consumeQuestionAnswerModelReceipts, recoverPendingQuestionAnswerDeliveries } = session;
const { wakeQueuedTaskNoticeRecipientsOnStartup } = await import("../agent-runtime/inbox");
const { activeNarrators } = await import("../narrator-session-state");
const { narratorService } = await import("../narrator-service");
const time = "2026-10-05T00:00:00.000Z";
const activeIds = new Set<string>();
let nextSeq = 0;

function seedRecipient(id: string, reason: "normal" | "user_interrupt" | "error" = "normal") {
	db.insert(narrators)
		.values({
			id,
			status: "idle",
			lastStopReason: reason,
			createdAt: time,
			updatedAt: time,
		})
		.run();
	db.insert(narratorMessages)
		.values({
			id: `ask-${id}`,
			narratorId: id,
			role: "assistant",
			contentJson: [],
			createdAt: time,
		})
		.run();
	// A live turn can coexist with the persisted idle snapshot at the safe drain
	// boundary. Keeping that turn active prevents real model dispatch in this test.
	activeNarrators.set(id, {
		narratorId: id,
		alive: true,
		_loopRunning: true,
		abortController: new AbortController(),
	} as ActiveNarrator);
	activeIds.add(id);
}

function seedAssistant(
	narratorId: string,
	id: string,
	body: { text?: string | null; json?: unknown } = {},
) {
	const messageId = `assistant-${id}`;
	db.insert(narratorMessages)
		.values({
			id: messageId,
			narratorId,
			role: "assistant",
			contentText: body.text ?? null,
			contentJson: body.json ?? (body.text ? [{ type: "text", text: body.text }] : []),
			createdAt: time,
		})
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: `ref-assistant-${id}`, narratorId, messageId, seq: ++nextSeq })
		.run();
	return messageId;
}

function seedReply(
	narratorId: string,
	id: string,
	status: "answered" | "dismissed" = "answered",
	origin: typeof narratorQuestions.$inferSelect.origin = "agent_async",
) {
	const request = origin === "input_request";
	const context = "Investigating while waiting for the sampling choice.";
	const definition = {
		version: 1,
		title: "Choose",
		context,
		source:
			'<Stack><TextInput bind="choice" defaultValue="A" /><Button onClick={submit()}>Save</Button></Stack>',
	};
	const messageId = `answer-${id}`;
	const text = `Complete user receipt ${id}: ${status}.`;
	db.insert(narratorMessages)
		.values({
			id: messageId,
			narratorId,
			role: "user",
			origin: "user",
			contentText: text,
			contentJson: [{ type: "text", text }],
			createdAt: time,
		})
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: `ref-${id}`, narratorId, messageId, seq: ++nextSeq })
		.run();
	db.insert(narratorToolCalls)
		.values({
			id: `call-${id}`,
			narratorId,
			messageId: `ask-${narratorId}`,
			toolUseId: `tool-${id}`,
			toolName: request ? "GenUI" : "AskUserQuestion",
			status: "success",
			inputJson: request ? { action: "request", ...definition } : { async: true },
			createdAt: time,
		})
		.run();
	db.insert(narratorQuestions)
		.values({
			id,
			narratorId,
			toolCallId: `call-${id}`,
			toolUseId: `tool-${id}`,
			origin,
			questionsJson: request
				? definition
				: [{ id: "choice", header: "Choose", options: [{ header: "A" }] }],
			context,
			executionPrincipalJson: { version: 1, userId: request ? "owner" : null },
			assignedUserId: request ? "reviewer" : null,
			submissionId: request ? `submission-${id}` : null,
			decidedBy: request ? "reviewer" : null,
			status,
			answersJson:
				status === "dismissed"
					? null
					: request
						? { fields: { choice: "A" }, message: "" }
						: { choice: "A" },
			answerMessageId: messageId,
			createdAt: time,
		})
		.run();
	if (request) {
		db.insert(narratorQuestionEvents)
			.values({
				questionId: id,
				messageId,
				kind: status === "answered" ? "answer" : "dismissal",
				createdAt: time,
			})
			.run();
	}
	return messageId;
}

function resolveReply(narratorId: string, id: string) {
	db.update(narratorQuestions)
		.set({
			resolutionJson: {
				answerMessageId: `answer-${id}`,
				note: "Applied the decision.",
				actor: narratorId,
				resolvedAt: time,
			},
		})
		.where(eq(narratorQuestions.id, id))
		.run();
}

beforeEach(() => {
	cleanDb(sqlite);
	nextSeq = 0;
});
afterEach(() => {
	for (const id of activeIds) activeNarrators.delete(id);
	activeIds.clear();
});
afterAll(async () => {
	mock.module("../../db", () => realDb);
	mock.restore();
	await fixture.close();
});

describe("pending question startup recovery", () => {
	test("continues beyond the first 128 recipients and the first 32 answers per recipient", async () => {
		for (let index = 0; index < 130; index++) {
			db.insert(narrators)
				.values({
					id: `a-old-${String(index).padStart(3, "0")}`,
					status: "idle",
					createdAt: time,
					updatedAt: time,
				})
				.run();
		}
		seedRecipient("zz-late-recipient");
		for (let index = 0; index < 35; index++) seedReply("zz-late-recipient", `late-${index}`);
		expect(await recoverPendingQuestionAnswerDeliveries()).toBe(35);
		const rows = db.select().from(narratorBufferedMessages).all();
		expect(rows).toHaveLength(35);
		expect(rows.map((row) => row.recipientMessageId)).toContain("answer-late-34");
		expect(rows.every((row) => row.narratorId === "zz-late-recipient")).toBe(true);
		await recoverPendingQuestionAnswerDeliveries();
		expect(db.select().from(narratorBufferedMessages).all()).toHaveLength(35);
	});

	test.each(["answered", "dismissed"] as const)(
		"recovers a committed %s GenUI form once, even across startup and delivery retries",
		async (status) => {
			seedRecipient("form");
			const messageId = seedReply("form", "request", status, "input_request");
			const ids = new Set([messageId]);
			const principal = { version: 1 as const, userId: "owner" };
			// The question, event, message and ref committed before the process stopped.
			expect(await recoverPendingQuestionAnswerDeliveries()).toBe(1);
			const rows = db.select().from(narratorBufferedMessages).all();
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({ recipientMessageId: messageId, state: "queued" });
			expect(JSON.parse(rows[0].metadataJson ?? "{}")).toMatchObject({
				eventKind: "question_answer",
				questionAnswer: { messageId, executionPrincipal: principal },
			});
			expect(await session.questionAnswersMatchRecallScope("form", ids, "owner")).toBe(true);
			expect(await session.questionAnswersMatchRecallScope("form", ids, "reviewer")).toBe(false);
			await recoverPendingQuestionAnswerDeliveries();
			await session.scheduleQuestionAnswerDelivery("form", messageId, "Retry", principal);
			expect(db.select().from(narratorBufferedMessages).all()).toEqual(rows);
			await consumeQuestionAnswerModelReceipts("form", ids);
			expect(await recoverPendingQuestionAnswerDeliveries()).toBe(0);
			expect(db.select().from(narratorQuestionEvents).all()).toHaveLength(1);
			expect(db.select().from(narratorMessageRefs).all()).toHaveLength(1);
			expect(db.select().from(narratorMessages).all()).toHaveLength(2);
		},
	);

	test("merges both decisions in row order without inferring an absent principal", async () => {
		seedRecipient("mixed");
		const closed = seedReply("mixed", "closed", "dismissed", "input_request");
		seedReply("mixed", "unknown", "answered", "input_request");
		db.update(narratorQuestions)
			.set({ executionPrincipalJson: null })
			.where(eq(narratorQuestions.id, "unknown"))
			.run();
		const answered = seedReply("mixed", "answered");
		const dismissed = seedReply("mixed", "dismissed", "dismissed", "user_deferred");
		expect(await recoverPendingQuestionAnswerDeliveries()).toBe(3);
		const rows = db
			.select({ id: narratorBufferedMessages.recipientMessageId })
			.from(narratorBufferedMessages)
			.orderBy(narratorBufferedMessages.arrivalSeq)
			.all();
		expect(rows.map(({ id }) => id)).toEqual([closed, answered, dismissed]);
	});

	test("only the original tool attempt for each origin authorizes an unscheduled wake", async () => {
		seedRecipient("form");
		seedRecipient("other");
		const request = seedReply("form", "request", "answered", "input_request");
		const deferred = seedReply("form", "deferred", "answered", "user_deferred");
		const agent = seedReply("form", "agent");
		const matches = (id: string) =>
			session.questionAnswersMatchRecallScope(
				"form",
				new Set([id]),
				id === request ? "owner" : null,
			);
		expect(await matches(deferred)).toBe(true);
		expect(await matches(agent)).toBe(true);
		db.update(narratorToolCalls).set({ toolName: "GenUI" }).run();
		expect(await matches(deferred)).toBe(false);
		expect(await matches(agent)).toBe(false);
		expect(await matches(request)).toBe(true);
		const tool = eq(narratorToolCalls.id, "call-request");
		db.update(narratorToolCalls).set({ toolName: "AskUserQuestion" }).where(tool).run();
		expect(await matches(request)).toBe(false);
		db.update(narratorToolCalls).set({ toolName: "GenUI", toolUseId: "other" }).where(tool).run();
		expect(await matches(request)).toBe(false);
		db.update(narratorToolCalls)
			.set({ toolUseId: "tool-request", narratorId: "other" })
			.where(tool)
			.run();
		expect(await matches(request)).toBe(false);
		db.update(narratorToolCalls)
			.set({ narratorId: "form", executionOriginToolCallId: "copy" })
			.where(tool)
			.run();
		expect(await matches(request)).toBe(false);
		const active = activeNarrators.get("form");
		if (!active) throw new Error("Test narrator was not installed");
		active._loopRunning = false;
		const wake = spyOn(narratorService, "updateStatus").mockRejectedValue(
			new Error("Unexpected wake"),
		);
		try {
			await recoverPendingQuestionAnswerDeliveries();
			expect(wake).not.toHaveBeenCalled();
		} finally {
			wake.mockRestore();
		}
	});

	test("a scheduled GenUI wake needs the exact tool turn and its captured execution principal", async () => {
		seedRecipient("form");
		const messageId = seedReply("form", "request", "answered", "input_request");
		const principal = { version: 1 as const, userId: "owner", scheduledTaskId: "task" };
		db.update(narratorQuestions).set({ executionPrincipalJson: principal }).run();
		const active = activeNarrators.get("form");
		if (!active) throw new Error("Test narrator was not installed");
		active._loopRunning = false;
		const wake = spyOn(narratorService, "updateStatus").mockRejectedValue(
			new Error("Test stopped before provider dispatch"),
		);
		try {
			const matches = () =>
				session.questionAnswersMatchRecallScope("form", new Set([messageId]), "owner", "task");
			await recoverPendingQuestionAnswerDeliveries();
			expect(await matches()).toBe(false);
			const origin = { taskId: "task", logicalRunId: "run", userId: "initiator" };
			db.insert(narratorTurns)
				.values({
					id: "turn",
					narratorId: "form",
					status: "completed",
					startedAt: time,
					usageJson: { $scheduledRun: { ...origin, taskId: "different-task" } },
				})
				.run();
			db.update(narratorMessages)
				.set({ turnId: "turn" })
				.where(eq(narratorMessages.id, "ask-form"))
				.run();
			await recoverPendingQuestionAnswerDeliveries();
			expect(await matches()).toBe(false);
			db.update(narratorTurns)
				.set({ usageJson: { $scheduledRun: origin } })
				.run();
			expect(await matches()).toBe(true);
			await session.scheduleQuestionAnswerDelivery("form", messageId, "Retry", {
				...principal,
				userId: "reviewer",
			});
			expect(wake).not.toHaveBeenCalled();
			await recoverPendingQuestionAnswerDeliveries();
			expect(wake).toHaveBeenCalledTimes(1);
			expect(active._currentUserId).toBe("owner");
			expect(db.select().from(narratorBufferedMessages).all()).toHaveLength(1);
		} finally {
			wake.mockRestore();
		}
	});

	test("preserves user-stopped and failed sessions while recovering normal idle sessions", async () => {
		seedRecipient("normal");
		seedRecipient("stopped", "user_interrupt");
		seedRecipient("failed", "error");
		for (const id of ["normal", "stopped", "failed"]) seedReply(id, `${id}-reply`);
		expect(await recoverPendingQuestionAnswerDeliveries()).toBe(1);
		expect(
			db
				.select()
				.from(narratorBufferedMessages)
				.all()
				.map((row) => row.narratorId),
		).toEqual(["normal"]);
	});

	test("does not redeliver an answer with exact history adoption, even without a mailbox row", async () => {
		seedRecipient("continued");
		seedReply("continued", "continued-reply");
		await consumeQuestionAnswerModelReceipts("continued", new Set(["answer-continued-reply"]));
		expect(db.select().from(narratorMessageRefs).get()?.injectionConsumedAt).toBeInstanceOf(Date);
		expect(await recoverPendingQuestionAnswerDeliveries()).toBe(0);
		expect(db.select().from(narratorBufferedMessages).all()).toHaveLength(0);
	});

	test("keeps the exact adopted delivery without scheduling it again", async () => {
		seedRecipient("delivered");
		seedReply("delivered", "delivered-reply");
		expect(await recoverPendingQuestionAnswerDeliveries()).toBe(1);
		await consumeQuestionAnswerModelReceipts("delivered", new Set(["answer-delivered-reply"]));
		const rows = db.select().from(narratorBufferedMessages).all();
		expect(rows).toEqual([
			expect.objectContaining({
				recipientMessageId: "answer-delivered-reply",
				state: "materialized",
				currentAdoptedAt: expect.any(String),
			}),
		]);
		expect(await recoverPendingQuestionAnswerDeliveries()).toBe(0);
		expect(db.select().from(narratorBufferedMessages).all()).toEqual(rows);
	});

	test.each(["missing", "materialized"] as const)(
		"skips a resolved answer with a %s notice but recovers an unresolved answer",
		async (state) => {
			seedRecipient("resolved");
			seedReply("resolved", "old-reply");
			seedAssistant("resolved", "old-reply", { text: "The decision was recorded." });
			if (state === "materialized") {
				expect(await recoverPendingQuestionAnswerDeliveries()).toBe(1);
				db.update(narratorBufferedMessages)
					.set({ state, recipientRefId: "ref-old-reply", currentMessageId: "answer-old-reply" })
					.run();
			}
			resolveReply("resolved", "old-reply");
			const before = db.select().from(narratorBufferedMessages).all();

			seedRecipient("pending");
			seedReply("pending", "new-reply");
			expect(await recoverPendingQuestionAnswerDeliveries()).toBe(1);
			expect(
				db
					.select()
					.from(narratorBufferedMessages)
					.where(eq(narratorBufferedMessages.narratorId, "resolved"))
					.all(),
			).toEqual(before);
			expect(
				db
					.select()
					.from(narratorBufferedMessages)
					.where(eq(narratorBufferedMessages.narratorId, "pending"))
					.get(),
			).toMatchObject({ recipientMessageId: "answer-new-reply", state: "queued" });
		},
	);

	test("an already queued notice stops authorizing a wake when its answer is resolved", async () => {
		seedRecipient("resolved");
		seedReply("resolved", "old-reply");
		expect(await recoverPendingQuestionAnswerDeliveries()).toBe(1);
		resolveReply("resolved", "old-reply");
		const active = activeNarrators.get("resolved");
		if (!active) throw new Error("Test narrator was not installed");
		active._loopRunning = false;
		const updateStatus = spyOn(narratorService, "updateStatus").mockRejectedValue(
			new Error("Unexpected question answer wake"),
		);
		try {
			expect(
				await session.startInjectionContinuationIfPossible(
					"resolved",
					"en",
					false,
					{ version: 1, userId: null },
					"answer-old-reply",
				),
			).toEqual({ started: false });
			expect(updateStatus).not.toHaveBeenCalled();
		} finally {
			updateStatus.mockRestore();
		}
	});

	test("startup ignores a resolved notice without hiding a later unresolved answer", async () => {
		seedRecipient("resolved-only");
		seedReply("resolved-only", "old-only");
		seedRecipient("mixed");
		seedReply("mixed", "old-mixed");
		seedReply("mixed", "new-mixed");
		expect(await recoverPendingQuestionAnswerDeliveries()).toBe(3);
		resolveReply("resolved-only", "old-only");
		resolveReply("mixed", "old-mixed");
		for (const id of activeIds) activeNarrators.delete(id);

		const start = spyOn(session, "startInjectionContinuationIfPossible").mockResolvedValue({
			started: true,
		});
		try {
			expect(await wakeQueuedTaskNoticeRecipientsOnStartup()).toBe(1);
			expect(start.mock.calls.map(([id, , , , messageId]) => [id, messageId])).toEqual([
				["mixed", "answer-new-mixed"],
			]);
		} finally {
			start.mockRestore();
		}
	});

	test("a fresh dismissal still reaches the normal wake path", async () => {
		seedRecipient("dismissed");
		seedReply("dismissed", "dismissed-reply", "dismissed");
		const active = activeNarrators.get("dismissed");
		if (!active) throw new Error("Test narrator was not installed");
		active._loopRunning = false;
		const updateStatus = spyOn(narratorService, "updateStatus").mockRejectedValue(
			new Error("Test stopped before provider dispatch"),
		);
		try {
			expect(
				await session.scheduleQuestionAnswerDelivery(
					"dismissed",
					"answer-dismissed-reply",
					"Dismissed.",
					{
						version: 1,
						userId: null,
					},
				),
			).toEqual({ ready: true, started: false });
			expect(updateStatus).toHaveBeenCalledWith("dismissed", "working", { setTurnStart: true });
		} finally {
			updateStatus.mockRestore();
		}
	});

	test("still redelivers when the only later assistant row is an empty shell or reasoning", async () => {
		seedRecipient("shell");
		seedRecipient("thinking");
		seedReply("shell", "shell-reply");
		seedAssistant("shell", "shell-reply");
		seedReply("thinking", "thinking-reply");
		seedAssistant("thinking", "thinking-reply", {
			json: [{ type: "reasoning", text: "still thinking" }],
		});
		expect(await recoverPendingQuestionAnswerDeliveries()).toBe(2);
		expect(
			db
				.select()
				.from(narratorBufferedMessages)
				.all()
				.map((row) => row.narratorId)
				.sort(),
		).toEqual(["shell", "thinking"]);
	});

	test("later assistant text or tool calls do not prove adoption; repeated recovery is idempotent", async () => {
		seedRecipient("text");
		seedReply("text", "text-reply");
		seedAssistant("text", "text-reply", { text: "Sampling choice A is recorded." });
		seedRecipient("tool");
		seedReply("tool", "tool-reply");
		const messageId = seedAssistant("tool", "tool-reply");
		db.insert(narratorToolCalls)
			.values({
				id: "follow-call-tool",
				narratorId: "tool",
				messageId,
				toolUseId: "follow-tool-tool",
				toolName: "Read",
				status: "success",
				inputJson: {},
				createdAt: time,
			})
			.run();
		expect(await recoverPendingQuestionAnswerDeliveries()).toBe(2);
		const rows = db.select().from(narratorBufferedMessages).all();
		expect(rows.map((row) => row.recipientMessageId).sort()).toEqual([
			"answer-text-reply",
			"answer-tool-reply",
		]);
		expect(rows.every((row) => row.state === "queued" && row.currentAdoptedAt === null)).toBe(true);
		await recoverPendingQuestionAnswerDeliveries();
		expect(db.select().from(narratorBufferedMessages).all()).toEqual(rows);
	});

	test("background traversal accepts cancellation", async () => {
		seedRecipient("normal");
		seedReply("normal", "reply");
		const controller = new AbortController();
		controller.abort(new Error("recovery cancelled"));
		await expect(
			recoverPendingQuestionAnswerDeliveries("en", { signal: controller.signal }),
		).rejects.toThrow("recovery cancelled");
		expect(db.select().from(narratorBufferedMessages).all()).toHaveLength(0);
	});
});
