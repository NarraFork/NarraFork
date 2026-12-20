import {
	HUMAN_ATTENTION_DEFAULT_PAGE_SIZE,
	HUMAN_ATTENTION_DETAIL_MAX_BYTES,
	HUMAN_ATTENTION_MAX_PAGE_SIZE,
	type HumanAttentionDecisionResponse,
	type HumanAttentionItem,
	type HumanAttentionPage,
	type HumanAttentionQuickDecision,
} from "@shared/human-attention";
import { outlinePlanSubmissionOf } from "@shared/outline-plan-submission";
import { and, eq, inArray, type SQLWrapper, sql } from "drizzle-orm";
import { db } from "../db";
import {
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
} from "../lib/agent/tools/task-reflection";
import { AppError, NotFoundError, ValidationError } from "../lib/errors";
import { logger } from "../lib/logger";
import {
	type ApiExecutionTarget,
	toolCallWithExecutionTargets,
} from "../lib/tool-execution-target-projection";
import {
	attentionDecisionConflict,
	humanAttentionDecisionSchema,
	permissionQuickDecision,
	withAttentionDecision,
} from "./human-attention-decision";
import { canWriteNarrator, type NarratorPrincipal, narratorReadableWhere } from "./narrator-acl";
import { isPendingPlanReflectionAvailable } from "./narrator-permission";
import { narratorProjectIdColumn } from "./narrator-project";
import {
	type AsyncQuestionRecord,
	getBoundedOpenAsyncQuestion,
	isAsyncQuestionAwaited,
	listAwaitedAsyncQuestionIds,
} from "./narrator-question-service";
import {
	type PendingPermission,
	pendingDangerReflections,
	pendingPermissions,
} from "./narrator-session-state";
import type { OutlineBlockMeta } from "./outline/store/port";
import { projectReadableWhere, resolveProjectGate } from "./project-acl";

const QUESTION_HEADER_CHARS = 120;
const SUMMARY_CHARS = 240;
const TITLE_CHARS = 160;
const CANDIDATE_BUDGET = 400;
const LIST_TIME_BUDGET_MS = 2_000;
const CURSOR_MAX_CHARS = 1_024;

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
	| { v: 1; phase: "questions"; narratorId: string; questionId: string };

function encodeCursor(cursor: Cursor): string {
	return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(value?: string): Cursor {
	if (!value) return { v: 1, phase: "live", after: "" };
	if (value.length <= CURSOR_MAX_CHARS && /^[A-Za-z0-9_-]+$/.test(value)) {
		try {
			const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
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
async function outlineItems(principal: NarratorPrincipal, signal?: AbortSignal) {
	const { listOutlineAttention } = await import("./outline/inbox");
	const items = await listOutlineAttention(principal);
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
		{ executionPolicy: "worker-required", signal, maxRows: ids.length },
	);
	const bySession = new Map(rows.map(({ narratorId, ...project }) => [narratorId, project]));
	return items.map((item) => ({ ...item, ...bySession.get(item.narratorId) }));
}

const narratorColumns = {
	id: narrators.id,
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
		toolName: row.toolName,
		kind: live.kind,
		createdAt: row.createdAt,
		blocking: true,
		// Generic labels are localized by the client.
		summary: heading ?? planSummary ?? row.summary ?? "",
	};
	return { item, live, owner };
}

interface PermissionQuickSnapshot {
	pending: PendingPermission;
	quickDecision: HumanAttentionQuickDecision;
	outline?: { nextSeq: number; root: OutlineBlockMeta };
}

/** Only bounded root metadata is added: one batch per space, never plan/file reads. */
async function readPermissionQuickSnapshots(
	items: readonly HumanAttentionItem[],
	principal: NarratorPrincipal,
	signal?: AbortSignal,
): Promise<Map<string, PermissionQuickSnapshot>> {
	const out = new Map<string, PermissionQuickSnapshot>();
	const groups = new Map<
		string,
		{ item: HumanAttentionItem; pending: PendingPermission; rootId: string }[]
	>();
	for (const item of items) {
		if (item.source !== "permission" || item.kind !== "plan_approval" || !item.canAct) continue;
		const pending = pendingPermissions.get(item.requestId);
		if (!pending || pending.narratorId !== item.narratorId || pending.toolName !== item.toolName)
			continue;
		const quick = permissionQuickDecision(item, pending, principal.userId);
		if (quick) {
			out.set(item.id, { pending, quickDecision: quick });
			continue;
		}
		const plan = outlinePlanSubmissionOf(pending.input);
		if (
			!plan ||
			plan.root.blockId.length > 200 ||
			plan.root.spaceId.length > 200 ||
			pending.planReflectionRunning
		)
			continue;
		if (!groups.has(plan.root.spaceId) && groups.size >= 16) continue;
		const group = groups.get(plan.root.spaceId) ?? [];
		group.push({ item, pending, rootId: plan.root.blockId });
		groups.set(plan.root.spaceId, group);
	}
	if (groups.size) {
		const { isOutlineEnabled } = await import("./outline/feature");
		if (!isOutlineEnabled()) return out;
		const { outlineStore: store } = await import("./outline/store");
		for (const [spaceId, group] of groups) {
			signal?.throwIfAborted();
			const ids = [...new Set(group.map((entry) => entry.rootId))];
			const metas = new Map(
				(await store.getBlockMetas(spaceId, { ids })).map((row) => [row.id, row]),
			);
			const space = await store.getSpace(spaceId);
			if (!space) continue;
			for (const { item, pending, rootId } of group) {
				if (pendingPermissions.get(item.requestId) !== pending) continue;
				const root = metas.get(rootId);
				if (!root) continue;
				const outline = { nextSeq: space.nextSeq, root };
				const quick = permissionQuickDecision(item, pending, principal.userId, outline);
				if (quick) out.set(item.id, { pending, quickDecision: quick, outline });
			}
		}
	}
	return out;
}

async function addPermissionQuickDecisions(
	items: readonly HumanAttentionItem[],
	principal: NarratorPrincipal,
	signal?: AbortSignal,
): Promise<void> {
	try {
		const snapshots = await readPermissionQuickSnapshots(items, principal, signal);
		for (const item of items) {
			const snapshot = snapshots.get(item.id);
			if (snapshot && pendingPermissions.get(item.requestId) === snapshot.pending)
				item.quickDecision = snapshot.quickDecision;
		}
	} catch (error) {
		signal?.throwIfAborted();
		logger.warn("Plan quick decisions unavailable", { error: String(error) });
	}
}

type QuestionSummary = Pick<
	typeof narratorQuestions.$inferSelect,
	"id" | "narratorId" | "toolCallId" | "toolUseId" | "origin" | "createdAt"
> & { header: string | null };
const questionColumns = {
	id: narratorQuestions.id,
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
	const blocking = isAsyncQuestionAwaited(row.id);
	return {
		...baseItem(owner),
		id: `question:${row.id}`,
		kind: "async_question",
		source: "question",
		requestId: row.id,
		toolCallId: row.toolCallId,
		...(form ? { toolName: "GenUI", toolUseId: row.toolUseId } : { toolName: "AskUserQuestion" }),
		createdAt: row.createdAt,
		blocking,
		summary: row.header?.trim() ?? "",
	};
}

async function readQuestionSummary(id: string, principal: NarratorPrincipal, signal?: AbortSignal) {
	return readQueryFirst(
		db
			.select(questionColumns)
			.from(narratorQuestions)
			.innerJoin(narrators, eq(narrators.id, narratorQuestions.narratorId))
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

/**
 * CROSS JOIN fixes the loop order. The existing (narrator_id,status) index probes only
 * open questions of readable narrators; neither JSON bodies nor historical questions
 * are scanned. Sorting the right side of the join is limited to one owner's OPEN set.
 */
function questionPageQuery(
	principal: NarratorPrincipal,
	cursor: Extract<Cursor, { phase: "questions" }>,
	limit: number,
) {
	return sql`select ${narratorQuestions.id} as id, ${narratorQuestions.narratorId} as narratorId,
		${narratorQuestions.toolCallId} as toolCallId, ${narratorQuestions.createdAt} as createdAt,
		${narratorQuestions.toolUseId} as toolUseId, ${narratorQuestions.origin} as origin,
		${questionColumns.header} as header
		from ${narrators} cross join ${narratorQuestions} indexed by idx_narrator_questions_narrator_status
		where ${narratorQuestions.narratorId} = ${narrators.id}
			and ${narratorQuestions.status} = 'open'
			and ${questionAssignmentWhere(principal)}
			and ${narrators.id} >= ${cursor.narratorId}
			and (${narrators.id} > ${cursor.narratorId} or ${narratorQuestions.id} > ${cursor.questionId})
			and ${narratorReadableWhere(principal) ?? sql`1`}
		order by ${narrators.id}, ${narratorQuestions.id} limit ${limit}`;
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
	const finish = async (more: boolean): Promise<HumanAttentionPage> => {
		const page = entries.slice(0, limit);
		const resume = entries.length > limit ? page.at(-1)?.cursor : cursor;
		const items = page.map((entry) => entry.item);
		await addPermissionQuickDecisions(items, principal, options.signal);
		return {
			items,
			nextCursor: more && resume ? encodeCursor(resume) : null,
		};
	};
	try {
		if (cursor.phase === "live") {
			const ids = liveIdsAfter(cursor.after);
			for (const id of ids) {
				context.check();
				if (checked >= CANDIDATE_BUDGET || context.expired()) return await finish(true);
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
				if (entries.length > limit) return await finish(true);
			}
			cursor = { v: 1, phase: "outline", after: "" };
		}
		if (cursor.phase === "outline") {
			// Bounded reads of the outline (`outline/inbox.ts`), between live gates and async questions.
			const after = cursor.after;
			for (const item of await outlineItems(principal, options.signal)) {
				context.check();
				if (item.id <= after) continue;
				checked++;
				cursor = { v: 1, phase: "outline", after: item.id };
				entries.push({ item, cursor });
				if (entries.length > limit) return await finish(true);
			}
			cursor = { v: 1, phase: "questions", narratorId: "", questionId: "" };
		}
		while (true) {
			context.check();
			if (checked >= CANDIDATE_BUDGET || context.expired()) return await finish(true);
			const take = Math.min(CANDIDATE_BUDGET - checked, limit + 1 - entries.length);
			const rows: QuestionSummary[] = await readDbAll<QuestionSummary>(
				db,
				questionPageQuery(principal, cursor, take),
				{ executionPolicy: "worker-required", signal: options.signal },
			);
			for (const row of rows) {
				context.check();
				checked++;
				cursor = { v: 1, phase: "questions", narratorId: row.narratorId, questionId: row.id };
				if (isAsyncQuestionAwaited(row.id)) continue;
				const item = await questionItem(row, context);
				if (item) entries.push({ item, cursor });
				if (entries.length > limit) return await finish(true);
			}
			if (rows.length < take) return await finish(false);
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
			await addPermissionQuickDecisions([found.item], principal, options.signal);
			const detail = await permissionDetail(found.item, found.live, found.owner);
			if (detail.tooLarge) delete detail.item.quickDecision;
			return detail;
		}
		if (parsed.source === "outline") {
			// The row only: its questions, diff or digest are read from the outline API.
			const item = (await outlineItems(principal, options.signal)).find(
				(i) => i.id === attentionId,
			);
			if (!item) throw new NotFoundError("Human attention", attentionId);
			return { item };
		}
		const row = await readQuestionSummary(parsed.requestId, principal, options.signal);
		const item = row ? await questionItem(row, context) : null;
		if (!item) throw new NotFoundError("Human attention", attentionId);
		context.check();
		// The form card loads its frozen definition from the protected GenUI endpoint.
		if (item.toolName === "GenUI") return { item };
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

/**
 * Connector-only conditional decisions. No generic permission/reflection resolver, no file
 * re-read, no alternate plan, no reset/lock, and no implicit restart recovery.
 */
export async function decideHumanAttentionForPrincipal(
	principal: NarratorPrincipal,
	attentionId: string,
	body: unknown,
	options: {
		signal?: AbortSignal;
		/** HTTP uses the same owning-narrator/team gate and audit path as the original routes. */
		assertPermissionAllowed?: (requestId: string) => Promise<void>;
	} = {},
): Promise<HumanAttentionDecisionResponse> {
	const parsedBody = humanAttentionDecisionSchema.safeParse(body);
	if (!parsedBody.success) throw new ValidationError(parsedBody.error.message);
	const decision = parsedBody.data;
	return await withAttentionDecision(attentionId, async () => {
		options.signal?.throwIfAborted();
		const parsedId = parseId(attentionId);
		if (!parsedId) throw attentionDecisionConflict();
		try {
			if (parsedId.source === "permission") {
				const context = requestContext(principal, options.signal);
				const found = await permissionItem(parsedId.requestId, context);
				if (!found) throw attentionDecisionConflict();
				if (!found.item.canAct) throw new AppError("You cannot decide this item", 403, "FORBIDDEN");
				const snapshot = (
					await readPermissionQuickSnapshots([found.item], principal, options.signal)
				).get(attentionId);
				if (
					!snapshot ||
					snapshot.quickDecision.verb !== decision.verb ||
					snapshot.quickDecision.revision !== decision.revision
				)
					throw attentionDecisionConflict();
				const assertAllowed = async () => {
					options.signal?.throwIfAborted();
					if (options.assertPermissionAllowed) {
						await options.assertPermissionAllowed(parsedId.requestId);
					} else {
						const current = await requestContext(principal, options.signal).narrator(
							found.item.narratorId,
						);
						if (!current?.canAct)
							throw new AppError("You cannot decide this item", 403, "FORBIDDEN");
					}
				};
				const assertCurrent = () => {
					options.signal?.throwIfAborted();
					const pending = pendingPermissions.get(parsedId.requestId);
					const current =
						pending &&
						permissionQuickDecision(found.item, pending, principal.userId, snapshot.outline);
					if (
						pending !== snapshot.pending ||
						!current ||
						current.verb !== decision.verb ||
						current.revision !== decision.revision
					)
						throw attentionDecisionConflict();
				};
				if (decision.verb === "approvePlan") {
					// Load the resolver before the last awaited gate. Its live-entry claim/cleanup
					// is synchronous, so another endpoint cannot approve the same wait twice.
					const { resolvePermission } = await import("./narrator-permission");
					await assertAllowed();
					assertCurrent();
					const resolved = await resolvePermission(parsedId.requestId, "allow", {
						userId: principal.userId,
						decidedBy: "user",
					});
					if (!resolved) throw attentionDecisionConflict();
				} else if (decision.verb === "executeDraft" && snapshot.outline) {
					const { decideOutlinePlanRequest } = await import("./outline-plan-mode");
					const submission = outlinePlanSubmissionOf(snapshot.pending.input);
					if (!submission) throw attentionDecisionConflict();
					await decideOutlinePlanRequest({
						requestId: parsedId.requestId,
						principal,
						body: { action: "draft", seenSeq: submission.seq },
						assertStillAllowed: assertAllowed,
						condition: { nextSeq: snapshot.outline.nextSeq, assertCurrent },
					});
				} else {
					throw attentionDecisionConflict();
				}
			} else if (
				parsedId.source === "outline" &&
				parsedId.requestId.startsWith("p:") &&
				decision.verb === "confirmOutline"
			) {
				const { isOutlineEnabled } = await import("./outline/feature");
				const { canReadSpace, canWriteSpace } = await import("./outline/access");
				const { confirmOutlinePending, readPendingQuickSnapshots } = await import(
					"./outline/pending"
				);
				const { outlineStore: store } = await import("./outline/store");
				if (!isOutlineEnabled()) throw attentionDecisionConflict();
				const pendingId = parsedId.requestId.slice(2);
				// Only bounded heads assigned to this person, not a body read before its ACL.
				const row = (await store.listOpenPendingForDecider(principal.userId, 100)).find(
					(row) => row.id === pendingId,
				);
				if (!row) throw attentionDecisionConflict();
				const space = await store.getSpace(row.spaceId);
				if (!space || !(await canReadSpace(principal, space))) throw attentionDecisionConflict();
				if (!(await canWriteSpace(principal, space)))
					throw new AppError("You cannot decide this item", 403, "FORBIDDEN");
				const snapshot = (
					await readPendingQuickSnapshots(principal.userId, [{ row, space }], store)
				).get(row.id);
				if (!snapshot || snapshot.quickDecision.revision !== decision.revision)
					throw attentionDecisionConflict();
				await confirmOutlinePending({
					pendingId,
					by: { kind: "human", userId: principal.userId },
					store,
					condition: {
						nextSeq: snapshot.nextSeq,
						rev: snapshot.rev,
						assertStillAllowed: async () => {
							options.signal?.throwIfAborted();
							const current = await store.getSpace(row.spaceId);
							if (!isOutlineEnabled() || !current || !(await canWriteSpace(principal, current)))
								throw new AppError("You cannot decide this item", 403, "FORBIDDEN");
						},
					},
				});
			} else {
				throw attentionDecisionConflict();
			}
		} catch (error) {
			// A changed/disappeared target must not turn into a generic permission or recovery.
			if (error instanceof AppError && error.statusCode === 404) throw attentionDecisionConflict();
			throw error;
		}
		logger.info("Human attention conditional decision completed", {
			userId: principal.userId,
			attentionId,
			...decision,
		});
		return { ok: true, attentionId, ...decision };
	});
}
