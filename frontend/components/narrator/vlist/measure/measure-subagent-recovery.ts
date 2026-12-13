import {
	accumulateFrame,
	DEFAULT_RENDER_LOD,
	type MeasuredElement,
	type PreparedFixedBlock,
	type RenderLod,
} from "../prepared-block";
import { SPACING, typographyMetrics } from "../pretext-fonts";

export interface SubagentRecoveryRow {
	id: string;
	title: string;
	subagentType: string;
}
export interface SubagentRecoveryData {
	kind: "pending" | "resolved";
	title: string;
	subagents: SubagentRecoveryRow[];
	summary?: string;
}

export const ROWS_MAX = 12;
export const ROW_GAP = 4;
export const SUBAGENT_RECOVERY_TAG = "subagent_recovery";
export function rowHeight(): number {
	return Math.max(16, typographyMetrics().line.xs);
}
export function resolvedHeight(): number {
	return SPACING.xs * 2 + rowHeight();
}
export function subagentRecoveryPendingHeight(rowCount: number): number {
	const n = Math.min(ROWS_MAX, Math.max(0, rowCount));
	return SPACING.sm * 2 + rowHeight() + (n ? SPACING.xs + n * rowHeight() + (n - 1) * ROW_GAP : 0);
}

/** Read-only legacy record: only the number of single-line rows affects height. */
export function measureSubagentRecovery(
	data: SubagentRecoveryData,
	contentWidth: number,
	_lod: RenderLod = DEFAULT_RENDER_LOD,
): MeasuredElement {
	const rows = (Array.isArray(data.subagents) ? data.subagents : []).slice(0, ROWS_MAX);
	const resolved = data.kind === "resolved";
	const blocks: PreparedFixedBlock[] = [
		{
			kind: "fixed",
			height: resolved ? resolvedHeight() : subagentRecoveryPendingHeight(rows.length),
			tag: SUBAGENT_RECOVERY_TAG,
			data: {
				kind: resolved ? "resolved" : "pending",
				title: data.title,
				summary: data.summary,
				subagents: rows.map(({ id, title, subagentType }) => ({ id, title, subagentType })),
			},
			marginTop: 0,
			contentLeft: 0,
			quoteRailLefts: [],
			markerText: null,
			markerLeft: null,
			markerClassName: null,
		},
	];
	const frame = accumulateFrame(blocks, contentWidth, () => ({ lineCount: 1, maxLineWidth: 0 }));
	return { height: frame.contentHeight, blocks, frame, contentWidth, usedWidth: contentWidth };
}
