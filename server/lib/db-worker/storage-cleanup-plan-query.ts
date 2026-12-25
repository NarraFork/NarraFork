import type { Database } from "bun:sqlite";
import { TEAM_WORK_ITEM_FINISHED_STATES } from "@shared/project-teams";
import {
	buildNarratorCleanupPlan,
	type NarratorCleanupPlan,
	type NarratorCleanupRecord,
	type SessionCleanupTarget,
	summarizeCleanupPlan,
} from "../../services/database-cleanup-utils";
import {
	collectSessionAggregateStats,
	numberFromRow,
	summarizeToolCallPayloads,
} from "../../services/storage-scan-queries";
import type {
	DatabaseCleanupPlanParams,
	DatabaseCleanupPlanResult,
	StorageScanCleanupSummariesParams,
	StorageScanCleanupSummariesResult,
	StorageScanCleanupSummary,
} from "./protocol";

export const NARRATOR_CLEANUP_COLUMNS = `
	id,
	parent_narrator_id AS parentNarratorId,
	type,
	variant,
	traits,
	-- Only shown in samples; keeps one row's size bounded.
	substr(title, 1, 200) AS title,
	status,
	-- The count lives on narrator_runtime only; no row (or NULL) reads as 0.
	COALESCE((SELECT nrt.message_count FROM narrator_runtime nrt WHERE nrt.narrator_id = narrators.id), 0) AS messageCount,
	created_at AS createdAt,
	updated_at AS updatedAt,
	last_message_at AS lastMessageAt,
	COALESCE(is_background, 0) AS isBackground,
	background_status AS backgroundStatus`;

export function normalizeNarratorCleanupRecord(
	row: Record<string, unknown>,
): NarratorCleanupRecord {
	let traits: string[] | null = null;
	if (row.traits != null) {
		try {
			const parsed = typeof row.traits === "string" ? JSON.parse(row.traits) : row.traits;
			traits = Array.isArray(parsed) ? parsed : null;
		} catch {
			traits = null;
		}
	}
	return {
		id: String(row.id ?? ""),
		parentNarratorId: row.parentNarratorId ? String(row.parentNarratorId) : null,
		type: String(row.type ?? "primary"),
		variant: String(row.variant ?? "primary"),
		traits,
		title: row.title ? String(row.title) : null,
		status: String(row.status ?? "idle"),
		messageCount: numberFromRow(row.messageCount),
		createdAt: String(row.createdAt ?? ""),
		updatedAt: String(row.updatedAt ?? ""),
		lastMessageAt: row.lastMessageAt ? String(row.lastMessageAt) : null,
		isBackground: numberFromRow(row.isBackground) === 1,
		backgroundStatus: row.backgroundStatus ? String(row.backgroundStatus) : null,
	};
}

/**
 * Read every session's plan metadata and return a planner over that one snapshot.
 *
 * The rows stay in this worker: planning needs all of them, and a large installation has more than
 * may cross to the main thread. Only plan summaries leave.
 */
function loadCleanupPlanner(sqlite: Database) {
	const finishedStates = TEAM_WORK_ITEM_FINISHED_STATES.map((state) => `'${state}'`).join(", ");
	// Deleted sessions (tombstones) are already on their way out through the purge job.
	const statement = sqlite.prepare<Record<string, unknown>, []>(
		`SELECT ${NARRATOR_CLEANUP_COLUMNS},
			EXISTS (SELECT 1 FROM terminals t WHERE t.narrator_id = narrators.id AND t.status = 'running')
				AS hasRunningTerminal,
			-- Same rule as listTeamsWithLiveWork: such a coordinator cannot be deleted.
			EXISTS (SELECT 1 FROM team_work_items twi WHERE twi.team_id = narrators.id
				AND (twi.state NOT IN (${finishedStates}) OR twi.worktree_resource_id IS NOT NULL))
				AS hasLiveTeamWork
		FROM narrators
		WHERE deleted_at IS NULL`,
	);
	const narrators: NarratorCleanupRecord[] = [];
	const runningTerminalIds = new Set<string>();
	const liveTeamIds = new Set<string>();
	try {
		for (const row of statement.iterate()) {
			const narrator = normalizeNarratorCleanupRecord(row);
			narrators.push(narrator);
			if (numberFromRow(row.hasRunningTerminal) === 1) runningTerminalIds.add(narrator.id);
			if (numberFromRow(row.hasLiveTeamWork) === 1) liveTeamIds.add(narrator.id);
		}
	} finally {
		statement.finalize();
	}
	return (target: SessionCleanupTarget, staleCutoffIso?: string): NarratorCleanupPlan =>
		buildNarratorCleanupPlan(target, narrators, {
			staleCutoffIso,
			runningTerminalIds,
			liveTeamIds,
		});
}

/** Plan one session cleanup. Counts and ids are complete; only the row samples are capped. */
export function readDatabaseCleanupPlan(
	sqlite: Database,
	params: DatabaseCleanupPlanParams,
): DatabaseCleanupPlanResult {
	const plan = loadCleanupPlanner(sqlite)(params.target, params.staleCutoffIso);
	return summarizeCleanupPlan(plan, params.sampleLimit);
}

/** Cleanup-candidate counts and byte totals for the storage breakdown. */
export function readCleanupSummaries(
	sqlite: Database,
	params: StorageScanCleanupSummariesParams,
): StorageScanCleanupSummariesResult {
	const planFor = loadCleanupPlanner(sqlite);
	const summarize = (
		target: SessionCleanupTarget,
		staleCutoffIso?: string,
	): StorageScanCleanupSummary => {
		const plan = summarizeCleanupPlan(planFor(target, staleCutoffIso), 0);
		return {
			count: plan.sessionCount,
			blockedCount: plan.blockedCount,
			oldestAt: plan.oldestAt,
			approxBytes: collectSessionAggregateStats(sqlite, plan.narratorIds, params.relations)
				.approxBytes,
		};
	};
	return {
		archivedSessions: summarize("archivedSessions"),
		staleSessions: summarize("staleSessions", params.staleCutoffIso),
		toolCalls: summarizeToolCallPayloads(sqlite, params.toolCallCutoffIso),
	};
}
