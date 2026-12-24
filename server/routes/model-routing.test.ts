import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { RoutingDecision, RoutingView } from "@shared/model-routing";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { db } from "../db";
import { users } from "../db/schema";
import { buildAppErrorResponse } from "../lib/app-error-response";
import {
	getSettingsRevision,
	registerAutoSourceProbe,
	reloadSettings,
	resolveEffectiveModel,
	saveSettings,
	settings,
} from "../lib/settings";
import { migrateProviderPrefixReferences } from "../lib/settings/custom-api-providers";
import { hasModelRoutingGrant, modelRoutingGrantId } from "../lib/settings/model-routing-grants";
import {
	getRoutingView,
	previewRouting,
	saveRouting,
	undoRouting,
} from "../services/model-routing";
import { modelCatalogRoutes } from "./model-catalog";

const original = structuredClone(settings);
const user = `routing-test-${crypto.randomUUID()}`;
const modelId = "claude-opus-4-6";
const a = `routingA:${modelId}`;
const b = "routingB:claude-opus-4.6";
const manual = `routingManual:${modelId}`;
const auto = `auto:${modelId}`;
const query = { modelId, stickyProvider: "routingA" };
const app = new Hono();
app.use("*", async (c, next) => {
	c.set("user", { sub: user, role: "admin", iat: 0, exp: 0 });
	await next();
});
app.onError((error, c) => buildAppErrorResponse(error, c) ?? c.json({ error: "unexpected" }, 500));
app.route("/catalog", modelCatalogRoutes);
const request = (method: string, path = "", data?: unknown) =>
	app.request(`/catalog/routing${path}`, {
		method,
		headers: { "content-type": "application/json" },
		body: data === undefined ? undefined : JSON.stringify(data),
	});
const ordered = {
	scope: "model" as const,
	...query,
	rule: { mode: "ordered" as const, sources: [b, a] },
};
const globalRule = {
	scope: "global" as const,
	...query,
	rule: { mode: "smart" as const, factors: ["subscription" as const, "sticky" as const] },
};
db.insert(users)
	.values({
		id: user,
		username: user,
		role: "admin",
		passwordHash: "unused",
		createdAt: new Date().toISOString(),
	})
	.run();
beforeEach(() => {
	const next = structuredClone(original);
	delete next.agent.modelRouting;
	delete next.agent.modelRoutingGrants;
	next.agent.defaultModel = auto;
	next.agent.summaryModel = auto;
	next.agent.autoExcludedProviders = ["routingManual"];
	next.customApiProviders = ["routingA", "routingB", "routingManual"].map((prefix) => ({
		id: `id${prefix}`,
		name: prefix,
		prefix,
		apiKey: "",
		baseUrl: "https://example.invalid",
		defaultModel: "m",
		protocol: "completions-compatible",
	}));
	next.agent.customModels = [a, b, manual, `routingB:${modelId}-special`].map((value) => ({
		value,
		label: value,
		provider: value.split(":")[0],
	}));
	saveSettings(next);
	registerAutoSourceProbe((provider) => ({
		available: true,
		subscription: provider === "routingB",
		credentialLabel: "not-for-policy",
	}));
});
afterEach(() => {
	registerAutoSourceProbe(null);
	saveSettings(structuredClone(original));
});
afterAll(() => db.delete(users).where(eq(users.id, user)).run());

describe("model routing", () => {
	test("the authenticated admin can only opt themselves in, revoke, and explicitly grant again", async () => {
		const put = (enabled: boolean, expected: boolean) =>
			request("PUT", "/grant", { enabled, expected });
		expect(await (await request("GET", "/grant")).json()).toEqual({ enabled: false });
		expect(
			(await request("PUT", "/grant", { enabled: true, expected: false, userId: "another" }))
				.status,
		).toBe(400);
		expect((await request("PUT", "/grant", { enabled: true })).status).toBe(400);
		const before = getRoutingView();
		const [a, b] = await Promise.all([put(true, false), put(true, false)]);
		expect([a.status, b.status].sort()).toEqual([200, 409]);
		const id = modelRoutingGrantId(user);
		expect(id).toBeTruthy();
		expect(hasModelRoutingGrant("another")).toBe(false);
		reloadSettings();
		expect(modelRoutingGrantId(user)).toBe(id);
		expect(await (await request("GET", "/grant")).json()).toEqual({ enabled: true });
		expect(await (await put(false, true)).json()).toEqual({ enabled: false });
		expect(hasModelRoutingGrant(user)).toBe(false);
		expect((await put(true, false)).status).toBe(200);
		expect(modelRoutingGrantId(user)).not.toBe(id);
		expect(getRoutingView()).toEqual(before);
	});
	test("admin read, dry run, write, reset and one-step undo share the request decision", async () => {
		const before = getSettingsRevision();
		const initial = (await (
			await request("GET", `?modelId=${modelId}&stickyProvider=routingA`)
		).json()) as RoutingView;
		expect(initial.decision).toEqual({ value: a, reason: "sticky" });
		expect(JSON.stringify(initial)).not.toContain("not-for-policy");
		expect(initial.sources.map((s) => s.value)).toEqual([a, b]);
		const preview = (await (await request("POST", "/preview", ordered)).json()) as RoutingView;
		expect(preview.decision).toEqual({ value: b, reason: "order" });
		expect(getSettingsRevision()).toBe(before);
		expect(resolveEffectiveModel(auto, "routingA")).toBe(a);
		const saved = (await (
			await request("PUT", "", { ...ordered, revision: initial.revision })
		).json()) as RoutingView;
		expect(saved.decision).toEqual(preview.decision);
		expect(saved.revision).not.toBe(initial.revision);
		expect(saved.undoTarget).toEqual({ scope: "model", modelId });
		expect(resolveEffectiveModel(a)).toBe(a);
		for (const target of [auto, "__default__", "__summary__"]) {
			const calls: RoutingDecision[] = [];
			expect(resolveEffectiveModel(target, "routingA", (decision) => calls.push(decision))).toBe(b);
			expect(calls).toEqual([saved.decision!]);
		}
		const page = await (await app.request("/catalog/auto")).json();
		const row = page.models.find((entry: { value: string }) => entry.value === auto);
		expect(row.manualSources).toEqual([manual]);
		expect(page.families[manual]).toBe("claude");
		expect(page.families[`routingB:${modelId}-special`]).toBe("claude");
		expect(row.sources.map((s: { value: string }) => s.value)).not.toContain(
			`routingB:${modelId}-special`,
		);
		expect(row.routingRule).toEqual(ordered.rule);
		expect(row.sources[0].value).toBe(b);
		const reset = await saveRouting({ ...ordered, rule: null, revision: saved.revision });
		expect(reset.override).toBeUndefined();
		expect(reset.decision?.value).toBe(a);
		reloadSettings();
		const result = await request("POST", "/undo", { ...query, revision: reset.revision });
		expect(result.status).toBe(200);
		const restored = (await result.json()) as RoutingView;
		expect(restored.canUndo).toBe(false);
		expect(restored.decision).toEqual(saved.decision);
		expect((await request("POST", "/undo", { ...query, revision: restored.revision })).status).toBe(
			409,
		);
	});
	test("global edits respect independent model rules, reset restores live inheritance", async () => {
		const revision = getRoutingView().revision;
		const local = await saveRouting({
			...ordered,
			rule: { mode: "smart", factors: ["sticky"] },
			revision,
		});
		const global = await saveRouting({ ...globalRule, revision: local.revision });
		expect(global.override).toEqual(local.override);
		expect(global.decision?.value).toBe(a);
		const inherited = await saveRouting({ ...ordered, rule: null, revision: global.revision });
		expect(inherited.decision).toEqual({ value: b, reason: "subscription" });
		expect(await saveRouting({ ...ordered, rule: null, revision: inherited.revision })).toEqual(
			inherited,
		);
	});
	test("a stale write, wrong undo target and permission revocation cannot apply", async () => {
		const revision = getRoutingView().revision;
		const [r1, r2] = await Promise.all([
			request("PUT", "", { ...ordered, revision }),
			request("PUT", "", { ...globalRule, revision }),
		]);
		expect([r1.status, r2.status].sort()).toEqual([200, 409]);
		const view = getRoutingView();
		if (view.undoTarget?.scope === "model")
			await expect(undoRouting({ modelId: "gpt-5.5", revision: view.revision })).rejects.toThrow(
				/different model/,
			);
		await expect(
			saveRouting({ ...ordered, revision: view.revision }, () => {
				throw new Error("revoked");
			}),
		).rejects.toThrow("revoked");
		expect(getRoutingView()).toEqual(view);
	});
	test("admin role rechecked on all routes; invalid rules never change settings", async () => {
		const revision = getRoutingView().revision;
		for (const input of [
			{ ...ordered, rule: { mode: "ordered", sources: [manual] } },
			{ ...ordered, rule: { mode: "ordered", sources: [a, a] } },
			{ ...ordered, scope: "global" },
			{ ...ordered, modelId: undefined },
			{ ...ordered, modelId: "__proto__" },
			{ ...globalRule, rule: { mode: "smart", factors: ["price", "price"] } },
			{ ...globalRule, agent: { defaultModel: a } },
		]) {
			expect((await request("PUT", "", { ...input, revision })).status).toBe(400);
		}
		expect(getRoutingView().revision).toBe(revision);
		db.update(users).set({ role: "user" }).where(eq(users.id, user)).run();
		try {
			for (const [method, path] of [
				["GET", "/grant"],
				["PUT", "/grant"],
				["GET", ""],
				["POST", "/preview"],
				["POST", "/undo"],
				["PUT", ""],
			])
				expect((await request(method, path, method === "GET" ? undefined : {})).status).toBe(403);
		} finally {
			db.update(users).set({ role: "admin" }).where(eq(users.id, user)).run();
		}
	});
	test("rename moves the pinned source order and prior rule, rejects collisions before mutation", () => {
		const snap = structuredClone(settings);
		const rule = { mode: "ordered" as const, sources: [a, `routingA:channel:${modelId}`] };
		snap.agent.modelRouting = {
			revision: "before",
			overrides: { [modelId]: rule },
			undo: { scope: "model", modelId, rule },
		};
		expect(
			migrateProviderPrefixReferences(snap, [{ id: "idRoutingA", from: "routingA", to: "new" }]),
		).toBe(true);
		expect(snap.agent.modelRouting.revision).not.toBe("before");
		const changed = {
			mode: "ordered" as const,
			sources: [`new:${modelId}`, `new:channel:${modelId}`],
		};
		expect(snap.agent.modelRouting.overrides[modelId]).toEqual(changed);
		expect(snap.agent.modelRouting.undo?.rule).toEqual(changed);
		snap.agent.modelRouting.overrides[modelId] = {
			mode: "ordered",
			sources: [a, `new:${modelId}`],
		};
		expect(() =>
			migrateProviderPrefixReferences(snap, [{ id: "idRoutingA", from: "routingA", to: "new" }]),
		).toThrow(/routing order/);
	});
	test("reset for a retired model stays addressable; a new unknown rule is rejected", () => {
		expect(() => previewRouting({ ...ordered, modelId: "unknown" })).toThrow(
			/No automatic sources/,
		);
		settings.agent.modelRouting = { revision: "old", overrides: { unknown: ordered.rule } };
		expect(previewRouting({ scope: "model", modelId: "unknown", rule: null }).overrides).toEqual(
			[],
		);
	});
});
