/**
 * Team — a team coordinator's control surface over its work items (docs/PROJECT_TEAMS-PLAN.md
 * §二.4, P3). Offered only to sessions with the `team` trait (the orchestrator filters it); the
 * service refuses any other caller as well.
 *
 * The server does the work and the coordinator reads the result: worktrees are made and removed
 * through the existing worktree service, every change is a `team_work_events` row naming this
 * agent. Merging is the agents' own git / gh work (P1a); `work.merged` only records it after the
 * server checked the commit is in the base. Permission is per action in `narrator-permission.ts`:
 * bookkeeping (`work.merged` included) and the team's own worktree creation and base sync are
 * allowed outside read-only, plan and review modes; `cleanup` deletes a directory and always
 * waits for a person's approval.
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

/** The one action that deletes a directory: a person approves every call. */
export function isTeamCleanupCall(toolName: string, input: Record<string, unknown>): boolean {
	return toolName === TEAM_TOOL_NAME && input.action === "cleanup";
}

const confirmedLossSchema = z
	.object({
		head: z.string().max(128).nullable(),
		dirtyFileCount: z.number().int().nonnegative(),
		unreachableCommits: z.number().int().nonnegative(),
	})
	.strict();

export const teamToolParameters = z.object({
	action: z
		.enum(TEAM_TOOL_ACTIONS)
		.describe(
			"work.list | work.create | work.update | work.review | work.ready | work.merged | work.sync | work.cancel | brief | checkin | cleanup | decision | lock.assign | lock.release | lock.status",
		),
	item: z
		.string()
		.min(1)
		.max(64)
		.optional()
		.describe(
			"Work item id (work.update, work.review, work.ready, work.merged, work.sync, work.cancel, cleanup; optional for decision).",
		),
	title: z
		.string()
		.min(1)
		.max(TEAM_WORK_TITLE_MAX_LENGTH)
		.optional()
		.describe("work.create: the item's title (also names its branch)."),
	branchHint: z
		.string()
		.max(TEAM_WORK_BRANCH_HINT_MAX_LENGTH)
		.optional()
		.describe(
			'work.create: a few English words for the branch (e.g. "login unit tests"); give them when the title is not in English, since only ASCII words name a branch.',
		),
	dependsOn: z
		.array(z.string().min(1).max(64))
		.max(TEAM_WORK_DEPENDENCIES_MAX)
		.optional()
		.describe(
			"work.create / work.update: ids (from work.list) of items of this team this one waits for to merge. A reminder, not a gate: the item may start at any time, and you get a note when a merge leaves it waiting for nothing. They may be made from another base, but work.sync brings in this item's own base only, so such a dependency's change reaches it only once it is in this item's base. work.update replaces the whole list ([] clears it) and only while the item is queued.",
		),
	base: z
		.string()
		.min(1)
		.max(TEAM_BRANCH_MAX_LENGTH)
		.optional()
		.describe(
			"work.create: the branch the item starts from (its commit now, never fetched) and merges back into, instead of the team's base: a local branch, origin/<branch> (as last fetched: git fetch origin first when you need the latest), or another work item's branch to stack on it (that item, while unfinished, is added to dependsOn). Not a tag, commit id or HEAD. work.update: move an unfinished item to another base (off a stacked branch, the dependency the stacking added is dropped); only the record changes, so have its worker git merge the new base.",
		),
	verdict: z
		.enum(TEAM_REVIEW_VERDICTS)
		.optional()
		.describe(
			'work.review: "blocker" when an issue would cause a wrong result, data loss, a security problem or a clear regression; else "clear" (style, naming and optional refactors are suggestions).',
		),
	findings: z
		.number()
		.int()
		.min(0)
		.max(100_000)
		.optional()
		.describe("work.review: how many issues the review reported."),
	summary: z
		.string()
		.max(TEAM_REVIEW_SUMMARY_MAX_LENGTH)
		.optional()
		.describe(
			"work.review: the findings in a few short lines (each blocking issue; for a clear round, what was checked). People read it in the team panels.",
		),
	reviewer: z
		.string()
		.max(200)
		.optional()
		.describe("work.review: the reviewing subagent's id or alias."),
	commit: z
		.string()
		.min(7)
		.max(64)
		.optional()
		.describe(
			"work.merged: the commit that is now in the base (default: the item's branch tip); for a squash merge, the squash commit.",
		),
	pr: z
		.union([z.number().int().positive(), z.string().min(1).max(300)])
		.optional()
		.describe("work.merged: the pull request it was merged through (number or URL), recorded."),
	reason: z.string().max(500).optional().describe("work.cancel: why, in one line."),
	text: z
		.string()
		.max(8192)
		.optional()
		.describe(
			"brief: the new team brief (at most 4 KB; omit to read it). decision: what you decided on people's behalf.",
		),
	minutes: z
		.number()
		.int()
		.min(TEAM_CHECKIN_MIN_MINUTES)
		.max(TEAM_CHECKIN_MAX_MINUTES)
		.optional()
		.describe("checkin: wake this session after this many minutes (replaces a pending check-in)."),
	note: z.string().max(500).optional().describe("checkin: a note to read when woken."),
	force: z
		.boolean()
		.optional()
		.describe(
			"cleanup: ONLY after a person explicitly agreed to lose the work a refusal reported; requires confirmedLoss.",
		),
	confirmedLoss: confirmedLossSchema
		.optional()
		.describe("cleanup with force: copy details.loss from the refused cleanup exactly."),
	path: z
		.string()
		.min(1)
		.max(TEAM_EXCLUSIVE_PATH_MAX_LENGTH)
		.optional()
		.describe(
			"lock.assign / lock.release: one of the project's exclusive paths (as lock.status lists it), or a path under exactly one of them.",
		),
	holder: z
		.string()
		.min(1)
		.max(200)
		.optional()
		.describe(
			'lock.assign: the running member of your team that will hold the lock: a subagent\'s id or alias, or "self" for you.',
		),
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
	const { narratorWorktreePrincipalForTool } = await import(
		"../../../services/narrator-worktree-runtime"
	);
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
		case "WORKTREE_REMOVAL_CHANGED":
			return "Nothing was removed. Tell the members exactly what details.loss says would be lost. Only if a person explicitly agrees, call cleanup again with force: true and confirmedLoss copied from details.loss.";
		case "WORKTREE_REMOVAL_DEPENDENT_RUNNING":
		case "WORKTREE_REMOVAL_BUSY":
			return "Nothing was removed. A session is still running in this worktree; stop or wait for it, then try again.";
		case "WORKTREE_REMOVAL_DEPENDENT_NOT_ARCHIVED":
			return "Nothing was removed. A conversation that is not a subagent still works in this worktree; a person archives it first.";
		default:
			return "Nothing was removed. Report the code to the members; do not work around it.";
	}
}

/** What the coordinator does after a base sync was handed off, by how the instruction went. */
export function syncNextAction(
	delivery: import("../../../services/teams/work-items").SyncDeliveryStatus,
	label: string | null,
): string {
	switch (delivery) {
		case "started":
		case "queued":
			return `The worker ("${label}") was told to merge the base into its branch and report; the server did not touch the branch. Wait for its report.`;
		case "blocked":
			return `The worker ("${label}") is stopped (a person stopped its last turn, or it ended with an error): the instruction is stored but it will not act on it. A person must resume it, or delegate the sync to another worker with Agent({ workdir: <the item's worktree>, prompt: instruction }).`;
		case "wake_failed":
			return `The instruction is stored for the worker ("${label}"), but it could not be started now and will not act on it until its next turn. Check on it, or Send the instruction again later.`;
		case "failed":
			return `The instruction did not reach the worker ("${label}"). Send it yourself (restore it first with Agent({ unarchive }) if it is archived).`;
		case "none":
			return "The item has no worker yet: delegate the instruction with Agent({ workdir: <the item's worktree>, prompt: instruction }).";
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
						? 'It waits for the items in blockedBy to merge; you get a note when a merge leaves it waiting for nothing (a cancelled one is no longer waited for, but a cancel sends no note): then, for a dependency merged into the same base as this item, run work.sync on it to pick it up from its base and delegate it with Agent({ workdir: item.worktree, subagent_type: "worker", prompt }), the sync instruction first in the prompt (the note says when a dependency merged into another base, which work.sync does not bring in). Nothing stops you from starting it earlier.'
						: 'Delegate it with Agent({ workdir: item.worktree, subagent_type: "worker", prompt }); no approval is needed for this directory.'),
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
									? `Send its worker ("${label}") the instruction to git merge ${view.baseRef} in its worktree with a merge commit (never a rebase), resolve conflicts, run the related checks and report.`
									: `When you delegate it, put "git merge ${view.baseRef} with a merge commit (never a rebase), then resolve conflicts and run the related checks" first in the brief.`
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
						: "It waits for nothing: run work.sync on it, then delegate it with Agent({ workdir: item.worktree, ... }), the sync instruction first in the prompt.",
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
							: "Recorded; the item's state did not change. The item has no worker yet: delegate the fixes with Agent({ workdir: item.worktree, ... }).",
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
					"Recorded as merged. Tell the members; its worktree can be removed with cleanup (a person approves it), and the branch is kept.",
			});
		}
		case "work.sync": {
			const toolUseId = ctx.currentToolUseId;
			const outcome = await items.syncWorkItem({
				coordinatorId,
				itemId: requireField(input, "item", action),
				actor,
				// The coordinator's ordinary message to its own subagent, like Send.
				deliver: toolUseId
					? async (worker, instruction) => {
							const { sendSubagentMessageDetailed } = await import(
								"../../../services/agent-communication"
							);
							const sent = await sendSubagentMessageDetailed({
								callerNarratorId: ctx.narratorId,
								id: worker,
								message: instruction,
								toolUseId,
								toolCallBinding: ctx.toolCallBinding,
								signal: ctx.signal,
								locale: ctx.locale,
								userId: ctx.userId ?? null,
							});
							const target = sent.targets.find((entry) => entry.id === worker) ?? sent.targets[0];
							const [{ isNarratorRuntimeBusy }, { narratorService }] = await Promise.all([
								import("../../../services/narrator-session-state"),
								import("../../../services/narrator-service"),
							]);
							const row = await narratorService.getById(worker).catch(() => null);
							const running =
								isNarratorRuntimeBusy(worker) ||
								row?.status === "working" ||
								row?.status === "waiting";
							return items.syncDeliveryStatus(target?.status, running);
						}
					: undefined,
			});
			if (outcome.outcome !== "handed_off") return result(outcome);
			const label = await workerLabel(ctx, outcome.worker);
			return result({
				...outcome,
				nextAction: syncNextAction(outcome.delivery, label),
			});
		}
		case "work.cancel": {
			const item = items.cancelWorkItem({
				coordinatorId,
				itemId: requireField(input, "item", action),
				reason: input.reason,
				actor,
			});
			const { unfinishedDependentsOf } = await import(
				"../../../services/teams/work-item-dependencies"
			);
			const { queued, waitingForNothing } = unfinishedDependentsOf(item.teamId, item.id);
			const named = (refs: readonly { id: string; title: string }[]) =>
				refs.map((ref) => `"${ref.title}" (${ref.id})`).join(", ");
			return result({
				item: items.viewWorkItem(item),
				...(queued.length > 0 ? { dependents: queued.map((entry) => entry.id) } : {}),
				...(waitingForNothing.length > 0
					? { waitingForNothing: waitingForNothing.map((entry) => entry.id) }
					: {}),
				nextAction: `Stop its subagent if it still runs. Its worktree stays until cleanup, which a person approves; the branch is never deleted.${
					queued.length > 0
						? ` The queued items in dependents listed it in their dependsOn: they no longer wait for it, so check whether they still need its change, and update their dependsOn with work.update if another item should carry it.`
						: ""
				}${
					waitingForNothing.length > 0
						? ` These unfinished items now wait for no dependency, and no note will say so (only merges send one): ${named(waitingForNothing)}. Start the queued ones when they are still wanted; sync the started ones if they need it.`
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
		case "decision": {
			const eventId = items.recordDecision({
				coordinatorId,
				text: requireField(input, "text", action),
				itemId: input.item,
				actor,
			});
			return result({
				recorded: eventId,
				nextAction: "Also say it in your report to the members.",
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
			const outcome = await items.cleanupWorkItem({
				coordinatorId,
				itemId: requireField(input, "item", action),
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
	description:
		"Team coordinator only: manage the team's work items, brief, decisions and check-ins. " +
		"work.list lists items (with dependsOn and blockedBy, the dependencies not merged yet, and pullRequest when the server opened one for the item earlier); work.create makes an item with its own branch and worktree from the commit the team's base branch, or base, names now (never fetched: for origin/<branch>, git fetch first when you need the latest; a local base moves only when someone updates it, never by a fetch, so to follow origin use base origin/<branch>; the result reports the start commit and its time, and originAhead when origin's branch is ahead of a local base): base is another branch, origin/<branch> or another item's branch to stack on it, optionally with dependsOn: items it waits for to merge, a reminder only (it may start at any time; when a merge leaves it waiting for nothing, you get a note); " +
		"work.update replaces a queued item's dependsOn, or moves an unfinished item to another base (record only: its worker merges the new base in); " +
		"work.review records one advisory review round (verdict, findings, a short summary of them, reviewer) for people to read; it never changes the item's state; " +
		"work.ready marks an item done, no review required (refused while its worktree has uncommitted changes; in a repository with knowledge/index.md, a branch that changed code a knowledge node anchors without updating that node, or added a source file no node anchors, is still marked, with warnings.knowledge listing them for the worker to fix); " +
		"work.merged records that you or a worker merged the item into its base with git or gh (item; commit, by default the item's branch tip, for a squash merge the squash commit; pr, a number or URL): the commit must be in the local base branch or origin/<base> of the project repository, else it is refused with TEAM_WORK_ITEM_NOT_IN_BASE (git fetch first), as is a commit the branch already had when the item was created; " +
		"work.sync tells the item's worker to merge the base into its branch with a merge commit (never on the server, never a rebase); it brings in the commit the item's base names now (never fetched); " +
		"work.cancel stops tracking an item; cleanup removes a cancelled or merged item's worktree (never its branch) and always asks a person; " +
		"brief reads or replaces the team brief every subagent follows; decision records a decision taken on people's behalf; " +
		"checkin schedules one wake-up of this session after N minutes; " +
		"lock.status lists the project's exclusive paths (a person sets them in the project settings; agents never add one) with each one's holder; lock.assign gives one exclusive path (path) to a running member of your team (holder: a subagent's id or alias, or \"self\"), or moves it to another member, and is refused (TEAM_PATH_LOCK_HELD) while another team holds it; lock.release frees one your team holds. Only the file writes of the holder and of the helper subagents it starts (not a work item's worker: a lock you hold does not let your workers write) may change paths under an exclusive path; with no holder every agent write there is refused.",
	parameters: teamToolParameters,
	async execute(args, ctx): Promise<ToolResult> {
		const parsed = teamToolParameters.safeParse(args);
		if (!parsed.success)
			return result(
				{
					error: {
						code: "INVALID_ARGUMENT",
						message: parsed.error.issues
							.slice(0, 5)
							.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
							.join("; "),
					},
				},
				true,
			);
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
					...(cause instanceof AppError && cause.details !== undefined
						? { details: cause.details }
						: {}),
				},
				true,
			);
		}
	},
};
