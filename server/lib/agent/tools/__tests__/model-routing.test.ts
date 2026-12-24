import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";
import { db } from "@server/db";
import { narrators, users } from "@server/db/schema";
import { getBuiltinRoutine } from "@server/lib/builtin-routines";
import { generateId } from "@server/lib/id";
import { modelOptionsClient } from "@server/lib/model-options";
import { ModelOptionsError } from "@server/lib/model-options-contract";
import { registerAutoSourceProbe, saveSettings, settings } from "@server/lib/settings";
import { getRoutingView } from "@server/services/model-routing";
import { resolvePermissionDecision } from "@server/services/narrator-permission";
import {
	clearNarratorRuntimeModel,
	recordNarratorRuntimeModel,
} from "@server/services/narrator-session-state";
import { ADMIN_ONLY_LOAD_TOOLS } from "@server/services/tool-load-markers";
import { eq } from "drizzle-orm";
import { executeTool } from "../../tool-executor";
import { resolveToolJsonSchema, toolRegistry } from "../../tool-registry";
import type { AgentConfig, ToolContext } from "../../types";
import { OPTIONAL_TOOLS } from "../index";
import { modelRoutingTool } from "../model-routing";
import { MODEL_ROUTING_ACTIONS } from "../model-routing-actions";

const modelId = "claude-opus-4-6";
const selection = `auto:${modelId}`;
const sourceA = `routeA:${modelId}`;
const sourceB = `routeB:${modelId}`;
const narratorId = generateId();
const userId = generateId();
const saved = structuredClone(settings);
const ctx: ToolContext = {
	narratorId,
	userId,
	cwd: process.cwd(),
	signal: new AbortController().signal,
	locale: "en",
	requestPermission: async () => {
		throw new Error("unexpected nested approval");
	},
};

beforeAll(async () => {
	const now = new Date().toISOString();
	await db
		.insert(users)
		.values({ id: userId, username: userId, passwordHash: "test", role: "admin", createdAt: now });
	await db
		.insert(narrators)
		.values({ id: narratorId, model: selection, createdAt: now, updatedAt: now });
});

beforeEach(() => {
	settings.customApiProviders = ["routeA", "routeB"].map((prefix) => ({
		id: prefix,
		prefix,
		name: prefix,
		apiKey: "never-show-secret",
		baseUrl: "https://example.invalid/v1",
		defaultModel: modelId,
		protocol: "completions-compatible",
	}));
	settings.agent.customModels = [sourceA, sourceB].map((value) => ({ value, label: value }));
	settings.agent.autoExcludedProviders = [];
	delete settings.agent.modelRouting;
	registerAutoSourceProbe((provider) => ({
		available: true,
		subscription: provider === "routeA",
		credentialLabel: "never-show-secret",
	}));
});

afterEach(() => {
	clearNarratorRuntimeModel(narratorId);
	delete settings.agent.modelRouting;
});

afterAll(async () => {
	registerAutoSourceProbe(null);
	saveSettings(saved);
	await db.delete(narrators).where(eq(narrators.id, narratorId));
	await db.delete(users).where(eq(users.id, userId));
});

async function read(input: Record<string, unknown>) {
	const result = await modelRoutingTool.execute(input, ctx);
	expect(result.isError, result.output).toBeFalsy();
	expect(result.output).not.toContain("never-show-secret");
	return JSON.parse(result.output);
}

function execute(
	input: Record<string, unknown>,
	permissionHandler: AgentConfig["permissionHandler"],
	actor = userId,
) {
	return executeTool(
		{ toolUseId: generateId(), name: "ModelRouting", input },
		{
			narratorId,
			userId: actor,
			conversationId: "test",
			signal: ctx.signal,
			cwd: ctx.cwd,
			provider: "routeA",
			model: modelId,
			permissionHandler,
			onToolExecutionFinalAuthorization: async () => ({ assertStillCurrent() {} }),
		},
	);
}

async function write(input: Record<string, unknown>) {
	const approved = mock(async () => ({ behavior: "allow" as const }));
	const result = await execute(input, approved);
	expect(result.isError, result.output).toBeFalsy();
	expect(approved).toHaveBeenCalledTimes(1);
	expect(result.output).not.toContain("never-show-secret");
	return JSON.parse(result.output);
}

describe("ModelRouting authority", () => {
	test("one discoverable admin-only tool with no caller-supplied session or sticky hint", () => {
		expect(getBuiltinRoutine("model_routing")).toMatchObject({
			defaultMode: "auto",
			tool: { toolName: "ModelRouting" },
		});
		expect(ADMIN_ONLY_LOAD_TOOLS.has("ModelRouting")).toBe(true);
		expect(OPTIONAL_TOOLS.get("ModelRouting")).toBe(modelRoutingTool);
		expect(toolRegistry.get("ModelRouting")).toBe(modelRoutingTool);
		const schema = resolveToolJsonSchema(modelRoutingTool);
		expect(schema.required).toEqual(["action"]);
		expect(schema.properties).toMatchObject({ action: { enum: MODEL_ROUTING_ACTIONS } });
		expect(schema.properties).not.toHaveProperty("narratorId");
		expect(schema.properties).not.toHaveProperty("stickyProvider");
	});

	test("writes and unknown actions cannot bypass approval or read-only ceilings", () => {
		const decision = (action: unknown, permMode: string, extra = {}) =>
			resolvePermissionDecision({
				toolName: "ModelRouting",
				input: { action },
				cwd: ctx.cwd,
				permMode,
				...extra,
			});
		for (const action of ["list", "get", "explain", "history", "preview"]) {
			for (const mode of ["default", "readOnly", "dontAsk", "acceptEdits", "bypassPermissions"])
				expect(decision(action, mode)).toBe("allow");
		}
		for (const action of ["set", "reset", "undo", undefined, "grant"]) {
			const trusted = { modelRoutingPreapproved: true };
			const known = action === "set" || action === "reset" || action === "undo";
			expect(decision(action, "default", trusted)).toBe(known ? "allow" : "ask");
			for (const mode of ["readOnly", "dontAsk"])
				expect(decision(action, mode, trusted)).toBe("deny");
			expect(decision(action, "bypassPermissions", { ...trusted, planMode: true })).toBe("deny");
			expect(decision(action, "bypassPermissions", { ...trusted, reviewReadOnlyBash: true })).toBe(
				"deny",
			);
			for (const mode of ["default", "acceptEdits", "bypassPermissions"])
				expect(decision(action, mode)).toBe("ask");
			for (const mode of ["readOnly", "dontAsk"]) expect(decision(action, mode)).toBe("deny");
			expect(decision(action, "bypassPermissions", { planMode: true, relaxedPlan: true })).toBe(
				"deny",
			);
			expect(decision(action, "bypassPermissions", { reviewReadOnlyBash: true })).toBe("deny");
		}
	});

	test("non-admin is stopped before approval; revocation during the wait also blocks the write", async () => {
		const permission = mock(async () => ({ behavior: "allow" as const }));
		const denied = await execute({ action: "get" }, permission, "missing-user");
		expect(denied.output).toContain("restricted to administrators");
		expect(permission).not.toHaveBeenCalled();
		try {
			const revoked = await execute(
				{
					action: "set",
					scope: "global",
					revision: getRoutingView().revision,
					rule: { mode: "smart", factors: [] },
				},
				async () => {
					await db.update(users).set({ role: "user" }).where(eq(users.id, userId));
					return { behavior: "allow" };
				},
			);
			expect(revoked.output).toContain("restricted to administrators");
			expect(settings.agent.modelRouting).toBeUndefined();
		} finally {
			await db.update(users).set({ role: "admin" }).where(eq(users.id, userId));
		}
	});

	test("the executor only offers personal preapproval for directly driven primary sessions", async () => {
		for (const changes of [
			{},
			{ bot: true },
			{ scheduledTaskId: "timer" },
			{ parentNarratorId: "parent" },
			// An agent wake or an IM message runs as the same user, and unknown provenance too.
			{ getPersonalInputUserId: () => undefined },
			{ getPersonalInputUserId: undefined },
			{ getPersonalInputUserId: () => "someone-else" },
		]) {
			let actor: string | undefined;
			await executeTool(
				{
					name: "ModelRouting",
					input: { action: "set", modelRoutingActorId: "forged" },
					toolUseId: generateId(),
				},
				{
					narratorId,
					userId,
					conversationId: "test",
					signal: ctx.signal,
					cwd: ctx.cwd,
					provider: "routeA",
					model: modelId,
					getPersonalInputUserId: () => userId,
					...changes,
					permissionHandler: async (_name, _input, _use, options) => {
						actor = options?.modelRoutingActorId;
						return { behavior: "deny" };
					},
				},
			);
			expect(actor).toBe(Object.keys(changes).length ? undefined : userId);
		}
	});

	test("denial and missing or revoked final approval prevent persistence", async () => {
		const input = {
			action: "set",
			scope: "global",
			revision: getRoutingView().revision,
			rule: { mode: "smart", factors: [] },
		};
		expect(
			(await execute(input, async () => ({ behavior: "deny", message: "stop" }))).isError,
		).toBe(true);
		expect((await modelRoutingTool.execute(input, ctx)).isError).toBe(true);
		const refused = await modelRoutingTool.execute(input, {
			...ctx,
			assertFinalExecutionPermission: () => {
				throw new Error("Authorization: Bearer never-show-secret");
			},
		});
		expect(refused.isError).toBe(true);
		expect(refused.output).not.toContain("never-show-secret");
		expect(settings.agent.modelRouting).toBeUndefined();
	});
});

describe("ModelRouting workflow", () => {
	test("searches only automatic models and projects a bounded page of ids", async () => {
		const row = {
			label: "Opus",
			modelId,
			value: selection,
			sourceCount: 2,
			credentialLabel: "never-show-secret",
		};
		const search = spyOn(modelOptionsClient, "query").mockResolvedValue({
			revision: "catalog",
			items: [row],
			nextCursor: "next",
			hasMore: true,
		});
		try {
			expect(await read({ action: "list", query: "opus", cursor: "previous" })).toEqual({
				models: [{ modelId, label: "Opus", sourceCount: 2 }],
				nextCursor: "next",
			});
			expect(search).toHaveBeenCalledWith(
				{ q: "opus", scope: "auto", cursor: "previous", limit: 25 },
				ctx.signal,
			);
			search.mockRejectedValueOnce(
				new ModelOptionsError("MODEL_OPTIONS_CURSOR_EXPIRED", "expired", 409),
			);
			const expired = await modelRoutingTool.execute({ action: "list", cursor: "previous" }, ctx);
			expect(expired.isError).toBe(true);
			expect(expired.output).toContain("without a cursor");
		} finally {
			search.mockRestore();
		}
	});

	test("history only reads the active narrator and returns evidence rather than guessed reasons", async () => {
		const history = await import("@server/services/model-routing-history");
		const from = "2026-11-30T10:30:00+08:00";
		const to = "2026-12-01T10:30:00+08:00";
		const row = {
			recordedAt: "2026-11-30T03:00:00Z",
			outcome: "completed" as const,
			provider: "routeB",
			concreteValue: sourceB,
		};
		const stored = { ...row, credentials: "never-show-secret" };
		const lookup = spyOn(history, "listModelRoutingHistory").mockResolvedValue({
			items: [stored],
			nextCursor: "older",
		});
		try {
			const input = { action: "history", from, to, limit: 12, cursor: "current" };
			expect(await read(input)).toEqual({ items: [row], nextCursor: "older" });
			expect(lookup).toHaveBeenCalledWith(narratorId, {
				from,
				to,
				limit: 12,
				cursor: "current",
				signal: ctx.signal,
			});
			expect((await modelRoutingTool.execute({ ...input, narratorId: "other" }, ctx)).isError).toBe(
				true,
			);
			expect(lookup).toHaveBeenCalledTimes(1);
		} finally {
			lookup.mockRestore();
		}
	});

	test("recorded reason is distinct from the next projected route; no fabricated observations", async () => {
		expect((await read({ action: "explain" })).observed).toBeNull();
		recordNarratorRuntimeModel(narratorId, selection, "routeB", modelId, sourceB);
		expect((await read({ action: "explain" })).observed).not.toHaveProperty("reason");
		recordNarratorRuntimeModel(narratorId, selection, "routeB", modelId, sourceB, 1, "price");
		expect((await read({ action: "explain" })).observed).toMatchObject({
			value: sourceB,
			reason: "price",
		});
		expect((await read({ action: "get", modelId })).decision).toEqual({
			value: sourceB,
			reason: "sticky",
		});
		const projection = await read({
			action: "preview",
			scope: "global",
			modelId,
			rule: { mode: "smart", factors: ["subscription"] },
		});
		expect(projection.decision).toEqual({ value: sourceA, reason: "subscription" });
		expect(settings.agent.modelRouting).toBeUndefined();
	});

	test("a pinned provider stays separate from the automatic projection and stale observations", async () => {
		recordNarratorRuntimeModel(narratorId, selection, "routeB", modelId, sourceB, 1, "price");
		await db.update(narrators).set({ model: sourceB }).where(eq(narrators.id, narratorId));
		try {
			expect(await read({ action: "explain" })).toMatchObject({
				selection: sourceB,
				observed: null,
			});
			recordNarratorRuntimeModel(narratorId, sourceB, "routeB", modelId, sourceB);
			const view = await read({ action: "get", modelId });
			expect(view.decision).toEqual({ value: sourceA, reason: "subscription" });
			await write({
				action: "set",
				scope: "model",
				modelId,
				revision: view.revision,
				rule: { mode: "ordered", sources: [sourceA] },
			});
			const current = await read({ action: "explain" });
			expect(current.selection).toBe(sourceB);
			expect(current.observed.value).toBe(sourceB);
			expect(current.observed).not.toHaveProperty("reason");
		} finally {
			await db.update(narrators).set({ model: selection }).where(eq(narrators.id, narratorId));
		}
	});

	test("one model override, stale revision, reset and one matching undo", async () => {
		const target = { scope: "model", modelId };
		const rule = { mode: "ordered", sources: [sourceB] };
		const preview = await read({ action: "preview", ...target, rule });
		expect(preview.decision).toEqual({ value: sourceB, reason: "order" });
		const changed = await write({ action: "set", ...target, rule, revision: preview.revision });
		expect(changed.override).toEqual(rule);
		expect(changed.undoTarget).toEqual(target);
		for (const input of [
			{ action: "reset", ...target, revision: preview.revision },
			{ action: "undo", scope: "global", revision: changed.revision },
			{ action: "undo", scope: "model", modelId: "other", revision: changed.revision },
		])
			expect((await execute(input, async () => ({ behavior: "allow" }))).isError).toBe(true);
		expect(getRoutingView().revision).toBe(changed.revision);
		const reset = await write({ action: "reset", ...target, revision: changed.revision });
		expect(reset.override).toBeUndefined();
		const undone = await write({ action: "undo", ...target, revision: reset.revision });
		expect(undone.override).toEqual(rule);
		expect(undone.canUndo).toBe(false);
	});

	test("global factor order is independent of per-model exceptions and undo requires the exact scope", async () => {
		const current = await read({ action: "get" });
		const rule = { mode: "smart", factors: [] };
		const changed = await write({
			action: "set",
			scope: "global",
			revision: current.revision,
			rule,
		});
		expect(changed.defaultRule).toEqual(rule);
		expect(changed.undoTarget).toEqual({ scope: "global" });
		const undo = { action: "undo", scope: "global", revision: changed.revision };
		expect((await execute({ ...undo, modelId }, async () => ({ behavior: "allow" }))).isError).toBe(
			true,
		);
		expect((await write(undo)).defaultRule).toEqual(current.defaultRule);
	});

	test("rejects unrelated or malformed inputs without echoing secrets", async () => {
		for (const input of [
			{ action: "get", stickyProvider: "routeB" },
			{ action: "explain", narratorId: "other" },
			{ action: "history", narratorId: "other" },
			{ action: "history", limit: 51 },
			{ action: "history", cursor: "x".repeat(513) },
			{ action: "history", from: "2026-01-04T00:00:00Z", to: "2026-01-01T00:00:00Z" },
			{
				action: "set",
				modelRoutingPreapproved: true,
				modelRoutingActorId: userId,
				scope: "global",
			},
			{ action: "set", scope: "session", modelId, revision: "x" },
			{ action: "set", scope: "global", rule: null, revision: "x" },
			{
				action: "preview",
				scope: "model",
				modelId,
				rule: { mode: "ordered", sources: ["never-show-secret:m"] },
			},
			{ action: "preview", scope: "global", rule: { mode: "smart", factors: ["price", "price"] } },
			{ action: "set", scope: "global", permissionMode: "bypassPermissions" },
		]) {
			const result = await modelRoutingTool.execute(input, ctx);
			expect(result.isError).toBe(true);
			expect(result.output).not.toContain("never-show-secret");
		}
		expect(settings.agent.modelRouting).toBeUndefined();
	});
});
