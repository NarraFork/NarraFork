/**
 * Recovery from an upstream that refuses a request body as too large.
 *
 * Size is about bytes, not tokens: images and media dominate it, so the oldest ones are left
 * out of the model's requests from here on and the turn is sent again. What is left out is
 * recorded as a notice row, which the history projection reads back
 * (`lib/agent/projection/omitted-media.ts`); the stored messages are not touched.
 */

import { buildAdapterHistory } from "../lib/agent/history-build";
import {
	encodedPayloadLengths,
	listProjectedMedia,
	MEDIA_OMITTED_SOURCE,
	selectMediaToOmit,
} from "../lib/agent/projection/omitted-media";
import type { ProviderResolution } from "../lib/agent/provider";
import { logger } from "../lib/logger";
import type { Locale } from "../lib/prompt-i18n";
import { sideCarBodyWithText } from "../lib/sidecar-templates";
import { detachModelRows } from "./agent-runtime/history";
import { deliverInjection } from "./narrator-injection";
import { narratorService } from "./narrator-service";

export const REQUEST_BODY_TOO_LARGE = "request_body_too_large";

/**
 * How many times one run may leave out media the model has not received. A model that keeps
 * reading back a file the upstream never accepts makes progress on every step, so nothing
 * else ends that exchange.
 */
export const MAX_UNDELIVERED_MEDIA_OMISSIONS = 8;

export type RequestTooLargeOutcome =
	| { action: "retry"; undelivered: boolean }
	| { action: "failed"; reason: "no_media_left" | "too_many_undelivered" };

export async function omitMediaFromOversizedRequest(options: {
	narratorId: string;
	resolved: Pick<ProviderResolution, "adapter" | "provider" | "model">;
	locale: Locale;
	/** Undelivered omissions already made in this run. */
	undeliveredOmissions: number;
}): Promise<RequestTooLargeOutcome> {
	const { narratorId, resolved } = options;
	const [history, placement] = await Promise.all([
		narratorService.getModelHistorySinceLastCompact(narratorId),
		narratorService.ownTurnPlacement(narratorId),
	]);
	const rows = detachModelRows(history, placement);
	// Whether an adapter sends tool images, generated images or a given modality depends on its
	// protocol and settings, so what counts is what its request really holds.
	const request = await buildAdapterHistory(resolved.adapter, rows, resolved, { narratorId });
	const media = await listProjectedMedia(rows, narratorId, encodedPayloadLengths(request.history));
	const omitted = selectMediaToOmit(media);
	const undelivered = omitted.some((item) => item.undelivered);
	const reason = !omitted.length
		? ("no_media_left" as const)
		: undelivered && options.undeliveredOmissions >= MAX_UNDELIVERED_MEDIA_OMISSIONS
			? ("too_many_undelivered" as const)
			: undefined;
	logger.warn("Upstream refused the request body as too large", {
		narratorId,
		model: resolved.model,
		mediaCount: media.length,
		mediaBytes: media.reduce((sum, item) => sum + item.bytes, 0),
		omittedCount: reason ? 0 : omitted.length,
		omittedBytes: reason ? 0 : omitted.reduce((sum, item) => sum + item.bytes, 0),
		undelivered,
		...(reason ? { givingUp: reason } : {}),
	});
	if (reason) return { action: "failed", reason };
	await deliverInjection(narratorId, {
		source: MEDIA_OMITTED_SOURCE,
		...sideCarBodyWithText(
			MEDIA_OMITTED_SOURCE,
			{ kind: "mediaOmitted", items: omitted.map(({ bytes: _bytes, ...item }) => item) },
			options.locale,
		),
		locale: options.locale,
	});
	return { action: "retry", undelivered };
}
