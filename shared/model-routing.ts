/** One policy for all sessions using auto:<id>. A concrete selection bypasses it. */
export const ROUTING_FACTORS = ["sticky", "subscription", "price"] as const;
export type RoutingFactor = (typeof ROUTING_FACTORS)[number];
export type SmartRoutingRule = { mode: "smart"; factors: RoutingFactor[] };
export type RoutingRule = SmartRoutingRule | { mode: "ordered"; sources: string[] };
export const DEFAULT_ROUTING_RULE: SmartRoutingRule = {
	mode: "smart",
	factors: [...ROUTING_FACTORS],
};
export type RoutingReason =
	RoutingFactor | "order" | "only" | "availability" | "fallback" | "unavailable";
export interface RoutingDecision {
	value: string | null;
	reason: RoutingReason;
}
export interface RoutingSource {
	value: string;
	provider: string;
	available: boolean;
	/** Recent requests could not connect. Automatic routing goes elsewhere if it can; a session
	 * that names this source still uses it. */
	unreachable?: boolean;
	/** Blocked until this published reset (epoch ms), and its refusal is waited out until then. */
	recoversAt?: number;
	subscription: boolean;
	inputLimited?: boolean;
	referencePrice?: number;
}
export type RoutingTarget = { scope: "global" | "model"; modelId?: string };
export type RoutingQuery = { modelId?: string; stickyProvider?: string };
export type RoutingChange = RoutingQuery & RoutingTarget & { rule: RoutingRule | null };
export type RoutingSave = RoutingChange & { revision: string };
export type RoutingUndo = RoutingQuery & { revision: string };
export interface RoutingView extends Pick<RoutingQuery, "modelId"> {
	revision: string;
	defaultRule: SmartRoutingRule;
	overrides: string[];
	override?: RoutingRule;
	sources: RoutingSource[];
	decision?: RoutingDecision;
	canUndo: boolean;
	undoTarget?: RoutingTarget;
}
/** Only the previous value of the changed key is retained; no copies of credentials or settings. */
export interface ModelRoutingSettings {
	revision: string;
	defaultRule?: SmartRoutingRule;
	overrides: Record<string, RoutingRule>;
	undo?: RoutingTarget & { rule: RoutingRule | null };
}
export function modelRule(
	config: ModelRoutingSettings | undefined,
	modelId: string,
): RoutingRule | undefined {
	return config && Object.hasOwn(config.overrides, modelId) ? config.overrides[modelId] : undefined;
}
export function routingRule(
	config: ModelRoutingSettings | undefined,
	modelId: string,
): RoutingRule {
	return modelRule(config, modelId) ?? config?.defaultRule ?? DEFAULT_ROUTING_RULE;
}

/** One projected automatic source, never an observation or a write target. */
export type AutoSourcePreview = RoutingDecision & { provider: string | null; name?: string };
