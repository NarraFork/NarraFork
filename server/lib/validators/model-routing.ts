import { ROUTING_FACTORS } from "@shared/model-routing";
import { MODEL_BINDING_PATTERN } from "@shared/model-selection";
import { z } from "zod";

const modelId = z
	.string()
	.trim()
	.min(1)
	.max(256)
	.refine(
		(id) => !id.includes(":") && !Object.hasOwn(Object.prototype, id),
		"Expected a catalog model id without the auto: prefix",
	);
const revision = z.string().min(1).max(128);
const unique = (values: string[]) => new Set(values).size === values.length;
const smart = z.strictObject({
	mode: z.literal("smart"),
	factors: z
		.array(z.enum(ROUTING_FACTORS))
		.max(ROUTING_FACTORS.length)
		.refine(unique, "Duplicate sorting factor"),
});
export const routingRuleSchema = z.discriminatedUnion("mode", [
	smart,
	z.strictObject({
		mode: z.literal("ordered"),
		sources: z
			.array(z.string().trim().min(3).max(1024).regex(MODEL_BINDING_PATTERN))
			.min(1)
			.max(256)
			.refine(unique, "Duplicate source"),
	}),
]);
export const routingQuerySchema = z.strictObject({
	modelId: modelId.optional(),
	stickyProvider: z.string().trim().min(1).max(128).optional(),
});
const target = { scope: z.enum(["global", "model"]), rule: routingRuleSchema.nullable() };
function allowed(change: { scope: string; modelId?: string; rule: { mode: string } | null }) {
	return change.scope === "model" ? !!change.modelId : change.rule?.mode !== "ordered";
}
const error = "Model exceptions need a model id; the default rule must use smart sorting";
export const routingChangeSchema = routingQuerySchema.extend(target).refine(allowed, error);
export const routingSaveSchema = routingQuerySchema
	.extend({ ...target, revision })
	.refine(allowed, error);
export const routingUndoSchema = routingQuerySchema.extend({ revision });
export const modelRoutingSettingsSchema = z
	.strictObject({
		revision,
		defaultRule: smart.optional(),
		overrides: z
			.record(modelId, routingRuleSchema)
			.refine((v) => Object.keys(v).length <= 500, "Too many model routing exceptions"),
		undo: z
			.strictObject({ ...target, modelId: modelId.optional() })
			.refine(allowed, error)
			.optional(),
	})
	.refine((v) => JSON.stringify(v).length <= 262144, "Model routing rules exceed storage budget");

export const routingGrantChangeSchema = z.strictObject({
	enabled: z.boolean(),
	expected: z.boolean(),
});
export const routingGrantsSchema = z
	.array(
		z.strictObject({ userId: z.string().min(1).max(128), grantId: z.string().min(1).max(128) }),
	)
	.max(1024)
	.refine((items) => unique(items.map((i) => i.userId)), "Duplicate model routing grant");
