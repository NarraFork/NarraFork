/** Migration-only reader for settings, encoded restrictions and imported snapshots. */
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AggregationForMigration,
	isAggregationValue,
	legacyGroup,
	migrateAggregationValue,
	originalMembers,
	rewriteLegacyPin,
} from "@shared/aggregation-migration";
import { parseModelSelection, UNAVAILABLE_MODEL_PREFIX } from "@shared/model-selection";
import {
	isSubagentReasoningEffort,
	MAX_SUBAGENT_FIXED_EFFORTS_PER_POOL,
	MAX_SUBAGENT_MODEL_REFERENCE_LENGTH,
} from "@shared/subagent-model-policy";
import { z } from "zod";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { identifyModelValue } from "../lib/model-catalog";
import { libraryIdentity } from "../lib/model-catalog/model-library";
import { getNarraforkHome } from "../lib/narrafork-home";

const groupSchema = z.object({
	id: z
		.string()
		.min(1)
		.max(20)
		.regex(/^[^:\s\0]+$/),
	models: z.array(z.string().max(1024)).max(20),
	name: z.string().max(100).optional(),
	routingMode: z.enum(["priority", "balanced"]).optional(),
});
const TRAIT_PREFIX = "custom-subagent-models:";
export const MAX_TRAITS_LENGTH = 256 * 1024;
export const MAX_COMMANDS_LENGTH = 256 * 1024;
const MAX_AUDIT_BYTES = 8 * 1024 * 1024;

type Change = {
	field: string;
	before: string;
	after: string | readonly string[] | null;
	reason: string;
	effort?: string;
};

function identify(member: string) {
	const local = libraryIdentity(member);
	if (local) return { strongModelId: local.modelId };
	const identity = identifyModelValue(member);
	return identity.matchedVia === "exact" || identity.matchedVia === "alias"
		? { strongModelId: identity.modelId }
		: {};
}

export class AggregationRetirement {
	private readonly groups = new Map<string, AggregationForMigration>();
	private readonly definitions: z.infer<typeof groupSchema>[] = [];
	private readonly changes: Change[] = [];
	// Many sessions can name the same group. Bound catalog work by the definitions,
	// not the number of rows (and never retain untrusted ids from an import).
	private readonly resolutions = new Map<string, ReturnType<typeof migrateAggregationValue>>();
	private bytes = 0;
	unresolved = 0;

	constructor(
		raw?: unknown,
		private readonly remaps: ReadonlyMap<string, string> = new Map(),
	) {
		if (raw === undefined) return;
		if (!Array.isArray(raw) || raw.length > 50) {
			throw new Error(
				"Invalid legacy modelAggregations. Back up and review settings.json before retrying.",
			);
		}
		const invalid = new Set<string>();
		for (const entry of raw) {
			const parsed = groupSchema.safeParse(entry);
			if (!parsed.success) {
				if (typeof entry?.id === "string") invalid.add(entry.id);
				this.record({
					field: "agent.modelAggregations",
					before: String(entry?.id ?? "").slice(0, 20),
					after: null,
					reason: "invalid-definition",
				});
				continue;
			}
			const group = parsed.data;
			this.definitions.push(group);
			if (this.groups.has(group.id)) {
				invalid.add(group.id);
				this.record({
					field: "agent.modelAggregations",
					before: group.id,
					after: null,
					reason: "duplicate-definition",
				});
			}
			this.groups.set(group.id, group);
		}
		for (const id of invalid) this.groups.delete(id);
	}

	get changed(): boolean {
		return this.definitions.length > 0 || this.changes.length > 0;
	}

	record(change: Change): void {
		this.bytes += Buffer.byteLength(JSON.stringify(change)) + 1;
		if (this.bytes > MAX_AUDIT_BYTES)
			throw new Error("Legacy model migration report exceeds 8 MiB; migrate in smaller batches");
		this.changes.push(change);
		if (
			change.after === null ||
			(typeof change.after === "string" && change.after.startsWith(UNAVAILABLE_MODEL_PREFIX))
		)
			this.unresolved++;
	}

	private rename(value: string): string {
		if (!this.remaps.size || !parseModelSelection(value)) return value;
		const colon = value.indexOf(":");
		const next = colon > 0 && this.remaps.get(value.slice(0, colon));
		return next ? `${next}${value.slice(colon)}` : value;
	}

	choice(field: string, value: string): string {
		if (!isAggregationValue(value)) return this.rename(value);
		const group = legacyGroup(value);
		const root =
			group && group.pin === undefined && this.groups.has(group.id) ? group.id : undefined;
		let result = root && this.resolutions.get(root);
		if (!result) {
			result = migrateAggregationValue(rewriteLegacyPin(value, this.remaps), this.groups, identify);
			if (root) this.resolutions.set(root, result);
		}
		if (result.kind === "unchanged") return value;
		this.record({
			field,
			before: value,
			after: result.value,
			reason: result.kind === "unavailable" ? result.reason : result.kind,
		});
		return result.value;
	}

	/** A grant is not a choice. Even a strong match must not grant new or future sources. */
	pool(field: string, value: string, effort?: unknown): readonly string[] {
		const group = legacyGroup(value);
		const members = group && group.pin === undefined && originalMembers(this.groups.get(group.id));
		if (!members) return [this.choice(field, value)];
		this.record({
			field,
			before: value,
			after: members,
			reason: "fixed-members",
			...(isSubagentReasoningEffort(effort) && { effort }),
		});
		return members;
	}

	/** Rewrite just the versioned model restriction. Never log prompts, purposes or unrelated traits. */
	traits(field: string, raw: string): string {
		if (!raw.includes(TRAIT_PREFIX)) return raw;
		if (raw.length > MAX_TRAITS_LENGTH) throw new Error(`Oversized model restrictions at ${field}`);
		const traits: unknown = JSON.parse(raw);
		if (!Array.isArray(traits)) return raw;
		let changed = false;
		for (const [index, trait] of traits.entries()) {
			if (typeof trait !== "string" || !trait.startsWith(TRAIT_PREFIX)) continue;
			let decoded;
			try {
				decoded = JSON.parse(Buffer.from(trait.slice(TRAIT_PREFIX.length), "base64url").toString());
			} catch {
				continue; // Unreadable traits aren't active. Never throw away another layer's restrictions.
			}
			if (decoded?.version !== 1 || !decoded.pools || typeof decoded.pools !== "object") continue;
			let dirty = false;
			for (const [key, entries] of Object.entries(decoded.pools)) {
				if (!Array.isArray(entries)) continue;
				const at = `${field}.${index}.${key}`;
				let poolChanged = false;
				const moved = new Map<string, { entry: unknown; explicit: boolean; effort: unknown }>();
				const granted = new Set<string>();
				for (const item of entries) {
					// Respect the original reader's limit *before* deduping destinations. A
					// collision must not promote an originally inactive 51st grant into the pool.
					if (granted.size >= MAX_SUBAGENT_FIXED_EFFORTS_PER_POOL) break;
					const rawModel = typeof item === "string" ? item : item?.model;
					const value = typeof rawModel === "string" ? rawModel.trim() : "";
					if (!value || value.length > MAX_SUBAGENT_MODEL_REFERENCE_LENGTH || granted.has(value))
						continue;
					granted.add(value);
					const explicit = !isAggregationValue(value);
					for (const model of this.pool(at, value, item?.reasoningEffort)) {
						if (model !== value) poolChanged = true;
						if (
							model.length > MAX_SUBAGENT_MODEL_REFERENCE_LENGTH ||
							(moved.size >= MAX_SUBAGENT_FIXED_EFFORTS_PER_POOL && !moved.has(model))
						) {
							this.record({ field: at, before: model, after: null, reason: "restriction-limit" });
							continue;
						}
						const existing = moved.get(model);
						const keepPrevious = existing && (existing.explicit || !explicit);
						if (existing && existing.effort !== item?.reasoningEffort) {
							const lost = keepPrevious ? item?.reasoningEffort : existing.effort;
							this.record({
								field: at,
								before: model,
								after: null,
								reason: "effort-conflict",
								...(isSubagentReasoningEffort(lost) && { effort: lost }),
							});
						}
						if (keepPrevious) continue;
						moved.set(model, {
							entry: typeof item === "string" ? model : { ...item, model },
							explicit,
							effort: item?.reasoningEffort,
						});
					}
				}
				if (poolChanged) {
					decoded.pools[key] = [...moved.values()].map(({ entry }) => entry);
					dirty = true;
				}
			}
			if (dirty) {
				traits[index] = TRAIT_PREFIX + Buffer.from(JSON.stringify(decoded)).toString("base64url");
				changed = true;
			}
		}
		if (!changed) return raw;
		const result = JSON.stringify(traits);
		if (result.length > MAX_TRAITS_LENGTH)
			throw new Error(`Expanded restrictions exceed the limit at ${field}`);
		return result;
	}

	/**
	 * Slash commands keep a model inside JSON: the user column is the array itself, project
	 * settings are `{ commands }`, saved by some writers as a JSON string inside the JSON column.
	 * A value that cannot be read has no active command, so it never holds up other rows.
	 */
	commands(field: string, raw: string): string {
		if (raw.length > MAX_COMMANDS_LENGTH) {
			logger.warn("Slash commands are too large to migrate; choose their models again", { field });
			return raw;
		}
		let value: any;
		let encoded = false;
		try {
			value = JSON.parse(raw);
			encoded = typeof value === "string";
			if (encoded) value = JSON.parse(value);
		} catch {
			return raw;
		}
		const list = Array.isArray(value) ? value : value?.commands;
		if (!Array.isArray(list)) return raw;
		let changed = false;
		for (const [index, command] of list.entries()) {
			const model = command?.modelOverride?.model;
			if (typeof model !== "string" || !model) continue;
			const next = this.choice(`${field}.${index}.modelOverride`, model);
			if (next === model) continue;
			command.modelOverride.model = next;
			changed = true;
		}
		if (!changed) return raw;
		const result = JSON.stringify(value);
		return encoded ? JSON.stringify(result) : result;
	}

	/** Write before mutation. The report describes planned CAS changes, not unverified successes. */
	backup(source: "startup" | "import"): string | undefined {
		if (!this.changed) return;
		const file = join(getNarraforkHome(), `aggregation-retirement-${source}-${generateId()}.json`);
		const tmp = `${file}.tmp`;
		try {
			writeFileSync(
				tmp,
				JSON.stringify({
					version: 2,
					source,
					definitions: this.definitions,
					planned: this.changes,
				}),
				{ mode: 0o600, flag: "wx" },
			);
			renameSync(tmp, file);
		} catch (error) {
			rmSync(tmp, { force: true });
			throw error;
		}
		if (this.unresolved)
			logger.warn(
				"Retired model choices require review. Select a replacement for each unavailable entry using this report.",
				{ source, unresolved: this.unresolved, file },
			);
		return file;
	}
}
