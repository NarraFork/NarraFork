import { z } from "zod/v4";
import { PLAN_DIR_REL } from "../../plan-file-path";
import { getToolMessage, getToolMessageWithParams, type Locale } from "../../prompt-i18n";
import type { ToolDefinition, ToolResult } from "../types";

const DISABLE_REFLECTION_REVIEW_DESCRIPTION =
	"Skip the automatic plan review and wait for the user";

const ENTER_PLAN_UNDER_DESCRIPTION = "Outline: address of the task to plan under";
const ENTER_PLAN_ROOT_DESCRIPTION = "Outline: address of an existing plan root";

export function shouldDisablePlanReflectionReview(value: unknown): boolean {
	return value === true || value === "true" || value === 1 || value === "1";
}

export const enterPlanModeTool: ToolDefinition = {
	name: "EnterPlanMode",
	description: `Switch to plan mode: explore read-only, write a plan, and get the user's approval before changing code. The user must agree to enter.

Use it before work where the approach is a real choice or a wrong start would be costly: new features, architecture decisions, changes to existing behaviour across several files, or unclear requirements that need investigation first. If unsure, plan first.

Skip it for small or fully specified changes (a typo, one clear function) and for questions or research that change no code.

If the user insists on approving the plan personally, set disableReflectionReview: true. In an outline session the plan is a task tree: \`under\` puts it beneath an existing task, \`root\` plans an existing tree again, and plan_name is its title.`,
	rawJsonSchema: {
		type: "object",
		properties: {
			plan_name: {
				description: "Readable prefix for the plan file; a unique suffix is added",
				type: "string",
			},
			disableReflectionReview: {
				description: DISABLE_REFLECTION_REVIEW_DESCRIPTION,
				anyOf: [
					{ type: "boolean" },
					{ type: "string", enum: ["true", "false", "1", "0"] },
					{ type: "integer", enum: [1, 0] },
				],
			},
			under: { description: ENTER_PLAN_UNDER_DESCRIPTION, type: "string" },
			root: { description: ENTER_PLAN_ROOT_DESCRIPTION, type: "string" },
		},
		additionalProperties: false,
	},
	parameters: z.object({
		plan_name: z.string().optional(),
		disableReflectionReview: z
			.union([z.boolean(), z.enum(["true", "false", "1", "0"]), z.literal(1), z.literal(0)])
			.optional(),
		under: z.string().optional(),
		root: z.string().optional(),
	}),
	async execute(args, ctx): Promise<ToolResult> {
		// DB update + WS broadcast handled by session layer (assistant_message event).
		// The session layer will call enterNarratorPlanMode with the custom plan name
		// and set the planFilePath in the active narrator state.
		const locale = (ctx?.locale as Locale) ?? "en";
		// An outline session plans in the outline (outline P2 PR 8): the plan root is made or
		// resumed here, and the result names it instead of a plan file.
		if (ctx?.narratorId) {
			const { enterOutlinePlanMode } = await import("../../../services/outline-plan-mode");
			const outline = await enterOutlinePlanMode({
				narratorId: ctx.narratorId,
				userId: ctx.userId ?? null,
				input: args as Record<string, unknown>,
				locale,
				toolCallId: ctx.toolCallBinding?.toolCallId ?? null,
			});
			if (outline) return outline.isError ? { output: outline.output, isError: true } : outline;
		}
		const planFilePath = ctx?.planFilePath as string | undefined;

		// Session layer injects the designated path; keep the receipt as a
		// compact reminder rather than restating the tool description.
		if (planFilePath) {
			return {
				output: getToolMessageWithParams("enterPlanModeOutputWithPath", locale, { planFilePath }),
			};
		}

		// Fallback to simple message (should not happen in normal flow)
		return { output: getToolMessage("enterPlanModeOutput", locale) };
	},
};

const EXIT_PLAN_INLINE_PLAN_PARAM_DESCRIPTION = 'mode "inline": the complete plan in markdown';

const EXIT_PLAN_FILE_PATH_PARAM_DESCRIPTION = `Relaxed plan mode only: another plan file inside ${PLAN_DIR_REL}/`;

/**
 * The two plan sources a model can declare via ExitPlanMode's required `mode`.
 *
 * `mode` is a DECLARATION the resolution layer verifies, not a hint it may
 * reinterpret: declaring `inline` without a plan body is an error rather than a
 * silent fallback to reading the plan file. Before `mode` existed the source was
 * inferred purely from which optional fields were present, so a model that
 * forgot the body got a stale file's plan submitted under its name.
 */
export const EXIT_PLAN_MODE_INLINE = "inline";
export const EXIT_PLAN_MODE_FILE = "file";
/** The plan is the session's task tree in the outline (outline sessions, outline P2 PR 8). */
export const EXIT_PLAN_MODE_OUTLINE = "outline";
export type ExitPlanModeSource = typeof EXIT_PLAN_MODE_INLINE | typeof EXIT_PLAN_MODE_FILE;

/** Read the declared mode off a raw tool input, if it is one of the known values. */
export function readDeclaredExitPlanMode(input: {
	mode?: unknown;
}): ExitPlanModeSource | undefined {
	const mode = typeof input.mode === "string" ? input.mode.trim().toLowerCase() : "";
	if (mode === EXIT_PLAN_MODE_INLINE) return EXIT_PLAN_MODE_INLINE;
	if (mode === EXIT_PLAN_MODE_FILE) return EXIT_PLAN_MODE_FILE;
	return undefined;
}

const EXIT_PLAN_SUMMARY_DESCRIPTION =
	'mode "outline": one or two sentences on what changed in this version';
const EXIT_PLAN_ROOT_DESCRIPTION = 'mode "outline": the plan root, when not the one in the context';

const EXIT_PLAN_MODE_DESCRIPTION = `Submit your finished plan for the user's approval. Use it only in plan mode and only for work that changes code, not for research. Settle open questions with AskUserQuestion first; do not ask there whether the plan is fine, because this tool asks that.

mode says where the plan is, and is checked:
- "inline": the complete plan text is in inline_plan, never a path or a reference.
- "file": you wrote the complete plan to the file named in the plan-mode context.
- "outline": the plan is the task tree under the root named in the plan-mode context, in the format described there. A plan that breaks the format is returned with the blocks to fix.`;

function buildExitPlanModeSchema(): Record<string, unknown> {
	return {
		type: "object",
		properties: {
			mode: {
				description: "Where the plan is",
				type: "string",
				enum: [EXIT_PLAN_MODE_INLINE, EXIT_PLAN_MODE_FILE, EXIT_PLAN_MODE_OUTLINE],
			},
			inline_plan: { description: EXIT_PLAN_INLINE_PLAN_PARAM_DESCRIPTION, type: "string" },
			plan_file_path: { description: EXIT_PLAN_FILE_PATH_PARAM_DESCRIPTION, type: "string" },
			summary: { description: EXIT_PLAN_SUMMARY_DESCRIPTION, type: "string" },
			root: { description: EXIT_PLAN_ROOT_DESCRIPTION, type: "string" },
		},
		required: ["mode"],
		additionalProperties: {},
	};
}

export const exitPlanModeTool: ToolDefinition = {
	name: "ExitPlanMode",
	executionRouting: {
		kind: "single",
		resolve(input, config) {
			// An outline plan reads no file (outline P2 PR 8).
			if (
				typeof input.mode === "string" &&
				input.mode.trim().toLowerCase() === EXIT_PLAN_MODE_OUTLINE
			)
				return {
					key: "primary",
					operation: "control",
					...(typeof input.device === "string" ? { deviceId: input.device } : {}),
				};
			const path =
				config.relaxedPlan === true &&
				typeof input.plan_file_path === "string" &&
				input.plan_file_path.trim()
					? input.plan_file_path.trim()
					: typeof input._planFile === "string" && input._planFile.trim()
						? input._planFile.trim()
						: config.planFilePath;
			return {
				key: "primary",
				operation: path ? "read" : "control",
				...(typeof input.device === "string" ? { deviceId: input.device } : {}),
				...(path ? { path } : {}),
				...(path?.startsWith("spec://") ? { hostOnly: true, pathFlavor: "spec" as const } : {}),
			};
		},
	},
	description: EXIT_PLAN_MODE_DESCRIPTION,
	// Static union of supported inputs; live plan restrictions are enforced by the resolver.
	rawJsonSchema: buildExitPlanModeSchema(),
	parameters: z.object({
		// Required in the MODEL-FACING schema, optional here on purpose: the
		// resolution layer validates `mode` itself so it can return a precise,
		// localized correction, and historical tool calls predating `mode` must
		// still parse when replayed.
		mode: z.string().optional(),
		// `plan` is the canonical field: the resolution layer (resolveExitPlanModeInput)
		// writes the resolved plan body here before tool-executor's safeParse runs, so it
		// must be accepted. `inline_plan` is what the model actually fills; it is normalized
		// into `plan` (and stripped) by the resolution layer. Both are optional; Zod strips
		// unknown keys, so carrying either is safe.
		plan: z.string().optional(),
		inline_plan: z.string().optional(),
		plan_file_path: z.string().optional(),
		summary: z.string().optional(),
		root: z.string().optional(),
		// Retired: never granted a permission, and as the first property some gateways promoted it
		// to required, so models made up values for it. Kept so historical calls still parse.
		allowedPrompts: z
			.array(
				z.object({
					tool: z.string().optional(),
					prompt: z.string().optional(),
				}),
			)
			.optional(),
	}),
	async execute(args, ctx): Promise<ToolResult> {
		// The session layer (narrator-permission.ts resolveExitPlanModeInput) resolves the
		// plan content before this execute() is called — either from the model's inline
		// `inline_plan` parameter or by reading the designated plan file on disk — and
		// normalizes it into the canonical `plan` field. By the time we get here, `plan`
		// should already contain the resolved content; `inline_plan` is a defensive fallback.
		const locale = (ctx?.locale as Locale) ?? "en";
		const { plan, inline_plan } = args as { plan?: string; inline_plan?: string };
		const resolved = plan ?? inline_plan;
		if (!resolved?.trim()) {
			return {
				output: getToolMessage("exitPlanModeEmptyPlanFallback", locale),
				isError: true,
			};
		}
		return { output: getToolMessage("exitPlanModeOutput", locale) };
	},
};
