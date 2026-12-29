import { compactStartForWindow, type ContextThresholds } from "@shared/context-thresholds";
import { type ContextUsageSnapshot, withContextWindow } from "@shared/context-usage";
import type { RuntimeModelSummary } from "@shared/model-runtime";
import { useMemo, useRef } from "react";

/**
 * What the session's context looks like to its next request. The last request supplies the
 * tokens in use, the settings the window, so a saved window or another model shows at once
 * instead of after the next reply.
 */
export function useCurrentContextUsage(
	narratorId: string,
	reported: ContextUsageSnapshot | null,
	summary: Pick<RuntimeModelSummary, "context"> | undefined,
	/** The threshold sent along with `reported`. */
	reportedCompactStart: number | null,
	thresholds?: ContextThresholds,
) {
	// Every settings change reads the summary again. Keep the last answer while that runs, or
	// the indicator would fall back to the old request's window for a moment.
	const known = useRef({ narratorId, context: summary?.context });
	if (summary || known.current.narratorId !== narratorId)
		known.current = { narratorId, context: summary?.context };
	const context = known.current.context;
	const snapshot = useMemo(
		() => reported && withContextWindow(reported, context?.window),
		[reported, context?.window],
	);
	const window = snapshot?.contextWindow;
	if (context && (!snapshot || window === context.window))
		return { snapshot, compactStart: context.compactStart };
	const liveThreshold = !thresholds || window == null ? reportedCompactStart : null;
	return { snapshot, compactStart: liveThreshold ?? compactStartForWindow(window, thresholds) };
}
