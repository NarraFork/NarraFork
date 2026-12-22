/**
 * narrator-question-service.ts — asynchronous AskUserQuestion: questions the agent
 * asked WITHOUT stopping, and the path their answers take back into the conversation.
 *
 * ## The problem this exists for
 *
 * A long task throws up small design decisions whose answers are useful but not worth
 * halting the implementation for. The synchronous tool has only one gear: the
 * permission gate suspends the loop (`ALWAYS_ASK_TOOLS`) and the narrator sits in
 * `waiting` until somebody replies. So an agent's only options were to block itself or
 * to silently guess. This module is the third option: ask, keep working with a sensible
 * default, and let the answer arrive later.
 *
 * ## Why answers come back as a MESSAGE ROW
 *
 * NarraFork replays the full history on every request (`store: false`), so what the
 * model sees is a pure function of the message rows. Patching the historical tool
 * call's output would therefore change nothing for a running loop — the tool result it
 * already consumed is in its in-memory history. The answer has to become a row, which
 * is exactly what `deliverInjection` is for, so this module owns no delivery mechanics
 * of its own.
 *
 * `role: "user"` and not `sys`: this IS the user speaking. `taskReflection` and friends
 * can only recognise an instruction the user actually gave when it arrives as a user
 * turn (see the `role` note in narrator-injection.ts), and an answer to "which auth
 * method?" is precisely such an instruction.
 *
 * ## Why the state lives in a table
 *
 * Decisions do not depend on process memory. The unique index on `tool_call_id`
 * makes creation idempotent. Answer/dismiss commit their conditional status update,
 * message and history ref in one synchronous transaction: failed writes leave the
 * question open for retry, and committed decisions already have a model-visible row.
 * Withdraw uses the same `status = 'open'` condition, so first writer wins.
 */

import {
	assertQuestionBudget,
	normalizeQuestionKeys,
	QUESTION_ANSWER_MAX_BYTES,
	QUESTION_CONTEXT_MAX_BYTES,
	QUESTION_HINT_MAX_BYTES,
	QUESTION_NOTE_MAX_BYTES,
	QUESTION_RECEIPT_MAX_BYTES,
	QUESTION_SNAPSHOT_MAX_BYTES,
	QUESTION_TOOL_CALL_BATCH_LIMIT,
	type QuestionFilter,
	type QuestionResolution,
} from "@shared/question-protocol";
import type { SideCarAsyncQuestionAnswer, SideCarBody } from "@shared/sidecar-body";
import {
	and,
	desc,
	eq,
	exists,
	getTableColumns,
	inArray,
	isNull,
	lt,
	notExists,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { db } from "../db";
import {
	narratorMessageRefs,
	narratorMessages,
	narratorQuestionEvents,
	narratorQuestions,
	narrators,
	narratorToolCalls,
} from "../db/schema";
import { readQuery, readQueryFirst } from "../db/worker-read";
import { eventBus } from "../lib/event-bus";
import { hotSafe } from "../lib/hot-safe";
import { t } from "../lib/i18n";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { isSubagentVariant } from "../lib/narrator-utils";
import type { Locale } from "../lib/prompt-i18n";
import { sideCarBodyWithText } from "../lib/sidecar-templates";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import { assertRuntimeCanAskQuestion, type RuntimePolicy } from "./agent-runtime/policy";
import { RuntimeReadConflictError } from "./agent-runtime/read-conflict";
import { coerceAskQuestions } from "./ask-user-question-coerce";
import { notifyHumanAttentionChanged } from "./human-attention-events";
import { blockReadsEnabled, storedElementsSql } from "./narrator-block-scans";
import { deliverInjection, type DeliverInjectionOptions } from "./narrator-injection";
import {
	type NarratorSurfaceReadBudget,
	narratorSurfaceReadOptions,
} from "./narrator-surface-reads";

/** One question as the tool defined it. Header + description only. */
export interface AsyncQuestionDefinition {
	/** Stable frozen identity for canonical answer association. */
	id: string;
	/** SHORT display title; legacy header answer keys are accepted only when unambiguous. */
	header: string;
	/** Optional FULL prompt / extra context under the header. */
	description?: string;
	multiSelect?: boolean;
	options?: { header: string; description?: string; preview?: string }[];
}

export interface AsyncQuestionAnnotation {
	preview?: string;
	notes?: string;
}

export type AsyncQuestionStatus = "open" | "answered" | "dismissed" | "withdrawn";
export type AsyncQuestionOrigin = typeof narratorQuestions.$inferSelect.origin;

/** A captured execution identity, independent of the user who eventually answers.
 * Outer null/absence means legacy unknown; {userId:null} is a real anonymous principal. */
export interface QuestionExecutionPrincipal {
	version: 1;
	userId: string | null;
	/** Host-provided constraint; an idle wake still proves it against the exact tool turn. */
	scheduledTaskId?: string;
	crossRecallRestricted?: true;
}

export function parseQuestionExecutionPrincipal(value: unknown): QuestionExecutionPrincipal | null {
	if (!value || typeof value !== "object") return null;
	const snapshot = value as Record<string, unknown>;
	if (
		snapshot.version !== 1 ||
		(snapshot.userId !== null &&
			(typeof snapshot.userId !== "string" || snapshot.userId.length === 0))
	)
		return null;
	const scheduledTaskId = snapshot.scheduledTaskId;
	if (
		scheduledTaskId !== undefined &&
		(typeof scheduledTaskId !== "string" || !scheduledTaskId || scheduledTaskId.length > 128)
	)
		return null;
	return {
		version: 1,
		userId: snapshot.userId as string | null,
		...(scheduledTaskId ? { scheduledTaskId } : {}),
		...(snapshot.crossRecallRestricted === true ? { crossRecallRestricted: true } : {}),
	};
}

/**
 * What a pushed change tells the client.
 *
 * The first four mirror `status`. The last two are WAIT transitions, which are not
 * status changes at all: the question stays `open` while the agent blocks on it, but
 * its urgency flips (see `awaitAsyncQuestion`), and the inbox has to reflect that.
 */
export type AsyncQuestionChange =
	"opened" | "answered" | "dismissed" | "withdrawn" | "awaited" | "await_ended";

/** A question row as the API and the WS event expose it. */
export interface AsyncQuestionRecord {
	id: string;
	narratorId: string;
	toolCallId: string;
	toolUseId: string;
	questions: AsyncQuestionDefinition[];
	context: string | null;
	resolution: QuestionResolution | null;
	withdrawReason: string | null;
	answers: Record<string, string> | null;
	annotations: Record<string, AsyncQuestionAnnotation> | null;
	status: AsyncQuestionStatus;
	origin: AsyncQuestionOrigin;
	answerMessageId: string | null;
	decidedBy: string | null;
	decidedAt: string | null;
	createdAt: string;
	/**
	 * True while at least one `Await` call is blocked on this question.
	 *
	 * Derived from live in-memory state, not stored: see `awaitedQuestions`. Carried on
	 * the record so a client learns it from the list endpoint and the pushed event
	 * alike, rather than only from whichever one it happened to see.
	 */
	awaited: boolean;
	/** Transient scheduling evidence; absent/false requires a bounded receipt fallback. */
	receiptReady?: boolean;
	/** Compatibility full-list queries omit oversized legacy snapshots rather than load them. */
	detailTooLarge?: boolean;
}

/**
 * Upper bound on how many open questions one narrator may accumulate.
 *
 * Not a safety limit — a bound on the ASK. Past this many unanswered questions the
 * inbox has stopped being a place a user can realistically work through, so the tool
 * tells the agent to stop deferring and either decide itself or ask synchronously.
 * Creation still succeeds: silently dropping a question the agent believes it asked is
 * strictly worse than a crowded inbox.
 */
export const ASYNC_QUESTION_SOFT_LIMIT = 20;

/** Result of a terminal transition. `stale` means somebody else got there first. */
export type AsyncQuestionTransition =
	{ ok: true; record: AsyncQuestionRecord } | { ok: false; reason: "not_found" | "stale" };

// ─────────────────────────────────────────────────────────────────────────────
// Row projection
// ─────────────────────────────────────────────────────────────────────────────

type QuestionRow = typeof narratorQuestions.$inferSelect;
const questionStateColumns = {
	id: narratorQuestions.id,
	narratorId: narratorQuestions.narratorId,
	toolCallId: narratorQuestions.toolCallId,
	toolUseId: narratorQuestions.toolUseId,
	status: narratorQuestions.status,
	origin: narratorQuestions.origin,
	answerMessageId: narratorQuestions.answerMessageId,
	decidedBy: narratorQuestions.decidedBy,
	decidedAt: narratorQuestions.decidedAt,
	createdAt: narratorQuestions.createdAt,
	withdrawReason: sql<
		string | null
	>`case when length(cast(${narratorQuestions.withdrawReason} as blob)) <= ${QUESTION_NOTE_MAX_BYTES} then ${narratorQuestions.withdrawReason} else null end`,
	resolutionJson: sql<
		string | null
	>`case when length(cast(${narratorQuestions.resolutionJson} as blob)) <= ${QUESTION_NOTE_MAX_BYTES + 1024} then ${narratorQuestions.resolutionJson} else null end`,
};
type QuestionStateRow = Pick<
	QuestionRow,
	| "id"
	| "narratorId"
	| "toolCallId"
	| "toolUseId"
	| "status"
	| "origin"
	| "answerMessageId"
	| "decidedBy"
	| "decidedAt"
	| "createdAt"
	| "withdrawReason"
> & { resolutionJson: string | null };
function toStateRecord(row: QuestionStateRow): AsyncQuestionRecord {
	return toRecord({
		...row,
		questionsJson: [],
		answersJson: null,
		annotationsJson: null,
		context: null,
		summaryJson: null,
		resolutionJson: row.resolutionJson
			? (JSON.parse(row.resolutionJson) as QuestionResolution)
			: null,
	});
}

/**
 * Questions currently being awaited, by id → number of live waits.
 *
 * In memory rather than a column, and deliberately so: "somebody is blocked on this
 * right now" is a property of a live wait, not of the question. Persisting it would mean
 * a crash mid-wait leaves a row claiming an awaiter that no longer exists, and the UI
 * would show a permanent "the agent is waiting" badge nobody can clear. A restart drops
 * the waits along with the loops that owned them, which is correct: the question
 * survives, the wait does not.
 *
 * A COUNT rather than a flag: two turns can legitimately await the same question (a
 * retried Await after a timeout, or a subagent and its parent), and a plain flag would
 * let the first one to finish clear the badge while the second is still blocked.
 *
 * Declared here, above `toRecord`, because that projection reads it — the alternative
 * relied on the map being initialized before any row is projected, which is true today
 * but only by accident of call ordering.
 */
const awaitedQuestions = hotSafe(
	"narrafork:awaitedAsyncQuestions",
	() => new Map<string, number>(),
);

/** Reverse lookup for one session's attention page, not a copy of the question data. */
const awaitedByNarrator = hotSafe(
	"narrafork:awaitedQuestionsByNarrator",
	() => new Map<string, Set<string>>(),
);

/** True while at least one `Await` call is blocked on this question. */
export function isAsyncQuestionAwaited(questionId: string): boolean {
	return (awaitedQuestions.get(questionId) ?? 0) > 0;
}

/** All awaited question ids, for list / inbox projections. */
export function listAwaitedAsyncQuestionIds(narratorId?: string): string[] {
	if (narratorId !== undefined) return [...(awaitedByNarrator.get(narratorId) ?? [])];
	return [...awaitedQuestions.keys()];
}

/**
 * Read `questions_json` back defensively.
 *
 * The column is written from validated tool input, but a row can also be older than a
 * shape change (legacy `question` / `content` / option `label`). Uses the shared coerce
 * path so stored rows and live tool input normalize the same way.
 */
function coerceDefinitions(
	value: unknown,
	preserveStoredTitles = false,
): AsyncQuestionDefinition[] {
	const definitions = coerceAskQuestions(value);
	// Reading a frozen legacy snapshot must not silently uniquify duplicate headers:
	// legacy title-key submission is genuinely ambiguous and must be rejected.
	if (preserveStoredTitles && Array.isArray(value) && value.length === definitions.length) {
		return definitions.map((question, index) => {
			const header = value[index]?.header;
			const id = value[index]?.id;
			return {
				...question,
				...(typeof id === "string" && id.trim() ? { id } : {}),
				...(typeof header === "string" && header.trim() ? { header: header.trim() } : {}),
			};
		});
	}
	return definitions;
}

function coerceAnswers(value: unknown): Record<string, string> | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const out: Record<string, string> = {};
	for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
		const answer =
			typeof raw === "string"
				? raw
				: Array.isArray(raw)
					? raw.filter((v) => typeof v === "string").join(", ")
					: undefined;
		// Define own fields rather than assigning prototype-looking historical IDs.
		if (answer !== undefined)
			Object.defineProperty(out, key, {
				value: answer,
				enumerable: true,
				configurable: true,
				writable: true,
			});
	}
	return Object.keys(out).length > 0 ? out : null;
}

function coerceAnnotations(value: unknown): Record<string, AsyncQuestionAnnotation> | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const out: Record<string, AsyncQuestionAnnotation> = {};
	for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
		if (!raw || typeof raw !== "object") continue;
		const item = raw as Record<string, unknown>;
		const entry: AsyncQuestionAnnotation = {};
		if (typeof item.preview === "string") entry.preview = item.preview;
		if (typeof item.notes === "string") entry.notes = item.notes;
		if (Object.keys(entry).length > 0)
			Object.defineProperty(out, key, {
				value: entry,
				enumerable: true,
				configurable: true,
				writable: true,
			});
	}
	return Object.keys(out).length > 0 ? out : null;
}

// Public/agent projections never carry executable markup, assignment or submission keys.
function toRecord(
	row: Omit<
		QuestionRow,
		| "executionPrincipalJson"
		| "assignedUserId"
		| "assignmentVersion"
		| "submissionId"
		| "canvasId"
		| "canvasToolCallId"
	>,
): AsyncQuestionRecord {
	const request = row.origin === "input_request";
	const title = (row.questionsJson as { title?: unknown } | null)?.title;
	return {
		id: row.id,
		narratorId: row.narratorId,
		toolCallId: row.toolCallId,
		toolUseId: row.toolUseId,
		questions: request
			? [{ id: "form", header: typeof title === "string" ? title : "Form" }]
			: coerceDefinitions(row.questionsJson, true),
		context: row.context ?? null,
		resolution: row.resolutionJson ?? null,
		withdrawReason: row.withdrawReason ?? null,
		answers: request
			? row.answersJson
				? { form: JSON.stringify(row.answersJson) }
				: null
			: coerceAnswers(row.answersJson),
		annotations: coerceAnnotations(row.annotationsJson),
		status: row.status,
		origin: row.origin,
		answerMessageId: row.answerMessageId,
		decidedBy: row.decidedBy,
		decidedAt: row.decidedAt,
		createdAt: row.createdAt,
		awaited: isAsyncQuestionAwaited(row.id),
	};
}

/**
 * Announce a state change to the narrator's subscribers.
 *
 * Routed through the seam (rather than importing `broadcastToNarrator` at the call
 * site) so a test can observe it without module-mocking the websocket layer — see
 * `QuestionServiceSeam` for what that mock did to unrelated suites.
 */
async function readQuestionBroadcastOwner(
	narratorId: string,
	options: NarratorSurfaceReadBudget = {},
) {
	return readQueryFirst(
		db.query.narrators.findMany({
			limit: 1,
			where: eq(narrators.id, narratorId),
			columns: { variant: true, parentNarratorId: true },
		}),
		{ ...narratorSurfaceReadOptions(options), maxRows: 1 },
	);
}

async function broadcastChange(
	record: AsyncQuestionRecord,
	change: AsyncQuestionChange,
	knownNarrator?: Awaited<ReturnType<typeof readQuestionBroadcastOwner>> | null,
	options: NarratorSurfaceReadBudget = {},
): Promise<void> {
	// Global discovery must not depend on a narrator subscription or successful local delivery.
	notifyHumanAttentionChanged();
	// An assigned request only invalidates the inbox. Do not broadcast its identity to bystanders.
	if (record.origin === "input_request") return;
	const seam = await resolveSeam();
	// `awaited` is re-read here rather than taken from `record`: a record captured before
	// the wait started (which is what the `awaited` / `await_ended` transitions carry)
	// would report the state from before the very transition being announced.
	const awaited = isAsyncQuestionAwaited(record.id);
	const event = {
		type: "async_question_changed" as const,
		narratorId: record.narratorId,
		change,
		question: {
			id: record.id,
			narratorId: record.narratorId,
			toolCallId: record.toolCallId,
			toolUseId: record.toolUseId,
			status: record.status,
			origin: record.origin,
			answerMessageId: record.answerMessageId,
			resolved: !!record.resolution,
			createdAt: record.createdAt,
			awaited,
		},
		awaited,
	};
	seam.broadcastToNarrator(record.narratorId, event);
	const narrator =
		knownNarrator === undefined
			? await readQuestionBroadcastOwner(record.narratorId, options)
			: knownNarrator;
	if (narrator && isSubagentVariant(narrator.variant) && narrator.parentNarratorId) {
		// Parent visibility is an event about the child, never a synthetic user answer
		// in the parent's history. The actual answer remains owned by the child.
		seam.broadcastToNarrator(narrator.parentNarratorId, event);
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Creation
// ─────────────────────────────────────────────────────────────────────────────

/** Resolve question authority from the narrator's stored ceiling, never a model-supplied hint. */
export async function resolveNarratorQuestionPolicy(narratorId: string): Promise<RuntimePolicy> {
	const { resolveNarratorRuntimePolicy } = await import("./trait-layer-service");
	return resolveNarratorRuntimePolicy(narratorId);
}

export async function assertNarratorCanAskQuestion(narratorId: string): Promise<RuntimePolicy> {
	const policy = await resolveNarratorQuestionPolicy(narratorId);
	assertRuntimeCanAskQuestion(policy);
	return policy;
}

/** Exact question ownership is required; the snapshot is intentionally not in public records. */
export async function getAsyncQuestionExecutionPrincipal(
	questionId: string,
	narratorId: string,
	options: NarratorSurfaceReadBudget = {},
): Promise<QuestionExecutionPrincipal | null> {
	const row = await readQueryFirst(
		db.query.narratorQuestions.findMany({
			limit: 1,
			where: and(
				eq(narratorQuestions.id, questionId),
				eq(narratorQuestions.narratorId, narratorId),
			),
			columns: { executionPrincipalJson: true },
		}),
		{ ...narratorSurfaceReadOptions(options), maxRows: 1 },
	);
	return parseQuestionExecutionPrincipal(row?.executionPrincipalJson);
}

export interface CreateAsyncQuestionArgs extends NarratorSurfaceReadBudget {
	narratorId: string;
	toolCallId: string;
	toolUseId: string;
	questions: AsyncQuestionDefinition[];
	context?: string | null;
	origin?: Exclude<AsyncQuestionOrigin, "input_request">;
	/** Trusted server execution snapshot; never inferred from answers or tool arguments. */
	executionPrincipal?: QuestionExecutionPrincipal;
}

/**
 * Record an asynchronous question, idempotently.
 *
 * A tool execution can be replayed (recovery, a retried call), and the unique index on
 * `tool_call_id` is what keeps that from producing a second question. Returning the
 * EXISTING row on conflict rather than throwing matters: the caller's job is to tell
 * the model "your question is recorded", which is true either way.
 */
export async function createAsyncQuestion(
	args: CreateAsyncQuestionArgs,
): Promise<{ record: AsyncQuestionRecord; created: boolean }> {
	const readBudget = narratorSurfaceReadOptions(args);
	await assertNarratorCanAskQuestion(args.narratorId);
	const call = await readQueryFirst(
		db.query.narratorToolCalls.findMany({
			limit: 1,
			where: and(
				eq(narratorToolCalls.id, args.toolCallId),
				eq(narratorToolCalls.narratorId, args.narratorId),
				eq(narratorToolCalls.toolUseId, args.toolUseId),
				eq(narratorToolCalls.toolName, "AskUserQuestion"),
			),
			columns: { id: true },
		}),
		{ ...narratorSurfaceReadOptions(readBudget), maxRows: 1 },
	);
	if (!call) throw new Error("Question tool call does not belong to this narrator.");
	const existing = await readQueryFirst(
		db.query.narratorQuestions.findMany({
			limit: 1,
			where: eq(narratorQuestions.toolCallId, args.toolCallId),
		}),
		{ ...narratorSurfaceReadOptions(readBudget), maxRows: 1 },
	);
	if (existing) {
		if (existing.narratorId !== args.narratorId || existing.toolUseId !== args.toolUseId)
			throw new Error("Question tool call does not belong to this narrator.");
		return { record: toRecord(existing), created: false };
	}

	assertQuestionBudget(args.context ?? "", QUESTION_CONTEXT_MAX_BYTES, "Question context");
	const context = args.context?.trim() || null;
	if ((args.origin ?? "agent_async") === "agent_async" && !context) {
		throw new Error("New async questions require a non-empty context.");
	}
	assertQuestionBudget(context ?? "", QUESTION_CONTEXT_MAX_BYTES, "Question context");
	if (!Array.isArray(args.questions) || args.questions.length < 1 || args.questions.length > 4)
		throw new Error("Provide 1-4 questions.");
	let snapshotUnits = context?.length ?? 0;
	for (const question of args.questions) {
		if ((question.options?.length ?? 0) > 4)
			throw new Error("Provide at most 4 options per question.");
		for (const value of [
			question.id,
			question.header,
			question.description,
			...(question.options ?? []).flatMap((option) => [
				option.header,
				option.description,
				option.preview,
			]),
		]) {
			if (typeof value === "string") snapshotUnits += value.length;
		}
		if (snapshotUnits > QUESTION_SNAPSHOT_MAX_BYTES)
			throw new Error("Question snapshot exceeds 65536 UTF-8 bytes.");
	}
	const questions = coerceDefinitions(args.questions);
	if (questions.length < 1 || questions.length > 4) throw new Error("Provide 1-4 questions.");
	assertQuestionBudget({ questions, context }, QUESTION_SNAPSHOT_MAX_BYTES, "Question snapshot");
	const row = {
		id: generateId(),
		narratorId: args.narratorId,
		toolCallId: args.toolCallId,
		toolUseId: args.toolUseId,
		questionsJson: questions,
		context,
		resolutionJson: null,
		withdrawReason: null,
		summaryJson: questions.map((q) => ({
			id: q.id,
			header: q.header.slice(0, 120),
			description: q.description?.slice(0, 240),
			options: q.options?.slice(0, 4).map((option) => ({
				header: option.header.slice(0, 120),
				description: option.description?.slice(0, 240),
			})),
		})),
		executionPrincipalJson: parseQuestionExecutionPrincipal(args.executionPrincipal),
		answersJson: null,
		annotationsJson: null,
		status: "open" as const,
		origin: args.origin ?? ("agent_async" as const),
		answerMessageId: null,
		decidedBy: null,
		decidedAt: null,
		createdAt: new Date().toISOString(),
	};

	try {
		db.transaction((tx) => {
			// The Worker preflight cannot authorize an insert after tool ownership changes.
			const current = tx
				.select({ id: narratorToolCalls.id })
				.from(narratorToolCalls)
				.where(
					and(
						eq(narratorToolCalls.id, args.toolCallId),
						eq(narratorToolCalls.narratorId, args.narratorId),
						eq(narratorToolCalls.toolUseId, args.toolUseId),
						eq(narratorToolCalls.toolName, "AskUserQuestion"),
					),
				)
				.get();
			if (!current) throw new RuntimeReadConflictError();
			tx.insert(narratorQuestions).values(row).run();
		});
	} catch (err) {
		if (err instanceof RuntimeReadConflictError) throw err;
		// Lost the insert race against a concurrent replay of the same tool call: the
		// unique index did its job, so read the winner back instead of failing.
		const winner = await readQueryFirst(
			db.query.narratorQuestions.findMany({
				limit: 1,
				where: eq(narratorQuestions.toolCallId, args.toolCallId),
			}),
			{ ...narratorSurfaceReadOptions(readBudget), maxRows: 1 },
		);
		if (winner && winner.narratorId === args.narratorId && winner.toolUseId === args.toolUseId)
			return { record: toRecord(winner), created: false };
		throw err;
	}

	const record = toRecord(row as QuestionRow);
	await broadcastChange(record, "opened");
	return { record, created: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// Reads
// ─────────────────────────────────────────────────────────────────────────────

export interface ListAsyncQuestionsArgs extends NarratorSurfaceReadBudget {
	narratorId: string;
	status?: AsyncQuestionStatus;
	/** Keyset cursor: `createdAt|id` of the last row of the previous page. */
	cursor?: string;
	limit?: number;
}

const LIST_DEFAULT_LIMIT = 50;
const LIST_MAX_LIMIT = 100;

/**
 * List a narrator's questions, newest first.
 *
 * Keyset pagination with `LIMIT n + 1` and no `COUNT(*)`, per the main-thread SQLite
 * rules: a count would scan rows the caller never displays. `questions_json` is
 * bounded by the tool's own schema (at most 4 questions), so it is safe to return in
 * the list rather than deferring to a detail request.
 */
export async function listAsyncQuestions(args: ListAsyncQuestionsArgs): Promise<{
	items: AsyncQuestionRecord[];
	nextCursor: string | null;
}> {
	const limit = Math.min(Math.max(args.limit ?? LIST_DEFAULT_LIMIT, 1), LIST_MAX_LIMIT);
	const conditions = [
		eq(narratorQuestions.narratorId, args.narratorId),
		sql`${narratorQuestions.origin} <> 'input_request'`,
	];
	if (args.status) conditions.push(eq(narratorQuestions.status, args.status));

	if (args.cursor) {
		const sep = args.cursor.lastIndexOf("|");
		if (sep > 0) {
			const createdAt = args.cursor.slice(0, sep);
			const id = args.cursor.slice(sep + 1);
			// Row-value comparison over (createdAt, id) — the same shape the index orders
			// by, so the seek stays a single descending walk.
			conditions.push(
				or(
					lt(narratorQuestions.createdAt, createdAt),
					and(eq(narratorQuestions.createdAt, createdAt), lt(narratorQuestions.id, id)),
				) as ReturnType<typeof eq>,
			);
		}
	}

	const bytes = sql`coalesce(length(cast(${narratorQuestions.questionsJson} as blob)), 0)
		+ coalesce(length(cast(${narratorQuestions.answersJson} as blob)), 0)
		+ coalesce(length(cast(${narratorQuestions.annotationsJson} as blob)), 0)
		+ coalesce(length(cast(${narratorQuestions.context} as blob)), 0)
		+ coalesce(length(cast(${narratorQuestions.resolutionJson} as blob)), 0)
		+ coalesce(length(cast(${narratorQuestions.withdrawReason} as blob)), 0)`;
	const budget = QUESTION_RECEIPT_MAX_BYTES + 4096;
	const bounded = (column: SQLWrapper) =>
		sql<string | null>`case when ${bytes} <= ${budget} then ${column} else null end`;
	const rows = await readQuery(
		db
			.select({
				...getTableColumns(narratorQuestions),
				questionsJson: bounded(narratorQuestions.questionsJson).mapWith(
					narratorQuestions.questionsJson,
				),
				answersJson: bounded(narratorQuestions.answersJson).mapWith(narratorQuestions.answersJson),
				annotationsJson: bounded(narratorQuestions.annotationsJson).mapWith(
					narratorQuestions.annotationsJson,
				),
				context: bounded(narratorQuestions.context),
				resolutionJson: bounded(narratorQuestions.resolutionJson).mapWith(
					narratorQuestions.resolutionJson,
				),
				withdrawReason: bounded(narratorQuestions.withdrawReason),
				summaryJson: sql<null>`null`,
				executionPrincipalJson: sql<null>`null`,
				withinBudget: sql<number>`${bytes} <= ${budget}`,
			})
			.from(narratorQuestions)
			.where(and(...conditions))
			.orderBy(desc(narratorQuestions.createdAt), desc(narratorQuestions.id))
			.limit(limit + 1),
		{ ...narratorSurfaceReadOptions(args), maxRows: limit + 1 },
	);

	const hasMore = rows.length > limit;
	const page = hasMore ? rows.slice(0, limit) : rows;
	const last = page[page.length - 1];
	// AWAITED questions float to the front of the page: the agent is blocked on those,
	// so they are the ones worth answering first.
	//
	// Applied after paging, not as an ORDER BY, and that limit is deliberate: the flag
	// lives in memory (see `awaitedQuestions`), so SQL cannot see it. The cursor stays
	// keyed on `(createdAt, id)` — the stable, sortable pair — because ordering pages by
	// a value that changes while the user reads would let a question shift between pages
	// and be seen twice or not at all.
	const items = page.map((row) => ({
		...toRecord(row),
		...(row.withinBudget ? {} : { detailTooLarge: true }),
	}));
	items.sort((a, b) => {
		if (a.awaited !== b.awaited) return a.awaited ? -1 : 1;
		return b.createdAt.localeCompare(a.createdAt);
	});
	return {
		items,
		nextCursor: hasMore && last ? `${last.createdAt}|${last.id}` : null,
	};
}

/** How many questions are still open for this narrator (badge + soft-limit check). */
export async function countOpenAsyncQuestions(
	narratorId: string,
	options: NarratorSurfaceReadBudget & { questionnaireOnly?: boolean } = {},
): Promise<number> {
	// A narrow `COUNT(*)` over the `(narrator_id, status)` index. The exception to the
	// no-count rule is deliberate: this is an index-only probe of a set the soft limit
	// keeps small, and the number itself is the product feature (the inbox badge).
	const [row] = await readQuery(
		db
			.select({ n: sql<number>`count(*)` })
			.from(narratorQuestions)
			.where(
				and(
					eq(narratorQuestions.narratorId, narratorId),
					eq(narratorQuestions.status, "open"),
					options.questionnaireOnly
						? sql`${narratorQuestions.origin} <> 'input_request'`
						: undefined,
				),
			),
		{ ...narratorSurfaceReadOptions(options), maxRows: 1 },
	);
	return row?.n ?? 0;
}

export async function getAsyncQuestion(
	id: string,
	options: NarratorSurfaceReadBudget = {},
): Promise<AsyncQuestionRecord | null> {
	const row = await readQueryFirst(
		db.query.narratorQuestions.findMany({ limit: 1, where: eq(narratorQuestions.id, id) }),
		{ ...narratorSurfaceReadOptions(options), maxRows: 1 },
	);
	return row ? toRecord(row) : null;
}

/** Single-item lazy read. CASE prevents SQLite/Drizzle from materializing oversized JSON. */
export async function getBoundedOpenAsyncQuestion(
	id: string,
	maxBytes: number,
	status: AsyncQuestionStatus | null = "open",
	narratorId?: string,
	options: NarratorSurfaceReadBudget = {},
): Promise<{ record: AsyncQuestionRecord | null; tooLarge: boolean }> {
	const bytes = sql`coalesce(length(cast(${narratorQuestions.questionsJson} as blob)), 0)
		+ coalesce(length(cast(${narratorQuestions.answersJson} as blob)), 0)
		+ coalesce(length(cast(${narratorQuestions.annotationsJson} as blob)), 0)
		+ coalesce(length(cast(${narratorQuestions.context} as blob)), 0)
		+ coalesce(length(cast(${narratorQuestions.resolutionJson} as blob)), 0)
		+ coalesce(length(cast(${narratorQuestions.withdrawReason} as blob)), 0)`;
	const bounded = (column: SQLWrapper) =>
		sql<string | null>`case when ${bytes} <= ${maxBytes} then ${column} else null end`;
	const row = await readQueryFirst(
		db
			.select({
				id: narratorQuestions.id,
				narratorId: narratorQuestions.narratorId,
				toolCallId: narratorQuestions.toolCallId,
				toolUseId: narratorQuestions.toolUseId,
				context: bounded(narratorQuestions.context),
				resolutionJson: bounded(narratorQuestions.resolutionJson),
				withdrawReason: bounded(narratorQuestions.withdrawReason),
				questionsJson: bounded(narratorQuestions.questionsJson),
				answersJson: bounded(narratorQuestions.answersJson),
				annotationsJson: bounded(narratorQuestions.annotationsJson),
				withinBudget: sql<number>`${bytes} <= ${maxBytes}`,
				status: narratorQuestions.status,
				origin: narratorQuestions.origin,
				answerMessageId: narratorQuestions.answerMessageId,
				decidedBy: narratorQuestions.decidedBy,
				decidedAt: narratorQuestions.decidedAt,
				createdAt: narratorQuestions.createdAt,
			})
			.from(narratorQuestions)
			.where(
				and(
					eq(narratorQuestions.id, id),
					...(status ? [eq(narratorQuestions.status, status)] : []),
					...(narratorId !== undefined ? [eq(narratorQuestions.narratorId, narratorId)] : []),
				),
			)
			.limit(1),
		{ ...narratorSurfaceReadOptions(options), maxRows: 1 },
	);
	if (!row) return { record: null, tooLarge: false };
	if (!row.withinBudget) return { record: null, tooLarge: true };
	const parse = (value: string | null): unknown => {
		try {
			return value === null ? null : JSON.parse(value);
		} catch {
			return null;
		}
	};
	return {
		record: toRecord({
			...row,
			questionsJson: parse(row.questionsJson),
			answersJson: parse(row.answersJson),
			annotationsJson: parse(row.annotationsJson),
			resolutionJson: parse(row.resolutionJson) as QuestionResolution | null,
			summaryJson: null,
		}),
		tooLarge: false,
	};
}

export async function getBoundedQuestionReceipt(
	messageId: string,
	narratorId: string,
	options: NarratorSurfaceReadBudget = {},
): Promise<string | null> {
	const row = await readQueryFirst(
		db
			.select({
				text: sql<
					string | null
				>`case when length(cast(${narratorMessages.contentText} as blob)) <= ${QUESTION_RECEIPT_MAX_BYTES} then ${narratorMessages.contentText} else null end`,
			})
			.from(narratorMessages)
			.where(
				and(
					eq(narratorMessages.id, messageId),
					eq(narratorMessages.narratorId, narratorId),
					eq(narratorMessages.role, "user"),
				),
			)
			.limit(1),
		{ ...narratorSurfaceReadOptions(options), maxRows: 1 },
	);
	return row?.text ?? null;
}

export async function getBoundedQuestionDetail(
	id: string,
	options: NarratorSurfaceReadBudget & {
		narratorId?: string;
		cursor?: string;
		limit?: number;
	} = {},
) {
	const readBudget = narratorSurfaceReadOptions(options);
	const detail = await getBoundedOpenAsyncQuestion(
		id,
		QUESTION_RECEIPT_MAX_BYTES + 4 * 1024,
		null,
		options.narratorId,
		readBudget,
	);
	if (!detail.record) return { ...detail, events: [], nextCursor: null };
	const events = await listQuestionEvents(id, { ...options, ...readBudget });
	return { ...detail, ...events };
}

/**
 * A receipt's supplement, from its block's payload when its rows are current (block reads
 * on), else from content_json; either way size-capped before any JSON is parsed.
 */
function receiptSupplementSql() {
	const expression = storedElementsSql(
		"narrator_messages",
		(json, root) =>
			`case when length(cast(${json} as blob)) <= ${QUESTION_RECEIPT_MAX_BYTES * 3} then coalesce(json_extract(${json}, '${root}[0].body.supplement'), json_extract(${json}, '${root}[1].body.supplement'), '') else null end`,
	);
	return sql<string | null>`${sql.raw(expression)}`;
}

/** Event payloads are bounded in SQL, before fetching or parsing legacy JSON. */
export async function listQuestionEvents(
	id: string,
	options: NarratorSurfaceReadBudget & { cursor?: string; limit?: number } = {},
) {
	const limit = Math.min(Math.max(options.limit ?? 5, 1), 10);
	const conditions = [eq(narratorQuestionEvents.questionId, id)];
	if (options.cursor) {
		const cursor = Number(options.cursor);
		if (!Number.isSafeInteger(cursor) || cursor < 0)
			throw new Error("Invalid question event cursor.");
		conditions.push(sql`${narratorQuestionEvents}.rowid > ${cursor}`);
	}
	const rows = await readQuery(
		db
			.select({
				messageId: narratorQuestionEvents.messageId,
				cursor: sql<number>`${narratorQuestionEvents}.rowid`,
				resolution: sql<
					string | null
				>`case when length(cast(${narratorQuestionEvents.resolutionJson} as blob)) <= ${QUESTION_NOTE_MAX_BYTES + 1024} then ${narratorQuestionEvents.resolutionJson} else null end`,
				kind: narratorQuestionEvents.kind,
				createdAt: narratorQuestionEvents.createdAt,
				text: blockReadsEnabled()
					? receiptSupplementSql()
					: sql<
							string | null
						>`case when length(cast(${narratorMessages.contentJson} as blob)) <= ${QUESTION_RECEIPT_MAX_BYTES * 3} then coalesce(json_extract(${narratorMessages.contentJson}, '$[0].body.supplement'), json_extract(${narratorMessages.contentJson}, '$[1].body.supplement'), '') else null end`,
				actor: narratorMessages.createdBy,
			})
			.from(narratorQuestionEvents)
			.innerJoin(narratorMessages, eq(narratorQuestionEvents.messageId, narratorMessages.id))
			.where(and(...conditions))
			.orderBy(sql`${narratorQuestionEvents}.rowid`)
			.limit(limit + 1),
		{ ...narratorSurfaceReadOptions(options), maxRows: limit + 1 },
	);
	const page = rows.slice(0, limit);
	const last = page.at(-1);
	return {
		events: page.map((event) => ({
			...event,
			resolution: event.resolution ? (JSON.parse(event.resolution) as QuestionResolution) : null,
		})),
		nextCursor: rows.length > limit && last ? String(last.cursor) : null,
	};
}

/** Virtual rows need only the frozen headers. Missing legacy summaries never trigger a snapshot read. */
function questionHeaders(summary: string | null): { id: string; header: string }[] {
	if (!summary) return [];
	try {
		const questions = JSON.parse(summary);
		if (!Array.isArray(questions)) return [];
		return questions
			.slice(0, 4)
			.flatMap((q) =>
				typeof q?.id === "string" && typeof q.header === "string"
					? [{ id: q.id, header: q.header.slice(0, 120) }]
					: [],
			);
	} catch {
		return [];
	}
}

/** A single read-authorized session, addressed by real ledger PKs, not provider tool-use ids. */
export async function listQuestionSummariesByToolCalls(
	args: NarratorSurfaceReadBudget & {
		narratorId: string;
		toolCallIds: string[];
		canAct: boolean;
	},
) {
	const limit = args.toolCallIds.length;
	if (!limit || limit > QUESTION_TOOL_CALL_BATCH_LIMIT)
		throw new RangeError("Invalid question tool call batch size");
	// Keep the session predicate inside the correlated probe. Otherwise SQLite can prefer
	// scanning (narrator_id, status) over the unique question-by-tool index for a batch.
	const visibleCall = db
		.select({ one: sql`1` })
		.from(narratorToolCalls)
		.innerJoin(
			narratorMessageRefs,
			and(
				eq(narratorMessageRefs.narratorId, narratorToolCalls.narratorId),
				eq(narratorMessageRefs.messageId, narratorToolCalls.messageId),
			),
		)
		.where(
			and(
				eq(narratorToolCalls.id, narratorQuestions.toolCallId),
				eq(narratorToolCalls.narratorId, args.narratorId),
				eq(narratorToolCalls.narratorId, narratorQuestions.narratorId),
				eq(narratorToolCalls.toolUseId, narratorQuestions.toolUseId),
				eq(narratorToolCalls.toolName, "AskUserQuestion"),
				isNull(narratorToolCalls.executionOriginToolCallId),
				eq(narratorToolCalls.isFileHistoryCheckpoint, false),
				eq(narratorToolCalls.isInternal, false),
			),
		)
		.limit(1);
	const columns = {
		id: narratorQuestions.id,
		narratorId: narratorQuestions.narratorId,
		toolCallId: narratorQuestions.toolCallId,
		toolUseId: narratorQuestions.toolUseId,
		origin: narratorQuestions.origin,
		status: narratorQuestions.status,
		createdAt: narratorQuestions.createdAt,
		answerMessageId: narratorQuestions.answerMessageId,
		decidedAt: narratorQuestions.decidedAt,
		decidedBy: narratorQuestions.decidedBy,
		context: sql<
			string | null
		>`case when octet_length(${narratorQuestions.context}) <= ${QUESTION_CONTEXT_MAX_BYTES} then ${narratorQuestions.context} end`,
		summary: sql<
			string | null
		>`case when octet_length(${narratorQuestions.summaryJson}) <= 16384 then ${narratorQuestions.summaryJson} end`,
	};
	const plain = inArray(narratorQuestions.origin, ["agent_async", "user_deferred"]);
	const readOptions = { ...narratorSurfaceReadOptions(args), maxRows: limit };
	const originals = await readQuery(
		db
			.select(columns)
			.from(narratorQuestions)
			.where(
				and(inArray(narratorQuestions.toolCallId, args.toolCallIds), plain, exists(visibleCall)),
			)
			.limit(limit),
		readOptions,
	);
	// Editing a message a fork shares gives this session its own copy of the row, with a new
	// id. The question still names the original, which this session no longer shows.
	const found = new Set(originals.map((row) => row.toolCallId));
	const missing = args.toolCallIds.filter((id) => !found.has(id));
	const originalRef = alias(narratorMessageRefs, "original_ref");
	const originalCall = alias(narratorToolCalls, "original_call");
	const copies = missing.length
		? await readQuery(
				db
					.select({ ...columns, visibleToolCallId: narratorToolCalls.id })
					.from(narratorToolCalls)
					.innerJoin(
						narratorQuestions,
						and(
							eq(narratorQuestions.toolCallId, narratorToolCalls.executionOriginToolCallId),
							eq(narratorQuestions.narratorId, narratorToolCalls.narratorId),
							eq(narratorQuestions.toolUseId, narratorToolCalls.toolUseId),
						),
					)
					.where(
						and(
							inArray(narratorToolCalls.id, missing),
							eq(narratorToolCalls.narratorId, args.narratorId),
							eq(narratorToolCalls.toolName, "AskUserQuestion"),
							eq(narratorToolCalls.isFileHistoryCheckpoint, false),
							eq(narratorToolCalls.isInternal, false),
							plain,
							exists(
								db
									.select({ one: sql`1` })
									.from(narratorMessageRefs)
									.where(
										and(
											eq(narratorMessageRefs.narratorId, narratorToolCalls.narratorId),
											eq(narratorMessageRefs.messageId, narratorToolCalls.messageId),
										),
									),
							),
							notExists(
								db
									.select({ one: sql`1` })
									.from(originalCall)
									.innerJoin(
										originalRef,
										and(
											eq(originalRef.narratorId, args.narratorId),
											eq(originalRef.messageId, originalCall.messageId),
										),
									)
									.where(eq(originalCall.id, narratorQuestions.toolCallId)),
							),
						),
					)
					.limit(limit),
				readOptions,
			)
		: [];
	const items = [...originals, ...copies].map(({ summary, ...row }) => ({
		...row,
		questions: questionHeaders(summary),
		awaited: isAsyncQuestionAwaited(row.id),
		canAct: args.canAct,
	}));
	// This count is local to the requested set. Never count the whole conversation.
	return { items, nextCursor: null, openCount: items.filter((q) => q.status === "open").length };
}

/** Summaries avoid loading previews, answers, context and raw event payloads. */
export async function listQuestionSummaries(
	args: NarratorSurfaceReadBudget & {
		narratorId?: string;
		principal?: { userId: string; isAdmin: boolean };
		filter?: QuestionFilter;
		cursor?: string;
		limit?: number;
		/** The old HTTP question surface cannot display or decide typed forms. */
		questionnaireOnly?: boolean;
	},
) {
	if (!args.narratorId && !args.principal)
		throw new Error("Question query requires an owner or principal.");
	const readBudget = narratorSurfaceReadOptions(args);
	const limit = Math.min(Math.max(args.limit ?? 20, 1), 32);
	const conditions = [];
	if (args.principal || args.questionnaireOnly)
		conditions.push(sql`${narratorQuestions.origin} <> 'input_request'`);
	if (args.narratorId) conditions.push(eq(narratorQuestions.narratorId, args.narratorId));
	const pending = sql`${narratorQuestions.status} = 'answered' and ${narratorQuestions.resolutionJson} is null`;
	if (args.filter === "open") conditions.push(eq(narratorQuestions.status, "open"));
	if (args.filter === "pending") conditions.push(pending);
	if (args.filter === "history")
		conditions.push(sql`${narratorQuestions.status} != 'open' and not (${pending})`);
	if (args.cursor) {
		const [createdAt, id] = args.cursor.split("|");
		conditions.push(
			sql`(${narratorQuestions.createdAt}, ${narratorQuestions.id}) < (${createdAt}, ${id})`,
		);
	}
	const rows = await readQuery(
		db
			.select({
				id: narratorQuestions.id,
				narratorId: narratorQuestions.narratorId,
				toolCallId: narratorQuestions.toolCallId,
				toolUseId: narratorQuestions.toolUseId,
				status: narratorQuestions.status,
				origin: narratorQuestions.origin,
				createdAt: narratorQuestions.createdAt,
				answerMessageId: narratorQuestions.answerMessageId,
				context: sql<
					string | null
				>`case when length(cast(${narratorQuestions.context} as blob)) <= ${QUESTION_CONTEXT_MAX_BYTES} then ${narratorQuestions.context} else null end`,
				resolution: sql<
					string | null
				>`case when length(cast(${narratorQuestions.resolutionJson} as blob)) <= ${QUESTION_NOTE_MAX_BYTES + 1024} then ${narratorQuestions.resolutionJson} else null end`,
				withdrawReason: sql<
					string | null
				>`case when length(cast(${narratorQuestions.withdrawReason} as blob)) <= ${QUESTION_NOTE_MAX_BYTES} then ${narratorQuestions.withdrawReason} else null end`,
				resolved: sql<boolean>`${narratorQuestions.resolutionJson} is not null`,
				questions: sql<string>`case when length(cast(${narratorQuestions.summaryJson} as blob)) <= 16384 and json_valid(${narratorQuestions.summaryJson}) then ${narratorQuestions.summaryJson} when length(cast(${narratorQuestions.questionsJson} as blob)) <= ${QUESTION_SNAPSHOT_MAX_BYTES} and json_valid(${narratorQuestions.questionsJson}) then (select json_group_array(json_object('id', json_extract(value, '$.id'), 'header', substr(json_extract(value, '$.header'), 1, 120))) from json_each(${narratorQuestions.questionsJson}) where key < 4) else '[]' end`,
				narratorTitle: narrators.title,
			})
			.from(narratorQuestions)
			.innerJoin(narrators, eq(narratorQuestions.narratorId, narrators.id))
			.where(and(...conditions))
			.orderBy(desc(narratorQuestions.createdAt), desc(narratorQuestions.id))
			.limit(limit + 1),
		{ ...narratorSurfaceReadOptions(readBudget), maxRows: limit + 1 },
	);
	const page = rows.slice(0, limit);
	const owners =
		args.principal && page.length
			? await readQuery(
					db.query.narrators.findMany({
						where: inArray(narrators.id, [...new Set(page.map((row) => row.narratorId))]),
						columns: {
							id: true,
							ownerUserId: true,
							visibility: true,
							writeAudience: true,
							type: true,
							aclRootNarratorId: true,
							contextProjectId: true,
						},
						limit: limit,
					}),
					narratorSurfaceReadOptions(readBudget),
				)
			: [];
	const ownersById = new Map(owners.map((owner) => [owner.id, owner]));
	const items = [];
	const { canReadNarrator, canWriteNarrator } = await import("./narrator-acl");
	for (const row of page) {
		let canAct = true;
		if (args.principal) {
			const narrator = ownersById.get(row.narratorId);
			if (!narrator || !(await canReadNarrator(narrator, args.principal))) continue;
			canAct = await canWriteNarrator(narrator, args.principal);
		}
		items.push({
			...row,
			canAct,
			resolution:
				typeof row.resolution === "string"
					? (JSON.parse(row.resolution) as QuestionResolution)
					: row.resolution,
			resolved: !!row.resolved,
			awaited: isAsyncQuestionAwaited(row.id),
			questions:
				typeof row.questions === "string"
					? (JSON.parse(row.questions) as { id: string; header: string }[])
					: row.questions,
		});
	}
	const last = page.at(-1);
	items.sort((left, right) => Number(right.awaited) - Number(left.awaited));
	return { items, nextCursor: rows.length > limit && last ? `${last.createdAt}|${last.id}` : null };
}

export async function buildPendingQuestionHint(
	narratorId: string,
	locale: Locale = "en",
	options: NarratorSurfaceReadBudget = {},
): Promise<string> {
	const readBudget = narratorSurfaceReadOptions(options);
	const [open, pending] = await Promise.all([
		listQuestionSummaries({ ...readBudget, narratorId, filter: "open", limit: 8 }),
		listQuestionSummaries({ ...readBudget, narratorId, filter: "pending", limit: 8 }),
	]);
	const lines = [
		locale === "zh-CN"
			? "未决问题（Question action=get 读取详情，action=list 分页）："
			: "Unresolved questions (Question action=get for details; action=list for pagination):",
	];
	for (const row of [...open.items, ...pending.items]) {
		const line = JSON.stringify({
			id: row.id,
			status: row.status,
			titles: Array.isArray(row.questions) ? row.questions.map((question) => question.header) : [],
			awaited: row.awaited,
			answerMessageId: row.answerMessageId,
		});
		if (
			new TextEncoder().encode([...lines, line].join("\n")).length >
			QUESTION_HINT_MAX_BYTES - 100
		) {
			lines.push("Additional questions omitted; use Question action=list.");
			break;
		}
		lines.push(line);
	}
	if (open.nextCursor || pending.nextCursor)
		lines.push("Additional questions available via Question action=list.");
	return lines.length === 1 ? "" : lines.join("\n");
}

export async function resolveAsyncQuestion(
	args: NarratorSurfaceReadBudget & {
		id: string;
		narratorId: string;
		answerMessageId: string;
		note: string;
	},
) {
	assertQuestionBudget(args.note, QUESTION_NOTE_MAX_BYTES, "Resolution note");
	if (!args.note.trim()) throw new Error("Resolution note must be non-empty.");
	const detail = await getBoundedQuestionDetail(args.id, {
		...narratorSurfaceReadOptions(args),
		narratorId: args.narratorId,
	});
	if (detail.tooLarge) throw new Error("Question detail exceeds the byte budget.");
	if (!detail.record) return { ok: false as const, reason: "not_found", answerMessageId: null };
	const resolution: QuestionResolution = {
		answerMessageId: args.answerMessageId,
		note: args.note.trim(),
		actor: args.narratorId,
		resolvedAt: new Date().toISOString(),
	};
	const row = db.transaction((tx) => {
		const claimed = tx
			.update(narratorQuestions)
			.set({ resolutionJson: resolution })
			.where(
				and(
					eq(narratorQuestions.id, args.id),
					eq(narratorQuestions.narratorId, args.narratorId),
					eq(narratorQuestions.status, "answered"),
					eq(narratorQuestions.answerMessageId, args.answerMessageId),
					sql`${narratorQuestions.resolutionJson} is null`,
				),
			)
			.returning({ id: narratorQuestions.id })
			.get();
		if (claimed)
			tx.update(narratorQuestionEvents)
				.set({ resolutionJson: resolution })
				.where(
					and(
						eq(narratorQuestionEvents.messageId, args.answerMessageId),
						eq(narratorQuestionEvents.questionId, args.id),
					),
				)
				.run();
		return claimed;
	});
	if (row) {
		const record = { ...detail.record, resolution };
		await broadcastChange(record, "answered");
		return { ok: true as const, record };
	}
	const { record } = await getBoundedQuestionDetail(args.id, { narratorId: args.narratorId });
	if (
		record?.resolution?.answerMessageId === args.answerMessageId &&
		record.resolution.note === args.note.trim() &&
		record.resolution.actor === args.narratorId
	)
		return { ok: true as const, record };
	return {
		ok: false as const,
		reason: record ? "stale" : "not_found",
		answerMessageId: record?.answerMessageId ?? null,
	};
}

export async function supplementAsyncQuestion(
	id: string,
	args: {
		text: string;
		userId?: string | null;
		locale?: Locale;
		answerMessageId?: string;
		expectedAnswerMessageId?: string;
		narratorId?: string;
	} & NarratorSurfaceReadBudget,
) {
	const readBudget = narratorSurfaceReadOptions(args);
	assertQuestionBudget(args.text, QUESTION_ANSWER_MAX_BYTES, "Question supplement");
	if (!args.text.trim()) throw new Error("Supplement must be non-empty.");
	const { record } = await getBoundedQuestionDetail(id, {
		...readBudget,
		narratorId: args.narratorId,
	});
	if (!record || record.origin === "input_request")
		return { ok: false as const, reason: "not_found" };
	if (
		record.status !== "answered" ||
		!record.answerMessageId ||
		((args.expectedAnswerMessageId ?? args.answerMessageId) &&
			record.answerMessageId !== (args.expectedAnswerMessageId ?? args.answerMessageId))
	)
		return { ok: false as const, reason: "stale", answerMessageId: record.answerMessageId };
	const previousAnswerMessageId = record.answerMessageId;
	const seam = await resolveSeam();
	let committed: string | null = null;
	try {
		await deliverDecision(
			record,
			"answered",
			args.locale ?? "en",
			args.userId ?? null,
			seam,
			(tx, messageId) => {
				assertQuestionOwner(tx, record);
				const claimed = tx
					.update(narratorQuestions)
					.set({ answerMessageId: messageId, resolutionJson: null })
					.where(
						and(
							eq(narratorQuestions.id, id),
							eq(narratorQuestions.status, "answered"),
							eq(narratorQuestions.answerMessageId, previousAnswerMessageId),
						),
					)
					.returning({ id: narratorQuestions.id })
					.get();
				if (!claimed) throw new QuestionAlreadyDecidedError();
				// Legacy answered rows predate the association table. Preserve their original
				// event and processing note before replacing the current pointer.
				const previousMessage = tx
					.select({ id: narratorMessages.id })
					.from(narratorMessages)
					.where(
						and(
							eq(narratorMessages.id, previousAnswerMessageId),
							eq(narratorMessages.narratorId, record.narratorId),
							eq(narratorMessages.role, "user"),
						),
					)
					.get();
				if (previousMessage)
					tx.insert(narratorQuestionEvents)
						.values({
							questionId: id,
							messageId: previousAnswerMessageId,
							kind: "answer",
							createdAt: record.decidedAt ?? record.createdAt,
							resolutionJson: record.resolution,
						})
						.onConflictDoNothing()
						.run();
				tx.insert(narratorQuestionEvents)
					.values({
						questionId: id,
						messageId,
						kind: "supplement",
						createdAt: new Date().toISOString(),
					})
					.run();
				committed = messageId;
			},
			args.text,
			readBudget,
		);
	} catch (error) {
		if (error instanceof QuestionAlreadyDecidedError)
			return { ok: false as const, reason: "stale" };
		if (!committed) throw error;
		logger.warn("Question supplement persisted but notification failed", {
			questionId: id,
			error: String(error),
		});
	}
	if (!committed) throw new Error("Supplement delivery did not commit its question association.");
	const updated = { ...record, answerMessageId: committed, resolution: null };
	await broadcastChange(updated, "answered");
	return { ok: true as const, record: updated };
}

/** An open question plus the narrator context the global inbox needs to label it. */
export interface AsyncQuestionWithContext extends AsyncQuestionRecord {
	narratorTitle: string | null;
}

/**
 * Every open question the caller may see, across all narrators.
 *
 * The cross-session view: a user runs several sessions and cannot be expected to open
 * each one to discover it is waiting on them. Awaited questions come first (an agent is
 * blocked on those), then newest.
 *
 * ## Bounded on purpose
 *
 * `HARD_LIMIT` caps the candidate scan, and the reason is the main-thread rule rather
 * than pagination taste: this runs on the same thread as every other request, ACL
 * filtering is per-row, and an unbounded `.all()` over a table that grows with every
 * question asked is exactly the shape that turns into "all requests hang". A user with
 * more than 200 waiting questions has a problem the inbox cannot solve anyway.
 */
export async function listAllOpenAsyncQuestionsForPrincipal(
	principal: {
		userId: string;
		isAdmin: boolean;
	},
	options: NarratorSurfaceReadBudget = {},
): Promise<AsyncQuestionWithContext[]> {
	const readBudget = narratorSurfaceReadOptions(options);
	const HARD_LIMIT = 200;
	const rows = await readQuery(
		db
			.select({
				question: narratorQuestions,
				narratorTitle: narrators.title,
				// The ACL columns, so the filter below needs no second query per row.
				narratorId: narrators.id,
				ownerUserId: narrators.ownerUserId,
				visibility: narrators.visibility,
				writeAudience: narrators.writeAudience,
				type: narrators.type,
				aclRootNarratorId: narrators.aclRootNarratorId,
				contextProjectId: narrators.contextProjectId,
			})
			.from(narratorQuestions)
			.innerJoin(narrators, eq(narratorQuestions.narratorId, narrators.id))
			.where(
				and(
					eq(narratorQuestions.status, "open"),
					sql`${narratorQuestions.origin} <> 'input_request'`,
				),
			)
			.orderBy(desc(narratorQuestions.createdAt), desc(narratorQuestions.id))
			.limit(HARD_LIMIT),
		{ ...narratorSurfaceReadOptions(readBudget), maxRows: HARD_LIMIT },
	);

	const { narratorReadableWhere } = await import("./narrator-acl");
	const readable = rows.length
		? await readQuery(
				db
					.select({ id: narrators.id })
					.from(narrators)
					.where(
						and(
							inArray(narrators.id, [...new Set(rows.map((row) => row.narratorId))]),
							narratorReadableWhere(principal),
						),
					)
					.limit(HARD_LIMIT),
				{ ...narratorSurfaceReadOptions(readBudget), maxRows: HARD_LIMIT },
			)
		: [];
	const readableIds = new Set(readable.map((row) => row.id));
	const visible: AsyncQuestionWithContext[] = [];
	for (const row of rows) {
		if (!readableIds.has(row.narratorId)) continue;
		visible.push({
			...toRecord(row.question),
			narratorTitle: row.narratorTitle,
		});
	}

	visible.sort((a, b) => {
		if (a.awaited !== b.awaited) return a.awaited ? -1 : 1;
		return b.createdAt.localeCompare(a.createdAt);
	});
	return visible;
}

// ─────────────────────────────────────────────────────────────────────────────
// Terminal transitions
// ─────────────────────────────────────────────────────────────────────────────

/** A lost decision race aborts the message transaction as well as the status update. */
class QuestionAlreadyDecidedError extends Error {
	constructor() {
		super("Question already decided");
	}
}

function assertQuestionOwner(
	tx: Parameters<NonNullable<DeliverInjectionOptions["onPersist"]>>[0],
	expected: { id: string; narratorId: string },
) {
	const current = tx
		.select({ narratorId: narratorQuestions.narratorId })
		.from(narratorQuestions)
		.where(eq(narratorQuestions.id, expected.id))
		.get();
	if (!current || current.narratorId !== expected.narratorId) throw new RuntimeReadConflictError();
}

/** Flatten one question's answer for the injected message. */
function buildAnswerItems(record: AsyncQuestionRecord): SideCarAsyncQuestionAnswer[] {
	const answers = record.answers ?? {};
	const items: SideCarAsyncQuestionAnswer[] = [];
	const matchedKeys = new Set<string>();
	const canonicalIds = new Set(record.questions.map((question) => question.id));
	const annotations = record.annotations ?? {};
	for (const question of record.questions) {
		// IDs are canonical. A legacy title may resolve only when it cannot
		// take an answer or annotation belonging to another canonical question ID.
		const answer = Object.hasOwn(answers, question.id)
			? answers[question.id]
			: !canonicalIds.has(question.header) && Object.hasOwn(answers, question.header)
				? answers[question.header]
				: undefined;
		// Include every frozen question and option, even a partially answered item.
		const annotation = Object.hasOwn(annotations, question.id)
			? annotations[question.id]
			: !canonicalIds.has(question.header) && Object.hasOwn(annotations, question.header)
				? annotations[question.header]
				: undefined;
		const notes = annotation?.notes ?? null;
		matchedKeys.add(question.header);
		matchedKeys.add(question.id);
		const legacyKey = (question as { question?: string }).question;
		if (legacyKey) matchedKeys.add(legacyKey);
		const description = question.description?.trim();
		const header = description ? `${question.header}\n${description}` : question.header;
		items.push({
			questionId: question.id,
			answerProvided: answer !== undefined,
			multiSelect: question.multiSelect ?? false,
			header,
			answer: answer ?? "",
			options: question.options?.map((option) => ({
				header: option.header,
				description: option.description,
				hasPreview: !!option.preview,
			})),
			...(notes ? { notes } : {}),
		});
	}
	// Answers whose key matches no known question (a repaired/renamed key) still have
	// to reach the model: dropping them would silently discard something the user typed.
	for (const [key, answer] of Object.entries(answers)) {
		if (matchedKeys.has(key) || record.questions.some((q) => q.header === key || q.id === key)) {
			continue;
		}
		items.push({ header: key, answer });
	}
	return items;
}

/**
 * Deliver a decided question back into the conversation.
 *
 * `interject` while a loop is running, `wakeIfIdle` when it is not — the two halves of
 * "take this up promptly": a running loop is asked to stop at its next tool boundary
 * (it would otherwise not rebuild its history until the next pass), and an idle one is
 * started so the answer is not left sitting until the user happens to send something.
 *
 * Waking IS wanted here, unlike `file-edit-interject`'s deliberate no-wake: the user
 * just answered a question the agent asked, so acting on it is the whole point.
 */
async function deliverDecision(
	record: AsyncQuestionRecord,
	outcome: "answered" | "dismissed",
	locale: Locale,
	userId: string | null,
	seam: QuestionServiceSeam,
	onPersist: NonNullable<DeliverInjectionOptions["onPersist"]>,
	supplement?: string,
	options: NarratorSurfaceReadBudget = {},
): Promise<string> {
	const readBudget = narratorSurfaceReadOptions(options);
	const messageId = generateId();
	const body: SideCarBody = {
		kind: "asyncQuestionAnswers",
		...(record.origin === "input_request" ? { origin: record.origin } : {}),
		questionId: record.id,
		createdAt: record.createdAt,
		context: record.context,
		answerMessageId: messageId,
		...(supplement !== undefined ? { supplement } : {}),
		outcome,
		items: buildAnswerItems(record),
	};
	const { content } = sideCarBodyWithText("async_question", body, locale);
	assertQuestionBudget(content, QUESTION_RECEIPT_MAX_BYTES, "Question receipt");
	const executionPrincipal = await getAsyncQuestionExecutionPrincipal(
		record.id,
		record.narratorId,
		readBudget,
	);
	const narrator = await readQueryFirst(
		db.query.narrators.findMany({
			limit: 1,
			where: eq(narrators.id, record.narratorId),
			columns: { variant: true },
		}),
		{ ...narratorSurfaceReadOptions(readBudget), maxRows: 1 },
	);
	const unknownChildPrincipal =
		!!narrator && isSubagentVariant(narrator.variant) && !executionPrincipal;
	if (unknownChildPrincipal)
		logger.warn(
			"Automatic wake withheld for legacy child question: execution principal is unknown",
			{ narratorId: record.narratorId, questionId: record.id },
		);

	const result = await seam.deliverInjection(record.narratorId, {
		messageId,
		content,
		source: "async_question",
		body,
		role: "user",
		schedule: "none",
		...(executionPrincipal ? { executionPrincipal } : {}),
		locale,
		createdBy: userId,
		onPersist,
	});
	if (!result.messageId) throw new Error("Async question delivery did not persist a message");
	// The commit outlives the HTTP request. Only retries need fresh reads and a read budget.
	await scheduleSavedQuestionDecision(
		{ ...record, answerMessageId: result.messageId },
		seam,
		locale,
		{
			content,
			executionPrincipal,
		},
	);
	return result.messageId;
}

/**
 * The collaborators this module reaches OUT to, as one replaceable seam.
 *
 * Same reasoning as `narrator-injection.ts`'s scheduler seam, and it covers delivery
 * and broadcast too rather than only the session probe — because `mock.module` is
 * PROCESS-wide in Bun. A test that replaces `narrator-injection` or `narrator-ws` to
 * observe this module hands that replacement to every later file in the same run;
 * doing exactly that broke 139 unrelated assertions (buffered messages, attachments)
 * whose suites legitimately use the real modules. A seam the test sets and restores
 * keeps the blast radius inside the test.
 */
async function scheduleSavedQuestionDecision(
	record: AsyncQuestionRecord,
	seam: QuestionServiceSeam,
	locale: Locale,
	source:
		| NarratorSurfaceReadBudget
		| { content: string; executionPrincipal: QuestionExecutionPrincipal | null },
) {
	if (!record.answerMessageId) return { ready: false, started: false };
	const text =
		"content" in source
			? source.content
			: await getBoundedQuestionReceipt(record.answerMessageId, record.narratorId, source);
	if (text === null) {
		notifyQuestionDecided({ ...record, receiptReady: false });
		return { ready: false, started: false };
	}
	try {
		const principal =
			"content" in source
				? source.executionPrincipal
				: await getAsyncQuestionExecutionPrincipal(record.id, record.narratorId, source);
		const delivery = await seam.scheduleQuestionAnswerDelivery(
			record.narratorId,
			record.answerMessageId,
			text,
			principal ?? undefined,
			locale,
		);
		notifyQuestionDecided({ ...record, receiptReady: delivery.ready });
		return delivery;
	} catch (error) {
		// Durable answers must release a blocked Await even when the inbox is full or
		// scheduling fails. Its result carries a bounded full-receipt fallback.
		notifyQuestionDecided({ ...record, receiptReady: false });
		throw error;
	}
}

/** Retry scheduling a committed event without inserting another user-message row. */
export async function retryQuestionAnswerDelivery(
	narratorId: string,
	questionId: string,
	locale: Locale = "en",
	options: NarratorSurfaceReadBudget = {},
) {
	const readBudget = narratorSurfaceReadOptions(options);
	const row = await readQueryFirst(
		db
			.select(questionStateColumns)
			.from(narratorQuestions)
			.where(
				and(eq(narratorQuestions.id, questionId), eq(narratorQuestions.narratorId, narratorId)),
			)
			.limit(1),
		{ ...narratorSurfaceReadOptions(readBudget), maxRows: 1 },
	);
	if (!row || (row.status !== "answered" && row.status !== "dismissed"))
		return { ready: false, started: false };
	return scheduleSavedQuestionDecision(toStateRecord(row), await resolveSeam(), locale, readBudget);
}

export interface QuestionServiceSeam {
	isLoopRunning: (narratorId: string) => boolean;
	scheduleQuestionAnswerDelivery: (
		narratorId: string,
		messageId: string,
		text: string,
		executionPrincipal: QuestionExecutionPrincipal | undefined,
		locale: Locale,
	) => Promise<{ ready: boolean; started: boolean }>;
	deliverInjection: typeof deliverInjection;
	broadcastToNarrator: typeof broadcastToNarrator;
	/**
	 * Raise / clear the semantic "this session needs the user" intent while a question
	 * is being awaited. `waiting_permission` is reused rather than coined anew: the
	 * situation is identical from the user's side (the agent is stalled on their input),
	 * and the notification, favicon and sound paths already key on that reason.
	 */
	emitAttention: (narratorId: string, reason: "waiting_permission") => void;
	emitAttentionResolved: (narratorId: string, reason: "waiting_permission") => void;
}

let serviceSeam: Partial<QuestionServiceSeam> | null = null;

export function setQuestionServiceSeam(
	next: Partial<QuestionServiceSeam> | null,
): Partial<QuestionServiceSeam> | null {
	const previous = serviceSeam;
	serviceSeam = next;
	return previous;
}

/** Resolve the seam, falling back to the real collaborators field by field. */
async function resolveSeam(): Promise<QuestionServiceSeam> {
	const session = serviceSeam?.isLoopRunning
		? { isLoopRunning: serviceSeam.isLoopRunning }
		: await import("./narrator-session");
	return {
		isLoopRunning: session.isLoopRunning,
		scheduleQuestionAnswerDelivery:
			serviceSeam?.scheduleQuestionAnswerDelivery ??
			(async (...args) => {
				const runtime = await import("./narrator-session");
				return runtime.scheduleQuestionAnswerDelivery(...args);
			}),
		deliverInjection: serviceSeam?.deliverInjection ?? deliverInjection,
		broadcastToNarrator: serviceSeam?.broadcastToNarrator ?? broadcastToNarrator,
		emitAttention:
			serviceSeam?.emitAttention ??
			((narratorId, reason) => eventBus.emit({ type: "narrator:attention", narratorId, reason })),
		emitAttentionResolved:
			serviceSeam?.emitAttentionResolved ??
			((narratorId, reason) =>
				eventBus.emit({ type: "narrator:attention_resolved", narratorId, reason })),
	};
}

export interface AnswerAsyncQuestionArgs extends NarratorSurfaceReadBudget {
	answers: Record<string, string>;
	annotations?: Record<string, AsyncQuestionAnnotation> | null;
	userId?: string | null;
	locale?: Locale;
	narratorId?: string;
}

/** Answer an open question, committing the decision with its model-visible message. */
export async function answerAsyncQuestion(
	id: string,
	args: AnswerAsyncQuestionArgs,
): Promise<AsyncQuestionTransition> {
	return decideAsyncQuestion(id, "answered", args);
}

/** Dismissal is also a user instruction and must reach the model durably. */
export async function dismissAsyncQuestion(
	id: string,
	args: Omit<AnswerAsyncQuestionArgs, "answers" | "annotations"> = {},
): Promise<AsyncQuestionTransition> {
	return decideAsyncQuestion(id, "dismissed", args);
}

/**
 * Close a question WITHOUT telling the narrator anything.
 *
 * Unlike a dismiss ("let it decide" — a user instruction the model must see, which is
 * why it is delivered as a message and wakes an idle loop), an ignore is pure inbox
 * hygiene: the narrator typically finished long ago, and waking it to report that its
 * question went unanswered would burn a full request on nothing. So no message is
 * injected and no delivery is scheduled; the row simply leaves `open` and the inbox
 * stops showing it.
 *
 * The state is `withdrawn` (shared with the agent's own cleanup) with `decidedBy` set
 * to the user and a localized reason, so the history view can say WHO closed it.
 *
 * A blocked `Await` IS released (with `status: "withdrawn"`): that loop is already
 * running and parked on this question, so leaving it until its timeout would strand it
 * on a decision that has, in fact, happened.
 */
export async function ignoreAsyncQuestion(
	id: string,
	args: Omit<AnswerAsyncQuestionArgs, "answers" | "annotations"> = {},
): Promise<AsyncQuestionTransition> {
	const readBudget = narratorSurfaceReadOptions(args);
	const row = await readQueryFirst(
		db
			.select(questionStateColumns)
			.from(narratorQuestions)
			.where(
				and(
					eq(narratorQuestions.id, id),
					args.narratorId ? eq(narratorQuestions.narratorId, args.narratorId) : undefined,
				),
			)
			.limit(1),
		{ ...narratorSurfaceReadOptions(readBudget), maxRows: 1 },
	);
	if (!row || row.origin === "input_request") return { ok: false, reason: "not_found" };
	if (row.status !== "open") return { ok: false, reason: "stale" };
	const claimed = db.transaction((tx) => {
		assertQuestionOwner(tx, row);
		return tx
			.update(narratorQuestions)
			.set({
				status: "withdrawn",
				withdrawReason: t("sidecar.asyncQuestionIgnoreReason", args.locale ?? "en"),
				decidedBy: args.userId ?? null,
				decidedAt: new Date().toISOString(),
			})
			.where(and(eq(narratorQuestions.id, id), eq(narratorQuestions.status, "open")))
			.returning(questionStateColumns)
			.all();
	});
	const updated = claimed[0];
	if (!updated) return { ok: false, reason: "stale" };
	const record = toStateRecord(updated);
	await broadcastChange(record, "withdrawn", undefined, readBudget);
	notifyQuestionDecided(record);
	return { ok: true, record };
}

/**
 * No terminal state without a message: the conditional UPDATE runs in the message
 * writer's synchronous transaction, after the message and its history ref are inserted.
 * A failed insert or a lost answer/dismiss/withdraw race rolls everything back. A crash
 * cannot leave an answered question that the model has no history row for.
 */
async function decideAsyncQuestion(
	id: string,
	outcome: "answered" | "dismissed",
	args: Partial<AnswerAsyncQuestionArgs>,
): Promise<AsyncQuestionTransition> {
	const readBudget = narratorSurfaceReadOptions(args);
	const detail = await getBoundedQuestionDetail(id, { ...readBudget, narratorId: args.narratorId });
	if (detail.tooLarge) throw new Error("Question detail exceeds the byte budget.");
	const existing = detail.record;
	if (!existing || existing.origin === "input_request") return { ok: false, reason: "not_found" };
	if (existing.status !== "open") {
		if (existing.status === outcome && existing.decidedBy === (args.userId ?? null)) {
			const retryAnswers =
				outcome === "answered"
					? normalizeQuestionKeys(existing.questions, args.answers ?? {})
					: null;
			const retryAnnotations = args.annotations
				? normalizeQuestionKeys(existing.questions, args.annotations)
				: null;
			if (
				JSON.stringify(existing.answers) === JSON.stringify(retryAnswers) &&
				JSON.stringify(existing.annotations) === JSON.stringify(retryAnnotations)
			) {
				try {
					const delivery = await scheduleSavedQuestionDecision(
						existing,
						await resolveSeam(),
						args.locale ?? "en",
						readBudget,
					);
					return { ok: true, record: { ...existing, receiptReady: delivery.ready } };
				} catch (error) {
					logger.warn("Committed question delivery retry failed", {
						questionId: id,
						error: String(error),
					});
					return { ok: true, record: { ...existing, receiptReady: false } };
				}
			}
		}
		return { ok: false, reason: "stale" };
	}
	const answers =
		outcome === "answered" ? normalizeQuestionKeys(existing.questions, args.answers ?? {}) : null;
	const annotations = args.annotations
		? normalizeQuestionKeys(existing.questions, args.annotations)
		: null;
	assertQuestionBudget({ answers, annotations }, QUESTION_ANSWER_MAX_BYTES, "Question answers");
	return commitQuestionDecision(existing, outcome, answers, annotations, args, readBudget);
}

interface InputClaim {
	canvasId: string | null;
	canvasToolCallId: string | null;
	assignmentVersion: number;
	submissionId: string;
	answer: { message: string; fields: Record<string, unknown> } | null;
	assertAuthorized: (tx: Parameters<NonNullable<DeliverInjectionOptions["onPersist"]>>[0]) => void;
}

/** Typed requests share exactly one writer with questions: event + claim + message + history ref. */
export function commitInputRequest(
	row: QuestionRow,
	args: { userId: string; locale?: Locale; signal?: AbortSignal },
	claim: Omit<InputClaim, "canvasId" | "canvasToolCallId">,
) {
	if (row.origin !== "input_request" || row.status !== "open") throw new RuntimeReadConflictError();
	return commitQuestionDecision(
		toRecord(row),
		claim.answer ? "answered" : "dismissed",
		claim.answer ? { form: JSON.stringify(claim.answer) } : null,
		null,
		args,
		narratorSurfaceReadOptions(args),
		{ ...claim, canvasId: row.canvasId, canvasToolCallId: row.canvasToolCallId },
	);
}

async function commitQuestionDecision(
	existing: AsyncQuestionRecord,
	outcome: "answered" | "dismissed",
	answers: AsyncQuestionRecord["answers"],
	annotations: AsyncQuestionRecord["annotations"],
	args: Partial<AnswerAsyncQuestionArgs>,
	readBudget: NarratorSurfaceReadBudget,
	claim?: InputClaim,
): Promise<AsyncQuestionTransition> {
	const id = existing.id;
	const decided: AsyncQuestionRecord = {
		...existing,
		status: outcome,
		answers,
		annotations,
		resolution: null,
		decidedBy: args.userId ?? null,
		decidedAt: new Date().toISOString(),
	};
	const seam = await resolveSeam();
	let persistedMessageId: string | null = null;
	try {
		decided.answerMessageId = await deliverDecision(
			decided,
			outcome,
			args.locale ?? "en",
			args.userId ?? null,
			seam,
			(tx, messageId) => {
				assertQuestionOwner(tx, existing);
				claim?.assertAuthorized(tx);
				const claimed = tx
					.update(narratorQuestions)
					.set({
						status: outcome,
						answersJson: claim ? claim.answer : decided.answers,
						...(claim ? { submissionId: claim.submissionId } : {}),
						annotationsJson: decided.annotations,
						decidedBy: decided.decidedBy,
						decidedAt: decided.decidedAt,
						answerMessageId: messageId,
						resolutionJson: null,
					})
					.where(
						and(
							eq(narratorQuestions.id, id),
							eq(narratorQuestions.status, "open"),
							eq(narratorQuestions.origin, existing.origin),
							claim
								? and(
										eq(narratorQuestions.assignedUserId, args.userId ?? ""),
										eq(narratorQuestions.assignmentVersion, claim.assignmentVersion),
										eq(narratorQuestions.toolCallId, existing.toolCallId),
										eq(narratorQuestions.toolUseId, existing.toolUseId),
										sql`${narratorQuestions.canvasId} is ${claim.canvasId}`,
										sql`${narratorQuestions.canvasToolCallId} is ${claim.canvasToolCallId}`,
									)
								: undefined,
						),
					)
					.returning({ id: narratorQuestions.id })
					.get();
				if (!claimed) throw new QuestionAlreadyDecidedError();
				tx.insert(narratorQuestionEvents)
					.values({
						questionId: id,
						messageId,
						kind: outcome === "answered" ? "answer" : "dismissal",
						createdAt: decided.decidedAt ?? new Date().toISOString(),
					})
					.run();
				persistedMessageId = messageId;
			},
			undefined,
			readBudget,
		);
	} catch (error) {
		if (error instanceof QuestionAlreadyDecidedError) {
			return { ok: false, reason: "stale" };
		}
		// Enrichment/broadcast can fail AFTER the transaction commits. Only this exact
		// message id proves our decision is durable; a concurrent winner is not ours.
		const stored = persistedMessageId ? await getAsyncQuestion(id) : null;
		if (!stored?.answerMessageId || stored.answerMessageId !== persistedMessageId) throw error;
		decided.answerMessageId = stored.answerMessageId;
		logger.warn("Async question committed but post-delivery notification failed", {
			questionId: id,
			error: String(error),
		});
	}
	try {
		await broadcastChange(decided, outcome);
	} catch (error) {
		logger.warn("Failed to broadcast committed async question decision", {
			questionId: id,
			error: String(error),
		});
	}
	return { ok: true, record: decided };
}

/**
 * Withdraw questions the AGENT no longer needs answered.
 *
 * Scoped to the calling narrator's own rows: a withdraw is the agent tidying up after
 * itself, never a way to reach another session's inbox. No message is delivered — the
 * agent already knows, and the user does not need a notification that a question they
 * had not answered went away (the inbox simply stops showing it).
 */
export async function withdrawAsyncQuestions(
	narratorId: string,
	ids: string[],
	reason?: string,
): Promise<{ withdrawn: string[]; skipped: string[] }> {
	assertQuestionBudget(reason ?? "", QUESTION_NOTE_MAX_BYTES, "Withdrawal reason");
	if (ids.length > 100) throw new Error("Withdraw at most 100 questions per call.");
	const unique = [...new Set(ids.filter((id) => typeof id === "string" && id.length > 0))];
	if (unique.length === 0) return { withdrawn: [], skipped: [] };

	const rows = await db
		.update(narratorQuestions)
		.set({
			status: "withdrawn",
			withdrawReason: reason?.trim() || null,
			decidedBy: "agent",
			decidedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(narratorQuestions.narratorId, narratorId),
				eq(narratorQuestions.status, "open"),
				inArray(narratorQuestions.id, unique),
			),
		)
		.returning(questionStateColumns);

	const owner = rows.length ? ((await readQuestionBroadcastOwner(narratorId)) ?? null) : null;
	const withdrawn = new Set<string>();
	for (const row of rows) {
		const record = toStateRecord(row);
		withdrawn.add(record.id);
		await broadcastChange(record, "withdrawn", owner);
		// A withdraw also ends a wait: the agent that withdrew may not be the one
		// blocked on it (a withdraw can arrive from a later turn), and leaving that
		// waiter parked until its timeout would strand it on a question that is gone.
		notifyQuestionDecided(record);
	}
	return {
		withdrawn: [...withdrawn],
		skipped: unique.filter((id) => !withdrawn.has(id)),
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Awaiting a decision
// ─────────────────────────────────────────────────────────────────────────────

function retainAwait(narratorId: string, questionId: string): void {
	const ids = awaitedByNarrator.get(narratorId) ?? new Set<string>();
	ids.add(questionId);
	awaitedByNarrator.set(narratorId, ids);
	awaitedQuestions.set(questionId, (awaitedQuestions.get(questionId) ?? 0) + 1);
}

function releaseAwait(narratorId: string, questionId: string): void {
	const next = (awaitedQuestions.get(questionId) ?? 0) - 1;
	if (next > 0) awaitedQuestions.set(questionId, next);
	else {
		awaitedQuestions.delete(questionId);
		const ids = awaitedByNarrator.get(narratorId);
		ids?.delete(questionId);
		if (ids?.size === 0) awaitedByNarrator.delete(narratorId);
	}
}

export type AwaitQuestionStatus = "answered" | "dismissed" | "withdrawn" | "timeout" | "aborted";

export interface AwaitAsyncQuestionResult {
	status: AwaitQuestionStatus;
	record: AsyncQuestionRecord;
}

/**
 * Block until an open question is decided.
 *
 * ## Why this changes what the question MEANS
 *
 * An unawaited async question is explicitly not urgent — that is the whole feature, and
 * why it raises no attention and leaves the narrator out of `waiting`. The moment the
 * agent awaits one, that stops being true: it is now stalled on the user exactly like a
 * blocking prompt. So a wait raises `narrator:attention` (the same intent a permission
 * request uses, so the existing notification/favicon/sound path picks it up) and clears
 * it on the way out.
 *
 * Not reused: `narrator.status = "waiting"`. That field is owned by the permission gate
 * and read by consumers that assume an in-memory pending permission exists for it (the
 * composer send gate, the Enter-key binding, the pending-permission REST fallback). An
 * awaited question has no such row, so borrowing the status would make those paths
 * reference a request that does not exist.
 *
 * A timeout ends the WAIT, never the question: the row stays open, and the agent is told
 * it may await again — same contract as a background bash task.
 */
export async function awaitAsyncQuestion(opts: {
	questionId: string;
	narratorId: string;
	timeoutMs: number;
	signal?: AbortSignal;
	/** Distinguishes "the wait timed out" from "the parent was interrupted". */
	timeoutSignal?: AbortSignal;
}): Promise<AwaitAsyncQuestionResult | { status: "not_found" }> {
	const { questionId, narratorId, timeoutMs, signal, timeoutSignal } = opts;
	const bounded = await getBoundedOpenAsyncQuestion(
		questionId,
		QUESTION_RECEIPT_MAX_BYTES + 4096,
		null,
		narratorId,
	);
	if (bounded.tooLarge)
		throw new Error(
			"Question exceeds the bounded Await detail budget; use Question action=get for controlled retrieval.",
		);
	const existing = bounded.record;
	if (!existing) return { status: "not_found" };
	// Already decided → answer immediately. A wait here could only time out, because the
	// event that would end it has already fired.
	if (existing.status !== "open") {
		return { status: existing.status as AwaitQuestionStatus, record: existing };
	}

	if (signal?.aborted || timeoutSignal?.aborted) {
		return { status: signal?.aborted ? "aborted" : "timeout", record: existing };
	}
	const seam = await resolveSeam();
	retainAwait(narratorId, questionId);
	try {
		// Announce urgency before the attention intent, with cleanup covering both.
		await broadcastChange(existing, "awaited");
		seam.emitAttention(narratorId, "waiting_permission");
		return await new Promise<AwaitAsyncQuestionResult>((resolve, reject) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (result: AwaitAsyncQuestionResult) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(result);
			};

			const onDecided = (event: { questionId: string; record: AsyncQuestionRecord }) => {
				if (event.questionId !== questionId) return;
				finish({
					status: event.record.status as AwaitQuestionStatus,
					record: event.record,
				});
			};

			const onAbort = () => {
				// A parent interrupt and our own timeout arrive on different signals so the
				// two can be reported differently: the agent should keep waiting after a
				// timeout, but must not after being interrupted.
				const timedOut = timeoutSignal?.aborted === true && signal?.aborted !== true;
				finish({
					status: timedOut ? "timeout" : "aborted",
					record: existing,
				});
			};

			const cleanup = () => {
				if (timer !== undefined) clearTimeout(timer);
				questionDecidedListeners.delete(onDecided);
				signal?.removeEventListener("abort", onAbort);
				timeoutSignal?.removeEventListener("abort", onAbort);
			};

			questionDecidedListeners.add(onDecided);
			signal?.addEventListener("abort", onAbort, { once: true });
			timeoutSignal?.addEventListener("abort", onAbort, { once: true });
			// Abort events are not replayed to late listeners. Re-check after registering
			// to cover cancellation during the async reads/broadcast above.
			if (signal?.aborted || timeoutSignal?.aborted) {
				onAbort();
				return;
			}

			// Guard against a decision that landed between the status read above and the
			// listener registration: without this the wait would hang until its timeout on
			// a question that is already answered.
			void getBoundedOpenAsyncQuestion(
				questionId,
				QUESTION_RECEIPT_MAX_BYTES + 4096,
				null,
				narratorId,
			)
				.then(({ record: fresh }) => {
					if (fresh && fresh.status !== "open") {
						finish({ status: fresh.status as AwaitQuestionStatus, record: fresh });
					}
				})
				.catch((error) => {
					if (settled) return;
					settled = true;
					cleanup();
					reject(error);
				});

			if (timeoutMs > 0 && !timeoutSignal) {
				// Only used by callers that did not bring their own reschedulable deadline
				// (the Await tool does). Kept so the primitive is usable on its own.
				timer = setTimeout(() => finish({ status: "timeout", record: existing }), timeoutMs);
			}
		});
	} finally {
		releaseAwait(narratorId, questionId);
		seam.emitAttentionResolved(narratorId, "waiting_permission");
		// Re-broadcast so the inbox drops the "agent is waiting" flag even when the wait
		// ended without a decision (timeout / interrupt).
		const latest =
			(
				await getBoundedOpenAsyncQuestion(
					questionId,
					QUESTION_RECEIPT_MAX_BYTES + 4096,
					null,
					narratorId,
				)
			).record ?? existing;
		if (latest.status === "open") await broadcastChange(latest, "await_ended");
	}
}

/**
 * In-process listeners for "this question was decided".
 *
 * A local set rather than the shared `eventBus`: the payload is a full question record,
 * and the bus's event union is a cross-service contract that external integrations also
 * consume. Nothing outside this module needs to observe a decision — the WS broadcast
 * already covers clients — so a private notifier keeps the bus free of an event with no
 * second consumer.
 */
type QuestionDecidedListener = (event: { questionId: string; record: AsyncQuestionRecord }) => void;

const questionDecidedListeners = hotSafe(
	"narrafork:asyncQuestionDecidedListeners",
	() => new Set<QuestionDecidedListener>(),
);

/** Subscribe to every committed decision; callers must filter by narratorId. */
export function subscribeAsyncQuestionDecisions(listener: QuestionDecidedListener): () => void {
	questionDecidedListeners.add(listener);
	return () => questionDecidedListeners.delete(listener);
}

/** Wake any waiter blocked on this question. Never throws into the decision path. */
export async function notifyQuestionHistoryChanged(
	narratorId: string,
	questionIds: string[],
): Promise<void> {
	const readBudget = narratorSurfaceReadOptions();
	const unique = [...new Set(questionIds)];
	if (!unique.length) return;
	const owner = (await readQuestionBroadcastOwner(narratorId, readBudget)) ?? null;
	for (let index = 0; index < unique.length; index += 32) {
		if (index > 0) await new Promise<void>((resolve) => setImmediate(resolve));
		const ids = unique.slice(index, index + 32);
		const rows = await readQuery(
			db
				.select(questionStateColumns)
				.from(narratorQuestions)
				.where(
					and(inArray(narratorQuestions.id, ids), eq(narratorQuestions.narratorId, narratorId)),
				)
				.limit(ids.length),
			{ ...narratorSurfaceReadOptions(readBudget), maxRows: ids.length },
		);
		const byId = new Map(rows.map((row) => [row.id, row]));
		for (const id of ids) {
			const row = byId.get(id);
			const record: AsyncQuestionRecord = row
				? toStateRecord(row)
				: {
						id,
						narratorId,
						toolCallId: "",
						toolUseId: "",
						questions: [],
						answers: null,
						annotations: null,
						context: null,
						resolution: null,
						withdrawReason: "history removed",
						status: "withdrawn",
						origin: "agent_async",
						answerMessageId: null,
						decidedBy: null,
						decidedAt: null,
						createdAt: "",
						awaited: isAsyncQuestionAwaited(id),
					};
			await broadcastChange(
				record,
				record.status === "withdrawn"
					? "withdrawn"
					: record.status === "dismissed"
						? "dismissed"
						: record.status === "open"
							? "opened"
							: "answered",
				owner,
			);
			if (record.status !== "open") notifyQuestionDecided(record);
		}
	}
}

function notifyQuestionDecided(record: AsyncQuestionRecord): void {
	for (const listener of [...questionDecidedListeners]) {
		try {
			listener({ questionId: record.id, record });
		} catch (err) {
			logger.warn("Async question waiter threw while being notified", {
				questionId: record.id,
				error: String(err),
			});
		}
	}
}
