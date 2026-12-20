import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import type { Locale } from "../lib/prompt-i18n";
import { RUNTIME_SOURCE_COLUMNS } from "../lib/runtime-source";
import {
	FOLLOW_DEFAULT_MODEL,
	FOLLOW_SUMMARY_MODEL,
	getModelContextWindow,
	getSummaryModelContextWindowDetail,
	resolveProvider,
} from "../lib/settings";
import { captureCompactBasis, getLiveContextCharacters } from "./narrator-context-composition";
import { narratorService } from "./narrator-service";
import { activeNarrators, getNarratorRuntimeModel } from "./narrator-session-state";
import { resolveSubagentModelInheritance } from "./subagent-model";

export interface NarratorHistoryTokenEstimate {
	promptTokens: number;
	contextWindow?: number;
	contextPercent?: number;
	turnUsage: {
		prompt_tokens: number;
		input_tokens: number;
		context_window?: number;
		is_estimated: true;
	};
}

export interface CompactEstimateOptions {
	signal?: AbortSignal;
	deadline?: number;
	basis?: Awaited<ReturnType<typeof captureCompactBasis>>;
	/** Only the generated text, not reasoning or any emergency hint appended locally. */
	primarySummary?: { chars: number; tokens: number };
}

async function narratorWindow(narratorId: string, signal: AbortSignal, deadlineAt: number) {
	const active = activeNarrators.get(narratorId);
	if (active?.alive && active.model) {
		return getModelContextWindow(active.model, active.provider ?? resolveProvider(active.model));
	}
	const narrator = await narratorService.getColumns(
		narratorId,
		{ model: true, ownerUserId: true, ...RUNTIME_SOURCE_COLUMNS },
		{ signal, deadlineAt },
	);
	const recent = narrator.model && getNarratorRuntimeModel(narratorId, narrator.model);
	if (recent) return getModelContextWindow(recent.model, recent.provider);
	// Display lookups must not advance a balanced pool's round-robin cursor.
	const model =
		narrator.model === FOLLOW_PARENT_MODEL
			? (
					await resolveSubagentModelInheritance(narrator, narrator.ownerUserId, 0, {
						signal,
						deadlineAt,
					})
				).selection.model
			: narrator.model || FOLLOW_DEFAULT_MODEL;
	if (model === FOLLOW_SUMMARY_MODEL) return getSummaryModelContextWindowDetail().contextWindow;
	return getModelContextWindow(model, resolveProvider(model));
}

/** Display only. Apply the viewer's measured token/character ratio to the live
 * post-boundary transcript, without rebuilding provider packets or loading media. */
export async function estimateNarratorBuildHistoryTokens(
	narratorId: string,
	_locale: Locale,
	options: CompactEstimateOptions = {},
): Promise<NarratorHistoryTokenEstimate | null> {
	const deadline = Math.min(options.deadline ?? Number.POSITIVE_INFINITY, Date.now() + 10_000);
	options.signal?.throwIfAborted();
	if (deadline <= Date.now()) return null;
	const timeout = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	const basis = options.basis === undefined ? await captureCompactBasis(narratorId) : options.basis;
	const live = await getLiveContextCharacters(narratorId, signal);
	if (!live) return null;
	const totalChars =
		(live.systemChars || basis?.systemChars || 0) +
		(live.toolsChars || basis?.toolsChars || 0) +
		live.summaryChars +
		live.historyChars;
	if (!totalChars) return null;
	const summary = options.primarySummary;
	const measured = summary && summary.chars <= live.summaryChars ? summary : undefined;
	// Without paired real usage, use the same logical-text estimate as the agent loop.
	const promptTokens = Math.ceil(
		(totalChars - (measured?.chars ?? 0)) * (basis?.tokensPerChar ?? 0.3) + (measured?.tokens ?? 0),
	);
	const contextWindow =
		basis?.contextWindow ?? (await narratorWindow(narratorId, signal, deadline)) ?? undefined;
	if (signal.aborted || Date.now() >= deadline) return null;
	const contextPercent = contextWindow
		? Math.min((promptTokens / contextWindow) * 100, 100)
		: undefined;

	return {
		promptTokens,
		...(contextWindow != null ? { contextWindow } : {}),
		...(contextPercent != null ? { contextPercent } : {}),
		turnUsage: {
			prompt_tokens: promptTokens,
			input_tokens: promptTokens,
			...(contextWindow != null ? { context_window: contextWindow } : {}),
			is_estimated: true,
		},
	};
}
