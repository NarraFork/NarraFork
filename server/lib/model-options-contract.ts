import type { RoutingDecision } from "@shared/model-routing";
import { registerMemoryHolder } from "./memory/holders";
import type { ModelListSource } from "./sourcing/model-list-readers";
import type { SourceGroupView } from "./sourcing/source-groups";

export const OPTIONS_BUDGET = {
	batchRows: 128,
	batchBytes: 64 * 1024,
	rows: 20_000,
	bytes: 8 * 1024 * 1024,
	queue: 8,
	buildMs: 10_000,
	queryMs: 2_000,
	coldMs: 12_000,
	pageBytes: 64 * 1024,
} as const;
export interface ModelOptionInput {
	value: string;
	label: string;
	provider: string;
	upstreamModelId: string;
	providerKey?: string;
	auto?: boolean;
	/** Identity from the pinned local library. Never transfer full model baselines or cards. */
	library?: { modelId: string; name: string; matchedVia: "exact" | "alias" };
	/** An active report replaces the saved discovery layer, even if it omits prices. */
	discovered?: boolean;
	inputPrice?: number | null;
	outputPrice?: number | null;
	inputModalities?: string[] | null;
}
export interface ModelOptionSourceCandidate {
	value: string;
	provider: string;
	modelId?: string;
	inputPrice?: number | null;
	outputPrice?: number | null;
	inputModalities?: string[];
}
/** Bounded scalar projection for relative input capability; never transport a full model card. */
export function modelOptionInputs(raw: unknown, vision?: unknown): string[] | null | undefined {
	if (raw === null) return null;
	if (!Array.isArray(raw)) return vision === true ? ["text", "image"] : undefined;
	return ["text", "image", "audio", "video"].filter((kind) => raw.includes(kind));
}
/** Selected scalar prices only; never materialize a card to order a bounded source set. */
export function modelOptionPrice(value: unknown, perToken = false): number | null | undefined {
	if (value === null) return null;
	if (typeof value !== "number" && typeof value !== "string") return undefined;
	const price = Number(value) * (perToken ? 1_000_000 : 1);
	return Number.isFinite(price) && price >= 0 ? price : undefined;
}
/** Highest priority first. Preserve explicit nulls: do not revive stale prices or capabilities. */
export function optionRoutingMetadata(
	input: ModelOptionInput,
	...layers: (Record<string, unknown> | undefined)[]
) {
	const read = (key: string) => layers.find((layer) => layer && Object.hasOwn(layer, key))?.[key];
	return {
		inputPrice:
			input.inputPrice !== undefined
				? input.inputPrice
				: modelOptionPrice(read("input_cost_per_token"), true),
		outputPrice:
			input.outputPrice !== undefined
				? input.outputPrice
				: modelOptionPrice(read("output_cost_per_token"), true),
		inputModalities:
			input.inputModalities !== undefined
				? input.inputModalities
				: modelOptionInputs(read("supported_modalities"), read("supports_vision")),
	};
}
export interface ModelOptionRow {
	value: string;
	label: string;
	provider?: string;
	modelId?: string;
	sourceCount?: number;
	/** On a concrete binding only: a manual choice may still be available and selectable. */
	automatic?: boolean;
	available?: boolean;
	subscription?: boolean;
	referencePrice?: number;
}
export interface ModelOptionsQuery {
	q: string;
	scope: "all" | "auto" | "concrete";
	limit: number;
	cursor?: string;
	sourceModelId?: string;
	/** Internal, validated server projection only. Not accepted by parseModelOptionsQuery. */
	preview?: { stickyProvider?: string };
}
export interface ModelOptionsPage {
	revision: string;
	items: ModelOptionRow[];
	nextCursor: string | null;
	hasMore: boolean;
	decision?: RoutingDecision;
}
export class ModelOptionsError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status: 400 | 409 | 503 = 503,
	) {
		super(message);
	}
}
export function parseModelOptionsQuery(raw: Record<string, string | undefined>): ModelOptionsQuery {
	const q = raw.q ?? "";
	const scope = raw.scope ?? "all";
	const limit = raw.limit === undefined ? 40 : Number(raw.limit);
	if (
		q.length > 100 ||
		(raw.cursor?.length ?? 0) > 2048 ||
		(raw.sourceModelId?.length ?? 0) > 256 ||
		Object.keys(raw).some(
			(key) => !["q", "cursor", "scope", "limit", "sourceModelId"].includes(key),
		) ||
		!["all", "auto", "concrete"].includes(scope) ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > 100 ||
		(raw.sourceModelId !== undefined && !raw.sourceModelId.trim())
	) {
		throw new ModelOptionsError("MODEL_OPTIONS_INVALID_QUERY", "Invalid model options query", 400);
	}
	return {
		q,
		scope: scope as ModelOptionsQuery["scope"],
		limit,
		...(raw.cursor !== undefined && { cursor: raw.cursor }),
		...(raw.sourceModelId !== undefined && { sourceModelId: raw.sourceModelId }),
	};
}

/** Cache owners publish immutable arrays; capture pins that array and slices BEFORE projection. */
export interface ModelOptionsCapture {
	generation: number;
	count: number;
	readSlice(offset: number, limit: number): ModelOptionInput[];
}
const empty: readonly never[] = Object.freeze([]);
const arrayGenerations = new WeakMap<object, number>();
let nextGeneration = 0;
export function captureModelOptionsArray<T>(
	array: readonly T[] | undefined,
	project: (row: T) => ModelOptionInput,
	generation?: number,
): ModelOptionsCapture {
	const pinned = array?.length ? array : empty;
	let observed = arrayGenerations.get(pinned);
	if (observed === undefined) {
		observed = ++nextGeneration;
		arrayGenerations.set(pinned, observed);
	}
	return {
		generation: generation ?? observed,
		count: pinned.length,
		readSlice(offset, limit) {
			if (
				!Number.isSafeInteger(offset) ||
				offset < 0 ||
				!Number.isSafeInteger(limit) ||
				limit < 1 ||
				limit > OPTIONS_BUDGET.batchRows
			)
				throw new Error("Invalid capture slice");
			return pinned.slice(offset, offset + limit).map(project);
		},
	};
}
const publicationListeners = new Set<() => void>();
/** A directory owner published a new immutable listing. No listing, credentials or
 * provider configuration is passed to subscribers. Workers have no listeners. */
export function notifyModelListPublished() {
	for (const listener of publicationListeners) listener();
}
export function subscribeModelListPublications(listener: () => void) {
	publicationListeners.add(listener);
	return () => publicationListeners.delete(listener);
}
/** Each publication, including a same-reference publication, advances the cache generation. */
const modelListCaches: Map<unknown, unknown>[] = [];
registerMemoryHolder({
	name: "Provider model lists",
	read: () => modelListCaches.map((cache) => ["", cache] as const),
});
export class ModelOptionsCacheMap<K, V> extends Map<K, V> {
	generation = 0;
	constructor() {
		super();
		modelListCaches.push(this);
	}
	override set(key: K, value: V): this {
		this.generation++;
		super.set(key, value);
		notifyModelListPublished();
		return this;
	}
	override delete(key: K): boolean {
		this.generation++;
		return super.delete(key);
	}
	override clear(): void {
		this.generation++;
		super.clear();
	}
}
type CaptureReader = (group: SourceGroupView) => ModelOptionsCapture;
const captures = new Map<ModelListSource, CaptureReader>();
export function registerModelOptionsCapture(
	source: ModelListSource,
	capture: CaptureReader,
): () => void {
	captures.set(source, capture);
	return () => {
		if (captures.get(source) === capture) captures.delete(source);
	};
}
export function captureTemplateModelOptions(group: SourceGroupView): ModelOptionsCapture {
	const singleton = [
		"codex",
		"tokendance",
		"command-code",
		"antigravity",
		"nug",
		"plugin",
	].includes(group.templateId);
	const source = singleton
		? (group.templateId as ModelListSource)
		: (group.endpoint.protocol ?? "completions-compatible");
	const capture = captures.get(source);
	if (!capture)
		throw new ModelOptionsError(
			"MODEL_OPTIONS_OWNER_UNAVAILABLE",
			"Model cache owner is not ready",
		);
	return capture(group);
}
export function optionInput(group: SourceGroupView, id: string, label = id): ModelOptionInput {
	return {
		value: `${group.prefix}:${id}`,
		label,
		provider: group.prefix,
		upstreamModelId: id,
		...(group.templateId === "codex"
			? { providerKey: "codex" }
			: ["anthropic", "openai", "gemini", "antigravity"].includes(group.prefix) && {
					providerKey: group.prefix,
				}),
	};
}
