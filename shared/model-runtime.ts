import type { FastModeTier } from "./fast-mode";
import type { ModelReasoning } from "./model-catalog/profile";
import type { RoutingReason } from "./model-routing";

/** Bounded read projection; never a complete catalog card or provider configuration. */
export interface RuntimeModelSummary {
	/** target unwraps follow references, preserving auto: without choosing a source. */
	selection: { value: string; label: string; target?: string };
	/** Only supplied with an observed source and its original dispatch decision. */
	routeReason?: RoutingReason;
	state: "configured" | "observed" | "not-observed";
	concreteValue: string | null;
	resolvedProvider: string | null;
	resolvedBareModel: string | null;
	/** Gateway channel of the concrete NUG binding, distinct from its wire protocol. */
	channel?: string;
	revision: string;
	settingsRevision: number;
	observedAt?: number;
	provider?: {
		id: string;
		prefix: string;
		name: string;
		quotaKind?: "nug" | "tokendance" | "provider" | "kimi" | "opencode" | "deepseek";
		generation?: number | string;
		pushedQuota?: { quotaBalance: string | null; detailedQuotaBalance: string | null };
	};
	reasoning: ModelReasoning;
	/** Session speed choices. Auto can offer these before observing a concrete channel. */
	fastModeTiers?: FastModeTier[];
	/** Distinguishes missing gateway declaration, explicit no tiers, and declared tiers. */
	effortLevels?: string[] | null;
	capabilities?: {
		channelType?: string;
		bareModel?: string;
		contextWindow?: number | null;
		maxOutputTokens?: number | null;
		nativeSearch?: boolean | null;
		inputModalities?: string[] | null;
		toolLoadingModes?: string[] | null;
	};
	/** What the session's next request is measured against, provider defaults included. */
	context?: { window: number; compactStart: number };
	provenance?: { reasoning?: string; reasoningDefault?: string; contextWindow?: string };
}

export const MODEL_RUNTIME_MAX_BYTES = 4 * 1024;
export const SETTINGS_RUNTIME_MAX_BYTES = 8 * 1024;
