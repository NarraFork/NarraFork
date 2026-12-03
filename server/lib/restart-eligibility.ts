import { parseSubstatus } from "./narrator-utils";

/**
 * Statuses and tags that forbid an automatic restart continuation. Shared by the restart
 * classifier and the startup stale-task sweep so both agree on what "can still be resumed" means.
 */
const RESTART_BLOCKING_TAGS = ["taken_over", "manual_override", "cancelled", "error"] as const;

function blocksRestart(tags: readonly string[]): boolean {
	return tags.some((tag) => (RESTART_BLOCKING_TAGS as readonly string[]).includes(tag));
}

/** A run in flight, with no fact that forbids continuing it automatically. */
export function restartEligible(row: { status: string; substatus: string | null }): boolean {
	return (
		(row.status === "working" || row.status === "waiting") &&
		!blocksRestart(parseSubstatus(row.substatus))
	);
}

/**
 * Whether restart recovery may still mount this narrator's run: either it was in flight, or the
 * previous process cut it off and nothing has decided against continuing it since.
 *
 * Recovery and the stale-task sweep must agree, or a row is either reaped while a continuation is
 * about to mount it, or kept protected by a continuation that will never come.
 */
export function restartResumable(row: { status: string; substatus: string | null }): boolean {
	if (restartEligible(row)) return true;
	const tags = parseSubstatus(row.substatus);
	return row.status === "idle" && tags.includes("interrupted") && !blocksRestart(tags);
}

/**
 * A person holds this run: it is not auto-resumed, but it still exists and can be resumed by them,
 * so everything describing it (its task row, its projection) must stay untouched.
 */
export function restartHeld(row: { status: string; substatus: string | null }): boolean {
	return parseSubstatus(row.substatus).includes("taken_over");
}
