import { z } from "zod/v4";
import { isTeamMember, teamRootOf } from "../../runtime-source";
import type { ToolContext, ToolDefinition, ToolResult } from "../types";

async function reportTeamSendTargetCount(ctx: ToolContext, count: number): Promise<void> {
	if (!ctx.currentToolUseId) return;
	try {
		const { broadcastSendDeliveryResolved } =
			await import("@server/services/send-delivery-resolution");
		await broadcastSendDeliveryResolved(
			ctx.narratorId,
			ctx.currentToolUseId,
			[],
			ctx.toolCallBinding,
			count,
		);
	} catch {
		// Display metadata must not prevent a message from being sent.
	}
}

type TeamAction =
	"list" | "list_agents" | "list_bash" | "get_task" | "file_changes" | "broadcast" | "send";

/**
 * Default and maximum rows PER KIND (agents, bash) for the list actions.
 *
 * These listings used to be unbounded. A narrator that keeps working keeps
 * spawning subagents — which are never reaped — and keeps starting background bash
 * tasks, so the output grew for the lifetime of the session until it dominated the
 * turn it was meant to inform.
 *
 * The default is small because the useful answer is "what is still running"; the
 * ordering puts active members first, so a truncated listing still leads with them.
 * `limit` exists for the cases where the caller genuinely wants more, and `query`
 * for reaching a specific member past the window.
 */
const LIST_DEFAULT_LIMIT = 20;
const LIST_MAX_LIMIT = 100;
/**
 * Terminal bash rows shown alongside the running ones when no `query` is given.
 *
 * Finished tasks are context, not the answer. They are also already age-bounded —
 * `cleanupCompleted` deletes them 30 minutes after completion — so this only caps
 * how much of that window is printed.
 */
const LIST_RECENT_TERMINAL_LIMIT = 5;
/**
 * Helpers shown under each listed agent: the one nested level of a team tree (a first-level
 * subagent's own subagents). Active ones first; the rest is counted, never silently dropped.
 */
const LIST_NESTED_LIMIT = 5;

function clampListLimit(raw: unknown): number {
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return LIST_DEFAULT_LIMIT;
	return Math.min(Math.max(Math.trunc(n), 1), LIST_MAX_LIMIT);
}

/**
 * Trailing note describing what the listing left out.
 *
 * Always emitted when something was omitted: a silently truncated listing reads
 * as "the team is idle" / "that agent does not exist", and both conclusions are
 * worse than a longer output.
 */
function omissionNote(
	kind: string,
	omitted: number,
	capped: boolean,
	searched: boolean,
): string | null {
	if (omitted <= 0) return null;
	const amount = capped ? `${omitted}+` : `${omitted}`;
	const hint = searched
		? "raise `limit` to see more of them"
		: "use `query` to search by name, or raise `limit`";
	return `(${amount} more ${kind} not shown — ${hint})`;
}

function teamMemberType(variant: string | null | undefined): string {
	return variant?.startsWith("subagent:") ? variant.slice(9) : "primary";
}

/** Short preview used for a background bash task's title/command in list output. */
function bashLabel(title: string | null, command: string | null): string {
	const raw = title ?? command ?? "(no title)";
	return raw.length > 80 ? `${raw.slice(0, 80)}…` : raw;
}

/**
 * Resolve a `target_id` to a real narrator id.
 *
 * `list`/`list_agents` print each member's alias, so an alias is what a model
 * naturally passes back — but `file_changes` and `send` index structures keyed by
 * the real narrator id. Without this, naming a member exactly as it was listed
 * would report "no file changes" or "not a direct subagent".
 *
 * Accepts real ids, id prefixes, titles, title slugs and persisted aliases (the
 * same selector grammar Send/Watch honour). Returns the input unchanged when
 * nothing matches, so the caller's own validation produces the error.
 */
async function resolveTeamMemberId(
	callerNarratorId: string,
	selector: string,
	options?: { historical?: boolean; teamId?: string },
): Promise<string> {
	const { resolveSubagentTargets } = await import("@server/services/agent-communication");
	try {
		const targets = await resolveSubagentTargets({
			callerNarratorId,
			id: selector,
			historical: options?.historical,
			teamId: options?.teamId,
		});
		return targets.length === 1 ? targets[0].id : selector;
	} catch (err) {
		if (
			options?.historical &&
			err instanceof Error &&
			err.message.startsWith("Ambiguous subagent target")
		) {
			throw err;
		}
		return selector;
	}
}

export const teamStatusTool: ToolDefinition = {
	name: "TeamStatus",
	description:
		"Query background agents and bash tasks in the current team/session, see which files " +
		"subagents modified, and send messages within the team.\n\n" +
		"Actions:\n" +
		'- "list": List background agents and background bash tasks (kind=agent|bash; bash includes background_kind=task|service). Agents that list their steps show steps=done/total and the one they are at\n' +
		'- "list_agents": List sibling subagents only\n' +
		'- "list_bash": List background bash tasks only\n' +
		'- "get_task": Read one owned bash/agent/transfer task immediately by durable ID or alias (requires target_id). Includes bounded output and transfer progress; queued, paused and offline transfers remain queryable. Does not wait or consume completion notifications.\n' +
		'- "file_changes": Show files modified by each subagent (or a specific one via target_id)\n' +
		'- "broadcast": Send ONLY to working/waiting direct subagents. Returns recipient names and idle subagents active within the last hour (name + slug + id), which are NOT sent to or woken; use a separate Send if needed. More than 100 candidates is refused; use explicit Send instead.\n' +
		'- "send": Send a message to a specific direct subagent (requires target_id)\n\n' +
		"Notes:\n" +
		"- The primary narrator is the team root; subagents use their parent's team scope.\n" +
		"- Agent listings are a tree: each agent's own helper agents (the second level) are indented under it.\n" +
		"- get_task is limited to tasks started by the current narrator.\n" +
		"- broadcast, send and file_changes are limited to the current narrator's direct subagent team.\n" +
		`- The list actions are bounded: active members come first, then a few recent finished ones, up to ${LIST_DEFAULT_LIMIT} rows per kind. A trailing note reports what was omitted.\n` +
		"- Use `query` to find a specific member by name/alias/id prefix past that window, and `limit` to widen it.\n" +
		"- file_changes only tracks modifications made via Write and Edit tools; Bash changes are not tracked.",
	parameters: z.object({
		action: z
			.enum(["list", "list_agents", "list_bash", "get_task", "file_changes", "broadcast", "send"])
			.describe("The action to perform"),
		target_id: z
			.string()
			.optional()
			.describe(
				"Target task ID/persisted alias for 'get_task'; subagent ID for 'send'/'file_changes'",
			),
		message: z.string().optional().describe("Message text (required for 'broadcast' and 'send')"),
		query: z
			.string()
			.optional()
			.describe(
				"List actions only: filter members by title, alias or id prefix. Searches the whole team, past the default window.",
			),
		limit: z
			.number()
			.int()
			.optional()
			.describe(
				`List actions only: max rows per kind (default ${LIST_DEFAULT_LIMIT}, max ${LIST_MAX_LIMIT}).`,
			),
	}),
	rawJsonSchema: {
		type: "object",
		properties: {
			action: {
				description: "The action to perform",
				type: "string",
				enum: ["list", "list_agents", "list_bash", "get_task", "file_changes", "broadcast", "send"],
			},
			target_id: {
				description:
					"Target task ID/persisted alias for 'get_task'; subagent ID for 'send'/'file_changes'",
				type: "string",
			},
			message: {
				description: "Message text (required for 'broadcast' and 'send')",
				type: "string",
			},
			query: {
				description:
					"List actions only: filter members by title, alias or id prefix. Searches the whole team, past the default window.",
				type: "string",
			},
			limit: {
				description: `List actions only: max rows per kind (default ${LIST_DEFAULT_LIMIT}, max ${LIST_MAX_LIMIT}).`,
				type: "integer",
			},
		},
		required: ["action"],
		additionalProperties: false,
	},
	async execute(args, ctx): Promise<ToolResult> {
		const { action, target_id, message, query, limit } = args as {
			action: TeamAction;
			target_id?: string;
			message?: string;
			query?: string;
			limit?: number;
		};

		if (action === "get_task") {
			if (!target_id) return { output: "Error: get_task requires target_id.", isError: true };
			const { backgroundTaskService } = await import("@server/services/background-task-service");
			const task = await backgroundTaskService.readTaskSnapshot(ctx.narratorId, target_id);
			if (!task)
				return {
					output: `Error: No owned task matches "${target_id.slice(0, 200)}".`,
					isError: true,
				};
			return {
				output: JSON.stringify(task),
				metadata: { kind: "team_status", action, targetId: task.id, status: task.status },
			};
		}

		// A narrator nobody controls is its own team root; a member shares its root's scope.
		const { narratorService: sessions } = await import("@server/services/narrator-service");
		const scopeId = teamRootOf(await sessions.getById(ctx.narratorId));

		if (action === "list" || action === "list_agents" || action === "list_bash") {
			const { narratorService } = await import("@server/services/narrator-service");
			const { backgroundTaskService } = await import("@server/services/background-task-service");

			const wantAgents = action !== "list_bash";
			const wantBash = action !== "list_agents";
			const rowLimit = clampListLimit(limit);
			const needle = query?.trim() || undefined;

			// Both kinds are bounded independently so one crowded kind cannot starve the
			// other — a team with 80 finished agents would otherwise hide every running
			// bash task under a shared budget.
			const agentView = wantAgents
				? await narratorService.listSubagentsForTeamView({
						parentNarratorId: scopeId,
						limit: rowLimit,
						query: needle,
					})
				: null;

			// Bash tasks are keyed by the narrator that STARTED them, so the team scope has
			// to include the parent, this narrator and every sibling. Siblings are the whole
			// team on purpose: a bounded set would drop tasks owned by siblings outside the
			// display window, which is a wrong answer rather than a shortened one. The
			// service resolves them in SQL, so a large team never becomes one bound
			// parameter per member.
			const bashView = wantBash
				? await backgroundTaskService.listTeamBashTasks({
						parentNarratorIds: [scopeId, ctx.narratorId],
						teamRootId: scopeId,
						limit: rowLimit,
						recentTerminalLimit: LIST_RECENT_TERMINAL_LIMIT,
						query: needle,
					})
				: null;

			const { agentLabelFromNarrator } = await import("@server/services/subagent-label");
			const lines: string[] = [];
			const notes: string[] = [];
			if (agentView) {
				// The tree's one nested level: each listed agent's own helpers, indented under it.
				const nested = await narratorService.listNestedSubagentsForTeamView(
					agentView.subagents.map((s) => s.id),
					LIST_NESTED_LIMIT,
				);
				// What each says it is doing, from its own step list.
				const { readAgentSteps } = await import("@server/services/agent-steps");
				const { agentStepProgress } = await import("@shared/agent-steps");
				const steps = await readAgentSteps([
					...agentView.subagents.map((s) => s.id),
					...[...nested.values()].flatMap((entry) => entry.subagents.map((s) => s.id)),
				]);
				const stepsOf = (id: string) => {
					const progress = agentStepProgress(steps.get(id) ?? []);
					if (!progress) return "";
					const now = progress.current === null ? "" : ` | at=${JSON.stringify(progress.current)}`;
					return ` | steps=${progress.done}/${progress.total}${now}`;
				};
				const agentLine = (
					s: (typeof agentView.subagents)[number],
					labelScope: string,
					indent: string,
				) => {
					const isSelf = s.id === ctx.narratorId ? " (you)" : "";
					const sType = s.variant.startsWith("subagent:") ? s.variant.slice(9) : "unknown";
					// Lead with the alias, like the bash rows below, so the model addresses
					// agents by a readable handle instead of copying the nanoid back.
					return `${indent}- kind=agent | alias=${agentLabelFromNarrator(s, labelScope)}${isSelf} | id=${s.id} | type=${sType} | status=${s.status} | title=${s.title ?? "(untitled)"}${stepsOf(s.id)}`;
				};
				for (const s of agentView.subagents) {
					lines.push(agentLine(s, scopeId, ""));
					const children = nested.get(s.id);
					if (!children) continue;
					for (const child of children.subagents) lines.push(agentLine(child, s.id, "  "));
					const more = children.total - children.subagents.length;
					if (more > 0)
						lines.push(
							`  (${more} more helper agents of ${agentLabelFromNarrator(s, scopeId)} not shown)`,
						);
				}
				const note = omissionNote(
					"agents",
					agentView.omitted,
					agentView.omittedCapped,
					Boolean(needle),
				);
				if (note) notes.push(note);
			}
			if (bashView) {
				for (const task of bashView.tasks) {
					const status = task.effectiveStatus ?? task.status;
					const alias = task.alias ? ` | alias=${task.alias}` : "";
					const cancel = task.canCancelActiveWork ? " | canCancel=true" : "";
					lines.push(
						`- kind=bash | background_kind=${task.backgroundKind ?? "task"} | id=${task.id}${alias} | status=${status}${cancel} | title=${bashLabel(task.title, task.command)}`,
					);
				}
				const note = omissionNote(
					"bash tasks",
					bashView.omitted,
					bashView.omittedCapped,
					Boolean(needle),
				);
				if (note) notes.push(note);
			}

			if (lines.length === 0) {
				const scope =
					action === "list_agents"
						? "sibling subagents"
						: action === "list_bash"
							? "background bash tasks"
							: "background agents or bash tasks";
				// A search that found nothing is a different fact from an empty team, and
				// the model's next move differs: broaden the needle vs. stop looking.
				return {
					output: needle ? `No ${scope} match "${needle}".` : `No ${scope} found.`,
				};
			}
			// Counted rows are the top-level ones; nested helper rows are indented under them.
			const listed = lines.filter((line) => line.startsWith("- ")).length;
			const header =
				action === "list_agents"
					? `Sibling subagents (${listed}):`
					: action === "list_bash"
						? `Background bash tasks (${listed}):`
						: `Background tasks (${listed}):`;
			const body = `${header}\n${lines.join("\n")}`;
			return { output: notes.length > 0 ? `${body}\n${notes.join("\n")}` : body };
		}

		// The remaining actions operate on the current narrator's direct subagent team.
		const parentNarratorId = scopeId;
		const { deliverTeamMessage } = await import("@server/services/narrator-subagent");
		type TeamMessage = import("@server/services/narrator-subagent").TeamMessage;

		switch (action) {
			case "file_changes": {
				const { getPersistedTeamFileChanges } = await import("@server/services/subagent-team");
				// Resolve a target BEFORE querying; it must not be constrained by the
				// whole-team page budget or an empty first-page aggregate.
				const resolvedId = target_id
					? await resolveTeamMemberId(ctx.narratorId, target_id, {
							historical: true,
							teamId: parentNarratorId,
						})
					: undefined;
				const changes = await getPersistedTeamFileChanges(parentNarratorId, resolvedId, {
					signal: ctx.signal,
				});
				// Only ids are tracked here, so labels need the async resolver.
				const { resolveAgentLabel } = await import("@server/services/subagent-label");
				if (resolvedId) {
					const files = changes.get(resolvedId);
					const label = await resolveAgentLabel(scopeId, resolvedId, { signal: ctx.signal });
					if (!files?.size) {
						return { output: `No file changes recorded for ${label}.` };
					}
					return {
						output: `Files modified by ${label} (${files.size}):\n${[...files].join("\n")}`,
					};
				}
				if (changes.size === 0) {
					return { output: "No file changes recorded by any team member." };
				}
				const sections: string[] = [];
				for (const [subId, files] of changes) {
					const isSelf = subId === ctx.narratorId ? " (you)" : "";
					const label = await resolveAgentLabel(scopeId, subId, { signal: ctx.signal });
					sections.push(
						`${label}${isSelf} (${files.size} files):\n${[...files].map((f) => `  ${f}`).join("\n")}`,
					);
				}
				return { output: sections.join("\n\n") };
			}

			case "broadcast": {
				if (!message) {
					return { output: "Message text is required for broadcast.", isError: true };
				}
				const { narratorService, TEAM_BROADCAST_MAX_TARGETS } =
					await import("@server/services/narrator-service");
				const { agentLabelFromNarrator } = await import("@server/services/subagent-label");
				const sender = await narratorService.getById(ctx.narratorId);
				const { targets, recentIdle, recentIdleTruncated } =
					await narratorService.listSubagentsForBroadcast(parentNarratorId, ctx.narratorId);
				const idleSuggestions = recentIdle.map((target) => ({
					name: target.title ?? agentLabelFromNarrator(target, parentNarratorId),
					slug: agentLabelFromNarrator(target, parentNarratorId),
					id: target.id,
					lastActivityAt: target.lastActivityAt,
				}));
				const idleNote = [
					"Idle subagents active within the last hour (NOT sent to or woken; use a separate Send by slug/id if needed):",
					...(idleSuggestions.length > 0
						? idleSuggestions.map(
								(target) =>
									`- name=${JSON.stringify(target.name)} slug=${target.slug} id=${target.id}`,
							)
						: ["(none)"]),
					...(recentIdleTruncated
						? [
								"Only the 100 most recently active idle members are shown; use TeamStatus list/query to find more.",
							]
						: []),
				].join("\n");
				// Fail closed rather than silently truncating or launching an unbounded fan-out.
				if (targets.length > TEAM_BROADCAST_MAX_TARGETS) {
					await reportTeamSendTargetCount(ctx, 0);
					return {
						output: `Broadcast refused: more than ${TEAM_BROADCAST_MAX_TARGETS} working/waiting candidates. Use Send with explicit recipients. No messages were delivered.\n${idleNote}`,
						isError: true,
						metadata: {
							kind: "send",
							broadcast: true,
							await: false,
							targetCount: 0,
							targets: [],
							recentIdle: idleSuggestions,
							recentIdleTruncated,
						},
					};
				}
				const targetNames = targets.map(
					(target) => target.title ?? agentLabelFromNarrator(target, parentNarratorId),
				);
				const msg: TeamMessage = {
					fromId: ctx.narratorId,
					fromTitle: sender.title,
					fromLabel: agentLabelFromNarrator(sender, parentNarratorId),
					fromType: teamMemberType(sender.variant),
					fromToolUseId: ctx.currentToolUseId,
					fromToolCallBinding: ctx.toolCallBinding,
					text: message,
					timestamp: new Date().toISOString(),
					isBroadcast: true,
				};
				const deliveryIds = new Map<string, string>();
				const failures: string[] = [];
				let next = 0;
				// Four workers at most; cancellation stops admission of further recipients.
				await Promise.all(
					Array.from({ length: Math.min(4, targets.length) }, async () => {
						while (!ctx.signal.aborted) {
							const target = targets[next++];
							if (!target) break;
							try {
								const deliveryMessageId = await deliverTeamMessage(
									target.id,
									msg,
									parentNarratorId,
								);
								if (deliveryMessageId) deliveryIds.set(target.id, deliveryMessageId);
							} catch (error) {
								failures.push(
									`${agentLabelFromNarrator(target, parentNarratorId)}: ${String(error)}`,
								);
							}
						}
					}),
				);
				const delivered = targets.filter((target) => deliveryIds.has(target.id));
				await reportTeamSendTargetCount(ctx, delivered.length);
				const targetKind = scopeId !== ctx.narratorId ? "sibling subagents" : "child subagents";
				const warning = [
					"Only working/waiting members receive broadcasts. Idle and archived members are excluded and never woken.",
					...(ctx.signal.aborted ? ["Broadcast cancelled; no further recipients admitted."] : []),
					...failures,
				].join("\n");
				return {
					output: [
						`Broadcast targets (working/waiting): ${targetNames.map((name) => JSON.stringify(name)).join(", ") || "(none)"}`,
						delivered.length > 0
							? `Broadcast sent to ${delivered.length} ${targetKind}: ${delivered.map((target) => agentLabelFromNarrator(target, parentNarratorId)).join(", ")}`
							: `No ${targetKind} to broadcast to (no recipients accepted).`,
						warning,
						idleNote,
					].join("\n"),
					...(failures.length > 0 || ctx.signal.aborted ? { isError: true } : {}),
					metadata: {
						kind: "send",
						broadcast: true,
						await: false,
						// Codes, not prose: the message bubble renders these two sentences from
						// its own translations. Only per-target failure lines are free text
						// (`warningDetails`) — `output` above keeps the English for the model.
						warningCodes: [
							"broadcastWorkingOnly",
							...(ctx.signal.aborted ? ["broadcastCancelled"] : []),
						],
						...(failures.length > 0 ? { warningDetails: failures } : {}),
						targetNames,
						recentIdle: idleSuggestions,
						recentIdleTruncated,
						targetCount: delivered.length,
						targets: delivered.map((target) => ({
							id: target.id,
							deliveryMessageId: deliveryIds.get(target.id),
							label: agentLabelFromNarrator(target, parentNarratorId),
							title: target.title,
							status: "queued",
						})),
					},
				};
			}

			case "send": {
				if (!target_id) {
					return { output: "target_id is required for 'send' action.", isError: true };
				}
				if (!message) {
					return { output: "Message text is required for 'send' action.", isError: true };
				}
				const { narratorService } = await import("@server/services/narrator-service");
				const { agentLabelFromNarrator } = await import("@server/services/subagent-label");
				const sender = await narratorService.getById(ctx.narratorId);
				// `list` prints aliases, so an alias is the likely input here. Resolve it to
				// a real id before the lookup — `getById` alone would throw NotFound.
				const resolvedTargetId = await resolveTeamMemberId(ctx.narratorId, target_id);
				const target = await narratorService.getById(resolvedTargetId).catch(() => null);
				if (!target || !isTeamMember(target, parentNarratorId)) {
					return {
						output: `${target_id} is not a direct subagent in this team.`,
						isError: true,
					};
				}
				await reportTeamSendTargetCount(ctx, 1);
				const sendSenderType = teamMemberType(sender.variant);
				const now = new Date().toISOString();
				const msg: TeamMessage = {
					fromId: ctx.narratorId,
					fromTitle: sender.title,
					fromLabel: agentLabelFromNarrator(sender, parentNarratorId),
					fromType: sendSenderType,
					fromToolUseId: ctx.currentToolUseId,
					fromToolCallBinding: ctx.toolCallBinding,
					text: message,
					timestamp: now,
					isBroadcast: false,
				};
				// Inbox keys are real narrator ids; delivering under an alias would drop the
				// message into an inbox nobody drains.
				const deliveryMessageId = await deliverTeamMessage(resolvedTargetId, msg, parentNarratorId);
				const warning =
					target.status !== "working"
						? ` (warning: target is ${target.status}, message may not be received)`
						: "";
				return {
					output: `Message sent to ${agentLabelFromNarrator(target, parentNarratorId)}.${warning}`,
					metadata: {
						kind: "send",
						broadcast: false,
						await: false,
						targetCount: 1,
						// The bubble builds this sentence from its own translations; the status
						// travels as a raw value so the words come from the shared `status_*`
						// wording rather than from a second copy here.
						...(warning
							? { warningCodes: ["sendTargetNotWorking"], warningStatus: target.status }
							: {}),
						targets: [
							{
								id: target.id,
								deliveryMessageId,
								label: agentLabelFromNarrator(target, parentNarratorId),
								title: target.title,
								status: "queued",
							},
						],
					},
				};
			}

			default:
				return { output: `Unknown action: ${action}`, isError: true };
		}
	},
};
