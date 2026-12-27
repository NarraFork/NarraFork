import { isCanvasRef } from "@shared/canvas";
import { CANVAS_TOOL_NAME, isCanvasToolName } from "@shared/gen-ui-tool-policy";
import {
	HUMAN_ATTENTION_CURSOR_MAX_CHARS,
	HUMAN_ATTENTION_DEFAULT_PAGE_SIZE,
	HUMAN_ATTENTION_DETAIL_MAX_BYTES,
	HUMAN_ATTENTION_MAX_PAGE_SIZE,
	type HumanAttentionItem,
	type HumanAttentionPage,
	isSessionAttentionCursor,
	isSessionQuestionCursor,
	type SessionAttentionCursor,
	type SessionQuestionCursor,
} from "@shared/human-attention";
import { outlinePlanSubmissionOf } from "@shared/outline-plan-submission";
import { and, eq, inArray, sql, type SQLWrapper } from "drizzle-orm";
import { db } from "../db";
import {
	artifacts,
	narratorQuestions,
	narrators,
	narratorToolCalls,
	projects,
	projectTeams,
} from "../db/schema";
import { readDbAll, readQuery, readQueryFirst } from "../db/worker-read";
import {
	getTaskReflectionAwaitingUser,
	iterateTaskReflectionsAwaitingUser,
	taskReflectionRequestForCall,
} from "../lib/agent/tools/task-reflection";
import { toDatabaseReadUnavailablePayload } from "../lib/app-error-response";
import { DbReadError } from "../lib/db-worker/errors";
import { NotFoundError, ValidationError } from "../lib/errors";
import { logger } from "../lib/logger";
import {
	type ApiExecutionTarget,
	toolCallWithExecutionTargets,
} from "../lib/tool-execution-target-projection";
import { getSessionKitAttention } from "./gen-ui/kit-requests";
import { sharesCanvasTree, visibleCanvasCall } from "./gen-ui/receipt";
import { type SessionPosition, sessionPositionCodec } from "./human-attention-cursor";
import { canWriteNarrator, type NarratorPrincipal, narratorReadableWhere } from "./narrator-acl";
import { isPendingPlanReflectionAvailable } from "./narrator-permission";
import { narratorProjectIdColumn } from "./narrator-project";
import {
	type AsyncQuestionRecord,
	getBoundedOpenAsyncQuestion,
	isAsyncQuestionAwaited,
	listAwaitedAsyncQuestionIds,
} from "./narrator-question-service";
import { pendingDangerReflections, pendingPermissions } from "./narrator-session-state";
import { projectReadableWhere, resolveProjectGate } from "./project-acl";

const QUESTION_HEADER_CHARS = 120;
const SUMMARY_CHARS = 240;
const TITLE_CHARS = 160;
const CANDIDATE_BUDGET = 400;
const LIST_TIME_BUDGET_MS = 2_000;

/** Structurally compatible with the UI's PendingPermission, without importing frontend code. */
export interface HumanAttentionPermission {
	id: string;
	toolName: string;
	toolUseId: string;
	ownerNarratorId: string;
	parentToolUseId?: string | null;
	subagentNarratorId?: string | null;
	inputJson: Record<string, unknown>;
	decisionReason?: string;
	suggestions?: unknown[];
	executionDeviceId?: string | null;
	executionCwd?: string | null;
	resolvedFilePath?: string | null;
	executionTarget?: ApiExecutionTarget | null;
	executionTargets?: ApiExecutionTarget[];
	executionPlan?: Record<string, unknown> | null;
	deviceSelectionSource?: "explicit" | "session_default" | "local_default" | null;
	reflectionDeadline?: number;
	/** ExitPlanMode only: the raising loop still holds a reflection runner (计划反思 button). */
	planReflectionAvailable?: boolean;
}

export interface HumanAttentionDetail {
	item: HumanAttentionItem;
	question?: AsyncQuestionRecord;
	permission?: HumanAttentionPermission;
	/** Never accompanied by a partially readable/approvable payload. */
	tooLarge?: boolean;
}

type Cursor =
	| { v: 1; phase: "live"; after: string }
	| { v: 1; phase: "outline"; after: string }
	| { v: 1; phase: "questions"; narratorId: string; questionId: string }
	| SessionQuestionCursor
	| SessionAttentionCursor;

function encodeCursor(cursor: Cursor): string {
	return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(value?: string): Cursor {
	if (!value) return { v: 1, phase: "live", after: "" };
	if (value.length <= HUMAN_ATTENTION_CURSOR_MAX_CHARS && /^[A-Za-z0-9_-]+$/.test(value)) {
		try {
			const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
			if (
				(isSessionQuestionCursor(parsed) || isSessionAttentionCursor(parsed)) &&
				encodeCursor(parsed) === value
			)
				return parsed;
			if (parsed && typeof parsed === "object") {
				const c = parsed as Record<string, unknown>;
				const key = (v: unknown): v is string => typeof v === "string" && v.length <= 256;
				if (c.v === 1 && c.phase === "live" && key(c.after)) {
					return { v: 1, phase: "live", after: c.after };
				}
				if (c.v === 1 && c.phase === "outline" && key(c.after)) {
					return { v: 1, phase: "outline", after: c.after };
				}
				if (c.v === 1 && c.phase === "questions" && key(c.narratorId) && key(c.questionId)) {
					return { v: 1, phase: "questions", narratorId: c.narratorId, questionId: c.questionId };
				}
			}
		} catch {
			/* Invalid cursors never silently restart at the first page. */
		}
	}
	throw new ValidationError("Invalid human attention cursor");
}

function parseId(
	id: string,
): { source: "question" | "permission" | "outline"; requestId: string } | null {
	const match = /^(question|permission):([A-Za-z0-9_-]{1,200})$/.exec(id);
	if (match)
		return { source: match[1] as "question" | "permission", requestId: match[2] as string };
	const outline = /^outline:([qpd]:[A-Za-z0-9_-]{1,200})$/.exec(id);
	return outline ? { source: "outline", requestId: outline[1] as string } : null;
}

const projectColumns = {
	projectId: projects.id,
	projectName: sql<string | null>`substr(${projects.name}, 1, ${TITLE_CHARS})`,
};

// A readable session (notably a subagent's root ACL) does not imply project access.
const readableProject = (principal: NarratorPrincipal) =>
	and(eq(projects.id, narratorProjectIdColumn), projectReadableWhere(principal));

/** Outline owns the decision and its permissions. Only enrich visible source sessions. */
async function outlineItems(
	principal: NarratorPrincipal,
	{ read }: RequestContext,
	requestId?: string,
) {
	const { listOutlineAttention, readOutlineAttention } = await import("./outline/inbox");
	const items = requestId
		? await readOutlineAttention(principal, requestId, read)
		: await listOutlineAttention(principal, { read });
	// Hidden sources and the combined digest have no narrator ID. One bounded batch,
	// not a permission lookup per outline row.
	const ids = [...new Set(items.map((item) => item.narratorId).filter(Boolean))];
	if (!ids.length) return items;
	const rows = await readQuery(
		db
			.select({ narratorId: narrators.id, ...projectColumns })
			.from(narrators)
			.innerJoin(projects, readableProject(principal))
			.where(and(inArray(narrators.id, ids), narratorReadableWhere(principal)))
			.limit(ids.length),
		{ executionPolicy: "worker-required", ...read, maxRows: ids.length },
	);
	const bySession = new Map(rows.map(({ narratorId, ...project }) => [narratorId, project]));
	return items.map((item) => ({ ...item, ...bySession.get(item.narratorId) }));
}

const narratorColumns = {
	id: narrators.id,
	status: narrators.status,
	deletedAt: narrators.deletedAt,
	title: sql<string | null>`substr(${narrators.title}, 1, ${TITLE_CHARS})`,
	parentNarratorId: narrators.parentNarratorId,
	aclRootNarratorId: narrators.aclRootNarratorId,
	contextProjectId: narrators.contextProjectId,
	...projectColumns,
	// Team membership and the coordinator's drive gate are independent of display grouping.
	coordinatorProjectId: projectTeams.projectId,
	teamWorker: sql<number>`${narrators.type} = 'subagent' and exists (
		select 1 from ${projectTeams} root_team where root_team.narrator_id = ${narrators.aclRootNarratorId}
	)`,
	type: narrators.type,
	ownerUserId: narrators.ownerUserId,
	visibility: narrators.visibility,
	writeAudience: narrators.writeAudience,
};

async function loadNarrator(
	narratorId: string,
	principal: NarratorPrincipal,
	signal?: AbortSignal,
) {
	return readQueryFirst(
		db
			.select(narratorColumns)
			.from(narrators)
			.leftJoin(projects, readableProject(principal))
			.leftJoin(projectTeams, eq(projectTeams.narratorId, narrators.id))
			.where(and(eq(narrators.id, narratorId), narratorReadableWhere(principal)))
			.limit(1),
		{ executionPolicy: "worker-required", signal },
	);
}

type VisibleNarrator = {
	row: NonNullable<Awaited<ReturnType<typeof loadNarrator>>>;
	canAct: boolean;
};

/** One read check and at most one write check per owner per request (not per item). */
function requestContext(principal: NarratorPrincipal, signal?: AbortSignal) {
	const narratorsById = new Map<string, Promise<VisibleNarrator | null>>();
	const started = performance.now();
	return {
		started,
		read: { signal, deadlineAt: Date.now() + LIST_TIME_BUDGET_MS },
		check() {
			signal?.throwIfAborted();
		},
		expired() {
			return performance.now() - started >= LIST_TIME_BUDGET_MS;
		},
		narrator(id: string) {
			let cached = narratorsById.get(id);
			if (!cached) {
				cached = (async () => {
					const row = await loadNarrator(id, principal, signal);
					if (!row) return null;
					const canWrite = await canWriteNarrator(row, principal, { signal });
					// A call of a team tree waits for a member (M1): an onlooker of the team, who
					// cannot act on it, does not get it in their attention list (or its count).
					if (!canWrite && (row.coordinatorProjectId !== null || row.teamWorker)) return null;
					// Match canDriveTeamCoordinator, using the team's own project from the Worker
					// lookup, never the optional display project or a subagent's ACL root.
					const canAct =
						canWrite &&
						(row.coordinatorProjectId === null ||
							(await resolveProjectGate(row.coordinatorProjectId, principal, { signal })).write);
					return { row, canAct };
				})();
				narratorsById.set(id, cached);
			}
			return cached;
		},
	};
}

type RequestContext = ReturnType<typeof requestContext>;

/**
 * A source the page can do without. Null when its read timed out or no reader was available;
 * cancellation and every other error still fail the page. Some of its reads (space ACLs,
 * workspace lookup, PostgreSQL) take no deadline, so the wait itself ends at the page's.
 */
async function readOptionalSource<T>(
	context: RequestContext,
	where: { source: "outline" | "kit"; phase: Cursor["phase"]; narratorId?: string },
	read: () => Promise<T>,
): Promise<{ value: T } | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new DbReadError("DB_READ_TASK_TIMEOUT", "Attention source read timed out")),
				Math.max(0, context.read.deadlineAt - Date.now()),
			);
		});
		return { value: await Promise.race([read(), deadline]) };
	} catch (error) {
		context.check();
		// The same failures that would answer 503 if this source were the whole request.
		const unavailable = toDatabaseReadUnavailablePayload(error);
		if (!unavailable) throw error;
		logger.warn("Human attention source unavailable, listing the others", {
			...where,
			elapsedMs: Math.round(performance.now() - context.started),
			code: unavailable.code,
			error: String(error),
		});
		return null;
	} finally {
		clearTimeout(timer);
	}
}

function baseItem(owner: VisibleNarrator) {
	return {
		narratorId: owner.row.id,
		narratorTitle: owner.row.title,
		projectId: owner.row.projectId,
		projectName: owner.row.projectName,
		parentNarratorId: owner.row.type === "subagent" ? owner.row.parentNarratorId : null,
		rootNarratorId: owner.row.type === "subagent" ? owner.row.aclRootNarratorId : null,
		canAct: owner.canAct,
	};
}

/** Live references only; no input walking/copying and no status-based discovery. */
function livePermission(requestId: string) {
	const pending = pendingPermissions.get(requestId);
	if (pending) {
		if (pending.signal.aborted) return null;
		if (
			pending.toolName === "AskUserQuestion" &&
			pending.questionReflectionAbort &&
			!pending.questionReflectionStoppedByUser
		)
			return null;
		return {
			narratorId: pending.narratorId,
			toolCallId: requestId,
			toolUseId: pending.toolUseId,
			toolName: pending.toolName,
			parentToolUseId: pending.parentToolUseId,
			input: pending.input,
			kind:
				pending.toolName === "AskUserQuestion"
					? ("blocking_question" as const)
					: pending.toolName === "ExitPlanMode"
						? ("plan_approval" as const)
						: ("permission" as const),
			pending,
			reflection: undefined,
		};
	}
	const danger = pendingDangerReflections.get(requestId);
	if (danger?.reflectionStoppedByUser) {
		return {
			...danger,
			kind: "reflection" as const,
			pending: undefined,
			reflection: {
				type: "danger_reflection",
				status: "awaiting_user",
				requestId,
				danger: danger.danger,
			},
		};
	}
	const task = getTaskReflectionAwaitingUser(requestId);
	if (task) {
		return {
			...task,
			input: task.inputJson,
			kind: "reflection" as const,
			pending: undefined,
			reflection: {
				type: "task_reflection",
				status: "awaiting_user",
				requestId,
				mutations: task.mutations,
			},
		};
	}
	// exit_plan_* is deliberately absent: takeover creates a REAL ExitPlanMode permission.
	return null;
}

type LivePermission = NonNullable<ReturnType<typeof livePermission>>;

function stillLive(requestId: string, expected: LivePermission): boolean {
	const current = livePermission(requestId);
	return (
		!!current &&
		current.narratorId === expected.narratorId &&
		current.toolUseId === expected.toolUseId &&
		current.toolCallId === expected.toolCallId &&
		current.input === expected.input &&
		current.kind === expected.kind
	);
}

/** Bounded memory selection over the live registries; historical rows are never enumerated. */
function liveIdsAfter(after: string): string[] {
	const ids: string[] = [];
	const insert = (id: string) => {
		if (id <= after) return;
		let lo = 0;
		let hi = ids.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if ((ids[mid] ?? "") < id) lo = mid + 1;
			else hi = mid;
		}
		if (ids[lo] === id || lo > CANDIDATE_BUDGET) return;
		ids.splice(lo, 0, id);
		if (ids.length > CANDIDATE_BUDGET + 1) ids.pop();
	};
	for (const [id, pending] of pendingPermissions) {
		if (
			!pending.signal.aborted &&
			!(
				pending.toolName === "AskUserQuestion" &&
				pending.questionReflectionAbort &&
				!pending.questionReflectionStoppedByUser
			)
		)
			insert(`permission:${id}`);
	}
	for (const [id, pending] of pendingDangerReflections) {
		if (pending.reflectionStoppedByUser) insert(`permission:${id}`);
	}
	for (const pending of iterateTaskReflectionsAwaitingUser())
		insert(`permission:${pending.requestId}`);
	for (const id of listAwaitedAsyncQuestionIds()) insert(`question:${id}`);
	return ids;
}

const toolColumns = {
	id: narratorToolCalls.id,
	messageId: sql<
		string | null
	>`(select r.message_id from narrator_message_refs r where r.narrator_id = narrator_tool_calls.narrator_id and r.message_id = narrator_tool_calls.message_id)`,
	narratorId: narratorToolCalls.narratorId,
	toolUseId: narratorToolCalls.toolUseId,
	toolName: narratorToolCalls.toolName,
	createdAt: sql<string>`substr(coalesce(${narratorToolCalls.permissionStartedAt}, ${narratorToolCalls.createdAt}), 1, 40)`,
	summary: sql<
		string | null
	>`substr(${narratorToolCalls.permissionDecisionReason}, 1, ${SUMMARY_CHARS})`,
};

/** Only the first short header of the live form. Never enumerate questions or load input_json. */
function blockingQuestionHeader(input: Record<string, unknown>): string | null {
	const questions = input.questions;
	const header = Array.isArray(questions) ? questions[0]?.header : undefined;
	return typeof header === "string" ? header.slice(0, QUESTION_HEADER_CHARS).trim() || null : null;
}

async function permissionItem(requestId: string, context: RequestContext) {
	const live = livePermission(requestId);
	if (!live) return null;
	const owner = await context.narrator(live.narratorId);
	if (!owner) return null;
	const row = await readQueryFirst(
		db
			.select(toolColumns)
			.from(narratorToolCalls)
			.where(
				and(
					live.toolCallId ? eq(narratorToolCalls.id, live.toolCallId) : undefined,
					eq(narratorToolCalls.narratorId, live.narratorId),
					eq(narratorToolCalls.toolUseId, live.toolUseId),
					eq(narratorToolCalls.toolName, live.toolName),
					eq(narratorToolCalls.status, "pending"),
				),
			)
			.limit(1),
		{ executionPolicy: "worker-required" },
	);
	if (!row || !stillLive(requestId, live)) return null;
	return projectPermission(row, requestId, live, owner);
}

function projectPermission(
	row: Pick<
		typeof narratorToolCalls.$inferSelect,
		"id" | "toolName" | "toolUseId" | "createdAt"
	> & {
		messageId: string | null;
		summary: string | null;
	},
	requestId: string,
	live: LivePermission,
	owner: VisibleNarrator,
) {
	// An outline plan (outline P2 PR 8): its title and the version's changes, locale-neutral.
	const plan = live.kind === "plan_approval" ? outlinePlanSubmissionOf(live.input) : null;
	const planSummary = plan
		? `${plan.root.title} · v${plan.root.round} +${plan.counts.added} ~${
				plan.counts.text + plan.counts.task + plan.counts.moved
			} −${plan.counts.removed}`.slice(0, SUMMARY_CHARS)
		: null;
	const heading = live.kind === "blocking_question" ? blockingQuestionHeader(live.input) : null;
	const item: HumanAttentionItem = {
		...baseItem(owner),
		id: `permission:${requestId}`,
		source: "permission",
		requestId,
		toolCallId: row.id,
		toolUseId: row.toolUseId,
		...(row.messageId ? { messageId: row.messageId } : {}),
		toolName: row.toolName,
		kind: live.kind,
		createdAt: row.createdAt,
		blocking: true,
		// Generic labels are localized by the client.
		summary: heading ?? planSummary ?? row.summary ?? "",
	};
	return { item, live, owner };
}

type QuestionSummary = Pick<
	typeof narratorQuestions.$inferSelect,
	| "id"
	| "narratorId"
	| "toolCallId"
	| "toolUseId"
	| "origin"
	| "createdAt"
	| "canvasId"
	| "assignmentVersion"
> & {
	header: string | null;
	messageId: string | null;
	canvasToolCallId: string | null;
	canvasNarratorId: string | null;
	canvasToolUseId: string | null;
};
// Both projections stay on indexed identities. The large tool input, output and
// frozen request snapshot are not needed for a link to the caller or the canvas.
const artifactJoin = and(
	eq(artifacts.id, narratorQuestions.canvasId),
	eq(artifacts.format, "canvas"),
	sql`${artifacts.rootId} = case when ${narrators.type} = 'subagent' then ${narrators.aclRootNarratorId} else ${narrators.id} end`,
);
// A missing/revoked publication never falls back to the older show. Only an
// unbound legacy question still follows the original receipt on its own.
const currentCanvasCall = sql<string | null>`case when ${narratorQuestions.canvasId} is null
	then ${narratorQuestions.canvasToolCallId} else ${artifacts.toolCallId} end`;
const canvasJoin = and(
	eq(narratorToolCalls.id, currentCanvasCall),
	sql`(${narratorQuestions.canvasId} is null or (${artifacts.narratorId} = ${narratorToolCalls.narratorId}
		and ${artifacts.toolUseId} = ${narratorToolCalls.toolUseId}))`,
	visibleCanvasCall,
);
const questionColumns = {
	id: narratorQuestions.id,
	messageId: sql<string | null>`(select c.message_id from narrator_tool_calls c
		join narrator_message_refs r on r.message_id = c.message_id and r.narrator_id = c.narrator_id
		where c.id = ${narratorQuestions.toolCallId} and c.narrator_id = ${narratorQuestions.narratorId}
		and c.tool_use_id = ${narratorQuestions.toolUseId})`,
	canvasId: narratorQuestions.canvasId,
	assignmentVersion: narratorQuestions.assignmentVersion,
	canvasToolCallId: currentCanvasCall,
	canvasNarratorId: narratorToolCalls.narratorId,
	canvasToolUseId: narratorToolCalls.toolUseId,
	narratorId: narratorQuestions.narratorId,
	toolCallId: narratorQuestions.toolCallId,
	toolUseId: narratorQuestions.toolUseId,
	origin: narratorQuestions.origin,
	createdAt: narratorQuestions.createdAt,
	// Match listQuestionSummaries' 16 KiB projection budget. No fallback to the form:
	// legacy, malformed and oversized summaries use the client's generic label.
	header: sql<string | null>`case
		when length(cast(${narratorQuestions.summaryJson} as blob)) > 16384 then null
		when not json_valid(${narratorQuestions.summaryJson}) then null
		when json_type(${narratorQuestions.summaryJson}, '$[0].header') = 'text'
			then substr(json_extract(${narratorQuestions.summaryJson}, '$[0].header'), 1, ${QUESTION_HEADER_CHARS})
	end`,
};

/** Assignment is independent of the narrator ACL, even for administrators. Filter before LIMIT. */
function questionAssignmentWhere(principal: NarratorPrincipal) {
	return sql`(${narratorQuestions.origin} <> 'input_request' or
		(${narratorQuestions.assignedUserId} = ${principal.userId} and ${narrators.status} <> 'archived' and ${narrators.deletedAt} is null))`;
}

async function questionItem(
	row: QuestionSummary,
	context: RequestContext,
): Promise<HumanAttentionItem | null> {
	const owner = await context.narrator(row.narratorId);
	const form = row.origin === "input_request";
	if (!owner || (form && !owner.canAct)) return null;
	const hasCanvas = form && (row.canvasId !== null || row.canvasToolCallId !== null);
	const item: HumanAttentionItem = {
		...baseItem(owner),
		id: `question:${row.id}`,
		kind: "async_question",
		source: "question",
		requestId: row.id,
		toolCallId: row.toolCallId,
		...(row.messageId ? { messageId: row.messageId } : {}),
		...(form ? { assignmentVersion: row.assignmentVersion } : {}),
		toolUseId: row.toolUseId,
		toolName: form ? CANVAS_TOOL_NAME : "AskUserQuestion",
		createdAt: row.createdAt,
		blocking: isAsyncQuestionAwaited(row.id),
		summary: row.header?.trim() ?? "",
	};
	if (!hasCanvas) return item;

	const canvas = {
		...(row.canvasId !== null ? { canvasId: row.canvasId } : {}),
		narratorId: row.canvasNarratorId,
		toolCallId: row.canvasToolCallId,
		toolUseId: row.canvasToolUseId,
	};
	if (isCanvasRef(canvas)) {
		const source = await context.narrator(canvas.narratorId);
		if (
			source?.canAct &&
			!source.row.deletedAt &&
			source.row.status !== "archived" &&
			sharesCanvasTree(owner.row, source.row)
		)
			return { ...item, canvas };
	}
	// Losing access to the display does not retire the asker's open assignment. The
	// header can be the display's title, and the source can itself be the asker's parent.
	return {
		...item,
		canvasUnavailable: true,
		canAct: false,
		summary: "",
		parentNarratorId: null,
		rootNarratorId: null,
	};
}

async function readQuestionSummary(id: string, principal: NarratorPrincipal, signal?: AbortSignal) {
	return readQueryFirst(
		db
			.select(questionColumns)
			.from(narratorQuestions)
			.innerJoin(narrators, eq(narrators.id, narratorQuestions.narratorId))
			.leftJoin(artifacts, artifactJoin)
			.leftJoin(narratorToolCalls, canvasJoin)
			.where(
				and(
					eq(narratorQuestions.id, id),
					eq(narratorQuestions.status, "open"),
					questionAssignmentWhere(principal),
					narratorReadableWhere(principal),
				),
			)
			.limit(1),
		{ executionPolicy: "worker-required", signal },
	);
}

/** A continuation must belong to this session and be visible to this user. The user may
 * already have answered the last item while loading more, so the anchor need not be open. */
async function checkSessionQuestionAnchor(
	cursor: SessionQuestionCursor,
	principal: NarratorPrincipal,
	signal?: AbortSignal,
) {
	if (!cursor.questionId) return;
	const anchor = await readQueryFirst(
		db
			.select({ id: narratorQuestions.id })
			.from(narratorQuestions)
			.innerJoin(narrators, eq(narrators.id, narratorQuestions.narratorId))
			.where(
				and(
					eq(narratorQuestions.id, cursor.questionId),
					eq(narratorQuestions.narratorId, cursor.narratorId),
					questionAssignmentWhere(principal),
					narratorReadableWhere(principal),
				),
			)
			.limit(1),
		{ executionPolicy: "worker-required", signal },
	);
	if (!anchor) throw new ValidationError("Invalid human attention cursor");
}

/**
 * CROSS JOIN fixes the loop order. The existing (narrator_id,status) index probes only
 * open questions of readable narrators; neither JSON bodies nor historical questions
 * are scanned. Sorting the right side of the join is limited to one owner's OPEN set.
 */
function questionPageQuery(
	principal: NarratorPrincipal,
	cursor: Extract<Cursor, { phase: "questions" | "session_questions" }>,
	limit: number,
) {
	const position =
		cursor.phase === "session_questions"
			? sql`${narrators.id} = ${cursor.narratorId} and ${narratorQuestions.id} > ${cursor.questionId}`
			: sql`${narrators.id} >= ${cursor.narratorId}
				and (${narrators.id} > ${cursor.narratorId} or ${narratorQuestions.id} > ${cursor.questionId})`;
	return sql`select ${narratorQuestions.id} as id, ${narratorQuestions.narratorId} as narratorId,
		${narratorQuestions.toolCallId} as toolCallId, ${narratorQuestions.createdAt} as createdAt,
		${narratorQuestions.toolUseId} as toolUseId, ${narratorQuestions.origin} as origin,
		${questionColumns.header} as header, ${questionColumns.messageId} as messageId,
		${questionColumns.canvasId} as canvasId, ${questionColumns.assignmentVersion} as assignmentVersion,
		${questionColumns.canvasToolCallId} as canvasToolCallId,
		${questionColumns.canvasNarratorId} as canvasNarratorId, ${questionColumns.canvasToolUseId} as canvasToolUseId
		from ${narrators} cross join ${narratorQuestions} indexed by idx_narrator_questions_narrator_status
		left join ${artifacts} on ${artifactJoin}
		left join ${narratorToolCalls} on ${canvasJoin}
		where ${narratorQuestions.narratorId} = ${narrators.id}
			and ${narratorQuestions.status} = 'open'
			and ${questionAssignmentWhere(principal)}
			and ${position}
			and ${narratorReadableWhere(principal) ?? sql`1`}
		order by ${narrators.id}, ${narratorQuestions.id} limit ${limit}`;
}

function compareSessionPosition(a: SessionPosition, b: SessionPosition) {
	if (a.blocking !== b.blocking) return a.blocking ? -1 : 1;
	if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
	return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

/** Seek independently on each source, then merge only the complete prefix. In particular a
 * page of stale pending calls must advance, not hide a later live gate or jump over it. */
async function sessionPage(
	principal: NarratorPrincipal,
	cursor: SessionAttentionCursor,
	context: RequestContext,
	limit: number,
): Promise<HumanAttentionPage> {
	const { narratorId } = cursor;
	const codec = sessionPositionCodec(cursor, principal.userId);
	const after = codec.read();
	const owner = await context.narrator(narratorId);
	if (!owner?.canAct || owner.row.status === "archived" || owner.row.deletedAt)
		return { items: [], nextCursor: null };
	context.check();
	// Three bounded SQL streams plus at most 50 outline question groups and one kit request.
	const size = Math.max(32, limit);
	// These rows are the page. They keep the reader's own timeout, not the optional sources' 2 s.
	const read = {
		signal: context.read.signal,
		executionPolicy: "worker-required" as const,
		maxRows: size + 1,
	};
	const awaited = listAwaitedAsyncQuestionIds(narratorId);
	const priority = awaited.length
		? sql<number>`case when ${inArray(narratorQuestions.id, awaited)} then 0 else 1 end`
		: sql<number>`${1}`;
	const questions = db
		.select({ ...questionColumns, priority })
		.from(narratorQuestions)
		.innerJoin(narrators, eq(narrators.id, narratorQuestions.narratorId))
		.leftJoin(artifacts, artifactJoin)
		.leftJoin(narratorToolCalls, canvasJoin)
		.where(
			and(
				eq(narratorQuestions.narratorId, narratorId),
				eq(narratorQuestions.status, "open"),
				questionAssignmentWhere(principal),
				narratorReadableWhere(principal),
				after
					? sql`(${priority}, ${narratorQuestions.createdAt}, 'question:' || ${narratorQuestions.id})
				> (${after.blocking ? 0 : 1}, ${after.createdAt}, ${after.id})`
					: undefined,
			),
		)
		.orderBy(priority, narratorQuestions.createdAt, narratorQuestions.id)
		.limit(size + 1);
	const calls = db
		.select(toolColumns)
		.from(narratorToolCalls)
		.where(
			and(
				eq(narratorToolCalls.narratorId, narratorId),
				eq(narratorToolCalls.status, "pending"),
				after
					? sql`(${toolColumns.createdAt}, 'permission:' || ${narratorToolCalls.id})
				> (${after.createdAt}, ${after.id})`
					: undefined,
			),
		)
		.orderBy(toolColumns.createdAt, narratorToolCalls.id)
		.limit(size + 1);
	const { sessionOutlineDecisions } = await import("./outline/inbox");
	const where = { phase: cursor.phase, narratorId };
	const [questionRows, callRows, outlineRead, kitRead] = await Promise.all([
		readQuery(questions, read),
		after && !after.blocking ? [] : readQuery(calls, read),
		readOptionalSource(context, { source: "outline", ...where }, () =>
			sessionOutlineDecisions(principal, narratorId, {
				limit,
				after: after && !after.blocking ? after : undefined,
				read: context.read,
			}),
		),
		readOptionalSource(context, { source: "kit", ...where }, () =>
			getSessionKitAttention(narratorId),
		),
	]);
	context.check();
	const outline = outlineRead?.value ?? { items: [], boundary: null };
	const kit = kitRead?.value;
	const candidates: Array<
		SessionPosition & {
			/** Projecting it takes another read (its canvas's session), so it can wait for a new page. */
			reads?: boolean;
			project: () => HumanAttentionItem | null | Promise<HumanAttentionItem | null>;
		}
	> = [];
	for (const row of callRows) {
		candidates.push({
			id: `permission:${row.id}`,
			blocking: true,
			createdAt: row.createdAt,
			project: () => {
				const requestId = taskReflectionRequestForCall(row.id) ?? row.id;
				const live = livePermission(requestId);
				if (
					!live ||
					live.narratorId !== narratorId ||
					live.toolCallId !== row.id ||
					live.toolUseId !== row.toolUseId ||
					live.toolName !== row.toolName
				)
					return null;
				return projectPermission(row, requestId, live, owner).item;
			},
		});
	}
	for (const row of questionRows) {
		candidates.push({
			id: `question:${row.id}`,
			blocking: row.priority === 0,
			createdAt: row.createdAt,
			reads: row.canvasId !== null || row.canvasToolCallId !== null,
			project: () => questionItem(row, context),
		});
	}
	for (const item of kit ? [...outline.items, kit] : outline.items) {
		if (after && compareSessionPosition(item, after) <= 0) continue;
		candidates.push({ ...item, project: () => ({ ...item, ...baseItem(owner) }) });
	}
	candidates.sort(compareSessionPosition);
	const items: HumanAttentionItem[] = [];
	// Outline and kit rows are never blocking. Until the keyset leaves the blocking rows, the
	// next page still reads all of theirs; past that it may have passed one it never saw. It
	// advances all the same: a cursor held back for a slow source would never end. A change
	// event or a retry starts a new traversal, which reads the skipped source again.
	const page = (key: SessionPosition | null): HumanAttentionPage => ({
		items,
		nextCursor: key && encodeCursor(codec.write(key)),
		...((!outlineRead || !kitRead) && !key?.blocking ? { incomplete: true } : {}),
	});
	let last: SessionPosition | null = null;
	for (const candidate of candidates) {
		context.check();
		if (outline.boundary && compareSessionPosition(candidate, outline.boundary) > 0)
			return page(outline.boundary);
		// Rows already read are not dropped because a slow source spent the budget.
		if (last && (items.length === limit || (candidate.reads && context.expired())))
			return page(last);
		const item = await candidate.project();
		if (item && (item.canAct || item.canvasUnavailable)) items.push(item);
		last = candidate;
		// Do not advance past the last known key of a truncated source.
		if (
			(callRows.length > size && candidate.id === `permission:${callRows[size - 1]?.id}`) ||
			(questionRows.length > size && candidate.id === `question:${questionRows[size - 1]?.id}`)
		)
			return page(last);
	}
	return page(outline.boundary);
}

/**
 * Live human gates (including awaited async questions) precede ordinary async inbox
 * rows. Stable ID keysets, not offset or narrator.status, define each phase. Cursors
 * are not snapshots: a change event/reconnect starts a fresh traversal.
 *
 * SQL work is capped at 400 candidates and 2s of cooperative work per call. A short
 * or empty page can therefore have nextCursor; this resumes AFTER the checked hidden
 * or stale candidates instead of letting another user's first 200 hide your inbox.
 */
export async function listHumanAttentionForPrincipal(
	principal: NarratorPrincipal,
	options: { cursor?: string; limit?: number; signal?: AbortSignal } = {},
): Promise<HumanAttentionPage> {
	const limit = Number.isFinite(options.limit)
		? Math.max(1, Math.min(HUMAN_ATTENTION_MAX_PAGE_SIZE, Math.floor(options.limit ?? 0)))
		: HUMAN_ATTENTION_DEFAULT_PAGE_SIZE;
	let cursor = decodeCursor(options.cursor);
	const context = requestContext(principal, options.signal);
	context.check();
	const entries: { item: HumanAttentionItem; cursor: Cursor }[] = [];
	let checked = 0;
	let incomplete = false;
	const finish = (more: boolean): HumanAttentionPage => {
		const page = entries.slice(0, limit);
		const resume = entries.length > limit ? page.at(-1)?.cursor : cursor;
		return {
			items: page.map((entry) => entry.item),
			nextCursor: more && resume ? encodeCursor(resume) : null,
			...(incomplete ? { incomplete } : {}),
		};
	};
	try {
		if (cursor.phase === "session_attention")
			return await sessionPage(principal, cursor, context, limit);
		if (cursor.phase === "live") {
			const ids = liveIdsAfter(cursor.after);
			for (const id of ids) {
				context.check();
				if (checked >= CANDIDATE_BUDGET || context.expired()) return finish(true);
				checked++;
				cursor = { v: 1, phase: "live", after: id };
				const parsed = parseId(id);
				if (!parsed) continue;
				let item: HumanAttentionItem | null;
				if (parsed.source === "permission") {
					item = (await permissionItem(parsed.requestId, context))?.item ?? null;
				} else {
					const row = await readQuestionSummary(parsed.requestId, principal, options.signal);
					item = row && isAsyncQuestionAwaited(row.id) ? await questionItem(row, context) : null;
				}
				if (item) entries.push({ item, cursor });
				if (entries.length > limit) return finish(true);
			}
			cursor = { v: 1, phase: "outline", after: "" };
		}
		if (cursor.phase === "outline") {
			// Bounded reads of the outline (`outline/inbox.ts`), between live gates and async questions.
			const after = cursor.after;
			context.check();
			if (checked > 0 && context.expired()) return finish(true);
			const outline = await readOptionalSource(
				context,
				{ source: "outline", phase: "outline" },
				() => outlineItems(principal, context),
			);
			if (!outline) {
				// Live gates used part of the budget: return them, and give the outline a whole one on
				// the next page. A page that got nowhere else goes on without it, or no request would
				// ever reach the questions.
				if (checked) return finish(true);
				incomplete = true;
			}
			for (const item of outline?.value ?? []) {
				context.check();
				if (item.id <= after) continue;
				checked++;
				cursor = { v: 1, phase: "outline", after: item.id };
				entries.push({ item, cursor });
				if (entries.length > limit) return finish(true);
			}
			cursor = { v: 1, phase: "questions", narratorId: "", questionId: "" };
		}
		if (cursor.phase === "session_questions") {
			// This partition requires drive rights on the asker, including on continuations.
			// Access to a separate canvas is checked per item and may lapse independently.
			if (!(await context.narrator(cursor.narratorId))?.canAct) return finish(false);
			await checkSessionQuestionAnchor(cursor, principal, options.signal);
		}
		const partition = cursor;
		while (true) {
			context.check();
			// One batch even after a skipped outline spent the time, so every page moves the cursor.
			if (checked >= CANDIDATE_BUDGET || (checked > 0 && context.expired())) return finish(true);
			const take = Math.min(CANDIDATE_BUDGET - checked, limit + 1 - entries.length);
			const rows: QuestionSummary[] = await readDbAll<QuestionSummary>(
				db,
				questionPageQuery(principal, cursor, take),
				{ executionPolicy: "worker-required", signal: options.signal, maxRows: take },
			);
			for (const row of rows) {
				context.check();
				checked++;
				cursor = { ...partition, narratorId: row.narratorId, questionId: row.id };
				// Only the global inbox has already included awaited questions in its live phase.
				if (partition.phase === "questions" && isAsyncQuestionAwaited(row.id)) continue;
				const item = await questionItem(row, context);
				if (item) entries.push({ item, cursor });
				if (entries.length > limit) return finish(true);
			}
			if (rows.length < take) return finish(false);
		}
	} finally {
		const elapsedMs = performance.now() - context.started;
		if (elapsedMs > 250)
			logger.warn("Slow human attention list", { elapsedMs: Math.round(elapsedMs), checked });
	}
}

/**
 * Copy only bounded JSON data. Never stringify a huge input to find out it is huge.
 * String escaping is counted before copying; depth/node caps also reject cyclic,
 * exotic or excessively fragmented inputs. A refusal returns NO partial decision.
 */
function boundedJsonCopy<T>(value: T): { value: T } | null {
	let remaining = HUMAN_ATTENTION_DETAIL_MAX_BYTES;
	let nodes = 32_768;
	const ancestors = new Set<object>();
	const spend = (bytes: number) => {
		remaining -= bytes;
		if (remaining < 0) throw new Error("Detail budget exceeded");
	};
	const string = (text: string) => {
		if (text.length > remaining) throw new Error("Detail budget exceeded");
		spend(2);
		for (let i = 0; i < text.length; i++) {
			const c = text.charCodeAt(i);
			if (c === 34 || c === 92 || [8, 9, 10, 12, 13].includes(c)) spend(2);
			else if (c < 32) spend(6);
			else if (c < 128) spend(1);
			else if (c < 2048) spend(2);
			else if (
				c >= 0xd800 &&
				c <= 0xdbff &&
				text.charCodeAt(i + 1) >= 0xdc00 &&
				text.charCodeAt(i + 1) <= 0xdfff
			) {
				spend(4);
				i++;
			} else if (c >= 0xd800 && c <= 0xdfff) spend(6);
			else spend(3);
		}
		return text;
	};
	const copy = (input: unknown, depth: number): unknown => {
		if (--nodes < 0 || depth > 64) throw new Error("Detail structure budget exceeded");
		if (input === null) {
			spend(4);
			return null;
		}
		if (typeof input === "string") return string(input);
		if (typeof input === "boolean") {
			spend(input ? 4 : 5);
			return input;
		}
		if (typeof input === "number") {
			const n = Number.isFinite(input) ? input : null;
			spend(n === null ? 4 : String(n).length);
			return n;
		}
		if (typeof input !== "object" || ancestors.has(input)) throw new Error("Not plain JSON");
		const array = Array.isArray(input);
		if (
			!array &&
			Object.getPrototypeOf(input) !== Object.prototype &&
			Object.getPrototypeOf(input) !== null
		)
			throw new Error("Not plain JSON");
		ancestors.add(input);
		spend(2);
		if (array) {
			if (input.length > remaining + 1) throw new Error("Detail budget exceeded");
			const out: unknown[] = [];
			for (let i = 0; i < input.length; i++) {
				if (i) spend(1);
				out.push(copy(input[i] === undefined ? null : input[i], depth + 1));
			}
			ancestors.delete(input);
			return out;
		}
		const out: Record<string, unknown> = {};
		let first = true;
		for (const key in input) {
			if (!Object.hasOwn(input, key)) continue;
			const descriptor = Object.getOwnPropertyDescriptor(input, key);
			if (!descriptor || descriptor.get || descriptor.set) throw new Error("Not plain JSON");
			if (descriptor.value === undefined) continue;
			if (!first) spend(1);
			first = false;
			string(key);
			spend(1);
			Object.defineProperty(out, key, {
				value: copy(descriptor.value, depth + 1),
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
		ancestors.delete(input);
		return out;
	};
	try {
		return { value: copy(value, 0) as T };
	} catch {
		return null;
	}
}

function safeJson(value: string | null): unknown {
	try {
		return value === null ? null : JSON.parse(value);
	} catch {
		return null;
	}
}

async function permissionDetail(
	item: HumanAttentionItem,
	live: LivePermission,
	owner: VisibleNarrator,
): Promise<HumanAttentionDetail> {
	const jsonBytes = sql`coalesce(length(cast(${narratorToolCalls.permissionSuggestions} as blob)), 0)
		+ coalesce(length(cast(${narratorToolCalls.executionTargetsJson} as blob)), 0)
		+ coalesce(length(cast(${narratorToolCalls.permissionDecisionReason} as blob)), 0)
		+ coalesce(length(cast(${narratorToolCalls.executionDeviceId} as blob)), 0)
		+ coalesce(length(cast(${narratorToolCalls.executionCwd} as blob)), 0)
		+ coalesce(length(cast(${narratorToolCalls.resolvedFilePath} as blob)), 0)
		+ coalesce(length(cast(${narratorToolCalls.canonicalFilePath} as blob)), 0)`;
	const bounded = (column: SQLWrapper) =>
		sql<
			string | null
		>`case when ${jsonBytes} <= ${HUMAN_ATTENTION_DETAIL_MAX_BYTES} then ${column} else null end`;
	const row = await readQueryFirst(
		db
			.select({
				withinBudget: sql<number>`${jsonBytes} <= ${HUMAN_ATTENTION_DETAIL_MAX_BYTES}`,
				suggestions: bounded(narratorToolCalls.permissionSuggestions),
				targets: bounded(narratorToolCalls.executionTargetsJson),
				decisionReason: bounded(narratorToolCalls.permissionDecisionReason),
				executionDeviceId: bounded(narratorToolCalls.executionDeviceId),
				executionCwd: bounded(narratorToolCalls.executionCwd),
				executionPathFlavor: narratorToolCalls.executionPathFlavor,
				resolvedFilePath: bounded(narratorToolCalls.resolvedFilePath),
				canonicalFilePath: bounded(narratorToolCalls.canonicalFilePath),
				runtimeGeneration: narratorToolCalls.runtimeGeneration,
				deviceSelectionSource: narratorToolCalls.deviceSelectionSource,
			})
			.from(narratorToolCalls)
			.where(
				and(eq(narratorToolCalls.id, item.toolCallId), eq(narratorToolCalls.status, "pending")),
			)
			.limit(1),
		{ executionPolicy: "worker-required" },
	);
	if (!row || !stillLive(item.requestId, live)) throw new NotFoundError("Human attention", item.id);
	if (!row.withinBudget) return { item, tooLarge: true };
	const targets = toolCallWithExecutionTargets({
		...row,
		executionTargetsJson: safeJson(row.targets),
	});
	const frozen = live.pending?.executionTarget ?? targets.executionTarget;
	const storedSuggestions = safeJson(row.suggestions);
	let suggestions: unknown[] | undefined = Array.isArray(storedSuggestions)
		? storedSuggestions
		: undefined;
	if (live.reflection) {
		const persisted = suggestions?.find(
			(value) =>
				value &&
				typeof value === "object" &&
				(value as Record<string, unknown>).type === live.reflection?.type,
		);
		suggestions = [
			{ ...(persisted && typeof persisted === "object" ? persisted : {}), ...live.reflection },
		];
	}
	const permission: HumanAttentionPermission = {
		id: item.requestId,
		toolName: item.toolName,
		toolUseId: live.toolUseId,
		ownerNarratorId: item.narratorId,
		parentToolUseId: owner.row.type === "subagent" ? (live.parentToolUseId ?? null) : null,
		subagentNarratorId: owner.row.type === "subagent" ? item.narratorId : null,
		inputJson: live.input,
		decisionReason: row.decisionReason ?? (item.kind === "blocking_question" ? "" : item.summary),
		suggestions,
		executionDeviceId: frozen?.deviceId ?? row.executionDeviceId,
		executionCwd: frozen?.cwd ?? row.executionCwd,
		resolvedFilePath:
			frozen?.canonicalPath ??
			frozen?.lexicalPath ??
			frozen?.resolvedFilePath ??
			row.resolvedFilePath,
		deviceSelectionSource: frozen?.selectionSource ?? row.deviceSelectionSource,
		executionTarget: frozen,
		executionTargets: targets.executionTargets.length
			? targets.executionTargets
			: frozen
				? [frozen]
				: [],
		executionPlan: targets.executionPlan,
		reflectionDeadline: live.pending?.questionReflectionStoppedByUser
			? undefined
			: live.pending?.questionReflectionDeadline,
		...(item.toolName === "ExitPlanMode"
			? { planReflectionAvailable: isPendingPlanReflectionAvailable(item.requestId) }
			: {}),
	};
	return boundedJsonCopy({ item, permission })?.value ?? { item, tooLarge: true };
}

export async function getHumanAttentionForPrincipal(
	principal: NarratorPrincipal,
	attentionId: string,
	options: { signal?: AbortSignal } = {},
): Promise<HumanAttentionDetail> {
	const parsed = parseId(attentionId);
	if (!parsed) throw new NotFoundError("Human attention", attentionId);
	const context = requestContext(principal, options.signal);
	context.check();
	try {
		if (parsed.source === "permission") {
			const found = await permissionItem(parsed.requestId, context);
			if (!found) throw new NotFoundError("Human attention", attentionId);
			context.check();
			return await permissionDetail(found.item, found.live, found.owner);
		}
		if (parsed.source === "outline") {
			// The row only: its questions, diff or digest are read from the outline API.
			const item = (await outlineItems(principal, context, parsed.requestId)).find(
				(i) => i.id === attentionId,
			);
			if (!item) throw new NotFoundError("Human attention", attentionId);
			return { item };
		}
		const row = await readQuestionSummary(parsed.requestId, principal, options.signal);
		const item = row ? await questionItem(row, context) : null;
		if (!item) throw new NotFoundError("Human attention", attentionId);
		context.check();
		// The form card loads its frozen definition from the protected Canvas endpoint.
		if (isCanvasToolName(item.toolName)) return { item };
		const { record, tooLarge } = await getBoundedOpenAsyncQuestion(
			parsed.requestId,
			HUMAN_ATTENTION_DETAIL_MAX_BYTES,
			"open",
			item.narratorId,
			{ signal: options.signal },
		);
		if (tooLarge) return { item, tooLarge: true };
		if (!record) throw new NotFoundError("Human attention", attentionId);
		return boundedJsonCopy({ item, question: record })?.value ?? { item, tooLarge: true };
	} finally {
		const elapsedMs = performance.now() - context.started;
		if (elapsedMs > 250)
			logger.warn("Slow human attention detail", { elapsedMs: Math.round(elapsedMs) });
	}
}
