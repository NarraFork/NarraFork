import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { ModelLibrary, ModelLibraryAction } from "@shared/model-library";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { db } from "../db";
import { users } from "../db/schema";
import { AppError } from "../lib/errors";
import { generateId } from "../lib/id";
import {
	getEffectiveModelProfile,
	getModelEditorRevision,
	getModelOverride,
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
	MAX_LIBRARY_SOURCES,
	publishLibrary,
} from "../lib/model-catalog/model-library";
import * as libraryStore from "../lib/model-catalog/model-library";
import { ModelOptionsCacheMap } from "../lib/model-options-contract";
import { deleteNugCachedModels, setNugCachedModels } from "../lib/nug-model-cache";
import {
	listAutoModelCandidates,
	normalizeAutoModelValueForSave,
	resolveEffectiveModel,
	settings,
} from "../lib/settings";
import { routingRuleSchema } from "../lib/validators/model-routing";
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
// Suggestions require a punctuation-only spelling that isn't a registered alias.
const kiroModel = `kiro:${opus.replaceAll("-", ".")}`;
const kiro = `libraryGateway:${kiroModel}`,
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
			defaultModel: kiroModel,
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

const addModel = (value: string) =>
	settings.agent.customModels.push({ value, provider: value.split(":")[0], label: value });

test("a provider prefix with inner spaces is listed, admitted, edited and ordered", async () => {
	for (const prefix of ["My Relay", "团队 / api-v2"]) {
		settings.customApiProviders!.push({
			...settings.customApiProviders![0],
			id: prefix,
			prefix,
			name: prefix,
		});
		addModel(`${prefix}:${opus}`);
	}
	const spaced = ["My Relay", "团队 / api-v2"].map((prefix) => `${prefix}:${opus}`);
	const data = await load();
	for (const value of spaced) {
		expect(node(data, value).id).toBe(opus);
		expect(resolveEffectiveModel(value)).toBe(value);
	}
	expect(listAutoModelCandidates(opus)).toEqual(expect.arrayContaining(spaced));
	const split = await change({ action: "split", source: spaced[0], name: "Mine" });
	expect(node(split, spaced[0]).name).toBe("Mine");
	expect(routingRuleSchema.safeParse({ mode: "ordered", sources: [...spaced, a] }).success).toBe(
		true,
	);
	const copy = JSON.parse(JSON.stringify(exportLibrary()));
	publishLibrary(initial);
	importLibrary(copy);
	expect(libraryIdentity(spaced[1])?.modelId).toBe(opus);
});

test("shared parameters follow an independent variant, a move and a split, and undo returns them", async () => {
	restore();
	restore = replaceModelOverridesForTests({
		models: { "gemini-4-neon": { contextWindow: 222000 }, [opus]: { prices: { input: "3" } } },
	});
	const variants = ["gemini-4-neon-high", "gemini-4-neon-medium"].map((id) => `libraryB:${id}`);
	for (const value of variants) addModel(value);
	const window = (value: string) => getEffectiveModelProfile(value).contextWindow;
	for (const value of variants) expect(window(value)).toBe(222000);
	const data = await load();
	const ids = variants.map((value) => node(data, value).id);
	expect(new Set(ids).size).toBe(2);
	for (const value of variants) expect(window(value)).toBe(222000);

	const variant = variants[ids.findIndex((id) => id.startsWith("local-"))];
	const id = node(data, variant).id;
	await change({ action: "move", source: variant, targetId: opus });
	expect(getModelOverride("connection", variant)).toEqual({ contextWindow: 222000 });
	expect(window(variant)).toBe(222000);
	const undone = await change({ action: "undo" });
	expect(node(undone, variant).id).toBe(id);
	expect(getModelOverride("connection", variant)).toBeUndefined();
	expect(window(variant)).toBe(222000);

	const split = await change({ action: "split", source: a, name: "Lab" });
	const lab = node(split, a).id;
	expect(getModelOverride("model", lab)).toEqual({ prices: { input: "3" } });
	expect(getEffectiveModelProfile(a).referencePricing?.input).toBe("3");
	await change({ action: "undo" });
	expect(getModelOverride("model", lab)).toBeUndefined();

	// The source's own fields win; parameters edited after the move survive its undo.
	expect(
		(
			await put("overrides", {
				model: a,
				scope: "connection",
				key: a,
				fields: { contextWindow: 90000, prices: { output: "7" } },
				expectedRevision: getModelEditorRevision(),
			})
		).status,
	).toBe(200);
	await change({ action: "move", source: a, targetId: node(await load(), unknown).id });
	expect(getModelOverride("connection", a)).toEqual({
		contextWindow: 90000,
		prices: { input: "3", output: "7" },
	});
	const edited = { contextWindow: 91000 };
	await put("overrides", {
		model: a,
		scope: "connection",
		key: a,
		fields: edited,
		expectedRevision: getModelEditorRevision(),
	});
	await change({ action: "undo" });
	expect(getModelOverride("connection", a)).toEqual(edited);
});

test("a hidden source takes the automatic place only when nothing visible can", async () => {
	const exact = "libraryB:deepseek-flash",
		alias = "libraryB:deepseek-v4.1-flash";
	addModel(exact);
	addModel(alias);
	settings.agent.hiddenModels = [exact];
	const data = await load();
	expect(node(data, alias).id).toBe("deepseek-flash");
	expect(node(data, exact).id).not.toBe("deepseek-flash");
	expect(listAutoModelCandidates("deepseek-flash")).toEqual([alias]);

	// The hidden one was admitted alone first; a visible arrival still gets the place.
	publishLibrary(initial);
	settings.agent.customModels = settings.agent.customModels.filter((m) => m.value !== alias);
	expect(node(await load(), exact).id).toBe("deepseek-flash");
	addModel(alias);
	await load();
	expect(listAutoModelCandidates("deepseek-flash")).toEqual([alias]);
});

test("a full library drops unedited delisted sources, admits what fits and reports the rest", async () => {
	const first = await load();
	const delisted = Array.from({ length: 20 }, (_, i) => `libraryA:gone-${i}`);
	delisted.forEach(addModel);
	const seeded = await load();
	const [renamed, toggled, tuned] = delisted;
	await change({ action: "rename", modelId: node(seeded, renamed).id, name: "Keep" });
	await change({ action: "automatic", source: toggled, enabled: true });
	restore();
	restore = replaceModelOverridesForTests({ connections: { [tuned]: { contextWindow: 5000 } } });

	settings.agent.customModels = settings.agent.customModels.filter(
		({ value }) => !delisted.includes(value),
	);
	const listed = first.models.flatMap((m) => m.sources).length;
	const room = MAX_LIBRARY_SOURCES - listed - 3;
	const names = Array.from(
		{ length: room + 5 },
		(_, i) => `libraryB:x-${String(i).padStart(4, "0")}`,
	);
	// Listing order must not decide who gets in.
	names.toReversed().forEach(addModel);
	const response = await app.request("/api/model-catalog/auto");
	expect(response.status).toBe(200);
	const payload = await response.json();
	expect(payload.libraryIssue).toBe("limit");
	expect(payload.models.some((m: { modelId: string }) => m.modelId === opus)).toBe(true);
	const { sources } = libraryInventory();
	expect(sources.size).toBe(MAX_LIBRARY_SOURCES);
	expect(delisted.filter((value) => sources.has(value))).toEqual([renamed, toggled, tuned]);
	expect(names.filter((value) => !sources.has(value))).toEqual(names.slice(room));
	const revision = librarySnapshot().revision;
	expect((await (await app.request("/api/model-catalog/auto")).json()).libraryIssue).toBe("limit");
	expect(librarySnapshot().revision).toBe(revision);

	settings.agent.customModels = settings.agent.customModels.filter(
		({ value }) => !value.startsWith("libraryB:x-"),
	);
	expect(
		(await (await app.request("/api/model-catalog/auto")).json()).libraryIssue,
	).toBeUndefined();
});

test("an import with conflicting aliases or ids keeps both histories addressable", async () => {
	const data = await load();
	const [localOnly, ofMedium] = [node(data, unknown).id, node(data, medium).id];
	const backup = JSON.parse(JSON.stringify(exportLibrary()));
	// Here `medium` joined Opus; the archive still has it as its own model, and there Opus
	// also answers for a model that exists on its own here.
	await change({ action: "move", source: medium, targetId: opus });
	expect(libraryModel(ofMedium)?.id).toBe(opus);
	const archivedOpus = backup.models.find((m: { id: string }) => m.id === opus);
	archivedOpus.aliases = [localOnly, "archived-old-id"];
	backup.sources = backup.sources.filter((s: { value: string }) => s.value !== unknown);
	backup.models = backup.models.filter((m: { id: string }) => m.id !== localOnly);
	importLibrary(backup);
	expect(libraryModel(ofMedium)?.id).toBe(ofMedium);
	expect(libraryIdentity(medium)?.modelId).toBe(ofMedium);
	expect(libraryModel(localOnly)?.id).toBe(localOnly);
	expect(libraryModel("archived-old-id")?.id).toBe(opus);

	// The archive knows the same binding under another local id: the id used here still works.
	const renamed = JSON.parse(JSON.stringify(exportLibrary()).replaceAll(localOnly, "local-other"));
	importLibrary(renamed);
	expect(libraryIdentity(unknown)?.modelId).toBe("local-other");
	expect(libraryModel(localOnly)?.id).toBe("local-other");
});

test("an unreadable library is reported while automatic models keep working", async () => {
	const unreadable = spyOn(libraryStore, "assertLibraryReadable").mockImplementation(() => {
		throw new AppError("unreadable", 503, "MODEL_LIBRARY_UNREADABLE");
	});
	try {
		const response = await app.request("/api/model-catalog/auto");
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.libraryIssue).toBe("unreadable");
		expect(body.library).toBeUndefined();
		expect(body.models.map((m: { modelId: string }) => m.modelId)).toContain(opus);
	} finally {
		unreadable.mockRestore();
	}
	expect(node(await load(), a).id).toBe(opus);
});
