/**
 * block-index.ts — tests take recorded block changes over into the search index when they choose,
 * on the test database's own index (as before it has moved to its file). The index worker runs the
 * same step (`server/services/block-index-core.ts`) on connections of its own.
 */
import type { Database } from "bun:sqlite";
import { applyBlockIndexChanges, newBlockIndexPacing } from "../server/services/block-index-core";

/** Take every change over; returns how many were settled. What waits on a sync stays recorded. */
export async function drainBlockIndex(sqlite: Database): Promise<number> {
	const pacing = newBlockIndexPacing();
	let applied = 0;
	let afterSeq = 0;
	for (;;) {
		const step = await applyBlockIndexChanges(
			{ app: sqlite, file: null },
			{ afterSeq, main: true },
			pacing,
			{ sleep: async () => {} },
		);
		applied += step.applied;
		afterSeq = step.lastSeq;
		if (!step.more) return applied;
	}
}

/** The ids of blocks with a recorded change, in id order. */
export function changedBlocks(sqlite: Database): string[] {
	return (
		sqlite
			.query(
				`SELECT DISTINCT b.id FROM narrator_block_index_changes c
				 JOIN narrator_blocks b ON b.rowid = c.block_rowid ORDER BY b.id`,
			)
			.all() as Array<{ id: string }>
	).map((row) => row.id);
}
