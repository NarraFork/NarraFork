import { ApiError, authorizedFetch, request } from "@frontend/lib/api/client";
import { type CanvasRef, isCanvasRef } from "@shared/canvas";
import { UI_MARKUP_LIMITS } from "@shared/gen-ui-markup";
import {
	type GenUiRequestDetail,
	type GenUiRequestReceipt,
	type GenUiRequestSubmission,
	readGenUiRequestFields,
} from "@shared/gen-ui-request";
import { boundedText, type GenUiFormAnswer } from "./kit-client";

export type RequestIdentity = Pick<GenUiRequestDetail, "narratorId" | "requestId" | "toolCallId">;
export class RequestUnavailable extends Error {}
export class RequestChanged extends Error {}
export class InvalidAnswer extends Error {}

const present = (value: unknown): value is string =>
	typeof value === "string" && !!value.trim() && value.trim() === value;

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
	if (typeof value !== "string" || !value.trim() || typeof message !== "string") return null;
	const output = readGenUiRequestFields(fields, message);
	return output ? { status: "submitted", fields: output, message } : null;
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
		if (response.status === 409 && (!answer || answer.contentVersion)) throw new RequestChanged();
		throw new Error("Request failed");
	}
	const text = await boundedText(response, answer ? 8 * 1024 : 128 * 1024);
	deadline.throwIfAborted();
	return JSON.parse(text);
}

export function matchesCanvas(ref: CanvasRef, detail: GenUiRequestDetail) {
	const { canvas } = detail;
	if (!canvas) return false;
	// A later show may provide a new authorized tool row for this same resource.
	return ref.canvasId !== undefined
		? canvas.canvasId === ref.canvasId
		: canvas.narratorId === ref.narratorId &&
				canvas.toolUseId === ref.toolUseId &&
				canvas.toolCallId === ref.toolCallId;
}

export async function loadCanvasRequest(ref: CanvasRef, signal: AbortSignal) {
	const query = new URLSearchParams(
		ref.canvasId
			? { canvasId: ref.canvasId }
			: { toolUseId: ref.toolUseId, toolCallId: ref.toolCallId },
	);
	const { request: detail } = await request<{ request: GenUiRequestDetail | null }>(
		`/narrators/${encodeURIComponent(ref.narratorId)}/gen-ui/canvas-request?${query}`,
		{ signal, cache: "no-store", redirect: "error", maxResponseBytes: 128 * 1024 },
	).catch((error) => {
		if (error instanceof ApiError && error.status === 409) throw new RequestChanged();
		throw error;
	});
	if (detail === null) return null;
	assertRequestDetail(detail);
	if (detail.status !== "open" || !matchesCanvas(ref, detail)) throw new RequestUnavailable();
	return detail;
}

export async function loadRequest(identity: RequestIdentity, signal: AbortSignal) {
	const detail: GenUiRequestDetail = await requestJson(identity, signal);
	assertRequestDetail(detail);
	if (
		detail.narratorId !== identity.narratorId ||
		detail.requestId !== identity.requestId ||
		detail.toolCallId !== identity.toolCallId
	)
		throw new RequestUnavailable();
	return detail;
}

export function assertRequestDetail(detail: GenUiRequestDetail) {
	if (
		!detail ||
		!present(detail.narratorId) ||
		!present(detail.requestId) ||
		!present(detail.toolCallId) ||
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
			(detail.canvas !== undefined
				? !isCanvasRef(detail.canvas) || detail.source !== undefined
				: typeof detail.source !== "string" ||
					!detail.source.trim() ||
					detail.source.length > UI_MARKUP_LIMITS.sourceChars) ||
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
		if (
			error instanceof InvalidAnswer ||
			error instanceof RequestUnavailable ||
			error instanceof RequestChanged
		)
			throw error;
	}
	// A lost or malformed response does not establish whether the write succeeded.
	return null;
}
