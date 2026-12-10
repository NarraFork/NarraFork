/**
 * The holders of a project's exclusive paths: write-time locks (Project Teams Q4).
 *
 * People list a project's exclusive paths in its settings (`chapter_settings.teams.exclusivePaths`,
 * at most 10 globs). Each glob is one lock with its own holder, a narrator: a row of
 * `team_path_locks` (project, glob) → holder, team. A glob without a row has no holder. Agents
 * never create locks; a coordinator, through the `Team` tool, only:
 *  - assigns a glob to a running member of its own team (itself or a subagent of the team), or
 *    transfers it to another member while its team holds it (`lock.assign`); a glob another team
 *    holds is refused (409 `TEAM_PATH_LOCK_HELD`), never taken over;
 *  - releases a glob its team holds (`lock.release`);
 *  - reads every glob of the project with its holder (`lock.status`).
 * A person with project manage access releases any holder (`forcePathLockRelease`, the
 * `path-locks/release` route), and the holder is told in its conversation (never woken).
 *
 * A lock goes by itself when its holder is archived (the status listener and the sweep's
 * backstop) or deleted (the row cascades), when the work item its holder works on as the worker
 * is merged or cancelled and the holder has no other open item in the team (inside that state
 * change's transaction, `releasePathLocksOfFinishedWork`), and when its team is archived (the
 * status listener, and the same backstop) or disbanded (the row cascades with the team). Each
 * release but a cascade is recorded on the holder's team as `lock.released`.
 *
 * The locks are enforced where an agent writes, not here: `team-path-lock-guard.ts` and the
 * permission engine refuse a file write under a glob to every agent but its holder.
 *
 * Every statement is a primary-key or index lookup bounded by a LIMIT. SQLite only, like the rest
 * of the team surface; this module imports no team or narrator service (the work item state
 * changes call it inside their transactions).
 */

import {
	TEAM_WORK_ITEM_FINISHED_STATES,
	type TeamOverlapAccess,
	type TeamPathLockEventKind,
	type TeamPathLocksResponse,
	type TeamPathLockView,
} from "@shared/project-teams";
import { and, desc, eq, inArray, ne, notInArray, or } from "drizzle-orm";
import { activeDatabaseBackend, db } from "../../db";
import {
	narrators,
	projectTeams,
	teamPathLocks,
	teamWorkEvents,
	teamWorkItems,
} from "../../db/schema";
import { AppError, NotFoundError, ValidationError } from "../../lib/errors";
import { eventBus } from "../../lib/event-bus";
import type { Locale } from "../../lib/i18n";
import { generateId } from "../../lib/id";
import { logger } from "../../lib/logger";
import type { NarratorPrincipal } from "../narrator-acl";
import {
	exclusiveHits,
	globsForPath,
	normalizeExclusivePath,
	projectExclusivePaths,
} from "./exclusive-paths";
import { teamIdOfNarrator } from "./team-membership";

/** Lock rows one statement reads (the settings list at most 10 globs a project). */
const LOCK_ROWS_READ = 64;
/** Locks released by one backstop pass. */
const BACKSTOP_RELEASES = 20;

export type PathLockReleaseReason =
	| "released"
	| "forced"
	| "holder_archived"
	| "work_finished"
	| "team_archived";

export interface PathLockRow {
	projectId: string;
	pattern: string;
	holderNarratorId: string;
	teamId: string;
	assignedBy: string | null;
	assignedAt: string;
}

/** Who changed a lock: a coordinator (agent), a person, or the system. */
export interface PathLockActor {
	kind: "person" | "agent" | "system";
	id: string | null;
}

type Executor = Pick<typeof db, "select" | "insert" | "update" | "delete">;

function assertSqlite(): void {
	if (activeDatabaseBackend !== "sqlite")
		throw new AppError("Teams are available on SQLite only", 503, "TEAMS_BACKEND_UNAVAILABLE");
}

const LOCK_COLUMNS = {
	projectId: teamPathLocks.projectId,
	pattern: teamPathLocks.pattern,
	holderNarratorId: teamPathLocks.holderNarratorId,
	teamId: teamPathLocks.teamId,
	assignedBy: teamPathLocks.assignedBy,
	assignedAt: teamPathLocks.assignedAt,
};

/**
 * The lock rows of projects (bounded), only those of these globs when given (rows of globs no
 * longer listed then never crowd out the ones asked for).
 */
export function pathLockRowsOf(
	projectIds: readonly string[],
	executor: Pick<typeof db, "select"> = db,
	patterns?: readonly string[],
): PathLockRow[] {
	if (activeDatabaseBackend !== "sqlite" || projectIds.length === 0) return [];
	if (patterns && patterns.length === 0) return [];
	return executor
		.select(LOCK_COLUMNS)
		.from(teamPathLocks)
		.where(
			and(
				inArray(teamPathLocks.projectId, [...new Set(projectIds)]),
				patterns ? inArray(teamPathLocks.pattern, [...new Set(patterns)]) : undefined,
			),
		)
		.limit(LOCK_ROWS_READ)
		.all();
}

/** Subagent levels walked up from a writer to the holder that started it. */
export const HOLDER_CHAIN_DEPTH = 8;

/**
 * Whether a narrator is a member of a team in the lock's sense: the worker of one of its work
 * items (one indexed read). The coordinator itself is none; neither is a helper subagent (an
 * explore or general delegate) that works on no item.
 */
export function isTeamWorker(
	narratorId: string,
	executor: Pick<typeof db, "select"> = db,
): boolean {
	return (
		executor
			.select({ id: teamWorkItems.id })
			.from(teamWorkItems)
			.where(eq(teamWorkItems.workerNarratorId, narratorId))
			.limit(1)
			.get() !== undefined
	);
}

/**
 * The narrators a narrator writes as: itself, then — while it is a helper subagent — the
 * narrator that started it, up the `parent` chain (a holder's helpers write as the holder). A
 * team member ({@link isTeamWorker}) ends the chain: a worker is judged as itself only, so a
 * coordinator holding a lock never lets its workers write, while a worker holding one lets its
 * own helpers. It goes past a holder met on the way (two ancestors may hold overlapping globs).
 * At most {@link HOLDER_CHAIN_DEPTH} levels, two indexed reads each.
 */
export function narratorsWritingAs(
	narratorId: string,
	executor: Pick<typeof db, "select"> = db,
): string[] {
	const chain = [narratorId];
	let current = narratorId;
	for (let depth = 0; depth < HOLDER_CHAIN_DEPTH; depth++) {
		const row = executor
			.select({ type: narrators.type, parent: narrators.parentNarratorId })
			.from(narrators)
			.where(eq(narrators.id, current))
			.limit(1)
			.get();
		if (!row || row.type !== "subagent" || !row.parent || chain.includes(row.parent)) break;
		if (isTeamWorker(current, executor)) break;
		chain.push(row.parent);
		current = row.parent;
	}
	return chain;
}

/**
 * Every exclusive path of a project with its lock row (null: nobody holds it), in the setting's
 * order. A row whose glob is no longer listed is left out (and holds nothing).
 */
export function projectPathLocks(
	projectId: string,
): Array<{ pattern: string; lock: PathLockRow | null }> {
	const globs = projectExclusivePaths(projectId);
	if (globs.length === 0) return [];
	const rows = new Map(pathLockRowsOf([projectId]).map((row) => [row.pattern, row]));
	return globs.map((pattern) => ({ pattern, lock: rows.get(pattern) ?? null }));
}

function recordLockEvent(
	executor: Pick<typeof db, "insert">,
	event: {
		teamId: string;
		workItemId?: string | null;
		kind: TeamPathLockEventKind;
		actor: PathLockActor;
		detail: Record<string, unknown>;
		at: string;
	},
): void {
	executor
		.insert(teamWorkEvents)
		.values({
			id: generateId(),
			teamId: event.teamId,
			workItemId: event.workItemId ?? null,
			kind: event.kind,
			actorKind: event.actor.kind,
			actorId: event.actor.id,
			detailJson: event.detail,
			createdAt: event.at,
		})
		.run();
}

/** Delete these rows (each only if still held as read) and record why. Synchronous. */
function releaseRows(
	executor: Executor,
	rows: readonly PathLockRow[],
	actor: PathLockActor,
	reason: PathLockReleaseReason,
	at: string,
	note: string | null = null,
): PathLockRow[] {
	const released: PathLockRow[] = [];
	for (const row of rows) {
		const deleted = executor
			.delete(teamPathLocks)
			.where(
				and(
					eq(teamPathLocks.projectId, row.projectId),
					eq(teamPathLocks.pattern, row.pattern),
					eq(teamPathLocks.holderNarratorId, row.holderNarratorId),
				),
			)
			.returning({ pattern: teamPathLocks.pattern })
			.all();
		if (deleted.length !== 1) continue;
		released.push(row);
		recordLockEvent(executor, {
			teamId: row.teamId,
			kind: "lock.released",
			actor,
			detail: {
				pattern: row.pattern,
				holder: row.holderNarratorId,
				reason,
				...(note ? { note } : {}),
			},
			at,
		});
	}
	return released;
}

function announce(rows: readonly PathLockRow[]): void {
	for (const teamId of new Set(rows.map((row) => row.teamId)))
		eventBus.emit({ type: "team:communication_changed", teamId });
}

// ─────────────────────────────────────────────────────────────────────────────
// The coordinator: assign, transfer, release, status
// ─────────────────────────────────────────────────────────────────────────────

interface CoordinatedTeam {
	teamId: string;
	projectId: string;
	status: string;
}

function requireTeam(coordinatorId: string): CoordinatedTeam {
	assertSqlite();
	const row = db
		.select({
			teamId: projectTeams.narratorId,
			projectId: projectTeams.projectId,
			status: projectTeams.status,
		})
		.from(projectTeams)
		.where(eq(projectTeams.narratorId, coordinatorId))
		.limit(1)
		.get();
	if (!row)
		throw new AppError(
			"Only a team coordinator can use the Team tool",
			403,
			"TEAM_COORDINATOR_REQUIRED",
		);
	return row;
}

function requireActive(team: CoordinatedTeam): void {
	if (team.status === "archived")
		throw new AppError("This team is archived; nothing can change", 409, "TEAM_ARCHIVED");
}

/** The project's glob an agent named: the glob itself, or the one a path falls under. */
function resolvePattern(projectId: string, path: string): string {
	const globs = projectExclusivePaths(projectId);
	if (globs.length === 0)
		throw new AppError(
			"This project has no exclusive paths; a person lists them in the project settings",
			409,
			"TEAM_NO_EXCLUSIVE_PATHS",
		);
	const trimmed = path.trim();
	if (!trimmed) throw new ValidationError("A path is required");
	const matches = globsForPath(trimmed, globs);
	if (matches.length === 1) return matches[0] as string;
	if (matches.length === 0)
		throw new AppError(
			`${trimmed} is not one of this project's exclusive paths: ${globs.join(", ")}. Agents never add one; a person lists them in the project settings.`,
			404,
			"TEAM_PATH_LOCK_UNKNOWN_PATH",
		);
	throw new AppError(
		`${trimmed} falls under several exclusive paths (${matches.join(", ")}); name one of them`,
		400,
		"TEAM_PATH_LOCK_AMBIGUOUS",
	);
}

/**
 * How a coordinator may name another team's holder: the team's name when everyone who reads this
 * coordinator may read that team's (as the overlaps name teams), else only "another team".
 */
async function otherTeamName(viewerTeamId: string, otherTeamId: string): Promise<string | null> {
	const { namedTeamsFor } = await import("./team-overlap");
	const { oneLine } = await import("../../lib/prompts/team-coordinator-notes");
	const named = (await namedTeamsFor(viewerTeamId, [otherTeamId])).get(otherTeamId);
	return named ? oneLine(named.title, 60) : null;
}

function heldByAnotherTeam(pattern: string, team: string | null): AppError {
	return new AppError(
		`The exclusive path ${pattern} is held by ${team === null ? "another team" : `team "${team}"`}; a lock another team holds is never taken over. It is released when its holder finishes, or a person with project manage access releases it.`,
		409,
		"TEAM_PATH_LOCK_HELD",
	);
}

/** A running member of the team: the coordinator itself, or a subagent of the team not archived. */
function requireRunningMember(teamId: string, holderId: string): void {
	const row = db
		.select({ status: narrators.status })
		.from(narrators)
		.where(eq(narrators.id, holderId))
		.limit(1)
		.get();
	if (!row || row.status === "archived" || teamIdOfNarrator(holderId) !== teamId)
		throw new AppError(
			`${holderId} is not a running member of this team: a holder is you or a subagent of your team that is not archived`,
			409,
			"TEAM_PATH_LOCK_NOT_MEMBER",
		);
}

export interface PathLockChange {
	pattern: string;
	holder: string | null;
	previous: string | null;
	changed: boolean;
}

/**
 * Give one exclusive path's lock to a running member of the coordinator's team, or move it to
 * another member while the team holds it. Refused while another team holds it.
 */
export async function assignPathLock(input: {
	coordinatorId: string;
	path: string;
	holderId: string;
	actor: PathLockActor;
}): Promise<PathLockChange> {
	const team = requireTeam(input.coordinatorId);
	requireActive(team);
	const pattern = resolvePattern(team.projectId, input.path);
	requireRunningMember(team.teamId, input.holderId);
	const read = () =>
		db
			.select(LOCK_COLUMNS)
			.from(teamPathLocks)
			.where(and(eq(teamPathLocks.projectId, team.projectId), eq(teamPathLocks.pattern, pattern)))
			.limit(1)
			.get();
	const before = read();
	if (before && before.teamId !== team.teamId)
		throw heldByAnotherTeam(pattern, await otherTeamName(team.teamId, before.teamId));
	const at = new Date().toISOString();
	const outcome = db.transaction((tx) => {
		const current = tx
			.select(LOCK_COLUMNS)
			.from(teamPathLocks)
			.where(and(eq(teamPathLocks.projectId, team.projectId), eq(teamPathLocks.pattern, pattern)))
			.limit(1)
			.get();
		if (current && current.teamId !== team.teamId) return { conflict: current.teamId };
		if (current?.holderNarratorId === input.holderId)
			return {
				change: { pattern, holder: input.holderId, previous: input.holderId, changed: false },
			};
		tx.insert(teamPathLocks)
			.values({
				projectId: team.projectId,
				pattern,
				holderNarratorId: input.holderId,
				teamId: team.teamId,
				assignedBy: input.actor.id,
				assignedAt: at,
			})
			.onConflictDoUpdate({
				target: [teamPathLocks.projectId, teamPathLocks.pattern],
				set: {
					holderNarratorId: input.holderId,
					teamId: team.teamId,
					assignedBy: input.actor.id,
					assignedAt: at,
				},
			})
			.run();
		const previous = current?.holderNarratorId ?? null;
		recordLockEvent(tx, {
			teamId: team.teamId,
			kind: "lock.assigned",
			actor: input.actor,
			detail: { pattern, holder: input.holderId, previous },
			at,
		});
		return { change: { pattern, holder: input.holderId, previous, changed: true } };
	});
	if ("conflict" in outcome)
		throw heldByAnotherTeam(pattern, await otherTeamName(team.teamId, outcome.conflict as string));
	if (outcome.change.changed)
		eventBus.emit({ type: "team:communication_changed", teamId: team.teamId });
	return outcome.change;
}

/** Release one exclusive path's lock the coordinator's team holds. */
export async function releasePathLock(input: {
	coordinatorId: string;
	path: string;
	actor: PathLockActor;
}): Promise<PathLockChange> {
	const team = requireTeam(input.coordinatorId);
	requireActive(team);
	// A glob no longer listed in the settings can still be released by its exact name.
	const exact = normalizeExclusivePath(input.path);
	const stale = db
		.select(LOCK_COLUMNS)
		.from(teamPathLocks)
		.where(and(eq(teamPathLocks.projectId, team.projectId), eq(teamPathLocks.pattern, exact)))
		.limit(1)
		.get();
	const pattern = stale ? exact : resolvePattern(team.projectId, input.path);
	const row =
		stale ??
		db
			.select(LOCK_COLUMNS)
			.from(teamPathLocks)
			.where(and(eq(teamPathLocks.projectId, team.projectId), eq(teamPathLocks.pattern, pattern)))
			.limit(1)
			.get();
	if (!row) return { pattern, holder: null, previous: null, changed: false };
	if (row.teamId !== team.teamId)
		throw heldByAnotherTeam(pattern, await otherTeamName(team.teamId, row.teamId));
	const released = db.transaction((tx) =>
		releaseRows(tx, [row], input.actor, "released", new Date().toISOString()),
	);
	announce(released);
	return { pattern, holder: null, previous: row.holderNarratorId, changed: released.length > 0 };
}

/** One exclusive path as the coordinator reads it (`lock.status`, the team status). */
export interface PathLockStatusEntry {
	pattern: string;
	holder:
		| null
		| { team: "mine"; self: boolean; id: string; label: string }
		| { team: "other"; name: string | null };
}

/** The holder's alias as its team reads it: a subagent's alias, or the coordinator's title. */
export async function holderLabel(teamId: string, holderId: string): Promise<string> {
	if (holderId === teamId) {
		const row = db
			.select({ title: narrators.title })
			.from(narrators)
			.where(eq(narrators.id, holderId))
			.limit(1)
			.get();
		const { oneLine } = await import("../../lib/prompts/team-coordinator-notes");
		return oneLine(row?.title ?? "", 60) || holderId;
	}
	try {
		const { resolveAgentLabel } = await import("../subagent-label");
		return (await resolveAgentLabel(teamId, holderId)) || holderId;
	} catch {
		return holderId;
	}
}

/** Every exclusive path of the team's project and its holder, as the coordinator may read it. */
export async function pathLockStatus(
	teamId: string,
	projectId: string,
): Promise<PathLockStatusEntry[]> {
	if (activeDatabaseBackend !== "sqlite") return [];
	const entries: PathLockStatusEntry[] = [];
	const names = new Map<string, string | null>();
	for (const { pattern, lock } of projectPathLocks(projectId)) {
		if (!lock) entries.push({ pattern, holder: null });
		else if (lock.teamId === teamId)
			entries.push({
				pattern,
				holder: {
					team: "mine",
					self: lock.holderNarratorId === teamId,
					id: lock.holderNarratorId,
					label: await holderLabel(teamId, lock.holderNarratorId),
				},
			});
		else {
			if (!names.has(lock.teamId)) names.set(lock.teamId, await otherTeamName(teamId, lock.teamId));
			entries.push({ pattern, holder: { team: "other", name: names.get(lock.teamId) ?? null } });
		}
	}
	return entries;
}

/** `lock.status` of a coordinator. */
export async function pathLockStatusFor(coordinatorId: string): Promise<PathLockStatusEntry[]> {
	const team = requireTeam(coordinatorId);
	return pathLockStatus(team.teamId, team.projectId);
}

// ─────────────────────────────────────────────────────────────────────────────
// People: reading and force-releasing
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The project's exclusive paths and their holders, as this person may see them: a reader of the
 * holder's team sees the team and the holder; anyone else only that another team holds it.
 */
export async function readProjectPathLocks(
	projectId: string,
	principal: NarratorPrincipal,
	options: { canManageProject: boolean },
): Promise<TeamPathLocksResponse> {
	assertSqlite();
	const entries = projectPathLocks(projectId);
	const { teamAccessFor } = await import("./team-overlap");
	const teams = await teamAccessFor(
		entries.flatMap((entry) => (entry.lock ? [entry.lock.teamId] : [])),
		principal,
	);
	const paths: TeamPathLockView[] = [];
	for (const { pattern, lock } of entries) {
		if (!lock) {
			paths.push({ pattern, holder: null });
			continue;
		}
		const team = teams.get(lock.teamId);
		const access: TeamOverlapAccess = team?.access ?? "hidden";
		paths.push({
			pattern,
			holder:
				access === "hidden"
					? { access }
					: {
							access,
							teamId: lock.teamId,
							teamName: team?.name ?? "",
							id: lock.holderNarratorId,
							label: await holderLabel(lock.teamId, lock.holderNarratorId),
							assignedAt: lock.assignedAt,
						},
		});
	}
	return { paths, canRelease: options.canManageProject };
}

export type PathLockNotice = (input: {
	narratorId: string;
	text: string;
	locale: Locale;
}) => Promise<void>;

let noticeOverride: PathLockNotice | null = null;

/** Replace the delivery of lock notices (tests). Null restores production. */
export function setPathLockNoticeForTests(next: PathLockNotice | null): void {
	noticeOverride = next;
}

/** A sys row in the narrator's conversation, never starting a turn. */
const defaultNotice: PathLockNotice = async ({ narratorId, text, locale }) => {
	const { deliverInjection } = await import("../narrator-injection");
	await deliverInjection(narratorId, {
		content: text,
		source: "team_lock",
		body: { kind: "prose", text },
		role: "sys",
		schedule: "none",
		locale,
	});
};

/** Tell a narrator something about a lock; never fails the caller. */
export async function notifyLockNarrator(narratorId: string, text: string, locale: Locale) {
	try {
		await (noticeOverride ?? defaultNotice)({ narratorId, text, locale });
	} catch (error) {
		logger.warn("Team lock notice failed", { narratorId, error: String(error) });
	}
}

/** The locale a narrator's conversation runs in (its live session's, else English). */
export async function narratorLocale(narratorId: string): Promise<Locale> {
	try {
		const { activeNarrators } = await import("../narrator-session-state");
		return activeNarrators.get(narratorId)?.locale === "zh-CN" ? "zh-CN" : "en";
	} catch {
		return "en";
	}
}

/**
 * A person with project manage access releases one exclusive path's holder: recorded on the
 * holder's team (`lock.released`, `forced`) and told to the holder (a row without a wake).
 */
export async function forcePathLockRelease(input: {
	projectId: string;
	pattern: string;
	userId: string;
	reason?: string;
}): Promise<{ released: boolean; pattern: string }> {
	assertSqlite();
	const pattern = normalizeExclusivePath(input.pattern);
	const row = db
		.select(LOCK_COLUMNS)
		.from(teamPathLocks)
		.where(and(eq(teamPathLocks.projectId, input.projectId), eq(teamPathLocks.pattern, pattern)))
		.limit(1)
		.get();
	if (!row) {
		if (!projectExclusivePaths(input.projectId).includes(pattern))
			throw new NotFoundError("Exclusive path", pattern);
		return { released: false, pattern };
	}
	const reason = input.reason?.trim().slice(0, 500) || null;
	const released = db.transaction((tx) =>
		releaseRows(
			tx,
			[row],
			{ kind: "person", id: input.userId },
			"forced",
			new Date().toISOString(),
			reason,
		),
	);
	if (released.length === 0) return { released: false, pattern };
	logger.info("Team path lock force-released", { projectId: input.projectId, pattern });
	announce(released);
	const locale = await narratorLocale(row.holderNarratorId);
	const { getTeamPathLockNoticeLabels } = await import("../../lib/prompts/team-path-locks");
	await notifyLockNarrator(
		row.holderNarratorId,
		getTeamPathLockNoticeLabels(locale).forced(pattern, reason),
		locale,
	);
	return { released: true, pattern };
}

// ─────────────────────────────────────────────────────────────────────────────
// Automatic release
// ─────────────────────────────────────────────────────────────────────────────

/** Release every lock these narrators hold. Synchronous: shares the caller's transaction. */
export function releasePathLocksHeldBy(
	executor: Executor,
	holderIds: readonly string[],
	reason: PathLockReleaseReason,
	at: string,
): PathLockRow[] {
	if (activeDatabaseBackend !== "sqlite" || holderIds.length === 0) return [];
	const rows = executor
		.select(LOCK_COLUMNS)
		.from(teamPathLocks)
		.where(inArray(teamPathLocks.holderNarratorId, [...new Set(holderIds)]))
		.limit(LOCK_ROWS_READ)
		.all();
	return releaseRows(executor, rows, { kind: "system", id: null }, reason, at);
}

/**
 * Inside a work item's merge or cancellation: its worker's locks go, unless the worker still has
 * another open item in the team. Synchronous: shares the caller's transaction.
 */
export function releasePathLocksOfFinishedWork(
	executor: Executor,
	item: { id: string; teamId: string; workerNarratorId: string | null },
	at: string,
): PathLockRow[] {
	if (activeDatabaseBackend !== "sqlite" || !item.workerNarratorId) return [];
	const other = executor
		.select({ id: teamWorkItems.id })
		.from(teamWorkItems)
		.where(
			and(
				eq(teamWorkItems.teamId, item.teamId),
				eq(teamWorkItems.workerNarratorId, item.workerNarratorId),
				ne(teamWorkItems.id, item.id),
				notInArray(teamWorkItems.state, [...TEAM_WORK_ITEM_FINISHED_STATES]),
			),
		)
		.limit(1)
		.get();
	if (other) return [];
	return releasePathLocksHeldBy(executor, [item.workerNarratorId], "work_finished", at);
}

/** Release every lock a team holds, inside the caller's transaction (the team is archived). */
export function releasePathLocksOfTeamTx(
	executor: Executor,
	teamId: string,
	reason: PathLockReleaseReason,
	at: string,
): PathLockRow[] {
	if (activeDatabaseBackend !== "sqlite") return [];
	const rows = executor
		.select(LOCK_COLUMNS)
		.from(teamPathLocks)
		.where(eq(teamPathLocks.teamId, teamId))
		.limit(LOCK_ROWS_READ)
		.all();
	return releaseRows(executor, rows, { kind: "system", id: null }, reason, at);
}

/** Release every lock a team holds (its coordinator was archived). Returns how many. */
export function releasePathLocksOfTeam(teamId: string, reason: PathLockReleaseReason): number {
	if (activeDatabaseBackend !== "sqlite") return 0;
	const released = db.transaction((tx) =>
		releasePathLocksOfTeamTx(tx, teamId, reason, new Date().toISOString()),
	);
	announce(released);
	return released.length;
}

/** A narrator was archived: the locks it holds go, and every lock of its team when it leads one. */
export function releasePathLocksOfArchivedNarrator(narratorId: string): number {
	if (activeDatabaseBackend !== "sqlite") return 0;
	const held = db.transaction((tx) =>
		releasePathLocksHeldBy(tx, [narratorId], "holder_archived", new Date().toISOString()),
	);
	announce(held);
	return held.length + releasePathLocksOfTeam(narratorId, "team_archived");
}

/**
 * Backstop of the background sweep: locks still held by an archived narrator, or by a team whose
 * row or coordinator is archived (a missed status event). At most {@link BACKSTOP_RELEASES}.
 */
export function releaseStalePathLocks(): number {
	if (activeDatabaseBackend !== "sqlite") return 0;
	const holderArchived = db
		.select({ holder: teamPathLocks.holderNarratorId })
		.from(teamPathLocks)
		.innerJoin(narrators, eq(narrators.id, teamPathLocks.holderNarratorId))
		.where(eq(narrators.status, "archived"))
		.limit(BACKSTOP_RELEASES)
		.all();
	const teamArchived = db
		.select({ teamId: teamPathLocks.teamId })
		.from(teamPathLocks)
		.innerJoin(projectTeams, eq(projectTeams.narratorId, teamPathLocks.teamId))
		.innerJoin(narrators, eq(narrators.id, projectTeams.narratorId))
		.where(or(eq(projectTeams.status, "archived"), eq(narrators.status, "archived")))
		.limit(BACKSTOP_RELEASES)
		.all();
	let released = 0;
	const at = new Date().toISOString();
	const holders = [...new Set(holderArchived.map((row) => row.holder))];
	if (holders.length) {
		const rows = db.transaction((tx) => releasePathLocksHeldBy(tx, holders, "holder_archived", at));
		announce(rows);
		released += rows.length;
	}
	for (const teamId of new Set(teamArchived.map((row) => row.teamId)))
		released += releasePathLocksOfTeam(teamId, "team_archived");
	return released;
}

// ─────────────────────────────────────────────────────────────────────────────
// After the fact: a branch changed paths under a lock its worker does not hold
// ─────────────────────────────────────────────────────────────────────────────

/** `lock.violation` events of one item read to tell whether a violation was already told. */
const VIOLATION_EVENT_SCAN = 50;
/** Paths a violation names. */
const VIOLATION_PATHS = 5;

/**
 * The worker of a work item changed (its stored changed paths) paths under an exclusive path it
 * does not hold itself (a worker is a team member: it never writes as the narrator that started
 * it, see {@link narratorsWritingAs}): recorded once per (path, holder, paths) on the item
 * (`lock.violation`) and told to the worker and to the holder (rows without a wake; the
 * coordinator is not told, and nothing is refused: the merge decides).
 * Called after the background pass stored new changed paths, with the set stored before
 * (`previousPaths`): only paths not in it count. Returns how many violations were new.
 */
export async function checkPathLockViolations(
	itemId: string,
	previousPaths?: readonly string[] | null,
): Promise<number> {
	if (activeDatabaseBackend !== "sqlite") return 0;
	const item = db
		.select({
			id: teamWorkItems.id,
			teamId: teamWorkItems.teamId,
			projectId: teamWorkItems.projectId,
			title: teamWorkItems.title,
			worker: teamWorkItems.workerNarratorId,
			state: teamWorkItems.state,
			paths: teamWorkItems.changedPathsJson,
		})
		.from(teamWorkItems)
		.where(eq(teamWorkItems.id, itemId))
		.limit(1)
		.get();
	if (!item?.worker || !item.paths?.length) return 0;
	if ((TEAM_WORK_ITEM_FINISHED_STATES as readonly string[]).includes(item.state)) return 0;
	const worker = item.worker;
	// Only paths new since the last stored set: one changed while its worker held the lock (and
	// still in the branch after a transfer or release) is not a violation of the next holder's.
	const before = previousPaths ? new Set(previousPaths) : null;
	const paths = before ? item.paths.filter((path) => !before.has(path)) : item.paths;
	if (paths.length === 0) return 0;
	const found: Array<{ pattern: string; lock: PathLockRow | null; hits: string[]; key: string }> =
		[];
	for (const { pattern, lock } of projectPathLocks(item.projectId)) {
		if (lock?.holderNarratorId === worker) continue;
		const hits = exclusiveHits(paths, [pattern], VIOLATION_PATHS);
		if (hits.length === 0) continue;
		const key = Bun.hash([pattern, lock?.holderNarratorId ?? "", ...hits].join("\u0000")).toString(
			16,
		);
		found.push({ pattern, lock, hits, key });
	}
	if (found.length === 0) return 0;
	const told = new Set(
		db
			.select({ detail: teamWorkEvents.detailJson })
			.from(teamWorkEvents)
			.where(and(eq(teamWorkEvents.workItemId, item.id), eq(teamWorkEvents.kind, "lock.violation")))
			.orderBy(desc(teamWorkEvents.createdAt), desc(teamWorkEvents.id))
			.limit(VIOLATION_EVENT_SCAN)
			.all()
			.map((row) => (row.detail as { key?: unknown } | null)?.key)
			.filter((key): key is string => typeof key === "string"),
	);
	const fresh = found.filter((violation) => !told.has(violation.key));
	if (fresh.length === 0) return 0;
	const at = new Date().toISOString();
	db.transaction((tx) => {
		for (const violation of fresh)
			recordLockEvent(tx, {
				teamId: item.teamId,
				workItemId: item.id,
				kind: "lock.violation",
				actor: { kind: "system", id: null },
				// Another team's holder is never named in this team's records (its activity is
				// read by people who may not read that team): only that another team holds it.
				detail: {
					pattern: violation.pattern,
					holder:
						violation.lock && violation.lock.teamId === item.teamId
							? violation.lock.holderNarratorId
							: null,
					...(violation.lock && violation.lock.teamId !== item.teamId
						? { heldBy: "another_team" }
						: {}),
					worker,
					paths: violation.hits,
					key: violation.key,
				},
				at,
			});
	});
	eventBus.emit({ type: "team:communication_changed", teamId: item.teamId });
	const { getTeamPathLockNoticeLabels } = await import("../../lib/prompts/team-path-locks");
	const { oneLine } = await import("../../lib/prompts/team-coordinator-notes");
	const workerLocale = await narratorLocale(worker);
	const toWorker = getTeamPathLockNoticeLabels(workerLocale);
	for (const violation of fresh) {
		const lock = violation.lock;
		let holderText: string | null = null;
		if (lock)
			holderText =
				lock.teamId === item.teamId
					? `${await holderLabel(lock.teamId, lock.holderNarratorId)} (${lock.holderNarratorId})`
					: toWorker.otherTeamAgent(await otherTeamName(item.teamId, lock.teamId));
		await notifyLockNarrator(
			worker,
			toWorker.violationWorker(
				oneLine(item.title, 120),
				violation.hits.join(toWorker.separator),
				violation.pattern,
				holderText,
			),
			workerLocale,
		);
		if (!lock) continue;
		const holderLocale = await narratorLocale(lock.holderNarratorId);
		const toHolder = getTeamPathLockNoticeLabels(holderLocale);
		const sameTeam = lock.teamId === item.teamId;
		const who = sameTeam
			? `${await holderLabel(item.teamId, worker)} (${worker})`
			: toHolder.otherTeamAgent(await otherTeamName(lock.teamId, item.teamId));
		await notifyLockNarrator(
			lock.holderNarratorId,
			toHolder.violationHolder(
				violation.hits.join(toHolder.separator),
				violation.pattern,
				who,
				sameTeam ? oneLine(item.title, 120) : null,
			),
			holderLocale,
		);
	}
	return fresh.length;
}
