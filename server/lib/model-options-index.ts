import { createHash } from "node:crypto";
import { type AutoCandidateInput, autoCandidates, autoModelValue } from "@shared/auto-model";
import {
	type AutoRouteSignals,
	decideAutoRoute,
	orderAutoCandidates,
} from "@shared/auto-route-strategy";
import { identifyModel } from "@shared/model-catalog/resolve";
import type { RawCatalog, RawModel } from "@shared/model-catalog/schema/catalog";
import type { RoutingRule } from "@shared/model-routing";
import { parseModelSelection } from "@shared/model-selection";
import {
	type ModelOptionInput,
	type ModelOptionRow,
	ModelOptionsError,
	type ModelOptionSourceCandidate,
	type ModelOptionsPage,
	type ModelOptionsQuery,
	optionRoutingMetadata,
	OPTIONS_BUDGET,
} from "./model-options-contract";

interface IndexedRow extends ModelOptionRow {
	inputPrice?: number | null;
	outputPrice?: number | null;
	inputModalities?: string[];
	search: string;
	matchedVia?: AutoCandidateInput["matchedVia"];
	managed?: boolean;
}
type SourceRow = IndexedRow & AutoCandidateInput;
interface ModelSources {
	name?: string;
	automatic: SourceRow[];
	manual: SourceRow[];
}
interface Generation {
	revision: string;
	rows: IndexedRow[];
	byModel: Map<string, ModelSources>;
}
/** Only the current generation and one building generation; no per-user index/cache. */
export class ModelOptionsIndex {
	private current?: Generation;
	private building?: Generation;
	private count = 0;
	private bytes = 0;
	private hidden = new Set<string>();
	private excluded = new Set<string>();
	private seen = new Set<string>();
	private catalog?: RawCatalog;
	private catalogModels = new Map<string, RawModel>();
	private legacyAutoProvider = false;
	begin(
		revision: string,
		catalog: RawCatalog,
		hidden: string[],
		excluded: string[],
		legacyAutoProvider = false,
	): void {
		this.discard();
		this.catalog = catalog;
		this.catalogModels = new Map(catalog.models.map((model) => [model.id, model]));
		this.building = { revision, rows: [], byModel: new Map() };
		this.legacyAutoProvider = legacyAutoProvider;
		this.hidden = new Set(hidden);
		this.excluded = new Set(excluded);
		this.bytes = Buffer.byteLength(JSON.stringify([hidden, excluded]));
		if (this.bytes > OPTIONS_BUDGET.bytes)
			throw new ModelOptionsError(
				"MODEL_OPTIONS_INPUT_LIMIT",
				"Model options input exceeds budget",
			);
	}
	seedCodex(prefixes: readonly string[]): void {
		if (!this.catalog || !this.building) throw new Error("No build in progress");
		let batch: ModelOptionInput[] = [];
		for (const prefix of prefixes)
			for (const variant of this.catalog.variants) {
				if (variant.providerKey !== "codex" || variant.status === "deprecated") continue;
				const id = variant.modelId;
				const value = `${prefix}:${id}`;
				// Saved bindings were sent first. Never let a catalog update displace those.
				if (this.seen.has(value)) continue;
				batch.push({
					value,
					label: variant.name ?? id,
					provider: prefix,
					upstreamModelId: id,
					providerKey: "codex",
				});
				if (batch.length === OPTIONS_BUDGET.batchRows) {
					this.append(batch);
					batch = [];
				}
			}
		if (batch.length) this.append(batch);
	}
	appendFilters(kind: "hidden" | "excluded", values: string[]): void {
		if (!this.building) throw new Error("No build in progress");
		const bytes = Buffer.byteLength(JSON.stringify(values));
		this.bytes += bytes;
		if (
			values.length > OPTIONS_BUDGET.batchRows ||
			bytes > OPTIONS_BUDGET.batchBytes ||
			this.bytes > OPTIONS_BUDGET.bytes
		)
			throw new ModelOptionsError(
				"MODEL_OPTIONS_INPUT_LIMIT",
				"Model options input exceeds budget",
			);
		const target = kind === "hidden" ? this.hidden : this.excluded;
		for (const value of values) target.add(value);
	}
	append(rows: ModelOptionInput[]): void {
		if (!this.building || !this.catalog) throw new Error("No build in progress");
		const bytes = Buffer.byteLength(JSON.stringify(rows));
		this.count += rows.length;
		this.bytes += bytes;
		if (
			rows.length > OPTIONS_BUDGET.batchRows ||
			bytes > OPTIONS_BUDGET.batchBytes ||
			this.count > OPTIONS_BUDGET.rows ||
			this.bytes > OPTIONS_BUDGET.bytes
		) {
			throw new ModelOptionsError(
				"MODEL_OPTIONS_INPUT_LIMIT",
				"Model options input exceeds budget",
			);
		}
		for (const input of rows) {
			if (this.seen.has(input.value) || this.hidden.has(input.value)) continue;
			const selection = parseModelSelection(input.value, {
				legacyAutoProvider: this.legacyAutoProvider,
			});
			if (selection?.kind !== "pin" || selection.provider !== input.provider) continue;
			this.seen.add(input.value);
			// Use the catalog only for a source not yet admitted. An empty saved baseline is
			// meaningful: a later catalog match must not change its capabilities or price.
			const catalog = input.library
				? undefined
				: identifyModel(this.catalog, {
						upstreamModelId: input.upstreamModelId,
						providerKey: input.providerKey,
					});
			const identity = input.library ?? catalog;
			const modelId = identity?.modelId;
			const matchedVia = identity?.matchedVia ?? "none";
			const { inputPrice, outputPrice, inputModalities } = catalog
				? optionRoutingMetadata(
						input,
						catalog.entry?.metadata,
						modelId ? this.catalogModels.get(modelId)?.metadata : undefined,
					)
				: input;
			const row: SourceRow = {
				inputPrice,
				outputPrice,
				...(inputModalities && { inputModalities }),
				value: input.value,
				label: input.library?.name ?? input.label,
				provider: input.provider,
				...(modelId && { modelId }),
				search:
					`${input.label}\n${input.value}\n${modelId ?? ""}\n${input.library?.name ?? ""}`.toLowerCase(),
				matchedVia,
				managed: !!input.library,
			};
			this.building.rows.push(row);
			if (!modelId || (matchedVia !== "exact" && matchedVia !== "alias")) continue;
			let group = this.building.byModel.get(modelId);
			if (!group) {
				group = { automatic: [], manual: [] };
				this.building.byModel.set(modelId, group);
			}
			group.name ??= input.library?.name;
			row.automatic =
				!this.legacyAutoProvider && input.auto !== false && !this.excluded.has(input.provider);
			if (row.automatic) group.automatic.push(row);
			else group.manual.push(row);
			if (group.automatic.length + group.manual.length > 256)
				throw new ModelOptionsError(
					"MODEL_OPTIONS_SOURCE_LIMIT",
					"Auto model has too many sources",
				);
		}
	}
	publish(): void {
		if (!this.building || !this.catalog) throw new Error("No build in progress");
		for (const [modelId, group] of this.building.byModel) {
			if (!group.automatic.length) continue;
			// Use the runtime's alias policy. Alternate channels keep their full binding;
			// a displaced alias stays pinnable but never affects capabilities or previews.
			const candidates = autoCandidates(modelId, group.automatic);
			if (candidates.length !== group.automatic.length) {
				const byValue = new Map(group.automatic.map((row) => [row.value, row]));
				group.automatic = candidates.map(({ value }) => {
					const source = byValue.get(value)!;
					byValue.delete(value);
					return source;
				});
				for (const other of byValue.values()) {
					other.automatic = false;
					group.manual.push(other);
				}
			}
			const value = autoModelValue(modelId);
			if (this.hidden.has(value)) continue;
			const label = group.name ?? this.catalogModels.get(modelId)?.name ?? modelId;
			this.building.rows.push({
				value,
				label,
				modelId,
				sourceCount: group.automatic.length + group.manual.length,
				search: `${label}\n${value}`.toLowerCase(),
			});
		}
		this.building.rows.sort(
			(a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value),
		);
		this.current = this.building;
		this.discard();
	}
	discard(): void {
		this.building = undefined;
		this.catalog = undefined;
		this.catalogModels.clear();
		this.seen.clear();
		this.hidden.clear();
		this.excluded.clear();
		this.count = 0;
		this.bytes = 0;
	}
	sourceCandidates(revision: string, modelId: string): ModelOptionSourceCandidate[] {
		if (this.current?.revision !== revision)
			throw new ModelOptionsError(
				"MODEL_OPTIONS_NOT_READY",
				"Model options generation is not ready",
			);
		const candidates = (this.current.byModel.get(modelId)?.automatic ?? []).map((row) => ({
			value: row.value,
			provider: row.provider,
			...(row.modelId !== undefined && { modelId: row.modelId }),
			...(row.inputPrice !== undefined && { inputPrice: row.inputPrice }),
			...(row.outputPrice !== undefined && { outputPrice: row.outputPrice }),
			...(row.inputModalities && { inputModalities: row.inputModalities }),
		}));
		if (
			candidates.length > 256 ||
			Buffer.byteLength(JSON.stringify(candidates)) > OPTIONS_BUDGET.batchBytes
		)
			throw new ModelOptionsError("MODEL_OPTIONS_SOURCE_LIMIT", "Auto sources exceed budget");
		return candidates;
	}
	query(
		revision: string,
		query: ModelOptionsQuery,
		facts?: AutoRouteSignals[],
		rule?: RoutingRule,
	): ModelOptionsPage {
		const current = this.current;
		if (!current || current.revision !== revision)
			throw new ModelOptionsError(
				"MODEL_OPTIONS_NOT_READY",
				"Model options generation is not ready",
			);
		const binding = createHash("sha256")
			.update(
				JSON.stringify([
					revision,
					query.scope,
					query.q,
					query.sourceModelId ?? null,
					query.sourceModelId ? (facts ?? null) : null,
					rule ?? null,
				]),
			)
			.digest("hex");
		let offset = 0;
		if (query.cursor) {
			try {
				const cursor = JSON.parse(Buffer.from(query.cursor, "base64url").toString());
				if (cursor.binding !== binding || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0)
					throw new Error();
				offset = cursor.offset;
			} catch {
				throw new ModelOptionsError(
					"MODEL_OPTIONS_CURSOR_EXPIRED",
					"Model options cursor expired",
					409,
				);
			}
		}
		const group = query.sourceModelId ? current.byModel.get(query.sourceModelId) : undefined;
		let rows: IndexedRow[] = query.sourceModelId ? (group?.automatic ?? []) : current.rows;
		if (query.sourceModelId && facts) {
			if (facts.length > 256)
				throw new ModelOptionsError("MODEL_OPTIONS_SOURCE_LIMIT", "Auto sources exceed budget");
			const byValue = new Map(rows.map((row) => [row.value, row]));
			const signals = new Map(facts.map((fact) => [fact.value, fact]));
			if (query.preview) {
				const sources = facts.flatMap((signal) => {
					const provider = byValue.get(signal.value)?.provider;
					return provider ? [{ ...signal, provider }] : [];
				});
				const decision = decideAutoRoute(sources, rule, query.preview.stickyProvider);
				return { revision, items: [], hasMore: false, nextCursor: null, decision };
			}
			rows = orderAutoCandidates(facts, rule).flatMap((value) => {
				const row = byValue.get(value);
				const signal = signals.get(value);
				return row && signal ? [{ ...row, ...signal }] : [];
			});
		}
		if (group?.manual.length) rows = rows.concat(group.manual);
		const terms = query.q.toLowerCase().trim().split(/\s+/).filter(Boolean);
		const items: ModelOptionRow[] = [];
		let matched = 0;
		let hasMore = false;
		for (const row of rows) {
			const auto = row.sourceCount !== undefined;
			if (
				!query.sourceModelId &&
				((query.scope === "auto" && !auto) || (query.scope === "concrete" && auto))
			)
				continue;
			if (!terms.every((term) => row.search.includes(term))) continue;
			if (matched++ < offset) continue;
			if (items.length === query.limit) {
				hasMore = true;
				break;
			}
			const {
				search: _search,
				matchedVia: _match,
				managed: _managed,
				inputPrice: _inputPrice,
				outputPrice: _outputPrice,
				inputModalities: _inputModalities,
				...item
			} = row;
			items.push(item);
		}
		const nextCursor = hasMore
			? Buffer.from(JSON.stringify({ binding, offset: offset + items.length })).toString(
					"base64url",
				)
			: null;
		const page = { revision, items, nextCursor, hasMore };
		if (Buffer.byteLength(JSON.stringify(page)) > OPTIONS_BUDGET.pageBytes)
			throw new ModelOptionsError(
				"MODEL_OPTIONS_OUTPUT_LIMIT",
				"Model options page exceeds budget",
			);
		return page;
	}
}
