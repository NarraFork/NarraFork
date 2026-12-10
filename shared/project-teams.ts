/**
 * project-teams.ts — the wire shapes and limits of a project team (docs/PROJECT_TEAMS-PLAN.md).
 *
 * A team IS one coordinator narrator (`team` trait) inside a project: its id is the
 * coordinator's narrator id and its name is that narrator's title, so renaming the session
 * renames the team. Members are the people who may write to the coordinator; there is no
 * separate team ACL.
 *
 * Shared because the server validates against these limits and later client PRs render the
 * same shapes. Each team PR appends its own section; keep earlier sections stable.
 */

// ── P1: teams ────────────────────────────────────────────────────────────────

/** The coordinator trait lives in a leaf module the DB read worker may import. */
export { hasTeamTrait, TEAM_TRAIT } from "./team-trait";

export const TEAM_STATUSES = ["active", "archived"] as const;
export type TeamStatus = (typeof TEAM_STATUSES)[number];

/** UTF-8 byte budget of the team brief (shared rules for the coordinator and its subagents). */
export const TEAM_BRIEF_MAX_BYTES = 4 * 1024;
/** UTF-8 byte budget of the serialized team settings. */
export const TEAM_SETTINGS_MAX_BYTES = 16 * 1024;
/** Longest team name accepted at creation (the narrator title). */
export const TEAM_NAME_MAX_LENGTH = 120;

/**
 * Injection sources of the notes a session gets when it is upgraded to a team or its team is
 * disbanded (`server/services/teams/team-conversion.ts`). Written with `schedule: "none"`: they
 * inform the session and never hand it the next turn (`shared/continue-tail.ts`).
 */
export const TEAM_UPGRADE_NOTE_SOURCE = "team_upgrade";
export const TEAM_DISBAND_NOTE_SOURCE = "team_disband";
/** Longest base branch name accepted. */
export const TEAM_BRANCH_MAX_LENGTH = 200;

/**
 * Suggested limits for the coordinator's own work (plan §二.2, decision T4: all soft — never
 * refused or truncated; P2 appends a reminder to the tool result when one is exceeded).
 */
export interface CoordinatorLimits {
	/** Lines changed by one Edit/Write (the larger of old and new text). */
	editLines: number;
	/** Lines of one newly created file. */
	newFileLines: number;
	/** Files changed in one turn. */
	filesPerTurn: number;
	/** Lines returned by one Read. */
	readLines: number;
	/** Lines returned by one Grep/Glob. */
	searchLines: number;
	/** Bytes of one Bash output. */
	bashOutputBytes: number;
	/** Context usage share (percent) above which the team status suggests compacting. */
	contextPercent: number;
}

export const DEFAULT_COORDINATOR_LIMITS: Readonly<CoordinatorLimits> = Object.freeze({
	editLines: 30,
	newFileLines: 60,
	filesPerTurn: 3,
	readLines: 300,
	searchLines: 100,
	bashOutputBytes: 8 * 1024,
	contextPercent: 60,
});

/**
 * Where a team's new work items start (and what `work.sync` brings in):
 * - `remote`: `origin/<base>`, fetched into the remote-tracking ref only (never the local branch
 *   or any working tree);
 * - `local`: the local `<base>` branch as it is.
 * Unset on the team falls back to the project's default, then to `remote` when origin is on
 * GitHub and `local` otherwise ({@link TeamDetail.workStartDefault}).
 */
export const TEAM_WORK_START_MODES = ["remote", "local"] as const;
export type TeamWorkStart = (typeof TEAM_WORK_START_MODES)[number];

/** Team-level settings. Every field is optional; absent means the default. */
export interface TeamSettings {
	/** Overrides of {@link DEFAULT_COORDINATOR_LIMITS}. */
	coordinatorLimits?: Partial<CoordinatorLimits>;
	/** When true, merging back to the base waits for a person (decision T7's opt-out). */
	mergeNeedsPerson?: boolean;
	/** Where new work items start; absent follows the project default ({@link TeamWorkStart}). */
	workStart?: TeamWorkStart;
}

/**
 * A change to a team's settings (`PATCH …/teams/:teamId`): only the keys given change, merged on
 * the server into what is stored; `null` removes a key. So two people changing different settings
 * at once never overwrite each other.
 */
export type TeamSettingsPatch = { [K in keyof TeamSettings]?: TeamSettings[K] | null };

/** The effective coordinator limits of a team. */
export function effectiveCoordinatorLimits(settings: TeamSettings | null | undefined) {
	return { ...DEFAULT_COORDINATOR_LIMITS, ...(settings?.coordinatorLimits ?? {}) };
}

/** What the caller may do with a team: write = member, read = onlooker. */
export type TeamAccess = "read" | "write";

/** A team as the API returns it. The brief is only on the detail response. */
export interface TeamSummary {
	/** The coordinator narrator's id. */
	id: string;
	projectId: string;
	/** The coordinator narrator's title. */
	name: string;
	baseBranch: string;
	status: TeamStatus;
	/** The coordinator narrator's run status (idle / working / waiting / archived). */
	coordinatorStatus: string;
	createdBy: string | null;
	createdAt: string;
	updatedAt: string;
	access: TeamAccess;
	/** UTF-8 bytes of the brief, so lists can show "has a brief" without carrying it. */
	briefBytes: number;
}

export interface TeamDetail extends TeamSummary {
	brief: string;
	settings: TeamSettings;
	/**
	 * Where new work items start when the team sets nothing: the project's default, else `remote`
	 * when origin is on GitHub and `local` otherwise. Null while the repository's origin is still
	 * being looked at.
	 */
	workStartDefault?: TeamWorkStart | null;
}

export interface TeamListResponse {
	teams: TeamSummary[];
	nextCursor: string | null;
}

// ── P1: work items (tables only; P3 adds the lifecycle) ──────────────────────

export const TEAM_WORK_ITEM_STATES = [
	"queued",
	"in_progress",
	"in_review",
	"ready",
	"merged",
	"cancelled",
] as const;
export type TeamWorkItemState = (typeof TEAM_WORK_ITEM_STATES)[number];

/** States in which a work item no longer needs anything (its worktree may still be recorded). */
export const TEAM_WORK_ITEM_FINISHED_STATES: readonly TeamWorkItemState[] = ["merged", "cancelled"];

export const TEAM_REVIEW_VERDICTS = ["blocker", "clear"] as const;
export type TeamReviewVerdict = (typeof TEAM_REVIEW_VERDICTS)[number];

/** Byte budget of `team_work_items.changed_paths_json` (at most 2,000 paths). */
export const TEAM_CHANGED_PATHS_MAX_BYTES = 128 * 1024;
/** Byte budget of `team_work_events.detail_json`. */
export const TEAM_EVENT_DETAIL_MAX_BYTES = 8 * 1024;

export const TEAM_EVENT_ACTOR_KINDS = ["person", "agent", "system"] as const;
export type TeamEventActorKind = (typeof TEAM_EVENT_ACTOR_KINDS)[number];

/** Team-level event kinds recorded by P1 (overruns and decisions aside). Later PRs add their own. */
export const TEAM_LEVEL_EVENT_KINDS = [
	"team.created",
	"team.brief",
	"team.settings",
	"team.archived",
	"team.unarchived",
] as const;
export type TeamEventKind =
	| (typeof TEAM_LEVEL_EVENT_KINDS)[number]
	| CoordinatorOverrunEventKind
	| typeof TEAM_DECISION_EVENT_KIND;

// ── P2: coordinator reminders and team status ────────────────────────────────

/** The per-call limits a coordinator's tool call can go over (context use is a status note). */
export const COORDINATOR_OVERRUN_KINDS = [
	"editLines",
	"newFileLines",
	"filesPerTurn",
	"readLines",
	"searchLines",
	"bashOutputBytes",
] as const;
export type CoordinatorOverrunKind = (typeof COORDINATOR_OVERRUN_KINDS)[number];

/** Event kind prefix of a recorded overrun: `coordinator.overrun.<CoordinatorOverrunKind>`. */
export const COORDINATOR_OVERRUN_EVENT_PREFIX = "coordinator.overrun.";
export type CoordinatorOverrunEventKind =
	`${typeof COORDINATOR_OVERRUN_EVENT_PREFIX}${CoordinatorOverrunKind}`;

/**
 * A decision the coordinator took on people's behalf (plan §二.14 "决定替人做了要说"), with
 * `detail_json.summary`. The team status lists the latest few; P3's Team tool writes them.
 */
export const TEAM_DECISION_EVENT_KIND = "team.decision";

/** UTF-8 byte budget of one team status row (plan §二.2: about 6 KB). */
export const TEAM_STATUS_MAX_BYTES = 6 * 1024;
/** A long run looks at the team status again at most this often. */
export const TEAM_STATUS_CADENCE_MS = 10 * 60_000;

// ── P3: work item lifecycle ──────────────────────────────────────────────────

/**
 * The coordinator's `Team` tool actions (plan §二.4). Merging is the agents' (P1a): the
 * coordinator or a worker merges with git / gh and reports it with `work.merged`, which the
 * server checks against the base and records.
 */
export const TEAM_TOOL_ACTIONS = [
	"work.list",
	"work.create",
	"work.review",
	"work.ready",
	"work.sync",
	"work.cancel",
	/** D: replace a queued item's dependencies (`dependsOn`). */
	"work.update",
	/** P1a: record that an agent merged the item (its commit is checked to be in the base). */
	"work.merged",
	/** Q4: give one exclusive path's lock to a running member of the team (or transfer it). */
	"lock.assign",
	/** Q4: release one exclusive path's lock this team holds. */
	"lock.release",
	/** Q4: list the project's exclusive paths and who holds each. */
	"lock.status",
	"brief",
	"checkin",
	"cleanup",
	"decision",
] as const;
export type TeamToolAction = (typeof TEAM_TOOL_ACTIONS)[number];

/**
 * Kind of a work item made by `Agent({ isolation: "worktree" })`: its worktree is cleaned and the
 * item cancelled when the subagent's run ends without a commit or an uncommitted change. Items
 * made by `Team({ action: "work.create" })` keep the default kind and are never cleaned on their
 * own.
 */
export const TEAM_ISOLATED_WORK_KIND = "isolated";
/** Default kind of a work item. */
export const TEAM_DEFAULT_WORK_KIND = "change";

/** Longest work item title. */
export const TEAM_WORK_TITLE_MAX_LENGTH = 200;
/** Longest branch hint (English words naming a work item's branch) `work.create` takes. */
export const TEAM_WORK_BRANCH_HINT_MAX_LENGTH = 80;
/** Text budget (UTF-8 bytes) of a decision recorded on people's behalf. */
export const TEAM_DECISION_MAX_BYTES = 2 * 1024;
/** Bounds of a check-in delay in minutes: at least five minutes, at most one day. */
export const TEAM_CHECKIN_MIN_MINUTES = 5;
export const TEAM_CHECKIN_MAX_MINUTES = 24 * 60;
/** Most work items one `work.list` returns (open ones first). */
export const TEAM_WORK_LIST_LIMIT = 30;

/**
 * Work item and team events written by P3, each with its person or agent. A runtime list so the
 * activity feed can prove every kind has its own wording.
 */
export const TEAM_WORK_EVENT_KINDS = [
	"work.created",
	"work.started",
	"work.start_failed",
	"work.review",
	"work.ready",
	"work.sync",
	"work.cancelled",
	"work.cleanup",
	"team.checkin",
	TEAM_DECISION_EVENT_KIND,
	/** R: a person sent the item back with a reason (`TEAM_WORK_RETURNED_EVENT_KIND`). */
	"work.returned",
	/** D: the coordinator set or replaced an item's dependencies. */
	"work.dependencies_changed",
	/** P3a: the coordinator moved an unfinished item to another base (the record only). */
	"work.base_changed",
	/** D: the last dependency of a queued item merged; the coordinator was told it can start. */
	"work.unblocked",
	/** M: a member asked to merge the item (or to fast-forward a prepared merge). */
	"work.merge_requested",
	/** M: the merge did not happen (conflicts, the base or the branch moved, a refusal). */
	"work.merge_failed",
	/** M: the merge commit is ready, but the base is checked out: a person fast-forwards it. */
	"work.merge_prepared",
	/** G: the item's head was pushed to its branch on GitHub (a new or moved branch only). */
	"work.pr_pushed",
	/** G: the item's pull request was opened (or an open one found and adopted). */
	"work.pr_opened",
	/** G: the pull request's checks turned failing or passing, or its review asked for changes. */
	"work.pr_checks",
	/** G: the pull request was closed without being merged. */
	"work.pr_closed",
	/** G: GitHub accepted the merge but queued it (a merge queue or auto-merge). */
	"work.pr_queued",
] as const;
export type TeamWorkEventKind = (typeof TEAM_WORK_EVENT_KINDS)[number];

// ── P4: the team page ────────────────────────────────────────────────────────

/**
 * The board's five columns (plan §二.4) and the work item states each shows. "Review" holds
 * both items under review and items ready to merge; "done" is merged back.
 */
export const TEAM_BOARD_COLUMNS = ["queued", "in_progress", "review", "done", "cancelled"] as const;
export type TeamBoardColumn = (typeof TEAM_BOARD_COLUMNS)[number];

export const TEAM_BOARD_COLUMN_STATES: Readonly<
	Record<TeamBoardColumn, readonly TeamWorkItemState[]>
> = Object.freeze({
	queued: ["queued"],
	in_progress: ["in_progress"],
	review: ["in_review", "ready"],
	done: ["merged"],
	cancelled: ["cancelled"],
});

/** The board column a work item state belongs to. */
export function boardColumnOf(state: TeamWorkItemState): TeamBoardColumn {
	for (const column of TEAM_BOARD_COLUMNS)
		if (TEAM_BOARD_COLUMN_STATES[column].includes(state)) return column;
	return "queued";
}

/** Columns of finished items, newest change first; the others oldest first (their queue order). */
export function boardColumnIsFinished(column: TeamBoardColumn): boolean {
	return column === "done" || column === "cancelled";
}

/** Most work items one board column page returns. */
export const TEAM_BOARD_PAGE_LIMIT = 50;
/** Most team events one activity page returns. */
export const TEAM_EVENTS_PAGE_LIMIT = 50;
/**
 * Event kinds the team page shows as dividers in the coordinator conversation (team mode), and
 * the only kinds the events read's `kinds` filter accepts.
 */
export const TEAM_CONVERSATION_EVENT_KINDS = [
	"work.review",
	"work.returned",
	"work.merged",
	"work.pr_opened",
	"work.merge_failed",
] as const;
export type TeamConversationEventKind = (typeof TEAM_CONVERSATION_EVENT_KINDS)[number];
/** The detail keys a `kinds`-filtered events read keeps (a divider needs no more). */
export const TEAM_CONVERSATION_DETAIL_KEYS = [
	"verdict",
	"round",
	"pr",
	"detectedBy",
	"reopened",
] as const;
/** Most pending approvals the team page lists (plan §二.12). */
export const TEAM_APPROVALS_LIMIT = 50;
/** Most running agents the summary names (the count is capped one higher). */
export const TEAM_RUNNING_AGENTS_LIMIT = 20;
/** Most running sessions "pause all" stops in one go (coordinator + both subagent levels). */
export const TEAM_PAUSE_LIMIT = 500;
/** Characters of a tool call's input the approvals list shows. */
export const TEAM_APPROVAL_PREVIEW_CHARS = 300;
/** An event's detail is sent only when its JSON text is at most this many characters. */
export const TEAM_EVENT_DETAIL_PREVIEW_CHARS = 2304;

/** A session of the team tree, as the page names it. */
export interface TeamAgentRef {
	id: string;
	title: string | null;
	/** Narrator run status: idle / working / waiting / archived. */
	status: string;
	/**
	 * R: a running worker's newest tool call, in the summary's running list only (at most
	 * {@link TEAM_RUNNING_AGENTS_LIMIT} probes per summary), so a row's "doing now" stays live.
	 */
	activity?: TeamWorkerActivity | null;
}

/** One card on the board. Never carries the changed paths or other large columns. */
export interface TeamBoardItem {
	id: string;
	title: string;
	kind: string;
	state: TeamWorkItemState;
	branch: string | null;
	baseRef: string | null;
	/** The recorded head commit, abbreviated to 12 characters. */
	headSha: string | null;
	worker: TeamAgentRef | null;
	reviewRounds: number;
	lastReview: TeamReviewVerdict | null;
	/** Whether a worktree is still recorded (finished items with one can be cleaned). */
	hasWorktree: boolean;
	createdAt: string;
	updatedAt: string;
	/** R: what a working or waiting worker did last; absent or null otherwise. */
	activity?: TeamWorkerActivity | null;
	/**
	 * D: the items this one waits for to merge (a reminder, never a start gate; at most
	 * {@link TEAM_WORK_DEPENDENCIES_MAX}), oldest created first (ties by id).
	 */
	dependsOn?: TeamWorkDependencyRef[];
	/** M: a ready item's merge state, as the 等你处理 card shows it (absent otherwise). */
	merge?: TeamWorkMergeSummary;
}

export interface TeamBoardColumnPage {
	column: TeamBoardColumn;
	items: TeamBoardItem[];
	nextCursor: string | null;
}

/** One entry of the team's activity log. */
export interface TeamActivityEvent {
	id: string;
	kind: string;
	workItemId: string | null;
	workItemTitle: string | null;
	actorKind: TeamEventActorKind;
	actorId: string | null;
	/** The person's username or the agent's session title, when still known. */
	actorName: string | null;
	/** The event detail when small enough (see {@link TEAM_EVENT_DETAIL_PREVIEW_CHARS}). */
	detail: Record<string, unknown> | null;
	detailOmitted: boolean;
	createdAt: string;
}

export interface TeamActivityPage {
	events: TeamActivityEvent[];
	nextCursor: string | null;
}

/**
 * Pending calls a person answers in the session itself, not with approve / deny: a question
 * needs its answers, a plan its decision, a rule request its rule choice.
 */
export const TEAM_SESSION_DECIDED_TOOLS = {
	AskUserQuestion: "question",
	ExitPlanMode: "plan",
	RequestPermissionRule: "rule",
} as const;
export type TeamApprovalKind =
	| "tool"
	| (typeof TEAM_SESSION_DECIDED_TOOLS)[keyof typeof TEAM_SESSION_DECIDED_TOOLS];

/** The kind of a pending call: approve / deny ("tool"), or answered in its session. */
export function teamApprovalKind(toolName: string): TeamApprovalKind {
	return (TEAM_SESSION_DECIDED_TOOLS as Record<string, TeamApprovalKind>)[toolName] ?? "tool";
}

/** One question answered in place on the team page (`TeamPendingApproval.answerForm`). */
export interface TeamQuestionForm {
	/** The answers key the session's own form sends (the question's header), also its title. */
	header: string;
	/** The question's full prompt under its title (the normalized `description`), if any. */
	description: string | null;
	/** Each option's explanation, in the order of {@link options}; null when it has none. */
	optionDescriptions: (string | null)[];
	/**
	 * The option titles exactly as the session's form sends them (the answer value): never
	 * shortened here, the page clips only what it displays. At most
	 * {@link TEAM_QUESTION_OPTIONS_MAX}; a question with more has no in-place form.
	 */
	options: string[];
	multiSelect: boolean;
}

/** Options of an in-place question the approvals list carries. */
export const TEAM_QUESTION_OPTIONS_MAX = 6;

/** A tool call of the team tree waiting for a person. */
export interface TeamPendingApproval {
	/** The permission request id (the tool call id) the approve / deny routes take. */
	id: string;
	agent: TeamAgentRef;
	/** 0 = the coordinator, 1 = a worker, 2 = a worker's helper. */
	depth: number;
	/** R: the session's parent (a helper's worker), to tie the call to a work item. */
	parentId?: string | null;
	toolName: string;
	/** "tool": approve / deny here; anything else is answered in the session (open it). */
	kind: TeamApprovalKind;
	/** A short, bounded view of the input (command, path, URL, …). */
	preview: string;
	/** For a question: the questions asked (at most three, each clipped). */
	questions: string[];
	/**
	 * R: a call asking exactly one question, read whole from its input's bounded prefix: the
	 * answer key (its header) and its options, so it can be answered in place. Absent otherwise
	 * (several questions, or an input too long to read here: its session has the full form).
	 */
	answerForm?: TeamQuestionForm | null;
	decisionReason: string | null;
	createdAt: string;
}

/** The running sessions of a tree, for "pause all" (members only). */
export interface TeamRunningResponse {
	agents: TeamAgentRef[];
	/** More than {@link TEAM_PAUSE_LIMIT} are running. */
	more: boolean;
}

export interface TeamApprovalsResponse {
	approvals: TeamPendingApproval[];
	/** More visible calls are pending than {@link TEAM_APPROVALS_LIMIT}. */
	more: boolean;
	/**
	 * The scan stopped before reading every pending call (hundreds hidden by running
	 * reflections came first): there may be visible ones it did not reach.
	 */
	unscanned: boolean;
}

/** The team page's top bar; small and cheap so the page can poll it. */
export interface TeamPageSummary {
	teamId: string;
	access: TeamAccess;
	coordinatorStatus: string;
	/** Working or waiting sessions of the tree: coordinator first, then newest first, at most the limit. */
	runningAgents: TeamAgentRef[];
	/** Running sessions counted up to the limit + 1 (a count past the limit means "more"). */
	runningCount: number;
	/** Visible pending approvals counted up to the limit + 1; null for onlookers (members only). */
	pendingApprovalCount: number | null;
	/**
	 * Items ready to accept, counted up to the limit + 1; null for onlookers (members only). With
	 * `pendingApprovalCount` it is the coordinator session's amber team badge count, the same sum
	 * as the sidebar's team tab. Optional: an older server does not send it.
	 */
	readyItemCount?: number | null;
	/** Work items per board column. */
	columnCounts: Record<TeamBoardColumn, number>;
	/** The newest team event: the page refetches the board and activity when it changes. */
	lastEventId: string | null;
	lastEventAt: string | null;
	/** R: messages in the coordinator's conversation (0: nobody has spoken to it yet). */
	coordinatorMessageCount?: number;
	/** R: how the coordinator's last turn ended (`user_interrupt`: a person stopped it). */
	coordinatorStopReason?: string | null;
	/**
	 * R: finished (merged / cancelled) items still holding a worktree, counted up to
	 * {@link TEAM_HELD_WORKTREES_LIMIT} + 1: the team cannot be disbanded until they are cleaned.
	 */
	heldWorktreeCount?: number;
	/**
	 * Merge work that moves without an event (optional: an older server does not send it). See
	 * {@link TeamMergeActivity}.
	 */
	mergeActivity?: TeamMergeActivity;
}

/**
 * M/G: what the ready cards' merge state depends on beyond the team's events — a merge job
 * starting, changing phase and ending (a job that succeeds writes nothing when it ends), a pull
 * request read running and what it found (state, checks, review; no event unless it is a
 * transition), and the project's hosting read (「检查中」 until it is). `revision` changes whenever
 * any of them does: the page reads the board again. `busy` counts the jobs and the reads someone
 * asked for running now (the background pass reads quietly): the summary keeps its quickest poll
 * meanwhile (each is bounded: a job by its deadline, a read by gh's timeouts).
 */
export interface TeamMergeActivity {
	busy: number;
	revision: string;
}

/** Ready items of a team whose pull request reads the merge activity looks at. */
export const TEAM_MERGE_ACTIVITY_ITEMS = 100;

/** Finished items holding a worktree the summary counts (one more means "more"). */
export const TEAM_HELD_WORKTREES_LIMIT = 50;

// ── X: who is changing what across teams, exclusive paths ────────────────────

/** Most changed paths stored per work item; past it the item's top-level entries are stored. */
export const TEAM_CHANGED_PATHS_MAX = 2000;
/** Most paths of one item compared path by path; past it the item compares by top-level entry. */
export const TEAM_OVERLAP_COMPARE_PATHS = 500;
/** Most active work items of one project the overlap check looks at. */
export const TEAM_OVERLAP_PROJECT_ITEMS = 100;
/** Work items whose changed paths one background pass refreshes. */
export const TEAM_CHANGED_PATHS_BATCH = 50;
/** How often the background pass runs. */
export const TEAM_CHANGED_PATHS_INTERVAL_MS = 2 * 60_000;
/** Most overlap entries the "who is changing what" response lists. */
export const TEAM_OVERLAP_LIST_LIMIT = 200;
/** A coordinator hears about new cross-team overlaps at most this often. */
export const TEAM_OVERLAP_NOTICE_INTERVAL_MS = 10 * 60_000;

/**
 * A stored changed path ending in `/` is a top-level directory: the item changed more than
 * {@link TEAM_CHANGED_PATHS_MAX} paths, so only its top-level entries were kept.
 */
export const TEAM_CHANGED_DIR_SUFFIX = "/";

/**
 * Most exclusive path globs one project lists (people edit the list in the project settings;
 * each glob is one lock with its own holder), and their UTF-8 budget serialized.
 */
export const TEAM_EXCLUSIVE_PATHS_MAX = 10;
export const TEAM_EXCLUSIVE_PATHS_MAX_BYTES = 4 * 1024;
export const TEAM_EXCLUSIVE_PATH_MAX_LENGTH = 200;

/**
 * Teams settings of a project (`projects.chapter_settings.teams`). Example for NarraFork itself,
 * where one agent at a time keeps the migrations:
 * `{ "exclusivePaths": ["drizzle/**", "drizzle-postgres/**", "server/db/schema.ts"] }`.
 * Nothing is filled in automatically.
 */
export interface TeamProjectSettings {
	/**
	 * Where new work items of this project's teams start unless a team says otherwise
	 * ({@link TeamWorkStart}); absent: `remote` when origin is on GitHub, else `local`.
	 */
	workStart?: TeamWorkStart;
	/**
	 * G: the GitHub repository the project's pull requests go to, as a person with project manage
	 * permission confirmed it. Written only by `PUT …/team-github` (never the project PATCH).
	 */
	github?: TeamGithubTarget;
	/**
	 * Path globs (relative to the repository root, `**` for any depth) only their lock's holder
	 * (one agent a coordinator assigns, `team_path_locks`) may change with its file writes; with no
	 * holder, no agent may. At most {@link TEAM_EXCLUSIVE_PATHS_MAX}. `dir/` is stored as `dir/**`;
	 * a bare name without glob characters (`drizzle`) covers that file or directory and everything
	 * under it.
	 */
	exclusivePaths?: string[];
}

/** G: a project's confirmed GitHub repository (`host/owner/repo`), who confirmed it and when. */
export interface TeamGithubTarget {
	host: string;
	owner: string;
	repo: string;
	confirmedBy: string | null;
	confirmedAt: string | null;
}

/**
 * Events written by X. The three `work.exclusive_*` kinds are the old ready-time lock's: no longer
 * written, still shown in the activity of teams that recorded them.
 */
export const TEAM_OVERLAP_EVENT_KINDS = [
	"work.merged",
	"work.overlap",
	"work.exclusive_taken",
	"work.exclusive_refused",
	"work.exclusive_released",
] as const;
export type TeamOverlapEventKind = (typeof TEAM_OVERLAP_EVENT_KINDS)[number];

/**
 * Q4: events of the exclusive paths' locks, team-level (no work item), on the holder's team:
 * a coordinator assigned or transferred one (`lock.assigned`, detail `{ pattern, holder,
 * previous }`), it was released (`lock.released`, detail `{ pattern, holder, reason }`: the
 * coordinator, a person (`forced`), or automatically), and a work item's branch changed paths
 * under a lock its worker does not hold (`lock.violation`, on that item, recorded once per set).
 */
export const TEAM_PATH_LOCK_EVENT_KINDS = [
	"lock.assigned",
	"lock.released",
	"lock.violation",
] as const;
export type TeamPathLockEventKind = (typeof TEAM_PATH_LOCK_EVENT_KINDS)[number];

/** How much of a work item the reader may see. */
export type TeamOverlapAccess = "member" | "reader" | "hidden";

/**
 * A work item in an overlap, as one reader may see it: a member of its team sees it whole; a
 * reader of the team's coordinator sees the team name and the item title; anyone else sees only
 * that it is another team's.
 */
export interface TeamOverlapItemRef {
	access: TeamOverlapAccess;
	/** Reader and member. */
	teamId?: string;
	teamName?: string;
	title?: string;
	/** Member only. */
	id?: string;
	state?: TeamWorkItemState;
	branch?: string | null;
}

export interface TeamOverlapEntry {
	/** A file path, or a top-level directory ending in `/` when compared by directory. */
	path: string;
	kind: "file" | "dir";
	/** The items touching it (at least two), in a stable order. */
	items: TeamOverlapItemRef[];
}

/**
 * Q4: who holds one exclusive path, as one person may see it: a reader of the holder's team sees
 * the team and the holder (alias and id); anyone else only that another team holds it.
 */
export interface TeamPathLockHolderView {
	access: TeamOverlapAccess;
	teamId?: string;
	teamName?: string;
	/** Reader and member: the holder narrator and its alias. */
	id?: string;
	label?: string;
	assignedAt?: string;
}

/** One exclusive path of a project and its holder (null: nobody holds it). */
export interface TeamPathLockView {
	pattern: string;
	holder: TeamPathLockHolderView | null;
}

/** `GET /api/projects/:projectId/path-locks`. */
export interface TeamPathLocksResponse {
	paths: TeamPathLockView[];
	/** The reader may force-release a holder (project manage access). */
	canRelease: boolean;
}

/** `GET /api/projects/:projectId/team-overlaps`. */
export interface TeamOverlapResponse {
	/** When the overlaps were computed from the stored changed paths (null: none yet). */
	computedAt: string | null;
	/** The overlaps shown are older than the stored paths; a rebuild is running (poll again). */
	stale: boolean;
	/** Active work items looked at (at most {@link TEAM_OVERLAP_PROJECT_ITEMS}). */
	activeItems: number;
	/** More active items exist than were looked at. */
	activeItemsCapped: boolean;
	entries: TeamOverlapEntry[];
	/** Entries not listed (over {@link TEAM_OVERLAP_LIST_LIMIT}). */
	moreEntries: number;
	exclusivePaths: string[];
}

// ── M1: several people in one team ───────────────────────────────────────────

/**
 * A person's place in a team, read from the coordinator's narrator ACL (plan §二.1: no second
 * membership system): write access makes a member (speaks in the conversation, approves and
 * answers), read access an onlooker (watches only).
 */
export type TeamMemberRole = "member" | "onlooker";

/** A person who can reach the team, as the members list shows them. */
export interface TeamMember {
	userId: string;
	username: string;
	avatarColor: string | null;
	avatarImageId: string | null;
	role: TeamMemberRole;
	/** The coordinator's owner (manages who else may join). */
	owner: boolean;
	/**
	 * When this person last spoke in the coordinator's conversation, among its latest
	 * {@link TEAM_SPOKE_WINDOW} messages; null when not among them.
	 */
	lastSpokeAt: string | null;
}

/** `GET /api/projects/:projectId/teams/:teamId/members` (members and onlookers). */
export interface TeamMembersResponse {
	members: TeamMember[];
	/** More people than were looked at or listed (see {@link TEAM_MEMBERS_LIST_LIMIT}). */
	more: boolean;
	/** The coordinator's broad read audience: private / project / public. */
	visibility: string;
	/** The coordinator's broad write audience: owner / project / public. */
	writeAudience: string;
	/** The caller may grant and revoke access (the coordinator's owner or an admin). */
	canManage: boolean;
}

/** Most people the members list shows (and the most candidates of each source it checks). */
export const TEAM_MEMBERS_LIST_LIMIT = 100;
/** Messages of the coordinator's conversation read to find when each person last spoke. */
export const TEAM_SPOKE_WINDOW = 500;
/** Most people the team status lists (the rest are counted). */
export const TEAM_STATUS_MEMBERS_LIMIT = 12;

/**
 * Team events of a person's decision on a call of the team tree: who approved, denied, answered,
 * deferred, had the AI answer, dismissed, ignored or followed up (plan §二.12 "记下是谁批的"); an outline plan's
 * decision is `approval.allowed` (draft / lock) or `approval.denied` (return). `actor_id` is the person; the
 * detail names the call. Best-effort: written after the decision, outside its transaction.
 */
export const TEAM_PERSON_DECISION_EVENT_KINDS = [
	"approval.allowed",
	"approval.denied",
	"question.answered",
	/** An asynchronous question closed with the agent told it was dismissed. */
	"question.dismissed",
	/** An asynchronous question closed without telling the agent. */
	"question.ignored",
	/** An answered asynchronous question got a follow-up from a person. */
	"question.supplemented",
	/** A blocking question was turned into an asynchronous one, to answer later. */
	"question.deferred",
	/** A person had the AI answer a blocking question (question reflection) right away. */
	"question.answered_by_ai",
] as const;
export type TeamPersonDecisionEventKind = (typeof TEAM_PERSON_DECISION_EVENT_KINDS)[number];

// ── R: the team page redesign (work list, drawer, return with a reason) ─────────────────────

/**
 * What a running worker did last, for its row's second line: the newest tool call of its
 * session (name and a short preview of its input). Only for items whose worker is working or
 * waiting; the board reads it with one indexed probe per such row.
 */
export interface TeamWorkerActivity {
	toolName: string;
	/** At most {@link TEAM_ACTIVITY_PREVIEW_CHARS} characters. */
	preview: string;
	at: string;
}

/** Characters of a worker's newest tool input a row shows. */
export const TEAM_ACTIVITY_PREVIEW_CHARS = 120;

/** A branch's size against its merge base: lines added and removed, files changed. */
export interface TeamWorkDiffStat {
	added: number;
	removed: number;
	files: number;
	/** Files git counts as binary (no line counts). */
	binaryFiles: number;
	/** The listing was over its byte cap: the counts cover what was read. */
	truncated: boolean;
}

/** Most work items `GET …/work-stats` takes in one request. */
export const TEAM_WORK_STATS_IDS_MAX = 50;

/** `GET …/teams/:teamId/work-stats?ids=…`: null for an item whose size is not known. */
export interface TeamWorkStatsResponse {
	stats: Record<string, TeamWorkDiffStat | null>;
}

/** One file a work item's branch changed; null line counts for a binary file. */
export interface TeamWorkFileChange {
	path: string;
	added: number | null;
	removed: number | null;
}

/** Most changed files the drawer lists. */
export const TEAM_WORK_FILES_LIMIT = 300;
/** Most events of one work item the drawer reads (its timeline and review rounds). */
export const TEAM_WORK_EVENTS_LIMIT = 100;
/** Bytes of one file's diff the drawer shows; past it the text is cut off. */
export const TEAM_WORK_DIFF_MAX_BYTES = 64 * 1024;

/**
 * Event of a person sending a work item back to its worker with a reason (from in review or
 * ready to in progress). Counted as a review round with a blocker verdict; the coordinator
 * relays the reason and marks it ready again (P2: no clear review is required).
 */
export const TEAM_WORK_RETURNED_EVENT_KIND = "work.returned";
/** States a person may return an item from. */
export const TEAM_RETURNABLE_STATES: readonly TeamWorkItemState[] = ["in_review", "ready"];
/** Characters of a return reason. */
export const TEAM_RETURN_REASON_MAX_LENGTH = 2000;
/**
 * Characters of a review round's findings text (`work.review`'s `summary`). Small enough that
 * the event detail stays under {@link TEAM_EVENT_DETAIL_MAX_BYTES} even when every character
 * JSON-escapes to six bytes.
 */
export const TEAM_REVIEW_SUMMARY_MAX_LENGTH = 1000;
/**
 * Characters of findings text one drawer read sends in all: the newest rounds first, older ones
 * cut (`summaryClipped`) once it is spent.
 */
export const TEAM_REVIEW_SUMMARIES_TOTAL_CHARS = 6000;

/** One review round of a work item, from its events (an agent's review or a person's return). */
export interface TeamWorkReviewRound {
	eventId: string;
	round: number;
	/** The person's user id, or the agent's session id (the coordinator for agents' rounds). */
	actorId: string | null;
	verdict: TeamReviewVerdict;
	findings: number | null;
	/** `person`: returned by a person, with their reason. */
	by: "agent" | "person" | "system";
	actorName: string | null;
	reason: string | null;
	/** An agent's round: the findings as the coordinator recorded them; null when none. */
	summary: string | null;
	/** The findings were cut (or left out) to keep the drawer within its text budget. */
	summaryClipped?: boolean;
	at: string;
}

/** `GET …/teams/:teamId/work/:itemId`: everything the work item drawer shows but the diff text. */
export interface TeamWorkItemDetail {
	item: TeamBoardItem;
	/** The base branch the item merges into. */
	base: string;
	/** Commits on the branch not in the base; null when git could not tell. */
	aheadBy: number | null;
	stat: TeamWorkDiffStat | null;
	/** At most {@link TEAM_WORK_FILES_LIMIT}, in git's order. */
	files: TeamWorkFileChange[];
	filesMore: boolean;
	/** A file's diff can be read (`…/work/:itemId/diff?path=`). */
	diffAvailable: boolean;
	/** Oldest first. */
	reviews: TeamWorkReviewRound[];
	/** The item's own events, oldest first, at most {@link TEAM_WORK_EVENTS_LIMIT} (the newest). */
	events: TeamActivityEvent[];
	eventsMore: boolean;
	/** The caller may return it now (member, active team, a returnable state). */
	canReturn: boolean;
	/** M: merging it back into its base, for a `ready` item (absent otherwise). */
	merge?: TeamWorkMergeView;
	/**
	 * D: items of this team that depend on this one, oldest created first, at most
	 * {@link TEAM_WORK_DEPENDENTS_LIMIT}.
	 */
	dependents?: TeamWorkDependencyRef[];
	dependentsMore?: boolean;
}

/** `GET …/teams/:teamId/work/:itemId/diff?path=`: one file's diff, cut at the byte cap. */
export interface TeamWorkFileDiff {
	path: string;
	text: string;
	truncated: boolean;
}

/** `POST …/teams/:teamId/work/:itemId/return`. */
export interface TeamWorkReturnResponse {
	item: TeamBoardItem;
	/** Whether the note reached the coordinator (it relays the reason to the worker). */
	delivered: boolean;
}

// ── D: dependencies between work items ───────────────────────────────────────

/** Most dependencies one work item may have. */
export const TEAM_WORK_DEPENDENCIES_MAX = 20;
/** Most items that depend on one item the drawer lists. */
export const TEAM_WORK_DEPENDENTS_LIMIT = 50;

/**
 * Injection source of the reminder a coordinator gets when a merge leaves dependents with no
 * dependency still to merge (one note per merge, woken when idle, like `team_return`).
 */
export const TEAM_UNBLOCKED_NOTE_SOURCE = "team_unblocked";

/**
 * Whether a dependency in this state is still to merge: every state but the finished ones. A
 * merged one is done; a cancelled one never merges, so nothing waits for it (the panels show it
 * struck through). Dependencies never gate a start: they only decide when the coordinator is
 * reminded that a dependent's dependencies all landed.
 */
export function dependencyPending(state: TeamWorkItemState): boolean {
	return !TEAM_WORK_ITEM_FINISHED_STATES.includes(state);
}

/** Another work item of the same team, as a dependency or a dependent. */
export interface TeamWorkDependencyRef {
	id: string;
	title: string;
	state: TeamWorkItemState;
}

/** The dependencies an item still waits for to merge ({@link dependencyPending}), in order. */
export function pendingDependencies<T extends { state: TeamWorkItemState }>(
	dependsOn: readonly T[] | undefined,
): T[] {
	return (dependsOn ?? []).filter((dependency) => dependencyPending(dependency.state));
}

// ── M: merging a work item back into its base ────────────────────────────────

/**
 * How a ready item is merged:
 * - `local`: NarraFork computes the merge commit in the object store and fast-forwards the base
 *   branch where it is not checked out; where it is, the merge is prepared and a person
 *   fast-forwards that checkout explicitly;
 * - `github`: origin is on GitHub (github.com, or a GitHub Enterprise host gh is logged in to):
 *   the item's branch is pushed, a pull request opened, and merged there through `gh`;
 * - `checking`: the repository's origin is still being looked at.
 */
export type TeamMergeMode = "local" | "github" | "checking";

/** What a running merge job is doing. */
export const TEAM_MERGE_PHASES = [
	"queued",
	"checking",
	"merging",
	"updating",
	"fast_forwarding",
	/** G: pushing the item's head to its branch on GitHub. */
	"pushing",
	/** G: finding or opening the pull request. */
	"opening",
] as const;
export type TeamMergePhase = (typeof TEAM_MERGE_PHASES)[number];

/** Why the merge button is disabled for this caller (null: enabled). */
export const TEAM_MERGE_DISABLED_REASONS = [
	"not_ready",
	"team_archived",
	"merging",
	"worker_running",
	"checking",
	/** G: origin is on GitHub, but gh is not installed (or does not run) on the host. */
	"gh_missing",
	/** G: gh is not logged in to that host. */
	"gh_logged_out",
	/** G: gh's account may not write to the repository. */
	"gh_no_permission",
	/** G: the repository is archived on GitHub. */
	"gh_repo_archived",
	/** G: gh could not read the repository (offline, not found, an error). */
	"gh_unavailable",
	/** G: no person confirmed the GitHub repository yet, and this caller may not (manage only). */
	"github_unconfirmed",
	/** G: origin now resolves to another repository than the one confirmed. */
	"github_target_changed",
	/** G: the repository's own configuration redirects origin (a push URL or a rewrite). */
	"remote_config_unsafe",
	"base_remote",
	"git_too_old",
] as const;
export type TeamMergeDisabledReason = (typeof TEAM_MERGE_DISABLED_REASONS)[number];

/** Why 「在该目录中快进」 is not offered (only the copyable command is). */
export const TEAM_FAST_FORWARD_BLOCKERS = [
	"stale",
	"not_on_base",
	"operation_in_progress",
	"index_locked",
	"sessions_running",
	"local_config",
	"other_repository",
	"altered_history",
	"unsafe_path",
	"unreadable",
] as const;
export type TeamFastForwardBlocker = (typeof TEAM_FAST_FORWARD_BLOCKERS)[number];

/** Most conflicting files a `work.merge_failed` event lists. */
export const TEAM_MERGE_CONFLICTS_MAX = 50;

/** Private ref a prepared merge commit is kept at (out of `git branch`, safe from gc). */
export const TEAM_MERGE_REF_PREFIX = "refs/narrafork/team-merges/";

/** The newest merge outcome of a ready item since it became ready. */
export type TeamWorkMergeOutcome =
	| {
			kind: "failed";
			/** `conflict`, or an error code (`TEAM_MERGE_BASE_MOVED`, `TEAM_WORK_ITEM_HEAD_MOVED`, …). */
			code: string;
			message: string | null;
			/** Conflicting files, at most {@link TEAM_MERGE_CONFLICTS_MAX}. */
			conflicts?: string[];
			/** More conflicting files than listed. */
			more?: boolean;
			at: string;
	  }
	| {
			kind: "prepared";
			/** The merge commit, kept at {@link TEAM_MERGE_REF_PREFIX}`<itemId>`. */
			mergeCommit: string;
			/** The base commit the merge was computed on. */
			baseSha: string;
			/** The checkout the base branch is checked out in. */
			checkedOutAt: string;
			at: string;
			/**
			 * The newest 「在该目录中快进」 that failed since: the prepared merge stays, so it can be tried
			 * again (or the command run by hand); the files git named, when it refused.
			 */
			fastForwardFailure?: {
				code: string;
				message: string | null;
				files?: string[];
				blocker?: string;
				at: string;
			};
	  };

/**
 * What a merge job does: `merge` (the local merge), `fast_forward` (a prepared merge in a person's
 * checkout), `pull_request` (G: push the branch and open or update its pull request), `pr_merge`
 * (G: merge the pull request on GitHub).
 */
export type TeamMergeJobKind = "merge" | "fast_forward" | "pull_request" | "pr_merge";

/** G: how GitHub merges a pull request (`gh pr merge --merge / --squash / --rebase`). */
export const TEAM_PR_MERGE_METHODS = ["merge", "squash", "rebase"] as const;
export type TeamPrMergeMethod = (typeof TEAM_PR_MERGE_METHODS)[number];

/** G: GitHub's merge state of a pull request (`mergeStateStatus`). */
export type TeamPrMergeState =
	| "CLEAN"
	| "HAS_HOOKS"
	| "UNSTABLE"
	| "BLOCKED"
	| "BEHIND"
	| "DIRTY"
	| "DRAFT"
	| "UNKNOWN";

/** G: the merge states in which 「合并 PR」 is offered. */
export const TEAM_PR_MERGEABLE_STATES: readonly TeamPrMergeState[] = [
	"CLEAN",
	"HAS_HOOKS",
	"UNSTABLE",
];

/** G: why 「合并 PR」 is not offered now (null: it is). */
export const TEAM_PR_MERGE_BLOCKERS = [
	/** The pull request's state was not read yet. */
	"checking",
	/** The pull request carries an older head: 「更新 PR」 first. */
	"head_stale",
	"draft",
	/** Review, required checks or branch protection. */
	"blocked",
	/** The base moved on: GitHub wants the branch brought up to date. */
	"behind",
	/** It conflicts with the base. */
	"dirty",
	/** GitHub has not computed it yet: try again shortly. */
	"unknown",
	/** Already queued for merging. */
	"queued",
	"closed",
	/** The repository allows no merge method gh may use. */
	"no_method",
] as const;
export type TeamPrMergeBlocker = (typeof TEAM_PR_MERGE_BLOCKERS)[number];

/** G: a pull request's checks, summarised (`gh pr checks` buckets). */
export interface TeamPrChecks {
	/** `failing` when any failed, else `pending` while any runs, else `passing`; `none` without. */
	state: "passing" | "failing" | "pending" | "none";
	pass: number;
	fail: number;
	pending: number;
	skipping: number;
	total: number;
	/** At most {@link TEAM_PR_CHECK_FAILURES_MAX} failed checks. */
	failures: { name: string; link: string | null }[];
}

/** Most failed checks a pull request's summary names. */
export const TEAM_PR_CHECK_FAILURES_MAX = 10;

/** G: a ready item's pull request as last read from GitHub (cards read a cache, never gh). */
export interface TeamWorkPullRequest {
	number: number;
	url: string;
	/** The repository it is in (`host/owner/repo`): always the one pull requests go to now. */
	repository: string;
	/** Null until its state was read. */
	state: "OPEN" | "CLOSED" | "MERGED" | null;
	isDraft: boolean;
	/** Whether the pull request carries the item's ready head (else 「更新 PR」). */
	headMatches: boolean;
	mergeState: TeamPrMergeState | null;
	review: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
	checks: TeamPrChecks | null;
	/** GitHub queued the merge (a merge queue, or auto-merge). */
	queued: boolean;
	/** When the state was read (ISO), null before. */
	checkedAt: string | null;
	/** A read runs now (the drawer polls until it ends). */
	refreshing: boolean;
	/** The last read failed: gh's complaint, cut short. */
	error: string | null;
	/** The methods the repository allows, the default first. */
	methods: TeamPrMergeMethod[];
	/** Whether 「合并 PR」 is offered to this caller now. */
	canMergePr: boolean;
	mergeBlocker: TeamPrMergeBlocker | null;
	/** The caller may ask GitHub for its state now (a member with project write). */
	canRefresh: boolean;
}

/** A ready item's merge state as a card shows it. */
export interface TeamWorkMergeSummary {
	mode: TeamMergeMode;
	/** The running job's phase; null when nothing runs. */
	phase: TeamMergePhase | null;
	/** What the running job does. */
	job: TeamMergeJobKind | null;
	/** The newest outcome's kind since the item became ready (or since the last request). */
	outcome: "conflict" | "failed" | "prepared" | null;
	/**
	 * The caller may press the main action now (a member): 「合并到 {{base}}」 locally, 「发起 PR」 /
	 * 「更新 PR」 / 「重新发起 PR」 in GitHub mode.
	 */
	canMerge: boolean;
	disabledReason: TeamMergeDisabledReason | null;
	/** G: the item's pull request (GitHub mode, once one was opened); null otherwise. */
	pr?: TeamWorkPullRequest | null;
	/**
	 * G: where pull requests go: `target` is what origin resolves to now (`host/owner/repo`),
	 * `pinned` what a person confirmed (null: not yet); `canConfirm` whether this caller may
	 * confirm it (project manage), which 「发起 PR」 asks for first when nothing is pinned.
	 */
	github?: { target: string | null; pinned: string | null; canConfirm: boolean };
}

/** G: `PUT /projects/:projectId/team-github`: the confirmed repository (null: cleared). */
export interface TeamGithubPinResponse {
	pinned: TeamGithubTarget | null;
	/** What origin resolves to now, when known. */
	detected: string | null;
}

/** One branch a team's base can be chosen from: a local name, or a remote one (`origin/main`). */
export interface TeamBaseBranchEntry {
	name: string;
	committedAt: string | null;
}

/**
 * P3a: `GET /projects/:projectId/teams/branches`, the project repository's branches for the base
 * pickers of the dialogs that have no session yet (project read). When git fails or is slow the
 * answer is still 200 with `available: false`: the dialog falls back to a text field, and the
 * team route checks the typed base itself (`TEAM_BASE_BRANCH_UNRESOLVED`).
 */
export type TeamBaseBranchesResponse = {
	/** The project's default branch (a new team's default base), when it has one. */
	defaultBranch: string | null;
} & (
	| {
			available: true;
			/** The branch the project's checkout is on; null when detached or unborn. */
			branch: string | null;
			/** Most recently committed first, at most `GIT_BRANCH_LIST_LIMIT` each. */
			local: TeamBaseBranchEntry[];
			remote: TeamBaseBranchEntry[];
			truncated: boolean;
	  }
	| { available: false; reason: "not_git" | "failed" | "timeout" }
);

/** A ready item's merge state in the drawer. */
export interface TeamWorkMergeView extends TeamWorkMergeSummary {
	/** The newest outcome in full (conflict list, the prepared merge). */
	detail: TeamWorkMergeOutcome | null;
	/**
	 * A prepared merge: whether 「在该目录中快进」 is offered, why not, and the command a person can
	 * run instead.
	 */
	fastForward?: {
		available: boolean;
		blocker: TeamFastForwardBlocker | null;
		/** Sessions running in that checkout (outside `.worktrees/`). */
		runningSessions: number;
		/** NarraFork terminals open there: a warning only. */
		terminals: number;
		/**
		 * What a person can run there instead (asserts the branch, fast-forwards to the prepared
		 * commit); null when the checkout is off the base, stale or another repository.
		 */
		command: { sh: string; powershell: string; preferred: "sh" | "powershell" } | null;
		/** The files the fast-forward writes there (prepared base → merge commit), bounded. */
		files: string[];
		filesMore: boolean;
	};
}

/**
 * `POST …/work/:itemId/merge`, `…/merge/fast-forward` and `…/pr/merge`: accepted, running in the
 * background.
 */
export interface TeamWorkMergeResponse {
	itemId: string;
	job: TeamMergeJobKind;
	phase: TeamMergePhase;
}

/** G: `POST …/work/:itemId/pr/refresh`: a read of the pull request started (or already runs). */
export interface TeamWorkPrRefreshResponse {
	itemId: string;
	refreshing: boolean;
}

/** Injection source of the note a coordinator gets when a merge lands or needs its worker. */
export const TEAM_MERGE_NOTE_SOURCE = "team_merge";
