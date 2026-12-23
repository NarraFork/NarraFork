import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import type { ModelLibrary, ModelLibraryAction } from "@shared/model-library";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { db } from "../db";
import { users } from "../db/schema";
import { generateId } from "../lib/id";
import {
	getEffectiveModelProfile,
	getModelEditorRevision,
	replaceModelOverridesForTests,
	rewriteConnectionOverrides,
} from "../lib/model-catalog";
import { describeModel } from "../lib/model-catalog/describe";
import {
	exportLibrary,
	importLibrary,
	libraryIdentity,
	libraryInventory,
	libraryModel,
	librarySnapshot,
	publishLibrary,
} from "../lib/model-catalog/model-library";
import { ModelOptionsCacheMap } from "../lib/model-options-contract";
import { deleteNugCachedModels, setNugCachedModels } from "../lib/nug-model-cache";
import {
	listAutoModelCandidates,
	normalizeAutoModelValueForSave,
	resolveEffectiveModel,
	settings,
} from "../lib/settings";
import { getModelLibrary, startModelLibrary } from "../services/model-library";
import { modelCatalogRoutes } from "./model-catalog";

const actor = generateId(),
	testProvider = generateId();
const saved = structuredClone(settings),
	initial = libraryInventory();
const opus = "claude-opus-5-5",
	auto = `auto:${opus}`;
const a = `libraryA:${opus}`,
	b = `libraryB:${opus}`,
	manual = `libraryGateway:devin:${opus}`;
const kiro = "libraryGateway:kiro:claude-opus-5.5",
	medium = "libraryGateway:relay:claude-opus-5-5-medium",
	unknown = "libraryA:private-model:beta";
const values = [a, b, manual, kiro, medium, unknown];
const app = new Hono();
let admin = true;
app.use("*", async (c, next) => {
	c.set("user", {
		sub: actor,
		sid: "library-test-session",
		role: admin ? "admin" : "user",
		iat: 0,
		exp: 0,
	});
	await next();
});
app.route("/api/model-catalog", modelCatalogRoutes);
const put = (path: string, body: object) =>
	app.request("/api/model-catalog/" + path, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
async function load(): Promise<ModelLibrary> {
	const r = await app.request("/api/model-catalog/auto");
	expect(r.status).toBe(200);
	const payload = await r.json();
	expect(JSON.stringify(payload.library)).not.toContain("not-in-library");
	return payload.library;
}
async function change(
	action: ModelLibraryAction,
	status = 200,
	revision = getModelLibrary().revision,
): Promise<ModelLibrary> {
	const res = await put("library", { ...action, revision });
	const body = await res.json();
	expect(res.status, JSON.stringify(body).slice(0, 160)).toBe(status);
	return body;
}
const node = (data: ModelLibrary, value: string) =>
	data.models.find((m) => m.sources.some((s) => s.value === value))!;
let restore: () => void;
db.insert(users)
	.values({
		id: actor,
		username: actor,
		role: "admin",
		passwordHash: "unused",
		createdAt: new Date().toISOString(),
	})
	.run();
beforeEach(() => {
	admin = true;
	restore = replaceModelOverridesForTests({});
	settings.agent.disabledProviders = ["codex"];
	settings.agent.hiddenModels = [];
	settings.agent.autoExcludedProviders = ["libraryGateway"];
	settings.agent.defaultModel = auto;
	settings.agent.summaryModel = b;
	settings.customApiProviders = ["libraryA", "libraryB"].map((prefix) => ({
		id: prefix,
		prefix,
		name: prefix,
		protocol: "completions-compatible",
		apiKey: "",
		baseUrl: "https://example.invalid",
		defaultModel: opus,
	}));
	settings.nugProviders = [
		{
			id: testProvider,
			prefix: "libraryGateway",
			name: "gateway",
			apiKey: "not-in-library",
			baseUrl: "https://example.invalid",
			defaultModel: "kiro:claude-opus-5.5",
		},
	];
	setNugCachedModels(
		testProvider,
		[manual, kiro, medium].map((v) => ({
			id: v.slice(v.indexOf(":") + 1),
			model: v.split(":")[2],
			channel: v.split(":")[1],
			channelType: "anthropic",
		})),
	);
	settings.agent.customModels = values.map((value) => ({
		value,
		label: value,
		provider: value.split(":")[0],
	}));
});
afterEach(() => {
	restore();
	publishLibrary(initial);
	Object.assign(settings, structuredClone(saved));
	deleteNugCachedModels(testProvider);
});
afterAll(() => {
	db.delete(users).where(eq(users.id, actor)).run();
});

test("a suggestion never routes until confirmed; correction retains a pin and the provider exclusion", async () => {
	const before = await load();
	expect(node(before, a).sources.map((s) => s.value)).toEqual([a, b, manual]);
	expect(node(before, kiro).suggestion).toBe(opus);
	expect(node(before, medium).suggestion).toBeUndefined();
	const snapshot = librarySnapshot();
	const first = node(before, kiro).id;
	const rejected = await change({ action: "dismiss", source: kiro });
	expect(node(rejected, kiro).suggestion).toBeUndefined();
	expect(node(await load(), kiro).id).toBe(first);
	const restored = await change({ action: "undo" });
	expect(node(restored, kiro).suggestion).toBe(opus);
	const moved = await change({ action: "move", source: kiro, targetId: opus });
	expect(node(moved, kiro).sources).toHaveLength(4);
	expect(moved.models.length).toBe(before.models.length - 1);
	expect(snapshot.identity(kiro)?.modelId).toBe(first);
	expect(libraryModel(first)?.id).toBe(opus);
	expect(resolveEffectiveModel(kiro)).toBe(kiro);
	expect(listAutoModelCandidates(opus)).toEqual([a, b]);
	expect(normalizeAutoModelValueForSave(`auto:${first}`)).toBe(auto);
	await change({ action: "automatic", source: kiro, enabled: true }, 400);
	const split = await change({ action: "split", source: kiro, name: "Kiro isolated" });
	expect(node(split, kiro).name).toBe("Kiro isolated");
	expect(node(split, kiro).suggestion).toBeUndefined();
	expect(node(split, a).sources).toHaveLength(3);
	const undone = await change({ action: "undo" });
	expect(node(undone, kiro).id).toBe(opus);
	expect(undone.canUndo).toBe(false);
});

test("local identities survive reload, temporary delisting, corrections and prefix migration", async () => {
	const start = await load();
	const id = node(start, unknown).id;
	expect(id.startsWith("local-")).toBe(true);
	await change({ action: "rename", modelId: id, name: "My own model" });
	await change({ action: "automatic", source: unknown, enabled: true });
	const serialized = JSON.parse(JSON.stringify(exportLibrary()));
	expect(JSON.stringify(serialized)).not.toContain("not-in-library");
	publishLibrary(initial);
	importLibrary(serialized);
	expect(libraryIdentity(unknown)?.name).toBe("My own model");
	expect(libraryIdentity(unknown)?.modelId).toBe(id);
	expect(normalizeAutoModelValueForSave(`auto:${id}`)).toBe(`auto:${id}`);
	expect(resolveEffectiveModel(`auto:${id}`)).toBe(unknown);
	const all = settings.agent.customModels;
	settings.agent.customModels = all.filter((m) => m.value !== unknown);
	expect(node(await load(), unknown).sources[0].unavailable).toBe(true);
	expect(() => resolveEffectiveModel(`auto:${id}`)).toThrow(/No configured provider/);
	admin = false;
	expect(node(await load(), unknown)).toBeUndefined();
	admin = true;
	settings.agent.customModels = all;
	expect(node(await load(), unknown).id).toBe(id);
	expect(() => rewriteConnectionOverrides((value) => (value === unknown ? a : value))).toThrow(
		/would both become|conflict/,
	);
	expect(libraryIdentity(unknown)?.name).toBe("My own model");
	rewriteConnectionOverrides((v) => v.replace(/^libraryA:/, "renamed:"));
	expect(libraryIdentity("renamed:private-model:beta")?.modelId).toBe(id);
	expect(libraryIdentity(unknown)).toBeUndefined();
});

test("parameter scope is revision bound; source overrides survive moves and resets inherit again", async () => {
	const data = await load();
	const local = node(data, unknown).id;
	const patch = (
		model: string,
		scope: "model" | "connection",
		key: string,
		fields: object | null,
		expectedRevision: string | undefined = getModelEditorRevision(),
	) => put("overrides", { model, scope, key, fields, expectedRevision });
	expect(describeModel(unknown, true).modelWideEditable).toBe(true);
	const before = getModelEditorRevision();
	const initialSave = await patch(unknown, "model", local, { contextWindow: 160000 });
	expect(initialSave.status).toBe(200);
	expect((await initialSave.json()).overrideRevision).not.toBe(before);
	expect(describeModel(unknown).effective.contextWindow?.value).toBe(160000);
	expect((await patch(unknown, "model", local, {}, before)).status).toBe(409);
	expect(
		(await put("overrides", { model: unknown, scope: "model", key: local, fields: null })).status,
	).toBe(409);
	expect((await patch("bad:fake", "model", local, {})).status).toBe(409);
	expect((await patch(a, "connection", b, {})).status).toBe(409);
	expect((await patch(a, "model", opus, { contextWindow: 180000 })).status).toBe(200);
	expect(
		(
			await patch(a, "connection", a, {
				contextWindow: 90000,
				reasoningLevels: ["low", "high"],
				defaultReasoningLevel: "high",
			})
		).status,
	).toBe(200);
	expect(describeModel(a).effective.contextWindow?.value).toBe(90000);
	expect(describeModel(b).effective.contextWindow?.value).toBe(180000);
	expect(getEffectiveModelProfile(a).reasoning.levels).toEqual(["low", "high"]);
	const preMove = getModelEditorRevision();
	const separate = await change({ action: "split", source: a, name: "Lab" });
	expect((await patch(a, "model", opus, {}, preMove)).status).toBe(409);
	expect((await patch(a, "model", opus, {})).status).toBe(409);
	expect(describeModel(a).catalogModelId).toBe(node(separate, a).id);
	expect(describeModel(a).effective.contextWindow?.value).toBe(90000);
	await change({ action: "undo" });
	expect((await patch(a, "connection", a, null)).status).toBe(200);
	expect(describeModel(a).effective.contextWindow?.value).toBe(180000);
});

test("only live administrators may edit and a stale/forged write cannot strand an active role", async () => {
	const first = await load();
	admin = false;
	await change({ action: "rename", modelId: opus, name: "no" }, 403);
	admin = true;
	db.update(users).set({ role: "user" }).where(eq(users.id, actor)).run();
	try {
		await change({ action: "automatic", source: a, enabled: false }, 403);
	} finally {
		db.update(users).set({ role: "admin" }).where(eq(users.id, actor)).run();
	}
	expect(
		(
			await put("library", {
				revision: first.revision,
				action: "automatic",
				source: "not:published",
				enabled: true,
				apiKey: "x",
			})
		).status,
	).toBe(400);
	await change({ action: "automatic", source: a, enabled: false });
	expect(listAutoModelCandidates(opus)).toEqual([b]);
	expect(resolveEffectiveModel(auto, "libraryA")).toBe(b);
	expect(resolveEffectiveModel(a)).toBe(a);
	await change({ action: "rename", modelId: opus, name: "stale" }, 409, first.revision);
	await change({ action: "automatic", source: b, enabled: false }, 409);
	expect(resolveEffectiveModel("__default__")).toBe(b);
});

test("startup and provider publications admit new sources once, without opening a menu", async () => {
	const stop = startModelLibrary();
	const changed = new ModelOptionsCacheMap<string, string[]>();
	const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
	try {
		await tick();
		expect(libraryIdentity(a)?.modelId).toBe(opus);
		const newModel = "libraryB:unlisted-beta";
		settings.agent.customModels.push({
			value: newModel,
			provider: "libraryB",
			label: "Private beta",
		});
		changed.set("libraryB", [newModel]);
		await tick();
		const first = librarySnapshot();
		expect(first.identity(newModel)?.name).toBe("Private beta");
		changed.set("libraryB", [newModel]);
		await tick();
		expect(librarySnapshot().revision).toBe(first.revision);
	} finally {
		stop();
	}
});

test("a directory is not an account and multiple versions at one endpoint stay separate", async () => {
	settings.agent.disabledProviders = [];
	const names = [
		"deepseek-v4.1-flash-1017",
		"deepseek-v4.1-flash",
		"gemini-4-neon-medium",
		"gemini-4-neon-high",
	];
	for (const key of names)
		settings.agent.customModels.push({
			value: "libraryB:" + key,
			provider: "libraryB",
			label: key,
		});
	const view = await load();
	expect(view.models.flatMap((m) => m.sources).some((s) => s.value.startsWith("codex:"))).toBe(
		false,
	);
	const entries = names.map((name) => node(view, "libraryB:" + name));
	expect(new Set(entries.map((m) => m.id)).size).toBe(names.length);
	expect(entries[1].id).toBe("deepseek-flash");
	expect(listAutoModelCandidates("deepseek-flash")).toEqual(["libraryB:deepseek-v4.1-flash"]);
	const snapshot = librarySnapshot();
	settings.agent.customModels.reverse();
	await load();
	expect(librarySnapshot().revision).toBe(snapshot.revision);
	// An administrator may then explicitly group a second version and allow it to route.
	const second = "libraryB:" + names[0];
	await change({ action: "move", source: second, targetId: "deepseek-flash" });
	expect(listAutoModelCandidates("deepseek-flash")).not.toContain(second);
	await change({ action: "automatic", source: second, enabled: true });
	expect(listAutoModelCandidates("deepseek-flash")).toEqual([
		"libraryB:deepseek-v4.1-flash",
		second,
	]);
});
