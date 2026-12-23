/** Only migration and import may interpret the retired aggregation format. */
import { autoModelValue } from "./auto-model";
import { parseModelSelection, UNAVAILABLE_MODEL_PREFIX } from "./model-selection";

export const AGGREGATION_VALUE_PREFIX = "__agg__:";

export interface AggregationForMigration {
	id: string;
	models: readonly string[];
}

export interface MemberIdentity {
	/** Persisted identity, or an exact or alias catalog match. Never a weak match. */
	strongModelId?: string;
}

export type AggregationMigration =
	| { kind: "unchanged" }
	| { kind: "pinned" | "auto"; value: string }
	| { kind: "unavailable"; reason: "missing" | "invalid" | "mixed" | "unknown"; value: string };

export function isAggregationValue(value: string): boolean {
	const raw = value.trim();
	return raw === "__agg__" || raw.startsWith(AGGREGATION_VALUE_PREFIX);
}

function validBinding(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 1024 || value.trim() !== value) return false;
	const selection = parseModelSelection(value);
	return selection?.kind === "pin" && !/\s/.test(selection.provider) && !/[\r\n\0]/.test(value);
}

/**
 * A malformed pin must never turn into a root selection. Only split the group id;
 * everything behind the binding's provider prefix belongs to the upstream channel.
 */
export function legacyGroup(value: string): { id: string; pin?: string } | null {
	const raw = value.trim();
	if (!raw.startsWith(AGGREGATION_VALUE_PREFIX)) return null;
	const rest = raw.slice(AGGREGATION_VALUE_PREFIX.length);
	const colon = rest.indexOf(":");
	const id = colon < 0 ? rest : rest.slice(0, colon);
	if (!id || id.length > 20 || /[\s\0]/.test(id)) return null;
	return colon < 0 ? { id } : { id, pin: rest.slice(colon + 1) };
}

/** Reserved-prefix recovery can run before retirement. Never rewrite an id or channel segment. */
export function rewriteLegacyPin(value: string, remaps: ReadonlyMap<string, string>): string {
	const group = legacyGroup(value);
	if (!group?.pin || parseModelSelection(group.pin, { legacyAutoProvider: true })?.kind !== "pin")
		return value;
	const colon = group.pin.indexOf(":");
	const next = colon > 0 && remaps.get(group.pin.slice(0, colon));
	return next ? `${AGGREGATION_VALUE_PREFIX}${group.id}:${next}${group.pin.slice(colon)}` : value;
}

/** The old `auto` provider may be renamed while migration is still pending. */
export function rewriteLegacyDefinitions(
	agent: object,
	rename: (binding: string) => string,
): boolean {
	if (!("modelAggregations" in agent) || !Array.isArray(agent.modelAggregations)) return false;
	let changed = false;
	for (const entry of agent.modelAggregations) {
		if (!Array.isArray(entry?.models)) continue;
		entry.models = entry.models.map((member: unknown) => {
			if (typeof member !== "string") return member;
			const next = rename(member);
			if (next !== member) changed = true;
			return next;
		});
	}
	return changed;
}

/** Return only the complete original set, never a larger auto: grant or a partial guess. */
export function originalMembers(
	group: AggregationForMigration | undefined,
): readonly string[] | null {
	const models = group?.models;
	if (
		!Array.isArray(models) ||
		models.length < 1 ||
		models.length > 20 ||
		!models.every(validBinding)
	)
		return null;
	return [...new Set<string>(models)];
}

export function migrateAggregationValue(
	value: string,
	aggregations: ReadonlyMap<string, AggregationForMigration>,
	identify: (member: string) => MemberIdentity,
): AggregationMigration {
	if (!isAggregationValue(value)) return { kind: "unchanged" };
	const group = legacyGroup(value);
	const unavailable = (
		reason: Extract<AggregationMigration, { kind: "unavailable" }>["reason"],
	): AggregationMigration => ({
		kind: "unavailable",
		reason,
		value: `${UNAVAILABLE_MODEL_PREFIX}${group?.id ?? "invalid"}`,
	});
	if (!group) return unavailable("invalid");
	if (group.pin !== undefined) {
		return validBinding(group.pin) ? { kind: "pinned", value: group.pin } : unavailable("invalid");
	}
	const definition = aggregations.get(group.id);
	if (!definition) return unavailable("missing");
	const members = originalMembers(definition);
	if (!members) return unavailable("invalid");
	if (members.length === 1) return { kind: "pinned", value: members[0]! };
	const modelIds = new Set(members.map((member) => identify(member).strongModelId));
	if (modelIds.has(undefined)) return unavailable("unknown");
	if (modelIds.size !== 1) return unavailable("mixed");
	const [id] = modelIds;
	if (!id || parseModelSelection(autoModelValue(id))?.kind !== "auto")
		return unavailable("invalid");
	return { kind: "auto", value: autoModelValue(id) };
}
