import { DEFAULT_LOCALE, type Locale } from "@shared/i18n-locales";
import { formatOriginLabel } from "@shared/message-origin";
import type { ScheduledTaskCleanupPolicy } from "@shared/scheduled-task-cleanup";
import { isOnceSchedule } from "@shared/scheduled-task-limits";
import { normalizeRunContext, type ScheduledRunContext } from "@shared/scheduled-task-run-context";
import { and, asc, desc, eq, gt, isNull, lt, lte } from "drizzle-orm";
import { db } from "../db";
import { narrators, projects, scheduledTaskRuns, scheduledTasks, users } from "../db/schema";
import { readQuery } from "../db/worker-read";
import { LOCAL_DEVICE_ID } from "../lib/agent/execution/backend";
import { AsyncMutex } from "../lib/async-mutex";
import {
	afterDueTime,
	cronParseError,
	nextCronRun,
	nextScheduledRun,
	type ScheduledTaskTiming,
} from "../lib/cron";
import { ForbiddenError, NotFoundError, ValidationError } from "../lib/errors";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { getHome } from "../lib/platform";
import { normalizeAutoModelValueForSave } from "../lib/settings";
import { awaitsOwnDispatch } from "./agent-runtime/dispatch-receipts";
import { wakeInboxIfEligible } from "./agent-runtime/inbox";
import { hasBackgroundWork, hasQueuedWake } from "./agent-runtime/pending-wake";
import {
	isSameDeviceDirectory,
	resolveCreationDevice,
	resolveRemoteCreationCwd,
} from "./execution-device-target";
import { canWriteNarrator, type NarratorPrincipal } from "./narrator-acl";
import { getBufferedMessagesAsync } from "./narrator-buffer";
import { countOpenAsyncQuestions } from "./narrator-question-service";
import { narratorService } from "./narrator-service";
import {
	acceptUserMessage,
	isLoopRunning,
	resolveSessionDevices,
	sendMessage,
} from "./narrator-session";
import { isNarratorRuntimeBusy } from "./narrator-session-state";
import { canWriteProject } from "./project-acl";
import { collectKeysetRows } from "./read/read-collect";
import { cleanupScheduledTaskNarrators } from "./scheduled-task-cleanup";
import { removeQueuedPrompt, replaceQueuedPrompt } from "./scheduled-task-queue";
import { recordScheduledRun, settleScheduledRun } from "./scheduled-task-runs";

type ScheduledTask = typeof scheduledTasks.$inferSelect;
type ScheduledTaskRun = typeof scheduledTaskRuns.$inferSelect;

/** Max run-history rows returned in a single page. */
const RUNS_PAGE_MAX = 200;
const RUNS_PAGE_DEFAULT = 50;

/**
 * Ceiling on rows one `list()` returns.
 *
 * Tasks are created by people in the UI and by the `ScheduledTask` tool, so the row
 * count is not bounded by anything a human curates — a model in a retry loop can add
 * rows as fast as it can call the tool. An unbounded `findMany` on the request path is
 * what the repo's main-thread rule forbids, and the tool then serialises whatever comes
 * back straight into the model's context, where the cost is paid a second time.
 *
 * Deliberately high: this is a safety ceiling, not a paging window. Nobody legitimately
 * schedules 500 tasks, so a truncated list means something is wrong — hence the
 * `truncated` flag rather than a silent slice, so a caller can say so instead of
 * presenting a partial list as complete.
 */
const LIST_MAX = 500;

export interface CreateScheduledTaskInput {
	name: string;
	cronExpr: string;
	timezone?: string | null;
	prompt: string;
	systemPrompt?: string | null;
	model?: string | null;
	permissionMode?: string;
	locale?: Locale;
	runContext?: ScheduledRunContext;
	/**
	 * Where the run executes: an execution device id, or null/omitted for this server
	 * (the same convention as `narrators.default_device_id`). A remote id makes `cwd` a
	 * path on THAT machine, so it is required whenever the device is remote.
	 */
	deviceId?: string | null;
	cwd?: string | null;
	projectId?: string | null;
	/** `existing`: the session `narratorId`, which keeps its own model, directory and permissions. */
	narratorMode?: "new" | "reuse" | "existing";
	narratorId?: string;
	/** How many more times it comes due; null has no limit. Not used by a task that runs once. */
	runsLeft?: number | null;
	/** The last day it may come due, `YYYY-MM-DD` in its time zone; null has no limit. */
	endsOn?: string | null;
	cleanupPolicy?: ScheduledTaskCleanupPolicy;
	enabled?: boolean;
	createdBy?: string | null;
}

export type UpdateScheduledTaskInput = Partial<Omit<CreateScheduledTaskInput, "createdBy">>;

// Per-task mutex prevents a slow run from overlapping with the next tick.
const runLock = new AsyncMutex();

interface LaunchResult {
	status: "running" | "skipped";
	narratorId: string | null;
	error?: string;
	/** The next run would end the same way, so the task waits for a person. */
	pause?: boolean;
	reuseNarratorId?: string | null;
}

/** Trying again changes nothing: only a person can fix the task. */
function cannotRun(task: ScheduledTask, zh: string, en: string): LaunchResult {
	return {
		status: "skipped",
		narratorId: null,
		error:
			task.locale === "zh-CN"
				? `${zh}，任务已暂停。改好后再启用。`
				: `${en}. The task is paused; fix it, then turn it on again.`,
		pause: true,
	};
}

/** A task that runs once still runs this late, after a restart; later than that it was missed. */
const ONCE_LATE_MS = 10 * 60 * 1000;

function requireNextRun(timing: ScheduledTaskTiming): string {
	const next = nextScheduledRun(timing);
	if (next) return next;
	if (timing.runsLeft === 0)
		throw new ValidationError(
			"This task has ended. Change its time, its number of runs or its last day first.",
		);
	if (nextCronRun(timing.cronExpr, timing.timezone))
		throw new ValidationError("There is no run before the last day (endsOn).");
	if (isOnceSchedule(timing.cronExpr) && !cronParseError(timing.cronExpr))
		throw new ValidationError("That time has already passed.");
	throw new ValidationError("Invalid cron expression");
}

/** The runs left after an edit. A task that ended starts again when its schedule is changed. */
function nextRunsLeft(
	existing: ScheduledTask,
	edited: Pick<ScheduledTaskTiming, "cronExpr" | "timezone" | "endsOn"> & {
		runsLeft?: number | null;
	},
): number | null {
	const rescheduled =
		edited.cronExpr !== existing.cronExpr ||
		(edited.timezone ?? null) !== existing.timezone ||
		edited.endsOn !== existing.endsOn;
	if (isOnceSchedule(edited.cronExpr)) return rescheduled ? 1 : (existing.runsLeft ?? 1);
	if (edited.runsLeft !== undefined) return edited.runsLeft;
	if (isOnceSchedule(existing.cronExpr) || (existing.runsLeft === 0 && rescheduled)) return null;
	return existing.runsLeft;
}

async function assertChosenSession(
	narratorId: string | null | undefined,
	principals: readonly NarratorPrincipal[],
): Promise<void> {
	if (!narratorId) throw new ValidationError("Choose a session (narratorId) for this task.");
	const problem = await chosenSessionProblem(narratorId, principals);
	if (problem) throw new ValidationError(`${problem.en}.`);
}

/** `queued`: the session starts it in its own time, see `startScheduledRun`. */
type OnDispatch = (narratorId: string, queued?: { why: string | null }) => void;

/**
 * Why a task cannot use the session a person chose for it; null when it can. Never a reason to
 * take another session in its place.
 */
async function chosenSessionProblem(
	narratorId: string | null | undefined,
	principals: readonly NarratorPrincipal[],
): Promise<{ zh: string; en: string } | null> {
	const session = narratorId ? await narratorService.getById(narratorId).catch(() => null) : null;
	// A session they cannot write to is not told apart from one that does not exist.
	for (const principal of principals)
		if (!session || !(await canWriteNarrator(session, principal)))
			return {
				zh: "选定的会话已经不在了，或者创建者不能写它",
				en: "The chosen session is gone, or the task's creator cannot write to it",
			};
	if (session?.status === "archived")
		return { zh: "选定的会话已经归档", en: "The chosen session is archived" };
	return null;
}

/**
 * Hands the prompt to a session that exists. Its inbox keeps it until the turn under way is over
 * and then gives it a turn of its own, also after a restart; nothing is interrupted.
 */
async function queueForSession(
	task: ScheduledTask,
	narratorId: string,
	onDispatch?: OnDispatch,
): Promise<LaunchResult> {
	const busy = isLoopRunning(narratorId) || isNarratorRuntimeBusy(narratorId);
	onDispatch?.(narratorId, {
		why: !busy
			? null
			: task.locale === "zh-CN"
				? "会话正忙，在排队，等它这一轮结束就开始"
				: "The session is busy; this starts when its turn is over",
	});
	await acceptUserMessage(narratorId, task.prompt, {
		locale: task.locale,
		userId: task.createdBy ?? null,
		executionIntent: { scheduledTaskId: task.id, literal: true },
	});
	return { status: "running", narratorId };
}

/** Open runs one pass looks at. */
const OPEN_RUNS_MAX = 100;
/** Something a session left running for good (a dev server) must not hold its task for good. */
const BACKGROUND_WAIT_MS = 24 * 60 * 60 * 1000;
const openRunColumns = {
	id: scheduledTaskRuns.id,
	taskId: scheduledTaskRuns.taskId,
	narratorId: scheduledTaskRuns.narratorId,
	createdAt: scheduledTaskRuns.createdAt,
	startedAt: scheduledTaskRuns.startedAt,
};
type OpenRun = Pick<ScheduledTaskRun, keyof typeof openRunColumns>;
/** The runs the last pass of `settleQuietRuns` found quiet. */
let quietRuns = new Set<string>();

/** Whether a run's session still works on it, or something already pending wakes it. */
async function isRunGoing({ narratorId, createdAt }: OpenRun): Promise<boolean> {
	if (!narratorId) return false;
	if (isLoopRunning(narratorId)) return true;
	if (Date.now() - Date.parse(createdAt) > BACKGROUND_WAIT_MS) return false;
	return (
		(await hasQueuedWake(narratorId)) ||
		(await hasBackgroundWork(narratorId)) ||
		(await awaitsOwnDispatch(narratorId))
	);
}

/**
 * An idle session does not go on with its queue by itself after a crash. Nobody is there to do it
 * for a scheduled prompt, so the tick does; behind a person's own message it waits for that person.
 */
async function startLeftInQueue({ narratorId, startedAt }: OpenRun): Promise<void> {
	if (startedAt !== null || !narratorId || isNarratorRuntimeBusy(narratorId)) return;
	const [next] = await getBufferedMessagesAsync(narratorId);
	if (next?.executionIntent?.scheduledTaskId) void wakeInboxIfEligible(narratorId);
}

async function awaitsAnswer({ narratorId }: OpenRun): Promise<boolean> {
	return narratorId !== null && (await countOpenAsyncQuestions(narratorId)) > 0;
}

/** Ends a run that nothing moves any more, and says why. */
async function endQuietRun(run: OpenRun, locale: string): Promise<void> {
	const zh = locale === "zh-CN";
	let error = zh ? "会话停下了，没有交回结果。" : "The session stopped without a result.";
	if (run.startedAt === null)
		error =
			run.narratorId && (await removeQueuedPrompt(run.narratorId, run.taskId)) > 0
				? zh
					? "排了一天还没轮到，没有开始。去会话里看看是什么排在前面。"
					: "It waited in the session's queue for a day and did not start. See what is ahead of it there."
				: zh
					? "还在排队就从会话里删掉了，没有开始。"
					: "It was removed from the session's queue before it started.";
	settleScheduledRun(run.id, { status: "undelivered", error });
}

/** The runs of a task that a session has not started yet: one at most, see `skipWhilePreviousRunGoes`. */
async function queuedRunsOf(taskId: string): Promise<{ id: string; narratorId: string }[]> {
	const rows = await readQuery(
		db
			.select({ id: scheduledTaskRuns.id, narratorId: scheduledTaskRuns.narratorId })
			.from(scheduledTaskRuns)
			.where(
				and(
					eq(scheduledTaskRuns.taskId, taskId),
					eq(scheduledTaskRuns.status, "running"),
					isNull(scheduledTaskRuns.startedAt),
				),
			)
			.limit(OPEN_RUNS_MAX),
		{ executionPolicy: "worker-required" },
	);
	return rows.flatMap(({ id, narratorId }) => (narratorId ? [{ id, narratorId }] : []));
}

/**
 * What a session has not started yet does what the task says now: it is taken back when the task
 * is turned off or goes to another session, and gets the new text when the prompt was changed.
 */
async function syncQueuedRuns(before: ScheduledTask, after: ScheduledTask): Promise<void> {
	const zh = after.locale === "zh-CN";
	const why =
		before.enabled && !after.enabled
			? zh
				? "还在排队时任务停用了，没有开始。"
				: "The task was turned off while this was queued; it did not start."
			: before.reuseNarratorId !== after.reuseNarratorId
				? zh
					? "还在排队时任务换了会话，没有开始。"
					: "The task was given to another session while this was queued; it did not start."
				: null;
	if (why === null && before.prompt === after.prompt) return;
	for (const run of await queuedRunsOf(after.id)) {
		if (why === null) {
			await replaceQueuedPrompt(run.narratorId, after.id, after.prompt);
			continue;
		}
		settleScheduledRun(run.id, { status: "skipped", error: why });
		await removeQueuedPrompt(run.narratorId, after.id);
	}
}

function now(): string {
	return new Date().toISOString();
}

/** `null`, `""` and `"local"` all mean this server — the same convention as narrators. */
function normalizeTaskDeviceId(value: string | null | undefined): string | null {
	const deviceId = value?.trim();
	if (!deviceId || deviceId === LOCAL_DEVICE_ID) return null;
	return deviceId;
}

/** Whether two configured directories describe the same place on one device. */
function sameTaskCwd(
	deviceId: string | null,
	left: string | null | undefined,
	right: string | null | undefined,
): boolean {
	const a = left?.trim() ?? "";
	const b = right?.trim() ?? "";
	if (!a && !b) return true;
	if (!a || !b) return false;
	return isSameDeviceDirectory(deviceId ?? LOCAL_DEVICE_ID, a, b);
}

/**
 * Validate a task's run target and return the canonical device id (null = this server).
 *
 * Every identity in `userIds` must be able to see the device. There are two: whoever is
 * saving the task right now (they must not be able to point a task at a machine they
 * cannot reach) and the task's creator (the run executes with THAT person's authority,
 * so a device only the editor can see would skip every run). For a task saved by its own
 * creator both are the same person and the check runs once.
 *
 * Order matters: callers pass the acting editor first. `resolveNarratorDefaultDeviceRequest`
 * names an offline device in its error message, so checking the creator first could tell
 * an editor that a device they cannot see exists — the editor's own visibility refuses the
 * reference before the creator's set is ever consulted.
 *
 * The device also has to be online for the directory check below it, which is the point
 * of doing this at save time — a task whose directory is wrong skips every run, and the
 * person is still looking at the form. The directory is checked once, not once per
 * identity: both identities resolve to the same device or the save already failed.
 *
 * The canonical id is returned rather than the request value because a request may carry
 * a slug: the directory check and every later run resolve devices by id.
 *
 * A remote directory is mandatory rather than defaulted: this server's home and project
 * paths do not exist on that machine, so there is nothing honest to fall back to.
 */
async function resolveTaskRunTarget(input: {
	deviceId: string | null;
	cwd: string | null | undefined;
	projectId: string | null;
	userIds: readonly string[];
}): Promise<string | null> {
	if (!input.deviceId) return null;
	let resolved: string | null = null;
	for (const userId of new Set(input.userIds)) {
		const deviceId = await resolveCreationDevice(userId, input.projectId, input.deviceId);
		resolved = deviceId === LOCAL_DEVICE_ID ? null : deviceId;
	}
	if (!resolved) return null;
	await resolveRemoteCreationCwd(resolved, input.cwd ?? undefined);
	return resolved;
}

/**
 * Saving a task that names a project requires write access to that project.
 *
 * Checked before the device and directory are touched, because the device list is keyed
 * by project: an unverified project id would otherwise become the scope that decides
 * device visibility, and the path check's answer would reveal whether a directory exists
 * on someone else's executor.
 */
async function assertTaskProjectWritable(
	projectId: string | null,
	principal: NarratorPrincipal,
): Promise<void> {
	if (!projectId) return;
	const project = await readQuery(
		db.query.projects.findFirst({
			where: eq(projects.id, projectId),
			columns: { id: true, ownerUserId: true, visibility: true },
		}),
		{ executionPolicy: "worker-required" },
	);
	if (!project) throw new ValidationError("Project not found");
	if (!(await canWriteProject(project, principal))) {
		throw new ValidationError("No write access to this project");
	}
}

/**
 * The ACL principal a task runs as: its creator, with the creator's LIVE role.
 *
 * The role is read from `users` rather than assumed, because `isAdmin: false` is not a
 * neutral default here — it is a claim that the creator is not an administrator. An
 * admin-created task was therefore judged as a plain user against its own narrator, and
 * on a session with no owner (every narrator that predates access control has
 * `owner_user_id = NULL`) there was nothing left to pass: not owner, not the write
 * audience, no explicit grant. The run reported "creator no longer has write access" to
 * the very person who could drive that session by hand in the UI, which is why the
 * message reads as a lie rather than as a permission problem.
 *
 * Live rather than snapshotted at creation time, matching `chat-service`'s
 * `resolvePrincipal` and the auth middleware: a demotion has to reach the scheduler on
 * the next tick, not whenever the task is next edited.
 *
 * A task with no `createdBy` (created before the column, or whose user was deleted)
 * resolves to the empty id and no admin flag. That is the fail-closed direction: it
 * matches no owner and no grant, so such a task can only reuse a session that is
 * genuinely open to everyone, and otherwise gets a fresh narrator of its own.
 */
/** The live ACL principal of one user; an absent id is the empty, fail-closed principal. */
export async function principalForUser(userId: string): Promise<NarratorPrincipal> {
	if (!userId) return { userId: "", isAdmin: false };
	const user = await readQuery(
		db.query.users.findFirst({
			where: eq(users.id, userId),
			columns: { role: true },
		}),
		{ executionPolicy: "worker-required" },
	);
	return { userId, isAdmin: user?.role === "admin" };
}

async function principalForTask(task: ScheduledTask): Promise<NarratorPrincipal> {
	return principalForUser(task.createdBy ?? "");
}

export const scheduledTaskService = {
	/**
	 * The tasks `principal` manages, up to {@link LIST_MAX}: their own, or every one for an
	 * administrator. Without a principal: every task.
	 *
	 * `truncated` reports whether rows were left behind, which is the part callers must
	 * not drop: a list that is silently short reads as "these are all the tasks", and
	 * the thing it hides is a schedule the user believes is armed.
	 */
	async list(
		principal?: NarratorPrincipal,
	): Promise<{ tasks: ScheduledTask[]; truncated: boolean }> {
		// `LIMIT n + 1` rather than a separate COUNT: one extra row answers "is there
		// more" without a second scan of the table.
		const rows = await readQuery(
			db.query.scheduledTasks.findMany({
				where:
					principal && !principal.isAdmin
						? eq(scheduledTasks.createdBy, principal.userId)
						: undefined,
				orderBy: (t) => [asc(t.createdAt)],
				limit: LIST_MAX + 1,
			}),
			{ executionPolicy: "worker-required" },
		);
		if (rows.length > LIST_MAX) {
			logger.warn("scheduled task list truncated", { limit: LIST_MAX });
			return { tasks: rows.slice(0, LIST_MAX), truncated: true };
		}
		return { tasks: rows, truncated: false };
	},

	async get(id: string): Promise<ScheduledTask | undefined> {
		return readQuery(db.query.scheduledTasks.findFirst({ where: eq(scheduledTasks.id, id) }), {
			executionPolicy: "worker-required",
		});
	},

	/**
	 * The task, for whoever wants to read, change, run or delete it: its creator or an
	 * administrator. A run acts as the creator, so nobody else may decide what it does. A task
	 * without a creator belongs to administrators only.
	 */
	async getManaged(id: string, principal: NarratorPrincipal): Promise<ScheduledTask> {
		const task = await this.get(id);
		if (!task) throw new NotFoundError("ScheduledTask", id);
		if (!principal.isAdmin && (!principal.userId || task.createdBy !== principal.userId))
			throw new ForbiddenError("Only the task's creator or an administrator can manage it.");
		return task;
	},

	async create(input: CreateScheduledTaskInput): Promise<ScheduledTask> {
		const runContext = input.runContext ?? "standalone";
		if (runContext === "project" && !input.projectId) {
			throw new ValidationError("project runContext requires projectId");
		}
		const deviceId = normalizeTaskDeviceId(input.deviceId);
		const projectId = input.projectId ?? null;
		const creatorId = input.createdBy ?? "";
		// Project access first: the device and directory checks below are scoped by it.
		await assertTaskProjectWritable(projectId, await principalForUser(creatorId));
		const resolvedDeviceId = await resolveTaskRunTarget({
			deviceId,
			cwd: input.cwd,
			projectId,
			// The run acts as the creator, so device visibility is theirs to prove.
			userIds: [creatorId],
		});
		const timing = {
			cronExpr: input.cronExpr,
			timezone: input.timezone ?? null,
			runsLeft: isOnceSchedule(input.cronExpr) ? 1 : (input.runsLeft ?? null),
			endsOn: input.endsOn ?? null,
		};
		const nextRunAt = requireNextRun(timing);
		const narratorMode = input.narratorMode ?? "new";
		if (narratorMode === "existing")
			await assertChosenSession(input.narratorId, [await principalForUser(creatorId)]);

		const ts = now();
		const row: ScheduledTask = {
			id: generateId(),
			name: input.name,
			enabled: input.enabled ?? true,
			...timing,
			prompt: input.prompt,
			systemPrompt: input.systemPrompt ?? null,
			model: normalizeAutoModelValueForSave(input.model) ?? null,
			permissionMode: input.permissionMode ?? "bypassPermissions",
			locale: input.locale ?? DEFAULT_LOCALE,
			runContext,
			deviceId: resolvedDeviceId,
			cwd: input.cwd ?? null,
			projectId,
			narratorMode,
			cleanupPolicy: input.cleanupPolicy ?? { mode: "none" },
			reuseNarratorId: narratorMode === "existing" ? (input.narratorId ?? null) : null,
			createdBy: input.createdBy ?? null,
			lastRunAt: null,
			nextRunAt: input.enabled === false ? null : nextRunAt,
			lastNarratorId: null,
			lastStatus: null,
			lastError: null,
			createdAt: ts,
			updatedAt: ts,
		};
		await db.insert(scheduledTasks).values(row);
		return row;
	},

	/**
	 * Update a task.
	 *
	 * `actorUserId` is whoever is saving, which is not always the creator: the target is
	 * validated against the actor's own access, so an editor cannot point a task at a
	 * device (or project) they cannot reach themselves.
	 */
	async update(
		id: string,
		input: UpdateScheduledTaskInput,
		options: { actorUserId?: string } = {},
	): Promise<ScheduledTask> {
		const existing = await this.get(id);
		if (!existing) throw new NotFoundError("ScheduledTask", id);

		const runContext = input.runContext ?? normalizeRunContext(existing.runContext);
		const projectId = input.projectId !== undefined ? input.projectId : existing.projectId;
		if (runContext === "project" && !projectId) {
			throw new ValidationError("project runContext requires projectId");
		}

		const actorUserId = options.actorUserId ?? existing.createdBy ?? "";
		const existingDeviceId = normalizeTaskDeviceId(existing.deviceId);
		const requestedDeviceId =
			input.deviceId !== undefined ? normalizeTaskDeviceId(input.deviceId) : existingDeviceId;
		const nextCwd = input.cwd !== undefined ? input.cwd : existing.cwd;
		const existingCwd = existing.cwd ?? null;
		// Compare the effective target, not field presence: the editor sends the whole
		// form on every save, and revalidating an unchanged target would make a task on an
		// offline device impossible to edit at all.
		const targetChanged =
			requestedDeviceId !== existingDeviceId ||
			!sameTaskCwd(existingDeviceId, existingCwd, nextCwd) ||
			projectId !== existing.projectId;
		let deviceId = requestedDeviceId;
		if (targetChanged) {
			await assertTaskProjectWritable(projectId, await principalForUser(actorUserId));
			// Both the editor and the creator have to be able to use the target: the editor
			// must not point a task at something they cannot reach, and the run itself
			// executes with the CREATOR's authority — a device only the editor can see would
			// save fine and then skip every run. The editor is checked first so a private
			// device of the creator never gets named in an error shown to the editor.
			deviceId = await resolveTaskRunTarget({
				deviceId: requestedDeviceId,
				cwd: nextCwd,
				projectId,
				userIds: [actorUserId, existing.createdBy ?? ""],
			});
		}

		const cronExpr = input.cronExpr ?? existing.cronExpr;
		const timezone = input.timezone !== undefined ? input.timezone : existing.timezone;
		const enabled = input.enabled ?? existing.enabled;
		const turnedOn = enabled && !existing.enabled;
		const endsOn = input.endsOn !== undefined ? input.endsOn : existing.endsOn;
		const runsLeft = nextRunsLeft(existing, { ...input, cronExpr, timezone, endsOn });

		const narratorMode = input.narratorMode ?? existing.narratorMode;
		const modeChanged = narratorMode !== existing.narratorMode;
		const chosenId =
			input.narratorId ?? (existing.narratorMode === "existing" ? existing.reuseNarratorId : null);
		const chosenChanged =
			narratorMode === "existing" && (modeChanged || chosenId !== existing.reuseNarratorId);
		if (chosenChanged || (narratorMode === "existing" && turnedOn))
			// Both again: the run acts as the creator, whoever saves it.
			await assertChosenSession(chosenId, [
				await principalForUser(actorUserId),
				await principalForUser(existing.createdBy || actorUserId),
			]);

		// Recompute nextRunAt whenever schedule or enabled state changes. Otherwise it is left
		// out of the patch: `existing` came from a Worker read, and writing it back could undo a
		// run's claim that re-armed the schedule in between.
		let nextRunAt = existing.nextRunAt;
		const scheduleChanged =
			input.cronExpr !== undefined ||
			input.timezone !== undefined ||
			input.enabled !== undefined ||
			input.endsOn !== undefined ||
			runsLeft !== existing.runsLeft;
		if (scheduleChanged) {
			if (!enabled) {
				nextRunAt = null;
			} else {
				nextRunAt = requireNextRun({ cronExpr, timezone, runsLeft, endsOn });
			}
		}

		const patch: Partial<ScheduledTask> = {
			...(input.name !== undefined && { name: input.name }),
			...(input.cronExpr !== undefined && { cronExpr: input.cronExpr }),
			...(input.timezone !== undefined && { timezone: input.timezone }),
			...(input.prompt !== undefined && { prompt: input.prompt }),
			...(input.systemPrompt !== undefined && { systemPrompt: input.systemPrompt }),
			...(input.model !== undefined &&
				input.model !== existing.model && {
					model: normalizeAutoModelValueForSave(input.model),
				}),
			...(input.permissionMode !== undefined && { permissionMode: input.permissionMode }),
			...(input.locale !== undefined && { locale: input.locale }),
			...((input.runContext !== undefined || existing.runContext !== runContext) && { runContext }),
			// A slug is stored as the canonical id, so every later run resolves it directly.
			...(deviceId !== existingDeviceId && { deviceId }),
			// A remembered session on the previous device cannot serve the new target.
			...(deviceId !== existingDeviceId &&
				narratorMode !== "existing" && { reuseNarratorId: null }),
			// The session a person chose is not one that the task may go on "reusing".
			...(modeChanged && existing.narratorMode === "existing" && { reuseNarratorId: null }),
			...(chosenChanged && { reuseNarratorId: chosenId }),
			...(input.cwd !== undefined && { cwd: input.cwd }),
			...(input.projectId !== undefined && { projectId: input.projectId }),
			...(input.narratorMode !== undefined && { narratorMode: input.narratorMode }),
			...(input.cleanupPolicy !== undefined && { cleanupPolicy: input.cleanupPolicy }),
			...(input.enabled !== undefined && { enabled: input.enabled }),
			...(turnedOn && {
				// It may say why the task was paused; the run history keeps the run's own reason.
				lastError: null,
				...(!existing.createdBy && options.actorUserId && { createdBy: options.actorUserId }),
			}),
			...(scheduleChanged && { nextRunAt }),
			...(input.endsOn !== undefined && { endsOn }),
			// Left out otherwise, like nextRunAt: a run may have used one up in between.
			...(runsLeft !== existing.runsLeft && { runsLeft }),
			updatedAt: now(),
		};
		await db.update(scheduledTasks).set(patch).where(eq(scheduledTasks.id, id));
		const updated = await this.get(id);
		if (!updated) throw new NotFoundError("ScheduledTask", id);
		await syncQueuedRuns(existing, updated);
		return updated;
	},

	async setEnabled(
		id: string,
		enabled: boolean,
		options: { actorUserId?: string } = {},
	): Promise<ScheduledTask> {
		return this.update(id, { enabled }, options);
	},

	async delete(id: string): Promise<void> {
		const existing = await this.get(id);
		if (!existing) throw new NotFoundError("ScheduledTask", id);
		const queued = await queuedRunsOf(id);
		// Explicit detach also covers SQLite ALTER ADD REFERENCES migrations whose
		// generator omits ON DELETE SET NULL. Deleting a task never deletes sessions.
		db.transaction((tx) => {
			tx.update(narrators)
				.set({ scheduledTaskId: null })
				.where(eq(narrators.scheduledTaskId, id))
				.run();
			tx.delete(scheduledTasks).where(eq(scheduledTasks.id, id)).run();
		});
		// Its runs are gone with it, so none of these could start any more.
		for (const run of queued) await removeQueuedPrompt(run.narratorId, id);
	},

	/** Tasks that are enabled and due (nextRunAt <= now). */
	async listDue(at: Date = new Date()): Promise<ScheduledTask[]> {
		return collectKeysetRows(
			(after) =>
				readQuery(
					db
						.select()
						.from(scheduledTasks)
						.where(
							and(
								eq(scheduledTasks.enabled, true),
								lte(scheduledTasks.nextRunAt, at.toISOString()),
								after === null ? undefined : gt(scheduledTasks.id, after),
							),
						)
						.orderBy(asc(scheduledTasks.id))
						.limit(100),
					{ executionPolicy: "worker-required" },
				),
			(row) => row.id,
		);
	},

	/**
	 * Re-arm next run times on startup. We intentionally do NOT backfill missed
	 * runs while the server was down — only schedule the next future fire to
	 * avoid a thundering herd of catch-up runs at boot.
	 */
	async recoverOnStartup(): Promise<void> {
		const tasks = await collectKeysetRows(
			(after) =>
				readQuery(
					db
						.select({
							id: scheduledTasks.id,
							cronExpr: scheduledTasks.cronExpr,
							timezone: scheduledTasks.timezone,
							runsLeft: scheduledTasks.runsLeft,
							endsOn: scheduledTasks.endsOn,
							nextRunAt: scheduledTasks.nextRunAt,
						})
						.from(scheduledTasks)
						.where(
							and(
								eq(scheduledTasks.enabled, true),
								after === null ? undefined : gt(scheduledTasks.id, after),
							),
						)
						.orderBy(asc(scheduledTasks.id))
						.limit(200),
					{ executionPolicy: "worker-required" },
				),
			(row) => row.id,
		);
		const at = new Date();
		for (const task of tasks) {
			const next = nextScheduledRun(task, at);
			// Its one time passed while the server was down. It stays due, and `runTask` decides.
			if (next === null && task.nextRunAt !== null && isOnceSchedule(task.cronExpr)) continue;
			// An expression that no longer parses would leave the task enabled but never due.
			// Record why, so the task list shows a failure instead of a schedule that went quiet.
			const cronError = next === null ? cronParseError(task.cronExpr, task.timezone) : null;
			if (cronError !== null) {
				logger.warn("Scheduled task has an invalid cron expression and will not run", {
					taskId: task.id,
					cronExpr: task.cronExpr,
					timezone: task.timezone,
					error: cronError,
				});
			}
			await db
				.update(scheduledTasks)
				.set({
					nextRunAt: next,
					...(cronError !== null && {
						lastStatus: "failed" as const,
						lastError: `Invalid cron expression: ${cronError}`,
					}),
					// Its last day passed while the server was down.
					...(next === null && cronError === null && { enabled: false, runsLeft: 0 }),
					updatedAt: now(),
				})
				.where(eq(scheduledTasks.id, task.id));
		}
		if (tasks.length > 0) {
			logger.info(`Re-armed ${tasks.length} scheduled task(s)`);
		}
	},

	/**
	 * Execute a task: spawn (or reuse) a narrator and inject the prompt to
	 * auto-start its agent loop. Records the run, which stays open until its session answers or
	 * stops (`scheduled-task-runs.ts`), and re-arms nextRunAt.
	 * `manual` runs skip the schedule re-arm gate but still update lastRun state.
	 */
	async runTask(id: string, opts: { manual?: boolean } = {}): Promise<void> {
		await runLock.acquire(id, async () => {
			const task = await this.get(id);
			if (!task) throw new NotFoundError("ScheduledTask", id);

			if (!opts.manual) {
				// `listDue` and the read above run on a Worker, so the task can be disabled or
				// rescheduled before we get here. Claim the run in the write itself: it only
				// succeeds while the row is still enabled and due, and it re-arms the schedule, so
				// a persistent failure cannot wedge it. The task may end here, with its last run ahead.
				const claimedAt = now();
				const claim = db
					.update(scheduledTasks)
					.set({ ...afterDueTime(task), updatedAt: claimedAt })
					.where(
						and(
							eq(scheduledTasks.id, id),
							eq(scheduledTasks.enabled, true),
							lte(scheduledTasks.nextRunAt, claimedAt),
							// What is written was counted from this number.
							task.runsLeft === null
								? isNull(scheduledTasks.runsLeft)
								: eq(scheduledTasks.runsLeft, task.runsLeft),
						),
					)
					.returning({ id: scheduledTasks.id })
					.all();
				if (claim.length === 0) return;
			}

			const run = {
				id: generateId(),
				taskId: id,
				runContext: normalizeRunContext(task.runContext),
				manual: opts.manual === true,
				startedAt: now(),
			};
			if (!opts.manual && !task.createdBy) {
				// Nobody answers for it any more. Who turns it on again becomes its creator.
				recordScheduledRun({
					...run,
					narratorId: null,
					status: "skipped",
					error:
						task.locale === "zh-CN"
							? "创建它的账号已经删除，任务已暂停。请管理员看过内容后再启用；启用后任务归这位管理员，并以其身份运行。"
							: "Its creator's account was deleted, so the task is paused. An admin should read it before turning it on again: it then belongs to that admin and runs as them.",
					pause: true,
				});
				return;
			}

			if (
				!opts.manual &&
				isOnceSchedule(task.cronExpr) &&
				task.nextRunAt !== null &&
				Date.now() - Date.parse(task.nextRunAt) > ONCE_LATE_MS
			) {
				recordScheduledRun({
					...run,
					narratorId: null,
					status: "skipped",
					error:
						task.locale === "zh-CN"
							? "到点时服务没有开着，错过了，没有补跑。还要做的话可以点「立即运行」。"
							: "The server was not running at that time, so this run was missed. Use Run now if you still want it.",
					pause: true,
				});
				return;
			}

			let status: "running" | "failed" | "skipped";
			let error: string | null = null;
			let narratorId: string | null = null;
			let dispatched = false;
			let pause = false;

			try {
				const result =
					(await this.skipWhilePreviousRunGoes(task)) ??
					(await this.launchNarrator(task, (target, queued) => {
						recordScheduledRun({
							...run,
							...(queued && { startedAt: null, error: queued.why }),
							narratorId: target,
							status: "running",
						});
						dispatched = true;
					}));
				status = result.status;
				narratorId = result.narratorId;
				error = result.error ?? null;
				pause = result.pause === true;
				if (result.reuseNarratorId !== undefined)
					await db
						.update(scheduledTasks)
						.set({ reuseNarratorId: result.reuseNarratorId, updatedAt: now() })
						// A person may have chosen a session for the task in the meantime.
						.where(and(eq(scheduledTasks.id, id), eq(scheduledTasks.narratorMode, "reuse")));
				// Audit trail: scheduled tasks run unattended, often under bypassPermissions,
				// so record every dispatch (who created it, which narrator, outcome) for traceability.
				logger.info("Scheduled task run", {
					taskId: id,
					name: task.name,
					status,
					narratorId,
					runContext: run.runContext,
					deviceId: normalizeTaskDeviceId(task.deviceId),
					permissionMode: task.permissionMode,
					createdBy: task.createdBy,
					manual: run.manual,
				});
			} catch (err) {
				status = "failed";
				error = err instanceof Error ? err.message : String(err);
				logger.error("Scheduled task run failed", { taskId: id, error });
			}

			// A dispatched run is recorded already, and its session ends it.
			if (dispatched) {
				if (status === "failed") settleScheduledRun(run.id, { status, error: error ?? "" });
			} else recordScheduledRun({ ...run, narratorId, status, error, pause });

			// The run was dispatched, not finished. The planner protects in-flight loops.
			// Failed dispatches still have durable creation provenance and can be retained/cleaned.
			try {
				await cleanupScheduledTaskNarrators(id);
			} catch (err) {
				logger.warn("Scheduled task narrator cleanup failed", { taskId: id, error: String(err) });
			}
		});
	},

	/**
	 * List run-history rows for a task, newest first. Cursor-paginated via the
	 * `createdAt` of the last row seen (LIMIT n+1 to detect more; no COUNT).
	 */
	async listRuns(
		taskId: string,
		opts: { limit?: number; cursor?: string | null } = {},
	): Promise<{ runs: ScheduledTaskRun[]; nextCursor: string | null }> {
		const limit = Math.min(Math.max(opts.limit ?? RUNS_PAGE_DEFAULT, 1), RUNS_PAGE_MAX);
		const where = opts.cursor
			? and(eq(scheduledTaskRuns.taskId, taskId), lt(scheduledTaskRuns.createdAt, opts.cursor))
			: eq(scheduledTaskRuns.taskId, taskId);
		const rows = await readQuery(
			db.query.scheduledTaskRuns.findMany({
				where,
				orderBy: (t) => [desc(t.createdAt)],
				limit: limit + 1,
			}),
			{ executionPolicy: "worker-required" },
		);
		const hasMore = rows.length > limit;
		const runs = hasMore ? rows.slice(0, limit) : rows;
		const nextCursor = hasMore ? (runs[runs.length - 1]?.createdAt ?? null) : null;
		return { runs, nextCursor };
	},

	/** One run of a task at a time. A previous one that nothing moves any more ends here. */
	async skipWhilePreviousRunGoes(task: ScheduledTask): Promise<LaunchResult | null> {
		const open = await readQuery(
			db
				.select(openRunColumns)
				.from(scheduledTaskRuns)
				.where(and(eq(scheduledTaskRuns.taskId, task.id), eq(scheduledTaskRuns.status, "running")))
				.limit(OPEN_RUNS_MAX),
			{ executionPolicy: "worker-required" },
		);
		for (const run of open) {
			if (await isRunGoing(run))
				return {
					status: "skipped",
					narratorId: run.narratorId,
					error:
						run.startedAt === null
							? task.locale === "zh-CN"
								? "上一次还在排队，这次跳过"
								: "The previous run is still queued; skipped this one"
							: task.locale === "zh-CN"
								? "上一次运行还没结束，这次跳过"
								: "The previous run is still going; skipped this one",
				};
			await endQuietRun(run, task.locale);
		}
		return null;
	},

	/**
	 * Ends the runs whose session stopped without the run end that settles them (a crash, a
	 * deleted session). A run has to look quiet on two passes, so the moment between a turn and
	 * the notice that starts the next one does not count, and neither does a restart.
	 */
	async settleQuietRuns(): Promise<void> {
		const open = await readQuery(
			db
				.select({ ...openRunColumns, locale: scheduledTasks.locale })
				.from(scheduledTaskRuns)
				.innerJoin(scheduledTasks, eq(scheduledTasks.id, scheduledTaskRuns.taskId))
				.where(eq(scheduledTaskRuns.status, "running"))
				.limit(OPEN_RUNS_MAX),
			{ executionPolicy: "worker-required" },
		);
		const quiet = new Set<string>();
		for (const run of open) {
			await startLeftInQueue(run);
			if ((await isRunGoing(run)) || (await awaitsAnswer(run))) continue;
			if (quietRuns.has(run.id)) await endQuietRun(run, run.locale);
			else quiet.add(run.id);
		}
		quietRuns = quiet;
	},

	/**
	 * Core narrator launch logic. Returns the run outcome without touching the
	 * task row (the caller persists state). `onDispatch` runs just before the prompt is sent.
	 */
	async launchNarrator(task: ScheduledTask, onDispatch?: OnDispatch): Promise<LaunchResult> {
		if (task.narratorMode === "existing") {
			const problem = await chosenSessionProblem(task.reuseNarratorId, [
				await principalForTask(task),
			]);
			return problem
				? cannotRun(task, problem.zh, problem.en)
				: queueForSession(task, task.reuseNarratorId as string, onDispatch);
		}

		// Resolve the target narrator id (reuse existing or create new).
		let narratorId: string | null = null;
		let newReuseId: string | null | undefined;

		let contextProjectId: string | null = null;
		let cwd = task.cwd ?? null;
		/** The device this run executes on; null means this server. */
		let targetDeviceId = normalizeTaskDeviceId(task.deviceId);
		if (normalizeRunContext(task.runContext) === "project") {
			if (!task.projectId) {
				return cannotRun(task, "它没有选项目", "It has no project");
			}
			const project = await readQuery(
				db.query.projects.findFirst({
					where: eq(projects.id, task.projectId),
					columns: { id: true, ownerUserId: true, visibility: true, gitPath: true },
				}),
				{ executionPolicy: "worker-required" },
			);
			if (!project) {
				return cannotRun(task, "它的项目已经不在了", "Its project is gone");
			}
			// A task must not keep launching sessions in a project its creator has since
			// lost write access to.
			if (!(await canWriteProject(project, await principalForTask(task)))) {
				return cannotRun(
					task,
					"创建者已经不能写这个项目",
					"Its creator no longer has write access to this project",
				);
			}
			contextProjectId = project.id;
			// The project directory is a path on THIS server; a remote run supplies its own.
			if (!targetDeviceId) cwd ??= project.gitPath;
		}

		if (targetDeviceId) {
			// Re-resolve the device instead of trusting the row: it can be revoked, renamed
			// (slug change), or offline since the task was saved. A skip — not a failure —
			// is the right answer for all three, because the circuit breaker disables a task
			// after repeated failures and "that machine is switched off" is not a bad task.
			const devices = (await resolveSessionDevices(contextProjectId, task.createdBy ?? null)) ?? [];
			const device = devices.find(
				(entry) => entry.id === targetDeviceId || entry.slug === targetDeviceId,
			);
			if (!device) {
				return {
					status: "skipped",
					narratorId: null,
					error: "Execution device is no longer available",
				};
			}
			if (!device.online) {
				return {
					status: "skipped",
					narratorId: null,
					error: `Execution device is offline: ${device.name}`,
				};
			}
			targetDeviceId = device.id;
			// There is nothing honest to fall back to here: this server's home and project
			// directory do not exist on that machine, and starting somewhere the task did
			// not configure is worse than not starting at all.
			if (!cwd?.trim()) {
				return {
					status: "skipped",
					narratorId: null,
					error: "Choose a working directory on the selected execution device",
				};
			}
			try {
				cwd = await resolveRemoteCreationCwd(device.id, cwd);
			} catch (err) {
				return {
					status: "skipped",
					narratorId: null,
					error: err instanceof Error ? err.message : String(err),
				};
			}
		}

		if (task.narratorMode === "reuse" && task.reuseNarratorId) {
			// getById throws NotFoundError when the remembered narrator was deleted;
			// swallow it so we fall back to creating a fresh narrator below instead
			// of failing the run permanently.
			const existing = await narratorService.getById(task.reuseNarratorId).catch(() => null);
			// The remembered narrator may since have been transferred or un-shared, and a
			// task must not keep writing to a session its creator can no longer reach.
			// A session on a different device cannot serve this run either — its tools
			// execute where it was created, not where the task now points — and the same
			// holds for a session whose directory on that device is no longer the one the
			// task names: the router binds relative paths to the SESSION's workspace, so
			// reusing it would silently run the prompt in the old directory.
			// Falls through to a fresh one.
			const sameDevice =
				(existing?.defaultDeviceId ?? LOCAL_DEVICE_ID) === (targetDeviceId ?? LOCAL_DEVICE_ID);
			const sessionDirectory = existing
				? (existing.workspaceDirectories?.[existing.defaultDeviceId ?? LOCAL_DEVICE_ID]?.cwd ??
					existing.cwd ??
					null)
				: null;
			// Only an explicitly configured directory is compared: a task that relies on the
			// project directory keeps following it across runs, as it did before devices.
			// The value compared is the RESOLVED one: a remote stat may have replaced the
			// configured path with its canonical target (a symlink like `/srv/current`), and
			// the session recorded that resolved path. Comparing the input string instead
			// would mismatch on every run and open a new session each time.
			const configuredCwd = task.cwd?.trim() || null;
			const sameDirectory =
				!configuredCwd ||
				isSameDeviceDirectory(targetDeviceId ?? LOCAL_DEVICE_ID, sessionDirectory, cwd);
			const mayReuse =
				existing !== null &&
				sameDevice &&
				sameDirectory &&
				(await canWriteNarrator(existing, await principalForTask(task)));
			if (existing && mayReuse && existing.status !== "archived") {
				narratorId = existing.id;
			}
		}
		if (!narratorId) {
			const created = await narratorService.create({
				contextProjectId,
				model: task.model ?? undefined,
				systemPrompt: task.systemPrompt ?? undefined,
				permissionMode: task.permissionMode,
				startInPlanMode: false,
				cwd: cwd ?? getHome(),
				// Null means this server; `narrator-service` turns this plus `cwd` into the
				// session's per-device directory map.
				defaultDeviceId: targetDeviceId,
				title: task.name,
				extraTraits: ["scheduled"],
				scheduledTaskId: task.id,
				// Whoever configured the task owns the sessions it spawns — the same id
				// already used as the run's message author and ACL principal.
				ownerUserId: task.createdBy ?? null,
				// Nobody watches this session, so a question that gets no answer must not hold it.
				questionReflectionOverride: "on",
			});
			narratorId = created.id;
			if (task.narratorMode === "reuse") newReuseId = created.id;
		}

		if (!narratorId) {
			return { status: "skipped", narratorId: null, error: "Could not resolve a narrator" };
		}

		// A session that is already there may be busy.
		if (newReuseId === undefined && task.narratorMode === "reuse")
			return queueForSession(task, narratorId, onDispatch);

		onDispatch?.(narratorId);
		// Scheduler-driven run: `createdBy` is whoever configured the task, not
		// someone who typed this turn, so attribute it to the scheduler.
		await sendMessage(
			narratorId,
			task.prompt,
			undefined,
			task.locale,
			false,
			null,
			task.createdBy ?? null,
			undefined,
			null,
			{ origin: "system", originLabel: formatOriginLabel("scheduledTask", task.name) },
			undefined,
			undefined,
			undefined,
			undefined,
			task.id,
		);

		return { status: "running", narratorId, reuseNarratorId: newReuseId };
	},
};
