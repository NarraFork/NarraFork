import type { CanvasRef } from "./canvas";
import { UI_STATE_NAME } from "./gen-ui-markup";
import { QUESTION_ANSWER_MAX_BYTES, questionBytes } from "./question-protocol";

/** A frozen, built-in-only input definition. Never reconstructed from a mutable workspace. */
export interface GenUiRequestDefinition {
	version: 1;
	title: string;
	context: string;
	source: string;
	size?: "sm" | "md" | "lg";
}

export interface GenUiRequestDetail {
	requestId: string;
	narratorId: string;
	toolCallId: string;
	toolUseId: string;
	revision: number;
	assignmentVersion: number;
	status: "open" | "answered" | "dismissed" | "withdrawn";
	title: string;
	context: string;
	/** Where the answer is collected, never the recipient. The request IDs above belong to the asker. */
	canvas?: CanvasRef;
	/** Open canvases only: hash of the authorized source and kit, not the form schema revision. */
	contentVersion?: string;
	source?: string;
	size?: GenUiRequestDefinition["size"];
	answerMessageId: string | null;
	submissionId: string | null;
	decidedAt: string | null;
}

export type GenUiRequestSubmission = {
	submissionId: string;
	revision: number;
	assignmentVersion: number;
	/** Required for a canvas: the hash of what the person actually saw. */
	contentVersion?: string;
} & (
	{ status: "submitted"; fields: Record<string, unknown>; message: string } | { status: "closed" }
);

export const REQUEST_FIELD_LIMITS = { fields: 200, items: 200, text: 2000 } as const;

export function isRequestFieldName(name: string) {
	return (
		UI_STATE_NAME.test(name) &&
		!name.startsWith("__nf") &&
		name !== "prototype" &&
		!Object.hasOwn(Object.prototype, name)
	);
}

/** Canvas content can change after opening. Validate data, not the current app's controls.
 * The sandbox and server both reject over-budget values rather than truncating them. */
export function readGenUiRequestFields(
	fields: unknown,
	message: unknown,
): Record<string, unknown> | null {
	if (
		typeof message !== "string" ||
		message.length > REQUEST_FIELD_LIMITS.text ||
		!fields ||
		typeof fields !== "object" ||
		Array.isArray(fields)
	)
		return null;
	const prototype = Object.getPrototypeOf(fields);
	if (prototype !== null && prototype !== Object.prototype) return null;
	const names = Object.keys(fields);
	if (!names.length || names.length > REQUEST_FIELD_LIMITS.fields) return null;
	let remaining = QUESTION_ANSWER_MAX_BYTES;
	const scalar = (value: unknown) => {
		if (!(
			value === null ||
			typeof value === "boolean" ||
			Number.isFinite(value) ||
			(typeof value === "string" && value.length <= REQUEST_FIELD_LIMITS.text)
		))
			return false;
		// A cheap lower bound avoids serializing a huge frame payload or allocating
		// an encoder per scalar. Count the exact UTF-8 JSON bytes once below.
		remaining -= typeof value === "string" ? value.length + 2 : 1;
		return remaining >= 0;
	};
	// Keep retries stable across frames and object insertion orders.
	const output: Record<string, unknown> = {};
	for (const name of names.sort()) {
		if (!isRequestFieldName(name)) return null;
		const field = (fields as Record<string, unknown>)[name];
		if (
			Array.isArray(field)
				? field.length > REQUEST_FIELD_LIMITS.items || !Array.from(field).every(scalar)
				: !scalar(field)
		)
			return null;
		output[name] = field;
	}
	return questionBytes({ fields: output, message }) <= QUESTION_ANSWER_MAX_BYTES ? output : null;
}

export interface GenUiRequestReceipt {
	ok: true;
	requestId: string;
	submissionId: string;
	answerMessageId: string;
	status: "answered" | "dismissed";
}
