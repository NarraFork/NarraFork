/**
 * The start briefing of a team worker (Project Teams P6b, awareness).
 *
 * When `Agent({ isolation: "worktree" })` or `Agent({ workdir })` starts a work item, the worker's
 * first message gets one deterministic block after its task: the project's exclusive paths with
 * their holders (as the coordinator reads them, `pathLockStatus`), then the other open items of
 * live teams in the project, its own team's first: title, branch, its worker (`label (id)`, for
 * Send) and the top-level entries of the paths it changed so far, read from the stored
 * `changed_paths_json` (the overlap pass keeps it current; no git runs here). Another team's name,
 * titles and branch appear only when everyone who can read this team's coordinator can read that
 * one (`namedTeamsFor`, as in the overlap notices); otherwise "another team's work item".
 *
 * Bounded: two indexed reads of at most {@link BRIEFING_ITEMS_MAX}+1 rows, then one item's stored
 * paths (≤ 128 KiB) per read with a yield in between, one read of the workers' status, the lock
 * rows; the text is at most {@link BRIEFING_MAX_BYTES}. Nothing to say (no other open item and no
 * exclusive path) gives null and no block. SQLite only, like the rest of the team surface.
 */

import { TEAM_WORK_ITEM_FINISHED_STATES } from "@shared/project-teams";
import { and, asc, eq, inArray, ne, notInArray } from "drizzle-orm";
import { activeDatabaseBackend, db } from "../../db";
import { narrators, projectTeams, teamWorkItems } from "../../db/schema";
import type { Locale } from "../../lib/i18n";
import {
	type AwarenessItem,
	type AwarenessLockHolder,
	getTeamAwarenessLabels,
} from "../../lib/prompts/team-awareness-notes";
import { oneLine } from "../../lib/prompts/team-coordinator-notes";

/** Other open items one briefing lists. */
export const BRIEFING_ITEMS_MAX = 10;
/** The briefing's UTF-8 budget. */
export const BRIEFING_MAX_BYTES = 2 * 1024;
/** Top-level entries named per item, each cut to {@link DIR_CHARS}. */
const DIRS_MAX = 6;
const DIR_CHARS = 60;

const FINISHED = [...TEAM_WORK_ITEM_FINISHED_STATES];
const utf8Bytes = (value: string) => Buffer.byteLength(value, "utf8");
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A path's top-level entry: a directory keeps its trailing `/`, a root file stays as it is. */
const topLevel = (path: string) => {
	const slash = path.indexOf("/");
	return slash < 0 ? path : path.slice(0, slash + 1);
};

interface OtherItem {
	id: string;
	teamId: string;
	title: string;
	branch: string | null;
	worker: string | null;
}

function openItems(projectId: string, ownItemId: string, teamId: string, sameTeam: boolean) {
	return db
		.select({
			id: teamWorkItems.id,
			teamId: teamWorkItems.teamId,
			title: teamWorkItems.title,
			branch: teamWorkItems.branchName,
			worker: teamWorkItems.workerNarratorId,
		})
		.from(teamWorkItems)
		.innerJoin(projectTeams, eq(projectTeams.narratorId, teamWorkItems.teamId))
		.innerJoin(narrators, eq(narrators.id, projectTeams.narratorId))
		.where(
			and(
				eq(teamWorkItems.projectId, projectId),
				notInArray(teamWorkItems.state, FINISHED),
				ne(teamWorkItems.id, ownItemId),
				sameTeam ? eq(teamWorkItems.teamId, teamId) : ne(teamWorkItems.teamId, teamId),
				eq(projectTeams.status, "active"),
				ne(narrators.status, "archived"),
			),
		)
		.orderBy(asc(teamWorkItems.createdAt), asc(teamWorkItems.id))
		.limit(BRIEFING_ITEMS_MAX + 1)
		.all() satisfies OtherItem[];
}

/** The top-level entries of an item's stored changed paths, sorted, at most {@link DIRS_MAX}. */
function storedTopLevels(itemId: string): { dirs: string[]; more: number } {
	const stored = db
		.select({ paths: teamWorkItems.changedPathsJson })
		.from(teamWorkItems)
		.where(eq(teamWorkItems.id, itemId))
		.limit(1)
		.get()?.paths;
	const tops = new Set<string>();
	if (Array.isArray(stored))
		for (const path of stored) if (typeof path === "string" && path) tops.add(topLevel(path));
	const sorted = [...tops].sort();
	return {
		dirs: sorted.slice(0, DIRS_MAX).map((dir) => oneLine(dir, DIR_CHARS)),
		more: Math.max(0, sorted.length - DIRS_MAX),
	};
}

/** Workers that may still be reached (not archived), as `label (id)`; labels in `teamId`'s scope. */
export async function workerLabels(
	teamId: string,
	ids: readonly string[],
): Promise<Map<string, string>> {
	const unique = [...new Set(ids)];
	if (unique.length === 0) return new Map();
	const live = db
		.select({ id: narrators.id })
		.from(narrators)
		.where(and(inArray(narrators.id, unique), ne(narrators.status, "archived")))
		.limit(unique.length)
		.all();
	const { resolveAgentLabel } = await import("../subagent-label");
	const labels = new Map<string, string>();
	for (const { id } of live) {
		const label = await resolveAgentLabel(teamId, id).catch(() => "");
		labels.set(id, label && label !== id ? `${oneLine(label, 60)} (${id})` : id);
	}
	return labels;
}

async function lockLines(
	teamId: string,
	projectId: string,
): Promise<Array<{ pattern: string; holder: AwarenessLockHolder }>> {
	const { pathLockStatus } = await import("./team-path-locks");
	return (await pathLockStatus(teamId, projectId)).map(({ pattern, holder }) => ({
		pattern: oneLine(pattern, 200),
		holder:
			holder === null
				? { kind: "none" }
				: holder.team === "mine"
					? holder.self
						? { kind: "coordinator" }
						: { kind: "member", label: oneLine(holder.label, 60), id: holder.id }
					: { kind: "other", team: holder.name },
	}));
}

/**
 * The start briefing for the worker of `itemId` (an item of `teamId`), or null when there is
 * nothing to tell. Deterministic for the same stored state.
 */
export async function teamWorkBriefing(input: {
	teamId: string;
	itemId: string;
	locale: Locale;
}): Promise<string | null> {
	if (activeDatabaseBackend !== "sqlite") return null;
	const own = db
		.select({ projectId: teamWorkItems.projectId })
		.from(teamWorkItems)
		.where(and(eq(teamWorkItems.id, input.itemId), eq(teamWorkItems.teamId, input.teamId)))
		.limit(1)
		.get();
	if (!own) return null;
	const t = getTeamAwarenessLabels(input.locale);

	const mine = openItems(own.projectId, input.itemId, input.teamId, true);
	const others = openItems(own.projectId, input.itemId, input.teamId, false);
	const listed = [...mine, ...others].slice(0, BRIEFING_ITEMS_MAX);
	const fetched = mine.length + others.length;
	const capped = mine.length > BRIEFING_ITEMS_MAX || others.length > BRIEFING_ITEMS_MAX;

	const { namedTeamsFor } = await import("./team-overlap");
	const named = await namedTeamsFor(
		input.teamId,
		listed.map((item) => item.teamId),
	);
	const workers = await workerLabels(
		input.teamId,
		listed.flatMap((item) => (item.teamId === input.teamId && item.worker ? [item.worker] : [])),
	);
	const itemLines: string[] = [];
	for (const item of listed) {
		let ref: AwarenessItem;
		if (item.teamId === input.teamId)
			ref = {
				kind: "mine",
				title: oneLine(item.title),
				branch: item.branch ? oneLine(item.branch, 100) : null,
				worker: item.worker ? (workers.get(item.worker) ?? null) : null,
			};
		else {
			const team = named.get(item.teamId);
			ref = team
				? {
						kind: "other",
						team: oneLine(team.title, 60),
						title: oneLine(item.title),
						branch: item.branch ? oneLine(item.branch, 100) : null,
					}
				: { kind: "hidden" };
		}
		const { dirs, more } = storedTopLevels(item.id);
		itemLines.push(t.item(ref, `${dirs.join(t.separator)}${more ? t.moreDirs(more) : ""}`));
		await yieldToEventLoop();
	}
	const locks = await lockLines(input.teamId, own.projectId);
	if (listed.length === 0 && locks.length === 0) return null;

	// Locks first (few and short, and binding), then the items fill what is left.
	const tail = listed.length > 0 ? t.briefingAdvice : null;
	const out: string[] = [t.briefingHeading];
	let used = utf8Bytes(t.briefingHeading) + (tail ? utf8Bytes(tail) + 1 : 0);
	let full = false;
	const section = (
		heading: string,
		lines: readonly string[],
		unlisted: number,
		atLeast = false,
	) => {
		if (full) return;
		if (used + utf8Bytes(heading) + 1 > BRIEFING_MAX_BYTES) {
			full = true;
			return;
		}
		out.push(heading);
		used += utf8Bytes(heading) + 1;
		for (const [index, line] of lines.entries()) {
			const more = t.more(lines.length - index + unlisted, atLeast);
			if (used + utf8Bytes(line) + 1 + utf8Bytes(more) + 1 > BRIEFING_MAX_BYTES) {
				out.push(more);
				used += utf8Bytes(more) + 1;
				full = true;
				return;
			}
			out.push(line);
			used += utf8Bytes(line) + 1;
		}
		if (unlisted > 0) {
			const more = t.more(unlisted, atLeast);
			out.push(more);
			used += utf8Bytes(more) + 1;
		}
	};
	if (locks.length > 0)
		section(
			t.locksHeading,
			locks.map(({ pattern, holder }) => t.lock(pattern, holder)),
			0,
		);
	if (listed.length === 0) section(t.noItems, [], 0);
	else
		section(
			t.itemsHeading,
			itemLines,
			fetched - listed.length,
			// A read that hit its limit: more exist than were read.
			capped,
		);
	if (tail) out.push(tail);
	return out.join("\n");
}
