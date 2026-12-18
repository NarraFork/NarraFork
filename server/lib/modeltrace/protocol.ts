import type { ModelTraceResultBlock } from "@shared/modeltrace-result";

export const MODELTRACE_MAX_TEXT_LENGTH = 10_000;
export const MODELTRACE_RESULT_LIMIT = 5;
/**
 * A degraded or rerouted model can keep listing numbers far past the requested ~300.
 * Sampling stops and the sample fails once a reply holds more numbers than this.
 */
export const MODELTRACE_MAX_NUMBERS = 1000;
export type ModelTraceOutput = { text: string; expected_count: number };
export type Ranking = Required<Pick<ModelTraceResultBlock, "decision" | "results">> & {
	acceptedSampleIndexes?: number[];
};
export type WorkerReply = { type: "ranked"; ranking: Ranking } | { type: "unavailable" };

/**
 * Counts numbers (runs of ASCII digits, like the detector's `\d+`) across streamed
 * chunks. A number split between two chunks counts once.
 */
export function createNumberCounter(): (chunk: string) => number {
	let count = 0;
	let inDigits = false;
	return (chunk) => {
		for (let index = 0; index < chunk.length; index++) {
			const code = chunk.charCodeAt(index);
			const digit = code >= 48 && code <= 57;
			if (digit && !inDigits) count++;
			inDigits = digit;
		}
		return count;
	};
}

export function validOutputs(outputs: ModelTraceOutput[]): boolean {
	return (
		Array.isArray(outputs) &&
		outputs.length <= 3 &&
		outputs.every(
			(output) =>
				output &&
				typeof output.text === "string" &&
				output.text.length <= MODELTRACE_MAX_TEXT_LENGTH &&
				Number.isInteger(output.expected_count) &&
				output.expected_count >= 292 &&
				output.expected_count <= 332,
		)
	);
}

export function isRanking(value: unknown): value is Ranking {
	if (!value || typeof value !== "object") return false;
	const { decision, results, acceptedSampleIndexes } = value as Partial<Ranking>;
	if (
		acceptedSampleIndexes !== undefined &&
		(!Array.isArray(acceptedSampleIndexes) ||
			acceptedSampleIndexes.length > 3 ||
			new Set(acceptedSampleIndexes).size !== acceptedSampleIndexes.length ||
			!acceptedSampleIndexes.every((index) => Number.isInteger(index) && index >= 0 && index < 3))
	)
		return false;
	if (!Array.isArray(results)) return false;
	if (decision === "unscorable" || decision === "not_model") return results.length === 0;
	return (
		(decision === "scored" || decision === "partial") &&
		results.length > 0 &&
		results.length <= MODELTRACE_RESULT_LIMIT &&
		results.every(
			(row) =>
				row &&
				typeof row.model === "string" &&
				row.model.length <= 256 &&
				typeof row.displayName === "string" &&
				row.displayName.length <= 256 &&
				((decision === "scored" && row.probability === null) ||
					(typeof row.probability === "number" &&
						Number.isFinite(row.probability) &&
						row.probability >= 0 &&
						row.probability <= 1)),
		)
	);
}
