/**
 * Who is changing what across a project's teams, and the project's exclusive paths
 * (docs/PROJECT_TEAMS-PLAN.md §二.5 "独占路径", §二.10; X).
 *
 * CHANGED PATHS. Every active work item (not merged or cancelled, worktree recorded, team active)
 * carries the paths its branch changed since its merge base with the base (`changed_paths_json`,
 * at most 2,000 paths and 128 KiB; past that only its top-level entries, directories ending in
 * `/`) and the head they were computed at (`changed_paths_at_sha`). A background pass keeps them
 * current: every two minutes a sweep of at most {@link TEAM_CHANGED_PATHS_BATCH} items resuming
 * after the last item it looked at, and when a worker's run ends a pass over that worker's items
 * only. An item whose head did not move is not listed again. Each pass stops at
 * {@link PASS_DEADLINE_MS}. An item whose own attempt had a real share of that time (more than
 * 10 s of it left when it started) and still timed out counts as failed, the sweep goes on after
 * it, and it is skipped for the next {@link HUNG_BACKOFF_PASSES} passes, so a hung git never
 * stalls the refreshes; an item that merely started late ends the pass and is looked at first
 * by the next one. Git runs
 * only through the hardened, read-only `team-git.ts` (one `teamGit` per item per pass; a diff of
 * two commits reads no working tree, index or filter); never on a request path. The pass writes
 * only the two path columns, never `updated_at`, so it never makes a coordinator's own change
 * look concurrent.
 *
 * LANDED ITEMS. An agent records its merge with `work.merged`; the pass also notices a `ready`
 * item that landed without one (`mergeIfLanded`, checked every pass even when the head did not
 * move): the head recorded at
 * `work.ready`, whose changed paths there were not empty, is inside the base branch, the item's
 * branch ref is that head or also inside the base (no commit made after ready is dropped), and
 * its worker is not running. It becomes `merged` (`work.merged`, `detectedBy: ancestry`), which
 * drops it from the overlaps (and releases its worker's path locks, `team-path-locks.ts`);
 * `merged` is permanent, even if the
 * base is rewound later. An item in any other state is never merged this way, whatever its
 * worktree's HEAD points at. LIMITS: a squash or rebase merge (the head itself never reaches the
 * base) and a base that moved only on the remote (the local base branch of this repository is
 * what is read) are not detected; such an item stays open until it is cancelled or reported
 * merged. A ready item whose branch was reset or rewritten (it no longer contains the head
 * recorded at ready) keeps that recorded head until it is cancelled; the team status flags it.
 *
 * OVERLAPS. Per project, the stored paths of at most {@link TEAM_OVERLAP_PROJECT_ITEMS} active
 * items of active teams are compared: an item with at most {@link TEAM_OVERLAP_COMPARE_PATHS}
 * paths path by path, a larger (or collapsed) one by top-level entry. The result is an in-memory
 * index per project (item ids and paths only), built off the request path, one item at a time
 * with a yield in between: by the pass when stored paths change, by the team status, or in the
 * background when a person's request finds it stale (the request is answered from the last index,
 * marked stale). Titles, states and team names are read when the index is shown, so a finished
 * item drops out at once. A NEW overlap between two items, of two teams or of one, is recorded
 * once per pair as `work.overlap` on both items (at most {@link NEW_PAIRS_PER_PASS} pairs a pass,
 * the rest on the next one) and told (P6b) to the coordinators of both (one line for a pair of
 * one team) and to the worker of each item that has one, each recipient at most once per
 * {@link TEAM_OVERLAP_NOTICE_INTERVAL_MS}. A coordinator is woken only for a pair of two teams,
 * never when a person stopped it; a worker is never woken (the row waits for its next request).
 *
 * WHO SEES WHAT. A person sees a team's items whole when they are a member (may write to its
 * coordinator), the team name and item title when they may read the coordinator, and only
 * "another team" otherwise; an overlap no involved team of which they can read is not listed,
 * and items they cannot see are not counted. In a coordinator's conversation (team status,
 * notices, a refused `work.ready`) another team's name and titles appear only when everyone who
 * can read this coordinator can read that one.
 *
 * EXCLUSIVE PATHS. A project lists path globs in `chapter_settings.teams.exclusivePaths`
 * (`exclusive-paths.ts`); each has a holder agent, and only the holder's file writes may change
 * it (`team-path-locks.ts`, enforced at write time by the permission engine). This pass only
 * notices afterwards a branch that changed paths under a lock its worker does not hold (a shell
 * write the guard could not see): when an item's stored paths change, its worker and the holder
 * are told once (`checkPathLockViolations`); nothing is refused here. A sweep also releases the
 * locks of archived holders and teams that a missed status event left behind.
 *
 * SQLite only, like the rest of the team surface.
 */

import {
	TEAM_CHANGED_DIR_SUFFIX,
	TEAM_CHANGED_PATHS_BATCH,
	TEAM_CHANGED_PATHS_INTERVAL_MS,
	TEAM_OVERLAP_COMPARE_PATHS,
	TEAM_OVERLAP_LIST_LIMIT,
	TEAM_OVERLAP_NOTICE_INTERVAL_MS,
	TEAM_OVERLAP_PROJECT_ITEMS,
	TEAM_WORK_ITEM_FINISHED_STATES,
	type TeamOverlapAccess,
	type TeamOverlapEntry,
	type TeamOverlapItemRef,
	type TeamOverlapResponse,
	type TeamWorkItemState,
} from "@shared/project-teams";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, notInArray } from "drizzle-orm";
import { activeDatabaseBackend, db } from "../../db";
import {
	narrators,
	narratorWorktreeResources,
	projects,
	projectTeams,
	teamWorkEvents,
	teamWorkItems,
	users,
} from "../../db/schema";
import { AppError } from "../../lib/errors";
import { hotSafe } from "../../lib/hot-safe";
import type { Locale } from "../../lib/i18n";
import { logger } from "../../lib/logger";
import { getTeamAwarenessLabels, quoteData } from "../../lib/prompts/team-awareness-notes";
import { getTeamOverlapLabels, oneLine } from "../../lib/prompts/team-coordinator-notes";
import { canReadNarrator, canWriteNarrator, type NarratorPrincipal } from "../narrator-acl";
import { canReadProject } from "../project-acl";
import { projectExclusivePaths } from "./exclusive-paths";
import { type ChangedPaths, teamGit } from "./team-git";
import { compareRefFor, remoteTrackingRef } from "./team-work-start";
import { markMergedByAncestry, recordWorkEvent, type WorkActor } from "./work-items";

export {
	exclusiveHits,
	exclusivePathMatchesEverything,
	exclusivePathsOf,
	normalizeExclusivePath,
	pathTouchesGlob,
	projectExclusivePaths,
} from "./exclusive-paths";

const FINISHED = [...TEAM_WORK_ITEM_FINISHED_STATES];
/** Overlap entries one index keeps (the count of all is kept beside them). */
const INDEX_ENTRIES_MAX = 1000;
/** `work.overlap` events of one item read to tell whether a pair was already recorded. */
const PAIR_EVENT_SCAN = 200;
/** New overlap pairs recorded per pass; the rest are recorded by the next pass. */
export const NEW_PAIRS_PER_PASS = 50;
/** Paths named per pair in an event or a notice, each cut to {@link PATH_SAMPLE_CHARS}. */
const PAIR_PATH_SAMPLE = 5;
const PATH_SAMPLE_CHARS = 300;
/** Lines one pending notice keeps per recipient, and the notice's UTF-8 budget. */
const NOTICE_LINES_MAX = 20;
export const NOTICE_MAX_BYTES = 4 * 1024;
/** A pass stops looking at more items after this long and resumes there next time. */
export const PASS_DEADLINE_MS = 60_000;
/** Passes an item a pass timed out on is skipped for. */
export const HUNG_BACKOFF_PASSES = 5;
/**
 * An item is treated as hung only when its own attempt started with more than this share of the
 * pass's time left (10 s of 60 s); one that started late just ends the pass.
 */
const HUNG_SHARE_OF_DEADLINE = 1 / 6;
/** Pair visits between two yields while pairing overlap entries. */
const PAIR_VISITS_PER_YIELD = 5000;

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
const utf8Bytes = (value: string) => Buffer.byteLength(value, "utf8");
const samplePath = (path: string) =>
	path.length > PATH_SAMPLE_CHARS ? `${path.slice(0, PATH_SAMPLE_CHARS - 1)}…` : path;

// ─────────────────────────────────────────────────────────────────────────────
// Who may see another team in a coordinator's conversation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Whether another team's name and item titles may appear in a coordinator's conversation:
 * everyone who can read the viewer's coordinator can read the other's. `public` is readable by
 * every signed-in user; `project` by everyone inside the project gate. Every reader of a
 * non-public coordinator has passed that gate except its owner, who reads it by ownership alone:
 * so the owner must still read the project (`ownerReadsProject`). A private coordinator is never
 * named to another team.
 */
export function teamDetailsVisibleAcross(
	viewer: { visibility: string; ownerReadsProject: boolean },
	other: { visibility: string },
): boolean {
	if (other.visibility === "public") return true;
	return (
		other.visibility === "project" && viewer.visibility !== "public" && viewer.ownerReadsProject
	);
}

export interface CoordinatorFacts {
	id: string;
	title: string;
	visibility: string;
	ownerUserId: string | null;
	projectId: string | null;
}

function coordinatorsOf(teamIds: readonly string[]): Map<string, CoordinatorFacts> {
	const ids = [...new Set(teamIds)];
	if (ids.length === 0) return new Map();
	return new Map(
		db
			.select({
				id: narrators.id,
				title: narrators.title,
				visibility: narrators.visibility,
				ownerUserId: narrators.ownerUserId,
				projectId: projectTeams.projectId,
			})
			.from(narrators)
			.leftJoin(projectTeams, eq(projectTeams.narratorId, narrators.id))
			.where(inArray(narrators.id, ids))
			.all()
			.map((row) => [row.id, { ...row, title: row.title ?? "" }]),
	);
}

/** Whether a coordinator's owner may still read its project (no owner: admin-managed, yes). */
async function ownerReadsProject(coordinator: CoordinatorFacts): Promise<boolean> {
	if (!coordinator.ownerUserId) return true;
	if (!coordinator.projectId) return false;
	const project = db
		.select({ id: projects.id, ownerUserId: projects.ownerUserId, visibility: projects.visibility })
		.from(projects)
		.where(eq(projects.id, coordinator.projectId))
		.limit(1)
		.get();
	if (!project) return false;
	const user = db
		.select({ role: users.role })
		.from(users)
		.where(eq(users.id, coordinator.ownerUserId))
		.limit(1)
		.get();
	return canReadProject(project, {
		userId: coordinator.ownerUserId,
		isAdmin: user?.role === "admin",
	});
}

/** The other teams (of these) whose name and titles may appear in `viewerTeamId`'s conversation. */
export async function namedTeamsFor(
	viewerTeamId: string,
	otherTeamIds: readonly string[],
): Promise<Map<string, CoordinatorFacts>> {
	const coordinators = coordinatorsOf([viewerTeamId, ...otherTeamIds]);
	const viewer = coordinators.get(viewerTeamId);
	const named = new Map<string, CoordinatorFacts>();
	if (!viewer) return named;
	const facts = {
		visibility: viewer.visibility,
		ownerReadsProject: await ownerReadsProject(viewer),
	};
	for (const id of new Set(otherTeamIds)) {
		const other = coordinators.get(id);
		if (other && id !== viewerTeamId && teamDetailsVisibleAcross(facts, other))
			named.set(id, other);
	}
	return named;
}

function assertSqlite(): void {
	if (activeDatabaseBackend !== "sqlite")
		throw new AppError("Teams are available on SQLite only", 503, "TEAMS_BACKEND_UNAVAILABLE");
}

/** Items of active teams only: the team row is active and its coordinator not archived. */
const teamIsLive = () => and(eq(projectTeams.status, "active"), ne(narrators.status, "archived"));

// ─────────────────────────────────────────────────────────────────────────────
// Changed paths: reading git, storing the columns
// ─────────────────────────────────────────────────────────────────────────────

/** One worktree's git as the pass needs it (one per item per pass). */
export interface ChangedPathsGit {
	head(): Promise<string | null>;
	resolve(ref: string): Promise<string | null>;
	isAncestor(ancestor: string, descendant: string): Promise<boolean>;
	/** At `at` (a full commit SHA) when given, else at HEAD as it is now. */
	changed(baseRef: string, at?: string): Promise<ChangedPaths | null>;
}

/** Where changed paths come from: the hardened git of `team-git.ts` (tests replace it). */
export type ChangedPathsSource = (worktree: string) => ChangedPathsGit;

const hardenedSource: ChangedPathsSource = (worktree) => {
	const git = teamGit(worktree);
	return {
		head: () => git.resolveCommit("HEAD"),
		resolve: (ref) => git.resolveCommit(ref),
		isAncestor: (ancestor, descendant) => git.isAncestor(ancestor, descendant),
		changed: (baseRef, at) => git.changedPaths(baseRef, at),
	};
};

let sourceOverride: ChangedPathsSource | null = null;

/** Replace the git source (tests); null restores the hardened git. */
export function setChangedPathsSourceForTests(next: ChangedPathsSource | null): void {
	sourceOverride = next;
}

const source = () => sourceOverride ?? hardenedSource;

/**
 * Read an item's changed paths now (hardened git), at the commit `at` when given (`work.ready`
 * pins one), else at HEAD. Null when they cannot be read.
 */
export async function readChangedPaths(
	worktree: string,
	baseRef: string,
	at?: string,
): Promise<ChangedPaths | null> {
	return source()(worktree).changed(baseRef, at);
}

/**
 * Store an item's changed paths. Only the two path columns: `updated_at` is the coordinator's
 * concurrency token and a background refresh must not move it. A finished item is left alone,
 * and so is one whose base is no longer `expectedBaseRef` (its stored `base_ref`, when given):
 * paths read against a base the item has since left (P3a, `work.update { base }`) are never kept.
 */
export function storeChangedPaths(
	executor: Pick<typeof db, "update">,
	itemId: string,
	changed: Pick<ChangedPaths, "paths" | "head">,
	expectedBaseRef?: string | null,
): boolean {
	const rows = executor
		.update(teamWorkItems)
		.set({ changedPathsJson: changed.paths, changedPathsAtSha: changed.head })
		.where(
			and(
				eq(teamWorkItems.id, itemId),
				notInArray(teamWorkItems.state, FINISHED),
				expectedBaseRef === undefined
					? undefined
					: expectedBaseRef === null
						? isNull(teamWorkItems.baseRef)
						: eq(teamWorkItems.baseRef, expectedBaseRef),
			),
		)
		.returning({ id: teamWorkItems.id, projectId: teamWorkItems.projectId })
		.all();
	const row = rows[0];
	if (row) {
		invalidateProjectOverlaps(row.projectId);
		// Whoever stored them (the sweep, or `work.ready` with the head it fixes), the next pass
		// records the project's new pairs: an index rebuilt for a read in between does not.
		job.pairBacklog.add(row.projectId);
	}
	return Boolean(row);
}

interface RefreshTarget {
	id: string;
	projectId: string;
	/** The item's own `base_ref` as read (null: the team's), to check it did not move since. */
	itemBase: string | null;
	baseRef: string;
	worktree: string;
	atSha: string | null;
}

function refreshTargets(where: ReturnType<typeof and>, limit: number): RefreshTarget[] {
	return db
		.select({
			id: teamWorkItems.id,
			projectId: teamWorkItems.projectId,
			itemBase: teamWorkItems.baseRef,
			teamBase: projectTeams.baseBranch,
			worktree: narratorWorktreeResources.worktreePath,
			atSha: teamWorkItems.changedPathsAtSha,
		})
		.from(teamWorkItems)
		.innerJoin(projectTeams, eq(projectTeams.narratorId, teamWorkItems.teamId))
		.innerJoin(narrators, eq(narrators.id, projectTeams.narratorId))
		.innerJoin(
			narratorWorktreeResources,
			eq(narratorWorktreeResources.id, teamWorkItems.worktreeResourceId),
		)
		.where(and(where, teamIsLive(), eq(narratorWorktreeResources.deviceId, "local")))
		.orderBy(asc(teamWorkItems.id))
		.limit(limit)
		.all()
		.map((row) => ({
			id: row.id,
			projectId: row.projectId,
			itemBase: row.itemBase,
			baseRef: row.itemBase ?? row.teamBase,
			worktree: row.worktree,
			atSha: row.atSha,
		}));
}

const activeWithWorktree = () =>
	and(notInArray(teamWorkItems.state, FINISHED), isNotNull(teamWorkItems.worktreeResourceId));

export type RefreshOutcome = "updated" | "unchanged" | "merged" | "failed";

/**
 * Whether a `ready` item landed: all of
 *  1. it is `ready` (never queued, in progress or in review);
 *  2. the evidence recorded at `work.ready`: its head there is the item's recorded head, and the
 *     changed paths computed there were not empty (never derived again later);
 *  3. its worker is not running;
 *  4. that head is an ancestor of the base (the local one, or `refs/remotes/origin/<base>`), and the item's BRANCH (`refs/heads/<branch>`, never
 *     the worktree's HEAD) is that head or also inside the base — commits made after ready are
 *     never dropped.
 * Then it is merged, if it is still exactly what was read (checked in the transaction).
 */
async function mergeIfLanded(target: RefreshTarget, git: ChangedPathsGit): Promise<boolean> {
	// One snapshot: the base is read with the state, head and version it goes with, so a base
	// moved since the pass listed the item (P3a) is never checked under the item's new version.
	const item = db
		.select({
			state: teamWorkItems.state,
			headSha: teamWorkItems.headSha,
			updatedAt: teamWorkItems.updatedAt,
			branch: teamWorkItems.branchName,
			worker: teamWorkItems.workerNarratorId,
			itemBase: teamWorkItems.baseRef,
		})
		.from(teamWorkItems)
		.where(eq(teamWorkItems.id, target.id))
		.limit(1)
		.get();
	if (!item || item.state !== "ready" || !item.headSha || !item.branch) {
		job.readyRewound.delete(target.id);
		return false;
	}
	// Moved to another base since it was listed: the next pass checks it against that one.
	if (item.itemBase !== target.itemBase) return false;
	const tip = await git.resolve(`refs/heads/${item.branch}`);
	// The branch no longer holds the head recorded at ready (reset or rewritten): flagged in the
	// team status; the item keeps that head until it is cancelled or the branch catches up.
	const rewound =
		tip !== null && tip !== item.headSha && !(await git.isAncestor(item.headSha, tip));
	if (rewound) job.readyRewound.add(target.id);
	else job.readyRewound.delete(target.id);
	if (!tip || rewound) return false;
	const ready = db
		.select({ detail: teamWorkEvents.detailJson })
		.from(teamWorkEvents)
		.where(and(eq(teamWorkEvents.workItemId, target.id), eq(teamWorkEvents.kind, "work.ready")))
		.orderBy(desc(teamWorkEvents.createdAt), desc(teamWorkEvents.id))
		.limit(1)
		.get()?.detail;
	const count = ready?.changedPathCount;
	if (ready?.head !== item.headSha || typeof count !== "number" || count <= 0) return false;
	if (item.worker) {
		const worker = db
			.select({ status: narrators.status })
			.from(narrators)
			.where(eq(narrators.id, item.worker))
			.limit(1)
			.get();
		if (worker && worker.status !== "idle" && worker.status !== "archived") return false;
	}
	// Landed in the local base, or in origin's (merged elsewhere and fetched): either counts.
	let base: string | null = null;
	for (const ref of [target.baseRef, remoteTrackingRef(target.baseRef)]) {
		const candidate = await git.resolve(ref).catch(() => null);
		if (!candidate || !(await git.isAncestor(item.headSha, candidate))) continue;
		if (tip !== item.headSha && !(await git.isAncestor(tip, candidate))) continue;
		base = candidate;
		break;
	}
	if (!base) return false;
	return markMergedByAncestry({
		itemId: target.id,
		head: item.headSha,
		base,
		expectedHeadSha: item.headSha,
		expectedUpdatedAt: item.updatedAt,
		expectedBaseRef: item.itemBase,
	});
}

/**
 * Refresh one item's stored changed paths. `seen.previous` receives the set stored before an
 * update (null when none was), for the path lock check of what is new.
 */
async function refreshTarget(
	target: RefreshTarget,
	seen?: { previous?: string[] | null },
): Promise<RefreshOutcome> {
	try {
		const git = source()(target.worktree);
		const head = await git.head();
		if (!head) return "failed";
		let outcome: RefreshOutcome = "unchanged";
		if (head !== target.atSha) {
			// An item on (or started from) origin/<base> is compared with it, not with a local
			// base that may be behind.
			const compare = await compareRefFor(target.id, target.baseRef, (ref) => git.resolve(ref));
			const changed = await git.changed(compare);
			if (!changed) return "failed";
			const previous = seen
				? (db
						.select({ paths: teamWorkItems.changedPathsJson })
						.from(teamWorkItems)
						.where(eq(teamWorkItems.id, target.id))
						.limit(1)
						.get()?.paths ?? null)
				: null;
			if (storeChangedPaths(db, target.id, changed, target.itemBase)) {
				outcome = "updated";
				if (seen) seen.previous = previous;
			}
		}
		// Landed? Checked every pass: the base moves without the item's head moving.
		return (await mergeIfLanded(target, git)) ? "merged" : outcome;
	} catch (error) {
		logger.debug("Team changed paths could not be read", {
			workItemId: target.id,
			error: error instanceof Error ? error.message : String(error),
		});
		return "failed";
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// The background pass
// ─────────────────────────────────────────────────────────────────────────────

interface IndexEntry {
	path: string;
	kind: "file" | "dir";
	/** Item ids, sorted. */
	items: string[];
}

export interface OverlapIndex {
	projectId: string;
	computedAt: string;
	/** Active items looked at, and whether more exist. */
	activeItems: number;
	capped: boolean;
	/** Item id → team id, for every item looked at. */
	teams: Map<string, string>;
	/** Sorted by path; at most {@link INDEX_ENTRIES_MAX}. */
	entries: IndexEntry[];
	entriesTotal: number;
}

interface NoticeLine {
	itemId: string;
	otherItemId: string;
	/** The other item's team: the recipient's own for a pair of one team. */
	otherTeamId: string;
	paths: string[];
	/** The pair's workers queued a notice too (distinct ones; none when they share one). */
	workers?: string[];
}

/**
 * Who a pending notice goes to: a team's coordinator (`narratorId` = team id) or a worker. At
 * most {@link NOTICE_LINES_MAX} lines are kept, a line with another team before one of the own
 * team (a same-team line makes room for it); the rest are counted in `dropped`. `hasCross`: some
 * pair queued, kept or not, is with another team (what may wake a coordinator).
 */
interface QueuedNotice {
	recipient: "coordinator" | "worker";
	teamId: string;
	lines: NoticeLine[];
	dropped: number;
	hasCross: boolean;
}

export interface OverlapClock {
	now(): number;
	every(ms: number, fn: () => void): () => void;
}

const realClock: OverlapClock = {
	now: () => Date.now(),
	every(ms, fn) {
		const timer = setInterval(fn, ms);
		timer.unref?.();
		return () => clearInterval(timer);
	},
};

export interface OverlapNoticeInput {
	/** The narrator told: the coordinator (its id is the team's) or a worker of the team. */
	narratorId: string;
	recipient: "coordinator" | "worker";
	teamId: string;
	text: string;
	locale: Locale;
	/** Start a turn when the coordinator is idle (never for one a person stopped, never a worker). */
	wake: boolean;
}
type NoticeDelivery = (input: OverlapNoticeInput) => Promise<void>;

/** Pinned across `--hot` reloads. */
const job = hotSafe("narrafork.teams.overlap", () => ({
	clock: realClock as OverlapClock,
	notify: null as NoticeDelivery | null,
	deadlineMs: PASS_DEADLINE_MS,
	/** The sweep resumes after this item id (null: from the start). */
	cursor: null as string | null,
	/** Items to look at first (their worker's run just ended). */
	pending: new Set<string>(),
	running: null as Promise<BatchResult> | null,
	/** Whether the running pass is a sweep, and whether a sweep was asked for during another. */
	runningSweep: false,
	sweepAfter: false,
	/** Passes so far, and item id → the pass number until which a hung item is skipped. */
	passNumber: 0,
	backoff: new Map<string, number>(),
	/** Ready items whose branch no longer contains the head recorded at ready. */
	readyRewound: new Set<string>(),
	stop: null as (() => void) | null,
	indexes: new Map<string, OverlapIndex>(),
	computing: new Map<string, Promise<OverlapIndex>>(),
	/** Projects whose stored paths changed since their index was built. */
	stale: new Set<string>(),
	/**
	 * Projects whose new pairs the next pass records: stored paths changed (a refresh or
	 * `work.ready`), or more new pairs than one pass records. Kept apart from `stale`, which a
	 * rebuild for a read consumes; at most one entry per project.
	 */
	pairBacklog: new Set<string>(),
	/** Recipient narrator id → when it was last told. */
	lastNoticeAt: new Map<string, number>(),
	/** Recipient narrator id → its pending notice. */
	queuedNotices: new Map<string, QueuedNotice>(),
}));

/** Replace the clock and the notice delivery (tests); nulls restore production. */
export function setOverlapSeamsForTests(seams: {
	clock?: OverlapClock | null;
	notify?: NoticeDelivery | null;
	deadlineMs?: number | null;
}): void {
	if (seams.clock !== undefined) job.clock = seams.clock ?? realClock;
	if (seams.notify !== undefined) job.notify = seams.notify;
	if (seams.deadlineMs !== undefined) job.deadlineMs = seams.deadlineMs ?? PASS_DEADLINE_MS;
}

/** How many recipients the notice interval remembers, and how many notices are pending (tests). */
export function overlapNoticeStateForTests(): { remembered: number; queued: number } {
	return { remembered: job.lastNoticeAt.size, queued: job.queuedNotices.size };
}

/** Forget every cursor, index and notice (tests). */
export function resetOverlapStateForTests(): void {
	job.cursor = null;
	job.pending.clear();
	job.indexes.clear();
	job.computing.clear();
	job.stale.clear();
	job.pairBacklog.clear();
	job.lastNoticeAt.clear();
	job.queuedNotices.clear();
	job.backoff.clear();
	job.readyRewound.clear();
	job.sweepAfter = false;
}

/** The sweep's resume point (tests). */
export function overlapCursor(): string | null {
	return job.cursor;
}

/** Mark a project's index stale: the next builder rebuilds it from the stored paths. */
export function invalidateProjectOverlaps(projectId: string): void {
	job.stale.add(projectId);
}

export interface BatchResult {
	/** Items looked at (at most {@link TEAM_CHANGED_PATHS_BATCH}). */
	looked: number;
	updated: number;
	/** Items found landed in the base and marked merged. */
	merged: number;
	failed: number;
	/** The sweep reached the last active item and starts over next time. */
	wrapped: boolean;
	/** The pass hit {@link PASS_DEADLINE_MS} and stopped early (its place is kept). */
	deadline: boolean;
	/** Overlap pairs newly recorded. */
	newPairs: number;
}

/**
 * One background pass. A sweep (the timer, and the default) looks at the items whose worker just
 * ended a run and then the next items after the cursor, together at most
 * {@link TEAM_CHANGED_PATHS_BATCH}; a pending-only pass (a worker's run ended) looks at the queued
 * items only. Then the overlaps of the projects whose stored paths changed (or that have pairs
 * left over), their new pairs, and the notices due. One pass at a time: a call while
 * one runs shares its result; items queued meanwhile get one more pending-only pass.
 */
export function runChangedPathsPass(options: { sweep?: boolean } = {}): Promise<BatchResult> {
	const sweep = options.sweep !== false;
	if (job.running) {
		// A sweep asked for during a pending-only pass is not answered by it: one follows.
		if (sweep && !job.runningSweep) job.sweepAfter = true;
		return job.running;
	}
	job.runningSweep = sweep;
	const run = (async () => {
		try {
			return await passOnce(sweep);
		} finally {
			job.running = null;
			if (job.sweepAfter) {
				job.sweepAfter = false;
				void runChangedPathsPass().catch((error) =>
					logger.warn("Team changed paths pass failed", { error: String(error) }),
				);
			} else if (job.pending.size > 0) {
				void runChangedPathsPass({ sweep: false }).catch((error) =>
					logger.warn("Team changed paths pass failed", { error: String(error) }),
				);
			}
		}
	})();
	job.running = run;
	return run;
}

/** Settle within the time left, or report that the deadline passed first. */
async function withinDeadline<T>(work: Promise<T>, remainingMs: number): Promise<T | "deadline"> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<"deadline">((resolve) => {
		timer = setTimeout(() => resolve("deadline"), remainingMs);
		timer.unref?.();
	});
	try {
		return await Promise.race([work, deadline]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function passOnce(sweep: boolean): Promise<BatchResult> {
	const result: BatchResult = {
		looked: 0,
		updated: 0,
		merged: 0,
		failed: 0,
		wrapped: false,
		deadline: false,
		newPairs: 0,
	};
	if (activeDatabaseBackend !== "sqlite") return result;
	const deadlineAt = job.clock.now() + job.deadlineMs;
	const passNumber = ++job.passNumber;
	if (job.backoff.size > 1000) job.backoff.clear();
	if (sweep) {
		try {
			const { releaseStalePathLocks } = await import("./team-path-locks");
			releaseStalePathLocks();
		} catch (error) {
			logger.warn("Archived holders' path locks could not be released", { error: String(error) });
		}
	}
	const pending = [...job.pending].slice(0, TEAM_CHANGED_PATHS_BATCH);
	for (const id of pending) job.pending.delete(id);
	const first = pending.length
		? refreshTargets(and(inArray(teamWorkItems.id, pending), activeWithWorktree()), pending.length)
		: [];
	const room = sweep ? TEAM_CHANGED_PATHS_BATCH - first.length : 0;
	const next =
		room > 0
			? refreshTargets(
					and(
						activeWithWorktree(),
						job.cursor ? gt(teamWorkItems.id, job.cursor) : undefined,
						first.length ? notInArray(teamWorkItems.id, pending) : undefined,
					),
					room,
				)
			: [];
	const projectsTouched = new Set<string>();
	const targets = [...first, ...next];
	let lastSwept: string | null = null;
	for (const [index, target] of targets.entries()) {
		const swept = index >= first.length;
		const skipUntil = job.backoff.get(target.id);
		if (skipUntil !== undefined) {
			if (passNumber < skipUntil) {
				if (swept) lastSwept = target.id;
				continue;
			}
			job.backoff.delete(target.id);
		}
		const remaining = deadlineAt - job.clock.now();
		const seen: { previous?: string[] | null } = {};
		const outcome = await withinDeadline(refreshTarget(target, seen), remaining);
		// Out of time. Pending items not looked at are left to the sweep (re-queueing them would
		// start another pass at once).
		if (outcome === "deadline") {
			result.deadline = true;
			// Started with little time left: not this item's fault. The next pass starts with it.
			if (remaining <= job.deadlineMs * HUNG_SHARE_OF_DEADLINE) break;
			// It had a real share of the time: it counts as failed, the sweep resumes after it,
			// and it is skipped for a few passes.
			result.looked++;
			result.failed++;
			if (swept) lastSwept = target.id;
			job.backoff.set(target.id, passNumber + 1 + HUNG_BACKOFF_PASSES);
			break;
		}
		result.looked++;
		if (swept) lastSwept = target.id;
		if (outcome === "updated" || outcome === "merged") projectsTouched.add(target.projectId);
		if (outcome === "updated") {
			result.updated++;
			await checkViolations(target.id, seen.previous ?? null);
		} else if (outcome === "merged") result.merged++;
		else if (outcome === "failed") result.failed++;
		await yieldToEventLoop();
		if (job.clock.now() >= deadlineAt && index < targets.length - 1) {
			result.deadline = true;
			break;
		}
	}
	if (room > 0) {
		if (result.deadline) job.cursor = lastSwept ?? job.cursor;
		else {
			result.wrapped = next.length < room;
			job.cursor = result.wrapped ? null : (next.at(-1)?.id ?? null);
		}
	}
	for (const projectId of [...new Set([...projectsTouched, ...job.pairBacklog])].sort()) {
		job.pairBacklog.delete(projectId);
		try {
			const index = await ensureProjectOverlaps(projectId);
			result.newPairs += (await recordNewOverlapPairs(index)).recorded;
		} catch (error) {
			logger.warn("Team overlaps could not be computed", { projectId, error: String(error) });
		}
	}
	await flushNotices();
	return result;
}

/** Tell a worker and the holder once when the item's branch changed a path it does not hold. */
async function checkViolations(itemId: string, previous: string[] | null): Promise<void> {
	try {
		const { checkPathLockViolations } = await import("./team-path-locks");
		await checkPathLockViolations(itemId, previous);
	} catch (error) {
		logger.warn("Team path lock violations could not be checked", {
			workItemId: itemId,
			error: String(error),
		});
	}
}

/** Look at a worker's items on a pending-only pass, and start one. */
export function refreshItemsOfWorker(workerNarratorId: string): void {
	if (activeDatabaseBackend !== "sqlite") return;
	const rows = db
		.select({ id: teamWorkItems.id })
		.from(teamWorkItems)
		.where(
			and(
				eq(teamWorkItems.workerNarratorId, workerNarratorId),
				notInArray(teamWorkItems.state, FINISHED),
			),
		)
		.limit(10)
		.all();
	if (rows.length === 0) return;
	for (const row of rows) job.pending.add(row.id);
	void runChangedPathsPass({ sweep: false }).catch((error) =>
		logger.warn("Team changed paths pass failed", { error: String(error) }),
	);
}

/**
 * Start the background pass: a sweep every {@link TEAM_CHANGED_PATHS_INTERVAL_MS}, a pass over a
 * worker's items after its run ends, and an archived narrator gives up its path locks (all of its
 * team's when it is a coordinator).
 * Idempotent across `--hot` reloads. Returns the stop function.
 */
export function startTeamOverlapJob(): () => void {
	job.stop?.();
	let stopped = false;
	const tick = () => {
		if (stopped) return;
		void runChangedPathsPass().catch((error) =>
			logger.warn("Team changed paths pass failed", { error: String(error) }),
		);
	};
	const cancelTimer = job.clock.every(TEAM_CHANGED_PATHS_INTERVAL_MS, tick);
	const onCompleted = (event: { narratorId: string }) => {
		if (stopped || activeDatabaseBackend !== "sqlite") return;
		try {
			refreshItemsOfWorker(event.narratorId);
		} catch (error) {
			logger.warn("Team changed paths refresh failed", { error: String(error) });
		}
	};
	const onStatus = (event: { narratorId: string; status: string }) => {
		if (stopped || activeDatabaseBackend !== "sqlite" || event.status !== "archived") return;
		void import("./team-path-locks")
			.then(({ releasePathLocksOfArchivedNarrator }) =>
				releasePathLocksOfArchivedNarrator(event.narratorId),
			)
			.catch((error) =>
				logger.warn("Archived narrator's path locks could not be released", {
					error: String(error),
				}),
			);
	};
	let off = () => {};
	void import("../../lib/event-bus").then(({ eventBus }) => {
		if (stopped) return;
		eventBus.on("narrator:subagent_completed", onCompleted);
		eventBus.on("narrator:status_changed", onStatus);
		off = () => {
			eventBus.off("narrator:subagent_completed", onCompleted);
			eventBus.off("narrator:status_changed", onStatus);
		};
	});
	const stop = () => {
		stopped = true;
		cancelTimer();
		off();
		if (job.stop === stop) job.stop = null;
	};
	job.stop = stop;
	return stop;
}

// ─────────────────────────────────────────────────────────────────────────────
// Computing the overlaps of a project
// ─────────────────────────────────────────────────────────────────────────────

const topLevel = (path: string) => {
	const slash = path.indexOf("/");
	return slash < 0 ? path : path.slice(0, slash + 1);
};

/** The overlap entries of these items' stored paths; yields after every item. */
export async function computeOverlapEntries(
	items: ReadonlyArray<{ id: string; paths: readonly string[] }>,
): Promise<IndexEntry[]> {
	const files = new Map<string, Set<string>>();
	const tops = new Map<string, { items: Set<string>; coarse: boolean }>();
	for (const item of items) {
		const coarse =
			item.paths.length > TEAM_OVERLAP_COMPARE_PATHS ||
			item.paths.some((path) => path.endsWith(TEAM_CHANGED_DIR_SUFFIX));
		for (const path of item.paths) {
			if (!coarse) {
				const set = files.get(path) ?? new Set<string>();
				set.add(item.id);
				files.set(path, set);
			}
			const top = topLevel(path);
			const entry = tops.get(top) ?? { items: new Set<string>(), coarse: false };
			entry.items.add(item.id);
			if (coarse) entry.coarse = true;
			tops.set(top, entry);
		}
		await yieldToEventLoop();
	}
	const byPath = new Map<string, { kind: "file" | "dir"; items: Set<string> }>();
	const add = (path: string, kind: "file" | "dir", ids: Iterable<string>) => {
		const entry = byPath.get(path) ?? { kind, items: new Set<string>() };
		for (const id of ids) entry.items.add(id);
		byPath.set(path, entry);
	};
	let visited = 0;
	for (const [path, ids] of files) {
		if (ids.size >= 2) add(path, "file", ids);
		if (++visited % PAIR_VISITS_PER_YIELD === 0) await yieldToEventLoop();
	}
	// A coarse item compares by top-level entry with every other item.
	for (const [top, entry] of tops)
		if (entry.coarse && entry.items.size >= 2)
			add(top, top.endsWith(TEAM_CHANGED_DIR_SUFFIX) ? "dir" : "file", entry.items);
	const entries = [...byPath.entries()].map(([path, entry]) => ({
		path,
		kind: entry.kind,
		items: [...entry.items].sort(),
	}));
	await yieldToEventLoop();
	return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function computeProjectOverlaps(projectId: string): Promise<OverlapIndex> {
	const rows = db
		.select({ id: teamWorkItems.id, teamId: teamWorkItems.teamId })
		.from(teamWorkItems)
		.innerJoin(projectTeams, eq(projectTeams.narratorId, teamWorkItems.teamId))
		.innerJoin(narrators, eq(narrators.id, projectTeams.narratorId))
		.where(
			and(
				eq(teamWorkItems.projectId, projectId),
				notInArray(teamWorkItems.state, FINISHED),
				teamIsLive(),
			),
		)
		.orderBy(asc(teamWorkItems.createdAt), asc(teamWorkItems.id))
		.limit(TEAM_OVERLAP_PROJECT_ITEMS + 1)
		.all();
	const looked = rows.slice(0, TEAM_OVERLAP_PROJECT_ITEMS);
	const items: Array<{ id: string; paths: string[] }> = [];
	// One item's paths (≤ 128 KiB) per read, with a yield between: never one large read.
	for (const row of looked) {
		const stored = db
			.select({ paths: teamWorkItems.changedPathsJson })
			.from(teamWorkItems)
			.where(eq(teamWorkItems.id, row.id))
			.limit(1)
			.get();
		const paths = Array.isArray(stored?.paths)
			? stored.paths.filter((path): path is string => typeof path === "string")
			: [];
		if (paths.length) items.push({ id: row.id, paths });
		await yieldToEventLoop();
	}
	const entries = await computeOverlapEntries(items);
	return {
		projectId,
		computedAt: new Date(job.clock.now()).toISOString(),
		activeItems: looked.length,
		capped: rows.length > TEAM_OVERLAP_PROJECT_ITEMS,
		teams: new Map(looked.map((row) => [row.id, row.teamId])),
		entries: entries.slice(0, INDEX_ENTRIES_MAX),
		entriesTotal: entries.length,
	};
}

function isFresh(projectId: string, index: OverlapIndex | undefined): index is OverlapIndex {
	return (
		index !== undefined &&
		!job.stale.has(projectId) &&
		job.clock.now() - Date.parse(index.computedAt) < TEAM_CHANGED_PATHS_INTERVAL_MS
	);
}

/**
 * The project's overlap index: the cached one unless the stored paths changed since or it is
 * older than one pass interval; otherwise rebuilt (one build at a time per project). Background
 * callers only (the pass, the team status): a person's request uses {@link peekProjectOverlaps}.
 */
export async function ensureProjectOverlaps(projectId: string): Promise<OverlapIndex> {
	const cached = job.indexes.get(projectId);
	if (isFresh(projectId, cached)) return cached;
	const inFlight = job.computing.get(projectId);
	if (inFlight) return inFlight;
	job.stale.delete(projectId);
	const build = computeProjectOverlaps(projectId)
		.then((index) => {
			job.indexes.set(projectId, index);
			return index;
		})
		.finally(() => job.computing.delete(projectId));
	job.computing.set(projectId, build);
	return build;
}

/**
 * The last index of a project without building on the caller's path: when it is missing or stale
 * a rebuild is started in the background and the last one (or none) is returned, marked stale.
 */
export function peekProjectOverlaps(projectId: string): {
	index: OverlapIndex | null;
	stale: boolean;
} {
	const cached = job.indexes.get(projectId);
	if (isFresh(projectId, cached)) return { index: cached, stale: false };
	void ensureProjectOverlaps(projectId).catch((error) =>
		logger.warn("Team overlaps could not be computed", { projectId, error: String(error) }),
	);
	return { index: cached ?? null, stale: true };
}

interface LiveItem {
	id: string;
	teamId: string;
	title: string;
	state: TeamWorkItemState;
	branch: string | null;
	worker: string | null;
}

/** The index's items as they are now; finished ones and archived teams' are left out. */
function liveItemsOf(index: OverlapIndex): Map<string, LiveItem> {
	const ids = [...index.teams.keys()];
	if (ids.length === 0) return new Map();
	return new Map(
		db
			.select({
				id: teamWorkItems.id,
				teamId: teamWorkItems.teamId,
				title: teamWorkItems.title,
				state: teamWorkItems.state,
				branch: teamWorkItems.branchName,
				worker: teamWorkItems.workerNarratorId,
			})
			.from(teamWorkItems)
			.innerJoin(projectTeams, eq(projectTeams.narratorId, teamWorkItems.teamId))
			.innerJoin(narrators, eq(narrators.id, projectTeams.narratorId))
			.where(
				and(
					inArray(teamWorkItems.id, ids),
					notInArray(teamWorkItems.state, FINISHED),
					teamIsLive(),
				),
			)
			.all()
			.map((row) => [row.id, row]),
	);
}

/** The index's entries restricted to live items (at least two left). */
function liveEntries(index: OverlapIndex, live: Map<string, LiveItem>): IndexEntry[] {
	return index.entries.flatMap((entry) => {
		const items = entry.items.filter((id) => live.has(id));
		return items.length >= 2 ? [{ ...entry, items }] : [];
	});
}

// ─────────────────────────────────────────────────────────────────────────────
// New pairs: events and notices
// ─────────────────────────────────────────────────────────────────────────────

function toldPairs(itemId: string): Set<string> {
	const rows = db
		.select({ detail: teamWorkEvents.detailJson })
		.from(teamWorkEvents)
		.where(and(eq(teamWorkEvents.workItemId, itemId), eq(teamWorkEvents.kind, "work.overlap")))
		.orderBy(desc(teamWorkEvents.createdAt), desc(teamWorkEvents.id))
		.limit(PAIR_EVENT_SCAN)
		.all();
	const told = new Set<string>();
	for (const row of rows) {
		const other = row.detail?.with;
		if (typeof other === "string") told.add(other);
	}
	return told;
}

/**
 * Record each pair of the index not recorded before, of two teams or of one: one `work.overlap`
 * event on each item (`with`, `withTeam`, a few paths cut short), and a notice line queued for
 * each coordinator (one for a pair of one team) and for each item's worker (none when one worker
 * works on both). At most {@link NEW_PAIRS_PER_PASS} pairs per call; when more are left the
 * project is kept for the next pass. Pairing yields every {@link PAIR_VISITS_PER_YIELD} pair
 * visits and stops collecting a pair's paths once it has {@link PAIR_PATH_SAMPLE}.
 */
export async function recordNewOverlapPairs(
	index: OverlapIndex,
): Promise<{ recorded: number; more: boolean }> {
	const live = liveItemsOf(index);
	const entries = liveEntries(index, live);
	// Numbered items: a pair is one number, not a string built per visit.
	const ids = [...live.keys()].sort();
	const number = new Map(ids.map((id, i) => [id, i]));
	const width = ids.length + 1;
	const told = new Set<number>();
	for (const [i, id] of ids.entries()) {
		for (const other of toldPairs(id)) {
			const j = number.get(other);
			if (j !== undefined) told.add(Math.min(i, j) * width + Math.max(i, j));
		}
		if (i % 10 === 9) await yieldToEventLoop();
	}
	const found = new Map<number, string[]>();
	let visits = 0;
	for (const entry of entries) {
		const nums = entry.items
			.map((id) => number.get(id))
			.filter((n): n is number => n !== undefined)
			.sort((a, b) => a - b);
		for (let x = 0; x < nums.length; x++) {
			const a = nums[x] as number;
			for (let y = x + 1; y < nums.length; y++) {
				const b = nums[y] as number;
				if (++visits % PAIR_VISITS_PER_YIELD === 0) await yieldToEventLoop();
				const key = a * width + b;
				if (told.has(key)) continue;
				const paths = found.get(key);
				if (!paths) found.set(key, [samplePath(entry.path)]);
				else if (paths.length < PAIR_PATH_SAMPLE) paths.push(samplePath(entry.path));
			}
		}
	}
	const keys = [...found.keys()].sort((x, y) => x - y);
	let recorded = 0;
	const system: WorkActor = { kind: "system", id: null };
	for (const key of keys.slice(0, NEW_PAIRS_PER_PASS)) {
		const a = live.get(ids[Math.floor(key / width)] as string) as LiveItem;
		const b = live.get(ids[key % width] as string) as LiveItem;
		const paths = found.get(key) ?? [];
		const at = new Date(job.clock.now()).toISOString();
		db.transaction((tx) => {
			recordWorkEvent(tx, {
				teamId: a.teamId,
				workItemId: a.id,
				kind: "work.overlap",
				actor: system,
				detail: { with: b.id, withTeam: b.teamId, paths },
				at,
			});
			recordWorkEvent(tx, {
				teamId: b.teamId,
				workItemId: b.id,
				kind: "work.overlap",
				actor: system,
				detail: { with: a.id, withTeam: a.teamId, paths },
				at,
			});
		});
		const workers =
			a.worker === b.worker ? [] : [a.worker, b.worker].filter((id): id is string => id !== null);
		const ab = { itemId: a.id, otherItemId: b.id, otherTeamId: b.teamId, paths, workers };
		const ba = { itemId: b.id, otherItemId: a.id, otherTeamId: a.teamId, paths, workers };
		queueNotice(a.teamId, "coordinator", a.teamId, ab);
		if (b.teamId !== a.teamId) queueNotice(b.teamId, "coordinator", b.teamId, ba);
		if (a.worker !== b.worker) {
			if (a.worker) queueNotice(a.worker, "worker", a.teamId, ab);
			if (b.worker) queueNotice(b.worker, "worker", b.teamId, ba);
		}
		recorded++;
	}
	const more = keys.length > NEW_PAIRS_PER_PASS;
	if (more) job.pairBacklog.add(index.projectId);
	return { recorded, more };
}

function queueNotice(
	narratorId: string,
	recipient: QueuedNotice["recipient"],
	teamId: string,
	line: NoticeLine,
): void {
	const queued = job.queuedNotices.get(narratorId) ?? {
		recipient,
		teamId,
		lines: [],
		dropped: 0,
		hasCross: false,
	};
	const cross = line.otherTeamId !== teamId;
	if (cross) queued.hasCross = true;
	if (queued.lines.length >= NOTICE_LINES_MAX) {
		// Full: a line with another team takes the place of the last one of the own team.
		const own = cross ? queued.lines.findLastIndex((kept) => kept.otherTeamId === teamId) : -1;
		queued.dropped++;
		if (own < 0) {
			job.queuedNotices.set(narratorId, queued);
			return;
		}
		queued.lines.splice(own, 1);
	}
	queued.lines.push(line);
	job.queuedNotices.set(narratorId, queued);
}

/** The coordinator's state as a notice needs it: active, and whether it may be woken. */
function coordinatorNoticeState(teamId: string): { active: boolean; wake: boolean } {
	const row = db
		.select({
			status: projectTeams.status,
			coordinator: narrators.status,
			lastStop: narrators.lastStopReason,
		})
		.from(projectTeams)
		.innerJoin(narrators, eq(narrators.id, projectTeams.narratorId))
		.where(eq(projectTeams.narratorId, teamId))
		.limit(1)
		.get();
	const active = row?.status === "active" && row.coordinator !== "archived";
	// A coordinator a person stopped (or that failed) stays stopped: the row waits for its next run.
	return { active, wake: active && row?.lastStop === "normal" };
}

/** A worker's state as a notice needs it: its team active and the worker not archived. */
function workerNoticeState(workerId: string, teamId: string): { active: boolean } {
	if (!coordinatorNoticeState(teamId).active) return { active: false };
	const row = db
		.select({ status: narrators.status })
		.from(narrators)
		.where(eq(narrators.id, workerId))
		.limit(1)
		.get();
	return { active: row !== undefined && row.status !== "archived" };
}

/**
 * The locale a notice is written in: the recipient's live session's, else (an idle worker, the
 * usual case since workers are never woken) its coordinator's, else English.
 */
async function narratorLocaleOf(narratorId: string, teamId: string): Promise<Locale> {
	try {
		const { activeNarrators } = await import("../narrator-session-state");
		const locale = activeNarrators.get(narratorId)?.locale ?? activeNarrators.get(teamId)?.locale;
		return locale === "zh-CN" ? "zh-CN" : "en";
	} catch {
		return "en";
	}
}

/**
 * Lines and tail within {@link NOTICE_MAX_BYTES}: the lines (`counts`: an overlap, not a
 * heading) past the budget, and the `dropped` ones the queue could not keep, become one
 * "and N more" line.
 */
function fitNotice(
	entries: ReadonlyArray<{ text: string; counts: boolean }>,
	tail: readonly string[],
	more: (count: number) => string,
	dropped: number,
): string {
	let used = tail.reduce((sum, line) => sum + utf8Bytes(line) + 1, 0);
	let left = entries.filter((entry) => entry.counts).length;
	const body: string[] = [];
	let cutShort = false;
	for (const entry of entries) {
		const cut = more(left + dropped);
		if (used + utf8Bytes(entry.text) + 1 + utf8Bytes(cut) + 1 > NOTICE_MAX_BYTES) {
			body.push(cut);
			cutShort = true;
			break;
		}
		body.push(entry.text);
		used += utf8Bytes(entry.text) + 1;
		if (entry.counts) left--;
	}
	if (!cutShort && dropped > 0) body.push(more(dropped));
	return [...body, ...tail].join("\n");
}

/** Peer-written text for a label that puts the quotes itself: `quoteData` without them. */
const quotedInside = (value: string, max = 80) => quoteData(value, max).slice(1, -1);

function noticeItems(lines: readonly NoticeLine[]) {
	const ids = [...new Set(lines.flatMap((line) => [line.itemId, line.otherItemId]))];
	return new Map(
		ids.length
			? db
					.select({
						id: teamWorkItems.id,
						title: teamWorkItems.title,
						branch: teamWorkItems.branchName,
						worker: teamWorkItems.workerNarratorId,
					})
					.from(teamWorkItems)
					.where(inArray(teamWorkItems.id, ids))
					.limit(ids.length)
					.all()
					.map((row) => [row.id, row])
			: [],
	);
}

/**
 * The notice text for one coordinator, at most {@link NOTICE_MAX_BYTES}: the overlaps with other
 * teams' items, then those between two of its own items (P6b).
 */
export async function renderOverlapNotice(
	teamId: string,
	lines: NoticeLine[],
	locale: Locale,
	dropped = 0,
): Promise<string> {
	const t = getTeamOverlapLabels(locale);
	const own = getTeamAwarenessLabels(locale);
	const items = noticeItems(lines);
	const title = (id: string) => items.get(id)?.title ?? id;
	const cross = lines.filter((line) => line.otherTeamId !== teamId);
	const same = lines.filter((line) => line.otherTeamId === teamId);
	const named = await namedTeamsFor(
		teamId,
		cross.map((line) => line.otherTeamId),
	);
	const entries: Array<{ text: string; counts: boolean }> = [];
	if (cross.length > 0) {
		entries.push({ text: t.noticeHeading, counts: false });
		entries.push({ text: own.dataNote, counts: false });
	}
	for (const line of cross) {
		const other = named.get(line.otherTeamId);
		entries.push({
			// These labels put the quotes; the text inside them is escaped like `quoteData`'s.
			text: t.noticeLine(
				quotedInside(title(line.itemId)),
				other ? quotedInside(other.title, 60) : null,
				other ? quotedInside(items.get(line.otherItemId)?.title ?? "") : null,
				line.paths.map(samplePath).join(t.separator),
			),
			counts: true,
		});
	}
	if (same.length > 0) entries.push({ text: own.teamHeading, counts: false });
	for (const line of same)
		entries.push({
			text: own.teamLine(
				title(line.itemId),
				title(line.otherItemId),
				line.paths.map(samplePath).join(own.separator),
			),
			counts: true,
		});
	// Whether a worker is told, the way the delivery decides it: a worker the pair queued (one of
	// two distinct ones) that is not archived, in an active team. At most 2 reads per worker.
	const eligible = new Map<string, boolean>();
	const told = (worker: string) => {
		let active = eligible.get(worker);
		if (active === undefined) {
			active = workerNoticeState(worker, teamId).active;
			eligible.set(worker, active);
		}
		return active;
	};
	const workersTold = same.some((line) => (line.workers ?? []).some(told));
	const tail = [
		...(cross.length > 0 ? [t.noticeAdvice] : []),
		...(same.length > 0 ? [own.teamAdvice(workersTold)] : []),
	];
	return fitNotice(entries, tail, (count) => own.moreOverlaps(count, true), dropped);
}

/**
 * The notice text for one worker (P6b), at most {@link NOTICE_MAX_BYTES}: each overlap of its
 * item with another, the other item's worker named for Send when it is in the same team.
 */
export async function renderWorkerOverlapNotice(
	workerId: string,
	teamId: string,
	lines: NoticeLine[],
	locale: Locale,
	dropped = 0,
): Promise<string> {
	const t = getTeamAwarenessLabels(locale);
	const items = noticeItems(lines);
	const named = await namedTeamsFor(
		teamId,
		lines.map((line) => line.otherTeamId),
	);
	// Point the worker at whom its Send reaches: the other worker, else its coordinator.
	const { sendReaches, workerAgents } = await import("./team-work-briefing");
	const workers = await workerAgents(
		teamId,
		lines.flatMap((line) => {
			const worker = items.get(line.otherItemId)?.worker;
			return line.otherTeamId === teamId && worker && worker !== workerId ? [worker] : [];
		}),
		(id) => sendReaches(workerId, id),
	);
	const parentReachable = await sendReaches(workerId, teamId);
	const entries: Array<{ text: string; counts: boolean }> = [
		{ text: t.workerHeading, counts: false },
	];
	for (const line of lines) {
		const other = items.get(line.otherItemId);
		const branch = other?.branch ?? null;
		const title = other?.title ?? "";
		const team = named.get(line.otherTeamId);
		entries.push({
			text: t.workerLine(
				items.get(line.itemId)?.title ?? line.itemId,
				line.otherTeamId === teamId
					? {
							kind: "mine",
							title,
							branch,
							worker: other?.worker ? (workers.get(other.worker) ?? null) : null,
							hadWorker: Boolean(other?.worker),
						}
					: team
						? { kind: "other", team: team.title, title, branch }
						: { kind: "hidden" },
				line.paths.map(samplePath).join(t.separator),
			),
			counts: true,
		});
	}
	return fitNotice(
		entries,
		[t.workerAdvice(parentReachable)],
		(count) => t.moreOverlaps(count, false),
		dropped,
	);
}

async function defaultNotify(input: OverlapNoticeInput): Promise<void> {
	const { deliverInjection } = await import("../narrator-injection");
	await deliverInjection(input.narratorId, {
		content: input.text,
		source: "team_overlap",
		body: { kind: "prose", text: input.text },
		role: "sys",
		schedule: input.wake ? "wakeIfIdle" : "none",
		locale: input.locale,
	});
}

/**
 * Tell each recipient its queued new overlaps, at most once per notice interval. A coordinator is
 * woken (when idle and not stopped by a person) only for an overlap with another team; a worker
 * never is: the row waits for its next request.
 */
export async function flushNotices(): Promise<number> {
	let sent = 0;
	const now = job.clock.now();
	// Forget whom the interval no longer holds back: the map would otherwise keep every worker.
	for (const [narratorId, last] of job.lastNoticeAt)
		if (now - last >= TEAM_OVERLAP_NOTICE_INTERVAL_MS) job.lastNoticeAt.delete(narratorId);
	for (const narratorId of [...job.queuedNotices.keys()].sort()) {
		const last = job.lastNoticeAt.get(narratorId);
		if (last !== undefined && now - last < TEAM_OVERLAP_NOTICE_INTERVAL_MS) continue;
		const queued = job.queuedNotices.get(narratorId);
		job.queuedNotices.delete(narratorId);
		if (!queued || queued.lines.length === 0) continue;
		const { recipient, teamId, lines, dropped, hasCross } = queued;
		const coordinator = recipient === "coordinator";
		const state = coordinator
			? coordinatorNoticeState(teamId)
			: { ...workerNoticeState(narratorId, teamId), wake: false };
		if (!state.active) continue;
		job.lastNoticeAt.set(narratorId, now);
		try {
			const locale = await narratorLocaleOf(narratorId, teamId);
			await (job.notify ?? defaultNotify)({
				narratorId,
				recipient,
				teamId,
				text: coordinator
					? await renderOverlapNotice(teamId, lines, locale, dropped)
					: await renderWorkerOverlapNotice(narratorId, teamId, lines, locale, dropped),
				locale,
				// Every pair queued counts, kept or dropped.
				wake: state.wake && hasCross,
			});
			sent++;
		} catch (error) {
			logger.warn("Team overlap notice failed", { narratorId, error: String(error) });
		}
	}
	return sent;
}

// ─────────────────────────────────────────────────────────────────────────────
// Reading: "who is changing what" for a person
// ─────────────────────────────────────────────────────────────────────────────

export async function teamAccessFor(
	teamIds: readonly string[],
	principal: NarratorPrincipal,
): Promise<Map<string, { access: TeamOverlapAccess; name: string }>> {
	const ids = [...new Set(teamIds)];
	if (ids.length === 0) return new Map();
	const rows = db
		.select({
			id: narrators.id,
			ownerUserId: narrators.ownerUserId,
			visibility: narrators.visibility,
			writeAudience: narrators.writeAudience,
			type: narrators.type,
			aclRootNarratorId: narrators.aclRootNarratorId,
			contextProjectId: narrators.contextProjectId,
			title: narrators.title,
		})
		.from(narrators)
		.where(inArray(narrators.id, ids))
		.all();
	const result = new Map<string, { access: TeamOverlapAccess; name: string }>();
	for (const row of rows) {
		const access: TeamOverlapAccess = (await canWriteNarrator(row, principal))
			? "member"
			: (await canReadNarrator(row, principal))
				? "reader"
				: "hidden";
		result.set(row.id, { access, name: row.title ?? "" });
	}
	return result;
}

function itemRef(
	item: LiveItem,
	team: { access: TeamOverlapAccess; name: string } | undefined,
): TeamOverlapItemRef {
	const access = team?.access ?? "hidden";
	if (access === "hidden") return { access };
	const base = { access, teamId: item.teamId, teamName: team?.name ?? "", title: item.title };
	return access === "member"
		? {
				...base,
				id: item.id,
				state: item.state,
				branch: item.branch,
			}
		: base;
}

/** Sort key of a ref: members' items first, then readers', then hidden; by team and title. */
const refOrder = (ref: TeamOverlapItemRef) =>
	`${ref.access === "member" ? 0 : ref.access === "reader" ? 1 : 2}\u0000${ref.teamName ?? ""}\u0000${ref.title ?? ""}\u0000${ref.id ?? ""}`;

/**
 * "Who is changing what" in a project, as this person may see it, plus the exclusive paths (their
 * holders: `GET …/path-locks`). Never builds on the request: the last index is shown (marked stale while a rebuild
 * runs in the background). Bounded: one `IN` read of the index's items (≤ 100), one of their
 * teams. Items of teams the person cannot read are neither shown nor counted.
 */
export async function readProjectOverlaps(
	projectId: string,
	principal: NarratorPrincipal,
): Promise<TeamOverlapResponse> {
	assertSqlite();
	const { index, stale } = peekProjectOverlaps(projectId);
	const live = index ? liveItemsOf(index) : new Map<string, LiveItem>();
	const teams = await teamAccessFor(
		[...live.values()].map((item) => item.teamId),
		principal,
	);
	const visible: TeamOverlapEntry[] = [];
	for (const entry of index ? liveEntries(index, live) : []) {
		const refs = entry.items.map((id) => {
			const item = live.get(id) as LiveItem;
			return itemRef(item, teams.get(item.teamId));
		});
		if (refs.every((ref) => ref.access === "hidden")) continue;
		refs.sort((a, b) => (refOrder(a) < refOrder(b) ? -1 : refOrder(a) > refOrder(b) ? 1 : 0));
		visible.push({ path: entry.path, kind: entry.kind, items: refs });
	}
	return {
		computedAt: index?.computedAt ?? null,
		stale,
		activeItems: [...live.values()].filter(
			(item) => (teams.get(item.teamId)?.access ?? "hidden") !== "hidden",
		).length,
		activeItemsCapped: index?.capped ?? false,
		entries: visible.slice(0, TEAM_OVERLAP_LIST_LIMIT),
		moreEntries: Math.max(0, visible.length - TEAM_OVERLAP_LIST_LIMIT),
		exclusivePaths: projectExclusivePaths(projectId),
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Reading: the team status section of one coordinator
// ─────────────────────────────────────────────────────────────────────────────

export interface TeamOverlapStatusLine {
	path: string;
	kind: "file" | "dir";
	/** This team's item titles, sorted. */
	mine: string[];
	/** Other teams' items: team name and title, or null for both when not shown. */
	others: Array<{ team: string | null; title: string | null }>;
}

export interface TeamOverlapStatus {
	lines: TeamOverlapStatusLine[];
	/** All overlaps involving this team (lines may be fewer). */
	total: number;
	/** This team's ready items whose branch no longer contains the head recorded at ready. */
	rewound: string[];
}

/** The status section of one team: its overlaps (at most `limit`). */
export async function teamOverlapStatus(
	teamId: string,
	projectId: string,
	limit: number,
): Promise<TeamOverlapStatus> {
	const index = await ensureProjectOverlaps(projectId);
	const live = liveItemsOf(index);
	const entries = liveEntries(index, live).filter((entry) =>
		entry.items.some((id) => live.get(id)?.teamId === teamId),
	);
	const named = await namedTeamsFor(
		teamId,
		[...live.values()].map((item) => item.teamId),
	);
	const lines = entries.slice(0, limit).map((entry) => {
		const mine: string[] = [];
		const others: Array<{ team: string | null; title: string | null }> = [];
		for (const id of entry.items) {
			const item = live.get(id) as LiveItem;
			if (item.teamId === teamId) mine.push(oneLine(item.title));
			else {
				const other = named.get(item.teamId);
				others.push(
					other
						? { team: oneLine(other.title, 60), title: oneLine(item.title) }
						: { team: null, title: null },
				);
			}
		}
		mine.sort();
		others.sort((a, b) => {
			const ka = `${a.team === null ? 1 : 0}${a.team ?? ""}\u0000${a.title ?? ""}`;
			const kb = `${b.team === null ? 1 : 0}${b.team ?? ""}\u0000${b.title ?? ""}`;
			return ka < kb ? -1 : ka > kb ? 1 : 0;
		});
		return { path: samplePath(entry.path), kind: entry.kind, mine, others };
	});
	const rewound = [...live.values()]
		.filter(
			(item) => item.teamId === teamId && item.state === "ready" && job.readyRewound.has(item.id),
		)
		.map((item) => oneLine(item.title))
		.sort()
		.slice(0, limit);
	return { lines, total: entries.length, rewound };
}
