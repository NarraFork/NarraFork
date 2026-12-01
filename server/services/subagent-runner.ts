/**
 * Delegation: create a narrator from a template, register how it relates to its
 * caller, and start it through the single run service. Nothing here executes,
 * controls or finalizes a run — `agent-runtime/run.ts` does that for every session.
 */
import type { SubagentModelInheritance } from "@shared/model-inheritance";
import {
	normalizeOptionalExecutionTimeout,
	resolveOptionalExecutionTimeout,
} from "../lib/agent/execution-timeout";
import type { ToolCallBinding, ToolUpdateExecutionLease } from "../lib/agent/types";
import { ValidationError } from "../lib/errors";
import { eventBus } from "../lib/event-bus";
import { logger } from "../lib/logger";
import { resolveEffectiveSubagentModelPolicy } from "../lib/narrator-custom-traits";
import type { Locale } from "../lib/prompt-i18n";
import { policySourceIdOf } from "../lib/runtime-source";
import {
	expandAllowedPoolForDisplay,
	normalizeAutoModelValueForSave,
	settings,
} from "../lib/settings";
import { type RunBindingInput, runDeadlineAt } from "../lib/validators/runtime-registration";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import { isCheckpointStop } from "./agent-runtime/checkpoint-stop";
import { compileDelegationPolicy } from "./agent-runtime/policy";
import {
	controlRun,
	type RegisteredAgentStart,
	settleRegisteredAgentStartFailure,
	startNarratorRun,
} from "./agent-runtime/run";
import { backgroundTaskService } from "./background-task-service";
import { customSubagentService } from "./custom-subagent-service";
import { narratorService } from "./narrator-service";
import { withNarratorWorkAdmission } from "./narrator-session-state";
import { registerAndPersistSubagentAlias, registerTaskAlias } from "./subagent-alias";
import { agentMarkdownReference } from "./subagent-label";
import {
	formatSubagentModelFallbackNote,
	resolveSubagentModelForRun,
	selectSubagentModel,
} from "./subagent-model";
import { broadcastSubagentTakeoverChanged } from "./subagent-takeover-broadcast";
import { buildDelegationBasePrompt } from "./subagent-tools";
import { resolveEffectiveTraits, resolveNarratorProjectId } from "./trait-layer-service";
import { tryAcquireFinalUpdateExecution, type UpdateExecutionLease } from "./update-coordinator";

/** Default wall-clock execution time for background Agent tasks (5 hours). */
export const BACKGROUND_TASK_TIMEOUT_MS = 5 * 60 * 60 * 1000;

/** Initial tool-result text returned when a background Agent task starts. */
export function buildBackgroundAgentStartOutput(
	taskIdOrAlias: string,
	narratorId: string,
	title?: string,
): string {
	return (
		`<background_task_id>${taskIdOrAlias}</background_task_id>\n\n` +
		`${agentMarkdownReference(narratorId, title || taskIdOrAlias)}\n\n` +
		`Background task started. Completion notifies automatically. Watch({ type: "agent", id: "${taskIdOrAlias}" }) registers an observation or retrieves the saved result.`
	);
}

export type SubagentUpdateExecutionLease = UpdateExecutionLease | ToolUpdateExecutionLease;

export function claimSubagentUpdateExecutionLease(
	existingLease: SubagentUpdateExecutionLease | undefined,
	kind: "ordinary" | "resumable",
	narratorId: string,
): UpdateExecutionLease | null {
	if (!existingLease) {
		return tryAcquireFinalUpdateExecution(kind, narratorId);
	}

	if ("transfer" in existingLease && !existingLease.transfer()) {
		throw new ValidationError("Agent could not transfer its update execution lease");
	}
	existingLease.setNarratorId(narratorId);
	if ("token" in existingLease) return existingLease;

	return {
		kind: existingLease.kind,
		token: `transferred:${narratorId}`,
		setNarratorId: (id) => existingLease.setNarratorId(id),
		release: () => existingLease.release(),
	};
}

/** Broadcast subagent_started event (display adapter for the caller's tool card). */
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

/**
 * Cancel a running background task: the same run cancellation any controller uses.
 * Returns whether a running task was found.
 */
export async function cancelBackgroundTask(taskNarratorId: string): Promise<boolean> {
	return (
		(await backgroundTaskService.cancel(taskNarratorId).catch(() => false)) ||
		controlRun(taskNarratorId, { kind: "cancel", reason: "Cancelled by user" })
	);
}

export interface RunSubagentInput {
	/** Exact spawning Agent attempt, supplied by executeTool, never resolved by provider id. */
	toolCallBinding?: ToolCallBinding;
	parentNarratorId: string;
	toolUseId: string;
	subagentType: string;
	prompt: string;
	cwd: string;
	title?: string;
	signal: AbortSignal;
	locale: string;
	/** Optional wall-clock deadline; 0/undefined means no deadline. */
	timeoutMs?: number;
	model?: string;
	reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
	background?: boolean;
	/** Launch non-blocking, with the result held for further user interaction. */
	takeoverByUser?: boolean;
	alias?: string;
	/**
	 * Execution principal of the calling run. Registered on the delegated run as its
	 * own principal; the delegated session never borrows the caller's at runtime.
	 */
	userId?: string | null;
	/** Host-attested origin of a scheduler-driven call, carried across delegation. */
	scheduledTaskId?: string;
	/** Recall-only restriction inherited from the exact caller request. */
	crossRecallRestricted?: boolean;
	/** Existing tool/coordinator lease; tool leases are transferred into the run lifecycle. */
	updateExecutionLease?: SubagentUpdateExecutionLease;
	/**
	 * An outline task to hand to the subagent (`Agent({ task })`, outline P2 PR 9a), checked and
	 * written into `prompt` already (`prepareOutlineDelegation`). Its claim passes to the subagent
	 * once it exists, before it runs.
	 */
	delegation?: import("./outline/delegation").PreparedOutlineDelegation;
	/**
	 * Told the head of the note a foreground delegated result was delivered with (null: none), so
	 * the Agent call can carry it as data for its card (outline P2 PR 9b).
	 */
	onDelegatedResult?: (
		note: import("@shared/outline-report-note").OutlineReportNote | null,
	) => void;
	/**
	 * Told the subagent's id as soon as it exists, before its run starts (a team work item records
	 * its worker here, so the run's end can find the item). A throw refuses the run: the subagent
	 * is archived before it ever runs and the error is the call's (a refused worker attach must
	 * never leave a subagent working unrecorded in the item's worktree).
	 */
	onCreated?: (subagentId: string) => void;
}

/**
 * Delegate: create the narrator, register the run's relations to the calling tool
 * attempt, and start it through the run service. Foreground waits for the result
 * (or a detach handoff); background returns the task id at once.
 */
export async function runSubagent(input: RunSubagentInput): Promise<string> {
	return withNarratorWorkAdmission(input.parentNarratorId, () => runSubagentUnlocked(input));
}

async function runSubagentUnlocked(input: RunSubagentInput): Promise<string> {
	const {
		parentNarratorId,
		toolUseId,
		prompt,
		cwd,
		title,
		locale,
		reasoningEffort,
		alias,
		userId,
	} = input;
	// The child stores this value; `auto:<alias>` is written the catalog's way, and an `auto:`
	// id the catalog does not know fails here instead of at the child's first request.
	// "Worker" or "GENERAL" means that built-in, never the read-only unknown-type fallback.
	const subagentType = customSubagentService.canonicalTemplateName(input.subagentType);
	const explicitModel = input.model ? normalizeAutoModelValueForSave(input.model) : input.model;
	const background = input.background === true || input.takeoverByUser === true;
	const timeoutMs = background
		? resolveOptionalExecutionTimeout(input.timeoutMs, BACKGROUND_TASK_TIMEOUT_MS)
		: input.timeoutMs === 0
			? 0
			: normalizeOptionalExecutionTimeout(input.timeoutMs);

	// The template compiles into ordinary data on the created narrator: a capability
	// ceiling trait and a base prompt. Neither is read from the template again.
	const customDef = await customSubagentService.resolveTemplateDefinition(subagentType);
	const systemPrompt = await buildDelegationBasePrompt(
		subagentType,
		locale as Locale,
		customDef?.prompt ?? null,
	);

	// Resolve model: explicit param > configured pool > per-type/custom preference > parent/default.
	let subagentPref: string | undefined;
	if (
		subagentType === "explore" ||
		subagentType === "plan" ||
		subagentType === "search" ||
		subagentType === "review"
	) {
		subagentPref = settings.agent.subagentModels?.[subagentType] || undefined;
	} else if (customDef) {
		subagentPref = customDef.defaultModel || undefined;
	}
	const parent = await narratorService.getById(parentNarratorId);
	const templatePolicy = compileDelegationPolicy({
		template: subagentType,
		customDefinition: customDef,
		// An outline session's subagents get no outline tools by default (R16).
		outlineSession: parent.taskBackend === "outline",
	});
	// Model pools are a grant, so layering can only narrow them.
	const parentTraits = await resolveEffectiveTraits({
		narratorTraits: parent.traits,
		projectId: await resolveNarratorProjectId(parent),
		actingUserId: userId ?? null,
		policySourceId: policySourceIdOf(parent),
	});
	const modelPolicy = resolveEffectiveSubagentModelPolicy(parentTraits.traits, subagentType);
	const choice = selectSubagentModel({
		policy: modelPolicy,
		explicitModel,
		parentId: parentNarratorId,
		parentModel: parent.model,
		typePreference: subagentPref,
	});
	const modelSelection = choice?.selection;
	const configuredReasoningEffort = modelSelection?.poolEntry?.reasoningEffort ?? reasoningEffort;
	if (!choice) {
		const allowedModels = expandAllowedPoolForDisplay(
			modelPolicy.models.map((entry) => entry.model),
		);
		throw new ValidationError(
			modelPolicy.isExplicitEmpty
				? `No models are allowed for "${modelPolicy.poolKey}" subagents by this narrator's custom trait.`
				: `No candidate model is in the allowed pool for "${modelPolicy.poolKey}" subagents. ` +
						`Allowed models: ${allowedModels.join(", ")}. Please specify one of these models explicitly.`,
		);
	}

	const storedModelInput = choice.storedModel;
	const updateLease = claimSubagentUpdateExecutionLease(
		input.updateExecutionLease,
		"resumable",
		parentNarratorId,
	);
	if (!updateLease) {
		throw new ValidationError(
			"Subagent execution deferred because a NarraFork update is scheduled.",
		);
	}
	/** The subagent holds its delegated task and has not run yet: a failure gives the task back. */
	let delegatedBeforeRun: {
		subagentId: string;
		delegated: import("./outline/delegation").DelegatedOutlineTask;
	} | null = null;
	/** Created but not yet registered as a run: a failure archives it. */
	let unstartedSubagentId: string | null = null;
	let registeredStart: RegisteredAgentStart | undefined;
	let registeredStartFailureEvent: "failed" | "cancelled" = "failed";
	try {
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
			originToolCallId: input.toolCallBinding?.toolCallId,
			subagentType,
			title,
			cwd,
			systemPrompt,
			model: storedModelInput,
			reasoningEffort: configuredReasoningEffort,
			runtimePolicy: templatePolicy,
		});
		const subagentId = subagent.id;
		unstartedSubagentId = subagentId;
		updateLease.setNarratorId(subagentId);
		// A refusal propagates: the catch below archives the unstarted subagent.
		input.onCreated?.(subagentId);
		// Validates the pool now (a refused model fails the call before any run starts).
		const { inheritance } = await resolveSubagentModelForRun(subagent, userId, undefined, {
			signal: input.signal,
		});
		let aliasRegistration: { alias: string; conflicted: boolean };
		try {
			aliasRegistration = await registerAndPersistSubagentAlias(
				parentNarratorId,
				subagentId,
				alias || title,
				{ signal: input.signal },
			);
		} catch (err) {
			aliasRegistration = registerTaskAlias(parentNarratorId, subagentId, alias || title);
			logger.warn("Failed to persist subagent alias", {
				subagentId,
				alias: aliasRegistration.alias,
				error: err instanceof Error ? err.message : String(err),
			});
		}

		// An outline task: the subagent's registration records it and the task's claim passes to
		// it. Refused (the task changed hands since it was checked): the subagent never ran.
		let delegationNote = "";
		if (input.delegation) {
			try {
				if (!input.toolCallBinding) throw new ValidationError("Agent call binding missing");
				const [{ delegateOutlineTask, delegationStartedNote }, { delegationLocale }] =
					await Promise.all([import("./outline/delegation"), import("./outline/delegation-text")]);
				const delegated = await delegateOutlineTask({
					delegation: input.delegation,
					subagentId,
					toolCallId: input.toolCallBinding.toolCallId,
					userId: userId ?? null,
					locale: delegationLocale(locale),
				});
				delegatedBeforeRun = { subagentId, delegated };
				delegationNote = `\n\n${delegationStartedNote(input.delegation)}`;
			} catch (error) {
				const { interruptAndArchiveSubagent } = await import("./subagent-lifecycle");
				await interruptAndArchiveSubagent(subagentId).catch(() => {});
				throw error;
			}
		}

		// The run's relations to the exact calling attempt.
		const exact = input.toolCallBinding && {
			toolCallId: input.toolCallBinding.toolCallId,
			attempt: input.toolCallBinding.attempt,
		};
		const binding = {
			deliverTo: { narratorId: parentNarratorId, toolUseId, ...exact },
			...(exact && !background ? { cancelWith: { narratorId: parentNarratorId, ...exact } } : {}),
			principal: { userId: userId ?? null },
			...(input.scheduledTaskId ? { scheduledTaskId: input.scheduledTaskId } : {}),
			...(input.crossRecallRestricted ? { crossRecallRestricted: true } : {}),
			deadlineAt: runDeadlineAt(timeoutMs),
		} satisfies RunBindingInput;

		// The caller's prompt is this session's first user turn, placed under the call.
		await narratorService.persistSubagentUserMessage(subagentId, prompt, toolUseId, {
			createdBy: userId,
			sender: {
				id: parentNarratorId,
				title: parent.title,
				label: parent.title || "parent",
				isParent: true,
			},
		});
		// The tool card is announced by the run itself, with the model each run uses.

		const conflictNote = aliasRegistration.conflicted
			? aliasConflictNote(alias || title || subagentId, aliasRegistration.alias, background)
			: "";

		if (background) {
			// The task projection registers this run (and its relations) in one start.
			const task = await backgroundTaskService.createAgentTask({
				id: subagentId,
				subagentNarratorId: subagentId,
				subagentType,
				alias: aliasRegistration.alias,
				title,
				binding,
			});
			if (!task.logicalRunId) throw new Error("Background agent registration has no logical run");
			registeredStart = {
				narratorId: subagentId,
				logicalRunId: task.logicalRunId,
				deliverTo: { ...binding.deliverTo, viaTask: true },
			};
			eventBus.emit({
				type: "narrator:background_task_started",
				narratorId: parentNarratorId,
				parentNarratorId,
				taskNarratorId: subagentId,
				toolUseId,
				subagentType,
			});
			broadcastToNarrator(parentNarratorId, {
				type: "background_task_started",
				narratorId: parentNarratorId,
				taskNarratorId: subagentId,
				toolUseId,
				subagentType,
			});
			// A user takeover is a hold established before the run starts: even an
			// immediately completed first turn never delivers to the caller.
			if (input.takeoverByUser) {
				try {
					await controlRun(subagentId, { kind: "hold" });
				} catch (error) {
					registeredStartFailureEvent = "cancelled";
					throw error;
				}
				await broadcastSubagentTakeoverChanged({
					parentNarratorId,
					subagentNarratorId: subagentId,
					takenOver: true,
					toolUseId,
				});
			}
			// The task projection already registered the run; the run service adopts it.
			const handle = await startNarratorRun({
				narratorId: subagentId,
				skipModelReselect: true,
				locale: locale as Locale,
				text: "",
				resumeRunId: task.logicalRunId,
				registeredStart,
			});
			unstartedSubagentId = null;
			if (!handle.started && handle.notStartedReason === "admission_closed")
				throw new ValidationError("Background agent run did not start: admission is closed");
			// A claimed execution owns all subsequent preparation/finish failures.
			// An existing owner also owns the registration; never clean up over it.
			registeredStart = undefined;
			if (delegatedBeforeRun && !handle.started) throw new ValidationError(NOT_STARTED);
			if (delegatedBeforeRun) await delegationRunStarted(subagentId);
			delegatedBeforeRun = null;
			void handle.terminal.then(
				() => updateLease.release(),
				() => updateLease.release(),
			);
			return (
				(input.takeoverByUser
					? `<background_task_id>${aliasRegistration.alias}</background_task_id>\n\n` +
						`${agentMarkdownReference(subagentId, title || aliasRegistration.alias)}\n\n` +
						"Background task started. User takeover is already active. The initial prompt runs independently; " +
						"turn completion will not notify or wake the parent. " +
						"The user can continue interacting until they explicitly end takeover. Do not automatically Watch this agent."
					: buildBackgroundAgentStartOutput(aliasRegistration.alias, subagentId, title)) +
				delegationNote +
				formatSubagentModelFallbackNote(inheritance) +
				conflictNote
			);
		}

		const { getSearchExecutionScope } = await import("../lib/search/execution-scope");
		const handle = await startNarratorRun({
			narratorId: subagentId,
			skipModelReselect: true,
			locale: locale as Locale,
			text: "",
			binding,
			cancelSignal: input.signal,
			foreground: true,
		});
		unstartedSubagentId = null;
		if (delegatedBeforeRun && !handle.started) throw new ValidationError(NOT_STARTED);
		if (delegatedBeforeRun) await delegationRunStarted(subagentId);
		delegatedBeforeRun = null;
		void handle.terminal.then(
			() => updateLease.release(),
			() => updateLease.release(),
		);
		if (getSearchExecutionScope()) {
			// A channel failure must reach the search router so the next channel can run.
			const terminal = await handle.terminal;
			if (terminal.hasError || terminal.interrupted || terminal.timedOut)
				throw new Error(terminal.finalText || "Search subagent failed");
			return terminal.output;
		}
		const result = await handle.foreground;
		input.onDelegatedResult?.(result.outlineReport ?? null);
		return result.output + formatSubagentModelFallbackNote(inheritance) + conflictNote;
	} catch (error) {
		if (registeredStart && !isCheckpointStop(error))
			await settleRegisteredAgentStartFailure(
				registeredStart,
				error,
				undefined,
				registeredStartFailureEvent,
			);
		updateLease.release();
		if (delegatedBeforeRun && input.delegation)
			await giveBackDelegatedTask({
				...delegatedBeforeRun,
				delegation: input.delegation,
				userId: userId ?? null,
			});
		else if (unstartedSubagentId && !registeredStart && !isCheckpointStop(error))
			await archiveUnstartedSubagent(unstartedSubagentId);
		throw error;
	}
}

/**
 * The note after a result whose alias was taken (the card's text reader strips it before it reads
 * the outline note: `@shared/outline-report-note`).
 */
export function aliasConflictNote(
	requested: string,
	assigned: string,
	background: boolean,
): string {
	return (
		`\n\nNote: The requested alias "${requested}" was already taken. ` +
		`This agent was assigned "${assigned}" instead.` +
		(background ? "" : " Use this alias with Watch or Send to reference this agent.")
	);
}

/**
 * A subagent created by a call that failed before its run started (e.g. its model could
 * not be resolved): left as is it would stay "working" forever with no run behind it, and
 * its caller would keep showing background work as running.
 */
async function archiveUnstartedSubagent(subagentId: string): Promise<void> {
	await backgroundTaskService.cancel(subagentId).catch(() => false);
	const { interruptAndArchiveSubagent } = await import("./subagent-lifecycle");
	const archived = await interruptAndArchiveSubagent(subagentId);
	if (!archived.ok)
		logger.warn("Unstarted subagent could not be archived", {
			subagentId,
			error: archived.error,
		});
}

const NOT_STARTED = "The delegated agent's run did not start; its task was given back";

/** The delegated subagent's run started: it counts as running through its run from now on. */
async function delegationRunStarted(subagentId: string): Promise<void> {
	const { delegationStarted } = await import("./outline/delegation");
	delegationStarted(subagentId);
}

/**
 * A subagent that took its delegated task but never ran (its Agent call failed after the
 * delegation's commit): the delegation is undone (a task that was to do is to do again, otherwise
 * the session has it back), then the subagent is archived, holding nothing.
 */
async function giveBackDelegatedTask(args: {
	subagentId: string;
	delegated: import("./outline/delegation").DelegatedOutlineTask;
	delegation: import("./outline/delegation").PreparedOutlineDelegation;
	userId: string | null;
}): Promise<void> {
	try {
		const { undoOutlineDelegation } = await import("./outline/delegation");
		await undoOutlineDelegation(args);
	} catch (error) {
		logger.warn("Delegated task could not be given back", {
			subagentId: args.subagentId,
			error: error instanceof Error ? error.message : String(error),
		});
		await delegationRunStarted(args.subagentId).catch(() => {});
	}
	// A background task row created for it is settled, so nothing waits on a run that never was.
	await backgroundTaskService.cancel(args.subagentId).catch(() => false);
	const { interruptAndArchiveSubagent } = await import("./subagent-lifecycle");
	await interruptAndArchiveSubagent(args.subagentId).catch(() => {});
}
