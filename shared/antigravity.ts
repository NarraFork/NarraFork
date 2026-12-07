/**
 * Shared Antigravity constants and public types used by both server and frontend.
 */

export const ANTIGRAVITY_PROVIDER = "antigravity" as const;

export type AntigravityProbeState =
	| "not_checked"
	| "ready"
	| "login_required"
	| "incompatible"
	| "unavailable";

export type AntigravityThoughtLevel = "low" | "medium" | "high" | "xhigh";

export const ANTIGRAVITY_THOUGHT_LEVELS: readonly AntigravityThoughtLevel[] = [
	"low",
	"medium",
	"high",
	"xhigh",
] as const;

export interface AntigravityModelEntry {
	id: string;
	name: string;
	description?: string;
}

export interface AntigravityCatalog {
	models: AntigravityModelEntry[];
	thoughtLevels: AntigravityThoughtLevel[];
	defaultModel?: string;
	defaultThoughtLevel?: AntigravityThoughtLevel;
}

export interface AntigravityQuotaBucket {
	window: "5h" | "weekly" | "monthly" | "other";
	label?: string;
	/** Remaining quota fraction in [0, 1]. */
	remainingFraction: number | null;
	/** ISO timestamp when the window resets, if known. */
	resetTime?: string | null;
}

export interface AntigravityQuotaGroup {
	name: string;
	buckets: AntigravityQuotaBucket[];
}

export interface AntigravityQuotaSnapshot {
	fetchedAt: string;
	groups: AntigravityQuotaGroup[];
	error?: string;
}

/** Whether a model value targets the built-in Antigravity provider. */
export function isAntigravityModel(model?: string | null): boolean {
	if (!model) return false;
	const trimmed = model.trim();
	return trimmed === ANTIGRAVITY_PROVIDER || trimmed.startsWith(`${ANTIGRAVITY_PROVIDER}:`);
}
