import { MODEL_BINDING_PATTERN } from "@shared/model-selection";
import { z } from "zod";

const id = z
	.string()
	.trim()
	.min(1)
	.max(256)
	.refine((s) => !s.includes(":") && !Object.hasOwn(Object.prototype, s));
const source = z.string().min(3).max(1024).regex(MODEL_BINDING_PATTERN);
const name = z
	.string()
	.trim()
	.min(1)
	.max(80)
	.regex(/^[^\p{Cc}]+$/u);
const revision = z.string().min(1).max(128);
export const libraryChangeSchema = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("rename"), revision, modelId: id, name }),
	z.strictObject({ action: z.literal("move"), revision, source, targetId: id }),
	z.strictObject({ action: z.literal("split"), revision, source, name }),
	z.strictObject({ action: z.literal("dismiss"), revision, source }),
	z.strictObject({ action: z.literal("automatic"), revision, source, enabled: z.boolean() }),
	z.strictObject({ action: z.literal("undo"), revision }),
]);
