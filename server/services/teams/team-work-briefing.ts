/**
 * The start briefing of a team worker (Project Teams P6b, awareness).
 *
 * When `Agent({ isolation: "worktree" })` or `Agent({ workdir })` starts a work item, the worker's
 * first message gets one deterministic block after its task: the project's exclusive paths with
 * their holders (as the coordinator reads them, `pathLockStatus`), then the other open items of
 * live teams in the project, its own team's first: title, branch, its worker (`label (id)`, for
 * Send) and the top-level entries of the paths it changed so far, read from the stored
 * `changed_paths_json` (the overlap pass keeps it current; no git runs here). Another team's
 * items are listed only when everyone who can read this team's coordinator can read that one
 * (`namedTeamsFor`, as in the overlap notices); the items of any other team are left out, neither
 * shown nor counted (WHO SEES WHAT in `team-overlap.ts`): without an overlap they are none of
 * this conversation's business.
 *
 * Bounded: one read of the project's other live teams (≤ 64), two indexed reads of at most
 * {@link BRIEFING_ITEMS_MAX}+1 items, then one item's stored paths (≤ 128 KiB) per read with a
 * yield in between, one read of the workers' status, the lock rows; the text is at most
 * {@link BRIEFING_MAX_BYTES}, of which the exclusive paths leave the items at least
 * {@link ITEMS_RESERVE_BYTES}; a cut section ends with a counted "and N more". Nothing to say (no
 * other open item and no exclusive path) gives null and no block. SQLite only, like the rest of
 * the team surface.
 */

import { TEAM_WORK_ITEM_FINISHED_STATES } from "@shared/project-teams";
import { and, asc, eq, inArray, ne, notInArray } from "drizzle-orm";
import { activeDatabaseBackend, db } from "../../db";
import { narrators, projectTeams, teamWorkItems } from "../../db/schema";
import type { Locale } from "../../lib/i18n";
import {
	type AwarenessAgent,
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
/** Other teams of the project looked at (a project has a handful). */
const OTHER_TEAMS_READ = 64;
/** Bytes the exclusive paths leave for the items when there are items. */
const ITEMS_RESERVE_BYTES = 768;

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

/** Other live teams of the project (bounded): the candidates for {@link namedTeamsFor}. */
function otherLiveTeams(projectId: string, teamId: string): string[] {
	return db
		.select({ id: projectTeams.narratorId })
		.from(projectTeams)
		.innerJoin(narrators, eq(narrators.id, projectTeams.narratorId))
		.where(
			and(
				eq(projectTeams.projectId, projectId),
				ne(projectTeams.narratorId, teamId),
				eq(projectTeams.status, "active"),
				ne(narrators.status, "archived"),
			),
		)
		.orderBy(asc(projectTeams.narratorId))
		.limit(OTHER_TEAMS_READ)
		.all()
		.map((row) => row.id);
}

/** Open items of the team itself (`teams` = "own") or of these other teams. */
function openItems(
	projectId: string,
	ownItemId: string,
	teamId: string,
	teams: "own" | readonly string[],
) {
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
				teams === "own"
					? eq(teamWorkItems.teamId, teamId)
					: inArray(teamWorkItems.teamId, [...teams]),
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

let reachesForTests: ((source: string, target: string) => boolean) | null = null;

/**
 * Replace Send's authorization (tests: a real one takes users and registrations). The group a
 * new subagent joins (`newSubagentReaches`) is still read from the real communication nodes.
 */
export function setSendReachesForTests(
	reaches: ((source: string, target: string) => boolean) | null,
): void {
	reachesForTests = reaches;
}

/** Whether Send from `source` reaches `target`: the check Send itself makes (a few indexed reads). */
export async function sendReaches(source: string, target: string): Promise<boolean> {
	if (reachesForTests) return reachesForTests(source, target);
	try {
		const { assertCommunicationSendAuthorizedTx } = await import(
			"../narrator-communication/access"
		);
		assertCommunicationSendAuthorizedTx(db, source, target);
		return true;
	} catch {
		return false;
	}
}

/**
 * Whether Send from a subagent `parent` is about to create would reach `target`. The new
 * subagent's communication node hangs under `parent` (`createSubagent`), so it shares `parent`'s
 * group, but it has no direct connection of its own: one `parent` was given (a peer split into
 * its own group, then linked to `parent`) does not count. So: Send from `parent` is allowed (the
 * subagent's owner and policy come from it) and `target` is in `parent`'s group. A few indexed
 * point reads (two root walks of at most 16 rows).
 */
export async function newSubagentReaches(parent: string, target: string): Promise<boolean> {
	if (!(await sendReaches(parent, target))) return false;
	try {
		const { communicationRootTx } = await import("../narrator-communication/store");
		return communicationRootTx(db, parent) === communicationRootTx(db, target);
	} catch {
		return false;
	}
}

/**
 * Workers that are not archived, with their label in `teamId`'s scope and whether the reader's
 * Send reaches them (`reaches`; a worker moved out of the communication group stays on its item
 * but is unreachable). At most as many as asked for; the callers ask for at most 20.
 */
export async function workerAgents(
	teamId: string,
	ids: readonly string[],
	reaches: (id: string) => Promise<boolean>,
): Promise<Map<string, AwarenessAgent>> {
	const unique = [...new Set(ids)];
	if (unique.length === 0) return new Map();
	const live = db
		.select({ id: narrators.id })
		.from(narrators)
		.where(and(inArray(narrators.id, unique), ne(narrators.status, "archived")))
		.limit(unique.length)
		.all();
	const { resolveAgentLabel } = await import("../subagent-label");
	const agents = new Map<string, AwarenessAgent>();
	for (const { id } of live) {
		const label = await resolveAgentLabel(teamId, id).catch(() => "");
		agents.set(id, { label: label || id, id, reachable: await reaches(id) });
	}
	return agents;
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

	// Another team's items appear only when everyone who reads this coordinator reads that one:
	// those of the other teams are left out altogether, not even counted (as in the overlaps).
	const { namedTeamsFor } = await import("./team-overlap");
	const named = await namedTeamsFor(input.teamId, otherLiveTeams(own.projectId, input.teamId));
	const mine = openItems(own.projectId, input.itemId, input.teamId, "own");
	const others =
		named.size > 0 ? openItems(own.projectId, input.itemId, input.teamId, [...named.keys()]) : [];
	const listed = [...mine, ...others].slice(0, BRIEFING_ITEMS_MAX);
	const fetched = mine.length + others.length;
	const capped = mine.length > BRIEFING_ITEMS_MAX || others.length > BRIEFING_ITEMS_MAX;
	// Built before `runSubagent` creates the worker (it goes into its first message), so there is
	// no worker node to check from yet: it will be a subagent of the coordinator (the caller of
	// `Agent`), in the coordinator's group and without the coordinator's direct connections.
	const workers = await workerAgents(
		input.teamId,
		listed.flatMap((item) => (item.teamId === input.teamId && item.worker ? [item.worker] : [])),
		(id) => newSubagentReaches(input.teamId, id),
	);
	const itemLines: string[] = [];
	for (const item of listed) {
		let ref: AwarenessItem;
		if (item.teamId === input.teamId)
			ref = {
				kind: "mine",
				title: item.title,
				branch: item.branch,
				worker: item.worker ? (workers.get(item.worker) ?? null) : null,
				hadWorker: item.worker !== null,
			};
		else {
			const team = named.get(item.teamId);
			if (!team) continue;
			ref = {
				kind: "other",
				team: team.title,
				title: item.title,
				branch: item.branch,
			};
		}
		const { dirs, more } = storedTopLevels(item.id);
		itemLines.push(t.item(ref, `${dirs.join(t.separator)}${more ? t.moreDirs(more) : ""}`));
		await yieldToEventLoop();
	}
	const locks = await lockLines(input.teamId, own.projectId);
	if (listed.length === 0 && locks.length === 0) return null;

	// Locks first (few and short, and binding), within a budget that leaves room for the items;
	// then the items fill what is left. Whatever a section cuts ends it with a counted line.
	const tail = listed.length > 0 ? t.briefingAdvice : null;
	const out: string[] = [t.briefingHeading];
	let used = utf8Bytes(t.briefingHeading) + (tail ? utf8Bytes(tail) + 1 : 0);
	const section = (
		limit: number,
		heading: string,
		lines: readonly string[],
		unlisted: number,
		atLeast = false,
	) => {
		const all = lines.length + unlisted;
		if (used + utf8Bytes(heading) + 1 + utf8Bytes(t.more(all, atLeast)) + 1 > limit) return;
		out.push(heading);
		used += utf8Bytes(heading) + 1;
		for (const [index, line] of lines.entries()) {
			const more = t.more(lines.length - index + unlisted, atLeast);
			if (used + utf8Bytes(line) + 1 + utf8Bytes(more) + 1 > limit) {
				out.push(more);
				used += utf8Bytes(more) + 1;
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
			listed.length > 0 ? BRIEFING_MAX_BYTES - ITEMS_RESERVE_BYTES : BRIEFING_MAX_BYTES,
			t.locksHeading,
			locks.map(({ pattern, holder }) => t.lock(pattern, holder)),
			0,
		);
	if (listed.length === 0) section(BRIEFING_MAX_BYTES, t.noItems, [], 0);
	else
		section(
			BRIEFING_MAX_BYTES,
			t.itemsHeading,
			itemLines,
			fetched - listed.length,
			// A read that hit its limit: more exist than were read.
			capped,
		);
	if (tail) out.push(tail);
	return out.join("\n");
}
