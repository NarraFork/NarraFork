/**
 * Pure completeness checks over a revert selection.
 *
 * Kept apart from `revert-selection-service.ts` so the revert manifest worker can use them
 * without loading that service's graph (settings, the db read pool, the logger). Everything
 * here is a function of its argument: no I/O, no singletons.
 */
import type { RevertSelectionOperation, RevertSelectionResult } from "./revert-selection-service";

/** Explicit snapshots need a fully enumerated target set and each original before state. */
export function isSnapshotSelectionComplete(selection: RevertSelectionResult): boolean {
	if (
		!selection.selectionComplete ||
		selection.issues.some(
			(issue) => !["EFFECT_UNRESOLVED", "OPERATION_UNRESOLVED"].includes(issue.code),
		)
	)
		return false;
	const counts = new Map<string, number>();
	for (const effect of selection.effects) {
		if (
			effect.phase !== "apply" ||
			effect.before.kind === "unknown" ||
			effect.before.kind === "symlink" ||
			(effect.before.kind === "regular" && effect.before.mode === null)
		)
			return false;
		counts.set(effect.operationId, (counts.get(effect.operationId) ?? 0) + 1);
	}
	return selection.operations.every(
		(operation) =>
			operation.expectedEffectCount !== null &&
			operation.expectedEffectCount === (counts.get(operation.id) ?? 0) &&
			(operation.expectedEffectCount > 0 || isNoDispatch(operation)),
	);
}

export function isNoDispatch(op: RevertSelectionOperation) {
	return (
		op.expectedEffectCount === 0 &&
		op.preparedEffectCount === 0 &&
		op.settledEffectCount === 0 &&
		op.unresolvedEffectCount === 0 &&
		op.evidenceBytes === 0 &&
		op.settlement === "settled" &&
		op.coverage === "complete" &&
		op.effectOutcome === "no_change" &&
		op.finishedAt !== null &&
		(((op.reason === "no_dispatch:validation_rejected" ||
			op.reason === "no_dispatch:invocation_rejected") &&
			op.executionOutcome === "failed") ||
			(op.reason === "no_dispatch:preview" && op.executionOutcome === "succeeded") ||
			(op.reason === "no_dispatch:cancelled_before_dispatch" &&
				op.executionOutcome === "interrupted"))
	);
}
