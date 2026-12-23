import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { eq, inArray } from "drizzle-orm";
import { db } from "../../db";
import { apiRequests, hooks, narratorMessages, narrators, scheduledTasks } from "../../db/schema";
import { generateId } from "../../lib/id";
import { narraforkDir, type NarraForkSettings, saveSettings, settings } from "../../lib/settings";
import {
	commitAggregationMigration,
	migrateAggregationsOnStartup,
	planAggregationMigration,
} from "../aggregation-migration-service";

// Tests/preload.ts supplies a temporary NARRAFORK_HOME and isolated database.
const original = structuredClone(settings);
const narratorIds: string[] = [];
const taskIds: string[] = [];
const hookIds: string[] = [];
const now = new Date().toISOString();
const provider = (id: string, prefix: string) => ({
	id,
	name: prefix,
	prefix,
	apiKey: "",
	baseUrl: `https://${prefix}.example/v1`,
	defaultModel: "m",
	protocol: "completions-compatible" as const,
});

function narrator(model: string | null, pending: string | null = null): string {
	const id = generateId();
	narratorIds.push(id);
	db.insert(narrators)
		.values({
			id,
			title: "agg",
			cwd: "/tmp",
			model,
			pendingModelRestore: pending,
			createdAt: now,
			updatedAt: now,
		})
		.run();
	return id;
}

const modelOf = (id: string) =>
	db
		.select({ model: narrators.model, pending: narrators.pendingModelRestore })
		.from(narrators)
		.where(eq(narrators.id, id))
		.get();
const reports = () =>
	readdirSync(narraforkDir).filter(
		(name) => name.startsWith("aggregation-retirement-startup-") && name.endsWith(".json"),
	);

beforeEach(() => {
	saveSettings({
		...settings,
		customApiProviders: [provider("aggMigA", "pa"), provider("aggMigB", "pb")],
		openaiProviders: undefined,
		anthropicProviders: undefined,
		geminiProviders: undefined,
	});
	// Simulate a legacy file already loaded at cold startup; new writes must reject it.
	settings.agent = Object.assign(structuredClone(settings.agent), {
		modelAggregations: [
			{
				id: "same",
				name: "Opus",
				models: ["pa:claude-opus-4-6", "pb:claude-opus-4.6"],
				routingMode: "priority",
			},
			{
				id: "mixed",
				name: "Mix",
				models: ["pb:gpt-5.5", "pa:claude-opus-4-6"],
				routingMode: "balanced",
			},
		],
	});
});

afterEach(() => {
	saveSettings(structuredClone(original));
	if (narratorIds.length) {
		db.delete(narratorMessages).where(inArray(narratorMessages.narratorId, narratorIds)).run();
		db.delete(narrators)
			.where(inArray(narrators.id, narratorIds.splice(0)))
			.run();
	}
	if (taskIds.length)
		db.delete(scheduledTasks)
			.where(inArray(scheduledTasks.id, taskIds.splice(0)))
			.run();
	if (hookIds.length)
		db.delete(hooks)
			.where(inArray(hooks.id, hookIds.splice(0)))
			.run();
});

describe("aggregation migration", () => {
	test("removes definitions, never broadens grants and audits collisions without dumping secrets", async () => {
		Object.assign(settings.agent, {
			defaultModel: "__agg__:same",
			summaryModel: "__agg__:mixed:pa:claude-opus-4-6",
			translationModel: "__agg__:gone",
			promptOptimizeModel: "__agg__:a:nug:devin:claude",
			subagentModels: { explore: "__agg__:mixed", plan: "" },
			subagentAllowedModels: {
				explore: ["__agg__:same", "pa:claude-opus-4-6", "__agg__:mixed"],
				plan: ["__agg__:gone"],
				general: [],
			},
			subagentModelReasoningEfforts: {
				explore: { "__agg__:same": "low", "pa:claude-opus-4-6": "high" },
			},
			defaultSystemPrompt: "private text not for the backup",
		});
		settings.search = {
			channels: [{ id: "subagent", kind: "subagent", model: "__agg__:same", enabled: true }],
			customProviders: [],
		};
		const files = new Set(reports());
		const plan = await planAggregationMigration();
		expect(plan.unresolved).toBe(4);
		await commitAggregationMigration(plan);
		expect(settings.agent.defaultModel).toBe("auto:claude-opus-4-6");
		expect(settings.agent.summaryModel).toBe("pa:claude-opus-4-6");
		expect(settings.agent.translationModel).toBe("__unavailable__:gone");
		expect(settings.agent.promptOptimizeModel).toBe("nug:devin:claude");
		expect(settings.search?.channels[0]?.model).toBe("auto:claude-opus-4-6");
		expect(settings.agent.subagentModels.explore).toBe("__unavailable__:mixed");
		expect(settings.agent.subagentAllowedModels.explore).toEqual([
			"pa:claude-opus-4-6",
			"pb:claude-opus-4.6",
			"pb:gpt-5.5",
		]);
		expect(settings.agent.subagentAllowedModels.plan).toEqual(["__unavailable__:gone"]);
		expect(settings.agent.subagentModelReasoningEfforts?.explore).toEqual({
			"pa:claude-opus-4-6": "high",
			"pb:claude-opus-4.6": "low",
		});
		expect(settings.agent).not.toHaveProperty("modelAggregations");
		expect(readFileSync(`${narraforkDir}/settings.json`, "utf8")).not.toContain("__agg__");
		const file = reports().find((name) => !files.has(name));
		const text = readFileSync(`${narraforkDir}/${file}`, "utf8");
		expect(text).toContain("effort-conflict");
		expect(text).toContain("agent.subagentModels.explore");
		expect(text).toContain("__agg__:mixed");
		expect(text).not.toContain("private text");
		expect(text).not.toContain("apiKey");
	});

	test("migrates choices and restorations but not historical attribution or concurrent edits", async () => {
		const a = narrator("__agg__:same", "__agg__:mixed:pb:gpt-5.5");
		const b = narrator("codex:gpt-5.5");
		const c = narrator("__agg__:gone");
		const raced = narrator("__agg__:mixed");
		const task = generateId();
		taskIds.push(task);
		db.insert(scheduledTasks)
			.values({
				id: task,
				name: "t",
				cronExpr: "* * * * *",
				prompt: "p",
				model: "__agg__:same",
				createdAt: now,
				updatedAt: now,
			})
			.run();
		const hook = generateId();
		hookIds.push(hook);
		db.insert(hooks)
			.values({
				id: hook,
				event: "Stop",
				type: "command",
				model: "__agg__:mixed",
				createdAt: now,
				updatedAt: now,
			})
			.run();
		db.insert(apiRequests)
			.values({ id: a, narratorId: a, model: "__agg__:same", createdAt: now })
			.run();
		db.insert(narratorMessages)
			.values({
				id: a,
				narratorId: a,
				model: "__agg__:same",
				role: "assistant",
				contentJson: [],
				createdAt: now,
			})
			.run();
		const plan = await planAggregationMigration();
		db.update(narrators).set({ model: "pb:gpt-5.5-mini" }).where(eq(narrators.id, raced)).run();
		expect(await commitAggregationMigration(plan)).toBe(plan.rows.length - 1);
		expect(modelOf(a)).toEqual({ model: "auto:claude-opus-4-6", pending: "pb:gpt-5.5" });
		expect(modelOf(b)?.model).toBe("codex:gpt-5.5");
		expect(modelOf(c)?.model).toBe("__unavailable__:gone");
		expect(modelOf(raced)?.model).toBe("pb:gpt-5.5-mini");
		expect(db.select().from(scheduledTasks).where(eq(scheduledTasks.id, task)).get()?.model).toBe(
			"auto:claude-opus-4-6",
		);
		expect(db.select().from(hooks).where(eq(hooks.id, hook)).get()?.model).toBe(
			"__unavailable__:mixed",
		);
		expect(
			db.select({ model: apiRequests.model }).from(apiRequests).where(eq(apiRequests.id, a)).get()
				?.model,
		).toBe("__agg__:same");
		expect(
			db
				.select({ model: narratorMessages.model })
				.from(narratorMessages)
				.where(eq(narratorMessages.id, a))
				.get()?.model,
		).toBe("__agg__:same");
	});

	test("keeps effort and purpose with encoded custom grants without granting auto", async () => {
		const id = narrator("__default__");
		const prefix = "custom-subagent-models:";
		const data = {
			version: 1,
			pools: {
				general: [{ model: "__agg__:same", purpose: "translate", reasoningEffort: "high" }],
				plan: ["__agg__:gone"],
				review: [
					"__agg__:id:pa:m",
					"pa:m",
					...Array.from({ length: 48 }, (_, i) => `pa:m${i}`),
					"pb:overflow",
				],
			},
		};
		db.update(narrators)
			.set({ traits: ["other", prefix + Buffer.from(JSON.stringify(data)).toString("base64url")] })
			.where(eq(narrators.id, id))
			.run();
		await migrateAggregationsOnStartup();
		const traits = db
			.select({ traits: narrators.traits })
			.from(narrators)
			.where(eq(narrators.id, id))
			.get()!.traits;
		expect(traits[0]).toBe("other");
		const decoded = JSON.parse(
			Buffer.from(traits[1]!.slice(prefix.length), "base64url").toString(),
		);
		expect(decoded.pools.general).toEqual(
			["pa:claude-opus-4-6", "pb:claude-opus-4.6"].map((model) => ({
				model,
				purpose: "translate",
				reasoningEffort: "high",
			})),
		);
		expect(decoded.pools.plan).toEqual(["__unavailable__:gone"]);
		expect(decoded.pools.review).toHaveLength(49);
		expect(decoded.pools.review).not.toContain("pb:overflow");
	});

	test("a failed report write preserves both definitions and rows for a retry", async () => {
		const id = narrator("__agg__:same");
		const plan = await planAggregationMigration();
		plan.report.backup = () => {
			throw new Error("Report disk unavailable");
		};
		await expect(commitAggregationMigration(plan)).rejects.toThrow("Report disk unavailable");
		expect(modelOf(id)?.model).toBe("__agg__:same");
		expect(settings.agent).toHaveProperty("modelAggregations");
		await migrateAggregationsOnStartup();
		expect(modelOf(id)?.model).toBe("auto:claude-opus-4-6");
		expect(settings.agent).not.toHaveProperty("modelAggregations");
	});

	test("a stale settings snapshot cannot overwrite live edits or rows", async () => {
		const id = narrator("__agg__:same");
		const plan = await planAggregationMigration();
		saveSettings({ ...settings, agent: { ...settings.agent, defaultModel: "pa:other" } });
		await expect(commitAggregationMigration(plan)).rejects.toThrow("Settings changed");
		expect(modelOf(id)?.model).toBe("__agg__:same");
		expect(settings.agent.defaultModel).toBe("pa:other");
	});

	test("waits for a reserved auto provider to be renamed", async () => {
		const id = narrator("__agg__:same");
		saveSettings({
			...settings,
			customApiProviders: [...(settings.customApiProviders ?? []), provider("aggMigAuto", "auto")],
			openaiProviders: undefined,
			anthropicProviders: undefined,
			geminiProviders: undefined,
		});
		await migrateAggregationsOnStartup();
		expect(modelOf(id)?.model).toBe("__agg__:same");
		expect(settings.agent).toHaveProperty("modelAggregations");
	});

	test("a v1 crash is rechecked safely rather than replaying the arbitrary first member", async () => {
		const id = narrator("pb:gpt-5.5");
		writeFileSync(
			`${narraforkDir}/aggregation-migration.json`,
			JSON.stringify({
				version: 1,
				rows: [
					{ table: "narrators", column: "model", id, before: "__agg__:mixed", after: "pb:gpt-5.5" },
				],
			}),
		);
		await migrateAggregationsOnStartup();
		expect(modelOf(id)?.model).toBe("__unavailable__:mixed");
		const files = reports();
		await migrateAggregationsOnStartup();
		expect(reports()).toEqual(files);
		expect((await planAggregationMigration()).rows).toHaveLength(0);
	});
});
