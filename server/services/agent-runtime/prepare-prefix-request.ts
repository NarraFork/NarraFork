import { parseReplyContext, type ReplyContext } from "@shared/reply-context";
import { toolDisplayName } from "@shared/tool-display-name";
import type { ModelHistoryPreparation } from "../../lib/model-history-preparation";
import { getToolMessageWithParams, type Locale } from "../../lib/prompt-i18n";
import {
	CONVERSATION_IDENTITY_REPREPARE_ATTEMPTS,
	isConversationIdentityChanged,
} from "../narrator-conversation-identity";
import {
	currentCompactMessageId,
	optionalToolDescription,
	PrefixContextChangedError,
	type ReconciledEpoch,
	reconcileEpoch,
	type ReconcileEpochInput,
} from "../narrator-epochs";
import { narratorService } from "../narrator-service";
import type { RuntimeHistoryOptions } from "./history";

export type RequestPrefixPrompt = NonNullable<ReconcileEpochInput["prompt"]>;
export interface RequestModelIdentity {
	readonly model: string;
	readonly provider: string;
}
type SourceMessages = Awaited<ReturnType<typeof narratorService.getModelHistorySinceLastCompact>>;

export interface PreparePrefixRequestOptions<
	Prompt extends RequestPrefixPrompt = RequestPrefixPrompt,
> {
	narratorId: string;
	locale: Locale;
	getReplyContext?: () => ReplyContext;
	/** Persist upstream identity before any prepared request can leave the runtime. */
	ensureRequestIdentity?: () => Promise<void>;
	/**
	 * Adopt the durable identity after a lost claim, so preparation can start over from
	 * current history. Without it a lost claim is reported to the caller as before.
	 */
	adoptRequestIdentity?: () => Promise<void>;
	getModel: () => string;
	getProvider: () => string;
	signal?: AbortSignal;
	preparation?: ModelHistoryPreparation;
	getToolLoading?: (identity: RequestModelIdentity) => RuntimeHistoryOptions["toolLoading"];
	refreshToolLoading?: (identity: RequestModelIdentity) => Promise<void>;
	/** Runs after tool refresh under the existing /load serialization queue. */
	buildPrefixPrompt?: (
		identity: RequestModelIdentity,
		replyContext: ReplyContext,
		preparation?: ModelHistoryPreparation,
	) => Promise<Prompt>;
}

export interface PreparedPrefixRequest<
	Prompt extends RequestPrefixPrompt = RequestPrefixPrompt,
> extends RequestModelIdentity {
	/** Exact builder result used for reconciliation, including caller-owned summary metadata. */
	prompt?: Prompt;
	reconciled?: ReconciledEpoch;
	toolLoading?: RuntimeHistoryOptions["toolLoading"];
	sourceMessages: SourceMessages;
}

/**
 * Prepare the same authoritative prefix for first requests, later turns and retries.
 * Snapshot construction and prompt collection have no fixed total wall-clock budget:
 * source reads also remain cancellable while progressing, without a fixed time cutoff.
 */
export async function preparePrefixRequest<Prompt extends RequestPrefixPrompt>(
	options: PreparePrefixRequestOptions<Prompt>,
): Promise<PreparedPrefixRequest<Prompt>> {
	const { narratorId, signal } = options;
	const replyContext = parseReplyContext(options.getReplyContext?.()) ?? {
		locale: options.locale,
		replyInUserLanguage: false,
	};
	const { locale } = replyContext;
	// A UI selection change is consumed by the loop's next model-switch boundary,
	// not by a queued prepare or a compact retry within this request.
	const identity: RequestModelIdentity = {
		model: options.getModel(),
		provider: options.getProvider(),
	};
	let identityReprepares = 0;
	// A lost identity claim means history or identity moved after this preparation read
	// it. Like a compact boundary change, that is a reason to prepare again, not to fail.
	const reprepareAfterLostClaim = async (error: unknown): Promise<void> => {
		if (
			!isConversationIdentityChanged(error) ||
			!options.adoptRequestIdentity ||
			++identityReprepares > CONVERSATION_IDENTITY_REPREPARE_ATTEMPTS
		)
			throw error;
		await options.adoptRequestIdentity();
	};
	const readHistory = () => {
		signal?.throwIfAborted();
		return narratorService.getModelHistorySinceLastCompact(narratorId, undefined, {
			signal,
			preparation: options.preparation,
		});
	};
	for (;;) {
		signal?.throwIfAborted();
		const capturedLoading = options.getToolLoading?.(identity);
		if (!capturedLoading) {
			// Compatibility for standalone callers without loading-aware prefix epochs.
			const sourceMessages = await readHistory();
			const prompt = await options.buildPrefixPrompt?.(identity, replyContext, options.preparation);
			try {
				await options.ensureRequestIdentity?.();
			} catch (error) {
				await reprepareAfterLostClaim(error);
				continue;
			}
			signal?.throwIfAborted();
			return { ...identity, sourceMessages, prompt };
		}
		// Production reconciliation reads its own authoritative source under the queue.
		// Only the older tool-only API needs a caller-supplied history view.
		let sourceMessages = options.buildPrefixPrompt ? undefined : await readHistory();
		let prompt: Prompt | undefined;
		try {
			const reconciled = await reconcileEpoch({
				narratorId,
				messages: sourceMessages ?? [],
				...capturedLoading,
				preparation: options.preparation,
				signal,
				...identity,
				refreshTools: async () => {
					await options.refreshToolLoading?.(identity);
					signal?.throwIfAborted();
					prompt = await options.buildPrefixPrompt?.(identity, replyContext, options.preparation);
					return { ...(options.getToolLoading?.(identity) ?? capturedLoading), prompt };
				},
				noticeText: (kind, toolName) =>
					kind === "tool_loaded"
						? getToolMessageWithParams("toolLoaded", locale, {
								toolName: toolDisplayName(toolName),
								toolDescription: optionalToolDescription(toolName, locale),
							})
						: getToolMessageWithParams("toolUnloaded", locale, {
								toolName: toolDisplayName(toolName),
							}),
			});
			signal?.throwIfAborted();
			if (reconciled.changed) sourceMessages = await readHistory();
			else sourceMessages = reconciled.sourceMessages ?? sourceMessages ?? (await readHistory());
			await options.ensureRequestIdentity?.();
			if (
				prompt?.compactMessageId !== undefined &&
				prompt.compactMessageId !== (await currentCompactMessageId(narratorId))
			)
				throw new PrefixContextChangedError();
			signal?.throwIfAborted();
			return {
				...identity,
				prompt,
				reconciled,
				toolLoading: { ...capturedLoading, ...reconciled.loading, epoch: reconciled.epoch },
				sourceMessages,
			};
		} catch (error) {
			if (!(error instanceof PrefixContextChangedError)) {
				await reprepareAfterLostClaim(error);
			}
			// The next reconciliation reloads the new compact view. An eager read here
			// would be thrown away before it could guard or build the next request.
		}
	}
}
