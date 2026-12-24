/**
 * Retire legacy aggregations before session recovery. Persist only a bounded report of
 * choices and definitions, never a settings snapshot, prompts, or complete trait payloads.
 * Rows are compare-and-set in small transactions. Settings (including the definitions)
 * go last: a crash leaves all inputs needed to rerun the remaining work on the next boot.
 */
import { existsSync, readFileSync, renameSync, statSync } from "node:fs";
import { isAggregationValue } from "@shared/aggregation-migration";
import { UNAVAILABLE_MODEL_PREFIX } from "@shared/model-selection";
import {
	isSubagentReasoningEffort,
	MAX_SUBAGENT_FIXED_EFFORTS_PER_POOL,
	MAX_SUBAGENT_MODEL_REFERENCE_LENGTH,
	SUBAGENT_POOL_TYPES,
} from "@shared/subagent-model-policy";
import { and, eq, gt, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { hooks, narrators, projects, scheduledTasks, userPreferences } from "../db/schema";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import {
	getSettingsRevision,
	narraforkDir,
	type NarraForkSettings,
	saveSettings,
	settings,
} from "../lib/settings";
import {
	AggregationRetirement,
	MAX_COMMANDS_LENGTH,
	MAX_TRAITS_LENGTH,
} from "./aggregation-retirement";
import { allRows, applyUpdates, type PlannedUpdate, selectFrom } from "./migration-db";

const JOURNAL_PATH = `${narraforkDir}/aggregation-migration.json`;
const BATCH_SIZE = 128;
const MAX_PLAN_BYTES = 16 * 1024 * 1024;
const MAX_CHANGED_ROWS = 50_000;
const TABLES = {
	narrators,
	scheduled_tasks: scheduledTasks,
	hooks,
	projects,
	user_preferences: userPreferences,
};

type TableName = keyof typeof TABLES;
/** Database column to schema property. */
const COLUMNS = {
	model: "model",
	pending_model_restore: "pendingModelRestore",
	traits: "traits",
	commands: "commands",
	chapter_settings: "chapterSettings",
} as const;
type ColumnName = keyof typeof COLUMNS;

export interface AggregationRowChange {
	table: TableName;
	column: ColumnName;
	id: string;
	before: string;
	after: string;
}

export interface AggregationMigrationPlan {
	rows: AggregationRowChange[];
	settings: NarraForkSettings | null;
	unresolved: number;
	report: AggregationRetirement;
	revision: number;
}

function migrateSettings(config: NarraForkSettings, migration: AggregationRetirement) {
	const next = structuredClone(config);
	const agent = next.agent;
	const defined = "modelAggregations" in agent;
	if ("modelAggregations" in agent) delete agent.modelAggregations;
	for (const key of [
		"defaultModel",
		"summaryModel",
		"translationModel",
		"promptOptimizeModel",
	] as const) {
		if (agent[key]) agent[key] = migration.choice(`agent.${key}`, agent[key]);
	}
	for (const [key, value] of Object.entries(agent.subagentModels)) {
		if (value)
			agent.subagentModels[key as keyof typeof agent.subagentModels] = migration.choice(
				`agent.subagentModels.${key}`,
				value,
			);
	}
	for (const key of SUBAGENT_POOL_TYPES) {
		const pool = agent.subagentAllowedModels[key];
		if (pool?.some(isAggregationValue)) {
			agent.subagentAllowedModels[key] = [
				...new Set(
					pool.flatMap((value) => migration.pool(`agent.subagentAllowedModels.${key}`, value)),
				),
			];
		}
		const efforts = agent.subagentModelReasoningEfforts;
		const old = efforts?.[key];
		if (!efforts || !old || !Object.keys(old).some(isAggregationValue)) continue;
		// Explicit entries have priority, independent of insertion order. An expired grant
		// must not change a different model's tier or turn a nonempty pool into 'allow all'.
		const migrated = new Map(Object.entries(old).filter(([name]) => !isAggregationValue(name)));
		const field = `agent.subagentModelReasoningEfforts.${key}`;
		for (const [before, effort] of Object.entries(old)) {
			if (!isAggregationValue(before)) continue;
			for (const model of migration.pool(field, before, effort)) {
				const conflict = migrated.has(model) && migrated.get(model) !== effort;
				if (
					conflict ||
					!isSubagentReasoningEffort(effort) ||
					model.startsWith(UNAVAILABLE_MODEL_PREFIX) ||
					model.length > MAX_SUBAGENT_MODEL_REFERENCE_LENGTH ||
					(!migrated.has(model) && migrated.size >= MAX_SUBAGENT_FIXED_EFFORTS_PER_POOL)
				) {
					migration.record({
						field,
						before,
						after: null,
						reason: conflict ? `effort-conflict:${model}` : "unavailable-effort",
						...(isSubagentReasoningEffort(effort) && { effort }),
					});
					continue;
				}
				migrated.set(model, effort);
			}
		}
		efforts[key] = Object.fromEntries(migrated);
	}
	for (const [index, channel] of (next.search?.channels ?? []).entries()) {
		if (channel.model)
			channel.model = migration.choice(`search.channels.${index}.model`, channel.model);
	}
	// A virtual group never owned a provider protocol or a custom source. Do not
	// silently apply its metadata to an unrelated real source, or list a dead choice.
	const retain = (field: string, value: string) => {
		if (!isAggregationValue(value)) return true;
		migration.record({ field, before: value, after: null, reason: "retired-metadata" });
		return false;
	};
	agent.hiddenModels = agent.hiddenModels.filter((value) => retain("agent.hiddenModels", value));
	agent.customModels = agent.customModels.filter(({ value }) =>
		retain("agent.customModels", value),
	);
	for (const key of ["modelProtocols", "modelProtocolOverrides"] as const) {
		for (const model of Object.keys(agent[key] ?? {})) {
			if (!retain(`agent.${key}`, model)) delete agent[key]?.[model];
		}
	}
	return defined || migration.changed ? next : null;
}

export async function planAggregationMigration(
	config: NarraForkSettings = settings,
	reservedRenames?: ReadonlyMap<string, string>,
): Promise<AggregationMigrationPlan> {
	const revision = getSettingsRevision();
	const report = new AggregationRetirement(
		"modelAggregations" in config.agent ? config.agent.modelAggregations : undefined,
		reservedRenames,
	);
	const next = migrateSettings(config, report);
	const rows: AggregationRowChange[] = [];
	let bytes = 0;
	const readCommands = (column: SQLiteColumn) =>
		sql`case when ${column} like ${reservedRenames?.size ? "%modelOverride%" : '%"__agg__%'} then substr(${column}, 1, ${MAX_COMMANDS_LENGTH + 1}) end`;
	// Filter inside each indexed page, not in WHERE: a LIKE over a sparse unindexed
	// column could scan the entire table in a single synchronous SQLite call.
	for (const table of Object.keys(TABLES) as TableName[]) {
		const source = TABLES[table];
		const columns = {
			id: source.id,
			...("model" in source && { model: sql`substr(${source.model}, 1, 2049)` }),
			...("pendingModelRestore" in source && {
				pending_model_restore: sql`substr(${source.pendingModelRestore}, 1, 2049)`,
			}),
			...("traits" in source && {
				traits: sql`case when ${source.traits} like '%custom-subagent-models:%' then substr(${source.traits}, 1, ${MAX_TRAITS_LENGTH + 1}) end`,
			}),
			...("commands" in source && { commands: readCommands(source.commands) }),
			...("chapterSettings" in source && {
				chapter_settings: readCommands(source.chapterSettings),
			}),
		};
		let lastId: string | undefined;
		for (;;) {
			const batch: Array<{ id: string } & Partial<Record<ColumnName, string | null>>> =
				await allRows(
					selectFrom(source, columns)
						.where(lastId !== undefined ? gt(source.id, lastId) : undefined)
						.orderBy(source.id)
						.limit(BATCH_SIZE),
				);
			for (const row of batch) {
				for (const column of Object.keys(COLUMNS) as ColumnName[]) {
					const before = row[column];
					if (!before) continue;
					const field = `${table}.${row.id}.${column}`;
					let after: string;
					if (column === "traits") after = report.traits(field, before);
					else if (column === "commands" || column === "chapter_settings")
						after = report.commands(field, before);
					else {
						if (!reservedRenames?.size && !isAggregationValue(before)) continue;
						if (before.length > 2048) throw new Error(`Oversized legacy model at ${field}`);
						after = report.choice(field, before);
					}
					if (after === before) continue;
					bytes += Buffer.byteLength(before) + Buffer.byteLength(after) + Buffer.byteLength(row.id);
					if (rows.length >= MAX_CHANGED_ROWS || bytes > MAX_PLAN_BYTES)
						throw new Error("Aggregation migration plan exceeds 50,000 changes or 16 MiB");
					rows.push({ table, column, id: row.id, before, after });
				}
			}
			if (batch.length < BATCH_SIZE) break;
			lastId = batch.at(-1)!.id;
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	}
	return { rows, settings: next, unresolved: report.unresolved, report, revision };
}

function update(row: AggregationRowChange): PlannedUpdate {
	const table = TABLES[row.table];
	const property = COLUMNS[row.column];
	const fields: Partial<Record<typeof property, SQLiteColumn>> = table;
	const column = fields[property];
	if (!column) throw new Error(`Invalid aggregation target ${row.table}.${row.column}`);
	// Compare raw text for JSON columns: normalization of whitespace would defeat CAS.
	return {
		table,
		set: { [property]: sql`${row.after}` },
		where: and(eq(table.id, row.id), sql`${column} = ${row.before}`),
	};
}

async function applyRows(rows: readonly AggregationRowChange[]): Promise<number> {
	let applied = 0;
	for (let start = 0; start < rows.length; start += BATCH_SIZE) {
		if (start) await new Promise<void>((resolve) => setImmediate(resolve));
		applied += await applyUpdates(rows.slice(start, start + BATCH_SIZE).map(update));
	}
	return applied;
}

export async function commitAggregationMigration(plan: AggregationMigrationPlan): Promise<number> {
	const checkRevision = () => {
		if (getSettingsRevision() !== plan.revision)
			throw new Error("Settings changed during aggregation migration; retry with the new settings");
	};
	checkRevision();
	if (plan.settings && !plan.settings.agent) throw new Error("Invalid migration settings");
	const file = plan.report.backup("startup");
	const applied = await applyRows(plan.rows);
	if (plan.settings) {
		checkRevision();
		saveSettings(plan.settings);
	}
	if (file)
		logger.info("Retired legacy model aggregations", {
			file,
			applied,
			skipped: plan.rows.length - applied,
			unresolved: plan.unresolved,
		});
	return applied;
}

/** v1 could pick an arbitrary first model. Undo only matching writes, then re-plan safely. */
async function recoverJournal(): Promise<void> {
	if (!existsSync(JOURNAL_PATH)) return;
	if (statSync(JOURNAL_PATH).size > MAX_PLAN_BYTES)
		throw new Error("Oversized aggregation migration journal");
	const journal = z
		.object({
			version: z.literal(1),
			rows: z
				.array(
					z
						.object({
							table: z.enum(["narrators", "scheduled_tasks", "hooks"]),
							column: z.enum(["model", "pending_model_restore"]),
							id: z.string().min(1).max(256),
							before: z.string().max(2048).refine(isAggregationValue),
							after: z.string().min(1).max(2048),
						})
						.refine((row) => row.column === "model" || row.table === "narrators"),
				)
				.max(MAX_CHANGED_ROWS),
		})
		.safeParse(JSON.parse(readFileSync(JOURNAL_PATH, "utf8")));
	if (!journal.success)
		throw new Error(
			`Invalid aggregation migration journal at ${JOURNAL_PATH}; inspect before retrying`,
		);
	await applyRows(
		journal.data.rows.map((row) => ({ ...row, before: row.after, after: row.before })),
	);
	const backup = `${JOURNAL_PATH}.${generateId()}.recovered`;
	renameSync(JOURNAL_PATH, backup);
	logger.warn("Recovered interrupted legacy model migration; rechecking choices", { backup });
}

export async function migrateAggregationsOnStartup(
	reservedRenames?: ReadonlyMap<string, string>,
): Promise<void> {
	if (
		[...(settings.customApiProviders ?? []), ...(settings.nugProviders ?? [])].some(
			(provider) => provider.prefix === "auto",
		)
	) {
		logger.warn(
			"Model aggregation migration postponed: rename the provider still prefixed `auto` and restart",
		);
		return;
	}
	try {
		await recoverJournal();
		await commitAggregationMigration(await planAggregationMigration(settings, reservedRenames));
	} catch (error) {
		logger.error(
			"Legacy model migration incomplete; unmigrated choices are unavailable. Check disk and settings; restart to retry",
			{ error: String(error) },
		);
	}
}
