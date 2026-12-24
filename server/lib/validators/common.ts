import { isAggregationValue } from "@shared/aggregation-migration";
import { SUPPORTED_LOCALES } from "@shared/i18n-locales";
import { parseModelSelection, UNAVAILABLE_MODEL_PREFIX } from "@shared/model-selection";
import { z } from "zod";

export const localeSchema = z.enum(SUPPORTED_LOCALES);

export const oauthRuleTargetGroupSchema = z.enum(["global", "selfRegistered"]);
export const ruleTargetSelectorSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("all") }),
	z.object({ kind: z.literal("host") }),
	z.object({ kind: z.literal("device"), deviceId: z.string().trim().min(1).max(200) }),
	z.object({ kind: z.literal("oauthGroup"), group: oauthRuleTargetGroupSchema }),
]);
export const legacyRuleDeviceScopeSchema = z.string().trim().min(1).max(200).nullish();
export const pathFlavorSchema = z.enum(["posix", "windows"]);

const targetSelectorFields = {
	selector: ruleTargetSelectorSchema.optional(),
	deviceScope: legacyRuleDeviceScopeSchema,
};

/** Reusable: valid git branch name (no flags, no special chars); shared with the client. */
export { gitBranchName } from "@shared/project-team-draft";

/** Reusable schema for whitelist directory entries (global / project level). */
export const whitelistDirEntrySchema = z.object({
	path: z.string().trim().min(1).max(4096),
	pathFlavor: pathFlavorSchema.optional(),
	pathKey: z.string().trim().min(1).max(4096).optional(),
	accessLevel: z.enum(["readOnly", "readWrite", "full"]).default("readOnly"),
	enabled: z.boolean().default(true),
	...targetSelectorFields,
});

/** Reusable schema for blacklist directory entries (global / project level). */
export const blacklistDirEntrySchema = z.object({
	path: z.string().trim().min(1).max(4096),
	pathFlavor: pathFlavorSchema.optional(),
	pathKey: z.string().trim().min(1).max(4096).optional(),
	denyLevel: z.enum(["denyWrite", "denyAll"]).default("denyAll"),
	enabled: z.boolean().default(true),
	...targetSelectorFields,
});

/** Reusable schema for command whitelist entries (global / project level). */
export const commandWhitelistEntrySchema = z.object({
	pattern: z.string().trim().min(1).max(200),
	enabled: z.boolean().default(true),
	...targetSelectorFields,
});

/** Reusable schema for command blacklist entries (global / project level). */
export const commandBlacklistEntrySchema = z.object({
	pattern: z.string().trim().min(1).max(200),
	// null reads as "cleared": the rule is stored without a prompt.
	denyPrompt: z
		.string()
		.max(2000)
		.nullish()
		.transform((value) => value ?? undefined),
	enabled: z.boolean().default(true),
	...targetSelectorFields,
});

export const commandSchema = z.object({
	name: z
		.string()
		.min(1)
		.max(50)
		.regex(/^[a-zA-Z0-9_-]+$/),
	prompt: z.string().min(1).max(400000),
	description: z.string().max(500).optional(),
	runBashFirst: z.boolean().optional(),
	bashCommand: z.string().max(400000).optional(),
	params: z
		.array(
			z.object({
				name: z.string().min(1).max(50),
				description: z.string().max(500).optional(),
				required: z.boolean().optional(),
				defaultValue: z.string().max(1000).optional(),
			}),
		)
		.max(20)
		.optional(),
	modelOverride: z
		.object({
			model: z
				.string()
				.trim()
				.min(1)
				// Migration can leave a pin with its whole upstream channel id.
				.max(1024)
				// The list is saved as a whole: a retired choice in one command must not block the
				// others. Running that command is refused instead (COMMAND_MODEL_UNAVAILABLE).
				.refine(
					(value) =>
						!!parseModelSelection(value) ||
						isAggregationValue(value) ||
						value.startsWith(UNAVAILABLE_MODEL_PREFIX),
					"Invalid model selection",
				),
			mode: z.enum(["temporary", "permanent"]),
		})
		.optional(),
});
