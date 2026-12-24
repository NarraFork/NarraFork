import { FOLLOW_PARENT_MODEL, parseModelSelection } from "@shared/model-selection";
import { and, inArray, isNull } from "drizzle-orm";
import { db } from "../db";
import { narratorMessages } from "../db/schema";
import { readQueryFirst } from "../db/worker-read";
import type { Locale } from "../lib/prompt-i18n";
import { RUNTIME_SOURCE_COLUMNS } from "../lib/runtime-source";
import {
	FOLLOW_DEFAULT_MODEL,
	FOLLOW_SUMMARY_MODEL,
	getModelContextWindow,
	getSettingsRevision,
	getSummaryModelContextWindowDetail,
	resolveProvider,
} from "../lib/settings";
import { captureCompactBasis, getLiveContextCharacters } from "./narrator-context-composition";
import { narratorService } from "./narrator-service";
import { activeNarrators, getNarratorRuntimeModel } from "./narrator-session-state";
import { resolveSubagentModelInheritance } from "./subagent-model";

type CompactBasis = NonNullable<Awaited<ReturnType<typeof captureCompactBasis>>>;

/** The calibration belongs to the marker, not the old summary text. Reuse it on edits
 * without carrying over the primary model's exact output count or the old window. */
export function readCompactBasis(usage: unknown): CompactBasis | undefined {
	const saved = (usage as { compact_basis?: Partial<CompactBasis> } | null)?.compact_basis;
	if (!saved) return;
	const { systemChars, toolsChars, tokensPerChar } = saved;
	if (
		systemChars == null ||
		!Number.isSafeInteger(systemChars) ||
		systemChars < 0 ||
		toolsChars == null ||
		!Number.isSafeInteger(toolsChars) ||
		toolsChars < 0 ||
		(tokensPerChar !== undefined && (!Number.isFinite(tokensPerChar) || tokensPerChar <= 0))
	)
		return;
	return { systemChars, toolsChars, tokensPerChar };
}

export interface NarratorHistoryTokenEstimate {
	promptTokens: number;
	contextWindow?: number;
	contextPercent?: number;
	turnUsage: {
		prompt_tokens: number;
		input_tokens: number;
		context_window?: number;
		compact_basis?: CompactBasis;
		is_estimated: true;
	};
}

export interface CompactEstimateOptions {
	signal?: AbortSignal;
	deadline?: number;
	basis?: CompactBasis | null;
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
	const recent = getNarratorRuntimeModel(narratorId, narrator.model || FOLLOW_DEFAULT_MODEL);
	if (
		recent &&
		narrator.model !== FOLLOW_PARENT_MODEL &&
		recent.settingsRevision === getSettingsRevision()
	) {
		return getModelContextWindow(recent.model, recent.provider);
	}
	// Read the current reference without dispatching a request or changing its binding.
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
	const selection = parseModelSelection(model);
	const provider =
		selection?.kind === "pin"
			? selection.provider
			: selection?.kind === "legacy"
				? resolveProvider(model)
				: "";
	return getModelContextWindow(model, provider);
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
	const live = await getLiveContextCharacters(narratorId, signal, async (ids) => {
		// A legacy import's NULL stats look identical to a genuinely empty turn in
		// the numeric index. Probe only ambiguous IDs, never load message bodies.
		const missing = await readQueryFirst(
			db
				.select({ id: narratorMessages.id })
				.from(narratorMessages)
				.where(and(inArray(narratorMessages.id, ids), isNull(narratorMessages.contextCharsJson)))
				.limit(1),
			{ executionPolicy: "worker-required", signal, deadlineAt: deadline, maxRows: 1 },
		);
		if (missing) throw new Error(`Missing character counts for retained message ${missing.id}`);
	});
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
	// A followed model, its window override, or the default may have changed since the snapshot.
	const contextWindow = (await narratorWindow(narratorId, signal, deadline)) ?? undefined;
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
			...(basis && { compact_basis: basis }),
			is_estimated: true,
		},
	};
}
