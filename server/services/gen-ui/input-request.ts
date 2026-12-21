import { isDeepStrictEqual } from "node:util";
import { activeDatabaseBackend, db } from "@server/db";
import { narratorQuestions, narrators, narratorToolCalls, users } from "@server/db/schema";
import { readQueryFirst } from "@server/db/worker-read";
import type { ToolContext } from "@server/lib/agent/types";
import { AppError } from "@server/lib/errors";
import { generateId } from "@server/lib/id";
import type { Locale } from "@server/lib/prompt-i18n";
import type {
	GenUiRequestDefinition,
	GenUiRequestDetail,
	GenUiRequestReceipt,
	GenUiRequestSubmission,
} from "@shared/gen-ui-request";
import { QUESTION_ANSWER_MAX_BYTES, QUESTION_SNAPSHOT_MAX_BYTES } from "@shared/question-protocol";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { assertRuntimeCanAskQuestion, runtimePolicyForContext } from "../agent-runtime/policy";
import { notifyHumanAttentionChanged } from "../human-attention-events";
import {
	assertNarratorCanAskQuestion,
	commitInputRequest,
	parseQuestionExecutionPrincipal,
} from "../narrator-question-service";
import { getNarratorMessageRefsPort } from "../narrator-refs/store";
import { isOutlineEnabled } from "../outline/feature";
import { bindPlaceholders, grantPrincipalText, narratorWritableText } from "../read/acl-sql";
import { recordTeamPersonDecision } from "../teams/team-decisions";
import { validateGenUiRequestAnswer, validateGenUiRequestDefinition } from "./request-definition";

const missing = () => new AppError("Input request not found", 404, "UI_REQUEST_NOT_FOUND");
const conflict = () => new AppError("This input request has changed", 409, "UI_REQUEST_CHANGED");

/** Receipt placement and startup recovery must use the same store as the claim. */
export function assertInputRequestBackend() {
	if (activeDatabaseBackend !== "sqlite" || getNarratorMessageRefsPort())
		throw new AppError(
			"Input delivery is not available on this backend",
			503,
			"UI_REQUEST_UNAVAILABLE",
		);
}

type Actor = { narratorId: string; userId: string; signal?: AbortSignal };
type Lookup = Actor & { requestId: string };
type Row = typeof narratorQuestions.$inferSelect;
type Reader = Pick<typeof db, "select">;

// HTTP authorization runs before a Worker read and several awaits. Recheck the current
// user, narrator ACL (including the subagent's ACL root) and coordinator project write
// at the actual point of use. These are indexed point probes, not a list query.
function assertActor(tx: Reader, { narratorId, userId, signal }: Actor) {
	assertInputRequestBackend();
	signal?.throwIfAborted();
	const writable = bindPlaceholders(narratorWritableText("narrators"), userId);
	const projectWriter = bindPlaceholders(grantPrincipalText("rg"), userId);
	const row = tx
		.select({ id: narrators.id, type: narrators.type, taskBackend: narrators.taskBackend })
		.from(narrators)
		.innerJoin(users, eq(users.id, userId))
		.where(
			and(
				eq(narrators.id, narratorId),
				isNull(narrators.deletedAt),
				ne(narrators.status, "archived"),
				sql`(${users.role} = 'admin' or (${writable} and not exists (
				select 1 from project_teams rt left join projects rp on rp.id = rt.project_id
				where rt.narrator_id = ${narrators.id} and (rp.id is null or
					((rp.owner_user_id is null or rp.owner_user_id <> ${userId}) and not exists (
						select 1 from acl_grants rg where rg.scope_type = 'project' and rg.scope_id = rp.id
						and rg.domain_kind is null and rg.capability in ('write','manage') and ${projectWriter}
					)))
			)))`,
			),
		)
		.limit(1)
		.get();
	if (!row) throw missing();
	return row;
}

function sourceCall(
	tx: Reader,
	owner: { narratorId: string; toolUseId: string; toolCallId: string },
) {
	return tx
		.select({ attempt: narratorToolCalls.executionAttempt, status: narratorToolCalls.status })
		.from(narratorToolCalls)
		.where(
			and(
				eq(narratorToolCalls.id, owner.toolCallId),
				eq(narratorToolCalls.narratorId, owner.narratorId),
				eq(narratorToolCalls.toolUseId, owner.toolUseId),
				eq(narratorToolCalls.toolName, "GenUI"),
				isNull(narratorToolCalls.executionOriginToolCallId),
			),
		)
		.limit(1)
		.get();
}

/** The tool returns the committed request id, not an answer or a live Promise. */
export async function openGenUiRequest(ctx: ToolContext, definition: GenUiRequestDefinition) {
	assertInputRequestBackend();
	const { narratorId, userId, currentToolUseId: toolUseId, toolCallBinding: binding, signal } = ctx;
	if (
		ctx.bot ||
		!userId ||
		!toolUseId ||
		!binding?.toolCallId ||
		!Number.isSafeInteger(binding.attempt) ||
		binding.attempt < 1
	)
		throw new Error(
			"An input request requires a signed-in initiator and a persistent tool attempt.",
		);
	assertRuntimeCanAskQuestion(runtimePolicyForContext(ctx));
	validateGenUiRequestDefinition(definition);
	const principal = parseQuestionExecutionPrincipal({
		version: 1,
		userId,
		scheduledTaskId: ctx.scheduledTaskId,
		crossRecallRestricted: ctx.crossRecallRestricted,
	});
	if (!principal) throw new Error("Missing execution principal");
	const owner = { narratorId, toolUseId, toolCallId: binding.toolCallId };
	await assertNarratorCanAskQuestion(narratorId);
	await ctx.recheckAuthorization?.();
	ctx.assertWorkspaceCurrent?.();
	ctx.assertFinalExecutionPermission?.();
	const result = db.transaction((tx) => {
		const narrator = assertActor(tx, { narratorId, userId, signal });
		if (isOutlineEnabled() && narrator.taskBackend === "outline" && narrator.type !== "subagent")
			throw new Error("Use Ask under the relevant outline task instead.");
		const call = sourceCall(tx, owner);
		if (!call || call.attempt !== binding.attempt) throw conflict();
		const previous = tx
			.select({
				id: narratorQuestions.id,
				status: narratorQuestions.status,
				origin: narratorQuestions.origin,
				narratorId: narratorQuestions.narratorId,
				toolUseId: narratorQuestions.toolUseId,
				principal: narratorQuestions.executionPrincipalJson,
			})
			.from(narratorQuestions)
			.where(eq(narratorQuestions.toolCallId, owner.toolCallId))
			.limit(1)
			.get();
		if (previous) {
			if (
				previous.origin !== "input_request" ||
				previous.narratorId !== narratorId ||
				previous.toolUseId !== toolUseId ||
				!isDeepStrictEqual(parseQuestionExecutionPrincipal(previous.principal), principal)
			)
				throw conflict();
			return { requestId: previous.id, status: previous.status, created: false };
		}
		if (call.status !== "running") throw conflict();
		const requestId = generateId();
		tx.insert(narratorQuestions)
			.values({
				...owner,
				id: requestId,
				origin: "input_request",
				status: "open",
				assignedUserId: userId,
				executionPrincipalJson: principal,
				questionsJson: definition,
				context: definition.context,
				summaryJson: [{ id: "form", header: definition.title }],
				createdAt: new Date().toISOString(),
			})
			.run();
		return { requestId, status: "open", created: true };
	});
	if (result.created) notifyHumanAttentionChanged();
	return { requestId: result.requestId, status: result.status };
}

function match({ narratorId, userId, requestId }: Lookup) {
	return and(
		eq(narratorQuestions.id, requestId),
		eq(narratorQuestions.narratorId, narratorId),
		eq(narratorQuestions.assignedUserId, userId),
		eq(narratorQuestions.origin, "input_request"),
	);
}

async function readRequest(
	args: Lookup,
): Promise<{ row: Row; definition: GenUiRequestDefinition }> {
	assertInputRequestBackend();
	const row = await readQueryFirst(
		db
			.select()
			.from(narratorQuestions)
			.where(
				and(
					match(args),
					sql`octet_length(${narratorQuestions.questionsJson}) <= ${QUESTION_SNAPSHOT_MAX_BYTES}`,
					sql`coalesce(octet_length(${narratorQuestions.answersJson}),0) <= ${QUESTION_ANSWER_MAX_BYTES}`,
				),
			)
			.limit(1),
		{ executionPolicy: "worker-required", signal: args.signal, maxRows: 1, timeoutMs: 5000 },
	);
	if (!row) throw missing();
	const definition = row.questionsJson as GenUiRequestDefinition;
	if (
		!definition ||
		definition.version !== 1 ||
		typeof definition.source !== "string" ||
		typeof definition.title !== "string" ||
		typeof definition.context !== "string"
	)
		throw missing();
	return { row, definition };
}

function checkCurrent(args: Lookup, row: Row) {
	assertActor(db, args);
	const current = db
		.select({
			status: narratorQuestions.status,
			assignmentVersion: narratorQuestions.assignmentVersion,
			answerMessageId: narratorQuestions.answerMessageId,
		})
		.from(narratorQuestions)
		.where(match(args))
		.limit(1)
		.get();
	if (!current || !sourceCall(db, row)) throw missing();
	if (
		row.status !== current.status ||
		row.assignmentVersion !== current.assignmentVersion ||
		row.answerMessageId !== current.answerMessageId
	)
		throw conflict();
}

export async function getGenUiRequest(args: Lookup): Promise<GenUiRequestDetail> {
	const { row, definition } = await readRequest(args);
	if (row.status === "open") validateGenUiRequestDefinition(definition);
	checkCurrent(args, row);
	return {
		requestId: row.id,
		narratorId: row.narratorId,
		toolUseId: row.toolUseId,
		toolCallId: row.toolCallId,
		revision: definition.version,
		assignmentVersion: row.assignmentVersion,
		status: row.status,
		title: definition.title,
		context: definition.context,
		size: definition.size,
		...(row.status === "open" ? { source: definition.source } : {}),
		submissionId: row.decidedBy === args.userId ? row.submissionId : null,
		answerMessageId: row.answerMessageId,
		decidedAt: row.decidedAt,
	};
}

export async function submitGenUiRequest(
	args: Lookup & { submission: GenUiRequestSubmission; locale?: Locale },
): Promise<GenUiRequestReceipt> {
	const { submission, requestId, userId, narratorId } = args;
	if (submission.status !== "submitted" && submission.status !== "closed")
		throw new AppError("Invalid submission", 400, "UI_REQUEST_INVALID");
	const { row, definition } = await readRequest(args);
	if (
		submission.revision !== definition.version ||
		submission.assignmentVersion !== row.assignmentVersion
	)
		throw conflict();
	const { submissionId, assignmentVersion } = submission;
	const answer =
		submission.status === "submitted"
			? { message: submission.message, fields: submission.fields }
			: null;
	const status = answer ? "answered" : "dismissed";
	const receipt = (answerMessageId: string): GenUiRequestReceipt => ({
		ok: true,
		requestId,
		status,
		submissionId,
		answerMessageId,
	});
	// Never re-schedule or write an event on a retry, even if two copies raced in flight.
	const replay = (saved: Row) => {
		checkCurrent(args, saved);
		if (
			saved.status !== status ||
			saved.decidedBy !== userId ||
			saved.submissionId !== submissionId ||
			saved.assignmentVersion !== assignmentVersion ||
			!saved.answerMessageId ||
			!isDeepStrictEqual(saved.answersJson, answer)
		)
			throw conflict();
		return receipt(saved.answerMessageId);
	};
	if (row.status !== "open") return replay(row);
	if (answer) {
		try {
			validateGenUiRequestAnswer(definition, answer.fields, answer.message);
		} catch {
			throw new AppError("Invalid input request answer", 400, "UI_REQUEST_INVALID");
		}
	}
	const result = await commitInputRequest(row, args, {
		submissionId,
		assignmentVersion,
		answer,
		assertAuthorized(tx) {
			assertActor(tx, args);
			if (!sourceCall(tx, row)) throw missing();
		},
	});
	if (!result.ok || !result.record.answerMessageId) return replay((await readRequest(args)).row);
	recordTeamPersonDecision({
		requestId,
		questionId: requestId,
		userId,
		target: { narratorId, toolName: "GenUI" },
		decision: answer ? "allow" : "deny",
		kind: answer ? "question.answered" : "question.dismissed",
	});
	return receipt(result.record.answerMessageId);
}
