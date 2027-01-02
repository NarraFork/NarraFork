/**
 * What a session works on while the file outline replaces Dynamic Spec (`shared/agent-steps.ts`):
 * the steps it lists with the `Steps` tool and the goals people gave it. Read by whoever assigned
 * its work (TeamStatus, the background-task panel, the "not delivered" notice), by its task panel
 * and by its own task source (`task-source/steps.ts`).
 *
 * The task tree itself is stored nowhere: it is the subagents and the dispatches between them.
 * This table holds one row per session.
 */
import {
	AGENT_GOAL_TEXT_MAX,
	AGENT_GOALS_MAX,
	AGENT_STEP_STATUSES,
	AGENT_STEP_TEXT_MAX,
	AGENT_STEPS_MAX,
	type AgentGoal,
	type AgentGoalEdit,
	type AgentStep,
	type AgentStepsNode,
	type AgentStepsResponse,
	type AgentStepStatus,
	goalEditKind,
} from "@shared/agent-steps";
import { eq, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { activeDatabaseBackend, db, postgresRuntime } from "../db";
import { narratorSteps as pgNarratorSteps } from "../db/postgres-schema";
import { narratorSteps } from "../db/schema";
import { withDbRetry } from "../lib/db-resilience";
import { ValidationError } from "../lib/errors";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { runAtomicWrite } from "./agent-runtime/runtime-write";
import { isStopRequest } from "./agent-runtime/stop-requests";
import { communicationRead } from "./narrator-communication/reader";
import { isSpecReplaced } from "./outline/feature";
import { type ProtectedTaskMutation, SpecProtectedTaskError } from "./spec-task-service";

/** Ids of one read; longer lists are read in pages. */
const READ_PAGE = 200;
/** Subagents of a session the panel shows the steps of, newest first. */
const TREE_SUBAGENTS = 100;
const TREE_HELPERS = 5;

function parseSteps(json: unknown): AgentStep[] {
	try {
		const value: unknown = JSON.parse(String(json));
		if (!Array.isArray(value)) return [];
		return value
			.filter(
				(step): step is AgentStep =>
					typeof step?.text === "string" &&
					AGENT_STEP_STATUSES.includes(step.status as AgentStepStatus),
			)
			.slice(0, AGENT_STEPS_MAX)
			.map(({ text, status }) => ({ text, status }));
	} catch {
		return [];
	}
}

function parseGoals(json: unknown): AgentGoal[] {
	try {
		const value: unknown = JSON.parse(String(json));
		if (!Array.isArray(value)) return [];
		return value
			.filter(
				(goal): goal is AgentGoal => typeof goal?.id === "string" && typeof goal?.text === "string",
			)
			.map(({ id, text, original, byAgent }) => ({
				id,
				text,
				...(typeof original === "string" ? { original } : {}),
				...(byAgent === true ? { byAgent } : {}),
			}));
	} catch {
		return [];
	}
}

/** Steps by session; one without a list is absent, and so is every one while spec:// is in use. */
export async function readAgentSteps(
	narratorIds: readonly string[],
	signal?: AbortSignal,
): Promise<Map<string, AgentStep[]>> {
	const out = new Map<string, AgentStep[]>();
	if (!isSpecReplaced()) return out;
	const ids = [...new Set(narratorIds)];
	for (let start = 0; start < ids.length; start += READ_PAGE) {
		const page = ids.slice(start, start + READ_PAGE);
		const rows = await communicationRead(
			`SELECT narrator_id, steps_json FROM narrator_steps WHERE narrator_id IN (${page.map(() => "?").join(",")}) LIMIT ?`,
			[...page, page.length],
			{ signal },
		);
		for (const row of rows) {
			const steps = parseSteps(row.steps_json);
			if (steps.length > 0) out.set(String(row.narrator_id), steps);
		}
	}
	return out;
}

/** Whitespace folded, cut to size. Throws on an empty step. */
export function normalizeSteps(steps: readonly AgentStep[]): AgentStep[] {
	if (steps.length > AGENT_STEPS_MAX)
		throw new Error(`At most ${AGENT_STEPS_MAX} steps. Hand larger parts to a subagent.`);
	return steps.map(({ text, status }) => {
		const line = Array.from(text.replace(/\s+/g, " ").trim());
		if (line.length === 0) throw new Error("A step needs a text.");
		return {
			text:
				line.length > AGENT_STEP_TEXT_MAX
					? `${line.slice(0, AGENT_STEP_TEXT_MAX - 1).join("")}…`
					: line.join(""),
			status,
		};
	});
}

export interface SessionWork {
	goals: AgentGoal[];
	steps: AgentStep[];
}

async function readRow(narratorId: string, signal?: AbortSignal): Promise<SessionWork | null> {
	const [row] = await communicationRead(
		"SELECT steps_json, goals_json FROM narrator_steps WHERE narrator_id = ? LIMIT 1",
		[narratorId],
		{ signal },
	);
	return row ? { goals: parseGoals(row.goals_json), steps: parseSteps(row.steps_json) } : null;
}

/**
 * A session that worked with Dynamic Spec before keeps what was open there: its protected tasks
 * become goals, the others steps. Once per session, on its first read here: a row means it
 * happened. `spec://tasks.json` itself is left alone, for when the setting is turned off.
 */
async function takeOverSpecTasks(narratorId: string): Promise<void> {
	const { readTasksFileForNarrator } = await import("./spec-vfs-service");
	const { parseSpecTasksDocument } = await import("./spec-task-service");
	const open = parseSpecTasksDocument(
		(await readTasksFileForNarrator(narratorId)).content,
	).tasks.filter((task) => task.status !== "done");
	if (open.length === 0) return;
	const goals = open
		.filter((task) => task.protected)
		.slice(0, AGENT_GOALS_MAX)
		.map((task) => ({ id: goalId(), text: task.text }));
	const steps = normalizeSteps(
		open
			.filter((task) => !task.protected)
			.slice(0, AGENT_STEPS_MAX)
			.map((task) => ({ text: task.text, status: task.status === "doing" ? "doing" : "todo" })),
	);
	await update(narratorId, (row) => (row ? null : { goals, steps }));
}

/** What the session works on. Rejects when it cannot be read. */
export async function readSessionWork(
	narratorId: string,
	signal?: AbortSignal,
): Promise<SessionWork> {
	let row = await readRow(narratorId, signal);
	if (!row) {
		await takeOverSpecTasks(narratorId);
		row = await readRow(narratorId, signal);
	}
	return row ?? { goals: [], steps: [] };
}

/** One read-check-write of the session's row; `change` returns null to leave it as it is. */
async function update(
	narratorId: string,
	change: (row: SessionWork | null) => SessionWork | null,
): Promise<SessionWork | null> {
	const valuesOf = (work: SessionWork) => ({
		goalsJson: JSON.stringify(work.goals),
		stepsJson: JSON.stringify(work.steps),
		updatedAt: new Date().toISOString(),
	});
	const parse = (row: { goalsJson: string; stepsJson: string } | undefined) =>
		row ? { goals: parseGoals(row.goalsJson), steps: parseSteps(row.stepsJson) } : null;
	if (activeDatabaseBackend === "sqlite")
		return await withDbRetry(async () =>
			runAtomicWrite(db, "agentSteps.update", (tx) => {
				const current = tx
					.select()
					.from(narratorSteps)
					.where(eq(narratorSteps.narratorId, narratorId))
					.get();
				const next = change(parse(current));
				if (!next) return null;
				const set = valuesOf(next);
				tx.insert(narratorSteps)
					.values({ narratorId, ...set })
					.onConflictDoUpdate({ target: narratorSteps.narratorId, set })
					.run();
				return next;
			}),
		);
	const pg = postgresRuntime?.client.db;
	if (!pg) throw new Error("PostgreSQL is unavailable");
	return await updatePostgres(pg, narratorId, (row) => {
		const next = change(parse(row));
		return next && { work: next, set: valuesOf(next) };
	});
}

type PgRow = typeof pgNarratorSteps.$inferSelect;
type PgChange = (row: PgRow | undefined) => {
	work: SessionWork;
	set: Pick<PgRow, "goalsJson" | "stepsJson" | "updatedAt">;
} | null;
type PgTx = Parameters<Parameters<BunSQLDatabase["transaction"]>[0]>[0];

async function updatePostgresSection(tx: PgTx, narratorId: string, change: PgChange) {
	// The session's own row serializes its writers, also before it has a row here.
	await tx.execute(sql`SELECT 1 FROM narrators WHERE id = ${narratorId} FOR NO KEY UPDATE`);
	const [current] = await tx
		.select()
		.from(pgNarratorSteps)
		.where(eq(pgNarratorSteps.narratorId, narratorId))
		.limit(1);
	const next = change(current);
	if (!next) return null;
	await tx
		.insert(pgNarratorSteps)
		.values({ narratorId, ...next.set })
		.onConflictDoUpdate({ target: pgNarratorSteps.narratorId, set: next.set });
	return next.work;
}

const updatePostgres = (database: BunSQLDatabase, narratorId: string, change: PgChange) =>
	database.transaction((tx) => updatePostgresSection(tx, narratorId, change));

const goalId = () => generateId().slice(0, 6);

function goalText(text: string): string {
	const goal = text.trim();
	if (!goal) throw new ValidationError("A goal needs a text.");
	if ([...goal].length > AGENT_GOAL_TEXT_MAX)
		throw new ValidationError(`A goal may have at most ${AGENT_GOAL_TEXT_MAX} characters.`);
	return goal;
}

function withGoal(goals: readonly AgentGoal[], goal: AgentGoal): AgentGoal[] {
	if (goals.length >= AGENT_GOALS_MAX)
		throw new ValidationError(`A session may have at most ${AGENT_GOALS_MAX} open goals.`);
	return [...goals, goal];
}

/**
 * What the session's edits would take from its open goals: the commitments taskReflection reviews,
 * as it does protected tasks under Dynamic Spec. Adding a goal, or sending one as it stands, takes
 * nothing.
 */
function goalMutations(
	goals: readonly AgentGoal[],
	edits: readonly AgentGoalEdit[],
): ProtectedTaskMutation[] {
	return edits.flatMap((edit): ProtectedTaskMutation[] => {
		const goal = goals.find((item) => item.id === edit.goal);
		const text = edit.text?.trim();
		if (!goal || text === goal.text) return [];
		return [
			{
				kind: text ? "modify" : "delete",
				text: goal.text,
				fromStatus: "doing",
				toStatus: text ? "doing" : "deleted",
				details: [
					...(text ? [`→ ${text}`] : []),
					...(goal.original ? [`Original: ${goal.original}`] : []),
					edit.reason,
				].join("\n"),
				createdBy: goal.byAgent ? "assistant" : "user",
			},
		];
	});
}

/** {@link goalMutations} on the goals as they are now. */
export async function readGoalMutations(
	narratorId: string,
	edits: readonly AgentGoalEdit[],
): Promise<ProtectedTaskMutation[]> {
	return goalMutations((await readSessionWork(narratorId)).goals, edits);
}

function editGoals(goals: readonly AgentGoal[], edits: readonly AgentGoalEdit[]): AgentGoal[] {
	let next = [...goals];
	for (const edit of edits) {
		const kind = goalEditKind(edit);
		if (kind === "drop") {
			next = next.filter((goal) => goal.id !== edit.goal);
			continue;
		}
		const text = goalText(edit.text ?? "");
		if (next.some((goal) => goal.text === text && goal.id !== edit.goal))
			throw new ValidationError(`There is already a goal with this text: ${text}`);
		if (kind === "add") {
			next = withGoal(next, { id: goalId(), text, byAgent: true });
			continue;
		}
		next = next.map((goal) => {
			if (goal.id !== edit.goal) return goal;
			if (goal.byAgent) return { ...goal, text };
			const original = goal.original ?? goal.text;
			return { id: goal.id, text, ...(original === text ? {} : { original }) };
		});
	}
	return next;
}

export interface AgentGoalChange {
	/** Ids of the goals reached. */
	finished?: readonly string[];
	edits?: readonly AgentGoalEdit[];
	/** taskReflection agreed to this call. */
	reviewed?: boolean;
}

/**
 * The session's own write: replaces the step list, finishes the goals named and edits its goals.
 * All of it or nothing: throws on a goal that is not open, and on rewording or dropping one
 * without a review. `closed` are the goals this took off the list, `previous` the steps it replaced.
 */
export async function writeAgentSteps(
	narratorId: string,
	steps: readonly AgentStep[],
	{ finished = [], edits = [], reviewed = false }: AgentGoalChange = {},
): Promise<SessionWork & { closed: AgentGoal[]; previous: AgentStep[] }> {
	const next = normalizeSteps(steps);
	const named = [...finished, ...edits.flatMap((edit) => edit.goal ?? [])];
	const twice = named.find((id, index) => named.indexOf(id) !== index);
	if (twice) throw new ValidationError(`Goal "${twice}" is named twice in this call.`);
	await readSessionWork(narratorId);
	let closed: AgentGoal[] = [];
	let previous: AgentStep[] = [];
	const work = await update(narratorId, (row) => {
		const goals = row?.goals ?? [];
		for (const id of named)
			if (!goals.some((goal) => goal.id === id))
				throw new ValidationError(
					`No open goal "${id}". Open goals: ${goals.map((goal) => goal.id).join(", ") || "none"}.`,
				);
		const mutations = goalMutations(goals, edits);
		if (mutations.length > 0 && !reviewed) throw new SpecProtectedTaskError(mutations);
		const kept = editGoals(
			goals.filter((goal) => !finished.includes(goal.id)),
			edits,
		);
		closed = goals.filter((goal) => !kept.some((item) => item.id === goal.id));
		previous = row?.steps ?? [];
		return { goals: kept, steps: next };
	});
	await announce(narratorId);
	return { ...(work ?? { goals: [], steps: next }), closed, previous };
}

/** A person's goal; one with the same text is not added twice. */
export async function addAgentGoal(narratorId: string, text: string): Promise<{ added: boolean }> {
	const goal = goalText(text);
	await readSessionWork(narratorId);
	const added = await update(narratorId, (row) => {
		const goals = row?.goals ?? [];
		if (goals.some((item) => item.text === goal)) return null;
		return { steps: row?.steps ?? [], goals: withGoal(goals, { id: goalId(), text: goal }) };
	});
	if (added) await announce(narratorId);
	return { added: added !== null };
}

/** A person takes a goal back. False when it is not open any more. */
export async function removeAgentGoal(narratorId: string, id: string): Promise<boolean> {
	const removed = await update(narratorId, (row) =>
		row?.goals.some((goal) => goal.id === id)
			? { ...row, goals: row.goals.filter((goal) => goal.id !== id) }
			: null,
	);
	if (removed) await announce(narratorId);
	return removed !== null;
}

/** A fork goes on with its parent's goals and steps, or with none (`clear`). */
export async function forkAgentSteps(
	parentId: string,
	childId: string,
	clear: boolean,
): Promise<void> {
	const work = clear ? { goals: [], steps: [] } : await readSessionWork(parentId);
	await update(childId, () => work);
}

/**
 * A receipt says what came of the work, so the list goes with it, unless the session still owes
 * another one. Best effort: a list left over is replaced by the next.
 */
export async function clearStepsAfterReceipt(
	narratorId: string,
	/** The task it answered. What a stopped session waits for is a step of the work, not its end. */
	taskId = "",
): Promise<void> {
	try {
		const [left] = await communicationRead(
			`SELECT 1 AS hit FROM narrator_steps s WHERE s.narrator_id = ? AND NOT EXISTS (
				SELECT 1 FROM agent_message_tasks t WHERE t.recipient_id = s.narrator_id AND t.receipt_inbox_id IS NULL
				AND NOT ${isStopRequest("t")}
			) AND NOT EXISTS (
				SELECT 1 FROM agent_message_tasks t WHERE t.source_inbox_id = ? AND ${isStopRequest("t")}
			) AND NOT EXISTS (
				SELECT 1 FROM scheduled_task_runs r WHERE r.narrator_id = s.narrator_id AND r.status = 'running'
			) LIMIT 1`,
			[narratorId, taskId],
		);
		if (!left) return;
		await update(narratorId, (row) => row && { ...row, steps: [] });
		await announce(narratorId);
	} catch (error) {
		logger.warn("Steps not cleared after a receipt", { narratorId, error: String(error) });
	}
}

/** The pages that show the list: the session's own, its parent's and, for a helper, the root's. */
async function announce(narratorId: string): Promise<void> {
	try {
		const [row] = await communicationRead(
			"SELECT parent_narrator_id, acl_root_narrator_id FROM narrators WHERE id = ? LIMIT 1",
			[narratorId],
		);
		const { broadcastToNarrator } = await import("../websocket/narrator-ws");
		const pages = new Set([narratorId, row?.parent_narrator_id, row?.acl_root_narrator_id]);
		for (const page of pages)
			if (typeof page === "string" && page)
				broadcastToNarrator(page, { type: "agent_steps_changed", narratorId: page });
	} catch (error) {
		logger.debug("Steps change not announced", { narratorId, error: String(error) });
	}
}

/**
 * A session's own goals and steps, and its subagents that have steps or helpers, with their helpers, for its panel. The
 * caller has checked read access to the session, which covers its subagents. SQLite only, like
 * the panel's own list.
 */
export async function readAgentStepsTree(
	narratorId: string,
	signal?: AbortSignal,
): Promise<AgentStepsResponse> {
	const own = isSpecReplaced()
		? await readSessionWork(narratorId, signal)
		: { goals: [], steps: [] };
	const rows = await communicationRead(
		`SELECT id, title, status FROM narrators WHERE parent_narrator_id = ? AND type = 'subagent'
		ORDER BY created_at DESC, id DESC LIMIT ?`,
		[narratorId, TREE_SUBAGENTS],
		{ signal },
	);
	const children = rows.map(({ id, title, status }) => ({ id, title, status }));
	const ids = children.map((row) => String(row.id));
	if (ids.length === 0) return { ...own, agents: [] };
	const { listNestedSubagents } = await import("./subagent-nested");
	const nested = await listNestedSubagents(ids, TREE_HELPERS);
	const helpers = [...nested.values()].flatMap((entry) => entry.subagents.map((row) => row.id));
	const steps = await readAgentSteps([...ids, ...helpers], signal);
	const node = (
		row: { id: unknown; title: unknown; status: unknown },
		parentId: string,
	): AgentStepsNode => ({
		narratorId: String(row.id),
		parentId,
		title: row.title == null ? null : String(row.title),
		status: String(row.status),
		steps: steps.get(String(row.id)) ?? [],
	});
	return {
		...own,
		agents: children.flatMap((child) => {
			const id = String(child.id);
			const below = nested.get(id)?.subagents ?? [];
			if (!steps.has(id) && below.length === 0) return [];
			return [node(child, narratorId), ...below.map((helper) => node(helper, id))];
		}),
	};
}
