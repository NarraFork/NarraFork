import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanDb } from "../../../tests/setup";
import { db, sqlite } from "../../db";
import { aclGrants, narratorMessages, narrators, projects, users } from "../../db/schema";
import type { InvocationPrincipal } from "../plugin-capability-broker";
import {
	createCommandRequest,
	createCorePluginPublicApiAdapters,
	createQueryRequest,
	type HostCallContext,
	type NarratorSessionFacade,
	PluginPublicApi,
} from "../plugin-public-api";

// The plugin holds every capability here; the tests cover the person using its panel.

const now = "2026-07-16T12:00:00.000Z";
const user = (userId: string, userRole: "admin" | "user" = "user"): InvocationPrincipal => ({
	kind: "user",
	userId,
	userRole,
	source: "ui",
});
const background: InvocationPrincipal = { kind: "plugin_background", source: "internal" };

let sequence = 0;
function context(invocation: InvocationPrincipal): HostCallContext {
	sequence += 1;
	return {
		requestId: `request-${sequence}`,
		correlationId: `correlation-${sequence}`,
		deadlineAt: new Date(Date.now() + 10_000).toISOString(),
		plugin: {
			pluginId: "com.example.panel",
			packageVersion: "1.0.0",
			runtimeId: "ui:panel",
			runtimeGeneration: 1,
			installationId: "installation-1",
		},
		invocation,
		scope: {},
	};
}

const calls: Array<{ method: string; input: unknown }> = [];
const record = (method: string, result: unknown) =>
	(async (input: unknown) => {
		calls.push({ method, input });
		return result;
	}) as never;
const session: NarratorSessionFacade = {
	sendMessage: record("sendMessage", { id: "message-1" }),
	sendSubagentMessage: record("sendSubagentMessage", { delivered: "buffered" }),
	createNarrator: record("createNarrator", {
		narratorId: "created",
		title: null,
		variant: "primary",
		type: "primary",
		model: null,
		cwd: null,
		status: "idle",
	}),
	deleteNarrator: record("deleteNarrator", undefined),
	specTasksGet: record("specTasksGet", {
		content: "{}",
		revisionId: null,
		compiled: { tasks: [], protectedOpenCount: 0 },
	}),
	specTaskAdd: record("specTaskAdd", { added: true }),
	specBehaviorFenceUpdate: record("specBehaviorFenceUpdate", { updated: true }),
	updateProfile: record("updateProfile", { updated: ["title"] }),
	specWrite: record("specWrite", { path: "tasks.json" }),
	interruptNarrator: record("interruptNarrator", undefined),
	getById: record("getById", { id: "any" }),
};
const unused = async () => {
	throw new Error("not used");
};
const api = new PluginPublicApi({
	capabilityBroker: { authorize: async () => ({ allowed: true }) } as never,
	adapters: createCorePluginPublicApiAdapters({
		db,
		pluginManager: {
			list: async () => [],
			getStatus: async () => undefined,
			enable: unused,
			disable: unused,
		} as never,
		narratorSession: session,
	}),
	cursorSecret: "plugin-user-access-test-cursor-secret-32-bytes",
});

function query(who: InvocationPrincipal, queryId: string, input: unknown = {}) {
	const host = context(who);
	return api.query(host, createQueryRequest(host, queryId, input as never));
}
function command(who: InvocationPrincipal, commandId: string, input: unknown, key?: string) {
	const host = context(who);
	return api.command(
		host,
		createCommandRequest(host, commandId, input as never, key ? { idempotencyKey: key } : {}),
	);
}
async function listedIds(who: InvocationPrincipal, queryId: string): Promise<string[]> {
	const result = await query(who, queryId);
	if (result.status !== "succeeded") throw new Error(JSON.stringify(result.error));
	return (result.data as { items: Array<{ id: string }> }).items.map((item) => item.id).sort();
}

beforeEach(() => {
	calls.length = 0;
	for (const [id, role] of [
		["owner", "user"],
		["viewer", "user"],
		["outsider", "user"],
		["boss", "admin"],
	] as const)
		db.insert(users).values({ id, username: id, passwordHash: "x", role, createdAt: now }).run();
	for (const [id, visibility] of [
		["private-project", "private"],
		["public-project", "public"],
	] as const)
		db.insert(projects)
			.values({ id, name: id, ownerUserId: "owner", visibility, createdAt: now, updatedAt: now })
			.run();
	for (const [id, visibility] of [
		["private-session", "private"],
		["shared-session", "private"],
		["public-session", "public"],
	] as const) {
		db.insert(narrators)
			.values({
				id,
				title: id,
				type: "primary",
				inheritMode: "fresh",
				ownerUserId: "owner",
				visibility,
				status: "idle",
				substatus: "[]",
				createdAt: now,
				updatedAt: now,
			})
			.run();
		db.insert(narratorMessages)
			.values({
				id: `${id}-message`,
				narratorId: id,
				role: "user",
				contentText: `text of ${id}`,
				contentJson: [],
				createdAt: now,
			} as never)
			.run();
	}
	db.insert(aclGrants)
		.values({
			id: "grant-viewer",
			scopeType: "narrator",
			scopeId: "shared-session",
			principalType: "user",
			principalId: "viewer",
			capability: "read",
			createdAt: now,
		} as never)
		.run();
});
afterEach(() => cleanDb(sqlite));

describe("plugin panels work with their user's sessions", () => {
	test("lists the user's sessions", async () => {
		const list = "narrafork.narrators.list";
		expect(await listedIds(user("outsider"), list)).toEqual(["public-session"]);
		expect(await listedIds(user("viewer"), list)).toEqual(["public-session", "shared-session"]);
		const all = ["private-session", "public-session", "shared-session"];
		expect(await listedIds(user("owner"), list)).toEqual(all);
		expect(await listedIds(user("boss", "admin"), list)).toEqual(all);
		// The plugin's own backend acts for the installation, as before.
		expect(await listedIds(background, list)).toEqual(all);
	});

	test("lists the user's projects", async () => {
		const list = "narrafork.projects.list";
		expect(await listedIds(user("outsider"), list)).toEqual(["public-project"]);
		expect(await listedIds(user("owner"), list)).toEqual(["private-project", "public-project"]);
		expect(await listedIds(background, list)).toEqual(["private-project", "public-project"]);
	});

	test("reads messages with read access", async () => {
		const read = (who: InvocationPrincipal, narratorId: string) =>
			query(who, "narrafork.narrator.messages.list", { narratorId });
		for (const who of [user("owner"), user("viewer"), user("boss", "admin"), background])
			expect(await read(who, "shared-session")).toMatchObject({
				status: "succeeded",
				data: { items: [{ text: "text of shared-session" }] },
			});
		const denied = await read(user("outsider"), "shared-session");
		const missing = await read(user("outsider"), "no-such-session");
		expect(denied).toMatchObject({ status: "failed", error: { code: "NOT_FOUND_OR_DENIED" } });
		expect((missing as { error?: unknown }).error).toEqual((denied as { error?: unknown }).error);
	});

	const id = "shared-session";
	const drives: Array<[string, Record<string, unknown>]> = [
		["narrafork.narrator.send_message", { narratorId: id, message: "hi" }],
		["narrafork.narrator.send_subagent_message", { narratorId: id, message: "hi" }],
		["narrafork.narrator.delete", { narratorId: id }],
		["narrafork.narrator.spec_task_add", { narratorId: id, text: "task" }],
		["narrafork.narrator.spec_behavior_fence_update", { narratorId: id, mode: "clear" }],
		["narrafork.narrator.spec_write", { narratorId: id, uri: "tasks.json", content: "{}" }],
		["narrafork.narrator.task_add", { narratorId: id, text: "task" }],
		["narrafork.narrator.task_set_status", { narratorId: id, blockId: "b", status: "done" }],
		["narrafork.narrator.behavior_rules_set", { narratorId: id, mode: "clear" }],
		["narrafork.narrator.update_profile", { narratorId: id, title: "Renamed" }],
		["narrafork.narrator.interrupt", { narratorId: id }],
		["narrafork.narrator.create", { type: "subagent", parentNarratorId: id }],
	];
	test.each(drives)("%s needs write access", async (commandId, input) => {
		for (const who of ["outsider", "viewer"])
			expect(await command(user(who), commandId, input)).toMatchObject({
				status: "failed",
				error: { code: "NOT_FOUND_OR_DENIED" },
			});
		expect(calls).toEqual([]);
	});

	test("the owner, an admin and the plugin itself drive the session", async () => {
		for (const who of [user("owner"), user("boss", "admin"), background])
			expect(
				await command(who, "narrafork.narrator.update_profile", {
					narratorId: "private-session",
					title: "Renamed",
				}),
			).toMatchObject({ status: "succeeded" });
		expect(calls.filter((call) => call.method === "updateProfile")).toHaveLength(3);
	});

	test("reading a session's tasks needs read access only", async () => {
		const read = (who: string) =>
			command(user(who), "narrafork.narrator.spec_tasks_get", { narratorId: "shared-session" });
		expect(await read("viewer")).toMatchObject({ status: "succeeded" });
		expect(await read("outsider")).toMatchObject({ status: "failed" });
	});

	test("a repeated command follows a change in sharing", async () => {
		db.insert(aclGrants)
			.values({
				id: "grant-writer",
				scopeType: "narrator",
				scopeId: "shared-session",
				principalType: "user",
				principalId: "viewer",
				capability: "write",
				createdAt: now,
			} as never)
			.run();
		const send = () =>
			command(
				user("viewer"),
				"narrafork.narrator.send_message",
				{ narratorId: "shared-session", message: "hi" },
				"same-key",
			);
		expect(await send()).toMatchObject({ status: "succeeded" });
		sqlite.exec("delete from acl_grants");
		expect(await send()).toMatchObject({ error: { code: "NOT_FOUND_OR_DENIED" } });
	});

	test("a session created from a panel belongs to its user", async () => {
		await command(user("viewer"), "narrafork.narrator.create", { title: "Mine" });
		await command(background, "narrafork.narrator.create", { title: "Recruited" });
		expect(calls.map((call) => (call.input as { ownerUserId?: string }).ownerUserId)).toEqual([
			"viewer",
			undefined,
		]);
	});
});
