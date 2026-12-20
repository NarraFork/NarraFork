import { attentionDecisionConflict } from "../human-attention-decision";
import { OutlineStaleWriteError, type OutlineStore } from "./store/port";

export interface OutlineDecisionCondition {
	/** A private write guard, not part of the externally observable object revision. */
	nextSeq: number;
	/** Re-checks the actor and (for plan approvals) the same live request before writing. */
	assertStillAllowed?: () => Promise<void>;
}

/**
 * An opt-in stricter store for Connector decisions. The original store still performs the
 * counter claim and pending rev/status checks INSIDE its SQLite/PG transaction. A re-plan
 * cannot silently adopt another version. Ordinary UI writes never use this wrapper.
 */
export function conditionalOutlineStore(
	store: OutlineStore,
	spaceId: string,
	condition: OutlineDecisionCondition,
	pending?: { id: string; rev: number },
): OutlineStore {
	const check = (id: string, seq: number) => {
		if (id !== spaceId || seq !== condition.nextSeq) throw attentionDecisionConflict();
	};
	const apply = async (fn: () => Promise<void>) => {
		await condition.assertStillAllowed?.();
		try {
			await fn();
		} catch (error) {
			if (error instanceof OutlineStaleWriteError) throw attentionDecisionConflict();
			throw error;
		}
	};
	const checkPending = (decision: { id: string; expectRev: number } | undefined) => {
		if (!pending || decision?.id !== pending.id || decision.expectRev !== pending.rev)
			throw attentionDecisionConflict();
	};
	return {
		...store,
		async getSpace(id) {
			const space = await store.getSpace(id);
			if (!space) throw attentionDecisionConflict();
			check(id, space.nextSeq);
			return space;
		},
		async applyCommit(plan) {
			check(plan.spaceId, plan.seq);
			if (pending) checkPending(plan.pending?.decide);
			await apply(() => store.applyCommit(plan));
		},
		async applyPending(plan) {
			check(plan.spaceId, plan.seq);
			checkPending(plan.pending.decide);
			if (plan.pending.put || plan.pending.withdraw) throw attentionDecisionConflict();
			await apply(() => store.applyPending(plan));
		},
		async decidePending(decision) {
			checkPending(decision);
			// Even a no-op confirmation must check affected content's counter in the same
			// transaction as the pending decision, not the old rev-only decidePending.
			await apply(() =>
				store.applyPending({
					spaceId,
					seq: condition.nextSeq,
					pending: { decide: decision },
				}),
			);
			return true;
		},
	};
}
