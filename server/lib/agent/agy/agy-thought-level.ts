import { ANTIGRAVITY_THOUGHT_LEVELS, type AntigravityThoughtLevel } from "@shared/antigravity";
import type { ChatParams } from "../provider";

export const AGY_THOUGHT_LEVELS = ANTIGRAVITY_THOUGHT_LEVELS;

const VALID_LEVELS = new Set<string>(ANTIGRAVITY_THOUGHT_LEVELS);

export function isAgyThoughtLevel(value: unknown): value is AntigravityThoughtLevel {
	return typeof value === "string" && VALID_LEVELS.has(value);
}

/**
 * Map NarraFork's `reasoningEffort` tier onto `agy`'s ACP `thought_level` option.
 *
 * `agy` supports `low | medium | high | xhigh`:
 * - `max` maps to `xhigh` (the highest supported tier)
 * - `none` maps to `low` (the lowest supported tier, since `agy` has no `off` value)
 * - `undefined` falls back to `defaultThoughtLevel` (if configured)
 * If `supported` is provided, clamps to the closest supported value in the list.
 */
export function mapReasoningEffortToAgyThoughtLevel(
	effort: ChatParams["reasoningEffort"] | undefined,
	defaultThoughtLevel?: AntigravityThoughtLevel | null,
	supported?: readonly AntigravityThoughtLevel[],
): AntigravityThoughtLevel | undefined {
	let target: AntigravityThoughtLevel | undefined;
	switch (effort) {
		case "none":
		case "low":
			target = "low";
			break;
		case "medium":
			target = "medium";
			break;
		case "high":
			target = "high";
			break;
		case "xhigh":
		case "max":
			target = "xhigh";
			break;
		default:
			target = defaultThoughtLevel ?? undefined;
			break;
	}
	if (!target) return undefined;
	if (!supported || supported.length === 0 || supported.includes(target)) return target;

	// Clamp to nearest available level by rank.
	const order: readonly AntigravityThoughtLevel[] = ["low", "medium", "high", "xhigh"];
	const targetIdx = order.indexOf(target);
	let best = supported[0];
	let bestDist = Number.POSITIVE_INFINITY;
	for (const candidate of supported) {
		const dist = Math.abs(order.indexOf(candidate) - targetIdx);
		if (dist < bestDist) {
			bestDist = dist;
			best = candidate;
		}
	}
	return best;
}
