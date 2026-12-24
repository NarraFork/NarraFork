/**
 * The work item lifecycle of a project team (docs/PROJECT_TEAMS-PLAN.md §二.4, §二.9, §二.14; P3).
 *
 * A work item is one branch and one worktree. Its worktree is made through the existing creation
 * path (`NarratorWorktreeService.prepare` + `create`, under the coordinator's workspace) and
 * removed only through the existing removal channel (`planRemoval` + `remove`, PR #493) — this
 * module never runs `git worktree` itself and never deletes a branch. The item row records the
 * worktree resource, so cleanup deletes only what a record names.
 *
 * Every state change, review verdict, cleanup and check-in appends one `team_work_events` row
 * naming its person or agent. Each statement is a primary-key or index lookup bounded by a
 * LIMIT. The server only reads git in a worktree, through the hardened `team-git.ts` (no hooks
 * of any kind, fsmonitor, external diff, filter programs or index writes; read bounds of
 * `gitService`); bringing the base into a branch is the worker's job. Merging a ready item back
 * into its base is the agents' (git / gh), recorded here with `work.merged` (`reportMerged`) or
 * found by the ancestry pass (`team-overlap.ts`).
 *
 * SQLite only, like the rest of the team surface.
 */

import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import type {
	WorktreeRemovalConfirmedLoss,
	WorktreeRemovalPlan,
	WorktreeRemovalResult,
} from "@shared/narrator-worktrees";
import {
	pendingDependencies,
	TEAM_BRIEF_MAX_BYTES,
	TEAM_CHECKIN_MAX_MINUTES,
	TEAM_CHECKIN_MIN_MINUTES,
	TEAM_DEFAULT_WORK_KIND,
	TEAM_EVENT_DETAIL_MAX_BYTES,
	TEAM_ISOLATED_WORK_KIND,
	TEAM_REVIEW_SUMMARY_MAX_LENGTH,
	TEAM_WORK_ITEM_FINISHED_STATES,
	TEAM_WORK_LIST_LIMIT,
	TEAM_WORK_TITLE_MAX_LENGTH,
	type TeamEventKind,
	type TeamOverlapEventKind,
	type TeamReviewVerdict,
	type TeamWorkDependencyRef,
	type TeamWorkDiffStat,
	type TeamWorkEventKind,
	type TeamWorkItemState,
} from "@shared/project-teams";
import {
	and,
	asc,
	desc,
	eq,
	gte,
	inArray,
	isNotNull,
	isNull,
	like,
	lt,
	notInArray,
} from "drizzle-orm";
import { activeDatabaseBackend, db } from "../../db";
import {
	narrators,
	narratorWorktreeResources,
	projects,
	projectTeams,
	teamWorkEvents,
	teamWorkItems,
} from "../../db/schema";
import type { WorktreeRemovalAuthorization } from "../../lib/agent/types";
import { AppError, NotFoundError, ValidationError } from "../../lib/errors";
import { eventBus } from "../../lib/event-bus";
import { hotSafe } from "../../lib/hot-safe";
import { generateId } from "../../lib/id";
import { logger } from "../../lib/logger";
import {
	caseInsensitiveFileNames,
	localPathIdentityKey,
	normalizeRealpathResult,
} from "../../lib/platform-path";
import type { NarratorPrincipal } from "../narrator-acl";
import type { WorktreeRemovalAuthority } from "../narrator-worktree-service";
import { agentRemovalRefusal } from "../worktree-removal-decision";
import { automaticRemovalEligible } from "../worktree-removal-plan";
import { type BranchNumstat, checkedOutBranch, type TeamGit, teamGit } from "./team-git";
import { checkKnowledge, type KnowledgeStaleDetails } from "./team-knowledge";
import { invalidateProjectOverlaps, readChangedPaths, storeChangedPaths } from "./team-overlap";
import { releasePathLocksOfFinishedWork } from "./team-path-locks";
import {
	assertStartNotReplaced,
	baseBranchOf,
	compareRefFor,
	itemMergeRef,
	type OriginAhead,
	originAheadOf,
	teamBaseStartPoint,
} from "./team-work-start";
import {
	assertItemBaseResolves,
	isUnfinished,
	itemBaseRef,
	itemsStackedOn,
	ownBaseStartPoint,
	parseItemBase,
	type StackedItem,
	type StackedOnItem,
	stackingDependencyOf,
	workItemOnBranch,
} from "./work-item-base";
import {
	checkDependencies,
	confirmUnblocks,
	deliverUnblockedNotes,
	normalizeDependencyIds,
	readDependencies,
	type UnblockCandidate,
	unblockCandidates,
	writeDependencies,
} from "./work-item-dependencies";

type WorkItemRow = typeof teamWorkItems.$inferSelect;
type Executor = Pick<typeof db, "insert" | "select" | "update" | "delete">;

/** Who changed something: a person (user id), an agent (narrator id) or the system. */
export interface WorkActor {
	kind: "person" | "agent" | "system";
	id: string | null;
}

/** How long one check-in event is looked back for at startup (the longest delay). */
const CHECKIN_LOOKBACK_MS = TEAM_CHECKIN_MAX_MINUTES * 60_000;
/** Retries of an isolated item's cleanup while its subagent's run is still unwinding. */
const SETTLE_RETRY_DELAYS_MS = [250, 1000, 3000, 10_000] as const;
const SETTLE_BLOCKERS_TO_RETRY = new Set([
	"WORKTREE_REMOVAL_DEPENDENT_RUNNING",
	"WORKTREE_REMOVAL_BUSY",
]);

const utf8Bytes = (value: string) => Buffer.byteLength(value, "utf8");

// ── Ports ───────────────────────────────────────────────────────────────────

/**
 * The worktree side effects of a work item, each through the existing worktree service. The
 * production adapter (`work-item-ports.ts`) binds them to the coordinator's workspace; tests
 * replace them.
 */
export interface WorkItemWorktreePorts {
	/** Create a new branch and its worktree; returns the created checkout's path. */
	createWorktree(input: {
		coordinatorId: string;
		principal: NarratorPrincipal;
		requestId: string;
		branchName: string;
		baseRef: string;
		signal: AbortSignal;
	}): Promise<{ path: string }>;
	/** The removal channel's read-only plan for one path. */
	planRemoval(input: {
		coordinatorId: string;
		principal: NarratorPrincipal;
		path: string;
		/** Only the isolated run being settled may exempt its own unfinished item. */
		settlingItemId?: string;
		signal: AbortSignal;
	}): Promise<WorktreeRemovalPlan>;
	/** The removal channel's destructive step; never deletes a branch. */
	removeWorktree(input: {
		coordinatorId: string;
		principal: NarratorPrincipal;
		path: string;
		expectedRevision: number;
		authority: WorktreeRemovalAuthority;
		force?: boolean;
		confirmedLoss?: ConfirmedLoss;
		signal: AbortSignal;
	}): Promise<WorktreeRemovalResult>;
	/** The principal an automatic cleanup acts as (the person who started the item). */
	principalOf(userId: string): Promise<NarratorPrincipal>;
}

/** The loss a person confirmed for a forced removal, copied exactly from a refusal. */
export type ConfirmedLoss = Required<WorktreeRemovalConfirmedLoss>;

let portsOverride: WorkItemWorktreePorts | null = null;

/** Replace the ports (tests). Null restores production. Returns the previous override. */
export function setWorkItemPortsForTests(
	next: WorkItemWorktreePorts | null,
): WorkItemWorktreePorts | null {
	const previous = portsOverride;
	portsOverride = next;
	return previous;
}

async function ports(): Promise<WorkItemWorktreePorts> {
	if (portsOverride) return portsOverride;
	return (await import("./work-item-ports")).productionWorkItemPorts;
}

// ── Records ─────────────────────────────────────────────────────────────────

function assertSqlite(): void {
	if (activeDatabaseBackend !== "sqlite")
		throw new AppError("Teams are available on SQLite only", 503, "TEAMS_BACKEND_UNAVAILABLE");
}

/** Append one event. Synchronous so it can share the caller's transaction. */
export function recordWorkEvent(
	executor: Pick<typeof db, "insert">,
	event: {
		teamId: string;
		workItemId: string | null;
		kind: TeamWorkEventKind | TeamEventKind | TeamOverlapEventKind;
		actor: WorkActor;
		detail?: Record<string, unknown> | null;
		at?: string;
	},
): string {
	const id = generateId();
	const detail = event.detail ?? null;
	const detailJson =
		detail === null
			? null
			: utf8Bytes(JSON.stringify(detail)) <= TEAM_EVENT_DETAIL_MAX_BYTES
				? detail
				: { truncated: true };
	executor
		.insert(teamWorkEvents)
		.values({
			id,
			teamId: event.teamId,
			workItemId: event.workItemId,
			kind: event.kind,
			actorKind: event.actor.kind,
			actorId: event.actor.id,
			detailJson,
			createdAt: event.at ?? new Date().toISOString(),
		})
		.run();
	return id;
}

interface TeamRecord {
	teamId: string;
	projectId: string;
	baseBranch: string;
	status: string;
	brief: string;
}

/** The team a coordinator leads, or a 404-style error for any other session. */
export function requireCoordinatedTeam(coordinatorId: string): TeamRecord {
	assertSqlite();
	const row = db
		.select({
			teamId: projectTeams.narratorId,
			projectId: projectTeams.projectId,
			baseBranch: projectTeams.baseBranch,
			status: projectTeams.status,
			brief: projectTeams.brief,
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

function requireActiveTeam(coordinatorId: string): TeamRecord {
	const team = requireCoordinatedTeam(coordinatorId);
	if (team.status === "archived")
		throw new AppError("This team is archived; nothing can change", 409, "TEAM_ARCHIVED");
	return team;
}

/** A work item of this team, or NotFound (another team's item is not found either). */
export function requireWorkItem(teamId: string, itemId: string): WorkItemRow {
	const row = db
		.select()
		.from(teamWorkItems)
		.where(and(eq(teamWorkItems.id, itemId), eq(teamWorkItems.teamId, teamId)))
		.limit(1)
		.get();
	if (!row) throw new NotFoundError("Work item", itemId);
	return row;
}

function isFinished(state: TeamWorkItemState): boolean {
	return TEAM_WORK_ITEM_FINISHED_STATES.includes(state);
}

function requireLive(item: WorkItemRow): void {
	if (isFinished(item.state))
		throw new AppError(
			`Work item ${item.id} is ${item.state}; it cannot change any more`,
			409,
			"TEAM_WORK_ITEM_FINISHED",
		);
}

/**
 * A review round or readiness needs an item a worker started: a queued item, or one with no
 * worker, never went through the start (`attachWorker`, which checks its dependencies, D), and a
 * review would otherwise move it out of the queue past that check (409 `TEAM_WORK_ITEM_NOT_STARTED`).
 */
function requireStarted(item: WorkItemRow, action: "review" | "ready"): void {
	if (item.state !== "queued" && item.workerNarratorId) return;
	throw new AppError(
		`Work item ${item.id} has not started (${item.state === "queued" ? "it is queued" : "no worker is attached"}); ` +
			`start it with Agent({ workdir }) before ${action === "review" ? "recording a review" : "marking it ready"}`,
		409,
		"TEAM_WORK_ITEM_NOT_STARTED",
	);
}

/** The recorded worktree path of an item, or null when none is recorded. */
export function worktreePathOf(item: Pick<WorkItemRow, "worktreeResourceId">): string | null {
	if (!item.worktreeResourceId) return null;
	const row = db
		.select({ path: narratorWorktreeResources.worktreePath })
		.from(narratorWorktreeResources)
		.where(eq(narratorWorktreeResources.id, item.worktreeResourceId))
		.limit(1)
		.get();
	return row?.path ?? null;
}

function requireWorktree(item: WorkItemRow): string {
	const path = worktreePathOf(item);
	if (!path)
		throw new AppError(
			`Work item ${item.id} has no recorded worktree`,
			409,
			"TEAM_WORK_ITEM_NO_WORKTREE",
		);
	return path;
}

/** Whether a team is active and its coordinator not archived, read inside a transaction. */
function teamStillActive(executor: Pick<typeof db, "select">, teamId: string): boolean {
	const row = executor
		.select({ status: projectTeams.status, coordinator: narrators.status })
		.from(projectTeams)
		.innerJoin(narrators, eq(narrators.id, projectTeams.narratorId))
		.where(eq(projectTeams.narratorId, teamId))
		.limit(1)
		.get();
	return row?.status === "active" && row.coordinator !== "archived";
}

/**
 * Move an item's state only if it is still what was read: concurrent changes lose cleanly. An
 * item that finishes (merged or cancelled) releases its worker's path locks unless the worker has
 * another open item (`releasePathLocksOfFinishedWork`, recorded as `lock.released`).
 */
function updateItem(
	executor: Executor,
	item: Pick<WorkItemRow, "id" | "teamId" | "workerNarratorId" | "state" | "updatedAt">,
	patch: Partial<typeof teamWorkItems.$inferInsert>,
	at: string,
): void {
	const finishing = patch.state !== undefined && isFinished(patch.state);
	const updated = executor
		.update(teamWorkItems)
		.set({ ...patch, updatedAt: at })
		.where(
			and(
				eq(teamWorkItems.id, item.id),
				eq(teamWorkItems.state, item.state),
				eq(teamWorkItems.updatedAt, item.updatedAt),
			),
		)
		.returning({ id: teamWorkItems.id })
		.all();
	if (updated.length !== 1)
		throw new AppError(
			`Work item ${item.id} changed meanwhile; read it again`,
			409,
			"TEAM_WORK_ITEM_CHANGED",
		);
	if (finishing)
		releasePathLocksOfFinishedWork(
			executor,
			{ id: item.id, teamId: item.teamId, workerNarratorId: item.workerNarratorId },
			at,
		);
}

// ── The item as the tool returns it ─────────────────────────────────────────

export interface WorkItemView {
	id: string;
	title: string;
	kind: string;
	state: TeamWorkItemState;
	branch: string | null;
	baseRef: string | null;
	worktree: string | null;
	headSha: string | null;
	worker: string | null;
	reviewRounds: number;
	lastReview: TeamReviewVerdict | null;
	/** D: the items this one waits for to merge (ids, oldest first). */
	dependsOn: string[];
	/**
	 * D: those of them still to merge (a cancelled one is not waited for). Information only: the
	 * item may start at any time.
	 */
	blockedBy: string[];
	/**
	 * The pull request the server opened for an open item before merging moved to the agents
	 * (`work.list` only; absent when there is none): finish it with gh.
	 */
	pullRequest?: { pr: number | null; url: string };
	/**
	 * The ref its worker merges to bring its base in (`work.list`, open items only), present only
	 * when it is not the base shown (`baseRef`, else the team's): an item started from
	 * `origin/<b>` before P3b is compared with, and merges, `origin/<b>` (fetch first).
	 */
	mergeFrom?: string;
}

/**
 * The item as the tool returns it. `dependencies` is its dependency list when the caller read it
 * for a whole page ({@link readDependencies}); otherwise it is read here (one indexed query).
 */
export function viewWorkItem(
	item: WorkItemRow,
	dependencies: readonly TeamWorkDependencyRef[] = readDependencies([item.id]).get(item.id) ?? [],
): WorkItemView {
	return {
		id: item.id,
		title: item.title,
		kind: item.kind,
		state: item.state,
		branch: item.branchName,
		baseRef: item.baseRef,
		worktree: worktreePathOf(item),
		headSha: item.headSha,
		worker: item.workerNarratorId,
		reviewRounds: item.reviewRounds,
		lastReview: item.lastReview,
		dependsOn: dependencies.map((dependency) => dependency.id),
		blockedBy: pendingDependencies(dependencies).map((dependency) => dependency.id),
	};
}

/** The team's work items, open ones first (by creation), at most {@link TEAM_WORK_LIST_LIMIT}. */
export function listWorkItems(coordinatorId: string): {
	items: WorkItemView[];
	more: boolean;
} {
	const team = requireCoordinatedTeam(coordinatorId);
	const finished = [...TEAM_WORK_ITEM_FINISHED_STATES];
	const open = db
		.select()
		.from(teamWorkItems)
		.where(and(eq(teamWorkItems.teamId, team.teamId), notInArray(teamWorkItems.state, finished)))
		.orderBy(asc(teamWorkItems.createdAt), asc(teamWorkItems.id))
		.limit(TEAM_WORK_LIST_LIMIT + 1)
		.all();
	const room = TEAM_WORK_LIST_LIMIT - Math.min(open.length, TEAM_WORK_LIST_LIMIT);
	const done =
		room > 0
			? db
					.select()
					.from(teamWorkItems)
					.where(and(eq(teamWorkItems.teamId, team.teamId), inArray(teamWorkItems.state, finished)))
					.orderBy(desc(teamWorkItems.updatedAt), desc(teamWorkItems.id))
					.limit(room + 1)
					.all()
			: [];
	const rows = [...open.slice(0, TEAM_WORK_LIST_LIMIT), ...done.slice(0, room)];
	const dependencies = readDependencies(rows.map((row) => row.id));
	const pullRequests = latestPullRequestLinks(
		open.slice(0, TEAM_WORK_LIST_LIMIT).map((row) => row.id),
	);
	return {
		items: rows.map((row, index) => {
			const view: WorkItemView = viewWorkItem(row, dependencies.get(row.id) ?? []);
			const pullRequest = pullRequests.get(row.id);
			if (pullRequest) view.pullRequest = pullRequest;
			// Open items only (at most the page): one indexed event read each for a local base.
			if (index < Math.min(open.length, TEAM_WORK_LIST_LIMIT)) {
				const shown = row.baseRef ?? team.baseBranch;
				const mergeFrom = itemMergeRef(row.id, shown);
				if (mergeFrom !== shown) view.mergeFrom = mergeFrom;
			}
			return view;
		}),
		more: open.length > TEAM_WORK_LIST_LIMIT || done.length > room,
	};
}

// ── Create ──────────────────────────────────────────────────────────────────

/** Longest slug part of a work item branch (before `-<8 hex>`). */
const WORK_BRANCH_SLUG_MAX = 40;

/**
 * The ASCII words of `text`, lower-case and joined by `-`, at most 40 characters; "" when it has
 * none. Accents are dropped (`Résumé` → `resume`) and full-width letters folded (`ＡＰＩ` → `api`);
 * no other script is transliterated.
 */
export function workBranchSlug(text: string): string {
	return text
		.normalize("NFKD")
		.replace(/\p{M}+/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, WORK_BRANCH_SLUG_MAX)
		.replace(/-+$/g, "");
}

/**
 * A branch name for an item: `team/<slug>-<8 hex of the item id>`.
 *
 * The slug is ASCII on purpose, so the name passes every branch check the app has: the
 * ASCII-only `gitBranchName` (shared/project-team-draft.ts) that a team's base branch goes
 * through, the worktree service's ref checks and `git check-ref-format`, and shells and
 * file systems that handle non-ASCII refs badly. A title in a script without ASCII words (a
 * Chinese title) has no slug of its own, so the coordinator's `branchHint` — a few English
 * words it chose — names the branch first; without either the slug is `work`. The hash keeps
 * names unique whatever the slug.
 */
export function workItemBranchName(itemId: string, title: string, branchHint?: string): string {
	const slug = workBranchSlug(branchHint ?? "") || workBranchSlug(title) || "work";
	return `team/${slug}-${createHash("sha256").update(itemId).digest("hex").slice(0, 8)}`;
}

export interface CreateWorkItemInput {
	coordinatorId: string;
	title: string;
	/** A few English words for the branch, when the title has no ASCII words of its own. */
	branchHint?: string;
	/** `isolated` for `Agent({ isolation: "worktree" })`; default kind otherwise. */
	kind?: string;
	/** D: ids of items of the same team this one waits for to merge before it may start. */
	dependsOn?: readonly string[];
	/**
	 * P3a: the ref the item starts from and merges back into, instead of the team's base: a branch,
	 * `origin/<b>`, or another work item's branch (then prefilled into `dependsOn` while unfinished).
	 */
	base?: string;
	/** Who asked: the coordinator agent (its id) — the person behind its turn is `principal`. */
	actor: WorkActor;
	principal: NarratorPrincipal;
	signal: AbortSignal;
}

/**
 * Where a new item's branch started: its base as given, the commit the base named then, and that
 * commit's committer time (null when unreadable), so the coordinator can notice an old start.
 */
export interface WorkItemStart {
	from: string;
	commit: string;
	committedAt: string | null;
	/**
	 * Origin's branch, when the item started from the local branch `<b>` and `origin/<b>` is
	 * ahead of it (a local base moves only when someone updates it): a hint, never checked when
	 * stacked on another item's branch, left out when the check fails.
	 */
	originAhead?: OriginAhead;
}

/** The worktree creation request of an item: also how its resource row names it. */
function workItemRequestId(itemId: string): string {
	return `team-${itemId}`;
}

/** An item's worktree resource row: its id and the path as the registry recorded it. */
interface RecordedWorktree {
	id: string;
	path: string;
}

/**
 * The resource row the worktree registry wrote for an item's creation request. Found by the
 * request (owner, device and request id) first, so a path the creation reported in another
 * spelling than the one registered (Git's `D:/a/b` against the native `D:\a\b` on Windows, a
 * trailing separator) cannot lose it; the path as reported is the fallback.
 */
function recordedWorktree(teamId: string, itemId: string, path: string): RecordedWorktree | null {
	const columns = {
		id: narratorWorktreeResources.id,
		path: narratorWorktreeResources.worktreePath,
	};
	const local = eq(narratorWorktreeResources.deviceId, "local");
	return (
		db
			.select(columns)
			.from(narratorWorktreeResources)
			.where(
				and(
					local,
					eq(narratorWorktreeResources.ownerNarratorId, teamId),
					eq(narratorWorktreeResources.createRequestId, workItemRequestId(itemId)),
				),
			)
			.limit(1)
			.get() ??
		db
			.select(columns)
			.from(narratorWorktreeResources)
			.where(and(local, eq(narratorWorktreeResources.worktreePath, path)))
			.limit(1)
			.get() ??
		null
	);
}

/** Most unrecorded team worktrees looked at when a new item could take one over. */
const ORPHAN_WORKTREE_SCAN_MAX = 20;
/**
 * How long a worktree must have been ready before a new item may take it over: a creation that
 * finished a moment ago is still recording its own item.
 */
const ORPHAN_WORKTREE_MIN_AGE_MS = 60_000;

interface OrphanWorktree {
	itemId: string;
	branchName: string;
	resource: RecordedWorktree;
}

/**
 * A worktree an earlier `work.create` of this team made for the same title (and branch hint) but
 * never attached to an item, and that is exactly what a creation would make now: ready, made by an
 * item creation request whose item does not exist, ready for a minute at least (not a creation
 * still recording its item), with the branch that request named (the same title gives the same
 * branch for that item id) checked out at `startCommit` itself and nothing uncommitted. Taking it
 * over then differs from a fresh creation only in the item id, which it keeps so the branch name
 * stays true. Null when there is none.
 */
async function orphanWorktreeFor(
	teamId: string,
	title: string,
	branchHint: string | undefined,
	startCommit: string,
): Promise<OrphanWorktree | null> {
	const rows = db
		.select({
			id: narratorWorktreeResources.id,
			path: narratorWorktreeResources.worktreePath,
			requestId: narratorWorktreeResources.createRequestId,
		})
		.from(narratorWorktreeResources)
		.leftJoin(teamWorkItems, eq(teamWorkItems.worktreeResourceId, narratorWorktreeResources.id))
		.where(
			and(
				eq(narratorWorktreeResources.ownerNarratorId, teamId),
				eq(narratorWorktreeResources.deviceId, "local"),
				eq(narratorWorktreeResources.state, "ready"),
				lt(
					narratorWorktreeResources.updatedAt,
					new Date(Date.now() - ORPHAN_WORKTREE_MIN_AGE_MS).toISOString(),
				),
				like(narratorWorktreeResources.createRequestId, "team-%"),
				isNull(teamWorkItems.id),
			),
		)
		.orderBy(desc(narratorWorktreeResources.createdAt), desc(narratorWorktreeResources.id))
		.limit(ORPHAN_WORKTREE_SCAN_MAX)
		.all();
	for (const row of rows) {
		const itemId = row.requestId.slice("team-".length);
		if (!itemId || workItemRequestId(itemId) !== row.requestId) continue;
		const taken = db
			.select({ id: teamWorkItems.id })
			.from(teamWorkItems)
			.where(eq(teamWorkItems.id, itemId))
			.limit(1)
			.get();
		if (taken) continue;
		const branchName = workItemBranchName(itemId, title, branchHint);
		const git = teamGit(row.path);
		// Exactly what a new creation would make now: that branch checked out (not another branch
		// or a detached HEAD at the same commit), at the start commit itself, nothing uncommitted.
		const [checkedOut, head, tip] = await Promise.all([
			checkedOutBranch(row.path).catch(() => null),
			git.resolveCommit("HEAD").catch(() => null),
			git.resolveCommit(`refs/heads/${branchName}`).catch(() => null),
		]);
		if (checkedOut !== branchName || !head || head !== tip || head !== startCommit) continue;
		const changes = await git.uncommittedChanges().catch(() => null);
		if (!changes || changes.count !== 0) continue;
		return { itemId, branchName, resource: { id: row.id, path: row.path } };
	}
	return null;
}

/**
 * Create a work item: its branch (from the commit the team's base branch, or the item's own
 * `base`, names now; never fetched) and worktree through the existing creation path, then the row
 * and its event. The worktree is made first: if the row could not be written afterwards, the
 * worktree is still recorded by the worktree registry, and a later creation with the same title
 * (and branch hint) from the same base takes it over instead of making another
 * (`orphanWorktreeFor`).
 */
export async function createWorkItem(
	input: CreateWorkItemInput,
): Promise<WorkItemRow & { start: WorkItemStart }> {
	const team = requireActiveTeam(input.coordinatorId);
	const title = input.title.trim();
	if (!title) throw new ValidationError("A work item needs a title");
	if (title.length > TEAM_WORK_TITLE_MAX_LENGTH)
		throw new ValidationError(
			`A work item title is at most ${TEAM_WORK_TITLE_MAX_LENGTH} characters`,
		);
	let id = generateId();
	let branchName = workItemBranchName(id, title, input.branchHint);
	const kind = input.kind ?? TEAM_DEFAULT_WORK_KIND;
	// D: checked before anything is made, so a refused set leaves no worktree behind.
	let dependsOn = normalizeDependencyIds(input.dependsOn ?? []);
	if (dependsOn.length > 0 && kind === TEAM_ISOLATED_WORK_KIND)
		throw new ValidationError("An isolated work item starts at once; it cannot wait for others");
	// P3a: the item's own base (a branch, checked to exist before anything is made). The team's
	// base given again is the team's.
	const base = input.base === undefined ? team.baseBranch : parseItemBase(input.base);
	const ownBase = base !== team.baseBranch;
	const stackedOn = ownBase ? workItemOnBranch(team.teamId, base) : null;
	// Stacked on an unfinished item: its dependency, marked as the stacking's. An isolated item
	// waits for nothing, so it gets none (its stacked-on item's merge still lists it).
	let autoDependency: string | undefined;
	if (
		stackedOn &&
		isUnfinished(stackedOn.state) &&
		kind !== TEAM_ISOLATED_WORK_KIND &&
		!dependsOn.includes(stackedOn.id)
	) {
		dependsOn = normalizeDependencyIds([...dependsOn, stackedOn.id]);
		autoDependency = stackedOn.id;
	}
	checkDependencies(db, team.teamId, null, dependsOn);
	// From the commit the base names now (a local branch as it is, origin/<b> as last fetched):
	// nothing is fetched, the coordinator fetches origin itself.
	const start = ownBase
		? await ownBaseStartPoint(team.projectId, base)
		: await teamBaseStartPoint(team.projectId, base);
	await assertStartNotReplaced(team.projectId, start);
	let resource: RecordedWorktree;
	// A worktree an earlier call made for this same title and start but could not record (an older
	// release compared Windows path spellings exactly) is taken over instead of making another one.
	const orphan = await orphanWorktreeFor(team.teamId, title, input.branchHint, start.commit);
	if (orphan) {
		id = orphan.itemId;
		branchName = orphan.branchName;
		resource = orphan.resource;
		logger.info("Team work item adopts an unrecorded worktree", {
			teamId: team.teamId,
			workItemId: id,
			branchName,
		});
	} else {
		const port = await ports();
		const created = await port.createWorktree({
			coordinatorId: team.teamId,
			principal: input.principal,
			requestId: workItemRequestId(id),
			branchName,
			// The commit itself: a remote-tracking ref would also set the branch's upstream.
			baseRef: start.commit,
			signal: input.signal,
		});
		const recorded = recordedWorktree(team.teamId, id, created.path);
		if (!recorded)
			throw new AppError(
				`The worktree at ${created.path} was created but has no resource record; it was not attached to a work item`,
				500,
				"TEAM_WORKTREE_UNRECORDED",
			);
		resource = recorded;
	}
	const head = await teamGit(resource.path)
		.resolveCommit("HEAD")
		.catch(() => null);
	const committedAt = await teamGit(resource.path)
		.commitTime(start.commit)
		.catch(() => null);
	const now = new Date().toISOString();
	db.transaction((tx) => {
		tx.insert(teamWorkItems)
			.values({
				id,
				teamId: team.teamId,
				projectId: team.projectId,
				title,
				kind,
				state: kind === TEAM_ISOLATED_WORK_KIND ? "in_progress" : "queued",
				branchName,
				baseRef: base,
				worktreeResourceId: resource.id,
				headSha: head,
				createdBy: input.principal.userId || null,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		recordWorkEvent(tx, {
			teamId: team.teamId,
			workItemId: id,
			kind: "work.created",
			actor: input.actor,
			detail: {
				title,
				kind,
				branch: branchName,
				baseRef: base,
				ownBase,
				...(stackedOn ? { stackedOn: stackedOn.id } : {}),
				startFrom: start.label,
				startCommit: start.commit,
				worktree: resource.path,
				...(orphan ? { adopted: true } : {}),
				head,
			},
			at: now,
		});
		if (dependsOn.length > 0)
			writeDependencies(tx, {
				teamId: team.teamId,
				itemId: id,
				// Again inside the transaction: a target may have been deleted, or an edge added
				// that would now close a cycle.
				refs: checkDependencies(tx, team.teamId, null, dependsOn),
				actor: input.actor,
				at: now,
				autoAdded: autoDependency,
			});
	});
	eventBus.emit({ type: "team:communication_changed", teamId: team.teamId });
	logger.info("Team work item created", { teamId: team.teamId, workItemId: id, branchName });
	const originAhead = stackedOn ? null : await originAheadOf(team.projectId, start);
	return {
		...requireWorkItem(team.teamId, id),
		start: {
			from: start.label,
			commit: start.commit,
			committedAt,
			...(originAhead ? { originAhead } : {}),
		},
	};
}

/**
 * Record the first-level subagent working on an item (the one an `Agent` call just created in
 * its worktree); a queued item starts. Attaching the same worker again changes nothing. Refused
 * when another worker is attached already (409 `TEAM_WORK_ITEM_CHANGED`: a concurrent call won;
 * the `Agent` call then fails and its subagent is archived before it runs, `subagent-runner.ts`).
 * Dependencies (D) are never checked: they are a reminder, not a gate.
 */
export function attachWorker(
	teamId: string,
	itemId: string,
	workerNarratorId: string,
	actor: WorkActor,
): void {
	const item = requireWorkItem(teamId, itemId);
	requireLive(item);
	if (item.workerNarratorId === workerNarratorId) return;
	if (item.workerNarratorId)
		throw new AppError(
			`Work item ${item.id} already has a worker (${item.workerNarratorId}); this agent was not attached`,
			409,
			"TEAM_WORK_ITEM_CHANGED",
		);
	const now = new Date().toISOString();
	db.transaction((tx) => {
		updateItem(
			tx,
			item,
			{
				workerNarratorId,
				...(item.state === "queued" ? { state: "in_progress" as const } : {}),
			},
			now,
		);
		recordWorkEvent(tx, {
			teamId,
			workItemId: item.id,
			kind: "work.started",
			actor,
			detail: { worker: workerNarratorId, from: item.state },
			at: now,
		});
	});
	// Outermost write committed: never publish a worker binding from recordWorkEvent's tx.
	eventBus.emit({ type: "team:communication_changed", teamId });
}

/** How long resolving an `Agent` workdir's real path may take before its spelling alone is used. */
const WORKDIR_REALPATH_TIMEOUT_MS = 2_000;
/** Most live items of a team compared by a case-folded key when the filesystem ignores case. */
const WORKTREE_CASE_SCAN_MAX = 500;

/** The real path of `path`, or null when it cannot be read within the timeout. */
async function realWorkdir(path: string, platform: NodeJS.Platform): Promise<string | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			realpath(path).then((real) => normalizeRealpathResult(real, platform)),
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), WORKDIR_REALPATH_TIMEOUT_MS);
			}),
		]);
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The live item whose recorded worktree is the directory `path` names, for an
 * `Agent({ workdir })`: the path as spelled or its real path (a symlink, `..`, or the case the
 * filesystem stores), else — on a platform whose filesystem ignores case (`platform`, Windows and
 * macOS) — a recorded path equal to either once case-folded. Linux stays case-sensitive. Missing
 * it would start the agent in the worktree without recording it as the item's worker.
 */
export async function workItemAtWorktree(
	teamId: string,
	path: string,
	platform: NodeJS.Platform = process.platform,
	sameDirectory: (a: string, b: string) => Promise<boolean> = sameDirectoryOnDisk,
): Promise<WorkItemRow | null> {
	const real = await realWorkdir(path, platform);
	const candidates = [...new Set(real ? [path, real] : [path])];
	const live = and(
		eq(teamWorkItems.teamId, teamId),
		notInArray(teamWorkItems.state, [...TEAM_WORK_ITEM_FINISHED_STATES]),
		eq(narratorWorktreeResources.deviceId, "local"),
	);
	const exact = db
		.select({ item: teamWorkItems })
		.from(teamWorkItems)
		.innerJoin(
			narratorWorktreeResources,
			eq(narratorWorktreeResources.id, teamWorkItems.worktreeResourceId),
		)
		.where(and(live, inArray(narratorWorktreeResources.worktreePath, candidates)))
		.limit(1)
		.get();
	if (exact) return exact.item;
	if (!caseInsensitiveFileNames(platform)) return null;
	const keys = new Set(candidates.map((candidate) => localPathIdentityKey(candidate, platform)));
	const rows = db
		.select({ item: teamWorkItems, path: narratorWorktreeResources.worktreePath })
		.from(teamWorkItems)
		.innerJoin(
			narratorWorktreeResources,
			eq(narratorWorktreeResources.id, teamWorkItems.worktreeResourceId),
		)
		.where(live)
		.orderBy(asc(teamWorkItems.createdAt), asc(teamWorkItems.id))
		.limit(WORKTREE_CASE_SCAN_MAX)
		.all();
	// The folded key only shortlists: a case-sensitive volume on Windows or macOS can hold two
	// distinct directories whose names differ only by case, so a match must be the same directory
	// on disk (device and inode) as the one asked for.
	for (const row of rows) {
		if (!keys.has(localPathIdentityKey(row.path, platform))) continue;
		if (await sameDirectory(path, row.path)) return row.item;
	}
	return null;
}

/** Whether two paths name the same directory on disk (device and inode); false when unsure. */
async function sameDirectoryOnDisk(a: string, b: string): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const both = await Promise.race([
			Promise.all([stat(a, { bigint: true }), stat(b, { bigint: true })]),
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), WORKDIR_REALPATH_TIMEOUT_MS);
			}),
		]);
		if (!both) return false;
		const [left, right] = both;
		return left.isDirectory() && left.dev === right.dev && left.ino === right.ino;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

// ── Review, ready, cancel ───────────────────────────────────────────────────

export interface RecordReviewInput {
	coordinatorId: string;
	itemId: string;
	verdict: TeamReviewVerdict;
	findings: number;
	/**
	 * The findings themselves, as people read them in the work item drawer (at most
	 * {@link TEAM_REVIEW_SUMMARY_MAX_LENGTH} characters; blank is left out).
	 */
	summary?: string | null;
	/** The reviewing subagent (narrator id when it resolved, else the selector given). */
	reviewer: string | null;
	actor: WorkActor;
}

/**
 * Record one review round: advisory (P2). The verdict, findings and summary are kept for people
 * to read in the team panels (`reviewRounds`, `lastReview` and the `work.review` event); the
 * item's state never changes, and neither readiness nor a merge depends on it. After a blocker
 * the coordinator `Send`s the findings to `workerNarratorId`.
 */
export async function recordReview(
	input: RecordReviewInput,
): Promise<{ item: WorkItemRow; round: number }> {
	const team = requireActiveTeam(input.coordinatorId);
	const item = requireWorkItem(team.teamId, input.itemId);
	requireLive(item);
	requireStarted(item, "review");
	if (!Number.isSafeInteger(input.findings) || input.findings < 0)
		throw new ValidationError("findings must be a non-negative integer");
	const summary = input.summary?.trim() || null;
	if (summary && summary.length > TEAM_REVIEW_SUMMARY_MAX_LENGTH)
		throw new ValidationError(
			`summary must be at most ${TEAM_REVIEW_SUMMARY_MAX_LENGTH} characters`,
		);
	const path = worktreePathOf(item);
	const head = path
		? await teamGit(path)
				.resolveCommit("HEAD")
				.catch(() => null)
		: null;
	const round = item.reviewRounds + 1;
	const now = new Date().toISOString();
	db.transaction((tx) => {
		// A ready item keeps the head recorded at ready: the merge detection reads it.
		updateItem(
			tx,
			item,
			{
				reviewRounds: round,
				lastReview: input.verdict,
				...(head && item.state !== "ready" ? { headSha: head } : {}),
			},
			now,
		);
		recordWorkEvent(tx, {
			teamId: team.teamId,
			workItemId: item.id,
			kind: "work.review",
			actor: input.actor,
			detail: {
				round,
				verdict: input.verdict,
				findings: input.findings,
				...(summary ? { summary } : {}),
				reviewer: input.reviewer,
				head,
				state: item.state,
			},
			at: now,
		});
	});
	eventBus.emit({ type: "team:communication_changed", teamId: team.teamId });
	return { item: requireWorkItem(team.teamId, item.id), round };
}

/** The head of the newest review round of an item, from its events (bounded scan). */
function lastReviewedHead(itemId: string): string | null {
	const rows = db
		.select({ kind: teamWorkEvents.kind, detail: teamWorkEvents.detailJson })
		.from(teamWorkEvents)
		.where(eq(teamWorkEvents.workItemId, itemId))
		.orderBy(desc(teamWorkEvents.createdAt), desc(teamWorkEvents.id))
		.limit(50)
		.all();
	const review = rows.find((row) => row.kind === "work.review");
	const head = review?.detail?.head;
	return typeof head === "string" ? head : null;
}

/**
 * Mark an item ready: its worktree has no uncommitted change (409 `TEAM_WORK_ITEM_DIRTY`). A
 * review is not required (P2: reviews are advisory). A branch that leaves knowledge nodes stale
 * (`team-knowledge.ts`; only in a repository with `knowledge/index.md`) is still marked, with
 * `warnings.knowledge` in the result; a check that cannot run gives no warning. Commits made
 * after the newest review are counted in the result, so the coordinator sees when a review it
 * asked for no longer covers the head.
 *
 * One head commit is pinned for the whole of readiness: the knowledge check and the changed paths
 * are both read at it, and it is the head recorded (the evidence a later
 * automatic merge relies on). The worker may commit meanwhile, so HEAD is read again right before
 * the synchronous write: when it is no longer the pinned commit, nothing is marked (409
 * `TEAM_WORK_ITEM_HEAD_MOVED`).
 */
export async function markReady(input: {
	coordinatorId: string;
	itemId: string;
	actor: WorkActor;
}): Promise<{
	item: WorkItemRow;
	commitsSinceReview: number | null;
	warnings: { knowledge: KnowledgeStaleDetails } | null;
}> {
	const team = requireActiveTeam(input.coordinatorId);
	const item = requireWorkItem(team.teamId, input.itemId);
	requireLive(item);
	requireStarted(item, "ready");
	const path = requireWorktree(item);
	const git = teamGit(path);
	const dirty = await git.uncommittedChanges();
	if (dirty.count > 0 || !dirty.exact)
		throw new AppError(
			`Work item ${item.id} has uncommitted changes in its worktree; the author commits them first`,
			409,
			"TEAM_WORK_ITEM_DIRTY",
		);
	// The one commit everything below is read at and the row records.
	const head = await git.resolveCommit("HEAD").catch(() => null);
	if (!head)
		throw new AppError(
			`The head commit of work item ${item.id} could not be read; nothing was marked. Try work.ready again.`,
			409,
			"TEAM_WORK_ITEM_HEAD_UNAVAILABLE",
		);
	// An item on (or started from) origin/<base> is compared with it, not with a local base that
	// may be behind.
	const compareRef = await compareRefFor(item.id, item.baseRef ?? team.baseBranch, (ref) =>
		git.resolveCommit(ref),
	);
	const knowledge = await checkKnowledge({ worktree: path, head, baseRef: compareRef });
	if (!knowledge.checked && knowledge.unavailable)
		logger.info("Team knowledge check could not run; no warning given", {
			workItemId: item.id,
			reason: knowledge.unavailable,
		});
	const stale = knowledge.checked ? knowledge.stale : null;
	const reviewed = lastReviewedHead(item.id);
	// Commits made after the review, not counting what a base sync brought in from the base.
	const baseSha = await git.resolveCommit(compareRef).catch(() => null);
	let commitsSinceReview: number | null = null;
	if (reviewed && head !== reviewed)
		commitsSinceReview = await git
			.countCommitsNotIn(head, baseSha ? [reviewed, baseSha] : [reviewed])
			.catch(() => null);
	else if (reviewed) commitsSinceReview = 0;
	// X: the paths this item changed at the pinned head, best-effort (exclusive paths are locked
	// where agents write, not here). Paths read at any other commit count as unreadable.
	const read = await readChangedPaths(path, compareRef, head).catch(() => null);
	const changed = read?.head === head ? read : null;
	// R: the branch's size at the pinned head, kept with the event so a merged item (whose head
	// is then inside the base) still shows what it changed. Best-effort: never blocks readiness.
	const size = changed
		? await git
				.numstat(changed.mergeBase, head)
				.then(diffStatOf)
				.catch(() => null)
		: null;
	// The last await before the write: from here to the end of the transaction nothing yields.
	const current = await git.resolveCommit("HEAD").catch(() => null);
	if (current !== head)
		throw new AppError(
			`The branch of work item ${item.id} moved while it was checked (head ${head.slice(0, 12)}, now ${current ? current.slice(0, 12) : "unreadable"}); nothing was marked. Call work.ready again so the new head is checked.`,
			409,
			"TEAM_WORK_ITEM_HEAD_MOVED",
		);
	const now = new Date().toISOString();
	db.transaction((tx) => {
		// Archived while the paths were read: nothing changes on an archived team.
		if (!teamStillActive(tx, team.teamId))
			throw new AppError("This team is archived; nothing can change", 409, "TEAM_ARCHIVED");
		if (changed) storeChangedPaths(tx, item.id, changed);
		updateItem(tx, item, { state: "ready", headSha: head }, now);
		recordWorkEvent(tx, {
			teamId: team.teamId,
			workItemId: item.id,
			kind: "work.ready",
			actor: input.actor,
			// `head` and `changedPathCount` are the evidence a later automatic merge relies on
			// (X): what was ready, and that it changed something. Never derived again.
			detail: {
				head,
				reviewedHead: reviewed,
				commitsSinceReview,
				from: item.state,
				changedPathCount: changed ? changed.paths.length : null,
				mergeBase: changed?.mergeBase ?? null,
				diffStat: size,
			},
			at: now,
		});
	});
	eventBus.emit({ type: "team:communication_changed", teamId: team.teamId });
	return {
		item: requireWorkItem(team.teamId, item.id),
		commitsSinceReview,
		warnings: stale ? { knowledge: stale } : null,
	};
}

/** The stored size of a branch: totals only, never the per-file list. */
export function diffStatOf(numstat: BranchNumstat): TeamWorkDiffStat {
	return {
		added: numstat.added,
		removed: numstat.removed,
		files: numstat.files.length,
		binaryFiles: numstat.binaryFiles,
		truncated: numstat.truncated,
	};
}

/** Cancel an item. Its worktree stays recorded until `cleanup` removes it. */
export function cancelWorkItem(input: {
	coordinatorId: string;
	itemId: string;
	reason?: string;
	actor: WorkActor;
}): WorkItemRow {
	const team = requireActiveTeam(input.coordinatorId);
	const item = requireWorkItem(team.teamId, input.itemId);
	requireLive(item);
	const now = new Date().toISOString();
	db.transaction((tx) => {
		updateItem(tx, item, { state: "cancelled" }, now);
		recordWorkEvent(tx, {
			teamId: team.teamId,
			workItemId: item.id,
			kind: "work.cancelled",
			actor: input.actor,
			detail: { from: item.state, reason: input.reason?.slice(0, 500) ?? null },
			at: now,
		});
	});
	eventBus.emit({ type: "team:communication_changed", teamId: team.teamId });
	return requireWorkItem(team.teamId, item.id);
}

/**
 * Replace a queued item's dependencies (D, `Team` `work.update`; `[]` clears them). Only while
 * it has not started (409 `TEAM_WORK_ITEM_NOT_QUEUED`): a started item already passed the gate.
 * The set is checked (same team and base, not cancelled, no cycle, at most 20) and written with its
 * `work.dependencies_changed` event in one transaction that also bumps the item's `updated_at`
 * under the usual state + `updated_at` condition.
 */
export function setWorkItemDependencies(input: {
	coordinatorId: string;
	itemId: string;
	dependsOn: readonly string[];
	actor: WorkActor;
}): { item: WorkItemRow; changed: boolean } {
	const team = requireActiveTeam(input.coordinatorId);
	const item = requireWorkItem(team.teamId, input.itemId);
	if (item.state !== "queued" || item.workerNarratorId !== null)
		throw new AppError(
			`Work item ${item.id} is ${item.state}${item.workerNarratorId ? " with a worker" : ""}; dependencies change only while an item is queued and not started`,
			409,
			"TEAM_WORK_ITEM_NOT_QUEUED",
		);
	const ids = normalizeDependencyIds(input.dependsOn);
	const now = new Date().toISOString();
	let changed = false;
	db.transaction((tx) => {
		const refs = checkDependencies(tx, team.teamId, item.id, ids);
		changed = writeDependencies(tx, {
			teamId: team.teamId,
			itemId: item.id,
			refs,
			actor: input.actor,
			at: now,
		});
		if (changed) updateItem(tx, item, {}, now);
	});
	if (changed) eventBus.emit({ type: "team:communication_changed", teamId: team.teamId });
	return { item: requireWorkItem(team.teamId, item.id), changed };
}

/** What `work.update` did to an item's base (P3a). */
export interface WorkItemBaseChange {
	changed: boolean;
	/** The base before the change (the item's own, else the team's). */
	previous: string;
	/** The work item whose branch the new base is, when it is one. */
	stackedOn: StackedOnItem | null;
	/** That item was added to this one's `dependsOn` for the stacking. */
	dependencyAdded: boolean;
	/** The dependency the previous stacking had added, dropped as the base moved off it. */
	dependencyRemoved: StackedOnItem | null;
}

/** What `work.update` did. */
export interface WorkItemUpdate {
	item: WorkItemRow;
	changed: boolean;
	/** Whether the dependency set changed (null when `dependsOn` was not given). */
	dependenciesChanged: boolean | null;
	/** The base move (null when `base` was not given). */
	base: WorkItemBaseChange | null;
}

const ownBranch = (item: WorkItemRow, base: string) =>
	!!item.branchName && (base === item.branchName || base === `refs/heads/${item.branchName}`);

/**
 * `Team` `work.update`: replace a queued item's dependencies (D, `dependsOn`, `[]` clears them;
 * only while it has not started: 409 `TEAM_WORK_ITEM_NOT_QUEUED`), and/or (P3a) move an
 * unfinished item to another base (`base`), all or nothing. The base is checked to be a branch
 * first (git, `TEAM_BASE_BRANCH_UNRESOLVED`); then one transaction writes the dependencies and
 * the base, so a refused base leaves the dependencies as they were.
 *
 * A base move changes the record only: `base_ref` changes, the branch and worktree do not; the
 * worker merges the new base in, and from then on its changed paths, size, diff, ready and
 * landing checks compare with the new base. A base on another unfinished item's branch adds
 * that item to `dependsOn` (count and cycle checked; this is the one way a started item gains a
 * dependency), marked as the stacking's; moving off a stacked branch drops the dependency that
 * stacking added (never one the coordinator listed itself, nor any when `dependsOn` is given:
 * the given set is the coordinator's). Recorded as `work.base_changed` (`ownBase`: whether the
 * item now has a base of its own rather than the team's).
 */
export async function updateWorkItem(input: {
	coordinatorId: string;
	itemId: string;
	dependsOn?: readonly string[];
	base?: string;
	actor: WorkActor;
}): Promise<WorkItemUpdate> {
	const team = requireActiveTeam(input.coordinatorId);
	const requireQueued = (item: WorkItemRow) => {
		if (item.state !== "queued" || item.workerNarratorId !== null)
			throw new AppError(
				`Work item ${item.id} is ${item.state}${item.workerNarratorId ? " with a worker" : ""}; dependencies change only while an item is queued and not started`,
				409,
				"TEAM_WORK_ITEM_NOT_QUEUED",
			);
	};
	const read = requireWorkItem(team.teamId, input.itemId);
	if (input.dependsOn !== undefined) requireQueued(read);
	const ids = input.dependsOn === undefined ? null : normalizeDependencyIds(input.dependsOn);
	let base: string | null = null;
	let previous = read.baseRef ?? team.baseBranch;
	if (input.base !== undefined) {
		requireLive(read);
		base = parseItemBase(input.base);
		if (ownBranch(read, base))
			throw new ValidationError(`Work item ${read.id} cannot be its own base`);
		// Git first, outside the transaction: a refused base writes nothing.
		if (base !== previous) await assertItemBaseResolves(team.projectId, base);
	}
	// Read again after the git check: a concurrent change is refused by `updateItem`.
	const item = requireWorkItem(team.teamId, input.itemId);
	if (ids) requireQueued(item);
	previous = item.baseRef ?? team.baseBranch;
	const moving = base !== null && base !== previous;
	if (moving) requireLive(item);
	const stackedOn = base !== null ? workItemOnBranch(team.teamId, base) : null;
	const leaving = moving ? workItemOnBranch(team.teamId, previous) : null;
	// What its branch is compared with from now on (`compareRefFor`): the new base as given.
	const ownBase = base !== null && base !== team.baseBranch;
	const startFrom = !moving || base === null ? null : base;
	const now = new Date().toISOString();
	let dependenciesChanged = false;
	let dependencyAdded = false;
	let dependencyRemoved: StackedOnItem | null = null;
	db.transaction((tx) => {
		const current = (readDependencies([item.id], tx).get(item.id) ?? []).map((ref) => ref.id);
		let next = ids ? [...ids] : [...current];
		let autoAdded: string | undefined;
		if (moving) {
			// Off a stacked branch: drop what that stacking added, unless the coordinator set the list.
			if (
				!ids &&
				leaving &&
				leaving.id !== stackedOn?.id &&
				next.includes(leaving.id) &&
				stackingDependencyOf(tx, item.id) === leaving.id
			) {
				next = next.filter((id) => id !== leaving.id);
				dependencyRemoved = leaving;
			}
			if (
				stackedOn &&
				isUnfinished(stackedOn.state) &&
				item.kind !== TEAM_ISOLATED_WORK_KIND &&
				!next.includes(stackedOn.id)
			) {
				next = normalizeDependencyIds([...next, stackedOn.id]);
				autoAdded = stackedOn.id;
			}
		}
		if (ids || autoAdded || dependencyRemoved) {
			// A given set that keeps an edge a stacking added makes it the coordinator's own:
			// recorded even when the ids are the same.
			const auto = ids ? stackingDependencyOf(tx, item.id) : null;
			dependenciesChanged = writeDependencies(tx, {
				teamId: team.teamId,
				itemId: item.id,
				refs: checkDependencies(tx, team.teamId, item.id, next),
				actor: input.actor,
				at: now,
				autoAdded,
				explicit: auto !== null && next.includes(auto) && auto !== autoAdded,
			});
			dependencyAdded = dependenciesChanged && autoAdded !== undefined;
			if (!dependenciesChanged) dependencyRemoved = null;
		}
		if (!moving && !dependenciesChanged) return;
		// A new base: the stored changed paths (read against the old one) are dropped; the next
		// pass reads them again, and a pass still reading against the old base keeps nothing.
		updateItem(
			tx,
			item,
			moving && base !== null
				? { baseRef: base, changedPathsJson: null, changedPathsAtSha: null }
				: {},
			now,
		);
		if (moving && base !== null)
			recordWorkEvent(tx, {
				teamId: team.teamId,
				workItemId: item.id,
				kind: "work.base_changed",
				actor: input.actor,
				detail: {
					from: previous,
					to: base,
					ownBase,
					startFrom,
					...(stackedOn ? { stackedOn: stackedOn.id } : {}),
				},
				at: now,
			});
	});
	const changed = moving || dependenciesChanged;
	if (moving) invalidateProjectOverlaps(team.projectId);
	if (changed) eventBus.emit({ type: "team:communication_changed", teamId: team.teamId });
	return {
		item: requireWorkItem(team.teamId, item.id),
		changed,
		dependenciesChanged: ids ? dependenciesChanged : null,
		base:
			base === null
				? null
				: { changed: moving, previous, stackedOn, dependencyAdded, dependencyRemoved },
	};
}

/**
 * The background pass found an item's head inside its base branch (X): the work landed, so the
 * item is merged — its worker's path locks are released (in `updateItem`), its stored changed paths
 * cleared, and `work.merged` recorded as the system's with `detectedBy: "ancestry"`. The caller
 * (`team-overlap.ts`) decides that only for a `ready` item from the head recorded at ready; here
 * the item must still be exactly what it read (`ready`, same head, same `updated_at`), checked
 * inside the transaction, or nothing happens (false) and the next pass looks again. `merged` is
 * permanent: a base rewound later does not reopen the item.
 */
export function markMergedByAncestry(input: {
	itemId: string;
	head: string;
	base: string;
	expectedHeadSha: string | null;
	expectedUpdatedAt: string;
	/** P3a: the item's `base_ref` the ancestry was checked against (refused when it moved). */
	expectedBaseRef?: string | null;
}): boolean {
	return markMerged({
		...input,
		actor: { kind: "system", id: null },
		detail: { detectedBy: "ancestry" },
	});
}

/**
 * The one writer of `merged`: in one transaction re-check the item (ready, same head, same
 * `updated_at`, team active), move it, record `work.merged`, and (D) pick the dependents it left
 * with nothing to wait for; they are recorded and the coordinator reminded after the transaction.
 * `anyLiveState` (an agent's report, `reportMerged`) accepts an item in any state that is not
 * finished, whose recorded head is still `expectedHeadSha`, and records `head` as its head.
 */
function markMerged(input: {
	itemId: string;
	head: string;
	base: string;
	expectedHeadSha: string | null;
	expectedUpdatedAt: string;
	actor: WorkActor;
	detail: Record<string, unknown> & { detectedBy: string };
	anyLiveState?: boolean;
	expectedBaseRef?: string | null;
}): boolean {
	const now = new Date().toISOString();
	let merged = false;
	let candidates: UnblockCandidate[] = [];
	let stacked: StackedItem[] = [];
	let mergedTitle = "";
	let mergedBranch: string | null = null;
	let mergedBase: string | null = null;
	let changedTeamId: string | null = null;
	try {
		db.transaction((tx) => {
			const item = tx
				.select()
				.from(teamWorkItems)
				.where(eq(teamWorkItems.id, input.itemId))
				.limit(1)
				.get();
			if (
				!item ||
				(input.anyLiveState ? isFinished(item.state) : item.state !== "ready") ||
				item.headSha !== input.expectedHeadSha ||
				(!input.anyLiveState && item.headSha !== input.head) ||
				item.updatedAt !== input.expectedUpdatedAt ||
				(input.expectedBaseRef !== undefined && item.baseRef !== input.expectedBaseRef) ||
				!teamStillActive(tx, item.teamId)
			)
				return;
			merged = true;
			mergedTitle = item.title;
			mergedBranch = item.branchName;
			changedTeamId = item.teamId;
			updateItem(
				tx,
				item,
				{
					state: "merged",
					headSha: input.head,
					changedPathsJson: null,
					changedPathsAtSha: null,
				},
				now,
			);
			recordWorkEvent(tx, {
				teamId: item.teamId,
				workItemId: item.id,
				kind: "work.merged",
				actor: input.actor,
				detail: { head: input.head, base: input.base, ...input.detail, from: item.state },
				at: now,
			});
			// D: the live dependents that waited for this one and now wait for nothing.
			candidates = unblockCandidates(tx, item.id);
			// P3a: the live items made from its branch, whatever else they wait for (an isolated
			// one has no dependency at all): their base should move to where it merged.
			stacked = itemsStackedOn(tx, item.teamId, item.branchName);
			mergedBase =
				item.baseRef ??
				tx
					.select({ base: projectTeams.baseBranch })
					.from(projectTeams)
					.where(eq(projectTeams.narratorId, item.teamId))
					.limit(1)
					.get()?.base ??
				null;
		});
	} catch (error) {
		if (error instanceof AppError && error.code === "TEAM_WORK_ITEM_CHANGED") return false;
		throw error;
	}
	if (changedTeamId) eventBus.emit({ type: "team:communication_changed", teamId: changedTeamId });
	if (merged)
		logger.info("Team work item merged", {
			workItemId: input.itemId,
			detectedBy: input.detail.detectedBy,
		});
	// D: recorded once per dependent after the transaction, then one reminder for the merge,
	// which also lists the items made from its branch (P3a).
	if (changedTeamId && (candidates.length > 0 || stacked.length > 0)) {
		const teamId: string = changedTeamId;
		// Each candidate is recorded on its own; a failed one is logged and left out.
		const unblocked = confirmUnblocks(candidates);
		// The panels show the new work.unblocked events.
		if (unblocked.length > 0) eventBus.emit({ type: "team:communication_changed", teamId });
		if (unblocked.length > 0 || stacked.length > 0)
			void trackTeamLifecycleWork(
				deliverUnblockedNotes({
					teamId,
					mergedItem: {
						id: input.itemId,
						title: mergedTitle,
						base: candidates[0]?.mergedBase ?? mergedBase,
						branch: mergedBranch,
					},
					items: unblocked,
					stacked,
				}),
			);
	}
	return merged;
}

// ── An agent's merge report ─────────────────────────────────────────────────

/** A commit id `work.merged` takes: an abbreviated or full SHA-1 / SHA-256. */
const COMMIT_ID = /^[0-9a-f]{7,64}$/i;
/** The longest pull request URL kept with a merge report. */
const PULL_REQUEST_URL_MAX = 300;

/**
 * The pull request a merge report names, as recorded: a number (`17`, `"#17"`), or an http(s)
 * URL (its number taken from `/pull/<n>` when it has one). Anything else is refused.
 */
export function pullRequestReference(
	value: string | number | undefined,
): { pr: number | null; url: string | null } | null {
	if (value === undefined) return null;
	if (typeof value === "number") {
		if (Number.isSafeInteger(value) && value > 0) return { pr: value, url: null };
		throw new ValidationError("pr must be a pull request number or URL");
	}
	const text = value.trim();
	const number = /^#?([1-9]\d{0,8})$/.exec(text);
	if (number) return { pr: Number(number[1]), url: null };
	let url: URL | null = null;
	try {
		url = text.length <= PULL_REQUEST_URL_MAX && !/\s/.test(text) ? new URL(text) : null;
	} catch {
		url = null;
	}
	if (
		!url ||
		(url.protocol !== "https:" && url.protocol !== "http:") ||
		url.username ||
		url.password
	)
		throw new ValidationError("pr must be a pull request number or an http(s) URL");
	const fromPath = /\/pull\/([1-9]\d{0,8})(?:\/|$)/.exec(url.pathname);
	return { pr: fromPath ? Number(fromPath[1]) : null, url: url.toString() };
}

/** The commit an item's branch was created at (`work.created`'s `head`), or null. */
function itemStartHead(itemId: string): string | null {
	const row = db
		.select({ detail: teamWorkEvents.detailJson })
		.from(teamWorkEvents)
		.where(and(eq(teamWorkEvents.workItemId, itemId), eq(teamWorkEvents.kind, "work.created")))
		.limit(1)
		.get();
	const head = row?.detail?.head;
	return typeof head === "string" && COMMIT_ID.test(head) ? head : null;
}

/** A project's repository directory (primary key), or null. */
function projectRepository(projectId: string): string | null {
	return (
		db
			.select({ gitPath: projects.gitPath })
			.from(projects)
			.where(eq(projects.id, projectId))
			.limit(1)
			.get()?.gitPath ?? null
	);
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The newest `work.<kind>` detail of an item (one indexed read), or null. */
function newestDetail(itemId: string, kind: "work.ready" | "work.sync") {
	return (
		db
			.select({ detail: teamWorkEvents.detailJson })
			.from(teamWorkEvents)
			.where(and(eq(teamWorkEvents.workItemId, itemId), eq(teamWorkEvents.kind, kind)))
			.orderBy(desc(teamWorkEvents.createdAt), desc(teamWorkEvents.id))
			.limit(1)
			.get()?.detail ?? null
	);
}

const fullSha = (value: unknown): string | null =>
	typeof value === "string" && FULL_SHA.test(value) ? value : null;

/** Where a compare point candidate comes from; `start` and `sync` are lower bounds only. */
type CompareSource = "landing" | "ready" | "start" | "sync";

/**
 * The compare point of a branch an agent reported merged (R: the drawer's files and diffs of the
 * finished item), or null: the newest of what is known to have been in the base, among at most
 * four candidates, every one an ancestor of the tip (git outside any transaction, bounded reads):
 * - `landing`, read from how it landed: a squash or rebase (`commit` does not contain the tip),
 *   where the tip meets that commit; a merge, where the tip meets the base just before it (the
 *   first parent of the commit that brought the tip into `commit`'s first-parent line, or the
 *   base's when `commit` is the tip: `firstParentLanding`); a fast-forward gives none;
 * - `ready`: the newest `work.ready` snapshot's merge base, only when its head is the tip;
 * - `start`: the commit the branch was created at (`itemStartHead`);
 * - `sync`: the base the newest `work.sync` named (old rows: P6a removed the action).
 *
 * Candidates that are not ancestors of the tip (or are the tip) are dropped. The one every other
 * candidate is an ancestor of wins; when they do not line up (a local base and origin that
 * diverged), the landing point, checked against where the branch really landed, else the ready
 * snapshot. `start` and `sync` only bound the result from below: a branch can take the base
 * in with plain git, recorded nowhere, so when one of them wins alone it counts only if the tip
 * took nothing in since it (`takesInSince`), else null. Null, and the drawer falls back to the
 * ready snapshot or shows no files, rather than someone else's changes. A fast-forward onto a
 * newer base before the branch's first commit, with no ready snapshot of the tip, merges nothing
 * and leaves no trace: the start then still wins (the known limit).
 */
async function landedMergeBase(
	git: TeamGit,
	itemId: string,
	tip: string,
	commit: string,
	baseSha: string,
	start: string | null,
): Promise<string | null> {
	try {
		const candidates = new Map<string, Set<CompareSource>>();
		const add = (sha: string | null, source: CompareSource) => {
			if (!sha || sha === tip) return;
			const sources = candidates.get(sha) ?? new Set<CompareSource>();
			sources.add(source);
			candidates.set(sha, sources);
		};
		let landing: string | null = null;
		if (commit !== tip && !(await git.isAncestor(tip, commit)))
			landing = fullSha(await git.mergeBase(tip, commit));
		else {
			const merge = await git.firstParentLanding(tip, commit === tip ? baseSha : commit);
			const before = merge ? await git.resolveCommit(`${merge}^1`) : null;
			if (before && before !== tip) landing = fullSha(await git.mergeBase(tip, before));
		}
		add(landing, "landing");
		const ready = newestDetail(itemId, "work.ready");
		if (fullSha(ready?.head) === tip) add(fullSha(ready?.mergeBase), "ready");
		add(fullSha(start), "start");
		add(fullSha(newestDetail(itemId, "work.sync")?.baseSha), "sync");
		const inside: string[] = [];
		for (const sha of candidates.keys()) if (await git.isAncestor(sha, tip)) inside.push(sha);
		if (inside.length === 0) return null;
		let newest: string | null = null;
		for (const sha of inside) {
			let holdsAll = true;
			for (const other of inside)
				if (other !== sha && !(await git.isAncestor(other, sha))) {
					holdsAll = false;
					break;
				}
			if (holdsAll) {
				newest = sha;
				break;
			}
		}
		if (!newest) {
			const by = (source: CompareSource) =>
				inside.find((sha) => candidates.get(sha)?.has(source)) ?? null;
			return by("landing") ?? by("ready");
		}
		const sources = candidates.get(newest);
		if (sources?.has("landing") || sources?.has("ready")) return newest;
		return (await git.takesInSince(tip, newest)) ? null : newest;
	} catch (error) {
		logger.debug("Team merged item's compare point could not be read", {
			workItemId: itemId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return null;
}

/**
 * An agent's report that it merged a work item (`Team work.merged`, P1a): the coordinator or a
 * worker merged it with git / gh itself. Nothing is written to git. The server only checks, with
 * the read-only `team-git.ts` (bounded, outside any transaction), that `commit` — the item's
 * branch tip when not given; for a squash merge the squash commit — is inside the base: the local
 * base branch or `refs/remotes/origin/<base>` of the project's repository. When it is not, 409
 * `TEAM_WORK_ITEM_NOT_IN_BASE` (fetch first). Then the one writer `markMerged` records
 * `work.merged` (`detectedBy: "agent"`, the commit, the pull request when given) for an item in
 * any state that is not finished. A commit the branch already had when it was created
 * (`work.created`'s `head`) is refused the same way, so an item with no commit of its own, or a
 * wrong item id, is never recorded. This shows the commit is in the base, not that it holds
 * exactly this item's work: a record, like the agent's report it is. When the item was recorded
 * merged meanwhile (the ancestry check, a pull request read), the report answers with it. The
 * event also keeps, best effort, where the branch's change starts: the newest compare point known
 * from how it landed, its ready snapshot, its start and its last sync (`mergeBase`,
 * {@link landedMergeBase}), so the finished item's drawer lists its own files and diffs, never
 * the base's.
 */
export async function reportMerged(input: {
	coordinatorId: string;
	itemId: string;
	commit?: string;
	pr?: string | number;
	actor: WorkActor;
}): Promise<{ item: WorkItemRow; commit: string; baseRef: string }> {
	const team = requireActiveTeam(input.coordinatorId);
	const item = requireWorkItem(team.teamId, input.itemId);
	requireLive(item);
	const pullRequest = pullRequestReference(input.pr);
	const given = input.commit?.trim();
	if (given !== undefined && !COMMIT_ID.test(given))
		throw new ValidationError("commit must be a commit id (7 to 64 hexadecimal characters)");
	const repository = projectRepository(team.projectId) ?? worktreePathOf(item);
	if (!repository)
		throw new AppError(
			`The repository of work item ${item.id} is not known; nothing was recorded`,
			409,
			"TEAM_WORK_ITEM_NO_WORKTREE",
		);
	const git = teamGit(repository);
	const tip = item.branchName
		? await git.resolveCommit(`refs/heads/${item.branchName}`).catch(() => null)
		: null;
	const commit = given ? await git.resolveCommit(given).catch(() => null) : tip;
	if (!commit)
		throw new AppError(
			given
				? `Commit ${given} is not in the project repository; run git fetch there first, then report it again`
				: `The branch of work item ${item.id} could not be read; pass the merged commit as commit`,
			409,
			"TEAM_WORK_ITEM_NOT_IN_BASE",
		);
	// A commit the branch already had when it was created is not this item's work: its tip before
	// any commit, a wrong item id, or the base itself would otherwise pass as "in the base".
	const start = itemStartHead(item.id);
	if (start && (await git.isAncestor(commit, start).catch(() => false)))
		throw new AppError(
			`Commit ${commit.slice(0, 12)} was already in the base when work item ${item.id} was created, so it holds none of the item's work; nothing was recorded. Check the item id; pass the commit that brought its branch in (for a squash merge, the squash commit), or cancel the item if it has nothing to merge.`,
			409,
			"TEAM_WORK_ITEM_NOT_IN_BASE",
		);
	const { branch } = baseBranchOf(item.baseRef ?? team.baseBranch);
	let found: { ref: string; sha: string } | null = null;
	for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
		const sha = await git.resolveCommit(ref).catch(() => null);
		if (sha && (await git.isAncestor(commit, sha))) {
			found = { ref, sha };
			break;
		}
	}
	if (!found)
		throw new AppError(
			`Commit ${commit.slice(0, 12)} is not in ${branch} or origin/${branch} of the project repository; nothing was recorded. If it was merged on the remote, run git fetch origin in the project repository and report it again; for a squash merge, pass the squash commit.`,
			409,
			"TEAM_WORK_ITEM_NOT_IN_BASE",
		);
	// R: where the drawer reads what the branch changed once it is merged (its head is then inside
	// the base, which is no longer a compare point). Best effort, read before the write; none, and
	// the drawer falls back to the ready snapshot.
	const mergeBase = tip ? await landedMergeBase(git, item.id, tip, commit, found.sha, start) : null;
	const merged = markMerged({
		itemId: item.id,
		head: tip ?? item.headSha ?? commit,
		base: found.sha,
		expectedHeadSha: item.headSha,
		expectedUpdatedAt: item.updatedAt,
		actor: input.actor,
		anyLiveState: true,
		detail: {
			detectedBy: "agent",
			commit,
			baseRef: found.ref,
			...(mergeBase ? { mergeBase } : {}),
			...(typeof pullRequest?.pr === "number" ? { pr: pullRequest.pr } : {}),
			...(pullRequest?.url ? { url: pullRequest.url } : {}),
		},
	});
	if (!merged) {
		// The background ancestry check or a pull request read may have recorded it meanwhile.
		const now = requireWorkItem(team.teamId, item.id);
		if (now.state === "merged") return { item: now, commit, baseRef: found.ref };
		throw new AppError(
			`Work item ${item.id} changed meanwhile (or the team was archived); read it again with work.list`,
			409,
			"TEAM_WORK_ITEM_CHANGED",
		);
	}
	return { item: requireWorkItem(team.teamId, item.id), commit, baseRef: found.ref };
}

// ── Pull requests opened by the server before P1a ───────────────────────────

/** An event detail's string field, or null. */
const detailText = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** Events of the opened/closed pair one lookup reads, newest first. */
const PULL_REQUEST_EVENTS_SCANNED = 20;

/** A pull request an old `work.pr_opened` / `work.pr_closed` names: its repository and number. */
interface OldPullRequest {
	pr: number;
	url: string;
	/** `host/owner/repo`, lowercased (GitHub names are case-insensitive). */
	repository: string;
}

/** The pull request of an old `work.pr_opened` detail, or null. */
function oldPullRequestOf(detail: Record<string, unknown>): OldPullRequest | null {
	const pr = detail.pr;
	const url = detailText(detail.url);
	const repository = detailText(detail.repository);
	if (typeof pr !== "number" || !Number.isSafeInteger(pr) || !url || !repository) return null;
	const [host, owner, repo] = repository.split("/");
	if (!host || !owner || !repo) return null;
	return { pr, url, repository: `${host}/${owner}/${repo}`.toLowerCase() };
}

/**
 * The repository an old event's detail is about: its `repository`, else (events recorded before
 * they carried one) the `host/owner/repo` of its pull request URL.
 */
function oldEventRepository(detail: Record<string, unknown>): string | null {
	const repository = detailText(detail.repository);
	if (repository) return repository.toLowerCase();
	const url = detailText(detail.url);
	if (!url) return null;
	try {
		const parsed = new URL(url);
		const [owner, repo] = parsed.pathname.split("/").filter(Boolean);
		return owner && repo ? `${parsed.host}/${owner}/${repo}`.toLowerCase() : null;
	} catch {
		return null;
	}
}

/**
 * The newest pull request the server opened for an item (`work.pr_opened`), unless a newer
 * `work.pr_closed` about the same repository and number closed it (a reopening recorded since
 * counts again). One bounded indexed read, newest first.
 */
function openOldPullRequest(itemId: string): OldPullRequest | null {
	const rows = db
		.select({ kind: teamWorkEvents.kind, detail: teamWorkEvents.detailJson })
		.from(teamWorkEvents)
		.where(
			and(
				eq(teamWorkEvents.workItemId, itemId),
				inArray(teamWorkEvents.kind, ["work.pr_opened", "work.pr_closed"]),
			),
		)
		.orderBy(desc(teamWorkEvents.createdAt), desc(teamWorkEvents.id))
		.limit(PULL_REQUEST_EVENTS_SCANNED)
		.all();
	let record: OldPullRequest | null = null;
	for (const row of rows) {
		record = row.kind === "work.pr_opened" && row.detail ? oldPullRequestOf(row.detail) : null;
		if (record) break;
	}
	if (!record) return null;
	for (const row of rows) {
		if (
			!row.detail ||
			row.detail.pr !== record.pr ||
			oldEventRepository(row.detail) !== record.repository
		)
			continue;
		return row.kind === "work.pr_closed" ? null : record;
	}
	return record;
}

/**
 * The newest pull request the server opened for each of these items (`work.pr_opened`, written
 * before merging moved to the agents), so the coordinator can finish it with gh; none when that
 * pull request was closed or retargeted since (`work.pr_closed` newer than its opening, matched on
 * repository and number; a reopening recorded since counts again). One bounded indexed read per
 * item (`(work_item_id, created_at)`), at most {@link TEAM_WORK_LIST_LIMIT} items; only http(s)
 * URLs.
 */
export function latestPullRequestLinks(
	itemIds: readonly string[],
): Map<string, { pr: number | null; url: string }> {
	const links = new Map<string, { pr: number | null; url: string }>();
	for (const itemId of itemIds.slice(0, TEAM_WORK_LIST_LIMIT)) {
		const record = openOldPullRequest(itemId);
		if (!record) continue;
		const url = record.url;
		if (url.length > PULL_REQUEST_URL_MAX || !/^https?:\/\/[^\s]+$/.test(url)) continue;
		links.set(itemId, { pr: record.pr, url });
	}
	return links;
}

// ── Cleanup ─────────────────────────────────────────────────────────────────

/** Only version fields: never load the item's stored diff to authorize a deletion. */
function cleanupItemVersion(coordinatorId: string, itemId: string) {
	const team = requireActiveTeam(coordinatorId);
	const item = db
		.select({
			itemId: teamWorkItems.id,
			coordinatorId: teamWorkItems.teamId,
			projectId: teamWorkItems.projectId,
			state: teamWorkItems.state,
			kind: teamWorkItems.kind,
			createdBy: teamWorkItems.createdBy,
			createdAt: teamWorkItems.createdAt,
			workerNarratorId: teamWorkItems.workerNarratorId,
			branchName: teamWorkItems.branchName,
			baseRef: teamWorkItems.baseRef,
			headSha: teamWorkItems.headSha,
			updatedAt: teamWorkItems.updatedAt,
			resourceId: teamWorkItems.worktreeResourceId,
		})
		.from(teamWorkItems)
		.where(and(eq(teamWorkItems.id, itemId), eq(teamWorkItems.teamId, team.teamId)))
		.limit(1)
		.get();
	if (!item || item.projectId !== team.projectId) throw new NotFoundError("Work item", itemId);
	// A failed launch may have no worker. An attached worker must be this coordinator's
	// direct subagent, including at the last check after the registration was detached.
	if (
		item.kind === TEAM_ISOLATED_WORK_KIND &&
		item.state === "in_progress" &&
		item.workerNarratorId
	) {
		const worker = db
			.select({ id: narrators.id })
			.from(narrators)
			.where(
				and(
					eq(narrators.id, item.workerNarratorId),
					eq(narrators.type, "subagent"),
					eq(narrators.parentNarratorId, coordinatorId),
					eq(narrators.aclRootNarratorId, coordinatorId),
				),
			)
			.limit(1)
			.get();
		if (!worker)
			throw new AppError(
				"The worker is no longer a member of this team",
				409,
				"TEAM_WORK_ITEM_CHANGED",
			);
	}
	return item;
}

function bindCleanupResource(item: ReturnType<typeof cleanupItemVersion>) {
	const { resourceId } = item;
	if (!resourceId)
		throw new AppError(
			"This work item has no recorded worktree",
			409,
			"TEAM_WORK_ITEM_NO_WORKTREE",
		);
	const row = db
		.select({
			path: narratorWorktreeResources.worktreePath,
			repositoryKey: narratorWorktreeResources.repositoryKey,
			createRequestId: narratorWorktreeResources.createRequestId,
			ownershipRevision: narratorWorktreeResources.ownershipRevision,
			scopeKind: narratorWorktreeResources.scopeKind,
			scopeProjectId: narratorWorktreeResources.scopeProjectId,
			scopeOwnerUserId: narratorWorktreeResources.scopeOwnerUserId,
			registeredAt: narratorWorktreeResources.createdAt,
		})
		.from(narratorWorktreeResources)
		.where(
			and(
				eq(narratorWorktreeResources.id, resourceId),
				eq(narratorWorktreeResources.ownerNarratorId, item.coordinatorId),
				eq(narratorWorktreeResources.createRequestId, workItemRequestId(item.itemId)),
				eq(narratorWorktreeResources.deviceId, "local"),
				eq(narratorWorktreeResources.state, "ready"),
			),
		)
		.limit(1)
		.get();
	if (!row || (row.scopeKind === "project" && row.scopeProjectId !== item.projectId))
		throw new AppError(
			"This worktree's registration no longer proves it belongs to this work item. Check its registration first.",
			409,
			"TEAM_WORKTREE_NOT_RECORDED",
		);
	return Object.freeze({ ...item, resourceId, ...row });
}

export type TeamCleanupTarget = ReturnType<typeof bindCleanupResource>;

/** Resolve the tool's opaque item id before assessing permissions for the real directory. */
export function resolveTeamCleanupTarget(coordinatorId: string, itemId: string): TeamCleanupTarget {
	const item = cleanupItemVersion(coordinatorId, itemId);
	if (!isFinished(item.state))
		throw new AppError(
			`Work item ${itemId} is ${item.state}; only a merged or cancelled item's worktree is cleaned up (cancel it first)`,
			409,
			"TEAM_WORK_ITEM_NOT_FINISHED",
		);
	return bindCleanupResource(item);
}

/** After retirement the original registration is in the journal and SET NULL has run. */
export function assertTeamCleanupTarget(target: TeamCleanupTarget, retired = false): void {
	const item = cleanupItemVersion(target.coordinatorId, target.itemId);
	const current = retired ? item : bindCleanupResource(item);
	for (const [key, value] of Object.entries(current)) {
		const expected =
			retired && key === "resourceId" ? null : target[key as keyof TeamCleanupTarget];
		if (value !== expected)
			throw new AppError(
				"The work item or its worktree changed. Read the item again before cleaning up.",
				409,
				"TEAM_WORK_ITEM_CHANGED",
			);
	}
}

/** A bare path, replacement registration or different checkout is not the item's worktree. */
export function matchesCleanupTarget(
	plan: WorktreeRemovalPlan,
	target: TeamCleanupTarget,
): boolean {
	const tree = plan.worktree;
	return (
		tree.path === target.path &&
		tree.registered &&
		tree.registrationId === target.resourceId &&
		tree.state === "ready" &&
		!!target.branchName &&
		!tree.detached &&
		tree.branch === `refs/heads/${target.branchName}`
	);
}

export type CleanupOutcome =
	| {
			outcome: "removed" | "already_absent";
			path: string;
			branch: string | null;
			authorization: "user" | "auto";
	  }
	| {
			outcome: "refused";
			path: string;
			code: string;
			/** What removing would lose; a person confirms exactly this to force. */
			loss?: ConfirmedLoss;
			blockers?: string[];
			effects?: WorktreeRemovalResult["effects"];
	  };

/**
 * Remove a finished (merged or cancelled) item's worktree through the removal channel. Its
 * branch is never deleted. Losing uncommitted files or unmerged commits needs `force` with the
 * loss a person confirmed, copied exactly from the refusal that reported it.
 */
export async function cleanupWorkItem(input: {
	coordinatorId: string;
	itemId: string;
	principal: NarratorPrincipal;
	force?: boolean;
	confirmedLoss?: ConfirmedLoss;
	authorization: WorktreeRemovalAuthorization;
	assertFinalExecutionPermission: () => void;
	actor: WorkActor;
	signal: AbortSignal;
}): Promise<CleanupOutcome> {
	const { coordinatorId, itemId, authorization, assertFinalExecutionPermission } = input;
	const target = resolveTeamCleanupTarget(coordinatorId, itemId);
	// The tool awaited its principal after the permission gate. Match that original
	// snapshot now; from here on the lock can verify this one, including after SET NULL.
	authorization?.assertTeamTarget?.();
	const { path } = target;
	if (input.force && !input.confirmedLoss)
		throw new ValidationError("force must carry the confirmed loss, copied from the refusal");
	if (
		!authorization ||
		!assertFinalExecutionPermission ||
		input.actor.kind !== "agent" ||
		input.actor.id !== coordinatorId ||
		(authorization.mode !== "user" && (authorization.mode !== "auto" || input.force))
	)
		throw new AppError(
			"This cleanup needs a new authorization",
			403,
			"WORKTREE_REMOVAL_PERMISSION_REQUIRED",
		);
	if (authorization.path !== path)
		throw new AppError(
			"The worktree path changed. Check the work item again.",
			409,
			"TEAM_WORK_ITEM_CHANGED",
		);
	assertFinalExecutionPermission();
	const port = await ports();
	const plan = await port.planRemoval({
		coordinatorId,
		principal: input.principal,
		path,
		signal: input.signal,
	});
	const refuse = (
		code: string,
		extra: {
			loss?: ConfirmedLoss;
			blockers?: string[];
			effects?: WorktreeRemovalResult["effects"];
		} = {},
	) => {
		const result: CleanupOutcome = { outcome: "refused", path, code, ...extra };
		recordWorkEvent(db, {
			teamId: coordinatorId,
			workItemId: itemId,
			kind: "work.cleanup",
			actor: input.actor,
			detail: { ...result, authorization: authorization.mode },
		});
		return result;
	};
	const blocked = agentRemovalRefusal(plan, true);
	if (blocked || plan.status === "blocked")
		return refuse(blocked?.code ?? "WORKTREE_REMOVAL_BLOCKED", {
			blockers: plan.blockers.map((blocker) => blocker.code),
		});
	if (!matchesCleanupTarget(plan, target)) return refuse("TEAM_WORKTREE_NOT_RECORDED");
	if (!plan.digest || plan.digest !== authorization.digest || !plan.worktree.dirtyExact)
		return refuse("WORKTREE_REMOVAL_CHANGED");
	const needsForce = plan.confirmations.includes("force");
	const loss: ConfirmedLoss = {
		digest: plan.digest,
		head: plan.worktree.head,
		dirtyFileCount: plan.worktree.dirtyFileCount,
		unreachableCommits: plan.worktree.unreachableCommits,
	};
	if (needsForce && !input.force) return refuse("WORKTREE_REMOVAL_FORCE_REQUIRED", { loss });
	if (authorization.mode === "auto" && !automaticRemovalEligible(plan, "team"))
		return refuse("WORKTREE_REMOVAL_CHANGED");
	if (
		input.force &&
		(!needsForce ||
			input.confirmedLoss?.digest !== loss.digest ||
			input.confirmedLoss.head !== loss.head ||
			input.confirmedLoss.dirtyFileCount !== loss.dirtyFileCount ||
			input.confirmedLoss.unreachableCommits !== loss.unreachableCommits)
	)
		return refuse("WORKTREE_REMOVAL_CHANGED");
	const authority: WorktreeRemovalAuthority = {
		kind: "team",
		itemId,
		path,
		mode: authorization.mode,
		digest: authorization.digest,
		assertCurrent(retired) {
			assertFinalExecutionPermission();
			assertTeamCleanupTarget(target, retired);
		},
	};
	let removed: WorktreeRemovalResult;
	try {
		authority.assertCurrent();
		removed = await port.removeWorktree({
			coordinatorId,
			principal: input.principal,
			path,
			expectedRevision: plan.expectedRevision,
			authority,
			...(needsForce ? { force: true, confirmedLoss: loss } : {}),
			signal: input.signal,
		});
	} catch (error) {
		// A rejected plan may include private dependent titles and ignored paths.
		if (error instanceof AppError) {
			const effects = (error.details as { effects?: WorktreeRemovalResult["effects"] } | undefined)
				?.effects;
			return refuse(error.code, { effects });
		}
		throw error;
	}
	if (removed.outcome === "failed")
		return refuse(removed.error?.code ?? "WORKTREE_REMOVAL_FAILED", { effects: removed.effects });
	const result: CleanupOutcome = {
		outcome: removed.outcome,
		path,
		branch: target.branchName,
		authorization: authority.mode,
	};
	// Only retirement owns the FK. A newer association must survive delayed completion.
	recordWorkEvent(db, {
		teamId: coordinatorId,
		workItemId: itemId,
		kind: "work.cleanup",
		actor: input.actor,
		detail: { ...result, forced: needsForce, branchKept: true },
	});
	eventBus.emit({ type: "team:communication_changed", teamId: coordinatorId });
	return result;
}

// ── Isolated items: clean when the run ends with nothing ────────────────────

/**
 * The retirement store has matched the journal's exact item version and detached FK.
 * Finish in its transaction: cancellation, lock release, both events and deleting the
 * journal must commit together, including when reconciling after a restart.
 */
export function finishIsolatedWorkItemRetirement(
	tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
	item: Pick<
		WorkItemRow,
		"id" | "teamId" | "workerNarratorId" | "state" | "kind" | "branchName" | "updatedAt"
	>,
	path: string,
): void {
	if (item.kind !== TEAM_ISOLATED_WORK_KIND || item.state !== "in_progress")
		throw new AppError(
			"Only the original unfinished isolated item can be settled",
			409,
			"WORKTREE_REMOVAL_RECOVERY_CONFLICT",
		);
	const at = new Date().toISOString();
	const actor: WorkActor = { kind: "agent", id: item.teamId };
	updateItem(tx, item, { state: "cancelled" }, at);
	recordWorkEvent(tx, {
		teamId: item.teamId,
		workItemId: item.id,
		kind: "work.cleanup",
		actor,
		detail: { outcome: "removed", auto: true, path, branch: item.branchName, branchKept: true },
		at,
	});
	recordWorkEvent(tx, {
		teamId: item.teamId,
		workItemId: item.id,
		kind: "work.cancelled",
		actor,
		detail: { from: item.state, reason: "no_changes", auto: true },
		at,
	});
}

type Settlement = "cleaned" | "kept" | "skipped" | "pending" | "none";

/**
 * After an isolated run, retire only its own untouched checkout: still on its original
 * commit and branch, no commits outside the base, and no loss or other worker to displace.
 * Never force a removal. Anything else leaves the item in progress.
 * Returns what happened (tests); never throws.
 */
export async function settleIsolatedWorkItem(
	workerNarratorId: string,
	options: { retry?: boolean; signal?: AbortSignal } = {},
): Promise<Settlement> {
	if (activeDatabaseBackend !== "sqlite" || options.signal?.aborted) return "none";
	const item = db
		.select()
		.from(teamWorkItems)
		.where(
			and(
				eq(teamWorkItems.workerNarratorId, workerNarratorId),
				eq(teamWorkItems.kind, TEAM_ISOLATED_WORK_KIND),
				eq(teamWorkItems.state, "in_progress"),
				isNotNull(teamWorkItems.worktreeResourceId),
			),
		)
		.limit(1)
		.get();
	if (!item) return "none";
	return settleItem(item, options);
}

/**
 * The Agent call that was to start an item's worker failed (before or after the subagent row
 * existed). An isolated item is settled like any isolated item — an untouched worktree is
 * removed and the item cancelled — and otherwise stays in progress with a `work.start_failed`
 * event. An item the call only attached to (an `Agent({ workdir })` into a queued item) drops
 * that worker and goes back to the queue. An item another worker holds (the call's attach was
 * refused because a concurrent call attached first) is left alone.
 */
export async function settleFailedStart(
	teamId: string,
	itemId: string,
	subagentId: string | null,
	actor: WorkActor,
): Promise<Settlement | "requeued"> {
	if (activeDatabaseBackend !== "sqlite") return "none";
	const item = db
		.select()
		.from(teamWorkItems)
		.where(and(eq(teamWorkItems.id, itemId), eq(teamWorkItems.teamId, teamId)))
		.limit(1)
		.get();
	if (!item || isFinished(item.state)) return "none";
	// Another worker holds the item (this call's attach was refused): it is that worker's now.
	if (item.workerNarratorId && item.workerNarratorId !== subagentId) return "none";
	if (item.kind === TEAM_ISOLATED_WORK_KIND) {
		if (actor.kind !== "agent" || actor.id !== teamId) return "none";
		const settled = item.worktreeResourceId ? await settleItem(item, { retry: false }) : "kept";
		if (settled !== "cleaned")
			recordWorkEvent(db, {
				teamId,
				workItemId: item.id,
				kind: "work.start_failed",
				actor,
				detail: { worker: subagentId, settled },
			});
		return settled;
	}
	if (!subagentId || item.workerNarratorId !== subagentId) return "none";
	const now = new Date().toISOString();
	db.transaction((tx) => {
		updateItem(tx, item, { workerNarratorId: null, state: "queued" }, now);
		recordWorkEvent(tx, {
			teamId,
			workItemId: item.id,
			kind: "work.start_failed",
			actor,
			detail: { worker: subagentId, from: item.state, to: "queued" },
			at: now,
		});
	});
	eventBus.emit({ type: "team:communication_changed", teamId });
	return "requeued";
}

async function settleItem(
	item: WorkItemRow,
	options: { retry?: boolean; signal?: AbortSignal },
): Promise<Settlement> {
	const signal = options.signal ?? new AbortController().signal;
	try {
		if (signal.aborted || item.kind !== TEAM_ISOLATED_WORK_KIND || item.state !== "in_progress")
			return "kept";
		if (!item.worktreeResourceId) return "none";
		if (!item.baseRef || !item.branchName) return "kept";
		const target = bindCleanupResource(cleanupItemVersion(item.teamId, item.id));
		if (
			target.updatedAt !== item.updatedAt ||
			target.resourceId !== item.worktreeResourceId ||
			target.workerNarratorId !== item.workerNarratorId ||
			target.createdBy !== item.createdBy ||
			target.state !== item.state ||
			target.kind !== item.kind ||
			target.baseRef !== item.baseRef ||
			target.branchName !== item.branchName
		)
			return "kept";
		const { path } = target;
		// The current base may already contain commits from this run. It does not prove the
		// item is empty: pin the actual starting commit as well as checking ancestry.
		const start = itemStartHead(item.id);
		if (!start) return "kept";
		const git = teamGit(path);
		const baseSha = await git.resolveCommit(itemBaseRef(itemMergeRef(item.id, item.baseRef)));
		if (signal.aborted || !baseSha) return "kept";
		const head = await git.resolveCommit("HEAD");
		if (signal.aborted || head !== start) return "kept";
		const commits = await git.countCommitsNotIn(head, [baseSha]);
		if (signal.aborted || commits !== 0) return "kept";
		const dirty = await git.uncommittedChanges();
		if (signal.aborted || dirty.count !== 0 || !dirty.exact) return "kept";
		const actor: WorkActor = { kind: "agent", id: item.teamId };
		if (!item.createdBy) {
			recordWorkEvent(db, {
				teamId: item.teamId,
				workItemId: item.id,
				kind: "work.cleanup",
				actor,
				detail: { outcome: "skipped", auto: true, code: "TEAM_NO_PERSON" },
			});
			return "skipped";
		}
		const port = await ports();
		if (signal.aborted) return "kept";
		const principal = await port.principalOf(item.createdBy);
		if (principal.userId !== item.createdBy) return "kept";
		for (let attempt = 0; ; attempt++) {
			if (signal.aborted) return "kept";
			assertTeamCleanupTarget(target);
			const plan = await port.planRemoval({
				coordinatorId: item.teamId,
				principal,
				path,
				settlingItemId: item.id,
				signal,
			});
			if (signal.aborted) return "kept";
			const blocker = plan.blockers[0]?.code;
			if (
				blocker &&
				options.retry !== false &&
				SETTLE_BLOCKERS_TO_RETRY.has(blocker) &&
				attempt < SETTLE_RETRY_DELAYS_MS.length
			) {
				await new Promise<void>((resolve) => {
					const finish = () => {
						clearTimeout(timer);
						signal.removeEventListener("abort", finish);
						resolve();
					};
					const timer = setTimeout(finish, SETTLE_RETRY_DELAYS_MS[attempt]);
					signal.addEventListener("abort", finish, { once: true });
					if (signal.aborted) finish();
				});
				continue;
			}
			if (
				!plan.digest ||
				!matchesCleanupTarget(plan, target) ||
				!automaticRemovalEligible(plan, "settle") ||
				plan.worktree.mode !== "remove" ||
				plan.worktree.head !== start ||
				plan.dependents.some((dependent) => dependent.id !== target.workerNarratorId)
			) {
				recordWorkEvent(db, {
					teamId: item.teamId,
					workItemId: item.id,
					kind: "work.cleanup",
					actor,
					detail: {
						outcome: "skipped",
						auto: true,
						code: blocker ?? plan.confirmations[0] ?? "WORKTREE_REMOVAL_BLOCKED",
					},
				});
				return "skipped";
			}
			assertTeamCleanupTarget(target);
			const removed = await port.removeWorktree({
				coordinatorId: item.teamId,
				principal,
				path,
				expectedRevision: plan.expectedRevision,
				authority: {
					kind: "settle",
					mode: "auto",
					itemId: item.id,
					path,
					digest: plan.digest,
					assertCurrent: (retired) => assertTeamCleanupTarget(target, retired),
				},
				signal,
			});
			// A dispatched removal may have committed even if cancellation arrived meanwhile.
			if (removed.outcome === "failed") {
				if (signal.aborted) return "kept";
				recordWorkEvent(db, {
					teamId: item.teamId,
					workItemId: item.id,
					kind: "work.cleanup",
					actor,
					detail: { outcome: "skipped", auto: true, code: removed.error?.code ?? "FAILED" },
				});
				return "skipped";
			}
			// finishRetirement has already committed the cancellation and both work events.
			return "cleaned";
		}
	} catch (error) {
		logger.warn("Isolated work item settle failed", {
			workItemId: item.id,
			error: error instanceof Error ? error.message : String(error),
		});
		return error instanceof AppError && error.code === "WORKTREE_REMOVAL_RECOVERY_REQUIRED"
			? "pending"
			: "kept";
	}
}

// ── Brief and decisions ─────────────────────────────────────────────────────

export function readBrief(coordinatorId: string): string {
	return requireCoordinatedTeam(coordinatorId).brief;
}

/** Replace the team brief (≤ 4 KB); recorded as `team.brief` with the agent as actor. */
export function updateBrief(input: { coordinatorId: string; text: string; actor: WorkActor }): {
	bytes: number;
	changed: boolean;
} {
	const team = requireActiveTeam(input.coordinatorId);
	const bytes = utf8Bytes(input.text);
	if (bytes > TEAM_BRIEF_MAX_BYTES)
		throw new ValidationError(
			`The team brief is at most ${TEAM_BRIEF_MAX_BYTES} bytes (this text is ${bytes})`,
		);
	if (input.text === team.brief) return { bytes, changed: false };
	const now = new Date().toISOString();
	db.transaction((tx) => {
		tx.update(projectTeams)
			.set({ brief: input.text, updatedAt: now })
			.where(eq(projectTeams.narratorId, team.teamId))
			.run();
		recordWorkEvent(tx, {
			teamId: team.teamId,
			workItemId: null,
			kind: "team.brief",
			actor: input.actor,
			detail: { bytes },
			at: now,
		});
	});
	return { bytes, changed: true };
}

// ── Check-ins ───────────────────────────────────────────────────────────────

export interface CheckinClock {
	now(): number;
	after(ms: number, fn: () => void): () => void;
}

const realClock: CheckinClock = {
	now: () => Date.now(),
	after(ms, fn) {
		const timer = setTimeout(fn, ms);
		// A waiting check-in never keeps the process alive.
		timer.unref?.();
		return () => clearTimeout(timer);
	},
};

export interface CheckinWakeInput {
	teamId: string;
	minutes: number;
	note: string | null;
	locale: string;
	/** The person behind the turn that scheduled it: the check-in turn runs as them. */
	userId: string | null;
}
type CheckinWake = (input: CheckinWakeInput) => Promise<void>;

interface PendingCheckin {
	eventId: string;
	cancel: () => void;
}

/** Pinned across `--hot` reloads: one map of pending timers, one lifecycle subscription. */
const checkins = hotSafe("narrafork.teams.checkins", () => ({
	clock: realClock as CheckinClock,
	wake: null as CheckinWake | null,
	/** One pending check-in per team: a new one replaces it. */
	pending: new Map<string, PendingCheckin>(),
	/** The running lifecycle subscription's stop function. */
	stopLifecycle: null as (() => void | Promise<void>) | null,
	stopped: false,
	controller: new AbortController(),
	pendingWork: new Set<Promise<unknown>>(),
	failed: false,
}));
// Hot evaluations can inherit the pre-drain lifecycle state.
checkins.controller ??= new AbortController();
checkins.pendingWork ??= new Set();
checkins.stopped ??= false;
checkins.failed ??= false;

function trackTeamLifecycleWork<T>(work: Promise<T>): Promise<T> {
	checkins.pendingWork.add(work);
	void work.then(
		() => checkins.pendingWork.delete(work),
		() => {
			checkins.failed = true;
			checkins.pendingWork.delete(work);
		},
	);
	return work;
}

/** Replace the clock and the wake (tests); nulls restore production. */
export function setCheckinSeamsForTests(seams: {
	clock?: CheckinClock | null;
	wake?: CheckinWake | null;
}): void {
	if (seams.clock !== undefined) checkins.clock = seams.clock ?? realClock;
	if (seams.wake !== undefined) checkins.wake = seams.wake;
}

export function resetCheckinsForTests(): void {
	for (const pending of checkins.pending.values()) pending.cancel();
	checkins.pending.clear();
	checkins.stopped = false;
	checkins.controller = new AbortController();
	checkins.failed = false;
}

/** Pending check-ins (tests and status). */
export function pendingCheckinCount(teamId?: string): number {
	return teamId ? (checkins.pending.has(teamId) ? 1 : 0) : checkins.pending.size;
}

/** Drop a team's pending check-in (its coordinator was archived or deleted). */
export function cancelCheckin(teamId: string): boolean {
	const pending = checkins.pending.get(teamId);
	if (!pending) return false;
	pending.cancel();
	checkins.pending.delete(teamId);
	return true;
}

async function defaultCheckinWake(input: CheckinWakeInput, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return;
	const { checkinText } = await import("../../lib/prompts/team-lead");
	if (signal.aborted) return;
	const text = checkinText(input.locale === "zh-CN" ? "zh-CN" : "en", input.minutes, input.note);
	const { deliverInjection } = await import("../narrator-injection");
	if (signal.aborted) return;
	await deliverInjection(input.teamId, {
		content: text,
		source: "team_checkin",
		body: { kind: "prose", text },
		schedule: "wakeIfIdle",
		createdBy: input.userId,
		executionPrincipal: { version: 1, userId: input.userId },
	});
}

/** Whether the team still exists, is active and its coordinator is not archived. */
function teamIsActive(teamId: string): boolean {
	const row = db
		.select({ status: projectTeams.status, coordinator: narrators.status })
		.from(projectTeams)
		.innerJoin(narrators, eq(narrators.id, projectTeams.narratorId))
		.where(eq(projectTeams.narratorId, teamId))
		.limit(1)
		.get();
	return row?.status === "active" && row.coordinator !== "archived";
}

function arm(eventId: string, dueAt: number, input: CheckinWakeInput): void {
	const { teamId } = input;
	const signal = checkins.controller.signal;
	if (checkins.stopped || signal.aborted) return;
	checkins.pending.get(teamId)?.cancel();
	const cancel = checkins.clock.after(Math.max(0, dueAt - checkins.clock.now()), () => {
		if (checkins.stopped || signal.aborted) return;
		const current = checkins.pending.get(teamId);
		if (current?.eventId !== eventId) return;
		checkins.pending.delete(teamId);
		try {
			// Archived or deleted meanwhile: nothing to wake.
			if (!teamIsActive(teamId)) return;
			recordWorkEvent(db, {
				teamId,
				workItemId: null,
				kind: "team.checkin",
				actor: { kind: "system", id: null },
				detail: { fired: eventId },
			});
		} catch (error) {
			logger.warn("Team check-in could not fire", { teamId, error: String(error) });
			return;
		}
		void trackTeamLifecycleWork(
			Promise.resolve().then(() => {
				if (signal.aborted) return;
				return checkins.wake ? checkins.wake(input) : defaultCheckinWake(input, signal);
			}),
		).catch((error) => {
			logger.warn("Team check-in wake failed", { teamId, error: String(error) });
		});
	});
	checkins.pending.set(teamId, { eventId, cancel });
}

/**
 * Schedule one wake-up of the coordinator after `minutes` (5 minutes to 1 day). A team has at
 * most one pending check-in: scheduling another replaces it. The schedule is recorded as a
 * `team.checkin` event (`dueAt`, the scheduling person), so a restart or an unarchive re-arms it.
 */
export function scheduleCheckin(input: {
	coordinatorId: string;
	minutes: number;
	note?: string;
	locale: string;
	actor: WorkActor;
	/** The person behind the scheduling turn. */
	userId: string | null;
}): { dueAt: string; replaced: boolean } {
	if (checkins.stopped)
		throw new AppError("Team maintenance is stopping", 503, "TEAM_MAINTENANCE_STOPPED");
	const team = requireActiveTeam(input.coordinatorId);
	if (
		!Number.isInteger(input.minutes) ||
		input.minutes < TEAM_CHECKIN_MIN_MINUTES ||
		input.minutes > TEAM_CHECKIN_MAX_MINUTES
	)
		throw new ValidationError(
			`minutes must be a whole number from ${TEAM_CHECKIN_MIN_MINUTES} to ${TEAM_CHECKIN_MAX_MINUTES}`,
		);
	const note = input.note?.trim().slice(0, 500) || null;
	const dueAtMs = checkins.clock.now() + input.minutes * 60_000;
	const dueAt = new Date(dueAtMs).toISOString();
	const previous = checkins.pending.get(team.teamId);
	const replaced = Boolean(previous);
	const eventId = recordWorkEvent(db, {
		teamId: team.teamId,
		workItemId: null,
		kind: "team.checkin",
		actor: input.actor,
		detail: {
			dueAt,
			minutes: input.minutes,
			note,
			locale: input.locale,
			userId: input.userId,
			// The check-in this one replaces: a restart must not take that one up again.
			...(previous ? { replaces: previous.eventId } : {}),
		},
	});
	arm(eventId, dueAtMs, {
		teamId: team.teamId,
		minutes: input.minutes,
		note,
		locale: input.locale,
		userId: input.userId,
	});
	return { dueAt, replaced };
}

/** Check-in events of one team a restart looks at (newest first, within the last day). */
const CHECKIN_REARM_SCAN = 200;

/**
 * Re-arm one team's pending check-in of the last day; true when one was armed.
 *
 * Pending is decided by references, never by which row sorts last: events written in the same
 * millisecond have no order. A scheduling event (`dueAt`) is pending unless a firing names it
 * (`fired`) or a later scheduling event replaced it (`replaces`). Should more than one remain,
 * the latest due time wins (then the larger id, only to be deterministic).
 */
export function rearmCheckin(teamId: string): boolean {
	if (checkins.stopped || activeDatabaseBackend !== "sqlite" || checkins.pending.has(teamId))
		return false;
	if (!teamIsActive(teamId)) return false;
	const since = new Date(checkins.clock.now() - CHECKIN_LOOKBACK_MS).toISOString();
	const rows = db
		.select({ id: teamWorkEvents.id, detail: teamWorkEvents.detailJson })
		.from(teamWorkEvents)
		.where(
			and(
				eq(teamWorkEvents.teamId, teamId),
				eq(teamWorkEvents.kind, "team.checkin"),
				gte(teamWorkEvents.createdAt, since),
			),
		)
		.orderBy(desc(teamWorkEvents.createdAt), desc(teamWorkEvents.id))
		.limit(CHECKIN_REARM_SCAN)
		.all();
	const consumed = new Set<string>();
	for (const row of rows) {
		for (const key of ["fired", "replaces"] as const) {
			const ref = row.detail?.[key];
			if (typeof ref === "string") consumed.add(ref);
		}
	}
	const pending = rows
		.flatMap((row) => {
			const detail = row.detail;
			if (!detail || typeof detail.dueAt !== "string" || consumed.has(row.id)) return [];
			const dueAt = Date.parse(detail.dueAt);
			return Number.isNaN(dueAt) ? [] : [{ id: row.id, detail, dueAt }];
		})
		.sort((a, b) => b.dueAt - a.dueAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))[0];
	if (!pending) return false;
	const { detail } = pending;
	arm(pending.id, pending.dueAt, {
		teamId,
		minutes: typeof detail.minutes === "number" ? detail.minutes : 0,
		note: typeof detail.note === "string" ? detail.note : null,
		locale: typeof detail.locale === "string" ? detail.locale : "en",
		userId: typeof detail.userId === "string" ? detail.userId : null,
	});
	return true;
}

/**
 * Re-arm the check-ins a restart dropped: per active team, its newest `team.checkin` event of
 * the last day, unless that event is a firing. A due time already passed fires at once.
 * Bounded: at most 500 teams, and per team a `(team_id, created_at)` range of one day.
 */
export function rearmCheckins(): number {
	if (checkins.stopped || activeDatabaseBackend !== "sqlite") return 0;
	const teams = db
		.select({ id: projectTeams.narratorId })
		.from(projectTeams)
		.where(eq(projectTeams.status, "active"))
		.orderBy(asc(projectTeams.narratorId))
		.limit(500)
		.all();
	let armed = 0;
	for (const team of teams) if (rearmCheckin(team.id)) armed++;
	return armed;
}

// ── Startup ─────────────────────────────────────────────────────────────────

/**
 * Follow the team sessions: when the first-level subagent of an isolated item ends a run,
 * settle the item; when a coordinator is archived or deleted, drop its pending check-in, and
 * re-arm it on unarchive. Also re-arms pending check-ins. Idempotent across `--hot` reloads
 * (a previous subscription is stopped first). Returns the stop function.
 */
export function startTeamWorkLifecycle(): () => Promise<void> {
	const previousStop = checkins.stopLifecycle;
	void Promise.resolve(previousStop?.()).catch((error) =>
		logger.warn("Previous team lifecycle did not drain", { error: String(error) }),
	);
	if (previousStop) {
		for (const pending of checkins.pending.values()) pending.cancel();
		checkins.pending.clear();
	}
	checkins.stopped = false;
	const controller = new AbortController();
	checkins.controller = controller;
	let stopped = false;
	const isTeam = (narratorId: string) => {
		try {
			return Boolean(
				db
					.select({ id: projectTeams.narratorId })
					.from(projectTeams)
					.where(eq(projectTeams.narratorId, narratorId))
					.limit(1)
					.get(),
			);
		} catch {
			return false;
		}
	};
	const onCompleted = (event: { narratorId: string; parentNarratorId: string }) => {
		if (stopped || activeDatabaseBackend !== "sqlite") return;
		if (isTeam(event.parentNarratorId))
			void trackTeamLifecycleWork(
				settleIsolatedWorkItem(event.narratorId, { signal: controller.signal }),
			);
	};
	const onStatus = (event: { narratorId: string; status: string }) => {
		if (stopped || activeDatabaseBackend !== "sqlite") return;
		if (event.status === "archived") cancelCheckin(event.narratorId);
		else if (!checkins.pending.has(event.narratorId) && isTeam(event.narratorId)) {
			try {
				rearmCheckin(event.narratorId);
			} catch (error) {
				logger.warn("Team check-in could not be re-armed", { error: String(error) });
			}
		}
	};
	const onDeleted = (event: { narratorId: string }) => {
		cancelCheckin(event.narratorId);
	};
	let off = () => {};
	void import("../../lib/event-bus").then(({ eventBus }) => {
		if (stopped) return;
		eventBus.on("narrator:subagent_completed", onCompleted);
		eventBus.on("narrator:status_changed", onStatus);
		eventBus.on("narrator:deleted", onDeleted);
		off = () => {
			eventBus.off("narrator:subagent_completed", onCompleted);
			eventBus.off("narrator:status_changed", onStatus);
			eventBus.off("narrator:deleted", onDeleted);
		};
	});
	try {
		rearmCheckins();
	} catch (error) {
		logger.warn("Team check-ins could not be re-armed", { error: String(error) });
	}
	const stop = async () => {
		stopped = true;
		controller.abort();
		try {
			off();
		} catch {
			checkins.failed = true;
		}
		if (checkins.stopLifecycle === stop) {
			checkins.stopped = true;
			for (const pending of checkins.pending.values()) {
				try {
					pending.cancel();
				} catch {
					checkins.failed = true;
				}
			}
			checkins.pending.clear();
			checkins.stopLifecycle = null;
		}
		while (checkins.pendingWork.size) await Promise.allSettled([...checkins.pendingWork]);
		if (checkins.failed) throw new Error("Team lifecycle work did not drain successfully");
	};
	checkins.stopLifecycle = stop;
	return stop;
}
