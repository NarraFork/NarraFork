import type { AgentCapabilityChanges } from "@shared/agent-capabilities";
import { FOLLOW_PARENT_MODEL, type SubagentModelInheritance } from "@shared/model-inheritance";
import { withDeviceDirectory, type WorkspacePathFlavor } from "@shared/workspace-directories";
import { resolveOptionalExecutionTimeout } from "../lib/agent/execution-timeout";
import { LOCAL_DEVICE_ID } from "../lib/agent/execution/backend";
import type { ToolCallBinding, ToolUpdateExecutionLease } from "../lib/agent/types";
import { ValidationError } from "../lib/errors";
import { eventBus } from "../lib/event-bus";
import { logger } from "../lib/logger";
import { resolveEffectiveSubagentModelPolicy } from "../lib/narrator-custom-traits";
import type { Locale } from "../lib/prompt-i18n";
import { policySourceIdOf } from "../lib/runtime-source";
import {
	expandAllowedPoolForDisplay,
	resolveDefaultReasoningEffort,
	resolveEffectiveModel,
	resolveProvider,
	settings,
} from "../lib/settings";
import { normalizeSubagentModelArgument } from "../lib/settings/provider";
import { runDeadlineAt } from "../lib/validators/runtime-registration";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import { compileDelegationPolicy } from "./agent-runtime/policy";
import { getRuntimePublicationService } from "./agent-runtime/publication";
import { controlRun, startNarratorRun } from "./agent-runtime/run";
import { backgroundTaskService } from "./background-task-service";
import { customSubagentService } from "./custom-subagent-service";
import { narratorService } from "./narrator-service";
import { activeNarrators, withNarratorWorkAdmission } from "./narrator-session-state";
import { registerAndPersistSubagentAlias } from "./subagent-alias";
import { establishSubagentExecutionSegment } from "./subagent-execution-boundary";
import { agentMarkdownReference } from "./subagent-label";
import { withSubagentLaunchSlot } from "./subagent-launch-admission";
import {
	assertSubagentModelAvailable,
	resolveSubagentModelForRun,
	selectSubagentModel,
	subagentRunReasoningEffort,
} from "./subagent-model";
import { buildDelegationBasePrompt } from "./subagent-tools";
import { resolveEffectiveTraits, resolveNarratorProjectId } from "./trait-layer-service";
import { tryAcquireFinalUpdateExecution, type UpdateExecutionLease } from "./update-coordinator";

export const BACKGROUND_TASK_TIMEOUT_MS = 5 * 60 * 60 * 1000;

/** The Agent receipt identifies a session. It never changes when that session finishes. */
export function buildAgentStartOutput(alias: string, narratorId: string, title?: string): string {
	return `<subagent_id>${alias}</subagent_id>\n\n${agentMarkdownReference(narratorId, title || alias)}`;
}

export type SubagentUpdateExecutionLease = UpdateExecutionLease | ToolUpdateExecutionLease;

/** A UI lifecycle event, not a message to the calling session. */
export function broadcastSubagentStarted(
	subagentId: string,
	parentNarratorId: string,
	toolUseId: string,
	subagentType: string,
	model?: string,
	reasoningEffort?: string | null,
	inheritance?: SubagentModelInheritance,
): void {
	eventBus.emit({
		type: "narrator:subagent_started",
		narratorId: subagentId,
		parentNarratorId,
		toolUseId,
		subagentType,
		...(model && { model }),
		...(reasoningEffort && { reasoningEffort }),
	});
	broadcastToNarrator(parentNarratorId, {
		type: "subagent_started",
		narratorId: parentNarratorId,
		subagentNarratorId: subagentId,
		toolUseId,
		subagentType,
		...(model && { model }),
		...(reasoningEffort && { reasoningEffort }),
		...(inheritance && { modelInheritance: inheritance }),
	});
	backgroundTaskService.notifyDerivedStatusChanged(parentNarratorId, subagentId);
}

export function cancelBackgroundTask(narratorId: string): Promise<boolean> {
	return controlRun(narratorId, { kind: "cancel", reason: "Cancelled by user" });
}

export interface RunSubagentInput {
	toolCallBinding?: ToolCallBinding;
	parentNarratorId: string;
	/** Current parent-loop turn; absent for trusted creation paths outside a model turn. */
	parentTurnId?: string;
	/** Root turn inherited from the parent delegation chain. */
	rootTurnId?: string;
	toolUseId: string;
	subagentType: string;
	/** An omitted preset keeps the default model pool but inherits the delegable tools. */
	inheritCapabilities?: boolean;
	capabilities?: AgentCapabilityChanges;
	prompt?: string;
	task?: string;
	/**
	 * Appended to the first message after the prompt and task, not part of the task itself (a
	 * team worker's start briefing, `teams/team-work-briefing.ts`).
	 */
	appendix?: string;
	cwd: string;
	/**
	 * The Agent tool pins the device chosen for `cwd`, including local launches and team
	 * worktrees. On a remote device, also keep the parent's server-side directory.
	 */
	device?:
		| { deviceId: typeof LOCAL_DEVICE_ID }
		| {
				deviceId: string;
				cwd: string;
				pathFlavor: WorkspacePathFlavor;
				localCwd: string;
				localPathFlavor: WorkspacePathFlavor;
		  };
	title?: string;
	signal: AbortSignal;
	locale: string;
	timeoutMs?: number;
	model?: string;
	reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
	alias?: string;
	userId?: string | null;
	/** Host-attested origin of a scheduler-driven call, carried across delegation. */
	scheduledTaskId?: string;
	/** Recall-only restriction inherited from the exact caller request. */
	crossRecallRestricted?: boolean;
	updateExecutionLease?: SubagentUpdateExecutionLease;
	/** Worktree orchestration records the child before it is allowed to run. */
	onCreated?: (subagentId: string) => void;
}

export function runSubagent(input: RunSubagentInput): Promise<string> {
	return withNarratorWorkAdmission(input.parentNarratorId, () =>
		// A burst of starts is admitted a few at a time so its reads do not flood the shared
		// read queue; the wait comes before a direct caller takes its update lease.
		withSubagentLaunchSlot(input.signal, async () => {
			// The tool executor owns its ordinary lease until the launch receipt is persisted.
			// A direct caller only needs its own lease through durable child admission.
			if (input.updateExecutionLease) return launch(input);
			const lease = tryAcquireFinalUpdateExecution("ordinary", input.parentNarratorId);
			if (!lease) throw new ValidationError("Agent creation deferred for a NarraFork update.");
			try {
				return await launch(input);
			} finally {
				lease.release();
			}
		}),
	);
}

async function launch(input: RunSubagentInput): Promise<string> {
	const {
		parentNarratorId,
		toolUseId,
		cwd,
		title,
		locale,
		reasoningEffort,
		alias,
		userId,
		signal,
	} = input;
	const task = input.task?.trim();
	const prompt = input.prompt?.trim();
	const asked = prompt && task && prompt !== task ? `${prompt}\n\nTask: ${task}` : prompt || task;
	if (!asked) throw new ValidationError("Agent requires a prompt or task");
	const appendix = input.appendix?.trim();
	const text = appendix ? `${asked}\n\n${appendix}` : asked;
	const subagentType = customSubagentService.canonicalTemplateName(input.subagentType);
	const explicitModel = input.model ? normalizeSubagentModelArgument(input.model) : input.model;
	const timeoutMs = resolveOptionalExecutionTimeout(input.timeoutMs, BACKGROUND_TASK_TIMEOUT_MS);
	const customDef = await customSubagentService.resolveTemplateDefinition(subagentType);
	const systemPrompt = await buildDelegationBasePrompt(
		subagentType,
		locale as Locale,
		customDef?.prompt ?? null,
	);
	let typePreference: string | undefined;
	if (
		subagentType === "explore" ||
		subagentType === "plan" ||
		subagentType === "search" ||
		subagentType === "review"
	) {
		typePreference = settings.agent.subagentModels?.[subagentType] || undefined;
	} else typePreference = customDef?.defaultModel || undefined;
	const parent = await narratorService.getById(parentNarratorId);
	const runtimePolicy = compileDelegationPolicy({
		template: subagentType,
		customDefinition: customDef,
		outlineSession: parent.taskBackend === "outline",
		inheritCapabilities: input.inheritCapabilities,
	});
	const parentTraits = await resolveEffectiveTraits({
		narratorTraits: parent.traits,
		projectId: await resolveNarratorProjectId(parent),
		actingUserId: userId ?? null,
		policySourceId: policySourceIdOf(parent),
	});
	const policy = resolveEffectiveSubagentModelPolicy(parentTraits.traits, subagentType);
	const choice = selectSubagentModel({
		policy,
		explicitModel,
		parentId: parentNarratorId,
		parentModel: parent.model,
		typePreference,
	});
	if (!choice) {
		const allowed = expandAllowedPoolForDisplay(policy.models.map((entry) => entry.model));
		throw new ValidationError(
			policy.isExplicitEmpty
				? `No models are allowed for "${policy.poolKey}" subagents by this narrator's custom trait.`
				: `No candidate model is in the allowed pool for "${policy.poolKey}" subagents. Allowed models: ${allowed.join(", ")}. Please specify one of these models explicitly.`,
		);
	}
	// Pre-flight: reject known-unavailable NUG models before creating the child narrator
	// so the parent receives an immediate, actionable error instead of a silently waiting child.
	if (choice.storedModel !== FOLLOW_PARENT_MODEL) {
		assertSubagentModelAvailable(resolveEffectiveModel(choice.storedModel), policy);
	} else if (parent.model && parent.model !== FOLLOW_PARENT_MODEL) {
		assertSubagentModelAvailable(
			resolveEffectiveModel(parent.model, activeNarrators.get(parentNarratorId)?.provider),
			policy,
		);
	}
	const effort = choice.selection?.poolEntry?.reasoningEffort ?? reasoningEffort;
	let unstartedId: string | undefined;
	try {
		signal.throwIfAborted();
		if (input.toolCallBinding) {
			const { narratorPersistence } = await import("./narrator-persistence");
			await narratorPersistence.validateToolCallBinding(
				parentNarratorId,
				toolUseId,
				input.toolCallBinding,
			);
		}
		const subagent = await narratorService.createSubagent({
			parentNarratorId,
			...(input.parentTurnId ? { parentTurnId: input.parentTurnId } : {}),
			...(input.rootTurnId ? { rootTurnId: input.rootTurnId } : {}),
			originToolCallId: input.toolCallBinding?.toolCallId,
			historyToolUseId: toolUseId,
			subagentType,
			title,
			cwd,
			defaultDeviceId: input.device?.deviceId,
			// Only remote parents supply a directory map. Local launches use the admitted cwd.
			...(input.device &&
				"localCwd" in input.device && {
					workspaceDirectories: withDeviceDirectory(
						withDeviceDirectory({}, LOCAL_DEVICE_ID, {
							cwd: input.device.localCwd,
							pathFlavor: input.device.localPathFlavor,
						}),
						input.device.deviceId,
						{ cwd: input.device.cwd, pathFlavor: input.device.pathFlavor },
					),
				}),
			systemPrompt,
			model: choice.storedModel,
			reasoningEffort: effort,
			runtimePolicy,
			capabilities: input.capabilities,
		});
		const id = subagent.id;
		unstartedId = id;
		input.onCreated?.(id);
		const resolved = await resolveSubagentModelForRun(subagent, userId, undefined, { signal });
		assertSubagentModelAvailable(resolved.model, policy);
		const assigned = await registerAndPersistSubagentAlias(parentNarratorId, id, alias || title, {
			signal,
		});
		await narratorService.persistSubagentUserMessage(id, text, toolUseId, {
			createdBy: userId,
			sender: {
				id: parentNarratorId,
				title: parent.title,
				label: parent.title || "parent",
				isParent: true,
			},
			...(task && { messageTask: { senderId: parentNarratorId, text: task } }),
		});
		// Admit a durable, independent run before acknowledging the tool. The spawning
		// attempt is only file/history provenance and never a result or cancellation route.
		const { binding } = await getRuntimePublicationService().startRun({
			narratorId: id,
			binding: {
				principal: { userId: userId ?? null },
				...(input.scheduledTaskId ? { scheduledTaskId: input.scheduledTaskId } : {}),
				...(input.crossRecallRestricted ? { crossRecallRestricted: true } : {}),
				deadlineAt: runDeadlineAt(timeoutMs),
			},
		});
		const { executionSegmentId } = await establishSubagentExecutionSegment({
			childNarratorId: id,
			parentNarratorId,
			toolUseId,
			logicalRunId: binding.logicalRunId,
			binding: input.toolCallBinding,
			signal,
		});
		signal.throwIfAborted();
		const run = await startNarratorRun({
			narratorId: id,
			entry: "subagent_start",
			locale: locale as Locale,
			text: "",
			resumeRunId: binding.logicalRunId,
			skipModelReselect: true,
			initialExecutionSegmentId: executionSegmentId,
			principal: userId ?? null,
		});
		if (!run.started) {
			if (run.notStartedReason === "owned") unstartedId = undefined;
			throw new ValidationError(`Agent did not start: ${run.notStartedReason}`);
		}
		unstartedId = undefined;
		broadcastSubagentStarted(
			id,
			parentNarratorId,
			toolUseId,
			subagentType,
			subagent.model ?? resolved.model,
			subagentRunReasoningEffort(
				resolved,
				subagent.reasoningEffort,
				resolveDefaultReasoningEffort(resolveProvider(resolved.model), resolved.model),
			),
			resolved.inheritance,
		);
		return buildAgentStartOutput(assigned.alias, id, title);
	} catch (error) {
		if (unstartedId) {
			const { interruptAndArchiveSubagent } = await import("./subagent-lifecycle");
			await interruptAndArchiveSubagent(unstartedId).catch((cause) =>
				logger.warn("Unstarted agent archive failed", { id: unstartedId, error: String(cause) }),
			);
		}
		throw error;
	}
}
