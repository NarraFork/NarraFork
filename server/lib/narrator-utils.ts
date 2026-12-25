/**
 * Narrator variant & traits utilities.
 *
 * - **variant** (mutually exclusive identity, immutable after creation):
 *   `"primary"` | `"subagent:explore"` | `"subagent:plan"` | `"subagent:general"` | `"subagent:review"` | `"subagent:<custom>"`
 *
 * - **traits** (stackable tags, JSON string[] column):
 *   `"standalone"` | `"ask-in-passing"` | `"background"` plus dynamic state tags
 *   such as `"pipeline:<base64url-json>"`.
 */

import { TEAM_TRAIT } from "@shared/team-trait";
import type { CodexRequestLineage } from "./agent/codex-request";

// ---------------------------------------------------------------------------
// Variant helpers
// ---------------------------------------------------------------------------

const SUBAGENT_PREFIX = "subagent:";

/** Build a subagent variant string from a subagent type name. */
export function subagentVariant(subagentType: string): string {
	return `${SUBAGENT_PREFIX}${subagentType}`;
}

/** Check whether a variant represents a subagent (any kind). */
export function isSubagentVariant(variant: string): boolean {
	return variant.startsWith(SUBAGENT_PREFIX);
}

/**
 * Extract the subagent type from a variant string.
 * Returns `null` for primary narrators.
 */
export function getSubagentType(variant: string): string | null {
	return variant.startsWith(SUBAGENT_PREFIX) ? variant.slice(SUBAGENT_PREFIX.length) : null;
}

/** Check whether a variant is a read-only subagent (explore or plan). */
export function isReadOnlySubagentVariant(variant: string): boolean {
	return variant === "subagent:explore" || variant === "subagent:plan";
}

// ---------------------------------------------------------------------------
// Substatus helpers
// ---------------------------------------------------------------------------

/** Parse the JSON substatus column (handles null / string / array). */
export function parseSubstatus(raw: unknown): string[] {
	if (raw == null) return [];
	if (Array.isArray(raw)) return raw as string[];
	if (typeof raw === "string") {
		try {
			const parsed = JSON.parse(raw);
			return Array.isArray(parsed) ? parsed : [];
		} catch {
			return [];
		}
	}
	return [];
}

// ---------------------------------------------------------------------------
// Trait helpers
// ---------------------------------------------------------------------------

export type NarratorTrait =
	| "standalone"
	| "ask-in-passing"
	| "modeltrace"
	| "background"
	| "plan"
	| "knowledge-steward"
	| "scheduled"
	| "imported"
	| "bot"
	| "team"
	| "model-picked"
	| "model-assigned";

/** Trait marking a narrator whose history was imported from Claude Code or Codex. */
export const IMPORTED_TRAIT = "imported";

/**
 * Trait marking a bot: a narrator people talk to through chat rooms rather than its
 * transcript. They see only what it delivers with `Send({ user })`; the transcript is
 * its backstage. Set at creation and never toggled — viewing the transcript (the
 * monitor) is a view, not a change of kind.
 */
export const BOT_TRAIT = "bot";

/**
 * Trait marking a subagent whose stored model a person chose by hand. Later runs keep that
 * model even when the parent moves to another provider. `narratorService.updateModel` writes it
 * together with the model; an agent switching to another model or "follow parent" clears it.
 */
export const MODEL_PICKED_TRAIT = "model-picked";

/**
 * Trait marking a subagent whose stored model its delegator chose explicitly (Send `model`).
 * Later runs keep it like a person's pick, but only while the subagent model pool allows it.
 */
export const MODEL_ASSIGNED_TRAIT = "model-assigned";

/** Whether the given traits mark this narrator as a bot. */
export function isBotNarrator(raw: unknown): boolean {
	return parseTraits(raw).includes(BOT_TRAIT);
}

/** Sender eligibility only. Each channel enforces its recipient ACL at delivery. */
export function userSendChannel(sender?: { traits?: unknown; type?: string | null } | null) {
	if (isBotNarrator(sender?.traits)) return "chat";
	return sender?.type === "subagent" ? "notification" : null;
}

/**
 * Trait marking a team coordinator: the narrator that IS a project team
 * (docs/PROJECT_TEAMS-PLAN.md). Always written together with its `project_teams` row, in one
 * transaction: at creation, when a person turns an existing session into a team, and removed
 * with the row when a person disbands the team and keeps the session
 * (`services/teams/team-conversion.ts`, both under `narratorTraitsLock`). Forks and imports do
 * not carry it (they have no team row). Defined in the leaf `shared/team-trait.ts` so the
 * session UI can read it too without pulling the team model into the DB read worker.
 */
export { TEAM_TRAIT };

/** Whether the given traits mark this narrator as a team coordinator. */
export function isTeamNarrator(raw: unknown): boolean {
	return parseTraits(raw).includes(TEAM_TRAIT);
}

/** Trait marking a Knowledge Steward narrator (a standalone knowledge-base management session). */
export const KNOWLEDGE_KIND_TRAIT = "knowledge-steward";

/** Whether the given traits mark this narrator as a Knowledge Steward. */
export function isKnowledgeStewardNarrator(raw: unknown): boolean {
	return parseTraits(raw).includes(KNOWLEDGE_KIND_TRAIT);
}

export const NARRATOR_DRAFT_TRAIT_PREFIX = "draft:";

export interface NarratorDraftTrait {
	text: string;
	updatedAt: string;
	updatedBy?: string | null;
	sourceId?: string | null;
}

/** Parse the JSON traits column (handles null / empty). */
export function parseTraits(raw: unknown): string[] {
	if (raw == null) return [];
	if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string");
	if (typeof raw === "string") {
		try {
			const parsed = JSON.parse(raw);
			return Array.isArray(parsed)
				? parsed.filter((item): item is string => typeof item === "string")
				: [];
		} catch {
			return [];
		}
	}
	return [];
}

export function hasTrait(traits: string[], trait: NarratorTrait): boolean {
	return traits.includes(trait);
}

export function addTrait(traits: string[], trait: NarratorTrait): string[] {
	return traits.includes(trait) ? traits : [...traits, trait];
}

export function removeTrait(traits: string[], trait: NarratorTrait): string[] {
	return traits.filter((t) => t !== trait);
}

export function isDraftTrait(trait: string): boolean {
	return trait.startsWith(NARRATOR_DRAFT_TRAIT_PREFIX);
}

/**
 * Trait prefix recording that a subagent's failure was already offered on a recovery
 * card (see narrator-subagent-recovery). Lives here rather than in the service so the
 * public-response filter below does not have to import a service from `lib/`.
 */
export const NARRATOR_RECOVERY_OFFERED_TRAIT_PREFIX = "recovery-offered:";

/** Versioned, server-only Codex thread/turn lineage for subagents and side conversations. */
export const NARRATOR_CODEX_LINEAGE_TRAIT_PREFIX = "codex-lineage:";
const CODEX_LINEAGE_TRAIT_MAX_LENGTH = 2048;
const CODEX_LINEAGE_ID_MAX_LENGTH = 128;
const CODEX_LINEAGE_AGENT_NAME_MAX_LENGTH = 512;
const CODEX_LINEAGE_ID_FIELDS = [
	"sessionId",
	"parentThreadId",
	"parentTurnId",
	"rootTurnId",
	"forkedFromThreadId",
] as const;

function normalizeCodexLineage(value: unknown): CodexRequestLineage | null {
	if (!value || typeof value !== "object") return null;
	const candidate = value as Record<string, unknown>;
	if (candidate.kind !== "subagent" && candidate.kind !== "side") return null;
	const lineage: CodexRequestLineage = { kind: candidate.kind };
	for (const field of CODEX_LINEAGE_ID_FIELDS) {
		const fieldValue = candidate[field];
		if (fieldValue === undefined) continue;
		if (
			typeof fieldValue !== "string" ||
			!fieldValue ||
			fieldValue.length > CODEX_LINEAGE_ID_MAX_LENGTH
		) {
			return null;
		}
		lineage[field] = fieldValue;
	}
	if (candidate.agentName !== undefined) {
		if (
			typeof candidate.agentName !== "string" ||
			!candidate.agentName ||
			candidate.agentName.length > CODEX_LINEAGE_AGENT_NAME_MAX_LENGTH
		) {
			return null;
		}
		lineage.agentName = candidate.agentName;
	}
	return lineage;
}

/** Read the first valid Codex lineage trait without trusting unbounded persisted JSON. */
export function codexLineageFromTraits(raw: unknown): CodexRequestLineage | undefined {
	for (const trait of parseTraits(raw)) {
		if (
			!trait.startsWith(NARRATOR_CODEX_LINEAGE_TRAIT_PREFIX) ||
			trait.length > CODEX_LINEAGE_TRAIT_MAX_LENGTH
		) {
			continue;
		}
		try {
			const json = Buffer.from(
				trait.slice(NARRATOR_CODEX_LINEAGE_TRAIT_PREFIX.length),
				"base64url",
			).toString("utf-8");
			const parsed = JSON.parse(json) as Record<string, unknown>;
			if (parsed.version !== 1) continue;
			const lineage = normalizeCodexLineage(parsed);
			if (lineage) return lineage;
		} catch {
			// Malformed internal state is absent, never a reason to break session startup.
		}
	}
	return undefined;
}

/** Pre-lineage asides borrowed a cache key, but it need not identify their source thread. */
export function narratorCodexLineage(narrator: {
	traits: unknown;
	isAskInPassing?: boolean | null;
}): CodexRequestLineage | undefined {
	return (
		codexLineageFromTraits(narrator.traits) ??
		(narrator.isAskInPassing ? { kind: "side" } : undefined)
	);
}

/** Replace (or, with no lineage, remove) the server-only Codex lineage trait. */
export function withCodexLineageTrait(
	traits: string[],
	lineage: CodexRequestLineage | null | undefined,
): string[] {
	const rest = traits.filter((trait) => !trait.startsWith(NARRATOR_CODEX_LINEAGE_TRAIT_PREFIX));
	const normalized = normalizeCodexLineage(lineage);
	if (!normalized) return rest;
	const trait = `${NARRATOR_CODEX_LINEAGE_TRAIT_PREFIX}${Buffer.from(
		JSON.stringify({ version: 1, ...normalized }),
		"utf-8",
	).toString("base64url")}`;
	return trait.length <= CODEX_LINEAGE_TRAIT_MAX_LENGTH ? [...rest, trait] : rest;
}

/**
 * Trait prefix carrying the prompt cache key an ask-in-passing aside sends instead of
 * its own conversation id. The aside replays its host's prefix, and the host's prefix
 * is cached under the host's key: with its own fresh key the aside was routed to a
 * cache that never saw it and paid for the whole prefix again.
 */
export const NARRATOR_PROMPT_CACHE_KEY_TRAIT_PREFIX = "prompt-cache-key:";

/** Upstream conversation ids are UUIDs; anything longer is not a key we wrote. */
const PROMPT_CACHE_KEY_MAX_LENGTH = 128;

/** The prompt cache key a narrator's traits pin, if any. */
export function promptCacheKeyFromTraits(raw: unknown): string | undefined {
	for (const trait of parseTraits(raw)) {
		if (!trait.startsWith(NARRATOR_PROMPT_CACHE_KEY_TRAIT_PREFIX)) continue;
		const key = trait.slice(NARRATOR_PROMPT_CACHE_KEY_TRAIT_PREFIX.length);
		if (key && key.length <= PROMPT_CACHE_KEY_MAX_LENGTH) return key;
	}
	return undefined;
}

/**
 * Generic provider cache keys belong to full-prefix asides, not independent subagents.
 * Ignore the legacy root key on ordinary subagents; their Codex root lives in lineage.
 */
export function narratorPromptCacheKey(narrator: {
	traits: unknown;
	type?: string | null;
	isAskInPassing?: boolean | null;
}): string | undefined {
	if (narrator.type === "subagent" && !narrator.isAskInPassing) return undefined;
	return promptCacheKeyFromTraits(narrator.traits);
}

/**
 * The prompt cache key an aside asked from `source` should send: the key `source`'s own
 * requests were cached under. That is the key `source` itself borrowed when it is an
 * aside too (its prefix is its host's), otherwise its upstream conversation id. `null`
 * when `source` has not sent a request yet, so there is no cache to share.
 */
export function askInPassingPromptCacheKey(source: {
	traits: unknown;
	type?: string | null;
	isAskInPassing?: boolean | null;
	apiConversationId: string | null;
}): string | null {
	return narratorPromptCacheKey(source) ?? source.apiConversationId ?? null;
}

/** Replace (or, with no key, remove) the prompt cache key a narrator's traits pin. */
/**
 * The sticky session an aside borrows its first credential from: its host narrator's. Credential
 * pools remember which account served each narrator; an aside is a new narrator with no such
 * entry, and an account other than the host's never saw the cached prefix it repeats.
 */
export function askInPassingStickySessionSeed(narrator: {
	isAskInPassing?: boolean | null;
	askInPassingGroupId?: string | null;
}): string | undefined {
	return narrator.isAskInPassing ? (narrator.askInPassingGroupId ?? undefined) : undefined;
}

/**
 * Credential affinity starts at the direct parent for a subagent, while an aside keeps
 * borrowing its display host. The child's own narratorId remains its stickySessionKey.
 */
export function narratorStickySessionSeed(narrator: {
	type?: string | null;
	parentNarratorId?: string | null;
	isAskInPassing?: boolean | null;
	askInPassingGroupId?: string | null;
}): string | undefined {
	const asideSeed = askInPassingStickySessionSeed(narrator);
	if (asideSeed) return asideSeed;
	return narrator.type === "subagent" ? (narrator.parentNarratorId ?? undefined) : undefined;
}

export function withPromptCacheKeyTrait(
	traits: string[],
	key: string | null | undefined,
): string[] {
	const rest = traits.filter((trait) => !trait.startsWith(NARRATOR_PROMPT_CACHE_KEY_TRAIT_PREFIX));
	return key && key.length <= PROMPT_CACHE_KEY_MAX_LENGTH
		? [...rest, `${NARRATOR_PROMPT_CACHE_KEY_TRAIT_PREFIX}${key}`]
		: rest;
}

/**
 * Trait prefixes carrying INTERNAL runtime state rather than user- or system-configured
 * tags, and which must never reach a client.
 *
 * Everything else in `traits` is something the user or the platform deliberately
 * configured (`standalone`, `background`, encoded `custom-*` settings, …) and the
 * frontend legitimately reads it. These prefixes are different: they are bookkeeping
 * the server writes on its own (draft bodies, recovery watermarks), they change on
 * their own schedule, and exposing them both leaks internal state and churns the
 * identity of every narrator object the frontend caches.
 */
export const NARRATOR_INTERNAL_TRAIT_PREFIXES = [
	NARRATOR_DRAFT_TRAIT_PREFIX,
	NARRATOR_RECOVERY_OFFERED_TRAIT_PREFIX,
	NARRATOR_PROMPT_CACHE_KEY_TRAIT_PREFIX,
	NARRATOR_CODEX_LINEAGE_TRAIT_PREFIX,
] as const;

/** Whether this trait is server-internal bookkeeping that must stay out of responses. */
export function isInternalTrait(trait: string): boolean {
	return NARRATOR_INTERNAL_TRAIT_PREFIXES.some((prefix) => trait.startsWith(prefix));
}

/** Strip every internal trait, producing the array that is safe to send to a client. */
export function redactInternalTraits(raw: unknown): string[] {
	return parseTraits(raw).filter((trait) => !isInternalTrait(trait));
}

/**
 * @deprecated Kept as the historical name of {@link redactInternalTraits}. It always
 * meant "traits for a public response", so it filters every internal prefix, not just
 * drafts — existing call sites get new prefixes for free.
 */
export function redactDraftTraits(raw: unknown): string[] {
	return redactInternalTraits(raw);
}

function encodeDraftTrait(payload: NarratorDraftTrait): string {
	return `${NARRATOR_DRAFT_TRAIT_PREFIX}${Buffer.from(JSON.stringify(payload), "utf-8").toString(
		"base64url",
	)}`;
}

function decodeDraftTrait(trait: string): NarratorDraftTrait | null {
	if (!trait.startsWith(NARRATOR_DRAFT_TRAIT_PREFIX)) return null;
	try {
		const json = Buffer.from(trait.slice(NARRATOR_DRAFT_TRAIT_PREFIX.length), "base64url").toString(
			"utf-8",
		);
		const parsed = JSON.parse(json) as Partial<NarratorDraftTrait>;
		if (typeof parsed.text !== "string" || typeof parsed.updatedAt !== "string") return null;
		return {
			text: parsed.text,
			updatedAt: parsed.updatedAt,
			updatedBy: typeof parsed.updatedBy === "string" ? parsed.updatedBy : null,
			sourceId: typeof parsed.sourceId === "string" ? parsed.sourceId : null,
		};
	} catch {
		return null;
	}
}

export function parseDraftTrait(raw: unknown): NarratorDraftTrait | null {
	for (const trait of parseTraits(raw)) {
		const draft = decodeDraftTrait(trait);
		if (draft?.text.trim()) return draft;
	}
	return null;
}

export function hasDraftTrait(raw: unknown): boolean {
	return parseDraftTrait(raw) != null;
}

export function upsertDraftTrait(raw: unknown, draft: NarratorDraftTrait | null): string[] {
	const traits = parseTraits(raw).filter((trait) => !isDraftTrait(trait));
	if (!draft?.text.trim()) return traits;
	return [...traits, encodeDraftTrait(draft)];
}

/** Check whether traits indicate the narrator is currently in plan mode. */
export function isPlanModeTrait(raw: unknown): boolean {
	return parseTraits(raw).includes("plan");
}
