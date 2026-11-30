/**
 * Which machine a scheduled task runs on.
 *
 * A task used to be pinned to the server it was configured on: `launchNarrator` created
 * the narrator without a device, so `cwd` always meant "a path here". Pointing a task at
 * an execution device therefore has to hold three things that are easy to get wrong:
 *
 *  - the device is re-resolved at run time, because between saving and firing it can be
 *    revoked, renamed (slug change) or switched off;
 *  - an unavailable device SKIPS the run instead of failing it, so the circuit breaker
 *    (five consecutive failures disables the task) never converts a sleeping laptop into
 *    a permanently disabled schedule;
 *  - a remote directory is mandatory and is checked in that machine's grammar. Falling
 *    back to this server's home or project directory would start the run somewhere the
 *    person never configured.
 *
 * Run: NARRAFORK_ALLOW_MULTIPLE=1 NARRAFORK_HOME=$(mktemp -d) \
 *      bun test server/services/__tests__/scheduled-task-device.test.ts
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { db } from "../../db";
import {
	narrators,
	type scheduledTasks,
	scheduledTasks as scheduledTasksTable,
	users,
} from "../../db/schema";
import { generateId } from "../../lib/id";

type ScheduledTaskRow = typeof scheduledTasks.$inferSelect;

/**
 * Devices the session resolver reports. Replaced module-wide rather than patched on the
 * namespace: ESM exports are read-only bindings, and the service captured its own binding
 * at import time.
 */
const realNarratorSession = { ...(await import("../narrator-session")) };
const realRegistry = { ...(await import("../../lib/agent/execution/registry")) };
const realNarratorServiceModule = { ...(await import("../narrator-service")) };

/**
 * The remembered session the reuse test resolves, or null.
 *
 * `getById` is stubbed because it reads through the database Worker, and this file mocks
 * two modules that the Worker's own boot sequence touches — resolving a real row there
 * costs a 30s read timeout in this process. The decision under test is the device
 * comparison, not the read.
 */
let rememberedNarrator: { id: string; defaultDeviceId: string | null; status: string } | null =
	null;

const ONLINE_DEVICE = "win-box";
const OFFLINE_DEVICE = "sleepy-box";
type FakeDevice = {
	id: string;
	name: string;
	online: boolean;
	slug: string;
	defaultCwd: string;
};
let devices: FakeDevice[] = [];

/** The remote filesystem the directory check sees. `allowDirectory` flips it. */
const remoteFs = { allowDirectory: true };
let lastDispatched: string | null = null;

mock.module("../narrator-service", () => ({
	...realNarratorServiceModule,
	narratorService: {
		...realNarratorServiceModule.narratorService,
		getById: async (id: string) => {
			if (rememberedNarrator && id === rememberedNarrator.id) return rememberedNarrator as never;
			throw new Error(`unexpected getById: ${id}`);
		},
	},
}));

mock.module("../narrator-session", () => ({
	...realNarratorSession,
	resolveSessionDevices: async () => devices as never,
	sendMessage: async (narratorId: string) => {
		lastDispatched = narratorId;
		throw new Error("sentinel: sendMessage reached");
	},
}));

mock.module("../../lib/agent/execution/registry", () => ({
	...realRegistry,
	resolveBackend: (input: { requested?: string }) => {
		const requested = input.requested ?? "local";
		if (requested === "local") return realRegistry.localBackend;
		if (!devices.some((device) => device.id === requested || device.slug === requested))
			throw new Error(`no backend for ${requested}`);
		return {
			deviceId: requested,
			pathFlavor: "windows",
			paths: {
				normalize: (path: string) => path.replace(/\\+$/, "") || "C:\\",
			},
			statFile: async (path: string) => ({
				path,
				isDirectory: remoteFs.allowDirectory,
			}),
		} as never;
	},
}));

const { scheduledTaskService } = await import("../scheduled-task-service");

const TAG = Date.now();
const createdTasks: string[] = [];
const createdNarrators: string[] = [];
const createdUsers: string[] = [];

async function makeUser(): Promise<string> {
	const id = generateId();
	await db.insert(users).values({
		id,
		username: `sched-device-${TAG}-${generateId(6)}`,
		passwordHash: "x",
		role: "user",
		createdAt: new Date().toISOString(),
	});
	createdUsers.push(id);
	return id;
}

/** A session on the server itself, owned by `ownerId`. */
async function makeLocalNarrator(ownerId: string): Promise<string> {
	const id = generateId();
	const now = new Date().toISOString();
	await db.insert(narrators).values({
		id,
		cwd: "/tmp",
		traits: ["standalone"],
		title: "Existing session",
		variant: "primary",
		type: "primary",
		ownerUserId: ownerId,
		visibility: "private",
		writeAudience: "owner",
		createdAt: now,
		updatedAt: now,
	});
	createdNarrators.push(id);
	return id;
}

async function createTask(
	createdBy: string,
	fields: Partial<Parameters<typeof scheduledTaskService.create>[0]> = {},
) {
	const task = await scheduledTaskService.create({
		name: `device-probe-${generateId(6)}`,
		cronExpr: "0 9 * * *",
		prompt: "run",
		createdBy,
		...fields,
	});
	createdTasks.push(task.id);
	return task;
}

/** The narrator rows a run created, in creation order. */
async function narratorIdsForTask(taskId: string): Promise<string[]> {
	const rows = await db.query.narrators.findMany({
		where: eq(narrators.scheduledTaskId, taskId),
		columns: { id: true },
	});
	return rows.map((row) => row.id);
}

beforeEach(() => {
	remoteFs.allowDirectory = true;
	lastDispatched = null;
	devices = [
		{
			id: ONLINE_DEVICE,
			name: "Windows box",
			slug: "win-box",
			online: true,
			defaultCwd: "C:\\work",
		},
		{
			id: OFFLINE_DEVICE,
			name: "Sleeping box",
			slug: "sleepy-box",
			online: false,
			defaultCwd: "C:\\work",
		},
	];
});

afterEach(async () => {
	if (createdNarrators.length > 0) {
		await db.delete(narrators).where(inArray(narrators.id, createdNarrators.splice(0)));
	}
	if (createdTasks.length > 0) {
		await db.delete(narrators).where(inArray(narrators.scheduledTaskId, createdTasks.slice()));
		await db
			.delete(scheduledTasksTable)
			.where(inArray(scheduledTasksTable.id, createdTasks.splice(0)));
	}
});

afterAll(async () => {
	if (createdUsers.length > 0) {
		await db.delete(users).where(inArray(users.id, createdUsers.splice(0)));
	}
});

describe("saving a device-targeted task", () => {
	test("refuses a device the creator cannot see", async () => {
		const owner = await makeUser();
		await expect(createTask(owner, { deviceId: "ghost-box", cwd: "C:\\work" })).rejects.toThrow(
			"Unknown or unauthorized device",
		);
	});

	test("refuses an offline device instead of saving a task that cannot run", async () => {
		const owner = await makeUser();
		await expect(createTask(owner, { deviceId: OFFLINE_DEVICE, cwd: "C:\\work" })).rejects.toThrow(
			"Device is offline",
		);
	});

	test("refuses a remote device without a directory", async () => {
		const owner = await makeUser();
		await expect(createTask(owner, { deviceId: ONLINE_DEVICE })).rejects.toThrow(
			"Choose a working directory for the selected execution device",
		);
	});

	test("refuses a relative directory on a remote device", async () => {
		const owner = await makeUser();
		await expect(createTask(owner, { deviceId: ONLINE_DEVICE, cwd: "work\\sub" })).rejects.toThrow(
			"absolute path on that device",
		);
	});

	test("stores the device and the directory on that machine", async () => {
		const owner = await makeUser();
		const task = await createTask(owner, { deviceId: ONLINE_DEVICE, cwd: "C:\\work" });
		expect(task.deviceId).toBe(ONLINE_DEVICE);
		expect(task.cwd).toBe("C:\\work");
	});

	test("normalizes this server back to a null device", async () => {
		const owner = await makeUser();
		const task = await createTask(owner, { deviceId: "local", cwd: "/tmp/work" });
		expect(task.deviceId).toBeNull();
	});

	test("changing the device forgets the remembered session", async () => {
		const owner = await makeUser();
		const task = await createTask(owner);
		const narratorId = await makeLocalNarrator(owner);
		await db
			.update(scheduledTasksTable)
			.set({ reuseNarratorId: narratorId })
			.where(eq(scheduledTasksTable.id, task.id));

		const updated = await scheduledTaskService.update(task.id, {
			deviceId: ONLINE_DEVICE,
			cwd: "C:\\work",
		});
		expect(updated.deviceId).toBe(ONLINE_DEVICE);
		// The old session runs its tools here, not on the new device.
		expect(updated.reuseNarratorId).toBeNull();
	});
});

describe("running a device-targeted task", () => {
	test("skips when the device went offline, without creating a session", async () => {
		const owner = await makeUser();
		const task = await createTask(owner, { deviceId: ONLINE_DEVICE, cwd: "C:\\work" });
		devices = devices.map((device) =>
			device.id === ONLINE_DEVICE ? { ...device, online: false } : device,
		);

		const result = await scheduledTaskService.launchNarrator(task);
		expect(result.status).toBe("skipped");
		expect(result.error).toContain("offline");
		expect(await narratorIdsForTask(task.id)).toHaveLength(0);
	});

	test("skips when the device no longer exists", async () => {
		const owner = await makeUser();
		const task = await createTask(owner, { deviceId: ONLINE_DEVICE, cwd: "C:\\work" });
		devices = [];

		const result = await scheduledTaskService.launchNarrator(task);
		expect(result.status).toBe("skipped");
		expect(result.error).toContain("no longer available");
		expect(await narratorIdsForTask(task.id)).toHaveLength(0);
	});

	test("skips when the remote directory has disappeared", async () => {
		const owner = await makeUser();
		const task = await createTask(owner, { deviceId: ONLINE_DEVICE, cwd: "C:\\work" });
		remoteFs.allowDirectory = false;

		const result = await scheduledTaskService.launchNarrator(task);
		expect(result.status).toBe("skipped");
		expect(result.error).toContain("does not exist or is not accessible");
		expect(await narratorIdsForTask(task.id)).toHaveLength(0);
	});

	test("creates the session on the device, at the device's directory", async () => {
		const owner = await makeUser();
		const task = await createTask(owner, { deviceId: ONLINE_DEVICE, cwd: "C:\\work" });

		// Dispatching for real would start an agent loop, so the stub throws a sentinel.
		await expect(scheduledTaskService.launchNarrator(task)).rejects.toThrow("sentinel");

		const rows = await db.query.narrators.findMany({
			where: eq(narrators.scheduledTaskId, task.id),
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]?.defaultDeviceId).toBe(ONLINE_DEVICE);
		expect(rows[0]?.cwd).toBe("C:\\work");
		expect(lastDispatched).toBe(rows[0]?.id ?? null);
	});

	test("reuse does not keep a session from another device", async () => {
		const owner = await makeUser();
		const remembered = await makeLocalNarrator(owner);
		const task = await createTask(owner, {
			deviceId: ONLINE_DEVICE,
			cwd: "C:\\work",
			narratorMode: "reuse",
		});
		await db
			.update(scheduledTasksTable)
			.set({ reuseNarratorId: remembered })
			.where(eq(scheduledTasksTable.id, task.id));
		rememberedNarrator = { id: remembered, defaultDeviceId: null, status: "idle" };

		const row: ScheduledTaskRow = { ...task, reuseNarratorId: remembered };
		await expect(scheduledTaskService.launchNarrator(row)).rejects.toThrow("sentinel");

		const created = await narratorIdsForTask(task.id);
		expect(created).toHaveLength(1);
		expect(created[0]).not.toBe(remembered);
		expect(lastDispatched).toBe(created[0] ?? null);
	});

	test("the local path still uses the server's own directory", async () => {
		const owner = await makeUser();
		const task = await createTask(owner, { cwd: "/tmp/work" });
		await expect(scheduledTaskService.launchNarrator(task)).rejects.toThrow("sentinel");

		const rows = await db.query.narrators.findMany({
			where: eq(narrators.scheduledTaskId, task.id),
		});
		expect(rows[0]?.defaultDeviceId).toBeNull();
		expect(rows[0]?.cwd).toBe("/tmp/work");
	});
});
