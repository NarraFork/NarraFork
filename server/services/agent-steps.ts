/**
 * The step list of a subagent (`shared/agent-steps.ts`): written by the subagent with the `Steps`
 * tool, read by whoever assigned its work (TeamStatus, the background-task panel, the "not
 * delivered" notice) and by the subagent's own reminders.
 *
 * The tree itself is stored nowhere: it is the subagents and the dispatches between them. This
 * table only holds one row of progress per session.
 */
import {
	AGENT_STEP_STATUSES,
	AGENT_STEP_TEXT_MAX,
	AGENT_STEPS_MAX,
	type AgentStep,
	type AgentStepsNode,
	type AgentStepsResponse,
	type AgentStepStatus,
} from "@shared/agent-steps";
import { eq } from "drizzle-orm";
import { activeDatabaseBackend, db, postgresRuntime } from "../db";
import { narratorSteps as pgNarratorSteps } from "../db/postgres-schema";
import { narratorSteps } from "../db/schema";
import { withDbRetry } from "../lib/db-resilience";
import { logger } from "../lib/logger";
import { communicationRead } from "./narrator-communication/reader";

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

/** Steps by session; one without a list is absent. */
export async function readAgentSteps(
	narratorIds: readonly string[],
	signal?: AbortSignal,
): Promise<Map<string, AgentStep[]>> {
	const out = new Map<string, AgentStep[]>();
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

/** Replaces the whole list; an empty one removes it. */
export async function writeAgentSteps(
	narratorId: string,
	steps: readonly AgentStep[],
): Promise<AgentStep[]> {
	const next = normalizeSteps(steps);
	const row = {
		narratorId,
		stepsJson: JSON.stringify(next),
		updatedAt: new Date().toISOString(),
	};
	const set = { stepsJson: row.stepsJson, updatedAt: row.updatedAt };
	if (activeDatabaseBackend === "sqlite")
		await withDbRetry(async () => {
			if (next.length === 0)
				db.delete(narratorSteps).where(eq(narratorSteps.narratorId, narratorId)).run();
			else
				db.insert(narratorSteps)
					.values(row)
					.onConflictDoUpdate({ target: narratorSteps.narratorId, set })
					.run();
		});
	else {
		const pg = postgresRuntime?.client.db;
		if (!pg) throw new Error("PostgreSQL is unavailable");
		if (next.length === 0)
			await pg.delete(pgNarratorSteps).where(eq(pgNarratorSteps.narratorId, narratorId));
		else
			await pg
				.insert(pgNarratorSteps)
				.values(row)
				.onConflictDoUpdate({ target: pgNarratorSteps.narratorId, set });
	}
	await announce(narratorId);
	return next;
}

/**
 * A receipt says what came of the work, so the list goes with it, unless the session still owes
 * another one. Best effort: a list left over is replaced by the next.
 */
export async function clearStepsAfterReceipt(narratorId: string): Promise<void> {
	try {
		const [left] = await communicationRead(
			`SELECT 1 AS hit FROM narrator_steps s WHERE s.narrator_id = ? AND NOT EXISTS (
				SELECT 1 FROM agent_message_tasks t WHERE t.recipient_id = s.narrator_id AND t.receipt_inbox_id IS NULL
			) LIMIT 1`,
			[narratorId],
		);
		if (left) await writeAgentSteps(narratorId, []);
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
 * The subagents of a session that have steps or helpers, with their helpers, for its panel. The
 * caller has checked read access to the session, which covers its subagents. SQLite only, like
 * the panel's own list.
 */
export async function readAgentStepsTree(
	narratorId: string,
	signal?: AbortSignal,
): Promise<AgentStepsResponse> {
	const rows = await communicationRead(
		`SELECT id, title, status FROM narrators WHERE parent_narrator_id = ? AND type = 'subagent'
		ORDER BY created_at DESC, id DESC LIMIT ?`,
		[narratorId, TREE_SUBAGENTS],
		{ signal },
	);
	const children = rows.map(({ id, title, status }) => ({ id, title, status }));
	const ids = children.map((row) => String(row.id));
	if (ids.length === 0) return { agents: [] };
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
		agents: children.flatMap((child) => {
			const id = String(child.id);
			const below = nested.get(id)?.subagents ?? [];
			if (!steps.has(id) && below.length === 0) return [];
			return [node(child, narratorId), ...below.map((helper) => node(helper, id))];
		}),
	};
}
