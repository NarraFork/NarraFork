import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MediaRef } from "@shared/media-attachments";
import { eq } from "drizzle-orm";
import { modelInputText } from "../../../tests/fixtures/model-input";
import { wavBytes, webmBytes } from "../../../tests/fixtures/native-media";
import { cleanDb, readTestMessageContent } from "../../../tests/setup";
import { insertToolCalls } from "../../../tests/tool-output";
import {
	apiRequests,
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	projects,
	users,
} from "../../db/schema";
import { projectHistory } from "../../lib/agent/projection";
import { omittedMediaOf } from "../../lib/agent/projection/omitted-media";
import type { ProviderAdapter } from "../../lib/agent/provider";
import { toolSearchTool } from "../../lib/agent/tools/tool-search";
import { logger } from "../../lib/logger";
import { saveUploadedMedia } from "../../lib/media-uploads";
import { ModelHistoryPreparation } from "../../lib/model-history-preparation";
import { DISABLED_TOOLS_TRAIT_PREFIX, upsertEncodedTrait } from "../../lib/narrator-custom-traits";
import { setUploadsDirForTests } from "../../lib/uploads";
import { createAgentMessageDelivery } from "../agent-message-delivery";
import * as historyRevision from "../agent-runtime/model-history-revision";
import { readSqliteModelHistorySignature } from "../agent-runtime/model-history-revision";
import { MODEL_HISTORY_REVISION_CONTRACT } from "../agent-runtime/model-history-revision-sql";
import {
	readNarratorContextBlobSync,
	writeNarratorContextBlobsSync,
} from "../narrator-context-blobs";
import type { ExecuteLoopOptions, ExecuteLoopResult } from "../narrator-executor";
import { messageVersionOf } from "../narrator-runtime-counters";
import { narratorService } from "../narrator-service";
import type { ActiveNarrator } from "../narrator-session-state";
import { decodeRelationalToolOutputs, toolCallRowQueryOptions } from "../tool-call-output";

/**
 * Exercises the real shared orchestrator and its control/persistence hooks. Only the
 * low-level model pass is scripted; caller/executor/orchestrator are never mocked.
 * Call snapshots are model-boundary fixture evidence, not proof of upstream processing.
 * Deliberately not covered here: real network/provider serialization, tool authorization,
 * transient backoff timing, detach ownership, or full runner publication transactions.
 * Those remain separate integration contracts; custom fallback below checks visibility,
 * not permission enforcement. Each file is intended to run in its own Bun process.
 */
// Prefix/history workers must share the same file-backed DB as the real orchestrator.
// Test preload supplies an isolated temporary database; do not replace it with :memory:.
const { db, sqlite } = await import("../../db");
const provider = await import("../../lib/agent/provider");
const executor = await import("../narrator-executor");
const orchestrator = await import("../agent-runtime/orchestrator");
const { isGitCommandToolResult, runAgentLoopUnlocked } = orchestrator;
const { tryClaimExecution, getExecutionOwner, getRunControl, setRunControl } =
	await import("../agent-runtime/ownership");
type RunControl = import("../agent-runtime/ownership").RunControl;
const { controlRun, startNarratorRun } = await import("../agent-runtime/run");
const { activeNarrators } = await import("../narrator-session-state");
const { closePrefixSnapshotStore } = await import("../narrator-prefix-snapshots");
const { backgroundOccupancyStore } = await import("../background-occupancy-store");
const { settings } = await import("../../lib/settings");
const { createPublicationOutbox } = await import("../agent-runtime/publication-outbox");
const { acceptUserMessage } = await import("../narrator-session");
const { enqueueInboxAgent } = await import("../agent-runtime/inbox");
const { drainCommunicationWork } = await import("../agent-runtime/async-work");
const MODEL = "orchestratorfixture:model";
const adapter: ProviderAdapter = {
	formatTools: () => [],
	// Every row is one entry, and a step's settled results follow it, as real builders do.
	buildHistory: async (messages) => ({
		history: messages.flatMap((message) => [
			{ role: message.role, content: message.contentJson },
			...(message.toolCalls ?? [])
				.filter((tool) => tool.status === "success")
				.map((tool) => ({ toolUseId: tool.toolUseId, output: tool.outputJson })),
		]),
	}),
	injectSystemPrompt: () => {},
	chat() {
		throw new Error("Contract must not contact a model");
	},
	generate: async () => {
		throw new Error("Contract must not generate titles");
	},
	generateWithMeta: async () => {
		throw new Error("Contract must not generate summaries");
	},
	generateWithHistory: async () => {
		throw new Error("Contract must not generate history");
	},
};
const unregister = provider.registerExternalProviderResolver({
	resolve: (name) => (name === "orchestratorfixture" ? adapter : null),
	listReadiness: () => [],
});
const ids = ["contract-parent", "contract-primary", "contract-child"];
const { compileDelegationCeiling } = await import("../custom-subagent-service");
const { PLAN_DECISION_TOOLS } = await import("../../lib/agent/tools/exit-plan-reflection");
const { withRuntimePolicyTrait } = await import("../../lib/runtime-policy-trait");
// The delegation's capability ceiling, compiled from its template at creation.
const childCeiling = withRuntimePolicyTrait([], await compileDelegationCeiling("general"));
beforeEach(async () => {
	backgroundOccupancyStore.resetForTests();
	// A full fixture reset removes immutable assets; retire their worker/cache first.
	await closePrefixSnapshotStore();
	cleanDb(sqlite);
	await backgroundOccupancyStore.start();
	settings.agent.autoContinuationMode = "off";
	const now = new Date().toISOString();
	for (const id of ["principal-a", "principal-b"]) {
		db.insert(users).values({ id, username: id, passwordHash: "fixture", createdAt: now }).run();
	}
	for (const id of ids)
		db.insert(narrators)
			.values({
				id,
				type: id === "contract-child" ? "subagent" : "primary",
				variant: id === "contract-child" ? "subagent:general" : "primary",
				parentNarratorId: id === "contract-child" ? "contract-parent" : null,
				// Old transcripts can remain mounted without granting a live delivery relationship.
				runtimeRegistrationJson:
					id === "contract-child"
						? {
								version: 1,
								historyPlacement: { toolUseId: "origin-agent" },
								controller: { narratorId: "contract-parent", actions: ["steer"] },
							}
						: null,
				traits: id === "contract-child" ? childCeiling : [],
				model: MODEL,
				cwd: process.env.HOME,
				autoContinuationOverride: "off",
				createdAt: now,
				updatedAt: now,
			})
			.run();
	backgroundOccupancyStore.refreshNarrators(ids);
	await backgroundOccupancyStore.flush();
});
afterEach(async () => {
	for (const id of ids) {
		getExecutionOwner(id)?.release();
		activeNarrators.delete(id);
		backgroundOccupancyStore.setRuntimeLive(id, false);
	}
	await backgroundOccupancyStore.flush();
	mock.restore();
});
afterAll(async () => {
	await closePrefixSnapshotStore();
	backgroundOccupancyStore.resetForTests();
	unregister();
});

const finished: ExecuteLoopResult = {
	finalText: "finished",
	hasError: false,
	shouldUpdateTitle: false,
	completedAssistantTurn: true,
	completedNaturally: true,
};
function active(id: string): ActiveNarrator {
	return {
		narratorId: id,
		conversationId: `${id}-conversation`,
		cwd: process.env.HOME as string,
		model: MODEL,
		provider: "orchestratorfixture",
		systemPrompt: null,
		events: new EventEmitter(),
		alive: true,
		locale: "en",
		abortController: new AbortController(),
		_enabledOptionalTools: new Set(),
		_disabledTools: new Set(),
		_blockedSkills: { all: false, names: new Set() },
		_substatus: new Set(),
	};
}
/**
 * Primary and subagent runs share execution semantics. Only historical rows may carry placement.
 */
type Shape = {
	kind: "primary" | "subagent";
	executionSegmentId?: string;
	parentToolUseId?: string;
};
const profiles: Shape[] = [
	{ kind: "primary" },
	{
		kind: "subagent",
		executionSegmentId: "profile-child-run-segment",
		parentToolUseId: "origin-agent",
	},
];
function fixture(
	profile: Shape,
	script: Array<ExecuteLoopResult | ((options: ExecuteLoopOptions) => Promise<ExecuteLoopResult>)>,
) {
	const id = profile.kind === "primary" ? "contract-primary" : "contract-child";
	const session = active(id);
	const owner = tryClaimExecution(id, "run");
	if (!owner) throw new Error("Missing fixture owner");
	activeNarrators.set(id, session);
	// The live half of the run, as the run service mounts it.
	const runControl: RunControl = {
		startedAt: Date.now(),
		cancel: new AbortController(),
		timedOut: false,
		terminal: new Promise(() => {}),
		executionSegmentId: profile.executionSegmentId,
	};
	setRunControl(owner, runControl);
	backgroundOccupancyStore.setRuntimeLive(id, true);
	const calls: ExecuteLoopOptions[] = [];
	spyOn(executor, "executeAgentLoop").mockImplementation(async (options) => {
		expect(options.config.executionSegmentId).toBe(profile.executionSegmentId);
		calls.push(options);
		const step = script[calls.length - 1];
		if (!step) throw new Error("Unexpected extra model pass");
		return typeof step === "function" ? step(options) : { ...step };
	});
	return {
		calls,
		owner,
		session,
		runControl,
		run: (text = "same input", media?: MediaRef[], prePromptBashCommand?: string) =>
			runAgentLoopUnlocked(
				session,
				owner,
				text,
				undefined,
				runControl,
				prePromptBashCommand,
				media,
			),
	};
}

describe("scheduled Recall first-request guidance", () => {
	test.each([
		{ label: "global auto", global: "auto", expected: "search" },
		{ label: "project auto", global: "manual", project: "auto", expected: "search" },
		{ label: "global resident", global: "resident", expected: "direct" },
		{ label: "project resident", global: "auto", project: "resident", expected: "direct" },
		{ label: "default", expected: "search" },
		{ label: "global manual", global: "manual", expected: "none" },
		{ label: "project manual", global: "auto", project: "manual", expected: "none" },
		{ label: "legacy project disable", global: "auto", legacyDisabled: true, expected: "none" },
		{ label: "Recall disabled trait", global: "auto", disabled: "Recall", expected: "none" },
		{
			label: "ToolSearch disabled trait",
			global: "auto",
			disabled: "ToolSearch",
			expected: "none",
		},
		{ label: "runtime ceiling", global: "resident", ceiling: true, expected: "none" },
		{ label: "interactive", global: "auto", interactive: true, expected: "none" },
	] as const)("$label", async (entry) => {
		const narratorId = "contract-primary";
		const projectId = "recall-project";
		const oldRoutines = settings.routines;
		const hasProject = "project" in entry || "legacyDisabled" in entry;
		try {
			settings.routines = {
				enabledRoutines: [],
				disabledRoutines: [],
				toolModes: entry.global ? { recall: entry.global } : {},
			};
			if (hasProject) {
				const now = new Date().toISOString();
				db.insert(projects)
					.values({
						id: projectId,
						name: projectId,
						gitPath: process.env.HOME as string,
						chapterSettings: {
							routines:
								"project" in entry
									? { toolModes: { recall: entry.project } }
									: { disabledRoutines: ["recall"] },
						},
						createdAt: now,
						updatedAt: now,
					})
					.run();
			}
			const traits =
				"disabled" in entry
					? upsertEncodedTrait([], DISABLED_TOOLS_TRAIT_PREFIX, {
							version: 1,
							tools: [entry.disabled],
						})
					: "ceiling" in entry
						? withRuntimePolicyTrait([], { version: 1, tools: ["Read", "ToolSearch"] })
						: [];
			db.update(narrators)
				.set({ traits, ...(hasProject ? { contextProjectId: projectId } : {}) })
				.where(eq(narrators.id, narratorId))
				.run();
			const execute = spyOn(executor, "executeAgentLoop").mockImplementation(async ({ config }) => {
				const prompt = config.systemPrompt ?? "";
				if (entry.expected === "none") expect(prompt).not.toContain("list_conversations");
				else {
					expect(prompt).toContain("list_conversations (all_narrators: true)");
					expect(prompt).toContain("narrator_id");
				}
				if (entry.expected === "search") {
					expect(prompt).toContain('ToolSearch (query: "Recall", limit: 1)');
					expect(config.isToolLoaded?.("Recall")).toBe(false);
					const result = await toolSearchTool.execute(
						{ query: "Recall", limit: 1 },
						{
							narratorId,
							cwd: config.cwd,
							locale: "en",
							signal: config.signal,
							requestPermission: async () => ({ behavior: "allow" }),
						},
					);
					expect(JSON.parse(result.output).results).toEqual([
						{ group: "recall", status: "loaded" },
					]);
				} else {
					expect(prompt).not.toContain('ToolSearch (query: "Recall"');
					if (entry.expected === "direct") expect(config.isToolLoaded?.("Recall")).toBe(true);
				}
				if ("ceiling" in entry || ("disabled" in entry && entry.disabled === "Recall"))
					expect(config.toolCandidates?.some((tool) => tool.name === "Recall")).toBe(false);
				return finished;
			});
			const handle = await startNarratorRun({
				narratorId,
				locale: "en",
				text: "Review recent conversations",
				principal: null,
				...("interactive" in entry ? {} : { scheduledTaskId: "recall-scheduled-task" }),
			});
			expect((await handle.terminal).hasError).toBe(false);
			expect(execute).toHaveBeenCalledTimes(1);
		} finally {
			settings.routines = oldRoutines;
		}
	});
});

describe("context overflow recovery cancellation", () => {
	test("a stop during pre-prompt Bash runs interruption handling before history preparation", async () => {
		const f = fixture({ kind: "primary" }, [finished]);
		const phases = spyOn(ModelHistoryPreparation.prototype, "recordPhase");
		const service = await import("../narrator-service");
		const bash = spyOn(service, "handleBashCommand").mockImplementation(async () => {
			expect(phases).not.toHaveBeenCalled();
			f.session.abortController.abort(new Error("stop pre-prompt Bash"));
			return { type: "bash", id: "stopped-bash", output: "stopped", isError: false };
		});
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		const result = await f.run("", undefined, "printf stopped");
		expect(bash).toHaveBeenCalledTimes(1);
		expect(f.calls).toHaveLength(0);
		expect(phases).not.toHaveBeenCalled();
		expect(result.hasError).toBe(false);
		expect(
			warn.mock.calls.some(([message]) => message === "Model history preparation finished"),
		).toBe(false);
	});
	test("initial preparation records source and projection counts beyond 30s without cancelling", async () => {
		const f = fixture({ kind: "primary" }, [finished]);
		let now = Date.now();
		spyOn(Date, "now").mockImplementation(() => now);
		const realSignature = historyRevision.readSqliteModelHistorySignature;
		spyOn(historyRevision, "readSqliteModelHistorySignature").mockImplementation((...args) => {
			const result = realSignature(...args);
			now += 31_000;
			return result;
		});
		const read = spyOn(narratorService, "getModelHistorySinceLastCompact");
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		await f.run();
		const preparation = read.mock.calls.find(([, , opts]) => opts?.preparation)?.[2]?.preparation;
		expect(preparation).toBeInstanceOf(ModelHistoryPreparation);
		expect(preparation?.deadline).toBe(Infinity);
		expect(preparation?.signal.aborted).toBe(false);
		expect(f.calls).toHaveLength(1);
		expect(warn).toHaveBeenCalledWith(
			"Model history preparation finished",
			expect.objectContaining({
				preparationId: preparation?.preparationId,
				kind: "initial",
				outcome: "success",
				counts: expect.objectContaining({
					sourceBytes: expect.any(Number),
					messages: expect.any(Number),
					tools: expect.any(Number),
				}),
			}),
		);
	});
	for (const cancelled of [false, true]) {
		test(`initial preparation source ${cancelled ? "cancellation" : "failure"} is observed`, async () => {
			const f = fixture({ kind: "primary" }, [finished]);
			const error = new Error("history source failure");
			const read = spyOn(narratorService, "getModelHistorySinceLastCompact");
			spyOn(historyRevision, "readSqliteModelHistorySignature").mockImplementation(() => {
				if (cancelled) f.session.abortController.abort(error);
				throw error;
			});
			const warn = spyOn(logger, "warn").mockImplementation(() => {});
			const logError = spyOn(logger, "error").mockImplementation(() => {});
			await f.run();
			const preparation = read.mock.calls.find(([, , opts]) => opts?.preparation)?.[2]?.preparation;
			expect(preparation).toBeInstanceOf(ModelHistoryPreparation);
			expect(preparation?.deadline).toBe(Infinity);
			expect(f.calls).toHaveLength(0);
			expect(warn).toHaveBeenCalledWith(
				"Model history preparation finished",
				expect.objectContaining({
					preparationId: preparation?.preparationId,
					kind: "initial",
					outcome: cancelled ? "cancelled" : "failed",
					phaseDurationsMs: expect.objectContaining({
						tools: expect.any(Number),
						signature: expect.any(Number),
					}),
				}),
			);
			if (!cancelled)
				expect(logError).toHaveBeenCalledWith(
					"Narrator loop error",
					expect.objectContaining({
						error: "Could not prepare tool and context state. See server logs for details.",
						preparationId: preparation?.preparationId,
						outcome: "failed",
					}),
				);
		});
	}
	for (const profile of profiles) {
		test(`${profile.kind}: abort during compact remains an interruption, not a compact failure`, async () => {
			const service = await import("../narrator-service");
			const session = await import("../narrator-session");
			const h = fixture(profile, [
				{
					...finished,
					finalText: "",
					completedAssistantTurn: false,
					completedNaturally: false,
					contextLengthExceeded: true,
				},
			]);
			spyOn(service.narratorService, "getCompactBoundaryMessage").mockResolvedValue("boundary");
			const compact = spyOn(session, "runCustomCompact").mockImplementation(async () => {
				h.session.abortController.abort();
				return true;
			});
			const emitted: Array<{ type: string }> = [];
			h.session.events.on("event", (event) => emitted.push(event));
			const result = await h.run();
			expect(result.aborted).toBe(true);
			expect(result.hasError).toBe(false);
			expect(h.calls).toHaveLength(1);
			expect(compact).toHaveBeenCalledTimes(1);
			expect(emitted.some((event) => event.type === "error")).toBe(false);
		});
	}
});

describe("automatic compaction uses the current effective window", () => {
	test.each([
		{ edit: "after usage", reported: false, promptTokens: 200_000, compact: false },
		{ edit: "after request end", reported: false, promptTokens: 200_000, compact: false },
		{ edit: "before usage", reported: true, promptTokens: 200_000, compact: false },
		{ edit: "before usage", reported: true, promptTokens: 240_000, compact: true },
	])(
		"$edit, reported=$reported, prompt=$promptTokens",
		async ({ edit, reported, promptTokens, compact }) => {
			const { setModelOverride } = await import("../../lib/model-catalog");
			const compaction = await import("../narrator-compact");
			const mid = spyOn(compaction, "triggerMidTurnCompact").mockImplementation(() => {});
			const post = spyOn(compaction, "runCustomCompact").mockResolvedValue(true);
			spyOn(narratorService, "getCompactBoundaryMessage").mockResolvedValue("boundary");
			const enlarge = () => setModelOverride("connection", MODEL, { contextWindow: 1_000_000 });
			spyOn(adapter, "chat").mockImplementation(async function* (params) {
				params.onRequestStart?.();
				if (edit === "before usage") enlarge();
				yield {
					usage: {
						promptTokens,
						...(reported && { contextWindow: 250_000, contextWindowReported: true }),
					},
				};
				if (edit === "after usage") enlarge();
				yield { text: "finished" };
			});
			const execute = executor.executeAgentLoop;
			const h = fixture(profiles[0], [
				async (options) => {
					const result = await execute(options);
					if (edit === "after request end") enlarge();
					return { ...result, shouldUpdateTitle: false };
				},
			]);
			const events: { type: string; data: unknown }[] = [];
			h.session.events.on("event", (event) => events.push(event));
			try {
				setModelOverride("connection", MODEL, { contextWindow: 250_000 });
				const result = await h.run();
				expect(result.hasError).toBe(false);
				if (compact) expect(mid).toHaveBeenCalled();
				else expect([mid.mock.calls.length, post.mock.calls.length]).toEqual([0, 0]);
				const finalUsage = events.findLast((event) => event.type === "context_usage")?.data;
				const enlarged = edit === "after usage";
				expect(finalUsage).toMatchObject({
					contextWindow: enlarged ? 1_000_000 : 250_000,
					compactStart: enlarged ? 75 : 95,
					promptTokens,
				});
				if (enlarged) {
					const request = db
						.select({
							percentage: apiRequests.contextPercent,
							snapshot: apiRequests.contextUsageSnapshotJson,
						})
						.from(apiRequests)
						.where(eq(apiRequests.narratorId, h.session.narratorId))
						.get();
					expect(request).toMatchObject({
						percentage: 80,
						snapshot: { contextWindow: 250_000, percentage: 80 },
					});
					const reply = db
						.select({
							percentage: narratorMessages.contextPercent,
							usage: narratorMessages.turnUsageJson,
						})
						.from(narratorMessages)
						.where(eq(narratorMessages.role, "assistant"))
						.get();
					expect(reply).toMatchObject({
						percentage: 20,
						usage: { context_window: 1_000_000, context_snapshot: { percentage: 20 } },
					});
				}
			} finally {
				setModelOverride("connection", MODEL, null);
			}
		},
	);
});

describe("request body too large", () => {
	const refused: ExecuteLoopResult = {
		...finished,
		finalText: "",
		completedAssistantTurn: false,
		completedNaturally: false,
		requestTooLarge: { message: "413 Request Entity Too Large" },
	};
	let uploads = "";
	beforeEach(() => {
		uploads = mkdtempSync(join(tmpdir(), "narrafork-contract-413-"));
		setUploadsDirForTests(uploads);
		// The real projection, so what a request holds decides what can be left out.
		spyOn(adapter, "buildHistory").mockImplementation(async (messages, _model, narratorId) => ({
			history: (await projectHistory(messages, { strict: false }, narratorId)).turns,
		}));
	});
	afterEach(() => {
		setUploadsDirForTests(null);
		rmSync(uploads, { recursive: true, force: true });
	});
	/** One user message with images of the given sizes, answered unless it is the tail. */
	async function sendImages(narratorId: string, names: string[], answered: boolean) {
		mkdirSync(join(uploads, narratorId), { recursive: true });
		for (const name of names)
			writeFileSync(join(uploads, narratorId, `${name}.png`), Buffer.alloc(300, name));
		await narratorService.persistUserMessage(
			narratorId,
			"look",
			names.map((name) => ({
				type: "image",
				imageId: name,
				filename: `${name}.png`,
				mediaType: "image/png",
			})),
		);
		if (answered) await narratorService.persistSystemMessage(narratorId, "seen");
	}
	const images = (options: ExecuteLoopOptions) =>
		(JSON.stringify(options.history).match(/"base64":/g) ?? []).length;

	for (const profile of profiles) {
		test(`${profile.kind}: leaves the oldest images out and sends again until it fits`, async () => {
			const h = fixture(profile, [refused, refused, finished]);
			await sendImages(h.session.narratorId, ["one", "two", "three", "four"], false);
			const result = await h.run("next");
			expect(result.hasError).toBe(false);
			expect(h.calls.map(images)).toEqual([4, 2, 1]);
			// No step was accepted, so the unpersisted prompt is still needed on retry.
			for (const call of h.calls) expect(call.userText).toContain("next");
			const text = JSON.stringify(h.calls[2].history);
			expect(text).toContain("Not delivered to you");
			expect(text).toContain("three.png");
			// A later run starts from the same decision.
			const rows = await narratorService.getModelHistorySinceLastCompact(h.session.narratorId);
			expect([...omittedMediaOf(rows as never).keys()]).toEqual(["one", "two", "three"]);
		});
	}

	test("ends with a readable error once there is nothing left to leave out", async () => {
		const h = fixture(profiles[0], [refused, refused]);
		await sendImages(h.session.narratorId, ["only"], false);
		const result = await h.run("next");
		expect(result.hasError).toBe(true);
		expect(h.calls.map(images)).toEqual([1, 0]);
		expect(result.finalText).toBe("413 Request Entity Too Large");
		const row = db.select().from(narrators).where(eq(narrators.id, h.session.narratorId)).get();
		expect(JSON.parse(row?.errorMessage ?? "{}")).toEqual({
			type: "request_body_too_large",
			message: "413 Request Entity Too Large",
		});
	});
});

describe("round token totals at the Stop hook", () => {
	for (const exit of ["normal", "workspace", "tool-limit", "throw"] as const) {
		test(`accounts every owned request before ${exit} exits`, async () => {
			const { hookService } = await import("../hook-service");
			const stopTotals: number[] = [];
			spyOn(hookService, "runHooks").mockImplementation(async (event, input) => {
				if (event === "Stop") stopTotals.push(input.total_tokens as number);
				return { outcome: "success" };
			});
			const h = fixture(profiles[0], [
				async (options) => {
					options.eventContext.accountRequestTokenUsage?.({
						inputTokens: 1000,
						completionTokens: 100,
					});
					options.eventContext.accountRequestTokenUsage?.({
						inputTokens: 1100,
						completionTokens: 100,
					});
					// Latest occupancy deliberately disagrees with request totals.
					options.eventContext.setTokenUsage({ inputTokens: 1, completionTokens: 1 });
					if (exit === "workspace") h.session._workspacePassInvalidated = true;
					if (exit === "tool-limit") options.config.onToolCallLimitExceeded?.(1);
					if (exit === "throw") throw new Error("scripted failure after usage");
					return { ...finished };
				},
				async (options) => {
					options.eventContext.accountRequestTokenUsage?.({ inputTokens: 10, completionTokens: 5 });
					return { ...finished };
				},
			]);
			await h.run();
			expect(stopTotals).toEqual([exit === "workspace" ? 2315 : 2300]);
			if (exit === "workspace") {
				// The workspace notice is a persisted row the next pass reads from history.
				expect(h.calls[1]?.userText).toBe("");
				expect(modelInputText(h.calls[1])).toContain("Working directory changed.");
			}
		});
	}

	test("stale active callbacks cannot charge the replacement narrator or parent", async () => {
		const h = fixture(profiles[1], [
			async (options) => {
				const replacement = active("contract-child");
				activeNarrators.set("contract-child", replacement);
				options.eventContext.accountRequestTokenUsage?.({
					inputTokens: 1000,
					completionTokens: 100,
				});
				expect(replacement._requestTokenTotal).toBeUndefined();
				expect(h.session._requestTokenTotal).toBeUndefined();
				activeNarrators.set("contract-child", h.session);
				return { ...finished };
			},
		]);
		await h.run();
		expect(h.session._requestTokenTotal).toBeUndefined();
	});
});

describe("Bash Git command detection for status refresh", () => {
	test("uses parsed command nodes instead of matching argument text", async () => {
		expect(await isGitCommandToolResult("Bash", { command: "git status" }, "/tmp")).toBe(true);
		expect(await isGitCommandToolResult("Bash", { command: "git commit -m fix" }, "/tmp")).toBe(
			true,
		);
		expect(await isGitCommandToolResult("Bash", { command: "echo ok && git status" }, "/tmp")).toBe(
			true,
		);
		expect(await isGitCommandToolResult("Bash", { command: "echo git" }, "/tmp")).toBe(false);
		expect(await isGitCommandToolResult("Bash", { command: "printf git" }, "/tmp")).toBe(false);
		expect(await isGitCommandToolResult("Write", { command: "git status" }, "/tmp")).toBe(false);
	});
});

describe("tool Git status refresh", () => {
	test("100 read completions do no Git work; unobserved writes only mark lazy facts dirty", async () => {
		const statusCache = await import("../git-status-cache");
		const ws = await import("../../websocket/narrator-ws");
		const invalidate = spyOn(statusCache, "invalidateStatus");
		const markDirty = spyOn(statusCache, "markStatusDirty");
		const read = spyOn(statusCache, "getStatusSummaryCached");
		spyOn(ws, "getNarratorConnections").mockReturnValue(new Set());
		let verified = false;
		const h = fixture(profiles[0], [
			async (options) => {
				h.session.cwd = "/git-track-read-fixture";
				h.session._isInGitRepo = true;
				const spawn = spyOn(Bun, "spawn");
				for (let index = 0; index < 100; index++)
					await options.hooks?.onGitTrack?.("Bash", `read-${index}`, {
						command: "git status && git diff && git log -1",
					});
				expect(markDirty).not.toHaveBeenCalled();
				expect(read).not.toHaveBeenCalled();
				expect(spawn).not.toHaveBeenCalled();
				for (let index = 0; index < 100; index++)
					await options.hooks?.onGitTrack?.("Write", `write-${index}`, { file_path: "changed" });
				expect(markDirty).toHaveBeenCalledTimes(100);
				expect(invalidate).not.toHaveBeenCalled();
				expect(read).not.toHaveBeenCalled();
				expect(spawn).not.toHaveBeenCalled();
				expect(h.session._gitTrackTimer).toBeUndefined();
				spawn.mockRestore();
				verified = true;
				return { ...finished };
			},
		]);
		await h.run();
		expect(verified).toBe(true);
	});

	test("marks writes lazily and shares one delayed status read for the subscribed header", async () => {
		const statusCache = await import("../git-status-cache");
		const { gitService } = await import("../git-service");
		const ws = await import("../../websocket/narrator-ws");
		const repo = join(process.env.HOME as string, "git-track-fixture");
		statusCache.clearStatusCache();
		const summary = {
			hasChanges: true,
			staged: 0,
			unstaged: 1,
			untracked: 0,
			totalFiles: 1,
			files: [{ path: "changed.txt", status: " M" }],
			headSha: "fixture-head",
			branch: "feature",
		};
		const { coordinateGitStatusQuery, getLocalGitStatusQueryKey } =
			await import("../git-status-query");
		const query = mock(async () => summary);
		spyOn(gitService, "getStatusSummary").mockImplementation((path, options) =>
			coordinateGitStatusQuery(getLocalGitStatusQueryKey(path), query, options),
		);
		const invalidate = spyOn(statusCache, "invalidateStatus");
		const markDirty = spyOn(statusCache, "markStatusDirty");
		spyOn(ws, "getNarratorConnections").mockReturnValue(
			new Set([{ data: { subscribedNarrators: new Set(["contract-primary"]) } }]) as ReturnType<
				typeof ws.getNarratorConnections
			>,
		);
		const cachedRead = spyOn(statusCache, "getStatusSummaryCached");
		const broadcast = spyOn(ws, "broadcastToNarrator").mockImplementation(() => {});
		let verified = false;
		const h = fixture(profiles[0], [
			async (options) => {
				// A local session working in a Git repository tracks its cwd.
				h.session.cwd = repo;
				h.session._isInGitRepo = true;
				const scheduled: Array<() => void> = [];
				const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
					callback: () => void,
				) => {
					scheduled.push(callback);
					return scheduled.length as unknown as ReturnType<typeof setTimeout>;
				}) as typeof setTimeout);
				const clear = spyOn(globalThis, "clearTimeout").mockImplementation(() => {});
				try {
					await options.hooks?.onGitTrack?.("Write", "write-1", { file_path: "changed.txt" });
					expect(markDirty).toHaveBeenCalledTimes(1);
					await options.hooks?.onGitTrack?.("Edit", "write-2", { file_path: "changed.txt" });
					expect(markDirty).toHaveBeenCalledTimes(2);
					expect(invalidate).not.toHaveBeenCalled();
					expect(query).not.toHaveBeenCalled();
					expect(clear).not.toHaveBeenCalled();
					expect(scheduled).toHaveLength(1);
				} finally {
					timer.mockRestore();
					clear.mockRestore();
				}

				// A directory subscriber already refreshed after the latest write.
				await statusCache.getStatusSummaryCached(repo);
				expect(query).toHaveBeenCalledTimes(1);
				cachedRead.mockClear();
				scheduled[0]();
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(invalidate).not.toHaveBeenCalled();
				expect(query).toHaveBeenCalledTimes(1);
				expect(cachedRead).toHaveBeenCalledWith(repo);
				expect(
					broadcast.mock.calls.some(
						([, message]) =>
							message.type === "git_status" &&
							message.toolUseId === "write-2" &&
							message.narratorId === h.session.narratorId &&
							message.status.headSha === "fixture-head" &&
							!("files" in message.status),
					),
				).toBe(true);
				verified = true;
				return { ...finished };
			},
		]);
		try {
			await h.run();
			expect(h.calls).toHaveLength(1);
			expect(verified).toBe(true);
		} finally {
			statusCache.clearStatusCache();
		}
	});
});

describe("outline task leases", () => {
	test("a run keeps its session's leases alive from its start through its tool boundaries, and settles its claims at its end", async () => {
		const tasks = await import("../outline/tasks");
		const release = await import("../outline/release");
		const { outlineLeaseKeepersOf, outlineRunEndsSettled } =
			await import("../outline/lease-keeper");
		const renew = spyOn(tasks, "renewOutlineTaskLeases").mockResolvedValue(0);
		const settled = spyOn(release, "settleOutlineTaskClaimsAtRunEnd").mockResolvedValue({
			kept: 0,
			grace: 0,
			released: 0,
		});
		const enabled = settings.outline.enabled;
		settings.outline.enabled = true;
		let during = -1;
		const h = fixture(profiles[0], [
			async (options) => {
				during = outlineLeaseKeepersOf(h.session.narratorId);
				// A tool result is a boundary: the keeper is touched (renewing at most every two
				// minutes, so not again right after the start).
				await options.hooks?.onToolResult?.({
					type: "tool_result",
					toolUseId: "read-1",
					toolName: "Read",
					output: "",
					isError: false,
				} as never);
				return { ...finished };
			},
		]);
		try {
			await h.run();
		} finally {
			settings.outline.enabled = enabled;
		}
		expect(during).toBe(1);
		expect(outlineLeaseKeepersOf(h.session.narratorId)).toBe(0);
		expect(renew).toHaveBeenCalled();
		expect(renew.mock.calls.every(([narratorId]) => narratorId === h.session.narratorId)).toBe(
			true,
		);
		// The run's end (between turns, D41; P2 PR 10c-2): once, for this session (not waited for by
		// the run), told how the run ended and with the session's last reply.
		await outlineRunEndsSettled(h.session.narratorId);
		expect(settled).toHaveBeenCalledTimes(1);
		expect(settled.mock.calls[0]?.[0]).toBe(h.session.narratorId);
		// Nothing said who started it: a person's run, which gives nothing back at once.
		expect(settled.mock.calls[0]?.[1]).toMatchObject({ natural: false, person: true });
		renew.mockRestore();
		settled.mockRestore();
	});
	/**
	 * How the run's end is told to the release (outline P2 PR 10c-2): `natural` (only then are the
	 * session's unfinished team tasks given back at once) and `person`, by who started the run and
	 * how it ended. Each case runs the real loop and reads what `release.ts` was handed.
	 */
	describe("what the release is told of a run's end", () => {
		type Script = Parameters<typeof fixture>[1];
		async function endOf(
			script: Script,
			options: {
				by?: "person" | "system";
				text?: string;
				forTaskId?: string;
				during?: (h: ReturnType<typeof fixture>, run: Promise<unknown>) => Promise<void>;
				profile?: Shape;
			} = {},
		) {
			const release = await import("../outline/release");
			const { outlineRunEndsSettled, resetOutlinePersonRunEndsForTests } =
				await import("../outline/lease-keeper");
			resetOutlinePersonRunEndsForTests();
			const settled = spyOn(release, "settleOutlineTaskClaimsAtRunEnd").mockResolvedValue({
				kept: 0,
				grace: 0,
				released: 0,
			});
			const enabled = settings.outline.enabled;
			settings.outline.enabled = true;
			const h = fixture(options.profile ?? profiles[0], script);
			// What the entry point says (`runAgentLoop`): taken by the run when it starts.
			if (options.by) h.session._runInitiatedBy = options.by;
			if (options.forTaskId) h.session._runForTaskId = options.forTaskId;
			try {
				const run = h.run(options.text ?? "");
				if (options.during) await options.during(h, run);
				await run;
				await outlineRunEndsSettled(h.session.narratorId);
				expect(settled).toHaveBeenCalledTimes(1);
				expect(settled.mock.calls[0]?.[0]).toBe(h.session.narratorId);
				// Taken, not left for the next run.
				expect(h.session._runInitiatedBy).toBeUndefined();
				expect(h.session._runForTaskId).toBeUndefined();
				return settled.mock.calls[0]?.[1];
			} finally {
				settings.outline.enabled = enabled;
				settled.mockRestore();
			}
		}

		test("a person's message: not natural, a person's", async () => {
			expect(await endOf([finished], { by: "person", text: "do this" })).toMatchObject({
				natural: false,
				person: true,
			});
		});

		test("a subagent's run is never a person's hour of its own (its claims pass to its root)", async () => {
			expect(
				await endOf([finished], { by: "person", text: "do this", profile: profiles[1] }),
			).toMatchObject({ person: false });
		});

		test("a person's Continue or Retry carries no text and is still a person's", async () => {
			expect(await endOf([finished], { by: "person", text: "" })).toMatchObject({
				natural: false,
				person: true,
			});
		});

		test("a system run that ends by itself: natural, with the task it was started for and its last reply", async () => {
			expect(await endOf([finished], { by: "system", forTaskId: "task-1" })).toEqual({
				natural: true,
				person: false,
				reply: "finished",
				forTaskId: "task-1",
				personHourUntil: null,
			});
		});

		test("a system run with text (a wake that carries its content) is still the system's", async () => {
			expect(await endOf([finished], { by: "system", text: "a notice" })).toMatchObject({
				natural: true,
				person: false,
			});
		});

		test("a system run a person's queued message joined: a person's", async () => {
			const end = await endOf([finished, finished], {
				by: "system",
				during: async (h) => {
					const { enqueueBufferedMessage } = await import("../narrator-buffer");
					expect((await enqueueBufferedMessage(h.session.narratorId, "one more thing")).ok).toBe(
						true,
					);
				},
			});
			expect(end).toMatchObject({ natural: false, person: true });
		});

		test("a system run that was stopped: not natural", async () => {
			let session: ActiveNarrator | undefined;
			const end = await endOf(
				[
					async () => {
						session?.abortController.abort();
						return { ...finished, aborted: true, completedNaturally: false };
					},
				],
				{
					by: "system",
					during: async (h) => {
						session = h.session;
					},
				},
			);
			expect(end).toMatchObject({ natural: false, person: false });
		});

		test("a system run that failed: not natural", async () => {
			const end = await endOf(
				[
					{
						...finished,
						completedNaturally: false,
						paymentRequired: { message: "fixture balance exhausted", resumeAction: "retry" },
					},
				],
				{ by: "system" },
			);
			expect(end).toMatchObject({ natural: false, person: false });
		});

		test("a system run that ends while something still works for the session in the background: not natural", async () => {
			const busy = spyOn(backgroundOccupancyStore, "countActiveWakeWork").mockReturnValue(1);
			try {
				expect(await endOf([finished], { by: "system" })).toMatchObject({
					natural: false,
					person: false,
				});
			} finally {
				busy.mockRestore();
			}
		});

		for (const kind of ["agent_message", "task_notice", "user_input"] as const)
			test(`a system run that ends with a ${kind} waiting to start the next: not natural`, async () => {
				const inbox = await import("../agent-runtime/inbox");
				const real = inbox.hasInboxKind;
				// Only the run end's own question (all three kinds) is answered here.
				const waiting = spyOn(inbox, "hasInboxKind").mockImplementation(async (id, kinds) =>
					kinds.length === 3 ? kinds.includes(kind) : real(id, kinds),
				);
				try {
					expect(await endOf([finished], { by: "system" })).toMatchObject({
						natural: false,
						person: false,
					});
				} finally {
					waiting.mockRestore();
				}
			});

		test("a person acting inside a system run (a permission, a plan, a question resolved) makes it a person's", async () => {
			let session: ActiveNarrator | undefined;
			const end = await endOf(
				[
					async () => {
						// What `resolvePermission` does when a person decides.
						if (session) session._runPersonActed = true;
						return finished;
					},
				],
				{
					by: "system",
					during: async (h) => {
						session = h.session;
					},
				},
			);
			expect(end).toMatchObject({ natural: false, person: true });
		});

		test("a system run that ends with a question a person has yet to answer: not natural", async () => {
			const questions = await import("../narrator-question-service");
			const open = spyOn(questions, "countOpenAsyncQuestions").mockResolvedValue(1);
			try {
				expect(await endOf([finished], { by: "system" })).toMatchObject({
					natural: false,
					person: false,
				});
			} finally {
				open.mockRestore();
			}
		});

		const noteCases: Array<[string, "person" | "system", boolean, () => Promise<() => void>]> = [
			["the system's run that ends by itself", "system", true, async () => () => {}],
			["a person's run", "person", false, async () => () => {}],
			[
				"the system's run with a question open",
				"system",
				false,
				async () => {
					const questions = await import("../narrator-question-service");
					const open = spyOn(questions, "countOpenAsyncQuestions").mockResolvedValue(1);
					return () => open.mockRestore();
				},
			],
			[
				"the system's run inside a person's hour",
				"system",
				false,
				async () => {
					const keeper = await import("../outline/lease-keeper");
					const hour = spyOn(keeper, "outlinePersonHourRunning").mockReturnValue(true);
					return () => hour.mockRestore();
				},
			],
		];
		for (const [name, by, expected, arrange] of noteCases)
			test(`the turn-end note is told team tasks are given back only when they will be: ${name} → ${expected}`, async () => {
				const session = await import("../narrator-session");
				const note = spyOn(session, "decideOutlineTurnEndNote").mockResolvedValue(null);
				const restore = await arrange();
				try {
					await endOf([finished], { by });
					expect(note.mock.calls.at(-1)?.[1]?.givingBackTeamTasks).toBe(expected);
				} finally {
					restore();
					note.mockRestore();
				}
			});

		test("a person's decision on a permission marks the run of the session asking and of the one it shows on; an automatic one does not", async () => {
			const { pendingPermissions } = await import("../narrator-session-state");
			const { resolvePermission } = await import("../narrator-permission");
			const asking = active("contract-person-asking");
			const parent = active("contract-person-parent");
			activeNarrators.set(asking.narratorId, asking);
			activeNarrators.set(parent.narratorId, parent);
			const pend = (requestId: string) =>
				pendingPermissions.set(requestId, {
					narratorId: asking.narratorId,
					broadcastTargetId: parent.narratorId,
					toolName: "Bash",
					toolUseId: `${requestId}-use`,
					input: {},
					resolve: () => {},
					cleanup: () => {},
				} as never);
			try {
				pend("contract-person-auto");
				await resolvePermission("contract-person-auto", "allow", { decidedBy: "auto" }).catch(
					() => false,
				);
				expect(asking._runPersonActed).toBeUndefined();
				expect(parent._runPersonActed).toBeUndefined();
				pend("contract-person-user");
				await resolvePermission("contract-person-user", "allow", { userId: "principal-a" }).catch(
					() => false,
				);
				expect(asking._runPersonActed).toBe(true);
				expect(parent._runPersonActed).toBe(true);
			} finally {
				pendingPermissions.delete("contract-person-auto");
				pendingPermissions.delete("contract-person-user");
				activeNarrators.delete(asking.narratorId);
				activeNarrators.delete(parent.narratorId);
			}
		});
	});
});

describe("a session the Dynamic Spec import moved (outline P2 PR 12b2)", () => {
	/** One run of the primary session; what its pass's config says about a spec:// call. */
	async function onePass(moved: boolean) {
		const { invalidateTaskBackend } = await import("../task-source/backend");
		const { resetSpecImportStateCache, writeSpecImportState } =
			await import("../outline/spec-import/state");
		const { getOutlineSpecRejection } = await import("../../lib/agent/tool-executor");
		const enabled = settings.outline.enabled;
		const mode = settings.outline.specImport;
		settings.outline.enabled = true;
		settings.outline.specImport = "manual";
		db.update(narrators)
			.set({ taskBackend: "outline" })
			.where(eq(narrators.id, "contract-primary"))
			.run();
		invalidateTaskBackend();
		resetSpecImportStateCache();
		// Moved by the import (and told already).
		if (moved)
			await writeSpecImportState("contract-primary", {
				status: "imported",
				switchCount: 1,
				noticeSwitch: 1,
			});
		const read = { toolUseId: "r1", name: "Read", input: { file_path: "spec://tasks.json" } };
		const seen: Array<{ specImported?: boolean; output?: string }> = [];
		try {
			await fixture(profiles[0], [
				async (options) => {
					seen.push({
						specImported: options.config.specImported,
						output: getOutlineSpecRejection(read, options.config)?.output,
					});
					return { ...finished };
				},
			]).run();
		} finally {
			settings.outline.enabled = enabled;
			settings.outline.specImport = mode;
			invalidateTaskBackend();
			resetSpecImportStateCache();
		}
		return seen;
	}

	test("the pass's config of a moved session carries it: a spec:// call is told where the files went", async () => {
		const seen = await onePass(true);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.specImported).toBe(true);
		expect(seen[0]?.output).toContain("was moved into the outline");
	});

	test("a session created in the outline keeps the general hint", async () => {
		const seen = await onePass(false);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.specImported).toBe(false);
		expect(seen[0]?.output).toContain("spec:// is not available in this session");
	});
});

describe("subagent signed source projection", () => {
	function seed() {
		// cleanDb deletes fixture data, including the installation marker, but not shipped triggers.
		// Restore only that private fixture row so these tests exercise a trusted production guard.
		sqlite
			.query(
				"INSERT INTO model_history_revision_contracts (id, installed_version) VALUES ('model-history', ?)",
			)
			.run(MODEL_HISTORY_REVISION_CONTRACT);
		expect(readSqliteModelHistorySignature(sqlite, "contract-child").trusted).toBe(true);
		const now = new Date().toISOString();
		db.insert(narratorMessages)
			.values({
				id: "signed-subagent-history",
				narratorId: "contract-child",
				parentToolUseId: "origin-agent",
				role: "assistant",
				contentJson: [{ type: "text", text: "signed original" }],
				contentText: "signed original",
				createdAt: now,
			})
			.run();
		db.insert(narratorMessageRefs)
			.values({
				id: "signed-subagent-ref",
				narratorId: "contract-child",
				messageId: "signed-subagent-history",
				seq: 0,
			})
			.run();
	}
	test("retains trusted raw rows while clearing placement only in detached provider rows", async () => {
		seed();
		const build = adapter.buildHistory;
		let projected = false;
		spyOn(adapter, "buildHistory").mockImplementation(async (...args) => {
			const row = args[0].find((message) => message.id === "signed-subagent-history");
			expect(row?.parentToolUseId).toBeNull();
			projected = true;
			return build(...args);
		});
		const h = fixture(profiles[1], [finished]);
		expect((await h.run()).hasError).toBe(false);
		expect(projected).toBe(true);
		expect(h.calls).toHaveLength(1);
		expect(
			db
				.select()
				.from(narratorMessages)
				.where(eq(narratorMessages.id, "signed-subagent-history"))
				.get()?.parentToolUseId,
		).toBe("origin-agent");
	});
	test("a body edit during detached provider projection sends the loaded snapshot", async () => {
		seed();
		const build = adapter.buildHistory;
		let projected = false;
		spyOn(adapter, "buildHistory").mockImplementation(async (...args) => {
			expect(
				args[0].find((message) => message.id === "signed-subagent-history")?.parentToolUseId,
			).toBeNull();
			projected = true;
			db.update(narratorMessages)
				.set({ contentJson: [{ type: "text", text: "late body edit" }] })
				.where(eq(narratorMessages.id, "signed-subagent-history"))
				.run();
			return build(...args);
		});
		const h = fixture(profiles[1], [finished]);
		expect((await h.run()).hasError).toBe(false);
		expect(projected).toBe(true);
		expect(h.calls).toHaveLength(1);
	});
});

describe("native media input transitions follow the unified run control", () => {
	const refs: MediaRef[] = [
		{
			mediaId: "current-audio",
			filename: "voice.wav",
			mediaType: "audio/wav",
			size: 60,
			uploadNarratorId: "contract-parent",
		},
		{
			mediaId: "current-video",
			filename: "clip.webm",
			mediaType: "video/webm",
			size: 36,
			uploadNarratorId: "contract-parent",
		},
	];
	for (const rich of [false, true])
		test(`queued /new consumes the real mailbox and strips command layout (document=${rich})`, async () => {
			const { enqueueBufferedMessage, getBufferedMessages } = await import("../narrator-buffer");
			const { resumeNextBufferedMessage } = await import("../narrator-session");
			const source = active("contract-primary");
			const directory = mkdtempSync(join(tmpdir(), "nf-queued-new-media-"));
			setUploadsDirForTests(directory);
			const media = await Promise.all([
				saveUploadedMedia(
					"contract-parent",
					new File([new Uint8Array(wavBytes())], "voice.wav", { type: "audio/wav" }),
				),
				saveUploadedMedia(
					"contract-parent",
					new File([new Uint8Array(webmBytes([3, 4]))], "clip.webm", { type: "video/webm" }),
				),
			]);
			const completed = Promise.withResolvers<string>();
			const document = rich
				? {
						version: 1 as const,
						paragraphs: [{ children: [{ type: "text" as const, text: "/new hello" }] }],
						assets: [],
					}
				: undefined;
			const queued = await enqueueBufferedMessage(
				"contract-primary",
				"/new hello",
				undefined,
				undefined,
				"principal-a",
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				// An edited control command may retain this intent; /new must win.
				rich ? { controlCommand: true } : undefined,
				undefined,
				document,
				rich ? undefined : media,
			);
			expect(queued.ok).toBe(true);
			spyOn(executor, "executeAgentLoop").mockImplementation(async (options) => {
				expect(options.config.narratorId).not.toBe("contract-primary");
				expect(modelInputText(options)).toContain("hello");
				expect(modelInputText(options)).not.toContain("/new hello");
				if (!rich)
					for (const ref of media) {
						expect(JSON.stringify(options.history.rows)).toContain(ref.mediaId);
						expect(JSON.stringify(options.history.rows)).toContain(ref.uploadNarratorId as string);
					}
				completed.resolve(options.config.narratorId as string);
				return finished;
			});
			const sourceHistory = db
				.select()
				.from(narratorMessageRefs)
				.where(eq(narratorMessageRefs.narratorId, "contract-primary"))
				.all();
			await resumeNextBufferedMessage(source, "en");
			const id = await completed.promise;
			await getRunControl(id)?.terminal;
			await drainCommunicationWork();
			expect(
				db
					.select()
					.from(narratorMessageRefs)
					.where(eq(narratorMessageRefs.narratorId, "contract-primary"))
					.all(),
			).toEqual(sourceHistory);
			expect(await getBufferedMessages("contract-primary")).toHaveLength(0);
			expect(await getBufferedMessages(id)).toHaveLength(0);
			activeNarrators.delete(id);
			getExecutionOwner(id)?.release();
			setUploadsDirForTests(null);
			rmSync(directory, { recursive: true, force: true });
		});
	for (const initialMessage of ["", "independent task"]) {
		test(`promoted /new ${initialMessage || "(empty)"} creates independently while the source request stays in flight`, async () => {
			const { enqueueBufferedMessage, getBufferedMessagesAsync } =
				await import("../narrator-buffer");
			const { prepareIndependentQueuedNewCommand } = await import("../narrator-session");
			const { withNarratorStartAdmission } = await import("../narrator-session-state");
			const source = active("contract-primary");
			activeNarrators.set(source.narratorId, source);
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const calls: string[] = [];
			spyOn(executor, "executeAgentLoop").mockImplementation(async (options) => {
				const id = options.config.narratorId as string;
				calls.push(id);
				if (id === source.narratorId) {
					started.resolve();
					await release.promise;
					expect(source.abortController.signal.aborted).toBe(false);
				} else {
					expect(modelInputText(options)).toContain(initialMessage);
					expect(modelInputText(options)).not.toContain("/new");
				}
				return finished;
			});
			const handle = await startNarratorRun({
				narratorId: source.narratorId,
				active: source,
				locale: "en",
				text: "original task",
				principal: "principal-a",
			});
			await started.promise;
			// The low-level pass is scripted; reproduce the executor's working status.
			db.update(narrators)
				.set({ status: "working" })
				.where(eq(narrators.id, source.narratorId))
				.run();
			const owner = getExecutionOwner(source.narratorId);
			const control = getRunControl(source.narratorId);
			const history = db
				.select()
				.from(narratorMessageRefs)
				.where(eq(narratorMessageRefs.narratorId, source.narratorId))
				.all();
			try {
				const buffered = await enqueueBufferedMessage(
					source.narratorId,
					`/new ${initialMessage}`,
					undefined,
					undefined,
					"principal-b",
				);
				expect(buffered.ok).toBe(true);
				const dispatch = await withNarratorStartAdmission(source.narratorId, () =>
					prepareIndependentQueuedNewCommand(source.narratorId, buffered.id as string),
				);
				expect(dispatch).toBeDefined();
				const newId = await dispatch?.();
				expect(newId).toBeDefined();
				await getRunControl(newId as string)?.terminal;
				expect(calls).toEqual(
					initialMessage ? [source.narratorId, newId as string] : [source.narratorId],
				);
				expect(getExecutionOwner(source.narratorId)).toBe(owner);
				expect(getRunControl(source.narratorId)).toBe(control);
				expect(source.abortController.signal.aborted).toBe(false);
				expect(source._bufferSoftStop).not.toBe(true);
				expect(source._bufferGuidancePending).not.toBe(true);
				expect(source._currentUserId).toBe("principal-a");
				expect((await narratorService.getById(source.narratorId)).status).toBe("working");
				expect(
					db
						.select()
						.from(narratorMessageRefs)
						.where(eq(narratorMessageRefs.narratorId, source.narratorId))
						.all(),
				).toEqual(history);
				expect(await getBufferedMessagesAsync(source.narratorId)).toHaveLength(0);
				activeNarrators.delete(newId as string);
			} finally {
				release.resolve();
				await handle.terminal;
			}
		});
	}
	test("independent /new retries preserve attachments and reuse a created target and accepted first input", async () => {
		const buffer = await import("../narrator-buffer");
		const { prepareIndependentQueuedNewCommand } = await import("../narrator-session");
		const source = active("contract-primary");
		activeNarrators.set(source.narratorId, source);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const calls: string[] = [];
		spyOn(executor, "executeAgentLoop").mockImplementation(async (options) => {
			calls.push(options.config.narratorId as string);
			if (options.config.narratorId === source.narratorId) {
				started.resolve();
				await release.promise;
			} else {
				expect(modelInputText(options)).toContain("recover these notes");
			}
			return finished;
		});
		const handle = await startNarratorRun({
			narratorId: source.narratorId,
			active: source,
			locale: "en",
			text: "original task",
			principal: "principal-a",
		});
		await started.promise;
		const owner = getExecutionOwner(source.narratorId);
		const create = spyOn(narratorService, "create").mockRejectedValueOnce(
			new Error("model unavailable before creation"),
		);
		try {
			const queued = await buffer.enqueueBufferedMessage(
				source.narratorId,
				"/new recover these notes",
				undefined,
				undefined,
				"principal-b",
				undefined,
				[new File(["durable notes"], "retry-notes.txt")],
			);
			const initial = await prepareIndependentQueuedNewCommand(source.narratorId, queued.id);
			if (!initial) throw new Error("Missing independent dispatch");
			// Settle worker-backed rejection before matching; pending .rejects can
			// prevent Bun's test harness from pumping the worker response.
			const initialError = await initial().then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(String(initialError)).toContain("model unavailable before creation");
			const [failed] = await buffer.getBufferedMessagesAsync(source.narratorId);
			expect(failed).toMatchObject({ state: "failed", text: "/new recover these notes" });
			expect(await failed.textFiles?.[0].text()).toBe("durable notes");
			const targetId = failed._independentNewNarratorId;
			if (!targetId) throw new Error("Missing reserved target");
			const run = buffer.runIndependentBufferedCommand;
			spyOn(buffer, "runIndependentBufferedCommand").mockImplementationOnce(
				(id, mid, target, dispatch) =>
					run(id, mid, target, async (message) => {
						await dispatch(message);
						throw new Error("result lost after target input acceptance");
					}),
			);
			const retry = await prepareIndependentQueuedNewCommand(source.narratorId, queued.id, {
				retry: true,
			});
			if (!retry) throw new Error("Missing retry");
			const retryError = await retry().then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(String(retryError)).toContain("result lost after target input acceptance");
			await getRunControl(targetId)?.terminal;
			const [retained] = await buffer.getBufferedMessagesAsync(source.narratorId);
			expect(retained._independentNewNarratorId).toBe(targetId);
			expect(await retained.textFiles?.[0].text()).toBe("durable notes");
			const finish = await prepareIndependentQueuedNewCommand(source.narratorId, queued.id, {
				retry: true,
			});
			if (!finish) throw new Error("Missing recovery dispatch");
			expect(await finish()).toBe(targetId);
			expect(create).toHaveBeenCalledTimes(2); // one definite failure, one actual creation
			expect(calls).toEqual([source.narratorId, targetId]);
			const inputs = db
				.select({ id: narratorMessages.id })
				.from(narratorMessageRefs)
				.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
				.where(eq(narratorMessageRefs.narratorId, targetId))
				.all()
				.filter(({ id }) =>
					JSON.stringify(readTestMessageContent(sqlite, id)).includes("recover these notes"),
				);
			expect(inputs).toHaveLength(1);
			expect(JSON.stringify(readTestMessageContent(sqlite, inputs[0].id))).toContain(
				"retry-notes.txt",
			);
			expect(await buffer.getBufferedMessagesAsync(source.narratorId)).toHaveLength(0);
			expect(getExecutionOwner(source.narratorId)).toBe(owner);
			expect(source.abortController.signal.aborted).toBe(false);
			expect(source._currentUserId).toBe("principal-a");
			activeNarrators.delete(targetId);
		} finally {
			release.resolve();
			await handle.terminal;
		}
	});
	test("queued /new creation cannot delay the source's next queued input", async () => {
		const { enqueueBufferedMessage } = await import("../narrator-buffer");
		const release = Promise.withResolvers<void>();
		let timedOut = false;
		const create = narratorService.create;
		spyOn(narratorService, "create").mockImplementation(async (...args) => {
			await release.promise;
			return create(...args);
		});
		const h = fixture(profiles[0], [
			async () => {
				await enqueueBufferedMessage(
					"contract-primary",
					"/new",
					undefined,
					undefined,
					"principal-a",
				);
				await enqueueBufferedMessage(
					"contract-primary",
					"source followup",
					undefined,
					undefined,
					"principal-a",
				);
				return finished;
			},
			async (options) => {
				expect(modelInputText(options)).toContain("source followup");
				return finished;
			},
		]);
		// A guard releases a broken implementation so a failed assertion cannot strand the fixture.
		const guard = setTimeout(() => {
			timedOut = true;
			release.resolve();
		}, 3000);
		try {
			expect((await h.run()).hasError).toBe(false);
			expect(h.calls).toHaveLength(2);
			expect(timedOut).toBe(false);
		} finally {
			clearTimeout(guard);
			release.resolve();
			await drainCommunicationWork();
		}
	});
	for (const fault of ["notification", "create"] as const) {
		test(`queued /new ${fault} failure cannot fail or restart the source loop`, async () => {
			const buffer = await import("../narrator-buffer");
			const ws = await import("../../websocket/narrator-ws");
			let sourceHistory: (typeof narratorMessageRefs.$inferSelect)[] = [];
			const h = fixture(profiles[0], [
				async () => {
					sourceHistory = db
						.select()
						.from(narratorMessageRefs)
						.where(eq(narratorMessageRefs.narratorId, "contract-primary"))
						.all();
					const queued = await buffer.enqueueBufferedMessage("contract-primary", "/new");
					expect(queued.ok).toBe(true);
					return finished;
				},
			]);
			if (fault === "create") {
				spyOn(narratorService, "create").mockImplementation(async () => {
					expect(h.session.abortController.signal.aborted).toBe(false);
					throw new Error("scripted creation failure");
				});
			} else {
				const broadcast = ws.broadcastToNarrator;
				spyOn(ws, "broadcastToNarrator").mockImplementation((id, event) => {
					if (event.type === "queued_new_narrator_created") {
						expect(h.session.abortController.signal.aborted).toBe(false);
						throw new Error("scripted notification failure");
					}
					return broadcast(id, event);
				});
			}
			expect((await h.run()).hasError).toBe(false);
			await drainCommunicationWork();
			expect(h.calls).toHaveLength(1);
			expect((await narratorService.getById("contract-primary")).substatus).not.toContain("error");
			const remaining = await buffer.getBufferedMessagesAsync("contract-primary");
			expect(remaining).toHaveLength(fault === "create" ? 1 : 0);
			if (fault === "create") expect(remaining[0]).toMatchObject({ state: "failed", text: "/new" });
			expect(
				db
					.select()
					.from(narratorMessageRefs)
					.where(eq(narratorMessageRefs.narratorId, "contract-primary"))
					.all(),
			).toEqual(sourceHistory);
		});
	}
	for (const transition of ["permission-feedback", "workspace-replay"] as const) {
		test(`${transition}: committed input does not inherit current native refs`, async () => {
			const { pendingFeedback } = await import("../narrator-session-state");
			const nextText = `committed ${transition} input`;
			const h = fixture(profiles[0], [
				async (options) => {
					expect(options.media).toEqual(refs);
					if (transition === "permission-feedback")
						pendingFeedback.set("contract-primary", {
							toolUseId: "approved-tool",
							feedbackText: nextText,
							userId: "principal-a",
						});
					if (transition === "workspace-replay") h.session._workspacePassInvalidated = true;
					return finished;
				},
				async (options) => {
					expect(options.media).toBeUndefined();
					if (transition !== "workspace-replay")
						expect(modelInputText(options)).toContain(nextText);
					return finished;
				},
			]);
			expect((await h.run("unpersisted current input", refs)).hasError).toBe(false);
			expect(h.calls).toHaveLength(2);
		});
	}
	for (const profile of profiles)
		test(`${profile.kind}: startNarratorRun forwards refs into its owned pass`, async () => {
			const id = profile.kind === "primary" ? "contract-primary" : "contract-child";
			const session = active(id);
			activeNarrators.set(id, session);
			const execute = spyOn(executor, "executeAgentLoop").mockImplementation(async (options) => {
				expect(options.media).toEqual(refs);
				expect(getExecutionOwner(id)).toBeDefined();
				expect(getRunControl(id)).toBeDefined();
				return finished;
			});
			const handle = await startNarratorRun({
				narratorId: id,
				locale: "en",
				text: "unpersisted native input",
				principal: "principal-a",
				media: refs,
				active: session,
			});
			expect(handle.started).toBe(true);
			expect((await handle.completion).hasError).toBe(false);
			expect(execute).toHaveBeenCalledTimes(1);
		});
	for (const profile of profiles)
		test(`${profile.kind}: pre-prompt Bash clears separate media without changing run ownership`, async () => {
			const service = await import("../narrator-service");
			const bash = spyOn(service, "handleBashCommand").mockResolvedValue({
				type: "bash",
				id: "native-media-bash",
				output: "committed Bash result",
				isError: false,
			});
			const h = fixture(profile, [
				async (options) => {
					expect(bash).toHaveBeenCalledTimes(1);
					expect(options.media).toBeUndefined();
					expect(getRunControl(h.session.narratorId)).toBe(h.runControl);
					return finished;
				},
			]);
			expect((await h.run("unpersisted current input", refs, "printf done")).hasError).toBe(false);
			expect(h.calls).toHaveLength(1);
		});
});

describe("real shared orchestrator profile contract", () => {
	for (const kind of ["references", "bash", "official-references"] as const) {
		test(`primary: spilled ${kind} survive materialization and start the next pass`, async () => {
			const oldHome = process.env.NARRAFORK_HOME;
			const home = mkdtempSync(join(tmpdir(), "nf-orchestrator-spill-"));
			process.env.NARRAFORK_HOME = home;
			const { settings: providerSettings } = await import("../../lib/settings");
			const originalAnthropic = providerSettings.anthropicProviders;
			try {
				const { enqueueBufferedMessage } = await import("../narrator-buffer");
				const service = await import("../narrator-service");
				const bash = spyOn(service, "handleBashCommand").mockResolvedValue({
					type: "bash",
					id: "fixture-bash",
					output: "fixture",
					isError: false,
				});
				const command = `printf '${"x".repeat(3 * 1024)}'`;
				const snapshot = {
					type: "file_reference" as const,
					reference: { id: "ref", deviceId: "local", path: "/saved.ts", label: "saved.ts" },
					snapshotText: "saved-content-".repeat(1024),
					snapshotHash: "hash",
					capturedAt: new Date().toISOString(),
				};
				const official = kind === "official-references";
				const references = kind !== "bash";
				if (official) {
					providerSettings.anthropicProviders = [
						{
							id: "contract-official",
							name: "Official",
							prefix: "contract-official",
							apiKey: "isolated-test-no-network",
							baseUrl: "https://example.invalid/v1",
							defaultModel: "claude-sonnet-4",
							officialApi: true,
						},
					];
					// A system injection lands after the adopted input, before the pass is built.
					const history = await import("../narrator-service");
					const load = history.narratorService.getModelHistorySinceLastCompact.bind(
						history.narratorService,
					);
					let loads = 0;
					spyOn(history.narratorService, "getModelHistorySinceLastCompact").mockImplementation(
						async (...args) => {
							if (++loads === 2) {
								const { deliverInjection } = await import("../narrator-injection");
								await deliverInjection("contract-primary", {
									content: "trailing system hint",
									source: "contract_hint",
								});
							}
							return load(...args);
						},
					);
				}
				let spillPath = "";
				let id = "";
				const h = fixture({ kind: "primary" }, [
					async () => {
						const accepted = await enqueueBufferedMessage(
							"contract-primary",
							"queued prompt",
							undefined,
							null,
							null,
							null,
							undefined,
							"back",
							kind === "bash" ? command : null,
							references ? [snapshot] : undefined,
						);
						expect(accepted.ok).toBe(true);
						id = accepted.id;
						const row = db
							.select()
							.from(narratorBufferedMessages)
							.where(eq(narratorBufferedMessages.id, id))
							.get();
						const metadata = JSON.parse(row?.metadataJson ?? "{}");
						spillPath = kind === "bash" ? metadata.bashCommandPath : metadata.fileReferencesPath;
						expect(existsSync(spillPath)).toBe(true);
						return { ...finished };
					},
					async (options) => {
						expect(existsSync(spillPath)).toBe(false);
						if (references) expect(modelInputText(options)).toContain(snapshot.snapshotText);
						if (official) {
							// Official provider: the snapshot reaches the model exactly once, in the
							// persisted input row; the trailing sys row is kept.
							expect(modelInputText(options).split(snapshot.snapshotText).length).toBe(2);
							// Official semantics: the trailing sys row stays a system message in history.
							expect(options.history.built).toEqual(
								expect.arrayContaining([
									expect.objectContaining({
										role: "system",
										content: expect.stringContaining("trailing system hint"),
									}),
								]),
							);
						}
						// The Bash double does not append a tool result, so history rebuilding
						// may recover the queued prompt as the trailing current user turn.
						return { ...finished };
					},
				]);
				if (official) {
					h.session.model = "contract-official:claude-sonnet-4";
					h.session.provider = "contract-official";
					db.update(narrators)
						.set({ model: "contract-official:claude-sonnet-4" })
						.where(eq(narrators.id, "contract-primary"))
						.run();
				}
				const result = await h.run();
				expect(result.hasError).toBe(false);
				expect(h.calls).toHaveLength(2);
				expect(
					db
						.select()
						.from(narratorBufferedMessages)
						.where(eq(narratorBufferedMessages.id, id))
						.get()?.state,
				).toBe("materialized");
				if (kind === "bash") {
					expect(bash).toHaveBeenCalledTimes(1);
					expect(bash.mock.calls[0][1]).toBe(command);
				} else expect(bash).not.toHaveBeenCalled();
			} finally {
				providerSettings.anthropicProviders = originalAnthropic;
				if (oldHome === undefined) delete process.env.NARRAFORK_HOME;
				else process.env.NARRAFORK_HOME = oldHome;
				rmSync(home, { recursive: true, force: true });
			}
		});
	}
	test("the run entry inherits runtime character hooks and excludes the legacy summary", async () => {
		const summary = "入口历史摘要😀";
		db.update(narrators)
			.set({ legacyContextSummary: summary, contextSummaryChars: 0 })
			.where(eq(narrators.id, "contract-child"))
			.run();
		writeNarratorContextBlobsSync(db, "contract-child", {
			systemPrompt: "actual entry custom policy",
		});
		let systemPrompt = "";
		backgroundOccupancyStore.refreshNarrator("contract-child");
		await backgroundOccupancyStore.flush();
		const pass = spyOn(executor, "executeAgentLoop").mockImplementation(async (options) => {
			systemPrompt = options.config.systemPrompt ?? "";
			expect(systemPrompt).toContain(summary);
			// A child with a controller and historical origin keeps its file-change segment.
			expect(options.config.executionSegmentId).toBeString();
			await options.config.onToolsCharacters?.(456);
			return finished;
		});
		const handle = await startNarratorRun({
			narratorId: "contract-child",
			locale: "en",
			text: "entry input",
			principal: null,
		});
		const result = await handle.terminal;
		expect(result.hasError).toBe(false);
		expect(pass).toHaveBeenCalledTimes(1);
		expect(
			db.select().from(narrators).where(eq(narrators.id, "contract-child")).get(),
		).toMatchObject({
			contextSystemChars: systemPrompt.length - summary.length,
			contextToolsChars: 456,
			contextSummaryChars: 0,
		});
	});

	for (const profile of profiles) {
		test(`${profile.kind}: clearing compact summary clears its character cache without changing history version`, async () => {
			const h = fixture(profile, [
				async (options) => {
					const before = db
						.select()
						.from(narrators)
						.where(eq(narrators.id, h.session.narratorId))
						.get();
					expect(before?.contextSummaryChars).toBe(6);
					const version = (id?: string) =>
						db
							.select({ v: messageVersionOf(narrators) })
							.from(narrators)
							.where(eq(narrators.id, id ?? ""))
							.get()?.v;
					const beforeVersion = version(before?.id);
					expect(options.hooks?.onClearCompactSummary).toBeFunction();
					await options.hooks?.onClearCompactSummary?.();
					const after = db
						.select()
						.from(narrators)
						.where(eq(narrators.id, h.session.narratorId))
						.get();
					expect(readNarratorContextBlobSync(db, h.session.narratorId)?.contextSummary).toBeNull();
					expect(after?.contextSummaryChars).toBe(0);
					expect(version(after?.id)).toBe(beforeVersion);
					return finished;
				},
			]);
			db.update(narrators)
				.set({ legacyContextSummary: "cached", contextSummaryChars: 6 })
				.where(eq(narrators.id, h.session.narratorId))
				.run();
			backgroundOccupancyStore.refreshNarrator(h.session.narratorId);
			await backgroundOccupancyStore.flush();
			expect((await h.run()).hasError).toBe(false);
		});

		test(`${profile.kind}: final prompt and bound tools character callback reach runtime cache`, async () => {
			const summary = "持久摘要😀";
			// The session's own stored base prompt, for either shape.
			writeNarratorContextBlobsSync(
				db,
				profile.kind === "primary" ? "contract-primary" : "contract-child",
				{ systemPrompt: "actual custom session prompt" },
			);
			const h = fixture(profile, [
				async (options) => {
					await options.config.onToolsCharacters?.(321);
					const row = db
						.select()
						.from(narrators)
						.where(eq(narrators.id, h.session.narratorId))
						.get();
					expect(row?.contextSystemChars).toBe(
						(options.config.systemPrompt?.length ?? 0) - summary.length,
					);
					expect(row?.contextToolsChars).toBe(321);
					return finished;
				},
			]);
			db.update(narrators)
				.set({ legacyContextSummary: summary, contextSummaryChars: 0 })
				.where(eq(narrators.id, h.session.narratorId))
				.run();
			backgroundOccupancyStore.refreshNarrator(h.session.narratorId);
			await backgroundOccupancyStore.flush();
			expect((await h.run()).hasError).toBe(false);
		});

		test(`${profile.kind}: production detached callback persists after the loop has returned`, async () => {
			const h = fixture(profile, [finished]);
			await h.run();
			const callback = h.calls[0].config.onDetachedToolResult;
			expect(callback).toBeFunction();
			if (!callback) throw new Error("Missing production detached callback");
			const narratorId = h.session.narratorId;
			const now = new Date().toISOString();
			await db.insert(narratorMessages).values({
				id: "detached-message",
				narratorId,
				role: "assistant",
				parentToolUseId: profile.kind === "subagent" ? profile.parentToolUseId : null,
				contentJson: [{ type: "tool_use", id: "detached-call", name: "Write", input: {} }],
				createdAt: now,
			});
			await db.insert(narratorMessageRefs).values({
				id: "detached-ref",
				narratorId,
				messageId: "detached-message",
				seq: 100,
			});
			await db.insert(narratorToolCalls).values({
				id: "detached-row",
				narratorId,
				messageId: "detached-message",
				toolUseId: "detached-call",
				toolName: "Write",
				inputJson: {},
				executionAttempt: 1,
				executionIdentityVersion: 1,
				status: "fail",
				errorMessage: "Narrator interrupted by user",
				createdAt: now,
			});
			await callback({
				type: "tool_result",
				toolUseId: "detached-call",
				toolName: "Write",
				toolCallBinding: { toolCallId: "detached-row", attempt: 1 },
				output: "actual post-abort output",
				isError: false,
			});
			expect(
				decodeRelationalToolOutputs(
					await db.query.narratorToolCalls.findFirst({
						where: eq(narratorToolCalls.id, "detached-row"),
						...toolCallRowQueryOptions(),
					}),
				),
			).toMatchObject({
				status: "success",
				errorMessage: null,
				outputJson: "actual post-abort output",
			});
		});

		test(`${profile.kind}: one completed pass retains model input and profile event identity`, async () => {
			const h = fixture(profile, [finished]);
			const result = await h.run();
			expect(result).toMatchObject({ started: true, finalText: "finished", hasError: false });
			expect(h.calls).toHaveLength(1);
			expect(h.calls[0].userText).toBe('<sender kind="system" />\nsame input');
			expect(h.calls[0].config.model).toBe(MODEL);
			expect(h.calls[0].eventContext).toMatchObject({
				narratorId: h.session.narratorId,
				broadcastTargetId: h.session.narratorId,
			});
		});

		for (const recoveredText of ["recovered", ""]) {
			test(`${profile.kind}: admitted replay clears an earlier pass failure${recoveredText ? "" : " even without new text"}`, async () => {
				const diagnostics = {
					schema: "narrafork.error-diagnostics.v1" as const,
					apiRequestId: "failed-before-workspace-replay",
				};
				const h = fixture(profile, [
					async (options) => {
						await options.hooks?.onErrorCleanup?.("upstream request body timed out", diagnostics);
						// The existing workspace boundary authorizes a fresh pass, not a new run.
						h.session._workspacePassInvalidated = true;
						return { ...finished, hasError: true, finalText: "upstream request body timed out" };
					},
					{ ...finished, finalText: recoveredText },
				]);
				const result = await h.run();
				expect(h.calls).toHaveLength(2);
				expect(result).toMatchObject({ started: true, hasError: false, allowInboxWake: true });
				expect(result.terminalStatus).toBeUndefined();
				expect(result.finalText).not.toContain("timed out");
				const row = db.select().from(narrators).where(eq(narrators.id, h.session.narratorId)).get();
				expect(row?.lastStopReason).toBe("normal");
				expect(row?.errorMessage).toBeNull();
				expect(JSON.parse(row?.substatus ?? "[]")).not.toContain("error");
			});
		}

		test(`${profile.kind}: recovery cannot overwrite an archive admitted before its status write`, async () => {
			let failed = false;
			let archived = false;
			const updateStatus = narratorService.updateStatus.bind(narratorService);
			const h = fixture(profile, [
				async (options) => {
					await options.hooks?.onErrorCleanup?.("failure before archive");
					failed = true;
					h.session._workspacePassInvalidated = true;
					return { ...finished, hasError: true, finalText: "failure before archive" };
				},
				finished,
			]);
			spyOn(narratorService, "updateStatus").mockImplementation(async (id, status, options) => {
				if (id === h.session.narratorId && failed && status === "working" && !options?.substatus) {
					archived = true;
					// Land the archive immediately before the real guarded write. The check
					// outside updateStatus cannot prevent this race on its own.
					db.update(narrators)
						.set({ status: "archived", archivedWithNarratorId: "contract-parent" })
						.where(eq(narrators.id, id))
						.run();
					h.session.alive = false;
					h.session.abortController.abort("archived");
				}
				return updateStatus(id, status, options);
			});
			const result = await h.run();
			expect(archived).toBe(true);
			expect(h.calls).toHaveLength(1);
			expect(result).toMatchObject({ aborted: true, allowInboxWake: false });
			expect(
				db.select().from(narrators).where(eq(narrators.id, h.session.narratorId)).get(),
			).toMatchObject({ status: "archived", archivedWithNarratorId: "contract-parent" });
		});

		test(`${profile.kind}: a failed replay retains only its own failure and stops`, async () => {
			const diagnostics = {
				schema: "narrafork.error-diagnostics.v1" as const,
				apiRequestId: "latest-failure-request",
			};
			const h = fixture(profile, [
				async (options) => {
					await options.hooks?.onErrorCleanup?.("earlier failure", {
						...diagnostics,
						apiRequestId: "earlier-failure-request",
					});
					h.session._workspacePassInvalidated = true;
					return { ...finished, hasError: true, finalText: "earlier failure" };
				},
				// Not all executor failures emit an error event. The returned failure must
				// still be classified, rather than hidden behind the earlier cleanup latch.
				{
					...finished,
					hasError: true,
					completedNaturally: false,
					finalText: "latest failure",
					errorCode: "LATEST_FAILURE",
					errorDiagnostics: diagnostics,
				},
			]);
			const result = await h.run();
			expect(h.calls).toHaveLength(2);
			expect(result).toMatchObject({
				hasError: true,
				allowInboxWake: false,
				finalText: "latest failure",
				terminalStatus: {
					substatus: ["error"],
					errorMessage: "latest failure",
					errorCode: "LATEST_FAILURE",
					diagnostics,
				},
			});
			expect(
				db.select().from(narrators).where(eq(narrators.id, h.session.narratorId)).get(),
			).toMatchObject({ lastStopReason: "error", errorMessage: "latest failure" });
		});

		test(`${profile.kind}: a terminal cleanup error without an admitted replay remains stopped`, async () => {
			const h = fixture(profile, [
				async (options) => {
					await options.hooks?.onErrorCleanup?.("unrecoverable provider failure");
					return {
						...finished,
						hasError: true,
						completedNaturally: false,
						finalText: "unrecoverable provider failure",
					};
				},
			]);
			const result = await h.run();
			expect(h.calls).toHaveLength(1);
			expect(result).toMatchObject({
				hasError: true,
				allowInboxWake: false,
				terminalStatus: { substatus: ["error"], errorMessage: "unrecoverable provider failure" },
			});
			expect(
				db.select().from(narrators).where(eq(narrators.id, h.session.narratorId)).get(),
			).toMatchObject({ lastStopReason: "error", errorMessage: "unrecoverable provider failure" });
		});

		test(`${profile.kind}: payment-required result fails the run without another model pass`, async () => {
			const ws = await import("../../websocket/narrator-ws");
			const broadcast = spyOn(ws, "broadcastToNarrator").mockImplementation(() => {});
			const h = fixture(profile, [
				{
					...finished,
					completedNaturally: false,
					paymentRequired: { message: "fixture balance exhausted", resumeAction: "retry" },
				},
			]);
			const localEvents: unknown[] = [];
			h.session.events.on("event", (event) => localEvents.push(event));
			const result = await h.run();
			expect(result).toMatchObject({ started: true, hasError: true });
			expect(h.calls).toHaveLength(1);
			expect(result.lastPass?.paymentRequired?.message).toBe("fixture balance exhausted");
			// Payment errors belong to this session, never its controller.
			expect(localEvents).toContainEqual({
				type: "payment_required",
				data: result.lastPass?.paymentRequired,
			});
			expect(
				broadcast.mock.calls.filter(
					([id, event]) => id !== h.session.narratorId && event.type === "payment_required",
				),
			).toHaveLength(0);
			broadcast.mockRestore();
		});

		test(`${profile.kind}: exhausted stateless provider retry cannot multiply into outer model calls`, async () => {
			const diagnostics = {
				schema: "narrafork.error-diagnostics.v1" as const,
				recordingRequestId: "exhausted-attempt",
				apiRequestId: "exhausted-row",
				requestId: "upstream-exhausted",
			};
			const h = fixture(profile, [
				{
					...finished,
					completedNaturally: false,
					retryableError: "fixture exhausted provider retries",
					retryableDiagnostics: diagnostics,
				},
			]);
			const result = await h.run();
			expect(result).toMatchObject({ started: true, hasError: true });
			expect(h.calls).toHaveLength(1);
			expect(result.lastPass?.retryableError).toBe("fixture exhausted provider retries");
			const rows = db
				.select()
				.from(narratorMessages)
				.where(eq(narratorMessages.narratorId, h.session.narratorId))
				.all();
			const error = rows.find((row) => row.contentText?.startsWith("[Error]"));
			expect(readTestMessageContent(sqlite, error?.id ?? "")).toEqual([
				{ type: "error", message: "fixture exhausted provider retries", diagnostics },
			]);
		});

		test(`${profile.kind}: resumable continuation exhaustion persists the last failure's exact request`, async () => {
			const attempts = Array.from({ length: 4 }, (_, index) => ({
				...finished,
				completedNaturally: false,
				interrupted: true,
				interruptedReason: "resumable_error" as const,
				interruptionError: `upstream failure ${index}`,
				interruptionDiagnostics: {
					schema: "narrafork.error-diagnostics.v1" as const,
					recordingRequestId: `resume-attempt-${index}`,
					apiRequestId: `resume-row-${index}`,
					requestId: `upstream-resume-${index}`,
				},
			}));
			const h = fixture(profile, attempts);
			const result = await h.run();
			expect(result).toMatchObject({ hasError: true, finalText: "upstream failure 3" });
			expect(h.calls).toHaveLength(4);
			const rows = db
				.select()
				.from(narratorMessages)
				.where(eq(narratorMessages.narratorId, h.session.narratorId))
				.all();
			const error = rows.find((row) => row.contentText?.startsWith("[Error]"));
			expect(readTestMessageContent(sqlite, error?.id ?? "")).toEqual([
				{
					type: "error",
					message: "upstream failure 3",
					diagnostics: attempts[3].interruptionDiagnostics,
				},
			]);
		});

		for (const naturallyDone of [true, false]) {
			test(`${profile.kind}: late compact ${naturallyDone ? "does not restart natural completion" : "replays interrupted history exactly once"}`, async () => {
				const { markActiveHistoryCompactPending, hasPendingHistoryCompact } =
					await import("../narrator-session-state");
				const h = fixture(profile, [
					async (options) => {
						expect(markActiveHistoryCompactPending(options.config.narratorId, 2)).toBe(true);
						return { ...finished, completedNaturally: naturallyDone };
					},
					finished,
				]);
				const result = await h.run();
				expect(result.hasError).toBe(false);
				expect(h.calls).toHaveLength(naturallyDone ? 1 : 2);
				if (!naturallyDone) {
					expect(h.calls[1].userText).toBe("");
					expect(hasPendingHistoryCompact(h.session.narratorId)).toBe(false);
				}
			});
		}

		test(`${profile.kind}: interrupted continuation rebuilds history and takes exactly one extra pass`, async () => {
			const h = fixture(profile, [
				{
					...finished,
					completedNaturally: false,
					interrupted: true,
					interruptedReason: "completion_limit",
				},
				finished,
			]);
			const result = await h.run();
			expect(result.hasError).toBe(false);
			expect(h.calls).toHaveLength(2);
			const rows = db
				.select()
				.from(narratorMessages)
				.where(eq(narratorMessages.narratorId, h.session.narratorId))
				.all();
			// An epoch marker may precede the continuation; assert the actual prompt row.
			const prompts = rows.filter((row) => row.role === "user");
			expect(prompts).toHaveLength(1);
			expect(prompts[0].origin).toBe("system");
			const content = prompts[0].contentText;
			if (!content) throw new Error("Continuation must persist nonempty prompt text");
			expect(JSON.stringify(h.calls[1].history)).toContain(content);
			expect(h.calls[1].config.model).toBe(h.calls[0].config.model);
			expect(getExecutionOwner(h.session.narratorId)).toBe(h.owner);
		});

		test(`${profile.kind}: pure tool replay does not fabricate a continuation user message`, async () => {
			const h = fixture(profile, [
				async (options) => {
					const narratorId = options.config.narratorId;
					const now = new Date().toISOString();
					db.insert(narratorMessages)
						.values({
							id: "replay-message",
							narratorId,
							role: "assistant",
							contentJson: [{ type: "tool_use", id: "read-replay", name: "Read", input: {} }],
							createdAt: now,
						})
						.run();
					db.insert(narratorMessageRefs)
						.values({ id: "replay-ref", narratorId, messageId: "replay-message", seq: 1 })
						.run();
					insertToolCalls(db, {
						id: "replay-tool",
						narratorId,
						messageId: "replay-message",
						toolUseId: "read-replay",
						toolName: "Read",
						status: "success",
						executionIdentityVersion: 1,
						executionAttempt: 2,
						outputJson: "persisted replay output",
						createdAt: now,
					});
					return {
						...finished,
						completedNaturally: false,
						interrupted: true,
						shouldReplayInterruptedToolResultTurn: true,
					};
				},
				finished,
			]);
			const result = await h.run();
			expect(result.hasError).toBe(false);
			expect(h.calls.map((call) => call.userText)).toEqual([
				'<sender kind="system" />\nsame input',
				"",
			]);
			expect(
				db.select().from(narratorMessages).where(eq(narratorMessages.role, "user")).all(),
			).toEqual([]);
			// The replayed request is the history, which ends with the persisted result.
			expect(h.calls[1].startedWithToolResults).toBe(true);
			expect(h.calls[1].history.built?.at(-1)).toEqual({
				toolUseId: "read-replay",
				output: "persisted replay output",
			});
		});

		test(`${profile.kind}: an old automatic agent result never enters the model at a tool boundary`, async () => {
			const h = fixture(profile, [
				async (options) => {
					const store = createPublicationOutbox(db);
					const run = {
						producerKind: "agent" as const,
						taskId: "contract-parent",
						recipientId: h.session.narratorId,
						logicalRunId: "after-tools-run",
					};
					// Completion notices project the immutable result snapshot, not the
					// intent's scheduling summary. Seed the same pointer a real producer uses.
					db.insert(narratorMessages)
						.values({
							id: "after-tools-result",
							narratorId: "contract-parent",
							role: "assistant",
							contentJson: [{ type: "text", text: "after-tools ready" }],
							contentText: "after-tools ready",
							createdAt: new Date().toISOString(),
						})
						.run();
					store.reserveRunSlots(run);
					store.commitIntent({
						...run,
						eventKind: "completed",
						summary: "after-tools ready",
						resultRef: "message-original:after-tools-result",
					});
					store.transferNext(h.session.narratorId, "agent");
					const injection = await options.config.getAfterToolsInjections?.();
					expect(typeof injection).toBe("object");
					if (!injection || typeof injection === "string")
						throw new Error("Missing adoption packet");
					expect(injection.text).not.toContain("after-tools ready");
					expect(db.select().from(narratorBufferedMessages).all()).toEqual([
						expect.objectContaining({ state: "cancelled", text: "" }),
					]);
					return finished;
				},
			]);
			expect((await h.run()).hasError).toBe(false);
			expect(h.calls).toHaveLength(1);
		});
	}

	for (const scenario of [
		{ name: "feedback soft-stop", recipient: "principal-a", softStop: true },
		{ name: "different principal", recipient: "principal-b", softStop: false },
	]) {
		test(`child ${scenario.name} stays queued until the next pass adopts its exact user`, async () => {
			const order: string[] = [];
			const feedback = `${scenario.name} input`;
			const h = fixture(profiles[1], [
				async (options) => {
					expect(options.config.userId).toBe("principal-a");
					const accepted = await acceptUserMessage("contract-child", feedback, {
						userId: scenario.recipient,
						queueMode: scenario.softStop ? "tool" : "turn",
						queueOnly: true,
					});
					if (!accepted.buffered) throw new Error("expected queued input");
					order.push("queued");
					if (scenario.softStop) expect(await options.config.shouldYieldToInput?.()).toBe(true);
					const injection = await options.config.getAfterToolsInjections?.();
					const text = typeof injection === "string" ? injection : injection?.text;
					expect(text ?? "").not.toContain(feedback);
					expect(
						db
							.select()
							.from(narratorBufferedMessages)
							.where(eq(narratorBufferedMessages.id, accepted.id))
							.get()?.state,
					).toBe("queued");
					order.push("old-pass-stopped");
					return { ...finished, completedNaturally: false, hadToolUses: true };
				},
				async (options) => {
					expect(options.config.userId).toBe(scenario.recipient);
					expect(modelInputText(options)).toContain(feedback);
					order.push("feedback-before-next-tool");
					const message = db
						.select()
						.from(narratorMessages)
						.where(eq(narratorMessages.contentText, feedback))
						.get();
					expect(message).toMatchObject({
						createdBy: scenario.recipient,
						parentToolUseId: null,
					});
					return finished;
				},
			]);
			h.session._currentUserId = "principal-a";
			expect((await h.run()).hasError).toBe(false);
			expect(h.calls).toHaveLength(2);
			expect(order).toEqual(["queued", "old-pass-stopped", "feedback-before-next-tool"]);
		});
	}

	test("same-principal child Send input can adopt after tools in its own transcript and no new pass", async () => {
		const ws = await import("../../websocket/narrator-ws");
		const broadcast = spyOn(ws, "broadcastToNarrator").mockImplementation(() => {});
		const text = "same principal after-tools input";
		const { ensureCommunicationNodeTx } = await import("./runtime-communication-fixtures");
		db.transaction((tx) => {
			ensureCommunicationNodeTx(tx, "contract-parent", null);
			ensureCommunicationNodeTx(tx, "contract-child", "contract-parent");
			tx.update(narrators)
				.set({ ownerUserId: "principal-a" })
				.where(eq(narrators.id, "contract-parent"))
				.run();
			tx.update(narrators)
				.set({ aclRootNarratorId: "contract-parent" })
				.where(eq(narrators.id, "contract-child"))
				.run();
		});
		const h = fixture(profiles[1], [
			async (options) => {
				// Direct human input has an explicit queue mode and restarts a pass.
				// The in-pass conversational path is a receipted parent Send delivery.
				const now = new Date().toISOString();
				db.insert(narratorMessages)
					.values({
						id: "after-tools-send",
						narratorId: "contract-parent",
						role: "assistant",
						contentJson: [],
						createdAt: now,
					})
					.run();
				db.insert(narratorToolCalls)
					.values({
						id: "after-tools-send-call",
						narratorId: "contract-parent",
						messageId: "after-tools-send",
						toolUseId: "after-tools-send-use",
						toolName: "Send",
						status: "running",
						executionAttempt: 1,
						executionIdentityVersion: 1,
						createdAt: now,
					})
					.run();
				const delivery = createAgentMessageDelivery(
					"contract-child",
					{
						id: "contract-parent",
						title: "Parent",
						label: "parent",
						type: "primary",
						isParent: true,
					},
					"after-tools-send-use",
					text,
					{ toolCallId: "after-tools-send-call", attempt: 1 },
				);
				const accepted = (await enqueueInboxAgent(delivery, text, { createdBy: "principal-a" }))
					.delivery;
				expect(await options.config.shouldYieldToInput?.()).toBe(false);
				const packet = await options.config.getAfterToolsInjections?.();
				if (!packet || typeof packet === "string") throw new Error("Missing after-tools packet");
				expect(packet.text).toContain(text);
				const row = db
					.select()
					.from(narratorBufferedMessages)
					.where(eq(narratorBufferedMessages.id, accepted.id))
					.get();
				expect(row).toMatchObject({ state: "materialized", adoptedAt: null });
				const message = db
					.select()
					.from(narratorMessages)
					.where(eq(narratorMessages.id, row?.recipientMessageId ?? ""))
					.get();
				// Send preserves its author and creates a row only in the recipient’s transcript.
				expect(message?.contentText).toContain(text);
				expect(message?.parentToolUseId).toBeNull();
				const projected = broadcast.mock.calls.filter(
					([, event]) =>
						(event.type === "message" || event.type === "user_message") &&
						typeof event.message === "object" &&
						event.message !== null &&
						"id" in event.message &&
						event.message.id === message?.id,
				);
				expect(projected.map(([id]) => id)).toEqual(["contract-child"]);
				await packet.onConsumed?.();
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(
					db
						.select()
						.from(narratorBufferedMessages)
						.where(eq(narratorBufferedMessages.id, accepted.id))
						.get()?.adoptedAt,
				).toBeString();
				return finished;
			},
		]);
		h.session._currentUserId = "principal-a";
		expect((await h.run()).hasError).toBe(false);
		expect(h.calls).toHaveLength(1);
	});

	test("missing custom child definition retains readonly fallback in the real pass policy", async () => {
		const { toolRegistry } = await import("../../lib/agent/tool-registry");
		// A custom template missing at creation compiles fail-closed.
		db.update(narrators)
			.set({
				variant: "subagent:custom-missing-definition",
				traits: withRuntimePolicyTrait(
					[],
					await compileDelegationCeiling("custom-missing-definition"),
				),
			})
			.where(eq(narrators.id, "contract-child"))
			.run();
		const h = fixture(profiles[1], [finished]);
		expect((await h.run()).hasError).toBe(false);
		const read = toolRegistry.get("Read");
		const write = toolRegistry.get("Write");
		if (!read || !write) throw new Error("Core tools must be registered");
		expect(h.calls[0].config.toolFilter?.(read)).toBe(true);
		expect(h.calls[0].config.toolFilter?.(write)).toBe(false);
	});

	test("plan decision tools go only to sessions that can submit a plan, and leave without a notice", async () => {
		const setDeny = (deny: "planApproval"[]) =>
			db
				.update(narrators)
				.set({
					traits: withRuntimePolicyTrait([], {
						version: 1,
						delegationDepth: 1,
						tools: ["Read"],
						deny,
					}),
				})
				.where(eq(narrators.id, "contract-child"))
				.run();
		const { narratorStore } = await import("../narrator-store");
		const notice = spyOn(narratorStore, "appendToolChange");
		// A child whose epoch was declared while the tools were still handed to everyone.
		setDeny([]);
		const h = fixture(profiles[1], [
			async ({ config }) => {
				if (!config.rebuildRequestHistory) throw new Error("Missing prefix refresh");
				const names = (candidates = config.toolCandidates) =>
					(candidates ?? []).map((tool) => tool.name);
				const epoch = config.toolLoading?.epochMarkerId;
				for (const name of PLAN_DECISION_TOOLS) expect(names()).toContain(name);
				setDeny(["planApproval"]);
				const next = await config.rebuildRequestHistory();
				for (const name of PLAN_DECISION_TOOLS)
					expect(names(next.toolCandidates)).not.toContain(name);
				expect(names(next.toolCandidates)).toContain("DangerConfirm");
				expect(next.toolLoading?.epochMarkerId).toBe(epoch);
				return finished;
			},
		]);
		expect((await h.run()).hasError).toBe(false);
		expect(notice).not.toHaveBeenCalled();
	});

	test.each(["replace_tools", "custom_injection"] as const)(
		"%s: the same pass gains and loses delegated tools without /load",
		async (strategy) => {
			const setTools = (write: boolean) => {
				const traits = withRuntimePolicyTrait([], {
					version: 1,
					delegationDepth: 1,
					tools: write ? ["Read", "Write", "Agent", "Terminal", "Browser"] : ["Read"],
					deny: write ? [] : ["spawnAgent"],
					readOnly: !write,
					readOnlyGitShell: !write,
				});
				db.update(narrators).set({ traits }).where(eq(narrators.id, "contract-child")).run();
			};
			setTools(false);
			const h = fixture(profiles[1], [
				async ({ config }) => {
					if (!config.rebuildRequestHistory) throw new Error("Missing prefix refresh");
					const names = ["Agent", "Terminal", "Browser", "Write"];
					expect(config.toolLoading?.strategy).toBe(strategy);
					for (const name of names) expect(config.toolLoading?.current.has(name)).toBe(false);
					setTools(true);
					const granted = await config.rebuildRequestHistory();
					expect(config.reviewReadOnlyBash).toBe(false);
					expect(config.runtimePolicy?.capabilities.spawnAgent).toBe(true);
					for (const name of names) {
						expect(granted.toolLoading?.current.has(name)).toBe(true);
						expect(
							strategy === "replace_tools"
								? granted.toolLoading?.baseToolNames
								: granted.toolLoading?.loaded,
						).toContain(name);
					}
					setTools(false);
					const narrowed = await config.rebuildRequestHistory();
					expect(config.reviewReadOnlyBash).toBe(true);
					expect(config.runtimePolicy?.capabilities.spawnAgent).toBe(false);
					// Revocation updates availability, not already published schemas.
					expect(narrowed.toolLoading?.epochMarkerId).toBe(granted.toolLoading?.epochMarkerId);
					for (const name of names) {
						expect(narrowed.toolLoading?.current.has(name)).toBe(false);
						expect(narrowed.toolCandidates?.some((tool) => tool.name === name)).toBe(false);
					}
					return finished;
				},
			]);
			if (strategy === "custom_injection")
				adapter.toolLoadingTarget = () => ({ protocol: "completions-compatible" });
			try {
				expect((await h.run()).hasError).toBe(false);
				expect(h.calls).toHaveLength(1);
			} finally {
				delete adapter.toolLoadingTarget;
			}
		},
	);

	test("explicit capability ceiling does not hide auto or resident MCP tools", async () => {
		const { toolRegistry } = await import("../../lib/agent/tool-registry");
		const original = settings.mcpServers;
		const tools = (["auto", "resident"] as const).map((mode) => ({
			name: `mcp__ceiling_${mode}__read`,
			description: mode,
			parameters: {} as never,
			metadata: { mcpServerId: `ceiling-${mode}`, mcpToolName: "read" },
			execute: async () => ({ output: "ok" }),
		}));
		try {
			settings.mcpServers = (["auto", "resident"] as const).map((mode) => ({
				id: `ceiling-${mode}`,
				name: mode,
				mode,
				enabled: true,
				transport: "stdio",
				command: "unused",
			}));
			for (const tool of tools) toolRegistry.register(tool);
			const h = fixture(profiles[1], [finished]);
			expect((await h.run()).hasError).toBe(false);
			for (const tool of tools) expect(h.calls[0].config.toolFilter?.(tool)).toBe(true);
		} finally {
			settings.mcpServers = original;
			for (const tool of tools) toolRegistry.unregister(tool.name);
		}
	});

	test("child stream reaches only its own audience even with a historical mount", async () => {
		const ws = await import("../../websocket/narrator-ws");
		const { processEvent } = await import("../narrator-event-handler");
		const broadcast = spyOn(ws, "broadcastToNarrator").mockImplementation(() => {});
		const h = fixture(profiles[1], [
			async (options) => {
				await processEvent(
					{
						type: "stream_text",
						blockRevision: 1,
						blockTextOffset: 0,
						blockId: "text-2",
						text: "child output",
					},
					options.eventContext,
					options.hooks,
				);
				return finished;
			},
		]);
		expect((await h.run()).hasError).toBe(false);
		const stream = broadcast.mock.calls.filter(([, message]) => message.type === "stream_event");
		expect(stream).toHaveLength(1);
		expect(stream[0][0]).toBe("contract-child");
		expect(stream[0][1]).toMatchObject({ event: { delta: { text: "child output" } } });
		expect(JSON.stringify(stream[0][1])).not.toContain("subagentToolUseId");
	});

	test("child doing Spec work exhausts the real per-run continuation budget without changing task status", async () => {
		const { writeSpecFile, readSpecFile } = await import("../spec-vfs-service");
		const { resolveNarratorRuntimePolicy } = await import("../trait-layer-service");
		const MAX_SUBAGENT_CONTINUATION_PASSES = (await resolveNarratorRuntimePolicy("contract-child"))
			.continuation.maxPasses;
		if (MAX_SUBAGENT_CONTINUATION_PASSES === null)
			throw new Error("Expected a compiled delegation budget");
		await db
			.update(narrators)
			.set({ autoContinuationOverride: "always" })
			.where(eq(narrators.id, "contract-child"));
		await writeSpecFile(
			"contract-child",
			"spec://tasks.json",
			JSON.stringify({ tasks: [{ text: "finite fixture work", status: "doing" }] }),
		);
		const h = fixture(
			profiles[1],
			Array.from({ length: MAX_SUBAGENT_CONTINUATION_PASSES + 1 }, () => ({
				...finished,
				hadToolUses: true,
			})),
		);
		const result = await h.run();
		expect(result.hasError).toBe(false);
		expect(h.calls).toHaveLength(MAX_SUBAGENT_CONTINUATION_PASSES + 1);
		expect(result.finalText).toBe("finished");
		expect((await readSpecFile("contract-child", "spec://tasks.json"))?.content).toContain(
			'"doing"',
		);
	});

	for (const profile of profiles) {
		test(`${profile.kind}: Stop ends the current run`, async () => {
			const h = fixture(profile, [
				async () => {
					expect(await controlRun(h.session.narratorId, { kind: "stop" })).toBe(true);
					return { ...finished, aborted: true, completedNaturally: false };
				},
			]);
			const result = await h.run();
			expect(result.aborted).toBe(true);
			expect(h.calls).toHaveLength(1);
			expect(h.runControl.cancel.signal.aborted).toBe(true);
		});

		test(`${profile.kind}: interrupt input cancels current IO and is adopted in the same run`, async () => {
			const h = fixture(profile, [
				async (options) => {
					const { acceptUserMessage } = await import("../narrator-session");
					const accepted = await acceptUserMessage(h.session.narratorId, "urgent input", {
						queueMode: "interrupt",
					});
					expect(accepted.buffered).toBe(true);
					// The current provider request / tool IO is cancelled…
					expect(options.config.urgentGuidanceSignal?.aborted).toBe(true);
					// …but not the turn, the run or its caller, and no user interrupt is recorded.
					expect(options.config.signal.aborted).toBe(false);
					expect(h.runControl.cancel.signal.aborted).toBe(false);
					return { ...finished, completedNaturally: false, hadToolUses: true };
				},
				async (options) => {
					expect(modelInputText(options)).toContain("urgent input");
					// Each pass gets a fresh urgent channel.
					expect(options.config.urgentGuidanceSignal?.aborted).toBe(false);
					return finished;
				},
			]);
			const result = await h.run();
			expect(result.hasError).toBe(false);
			expect(result.aborted).toBeFalsy();
			expect(h.calls).toHaveLength(2);
			expect(getExecutionOwner(h.session.narratorId)).toBe(h.owner);
			expect(
				db
					.select({ reason: narrators.lastStopReason })
					.from(narrators)
					.where(eq(narrators.id, h.session.narratorId))
					.get()?.reason,
			).not.toBe("user_interrupt");
		});
	}

	test("PG finalizer/consumption contract has no SQLite cleanup fallthrough", async () => {
		const source = await Bun.file(
			new URL("../agent-runtime/orchestrator.ts", import.meta.url),
		).text();
		expect(source).toContain("cleanupBufferedTextFilesAsync");
		expect(source).not.toContain("cleanupBufferedTextFiles(");
		expect(source).toContain("function hasPostgresRuntime()");
		expect(source).toContain("Skipping pending model restore");
		expect(source).toContain("Skipping persisted transient substatus cleanup");
		expect(source).not.toContain("const narr = await db.query.narrators.findFirst");
		const subagentSource = await Bun.file(
			new URL("../subagent-executor.ts", import.meta.url),
		).text();
		expect(subagentSource).not.toContain("cleanupBufferedTextFiles(");
	});
});

for (const profile of profiles) {
	test(`${profile.kind}: real keyword knowledge hit has the same system sender live and in history`, async () => {
		const { knowledgeService } = await import("../knowledge-service");
		const { narratorPersistence } = await import("../narrator-persistence");
		const { buildRuntimeHistory } = await import("../agent-runtime/history");
		const { projectMessageSenderText } = await import("../../lib/agent/sender-projection");
		const previousMode = settings.knowledge.injectMode;
		settings.knowledge.injectMode = "summary";
		try {
			const collection = await knowledgeService.createCollection({
				name: `Sender knowledge ${profile.kind}`,
				ownerUserId: "principal-a",
			});
			const keyword = `senderkeyword${profile.kind}`;
			const entry = await knowledgeService.createEntry({
				collectionId: collection.id,
				title: `Sender regression ${profile.kind}`,
				content: "Real knowledge evidence",
				keywords: [keyword],
				authorUserId: "principal-a",
			});
			const h = fixture(profile, [finished]);
			h.session._currentUserId = "principal-a";
			const request = `Please recall ${keyword}`;
			await narratorPersistence.persistUserMessage(
				h.session.narratorId,
				request,
				undefined,
				undefined,
				"principal-a",
				undefined,
				profile.kind === "subagent" ? { parentToolUseId: profile.parentToolUseId } : undefined,
			);
			expect((await h.run(request)).hasError).toBe(false);
			expect(h.calls).toHaveLength(1);
			const rawMessages = await (
				await import("../narrator-service")
			).narratorService.getModelHistorySinceLastCompact(h.session.narratorId);
			const knowledge = rawMessages.find(
				(message) => message.role === "sys" && message.contentText?.includes(entry.id),
			);
			if (!knowledge?.contentText)
				throw new Error("Real keyword lookup did not persist a knowledge hit");
			const projected = projectMessageSenderText(knowledge, knowledge.contentText);
			expect(projected).toStartWith('<sender kind="system" />\n');
			// The request and its knowledge hit are both persisted rows the history carries.
			expect(h.calls[0].userText).toBe("");
			const input = modelInputText(h.calls[0]);
			expect(input).toContain(
				`<sender kind="human" id="principal-a" name="principal-a" />\n${request}`,
			);
			expect(input).toContain(projected);
			expect(input.match(/<sender kind="system"/g)).toHaveLength(1);
			expect(knowledge.contentText).not.toContain("<sender ");
			const rebuilt = await buildRuntimeHistory({
				narratorId: h.session.narratorId,
				model: MODEL,
				provider: "orchestratorfixture",
				sourceMessages: rawMessages,
			});
			// Live and rebuilt requests carry the same bytes.
			expect(rebuilt.history).toEqual(h.calls[0].history.built ?? []);
			expect(h.session._currentUserId).toBe("principal-a");
		} finally {
			settings.knowledge.injectMode = previousMode;
		}
	});
}

describe("run release inbox reconciliation", () => {
	for (const reason of ["normal", "error", "user_interrupt"] as const) {
		test(`${reason} notifies only after the real loop finalizer and successful owner release`, async () => {
			const inbox = await import("../agent-runtime/inbox");
			const id = "contract-primary";
			const session = active(id);
			activeNarrators.set(id, session);
			const observed: Array<{
				id: string;
				owner: boolean;
				loopRunning: boolean;
				lastStopReason: string | null | undefined;
			}> = [];
			spyOn(inbox, "notifyAgentInboxChanged").mockImplementation((notifiedId) => {
				observed.push({
					id: notifiedId,
					owner: !!getExecutionOwner(notifiedId),
					loopRunning: session._loopRunning === true,
					lastStopReason: db
						.select({ reason: narrators.lastStopReason })
						.from(narrators)
						.where(eq(narrators.id, notifiedId))
						.get()?.reason,
				});
			});
			const wake = spyOn(inbox, "wakeInboxIfEligible").mockResolvedValue(false);
			spyOn(executor, "executeAgentLoop").mockImplementation(async () => {
				if (reason === "user_interrupt") {
					const { interruptNarrator } = await import("../narrator-session");
					expect(interruptNarrator(id)).toBe(true);
				}
				return {
					...finished,
					hasError: reason === "error",
					aborted: reason === "user_interrupt",
					completedNaturally: reason === "normal",
				};
			});
			const handle = await startNarratorRun({
				narratorId: id,
				locale: "en",
				text: "finish and reconcile inbox",
				principal: null,
				active: session,
			});
			await handle.completion;
			expect(observed).toEqual([{ id, owner: false, loopRunning: false, lastStopReason: reason }]);
			if (reason !== "normal") expect(wake).not.toHaveBeenCalled();
		});
	}
});

describe("run failure status", () => {
	function tags(id: string): string[] {
		const row = db.select().from(narrators).where(eq(narrators.id, id)).get();
		return row?.substatus ? (JSON.parse(row.substatus) as string[]) : [];
	}

	test("a primary throw settles idle with error instead of staying working", async () => {
		db.update(narrators)
			.set({ status: "working" })
			.where(eq(narrators.id, "contract-primary"))
			.run();
		// The loop converts its own failures into a result. This is the infrastructure
		// throw that used to leave `narrators.status` at working.
		spyOn(orchestrator, "runAgentLoopUnlocked").mockRejectedValue(new Error("model exploded"));
		const handle = await startNarratorRun({
			narratorId: "contract-primary",
			locale: "en",
			text: "hello",
			principal: null,
			active: active("contract-primary"),
		});
		await expect(handle.completion).rejects.toThrow("model exploded");
		expect(
			db.select().from(narrators).where(eq(narrators.id, "contract-primary")).get()?.status,
		).toBe("idle");
		expect(tags("contract-primary")).toContain("error");
		expect(tags("contract-primary")).not.toContain("interrupted");
	});

	test("a throw before registration does not settle a child session", async () => {
		db.update(narrators).set({ status: "working" }).where(eq(narrators.id, "contract-child")).run();
		const { getRuntimePublicationService } = await import("../agent-runtime/publication");
		spyOn(getRuntimePublicationService(), "startRun").mockRejectedValue(
			new Error("registration unavailable"),
		);
		const handle = await startNarratorRun({
			narratorId: "contract-child",
			locale: "en",
			text: "",
			principal: null,
			active: active("contract-child"),
		});
		await expect(handle.completion).rejects.toThrow("registration unavailable");
		expect(
			db.select().from(narrators).where(eq(narrators.id, "contract-child")).get()?.status,
		).toBe("working");
		expect(tags("contract-child")).not.toContain("error");
	});

	test("a timed-out throw is timeout rather than interrupted", async () => {
		db.update(narrators)
			.set({ status: "working" })
			.where(eq(narrators.id, "contract-primary"))
			.run();
		spyOn(orchestrator, "runAgentLoopUnlocked").mockImplementation(async () => {
			const run = getRunControl("contract-primary");
			if (!run) throw new Error("missing run control");
			run.timedOut = true;
			run.cancel.abort("Run deadline reached");
			throw new Error("deadline blew up");
		});
		const handle = await startNarratorRun({
			narratorId: "contract-primary",
			locale: "en",
			text: "hello",
			principal: null,
			active: active("contract-primary"),
		});
		await expect(handle.completion).rejects.toThrow("deadline blew up");
		expect(tags("contract-primary")).toContain("timeout");
		expect(tags("contract-primary")).not.toContain("interrupted");
		expect(tags("contract-primary")).not.toContain("error");
	});
});
