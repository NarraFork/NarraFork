import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { isMainThread } from "node:worker_threads";
import { type ModelBaseline, parseModelBaseline } from "@shared/model-catalog/resolve";
import { MODEL_BINDING_PATTERN } from "@shared/model-selection";
import { z } from "zod";
import { AppError, ValidationError } from "../errors";
import { generateId } from "../id";
import { logger } from "../logger";
import { getNarraforkHome } from "../narrafork-home";

// This file is a local, bounded model inventory, not a cache of the public catalog.
// Only a new discovery or an explicit mutation writes it. No credentials, rate limits,
// request history or provider settings are copied here.
const dir = resolve(getNarraforkHome(), "model-catalog");
const path = resolve(dir, "library.json");
const MAX_BYTES = 4 * 1024 * 1024;
export const MAX_LIBRARY_SOURCES = 2048;
const modelKey = z
	.string()
	.min(1)
	.max(256)
	.regex(/^[^:\s\p{Cc}]+$/u);
const displayName = z
	.string()
	.trim()
	.min(1)
	.max(256)
	.regex(/^[^\p{Cc}]+$/u);
const nodeSchema = z.strictObject({
	id: modelKey,
	name: displayName,
	family: displayName.optional(),
	renamed: z.boolean().optional(),
	aliases: z.array(modelKey).max(MAX_LIBRARY_SOURCES).optional(),
	baseline: z.unknown(),
});
const bindingSchema = z.strictObject({
	value: z.string().max(1024).regex(MODEL_BINDING_PATTERN),
	modelId: modelKey,
	automatic: z.boolean(),
	matchedVia: z.enum(["exact", "alias"]),
	suggest: z.literal(true).optional(),
	/** Set by any explicit edit of this source. Only unedited entries can be rediscovered as they were. */
	edited: z.literal(true).optional(),
	baseline: z.unknown(),
});
export type LocalModel = Omit<z.infer<typeof nodeSchema>, "baseline"> & { baseline: ModelBaseline };
export type LocalSource = Omit<z.infer<typeof bindingSchema>, "baseline"> & {
	baseline: ModelBaseline;
};
export interface Inventory {
	models: ReadonlyMap<string, LocalModel>;
	sources: ReadonlyMap<string, LocalSource>;
}
const format = z.strictObject({
	version: z.literal(1),
	models: z.array(nodeSchema).max(MAX_LIBRARY_SOURCES),
	sources: z.array(bindingSchema).max(MAX_LIBRARY_SOURCES),
});
const empty = (): Inventory => ({ models: new Map(), sources: new Map() });
function portable(data: Inventory) {
	return { version: 1, models: [...data.models.values()], sources: [...data.sources.values()] };
}
function decode(input: unknown): Inventory {
	const data = format.parse(input);
	const models = new Map<string, LocalModel>();
	for (const row of data.models) {
		if (models.has(row.id)) throw new ValidationError("Duplicate model ID in model library");
		models.set(row.id, { ...row, baseline: parseModelBaseline(row.baseline) });
	}
	const sources = new Map<string, LocalSource>();
	for (const row of data.sources) {
		if (
			sources.has(row.value) ||
			!models.has(row.modelId) ||
			row.value.startsWith("auto:") ||
			row.value.startsWith("__")
		)
			throw new ValidationError("Invalid source in model library");
		sources.set(row.value, { ...row, baseline: parseModelBaseline(row.baseline) });
	}
	return { models, sources };
}
function snapshot(data: Inventory) {
	const byId = new Map(data.models);
	for (const node of data.models.values())
		for (const id of node.aliases ?? []) {
			if (byId.has(id)) throw new ValidationError("Conflicting model aliases");
			byId.set(id, node);
		}
	const providers = new Map<string, string[]>();
	for (const value of data.sources.keys()) {
		const key = value.slice(0, value.indexOf(":"));
		const values = providers.get(key) ?? [];
		values.push(value);
		providers.set(key, values);
	}
	const model = (id: string) => byId.get(id);
	const identity = (value: string) => {
		const source = data.sources.get(value);
		if (!source) return;
		const owner = data.models.get(source.modelId)!;
		return { ...source, name: owner.name, family: owner.family };
	};
	return { revision: generateId(), identity, model, providers };
}
let data = empty();
let current = snapshot(data);
let previous: Inventory | undefined;
let readError = false;
function restore() {
	try {
		if (!existsSync(path)) return;
		if (statSync(path).size > MAX_BYTES) throw new Error("Model library exceeds size limit");
		const parsed = decode(JSON.parse(readFileSync(path, "utf8")));
		current = snapshot(parsed);
		data = parsed;
	} catch (error) {
		// A corrupt file must not be overwritten with a rediscovery of the same names.
		readError = true;
		logger.error("Model library unreadable; automatic updates suspended", {
			error: error instanceof Error ? error.name : "read",
		});
	}
}
restore();
export const libraryIdentity = (value: string) => current.identity(value);
export const libraryModel = (id: string) => current.model(id);
export const libraryRevision = () => current.revision;
export const librarySnapshot = () => current;
export const libraryInventory = () => data;
export const previousLibrary = () => previous;
const noBindings: string[] = [];
export const libraryBindings = (prefix: string) => current.providers.get(prefix) ?? noBindings;
export function assertLibraryReadable() {
	if (readError)
		throw new AppError(
			"Model library could not be read. Restore library.json before editing models.",
			503,
			"MODEL_LIBRARY_UNREADABLE",
		);
}
export function publishLibrary(next: Inventory, remember = false) {
	assertLibraryReadable();
	if (!isMainThread) throw new Error("Model library is written by the server only");
	if (next.sources.size > MAX_LIBRARY_SOURCES || next.models.size > MAX_LIBRARY_SOURCES)
		throw new ValidationError("Too many model library entries");
	const view = snapshot(next);
	const bytes = JSON.stringify(portable(next));
	if (Buffer.byteLength(bytes) > MAX_BYTES)
		throw new AppError(
			"Model library exceeds its 4 MiB storage limit. Narrow the provider listings.",
			413,
			"MODEL_LIBRARY_LIMIT",
		);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const temp = `${path}.${process.pid}.${view.revision}.tmp`;
	try {
		writeFileSync(temp, bytes, { mode: 0o600, flag: "wx" });
		renameSync(temp, path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
	previous = remember ? data : undefined;
	data = next;
	current = view;
}
export function exportLibrary() {
	return data.sources.size ? structuredClone(portable(data)) : undefined;
}
/** The archive wins per source and per model. An id names one model: a model of its own beats an
 * alias, and the archive's alias beats a local one, so two histories never block the import. */
function merged(incoming: Inventory): Inventory {
	const sources = new Map([...data.sources, ...incoming.sources]);
	const owned = new Set([...sources.values()].map((source) => source.modelId));
	const models = new Map([...data.models, ...incoming.models].filter(([id]) => owned.has(id)));
	const aliases = new Map<string, string>();
	const claim = (id: string, owner: string) => {
		if (!models.has(id) && !aliases.has(id)) aliases.set(id, owner);
	};
	for (const from of [incoming, data]) {
		for (const node of from.models.values())
			if (models.has(node.id)) for (const id of node.aliases ?? []) claim(id, node.id);
		// A local model whose sources all moved in the archive still answers to its old id.
		for (const { value, modelId } of from.sources.values())
			if (!models.has(modelId)) {
				const owner = sources.get(value)!.modelId;
				for (const id of [modelId, ...(from.models.get(modelId)?.aliases ?? [])]) claim(id, owner);
			}
	}
	const names = Map.groupBy(aliases.keys(), (id) => aliases.get(id)!);
	for (const [id, { aliases: _, ...node }] of models) {
		const own = names.get(id);
		models.set(id, own ? { ...node, aliases: own } : node);
	}
	return { models, sources };
}
export function importLibrary(input: unknown) {
	if (input !== undefined) publishLibrary(merged(decode(input)));
}
/** Participate in the same collision preflight as per-connection overrides. */
export function rewriteLibrary(
	rename: (value: string) => string | null,
	options: { dryRun?: boolean } = {},
) {
	const sources = new Map<string, LocalSource>();
	let changed = false;
	for (const source of data.sources.values()) {
		const value = rename(source.value);
		if (value !== source.value) changed = true;
		if (value === null) continue;
		if (sources.has(value))
			throw new ValidationError(`Provider rename conflicts with model source ${value}`);
		sources.set(value, value === source.value ? source : { ...source, value });
	}
	if (changed && !options.dryRun) {
		const ids = new Set([...sources.values()].map((source) => source.modelId));
		publishLibrary({ models: new Map([...data.models].filter(([id]) => ids.has(id))), sources });
	}
	return changed;
}
