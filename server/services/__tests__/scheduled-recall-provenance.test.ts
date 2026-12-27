import { afterAll, expect, spyOn, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import {
	historyStrings,
	modelInputCount,
	modelInputText,
	rowsAsHistory,
} from "../../../tests/fixtures/model-input";
import { testEnvironment } from "../../../tests/preload";
import { setStoredToolOutput } from "../../../tests/tool-output";
import { db, sqlite } from "../../db";
import {
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narratorQuestions,
	narrators,
	narratorToolCalls,
	users,
} from "../../db/schema";
import { type ProviderAdapter, registerExternalProviderResolver } from "../../lib/agent/provider";
import { registerCoreTools } from "../../lib/agent/tools/index";
import { settings } from "../../lib/settings";
import { decodeRelationalToolOutputs, toolCallRowQueryOptions } from "../tool-call-output";

// Match the service initialization order of the runtime host.
const { narratorService } = await import("../narrator-service");
const session = await import("../narrator-session");
const { enqueueBufferedMessage } = await import("../narrator-buffer");
const { recordScheduledRun } = await import("../scheduled-task-runs");
const { scheduledTaskService } = await import("../scheduled-task-service");
const { closePrefixSnapshotStore } = await import("../narrator-prefix-snapshots");
const runService = await import("../agent-runtime/run");
registerCoreTools();

afterAll(async () => {
	await closePrefixSnapshotStore();
	(await import("../narrator-block-sync")).stopBlockSyncSweep();
});

const stamp = "2026-01-02T12:00:00.000Z";

test("scheduled provenance survives an exact tool retry and a queued recovery, but not fresh human input in a reused session", async () => {
	const owner = "retry-schedule-owner";
	const answerer = "retry-schedule-answerer";
	await db
		.insert(users)
		.values(
			[owner, answerer].map((id) => ({ id, username: id, passwordHash: "test", createdAt: stamp })),
		);
	settings.agent.autoContinuationMode = "off";
	settings.routines = {
		enabledRoutines: [],
		disabledRoutines: [],
		toolModes: { recall: "resident" },
	};
	const model = "replayfixture:test";
	const existing = await narratorService.create({
		ownerUserId: owner,
		visibility: "private",
		permissionMode: "bypassPermissions",
		title: "Reusable private session",
		cwd: testEnvironment.narraforkHome,
		model,
	});
	const task = await scheduledTaskService.create({
		name: "Reused schedule",
		createdBy: owner,
		cronExpr: "0 3 * * *",
		model,
		prompt: "Scheduled fixture",
		cwd: testEnvironment.narraforkHome,
		narratorMode: "reuse",
	});
	let mode:
		| "scheduled"
		| "replay"
		| "human"
		| "recovered"
		| "queued"
		| "live"
		| "guidance"
		| "ask"
		| "ask-ordinary"
		| "mixed-answer"
		| "mixed-resumed"
		| "history-only"
		| "omitted-answer"
		| "supplied-answer"
		| "answer" = "scheduled";
	const omittedAnswer = "PROVIDER_OMISSION_SCHEDULED_CHOICE";
	let suppliedAnswerCalls = 0;
	const ordinaryAnswer = "MIXED_ORDINARY_CHOICE";
	const scheduledAnswer = "MIXED_SCHEDULED_CHOICE";
	let questionNumber = 0;
	let questionSent = false;
	let answerCalls = 0;
	let mixedAnswerCalls = 0;
	let mixedResumeCalls = 0;
	let enteredLive = Promise.withResolvers<void>();
	let finishLive = Promise.withResolvers<void>();
	let calls = 0;
	let replayCalls = 0;
	const provider: ProviderAdapter = {
		formatTools: (tools) => tools.map(({ name }) => ({ name })),
		buildHistory: (messages) =>
			rowsAsHistory(
				mode === "omitted-answer"
					? messages.filter((message) => !message.contentText?.includes(omittedAnswer))
					: messages,
			),
		injectSystemPrompt(history, systemPrompt) {
			history.unshift({ role: "system", content: systemPrompt });
		},
		async *chat(params) {
			const input = modelInputText(params);
			if (mode === "human" || mode === "ask-ordinary") {
				// The cached system prefix remains in the wire history. The host's last
				// structured runtime replacement, not the historical prefix, is effective.
				const dynamicRuntime = input.lastIndexOf("\n[runtime]\n");
				expect(dynamicRuntime).toBeGreaterThanOrEqual(0);
				expect(input.slice(dynamicRuntime)).not.toContain(
					"Use list_conversations (all_narrators: true)",
				);
			} else if (
				mode !== "mixed-answer" &&
				mode !== "mixed-resumed" &&
				mode !== "history-only" &&
				mode !== "omitted-answer" &&
				mode !== "supplied-answer"
			)
				expect(input).toContain("Use list_conversations (all_narrators: true)");
			if (mode === "omitted-answer") {
				expect(
					modelInputCount({ history: params.history, userText: params.content }, omittedAnswer),
				).toBe(0);
				expect(historyStrings(params.toolResults)).not.toContain(omittedAnswer);
				yield { text: "finished omitted-answer" };
			} else if (mode === "supplied-answer" && ++suppliedAnswerCalls === 1) {
				expect(
					modelInputCount({ history: params.history, userText: params.content }, omittedAnswer),
				).toBe(1);
				yield {
					toolUses: [
						{
							toolUseId: "supplied-answer-recall",
							name: "Recall",
							input: { action: "search", query: "word", all_narrators: true },
						},
					],
				};
			} else if (mode === "live") {
				enteredLive.resolve();
				await finishLive.promise;
				yield { text: "finished live scheduler" };
			} else if (mode === "scheduled") {
				if (++calls !== 1) throw new Error("test interruption after the scheduled tool result");
				yield {
					toolUses: [
						{
							toolUseId: "scheduled-retry-use",
							name: "Recall",
							input: { action: "search", query: "word", all_narrators: true },
						},
					],
				};
			} else if ((mode === "ask" || mode === "ask-ordinary") && !questionSent) {
				questionSent = true;
				yield {
					toolUses: [
						{
							toolUseId:
								mode === "ask" ? `scheduled-question-${questionNumber}` : "ordinary-question",
							name: "AskUserQuestion",
							input: {
								async: true,
								context: "Selection for this report",
								questions: [{ header: "Choice", options: [] }],
							},
						},
					],
				};
			} else if (mode === "mixed-answer" && ++mixedAnswerCalls === 1) {
				expect(modelInputCount(params, ordinaryAnswer)).toBe(1);
				expect(modelInputCount(params, scheduledAnswer)).toBe(1);
				yield {
					toolUses: [
						{
							toolUseId: "mixed-answer-recall",
							name: "Recall",
							input: { action: "search", query: "word", all_narrators: true },
						},
					],
				};
			} else if (
				(mode === "mixed-resumed" && ++mixedResumeCalls === 1) ||
				(mode === "history-only" && ++answerCalls === 1)
			) {
				if (mode === "history-only")
					expect(modelInputCount(params, `answer-marker-${questionNumber}`)).toBe(1);
				yield {
					toolUses: [
						{
							toolUseId: `${mode}-recall`,
							name: "Recall",
							input: { action: "search", query: "word", all_narrators: true },
						},
					],
				};
			} else if (mode === "answer" && ++answerCalls === 1) {
				expect(modelInputCount(params, `answer-marker-${questionNumber}`)).toBe(1);
				yield {
					toolUses: [
						{
							toolUseId: `scheduled-answer-${questionNumber}`,
							name: "Recall",
							input: { action: "search", query: "word", all_narrators: true },
						},
					],
				};
			} else if (mode === "replay" && ++replayCalls === 1) {
				yield {
					toolUses: [
						{
							toolUseId: "scheduled-resumed-use",
							name: "Recall",
							input: { action: "search", query: "word", all_narrators: true },
						},
					],
				};
			} else yield { text: `finished ${mode}` };
		},
		generate: async () => "",
		generateWithMeta: async () => ({ text: "" }),
		generateWithHistory: async () => "",
	};
	const unregister = registerExternalProviderResolver({
		resolve: (name) => (name === "replayfixture" ? provider : null),
		listReadiness: () => [],
	});
	const start = runService.startNarratorRun;
	let next = Promise.withResolvers<Awaited<ReturnType<typeof start>>>();
	let failBeforeRegistration = false;
	const capture = spyOn(runService, "startNarratorRun").mockImplementation(async (req) => {
		if (failBeforeRegistration) {
			failBeforeRegistration = false;
			throw new Error("test interrupted before run registration");
		}
		const handle = await start(req);
		next.resolve(handle);
		return handle;
	});
	async function finishExpected() {
		const handle = await next.promise;
		const result = await handle.completion;
		next = Promise.withResolvers();
		return result;
	}
	async function registration() {
		return (await narratorService.getById(existing.id)).runtimeRegistrationJson?.run;
	}
	try {
		const launch = await scheduledTaskService.launchNarrator({
			...task,
			reuseNarratorId: existing.id,
		});
		expect(launch.narratorId).toBe(existing.id);
		expect(await finishExpected()).toMatchObject({ hasError: true });
		expect(await registration()).toMatchObject({
			scheduledTaskId: task.id,
			principal: { userId: owner },
		});
		const ref = eq(narratorToolCalls.toolUseId, "scheduled-retry-use");
		// Model loop persisted an actual scheduled call; mark its terminal result as a retryable
		// permission interruption, as the production permission gate does when interrupted.
		await db
			.update(narratorToolCalls)
			.set({ status: "fail", permissionDecidedBy: "aborted" })
			.where(ref);
		mode = "replay";
		expect(
			await session.reExecuteDeniedToolCall(existing.id, "scheduled-retry-use", "en", false, owner),
		).toMatchObject({ ok: true });
		expect(await finishExpected()).toMatchObject({ hasError: false, finalText: "finished replay" });
		expect(await registration()).toMatchObject({ scheduledTaskId: task.id });
		const replayed = decodeRelationalToolOutputs(
			await db.query.narratorToolCalls.findMany({ ...toolCallRowQueryOptions(), where: ref }),
		);
		expect(replayed.find((row) => row.executionAttempt > 1)?.outputJson).toBeDefined();
		const resumedCall = decodeRelationalToolOutputs(
			await db.query.narratorToolCalls.findFirst({
				...toolCallRowQueryOptions(),
				where: eq(narratorToolCalls.toolUseId, "scheduled-resumed-use"),
			}),
		);
		expect(historyStrings(resumedCall?.outputJson)).toContain(
			"Scheduled Recall requires a narrator_id",
		);

		// The exact source read must still report missing provenance when the session's
		// current registration describes a scheduled run.
		const { waitForNarratorAdmissionWork } = await import("../narrator-session-state");
		const { readRecallTurnScope } = await import("../narrator-turns");
		await waitForNarratorAdmissionWork(existing.id, AbortSignal.timeout(5_000));
		const original = replayed.find((row) => row.executionAttempt === 1);
		if (!original) throw new Error("Missing source tool attempt");
		expect(await readRecallTurnScope(existing.id, original.messageId)).toMatchObject({
			scheduled: { taskId: task.id, userId: owner },
			restricted: false,
		});
		sqlite.run(
			"UPDATE narrator_turns SET usage_json = NULL WHERE id = (SELECT turn_id FROM narrator_messages WHERE id = ?)",
			[original.messageId],
		);
		expect(await readRecallTurnScope(existing.id, original.messageId)).toEqual({
			scheduled: undefined,
			restricted: false,
		});

		mode = "human";
		await session.sendHumanMessage(
			existing.id,
			"Genuinely new instruction",
			undefined,
			"en",
			false,
			null,
			owner,
		);
		expect(await finishExpected()).toMatchObject({ hasError: false, finalText: "finished human" });
		expect((await registration())?.scheduledTaskId).toBeUndefined();

		// Crash window: the exact scheduled input is materialized, but the run was not
		// registered (and the previous binding belongs to an ordinary human message).
		const idle = Promise.withResolvers<void>();
		const updateStatus = narratorService.updateStatus.bind(narratorService);
		const observeFailure = spyOn(narratorService, "updateStatus").mockImplementation(
			async (...args) => {
				const result = await updateStatus(...args);
				if (args[0] === existing.id && args[1] === "idle") idle.resolve();
				return result;
			},
		);
		try {
			failBeforeRegistration = true;
			await scheduledTaskService.launchNarrator({ ...task, reuseNarratorId: existing.id });
			await idle.promise;
		} finally {
			observeFailure.mockRestore();
		}
		expect((await registration())?.scheduledTaskId).toBeUndefined();
		mode = "recovered";
		const recovered = await session.continueNarrator(existing.id, "en", false, owner);
		expect(recovered.ok).toBe(true);
		expect(await finishExpected()).toMatchObject({
			hasError: false,
			finalText: "finished recovered",
		});
		expect(await registration()).toMatchObject({ scheduledTaskId: task.id });

		// Simulate a committed queue row delivered after a prior owner/restart; the
		// queued row, not the prior binding or a live scheduler closure, supplies scope.
		// Its run is still open, as the scheduler recorded it before queueing the prompt.
		recordScheduledRun({
			id: "queued-recovery-run",
			taskId: task.id,
			narratorId: existing.id,
			runContext: "standalone",
			manual: false,
			startedAt: null,
			status: "running",
		});
		const queued = await enqueueBufferedMessage(
			existing.id,
			"Recovered scheduled input",
			undefined,
			null,
			owner,
			null,
			undefined,
			"back",
			null,
			undefined,
			"stack",
			{ scheduledTaskId: task.id, literal: true },
		);
		const receipt = await db.query.narratorBufferedMessages.findFirst({
			where: eq(narratorBufferedMessages.id, queued.id),
		});
		expect(receipt).toMatchObject({ sourceKey: `scheduled-task:${task.id}`, state: "queued" });
		mode = "queued";
		await session.resumeNextBufferedMessage(await session.ensureNarrator(existing.id, "en"), "en");
		expect(await finishExpected()).toMatchObject({ hasError: false, finalText: "finished queued" });
		expect(await registration()).toMatchObject({
			scheduledTaskId: task.id,
			principal: { userId: owner },
		});

		// Planned-update recovery may adopt a new human message from the head instead
		// of replaying its old scheduled response. That input owns a new logical run.
		const beforeUpdate = await registration();
		const recovery = session.registerPlannedUpdateRecoveryController(
			existing.id,
			new AbortController(),
		);
		try {
			await session.acceptUserMessage(existing.id, "Human input queued during update", {
				userId: owner,
				queueOnly: true,
			});
			mode = "human";
			expect(
				await session.continueNarratorAfterPlannedUpdate(
					existing.id,
					recovery.token,
					"en",
					false,
					owner,
					{
						resumeRunId: beforeUpdate?.logicalRunId,
						recovered: true,
					},
				),
			).toEqual({ ok: true });
			expect(await finishExpected()).toMatchObject({
				hasError: false,
				finalText: "finished human",
			});
			expect((await registration())?.scheduledTaskId).toBeUndefined();
			expect((await registration())?.logicalRunId).not.toBe(beforeUpdate?.logicalRunId);
		} finally {
			recovery.unregister();
		}

		// Inline tool guidance is not a takeover of the scheduled run.
		mode = "live";
		enteredLive = Promise.withResolvers();
		finishLive = Promise.withResolvers();
		await scheduledTaskService.launchNarrator({ ...task, reuseNarratorId: existing.id });
		const guided = await next.promise;
		next = Promise.withResolvers();
		await enteredLive.promise;
		try {
			expect(
				await session.acceptUserMessage(existing.id, "Guidance for the current task", {
					userId: owner,
					queueMode: "tool",
				}),
			).toMatchObject({ buffered: true });
			mode = "guidance";
		} finally {
			finishLive.resolve();
		}
		const guidedResult = await guided.completion;
		expect(guidedResult).toMatchObject({ hasError: false, finalText: "finished guidance" });
		expect(await registration()).toMatchObject({
			logicalRunId: guidedResult.logicalRunId,
			scheduledTaskId: task.id,
		});

		for (const queueMode of ["turn", "interrupt"] as const) {
			mode = "live";
			enteredLive = Promise.withResolvers();
			finishLive = Promise.withResolvers();
			await scheduledTaskService.launchNarrator({ ...task, reuseNarratorId: existing.id });
			const old = await next.promise;
			next = Promise.withResolvers();
			await enteredLive.promise;
			try {
				expect(
					await session.acceptUserMessage(existing.id, `New human ${queueMode}`, {
						userId: owner,
						queueMode,
					}),
				).toMatchObject({ buffered: true });
				mode = "human";
			} finally {
				finishLive.resolve();
			}
			const scheduled = await old.completion;
			const human = await finishExpected();
			expect(human).toMatchObject({ hasError: false, finalText: "finished human" });
			expect(scheduled.logicalRunId).toBeString();
			expect(human.logicalRunId).not.toBe(scheduled.logicalRunId);
			expect((await registration())?.scheduledTaskId).toBeUndefined();
		}

		const questions = await import("../narrator-question-service");
		const { listInboxRows, peekInbox, wakeInboxIfEligible } =
			await import("../agent-runtime/inbox");
		const { drainCommunicationWork } = await import("../agent-runtime/async-work");
		async function getQuestion(toolUseId: string) {
			const row = await db.query.narratorQuestions.findFirst({
				columns: { id: true },
				where: eq(narratorQuestions.toolUseId, toolUseId),
			});
			const question = row && (await questions.getAsyncQuestion(row.id));
			const prompt = question?.questions[0];
			if (question?.narratorId !== existing.id || !prompt)
				throw new Error(`Missing persisted question: ${toolUseId}`);
			return { question, prompt };
		}
		async function setStopReason(lastStopReason: "user_interrupt" | "normal") {
			await db.update(narrators).set({ lastStopReason }).where(eq(narrators.id, existing.id));
		}
		async function pendingAnswers() {
			return (await listInboxRows(existing.id, ["task_notice"]))
				.filter((row) => row.sourceKey?.startsWith("question-answer:"))
				.map((row) => row.recipientMessageId);
		}

		// Materialize two genuine AskUserQuestion calls in distinct runs. An ordinary
		// answer at the head must not hide the scheduled provenance behind it.
		mode = "ask-ordinary";
		questionSent = false;
		await session.sendHumanMessage(
			existing.id,
			"Ask an ordinary asynchronous question",
			undefined,
			"en",
			false,
			null,
			owner,
		);
		expect(await finishExpected()).toMatchObject({
			hasError: false,
			finalText: "finished ask-ordinary",
		});
		const ordinary = await getQuestion("ordinary-question");
		mode = "ask";
		questionNumber++;
		questionSent = false;
		await scheduledTaskService.launchNarrator({ ...task, reuseNarratorId: existing.id });
		expect(await finishExpected()).toMatchObject({ hasError: false, finalText: "finished ask" });
		const scheduled = await getQuestion(`scheduled-question-${questionNumber}`);
		const ordinaryPrincipal = await questions.getAsyncQuestionExecutionPrincipal(
			ordinary.question.id,
			existing.id,
		);
		expect(ordinaryPrincipal).toMatchObject({ userId: owner });
		expect(ordinaryPrincipal?.scheduledTaskId).toBeUndefined();
		expect(
			await questions.getAsyncQuestionExecutionPrincipal(scheduled.question.id, existing.id),
		).toMatchObject({ userId: owner, scheduledTaskId: task.id });

		await setStopReason("user_interrupt");
		const mixedDecisions = [
			{ ...ordinary, marker: ordinaryAnswer },
			{ ...scheduled, marker: scheduledAnswer },
		].map(({ question, prompt, marker }) => ({
			questionId: question.id,
			args: { answers: { [prompt.id]: marker }, userId: answerer },
		}));
		const receiptIds: string[] = [];
		for (const { questionId, args } of mixedDecisions) {
			const answer = await questions.answerAsyncQuestion(questionId, args);
			if (!answer.ok || !answer.record.answerMessageId)
				throw new Error(`Missing answer receipt: ${questionId}`);
			receiptIds.push(answer.record.answerMessageId);
		}
		expect(await pendingAnswers()).toEqual(receiptIds);
		expect(await peekInbox(existing.id)).toMatchObject({
			sourceKey: `question-answer:${receiptIds[0]}`,
		});
		const runsBeforeWake = capture.mock.calls.length;
		mode = "mixed-answer";
		await setStopReason("normal");
		expect(await wakeInboxIfEligible(existing.id, "en")).toBe(true);
		const mixedRun = await finishExpected();
		expect(mixedRun).toMatchObject({ hasError: false, finalText: "finished mixed-answer" });
		expect(await registration()).toMatchObject({
			logicalRunId: mixedRun.logicalRunId,
			crossRecallRestricted: true,
		});
		const mixedRecall = decodeRelationalToolOutputs(
			await db.query.narratorToolCalls.findFirst({
				...toolCallRowQueryOptions(),
				where: eq(narratorToolCalls.toolUseId, "mixed-answer-recall"),
			}),
		);
		expect(historyStrings(mixedRecall?.outputJson)).toContain(
			"Cross-conversation Recall is unavailable for mixed or unverified question answers",
		);
		expect(await pendingAnswers()).toEqual([]);
		await waitForNarratorAdmissionWork(existing.id, AbortSignal.timeout(5_000));
		expect(capture).toHaveBeenCalledTimes(runsBeforeWake + 1);
		for (const { questionId, args } of mixedDecisions) {
			expect(await questions.retryQuestionAnswerDelivery(existing.id, questionId)).toEqual({
				ready: true,
				started: false,
			});
			expect(await questions.answerAsyncQuestion(questionId, args)).toMatchObject({ ok: true });
		}
		await drainCommunicationWork({ deadlineAt: Date.now() + 5_000 });
		await waitForNarratorAdmissionWork(existing.id, AbortSignal.timeout(5_000));
		expect(capture).toHaveBeenCalledTimes(runsBeforeWake + 1);
		expect(await pendingAnswers()).toEqual([]);

		// Simulate a crash after the mixed turn was recorded but before its tool started.
		if (!mixedRecall) throw new Error("Missing mixed answer tool attempt");
		expect(await readRecallTurnScope(existing.id, mixedRecall.messageId)).toMatchObject({
			restricted: true,
		});
		await db
			.update(narratorToolCalls)
			.set({ status: "pending", executionStartedAt: null })
			.where(eq(narratorToolCalls.id, mixedRecall.id));
		setStoredToolOutput(sqlite, mixedRecall.id, null);
		expect(
			await session.reExecuteDeniedToolCall(
				existing.id,
				mixedRecall.toolUseId,
				"en",
				false,
				owner,
				{
					persistedToolCallId: mixedRecall.id,
					autoContinue: false,
				},
			),
		).toMatchObject({ ok: true });
		const replayedMixed = decodeRelationalToolOutputs(
			await db.query.narratorToolCalls.findFirst({
				...toolCallRowQueryOptions(),
				where: eq(narratorToolCalls.id, mixedRecall.id),
			}),
		);
		expect(historyStrings(replayedMixed?.outputJson)).toContain(
			"Cross-conversation Recall is unavailable for mixed or unverified question answers",
		);

		// Enter the orchestrator again on the same logical run, after both answers
		// have durable adoption evidence. It must not depend on another mixed batch.
		mode = "mixed-resumed";
		await runService.startNarratorRun({
			narratorId: existing.id,
			locale: "en",
			text: "",
			resumeRunId: mixedRun.logicalRunId,
			recovered: true,
		});
		expect(await finishExpected()).toMatchObject({
			logicalRunId: mixedRun.logicalRunId,
			hasError: false,
			finalText: "finished mixed-resumed",
		});
		const mixedResumed = decodeRelationalToolOutputs(
			await db.query.narratorToolCalls.findFirst({
				...toolCallRowQueryOptions(),
				where: eq(narratorToolCalls.toolUseId, "mixed-resumed-recall"),
			}),
		);
		expect(historyStrings(mixedResumed?.outputJson)).toContain(
			"Cross-conversation Recall is unavailable for mixed or unverified question answers",
		);

		for (const delivery of [
			"direct",
			"deferred",
			"deferred-duplicate",
			"history-only",
			"materialized",
			"materialized-startup",
			"provider-omission",
			"missing-origin",
		] as const) {
			mode = "ask";
			questionNumber++;
			questionSent = false;
			answerCalls = 0;
			await scheduledTaskService.launchNarrator({ ...task, reuseNarratorId: existing.id });
			expect(await finishExpected()).toMatchObject({ hasError: false, finalText: "finished ask" });
			const { question, prompt } = await getQuestion(`scheduled-question-${questionNumber}`);
			expect(
				await questions.getAsyncQuestionExecutionPrincipal(question.id, existing.id),
			).toMatchObject({ userId: owner, scheduledTaskId: task.id });

			// The latest binding is intentionally unrelated to the scheduled question.
			mode = "human";
			await session.sendHumanMessage(
				existing.id,
				"Unrelated new human instruction",
				undefined,
				"en",
				false,
				null,
				answerer,
			);
			expect(await finishExpected()).toMatchObject({ finalText: "finished human" });
			expect((await registration())?.scheduledTaskId).toBeUndefined();
			const deferred = delivery === "deferred" || delivery === "deferred-duplicate";
			const materialized =
				delivery === "materialized" ||
				delivery === "materialized-startup" ||
				delivery === "provider-omission";
			if (deferred || materialized || delivery === "history-only")
				await setStopReason("user_interrupt");
			if (delivery === "missing-origin")
				sqlite.run(
					"UPDATE narrator_turns SET usage_json = NULL WHERE id = (SELECT turn_id FROM narrator_messages JOIN narrator_tool_calls ON narrator_messages.id = narrator_tool_calls.message_id WHERE narrator_tool_calls.id = ?)",
					[question.toolCallId],
				);
			mode = "answer";
			const args = {
				answers: {
					[prompt.id]:
						delivery === "provider-omission" ? omittedAnswer : `answer-marker-${questionNumber}`,
				},
				userId: answerer,
			};
			let racedWake: Promise<boolean> | undefined;
			const answer = await (async () => {
				if (delivery !== "missing-origin") return questions.answerAsyncQuestion(question.id, args);
				const origin = decodeRelationalToolOutputs(
					await db.query.narratorToolCalls.findFirst({
						...toolCallRowQueryOptions(),
						where: eq(narratorToolCalls.id, question.toolCallId ?? ""),
						columns: { messageId: true },
					}),
				);
				if (!origin) throw new Error("Missing scheduled question origin");
				expect(
					(await readRecallTurnScope(existing.id, origin.messageId)).scheduled,
				).toBeUndefined();
				// The previous run's empty release probe must settle before we hold a new one.
				expect(await wakeInboxIfEligible(existing.id, "en")).toBe(false);
				const reads = await import("../../db/worker-read");
				const originalRead = reads.readQueryFirst;
				const sawEmptyHead = Promise.withResolvers<void>();
				const resumeProbe = Promise.withResolvers<void>();
				let held = false;
				const read = spyOn(reads, "readQueryFirst").mockImplementation(async (query, options) => {
					const result = await originalRead(query, options);
					const sql = query.toSQL();
					if (
						!held &&
						result === undefined &&
						options?.maxRows === 1 &&
						sql.params.includes(existing.id) &&
						sql.sql.includes('"claim_token"') &&
						sql.sql.includes('from "narrator_buffered_messages"')
					) {
						held = true;
						sawEmptyHead.resolve();
						await resumeProbe.promise;
					}
					return result;
				});
				try {
					// A release wake observed no question. Save the answer while that read is held,
					// so only the later generic task-notice probe can see the new receipt.
					racedWake = wakeInboxIfEligible(existing.id, "en");
					await sawEmptyHead.promise;
					return await questions.answerAsyncQuestion(question.id, args);
				} finally {
					resumeProbe.resolve();
					read.mockRestore();
				}
			})();
			if (!answer.ok || !answer.record.answerMessageId)
				throw new Error(`Missing ${delivery} answer receipt`);
			const answerMessageId = answer.record.answerMessageId;
			if (delivery === "history-only") {
				// Simulate a process stopping after the history transaction but before the separate
				// mailbox write. A fresh unrelated human run can already see the committed answer.
				await db
					.delete(narratorBufferedMessages)
					.where(eq(narratorBufferedMessages.sourceKey, `question-answer:${answerMessageId}`));
				mode = "history-only";
				expect(await pendingAnswers()).toEqual([]);
				expect(
					(
						await db.query.narratorMessageRefs.findFirst({
							where: eq(narratorMessageRefs.messageId, answerMessageId),
						})
					)?.injectionConsumedAt,
				).toBeNull();
				expect(
					await session.questionAnswersMatchRecallScope(
						existing.id,
						new Set([answerMessageId]),
						owner,
					),
				).toBe(false);
				const checkedReceipts = spyOn(session, "questionAnswersMatchRecallScope");
				try {
					await runService.startNarratorRun({
						narratorId: existing.id,
						locale: "en",
						text: "",
						principal: owner,
						freshHumanInput: true,
					});
					expect(await finishExpected()).toMatchObject({
						hasError: false,
						finalText: "finished history-only",
					});
					expect(
						checkedReceipts.mock.calls.map(([, ids, user, taskId]) => ({
							ids: Array.from(ids),
							user,
							taskId,
						}))[0],
					).toMatchObject({ ids: expect.arrayContaining([answerMessageId]), user: owner });
					expect(await checkedReceipts.mock.results[0]?.value).toBe(false);
				} finally {
					checkedReceipts.mockRestore();
				}
				const call = decodeRelationalToolOutputs(
					await db.query.narratorToolCalls.findFirst({
						...toolCallRowQueryOptions(),
						where: eq(narratorToolCalls.toolUseId, "history-only-recall"),
					}),
				);
				expect(historyStrings(call?.outputJson)).toContain(
					"Cross-conversation Recall is unavailable for mixed or unverified question answers",
				);
				expect(await questions.retryQuestionAnswerDelivery(existing.id, question.id)).toEqual({
					ready: true,
					started: false,
				});
				expect(await pendingAnswers()).toEqual([]);
				continue;
			}
			if (materialized) {
				// The first pass already attached the receipt to history, but the provider has
				// not seen it. Finish the existing receipt without inserting a second message.
				sqlite.run(
					"UPDATE narrator_buffered_messages SET state = 'materialized', current_message_id = ?, recipient_ref_id = (SELECT id FROM narrator_message_refs WHERE narrator_id = ? AND message_id = ?) WHERE narrator_id = ? AND source_key = ?",
					[
						answerMessageId,
						existing.id,
						answerMessageId,
						existing.id,
						`question-answer:${answerMessageId}`,
					],
				);
				if (delivery === "provider-omission") {
					const answerRef = () =>
						db.query.narratorMessageRefs.findFirst({
							where: eq(narratorMessageRefs.messageId, answerMessageId),
						});
					const answerDelivery = () =>
						db.query.narratorBufferedMessages.findFirst({
							where: eq(narratorBufferedMessages.sourceKey, `question-answer:${answerMessageId}`),
						});
					const ordinaryRun = () =>
						runService.startNarratorRun({
							narratorId: existing.id,
							locale: "en",
							text: "",
							principal: owner,
							freshHumanInput: true,
						});
					const checkedReceipts = spyOn(session, "questionAnswersMatchRecallScope");
					const acknowledgedReceipts = spyOn(session, "consumeQuestionAnswerModelReceipts");
					try {
						mode = "omitted-answer";
						await ordinaryRun();
						const omitted = await finishExpected();
						expect(omitted).toMatchObject({
							hasError: false,
							finalText: "finished omitted-answer",
						});
						await drainCommunicationWork({ deadlineAt: Date.now() + 5_000 });
						expect(
							acknowledgedReceipts.mock.calls.some(([, ids]) => ids.has(answerMessageId)),
						).toBe(false);
						expect(await answerRef()).toMatchObject({ injectionConsumedAt: null });
						expect(await answerDelivery()).toMatchObject({
							state: "materialized",
							adoptedAt: null,
							currentAdoptedAt: null,
						});

						mode = "supplied-answer";
						await ordinaryRun();
						const supplied = await finishExpected();
						expect(supplied).toMatchObject({
							hasError: false,
							finalText: "finished supplied-answer",
						});
						expect(supplied.logicalRunId).not.toBe(omitted.logicalRunId);
						const checkIndex = checkedReceipts.mock.calls.findIndex(([, ids]) =>
							ids.has(answerMessageId),
						);
						expect(checkIndex).toBeGreaterThanOrEqual(0);
						const [recipient, , principal, taskId] = checkedReceipts.mock.calls[checkIndex];
						expect({ recipient, principal, taskId }).toEqual({
							recipient: existing.id,
							principal: owner,
							taskId: undefined,
						});
						expect(await checkedReceipts.mock.results[checkIndex]?.value).toBe(false);
						expect(
							acknowledgedReceipts.mock.calls.some(
								([recipientId, ids]) => recipientId === existing.id && ids.has(answerMessageId),
							),
						).toBe(true);
					} finally {
						checkedReceipts.mockRestore();
						acknowledgedReceipts.mockRestore();
					}
					const call = decodeRelationalToolOutputs(
						await db.query.narratorToolCalls.findFirst({
							...toolCallRowQueryOptions(),
							where: eq(narratorToolCalls.toolUseId, "supplied-answer-recall"),
						}),
					);
					expect(historyStrings(call?.outputJson)).toContain(
						"Cross-conversation Recall is unavailable for mixed or unverified question answers",
					);
					expect((await answerRef())?.injectionConsumedAt).toBeInstanceOf(Date);
					expect((await answerDelivery())?.adoptedAt).toBeString();
					continue;
				}
				await setStopReason("normal");
				if (delivery === "materialized-startup") {
					expect(await session.recoverPendingQuestionAnswerDeliveries()).toBeGreaterThan(0);
				} else
					expect(await questions.retryQuestionAnswerDelivery(existing.id, question.id)).toEqual({
						ready: true,
						started: true,
					});
			}
			if (deferred) {
				expect((await registration())?.scheduledTaskId).toBeUndefined();
				expect(await pendingAnswers()).toEqual([answer.record.answerMessageId]);
				await setStopReason("normal");
				if (delivery === "deferred-duplicate") {
					// Repeating a saved decision is a useful wake only while its receipt is queued.
					const runsBeforeDuplicate = capture.mock.calls.length;
					expect(await questions.answerAsyncQuestion(question.id, args)).toMatchObject({
						ok: true,
						record: { answerMessageId: answer.record.answerMessageId },
					});
					await drainCommunicationWork({ deadlineAt: Date.now() + 5_000 });
					await waitForNarratorAdmissionWork(existing.id, AbortSignal.timeout(5_000));
					expect(capture).toHaveBeenCalledTimes(runsBeforeDuplicate + 1);
				} else expect(await wakeInboxIfEligible(existing.id, "en")).toBe(true);
			}
			if (delivery === "missing-origin") {
				if (!racedWake) throw new Error("Missing concurrent empty-head wake");
				expect(await racedWake).toBe(false);
				expect(await wakeInboxIfEligible(existing.id, "en")).toBe(false);
				expect((await registration())?.scheduledTaskId).toBeUndefined();
				expect(answerCalls).toBe(0);
				continue;
			}
			expect(await finishExpected()).toMatchObject({
				hasError: false,
				finalText: "finished answer",
			});
			expect(await registration()).toMatchObject({
				scheduledTaskId: task.id,
				principal: { userId: owner },
			});
			const call = decodeRelationalToolOutputs(
				await db.query.narratorToolCalls.findFirst({
					...toolCallRowQueryOptions(),
					where: eq(narratorToolCalls.toolUseId, `scheduled-answer-${questionNumber}`),
				}),
			);
			expect(historyStrings(call?.outputJson)).toContain("Scheduled Recall requires a narrator_id");
		}
	} finally {
		capture.mockRestore();
		unregister();
	}
}, 45_000);

test("guidance retry keeps scheduled scope, co-writer guidance questions wake cleanly, and full forks adopt inherited answers once", async () => {
	const owner = "review-fixes-owner";
	const cowriter = "review-fixes-cowriter";
	await db
		.insert(users)
		.values(
			[owner, cowriter].map((id) => ({ id, username: id, passwordHash: "test", createdAt: stamp })),
		);
	settings.agent.autoContinuationMode = "off";
	settings.routines = {
		enabledRoutines: [],
		disabledRoutines: [],
		toolModes: { recall: "resident" },
	};
	const model = "reviewfixes:test";
	const shared = await narratorService.create({
		ownerUserId: owner,
		visibility: "public",
		permissionMode: "bypassPermissions",
		title: "Shared scheduled session",
		cwd: testEnvironment.narraforkHome,
		model,
	});
	const otherSession = await narratorService.create({
		ownerUserId: owner,
		visibility: "public",
		permissionMode: "bypassPermissions",
		title: "Other searchable session",
		cwd: testEnvironment.narraforkHome,
		model,
	});
	const task = await scheduledTaskService.create({
		name: "Shared schedule",
		createdBy: owner,
		cronExpr: "0 4 * * *",
		model,
		prompt: "Scheduled shared run",
		cwd: testEnvironment.narraforkHome,
		narratorMode: "reuse",
	});

	type Mode =
		| "guidance-fail"
		| "guidance-retry"
		| "cowriter-ask"
		| "cowriter-answer"
		| "fork-turn-1"
		| "fork-turn-2";
	let mode: Mode = "guidance-fail";
	let enteredRun = Promise.withResolvers<void>();
	let releaseRun = Promise.withResolvers<void>();
	let step = 0;

	const provider: ProviderAdapter = {
		formatTools: (tools) => tools.map(({ name }) => ({ name })),
		buildHistory: (messages) => rowsAsHistory(messages),
		injectSystemPrompt(history, systemPrompt) {
			history.unshift({ role: "system", content: systemPrompt });
		},
		async *chat() {
			step++;
			if (mode === "guidance-fail") {
				if (step === 1) {
					enteredRun.resolve();
					await releaseRun.promise;
					yield {
						toolUses: [
							{
								toolUseId: "guidance-fail-noop",
								name: "Recall",
								input: { action: "search", query: "noop", narrator_id: shared.id },
							},
						],
					};
				} else {
					throw new Error("provider failure after inline guidance");
				}
			} else if (mode === "guidance-retry") {
				if (step === 1) {
					yield {
						toolUses: [
							{
								toolUseId: "guidance-retry-recall",
								name: "Recall",
								input: { action: "search", query: "word", all_narrators: true },
							},
						],
					};
				} else {
					yield { text: "finished guidance-retry" };
				}
			} else if (mode === "cowriter-ask") {
				if (step === 1) {
					enteredRun.resolve();
					await releaseRun.promise;
					yield {
						toolUses: [
							{
								toolUseId: "cowriter-before-ask",
								name: "Recall",
								input: { action: "search", query: "noop", narrator_id: shared.id },
							},
						],
					};
				} else if (step === 2) {
					yield {
						toolUses: [
							{
								toolUseId: "cowriter-async-question",
								name: "AskUserQuestion",
								input: {
									async: true,
									context: "Confirm after co-writer guidance",
									questions: [{ header: "Proceed", options: [] }],
								},
							},
						],
					};
				} else {
					yield { text: "finished cowriter-ask" };
				}
			} else if (mode === "cowriter-answer") {
				if (step === 1) {
					yield {
						toolUses: [
							{
								toolUseId: "cowriter-answer-recall",
								name: "Recall",
								input: { action: "search", query: "word", all_narrators: true },
							},
						],
					};
				} else {
					yield { text: "finished cowriter-answer" };
				}
			} else if (mode === "fork-turn-1" || mode === "fork-turn-2") {
				if (step === 1) {
					yield {
						toolUses: [
							{
								toolUseId: `${mode}-recall`,
								name: "Recall",
								input: {
									action: "search",
									query: "word",
									narrator_id: otherSession.id,
									all_narrators: true,
								},
							},
						],
					};
				} else {
					yield { text: `finished ${mode}` };
				}
			}
		},
		generate: async () => "",
		generateWithMeta: async () => ({ text: "" }),
		generateWithHistory: async () => "",
	};
	const unregister = registerExternalProviderResolver({
		resolve: (name) => (name === "reviewfixes" ? provider : null),
		listReadiness: () => [],
	});
	const originalStart = runService.startNarratorRun;
	const handles: Array<ReturnType<typeof originalStart>> = [];
	const capture = spyOn(runService, "startNarratorRun").mockImplementation((args) => {
		const handle = originalStart(args);
		handles.push(handle);
		return handle;
	});
	let settledCount = 0;
	const finishExpected = async () => {
		const deadline = Date.now() + 10_000;
		while (handles.length <= settledCount && Date.now() < deadline) await Bun.sleep(10);
		expect(handles.length).toBeGreaterThan(settledCount);
		const handle = await handles[settledCount++];
		if (!handle) throw new Error("Expected a narrator run handle");
		return handle.terminal;
	};
	const questions = await import("../narrator-question-service");
	const { drainCommunicationWork } = await import("../agent-runtime/async-work");
	const { waitForNarratorAdmissionWork } = await import("../narrator-session-state");

	try {
		// 1. Retrying inline tool-mode guidance after a failed scheduled run must retain scheduledTaskId.
		mode = "guidance-fail";
		step = 0;
		enteredRun = Promise.withResolvers<void>();
		releaseRun = Promise.withResolvers<void>();
		await scheduledTaskService.launchNarrator({ ...task, reuseNarratorId: shared.id });
		await enteredRun.promise;
		await session.acceptUserMessage(shared.id, "Inline guidance during scheduled run", {
			userId: owner,
			queueMode: "tool",
		});
		releaseRun.resolve();
		const failedRun = await finishExpected();
		expect(failedRun.hasError).toBe(true);

		mode = "guidance-retry";
		step = 0;
		expect(await session.retryLastMessage(shared.id, "en", false, owner)).toEqual({ ok: true });
		const retriedRun = await finishExpected();
		expect(retriedRun).toMatchObject({ hasError: false, finalText: "finished guidance-retry" });
		const retryRecall = decodeRelationalToolOutputs(
			await db.query.narratorToolCalls.findFirst({
				...toolCallRowQueryOptions(),
				where: eq(narratorToolCalls.toolUseId, "guidance-retry-recall"),
			}),
		);
		expect(historyStrings(retryRecall?.outputJson)).toContain(
			"Scheduled Recall requires a narrator_id",
		);

		// 2. Co-writer tool-mode guidance changes execution principal mid-turn; answering an async
		// question asked afterward in that scheduled turn must still wake the idle session.
		mode = "cowriter-ask";
		step = 0;
		enteredRun = Promise.withResolvers<void>();
		releaseRun = Promise.withResolvers<void>();
		await scheduledTaskService.launchNarrator({ ...task, reuseNarratorId: shared.id });
		await enteredRun.promise;
		await session.acceptUserMessage(shared.id, "Co-writer tool-mode guidance", {
			userId: cowriter,
			queueMode: "tool",
		});
		releaseRun.resolve();
		const askRun = await finishExpected();
		expect(askRun).toMatchObject({ hasError: false, finalText: "finished cowriter-ask" });

		const askCall = decodeRelationalToolOutputs(
			await db.query.narratorToolCalls.findFirst({
				...toolCallRowQueryOptions(),
				where: eq(narratorToolCalls.toolUseId, "cowriter-async-question"),
			}),
		);
		expect(askCall).toBeDefined();
		const question = await db.query.narratorQuestions.findFirst({
			where: eq(narratorQuestions.toolCallId, askCall?.id ?? ""),
		});
		expect(question).toBeDefined();
		const qPrincipal = await questions.getAsyncQuestionExecutionPrincipal(
			question?.id ?? "",
			shared.id,
		);
		expect(qPrincipal).toMatchObject({ userId: cowriter, scheduledTaskId: task.id });
		const qDef = (question?.questionsJson as Array<{ id: string }>)[0];

		mode = "cowriter-answer";
		step = 0;
		const answered = await questions.answerAsyncQuestion(question?.id ?? "", {
			answers: { [qDef.id]: "Yes, proceed" },
			userId: cowriter,
		});
		expect(answered.ok).toBe(true);
		const answerMessageId = answered.ok ? answered.record.answerMessageId : null;
		expect(answerMessageId).toBeString();
		const wokeRun = await finishExpected();
		expect(wokeRun).toMatchObject({ hasError: false, finalText: "finished cowriter-answer" });
		const answerRecall = decodeRelationalToolOutputs(
			await db.query.narratorToolCalls.findFirst({
				...toolCallRowQueryOptions(),
				where: eq(narratorToolCalls.toolUseId, "cowriter-answer-recall"),
			}),
		);
		expect(historyStrings(answerRecall?.outputJson)).toContain(
			"Scheduled Recall requires a narrator_id",
		);
		await drainCommunicationWork({ deadlineAt: Date.now() + 5_000 });
		await waitForNarratorAdmissionWork(shared.id, AbortSignal.timeout(5_000));

		// 3. A full fork inheriting the adopted async answer stays fail-closed on first supply,
		// records adoption on the fork's exact ref, and allows cross-conversation Recall on turn 2.
		const latestMsgUuid = await narratorService.getLatestMessageUuid(shared.id);
		const forked = await narratorService.forkNarrator(shared.id, latestMsgUuid, {
			inheritMode: "full",
			userId: owner,
		});
		const forkRef = () =>
			db.query.narratorMessageRefs.findFirst({
				where: and(
					eq(narratorMessageRefs.narratorId, forked.id),
					eq(narratorMessageRefs.messageId, answerMessageId ?? ""),
				),
			});
		const parentMailboxBefore = await db.query.narratorBufferedMessages.findFirst({
			where: and(
				eq(narratorBufferedMessages.narratorId, shared.id),
				eq(narratorBufferedMessages.sourceKey, `question-answer:${answerMessageId}`),
			),
		});
		expect((await forkRef())?.injectionConsumedAt).toBeNull();

		mode = "fork-turn-1";
		step = 0;
		await session.sendHumanMessage(
			forked.id,
			"First fork turn",
			undefined,
			"en",
			false,
			null,
			owner,
		);
		const forkRun1 = await finishExpected();
		expect(forkRun1).toMatchObject({ hasError: false, finalText: "finished fork-turn-1" });
		const forkRecall1 = decodeRelationalToolOutputs(
			await db.query.narratorToolCalls.findFirst({
				...toolCallRowQueryOptions(),
				where: eq(narratorToolCalls.toolUseId, "fork-turn-1-recall"),
			}),
		);
		expect(historyStrings(forkRecall1?.outputJson)).toContain(
			"Cross-conversation Recall is unavailable for mixed or unverified question answers",
		);
		expect((await forkRef())?.injectionConsumedAt).toBeInstanceOf(Date);
		const parentMailboxAfter = await db.query.narratorBufferedMessages.findFirst({
			where: and(
				eq(narratorBufferedMessages.narratorId, shared.id),
				eq(narratorBufferedMessages.sourceKey, `question-answer:${answerMessageId}`),
			),
		});
		expect(parentMailboxAfter?.updatedAt).toBe(parentMailboxBefore?.updatedAt);

		mode = "fork-turn-2";
		step = 0;
		await session.sendHumanMessage(
			forked.id,
			"Second independent fork turn",
			undefined,
			"en",
			false,
			null,
			owner,
		);
		const forkRun2 = await finishExpected();
		expect(forkRun2).toMatchObject({ hasError: false, finalText: "finished fork-turn-2" });
		const forkRecall2 = decodeRelationalToolOutputs(
			await db.query.narratorToolCalls.findFirst({
				...toolCallRowQueryOptions(),
				where: eq(narratorToolCalls.toolUseId, "fork-turn-2-recall"),
			}),
		);
		expect(historyStrings(forkRecall2?.outputJson)).not.toContain(
			"Cross-conversation Recall is unavailable for mixed or unverified question answers",
		);
		await drainCommunicationWork({ deadlineAt: Date.now() + 5_000 });
		await waitForNarratorAdmissionWork(forked.id, AbortSignal.timeout(5_000));
	} finally {
		capture.mockRestore();
		unregister();
	}
}, 30_000);

test.each(["normal", "plan-with-direct"] as const)(
	"owner release wakes a verified scheduled answer behind a passive team broadcast without reordering claims (%s)",
	async (variant) => {
		const planMode = variant === "plan-with-direct";
		const userId = `passive-question-owner-${variant}`;
		const questionUseId = `passive-prefix-question-${variant}`;
		const sourceMessageId = `passive-prefix-source-${variant}`;
		const broadcastToolCallId = `passive-prefix-broadcast-${variant}`;
		const directText = "INDEPENDENT_DIRECT_SEND_AFTER_ANSWER";
		const model = "passivequestionfixture:test";
		const broadcastText = "PASSIVE_TEAM_BROADCAST_BEFORE_ANSWER";
		const answerText = "EXACT_SCHEDULED_ANSWER_AFTER_BROADCAST";
		await db
			.insert(users)
			.values({ id: userId, username: userId, passwordHash: "test", createdAt: stamp });
		settings.agent.autoContinuationMode = "off";
		// Delegates cannot ask new human questions. Exercise the shared inbox with a real
		// primary question owner and the passive team message of its actual helper.
		const recipient = await narratorService.create({
			ownerUserId: userId,
			visibility: "private",
			permissionMode: "bypassPermissions",
			model,
			cwd: testEnvironment.narraforkHome,
		});
		const sender = await narratorService.createSubagent({
			subagentOriginKind: "standalone",
			parentNarratorId: recipient.id,
			subagentType: "general",
			model,
			cwd: testEnvironment.narraforkHome,
			permissionMode: "bypassPermissions",
		});
		const task = await scheduledTaskService.create({
			name: "Passive prefix answer",
			createdBy: userId,
			cronExpr: "0 3 * * *",
			model,
			prompt: "Ask a question",
			cwd: testEnvironment.narraforkHome,
		});
		const inbox = await import("../agent-runtime/inbox");
		const { getRunControl, getExecutionOwner } = await import("../agent-runtime/ownership");
		const questions = await import("../narrator-question-service");
		const { deliverTeamMessage } = await import("../subagent-team");
		let phase: "question" | "finishing" | "answer" = "question";
		let asked = false;
		let answerCalls = 0;
		const provider: ProviderAdapter = {
			formatTools: (tools) => tools.map(({ name }) => ({ name })),
			buildHistory: rowsAsHistory,
			injectSystemPrompt(history, prompt) {
				history.unshift({ role: "system", content: prompt });
			},
			async *chat(params) {
				if (phase === "question" && !asked) {
					asked = true;
					yield {
						toolUses: [
							{
								toolUseId: questionUseId,
								name: "AskUserQuestion",
								input: {
									async: true,
									context: "Choose the scheduled report",
									questions: [{ header: "Choice", options: [] }],
								},
							},
						],
					};
				} else if (phase === "answer") {
					answerCalls++;
					expect(modelInputCount(params, broadcastText)).toBe(1);
					expect(modelInputCount(params, answerText)).toBe(1);
					if (planMode) expect(modelInputCount(params, directText)).toBe(1);
					else
						expect(modelInputText(params)).toContain(
							"Use list_conversations (all_narrators: true)",
						);
					yield { text: "finished passive-prefix answer" };
				} else yield { text: "finished existing run" };
			},
			generate: async () => "",
			generateWithMeta: async () => ({ text: "" }),
			generateWithHistory: async () => "",
		};
		const unregister = registerExternalProviderResolver({
			resolve: (prefix) => (prefix === "passivequestionfixture" ? provider : null),
			listReadiness: () => [],
		});
		const atRelease = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const releaseWake = Promise.withResolvers<boolean>();
		const answerRun =
			Promise.withResolvers<Awaited<ReturnType<typeof runService.startNarratorRun>>>();
		const starts: Array<Parameters<typeof runService.startNarratorRun>[0]> = [];
		const claims: string[] = [];
		const start = runService.startNarratorRun;
		const capture = spyOn(runService, "startNarratorRun").mockImplementation(async (req) => {
			const handle = await start(req);
			if (req.narratorId === recipient.id) {
				starts.push(req);
				if (phase === "answer") answerRun.resolve(handle);
			}
			return handle;
		});
		const updateStatus = narratorService.updateStatus.bind(narratorService);
		let held = false;
		const status = spyOn(narratorService, "updateStatus").mockImplementation(async (...args) => {
			if (
				args[0] === recipient.id &&
				args[1] === "idle" &&
				phase === "finishing" &&
				getRunControl(recipient.id)?.finalizing &&
				!held
			) {
				held = true;
				atRelease.resolve();
				await release.promise;
			}
			return updateStatus(...args);
		});
		const wake = inbox.wakeInboxIfEligible;
		const wakeSpy = spyOn(inbox, "wakeInboxIfEligible").mockImplementation(async (...args) => {
			const afterOwnerRelease =
				args[0] === recipient.id && phase === "answer" && !getExecutionOwner(recipient.id);
			const result = await wake(...args);
			if (afterOwnerRelease) releaseWake.resolve(result);
			return result;
		});
		const claim = inbox.claimInboxHead;
		const claimSpy = spyOn(inbox, "claimInboxHead").mockImplementation(async (...args) => {
			const row = await claim(...args);
			if (args[0] === recipient.id && phase === "answer" && row?.recipientMessageId)
				claims.push(row.recipientMessageId);
			return row;
		});
		try {
			await narratorService.updateStatus(recipient.id, "working");
			const questionRun = await runService.startNarratorRun({
				narratorId: recipient.id,
				locale: "en",
				text: "Ask for the scheduled report",
				principal: userId,
				scheduledTaskId: task.id,
				skipModelReselect: true,
			});
			expect(await questionRun.completion).toMatchObject({
				hasError: false,
				finalText: "finished existing run",
			});
			const questionRow = await db.query.narratorQuestions.findFirst({
				where: eq(narratorQuestions.toolUseId, questionUseId),
				columns: { id: true },
			});
			const question = questionRow && (await questions.getAsyncQuestion(questionRow.id));
			if (!question) throw new Error("Missing real scheduled question");
			expect(
				await questions.getAsyncQuestionExecutionPrincipal(question.id, recipient.id),
			).toMatchObject({ userId, scheduledTaskId: task.id });
			phase = "finishing";
			await narratorService.updateStatus(recipient.id, "working");
			const existingRun = await runService.startNarratorRun({
				narratorId: recipient.id,
				locale: "en",
				text: "Finish the unrelated existing work",
				principal: userId,
				freshHumanInput: true,
				skipModelReselect: true,
			});
			await atRelease.promise;
			// The actual loop has done its final drain; its finalizer still owns execution.
			expect(getExecutionOwner(recipient.id)).toBeDefined();
			expect(getRunControl(recipient.id)?.finalizing).toBe(true);
			if (planMode)
				await db
					.update(narrators)
					.set({ traits: ["standalone", "plan"] })
					.where(eq(narrators.id, recipient.id));
			await db.insert(narratorMessages).values({
				id: sourceMessageId,
				narratorId: sender.id,
				role: "assistant",
				contentJson: [],
				createdAt: stamp,
			});
			await db.insert(narratorToolCalls).values({
				id: broadcastToolCallId,
				narratorId: sender.id,
				messageId: sourceMessageId,
				toolUseId: "passive-prefix-broadcast-use",
				toolName: "TeamStatus",
				executionAttempt: 1,
				executionIdentityVersion: 1,
				status: "running",
				createdAt: stamp,
			});
			const broadcastId = await deliverTeamMessage(recipient.id, {
				fromId: sender.id,
				fromTitle: "Helper",
				fromType: "general",
				fromToolUseId: "passive-prefix-broadcast-use",
				fromToolCallBinding: { toolCallId: broadcastToolCallId, attempt: 1 },
				text: broadcastText,
				timestamp: stamp,
				isBroadcast: true,
			});
			expect(broadcastId).toBeString();
			if (!broadcastId) throw new Error("The real team broadcast was not admitted");
			phase = "answer";
			const answered = await questions.answerAsyncQuestion(question.id, {
				answers: { [question.questions[0].id]: answerText },
				userId,
			});
			if (!answered.ok || !answered.record.answerMessageId)
				throw new Error("Missing saved answer receipt");
			const answerId = answered.record.answerMessageId;
			const expectedClaims = [broadcastId, answerId];
			if (planMode) {
				// Neither passive broadcast nor the valid Q is generic wake authority.
				expect(await inbox.hasWakeEligibleInboxWork(recipient.id)).toBe(false);
				const toolCallId = "passive-prefix-direct-send";
				await db.insert(narratorToolCalls).values({
					id: toolCallId,
					narratorId: sender.id,
					messageId: sourceMessageId,
					toolUseId: toolCallId,
					toolName: "Send",
					executionAttempt: 1,
					executionIdentityVersion: 1,
					status: "running",
					createdAt: stamp,
				});
				const directId = await deliverTeamMessage(recipient.id, {
					fromId: sender.id,
					fromTitle: "Helper",
					fromType: "general",
					fromToolUseId: toolCallId,
					fromToolCallBinding: { toolCallId, attempt: 1 },
					text: directText,
					timestamp: stamp,
					isBroadcast: false,
				});
				if (!directId) throw new Error("The independent Send was not admitted");
				expectedClaims.push(directId);
				expect(await inbox.hasWakeEligibleInboxWork(recipient.id)).toBe(true);
				// Settle the Send's busy wake before releasing the real owner's finalizer.
				expect(await inbox.wakeInboxIfEligible(recipient.id)).toBe(false);
			}
			expect(starts).toHaveLength(2);
			expect(
				(await inbox.listInboxRows(recipient.id)).map((row) => row.recipientMessageId),
			).toEqual(expectedClaims);
			expect(answerCalls).toBe(0);
			release.resolve();
			expect(await existingRun.completion).toMatchObject({
				hasError: false,
				finalText: "finished existing run",
			});
			expect(await releaseWake.promise).toBe(true);
			const continued = await answerRun.promise;
			expect(await continued.completion).toMatchObject({
				hasError: false,
				finalText: "finished passive-prefix answer",
			});
			expect(starts).toHaveLength(3);
			expect(starts[2]).toMatchObject({ principal: userId });
			expect(claims).toEqual(expectedClaims);
			expect(answerCalls).toBe(1);
			const finished = await narratorService.getById(recipient.id);
			expect(finished.runtimeRegistrationJson?.run).toMatchObject({ principal: { userId } });
			if (planMode) {
				expect(starts[2]).toMatchObject({ inboxWake: true });
				expect(starts[2]?.scheduledTaskId).toBeUndefined();
				expect(finished.runtimeRegistrationJson?.run?.scheduledTaskId).toBeUndefined();
				expect(finished.traits).toContain("plan");
			} else {
				expect(starts[2]).toMatchObject({ scheduledTaskId: task.id });
				expect(finished.runtimeRegistrationJson?.run).toMatchObject({ scheduledTaskId: task.id });
			}
		} finally {
			release.resolve();
			await getRunControl(recipient.id)?.terminal;
			status.mockRestore();
			wakeSpy.mockRestore();
			claimSpy.mockRestore();
			capture.mockRestore();
			session.closeNarrator(recipient.id);
			unregister();
		}
	},
);
