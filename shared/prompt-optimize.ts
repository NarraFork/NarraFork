/** How many recent messages prompt optimization may carry as context. */
export const PROMPT_OPTIMIZE_CONTEXT_MESSAGES = { min: 1, max: 50, default: 3 } as const;

/** A usable count from a stored setting, which can be edited by hand and hold anything. */
export function promptOptimizeContextCount(value: unknown): number {
	const { min, max, default: fallback } = PROMPT_OPTIMIZE_CONTEXT_MESSAGES;
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(value)));
}
