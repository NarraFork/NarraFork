import type { GenUiRequestSubmission } from "@shared/gen-ui-request";
import { z } from "zod/v4";

/** The one Canvas route that takes a path; the service only accepts it inside `knowledge/`. */
export const knowledgeCanvasQuerySchema = z.strictObject({
	deviceId: z.string().min(1).max(200),
	path: z.string().min(1).max(4096),
});

// The envelope is transport-level. The immutable request binds exact field names,
// allowed values, types and submit labels in the service.
const requestClaim = {
	submissionId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
	revision: z.number().int().positive(),
	assignmentVersion: z.number().int().positive(),
	contentVersion: z
		.string()
		.regex(/^[0-9a-f]{64}$/)
		.optional(),
};
export const genUiRequestSubmissionSchema: z.ZodType<GenUiRequestSubmission> = z.discriminatedUnion(
	"status",
	[
		z.strictObject({ ...requestClaim, status: z.literal("closed") }),
		z.strictObject({
			...requestClaim,
			status: z.literal("submitted"),
			message: z.string(),
			fields: z.custom<Record<string, unknown>>(
				(value) => value !== null && typeof value === "object" && !Array.isArray(value),
			),
		}),
	],
);
