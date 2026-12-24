import { decideAutoRoute } from "@shared/auto-route-strategy";
import {
	DEFAULT_ROUTING_RULE,
	type ModelRoutingSettings,
	modelRule,
	type RoutingChange,
	type RoutingQuery,
	type RoutingRule,
	routingRule,
	type RoutingSave,
	type RoutingSource,
	type RoutingUndo,
	type RoutingView,
} from "@shared/model-routing";
import { AppError, ValidationError } from "../lib/errors";
import { generateId } from "../lib/id";
import { canonicalCatalogModelId } from "../lib/model-catalog";
import {
	autoRoutingSources,
	listAutoModelCandidates,
	saveSettings,
	settings,
} from "../lib/settings";
import { settingsUpdateLock } from "../lib/settings/write-lock";
import {
	modelRoutingSettingsSchema,
	routingChangeSchema,
	routingQuerySchema,
	routingSaveSchema,
	routingUndoSchema,
} from "../lib/validators/model-routing";

const initial: ModelRoutingSettings = { revision: "initial", overrides: {} };
/** Only the routing document participates in optimistic concurrency; unrelated settings edits
 * must neither invalidate a preview nor be overwritten by saving that preview. */
function current(): ModelRoutingSettings {
	return settings.agent.modelRouting ?? initial;
}
function checkRevision(revision: string) {
	if (revision !== current().revision)
		throw new AppError(
			"Routing rules changed. Reload the rules before saving again.",
			409,
			"ROUTING_REVISION_CONFLICT",
		);
}

function checked<T>(
	parsed: { success: true; data: T } | { success: false; error: { issues: { message: string }[] } },
): T {
	if (!parsed.success)
		throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid routing policy");
	return parsed.data;
}

function resolveQuery({ modelId, stickyProvider }: RoutingQuery) {
	// A retired id with a saved override must remain addressable for reset.
	const id =
		modelId &&
		(modelRule(current(), modelId) ? modelId : (canonicalCatalogModelId(modelId) ?? modelId));
	const candidates = id ? listAutoModelCandidates(id) : [];
	if (candidates.length > 256)
		throw new ValidationError("Automatic sources exceed the 256-source editing limit");
	return { modelId: id, stickyProvider, sources: id ? autoRoutingSources(id, candidates) : [] };
}
function view(
	config: ModelRoutingSettings,
	{ modelId, stickyProvider, sources }: RoutingQuery & { sources: RoutingSource[] },
): RoutingView {
	const undo = config.undo;
	return {
		revision: config.revision,
		defaultRule: config.defaultRule ?? DEFAULT_ROUTING_RULE,
		overrides: Object.keys(config.overrides).sort(),
		sources,
		...(modelId && {
			modelId,
			override: modelRule(config, modelId),
			decision: decideAutoRoute(sources, routingRule(config, modelId), stickyProvider),
		}),
		canUndo: !!undo,
		...(undo && {
			undoTarget: { scope: undo.scope, ...(undo.modelId && { modelId: undo.modelId }) },
		}),
	};
}

export function getRoutingView(query: RoutingQuery = {}): RoutingView {
	return view(current(), resolveQuery(checked(routingQuerySchema.safeParse(query))));
}

/** A change replaces one rule, never merges old arrays into it. null removes an exception. */
function replace(
	config: ModelRoutingSettings,
	modelId: string | undefined,
	rule: RoutingRule | null,
) {
	const next: ModelRoutingSettings = { ...config, overrides: { ...config.overrides } };
	if (modelId) {
		if (rule) next.overrides[modelId] = rule;
		else delete next.overrides[modelId];
	} else if (rule === null) delete next.defaultRule;
	else if (rule.mode === "smart") next.defaultRule = rule;
	else throw new ValidationError("The default rule must use smart sorting");
	return next;
}
function prepare(change: RoutingChange) {
	const config = current();
	const { scope, rule } = change;
	const query = resolveQuery(change);
	const id = scope === "model" ? query.modelId : undefined;
	const previous = id ? modelRule(config, id) : config.defaultRule;
	if (id && rule) {
		if (!query.sources.length)
			throw new ValidationError(
				"No automatic sources for this model. Pick a configured model or reset the exception.",
			);
		if (rule.mode === "ordered") {
			const candidates = new Set(query.sources.map((s) => s.value));
			const unknown = rule.sources.find((v) => !candidates.has(v));
			if (unknown)
				throw new ValidationError(
					`Source ${unknown} cannot participate in automatic routing for ${id}. Refresh the source list.`,
				);
		}
	}
	if (JSON.stringify(previous ?? null) === JSON.stringify(rule)) return { config, query };
	const next = replace(config, id, rule);
	next.undo = { scope, ...(id && { modelId: id }), rule: previous ?? null };
	return { config: next, query };
}
export function previewRouting(input: RoutingChange): RoutingView {
	const { config, query } = prepare(checked(routingChangeSchema.safeParse(input)));
	return view({ ...config, undo: current().undo }, query);
}

function persist(config: ModelRoutingSettings) {
	if (config === current()) return;
	const modelRouting = checked(
		modelRoutingSettingsSchema.safeParse({ ...config, revision: generateId() }),
	);
	const next = structuredClone(settings);
	next.agent.modelRouting = modelRouting;
	saveSettings(next);
}
export async function saveRouting(
	input: RoutingSave,
	assertStillCurrent?: () => void,
): Promise<RoutingView> {
	const change = checked(routingSaveSchema.safeParse(input));
	return settingsUpdateLock.acquire("settings", async () => {
		checkRevision(change.revision);
		const { config, query } = prepare(change);
		assertStillCurrent?.();
		persist(config);
		return view(current(), query);
	});
}
export async function undoRouting(
	input: RoutingUndo,
	assertStillCurrent?: () => void,
): Promise<RoutingView> {
	const request = checked(routingUndoSchema.safeParse(input));
	return settingsUpdateLock.acquire("settings", async () => {
		checkRevision(request.revision);
		const config = current();
		const undo = config.undo;
		if (!undo) throw new AppError("No routing edit to undo.", 409, "ROUTING_NO_UNDO");
		const query = resolveQuery(request);
		if (undo.scope === "model" && query.modelId !== undo.modelId)
			throw new AppError(
				"The last edit is for a different model.",
				409,
				"ROUTING_UNDO_WRONG_MODEL",
			);
		const next = replace(config, undo.scope === "model" ? undo.modelId : undefined, undo.rule);
		delete next.undo;
		assertStillCurrent?.();
		persist(next);
		return view(current(), query);
	});
}
