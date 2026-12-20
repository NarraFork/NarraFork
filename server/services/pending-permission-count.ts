/**
 * Counts the pending approvals that several sessions show, in one read.
 *
 * Gives each session the same number `getPendingPermissions(id).length` gives it: its own
 * pending tool calls, plus those of its children whose spawning call is in its own history,
 * leaving out calls whose reflection is still deciding. The dashboard used to call
 * `getPendingPermissions` once per waiting session; this reads only the columns the count
 * needs (no tool input) for all of them at once.
 */

import { and, eq, exists, inArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { db } from "../db";
import { narratorMessageRefs, narratorMessages, narrators, narratorToolCalls } from "../db/schema";
import { readQuery, type ReadQueryOptions } from "../db/worker-read";
import { shouldHidePendingPermission } from "./pending-permission-visibility";

/** The tools whose call spawns a child session (kept in step with narrator-messages.ts). */
const SUBAGENT_TOOL_NAMES = ["Agent", "Task", "Send"] as const;

/**
 * Most pending rows one count reads. A dashboard badge past this many approvals stops
 * growing rather than failing the whole summary.
 */
export const PENDING_PERMISSION_COUNT_ROWS = 2_000;

export async function countPendingPermissions(
	narratorIds: readonly string[],
	readOptions: Omit<ReadQueryOptions, "maxRows"> = {},
): Promise<number> {
	if (narratorIds.length === 0) return 0;
	const ids = [...new Set(narratorIds)];
	const callerTool = alias(narratorToolCalls, "permission_count_caller_tool");
	// A child's call counts for its parent only when the parent's own history holds the
	// subagent call that started the child, as in getPendingPermissions.
	const visibleToParent = exists(
		db
			.select({ one: sql`1` })
			.from(callerTool)
			.innerJoin(
				narratorMessageRefs,
				and(
					eq(narratorMessageRefs.messageId, callerTool.messageId),
					eq(narratorMessageRefs.narratorId, narrators.parentNarratorId),
				),
			)
			.where(
				and(
					eq(callerTool.toolUseId, narratorMessages.parentToolUseId),
					inArray(callerTool.toolName, [...SUBAGENT_TOOL_NAMES]),
				),
			),
	);
	const rows = await readQuery(
		db
			.select({
				ownerNarratorId: narratorToolCalls.narratorId,
				parentNarratorId: narrators.parentNarratorId,
				suggestions: narratorToolCalls.permissionSuggestions,
				visibleToParent: sql<number>`case when ${visibleToParent} then 1 else 0 end`,
			})
			.from(narratorToolCalls)
			.innerJoin(narratorMessages, eq(narratorMessages.id, narratorToolCalls.messageId))
			.innerJoin(narrators, eq(narrators.id, narratorToolCalls.narratorId))
			.where(
				and(
					eq(narratorToolCalls.status, "pending"),
					or(inArray(narratorToolCalls.narratorId, ids), inArray(narrators.parentNarratorId, ids)),
				),
			)
			.limit(PENDING_PERMISSION_COUNT_ROWS),
		{ ...readOptions, maxRows: PENDING_PERMISSION_COUNT_ROWS },
	);
	const wanted = new Set(ids);
	let total = 0;
	for (const row of rows) {
		if (shouldHidePendingPermission(row.suggestions)) continue;
		if (wanted.has(row.ownerNarratorId)) total++;
		if (
			row.parentNarratorId !== null &&
			wanted.has(row.parentNarratorId) &&
			Number(row.visibleToParent) === 1
		)
			total++;
	}
	return total;
}
