import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { narrators } from "../../db/schema";
import { generateId } from "../../lib/id";
import {
	getModelOverride,
	replaceModelOverridesForTests,
	rewriteConnectionOverrides,
} from "../../lib/model-catalog";
import {
	libraryIdentity,
	libraryInventory,
	publishLibrary,
} from "../../lib/model-catalog/model-library";
import {
	getProviderPrefixChanges,
	migrateProviderPrefixReferences,
	narraforkDir,
	type NarraForkSettings,
	normalizeCustomApiProviderSettings,
	saveSettings,
	settings,
} from "../../lib/settings";
import { discoverModels } from "../model-library";
import {
	clearRemovedProviderPendingModelRestores,
	commitProviderPrefixMigration,
	planProviderPrefixNarratorMigration,
	recoverProviderPrefixMigrationOnStartup,
} from "../provider-prefix-migration-service";

// A rename moves the model library, per-source overrides, narrator rows and settings as one.
const original = structuredClone(settings);
const inventory = libraryInventory();
const journalPath = join(narraforkDir, "provider-prefix-migration.json");
const narratorId = generateId();
let restore: () => void;
let saved: string;

const withPrefix = (prefix: string) => {
	const next = structuredClone(settings) as NarraForkSettings;
	next.customApiProviders = [
		{
			id: "relay",
			name: "Relay",
			prefix,
			apiKey: "",
			baseUrl: "https://relay.example/v1",
			defaultModel: "private-x",
			protocol: "completions-compatible",
		},
	];
	normalizeCustomApiProviderSettings(next);
	return next;
};
async function rename(options: { fail?: "settings" | "database" } = {}) {
	const next = withPrefix("renamed");
	const changes = getProviderPrefixChanges(
		[settings.customApiProviders],
		[next.customApiProviders],
	);
	migrateProviderPrefixReferences(next, changes);
	const plan = await planProviderPrefixNarratorMigration(changes);
	// A list opened while the rename waits for the database must not bring anything back.
	await discoverModels();
	if (options.fail === "settings") next.agent.modelRouting = { revision: "", overrides: {} };
	if (options.fail === "database") model("changed:meanwhile");
	await commitProviderPrefixMigration(settings, next, plan);
	return changes;
}
const model = (value: string) =>
	db.update(narrators).set({ model: value }).where(eq(narrators.id, narratorId)).run();
const narratorModel = () =>
	db.select({ model: narrators.model }).from(narrators).where(eq(narrators.id, narratorId)).get()
		?.model;
const expectPrefix = (current: string, other: string) => {
	expect(libraryIdentity(`${current}:private-x`)?.modelId).toBe(saved);
	expect(libraryIdentity(`${other}:private-x`)).toBeUndefined();
	expect(getModelOverride("connection", `${current}:private-x`)).toEqual({ contextWindow: 5000 });
	expect(getModelOverride("connection", `${other}:private-x`)).toBeUndefined();
};

beforeEach(async () => {
	const next = withPrefix("relay");
	next.agent.customModels = [{ value: "relay:private-x", label: "Mine", provider: "relay" }];
	saveSettings(next);
	restore = replaceModelOverridesForTests({
		connections: { "relay:private-x": { contextWindow: 5000 } },
	});
	await discoverModels();
	saved = libraryIdentity("relay:private-x")!.modelId;
	const now = new Date().toISOString();
	db.insert(narrators)
		.values({
			id: narratorId,
			title: "relay",
			cwd: "/tmp",
			model: "relay:private-x",
			createdAt: now,
			updatedAt: now,
		})
		.run();
});
afterEach(() => {
	db.delete(narrators).where(eq(narrators.id, narratorId)).run();
	restore();
	saveSettings(structuredClone(original));
	publishLibrary(inventory);
});

test("a failed settings save leaves the library and overrides alone, and a retry succeeds", async () => {
	await expect(rename({ fail: "settings" })).rejects.toThrow();
	expectPrefix("relay", "renamed");
	expect(narratorModel()).toBe("relay:private-x");
	await discoverModels();
	await rename();
	expectPrefix("renamed", "relay");
	expect(narratorModel()).toBe("renamed:private-x");
	expect(existsSync(journalPath)).toBe(false);
	await discoverModels();
	expect([...libraryInventory().sources.keys()].filter((v) => v.endsWith(":private-x"))).toEqual([
		"renamed:private-x",
	]);
});

test("a failed database step leaves them alone too", async () => {
	await expect(rename({ fail: "database" })).rejects.toThrow(/changed while/);
	expectPrefix("relay", "renamed");
	model("relay:private-x");
	await rename();
	expectPrefix("renamed", "relay");
});

test("removed provider prefixes clear pending model restores without touching kept ones", async () => {
	const setPending = (pendingModelRestore: string | null) =>
		db.update(narrators).set({ pendingModelRestore }).where(eq(narrators.id, narratorId)).run();
	const pending = () =>
		db
			.select({ pendingModelRestore: narrators.pendingModelRestore })
			.from(narrators)
			.where(eq(narrators.id, narratorId))
			.get()?.pendingModelRestore;
	setPending("removed:private-x");
	expect(await clearRemovedProviderPendingModelRestores(["removed"])).toBe(1);
	expect(pending()).toBeNull();
	setPending("kept:private-x");
	expect(await clearRemovedProviderPendingModelRestores(["removed"])).toBe(0);
	expect(pending()).toBe("kept:private-x");
});

test("a stop between the model files and the settings is rolled back at startup", async () => {
	writeFileSync(
		journalPath,
		JSON.stringify({
			version: 1,
			changes: [{ id: "relay", from: "relay", to: "renamed" }],
			narrators: [],
		}),
	);
	// Not renamed yet: nothing to put back.
	await recoverProviderPrefixMigrationOnStartup();
	expectPrefix("relay", "renamed");
	writeFileSync(
		journalPath,
		JSON.stringify({
			version: 1,
			changes: [{ id: "relay", from: "relay", to: "renamed" }],
			narrators: [],
		}),
	);
	rewriteConnectionOverrides((value) => value.replace(/^relay:/, "renamed:"));
	await recoverProviderPrefixMigrationOnStartup();
	expectPrefix("relay", "renamed");
	expect(existsSync(journalPath)).toBe(false);
});
