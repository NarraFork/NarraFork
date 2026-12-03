import { expect, it } from "bun:test";
import {
	measureSubagentRecovery,
	ROW_GAP,
	ROWS_MAX,
	resolvedHeight,
	rowHeight,
	subagentRecoveryPendingHeight,
} from "./measure-subagent-recovery";

const row = { id: "child", title: "Inspect", subagentType: "review" };
const data = { kind: "pending" as const, title: "Stopped", subagents: [row] };

it("reserves only one header and the displayed legacy rows", () => {
	const zero = measureSubagentRecovery({ ...data, subagents: [] }, 640);
	const one = measureSubagentRecovery(data, 640);
	const two = measureSubagentRecovery({ ...data, subagents: [row, row] }, 240);
	expect(zero.height).toBe(subagentRecoveryPendingHeight(0));
	expect(one.height).toBeGreaterThan(zero.height);
	expect(two.height - one.height).toBe(rowHeight() + ROW_GAP);
});
it("caps the drawn and measured lists together", () => {
	const measured = measureSubagentRecovery({ ...data, subagents: Array(500).fill(row) }, 640);
	const block = measured.blocks[0];
	if (block?.kind !== "fixed") throw Error("expected fixed notice");
	expect(block.data?.subagents).toHaveLength(ROWS_MAX);
	expect(measured.height).toBe(subagentRecoveryPendingHeight(ROWS_MAX));
});
it("keeps resolved notices to a single summary line", () => {
	expect(
		measureSubagentRecovery({ ...data, kind: "resolved", summary: "Restarted 1" }, 300).height,
	).toBe(resolvedHeight());
});
