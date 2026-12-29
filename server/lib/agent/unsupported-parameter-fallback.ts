import { logger } from "../logger";

/**
 * Endpoints that reject individual request fields outright.
 *
 * Observed on NUG's Responses-compatible gateway (and still relevant for other
 * optional fields that a relay may reject even when Codex endpoints no longer
 * attach `max_output_tokens`):
 *
 *   upstream status 400: {"detail":"Unsupported parameter: max_output_tokens"}
 *
 * Without a strip-and-retry the whole turn dies even though the model is fine —
 * the same class of failure as `reasoning-mandatory-fallback`, for a different
 * parameter.
 *
 * The learned set is per-process and in-memory on purpose. Losing it on restart
 * costs one extra rejected attempt; persisting it would keep suppressing a
 * parameter long after the gateway (or its upstream) started accepting it.
 *
 * Per model: rejected field → the field to send instead, or null to omit it.
 */
const unsupportedParametersByModel = new Map<string, Map<string, string | null>>();

/** Chat Completions spells its output limit two ways; an endpoint may accept only one. */
const OUTPUT_LIMIT_ALIASES: Record<string, string> = {
	max_tokens: "max_completion_tokens",
	max_completion_tokens: "max_tokens",
};

/**
 * Two, because a renamed output limit can itself be refused: the second retry
 * then drops it, so an endpoint that takes neither spelling still gets through.
 */
export const MAX_PARAMETER_RETRIES = 2;

/**
 * Bound the learned map. Keys are caller-supplied model ids, so an unbounded
 * map is a slow leak in a long-lived process.
 */
const MAX_REMEMBERED_MODELS = 200;

/** Observed shapes: `Unsupported parameter: foo`, `Unsupported parameter: "foo"`. */
const UNSUPPORTED_PARAMETER_PATTERN =
	/unsupported parameter:?\s*["'`]?([A-Za-z0-9_.-]{1,64})["'`]?/i;

/** Extract the rejected parameter name from provider/gateway error text. */
export function parseUnsupportedParameter(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const match = UNSUPPORTED_PARAMETER_PATTERN.exec(text);
	return match?.[1];
}

/** Test seam: forget everything learned so far. */
export function resetUnsupportedParameterMemory(): void {
	unsupportedParametersByModel.clear();
}

/** Whether this model already rejected the given request field. */
export function modelRejectsParameter(model: string, parameter: string): boolean {
	return unsupportedParametersByModel.get(model)?.has(parameter) ?? false;
}

function rememberUnsupportedParameter(
	model: string,
	parameter: string,
	replacement: string | null,
): void {
	let learned = unsupportedParametersByModel.get(model);
	if (!learned) {
		if (unsupportedParametersByModel.size >= MAX_REMEMBERED_MODELS) {
			// Drop the oldest insertion (Map preserves order) rather than clearing
			// everything, so the busiest models keep their learned state.
			const oldest = unsupportedParametersByModel.keys().next();
			if (!oldest.done) unsupportedParametersByModel.delete(oldest.value);
		}
		learned = new Map();
		unsupportedParametersByModel.set(model, learned);
	}
	learned.set(parameter, replacement);
}

/** Remove a field, carrying its value over to `replacement` when there is one. */
function dropParameter(
	body: Record<string, unknown>,
	parameter: string,
	replacement: string | null,
): void {
	if (replacement) body[replacement] = body[parameter];
	delete body[parameter];
}

/** The other spelling of the output limit, when the error says to use it ("Use 'x' instead"). */
function suggestedReplacement(model: string, parameter: string, err: unknown): string | null {
	const alias = OUTPUT_LIMIT_ALIASES[parameter];
	if (!alias || modelRejectsParameter(model, alias)) return null;
	const suggestion = new RegExp(`\\buse\\s+["'\`]?${alias}\\b`, "i");
	return errorTextCandidates(err).some((text) => suggestion.test(text)) ? alias : null;
}

/**
 * An output limit we renamed ourselves, refused in whatever words the endpoint
 * uses ("Unrecognized request argument supplied: …"). Before the rename existed
 * the limit was simply dropped and the request went through; keep that outcome.
 */
function rejectedRename(
	body: Record<string, unknown>,
	model: string,
	err: unknown,
): string | undefined {
	for (const replacement of unsupportedParametersByModel.get(model)?.values() ?? []) {
		if (
			replacement &&
			replacement in body &&
			errorTextCandidates(err).some((text) => text.includes(replacement))
		) {
			return replacement;
		}
	}
	return undefined;
}

/**
 * Strip (or, for an output limit, rename) the field this error rejected and
 * remember it for `model`. Returns true when the body changed (callers may then retry).
 */
export function stripUnsupportedParameter(
	body: Record<string, unknown>,
	model: string,
	err: unknown,
): boolean {
	const parameter = unsupportedParameterFromError(err) ?? rejectedRename(body, model, err);
	if (!parameter || !(parameter in body)) return false;
	// This is an execution restriction, not an optional hint. Fail instead of enabling tools.
	if (parameter === "tool_choice" && body.tool_choice === "none") return false;
	const replacement = suggestedReplacement(model, parameter, err);
	dropParameter(body, parameter, replacement);
	rememberUnsupportedParameter(model, parameter, replacement);
	logger.warn("Endpoint rejected a request parameter; changing it for retry", {
		model,
		parameter,
		replacement,
		error: err instanceof Error ? err.message : String(err),
	});
	return true;
}

/**
 * Drop or rename every field this model is known to reject. Applied before every
 * send so a later request never re-pays the doomed first attempt.
 */
export function omitUnsupportedParameters(body: Record<string, unknown>, model: string): void {
	// Insertion order: a rename is learned before its replacement can be rejected.
	for (const [parameter, replacement] of unsupportedParametersByModel.get(model) ?? []) {
		if (parameter in body) dropParameter(body, parameter, replacement);
	}
}

/** Collect human-readable provider text from an error graph (bounded depth). */
function errorTextCandidates(err: unknown): string[] {
	if (err == null) return [];
	if (typeof err !== "object") return [String(err)];
	const obj = err as Record<string, unknown>;
	const nested =
		obj.error && typeof obj.error === "object" ? (obj.error as Record<string, unknown>) : undefined;
	const cause =
		obj.cause && typeof obj.cause === "object" ? (obj.cause as Record<string, unknown>) : undefined;
	const diagnostics =
		obj.diagnostics && typeof obj.diagnostics === "object"
			? (obj.diagnostics as Record<string, unknown>)
			: undefined;
	return [
		obj.message,
		typeof obj.error === "string" ? obj.error : undefined,
		nested?.message,
		cause?.message,
		diagnostics?.message,
		diagnostics?.responseSnippet,
		typeof diagnostics?.reason === "string" ? diagnostics.reason : undefined,
	].filter((value): value is string => typeof value === "string" && value.length > 0);
}

/** The parameter this error rejected, if any. */
export function unsupportedParameterFromError(err: unknown): string | undefined {
	for (const text of errorTextCandidates(err)) {
		const parameter = parseUnsupportedParameter(text);
		if (parameter) return parameter;
	}
	return undefined;
}

export function isUnsupportedParameterError(err: unknown): boolean {
	return unsupportedParameterFromError(err) !== undefined;
}

/**
 * Run a request, transparently recovering from an endpoint that rejects an
 * optional request field (e.g. `max_output_tokens` on Responses-compatible
 * relays).
 *
 * Only fields present on the body can be stripped. A field the caller never
 * sent is not this failure mode. The outcome is remembered for `model`, so
 * subsequent requests start from the accepted shape.
 */
export async function withUnsupportedParameterFallback<T>(
	model: string,
	body: Record<string, unknown>,
	run: (body: Record<string, unknown>) => Promise<T>,
): Promise<T> {
	omitUnsupportedParameters(body, model);
	for (let retry = 0; ; retry++) {
		try {
			return await run(body);
		} catch (err) {
			if (retry >= MAX_PARAMETER_RETRIES || !stripUnsupportedParameter(body, model, err)) throw err;
		}
	}
}
