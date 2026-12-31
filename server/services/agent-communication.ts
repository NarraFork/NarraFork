import { NotFoundError } from "@server/lib/errors";
import { logger } from "@server/lib/logger";
import { getSubagentType } from "@server/lib/narrator-utils";
import type { Locale } from "@server/lib/prompt-i18n";
import { controllerOf, executionPrincipalOf, teamRootOf } from "@server/lib/runtime-source";
import {
	givenSendText,
	isParentSelector,
	type SendDeliveryTarget,
} from "@shared/communication-tool";
import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { narratorBufferedMessages } from "../db/schema";
import type { ToolCallBinding } from "../lib/agent/types";
import { createAgentMessageDelivery } from "./agent-message-delivery";
import { assignedTaskSender, openStopRequest } from "./agent-message-task-view";
import {
	blockingStopReason,
	enqueueInboxAgent,
	type ResumableStopReason,
	wakeInboxAfterInterruptedRun,
	wakeInboxIfEligible,
} from "./agent-runtime/inbox";
import { MAILBOX_LIMITS } from "./agent-runtime/limits";
import { TaskAlreadyResolved } from "./agent-runtime/mailbox-shared";
import type { MessageTaskAction } from "./agent-runtime/mailbox-types";
import { getExecutionOwner, getRunControl } from "./agent-runtime/ownership";
import type { PublicationRun } from "./agent-runtime/publication";
import { controlRun } from "./agent-runtime/run";
import { clearStepsAfterReceipt } from "./agent-steps";
import { backgroundTaskService } from "./background-task-service";
import {
	assertArchivedCommunicationTargetVisible,
	assertCommunicationReadAuthorized,
	assertCommunicationSendAuthorized,
	listCommunicationTargets,
} from "./narrator-communication";
import { authorizeAgentControl } from "./narrator-control";
import { narratorService } from "./narrator-service";
import { scheduledRunOf, settleScheduledRun } from "./scheduled-task-runs";
import {
	findSubagentIdsBySelector,
	getPersistedSubagentAliases,
	resolveTaskAlias,
	subagentMatchesSelector,
} from "./subagent-alias";
import { agentLabelFromNarrator, shortAgentId } from "./subagent-label";
import {
	applySubagentModelSwitch,
	planSubagentModelSwitch,
	type SubagentModelSwitchPlan,
} from "./subagent-model-switch";

type Narrator = Awaited<ReturnType<typeof narratorService.getById>>;

export interface ResolveTargetsInput {
	callerNarratorId: string;
	id?: string;
	ids?: string[];
	name?: string;
	names?: string[];
	/**
	 * When no addressable member matches, also accept one archived member.
	 * Send, Await and Watch leave this unset.
	 */
	includeArchived?: boolean;
	/**
	 * ContextAsk and TeamStatus file changes. Exact id finds an archived member.
	 * A name that matches both a live member and an archived one is ambiguous.
	 */
	historical?: boolean;
	/**
	 * Unarchive. Only archived members match. An ambiguous historical name throws.
	 */
	archivedOnly?: boolean;
	/**
	 * Resolve names in this team only. Lifecycle passes the caller's own id
	 * (its children). TeamStatus file reports pass the reporting team's root.
	 */
	teamId?: string;
}

export interface SendSubagentInput extends ResolveTargetsInput {
	toolCallBinding?: ToolCallBinding;
	/** Navigation only; reserved IDs must be checked for actual existence before opening. */
	onDeliveryResolved?: (target: SendDeliveryTarget & { deliveryMessageId: string }) => void;
	onTargetsResolved?: (count: number) => void;
	task?: string;
	resolve?: string;
	message: string;
	/** Display intent only; false messages remain readable by the user. Defaults to false for Send. */
	showToUser?: boolean;
	doInterrupt?: boolean;
	/** Older callers explicitly requested a restart; newly accepted Send wakes an eligible child. */
	resume?: boolean;
	/** Switch each direct child's model for a newly accepted Send (`"parent"` follows the delegator). */
	model?: string;
	toolUseId: string;
	signal: AbortSignal;
	locale: string;
	/** Current caller principal for the existing controller-only actions, not recipient identity. */
	userId?: string | null;
}

export interface AwaitAgentInput {
	callerNarratorId: string;
	id: string;
	/** Execution principal of the caller's run; the ceiling is resolved for it. */
	userId?: string | null;
	timeoutMs?: number;
	signal: AbortSignal;
	/** Read the current run without registering a waiter. Used by Watch admission. */
	snapshotOnly?: boolean;
	/**
	 * Optional reschedulable-timeout signal (from the Await tool). When it fires
	 * the wait ends with a "timeout" status rather than "aborted", so the UI can
	 * distinguish a deadline from a real parent interrupt. Extending the timeout
	 * mid-wait replaces the timer behind this signal.
	 */
	timeoutSignal?: AbortSignal;
	/**
	 * Invoked as soon as the target selector resolves to a real subagent narrator
	 * id — BEFORE the (potentially very long) wait begins.
	 *
	 * Exists so the UI can offer "open session" during the wait: the tool's own
	 * metadata carries this id only in its RETURN value, which for a 30-minute wait
	 * is 30 minutes too late. Must never throw and must never block; the caller
	 * treats it as fire-and-forget notification.
	 *
	 * `title` carries the narrator's current display name when the resolver already
	 * holds the row (the common case), so the running card can headline the session
	 * name rather than the slug. Null when the resolver never loaded it.
	 */
	onTargetResolved?: (subagentNarratorId: string, title?: string | null) => void;
}

export interface AwaitAgentResult {
	id: string;
	/**
	 * Human/model-facing label for `id` (alias → title slug → short id). The
	 * formatted text uses this; `id` stays the real narrator id so the tool layer
	 * can hand the frontend something it can navigate to.
	 */
	label: string;
	/**
	 * The subagent session's current title (the Agent call's `title`, or a
	 * generated title) when the producing path already had the narrator row in
	 * hand. Null when it did not — the frontend falls back to `label`.
	 */
	title?: string | null;
	status: string;
	output: string;
	formatted: string;
	terminalResultReceived?: boolean;
	publicationRun?: PublicationRun;
	sourceResultRef?: string;
}

export interface SendTargetResult extends SendDeliveryTarget {
	/** Exact receiving row, reserved while queued; not a delivery-status assertion. */
	deliveryMessageId?: string;
	/** Real narrator id, so the frontend can open the target's session. */
	id: string;
	/** Readable label (alias → title slug → short id) shown to the model. */
	label?: string;
	title?: string | null;
	status:
		"queued" | "started" | "completed" | "failed" | "timeout" | "aborted" | "cancelled" | "blocked";
	/** Stable original receiving message ID even when the message ref is later edited. */
	taskId?: string;
	receiptMessageId?: string;
	/** `blocked` only: why the queued message cannot start the target by itself. */
	blockedReason?: ResumableStopReason;
	/** Model reference stored for the target by this Send's `model` switch. */
	model?: string;
	resumed?: boolean;
	interrupted?: boolean;
	error?: string;
}

export interface SendSubagentResult {
	output: string;
	targets: SendTargetResult[];
	/** A receipt went to a scheduled task (its name) and to no session. */
	scheduledTask?: string;
}

/** Stable coordinates survive COW and can be recovered by reserved address. */
function stableSendCoordinates(
	id: string,
	messageId?: string,
	delivery?: Pick<
		import("./agent-message-delivery").AgentMessageDelivery,
		"deliveryId" | "recipientRefId" | "revision"
	>,
): Partial<SendDeliveryTarget> {
	if (delivery?.deliveryId)
		return {
			deliveryId: delivery.deliveryId,
			recipientRefId: delivery.recipientRefId,
			revision: delivery.revision,
		};
	if (!messageId) return {};
	const row = db
		.select({
			deliveryId: narratorBufferedMessages.deliveryId,
			recipientRefId: narratorBufferedMessages.recipientRefId,
			revision: narratorBufferedMessages.contentRevision,
			receiptDisposition: narratorBufferedMessages.receiptDisposition,
		})
		.from(narratorBufferedMessages)
		.where(
			and(
				eq(narratorBufferedMessages.narratorId, id),
				eq(narratorBufferedMessages.recipientMessageId, messageId),
			),
		)
		.limit(1)
		.get();
	if (!row?.deliveryId) return {};
	return {
		deliveryId: row.deliveryId,
		recipientRefId: row.recipientRefId ?? undefined,
		revision: row.revision,
		receiptDisposition: row.receiptDisposition,
	};
}
function notifyDeliveryResolved(
	input: SendSubagentInput,
	id: string,
	deliveryMessageId: string,
	title?: string | null,
	delivery?: import("./agent-message-delivery").AgentMessageDelivery,
): void {
	try {
		input.onDeliveryResolved?.({
			id,
			deliveryMessageId,
			...stableSendCoordinates(id, deliveryMessageId, delivery),
			...(title !== undefined ? { title } : {}),
		});
	} catch (error) {
		logger.warn("Send delivery navigation notification failed", { error: String(error) });
	}
}

function uniqueStrings(values: Array<string | undefined>): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		const trimmed = value?.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

function getSelectors(input: ResolveTargetsInput): string[] {
	return uniqueStrings([input.id, ...(input.ids ?? []), input.name, ...(input.names ?? [])]);
}

/**
 * Legacy team scope for observation/selector APIs, not ordinary Send reachability.
 * A narrator reaches the team it belongs to (`teamParentId`: its
 * controller, or itself when nobody controls it) and the team it leads (its own children).
 * For a primary the two are the same team. A first-level subagent therefore reaches its
 * parent, its siblings and its own helpers; a helper reaches its parent and siblings.
 * Nothing reaches across trees or skips a level (a primary does not message its
 * grandchildren: they take direction from the subagent that launched them).
 */
interface CommunicationScope {
	caller: Narrator;
	teamParentId: string;
	callerIsSubagent: boolean;
	/** Await only: restrict targets to the caller's own children. */
	ownChildrenOnly?: boolean;
	/** This call resolves in one team, not every team the caller can reach. */
	teamId?: string;
}

async function getCommunicationScope(
	callerNarratorId: string,
	signal?: AbortSignal,
): Promise<CommunicationScope> {
	const caller = await narratorService.getById(callerNarratorId, undefined, { signal });
	const teamParentId = teamRootOf(caller);
	return { caller, teamParentId, callerIsSubagent: teamParentId !== caller.id };
}

/** Teams a selector is resolved in: the caller's own team, then the one it leads. */
function reachableTeamIds(scope: CommunicationScope): string[] {
	if (scope.teamId) return [scope.teamId];
	if (scope.ownChildrenOnly) return [scope.caller.id];
	return scope.teamParentId === scope.caller.id
		? [scope.caller.id]
		: [scope.teamParentId, scope.caller.id];
}

/** Display parenthood only for the explicit controller, never a peer or result recipient. */
function isOwnChild(target: Narrator, scope: CommunicationScope): boolean {
	return target.id !== scope.caller.id && controllerOf(target)?.narratorId === scope.caller.id;
}

function assertTargetAllowed(target: Narrator, scope: CommunicationScope) {
	// These messages reach the model, so they name the target the same readable
	// way every other Send/Await outlet does.
	const root = teamRootOf(target);
	const label = agentLabelFromNarrator(target, root);
	if (root === target.id) {
		throw new Error(`${label} is not a subagent`);
	}
	if (!reachableTeamIds(scope).includes(root)) {
		throw new Error(
			scope.ownChildrenOnly
				? `${label} is not a subagent this narrator launched`
				: `${label} does not belong to this narrator's subagent team`,
		);
	}
	if (scope.callerIsSubagent && target.id === scope.caller.id) {
		throw new Error("Subagents cannot target themselves");
	}
}

async function resolveAliasCandidate(selector: string, scope: CommunicationScope) {
	for (const ownerId of [...new Set([scope.caller.id, ...reachableTeamIds(scope)])]) {
		const inMemory = resolveTaskAlias(ownerId, selector);
		if (inMemory !== selector) return inMemory;
		const task = await backgroundTaskService.getByAlias(selector, ownerId);
		if (task?.subagentNarratorId) return task.subagentNarratorId;
		if (task?.type === "agent") return task.id;
	}
	return selector;
}

function ambiguousTargetError(
	selector: string,
	candidates: Array<{ id: string; title?: string | null; traits?: unknown }>,
	scope: CommunicationScope,
): Error {
	const lines = candidates
		.map(
			(c) =>
				`- ${agentLabelFromNarrator(c, scope.teamParentId)} | ${c.title ?? "(untitled)"} ` +
				`(id: ${shortAgentId(c.id)})`,
		)
		.join("\n");
	return new Error(`Ambiguous subagent target "${selector}". Candidates:\n${lines}`);
}

function matchesExactAliasOrId(
	candidate: { id: string; traits?: unknown },
	selector: string,
): boolean {
	const normalized = selector.trim();
	return (
		candidate.id === normalized ||
		getPersistedSubagentAliases(candidate.traits).includes(normalized)
	);
}

async function findArchivedMatches(
	selector: string,
	scope: CommunicationScope,
): Promise<Narrator[]> {
	const ids = new Set<string>();
	for (const teamId of reachableTeamIds(scope)) {
		for (const id of await findSubagentIdsBySelector(teamId, selector, {
			membership: "archived",
		}))
			ids.add(id);
	}
	const matches: Narrator[] = [];
	for (const id of ids) {
		if (scope.callerIsSubagent && id === scope.caller.id) continue;
		const row = await narratorService.getById(id).catch(() => null);
		if (row?.status === "archived") matches.push(row);
	}
	return matches;
}

async function resolveArchivedTarget(
	selector: string,
	scope: CommunicationScope,
): Promise<Narrator | undefined> {
	const matches = await findArchivedMatches(selector, scope);
	if (matches.length === 0) return;
	if (matches.length > 1) throw ambiguousTargetError(selector, matches, scope);
	assertTargetAllowed(matches[0], scope);
	return matches[0];
}

async function addressableMatches(selector: string, scope: CommunicationScope) {
	const siblings: Awaited<ReturnType<typeof narratorService.listTeamMembers>> = [];
	for (const teamId of reachableTeamIds(scope))
		siblings.push(...(await narratorService.listTeamMembers(teamId)));
	return siblings.filter((s) => {
		if (scope.callerIsSubagent && s.id === scope.caller.id) return false;
		return subagentMatchesSelector(s, selector);
	});
}

async function resolveHistoricalTarget(
	selector: string,
	scope: CommunicationScope,
): Promise<Narrator> {
	const trimmed = selector.trim();
	const byId = await narratorService.getById(trimmed).catch(() => null);
	if (byId?.id === trimmed) {
		const root = teamRootOf(byId);
		// A foreign id is the same answer as a missing one. Naming the session
		// would tell the caller that the id exists and what it is called.
		if (root === byId.id || !reachableTeamIds(scope).includes(root)) {
			throw new Error(`No accessible subagent found for "${selector}"`);
		}
		if (scope.callerIsSubagent && byId.id === scope.caller.id) {
			throw new Error("Subagents cannot target themselves");
		}
		return byId;
	}
	const live = await addressableMatches(selector, scope);
	const archived = await findArchivedMatches(selector, scope);
	if (live.length === 1 && archived.length === 0) {
		const target = await narratorService.getById(live[0].id);
		assertTargetAllowed(target, scope);
		return target;
	}
	if (live.length === 0 && archived.length === 1) {
		assertTargetAllowed(archived[0], scope);
		return archived[0];
	}
	if (live.length + archived.length === 0) {
		throw new Error(`No accessible subagent found for "${selector}"`);
	}
	throw ambiguousTargetError(selector, [...live, ...archived], scope);
}

async function resolveOneTarget(
	selector: string,
	scope: CommunicationScope,
	options: { includeArchived?: boolean; historical?: boolean; archivedOnly?: boolean } = {},
): Promise<Narrator> {
	if (options.historical) return resolveHistoricalTarget(selector, scope);
	if (options.archivedOnly) {
		const archived = await resolveArchivedTarget(selector, scope);
		if (!archived) throw new Error(`No accessible subagent found for "${selector}"`);
		return archived;
	}

	const aliasCandidate = await resolveAliasCandidate(selector, scope);
	const direct = await narratorService.getById(aliasCandidate).catch(() => null);
	// A task row keeps the alias printed at launch. After a restore gives that
	// agent a suffix, the row must not hide the member who still holds the name.
	// An in-memory registry entry is the current claim and still wins.
	if (direct && direct.status !== "archived") {
		const normalized = selector.trim();
		const redirected = aliasCandidate !== normalized;
		const remembered = [scope.caller.id, ...reachableTeamIds(scope)].some((ownerId) => {
			const hit = resolveTaskAlias(ownerId, normalized);
			return hit !== normalized && hit === direct.id;
		});
		const stillOwns =
			!redirected ||
			direct.id === normalized ||
			remembered ||
			getPersistedSubagentAliases(direct.traits).includes(normalized);
		if (stillOwns) {
			assertTargetAllowed(direct, scope);
			return direct;
		}
	}

	let candidates = await addressableMatches(selector, scope);

	if (candidates.length === 0) {
		if (options.includeArchived) {
			const archived = await resolveArchivedTarget(selector, scope);
			if (archived) return archived;
		}
		throw new Error(`No accessible subagent found for "${selector}"`);
	}
	if (candidates.length > 1) {
		const exact = candidates.filter((candidate) => matchesExactAliasOrId(candidate, selector));
		if (exact.length === 1) candidates = exact;
	}
	if (candidates.length > 1) {
		// Lead with the label so the model's next attempt can disambiguate with an
		// alias instead of copying a nanoid back.
		throw ambiguousTargetError(selector, candidates, scope);
	}

	const target = await narratorService.getById(candidates[0].id);
	assertTargetAllowed(target, scope);
	return target;
}

async function resolveRootPrimaryAncestor(caller: Narrator): Promise<Narrator | null> {
	const seen = new Set<string>([caller.id]);
	let current: Narrator | null = caller;
	let ancestor: Narrator | null = null;
	for (let depth = 0; depth < 8 && current; depth++) {
		const nextId: string | null =
			controllerOf(current)?.narratorId ??
			(current.type === "subagent" ? current.parentNarratorId : null);
		if (!nextId || seen.has(nextId)) break;
		seen.add(nextId);
		const parent: Narrator | null = await narratorService.getById(nextId).catch(() => null);
		if (!parent) break;
		ancestor = parent;
		current = parent;
	}
	return ancestor;
}

function parentMatchesSelector(parent: Narrator, selector: string): boolean {
	const trimmed = selector.trim();
	if (!trimmed) return false;
	const lower = trimmed.toLowerCase();
	if ((parent.title ?? "").trim().toLowerCase() === lower) return true;
	if (trimmed.length >= 4 && parent.id.startsWith(trimmed)) return true;
	return false;
}

/** Upper bound on per-candidate read checks while resolving one ContextBrief name. */
const CONTEXT_BRIEF_MAX_CANDIDATE_CHECKS = 32;

/**
 * Resolve one read-only target session for ContextBrief.
 * Supports:
 * - parent/main selectors (`parent`, `main`, `@parent`, `@main`) for subagents
 * - direct children, siblings, own helpers, and delegation ancestors (including archived)
 * - explicit communication-graph peers
 * Every resolved target, whichever path found it, must pass
 * {@link assertCommunicationReadAuthorized} for the caller: the same communication
 * forest/peer reachability, ACL and policy ceiling a Send is held to, with read on the
 * target instead of write. A split subtree therefore cannot brief its former parent or
 * ancestors. Self-targeting is always rejected, and every unauthorized target returns
 * the same generic error as a missing one, without its title.
 */
export async function resolveContextBriefTarget(input: {
	callerNarratorId: string;
	id: string;
}): Promise<Narrator> {
	const selector = input.id.trim();
	if (!selector) {
		throw new Error("A target session id or name is required");
	}
	const scope = await getCommunicationScope(input.callerNarratorId);
	const notFound = () => new Error(`No accessible session found for "${selector}"`);
	const isReadable = (targetId: string): Promise<boolean> =>
		assertCommunicationReadAuthorized(scope.caller.id, targetId, true).then(
			() => true,
			() => false,
		);
	const authorized = async (target: Narrator | null): Promise<Narrator> => {
		// A foreign id is the same answer as a missing one. Naming the session
		// would tell the caller that the id exists and what it is called.
		if (!target || !(await isReadable(target.id))) throw notFound();
		return target;
	};

	if (isParentSelector(selector)) {
		const normalized = selector.toLowerCase();
		const wantsMain = normalized === "main" || normalized === "@main";
		const directParentId = scope.callerIsSubagent
			? scope.teamParentId
			: scope.caller.type === "subagent"
				? scope.caller.parentNarratorId
				: null;
		if (!directParentId) {
			throw new Error("This narrator has no parent session to brief");
		}
		if (wantsMain) {
			const rootAncestor = await resolveRootPrimaryAncestor(scope.caller);
			if (rootAncestor) return authorized(rootAncestor);
		}
		return authorized(await narratorService.getById(directParentId).catch(() => null));
	}

	const byId = await narratorService.getById(selector).catch(() => null);
	if (byId?.id === selector) {
		if (byId.id === scope.caller.id) {
			throw new Error("Narrators cannot brief their own context");
		}
		return authorized(byId);
	}

	const live = await addressableMatches(selector, scope);
	const archived = await findArchivedMatches(selector, scope);
	const candidates = new Map<string, { id: string; title?: string | null; traits?: unknown }>();
	for (const item of [...live, ...archived]) {
		if (!candidates.has(item.id)) candidates.set(item.id, item);
	}
	if (scope.callerIsSubagent && !candidates.has(scope.teamParentId)) {
		const parent = await narratorService.getById(scope.teamParentId).catch(() => null);
		if (parent && parentMatchesSelector(parent, selector)) {
			candidates.set(parent.id, parent);
		}
	}
	if (candidates.size > CONTEXT_BRIEF_MAX_CANDIDATE_CHECKS) {
		throw new Error(`Too many sessions match "${selector}"; use an exact session id or alias`);
	}
	// Only readable candidates count, so neither the match count nor an ambiguity
	// listing reveals a session the caller may not read.
	const readable: Array<{ id: string; title?: string | null; traits?: unknown }> = [];
	for (const candidate of candidates.values()) {
		if (await isReadable(candidate.id)) readable.push(candidate);
	}
	if (readable.length === 1) {
		return authorized(await narratorService.getById(readable[0].id).catch(() => null));
	}
	if (readable.length === 0) throw notFound();
	throw ambiguousTargetError(selector, readable, scope);
}

export async function resolveSubagentTargets(input: ResolveTargetsInput): Promise<Narrator[]> {
	const selectors = getSelectors(input);
	if (selectors.length === 0) {
		throw new Error("At least one target id/name is required");
	}

	const scope = await getCommunicationScope(input.callerNarratorId);
	if (input.teamId) scope.teamId = input.teamId;
	const resolved: Narrator[] = [];
	const seen = new Set<string>();
	for (const selector of selectors) {
		const target = await resolveOneTarget(selector, scope, {
			includeArchived: input.includeArchived,
			historical: input.historical,
			archivedOnly: input.archivedOnly,
		});
		if (seen.has(target.id)) continue;
		seen.add(target.id);
		resolved.push(target);
	}
	return resolved;
}

/**
 * Archive names the addressable owner. Unarchive names the archived candidate.
 * An exact narrator id wins either way. An ambiguous name throws.
 * Names resolve among the caller's own children, not a sibling team that
 * happens to reuse the alias.
 */
export async function resolveAgentLifecycleTarget(
	callerNarratorId: string,
	selector: string,
	action: "archive" | "unarchive" | "update",
): Promise<string> {
	const trimmed = selector.trim();
	const byId = await narratorService.getById(trimmed).catch(() => null);
	if (byId?.id === trimmed) return byId.id;
	const targets = await resolveSubagentTargets({
		callerNarratorId,
		id: trimmed,
		archivedOnly: action === "unarchive",
		teamId: callerNarratorId,
	});
	return targets[0].id;
}

/** Retired agent-observation entrypoints never resolve a target or load its session. */
const AGENT_OBSERVATION_RETIRED =
	"Agent observation is no longer available. Results must be sent explicitly.";

export async function awaitAgentResultDetailed(_opts: AwaitAgentInput): Promise<AwaitAgentResult> {
	throw new Error(AGENT_OBSERVATION_RETIRED);
}

export async function waitForSubagentResult(_opts: {
	subagentId: string;
	recipientId: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	expectedRunId?: string;
	watchOwnerNarratorId?: string;
}): Promise<
	Pick<AwaitAgentResult, "status" | "output" | "terminalResultReceived" | "publicationRun">
> {
	throw new Error(AGENT_OBSERVATION_RETIRED);
}

export { isParentSelector };

/** Subagent type label for a caller narrator (explore/plan/general/...). */
function callerSubagentType(caller: Narrator): string {
	return getSubagentType(caller.variant) ?? "subagent";
}

/** A communication relation does not imply a delegation or control relationship. */
function withSenderPrefix(
	caller: Narrator,
	asParent: boolean,
	message: string,
	locale: Locale,
): string {
	const isZh = locale === "zh-CN";
	const name = JSON.stringify(caller.title?.trim() || agentLabelFromNarrator(caller));
	const label = asParent
		? isZh
			? "[来自父叙述者的消息]"
			: "[Message from the parent narrator]"
		: isZh
			? `[来自会话 ${name} 的消息（id: ${caller.id}）]`
			: `[Message from session ${name} (id: ${caller.id})]`;
	return `${label}\n${message}`;
}

/** Send's parent alias names the original delegator, not a current result recipient. */
function sendParentId(scope: CommunicationScope): string | null {
	return scope.caller.type === "subagent" ? scope.caller.parentNarratorId : null;
}

async function resolveSendName(
	selector: string,
	scope: CommunicationScope,
	signal?: AbortSignal,
): Promise<Narrator> {
	// The local registry can supply candidate IDs, not authority. Persisted names
	// are matched against current narrator selectors, not historical task aliases.
	const activeAliasIds = uniqueStrings(
		[...new Set([scope.caller.id, ...reachableTeamIds(scope)])]
			.map((ownerId) => resolveTaskAlias(ownerId, selector))
			.filter((id) => id !== selector),
	);
	const matches = await listCommunicationTargets(scope.caller.id, {
		limit: 5,
		signal,
		selector: { name: selector, activeAliasIds },
	});
	const best = matches[0];
	if (!best) {
		throw new Error(
			`No accessible communication target found for "${selector}"; use a full narrator ID`,
		);
	}
	// The reader reserves the first slot for a matching bare handle, then ranks
	// the remaining rows. A different active (0) or persisted (1) alias conflicts
	// with that handle; without a handle, the existing alias priorities apply.
	const alternatives = matches
		.slice(1)
		.filter(
			({ selectorRank }) =>
				selectorRank === best.selectorRank ||
				(best.matchesBareHandle && (selectorRank === 0 || selectorRank === 1)),
		);
	if (alternatives.length) {
		const lines = [best, ...alternatives]
			.map((candidate) => `- ${candidate.title ?? "(untitled)"} (id: ${candidate.id})`)
			.join("\n");
		throw new Error(
			`Ambiguous communication target "${selector}". Use a full narrator ID:\n${lines}`,
		);
	}
	return narratorService.getById(best.id, undefined, { signal });
}

/**
 * Resolve and authorize the whole Send before delivery. The legacy team selector
 * above still serves observation and control; a communication peer grants neither.
 */
async function resolveSendTargets(
	input: ResolveTargetsInput & { signal?: AbortSignal },
	scope: CommunicationScope,
): Promise<Narrator[]> {
	const selectors = getSelectors(input);
	if (!selectors.length) throw new Error("At least one target id/name is required");
	const targets = new Map<string, Narrator>();
	for (const selector of selectors) {
		input.signal?.throwIfAborted();
		let target: Narrator;
		let exactArchived = false;
		if (isParentSelector(selector)) {
			const parentId = sendParentId(scope);
			if (!parentId) throw new Error("This narrator has no parent destination");
			target = await narratorService.getById(parentId, undefined, { signal: input.signal });
		} else {
			// IDs are authoritative; only a not-found result may fall through to names.
			const byId = await narratorService
				.getById(selector, undefined, { signal: input.signal })
				.catch((error) => {
					if (error instanceof NotFoundError) return null;
					throw error;
				});
			exactArchived = byId?.status === "archived";
			target = byId ?? (await resolveSendName(selector, scope, input.signal));
		}
		if (target.id === scope.caller.id) throw new Error("Narrators cannot send to themselves");
		input.signal?.throwIfAborted();
		if (exactArchived) await assertArchivedCommunicationTargetVisible(scope.caller.id, target.id);
		else await assertCommunicationSendAuthorized(scope.caller.id, target.id);
		input.signal?.throwIfAborted();
		targets.set(target.id, target);
	}
	return [...targets.values()];
}

/** Shared by Send preflights only; deliberately separate from resolveSubagentTargets. */
export async function resolveCommunicationSendTargets(
	input: ResolveTargetsInput & { signal?: AbortSignal },
): Promise<Narrator[]> {
	return resolveSendTargets(
		input,
		await getCommunicationScope(input.callerNarratorId, input.signal),
	);
}

/** An unknown ID is echoed so the caller can compare it, never at whatever length it wrote. */
function shortenTaskId(id: string): string {
	return id.length > 80 ? `${id.slice(0, 80)}…` : id;
}

/** A task ID identifies the original recipient message, not a mutable ref or a tool use. */
async function taskSendRoute(
	input: SendSubagentInput,
): Promise<{ route: ResolveTargetsInput; task?: MessageTaskAction }> {
	const assign = givenSendText(input.task);
	const resolve = givenSendText(input.resolve);
	if (assign && resolve)
		throw new Error(
			"Nothing was sent: task and resolve cannot be used in the same call. " +
				"To assign new work, keep task and omit resolve. " +
				"To report a finished task, keep resolve and omit task and every target (id, ids, name, names); put the result in message. " +
				"For an ordinary message, omit both and use message. Then call Send again.",
		);
	if (resolve) {
		if (getSelectors(input).length)
			throw new Error(
				"Nothing was sent: resolve already goes to whoever assigned the task, so it takes no target. " +
					"To report the finished task, omit id, ids, name and names. " +
					"To send those targets an ordinary message, omit resolve. Then call Send again.",
			);
		const senderId = await assignedTaskSender(input.callerNarratorId, resolve, input.signal);
		if (!senderId)
			throw new Error(
				`Nothing was sent: task ${JSON.stringify(shortenTaskId(resolve))} was not found among the tasks assigned to you. ` +
					"Copy the exact Task ID from the message that assigned the task, then call Send again. " +
					"If you were not given a Task ID, omit resolve and send an ordinary message with id and message.",
			);
		return {
			route: { callerNarratorId: input.callerNarratorId, id: senderId },
			task: { kind: "resolve", sourceMessageId: resolve },
		};
	}
	if (assign && Buffer.byteLength(assign) > MAILBOX_LIMITS.agentBodyBytes)
		throw new Error(
			"Nothing was sent: task is longer than 256 KiB. " +
				"Shorten it, for example by naming a file the recipient can read, then call Send again.",
		);
	return { route: input, task: assign ? { kind: "assign", text: assign } : undefined };
}

/** A receipt for work a scheduled task gave this session: it goes into the run, to no inbox. */
async function answerScheduledRun(input: SendSubagentInput): Promise<SendSubagentResult | null> {
	const resolve = givenSendText(input.resolve);
	if (!resolve || givenSendText(input.task) || getSelectors(input).length) return null;
	const run = await scheduledRunOf(input.callerNarratorId, resolve, input.signal);
	if (!run) return null;
	input.signal.throwIfAborted();
	const accepted = settleScheduledRun(run.id, { status: "delivered", result: input.message });
	if (accepted) await clearStepsAfterReceipt(input.callerNarratorId);
	return {
		output: accepted
			? `Result recorded for this run of the scheduled task ${JSON.stringify(run.taskName)}.`
			: `Nothing was recorded: this run of the scheduled task ${JSON.stringify(run.taskName)} already has its result.`,
		targets: [],
		scheduledTask: run.taskName,
	};
}

export async function sendSubagentMessageDetailed(
	input: SendSubagentInput,
): Promise<SendSubagentResult> {
	const scope = await getCommunicationScope(input.callerNarratorId, input.signal);
	const scheduled = await answerScheduledRun(input);
	if (scheduled) return scheduled;

	// Resolve and authorize the WHOLE call before any enqueue or interrupt.
	// Reaching a target is not control: an interrupt additionally needs the
	// target's registered controller grant for "steer".
	const { route, task } = await taskSendRoute(input);
	const targets = await resolveSendTargets({ ...route, signal: input.signal }, scope);
	// Exact archived IDs can fail individually without aborting live recipients.
	const deliverable = targets.filter((target) => target.status !== "archived");
	const modelRequest = input.model?.trim() ? input.model : undefined;
	const wantsControl = !!(input.doInterrupt || input.resume || modelRequest);
	if (wantsControl) {
		for (const target of deliverable)
			await authorizeAgentControl({
				callerNarratorId: scope.caller.id,
				targetNarratorId: target.id,
				action: "steer",
				userId: input.userId ?? null,
			});
	}
	// Validated for every deliverable target before anything is written, like the grant above.
	const modelPlans = new Map<string, SubagentModelSwitchPlan>();
	if (modelRequest !== undefined) {
		for (const target of deliverable) {
			modelPlans.set(
				target.id,
				await planSubagentModelSwitch(target, modelRequest, input.userId ?? null),
			);
		}
	}
	try {
		input.onTargetsResolved?.(targets.length);
	} catch (error) {
		logger.warn("Send target count notification failed", { error: String(error) });
	}

	const sections: string[] = [];
	const targetResults: SendTargetResult[] = [];
	for (const target of targets) {
		// Readable name for every message about this target, refreshed from `fresh`
		// below once it is loaded.
		const toParent = target.id === sendParentId(scope);
		let label = toParent ? "parent" : agentLabelFromNarrator(target, teamRootOf(target));
		try {
			input.signal.throwIfAborted();
			const fresh = await narratorService.getById(target.id, undefined, { signal: input.signal });
			if (fresh.status === "archived") throw new Error("Target narrator is archived");
			await assertCommunicationSendAuthorized(scope.caller.id, fresh.id);
			if (!toParent) label = agentLabelFromNarrator(fresh, teamRootOf(fresh));
			// Preflight skipped control for an archived ID. A restored target must
			// pass the live Send gate and the same steer checks as any recipient.
			if (wantsControl && target.status === "archived") {
				await authorizeAgentControl({
					callerNarratorId: scope.caller.id,
					targetNarratorId: fresh.id,
					action: "steer",
					userId: input.userId ?? null,
				});
				if (modelRequest !== undefined && !modelPlans.has(fresh.id)) {
					modelPlans.set(
						fresh.id,
						await planSubagentModelSwitch(fresh, modelRequest, input.userId ?? null),
					);
				}
			}

			const asParent = isOwnChild(fresh, scope);
			const running = fresh.status === "working" || fresh.status === "waiting";

			// Prefix sibling/child-bound messages with a sender label so the recipient
			// can tell who sent it (user-typed page messages bypass this path entirely).
			const body =
				task?.kind === "assign" && input.message !== task.text
					? `${input.message}\n\nTask: ${task.text}`
					: input.message;
			const deliveredMessage = toParent
				? body
				: withSenderPrefix(scope.caller, asParent, body, input.locale as Locale);
			// Keep display identity/body separate from unchanged model-facing text.
			const senderIdentity = {
				id: scope.caller.id,
				title: scope.caller.title,
				label: agentLabelFromNarrator(scope.caller, toParent ? fresh.id : scope.teamParentId),
				type: scope.callerIsSubagent ? callerSubagentType(scope.caller) : null,
				isParent: asParent,
			};
			const delivery = createAgentMessageDelivery(
				fresh.id,
				senderIdentity,
				input.toolUseId,
				body,
				input.toolCallBinding,
				input.showToUser ?? false,
			);
			input.signal.throwIfAborted();
			const taskHint =
				task?.kind === "assign"
					? `\nTask ID: ${delivery.recipientMessageId}. When finished, Send({resolve: "${delivery.recipientMessageId}", message: "…"}).`
					: task?.kind === "resolve"
						? `\nCompletion receipt for task ${task.sourceMessageId}.`
						: "";
			const accepted = await enqueueInboxAgent(delivery, deliveredMessage + taskHint, {
				channel: toParent ? "parent" : "buffer",
				messageTask: task,
				createdBy: executionPrincipalOf(scope.caller)?.userId ?? null,
			});
			if (accepted.delivery.state === "cancelled" || accepted.delivery.state === "failed")
				throw new Error(
					`Previous delivery is ${accepted.delivery.state}; explicit retry is required`,
				);
			const deliveryMessageId = delivery.recipientMessageId;
			const duplicate = accepted.status === "duplicate";
			const modelPlan = modelPlans.get(fresh.id);
			let appliedModel: string | undefined;
			let modelNote = "";
			if (modelPlan && !duplicate) {
				try {
					await applySubagentModelSwitch(fresh.id, modelPlan, { pickedBy: "delegator" });
					appliedModel = modelPlan.model;
					modelNote =
						` Model switched to ${appliedModel}` +
						(running ? " (applies from its next model request)." : ".");
				} catch (error) {
					// The message is already queued; still wake the recipient and report the switch separately.
					modelNote = " Could not complete the model switch.";
					logger.warn("Accepted Send model switch failed", {
						narratorId: fresh.id,
						error: String(error),
					});
				}
			}

			const stopReason = blockingStopReason(fresh.lastStopReason);
			// Only a newly accepted direct Send may restart a stopped subagent. A receipt
			// replay and an unrelated publication are not fresh wake authority.
			const wakeOptions =
				fresh.type === "subagent" ? { resumeStopped: ["error", "user_interrupt"] as const } : {};
			let started = false;
			let interrupted: boolean | undefined;
			if (!duplicate && accepted.delivery.state === "queued") {
				const interruptedRun = running && input.doInterrupt ? getRunControl(fresh.id) : undefined;
				if (running && input.doInterrupt)
					interrupted = await controlRun(fresh.id, { kind: "interrupt" });
				const wake = () =>
					wakeInboxIfEligible(fresh.id, input.locale as Locale, wakeOptions).catch((error) => {
						logger.warn("Accepted mailbox input awaits eligible wake", {
							narratorId: fresh.id,
							error: String(error),
						});
						return false;
					});
				if (interrupted && interruptedRun) {
					wakeInboxAfterInterruptedRun(
						fresh.id,
						interruptedRun.terminal,
						input.locale as Locale,
						wakeOptions,
					);
				} else if (!getExecutionOwner(fresh.id)) {
					if (running) void wake();
					else started = await wake();
				}
			}
			const sourceMessageId = accepted.delivery.recipientMessageId;
			const taskId =
				task?.kind === "assign" ? (sourceMessageId ?? undefined) : task?.sourceMessageId;
			const receiptMessageId =
				task?.kind === "resolve" ? (sourceMessageId ?? undefined) : undefined;
			// The session asked for something, and this message does not say that it is handed over.
			const request =
				task || duplicate ? null : await openStopRequest(fresh.id, scope.caller.id, input.signal);
			const blockedReason =
				!started && stopReason && (duplicate || fresh.type !== "subagent") ? stopReason : undefined;
			sections.push(
				`Sent to ${label}; ${started ? "session started asynchronously" : "queued at a safe input boundary (reading not guaranteed)"}.${modelNote}` +
					(interrupted ? " Interrupted current turn." : "") +
					(taskId ? ` Task ID: ${taskId}.` : "") +
					(receiptMessageId ? ` Receipt: ${receiptMessageId}.` : "") +
					(request
						? ` What it stopped for is still open (request ${request}); resolve that one when you hand it over.`
						: ""),
			);
			targetResults.push({
				id: fresh.id,
				label,
				title: fresh.title,
				status: started ? "started" : blockedReason ? "blocked" : "queued",
				deliveryMessageId,
				...stableSendCoordinates(fresh.id, deliveryMessageId, delivery),
				...(appliedModel && { model: appliedModel }),
				...(interrupted !== undefined && { interrupted }),
				...(started && input.resume && stopReason && { resumed: true }),
				...(blockedReason && { blockedReason }),
				...(taskId && { taskId }),
				...(receiptMessageId && { receiptMessageId }),
			});
			notifyDeliveryResolved(input, fresh.id, deliveryMessageId, fresh.title, delivery);
		} catch (err) {
			if (err instanceof TaskAlreadyResolved && task?.kind === "resolve") {
				sections.push(err.message);
				targetResults.push({
					id: target.id,
					label,
					title: target.title,
					status: "completed",
					taskId: task.sourceMessageId,
					receiptMessageId: err.receiptMessageId,
					deliveryMessageId: err.receiptMessageId,
				});
				continue;
			}
			const error = err instanceof Error ? err.message : String(err);
			sections.push(`Failed to send to ${label}: ${error}`);
			targetResults.push({
				id: target.id,
				label,
				title: target.title,
				status: "failed",
				error,
			});
		}
	}
	return { output: sections.join("\n\n"), targets: targetResults };
}

export async function sendSubagentMessage(input: SendSubagentInput): Promise<string> {
	return (await sendSubagentMessageDetailed(input)).output;
}
