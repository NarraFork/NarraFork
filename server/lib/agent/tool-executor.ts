import { isCheckpointStop } from "@server/services/agent-runtime/checkpoint-stop";
import { COMPUTER_USE_TOOL } from "@server/services/agent-runtime/policy";
import {
	isAdminToolExecutionAllowed,
	mcpServerMarker,
	mcpToolMarker,
} from "@server/services/tool-load-markers";
import {
	beginToolStartAdmission,
	checkpointStopForSignal,
	convertToolStartGrantToExecution,
	getUpdateCoordinationStatus,
	inertUpdateExecutionLease,
	type UpdateCheckpointActivityLease,
	type UpdateExecutionKind,
	type UpdateExecutionLease,
	type UpdateToolStartGrant,
	waitUntilUpdateGateOpens,
} from "@server/services/update-coordinator";
import { isCanvasToolName } from "@shared/gen-ui-tool-policy";
import { resolveMcpLoadingMode } from "@shared/mcp-loading-mode";
import type { MediaContentBlock, NativeMediaInput } from "@shared/media-attachments";
import type { ZodError } from "zod/v4";
import { COMPUTER_USE_DISABLED_MESSAGE, isComputerUseEnabled } from "../computer-use/access";
import { logger } from "../logger";
import { runMainThreadEntry } from "../main-thread/entries";
import {
	getOutlineSpecMovedHint,
	getOutlineSpecUnavailableHint,
	getStepsSpecUnavailableHint,
	getToolMessage,
	getToolMessageWithParams,
	type Locale,
} from "../prompt-i18n";
import { shouldUseNativeSearch } from "../search/native";
import { settings } from "../settings";
import {
	assertSpecPath,
	assertToolSpecPaths,
	toolNamesSpecPath,
	toolSpecPathError,
} from "../spec-uri";
import { withSqlTraceSpan } from "../sql-trace";
import { checkToolDiskSafety, diskToolError } from "./disk-safety";
import type { ExecutionBackend } from "./execution/backend";
import { LOCAL_DEVICE_ID } from "./execution/backend";
import {
	bindSessionWorkspaceCwd,
	targetPathSemantics,
	toolBaseCwd,
} from "./execution/path-resolve";
import {
	ExecutionTargetAuthorizationError,
	ExecutionTargetError,
	localBackend,
	resolveBackend,
} from "./execution/registry";
import {
	capturePipelineOutput,
	clipText,
	getPipelineStateForToolCall,
	isPipelineControlTool,
} from "./pipeline-state";
import { isBashToolName } from "./tool-name";
import { toolRegistry } from "./tool-registry";
import { questionHookInput, questionHookOutput } from "./tools/question";
import { isPlanReviewLoop } from "./tools/reflection-description";
import { truncateOutput } from "./truncate";
import type {
	AgentConfig,
	AgentToolUse,
	AllowPermissionResult,
	ToolCallBinding,
	ToolContext,
	ToolDefinition,
	ToolExecutionEndpointRequest,
	ToolExecutionPlan,
	ToolExecutionTarget,
	ToolResult,
} from "./types";

const PROGRESS_INTERVAL_MS = 5_000;

/** Max size of output pushed via tool_output events (UI preview only). */
const MAX_STREAM_OUTPUT_LENGTH = 30_000;

/** Minimum interval between tool_output events (ms). */
const OUTPUT_THROTTLE_MS = 100;

export interface ToolExecResult {
	output: string;
	isError?: boolean;
	durationMs: number;
	permissionStartedAt?: number;
	executionStartedAt?: number;
	completedAt?: number;
	fatal?: boolean;
	/** Set when the tool call was rejected because the model's output was
	 *  cut off mid-stream (malformed JSON, suspiciously large content, etc.).
	 *  The loop will strip this tool_use + tool_result from the history sent
	 *  to the model and inject a user-side reminder instead. */
	broken?: boolean;
	/** Optional metadata from the tool (e.g. line numbers for Edit). */
	metadata?: Record<string, unknown>;
	/** Base64-encoded images to include in the tool result (for multimodal providers). */
	images?: Array<{ format: string; base64: string }>;
	/** Already saved image assets; never re-decode these through the upload lane. */
	imageRefs?: ToolResult["imageRefs"];
	media?: NativeMediaInput[];
	mediaRefs?: MediaContentBlock[];
	/** When the permission handler redirected the input (e.g. plan-mode file path),
	 *  this holds the effective input that was actually executed. */
	updatedInput?: Record<string, unknown>;
	/** One-shot Pipeline exit confirmation, delivered by the Agent Loop as its own row. */
	pipelineExitConfirmation?: boolean;
	/** Pipeline state identity used for two-phase delivery acknowledgement. */
	pipelineExitConfirmationStateId?: string;
}

export interface ToolAdmissionState {
	toolCallBinding?: ToolCallBinding;
	preAdmissionComplete?: boolean;
	startGrant?: UpdateToolStartGrant;
	deferred?: {
		toolCallId: string;
		updateEpoch: string;
		payloadJson: Record<string, unknown>;
		/** The existing recovery owner alone may finish this carried execution. */
		carryover?: boolean;
	};
}

interface ExecuteToolOptions {
	toolCallBinding?: ToolCallBinding;
	/** Settled by the parent result writer after persistence or its failure/unwind. Never a child terminal. */
	agentReceiptSettlement?: Promise<void>;
	preGrantedPermission?: AllowPermissionResult;
	/** When true, a permission request raised for this tool must not trigger a
	 *  user-facing attention notification (e.g. reflection-takeover fallback). */
	suppressAttention?: boolean;
	/**
	 * A previously frozen execution target to reproduce exactly (e.g. re-running a
	 * denied tool call). When provided for a routed tool, the freeze reuses this
	 * identity — including its audit-only `selectionSource` — instead of recomputing
	 * it from the current session default. This keeps the re-run's target byte-identical
	 * to the original pass so the persistence-layer frozen-target guard does not reject
	 * it once the tool-call row has left the "initializing" status.
	 */
	preFrozenTarget?: ToolExecutionTarget;
	/** Shared state used when a reflection preflight already passed update admission. */
	admissionState?: ToolAdmissionState;
	/** Skip the defensive pre-admission check because the caller already completed it. */
	preAdmissionComplete?: boolean;
}

type FrozenExecutionEndpoint = {
	backend: ExecutionBackend;
	request: ToolExecutionEndpointRequest;
	target: ToolExecutionTarget;
};

type FrozenExecutionTarget = {
	backend: ExecutionBackend;
	target: ToolExecutionTarget;
	plan: ToolExecutionPlan;
	endpoints: FrozenExecutionEndpoint[];
};

function deviceSelectionSource(
	requested: string | undefined,
	sessionDefault: string | null | undefined,
): ToolExecutionTarget["selectionSource"] {
	if (requested !== undefined) return "explicit";
	if (sessionDefault !== undefined && sessionDefault !== null) return "session_default";
	return "local_default";
}

function assertAuthorizedExecutionDevice(requested: string | undefined, config: AgentConfig): void {
	const deviceId = requested ?? config.defaultDeviceId ?? LOCAL_DEVICE_ID;
	const source = requested !== undefined ? "requested" : "session_default";
	if (deviceId === LOCAL_DEVICE_ID) {
		if (config.allowLocalExecution === false) {
			throw new ExecutionTargetAuthorizationError(deviceId, source);
		}
		return;
	}
	// Authorization, not injection: `availableDevices` is the narrower list the model is
	// told about, and a session's default device may legitimately be outside it (a
	// project-scoped device is authorized but not injected by default).
	const devices = config.authorizedDevices ?? config.availableDevices;
	const authorized = devices?.some((device) => device.id === deviceId) ?? false;
	if (!authorized) throw new ExecutionTargetAuthorizationError(deviceId, source);
}

function isRoutedTool(tu: AgentToolUse): boolean {
	return !!toolRegistry.get(tu.name)?.executionRouting;
}

/** Rebuild a persisted primary endpoint without ever falling back to local. */
function rehydrateFrozenTarget(target: ToolExecutionTarget): FrozenExecutionTarget {
	const backend =
		target.deviceId === LOCAL_DEVICE_ID
			? localBackend
			: resolveBackend({ requested: target.deviceId });
	const plan: ToolExecutionPlan = {
		kind: "single",
		primaryKey: "primary",
		endpoints: [{ key: "primary", operation: "control", target }],
	};
	return {
		backend,
		target,
		plan,
		endpoints: [{ backend, request: { key: "primary", operation: "control" }, target }],
	};
}

async function resolveEndpoint(
	request: ToolExecutionEndpointRequest,
	config: AgentConfig,
	previous?: FrozenExecutionEndpoint,
): Promise<FrozenExecutionEndpoint> {
	const requested = request.hostOnly ? LOCAL_DEVICE_ID : request.deviceId;
	if (request.hostOnly && request.deviceId && request.deviceId !== LOCAL_DEVICE_ID) {
		throw new Error(
			`Endpoint ${request.key} is host-only but requested device "${request.deviceId}".`,
		);
	}
	assertAuthorizedExecutionDevice(requested, config);
	const backend = bindSessionWorkspaceCwd(
		previous?.backend ?? resolveBackend({ requested, sessionDefault: config.defaultDeviceId }),
		config.workspaceContext,
	);
	if (previous && backend.deviceId !== previous.target.deviceId) {
		throw new Error(`Endpoint ${request.key} changed its frozen execution device.`);
	}
	if (
		previous &&
		previous.target.runtimeGeneration !== undefined &&
		backend.runtimeGeneration !== previous.target.runtimeGeneration
	) {
		throw new Error(
			`Endpoint ${request.key} runtime generation changed; retry requires a fresh target.`,
		);
	}

	const semantics = request.pathFlavor ? targetPathSemantics(request.pathFlavor) : backend.paths;
	const baseCwd = request.pathFlavor === "spec" ? "spec://" : toolBaseCwd(backend, config.cwd);
	const cwd = request.workdir ? semantics.resolve(baseCwd, request.workdir) : baseCwd;
	let lexicalPath: string | undefined;
	let canonicalPath: string | undefined;
	if (request.path) {
		lexicalPath = semantics.resolve(baseCwd, request.path);
		if (request.pathFlavor === "spec") {
			canonicalPath = lexicalPath;
		} else {
			const identity = await backend.resolvePathIdentity(lexicalPath);
			lexicalPath = identity.lexicalPath;
			canonicalPath = identity.canonicalPath;
		}
	}
	const target: ToolExecutionTarget = {
		deviceId: backend.deviceId,
		backendKind: backend.kind,
		cwd,
		pathFlavor: semantics.flavor,
		...(lexicalPath ? { lexicalPath, resolvedFilePath: lexicalPath } : {}),
		...(canonicalPath ? { canonicalPath } : {}),
		runtimeGeneration: backend.runtimeGeneration,
		selectionSource:
			previous?.target.selectionSource ?? deviceSelectionSource(requested, config.defaultDeviceId),
	};
	return { backend, request, target };
}

function validatedExecutionRequests(
	tu: AgentToolUse,
	config: AgentConfig,
	input: Record<string, unknown>,
) {
	assertToolSpecPaths(tu.name, input);
	const routing = toolRegistry.get(tu.name)?.executionRouting;
	if (!routing) return undefined;
	let requests: ToolExecutionEndpointRequest[];
	let primaryKey: string;
	if (routing.kind === "single") {
		const resolved = routing.resolve(input, config);
		if (!resolved) return undefined;
		requests = [resolved];
		primaryKey = resolved.key;
	} else {
		const resolved = routing.resolve(input, config);
		if (!resolved) return undefined;
		requests = resolved.endpoints;
		primaryKey = resolved.primaryKey;
	}
	// Validate EVERY raw endpoint before resolving even the first backend/path identity.
	for (const request of requests) {
		assertSpecPath(request.path, {
			supported: request.pathFlavor === "spec",
			allowRoot: tu.name === "Grep",
		});
		assertSpecPath(request.workdir);
	}
	return { routing, requests, primaryKey };
}

async function resolveFrozenExecutionTarget(
	tu: AgentToolUse,
	config: AgentConfig,
	input: Record<string, unknown>,
	previous?: FrozenExecutionTarget,
): Promise<FrozenExecutionTarget | undefined> {
	const resolved = validatedExecutionRequests(tu, config, input);
	if (!resolved) return undefined;
	const { routing, requests, primaryKey } = resolved;
	const frozenEndpoints: FrozenExecutionEndpoint[] = [];
	for (const request of requests) {
		const previousEndpoint = previous?.endpoints.find(
			(endpoint) => endpoint.request.key === request.key,
		);
		frozenEndpoints.push(await resolveEndpoint(request, config, previousEndpoint));
	}
	const primary = frozenEndpoints.find((endpoint) => endpoint.request.key === primaryKey);
	if (!primary)
		throw new Error(`Execution routing did not produce primary endpoint "${primaryKey}".`);
	const plan: ToolExecutionPlan = {
		kind: routing.kind,
		primaryKey,
		endpoints: frozenEndpoints.map(({ request, target }) => ({
			key: request.key,
			operation: request.operation,
			target,
		})),
	};
	return { backend: primary.backend, target: primary.target, plan, endpoints: frozenEndpoints };
}

async function resolveAndPersistFrozenExecutionTarget(
	tu: AgentToolUse,
	config: AgentConfig,
	input: Record<string, unknown>,
	previous?: FrozenExecutionTarget,
): Promise<FrozenExecutionTarget | undefined> {
	assertToolSpecPaths(tu.name, input);
	// Unrouted tools must not pay for the resolver's async hops. Eager (mid-stream) execution
	// has to reach tool.execute before the streaming loop emits assistant_message, so every
	// avoidable microtask before execution changes observable tool ordering.
	if (!toolRegistry.get(tu.name)?.executionRouting) return undefined;
	const frozen = await resolveFrozenExecutionTarget(tu, config, input, previous);
	if (!frozen) return undefined;
	if (config.onExecutionTargetResolved) {
		await config.onExecutionTargetResolved(
			tu.toolUseId,
			frozen.target,
			requireToolCallBinding(tu, config),
		);
	}
	if (config.onExecutionPlanResolved)
		await config.onExecutionPlanResolved(
			tu.toolUseId,
			frozen.plan,
			requireToolCallBinding(tu, config),
		);
	return frozen;
}

/**
 * Persist the immutable execution identity before an external preflight (such as
 * taskReflection) advances the tool-call row into a permission-related status.
 * executeTool will resolve the target again later and require an exact match.
 */
export async function freezeToolExecution(
	tu: AgentToolUse,
	config: AgentConfig,
): Promise<FrozenExecutionTarget | undefined> {
	return resolveAndPersistFrozenExecutionTarget(tu, config, tu.input);
}

export async function freezeToolExecutionTarget(
	tu: AgentToolUse,
	config: AgentConfig,
): Promise<ToolExecutionTarget | undefined> {
	return (await freezeToolExecution(tu, config))?.target;
}

function validationErrorOutput(tool: ToolDefinition, error: ZodError, input: unknown): string {
	return tool.formatValidationError
		? tool.formatValidationError(error, input)
		: `Invalid parameters: ${error.message}`;
}

function executionTargetMetadata(
	target: ToolExecutionTarget | undefined,
	metadata?: Record<string, unknown>,
): Record<string, unknown> | undefined {
	if (!target) return metadata;
	return { ...metadata, executionTarget: target };
}

function executionTargetsEqual(a: ToolExecutionTarget, b: ToolExecutionTarget): boolean {
	return (
		a.deviceId === b.deviceId &&
		a.backendKind === b.backendKind &&
		a.cwd === b.cwd &&
		a.pathFlavor === b.pathFlavor &&
		a.lexicalPath === b.lexicalPath &&
		a.canonicalPath === b.canonicalPath &&
		a.runtimeGeneration === b.runtimeGeneration &&
		a.resolvedFilePath === b.resolvedFilePath &&
		a.selectionSource === b.selectionSource
	);
}

/**
 * Human-readable diff between an already-approved execution identity and the one
 * resolved for a re-run. `selectionSource` is deliberately excluded: it is pinned by
 * `preFrozenTarget` and is audit-only, never a safety property.
 */
function describeExecutionTargetDrift(
	approved: ToolExecutionTarget,
	resolved: ToolExecutionTarget,
): string | null {
	const drifted: string[] = [];
	if (approved.deviceId !== resolved.deviceId) {
		drifted.push(`device "${approved.deviceId}" → "${resolved.deviceId}"`);
	}
	if (approved.backendKind !== resolved.backendKind) {
		drifted.push(`backend "${approved.backendKind}" → "${resolved.backendKind}"`);
	}
	if (approved.cwd !== resolved.cwd) {
		drifted.push(`cwd "${approved.cwd}" → "${resolved.cwd}"`);
	}
	if (approved.resolvedFilePath !== resolved.resolvedFilePath) {
		drifted.push(
			`path "${approved.resolvedFilePath ?? "(none)"}" → "${resolved.resolvedFilePath ?? "(none)"}"`,
		);
	}
	return drifted.length > 0 ? drifted.join(", ") : null;
}

export function classifyToolUpdateExecution(tu: AgentToolUse): UpdateExecutionKind {
	if (isBashToolName(tu.name) && tu.input.run_in_background === true) return "background_bash";
	// Agent creates a session. Only its own launch receipt must drain, not the new run.
	return "ordinary";
}

export function requireToolCallBinding(
	tu: AgentToolUse,
	config: AgentConfig,
	binding = config.toolExecutionBindings?.get(tu),
): ToolCallBinding | undefined {
	if (
		binding &&
		(!binding.toolCallId || !Number.isSafeInteger(binding.attempt) || binding.attempt < 1)
	) {
		throw new Error("Invalid persisted tool execution binding");
	}
	if (!binding && config.requireToolCallBinding && !isReflectionDecisionTool(tu, config)) {
		throw new Error(`Tool ${tu.name} has no durable execution receipt; execution refused`);
	}
	return binding;
}

async function upsertDeferredTool(
	tu: AgentToolUse,
	config: AgentConfig,
	kind: UpdateExecutionKind,
	permissionGranted: boolean,
	executionTarget: ToolExecutionTarget | undefined,
	state: ToolAdmissionState,
	updateEpoch: string,
	activity: UpdateCheckpointActivityLease,
): Promise<void> {
	try {
		const binding = state.toolCallBinding ?? requireToolCallBinding(tu, config);
		if (!binding) throw new Error("Cannot defer a tool without its persisted execution receipt");
		const toolCall = { id: binding.toolCallId };
		// Do NOT persist the full tool input here. The authoritative input lives in the
		// narrator_tool_calls.inputJson column, which reExecuteDeniedToolCall reads when the
		// deferred tool is restored. Duplicating tu.input in the continuation payload would
		// bloat narrator_tool_continuations with large content blobs (e.g. Write/Edit bodies)
		// while adding no recovery value — the payload only needs the routing/permission metadata.
		const payloadJson: Record<string, unknown> = {
			narratorId: config.narratorId,
			toolUseId: tu.toolUseId,
			toolName: tu.name,
			executionKind: kind,
			executionAttempt: binding.attempt,
			permissionGranted,
			...(executionTarget ? { executionTarget } : {}),
			...(tu.name === "Agent"
				? {
						runInBackground: tu.input.run_in_background === true || tu.input.background === true,
					}
				: {}),
		};
		const obsoleteGate = () => {
			const current = getUpdateCoordinationStatus();
			return (
				current.cancelRequested || current.phase === "idle" || current.updateEpoch !== updateEpoch
			);
		};
		const { toolContinuationService } = await import("@server/services/tool-continuation-service");
		if (obsoleteGate()) return;
		let continuation: Awaited<ReturnType<typeof toolContinuationService.checkpoint>>;
		try {
			continuation = await toolContinuationService.checkpoint({
				toolCallId: toolCall.id,
				narratorId: config.narratorId,
				updateEpoch,
				kind: "deferred_tool",
				state: "paused",
				payloadJson,
			});
		} catch (error) {
			// Cancellation may release the ticket while checkpoint's bounded DB reads yield.
			// Only an obsolete gate permits dropping this write; an active foreign owner is fatal.
			if (obsoleteGate()) return;
			throw error;
		}
		if (obsoleteGate()) {
			// Close a late *new-root* write after the cancelling owner's cleanup already ran.
			// This CAS never cancels carryover or a claimed/result-bearing execution.
			if (continuation.updateEpoch === updateEpoch)
				await toolContinuationService.cancelUnclaimedCheckpoint(toolCall.id, updateEpoch);
			return;
		}
		state.deferred = {
			toolCallId: toolCall.id,
			updateEpoch: continuation.updateEpoch,
			payloadJson: continuation.payloadJson ?? payloadJson,
			carryover:
				continuation.updateEpoch !== updateEpoch ||
				continuation.state === "resuming" ||
				continuation.kind !== "deferred_tool",
		};
	} finally {
		activity.release();
	}
}

async function waitForRejectedAdmission(
	tu: AgentToolUse,
	config: AgentConfig,
	kind: UpdateExecutionKind,
	permissionGranted: boolean,
	executionTarget: ToolExecutionTarget | undefined,
	state: ToolAdmissionState,
	updateEpoch: string,
	activity: UpdateCheckpointActivityLease,
): Promise<void> {
	await upsertDeferredTool(
		tu,
		config,
		kind,
		permissionGranted,
		executionTarget,
		state,
		updateEpoch,
		activity,
	);
	await waitUntilUpdateGateOpens(config.signal);
}

export function releaseToolAdmissionState(state: ToolAdmissionState): void {
	state.startGrant?.release();
	state.startGrant = undefined;
	state.preAdmissionComplete = false;
}

/**
 * Run a permission wait WITHOUT holding the update start grant.
 *
 * A start grant is meant to cover the brief, bounded window between "this tool is allowed to
 * start" and "its execution lease exists". A permission request breaks that assumption: it
 * suspends until a human answers, which may be hours, and `checkpointFenceIsStable()` requires
 * `toolStartGrants` to be empty. Holding the grant across the prompt therefore blocks a planned
 * update for exactly as long as nobody is at the keyboard.
 *
 * Releasing here is safe precisely because the wait is already durable: the tool-call row is
 * `pending` before the handler suspends, so `checkpointPlannedUpdateContinuations` persists it as
 * a `pending_permission` continuation, and the replacement process re-offers the request with its
 * stored `inputJson` intact. Nothing is interrupted and no user input is discarded — the decision
 * simply outlives the process, which is what a durable pending permission is for.
 *
 * After the decision, admission is re-acquired before execution. That re-entry is the point of
 * this design rather than a side effect: a tool approved during a restart window must NOT start
 * against a server that is about to be replaced. `preAdmitToolExecution` re-queues it behind the
 * gate, and if the update wins the race the tool becomes a durable deferred continuation instead
 * of a half-executed side effect. An abort during that wait is surfaced to the caller unchanged.
 */
function releaseAdmissionForUserDecisionWait(state: ToolAdmissionState): () => void {
	let released = false;
	return () => {
		// Release once, and only for a request that has actually suspended on a human. Every
		// decision the handler can make on its own (policy auto-allow, plan-mode deny, an
		// exception) keeps the grant, preserving the rule that phase-one admission is
		// irrevocable: work that has already started must never be turned back into a durable
		// pause. Reflection decision tools hold no grant of their own, so there is nothing to
		// release for them.
		if (released || !state.startGrant) return;
		released = true;
		// `permissionGranted` is intentionally not recorded here. The re-admission performed by
		// acquireFinalToolExecution happens after the decision is known, and only an approved
		// call reaches it — a denial returns earlier — so a deferral created there is already
		// scoped to an approved tool.
		releaseToolAdmissionState(state);
	};
}

/**
 * A reflection loop's decision tool (DangerConfirm/DangerCancel, ExitPlanConfirm/...) must
 * bypass update admission.
 *
 * These tools resolve a gate that is ALREADY inside the checkpoint fence: the parent tool
 * holds its `startGrant` for as long as the gate deliberates. Making the decision tool wait
 * for the gate to open deadlocked the pair — the fence cannot stabilize while the parent tool
 * stays paused, and the parent cannot finish until the decision lands. They also create no new
 * tool row and touch no execution target, so there is nothing for the fence to exclude.
 */
function isReflectionDecisionTool(tu: AgentToolUse, config: AgentConfig): boolean {
	if (!config.reflectionLoop) return false;
	return config.reflectionLoop.allowedTools.includes(tu.name);
}

export async function preAdmitToolExecution(
	tu: AgentToolUse,
	config: AgentConfig,
	options: {
		executionTarget?: ToolExecutionTarget;
		state?: ToolAdmissionState;
	} = {},
): Promise<ToolAdmissionState> {
	const state = options.state ?? {};
	state.toolCallBinding ??= requireToolCallBinding(tu, config);
	if (state.startGrant) return state;
	if (isReflectionDecisionTool(tu, config)) {
		state.preAdmissionComplete = true;
		return state;
	}
	const kind = classifyToolUpdateExecution(tu);
	for (;;) {
		const admission = beginToolStartAdmission(kind, config.narratorId, tu.toolUseId);
		if (admission.status === "granted") {
			state.startGrant = admission.grant;
			state.preAdmissionComplete = true;
			return state;
		}
		await waitForRejectedAdmission(
			tu,
			config,
			kind,
			false,
			options.executionTarget,
			state,
			admission.updateEpoch,
			admission.activity,
		);
	}
}

async function acquireFinalToolExecution(
	tu: AgentToolUse,
	config: AgentConfig,
	executionTarget: ToolExecutionTarget | undefined,
	state: ToolAdmissionState,
): Promise<{ lease: UpdateExecutionLease; resumed: boolean }> {
	// Reflection decision tools never take a grant (see isReflectionDecisionTool), so they
	// have no lease to convert either. Hand back an inert lease instead of failing the gate.
	if (isReflectionDecisionTool(tu, config)) {
		return { lease: inertUpdateExecutionLease(), resumed: false };
	}
	if (!state.startGrant) {
		await preAdmitToolExecution(tu, config, { executionTarget, state });
	}
	const grant = state.startGrant;
	if (!grant) throw new Error("Tool start admission completed without a grant");

	// beginToolStartAdmission is the irrevocable start linearization point. Once granted,
	// permission/routing latency cannot let phase two turn this tool into deferred work.
	const transition = convertToolStartGrantToExecution(grant, config.narratorId, tu.toolUseId);
	state.startGrant = undefined;
	state.preAdmissionComplete = false;

	const lease = transition.lease;
	let resumed = false;
	try {
		if (state.deferred) {
			resumed = true;
			const deferred = state.deferred;
			const { toolContinuationService } =
				await import("@server/services/tool-continuation-service");
			if (!deferred.carryover)
				await toolContinuationService.checkpoint({
					toolCallId: deferred.toolCallId,
					narratorId: config.narratorId,
					updateEpoch: deferred.updateEpoch,
					kind: "deferred_tool",
					state: "completed",
					payloadJson: deferred.payloadJson,
				});
			state.deferred = undefined;
		}
		return { lease, resumed };
	} catch (error) {
		lease.release();
		throw error;
	}
}

/** Max serialized size of tool_input passed to hooks (bytes). */
const MAX_HOOK_INPUT_SIZE = 8_000;

/** Truncate tool_input for hook payloads to avoid sending huge content blobs. */
export function truncateToolInput(input: Record<string, unknown>): Record<string, unknown> {
	const serialized = JSON.stringify(input);
	if (serialized.length <= MAX_HOOK_INPUT_SIZE) return input;
	// Recursively truncate large string values
	const truncateValue = (val: unknown): unknown => {
		if (typeof val === "string" && val.length > 500) {
			return `${val.slice(0, 500)}… [truncated, ${val.length} chars total]`;
		}
		if (Array.isArray(val)) return val.map(truncateValue);
		if (val && typeof val === "object" && !Array.isArray(val)) {
			const obj: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(val)) {
				obj[k] = truncateValue(v);
			}
			return obj;
		}
		return val;
	};
	return truncateValue(input) as Record<string, unknown>;
}

async function getPipelineCaptureText(
	result: { output: string; metadata?: Record<string, unknown> },
	finalOutput: string,
	appendNotice: string,
): Promise<string> {
	const fullOutputPath = result.metadata?.fullOutputPath;
	if (typeof fullOutputPath !== "string") return finalOutput;

	try {
		return `${await Bun.file(fullOutputPath).text()}${appendNotice}`;
	} catch (err) {
		logger.warn("Failed to read full tool output for pipeline capture", {
			fullOutputPath,
			error: err instanceof Error ? err.message : String(err),
		});
		return finalOutput;
	}
}

export function getReflectionToolRejection(
	tu: AgentToolUse,
	config: AgentConfig,
): ToolExecResult | undefined {
	if (!config.reflectionLoop || config.reflectionLoop.allowedTools.includes(tu.name)) {
		return undefined;
	}
	const allowedTools = config.reflectionLoop.allowedTools.join(", ") || "(none / 无)";
	// An outline plan's review leaves comments for the user; nothing goes back for revision.
	if (isPlanReviewLoop(config.reflectionLoop.allowedTools)) {
		return {
			output:
				config.locale === "zh-CN"
					? `工具 ${tu.name} 没有执行。这个计划审查只能调用 ${allowedTools}。不得直接编辑文件或执行原操作；用 PlanReview 给出结论，意见会写在计划下面给用户看。`
					: `Tool ${tu.name} was not executed. This plan review only allows ${allowedTools}. Do not edit files or execute the original operation; give your verdict with PlanReview: its comments are written under the plan for the user.`,
			isError: true,
			durationMs: 0,
		};
	}
	return {
		output:
			config.locale === "zh-CN"
				? `工具 ${tu.name} 没有执行。当前反思环节只能调用以下工具：${allowedTools}；用其他工具核实情况或执行原操作都会立刻被拒绝，并占掉你有限决策机会中的一轮。不要继续核实，直接根据已经给出的信息，用其中任一决策工具做出本轮决定或返回反馈。`
				: `Tool ${tu.name} was not executed. This reflection context only allows these tools: ${allowedTools}. Checking the situation with any other tool, or executing the original operation, is rejected immediately and costs one of your few decision rounds. Stop verifying; decide this round with one of the allowed decision tools, or return your feedback through it.`,
		isError: true,
		durationMs: 0,
	};
}

/**
 * A tool call that names a `spec://` path in a session whose tasks live in the outline: the
 * outline session has no Dynamic Spec (plan §3), so instead of reading or writing one it can no
 * longer see, the call is answered with where its tasks, notes and behavior boundary are. That
 * includes `spec://behavior_fence`: the session's boundary is the behavior page of its session
 * space (plan PR 4), which the system keeps in its context. Spec sessions pass. A session the
 * Dynamic Spec import moved (`specImported`) is told where its old files went instead.
 */
export function getOutlineSpecRejection(
	tu: AgentToolUse,
	config: Pick<AgentConfig, "taskBackend" | "locale" | "specImported">,
): ToolExecResult | undefined {
	const backend = config.taskBackend ?? "spec";
	if (backend === "spec" || !toolNamesSpecPath(tu.name, tu.input)) return undefined;
	const locale = (config.locale as Locale) ?? "en";
	if (backend === "steps")
		return { output: getStepsSpecUnavailableHint(locale), isError: true, durationMs: 0 };
	return {
		// A session the import moved: where its old files went (outline P2 PR 12b2).
		output: config.specImported
			? getOutlineSpecMovedHint(locale)
			: getOutlineSpecUnavailableHint(locale),
		isError: true,
		durationMs: 0,
	};
}

export function executeTool(
	tu: AgentToolUse,
	config: AgentConfig,
	options: ExecuteToolOptions = {},
): Promise<ToolExecResult> {
	// SQL tracing (NF_SQL_TRACE): statements run by this tool call are attributed to it.
	return runMainThreadEntry(
		"tool",
		() => `tool ${tu.name}`,
		() =>
			withSqlTraceSpan("tool", `tool ${tu.name}`, { narratorId: config.narratorId }, () =>
				executeToolUntraced(tu, config, options),
			),
		{ narratorId: config.narratorId },
	);
}

async function executeToolUntraced(
	tu: AgentToolUse,
	config: AgentConfig,
	options: ExecuteToolOptions,
): Promise<ToolExecResult> {
	const reflectionRejection = getReflectionToolRejection(tu, config);
	if (reflectionRejection) {
		if (options.admissionState) releaseToolAdmissionState(options.admissionState);
		return reflectionRejection;
	}
	const outlineSpecRejection = getOutlineSpecRejection(tu, config);
	if (outlineSpecRejection) {
		if (options.admissionState) releaseToolAdmissionState(options.admissionState);
		return outlineSpecRejection;
	}
	const specError = toolSpecPathError(tu.name, tu.input);
	if (specError) {
		if (options.admissionState) releaseToolAdmissionState(options.admissionState);
		return { output: specError, isError: true, durationMs: 0 };
	}
	const locale = (config.locale as Locale) ?? "en";
	const admissionState = options.admissionState ?? {};
	const toolCallBinding = requireToolCallBinding(
		tu,
		config,
		options.toolCallBinding ??
			admissionState.toolCallBinding ??
			config.toolExecutionBindings?.get(tu),
	);
	admissionState.toolCallBinding = toolCallBinding;
	let permissionRuleCheckpointPaused = false;
	let permissionRuleTerminationReason =
		"Permission rule request finished without consuming its approval";
	// A direct persisted recovery uses the exact same path as a loop receipt.
	if (toolCallBinding && !config.toolExecutionBindings?.has(tu)) {
		config.toolExecutionBindings ??= new WeakMap();
		config.toolExecutionBindings.set(tu, toolCallBinding);
	}

	let frozenExecution: FrozenExecutionTarget | undefined;
	let bodyInvoked = false;
	let attemptClaimed = false;
	let evidenceFailure: unknown;
	const fileToolName = ["Write", "Edit", "StructSed"].includes(tu.name)
		? (tu.name as "Write" | "Edit" | "StructSed")
		: undefined;
	let preparedNoDispatch:
		Awaited<ReturnType<NonNullable<AgentConfig["prepareToolNoDispatch"]>>> | undefined;
	const proofContext = (): ToolContext => ({
		narratorId: config.narratorId,
		cwd: config.cwd,
		signal: config.signal,
		locale,
		requestPermission: config.permissionHandler,
		currentToolUseId: tu.toolUseId,
		toolCallBinding,
		executionTarget: frozenExecution?.target,
		executionSegmentId: config.executionSegmentId ?? toolCallBinding?.executionSegmentId,
		projectId: config.projectId,
		userId: config.userId,
	});
	const prepareNoDispatch = async () => {
		if (
			(!config.requireToolCallBinding &&
				!config.prepareToolNoDispatch &&
				!config.recordToolNoDispatch) ||
			!fileToolName ||
			!toolCallBinding ||
			!frozenExecution ||
			frozenExecution.target.pathFlavor === "spec"
		)
			return;
		if (config.prepareToolNoDispatch) {
			preparedNoDispatch = await config.prepareToolNoDispatch(proofContext(), fileToolName);
		} else if (!config.recordToolNoDispatch) {
			const { getDefaultLocalFileChangeRuntime } =
				await import("@server/services/file-change-runtime");
			preparedNoDispatch = await (
				await getDefaultLocalFileChangeRuntime()
			).prepareHostNoDispatch(proofContext(), fileToolName);
		}
	};
	const persistNoDispatch = async (
		reason: "validation_rejected" | "cancelled_before_dispatch" | "preview" | "invocation_rejected",
		claimed: boolean,
	) => {
		if (
			(!config.requireToolCallBinding &&
				!config.prepareToolNoDispatch &&
				!config.recordToolNoDispatch) ||
			!fileToolName ||
			!toolCallBinding ||
			!frozenExecution ||
			frozenExecution.target.pathFlavor === "spec"
		)
			return;
		try {
			const { boundedFileHistory } = await import("@server/services/file-change-runtime");
			await boundedFileHistory(async () => {
				if (preparedNoDispatch) {
					await preparedNoDispatch(reason, claimed);
				} else if (config.recordToolNoDispatch) {
					await config.recordToolNoDispatch(proofContext(), fileToolName, reason, claimed);
				} else {
					const { getDefaultLocalFileChangeRuntime } =
						await import("@server/services/file-change-runtime");
					await (
						await getDefaultLocalFileChangeRuntime()
					).recordHostNoDispatch(proofContext(), fileToolName, reason, claimed);
				}
			});
		} catch (error) {
			evidenceFailure = error;
			logger.warn("Tool no-dispatch history unavailable", {
				toolUseId: tu.toolUseId,
				error: String(error),
			});
		}
	};

	// Unified update admission is deliberately the first executable guard. Live loop callers
	// reach this point only after the tool-use block has a stable narrator_tool_calls row.
	// A boolean alone is not admission authority: only the registered grant closes the phase race.
	try {
		if (!admissionState.startGrant) {
			await preAdmitToolExecution(tu, config, { state: admissionState });
		}
		config.assertWorkspaceCurrent?.();
		// A frozen epoch or a stale registry entry must not revive the removed waiter.
		if (tu.name === "Await") {
			return {
				output:
					"Await is retired and cannot execute. Use Watch to register a non-blocking observation.",
				isError: true,
				durationMs: 0,
			};
		}
		const tool = toolRegistry.get(tu.name);

		// Defense-in-depth: when unified native search is enabled for this provider/model,
		// the WebSearch function tool is filtered from the API request. Some upstreams may
		// still emit a learned function call; block it so the configured native channel remains
		// the single source of truth. If native search is disabled, WebSearch remains available
		// for managed/custom/subagent fallback channels.
		if (tu.name === "WebSearch" && shouldUseNativeSearch(config.provider, config.model)) {
			logger.warn("Blocked WebSearch function tool for native-search provider", {
				provider: config.provider,
				model: config.model,
				narratorId: config.narratorId,
			});
			return {
				output:
					"This provider uses native server-side web search. The WebSearch function tool is not available.",
				isError: true,
				durationMs: 0,
			};
		}

		if (!tool) {
			return {
				// An MCP tool vanishes from the registry while its server is disconnected; after a
				// restart it is usually back within moments.
				output: tu.name.startsWith("mcp__")
					? `Unknown tool: ${tu.name} (its MCP server is not connected right now; it may still be reconnecting, so retry shortly)`
					: `Unknown tool: ${tu.name}`,
				isError: true,
				durationMs: 0,
			};
		}

		// Keep existing declarations/cache intact, but a non-admin can neither execute
		// nor approve an admin tool, even when it was loaded by another principal.
		if (!(await isAdminToolExecutionAllowed(tool.name, config.userId))) {
			return {
				output: `Tool is restricted to administrators: ${tu.name}`,
				isError: true,
				durationMs: 0,
			};
		}

		if (tool.metadata?.mcpServerId) {
			const server = settings.mcpServers?.find((item) => item.id === tool.metadata?.mcpServerId);
			if (
				!server ||
				resolveMcpLoadingMode(server) === "disabled" ||
				(config.toolFilter && !config.toolFilter(tool)) ||
				(config.toolLoading?.managed.size !== 0 &&
					resolveMcpLoadingMode(server) === "auto" &&
					config.isToolLoaded?.(mcpServerMarker(server.id)) !== true &&
					config.isToolLoaded?.(mcpToolMarker(server.id, tool.name)) !== true)
			) {
				return {
					output: `MCP tool is disabled or not loaded: ${tu.name}`,
					isError: true,
					durationMs: 0,
				};
			}
		}

		// Within a context epoch an unloaded tool stays declared (see tool-loading.ts), so
		// the declaration alone no longer means the tool may run.
		if (
			!tool.metadata?.mcpServerId &&
			config.toolLoading?.managed.has(tu.name) &&
			config.isToolLoaded?.(tu.name) === false
		) {
			return {
				output: `Tool is not loaded in this session: ${tu.name}. Ask the user to /load it if it is needed.`,
				isError: true,
				durationMs: 0,
			};
		}

		if (
			(config.reflectionLoop && !config.reflectionLoop.allowedTools.includes(tu.name)) ||
			(tool.reflectionOnly && !config.reflectionLoop)
		) {
			return {
				output: `Tool is not allowed in the current reflection context: ${tu.name}`,
				isError: true,
				durationMs: 0,
			};
		}

		const allowedTools =
			config.allowedTools instanceof Set
				? config.allowedTools
				: config.allowedTools
					? new Set(config.allowedTools)
					: null;
		if (allowedTools && !allowedTools.has(tu.name)) {
			return {
				output: `Tool is not allowed by this narrator's runtime policy: ${tu.name}`,
				isError: true,
				durationMs: 0,
				fatal: true,
			};
		}
		if (config.runtimeAuthorizationGuard) {
			try {
				await config.runtimeAuthorizationGuard();
			} catch (error) {
				return {
					output: `Runtime authorization expired: ${error instanceof Error ? error.message : String(error)}`,
					isError: true,
					durationMs: 0,
					fatal: true,
				};
			}
		}

		const disabledTools =
			config.disabledTools instanceof Set
				? config.disabledTools
				: new Set(config.disabledTools ?? []);
		if (disabledTools.has(tu.name)) {
			return {
				output: `Tool disabled by this narrator's custom trait: ${tu.name}`,
				isError: true,
				durationMs: 0,
			};
		}

		// Enforce blocked-skills trait as a second layer (the Skill tool description and
		// toolFilter already hide blocked skills, but a model could still guess a name).
		if (tu.name === "Skill" && config.blockedSkills) {
			const { all, names } = config.blockedSkills;
			if (all) {
				return {
					output: "Skills are disabled for this narrator by a custom trait.",
					isError: true,
					durationMs: 0,
				};
			}
			const requested =
				typeof (tu.input as { skill?: unknown }).skill === "string"
					? (tu.input as { skill: string }).skill
					: typeof (tu.input as { name?: unknown }).name === "string"
						? (tu.input as { name: string }).name
						: undefined;
			if (requested && names.includes(requested)) {
				return {
					output: `Skill "${requested}" is blocked for this narrator by a custom trait.`,
					isError: true,
					durationMs: 0,
				};
			}
		}

		// The arguments are checked again after permission, for every tool.
		if (tool.validateBeforePermission) {
			const parsed = tool.parameters.safeParse(tu.input);
			if (!parsed.success) {
				return {
					output: validationErrorOutput(tool, parsed.error, tu.input),
					isError: true,
					durationMs: 0,
				};
			}
		}

		// Freeze the execution backend and path identity before permission handling. A
		// live session persists this callback before it can display/await approval.
		// When re-running a previously frozen call, seed the resolver with that identity so
		// the audit-only selectionSource is reproduced instead of recomputed.
		//
		// cwd/resolvedFilePath are still resolved from the live backend on purpose: the file
		// tools resolve their own paths from the backend (see edit.ts/write.ts), so pinning the
		// audit columns to a stale identity would only make the record disagree with the bytes
		// actually written, and would hide a permission-time path redirect.
		try {
			const approvedTarget =
				options.preFrozenTarget && isRoutedTool(tu) ? options.preFrozenTarget : undefined;
			// Rehydration can resolve a remote backend too: reject all raw endpoints first.
			if (approvedTarget) validatedExecutionRequests(tu, config, tu.input);
			const seedPrevious = approvedTarget ? rehydrateFrozenTarget(approvedTarget) : undefined;
			// A pre-granted re-run carries an approval for one specific execution identity
			// (a restored deferred tool whose permission was already granted, or a user
			// pressing retry). If the environment drifted since then — most commonly a remote
			// device reporting a different defaultCwd after reconnecting — silently retargeting
			// would execute something the approval never covered. Resolve without persisting
			// first so a refusal leaves the audit columns untouched. Non-pre-granted re-runs go
			// through permission handling again and may legitimately re-freeze the new identity.
			if (approvedTarget && options.preGrantedPermission) {
				const candidate = await resolveFrozenExecutionTarget(tu, config, tu.input, seedPrevious);
				const drift = candidate
					? describeExecutionTargetDrift(approvedTarget, candidate.target)
					: null;
				if (drift) {
					return {
						output:
							`Execution target drift: the approved execution identity for this tool call no longer ` +
							`matches the current environment (${drift}). The tool was not executed. ` +
							`Re-issue the call so it can be approved against the current target.`,
						isError: true,
						durationMs: 0,
						completedAt: Date.now(),
						metadata: executionTargetMetadata(approvedTarget),
					};
				}
			}
			frozenExecution = await resolveAndPersistFrozenExecutionTarget(
				tu,
				config,
				tu.input,
				seedPrevious,
			);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return {
				output: `${err instanceof ExecutionTargetError || err instanceof ExecutionTargetAuthorizationError ? "Execution target error" : "Tool routing error"}: ${message}`,
				isError: true,
				durationMs: 0,
				completedAt: Date.now(),
			};
		}

		await prepareNoDispatch();

		// Permission check. The live handler may canonicalize a path (for example a plan-file
		// redirect) before deciding or displaying approval. Refine + persist that identity while
		// the tool-call row is still initializing, never after approval has begun.
		const permissionStartedAt = Date.now();
		let permission: Awaited<ReturnType<AgentConfig["permissionHandler"]>>;
		try {
			permission =
				options.preGrantedPermission ??
				(await config.permissionHandler(tu.name, tu.input, tu.toolUseId, {
					toolCallBinding,
					// Only the runtime, never a model argument, identifies an interactive host run.
					// The execution principal is not enough: agent wakes and IM messages carry it too.
					modelRoutingActorId:
						tu.name === "ModelRouting" &&
						config.getPersonalInputUserId?.() === config.userId &&
						!config.bot &&
						!config.parentNarratorId &&
						!config.scheduledTaskId &&
						!config.reflectionLoop
							? (config.userId ?? undefined)
							: undefined,
					worktreeActorId:
						!config.bot &&
						!config.parentNarratorId &&
						!config.scheduledTaskId &&
						!config.reflectionLoop &&
						config.allowLocalExecution !== false &&
						(tu.name === "Team" ||
							(tu.name === "RemoveWorktree" &&
								config.workspaceContext?.capabilities.switchDirectory))
							? (config.userId ?? undefined)
							: undefined,
					suppressAttention: options.suppressAttention,
					executionBackend: frozenExecution?.backend,
					executionTarget: frozenExecution?.target,
					executionPlan: frozenExecution?.plan,
					// Drop the update start grant once the request is durably pending, so an
					// unanswered permission cannot block a planned restart. Admission is re-acquired
					// by acquireFinalToolExecution before the tool actually runs.
					onAwaitingUserDecision: releaseAdmissionForUserDecisionWait(admissionState),
					onInputResolved: frozenExecution
						? async (resolvedInput) => {
								if (config.requireToolCallBinding && toolCallBinding) {
									const { persistPermissionResolvedInput } =
										await import("@server/services/tool-final-start-authorization");
									await persistPermissionResolvedInput(
										config.narratorId,
										tu.toolUseId,
										toolCallBinding,
										resolvedInput,
									);
								}
								const refined = await resolveAndPersistFrozenExecutionTarget(
									tu,
									config,
									resolvedInput,
									frozenExecution,
								);
								if (!refined) {
									throw new Error("Routed tool lost its frozen execution target.");
								}
								frozenExecution = refined;
								await prepareNoDispatch();
							}
						: undefined,
				}));
		} catch (err) {
			if (isCheckpointStop(err) && !config.signal.aborted) {
				const own = checkpointStopForSignal(config.signal, config.narratorId);
				if (own?.updateEpoch === err.updateEpoch) {
					own.cleanupFailure = err.cleanupFailure;
					permissionRuleCheckpointPaused = true;
					throw own;
				}
			}
			return {
				output: `Tool routing error: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
				durationMs: 0,
				permissionStartedAt,
				completedAt: Date.now(),
				metadata: executionTargetMetadata(frozenExecution?.target),
			};
		}
		if (permission.behavior === "deny") {
			const userMessage =
				permission.rawMessage && permission.message
					? permission.message
					: permission.message
						? getToolMessageWithParams("permissionDeniedWithMessage", locale, {
								message: permission.message,
							})
						: getToolMessage("permissionDeniedByUser", locale);
			return {
				output: userMessage,
				isError: true,
				durationMs: 0,
				permissionStartedAt,
				completedAt: Date.now(),
				fatal: permission.fatal,
				metadata: executionTargetMetadata(frozenExecution?.target),
			};
		}
		if (permission.behavior === "dangerReflection") {
			return {
				output:
					"Internal permission error: tool executor received an unresolved dangerReflection result. " +
					"The tool was not executed.",
				isError: true,
				durationMs: 0,
				permissionStartedAt,
				completedAt: Date.now(),
				fatal: false,
				metadata: executionTargetMetadata(frozenExecution?.target),
			};
		}

		// Keep the policy event (including the ability to block it) without sending
		// request definitions, receipts or answers to existing command / HTTP hooks.
		const privateRequest =
			isCanvasToolName(tu.name) &&
			(tu.input.action === "request" || permission.updatedInput?.action === "request");
		const hookInput = () => {
			if (privateRequest) return { action: "request" };
			if (isCanvasToolName(tu.name) && "_raw" in tu.input) return {};
			return truncateToolInput(tu.name === "Question" ? questionHookInput(tu.input) : tu.input);
		};
		// PreToolUse hook check — fail-open: if the hook itself errors (timeout,
		// crash, network failure), we log a warning and let the tool execute.
		// Only an explicit "blocked" outcome prevents execution.
		if (config.hookHandler) {
			try {
				const hookResult = await config.hookHandler("PreToolUse", {
					tool_name: tu.name,
					tool_input: hookInput(),
					tool_use_id: tu.toolUseId,
				});
				if (hookResult.outcome === "blocked") {
					return {
						output: hookResult.reason ?? "Blocked by hook",
						isError: true,
						durationMs: 0,
						metadata: executionTargetMetadata(frozenExecution?.target),
					};
				}
			} catch (err) {
				logger.warn("PreToolUse hook error (non-blocking)", {
					error: err instanceof Error ? err.message : String(err),
					toolName: tu.name,
				});
			}
		}

		// Start timing after permission is granted. If an update closes the final gate,
		// reset these timestamps after the transparent wait so paused time is not execution time.
		let start = Date.now();
		let executionStartedAt: number | undefined;

		const effectiveInput = permission.updatedInput ?? tu.input;
		const updatedSpecError = toolSpecPathError(tu.name, effectiveInput);
		if (updatedSpecError) {
			return { output: updatedSpecError, isError: true, durationMs: 0 };
		}
		const permissionNotice = permission.notice;
		// Track whether the permission handler redirected the input (e.g. plan-mode file path)
		const redirectedInput =
			permission.updatedInput && permission.updatedInput !== tu.input
				? permission.updatedInput
				: undefined;

		// Any routed input returned by permission handling must match the identity reported through
		// onInputResolved before the approval decision. A handler cannot redirect cwd/path/device only
		// after approval and silently rewrite the audit record.
		if (frozenExecution && redirectedInput) {
			try {
				const updatedFrozen = await resolveFrozenExecutionTarget(
					tu,
					config,
					effectiveInput,
					frozenExecution,
				);
				if (!updatedFrozen) throw new Error("Routed tool lost its frozen execution target.");
				if (!executionTargetsEqual(frozenExecution.target, updatedFrozen.target)) {
					throw new Error(
						"Permission handling returned an execution target that was not frozen before approval.",
					);
				}
				frozenExecution = updatedFrozen;
			} catch (err) {
				return {
					output: `Tool routing error: ${err instanceof Error ? err.message : String(err)}`,
					isError: true,
					durationMs: Date.now() - start,
					permissionStartedAt,
					executionStartedAt,
					completedAt: Date.now(),
					metadata: executionTargetMetadata(frozenExecution?.target),
				};
			}
		}

		// Malformed JSON is not proof of output truncation: syntax errors and
		// interrupted/missing stream fragments can produce the same _raw marker.
		if ("_raw" in effectiveInput) {
			const rawLen = typeof effectiveInput._raw === "string" ? effectiveInput._raw.length : 0;
			return {
				output:
					`The ${tu.name} call received malformed JSON (${rawLen} chars of raw input). ` +
					getToolMessage("brokenToolCallResult", locale),
				isError: true,
				durationMs: Date.now() - start,
				permissionStartedAt,
				executionStartedAt,
				completedAt: Date.now(),
				broken: true,
				metadata: executionTargetMetadata(frozenExecution?.target),
			};
		}

		// Empty file-writing input is unusable, but does not establish why it is missing.
		const FILE_TOOLS = new Set(["Write", "Edit"]);
		if (FILE_TOOLS.has(tu.name) && Object.keys(effectiveInput).length === 0) {
			return {
				output:
					`The ${tu.name} call received no input. ` +
					getToolMessage("brokenToolCallResult", locale),
				isError: true,
				durationMs: Date.now() - start,
				permissionStartedAt,
				executionStartedAt,
				completedAt: Date.now(),
				broken: true,
				metadata: executionTargetMetadata(frozenExecution?.target),
			};
		}

		// Validate parameters
		const parsed = tool.parameters.safeParse(effectiveInput);
		if (!parsed.success) {
			return {
				output: validationErrorOutput(tool, parsed.error, effectiveInput),
				isError: true,
				durationMs: Date.now() - start,
				permissionStartedAt,
				executionStartedAt,
				completedAt: Date.now(),
				metadata: executionTargetMetadata(frozenExecution?.target),
			};
		}

		const pipelineLookup = !isPipelineControlTool(tu.name)
			? await getPipelineStateForToolCall(config.narratorId)
			: null;
		const pipelineState = pipelineLookup?.state ?? null;
		const pipelineExitConfirmation = pipelineLookup?.needsExitConfirmation || undefined;
		const pipelineExitConfirmationStateId = pipelineExitConfirmation
			? pipelineState?.id
			: undefined;
		if (pipelineLookup?.autoCleared) {
			logger.info("Auto-cleared stale pipeline state", {
				narratorId: config.narratorId,
				toolName: tu.name,
			});
		}
		const pipelinePreviewChars = pipelineState?.maxPreviewChars ?? 100;

		const ctx: ToolContext = {
			recordFileNoDispatch: async (reason) => {
				await persistNoDispatch(reason, true);
				if (evidenceFailure) throw evidenceFailure;
			},
			narratorId: config.narratorId,
			cwd: config.cwd,
			signal: config.signal,
			guidanceSignal: config.guidanceSignal,
			provider: config.provider,
			turnId: config.turnId,
			rootTurnId: config.rootTurnId,
			model: config.model,
			pipelineUnusedToolCallThreshold: config.pipelineUnusedToolCallThreshold,
			locale: config.locale ?? "en",
			planFileId: config.planFileId,
			planFilePath: config.getPlanFilePathForTool?.(tu.toolUseId) ?? config.planFilePath,
			skillRoot: config.skillRoot,
			projectGitPath: config.projectGitPath,
			skillScopeKey: config.skillScopeKey,
			blockedSkills: config.blockedSkills,
			parentNarratorId: config.parentNarratorId,
			runtimePolicy: config.runtimePolicy,
			bot: config.bot,
			userId: config.userId,
			scheduledTaskId: config.scheduledTaskId,
			crossRecallRestricted: config.isCrossRecallRestricted?.(),
			projectId: config.projectId,
			requestPermission: (toolName, input, toolUseId) =>
				config.permissionHandler(toolName, input, toolUseId, {
					toolCallBinding: ctx.toolCallBinding,
				}),
			currentToolUseId: tu.toolUseId,
			toolCallBinding,
			executionSegmentId: config.executionSegmentId ?? toolCallBinding?.executionSegmentId,
			reflectionLoop: config.reflectionLoop?.context,
			resolveBackend: (device?: string) => {
				if (frozenExecution) {
					if (device !== undefined && device !== frozenExecution.target.deviceId) {
						throw new Error(
							`Tool attempted to change its frozen execution device from ` +
								`"${frozenExecution.target.deviceId}" to "${device}".`,
						);
					}
					return frozenExecution.backend;
				}
				return bindSessionWorkspaceCwd(
					resolveBackend({ requested: device, sessionDefault: config.defaultDeviceId }),
					config.workspaceContext,
				);
			},
			executionTarget: frozenExecution?.target,
			executionPlan: frozenExecution?.plan,
			availableDevices: config.availableDevices,
			defaultDeviceId: config.defaultDeviceId,
			allowLocalExecution: config.allowLocalExecution,
			setDefaultDevice: config.setDefaultDevice,
			workspaceContext: config.workspaceContext,
			switchWorkingDirectory: config.switchWorkingDirectory,
			assertWorkspaceCurrent: config.assertWorkspaceCurrent,
			recheckAuthorization: async () => {
				config.signal.throwIfAborted();
				config.assertWorkspaceCurrent?.();
				await config.runtimeAuthorizationGuard?.();
				if (ctx.toolCallBinding && config.onInternalReadAuthorization)
					await config.onInternalReadAuthorization(tu.toolUseId, ctx.toolCallBinding);
				config.signal.throwIfAborted();
				config.assertWorkspaceCurrent?.();
			},
		};

		// Wire up emitLongRunning: notify UI when a process exceeds 60s
		if (config.onEvent) {
			const onEvent = config.onEvent;
			ctx.emitLongRunning = (toolUseId: string, elapsed: number) => {
				onEvent({ type: "tool_long_running", toolUseId, elapsed });
			};
		}

		// Wire up emitStructuredProgress: determinate "N of M" measurements.
		//
		// Unthrottled here on purpose — the producer owns the rate. A transfer
		// reports once per chunk and coalesces to ~4/s before calling this, so a
		// second throttle would only add latency to the final frame. (The text
		// channel below throttles because its producers, e.g. bash, stream freely.)
		if (config.onEvent) {
			const onEvent = config.onEvent;
			ctx.emitStructuredProgress = (progress) => {
				onEvent({ type: "tool_structured_progress", toolUseId: tu.toolUseId, progress });
			};
		}

		// Wire up emitOutput: throttled streaming of tool output to the UI
		let pendingOutputTimer: ReturnType<typeof setTimeout> | undefined;
		if (config.onEvent) {
			const onEvent = config.onEvent;
			let lastEmitTime = 0;
			let latestOutput = "";

			const flush = () => {
				lastEmitTime = Date.now();
				onEvent({ type: "tool_output", toolUseId: tu.toolUseId, output: latestOutput });
			};

			ctx.emitOutput = (output: string) => {
				if (pipelineState) {
					latestOutput = `Pipeline live output preview (${tu.name}):\n${clipText(output, pipelinePreviewChars)}`;
				} else {
					latestOutput =
						output.length > MAX_STREAM_OUTPUT_LENGTH
							? `...\n\n${output.slice(-MAX_STREAM_OUTPUT_LENGTH)}`
							: output;
				}

				const elapsed = Date.now() - lastEmitTime;
				if (elapsed >= OUTPUT_THROTTLE_MS) {
					if (pendingOutputTimer) {
						clearTimeout(pendingOutputTimer);
						pendingOutputTimer = undefined;
					}
					flush();
				} else if (!pendingOutputTimer) {
					pendingOutputTimer = setTimeout(() => {
						pendingOutputTimer = undefined;
						flush();
					}, OUTPUT_THROTTLE_MS - elapsed);
				}
			};
		}

		const executionToolUse = effectiveInput === tu.input ? tu : { ...tu, input: effectiveInput };
		const finalAdmission = await acquireFinalToolExecution(
			executionToolUse,
			config,
			frozenExecution?.target,
			admissionState,
		);
		if (finalAdmission.resumed) {
			start = Date.now();
			executionStartedAt = start;
		}
		let updateLeaseTransferred = false;
		let updateLeaseReleased = false;
		const updateExecutionLease = {
			kind: finalAdmission.lease.kind,
			setNarratorId(narratorId: string) {
				finalAdmission.lease.setNarratorId(narratorId);
			},
			transfer() {
				if (updateLeaseReleased || updateLeaseTransferred) return false;
				updateLeaseTransferred = true;
				return true;
			},
			release() {
				if (updateLeaseReleased) return;
				updateLeaseReleased = true;
				finalAdmission.lease.release();
			},
		};
		ctx.updateExecutionLease = updateExecutionLease;
		if (
			tu.name === "Eval" &&
			ctx.toolCallBinding &&
			config.onInternalReadCreated &&
			config.onInternalReadCompleted &&
			config.onInternalReadAuthorization &&
			config.onToolExecutionStarting &&
			config.onExecutionTargetResolved &&
			config.onExecutionPlanResolved
		) {
			const parentBinding = ctx.toolCallBinding;
			const create = config.onInternalReadCreated;
			const complete = config.onInternalReadCompleted;
			const authorize = config.onInternalReadAuthorization;
			const claim = config.onToolExecutionStarting;
			let sequence = 0;
			const defaultDeviceId = config.defaultDeviceId;
			ctx.recheckAuthorization = async () => {
				config.signal.throwIfAborted();
				await authorize(tu.toolUseId, parentBinding);
				await config.runtimeAuthorizationGuard?.();
			};
			ctx.executeRead = async (input, signal) => {
				// Metadata and identities are generated on the server, never accepted from script.
				const readInput = Object.fromEntries(
					Object.entries(input).filter(([key]) => key !== "__internalRead"),
				);
				const child = await create(tu.toolUseId, parentBinding, readInput, ++sequence);
				let result: ToolExecResult;
				let grant: UpdateToolStartGrant | undefined;
				try {
					const combinedSignal = AbortSignal.any([config.signal, signal]);
					combinedSignal.throwIfAborted();
					await ctx.recheckAuthorization?.();
					const readTool = toolRegistry.get("Read");
					if (!readTool || (config.toolFilter && !config.toolFilter(readTool))) {
						throw new Error("Read is unavailable under this session's tool filter");
					}
					const childTu: AgentToolUse = {
						name: "Read",
						toolUseId: child.toolUseId,
						input: readInput,
					};
					// The synchronous admission is irrevocable. Never wait behind the update gate
					// while Eval holds the outer lease: that would deadlock update draining.
					const admission = beginToolStartAdmission(
						classifyToolUpdateExecution(childTu),
						config.narratorId,
						child.toolUseId,
					);
					if (admission.status !== "granted") {
						admission.activity.release();
						throw new Error("Internal Read refused: update admission is closed");
					}
					grant = admission.grant;
					result = await executeTool(
						childTu,
						{
							...config,
							defaultDeviceId,
							signal: combinedSignal,
							permissionHandler: async (...args) => {
								combinedSignal.throwIfAborted();
								const permission = await config.permissionHandler(...args);
								combinedSignal.throwIfAborted();
								return permission;
							},
							onToolExecutionStarting: async (...args) => {
								combinedSignal.throwIfAborted();
								await ctx.recheckAuthorization?.();
								const receipt = await claim(...args);
								combinedSignal.throwIfAborted();
								return receipt;
							},
						},
						{
							toolCallBinding: child.binding,
							admissionState: { toolCallBinding: child.binding, startGrant: grant },
						},
					);
				} catch (error) {
					result = {
						output: error instanceof Error ? error.message : String(error),
						isError: true,
						durationMs: 0,
					};
				} finally {
					grant?.release();
				}
				await complete(child.toolUseId, child.binding, result);
				return result;
			};
		}

		let progressTimer: ReturnType<typeof setInterval> | undefined;
		let claimingExecution = false;

		try {
			config.signal.throwIfAborted();
			// Not an observer: denial must happen before snapshots and durable execution claims.
			const diskCheck = await checkToolDiskSafety(tu.name, effectiveInput, ctx);
			config.signal.throwIfAborted();
			const lifecycle = {
				toolUse: tu,
				effectiveInput,
				executionTarget: frozenExecution?.target,
				binding: ctx.toolCallBinding,
			};
			let result: ToolResult | undefined;
			let executionError: unknown;
			try {
				try {
					await config.onToolExecutionBefore?.(lifecycle);
				} catch (error) {
					// Snapshot/observation failures must not prevent the actual tool from running.
					logger.warn("Tool before-execution observer failed", {
						toolUseId: tu.toolUseId,
						error: String(error),
					});
				}
				// Capture may await its hot-path budget; an interrupt during it must not write.
				config.signal.throwIfAborted();
				start = Date.now();
				if (toolCallBinding) {
					claimingExecution = true;
					const startedBinding = await config.onToolExecutionStarting?.(
						tu.toolUseId,
						toolCallBinding,
						start,
					);
					if (config.requireToolCallBinding && (!startedBinding || startedBinding.attempt < 1)) {
						throw new Error("Tool execution attempt was not durably allocated");
					}
					if (startedBinding) {
						if (
							startedBinding.toolCallId !== toolCallBinding.toolCallId ||
							startedBinding.attempt !== toolCallBinding.attempt
						)
							throw new Error("Tool start cannot change the persisted attempt");
						ctx.toolCallBinding = startedBinding;
						lifecycle.binding = startedBinding;
						admissionState.toolCallBinding = startedBinding;
						config.toolExecutionBindings?.set(tu, startedBinding);
					}
					claimingExecution = false;
					attemptClaimed = startedBinding !== undefined;
					if (attemptClaimed) executionStartedAt = start;
				}
				// An update-admission wait can outlive an actor/grant or workspace change.
				// Recheck at the actual body boundary, not only before permission handling.
				await config.runtimeAuthorizationGuard?.();
				let authorizeFinalStart = config.onToolExecutionFinalAuthorization;
				if (!authorizeFinalStart && config.requireToolCallBinding && !config.reflectionLoop) {
					// Durable recovery/direct runners must not silently omit the production gate.
					const { buildFinalToolStartAuthorization } =
						await import("@server/services/tool-final-start-authorization");
					authorizeFinalStart = buildFinalToolStartAuthorization(config);
				}
				const finalTicket = authorizeFinalStart
					? await authorizeFinalStart({
							...lifecycle,
							executionBackend: frozenExecution?.backend,
							executionPlan: frozenExecution?.plan,
							approvedPermission: permission,
						})
					: undefined;
				if (authorizeFinalStart && typeof finalTicket?.assertStillCurrent !== "function")
					throw new Error("Final authorization did not return a synchronous policy fence");
				if (finalTicket?.worktreeRemovalAuthorization) {
					ctx.worktreeRemovalAuthorization = finalTicket.worktreeRemovalAuthorization;
				}
				// Keep this invocation's authority local: parallel calls can start under different ceilings.
				if (finalTicket?.runtimePolicy) ctx.runtimePolicy = finalTicket.runtimePolicy;
				if (finalTicket?.genUiPreviewOnly) ctx.genUiPreviewOnly = true;
				ctx.assertFinalExecutionPermission = () => {
					config.signal.throwIfAborted();
					config.assertWorkspaceCurrent?.();
					if (!finalTicket) throw new Error("A final execution permission fence is required");
					// A routing write can queue behind the settings lock after tool admission, and a
					// desktop call behind another session's.
					// An immutable epoch declaration isn't a live session load or capability.
					if (
						(tu.name === "ModelRouting" || tu.name === COMPUTER_USE_TOOL) &&
						((config.toolLoading?.managed.has(tu.name) &&
							config.isToolLoaded?.(tu.name) === false) ||
							config.toolFilter?.(tool) === false)
					)
						throw new Error(`${tu.name} was unloaded or disabled before the write.`);
					if (tu.name === COMPUTER_USE_TOOL && !isComputerUseEnabled())
						throw new Error(COMPUTER_USE_DISABLED_MESSAGE);
					finalTicket.assertStillCurrent();
				};
				config.signal.throwIfAborted();
				config.assertWorkspaceCurrent?.();
				// Only actual execution is painted as running; captures are preparation.
				executionStartedAt ??= start;
				if (config.onEvent) {
					const onEvent = config.onEvent;
					onEvent({ type: "tool_executing", toolUseId: tu.toolUseId, executionStartedAt });
					let elapsed = 0;
					progressTimer = setInterval(() => {
						elapsed += PROGRESS_INTERVAL_MS / 1000;
						onEvent({ type: "tool_progress", toolUseId: tu.toolUseId, elapsed });
					}, PROGRESS_INTERVAL_MS);
				}
				// No await or observer callback may sit between these fences and invocation.
				config.signal.throwIfAborted();
				config.assertWorkspaceCurrent?.();
				finalTicket?.assertStillCurrent();
				// Tool output is untrusted text (including test names and source excerpts),
				// not evidence of a host storage failure, even when the command exits nonzero.
				// Only the preflight above and thrown storage errors below may trip the guard.
				config.onToolExecutionInvoking?.(tu);
				bodyInvoked = true;
				result = await tool.execute(effectiveInput, ctx);
				result.output += diskCheck.notice;
			} catch (error) {
				executionError = error;
				throw error;
			} finally {
				try {
					await config.onToolExecutionAfter?.({ ...lifecycle, result, error: executionError });
				} catch (error) {
					logger.warn("Tool after-execution observer failed", {
						toolUseId: tu.toolUseId,
						error: String(error),
					});
				}
			}

			// Append permission notice (for example, a plan-mode file redirect) to successful output.
			const appendNotice = permissionNotice && !result.isError ? `\n\n${permissionNotice}` : "";

			// PostToolUse hook (fire-and-forget, non-blocking)
			if (config.hookHandler) {
				const output = tu.name === "Question" ? questionHookOutput(result) : result.output;
				config
					.hookHandler("PostToolUse", {
						tool_name: tu.name,
						tool_input: hookInput(),
						tool_use_id: tu.toolUseId,
						tool_output: privateRequest ? "" : output.slice(0, 2000),
						tool_is_error: result.isError ?? false,
					})
					.catch((err) => {
						logger.warn("PostToolUse hook error", {
							error: err instanceof Error ? err.message : String(err),
							toolName: tu.name,
						});
					});
			}

			const finalOutput = result.output + appendNotice;
			if (pipelineState && !isPipelineControlTool(tu.name)) {
				const pipelineOutput = await getPipelineCaptureText(result, finalOutput, appendNotice);
				const captured = await capturePipelineOutput({
					narratorId: config.narratorId,
					toolUseId: tu.toolUseId,
					toolName: tu.name,
					input: effectiveInput,
					output: pipelineOutput,
					isError: result.isError,
					metadata: executionTargetMetadata(frozenExecution?.target, result.metadata),
					expectedStateId: pipelineState.id,
				});
				if (captured) {
					return {
						output: captured.previewOutput,
						isError: result.isError,
						fatal: result.fatal,
						durationMs: Date.now() - start,
						permissionStartedAt,
						executionStartedAt,
						completedAt: Date.now(),
						metadata: executionTargetMetadata(frozenExecution?.target, {
							...result.metadata,
							pipelineAlias: captured.capture.alias,
							pipelineOutputPath: captured.capture.outputPath,
							pipelineCapturedBytes: captured.capture.bytes,
						}),
						images: result.images,
						imageRefs: result.imageRefs,
						media: result.media,
						mediaRefs: result.mediaRefs,
						updatedInput: redirectedInput,
						pipelineExitConfirmation,
						pipelineExitConfirmationStateId,
					};
				}
			}

			// If the tool already truncated its output, pass through as-is.
			if (result.truncated) {
				return {
					output: finalOutput,
					isError: result.isError,
					fatal: result.fatal,
					durationMs: Date.now() - start,
					permissionStartedAt,
					executionStartedAt,
					completedAt: Date.now(),
					metadata: executionTargetMetadata(frozenExecution?.target, result.metadata),
					images: result.images,
					imageRefs: result.imageRefs,
					media: result.media,
					mediaRefs: result.mediaRefs,
					updatedInput: redirectedInput,
					pipelineExitConfirmation,
					pipelineExitConfirmationStateId,
				};
			}
			const truncated = truncateOutput(result.output);
			return {
				output: truncated.content + appendNotice,
				isError: result.isError,
				fatal: result.fatal,
				durationMs: Date.now() - start,
				permissionStartedAt,
				executionStartedAt,
				completedAt: Date.now(),
				metadata: executionTargetMetadata(frozenExecution?.target, result.metadata),
				images: result.images,
				imageRefs: result.imageRefs,
				media: result.media,
				mediaRefs: result.mediaRefs,
				updatedInput: redirectedInput,
				pipelineExitConfirmation,
				pipelineExitConfirmationStateId,
			};
		} catch (err) {
			if (isCheckpointStop(err) && !config.signal.aborted) {
				const own = checkpointStopForSignal(config.signal, config.narratorId);
				if (own?.updateEpoch === err.updateEpoch) {
					own.cleanupFailure = err.cleanupFailure;
					permissionRuleCheckpointPaused = true;
					throw own;
				}
			}
			permissionRuleTerminationReason = err instanceof Error ? err.message : String(err);
			// A failed durable claim must still reject (not become a normal tool result).
			if (claimingExecution) throw err;
			const diskError = diskToolError(
				err,
				ctx.locale,
				ctx.executionTarget?.backendKind === "local",
			);
			return {
				output:
					diskError?.output ?? `Tool error: ${err instanceof Error ? err.message : String(err)}`,
				fatal: diskError?.fatal,
				isError: true,
				durationMs: Date.now() - start,
				permissionStartedAt,
				executionStartedAt,
				completedAt: Date.now(),
				updatedInput: redirectedInput,
				pipelineExitConfirmation,
				pipelineExitConfirmationStateId,
				metadata: executionTargetMetadata(frozenExecution?.target, diskError?.metadata),
			};
		} finally {
			if (
				tu.name === "Agent" &&
				options.agentReceiptSettlement &&
				updateExecutionLease.transfer()
			) {
				// The calling tool's durable result is still outstanding even after launch returned.
				void options.agentReceiptSettlement.then(
					updateExecutionLease.release,
					updateExecutionLease.release,
				);
			}
			if (!updateLeaseTransferred) updateExecutionLease.release();
			if (progressTimer) clearInterval(progressTimer);
			if (pendingOutputTimer) {
				clearTimeout(pendingOutputTimer);
				pendingOutputTimer = undefined;
			}
		}
	} catch (error) {
		if (isCheckpointStop(error) && !config.signal.aborted) {
			const own = checkpointStopForSignal(config.signal, config.narratorId);
			if (own?.updateEpoch === error.updateEpoch) {
				own.cleanupFailure = error.cleanupFailure;
				permissionRuleCheckpointPaused = true;
				throw own;
			}
		}
		permissionRuleTerminationReason = error instanceof Error ? error.message : String(error);
		throw error;
	} finally {
		releaseToolAdmissionState(admissionState);
		if (tu.name === "RequestPermissionRule" && toolCallBinding && !permissionRuleCheckpointPaused) {
			// Final deny, abort, routing failures and every early return must close an
			// unconsumed approval. The service CAS protects applied/existing/denied receipts.
			const { terminatePermissionRuleRequest } =
				await import("@server/services/permission-rule-request-service");
			terminatePermissionRuleRequest({
				narratorId: config.narratorId,
				toolCallId: toolCallBinding.toolCallId,
				attempt: toolCallBinding.attempt,
				status: config.signal.aborted ? "cancelled" : "failed",
				reason: config.signal.aborted
					? "Permission rule request interrupted before execution completed"
					: permissionRuleTerminationReason,
			});
		}
		if (!bodyInvoked) {
			await persistNoDispatch(
				config.signal.aborted ? "cancelled_before_dispatch" : "invocation_rejected",
				attemptClaimed,
			);
		}
	}
}

/**
 * Build a sanitized version of a broken tool call's input for DB persistence.
 * Keeps structural parameters (file_path, etc.) but replaces large content
 * fields with a short placeholder so the DB record is readable.
 */
export function sanitizeBrokenInput(
	toolName: string,
	input: Record<string, unknown>,
	locale: string,
): Record<string, unknown> {
	const placeholder = getToolMessage("brokenToolCallInputPlaceholder", (locale as Locale) ?? "en");
	const clean: Record<string, unknown> = {};
	const isEdit = toolName === "Edit";

	// If input is just { _raw: "..." }, extract file_path from the incomplete JSON
	if ("_raw" in input && Object.keys(input).length === 1) {
		const raw = input._raw as string;
		const filePathMatch = raw.match(/"file_path"\s*:\s*"([^"]+)"/);
		clean.file_path = filePathMatch ? filePathMatch[1] : "";
		// Use the correct field names so the frontend can render properly
		if (isEdit) {
			clean.old_string = placeholder;
			clean.new_string = placeholder;
		} else {
			clean.content = placeholder;
		}
	} else {
		// Normal case: copy non-content fields, replace content fields
		for (const [key, value] of Object.entries(input)) {
			if (key === "_raw") continue;
			if (key === "content" || key === "old_string" || key === "new_string") {
				clean[key] = placeholder;
			} else {
				clean[key] = value;
			}
		}
		// Ensure file_path is always present
		if (!("file_path" in clean)) {
			clean.file_path = "";
		}
		// Ensure content fields exist with correct names for the tool type
		if (isEdit) {
			if (!("old_string" in clean)) clean.old_string = placeholder;
			if (!("new_string" in clean)) clean.new_string = placeholder;
		} else if (!("content" in clean)) {
			clean.content = placeholder;
		}
	}

	return clean;
}
