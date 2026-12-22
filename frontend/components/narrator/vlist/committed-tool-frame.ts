import type { MeasureElement, VListItem } from "@shared/pretext-layout/layout-pipeline";
import type { AdapterToolDetailRef } from "@shared/pretext-layout/segment-adapter";
import { isTerminalToolRowStatus } from "@shared/tool-row-status";
import type { MeasuredSubagent, SubagentCardData } from "./measure/measure-subagent";
import {
	hasCompletePlan,
	type MeasuredToolCall,
	type ToolCallData,
} from "./measure/measure-tool-call";
import type { MeasuredCollapsibleTrace } from "./measure/measure-tool-run";

type Card = ToolCallData & { toolDetailRef?: AdapterToolDetailRef };

/** REST, catch-up and live frames need not ship identical bytes. Preserve only
 * the last committed viewport for this occurrence, never the old payload. The
 * new body is measured normally inside it; overflow remains scrollable. */
function retainViewport(
	next: Card,
	prior: Card | undefined,
	measured: MeasuredToolCall | undefined,
): Card {
	if (
		!prior ||
		!next.detail ||
		!measured?.detail ||
		!measured.effectiveOpened ||
		!isTerminalToolRowStatus(next.status) ||
		next.status !== prior.status ||
		next.toolName !== prior.toolName ||
		next.toolUseId !== prior.toolUseId ||
		next.category !== prior.category ||
		next.isStreaming ||
		prior.isStreaming
	)
		return next;
	if (!measured.detail.retained && !prior.truncatedLeafCount && !next.truncatedLeafCount)
		return next;
	// A protected request switches between a form and a compact receipt. That
	// is an intentional layout change, not hydration of the tool's raw bytes.
	const body = next.detail.sections[0]?.body;
	if (body?.kind === "gen-ui" && body.requestId) return next;
	// A complete plan owns its bounded viewport. Folding the outline is a user
	// action even if unrelated metadata still carries a truncated leaf.
	if (next.toolName === "ExitPlanMode" && hasCompletePlan(next.detail)) return next;
	const ref = next.toolDetailRef;
	const old = prior.toolDetailRef;
	if (
		!ref?.messageId ||
		ref.messageId !== old?.messageId ||
		ref.toolCallId !== old.toolCallId ||
		ref.executionAttempt !== old.executionAttempt ||
		!ref.toolCallId ||
		measured.detail.height <= 0
	)
		return next;
	return { ...next, detail: { ...next.detail, committedHeight: measured.detail.height } };
}

type AgentCard = SubagentCardData & { toolDetailRef?: AdapterToolDetailRef };

/** Once opened, the immutable instruction can be re-projected by REST/WS.
 * Reuse only its viewport, never the live creation row or the previous text. */
function retainPrompt(next: AgentCard, prior: AgentCard | undefined, measured: MeasuredSubagent) {
	if (
		!next.promptOpen ||
		!prior?.promptOpen ||
		next.streamingPrompt ||
		measured.streamingPrompt ||
		!measured.effectiveExpanded ||
		measured.promptBlockHeight <= 0
	)
		return next;
	const ref = next.toolDetailRef;
	const old = prior.toolDetailRef;
	if (
		!next.toolUseId ||
		next.toolUseId !== prior.toolUseId ||
		!ref?.messageId ||
		ref.messageId !== old?.messageId ||
		ref.toolCallId !== old.toolCallId ||
		ref.executionAttempt !== old.executionAttempt
	)
		return next;
	return { ...next, committedPromptBlockHeight: measured.promptBlockHeight };
}

type TraceItem = { key?: string; card?: Card | AgentCard; cardKind?: string };

function retainTraceViewports(data: { items: TraceItem[] }, previous: VListItem) {
	const rows = (previous.measured as MeasuredCollapsibleTrace).rows;
	const prior = (previous.spec.data as { items: TraceItem[] }).items;
	let items: TraceItem[] | undefined;
	for (const row of rows) {
		if (
			!row.expanded ||
			!row.cardMeasured ||
			(row.cardKind !== "tool-call" && row.cardKind !== "subagent-card")
		)
			continue;
		const index = row.itemIndex;
		const next = data.items[index];
		if (
			!next?.card ||
			(next.cardKind ?? "tool-call") !== row.cardKind ||
			next.key !== prior[index]?.key
		)
			continue;
		const card =
			row.cardKind === "subagent-card"
				? retainPrompt(
						next.card as AgentCard,
						prior[index]?.card as AgentCard | undefined,
						row.cardMeasured as MeasuredSubagent,
					)
				: retainViewport(
						next.card as Card,
						prior[index]?.card as Card | undefined,
						row.cardMeasured as MeasuredToolCall,
					);
		if (card === next.card) continue;
		items ??= data.items.slice();
		items[index] = { ...next, card };
	}
	return items ? { ...data, items } : data;
}

/** Read the existing window by key. No second window-sized cache or retention of
 * prior messages. A fresh layout epoch (width/LOD/typography) starts afresh. */
export function withCommittedToolFrames(
	measure: MeasureElement,
	previous: (key: string, lod: number) => VListItem | undefined,
): MeasureElement {
	return (kind, data, width, lod, opts, key, revision) => {
		if (key && (kind === "tool-call" || kind === "activity-trace" || kind === "subagent-card")) {
			const old = previous(key, lod);
			if (old?.spec.kind === kind && old.contentWidth === width) {
				if (kind === "subagent-card")
					data = retainPrompt(
						data as AgentCard,
						old.spec.data as AgentCard,
						old.measured as MeasuredSubagent,
					);
				else if (kind === "tool-call")
					data = retainViewport(
						data as Card,
						old.spec.data as Card,
						old.measured as MeasuredToolCall,
					);
				else data = retainTraceViewports(data as { items: TraceItem[] }, old);
			}
		}
		return measure(kind, data, width, lod, opts, key, revision);
	};
}
