/**
 * Reflection-only tools stay in every request on purpose: removing them between
 * the parent turn and its bounded reflection turn would change the tool prefix
 * and reduce prompt-cache reuse. Being declared is not permission to call them.
 */
export const REFLECTION_ONLY_TOOL_AVAILABILITY =
	"Callable only inside its matching review, whose notice names it; the tools.availability list does not apply there. An ordinary turn rejects it.";

export function describeReflectionOnlyTool(instructions: string): string {
	return `${instructions}\n\n${REFLECTION_ONLY_TOOL_AVAILABILITY}`;
}

/**
 * The one decision tool of an outline plan's review (outline P2 PR 8b): it leaves comments under
 * the plan for the user; it never sends the plan back for revision.
 */
export const PLAN_REVIEW_TOOL_NAME = "PlanReview";

/** Whether a reflection loop is an outline plan's review (PlanReview is its only tool). */
export function isPlanReviewLoop(allowedTools: readonly string[]): boolean {
	return allowedTools.length === 1 && allowedTools[0] === PLAN_REVIEW_TOOL_NAME;
}
