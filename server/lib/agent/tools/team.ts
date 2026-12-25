/**
 * Team — a team coordinator's control surface over its work items (docs/PROJECT_TEAMS-PLAN.md
 * §二.4, P3). Offered only to sessions with the `team` trait (the orchestrator filters it); the
 * service refuses any other caller as well.
 *
 * The server does the work and the coordinator reads the result: worktrees are made and removed
 * through the existing worktree service, every change is a `team_work_events` row naming this
 * agent. Merging is the agents' own git / gh work (P1a); `work.merged` only records it after the
 * server checked the commit is in the base. Permission is per action in `narrator-permission.ts`:
 * bookkeeping (`work.merged` included) and the team's own worktree creation are allowed outside
 * read-only, plan and review modes; `cleanup` uses the dedicated worktree deletion policy.
 * Its target and authority come from the server, never from the tool arguments.
 */
import {
	TEAM_BRANCH_MAX_LENGTH,
	TEAM_CHECKIN_MAX_MINUTES,
	TEAM_CHECKIN_MIN_MINUTES,
	TEAM_EXCLUSIVE_PATH_MAX_LENGTH,
	TEAM_REVIEW_SUMMARY_MAX_LENGTH,
	TEAM_REVIEW_VERDICTS,
	TEAM_TOOL_ACTIONS,
	TEAM_WORK_BRANCH_HINT_MAX_LENGTH,
	TEAM_WORK_DEPENDENCIES_MAX,
	TEAM_WORK_TITLE_MAX_LENGTH,
	type TeamToolAction,
} from "@shared/project-teams";
import { z } from "zod/v4";
import { AppError } from "../../errors";
import { mergeBaseCommand } from "../../prompts/team-lead";
import type { ToolContext, ToolDefinition, ToolResult } from "../types";

export const TEAM_TOOL_NAME = "Team";

/** Actions that only read; every other action writes team state. */
export function isTeamReadAction(input: Record<string, unknown>): boolean {
	return (
		input.action === "work.list" ||
		input.action === "lock.status" ||
		(input.action === "brief" && typeof input.text !== "string")
	);
}

/** Never treat deletion as an ordinary Team bookkeeping action. */
export function isTeamCleanupCall(toolName: string, input: Record<string, unknown>): boolean {
	return toolName === TEAM_TOOL_NAME && input.action === "cleanup";
}

const confirmedLossSchema = z
	.object({
		digest: z.string().regex(/^[0-9a-f]{64}$/),
		head: z.string().max(128).nullable(),
		dirtyFileCount: z.number().int().nonnegative(),
		unreachableCommits: z.number().int().nonnegative(),
	})
	.strict();

/**
 * P6a: what to do instead of an action that was removed (still an unknown action: nothing is
 * recorded), for a coordinator that remembers the old ones from an earlier turn.
 */
const REMOVED_ACTION_HINTS: Readonly<Record<string, string>> = {
	"work.sync":
		"work.sync was removed: have the item's worker merge its base in with git merge --no-ff in the item's worktree (a merge commit; for an origin/<branch> base, git fetch origin first; never a rebase). Nothing was recorded.",
	decision: "decision was removed: say it in your report. Nothing was recorded.",
};

function removedActionHint(args: unknown): string | null {
	if (typeof args !== "object" || args === null) return null;
	const action = (args as { action?: unknown }).action;
	return typeof action === "string" && Object.hasOwn(REMOVED_ACTION_HINTS, action)
		? (REMOVED_ACTION_HINTS[action] ?? null)
		: null;
}

/**
 * A refused Team input, as the tool's own errors read (`{ error: { code, message } }`), with the
 * hint for a retired action. Used by the executor's validation (which runs first in production)
 * and by `execute` itself. The message lists issue paths and Zod's text, never the raw input.
 */
function formatTeamValidationError(error: z.ZodError, input: unknown): string {
	const removed = removedActionHint(input);
	return JSON.stringify({
		error: {
			code: "INVALID_ARGUMENT",
			message: error.issues
				.slice(0, 5)
				.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
				.join("; "),
		},
		...(removed ? { nextAction: removed } : {}),
	});
}

export const teamToolParameters = z.object({
	action: z.enum(TEAM_TOOL_ACTIONS),
	item: z.string().min(1).max(64).optional().describe("Work item id"),
	title: z
		.string()
		.min(1)
		.max(TEAM_WORK_TITLE_MAX_LENGTH)
		.optional()
		.describe("work.create: also names the branch"),
	branchHint: z
		.string()
		.max(TEAM_WORK_BRANCH_HINT_MAX_LENGTH)
		.optional()
		.describe(
			'work.create: a few English words for the branch, e.g. "login unit tests". Needed when the title is not in English',
		),
	dependsOn: z
		.array(z.string().min(1).max(64))
		.max(TEAM_WORK_DEPENDENCIES_MAX)
		.optional()
		.describe(
			"work.create, work.update: ids of items to wait for. work.update replaces the list ([] clears it), only while the item is queued. A dependency on another base reaches this item only once it is in this item's base",
		),
	base: z
		.string()
		.min(1)
		.max(TEAM_BRANCH_MAX_LENGTH)
		.optional()
		.describe(
			"work.create: a local branch, origin/<branch> (as last fetched) or another item's branch to stack on (added to dependsOn while unfinished), instead of the team's base. The item merges back into it. Not a tag, commit or HEAD. work.update: the new base",
		),
	verdict: z
		.enum(TEAM_REVIEW_VERDICTS)
		.optional()
		.describe(
			'work.review: "blocker" for a wrong result, data loss, a security problem or a clear regression; otherwise "clear"',
		),
	findings: z
		.number()
		.int()
		.min(0)
		.max(100_000)
		.optional()
		.describe("work.review: number of issues"),
	summary: z
		.string()
		.max(TEAM_REVIEW_SUMMARY_MAX_LENGTH)
		.optional()
		.describe(
			"work.review: the findings in a few short lines; for a clear round, what was checked",
		),
	reviewer: z
		.string()
		.max(200)
		.optional()
		.describe("work.review: the reviewing subagent's id or alias"),
	commit: z
		.string()
		.min(7)
		.max(64)
		.optional()
		.describe("work.merged: default the item's branch tip. For a squash merge, the squash commit"),
	pr: z
		.union([z.number().int().positive(), z.string().min(1).max(300)])
		.optional()
		.describe("work.merged: pull request number or URL"),
	reason: z.string().max(500).optional().describe("work.cancel: one line"),
	text: z
		.string()
		.max(8192)
		.optional()
		.describe("brief: the new text, at most 4 KB. Omit to read it"),
	minutes: z
		.number()
		.int()
		.min(TEAM_CHECKIN_MIN_MINUTES)
		.max(TEAM_CHECKIN_MAX_MINUTES)
		.optional()
		.describe("checkin: replaces a pending one"),
	note: z.string().max(500).optional().describe("checkin: what to read when woken"),
	force: z
		.boolean()
		.optional()
		.describe(
			"cleanup: only after a person agreed to lose what the refusal reported. Needs confirmedLoss",
		),
	confirmedLoss: confirmedLossSchema
		.optional()
		.describe("cleanup with force: details.loss from the refusal, exactly"),
	path: z
		.string()
		.min(1)
		.max(TEAM_EXCLUSIVE_PATH_MAX_LENGTH)
		.optional()
		.describe("lock.assign, lock.release: a path from lock.status, or one under it"),
	holder: z
		.string()
		.min(1)
		.max(200)
		.optional()
		.describe('lock.assign: a running subagent\'s id or alias, or "self"'),
});

type TeamInput = z.infer<typeof teamToolParameters>;

function result(value: Record<string, unknown>, isError = false): ToolResult {
	return { output: JSON.stringify(value), ...(isError ? { isError: true } : {}) };
}

function requireField<K extends keyof TeamInput>(
	input: TeamInput,
	key: K,
	action: TeamToolAction,
): NonNullable<TeamInput[K]> {
	const value = input[key];
	if (value === undefined || value === null || value === "")
		throw new AppError(`${action} requires ${String(key)}`, 400, "INVALID_ARGUMENT");
	return value as NonNullable<TeamInput[K]>;
}

async function principalOf(ctx: ToolContext) {
	const { narratorWorktreePrincipalForTool } =
		await import("../../../services/narrator-worktree-runtime");
	return narratorWorktreePrincipalForTool(ctx);
}

async function workerLabel(ctx: ToolContext, workerId: string | null): Promise<string | null> {
	if (!workerId) return null;
	const { resolveAgentLabel } = await import("../../../services/subagent-label");
	return (
		(await resolveAgentLabel(ctx.narratorId, workerId, { signal: ctx.signal }).catch(() => "")) ||
		workerId
	);
}

async function resolveReviewer(ctx: ToolContext, reviewer: string | undefined) {
	const trimmed = reviewer?.trim();
	if (!trimmed) return null;
	const { resolveTaskAlias } = await import("../../../services/subagent-alias");
	return resolveTaskAlias(ctx.narratorId, trimmed);
}

/** A lock holder the coordinator named: itself (`self`, its own id) or a subagent's alias or id. */
async function resolveHolder(ctx: ToolContext, holder: string): Promise<string> {
	const trimmed = holder.trim();
	if (trimmed === "self" || trimmed === "me" || trimmed === ctx.narratorId) return ctx.narratorId;
	const { resolveTaskAlias } = await import("../../../services/subagent-alias");
	return resolveTaskAlias(ctx.narratorId, trimmed);
}

async function lockStatusOf(coordinatorId: string) {
	const { pathLockStatusFor } = await import("../../../services/teams/team-path-locks");
	return (await pathLockStatusFor(coordinatorId)).map((entry) => ({
		path: entry.pattern,
		holder:
			entry.holder === null
				? null
				: entry.holder.team === "mine"
					? {
							id: entry.holder.id,
							alias: entry.holder.label,
							team: "yours",
							...(entry.holder.self ? { self: true } : {}),
						}
					: { team: entry.holder.name === null ? "another team" : entry.holder.name },
	}));
}

function cleanupNextAction(code: string): string {
	switch (code) {
		case "WORKTREE_REMOVAL_FORCE_REQUIRED":
			return "Report the exact loss. Only with a person's approval may you request force: true, copying all of details.loss, including its digest, into confirmedLoss.";
		case "WORKTREE_REMOVAL_CHANGED":
		case "TEAM_WORK_ITEM_CHANGED":
			return "The work item or deletion plan changed. Check work.list and start over without force. Never reuse a previous confirmation.";
		case "WORKTREE_REMOVAL_IGNORED_CONFIRMATION_REQUIRED":
			return "Ignored files or hidden changes need review. Ask a person to inspect the worktree removal dialog. Do not retry with force.";
		case "WORKTREE_REMOVAL_RECOVERY_REQUIRED":
		case "WORKTREE_REMOVAL_RECOVERY_CONFLICT":
			return "Ask a person to reconcile the worktree in the removal dialog before trying again.";
		case "WORKTREE_REMOVAL_DEPENDENT_RUNNING":
		case "WORKTREE_REMOVAL_BUSY":
			return "Switch sessions out of the worktree and wait for active tasks to finish. Check for open terminals and browsers before trying again.";
		case "WORKTREE_REMOVAL_DEPENDENT_NOT_ARCHIVED":
			return "Nothing was removed. A conversation that is not a subagent still works in this worktree; a person archives it first.";
		default:
			return "Report the failure code and any recorded effects. Check the worktree's current state before retrying; do not bypass the checks.";
	}
}

/**
 * The item started from a local branch that is behind origin's (a fetch does not move it): where
 * origin's is, and how to start from it instead.
 */
function originAheadHint(
	from: string,
	ahead: { ref: string; commit: string; committedAt: string | null },
) {
	return {
		ref: ahead.ref,
		commit: ahead.commit.slice(0, 12),
		committedAt: ahead.committedAt,
		note: `It started from the local ${from}, which is behind ${ahead.ref}; to start from origin, use base ${ahead.ref} (work.update with base, or base on work.create).`,
	};
}

async function run(input: TeamInput, ctx: ToolContext): Promise<ToolResult> {
	const items = await import("../../../services/teams/work-items");
	const actor = { kind: "agent" as const, id: ctx.narratorId };
	const coordinatorId = ctx.narratorId;
	items.requireCoordinatedTeam(coordinatorId);
	const action = input.action;
	switch (action) {
		case "work.list":
			return result(items.listWorkItems(coordinatorId));
		case "work.create": {
			const item = await items.createWorkItem({
				coordinatorId,
				title: requireField(input, "title", action),
				branchHint: input.branchHint,
				dependsOn: input.dependsOn,
				base: input.base,
				actor,
				principal: await principalOf(ctx),
				signal: ctx.signal,
			});
			const view = items.viewWorkItem(item);
			const { workItemOnBranch } = await import("../../../services/teams/work-item-base");
			const stackedOn = input.base ? workItemOnBranch(item.teamId, item.baseRef) : null;
			return result({
				item: view,
				// Where its branch started, so an old start (an origin/<branch> not fetched lately)
				// shows.
				startedFrom: {
					base: item.start.from,
					commit: item.start.commit.slice(0, 12),
					committedAt: item.start.committedAt,
				},
				...(item.start.originAhead
					? { originAhead: originAheadHint(item.start.from, item.start.originAhead) }
					: {}),
				...(stackedOn ? { stackedOn: stackedOn.id } : {}),
				nextAction:
					(stackedOn
						? `It starts from the branch of "${stackedOn.title}" (${stackedOn.id})${view.dependsOn.includes(stackedOn.id) ? ", which is in its dependsOn: when that item merges, the note tells you to move this item's base to where it merged" : ""}. `
						: "") +
					(view.blockedBy.length > 0
						? "It waits for the items in blockedBy to merge; you get a note when a merge leaves it waiting for nothing (a cancelled one is no longer waited for, but a cancel sends no note): then, for a dependency merged into the same base as this item, delegate it with Agent({ title, workdir: item.worktree, task }), the task starting with: bring the base in with a merge commit in the worktree (git merge --no-ff <base>; for an origin/<branch> base, git fetch origin first), never a rebase (the note says when a dependency merged into another base, which its own base does not bring in). Nothing stops you from starting it earlier."
						: "Delegate it with Agent({ title, workdir: item.worktree, task }); no approval is needed for this directory."),
			});
		}
		case "work.update": {
			const { dependsOn, base } = input;
			if (dependsOn === undefined && base === undefined)
				throw new AppError("work.update requires dependsOn or base", 400, "INVALID_ARGUMENT");
			const itemId = requireField(input, "item", action);
			// One write: the base is checked first, so a refused base leaves dependsOn as it was.
			const update = await items.updateWorkItem({ coordinatorId, itemId, dependsOn, base, actor });
			const { item, base: moved } = update;
			const view = items.viewWorkItem(item);
			const notes: string[] = [];
			if (moved) {
				const label = await workerLabel(ctx, item.workerNarratorId);
				notes.push(
					!moved.changed
						? `Its base was already ${moved.previous}; nothing changed.`
						: `Its base is now ${view.baseRef} (was ${moved.previous}). Only the record changed: its branch does not have the new base yet. ${
								label
									? `Send its worker ("${label}") the instruction to bring the new base in with a merge commit in its worktree (${mergeBaseCommand(view.baseRef, "en")}; never a rebase), resolve conflicts, run the related checks and report.`
									: `When you delegate it, put "bring the new base in with a merge commit (${mergeBaseCommand(view.baseRef, "en")}; never a rebase), then resolve conflicts and run the related checks" first in the brief.`
							}`,
				);
				if (moved.dependencyAdded && moved.stackedOn)
					notes.push(
						`"${moved.stackedOn.title}" (${moved.stackedOn.id}), whose branch it now starts from, was added to its dependsOn.`,
					);
				if (moved.dependencyRemoved)
					notes.push(
						`"${moved.dependencyRemoved.title}" (${moved.dependencyRemoved.id}), added to its dependsOn when it was stacked on that item's branch, was removed from it.`,
					);
				if (moved.changed && moved.stackedOn)
					notes.push(
						`When "${moved.stackedOn.title}" merges, the note tells you to move this item's base to where it merged.`,
					);
			}
			if (update.dependenciesChanged !== null)
				notes.push(
					view.blockedBy.length > 0
						? "It waits for the items in blockedBy to merge; you get a note when a merge leaves it waiting for nothing (a cancel sends no note). Nothing stops you from starting it earlier."
						: "It waits for nothing: delegate it with Agent({ title, workdir: item.worktree, ... }), the prompt starting with: bring the base in with a merge commit in the worktree (git merge --no-ff <base>; for an origin/<branch> base, git fetch origin first), never a rebase.",
				);
			return result({
				item: view,
				changed: update.changed,
				...(moved ? { base: { from: moved.previous, to: view.baseRef } } : {}),
				nextAction: notes.join(" "),
			});
		}
		case "work.review": {
			const verdict = requireField(input, "verdict", action);
			const { item, round } = await items.recordReview({
				coordinatorId,
				itemId: requireField(input, "item", action),
				verdict,
				findings: input.findings ?? 0,
				summary: input.summary,
				reviewer: await resolveReviewer(ctx, input.reviewer),
				actor,
			});
			const label = await workerLabel(ctx, item.workerNarratorId);
			return result({
				item: items.viewWorkItem(item),
				round,
				nextAction:
					verdict === "clear"
						? "Recorded; the item's state did not change. Mark it with work.ready once its worker reports done."
						: label
							? `Recorded; the item's state did not change. Send the blocking findings to the author with Send({ id: "${label}", message }); it keeps its context. If it is archived, restore it first with Agent({ unarchive: "${label}" }). ${round >= 2 ? "That was the last review round: do not review again; if the author disagrees with the findings, put both views to the members." : "At most one more review round; if the reviewer and the author still disagree after it, put both views to the members."}`
							: "Recorded; the item's state did not change. The item has no worker yet: delegate the fixes with Agent({ title, workdir: item.worktree, ... }).",
			});
		}
		case "work.ready": {
			const { item, commitsSinceReview, warnings } = await items.markReady({
				coordinatorId,
				itemId: requireField(input, "item", action),
				actor,
			});
			const notes = [
				...(commitsSinceReview
					? [
							`${commitsSinceReview} commit(s) were made after the last review; if that review mattered, have them looked at unless they only bring the base in.`,
						]
					: []),
				...(warnings?.knowledge
					? [
							"It is marked ready, but the branch leaves the knowledge tree stale (warnings.knowledge): have the worker update each node in warnings.knowledge.nodes (or only bump verified_at after checking it still holds) and anchor each file in warnings.knowledge.uncovered, commit, then mark it ready again.",
						]
					: []),
			];
			return result({
				item: items.viewWorkItem(item),
				commitsSinceReview,
				...(warnings ? { warnings } : {}),
				...(notes.length > 0 ? { note: notes.join(" ") } : {}),
			});
		}
		case "work.merged": {
			const merged = await items.reportMerged({
				coordinatorId,
				itemId: requireField(input, "item", action),
				commit: input.commit,
				pr: input.pr,
				actor,
			});
			return result({
				item: items.viewWorkItem(merged.item),
				commit: merged.commit,
				base: merged.baseRef,
				nextAction:
					"Recorded as merged. Tell the members; if asked, use cleanup for its worktree. The branch is kept.",
			});
		}
		case "work.cancel": {
			const item = items.cancelWorkItem({
				coordinatorId,
				itemId: requireField(input, "item", action),
				reason: input.reason,
				actor,
			});
			const { unfinishedDependentsOf } =
				await import("../../../services/teams/work-item-dependencies");
			const { queued, waitingForNothing } = unfinishedDependentsOf(item.teamId, item.id);
			const named = (refs: readonly { id: string; title: string }[]) =>
				refs.map((ref) => `"${ref.title}" (${ref.id})`).join(", ");
			return result({
				item: items.viewWorkItem(item),
				...(queued.length > 0 ? { dependents: queued.map((entry) => entry.id) } : {}),
				...(waitingForNothing.length > 0
					? { waitingForNothing: waitingForNothing.map((entry) => entry.id) }
					: {}),
				nextAction: `Stop its subagent if it still runs. Its worktree stays until cleanup; the branch is never deleted.${
					queued.length > 0
						? ` The queued items in dependents listed it in their dependsOn: they no longer wait for it, so check whether they still need its change, and update their dependsOn with work.update if another item should carry it.`
						: ""
				}${
					waitingForNothing.length > 0
						? ` These unfinished items now wait for no dependency, and no note will say so (only merges send one): ${named(waitingForNothing)}. Start the queued ones when they are still wanted; have the workers of the started ones bring their base in with a merge commit if they need it.`
						: ""
				}`,
			});
		}
		case "brief": {
			if (typeof input.text !== "string") return result({ brief: items.readBrief(coordinatorId) });
			return result(items.updateBrief({ coordinatorId, text: input.text, actor }));
		}
		case "checkin": {
			const scheduled = items.scheduleCheckin({
				coordinatorId,
				minutes: requireField(input, "minutes", action),
				note: input.note,
				locale: ctx.locale,
				actor,
				userId: ctx.userId ?? null,
			});
			return result({
				...scheduled,
				nextAction: "End your turn; the check-in wakes this session when it is due.",
			});
		}
		case "lock.status": {
			const paths = await lockStatusOf(coordinatorId);
			return result({
				paths,
				...(paths.length === 0
					? {
							note: "This project lists no exclusive paths; a person lists them in the project settings.",
						}
					: {}),
			});
		}
		case "lock.assign": {
			const { assignPathLock } = await import("../../../services/teams/team-path-locks");
			const holderId = await resolveHolder(ctx, requireField(input, "holder", action));
			const change = await assignPathLock({
				coordinatorId,
				path: requireField(input, "path", action),
				holderId,
				actor,
			});
			const label = holderId === coordinatorId ? "you" : await workerLabel(ctx, holderId);
			return result({
				path: change.pattern,
				holder: holderId,
				previous: change.previous,
				changed: change.changed,
				nextAction:
					holderId === coordinatorId
						? "You hold it now: only your own file writes (and those of helper subagents you start that work on no item) may change paths under it; your workers may not: assign it to the one making the change."
						: `${label} holds it now: only its file writes (and those of helper subagents it starts) may change paths under it. Tell it (Send) that it holds the lock, and tell other agents that need a change there to Send it to ${label}.`,
			});
		}
		case "lock.release": {
			const { releasePathLock } = await import("../../../services/teams/team-path-locks");
			const change = await releasePathLock({
				coordinatorId,
				path: requireField(input, "path", action),
				actor,
			});
			return result({
				path: change.pattern,
				previous: change.previous,
				changed: change.changed,
				nextAction: change.changed
					? "Nobody holds it now: every agent write under it is refused until you assign it again."
					: "Your team did not hold it; nothing changed.",
			});
		}
		case "cleanup": {
			const itemId = requireField(input, "item", action);
			const { worktreeRemovalAuthorization: authorization, assertFinalExecutionPermission } = ctx;
			if (!authorization || !assertFinalExecutionPermission)
				throw new AppError(
					"This cleanup has no current deletion authorization. Request a new cleanup.",
					403,
					"WORKTREE_REMOVAL_PERMISSION_REQUIRED",
				);
			const outcome = await items.cleanupWorkItem({
				coordinatorId,
				itemId,
				authorization,
				assertFinalExecutionPermission,
				principal: await principalOf(ctx),
				force: input.force,
				confirmedLoss: input.confirmedLoss,
				actor,
				signal: ctx.signal,
			});
			if (outcome.outcome === "refused")
				return result(
					{
						error: { code: outcome.code },
						details: outcome,
						nextAction: cleanupNextAction(outcome.code),
					},
					true,
				);
			return result({ ...outcome, branchKept: true });
		}
	}
}

export const teamTool: ToolDefinition = {
	name: TEAM_TOOL_NAME,
	description: `For the team coordinator: manage work items, the team brief, check-ins and exclusive paths.

Work items; each has its own branch and worktree:
- work.list: every item. blockedBy lists dependencies not merged yet; mergeFrom is the ref to merge when that is not the base shown.
- work.create: starts from the commit the team's base, or \`base\`, names now. Nothing is fetched: for the latest origin/<branch>, git fetch first. A local base does not follow origin; originAhead in the result says it is behind. dependsOn is a reminder only: the item may start at any time, and you get a note when a merge leaves it waiting for nothing.
- work.update: replaces a queued item's dependsOn, or moves an unfinished item to another base. Only the record changes; its worker merges the new base in.
- work.review: records one advisory review round for people to read. The item's state does not change.
- work.ready: marks an item done; no review is required. Refused while its worktree has uncommitted changes. warnings.knowledge lists knowledge nodes and source files the branch left uncovered, for the worker to fix.
- work.merged: records that the item was merged into its base with git or gh. Refused (TEAM_WORK_ITEM_NOT_IN_BASE) until the commit is in the project repository's local base branch or origin/<base>, so git fetch first; also refused for a commit the branch already had when the item was created.
- work.cancel: stops tracking an item.
- cleanup: removes a merged or cancelled item's worktree, never its branch. An idle one with nothing to lose can go directly; a forced cleanup needs a person's approval of the exact loss. Never work around a refusal.

To bring the base into an item's branch, its worker makes a merge commit in the worktree (git merge --no-ff <base>; for an origin/<branch> base, git fetch origin first), never a rebase.

- brief: reads or replaces the team brief every subagent follows.
- checkin: wakes this session once, after \`minutes\`.
- lock.status, lock.assign, lock.release: the project's exclusive paths, which only a person can define. Agents may write under one only if they hold it or are helper subagents the holder started; your lock does not cover your workers, and with no holder every agent write there is refused. lock.assign gives a path to a running member or moves it, and is refused (TEAM_PATH_LOCK_HELD) while another team holds it.`,
	parameters: teamToolParameters,
	formatValidationError: formatTeamValidationError,
	async execute(args, ctx): Promise<ToolResult> {
		const parsed = teamToolParameters.safeParse(args);
		if (!parsed.success)
			return { output: formatTeamValidationError(parsed.error, args), isError: true };
		try {
			return await run(parsed.data, ctx);
		} catch (cause) {
			return result(
				{
					error: {
						code: cause instanceof AppError ? cause.code : "TEAM_REQUEST_FAILED",
						message: (cause instanceof Error ? cause.message : String(cause)).slice(0, 1024),
					},
					// What a refusal lists for the coordinator to act on (e.g. the stale knowledge
					// nodes of work.ready), bounded by the service.
					...(parsed.data.action !== "cleanup" &&
					cause instanceof AppError &&
					cause.details !== undefined
						? { details: cause.details }
						: {}),
				},
				true,
			);
		}
	},
};
