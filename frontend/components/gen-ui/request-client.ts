import { authorizedFetch } from "@frontend/lib/api/client";
import { UI_MARKUP_LIMITS, UI_STATE_NAME } from "@shared/gen-ui-markup";
import type {
	GenUiRequestDetail,
	GenUiRequestReceipt,
	GenUiRequestSubmission,
} from "@shared/gen-ui-request";
import { QUESTION_ANSWER_MAX_BYTES } from "@shared/question-protocol";
import { boundedText, type GenUiFormAnswer } from "./kit-client";

export type RequestIdentity = Pick<GenUiRequestDetail, "narratorId" | "requestId" | "toolCallId">;
export class RequestUnavailable extends Error {}
export class RequestChanged extends Error {}
export class InvalidAnswer extends Error {}

const present = (value: unknown): value is string =>
	typeof value === "string" && !!value.trim() && value.trim() === value;

function isField(value: unknown) {
	return (
		value === null ||
		typeof value === "boolean" ||
		Number.isFinite(value) ||
		(typeof value === "string" && value.length <= 2000)
	);
}

/** Unlike legacy chat and wait forms, a durable answer must not be trimmed to fit. */
export function readRequestAnswer({
	value,
	fields,
	message,
}: {
	value?: unknown;
	fields?: unknown;
	message?: unknown;
}): GenUiFormAnswer | null {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		typeof message !== "string" ||
		message.length > 2000 ||
		!fields ||
		typeof fields !== "object" ||
		Array.isArray(fields)
	)
		return null;
	const prototype = Object.getPrototypeOf(fields);
	if (prototype !== null && prototype !== Object.prototype) return null;
	const names = Object.keys(fields);
	if (names.length < 1 || names.length > 200) return null;
	// Keep the serialized order stable when the same answer is retried from another frame.
	const output: Record<string, unknown> = {};
	const encoder = new TextEncoder();
	let room = QUESTION_ANSWER_MAX_BYTES;
	for (const name of names.sort()) {
		if (
			!UI_STATE_NAME.test(name) ||
			name.startsWith("__nf") ||
			name === "prototype" ||
			Object.hasOwn(Object.prototype, name)
		)
			return null;
		const field = (fields as Record<string, unknown>)[name];
		if (Array.isArray(field) ? field.length > 200 || !field.every(isField) : !isField(field))
			return null;
		room -= encoder.encode(JSON.stringify(field)).length;
		if (room < 0) return null;
		output[name] = field;
	}
	if (
		encoder.encode(JSON.stringify({ fields: output, message })).length > QUESTION_ANSWER_MAX_BYTES
	)
		return null;
	return { status: "submitted", fields: output, message };
}

async function requestJson(
	{ narratorId, requestId }: RequestIdentity,
	signal: AbortSignal,
	answer?: GenUiRequestSubmission,
) {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
	const response = await authorizedFetch(
		`/api/narrators/${encodeURIComponent(narratorId)}/gen-ui/requests/${encodeURIComponent(requestId)}`,
		{
			method: answer ? "POST" : "GET",
			headers: answer ? { "Content-Type": "application/json" } : undefined,
			body: answer ? JSON.stringify(answer) : undefined,
			cache: "no-store",
			redirect: "error",
			signal: deadline,
		},
	);
	if (response.status !== 200) {
		void response.body?.cancel().catch(() => {});
		if (answer && [400, 413, 422].includes(response.status)) throw new InvalidAnswer();
		if ([401, 403, 404, 410].includes(response.status)) throw new RequestUnavailable();
		if (!answer && response.status === 409) throw new RequestChanged();
		throw new Error("Request failed");
	}
	const text = await boundedText(response, answer ? 8 * 1024 : 128 * 1024);
	deadline.throwIfAborted();
	return JSON.parse(text);
}

export async function loadRequest(identity: RequestIdentity, signal: AbortSignal) {
	const detail: GenUiRequestDetail = await requestJson(identity, signal);
	if (
		!detail ||
		detail.narratorId !== identity.narratorId ||
		detail.requestId !== identity.requestId ||
		detail.toolCallId !== identity.toolCallId ||
		!present(detail.toolUseId) ||
		typeof detail.title !== "string" ||
		!detail.title.trim() ||
		typeof detail.context !== "string" ||
		!Number.isSafeInteger(detail.revision) ||
		detail.revision < 1 ||
		!Number.isSafeInteger(detail.assignmentVersion) ||
		detail.assignmentVersion < 1
	)
		throw new RequestUnavailable();
	if (detail.status === "open") {
		if (
			typeof detail.source !== "string" ||
			!detail.source.trim() ||
			detail.source.length > UI_MARKUP_LIMITS.sourceChars ||
			detail.submissionId !== null ||
			detail.answerMessageId !== null ||
			detail.decidedAt !== null
		)
			throw new RequestUnavailable();
	} else if (
		!(["answered", "dismissed", "withdrawn"] as const).includes(detail.status) ||
		detail.source !== undefined ||
		(detail.status !== "withdrawn" &&
			(!present(detail.answerMessageId) || !present(detail.decidedAt)))
	)
		throw new RequestUnavailable();
	return detail;
}

/** The POST receipt is bound to the submission. GET also names both versions. */
export function confirmedStatus(
	data: GenUiRequestReceipt | GenUiRequestDetail,
	answer: GenUiRequestSubmission,
): GenUiRequestReceipt["status"] | undefined {
	const status = answer.status === "submitted" ? "answered" : "dismissed";
	if (
		data.submissionId === answer.submissionId &&
		data.status === status &&
		(!("revision" in data) || data.revision === answer.revision) &&
		(!("assignmentVersion" in data) || data.assignmentVersion === answer.assignmentVersion)
	)
		return status;
}

export async function submitRequest(
	request: GenUiRequestDetail,
	answer: GenUiRequestSubmission,
	signal: AbortSignal,
) {
	try {
		const receipt: GenUiRequestReceipt = await requestJson(request, signal, answer);
		if (
			receipt?.ok === true &&
			receipt.requestId === request.requestId &&
			present(receipt.answerMessageId) &&
			confirmedStatus(receipt, answer)
		)
			return receipt;
	} catch (error) {
		if (error instanceof InvalidAnswer || error instanceof RequestUnavailable) throw error;
	}
	// A lost or malformed response does not establish whether the write succeeded.
	return null;
}
