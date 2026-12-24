import {
	AGENT_CAPABILITY_KEYS,
	type AgentCapabilityChanges,
	type AgentCapabilityKey,
	type AgentCapabilityMode,
} from "@shared/agent-capabilities";
import { REASONING_EFFORT_VALUES } from "@shared/reasoning-effort";
import { isSubagentReasoningEffort, SUBAGENT_POOL_TYPES } from "@shared/subagent-model-policy";
import { z } from "zod/v4";
import { isCheckpointStop } from "../../../services/agent-runtime/checkpoint-stop";
import { logger } from "../../logger";
import { resolvePath } from "../../platform-path";
import { expandAllowedPoolForDisplay, getSubagentVisibleModels, settings } from "../../settings";
import { LOCAL_DEVICE_ID } from "../execution/backend";
import { localPathSemantics } from "../execution/path-semantics";
import { resolveRemoteSubagentDirectory } from "../execution/subagent-directory";
import { getToolBackend } from "../execution/tool-backend";
import { zodToJsonSchema } from "../tool-registry";
import type { AgentConfig, ToolContext, ToolDefinition, ToolResult } from "../types";
import { looseNumber, normalizeNumber } from "./number-param";

const PROMPT_DESCRIPTION = "Initial message. Only required when launching without a task.";
const TIMEOUT_DESCRIPTION =
	"Execution timeout in milliseconds (default: 5 hours). Use 0 for no wall-clock limit.";

const REASONING_EFFORT_DESCRIPTION =
	'Reasoning/thinking effort for this subagent. Use "none" to disable thinking where supported. ' +
	'Valid values: "none", "low", "medium", "high", "xhigh", "max" ("max" is only honored by some providers like DeepSeek; other providers clamp it down). ' +
	"If the selected model/provider does not support configurable thinking intensity, this option is ignored. " +
	"A fixed reasoning effort configured in the matching model pool overrides this parameter.";

const TASK_DESCRIPTION =
	"Task text to assign to the new session. Its recipient reports completion explicitly with Send; a final chat reply does not complete it. This is not an outline address.";

const ISOLATION_DESCRIPTION =
	'Team coordinators only: "worktree" creates a team work item (its own branch from the team\'s base, or from base, and its own worktree) and starts the agent there. ' +
	"When that run ends with no commit and no uncommitted change, the worktree is removed and the item cancelled; otherwise the item stays in progress. Not combinable with workdir.";

const BASE_DESCRIPTION =
	"With isolation \"worktree\": the branch the work item starts from (its commit now, never fetched) and merges back into, instead of the team's base: a local branch, origin/<branch> (as last fetched: git fetch origin first when you need the latest), or another work item's branch to stack on it. Not a tag, commit id or HEAD. Defaults to the team's base.";

const TITLE_DESCRIPTION =
	"Required when starting a session: a short, specific name for its work (3–7 words), shown to people wherever the session appears. " +
	"With isolation \"worktree\" it is also the work item's title and names its branch; a title without English words leaves the branch to alias's English words. Omit with update, archive and unarchive.";

const MISSING_TITLE =
	'Agent needs a title for the new session; nothing was started. Call it again with the same arguments plus title, a short name for the work, e.g. title: "Review login diff".';

// Use text import so the bundler inlines the file content at build time
import baseDescription from "./task.txt" with { type: "text" };

const localFlavor: "posix" | "windows" =
	localPathSemantics.flavor === "windows" ? "windows" : "posix";

/** Build a dynamic model list string from all visible models. */
function getAvailableModelsList(): string {
	const models = getSubagentVisibleModels().slice().sort();
	if (models.length > 0) {
		return models.join(", ");
	}
	return "(no models configured yet)";
}

function filterSubagentModels(models: string[]): string[] {
	const visible = new Set(getSubagentVisibleModels());
	return models.filter((model) => visible.has(model));
}

const MODEL_PARAM_BASE =
	"Override the model for this subagent. Without a template, model selection uses worker for a new or queued team work item and general otherwise. If no worker pool is configured, general applies. " +
	"Without an explicit model, a configured allowed model pool selects its first available entry and pins the child independently. Without a pool, a template's model preference pins the child; otherwise it follows the parent narrator's current model, including later switches when resumed or before the next model request. Explicit models must also be allowed by the pool. " +
	"`<provider>:<model>` pins that provider; `auto:<model>` lets NarraFork choose any available provider that serves the model and automatically fail over if a provider becomes unavailable — prefer `auto:<model>` when available unless you specifically need to pin a provider.";

/** Dynamic prompt context only; never used to construct tool definitions. */
export function buildSubagentModelContext(
	config?: Pick<AgentConfig, "subagentModelRestrictionDescription">,
): string {
	// Per-narrator custom restriction trait takes precedence and already describes the pools.
	if (config?.subagentModelRestrictionDescription) {
		return `${MODEL_PARAM_BASE}\n\n${config.subagentModelRestrictionDescription}`;
	}

	// Global per-type pool restriction (settings.agent.subagentAllowedModels).
	const pools = settings.agent.subagentAllowedModels;
	const restrictedParts: string[] = [];
	const unrestrictedTypes: string[] = [];
	if (pools) {
		for (const type of SUBAGENT_POOL_TYPES) {
			const pool = pools[type];
			if (pool && pool.length > 0) {
				const availablePool = filterSubagentModels(pool);
				const efforts = settings.agent.subagentModelReasoningEfforts?.[type];
				// Keep the old compact display untouched when this pool has no fixed tiers.
				const models = availablePool.some((model) => isSubagentReasoningEffort(efforts?.[model]))
					? availablePool.map((model) => {
							const display = expandAllowedPoolForDisplay([model]).join(", ");
							const effort = efforts?.[model];
							return isSubagentReasoningEffort(effort)
								? `${display} [fixed reasoning_effort=${effort}]`
								: display;
						})
					: expandAllowedPoolForDisplay(availablePool);
				restrictedParts.push(`${type}: ${models.join(", ")}`);
			} else {
				unrestrictedTypes.push(type);
			}
		}
	}

	// No restriction configured at all — list every visible model.
	if (restrictedParts.length === 0) {
		return `${MODEL_PARAM_BASE} Available models: ${getAvailableModelsList()}`;
	}

	// At least one type is restricted: describe the allowed pool per type instead of
	// dumping every visible model (which would be misleading).
	let note = `${MODEL_PARAM_BASE}\n\nModel pools by template. Allowed models — ${restrictedParts.join("; ")}. Models outside the matching pool will be ignored.`;
	if (unrestrictedTypes.length > 0) {
		note += ` For ${unrestrictedTypes.join(", ")} (not restricted), any available model may be used: ${getAvailableModelsList()}.`;
	}
	return note;
}

const deniedTools = {
	Agent: "delegate",
	Browser: "browser",
	Terminal: "terminal",
	Write: "write",
} as const satisfies Record<string, AgentCapabilityKey>;

const capabilityMode = z
	.union([z.boolean(), z.enum(["inherit"])])
	.transform((value): AgentCapabilityMode =>
		value === "inherit" ? value : value ? "allow" : "deny",
	)
	.optional();
const capabilitiesSchema = z.strictObject({
	write: capabilityMode.describe("Write access. Set false for read-only work."),
	terminal: capabilityMode.describe("Interactive Terminal access. Requires write access."),
	browser: capabilityMode.describe("Browser access. Read-only agents can only inspect pages."),
	delegate: capabilityMode.describe(
		"Allow this child to start its own agents within the depth limit.",
	),
} satisfies Record<AgentCapabilityKey, typeof capabilityMode>);

const RETIRED_PARAMETERS = {
	stop: 'Agent no longer accepts stop. Use Stop({ type: "agent", id }) instead.',
	description:
		"Agent no longer accepts description; nothing was started. Call it again without description, with the new session's name in title.",
};

function buildParameters() {
	return z.preprocess(
		(input, ctx) => {
			// Point callers of a retired parameter to its replacement.
			if (input && typeof input === "object") {
				for (const [key, message] of Object.entries(RETIRED_PARAMETERS)) {
					if (Object.hasOwn(input, key)) ctx.addIssue({ code: "custom", path: [key], message });
				}
			}
			return input;
		},
		z.strictObject({
			title: z.string().trim().max(200).optional().describe(TITLE_DESCRIPTION),
			template: z
				.string()
				.trim()
				.min(1)
				.optional()
				.describe(
					"Optional custom template name or legacy preset. Omit for normal launches to inherit capabilities.",
				),
			subagent_type: z
				.string()
				.trim()
				.min(1)
				.optional()
				.describe("Deprecated alias for template. Do not combine with template."),
			update: z
				.string()
				.trim()
				.min(1)
				.optional()
				.describe(
					"Change a direct child's capabilities by ID or alias. Use only with capabilities, readOnly or deny; does not launch a session.",
				),
			capabilities: capabilitiesSchema
				.optional()
				.describe(
					'On launch or update: true allows, false denies, and "inherit" follows the parent. Omit unchanged capabilities. User locks and parent restrictions still apply.',
				),
			readOnly: z
				.boolean()
				.optional()
				.describe("Set true to deny writes or false to allow them within the parent's limits."),
			deny: z
				.array(z.enum(Object.keys(deniedTools) as (keyof typeof deniedTools)[]))
				.min(1)
				.max(AGENT_CAPABILITY_KEYS.length)
				.optional()
				.describe(
					"Deny capabilities by tool name: Agent disables delegation, Write makes the session read-only.",
				),
			timeout: looseNumber(TIMEOUT_DESCRIPTION),
			model: z.string().optional().describe(MODEL_PARAM_BASE),
			reasoning_effort: z
				.enum(REASONING_EFFORT_VALUES)
				.optional()
				.describe(REASONING_EFFORT_DESCRIPTION),
			workdir: z
				.string()
				.optional()
				.describe(
					"Working directory for the subagent. Defaults to the parent narrator's cwd. When set to a different directory, user approval is required before the subagent is created, and the subagent's permission checks will be scoped to this directory.",
				),
			prompt: z.string().optional().describe(PROMPT_DESCRIPTION),
			task: z.string().optional().describe(TASK_DESCRIPTION),
			isolation: z.enum(["worktree"]).optional().describe(ISOLATION_DESCRIPTION),
			base: z.string().min(1).max(200).optional().describe(BASE_DESCRIPTION),
			alias: z
				.string()
				.optional()
				.describe(
					'A short human-readable alias for the new session (e.g. "run-tests", "build-frontend"). ' +
						"Must be unique within the current session. If omitted, an alias is auto-generated from the title. " +
						"Use this alias with Send to address the session later.",
				),

			archive: z
				.string()
				.optional()
				.describe(
					"Archive a subagent by its ID or alias. When provided, no new agent is launched. " +
						"Running work is stopped first. Archived subagents are excluded from TeamStatus " +
						"broadcast (@all members) and will not be woken by broadcasts; direct Send to them is also rejected.",
				),
			unarchive: z
				.string()
				.optional()
				.describe(
					"Restore an archived subagent by its ID or alias so it can receive messages and " +
						"broadcasts again. When provided, no new agent is launched.",
				),
		}),
	);
}

// Keep the provider schema flat, but dispatch only one validated operation. Anything
// outside the control and capability fields is a launch parameter, including future fields.
const parameters = buildParameters().transform((input, ctx) => {
	const { archive, unarchive, update, capabilities, readOnly, deny, ...launch } = input;
	const invalid = (message: string) => {
		ctx.addIssue({ code: "custom", message });
		return z.NEVER;
	};
	if (update && (archive !== undefined || unarchive !== undefined || Object.keys(launch).length)) {
		return invalid("Agent update only accepts capabilities, readOnly or deny alongside update.");
	}
	if (archive || unarchive) {
		if (archive && unarchive) return invalid("Agent archive and unarchive are mutually exclusive.");
		if (capabilities || readOnly !== undefined || deny || Object.keys(launch).length) {
			return invalid(
				"Agent archive and unarchive cannot be combined with launch or capability fields.",
			);
		}
		if (archive) return { action: "archive" as const, archive };
		if (unarchive) return { action: "unarchive" as const, unarchive };
	}
	if (launch.template && launch.subagent_type) {
		return invalid("Agent template and subagent_type are mutually exclusive. Use template only.");
	}

	const changes: AgentCapabilityChanges = capabilities ?? {};
	if (readOnly !== undefined) {
		const write = readOnly ? "deny" : "allow";
		if (changes.write && changes.write !== write)
			return invalid("readOnly conflicts with capabilities.write.");
		changes.write = write;
	}
	for (const tool of deny ?? []) {
		const key = deniedTools[tool];
		if (changes[key] && changes[key] !== "deny") {
			return invalid(`deny includes ${tool} but ${key} is not set to false.`);
		}
		changes[key] = "deny";
	}
	const hasChanges = AGENT_CAPABILITY_KEYS.some((key) => changes[key] !== undefined);
	if (!hasChanges && (update || capabilities)) {
		return invalid("Specify at least one capability using capabilities, readOnly or deny.");
	}
	if (update) return { action: "update" as const, update, capabilities: changes };
	const { title } = launch;
	if (!title) {
		ctx.addIssue({ code: "custom", path: ["title"], message: MISSING_TITLE });
		return z.NEVER;
	}
	return {
		...launch,
		title,
		action: "launch" as const,
		capabilities: hasChanges ? changes : undefined,
	};
});

/**
 * Resolve an Agent archive/unarchive selector to a narrator id.
 *
 * Exact id wins. Archive uses the addressable roster. Unarchive uses archived
 * candidates only. An ambiguous name throws instead of following an old task row.
 */
async function resolveArchiveTargetId(
	callerNarratorId: string,
	selector: string,
	action: "archive" | "unarchive",
): Promise<string> {
	const { resolveAgentLifecycleTarget } = await import("@server/services/agent-communication");
	return resolveAgentLifecycleTarget(callerNarratorId, selector, action);
}

export const agentTool: ToolDefinition = {
	name: "Agent",
	description: `${baseDescription}\nTo cancel a running agent, use Stop({ type: "agent", id }). Agent does not accept stop. Consult the current model and tool-availability context for available models, search tools and runtime restrictions.`,
	parameters,
	rawJsonSchema: { required: [], ...zodToJsonSchema(parameters) },
	validateBeforePermission: true,
	async execute(args, ctx): Promise<ToolResult> {
		const parsed = parameters.safeParse(args);
		if (!parsed.success) return { output: parsed.error.issues[0].message, isError: true };
		const raw = parsed.data;

		if (raw.action === "update") {
			try {
				const { updateChildCapabilities } = await import("@server/services/agent-capabilities");
				const updated = await updateChildCapabilities({
					callerNarratorId: ctx.narratorId,
					userId: ctx.userId ?? null,
					target: raw.update,
					capabilities: raw.capabilities,
				});
				return { output: JSON.stringify(updated) };
			} catch (err) {
				return {
					output: `Agent update error: ${err instanceof Error ? err.message : String(err)}`,
					isError: true,
				};
			}
		}

		// --- Archive mode: retire a subagent so broadcasts stop waking it ---
		if (raw.action === "archive") {
			try {
				const targetId = await resolveArchiveTargetId(ctx.narratorId, raw.archive, "archive");
				const { narratorService } = await import("@server/services/narrator-service");
				const { authorizeAgentControl } = await import("@server/services/narrator-control");
				const { agentLabelFromNarrator } = await import("@server/services/subagent-label");

				if (!(await narratorService.getById(targetId).catch(() => null))) {
					return {
						output: `Agent archive error: no subagent found for "${raw.archive}".`,
						isError: true,
					};
				}
				// Archiving is a control action: only the registered controller may do it.
				const narrator = await authorizeAgentControl({
					callerNarratorId: ctx.narratorId,
					targetNarratorId: targetId,
					action: "archive",
					userId: ctx.userId,
				}).catch(() => null);
				if (!narrator) {
					return {
						output: `Agent archive error: "${raw.archive}" is not a direct child subagent of this narrator.`,
						isError: true,
					};
				}
				const label = agentLabelFromNarrator(narrator, ctx.narratorId);
				const { interruptAndArchiveSubagent } = await import("@server/services/subagent-lifecycle");
				// Agent control: a team coordinator's archive event names this agent.
				const { runAsTeamStatusActor } = await import("@server/services/teams/team-records");
				const archived = await runAsTeamStatusActor({ kind: "agent", id: ctx.narratorId }, () =>
					interruptAndArchiveSubagent(narrator.id),
				);
				if (!archived.ok) {
					return {
						output: `Agent archive error: failed to archive "${raw.archive}" (${archived.error ?? "unknown"}).`,
						isError: true,
					};
				}
				if (archived.alreadyArchived) {
					return {
						output: `Agent ${label} (${narrator.id}) is already archived. It remains excluded from TeamStatus broadcast (@all members) until unarchived.`,
					};
				}

				return {
					output:
						`Agent ${label} (${narrator.id}) has been archived.\n` +
						"It will not receive TeamStatus broadcast (@all members) messages or wake-ups. " +
						"Direct Send to an archived subagent is also rejected. " +
						"Use unarchive to restore it, or a user page interaction (which auto-unarchives).",
				};
			} catch (err) {
				return {
					output: `Agent archive error: ${err instanceof Error ? err.message : String(err)}`,
					isError: true,
				};
			}
		}

		// --- Unarchive mode: restore an archived subagent ---
		if (raw.action === "unarchive") {
			try {
				const targetId = await resolveArchiveTargetId(ctx.narratorId, raw.unarchive, "unarchive");
				const { narratorService } = await import("@server/services/narrator-service");
				const { authorizeAgentControl } = await import("@server/services/narrator-control");
				const { agentLabelFromNarrator } = await import("@server/services/subagent-label");

				if (!(await narratorService.getById(targetId).catch(() => null))) {
					return {
						output: `Agent unarchive error: no subagent found for "${raw.unarchive}".`,
						isError: true,
					};
				}
				// Archiving is a control action: only the registered controller may do it.
				const narrator = await authorizeAgentControl({
					callerNarratorId: ctx.narratorId,
					targetNarratorId: targetId,
					action: "archive",
					userId: ctx.userId,
				}).catch(() => null);
				if (!narrator) {
					return {
						output: `Agent unarchive error: "${raw.unarchive}" is not a direct child subagent of this narrator.`,
						isError: true,
					};
				}
				const label = agentLabelFromNarrator(narrator, ctx.narratorId);
				if (narrator.status !== "archived") {
					return {
						output: `Agent ${label} (${narrator.id}) is not archived (current status: ${narrator.status}).`,
					};
				}
				const { runAsTeamStatusActor } = await import("@server/services/teams/team-records");
				await runAsTeamStatusActor({ kind: "agent", id: ctx.narratorId }, () =>
					narratorService.updateStatus(narrator.id, "idle"),
				);
				const { reconcileRestoredSubagentAlias } = await import("@server/services/subagent-alias");
				await reconcileRestoredSubagentAlias(narrator.id);
				const restored = await narratorService.getById(narrator.id);
				const restoredLabel = agentLabelFromNarrator(restored, ctx.narratorId);
				return {
					output:
						`Agent ${restoredLabel} (${narrator.id}) has been unarchived. ` +
						"It can receive messages and TeamStatus broadcast (@all members) again.",
				};
			} catch (err) {
				return {
					output: `Agent unarchive error: ${err instanceof Error ? err.message : String(err)}`,
					isError: true,
				};
			}
		}

		const result = await launchSession(raw, ctx);
		return { ...result, metadata: { ...result.metadata, subagentLaunch: true } };
	},
};

async function launchSession(
	raw: Extract<z.output<typeof parameters>, { action: "launch" }>,
	ctx: ToolContext,
): Promise<ToolResult> {
	const { title, model, reasoning_effort, workdir, alias } = raw;
	const template = raw.template ?? raw.subagent_type;
	const prompt = raw.prompt?.trim() || undefined;
	const task = raw.task?.trim() || undefined;
	if (!prompt && !task) return { output: "Provide task text or an initial prompt.", isError: true };
	const timeout = normalizeNumber(raw.timeout, { min: 0, max: Number.MAX_SAFE_INTEGER });

	// Resolve effective cwd: use workdir if provided, otherwise parent's cwd.
	// On a remote device the directory follows that device's path grammar, not this
	// server's: a Windows server must not turn a Linux device's `/srv/app` into `C:/srv/app`.
	const remote = resolveRemoteSubagentDirectory(() => getToolBackend(ctx), {
		defaultDeviceId: ctx.defaultDeviceId,
		workdir,
	});
	if (remote && "error" in remote) return { output: remote.error, isError: true };
	// Team work items live on this server, so their worktrees are looked up with the
	// server spelling, never with a device path that merely reads the same.
	const localWorkdir = workdir ? resolvePath(ctx.cwd, workdir) : ctx.cwd;
	let resolvedWorkdir = remote ? remote.cwd : localWorkdir;

	const toolUseId = ctx.currentToolUseId;
	if (!toolUseId) {
		return { output: "Internal error: missing toolUseId", isError: true };
	}
	const toolCallBinding = ctx.toolCallBinding;
	if (!toolCallBinding) {
		return { output: "Internal error: missing persisted Agent tool-call binding", isError: true };
	}
	const updateExecutionLease = ctx.updateExecutionLease;
	if (!updateExecutionLease) {
		return { output: "Internal error: missing Agent update execution lease", isError: true };
	}

	// Lazy import to avoid circular dependency at module load time
	const { runSubagent } = await import("@server/services/narrator-subagent");

	// A team coordinator's work item (P3): `isolation: "worktree"` makes one; a workdir that is
	// an item's own worktree delegates into it. Either way the subagent becomes its worker.
	let workItem: {
		teamId: string;
		id: string;
		branch: string | null;
		/** A new item's start: base, commit and its time. */
		startedFrom?: string;
	} | null = null;
	if (raw.base !== undefined && raw.isolation === undefined)
		return {
			output:
				'Agent error: base is the start of a new work item; use it with isolation "worktree" (or Team work.create).',
			isError: true,
		};
	// A team work item's worktree lives on this server, so its worker runs here even when the
	// coordinator's session runs on a remote device. A session that may not run here gets none.
	const serverWorkerRefused =
		remote && ctx.allowLocalExecution === false
			? {
					output:
						"Agent error: team work items live on the NarraFork server, and this session may not run there.",
					isError: true,
				}
			: null;
	if (raw.isolation !== undefined || workdir) {
		const { coordinatedTeamId } = await import("@server/services/teams/team-membership");
		const teamId = coordinatedTeamId(ctx.narratorId);
		if (raw.isolation !== undefined) {
			if (raw.isolation !== "worktree")
				return { output: 'Agent error: isolation only accepts "worktree".', isError: true };
			if (workdir)
				return {
					output: 'Agent error: isolation "worktree" creates its own directory; omit workdir.',
					isError: true,
				};
			if (!teamId)
				return {
					output:
						'Agent error: isolation "worktree" is for team coordinators; use CreateWorktree and workdir instead.',
					isError: true,
				};
			if (serverWorkerRefused) return serverWorkerRefused;
			try {
				const items = await import("@server/services/teams/work-items");
				const { narratorWorktreePrincipalForTool } =
					await import("@server/services/narrator-worktree-runtime");
				const { TEAM_ISOLATED_WORK_KIND } = await import("@shared/project-teams");
				const item = await items.createWorkItem({
					coordinatorId: ctx.narratorId,
					title,
					// A title with no ASCII words (a Chinese title) cannot name the branch.
					branchHint: items.workBranchSlug(title) ? undefined : alias,
					kind: TEAM_ISOLATED_WORK_KIND,
					base: raw.base,
					actor: { kind: "agent", id: ctx.narratorId },
					principal: await narratorWorktreePrincipalForTool(ctx),
					signal: ctx.signal,
				});
				const path = items.worktreePathOf(item);
				if (!path) throw new Error("the work item's worktree is not recorded");
				resolvedWorkdir = path;
				workItem = {
					teamId,
					id: item.id,
					branch: item.branchName,
					startedFrom: `${item.start.from} at ${item.start.commit.slice(0, 12)}${
						item.start.committedAt ? ` (committed ${item.start.committedAt})` : ""
					}${
						item.start.originAhead
							? `; the local ${item.start.from} is behind ${item.start.originAhead.ref} (at ${item.start.originAhead.commit.slice(0, 12)}): to start from origin, use base ${item.start.originAhead.ref}`
							: ""
					}`,
				};
			} catch (err) {
				return {
					output: `Agent error: the work item could not be created: ${err instanceof Error ? err.message : String(err)}`,
					isError: true,
				};
			}
		} else if (teamId) {
			const { workItemAtWorktree, worktreePathOf } =
				await import("@server/services/teams/work-items");
			// However the workdir is spelled (a symlink, another case on Windows or macOS).
			const item = await workItemAtWorktree(teamId, localWorkdir);
			if (item && !item.workerNarratorId) {
				if (serverWorkerRefused) return serverWorkerRefused;
				// Dependencies (`dependsOn`) are reminders only: an item starts whatever they are.
				// The worker runs in the worktree as recorded, so later path checks match it.
				resolvedWorkdir = worktreePathOf(item) ?? resolvedWorkdir;
				workItem = { teamId, id: item.id, branch: item.branchName };
			}
		}
	}
	// Imported before the run so the creation hook below stays synchronous.
	const workItemsModule = workItem ? await import("@server/services/teams/work-items") : null;
	let subagentNarratorId: string | null = null;
	const workItemNote = workItem
		? `\n\nTeam work item ${workItem.id}${workItem.branch ? ` (branch ${workItem.branch})` : ""} in ${resolvedWorkdir}; this agent is its worker.${workItem.startedFrom ? ` Its branch started from ${workItem.startedFrom}.` : ""}`
		: "";
	// What else is in progress in the project, for the worker only (P6b): stored rows, no git.
	let briefing: string | undefined;
	if (workItem) {
		const { teamWorkBriefing } = await import("@server/services/teams/team-work-briefing");
		briefing =
			(await teamWorkBriefing({
				teamId: workItem.teamId,
				itemId: workItem.id,
				locale: ctx.locale === "zh-CN" ? "zh-CN" : "en",
			}).catch((error) => {
				// The worker starts without it; the overlap notices still reach it later.
				logger.warn("Team worker briefing could not be built", {
					workItemId: workItem?.id,
					error: error instanceof Error ? error.message : String(error),
				});
				return null;
			})) ?? undefined;
	}

	try {
		const result = await runSubagent({
			parentNarratorId: ctx.narratorId,
			...(ctx.turnId ? { parentTurnId: ctx.turnId } : {}),
			...(ctx.rootTurnId ? { rootTurnId: ctx.rootTurnId } : {}),
			toolUseId,
			toolCallBinding,
			// Both new and queued items use the worker pool, not the worker capability preset.
			subagentType: template ?? (workItem ? "worker" : "general"),
			inheritCapabilities: template === undefined,
			capabilities: raw.capabilities,
			prompt,
			title,
			cwd: resolvedWorkdir,
			// A remote session records the directory the subagent runs in: the device's for an
			// ordinary call, and this server's for a team work item, whose worktree lives here.
			...(remote
				? {
						device: workItem
							? {
									deviceId: LOCAL_DEVICE_ID,
									cwd: resolvedWorkdir,
									pathFlavor: localFlavor,
									localCwd: resolvedWorkdir,
									localPathFlavor: localFlavor,
								}
							: {
									deviceId: remote.deviceId,
									cwd: remote.cwd,
									pathFlavor: remote.pathFlavor,
									localCwd: ctx.cwd,
									localPathFlavor: localFlavor,
								},
					}
				: {}),
			signal: ctx.signal,
			updateExecutionLease,
			locale: ctx.locale,
			model: model || undefined,
			reasoningEffort: reasoning_effort,
			task,
			appendix: briefing,
			timeoutMs: timeout,
			alias: alias || title,
			// The subagent acts on behalf of whoever triggered this parent turn:
			// knowledge ACL and fast-mode "inherit" both resolve against them.
			userId: ctx.userId ?? null,
			scheduledTaskId: ctx.scheduledTaskId,
			crossRecallRestricted: ctx.crossRecallRestricted,
			onCreated: (id) => {
				subagentNarratorId = id;
				if (workItem && workItemsModule) {
					workItemsModule.attachWorker(workItem.teamId, workItem.id, id, {
						kind: "agent",
						id: ctx.narratorId,
					});
				}
			},
		});
		return { output: result + workItemNote, metadata: { subagentNarratorId } };
	} catch (err) {
		if (isCheckpointStop(err)) throw err;
		// The work item of a call whose agent never ran is settled (see `settleFailedStart`):
		// an untouched isolated worktree is removed, an attached item goes back to the queue.
		if (workItem && workItemsModule)
			await workItemsModule
				.settleFailedStart(workItem.teamId, workItem.id, subagentNarratorId, {
					kind: "agent",
					id: ctx.narratorId,
				})
				.catch(() => "kept");
		return {
			output: `Subagent error: ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}
}
