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
} & (
	| { status: "submitted"; fields: Record<string, unknown>; message: string }
	| { status: "closed" }
);

export interface GenUiRequestReceipt {
	ok: true;
	requestId: string;
	submissionId: string;
	answerMessageId: string;
	status: "answered" | "dismissed";
}
