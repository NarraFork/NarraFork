import { db } from "@server/db";
import { narrators } from "@server/db/schema";
import { readQuery } from "@server/db/worker-read";
import { AppError } from "@server/lib/errors";
import { logger } from "@server/lib/logger";
import { ModelOptionsError } from "@server/lib/model-options-contract";
import { redactDiagnosticText } from "@server/lib/net/diagnostic-redaction";
import { routingSaveSchema } from "@server/lib/validators/model-routing";
import { parseAutoModelValue } from "@shared/auto-model";
import type { RoutingQuery, RoutingRule, RoutingView } from "@shared/model-routing";
import { eq } from "drizzle-orm";
import { z } from "zod/v4";
import type { ToolContext, ToolDefinition, ToolResult } from "../types";
import { errorResult, isAdminUser } from "./admin-common";
import { isModelRoutingReadAction, MODEL_ROUTING_ACTIONS } from "./model-routing-actions";

const parameters = z.strictObject({
	action: z.enum(MODEL_ROUTING_ACTIONS),
	query: z.string().trim().max(100).optional().describe("list: words in the model name or id."),
	cursor: z
		.string()
		.min(1)
		.max(2048)
		.optional()
		.describe("list or history: nextCursor with the same filters."),
	from: z.iso
		.datetime({ offset: true })
		.optional()
		.describe("history: inclusive ISO start of recorded time, with timezone."),
	to: z.iso
		.datetime({ offset: true })
		.optional()
		.describe("history: exclusive ISO end of recorded time, with timezone."),
	limit: z
		.number()
		.int()
		.min(1)
		.max(50)
		.optional()
		.describe("history: 1–50 records per page, default 20."),
	modelId: routingSaveSchema.shape.modelId.describe(
		"Catalog id from list (without auto:). Required for model scope; optional example for global preview.",
	),
	scope: routingSaveSchema.shape.scope
		.optional()
		.describe("Required for preview, set, reset and undo."),
	rule: routingSaveSchema.shape.rule
		.optional()
		.describe(
			"Required for set and preview. Pass null only to preview a reset. Use exact source values from get.",
		),
	revision: routingSaveSchema.shape.revision
		.optional()
		.describe(
			"Required for set, reset and undo. Copy the current revision from get or preview; never guess.",
		),
});

function invalidInput(error: z.ZodError): string {
	const issue = error.issues[0];
	if (issue?.code === "custom") return `Invalid ModelRouting input: ${issue.message}`;
	return "Invalid ModelRouting input. Check the action, model id, rule and revision. Do not supply credentials, a narrator id or a provider hint.";
}

/** Neither the session nor its observed provider can be selected by tool input. */
async function currentRoute(ctx: ToolContext) {
	const { getNarratorRuntimeModel } = await import("@server/services/narrator-session-state");
	const { FOLLOW_DEFAULT_MODEL, FOLLOW_SUMMARY_MODEL, settings } =
		await import("@server/lib/settings");
	const row = await readQuery(
		db.query.narrators.findFirst({
			where: eq(narrators.id, ctx.narratorId),
			columns: { model: true },
		}),
		{ executionPolicy: "worker-required", maxRows: 1, timeoutMs: 30_000, signal: ctx.signal },
	);
	if (!row) throw new Error("Current narrator no longer exists");
	const selection = row.model?.trim() || FOLLOW_DEFAULT_MODEL;
	const configured =
		selection === FOLLOW_DEFAULT_MODEL
			? settings.agent.defaultModel
			: selection === FOLLOW_SUMMARY_MODEL
				? settings.agent.summaryModel
				: selection;
	const record = getNarratorRuntimeModel(ctx.narratorId, selection);
	return {
		selection,
		configured,
		modelId: parseAutoModelValue(configured),
		observed: record && {
			value: record.concreteValue,
			provider: record.provider,
			reason: record.routeReason,
			resolvedAt: record.resolvedAt,
		},
	};
}

function publicRule(rule?: RoutingRule) {
	if (!rule) return;
	return rule.mode === "smart"
		? { mode: rule.mode, factors: rule.factors }
		: { mode: rule.mode, sources: rule.sources };
}

/** Project by allowlist: neither future source details nor stored undo history belong in a prompt. */
function publicView(view: RoutingView) {
	const {
		revision,
		defaultRule,
		override,
		modelId,
		overrides,
		sources,
		decision,
		canUndo,
		undoTarget,
	} = view;
	return {
		revision,
		modelId,
		defaultRule: publicRule(defaultRule),
		override: publicRule(override),
		decision: decision && { value: decision.value, reason: decision.reason },
		canUndo,
		undoTarget: undoTarget && { scope: undoTarget.scope, modelId: undoTarget.modelId },
		sources: sources.map(
			({ value, provider, available, subscription, inputLimited, referencePrice }) => ({
				value,
				provider,
				available,
				subscription,
				inputLimited,
				referencePrice,
			}),
		),
		overrides,
	};
}

export const modelRoutingTool: ToolDefinition = {
	name: "ModelRouting",
	description:
		"Admin only. Manage source priority for auto:<model> across sessions. Never changes a manually pinned provider, credentials or permissions. " +
		"'Why did this session use that provider?' → {action:'explain'}: report only the recorded observation; missing observed or reason means unknown. " +
		"'Which providers handled recent requests?' → {action:'history',limit:10} for this session. Optional ISO from/to filter recordedAt, not startedAt. Only reply proves a saved reply; completed does not. Never infer missing route reasons. " +
		"Find ids with {action:'list',query:'opus'}. get returns the global rule and exceptions; add modelId for base candidates and the projected decision, NOT a past observation. " +
		"The decision gives the winner and deciding factor. An unavailable result may retain a binding, not promise service. Model exceptions override global rules. " +
		"Preview first. 'Prefer subscriptions, then lower reference price' → {action:'preview',scope:'global',rule:{mode:'smart',factors:['subscription','price']}}. " +
		"Smart factors are enabled in priority order (sticky keeps the current provider; [] disables all). " +
		"'Try B before A for m' → {action:'preview',scope:'model',modelId:'m',rule:{mode:'ordered',sources:['B:m','A:m']}}. Unlisted sources follow; availability still matters. " +
		"Only on explicit request, repeat with action:'set' and revision. reset with scope and revision restores the global default or removes one model exception. " +
		"To undo, get the latest undoTarget, tell the user its scope, then pass that exact scope and modelId (if any) with revision. On conflict, read again; never retry blindly. " +
		"Writes need one-time approval unless the acting administrator personally enabled them in Settings for their interactive primary sessions. Tools cannot grant this permission. It never extends to delegated, automated or external runs.",
	parameters,
	formatValidationError: invalidInput,
	async execute(args, ctx): Promise<ToolResult> {
		const parsed = parameters.safeParse(args);
		if (!parsed.success) return errorResult(invalidInput(parsed.error));
		const { action, modelId, scope, rule, revision, query, cursor } = parsed.data;
		const result = (body: unknown) => ({
			output: JSON.stringify(body),
			title: `ModelRouting: ${action}`,
		});
		try {
			// Recheck the actor here too: a human approval can outlive the actor's role.
			if (!(await isAdminUser(ctx.userId)))
				return errorResult("ModelRouting is restricted to administrators.");
			ctx.signal.throwIfAborted();
			const { from, to, limit } = parsed.data;
			if (action === "history") {
				if (
					modelId ||
					scope ||
					rule !== undefined ||
					revision ||
					query !== undefined ||
					(cursor && cursor.length > 512) ||
					(from && to && Date.parse(from) >= Date.parse(to))
				)
					return errorResult(
						"History accepts only from (before to), to, limit and its own nextCursor.",
					);
				const { listModelRoutingHistory } = await import("@server/services/model-routing-history");
				const page = await listModelRoutingHistory(ctx.narratorId, {
					from,
					to,
					limit,
					cursor,
					signal: ctx.signal,
				});
				return result({
					items: page.items.map((item) => ({
						recordedAt: item.recordedAt,
						startedAt: item.startedAt,
						provider: item.provider,
						concreteValue: item.concreteValue,
						selection: item.selection,
						routeReason: item.routeReason,
						outcome: item.outcome,
					})),
					nextCursor: page.nextCursor,
				});
			}
			if (from || to || limit) return errorResult("Only history accepts from, to and limit.");
			if (action !== "list" && (query !== undefined || cursor !== undefined))
				return errorResult("Use query for list; only list and history accept cursor.");
			if (isModelRoutingReadAction(action) && revision !== undefined)
				return errorResult("Only set, reset or undo accepts revision.");
			if (action === "list" || action === "explain" || action === "get") {
				if (scope || rule !== undefined || (action !== "get" && modelId))
					return errorResult(
						"Use get with modelId for a projection or explain alone for this session.",
					);
			}
			if (action === "list") {
				const { modelOptionsClient } = await import("@server/lib/model-options");
				const page = await modelOptionsClient.query(
					{ scope: "auto", q: query ?? "", cursor, limit: 25 },
					ctx.signal,
				);
				return result({
					models: page.items.map(({ modelId, label, sourceCount }) => ({
						modelId,
						label,
						sourceCount,
					})),
					nextCursor: page.nextCursor,
				});
			}
			if (action === "explain") return result(await currentRoute(ctx));
			const service = await import("@server/services/model-routing");
			const target: RoutingQuery = { modelId };
			if (modelId) {
				const current = await currentRoute(ctx);
				if (current.modelId === modelId && current.observed)
					target.stickyProvider = current.observed.provider;
			}
			if (action === "get") return result(publicView(service.getRoutingView(target)));
			if (!scope || (scope === "model" && !modelId))
				return errorResult("Specify scope; model scope also requires modelId.");
			if (scope === "global" && rule?.mode === "ordered")
				return errorResult("Ordered sources apply to one model only. Use a smart global rule.");
			if (action === "preview") {
				if (rule === undefined)
					return errorResult("Preview requires a rule, or null to preview reset.");
				return result(publicView(service.previewRouting({ ...target, scope, rule })));
			}
			if (!revision) return errorResult("Read the latest revision with get before making changes.");
			if (action === "set" ? !rule : rule !== undefined)
				return errorResult("Set requires a rule; omit rule for reset and undo.");
			// The executor checked either one-time approval or this actor's personal grant.
			// Recheck the same authority under the settings lock, without a second prompt.
			if (!ctx.assertFinalExecutionPermission || ctx.runtimePolicy?.tools.readOnly)
				return errorResult("ModelRouting changes require an approved write-capable session.");
			if (action === "undo") {
				const { canUndo, undoTarget } = service.getRoutingView();
				if (!canUndo || undoTarget?.scope !== scope || undoTarget.modelId !== modelId)
					return errorResult(
						"No matching undo. Use get and confirm the latest undoTarget with the user.",
					);
				return result(
					publicView(
						await service.undoRouting({ ...target, revision }, ctx.assertFinalExecutionPermission),
					),
				);
			}
			return result(
				publicView(
					await service.saveRouting(
						{ ...target, scope, rule: rule ?? null, revision },
						ctx.assertFinalExecutionPermission,
					),
				),
			);
		} catch (error) {
			ctx.signal.throwIfAborted();
			if (action === "history" && error instanceof AppError && error.statusCode < 500)
				return errorResult(
					"Invalid routing history range or cursor. Check the ISO timestamps and restart without a cursor.",
				);
			if (error instanceof AppError && error.statusCode === 409)
				return errorResult(
					"Routing changed. Use get and review the new revision before trying again.",
				);
			if (error instanceof AppError && error.statusCode === 400)
				return errorResult(
					"Invalid routing change. Use get to check the model and copy only its exact automatic source values. Use a smart rule for global changes.",
				);
			if (error instanceof AppError && error.statusCode === 403)
				return errorResult(
					"Authorization changed. Check your access before requesting a new approval.",
				);
			if (error instanceof ModelOptionsError && error.status === 409)
				return errorResult("Model list changed. Repeat list without a cursor.");
			logger.error("ModelRouting failed", {
				action,
				narratorId: ctx.narratorId,
				error: redactDiagnosticText(String(error)),
			});
			return errorResult(
				`ModelRouting ${action} failed. Check the current policy and server logs before retrying.`,
			);
		}
	},
};
