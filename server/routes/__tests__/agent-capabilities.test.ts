import { afterEach, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { db } from "../../db";
import { narrators, users } from "../../db/schema";
import { buildAppErrorResponse } from "../../lib/app-error-response";
import { generateId } from "../../lib/id";
import { appendRuntimePolicyTrait, withRuntimePolicyTrait } from "../../lib/runtime-policy-trait";
import { narraforkDir } from "../../lib/settings";
import { getAgentCapabilities, updateChildCapabilities } from "../../services/agent-capabilities";
import {
	compileDelegationPolicy,
	isRuntimeToolAllowed,
	withDelegationDepth,
} from "../../services/agent-runtime/policy";
import { resolvePermissionDecision } from "../../services/narrator-permission";
import { narratorService } from "../../services/narrator-service";
import { registerAndPersistSubagentAlias } from "../../services/subagent-alias";
import { resolveNarratorRuntimePolicy } from "../../services/trait-layer-service";
import { localWorkspaceContext } from "../../services/workspace-context-service";
import { narratorRoutes } from "../narrators";

const ids: string[] = [];
const people: string[] = [];
afterEach(() => {
	for (const id of ids.splice(0).reverse()) db.delete(narrators).where(eq(narrators.id, id)).run();
	if (people.length)
		db.delete(users)
			.where(inArray(users.id, people.splice(0)))
			.run();
});

async function person() {
	const id = generateId();
	await db.insert(users).values({
		id,
		username: `user-${id}`,
		passwordHash: "x",
		role: "user",
		createdAt: new Date().toISOString(),
	});
	people.push(id);
	return id;
}

function request(userId: string, id: string, patch?: unknown) {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", { sub: userId, role: "user", iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	app.onError(
		(error, c) => buildAppErrorResponse(error, c) ?? c.json({ error: String(error) }, 500),
	);
	app.route("/narrators", narratorRoutes);
	return app.request(
		`/narrators/${id}/agent-capabilities`,
		patch === undefined
			? {}
			: {
					method: "PATCH",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(patch),
				},
	);
}

async function child(parentNarratorId: string, cwd = narraforkDir, readOnly = false) {
	const row = await narratorService.createSubagent({
		subagentOriginKind: "standalone",
		parentNarratorId,
		subagentType: "general",
		cwd,
		runtimePolicy: compileDelegationPolicy({ template: "general", inheritCapabilities: true }),
		capabilities: readOnly ? { write: "deny" } : undefined,
	});
	ids.push(row.id);
	return row.id;
}

async function setup() {
	const userId = await person();
	const { id: callerNarratorId } = await narratorService.create({
		locale: "en",
		cwd: narraforkDir,
		ownerUserId: userId,
	});
	ids.push(callerNarratorId);
	const target = await child(callerNarratorId);
	return { userId, callerNarratorId, target };
}

test("default delegation inherits, a user lock rejects the whole parent patch, unlock works by alias", async () => {
	const ctx = await setup();
	const { target, userId, callerNarratorId } = ctx;
	const { alias } = await registerAndPersistSubagentAlias(callerNarratorId, target, "frontend");
	const initial = await request(userId, target);
	expect(initial.status).toBe(200);
	expect(await initial.json()).toEqual({
		capabilities: {
			write: "inherit",
			terminal: "inherit",
			browser: "inherit",
			delegate: "inherit",
		},
		locked: [],
		readOnly: false,
		effective: { write: true, terminal: true, browser: true, delegate: true },
	});
	const deny = await request(userId, target, {
		capabilities: { browser: "deny" },
		locks: { browser: true },
	});
	expect(deny.status).toBe(200);
	expect(await deny.json()).toMatchObject({ locked: ["browser"], effective: { browser: false } });
	const error = await updateChildCapabilities({
		...ctx,
		target: alias,
		capabilities: { browser: "allow", terminal: "deny" },
	}).catch(String);
	expect(String(error)).toContain("locked");
	expect((await getAgentCapabilities(target, userId)).effective.terminal).toBe(true);
	expect((await request(userId, target, { locks: { browser: false } })).status).toBe(200);
	const result = await updateChildCapabilities({
		...ctx,
		target: alias,
		capabilities: { browser: "allow", terminal: "deny" },
	});
	expect(result).toMatchObject({
		id: target,
		capabilities: { browser: "allow", terminal: "deny" },
		effective: { browser: true, terminal: false },
	});
	expect((await narratorService.getById(target)).enabledTools).toEqual(["Browser"]);
});

test("existing session switches between research and writing; inherited ceilings and depth stay live", async () => {
	const ctx = await setup();
	const helper = await child(ctx.target);
	expect(await getAgentCapabilities(helper, ctx.userId)).toMatchObject({
		capabilities: { delegate: "inherit" },
		effective: { delegate: false },
	});
	const read = await updateChildCapabilities({ ...ctx, capabilities: { write: "deny" } });
	expect(read.effective).toMatchObject({
		write: false,
		terminal: false,
		browser: true,
		delegate: false,
	});
	expect((await resolveNarratorRuntimePolicy(ctx.target)).capabilities.spawnAgent).toBe(false);
	const policy = await resolveNarratorRuntimePolicy(helper);
	expect(policy.readOnlyGitShell).toBe(true);
	expect(isRuntimeToolAllowed(policy, "Write")).toBe(false);
	expect(isRuntimeToolAllowed(policy, "mcp__test__write", "readWrite")).toBe(false);
	const allow = await request(ctx.userId, helper, {
		capabilities: { write: "allow", delegate: "allow" },
	});
	expect(await allow.json()).toMatchObject({ effective: { write: false, delegate: false } });
	const write = await updateChildCapabilities({ ...ctx, capabilities: { write: "inherit" } });
	expect(write.effective).toMatchObject({ write: true, terminal: true });
	expect((await getAgentCapabilities(helper, ctx.userId)).effective).toMatchObject({
		write: true,
		delegate: false,
	});
	const blocked = await updateChildCapabilities({
		...ctx,
		target: helper,
		capabilities: { terminal: "deny" },
	}).catch(String);
	expect(String(blocked)).toContain("not a direct child");
});

test("non-writers, arbitrary sessions and malformed patches cannot change capabilities", async () => {
	const ctx = await setup();
	const outsider = await person();
	const change = { capabilities: { delegate: "deny" } };
	expect((await request(outsider, ctx.target, change)).status).toBe(404);
	expect((await request(ctx.userId, ctx.callerNarratorId, change)).status).toBe(400);
	for (const bad of [
		{},
		{ locks: {} },
		{ locks: { unknown: true } },
		{ capabilities: { write: true } },
		{ ...change, tools: [] },
	])
		expect((await request(ctx.userId, ctx.target, bad)).status).toBe(400);
	expect(
		String(
			await updateChildCapabilities({
				...ctx,
				userId: outsider,
				capabilities: { delegate: "deny" },
			}).catch(String),
		),
	).toContain("may not control");
	expect((await getAgentCapabilities(ctx.target, ctx.userId)).effective.delegate).toBe(true);
});

test("adopts a legacy preset but preserves additional ceilings and non-policy traits", async () => {
	const ctx = await setup();
	const legacy = withDelegationDepth(compileDelegationPolicy({ template: "general" }), 1);
	const traits = appendRuntimePolicyTrait(withRuntimePolicyTrait(["standalone"], legacy), {
		version: 1,
		deny: ["spawnAgent"],
	});
	await db.update(narrators).set({ traits }).where(eq(narrators.id, ctx.target));
	const res = await updateChildCapabilities({
		...ctx,
		capabilities: { delegate: "allow", browser: "allow" },
	});
	expect(res.effective).toMatchObject({ delegate: false, browser: true });
	expect((await narratorService.getById(ctx.target)).traits).toContain("standalone");
});

test("adopts a preset stamped before the default tools changed, keeping its own list", async () => {
	const ctx = await setup();
	const now = withDelegationDepth(compileDelegationPolicy({ template: "general" }), 1);
	const stamped = {
		...now,
		tools: [
			...(now.tools ?? []).filter((name) => !["StructSed", "Artifact"].includes(name)),
			"Canvas",
		],
	};
	await db
		.update(narrators)
		.set({ traits: withRuntimePolicyTrait([], stamped) })
		.where(eq(narrators.id, ctx.target));
	const res = await updateChildCapabilities({ ...ctx, capabilities: { browser: "allow" } });
	expect(res.effective.browser).toBe(true);
	const policy = await resolveNarratorRuntimePolicy(ctx.target);
	expect(isRuntimeToolAllowed(policy, "Canvas")).toBe(true);
	expect(isRuntimeToolAllowed(policy, "StructSed")).toBe(false);
});

test("same working directory admits writes after only the parent switched workspace", async () => {
	const ctx = await setup();
	const workspace = localWorkspaceContext(narraforkDir, 7, undefined, undefined);
	await db
		.update(narrators)
		.set({ workspaceRevision: 7, workspaceContext: workspace })
		.where(eq(narrators.id, ctx.callerNarratorId));
	const target = await child(ctx.callerNarratorId, narraforkDir, true);
	const result = await updateChildCapabilities({
		...ctx,
		target,
		capabilities: { write: "allow" },
	});
	expect(result.effective.write).toBe(true);
	await updateChildCapabilities({ ...ctx, target, capabilities: { write: "deny" } });
	await db
		.update(narrators)
		.set({
			defaultDeviceId: "remote",
			workspaceDirectories: { remote: { cwd: narraforkDir, pathFlavor: workspace.pathFlavor } },
		})
		.where(eq(narrators.id, target));
	const error = await updateChildCapabilities({
		...ctx,
		target,
		capabilities: { write: "inherit" },
	}).catch(String);
	expect(String(error)).toContain("different workspace");
});

test("locking an unknown legacy preset preserves its exact tool ceiling", async () => {
	const ctx = await setup();
	const legacy = withDelegationDepth(
		compileDelegationPolicy({
			template: "custom",
			customDefinition: {
				toolAccess: "custom",
				customTools: ["Read", "Write", "StructSed", "Browser"],
			},
		}),
		1,
	);
	await db
		.update(narrators)
		.set({ subagentType: "custom", traits: withRuntimePolicyTrait(["standalone"], legacy) })
		.where(eq(narrators.id, ctx.target));
	const before = await resolveNarratorRuntimePolicy(ctx.target);
	const loaded = await narratorService.getColumns(ctx.target, { enabledTools: true });
	expect((await request(ctx.userId, ctx.target, { locks: { write: true } })).status).toBe(200);
	expect(await narratorService.getColumns(ctx.target, { enabledTools: true })).toEqual(loaded);
	expect(await resolveNarratorRuntimePolicy(ctx.target)).toEqual(before);
	const update = (browser: "deny" | "inherit") =>
		updateChildCapabilities({ ...ctx, capabilities: { browser, terminal: "allow" } });
	expect((await update("deny")).effective).toMatchObject({ browser: false, terminal: false });
	expect(isRuntimeToolAllowed(await resolveNarratorRuntimePolicy(ctx.target), "StructSed")).toBe(
		true,
	);
	expect((await update("inherit")).effective.browser).toBe(true);
});

test("a legacy overlay can deny a browser without converting wildcard tools to a worker list", async () => {
	const ctx = await setup();
	await db
		.update(narrators)
		.set({
			traits: withRuntimePolicyTrait(["standalone"], {
				version: 1,
				delegationDepth: 1,
				deny: ["spawnAgent"],
			}),
		})
		.where(eq(narrators.id, ctx.target));
	const result = await updateChildCapabilities({ ...ctx, capabilities: { browser: "deny" } });
	expect(result.effective.browser).toBe(false);
	const policy = await resolveNarratorRuntimePolicy(ctx.target);
	expect(policy.tools.builtin).toBe("all");
	expect(isRuntimeToolAllowed(policy, "StructSed")).toBe(true);
	expect(isRuntimeToolAllowed(policy, "Agent")).toBe(false);
});

test("a read-only directory admission cannot become a write grant via an Agent update", async () => {
	const ctx = await setup();
	const other = await child(ctx.callerNarratorId, `${process.cwd()}/server`, true);
	const denied = await updateChildCapabilities({
		...ctx,
		target: other,
		capabilities: { write: "allow" },
	}).catch(String);
	expect(String(denied)).toContain("different workspace");
	const decision = (input: Record<string, unknown>) =>
		resolvePermissionDecision({
			toolName: "Agent",
			input,
			permMode: "readOnly",
			cwd: narraforkDir,
		});
	for (const opts of [
		{ template: "explore" },
		{ readOnly: true },
		{ deny: ["Write"] },
		{ capabilities: { write: false } },
	])
		expect(decision({ task: "inspect", ...opts })).toBe("allow");
	expect(decision({ template: "plan", capabilities: { write: true } })).toBe("deny");
	expect(decision({ update: other, readOnly: true })).toBe("deny");
});
