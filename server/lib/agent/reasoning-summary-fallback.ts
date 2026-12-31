import { logger } from "../logger";

/**
 * Responses upstreams that will not take back their own uncredentialed summaries.
 *
 * A non-strict model's `summary_text` reasoning is replayed as a reasoning item, so
 * the model does not read its earlier thinking as part of its answers. Most relays
 * accept that, but an endpoint may demand `encrypted_content`, or look the item id up
 * in a store the request opted out of. Those get the summary as assistant text, which
 * they accepted before.
 *
 * Per process and in memory, like `unsupported-parameter-fallback`: a restart costs one
 * extra rejected attempt, while persisting would outlive a fixed upstream.
 */
const refusedByModel = new Set<string>();
/** Keys are caller-supplied model ids; bound the set in a long-lived process. */
const MAX_REMEMBERED_MODELS = 200;

/** An upstream that names the problem, whatever status it uses. */
const REFUSAL_PATTERN =
	/\breasoning[ _.](?:item|content|summary)|summary_text|encrypted_content|\brs_\w|items are not persisted/i;

type InputItem = {
	type?: unknown;
	summary?: Array<{ text?: unknown }>;
	encrypted_content?: unknown;
};

function summaryText(item: unknown): string | undefined {
	const { type, summary, encrypted_content } = (item ?? {}) as InputItem;
	if (type !== "reasoning" || encrypted_content || !Array.isArray(summary)) return undefined;
	const text = summary.flatMap((part) => (typeof part?.text === "string" ? [part.text] : []));
	return text.join("\n\n").trim() || undefined;
}

/** Turn uncredentialed summary items into assistant text. Returns whether any changed. */
function summariesToText(body: Record<string, unknown>): boolean {
	if (!Array.isArray(body.input)) return false;
	let changed = false;
	body.input = body.input.map((item: unknown) => {
		const text = summaryText(item);
		if (!text) return item;
		changed = true;
		return { role: "assistant", content: [{ type: "output_text", text }] };
	});
	return changed;
}

/** Test seam: forget everything learned so far. */
export function resetReasoningSummaryMemory(): void {
	refusedByModel.clear();
}

/** Applied before the first send, so later requests skip the doomed attempt. */
export function omitRefusedReasoningSummaries(body: Record<string, unknown>, model: string): void {
	if (refusedByModel.has(model)) summariesToText(body);
}

/** Whether an error inside a 200 stream names the summaries this request replays. */
export function bodyRefusedForSummaries(
	body: Record<string, unknown>,
	message: string | undefined,
): boolean {
	return (
		REFUSAL_PATTERN.test(message ?? "") &&
		Array.isArray(body.input) &&
		body.input.some((item) => summaryText(item) !== undefined)
	);
}

/**
 * Whether this failure may be the upstream refusing replayed summaries; if so the body
 * is changed for one retry. Relays often hide the reason, so any 400 or 422 qualifies.
 */
export function retryWithoutReasoningSummaries(
	body: Record<string, unknown>,
	error: unknown,
): boolean {
	const { status, message } = (error ?? {}) as { status?: unknown; message?: unknown };
	if (status !== 400 && status !== 422 && !REFUSAL_PATTERN.test(String(message ?? "")))
		return false;
	return summariesToText(body);
}

/** Call once the retry was accepted; before that the summaries are only a suspect. */
export function rememberRefusedReasoningSummaries(model: string): void {
	if (refusedByModel.has(model)) return;
	const oldest = refusedByModel.values().next();
	if (refusedByModel.size >= MAX_REMEMBERED_MODELS && !oldest.done)
		refusedByModel.delete(oldest.value);
	refusedByModel.add(model);
	logger.warn("Endpoint refused replayed reasoning summaries; sending them as text", { model });
}
