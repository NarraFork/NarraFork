/**
 * Merging a ready work item back into its base (M), on a member's request from the team page.
 *
 * Hard constraint: never obstruct anyone's work. NarraFork never switches a branch, never touches
 * a working tree or an index, never leaves merge or conflict state in a checkout, and never moves
 * a checked-out base with `update-ref`. The git runs in a background job (the route records
 * `work.merge_requested` and answers 202), with timeouts, outside any SQLite transaction; one
 * in-memory mutex per project serializes merges there (nothing else waits on it) and one job per
 * item runs at a time. While a job holds an item, 退回 and the coordinator's review, ready, sync
 * and cancel are refused with 409 `TEAM_WORK_ITEM_MERGING` (`team-merge-guard.ts`).
 *
 * The local flow (`team-git-write.ts`), used whenever origin is not on GitHub:
 *  1. the item is ready, its team active, its worker not running, its branch tip still the head
 *     recorded at ready, the base a local branch, git ≥ 2.38 (the knowledge check is not run
 *     again: the head was checked at ready);
 *  2. OLD = the base; a head already inside it is merged as it is;
 *  3. `merge-tree --write-tree OLD head` (conflicts: `work.merge_failed {code: "conflict"}` with at
 *     most 50 files, the coordinator told; nothing written anywhere);
 *  4. `commit-tree` (a merge commit, the clicking person's identity, `-S` when signing is on),
 *     parked at `refs/narrafork/team-merges/<itemId>`;
 *  5. `git fetch . M:refs/heads/<base>`: fast-forwarded → `work.merged {detectedBy:
 *     "local_merge"}`, the private ref deleted, the coordinator told; refused as not a
 *     fast-forward → once more from 2, then `TEAM_MERGE_BASE_MOVED`; refused because the base is
 *     checked out → `work.merge_prepared` (the merge waits at the private ref).
 * A prepared merge is fast-forwarded only on an explicit 「在该目录中快进」 (`requestFastForward`):
 * `merge --ff-only` in that checkout, every hook off, under the checkout's worktree lock (500 ms
 * try), and only when the checkout is exactly where the merge was computed (HEAD on the base, the
 * base still OLD, no operation in progress, no index lock, no session running there, no filter
 * or hooks directory of its own). Otherwise the person runs the copyable command, and ancestry
 * notices the merge.
 *
 * A crash between moving the base and recording the merge heals by ancestry (the background pass
 * in `team-overlap.ts`, or the next request); private refs of items no longer ready are pruned at
 * startup and after each job.
 *
 * When origin is on GitHub (`team-hosting.ts`) the same request runs the PR flow instead
 * (`team-merge-pr.ts`): the item's pinned head is pushed to its branch and a pull request opened
 * (or the open one updated), and 「合并 PR」 (`requestPrMerge`) merges it there through gh. A
 * GitHub origin whose gh is missing, logged out or may not write disables the action with that
 * reason; it is never replaced by a local merge.
 */
import {
	TEAM_MERGE_ACTIVITY_ITEMS,
	TEAM_MERGE_CONFLICTS_MAX,
	TEAM_MERGE_REF_PREFIX,
	TEAM_WORK_FILES_LIMIT,
	type TeamFastForwardBlocker,
	type TeamGithubTarget,
	type TeamMergeActivity,
	type TeamMergeDisabledReason,
	type TeamMergeJobKind,
	type TeamMergeMode,
	type TeamMergePhase,
	type TeamPrMergeMethod,
	type TeamWorkMergeOutcome,
	type TeamWorkMergeResponse,
	type TeamWorkMergeSummary,
	type TeamWorkMergeView,
} from "@shared/project-teams";
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "../../db";
import {
	narrators,
	projects,
	projectTeams,
	teamWorkEvents,
	teamWorkItems,
	terminals,
	users,
} from "../../db/schema";
import { readQuery } from "../../db/worker-read";
import { AsyncMutex, worktreeLock } from "../../lib/async-mutex";
import { AppError, NotFoundError } from "../../lib/errors";
import { eventBus } from "../../lib/event-bus";
import { resolveUserGitIdentityEnv } from "../../lib/git-identity";
import { hotSafe } from "../../lib/hot-safe";
import { getUserLanguage, type Locale } from "../../lib/i18n";
import { logger } from "../../lib/logger";
import { oneLine } from "../../lib/prompts/team-coordinator-notes";
import { assertNoReplacedHistory, teamGit } from "./team-git";
import {
	canonicalCheckout,
	fastForwardCheckout,
	fastForwardCommand,
	gitVersion,
	inspectCheckout,
	peekGitVersion,
	redactUserinfo,
	supportsMergeTree,
	teamRepoGit,
} from "./team-git-write";
import { githubTargetName, pinnedGithubTarget, sameGithubTarget } from "./team-github-pin";
import {
	type GhAccess,
	hostingOf,
	hostingRevision,
	type ProjectHosting,
	peekHosting,
} from "./team-hosting";
import { claimMerging, isMerging, releaseMerging } from "./team-merge-guard";
import { prStatusRevision, pullRequestSummary } from "./team-pr-state";
import { deliverMergeNote, markMergedByLocalMerge, recordWorkEvent } from "./work-items";

type WorkItemRow = typeof teamWorkItems.$inferSelect;

/** How long a running job may take in all before it gives up (its git has its own timeouts). */
const JOB_DEADLINE_MS = 10 * 60_000;
/** Sessions in a checkout scanned for the fast-forward's "nothing runs there" check. */
const CHECKOUT_SESSIONS_SCAN = 200;
const CHECKOUT_TERMINALS_SCAN = 50;
/** Sessions in a checkout whose background tasks are counted; past it the check is incomplete. */
const CHECKOUT_PARENTS_SCAN = 2000;
const ID_CHUNK = 500;
const ACTIVITY_READ_TIMEOUT_MS = 5_000;
/** How long a prepared checkout's inspection is reused by the drawer. */
const INSPECTION_TTL_MS = 15_000;

const RUNNING = new Set(["working", "waiting"]);

/** Escape LIKE metacharacters for a prefix bound with `ESCAPE '\'`. */
const escapeLike = (value: string) => value.replace(/[\\%_]/g, (match) => `\\${match}`);
/** Outcome events read at once (fast-forward requests in between are skipped). */
const OUTCOME_SCAN = 20;
/**
 * Events after which an earlier merge outcome no longer applies (G: the pull request moving on —
 * pushed, opened, its checks or review changing, queued or closed — clears an earlier failure).
 */
const OUTCOME_KINDS = [
	"work.ready",
	"work.returned",
	"work.merge_requested",
	"work.merge_failed",
	"work.merge_prepared",
	"work.pr_pushed",
	"work.pr_opened",
	"work.pr_checks",
	"work.pr_queued",
	"work.pr_closed",
] as const;

interface MergeJob {
	itemId: string;
	teamId: string;
	projectId: string;
	job: TeamMergeJobKind;
	phase: TeamMergePhase;
	startedAt: number;
}

const state = hotSafe("narrafork.teams.mergeJobs", () => ({
	jobs: new Map<string, MergeJob>(),
	running: new Set<Promise<void>>(),
	inspections: new Map<string, PreparedInspection>(),
}));
const projectLocks = hotSafe("narrafork.teams.mergeLocks", () => new AsyncMutex());

/** The job running for an item, if any. */
export function mergeJobOf(itemId: string): Readonly<MergeJob> | null {
	return state.jobs.get(itemId) ?? null;
}

/**
 * The team summary's merge activity ({@link TeamMergeActivity}): the team's running jobs (a scan
 * of the job table, which holds only running jobs), the cached pull request reads of its first
 * {@link TEAM_MERGE_ACTIVITY_ITEMS} ready items (one `(team_id, state, id)` range, a map lookup
 * each) and the project's cached hosting (one primary-key read; never starts a read). No gh, no
 * git, no large column.
 */
export function teamMergeActivity(teamId: string, projectId: string): TeamMergeActivity {
	const parts: unknown[] = [];
	let busy = 0;
	for (const job of state.jobs.values()) {
		if (job.teamId !== teamId) continue;
		busy++;
		parts.push([job.itemId, job.job, job.phase]);
	}
	const ready = db
		.select({ id: teamWorkItems.id })
		.from(teamWorkItems)
		.where(and(eq(teamWorkItems.teamId, teamId), eq(teamWorkItems.state, "ready")))
		// The index order, stated: the same 100 in the same order on every poll.
		.orderBy(asc(teamWorkItems.id))
		.limit(TEAM_MERGE_ACTIVITY_ITEMS)
		.all();
	for (const { id } of ready) {
		const read = prStatusRevision(id);
		if (!read) continue;
		if (read.refreshing) busy++;
		parts.push([id, read.revision, read.refreshing]);
	}
	const repo = repositoryOf(projectId);
	parts.push(repo ? hostingRevision(repo) : null);
	return { busy, revision: Bun.hash(JSON.stringify(parts)).toString(36) };
}

/** Wait for every running job (tests and shutdown). */
export async function settleMergeJobs(): Promise<void> {
	while (state.running.size > 0) await Promise.allSettled([...state.running]);
}

export function resetMergeJobsForTests(): void {
	for (const itemId of state.jobs.keys()) releaseMerging(itemId);
	state.jobs.clear();
	state.inspections.clear();
}

// ── Reads ───────────────────────────────────────────────────────────────────

/** A failed job's error as the event records it. */
export class MergeFailure extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly extra: Record<string, unknown> = {},
	) {
		super(message);
	}
}

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

/**
 * The newest merge outcome of an item since it became ready (or was returned, or a new merge was
 * asked for): one indexed read of its events, newest first, at most one row.
 */
export function readMergeOutcome(itemId: string): TeamWorkMergeOutcome | null {
	const rows = db
		.select({
			kind: teamWorkEvents.kind,
			detail: teamWorkEvents.detailJson,
			at: teamWorkEvents.createdAt,
		})
		.from(teamWorkEvents)
		.where(
			and(eq(teamWorkEvents.workItemId, itemId), inArray(teamWorkEvents.kind, [...OUTCOME_KINDS])),
		)
		.orderBy(desc(teamWorkEvents.createdAt), desc(teamWorkEvents.id))
		.limit(OUTCOME_SCAN)
		.all();
	// A fast-forward's request and failure keep the prepared merge they acted on: the newest
	// failure is carried on it (its files, the reason), and the merge can be tried again.
	let fastForwardFailure: (typeof rows)[number] | null = null;
	for (const row of rows) {
		const detail = row.detail ?? {};
		const fromFastForward = detail.job === "fast_forward";
		if (row.kind === "work.merge_requested" && fromFastForward) continue;
		if (row.kind === "work.merge_failed" && fromFastForward) {
			fastForwardFailure ??= row;
			continue;
		}
		if (row.kind === "work.merge_failed") {
			const conflicts = stringList(detail.conflicts);
			return {
				kind: "failed",
				code: str(detail.code) ?? "TEAM_MERGE_FAILED",
				message: str(detail.message),
				...(conflicts ? { conflicts: conflicts.slice(0, TEAM_MERGE_CONFLICTS_MAX) } : {}),
				...(detail.more === true ? { more: true } : {}),
				at: row.at,
			};
		}
		if (row.kind === "work.merge_prepared") {
			const mergeCommit = str(detail.mergeCommit);
			const baseSha = str(detail.baseSha);
			const checkedOutAt = str(detail.checkedOutAt);
			if (!mergeCommit || !baseSha || !checkedOutAt) return null;
			const failed = fastForwardFailure?.detail ?? null;
			const files = stringList(failed?.files);
			return {
				kind: "prepared",
				mergeCommit,
				baseSha,
				checkedOutAt,
				at: row.at,
				...(failed && fastForwardFailure
					? {
							fastForwardFailure: {
								code: str(failed.code) ?? "TEAM_MERGE_FAILED",
								message: str(failed.message),
								...(files ? { files: files.slice(0, TEAM_MERGE_CONFLICTS_MAX) } : {}),
								...(str(failed.blocker) ? { blocker: str(failed.blocker) ?? undefined } : {}),
								at: fastForwardFailure.at,
							},
						}
					: {}),
			};
		}
		return null;
	}
	return null;
}

const stringList = (value: unknown): string[] | undefined =>
	Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string")
		: undefined;

/** The repository a project's merges run in: the project's directory. */
export function repositoryOf(projectId: string): string | null {
	return (
		db
			.select({ gitPath: projects.gitPath })
			.from(projects)
			.where(eq(projects.id, projectId))
			.limit(1)
			.get()?.gitPath ?? null
	);
}

/** Whether a person may write in a project (merging moves its base: members need it too). */
export async function canMergeInProject(
	projectId: string,
	principal: { userId: string; isAdmin: boolean },
): Promise<boolean> {
	const row = db
		.select({ id: projects.id, ownerUserId: projects.ownerUserId, visibility: projects.visibility })
		.from(projects)
		.where(eq(projects.id, projectId))
		.limit(1)
		.get();
	if (!row) return false;
	const { canWriteProject } = await import("../project-acl");
	return canWriteProject(row, principal);
}

/** G: whether a person may manage a project (confirm where its pull requests go). */
export async function canManageProjectOf(
	projectId: string,
	principal: { userId: string; isAdmin: boolean },
): Promise<boolean> {
	const row = db
		.select({ id: projects.id, ownerUserId: projects.ownerUserId, visibility: projects.visibility })
		.from(projects)
		.where(eq(projects.id, projectId))
		.limit(1)
		.get();
	if (!row) return false;
	const { canManageProject } = await import("../project-acl");
	return canManageProject(row, principal);
}

/** How the item would be merged now, from the cached hosting (never waits). */
export function mergeModeOf(projectId: string): TeamMergeMode {
	return modeOfHosting(cachedHosting(projectId));
}

/** The cached hosting of a project's repository (null while it is read; never waits). */
function cachedHosting(projectId: string): ProjectHosting | null | "no_repository" {
	const repo = repositoryOf(projectId);
	if (!repo) return "no_repository";
	return peekHosting(repo);
}

function modeOfHosting(hosting: ProjectHosting | null | "no_repository"): TeamMergeMode {
	if (hosting === "no_repository") return "local";
	// Not read yet, or the read failed: never assumed to be "not GitHub".
	// A redirected origin (`unsafe`) is never taken for "not GitHub" either.
	if (!hosting || hosting.kind === "unknown" || hosting.kind === "unsafe") return "checking";
	return hosting.kind === "github" ? "github" : "local";
}

type GithubHosting = Extract<ProjectHosting, { kind: "github" }>;

/**
 * G: whether pull requests may go where origin resolves now: a target a person confirmed, and
 * origin resolving to exactly it. `reason` for the summary (null when nothing pinned yet: a
 * manager confirms it first), `refusal` for a request or a job.
 */
export function githubPinCheck(
	projectId: string,
	hosting: GithubHosting,
): {
	pinned: TeamGithubTarget | null;
	reason: "github_unconfirmed" | "github_target_changed" | null;
	refusal: AppError | null;
} {
	const pinned = pinnedGithubTarget(projectId);
	if (!pinned)
		return {
			pinned,
			reason: "github_unconfirmed",
			refusal: new AppError(
				`Pull requests of this project would go to ${githubTargetName(hosting)}: a person with project manage permission confirms that repository first`,
				409,
				"TEAM_PR_TARGET_UNCONFIRMED",
			),
		};
	if (!sameGithubTarget(pinned, hosting))
		return {
			pinned,
			reason: "github_target_changed",
			refusal: new AppError(
				`origin now resolves to ${githubTargetName(hosting)}, not ${githubTargetName(pinned)} as confirmed; nothing is pushed until a project manager confirms the new repository in the project settings`,
				409,
				"TEAM_PR_REMOTE_CHANGED",
			),
		};
	return { pinned, reason: null, refusal: null };
}

/** The refusal of an `unsafe` origin, in the words read with it (logins already redacted). */
const unsafeRefusal = (hosting: { key: string; message: string }) =>
	new AppError(redactUserinfo(hosting.message), 409, "TEAM_REMOTE_CONFIG_UNSAFE");

/** G: why gh cannot serve a GitHub origin, as a disabled reason (null: it can). */
export function ghDisabledReason(access: GhAccess | undefined): TeamMergeDisabledReason | null {
	if (!access) return "checking";
	return access.ok ? null : access.reason;
}

/** G: a request-time refusal for a GitHub origin gh cannot serve (409). */
export function ghRefusal(access: GhAccess | undefined): AppError | null {
	const reason = ghDisabledReason(access);
	if (!reason) return null;
	const text: Record<string, [string, string]> = {
		checking: ["TEAM_MERGE_HOSTING_UNKNOWN", "gh is still being checked on the host; try again"],
		gh_missing: [
			"TEAM_PR_GH_MISSING",
			"Origin is on GitHub, but gh is not installed on the host: install it and run gh auth login there",
		],
		gh_logged_out: [
			"TEAM_PR_GH_LOGGED_OUT",
			"gh is not logged in to this GitHub host: run gh auth login on the host",
		],
		gh_no_permission: [
			"TEAM_PR_GH_NO_PERMISSION",
			"gh's account on the host may not write to this repository",
		],
		gh_repo_archived: ["TEAM_PR_REPO_ARCHIVED", "The repository is archived on GitHub"],
		gh_unavailable: [
			"TEAM_PR_GH_UNAVAILABLE",
			`gh could not read the repository${access && !access.ok && access.message ? `: ${access.message}` : ""}`,
		],
	};
	const [code, message] = text[reason] ?? ["TEAM_PR_GH_UNAVAILABLE", "gh cannot be used"];
	return new AppError(message, 409, code);
}

/** A base given as a remote-tracking ref (`origin/main`): a local merge cannot move it. */
export function isRemoteTrackingBase(base: string): boolean {
	return (
		base.startsWith("refs/remotes/") || base.startsWith("remotes/") || base.startsWith("origin/")
	);
}

/**
 * A ready item's merge state as cards show it, without git: the job table, the newest outcome
 * event, the cached hosting and git version.
 */
export function mergeSummaryOf(input: {
	item: Pick<WorkItemRow, "id" | "state" | "baseRef" | "projectId"> &
		Partial<Pick<WorkItemRow, "headSha">>;
	baseBranch: string;
	teamActive: boolean;
	workerRunning: boolean;
	member: boolean;
	/** G: the caller may manage the project (confirm where pull requests go). */
	manager?: boolean;
	outcome?: TeamWorkMergeOutcome | null;
	mode?: TeamMergeMode;
}): TeamWorkMergeSummary {
	const job = state.jobs.get(input.item.id) ?? null;
	const outcome = input.outcome === undefined ? readMergeOutcome(input.item.id) : input.outcome;
	const hosting = cachedHosting(input.item.projectId);
	const mode = input.mode ?? modeOfHosting(hosting);
	const base = input.item.baseRef ?? input.baseBranch;
	const version = peekGitVersion();
	const github =
		hosting && hosting !== "no_repository" && hosting.kind === "github" ? hosting : null;
	let reason: TeamMergeDisabledReason | null = null;
	if (input.item.state !== "ready") reason = "not_ready";
	else if (!input.teamActive) reason = "team_archived";
	else if (job || isMerging(input.item.id)) reason = "merging";
	else if (input.workerRunning) reason = "worker_running";
	else if (mode === "checking")
		reason =
			hosting && hosting !== "no_repository" && hosting.kind === "unsafe"
				? "remote_config_unsafe"
				: "checking";
	else if (mode === "github") reason = ghDisabledReason(github?.gh);
	else if (isRemoteTrackingBase(base)) reason = "base_remote";
	else if (version !== undefined && !supportsMergeTree(version)) reason = "git_too_old";
	// G: where pull requests go must be confirmed (a manager confirms it from 「发起 PR」).
	const pin = mode === "github" && github ? githubPinCheck(input.item.projectId, github) : null;
	const pinned = pin?.reason === null;
	if (reason === null && pin?.reason === "github_target_changed") reason = pin.reason;
	if (reason === null && pin?.reason === "github_unconfirmed" && !input.manager)
		reason = pin.reason;
	// G: the pull request as last read (a cache; no gh on this path).
	const pr =
		mode === "github"
			? pullRequestSummary({
					itemId: input.item.id,
					headSha: input.item.headSha ?? null,
					methods: github?.gh?.ok ? github.gh.methods : [],
					mayMerge: input.member && reason === null && pinned,
					member: input.member,
					// Only a pull request in the repository origin resolves to now (the confirmed one
					// whenever anything may run) is the item's; one left in a repository origin
					// pointed to before is not, and 「发起 PR」 opens one here.
					target: github ? { host: github.host, owner: github.owner, repo: github.repo } : null,
				})
			: null;
	return {
		mode,
		phase: job?.phase ?? null,
		job: job?.job ?? null,
		outcome:
			outcome?.kind === "prepared"
				? "prepared"
				: outcome?.kind === "failed"
					? outcome.code === "conflict"
						? "conflict"
						: "failed"
					: null,
		canMerge: input.member && reason === null,
		disabledReason: reason,
		...(mode === "github"
			? {
					pr,
					github: {
						target: github ? githubTargetName(github) : null,
						pinned: pin?.pinned ? githubTargetName(pin.pinned) : null,
						canConfirm: input.manager === true,
					},
				}
			: {}),
	};
}

/**
 * What runs in a person's checkout (the directory or below, outside its `.worktrees/`): sessions
 * working or waiting by status (an indexed status read, then the directory), sessions the runtime
 * holds busy (the in-memory registries), and sessions with active background tasks; plus the
 * NarraFork terminals open there (a warning only). Reads that are not indexed by directory run on
 * the read worker. A scan that reaches its cap leaves the answer `incomplete`: the fast-forward
 * is then refused rather than run on a partial check.
 */
async function checkoutActivity(
	dir: string,
	options: { backgroundTasks: boolean },
): Promise<{ running: number; terminals: number; incomplete: boolean }> {
	const root = await canonicalCheckout(dir);
	const prefix = `${root.replace(/\/+$/, "")}/`;
	const pattern = `${escapeLike(prefix)}%`;
	const nested = `${escapeLike(`${prefix}.worktrees/`)}%`;
	const inCheckout = and(
		or(eq(narrators.cwd, root), sql`${narrators.cwd} like ${pattern} escape '\\'`),
		sql`${narrators.cwd} not like ${nested} escape '\\'`,
	);
	const read = (maxRows: number, diagnosticSource: string) => ({
		executionPolicy: "worker-required" as const,
		maxRows,
		timeoutMs: ACTIVITY_READ_TIMEOUT_MS,
		diagnosticSource,
	});
	let incomplete = false;
	const running = new Set<string>();
	// 1. Working or waiting by status: the status index first, then the directory.
	const byStatus = await readQuery(
		db
			.select({ id: narrators.id })
			.from(narrators)
			.where(and(inArray(narrators.status, ["working", "waiting"]), inCheckout))
			.limit(CHECKOUT_SESSIONS_SCAN + 1),
		read(CHECKOUT_SESSIONS_SCAN + 1, "teams.merge.running"),
	);
	if (byStatus.length > CHECKOUT_SESSIONS_SCAN) incomplete = true;
	for (const row of byStatus) running.add(row.id);
	// 2. Busy in the runtime (a loop, a pending permission, a claim) whatever the stored status.
	const { listRuntimeBusyNarratorIds } = await import("../narrator-session-state");
	const busy = listRuntimeBusyNarratorIds().filter((id) => !running.has(id));
	for (let index = 0; index < busy.length; index += ID_CHUNK) {
		const ids = busy.slice(index, index + ID_CHUNK);
		for (const row of db
			.select({ id: narrators.id })
			.from(narrators)
			.where(and(inArray(narrators.id, ids), inCheckout))
			.limit(ids.length)
			.all())
			running.add(row.id);
	}
	// 3. Active background tasks of any session there, idle or not.
	if (options.backgroundTasks) {
		const sessions = await readQuery(
			db
				.select({ id: narrators.id })
				.from(narrators)
				.where(inCheckout)
				.orderBy(asc(narrators.id))
				.limit(CHECKOUT_PARENTS_SCAN + 1),
			read(CHECKOUT_PARENTS_SCAN + 1, "teams.merge.sessions"),
		);
		if (sessions.length > CHECKOUT_PARENTS_SCAN) incomplete = true;
		const { backgroundTaskService } = await import("../background-task-service");
		// No background task store (nothing was ever started in this process): none run.
		const active = await backgroundTaskService
			.countActiveByParentBatch(sessions.slice(0, CHECKOUT_PARENTS_SCAN).map((row) => row.id))
			.catch((error) => {
				logger.debug("Background tasks in a checkout could not be counted", {
					error: error instanceof Error ? error.message : String(error),
				});
				return new Map<string, number>();
			});
		for (const [id, count] of active) if (count > 0) running.add(id);
	}
	const open = db
		.select({ id: terminals.id })
		.from(terminals)
		.where(or(eq(terminals.cwd, root), sql`${terminals.cwd} like ${pattern} escape '\\'`))
		.limit(CHECKOUT_TERMINALS_SCAN)
		.all();
	return { running: running.size, terminals: open.length, incomplete };
}

/** Blockers under which the copyable command is not offered (it would not apply as prepared). */
const NO_COMMAND_BLOCKERS: ReadonlySet<TeamFastForwardBlocker> = new Set([
	"not_on_base",
	"other_repository",
	"altered_history",
	"stale",
	"unreadable",
	"unsafe_path",
]);

interface PreparedInspection {
	at: number;
	key: string;
	blocker: TeamFastForwardBlocker | null;
	running: number;
	terminals: number;
	/** What the fast-forward changes in that checkout: base → merge commit, bounded. */
	files: string[];
	filesMore: boolean;
}

/** The drawer's check of a prepared checkout, reused for a few seconds. */
async function inspectPrepared(
	itemId: string,
	base: string,
	prepared: Extract<TeamWorkMergeOutcome, { kind: "prepared" }>,
	repo: string | null,
): Promise<PreparedInspection> {
	const key = `${prepared.mergeCommit}:${prepared.baseSha}:${prepared.checkedOutAt}`;
	const cached = state.inspections.get(itemId);
	if (cached && cached.key === key && Date.now() - cached.at < INSPECTION_TTL_MS) return cached;
	const checked = repo
		? await inspectCheckout(prepared.checkedOutAt, base, prepared.baseSha, { repo })
		: ("unreadable" as const);
	// A replacement in the merge commit's history or files: the command would leave the
	// person's git showing changes nobody made.
	const blocker =
		checked ??
		(repo
			? await assertNoReplacedHistory(repo, [prepared.mergeCommit]).then(
					() => null,
					(error: unknown) =>
						error instanceof AppError && error.code === "TEAM_GIT_REPLACED_HISTORY"
							? ("altered_history" as const)
							: ("unreadable" as const),
				)
			: null);
	const activity = await checkoutActivity(prepared.checkedOutAt, { backgroundTasks: false }).catch(
		() => ({ running: 0, terminals: 0, incomplete: true }),
	);
	// The files the fast-forward writes there: everything from the base it was prepared on to the
	// merge commit, upstream changes included (not the item's own review diff).
	const changes = repo
		? await teamGit(repo)
				.numstat(prepared.baseSha, prepared.mergeCommit)
				.catch(() => null)
		: null;
	const entry: PreparedInspection = {
		at: Date.now(),
		key,
		blocker:
			blocker ??
			(activity.running > 0 || activity.incomplete ? ("sessions_running" as const) : null),
		running: activity.running,
		terminals: activity.terminals,
		files: (changes?.files ?? []).slice(0, TEAM_WORK_FILES_LIMIT).map((file) => file.path),
		filesMore: !changes || changes.truncated || changes.files.length > TEAM_WORK_FILES_LIMIT,
	};
	state.inspections.set(itemId, entry);
	if (state.inspections.size > 200) {
		const oldest = state.inspections.keys().next().value;
		if (oldest !== undefined) state.inspections.delete(oldest);
	}
	return entry;
}

/** A ready item's merge state in the drawer: the summary, the outcome in full, the fast-forward. */
export async function mergeViewOf(input: {
	item: WorkItemRow;
	baseBranch: string;
	teamActive: boolean;
	workerRunning: boolean;
	member: boolean;
	manager?: boolean;
}): Promise<TeamWorkMergeView> {
	const outcome = readMergeOutcome(input.item.id);
	const summary = mergeSummaryOf({ ...input, outcome });
	const view: TeamWorkMergeView = { ...summary, detail: outcome };
	if (outcome?.kind === "prepared") {
		const base = input.item.baseRef ?? input.baseBranch;
		const repo = repositoryOf(input.item.projectId);
		const inspected = await inspectPrepared(input.item.id, base, outcome, repo).catch(
			(): PreparedInspection => ({
				at: 0,
				key: "",
				blocker: "unreadable",
				running: 0,
				terminals: 0,
				files: [],
				filesMore: true,
			}),
		);
		view.fastForward = {
			available: inspected.blocker === null,
			blocker: inspected.blocker,
			runningSessions: inspected.running,
			terminals: inspected.terminals,
			// Off the base (or another repository, or stale) the command would not apply as
			// prepared: the blocker is shown instead.
			command:
				inspected.blocker && NO_COMMAND_BLOCKERS.has(inspected.blocker)
					? null
					: fastForwardCommand(outcome.checkedOutAt, base, outcome.mergeCommit),
			files: inspected.files,
			filesMore: inspected.filesMore,
		};
	}
	return view;
}

// ── Requests ────────────────────────────────────────────────────────────────

interface Requester {
	userId: string | null;
}

export interface JobContext extends Requester {
	itemId: string;
	teamId: string;
	projectId: string;
	/** When `work.merge_requested` was recorded (ms): outcomes are recorded strictly after it. */
	requestedAt?: number;
	/** What the job does (kept on its failure, so a failed fast-forward keeps the prepared merge). */
	job?: MergeJob["job"];
	/** G: the merge method a 「合并 PR」 asked for. */
	method?: TeamPrMergeMethod;
}

let jobDeadlineMs = JOB_DEADLINE_MS;

/** Shorten the job deadline (tests); null restores it. */
export function setMergeDeadlineForTests(ms: number | null): void {
	jobDeadlineMs = ms ?? JOB_DEADLINE_MS;
}

/** An outcome's timestamp: never in the same millisecond as its request, so it reads as newer. */
export function outcomeAt(context: JobContext): string {
	return new Date(Math.max(Date.now(), (context.requestedAt ?? 0) + 1)).toISOString();
}

function teamRow(teamId: string) {
	return db
		.select({
			status: projectTeams.status,
			baseBranch: projectTeams.baseBranch,
			projectId: projectTeams.projectId,
			coordinator: narrators.status,
		})
		.from(projectTeams)
		.innerJoin(narrators, eq(narrators.id, projectTeams.narratorId))
		.where(eq(projectTeams.narratorId, teamId))
		.limit(1)
		.get();
}

function itemRow(teamId: string, itemId: string): WorkItemRow | null {
	return (
		db
			.select()
			.from(teamWorkItems)
			.where(and(eq(teamWorkItems.id, itemId), eq(teamWorkItems.teamId, teamId)))
			.limit(1)
			.get() ?? null
	);
}

function workerRunning(item: Pick<WorkItemRow, "workerNarratorId">): boolean {
	if (!item.workerNarratorId) return false;
	const worker = db
		.select({ status: narrators.status })
		.from(narrators)
		.where(eq(narrators.id, item.workerNarratorId))
		.limit(1)
		.get();
	return !!worker && RUNNING.has(worker.status);
}

/** The cheap checks a request makes before a job starts (the job checks again). */
export function requireMergeable(teamId: string, itemId: string) {
	const team = teamRow(teamId);
	if (!team) throw new NotFoundError("Team", teamId);
	if (team.status !== "active" || team.coordinator === "archived")
		throw new AppError("This team is archived; nothing can change", 409, "TEAM_ARCHIVED");
	const item = itemRow(teamId, itemId);
	if (!item) throw new NotFoundError("Work item", itemId);
	if (item.state !== "ready")
		throw new AppError(
			`Work item ${item.id} is ${item.state}; only a ready item can be merged`,
			409,
			"TEAM_WORK_ITEM_NOT_READY",
		);
	if (isMerging(item.id) || state.jobs.has(item.id))
		throw new AppError(
			`Work item ${item.id} is being merged right now`,
			409,
			"TEAM_WORK_ITEM_MERGING",
		);
	if (workerRunning(item))
		throw new AppError(
			`The worker of work item ${item.id} is running; merge once it has stopped`,
			409,
			"TEAM_WORK_ITEM_WORKER_RUNNING",
		);
	return { team, item };
}

export function startJob(
	context: JobContext,
	job: MergeJob["job"],
	run: (context: JobContext, signal: AbortSignal) => Promise<void>,
	mode: TeamMergeMode = "local",
): TeamWorkMergeResponse {
	context.job = job;
	if (!claimMerging(context.itemId))
		throw new AppError(
			`Work item ${context.itemId} is being merged right now`,
			409,
			"TEAM_WORK_ITEM_MERGING",
		);
	const entry: MergeJob = {
		itemId: context.itemId,
		teamId: context.teamId,
		projectId: context.projectId,
		job,
		phase: "queued",
		startedAt: Date.now(),
	};
	state.jobs.set(context.itemId, entry);
	context.requestedAt = Date.now();
	try {
		recordWorkEvent(db, {
			teamId: context.teamId,
			workItemId: context.itemId,
			kind: "work.merge_requested",
			actor: { kind: "person", id: context.userId },
			detail: { job, mode, ...(context.method ? { method: context.method } : {}) },
			at: new Date(context.requestedAt).toISOString(),
		});
	} catch (error) {
		state.jobs.delete(context.itemId);
		releaseMerging(context.itemId);
		throw error;
	}
	eventBus.emit({ type: "team:communication_changed", teamId: context.teamId });
	const work = (async () => {
		const controller = new AbortController();
		try {
			await projectLocks.acquire(context.projectId, async () => {
				// Past the deadline the job is aborted, and the guard and the mutex are given back
				// only once it has actually stopped: every git command is killed on abort and the job
				// checks the signal between steps, before any ref moves.
				const timer = setTimeout(
					() =>
						controller.abort(
							new MergeFailure("TEAM_MERGE_TIMEOUT", "The merge took too long and was stopped"),
						),
					jobDeadlineMs,
				);
				try {
					await run(context, controller.signal);
				} finally {
					clearTimeout(timer);
				}
			});
		} catch (error) {
			recordFailure(context, controller.signal.aborted ? controller.signal.reason : error);
		} finally {
			state.jobs.delete(context.itemId);
			state.inspections.delete(context.itemId);
			releaseMerging(context.itemId);
			eventBus.emit({ type: "team:communication_changed", teamId: context.teamId });
			void pruneProjectMergeRefs(context.projectId).catch((error) =>
				logger.debug("Team merge refs were not pruned", { error: String(error) }),
			);
		}
	})();
	state.running.add(work);
	void work.finally(() => state.running.delete(work));
	return { itemId: context.itemId, job, phase: "queued" };
}

export function setPhase(itemId: string, phase: TeamMergePhase): void {
	const job = state.jobs.get(itemId);
	if (job) job.phase = phase;
}

/** Record a failed job as `work.merge_failed` (never throws). */
export function recordFailure(context: JobContext, error: unknown): void {
	const failure =
		error instanceof MergeFailure
			? error
			: error instanceof AppError
				? new MergeFailure(error.code ?? "TEAM_MERGE_FAILED", error.message)
				: new MergeFailure(
						"TEAM_MERGE_FAILED",
						error instanceof Error ? error.message : String(error),
					);
	if (!(error instanceof MergeFailure))
		logger.warn("Team merge failed", {
			workItemId: context.itemId,
			error: error instanceof Error ? error.message : String(error),
		});
	try {
		recordWorkEvent(db, {
			teamId: context.teamId,
			workItemId: context.itemId,
			kind: "work.merge_failed",
			actor: { kind: "person", id: context.userId },
			detail: {
				code: failure.code,
				message: failure.message.slice(0, 500),
				...(context.job ? { job: context.job } : {}),
				...failure.extra,
			},
			at: outcomeAt(context),
		});
	} catch (recordError) {
		logger.warn("Team merge failure could not be recorded", { error: String(recordError) });
	}
}

/**
 * A member asks to merge a ready item (`POST …/work/:itemId/merge`, write access checked by the
 * route): cheap checks, `work.merge_requested`, then the job in the background (202).
 */
export function requestMerge(input: {
	teamId: string;
	itemId: string;
	userId: string | null;
}): TeamWorkMergeResponse {
	const { team, item } = requireMergeable(input.teamId, input.itemId);
	const base = item.baseRef ?? team.baseBranch;
	const hosting = cachedHosting(team.projectId);
	const mode = modeOfHosting(hosting);
	if (hosting && hosting !== "no_repository" && hosting.kind === "unsafe")
		throw unsafeRefusal(hosting);
	// G: a GitHub origin pushes the branch and opens (or updates) its pull request instead.
	if (mode === "github" && hosting && hosting !== "no_repository" && hosting.kind === "github") {
		const refusal = ghRefusal(hosting.gh) ?? githubPinCheck(team.projectId, hosting).refusal;
		if (refusal) throw refusal;
		return startJob(
			{ itemId: item.id, teamId: input.teamId, projectId: team.projectId, userId: input.userId },
			"pull_request",
			runMerge,
			"github",
		);
	}
	if (isRemoteTrackingBase(base))
		throw new AppError(
			`The base ${base} is a remote-tracking branch; a local merge can only move a local branch`,
			409,
			"TEAM_MERGE_BASE_REMOTE",
		);
	return startJob(
		{ itemId: item.id, teamId: input.teamId, projectId: team.projectId, userId: input.userId },
		"merge",
		runMerge,
		mode,
	);
}

/**
 * G: a member asks to merge a ready item's pull request on GitHub (`POST …/work/:itemId/pr/merge`,
 * the same access as the merge): cheap checks — origin on GitHub with a usable gh, a pull request
 * recorded, the method allowed — then the job (202).
 */
export function requestPrMerge(input: {
	teamId: string;
	itemId: string;
	userId: string | null;
	method?: TeamPrMergeMethod;
}): TeamWorkMergeResponse {
	const { team, item } = requireMergeable(input.teamId, input.itemId);
	const hosting = cachedHosting(team.projectId);
	const github =
		hosting && hosting !== "no_repository" && hosting.kind === "github" ? hosting : null;
	if (!github)
		throw new AppError(
			modeOfHosting(hosting) === "checking"
				? "Where origin is hosted is still being read; try again"
				: "This project's origin is not on GitHub: there is no pull request to merge",
			409,
			modeOfHosting(hosting) === "checking" ? "TEAM_MERGE_HOSTING_UNKNOWN" : "TEAM_PR_NOT_GITHUB",
		);
	const refusal = ghRefusal(github.gh) ?? githubPinCheck(team.projectId, github).refusal;
	if (refusal) throw refusal;
	const methods = github.gh?.ok ? github.gh.methods : [];
	const method = input.method ?? methods[0];
	if (!method || !methods.includes(method))
		throw new AppError(
			`The repository does not allow ${method ?? "any"} merges of pull requests`,
			409,
			"TEAM_PR_METHOD_NOT_ALLOWED",
		);
	return startJob(
		{
			itemId: item.id,
			teamId: input.teamId,
			projectId: team.projectId,
			userId: input.userId,
			method,
		},
		"pr_merge",
		(context, signal) =>
			import("./team-merge-pr").then(({ runPrMerge }) => runPrMerge(context, signal)),
		"github",
	);
}

/** A member asks to fast-forward a prepared merge in the checkout the base is checked out in. */
export function requestFastForward(input: {
	teamId: string;
	itemId: string;
	userId: string | null;
}): TeamWorkMergeResponse {
	const { team, item } = requireMergeable(input.teamId, input.itemId);
	const outcome = readMergeOutcome(item.id);
	if (outcome?.kind !== "prepared")
		throw new AppError(
			`Work item ${item.id} has no prepared merge to fast-forward; merge it first`,
			409,
			"TEAM_MERGE_NOT_PREPARED",
		);
	return startJob(
		{ itemId: item.id, teamId: input.teamId, projectId: team.projectId, userId: input.userId },
		"fast_forward",
		runFastForward,
	);
}

// ── The jobs ────────────────────────────────────────────────────────────────

/** Re-read everything a job relies on, under the project's mutex. */
export async function jobFacts(context: JobContext, signal: AbortSignal) {
	const team = teamRow(context.teamId);
	if (!team || team.status !== "active" || team.coordinator === "archived")
		throw new MergeFailure("TEAM_ARCHIVED", "The team was archived");
	const item = itemRow(context.teamId, context.itemId);
	if (!item) throw new MergeFailure("TEAM_WORK_ITEM_CHANGED", "The work item is gone");
	if (item.state !== "ready")
		throw new MergeFailure(
			"TEAM_WORK_ITEM_NOT_READY",
			`The work item is ${item.state}; only a ready item can be merged`,
		);
	if (!item.headSha || !item.branchName)
		throw new MergeFailure(
			"TEAM_WORK_ITEM_HEAD_UNAVAILABLE",
			"The work item has no recorded branch or head to merge; mark it ready again",
		);
	if (workerRunning(item))
		throw new MergeFailure(
			"TEAM_WORK_ITEM_WORKER_RUNNING",
			"The item's worker is running; merge once it has stopped",
		);
	const repo = repositoryOf(context.projectId);
	if (!repo) throw new MergeFailure("TEAM_PROJECT_NOT_GIT", "The project has no repository");
	const hosting = await hostingOf(repo);
	signal.throwIfAborted();
	if (hosting.kind === "unknown")
		throw new MergeFailure(
			"TEAM_MERGE_HOSTING_UNKNOWN",
			"Where origin is hosted could not be read; try again once it can (a GitHub origin is never merged locally)",
		);
	const base = item.baseRef ?? team.baseBranch;
	const git = teamRepoGit(repo, { signal });
	if (hosting.kind === "unsafe") {
		const refusal = unsafeRefusal(hosting);
		throw new MergeFailure(refusal.code ?? "TEAM_REMOTE_CONFIG_UNSAFE", refusal.message);
	}
	if (hosting.kind === "github") {
		// G: the pull request flow; gh must be able to serve it (never a local merge instead), to
		// the repository a person confirmed.
		const refusal = ghRefusal(hosting.gh) ?? githubPinCheck(context.projectId, hosting).refusal;
		if (refusal) throw new MergeFailure(refusal.code ?? "TEAM_PR_GH_UNAVAILABLE", refusal.message);
		await assertTipStill(git, item.branchName, item.headSha);
		return {
			team,
			item,
			head: item.headSha,
			branch: item.branchName,
			base,
			repo,
			git,
			hosting,
		};
	}
	if (context.job === "pr_merge")
		throw new MergeFailure(
			"TEAM_PR_NOT_GITHUB",
			"Origin is no longer on GitHub: there is no pull request to merge",
		);
	const version = await gitVersion();
	signal.throwIfAborted();
	if (!supportsMergeTree(version))
		throw new MergeFailure(
			"TEAM_MERGE_GIT_TOO_OLD",
			"git 2.38 or newer is needed to merge without touching a working tree",
		);
	if (isRemoteTrackingBase(base) || !(await git.resolve(`refs/heads/${base}`)))
		throw new MergeFailure(
			isRemoteTrackingBase(base) ? "TEAM_MERGE_BASE_REMOTE" : "TEAM_BASE_UNRESOLVED",
			`The base ${base} is not a local branch of the repository`,
		);
	const tip = await git.resolve(`refs/heads/${item.branchName}`);
	if (tip !== item.headSha)
		throw new MergeFailure(
			"TEAM_WORK_ITEM_HEAD_MOVED",
			`The branch ${item.branchName} moved since it was marked ready (head ${item.headSha.slice(0, 12)}, now ${tip ? tip.slice(0, 12) : "missing"}); mark it ready again first`,
		);
	return { team, item, head: item.headSha, branch: item.branchName, base, repo, git, hosting };
}

export type JobFacts = Awaited<ReturnType<typeof jobFacts>>;
export type GithubJobFacts = JobFacts & { hosting: Extract<ProjectHosting, { kind: "github" }> };

/**
 * The item's branch must still be the head the merge was computed from: checked right before the
 * base moves and again before the merge is recorded. A worker commit made meanwhile is never
 * closed by the merge (409-style `TEAM_WORK_ITEM_HEAD_MOVED`).
 */
export async function assertTipStill(
	git: { resolve(ref: string): Promise<string | null> },
	branch: string,
	head: string,
): Promise<void> {
	await mergeStepHook?.("tip");
	const tip = await git.resolve(`refs/heads/${branch}`);
	if (tip !== head)
		throw new MergeFailure(
			"TEAM_WORK_ITEM_HEAD_MOVED",
			`The branch ${branch} moved while it was being merged (head ${head.slice(0, 12)}, now ${tip ? tip.slice(0, 12) : "missing"}); its new commits are not in the base, so the item stays ready: mark it ready again`,
		);
}

/** Called at named points of a job (tests: something changes right there). */
let mergeStepHook: ((step: string) => Promise<void> | void) | null = null;

/** Run `hook` at each named point of a merge job (tests); null removes it. */
export function setMergeStepHookForTests(hook: ((step: string) => Promise<void> | void) | null) {
	mergeStepHook = hook;
}

export async function personOf(
	userId: string | null,
): Promise<{ name: string | null; locale: Locale }> {
	if (!userId) return { name: null, locale: "en" };
	const row = db
		.select({ username: users.username })
		.from(users)
		.where(eq(users.id, userId))
		.limit(1)
		.get();
	const locale = await getUserLanguage(userId).catch(() => "en" as const);
	return { name: row?.username ?? null, locale: locale === "zh-CN" ? "zh-CN" : "en" };
}

/** Tell the coordinator; best effort. */
export async function notify(
	context: JobContext,
	render: (locale: Locale, by: string | null) => string,
): Promise<void> {
	const person = await personOf(context.userId);
	await deliverMergeNote({
		teamId: context.teamId,
		text: render(person.locale, person.name),
		userId: context.userId,
	});
}

async function landed(
	context: JobContext,
	facts: { item: WorkItemRow; head: string; base: string; title: string; branch: string },
	mergeCommit: string | null,
	baseSha: string,
	detail: Record<string, unknown>,
): Promise<void> {
	const merged = markMergedByLocalMerge({
		itemId: facts.item.id,
		head: facts.head,
		base: baseSha,
		mergeCommit,
		expectedUpdatedAt: facts.item.updatedAt,
		actor: { kind: "person", id: context.userId },
		detail: { baseBranch: facts.base, ...detail },
	});
	if (!merged)
		throw new MergeFailure(
			"TEAM_WORK_ITEM_CHANGED",
			"The base now holds the merge, but the work item changed meanwhile; it is marked merged once its head is found in the base",
		);
	const { mergedNote } = await import("../../lib/prompts/team-lead");
	await notify(context, (locale, by) =>
		mergedNote(locale, {
			itemId: facts.item.id,
			title: facts.title,
			branch: facts.branch,
			base: facts.base,
			by,
			mergeCommit,
		}),
	);
}

async function runMerge(context: JobContext, signal: AbortSignal): Promise<void> {
	setPhase(context.itemId, "checking");
	const facts = await jobFacts(context, signal);
	// G: origin turned out to be on GitHub (the request saw the hosting still being read).
	if (facts.hosting.kind === "github") {
		const { runPullRequest } = await import("./team-merge-pr");
		return runPullRequest(context, signal, facts as GithubJobFacts);
	}
	const { item, head, branch, base, git, repo } = facts;
	const title = item.title;
	// Merge bases and "already in the base" are only answered over the real, full history.
	await git.assertTrueHistory();
	for (let attempt = 0; attempt < 2; attempt++) {
		const old = await git.resolve(`refs/heads/${base}`);
		if (!old) throw new MergeFailure("TEAM_BASE_UNRESOLVED", `The base ${base} is gone`);
		// Nothing replaced in the base's or the item's history or files: the merge (computed without
		// replacements) is what the person's own git will see there.
		await assertNoReplacedHistory(repo, [old, head]);
		if (await git.isAncestor(head, old)) {
			await assertTipStill(git, branch, head);
			await landed(context, { item, head, base, title, branch }, null, old, {
				alreadyInBase: true,
			});
			return;
		}
		setPhase(context.itemId, "merging");
		const merged = await git.mergeTree(old, head);
		if (!merged.clean) {
			const failure = new MergeFailure(
				"conflict",
				`${branch} conflicts with ${base} in ${merged.conflicts.length}${merged.more ? "+" : ""} file(s)`,
				{ conflicts: merged.conflicts, more: merged.more, base, baseSha: old, head },
			);
			recordFailure(context, failure);
			const { mergeConflictNote } = await import("../../lib/prompts/team-lead");
			await notify(context, (locale, by) =>
				mergeConflictNote(locale, {
					itemId: item.id,
					title,
					branch,
					base,
					by,
					conflicts: merged.conflicts,
					more: merged.more,
				}),
			);
			return;
		}
		const identity = await resolveUserGitIdentityEnv(context.userId).catch(() => null);
		signal.throwIfAborted();
		const mergeCommit = await git.commitTree({
			tree: merged.tree,
			parents: [old, head],
			message: `Merge team work item: ${oneLine(title, 120)} (${branch})`,
			identity,
		});
		// A clean merge can produce a tree or blob neither side had — one a replacement ref
		// rewrites. Refused here, before the private ref, the base or a recorded outcome: a
		// prepared merge its own fast-forward would refuse leaves the item stuck.
		await assertNoReplacedHistory(repo, [mergeCommit]);
		const existing = await git.resolve(`${TEAM_MERGE_REF_PREFIX}${item.id}`);
		signal.throwIfAborted();
		await git.setPrivateRef(item.id, mergeCommit, existing);
		setPhase(context.itemId, "updating");
		// The last safe point: past it the base may move, and the merge is recorded whatever the
		// deadline says.
		signal.throwIfAborted();
		await assertTipStill(git, branch, head);
		const moved = await git.fastForwardBase(mergeCommit, base);
		if (moved.outcome === "updated") {
			const now = await git.resolve(`refs/heads/${base}`);
			if (now !== mergeCommit && !(now && (await git.isAncestor(mergeCommit, now))))
				throw new MergeFailure("TEAM_MERGE_BASE_MOVED", `${base} did not take the merge`);
			// The base holds the head now; a commit made since is not in it: never closed.
			await assertTipStill(git, branch, head);
			await landed(context, { item, head, base, title, branch }, mergeCommit, mergeCommit, {});
			await git.deletePrivateRef(item.id, mergeCommit);
			return;
		}
		if (moved.outcome === "checked_out") {
			const checkedOutAt = moved.path ?? (await git.checkedOutAt(base));
			if (!checkedOutAt)
				throw new MergeFailure(
					"TEAM_MERGE_FAILED",
					`${base} is checked out somewhere git did not name`,
				);
			recordWorkEvent(db, {
				teamId: context.teamId,
				workItemId: item.id,
				kind: "work.merge_prepared",
				actor: { kind: "person", id: context.userId },
				detail: { mergeCommit, baseSha: old, checkedOutAt, head, base },
				at: outcomeAt(context),
			});
			return;
		}
		// Not a fast-forward: the base moved while the merge was computed. Once more.
	}
	throw new MergeFailure(
		"TEAM_MERGE_BASE_MOVED",
		`${base} kept moving while the merge was computed; try again`,
	);
}

async function runFastForward(context: JobContext, signal: AbortSignal): Promise<void> {
	setPhase(context.itemId, "checking");
	const facts = await jobFacts(context, signal);
	if (facts.hosting.kind === "github")
		throw new MergeFailure(
			"TEAM_MERGE_NOT_PREPARED",
			"Origin is on GitHub now: this item merges through a pull request",
		);
	const { item, head, branch, base, git, repo } = facts;
	await git.assertTrueHistory();
	const outcome = readMergeOutcome(item.id);
	if (outcome?.kind !== "prepared")
		throw new MergeFailure("TEAM_MERGE_NOT_PREPARED", "There is no prepared merge any more");
	// The checkout gets the merge commit's real files: nothing in it may be replaced.
	await assertNoReplacedHistory(repo, [outcome.mergeCommit]);
	const privateRef = `${TEAM_MERGE_REF_PREFIX}${item.id}`;
	if ((await git.resolve(privateRef)) !== outcome.mergeCommit)
		throw new MergeFailure(
			"TEAM_MERGE_NOT_PREPARED",
			"The prepared merge commit is gone; prepare the merge again",
		);
	const now = await git.resolve(`refs/heads/${base}`);
	// The person ran the command (or merged) already: nothing left to fast-forward.
	if (now && (now === outcome.mergeCommit || (await git.isAncestor(outcome.mergeCommit, now)))) {
		await assertTipStill(git, branch, head);
		await landed(
			context,
			{ item, head, base, title: item.title, branch },
			outcome.mergeCommit,
			now,
			{
				fastForwarded: "outside",
				checkedOutAt: outcome.checkedOutAt,
			},
		);
		await git.deletePrivateRef(item.id, outcome.mergeCommit);
		return;
	}
	const dir = outcome.checkedOutAt;
	signal.throwIfAborted();
	// Everything about that checkout is checked under its worktree lock, right before the merge.
	const locked = await worktreeLock.tryAcquire(
		dir,
		async () => {
			const blocker = await inspectCheckout(dir, base, outcome.baseSha, { repo, signal });
			if (blocker)
				throw new MergeFailure(
					blocker === "stale" ? "TEAM_MERGE_STALE" : "TEAM_MERGE_CHECKOUT_BLOCKED",
					blocker === "stale"
						? `${base} moved since the merge was prepared; prepare it again`
						: `The checkout at ${dir} cannot be fast-forwarded here (${blocker}); run the command yourself`,
					{ blocker },
				);
			const activity = await checkoutActivity(dir, { backgroundTasks: true });
			if (activity.running > 0 || activity.incomplete)
				throw new MergeFailure(
					"TEAM_MERGE_CHECKOUT_BUSY",
					`${activity.running} session(s) or background task(s) are running in ${dir}`,
					{ blocker: "sessions_running", runningSessions: activity.running },
				);
			signal.throwIfAborted();
			await assertTipStill(git, branch, head);
			setPhase(context.itemId, "fast_forwarding");
			return fastForwardCheckout(
				dir,
				privateRef,
				{ base, mergeCommit: outcome.mergeCommit },
				signal,
			);
		},
		500,
	);
	if (!locked.acquired)
		throw new MergeFailure(
			"GIT_WORKSPACE_BUSY",
			"Git is busy in that checkout; retry after the current operation completes",
		);
	const result = locked.value;
	if (!result.ok && result.kind === "unsafe")
		throw new MergeFailure("TEAM_MERGE_CHECKOUT_BLOCKED", result.message, {
			blocker: "local_config",
		});
	if (!result.ok)
		throw result.kind === "moved"
			? new MergeFailure("TEAM_MERGE_CHECKOUT_BLOCKED", result.message, {
					blocker: "not_on_base",
				})
			: result.kind === "incomplete"
				? new MergeFailure("TEAM_MERGE_FAST_FORWARD_INCOMPLETE", result.message, {
						files: result.files,
					})
				: new MergeFailure(
						"TEAM_MERGE_FAST_FORWARD_REFUSED",
						`git refused to fast-forward ${dir}; nothing changed: ${result.message}`,
						{ files: result.files },
					);
	const after = await git.resolve(`refs/heads/${base}`);
	if (after !== outcome.mergeCommit)
		throw new MergeFailure("TEAM_MERGE_BASE_MOVED", `${base} did not take the merge`);
	await assertTipStill(git, branch, head);
	await landed(
		context,
		{ item, head, base, title: item.title, branch },
		outcome.mergeCommit,
		outcome.mergeCommit,
		{ fastForwarded: "checkout", checkedOutAt: dir },
	);
	await git.deletePrivateRef(item.id, outcome.mergeCommit);
}

// ── Private refs ────────────────────────────────────────────────────────────

const PRUNE_PROJECTS_MAX = 200;
const PRUNE_ITEMS_CHUNK = 200;
/** Pages of private refs one prune looks at. */
const PRUNE_ROUNDS_MAX = 20;

/**
 * Delete the private merge refs of one project's items that are no longer ready (merged,
 * cancelled, returned or gone), skipping items a job holds. Each delete names the value read.
 */
export async function pruneProjectMergeRefs(projectId: string): Promise<number> {
	const repo = repositoryOf(projectId);
	if (!repo) return 0;
	const git = teamRepoGit(repo);
	let pruned = 0;
	// One page at a time: a page whose refs all belong to ready items ends it (refs are listed in
	// name order, so a later round would only see the same page again).
	for (let round = 0; round < PRUNE_ROUNDS_MAX; round++) {
		const { refs, more } = await git.listPrivateRefs();
		if (refs.length === 0) break;
		const ready = new Set<string>();
		for (let index = 0; index < refs.length; index += PRUNE_ITEMS_CHUNK) {
			const ids = refs.slice(index, index + PRUNE_ITEMS_CHUNK).map((ref) => ref.itemId);
			for (const row of db
				.select({ id: teamWorkItems.id })
				.from(teamWorkItems)
				.where(and(inArray(teamWorkItems.id, ids), eq(teamWorkItems.state, "ready")))
				.limit(PRUNE_ITEMS_CHUNK)
				.all())
				ready.add(row.id);
		}
		const prunedNow = await git.deletePrivateRefs(
			refs.filter((ref) => !ready.has(ref.itemId) && !isMerging(ref.itemId)),
		);
		pruned += prunedNow;
		if (!more || prunedNow === 0) break;
	}
	return pruned;
}

/** Prune stale private refs of every project with teams (startup; bounded). */
export async function pruneStaleMergeRefs(): Promise<number> {
	const rows = db
		.selectDistinct({ projectId: projectTeams.projectId })
		.from(projectTeams)
		.limit(PRUNE_PROJECTS_MAX)
		.all();
	let pruned = 0;
	for (const row of rows)
		pruned += await pruneProjectMergeRefs(row.projectId).catch((error) => {
			logger.debug("Team merge refs of a project were not pruned", {
				projectId: row.projectId,
				error: String(error),
			});
			return 0;
		});
	if (pruned > 0) logger.info("Pruned stale team merge refs", { pruned });
	return pruned;
}

/** Startup: prune stale private refs once, a little after start. Returns the stop function. */
export function startTeamMergeMaintenance(): () => Promise<void> {
	let stopped = false;
	const timer = setTimeout(() => {
		if (stopped) return;
		void pruneStaleMergeRefs().catch((error) =>
			logger.warn("Team merge refs were not pruned", { error: String(error) }),
		);
	}, 30_000);
	return async () => {
		stopped = true;
		clearTimeout(timer);
	};
}
