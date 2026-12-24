/** Startup re-arming must never leave an enabled task without a next run and without a reason. */

import { afterEach, expect, test } from "bun:test";
import { DEFAULT_LOCALE } from "@shared/i18n-locales";
import { inArray } from "drizzle-orm";
import { db } from "../../db";
import { scheduledTasks } from "../../db/schema";
import { generateId } from "../../lib/id";
import { scheduledTaskService } from "../scheduled-task-service";

const createdIds: string[] = [];

afterEach(async () => {
	await db.delete(scheduledTasks).where(inArray(scheduledTasks.id, createdIds.splice(0)));
});

async function insertTask(cronExpr: string): Promise<string> {
	const id = generateId();
	createdIds.push(id);
	const at = new Date().toISOString();
	await db.insert(scheduledTasks).values({
		id,
		name: cronExpr,
		enabled: true,
		cronExpr,
		timezone: "UTC",
		prompt: "x",
		permissionMode: "bypassPermissions",
		locale: DEFAULT_LOCALE,
		runContext: "standalone",
		lastStatus: "success",
		nextRunAt: at,
		createdAt: at,
		updatedAt: at,
	});
	return id;
}

test("a stepped range croner 10 accepted is re-armed after the upgrade", async () => {
	const id = await insertTask("0 1-24/2 * * *");
	await scheduledTaskService.recoverOnStartup();
	const task = await scheduledTaskService.get(id);
	expect(Date.parse(task?.nextRunAt ?? "")).toBeGreaterThan(Date.now());
	expect(task?.lastStatus).toBe("success");
});

test("an expression that cannot be parsed is reported on the task", async () => {
	const id = await insertTask("0 0-24/2 * * *");
	await scheduledTaskService.recoverOnStartup();
	const task = await scheduledTaskService.get(id);
	expect(task?.nextRunAt).toBeNull();
	expect(task?.lastStatus).toBe("failed");
	expect(task?.lastError).toContain("Invalid cron expression");
});
