/**
 * Who may read, change, run and delete a scheduled task: its creator and administrators, over
 * HTTP and through the `ScheduledTask` tool alike. A run acts as the creator.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { cleanDb } from "../../../tests/setup";
import { db, sqlite } from "../../db";
import { users } from "../../db/schema";
import { scheduledTaskTool } from "../../lib/agent/tools/scheduled-task";
import { scheduledTaskAdminTool } from "../../lib/agent/tools/scheduled-task-admin";
import { AppError } from "../../lib/errors";
import { scheduledTaskRoutes } from "../../routes/scheduled-tasks";
import { scheduledTaskService } from "../scheduled-task-service";

const NAME = "Weekly digest";
let id: string;
let run: ReturnType<typeof spyOn>;

beforeEach(async () => {
	cleanDb(sqlite);
	const createdAt = new Date().toISOString();
	for (const [userId, role] of [
		["creator", "user"],
		["other", "user"],
		["admin", "admin"],
	] as const)
		db.insert(users)
			.values({ id: userId, username: userId, passwordHash: "x", role, createdAt })
			.run();
	id = (await create("creator")).id;
	run = spyOn(scheduledTaskService, "runTask").mockResolvedValue(undefined);
});
afterEach(() => run.mockRestore());

function create(createdBy: string | null) {
	return scheduledTaskService.create({
		name: NAME,
		cronExpr: "0 7 * * 1",
		prompt: "original",
		createdBy,
	});
}

async function request(userId: string, method: string, path = "", body?: unknown) {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", { sub: userId, role: userId === "admin" ? "admin" : "user", iat: 0, exp: 0 });
		await next();
	});
	app.onError((err, c) =>
		c.json(
			{ error: err.message },
			(err instanceof AppError ? err.statusCode : 500) as ContentfulStatusCode,
		),
	);
	app.route("/tasks", scheduledTaskRoutes);
	return app.request(`/tasks${path}`, {
		method,
		headers: { "Content-Type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

function tool(
	userId: string | null,
	args: Record<string, unknown>,
	definition = scheduledTaskTool,
) {
	return definition.execute(args, {
		narratorId: "n",
		cwd: "/tmp",
		signal: new AbortController().signal,
		locale: "en",
		userId,
		requestPermission: async () => ({ behavior: "allow" as const }),
	});
}

const requests = (taskId: string) =>
	[
		["GET", `/${taskId}`],
		["GET", `/${taskId}/runs`],
		["PUT", `/${taskId}`, { prompt: "changed" }],
		["POST", `/${taskId}/toggle`, { enabled: false }],
		["POST", `/${taskId}/run`],
		["POST", `/${taskId}/cleanup`],
		["DELETE", `/${taskId}`],
	] as const;
const calls = (taskId: string) => [
	{ action: "get", id: taskId },
	{ action: "runs", id: taskId },
	{ action: "update", id: taskId, task: { prompt: "changed" } },
	{ action: "disable", id: taskId },
	{ action: "enable", id: taskId },
	{ action: "run_now", id: taskId },
	{ action: "delete", id: taskId },
];

test("another user's request is refused and changes nothing", async () => {
	for (const [method, path, body] of requests(id))
		expect([method, path, (await request("other", method, path, body)).status]).toEqual([
			method,
			path,
			403,
		]);
	expect(await scheduledTaskService.get(id)).toMatchObject({ prompt: "original", enabled: true });
	expect(run).not.toHaveBeenCalled();
});

test.each(["other", null])("the tool refuses a turn driven by %p", async (userId) => {
	for (const args of calls(id)) {
		const result = await tool(userId, args);
		expect([args.action, result.isError]).toEqual([args.action, true]);
		expect(result.output).toContain("creator or an administrator");
		expect(result.output).not.toContain(NAME);
	}
	expect(await scheduledTaskService.get(id)).toMatchObject({ prompt: "original", enabled: true });
	expect(run).not.toHaveBeenCalled();
});

test.each(["creator", "admin"])("%s may do everything, and stays out of createdBy", async (who) => {
	for (const [method, path, body] of requests(id)) {
		expect([method, path, (await request(who, method, path, body)).status]).toEqual([
			method,
			path,
			200,
		]);
		if (method === "PUT")
			expect(await scheduledTaskService.get(id)).toMatchObject({
				prompt: "changed",
				createdBy: "creator",
			});
	}
	expect(await scheduledTaskService.get(id)).toBeUndefined();

	id = (await create("creator")).id;
	for (const args of calls(id)) expect((await tool(who, args)).isError).toBeFalsy();
	expect(await scheduledTaskService.get(id)).toBeUndefined();
});

test("a list holds the caller's own tasks, and every one for an administrator", async () => {
	const own = (await create("other")).id;
	const ownerless = (await create(null)).id;
	for (const [who, expected] of [
		["creator", [id]],
		["other", [own]],
		["admin", [id, own, ownerless]],
	] as const) {
		const listed: { id: string }[] = await (await request(who, "GET")).json();
		expect(listed.map((task) => task.id).toSorted()).toEqual([...expected].toSorted());
		const seen: { id: string }[] = JSON.parse((await tool(who, { action: "list" })).output);
		expect(seen.map((task) => task.id).toSorted()).toEqual([...expected].toSorted());
	}
	expect((await tool(null, { action: "list" })).output).toBe("No scheduled tasks exist.");
});

test("the administrators' tool lists every task", async () => {
	const own = (await create("other")).id;
	const result = await tool("admin", { action: "list" }, scheduledTaskAdminTool);
	const listed: { id: string }[] = JSON.parse(result.output);
	expect(listed.map((task) => task.id).toSorted()).toEqual([id, own].toSorted());
});

test("a task without a creator is left to administrators", async () => {
	const ownerless = (await create(null)).id;
	expect((await request("other", "GET", `/${ownerless}`)).status).toBe(403);
	expect((await tool(null, { action: "get", id: ownerless })).isError).toBe(true);
	expect((await request("admin", "GET", `/${ownerless}`)).status).toBe(200);
});

test("a task that does not exist is not found", async () => {
	expect((await request("other", "GET", "/missing")).status).toBe(404);
});
