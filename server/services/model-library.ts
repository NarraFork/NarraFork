import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { parseAutoModelValue } from "@shared/auto-model";
import type { LibraryModel, ModelLibrary, ModelLibraryAction } from "@shared/model-library";
import { AppError, ValidationError } from "../lib/errors";
import { eventBus } from "../lib/event-bus";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import {
	captureModelBaseline,
	catalogModelFamily,
	catalogModelName,
	identifyModelValue,
	queryForModel,
} from "../lib/model-catalog";
import {
	assertLibraryReadable,
	type Inventory,
	libraryInventory,
	libraryModel,
	libraryRevision,
	type LocalSource,
	MAX_LIBRARY_SOURCES,
	previousLibrary,
	publishLibrary,
} from "../lib/model-catalog/model-library";
import { subscribeModelListPublications } from "../lib/model-options-contract";
import {
	getSettingsRevision,
	getVisibleModels,
	notifyModelLibraryChange,
	settings,
	subscribeSettingsChanges,
} from "../lib/settings";
import { settingsUpdateLock } from "../lib/settings/write-lock";
import { libraryChangeSchema } from "../lib/validators/model-library";

const provider = (value: string) => value.slice(0, value.indexOf(":"));
const key = (value: string) => value.toLowerCase().replace(/[ ._/-]+/g, "");
const localId = () => `local-${generateId()}`;
const collision = () =>
	new AppError(
		"Models have changed. Refresh the model list and try again.",
		409,
		"MODEL_LIBRARY_CONFLICT",
	);
const revision = () => `${libraryRevision()}:${getSettingsRevision()}`;
function label(value: string) {
	return value
		.trim()
		.replace(/\p{Cc}/gu, " ")
		.slice(0, 256)
		.trim();
}

/** Materialize only newly published bindings, never the contents of a caller-supplied request.
 * Cold discovery is chunked. Publishing uses compare-and-swap, so a user edit made while
 * yielding cannot be lost. No lookup of a configured binding ever has to rebuild its seed. */
async function discover() {
	assertLibraryReadable();
	const prior = libraryInventory();
	const additions = getVisibleModels(true).filter(
		(value) =>
			!prior.sources.has(value) &&
			value.length <= 1024 &&
			/^[^:\s\p{Cc}]+:[^\p{Cc}]+$/u.test(value) &&
			!value.startsWith("auto:") &&
			!value.startsWith("__"),
	);
	if (!additions.length) return;
	if (prior.sources.size + additions.length > MAX_LIBRARY_SOURCES)
		throw new AppError(
			"Too many discovered sources to update the model library. Narrow the provider listings.",
			413,
			"MODEL_LIBRARY_LIMIT",
		);
	const expected = revision();
	const models = new Map(prior.models),
		sources = new Map(prior.sources);
	const custom = new Map(
		(settings.agent.customModels ?? []).map((c) => [
			c.value.includes(":") ? c.value : `${c.provider ?? "openai"}:${c.value}`,
			c.label,
		]),
	);
	// Different upstream ids on the same connection/channel can represent distinct
	// versions or reasoning tiers even when the public catalog aliases them together.
	// Keep one representative (exact first, then lowest id) and leave alternatives independent.
	const slot = (id: string, value: string) =>
		JSON.stringify([id, value.slice(0, value.lastIndexOf(":"))]);
	const occupied = new Set([...prior.sources.values()].map((s) => slot(s.modelId, s.value)));
	const discovered = [];
	const winners = new Map<string, { value: string; exact: boolean }>();
	const variants = new Set<string>();
	for (let i = 0; i < additions.length; i++) {
		if (i && i % 32 === 0) {
			await yieldToEventLoop();
			if (expected !== revision()) return;
		}
		const value = additions[i];
		const identity = identifyModelValue(value);
		const suggested = identity.modelId;
		const strong =
			suggested &&
			(identity.matchedVia === "exact" || identity.matchedVia === "alias") &&
			suggested.length <= 256 &&
			!/[:\s\p{Cc}]/u.test(suggested) &&
			!Object.hasOwn(Object.prototype, suggested)
				? suggested
				: undefined;
		const canonical = strong ? (libraryModel(strong)?.id ?? strong) : undefined;
		const bucket = canonical && slot(canonical, value);
		if (bucket) {
			const winner = winners.get(bucket);
			const exact = identity.matchedVia === "exact";
			if (winner) variants.add(bucket);
			if (!winner || (exact && !winner.exact) || (exact === winner.exact && value < winner.value))
				winners.set(bucket, { value, exact });
		}
		discovered.push({ value, canonical, bucket, matchedVia: identity.matchedVia, suggested });
	}
	for (const [index, { value, canonical, bucket, matchedVia, suggested }] of discovered.entries()) {
		if (index && index % 32 === 0) {
			await yieldToEventLoop();
			if (expected !== revision()) return;
		}
		const strong =
			bucket && !occupied.has(bucket) && winners.get(bucket)?.value === value
				? canonical
				: undefined;
		const id = strong ?? localId();
		const baseline = captureModelBaseline(value);
		const upstream = queryForModel(value).query.upstreamModelId;
		const raw = upstream === value ? value.slice(value.indexOf(":") + 1) : upstream;
		const assigned = custom.get(value);
		const name =
			label(
				(assigned && assigned !== value && assigned !== raw ? assigned : undefined) ??
					(strong && !(bucket && variants.has(bucket) && matchedVia !== "exact")
						? catalogModelName(strong)
						: undefined) ??
					raw,
			) || id;
		const family = suggested ? catalogModelFamily(suggested) : undefined;
		if (!models.has(id)) models.set(id, { id, name, ...(family && { family }), baseline });
		sources.set(value, {
			value,
			modelId: id,
			baseline,
			automatic: !!strong,
			matchedVia: matchedVia === "alias" ? "alias" : "exact",
			...(!canonical && { suggest: true as const }),
		});
	}
	if (expected !== revision() || sources.size === prior.sources.size) return;
	publishLibrary({ models, sources });
}
let pending: Promise<void> | undefined;
export function discoverModels() {
	if (!pending)
		pending = discover().finally(() => {
			pending = undefined;
		});
	return pending;
}
/** Service startup and settings/catalog refreshes seed the library without requiring an open menu. */
export function startModelLibrary() {
	let scheduled = false,
		stopped = false;
	const schedule = () => {
		if (scheduled || stopped) return;
		scheduled = true;
		setImmediate(async () => {
			if (stopped) return;
			try {
				// A notification arriving during a previous pass requires a fresh listing.
				if (pending) await pending;
				if (stopped) return;
				scheduled = false;
				await discoverModels();
			} catch (error) {
				scheduled = false;
				logger.warn("Discovered model defaults could not be saved", { error: String(error) });
			}
		});
	};
	const unsubscribe = subscribeSettingsChanges(schedule);
	const disconnect = subscribeModelListPublications(schedule);
	eventBus.on("plugin:provider_models_changed", schedule);
	schedule();
	return () => {
		stopped = true;
		unsubscribe();
		disconnect();
		eventBus.off("plugin:provider_models_changed", schedule);
	};
}

function suggestions(data: Inventory) {
	const names = new Map<string, string | null>();
	for (const model of data.models.values()) {
		if (model.id.startsWith("local-")) continue;
		const k = key(model.id);
		names.set(k, names.has(k) ? null : model.id);
	}
	return (source: LocalSource) => {
		if (!source.suggest) return;
		// Punctuation-only differences are suggestions, not authority to absorb dated/tier variants.
		const raw = source.value
			.slice(source.value.lastIndexOf(":") + 1)
			.split("/")
			.at(-1)!;
		const id = names.get(key(raw));
		return id && id !== source.modelId ? id : undefined;
	};
}
export function getModelLibrary(admin = true): ModelLibrary {
	const data = libraryInventory();
	const listed = new Set(getVisibleModels(admin));
	const excluded = new Set(settings.agent.autoExcludedProviders);
	const groups = new Map<string, LibraryModel>();
	const suggest = suggestions(data);
	for (const source of data.sources.values()) {
		const { value, modelId, automatic } = source;
		const unavailable = !listed.has(value);
		if (unavailable && !admin) continue;
		const node = data.models.get(modelId)!;
		let group = groups.get(modelId);
		if (!group) {
			const { id, name, family, renamed, aliases } = node;
			group = {
				id,
				name,
				family,
				renamed,
				aliases,
				sources: [],
				...(admin && { suggestion: suggest(source) }),
			};
			groups.set(id, group);
		} else delete group.suggestion;
		group.sources.push({
			value,
			automatic,
			...(excluded.has(provider(value)) && { excluded: true }),
			...(unavailable && { unavailable: true }),
		});
	}
	for (const group of groups.values())
		if (group.suggestion && !groups.has(group.suggestion)) delete group.suggestion;
	return {
		revision: revision(),
		models: [...groups.values()],
		canUndo: admin && !!previousLibrary(),
	};
}

function modified(data: Inventory, change: ModelLibraryAction): Inventory {
	if (change.action === "undo") {
		const previous = previousLibrary();
		if (!previous) throw new AppError("No model edit to undo.", 409, "MODEL_LIBRARY_NO_UNDO");
		return previous;
	}
	const models = new Map(data.models),
		sources = new Map(data.sources);
	if (change.action === "rename") {
		const node = models.get(change.modelId);
		if (!node) throw collision();
		if (node.name === change.name) return data;
		models.set(node.id, { ...node, name: change.name, renamed: true });
		return { models, sources };
	}
	const source = sources.get(change.source);
	if (!source) throw collision();
	const node = models.get(source.modelId)!;
	const next = { ...source };
	switch (change.action) {
		case "automatic": {
			if (
				change.enabled &&
				(settings.agent.autoExcludedProviders ?? []).includes(provider(source.value))
			)
				throw new ValidationError("This provider only allows manual selection.");
			if (source.automatic === change.enabled) return data;
			next.automatic = change.enabled;
			break;
		}
		case "dismiss": {
			if (!source.suggest) return data;
			delete next.suggest;
			break;
		}
		case "move":
		case "split": {
			const remaining = [...sources.values()].some((s) => s.modelId === node.id && s !== source);
			if (change.action === "split") {
				if (!remaining) throw new ValidationError("This source is already a separate model.");
				next.modelId = localId();
				models.set(next.modelId, {
					id: next.modelId,
					name: change.name,
					renamed: true,
					family: node.family,
					baseline: source.baseline,
				});
			} else {
				const target = models.get(change.targetId);
				if (!target || target.id === node.id)
					throw new ValidationError("Choose a different existing model.");
				next.modelId = target.id;
				if (!remaining) {
					// Existing auto references must stay valid, even after merging the final binding.
					const aliases = [...(target.aliases ?? []), node.id, ...(node.aliases ?? [])];
					if (aliases.length > MAX_LIBRARY_SOURCES)
						throw new ValidationError("Too many model aliases");
					models.set(target.id, { ...target, aliases });
					models.delete(node.id);
				}
			}
			delete next.suggest;
			break;
		}
	}
	sources.set(source.value, next);
	return { models, sources };
}
function activeRoles(data: Inventory, visible: Set<string>) {
	const blocked = new Set(settings.agent.autoExcludedProviders);
	const live = new Set<string>();
	for (const s of data.sources.values())
		if (s.automatic && visible.has(s.value) && !blocked.has(provider(s.value))) {
			live.add(s.modelId);
			for (const id of data.models.get(s.modelId)?.aliases ?? []) live.add(id);
		}
	return live;
}
function guardRoles(before: Inventory, next: Inventory) {
	const { agent } = settings;
	const refs = [
		agent.defaultModel,
		agent.summaryModel,
		agent.translationModel,
		agent.promptOptimizeModel,
		...Object.values(agent.subagentModels ?? {}),
		...Object.values(agent.subagentAllowedModels ?? {}).flat(),
	];
	const visible = new Set(getVisibleModels());
	const old = activeRoles(before, visible),
		updated = activeRoles(next, visible);
	for (const value of refs) {
		const id = parseAutoModelValue(value);
		if (id && old.has(id) && !updated.has(id))
			throw new AppError(
				"Change the model used by this role before removing its last automatic source.",
				409,
				"MODEL_LIBRARY_IN_USE",
			);
	}
}
export async function changeModelLibrary(input: unknown, actor: string, signal: AbortSignal) {
	const request = libraryChangeSchema.safeParse(input);
	if (!request.success) throw new ValidationError("Invalid model library change");
	return settingsUpdateLock.acquire("settings", async () => {
		signal.throwIfAborted();
		const { authSessionStore } = await import("./auth/store");
		const principal = await authSessionStore.findSessionState(actor);
		signal.throwIfAborted();
		if (principal?.role !== "admin")
			throw new AppError("Administrator access required", 403, "ADMIN_REQUIRED");
		if (request.data.revision !== revision()) throw collision();
		const data = libraryInventory(),
			next = modified(data, request.data);
		if (next !== data) {
			guardRoles(data, next);
			publishLibrary(next, request.data.action !== "undo");
			notifyModelLibraryChange();
		}
		return getModelLibrary();
	});
}
