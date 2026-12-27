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
	projects,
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
const realWorkerRead = { ...(await import("../../db/worker-read")) };
const realProjectAcl = { ...(await import("../project-acl")) };

/**
 * Reads run inline.
 *
 * The service now asks for the saving user's principal and the project row before it
 * validates a target. Those are ordinary indexed reads, but going through the database
 * Worker from this file costs a 30s read timeout (this file replaces modules the Worker's
 * own boot sequence touches), so the test drives the same queries on the main thread.
 */
mock.module("../../db/worker-read", () => ({
	...realWorkerRead,
	readQuery: async (query: never) => await query,
	readQueryFirst: async (query: never) => (await query)[0],
}));

/** Users the ACL layer refuses to write in a project. */
const projectAcl = { deniedUserIds: new Set<string>() };
mock.module("../project-acl", () => ({
	...realProjectAcl,
	canWriteProject: async (_row: unknown, principal: { userId: string }) =>
		!projectAcl.deniedUserIds.has(principal.userId),
}));

/**
 * The remembered session the reuse test resolves, or null.
 *
 * `getById` is stubbed because it reads through the database Worker, and this file mocks
 * two modules that the Worker's own boot sequence touches — resolving a real row there
 * costs a 30s read timeout in this process. The decision under test is the device
 * comparison, not the read.
 */
type RememberedNarrator = {
	id: string;
	defaultDeviceId: string | null;
	status: string;
	ownerUserId?: string;
	visibility?: string;
	writeAudience?: string;
	cwd?: string | null;
	workspaceDirectories?: Record<string, { cwd: string; pathFlavor: "posix" | "windows" }>;
};
let rememberedNarrator: RememberedNarrator | null = null;

/** The device id, which is what routing and storage use… */
const ONLINE_DEVICE = "dev-123";
/** …and its slug, which a request may carry but a connection is never opened by. */
const ONLINE_DEVICE_SLUG = "build-box";
const OFFLINE_DEVICE = "sleepy-box";
type FakeDevice = {
	id: string;
	name: string;
	online: boolean;
	slug: string;
	defaultCwd: string;
	/** When set, only these users see the device — a privately registered machine. */
	visibleTo?: string[];
};
let devices: FakeDevice[] = [];

/**
 * The remote filesystem the directory check sees.
 *
 * `allowDirectory` flips a missing directory; `resolvedPath` stands in for a symlink,
 * whose canonical target the device returns from its own stat.
 */
const remoteFs: { allowDirectory: boolean; resolvedPath?: string } = { allowDirectory: true };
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
	resolveSessionDevices: async (_projectId: string | null, userId: string | null) =>
		devices.filter(
			(device) => !device.visibleTo || (userId !== null && device.visibleTo.includes(userId)),
		) as never,
	sendMessage: async (narratorId: string) => {
		lastDispatched = narratorId;
		throw new Error("sentinel: sendMessage reached");
	},
	acceptUserMessage: async (narratorId: string) => {
		lastDispatched = narratorId;
		throw new Error("sentinel: sendMessage reached");
	},
}));

mock.module("../../lib/agent/execution/registry", () => ({
	...realRegistry,
	resolveBackend: (input: { requested?: string }) => {
		const requested = input.requested ?? "local";
		if (requested === "local") return realRegistry.localBackend;
		// Production resolves the live connection by device id; a slug is a storefront name.
		if (!devices.some((device) => device.id === requested))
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
				...(remoteFs.resolvedPath ? { resolvedPath: remoteFs.resolvedPath } : {}),
			}),
		} as never;
	},
}));

const { scheduledTaskService } = await import("../scheduled-task-service");

const TAG = Date.now();
const createdTasks: string[] = [];
const createdNarrators: string[] = [];
const createdUsers: string[] = [];
const createdProjects: string[] = [];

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

/** A real project row: `scheduled_tasks.project_id` is a foreign key. */
async function makeProject(): Promise<string> {
	const id = generateId();
	const now = new Date().toISOString();
	await db.insert(projects).values({
		id,
		name: `device-project-${generateId(6)}`,
		createdAt: now,
		updatedAt: now,
	});
	createdProjects.push(id);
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
	remoteFs.resolvedPath = undefined;
	lastDispatched = null;
	projectAcl.deniedUserIds.clear();
	devices = [
		{
			id: ONLINE_DEVICE,
			name: "Windows box",
			slug: ONLINE_DEVICE_SLUG,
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
	if (createdProjects.length > 0) {
		await db
			.delete(scheduledTasksTable)
			.where(inArray(scheduledTasksTable.projectId, createdProjects.slice()));
		await db.delete(projects).where(inArray(projects.id, createdProjects.splice(0)));
	}
	if (createdUsers.length > 0) {
		await db.delete(users).where(inArray(users.id, createdUsers.splice(0)));
	}
});

describe("saving a device-targeted task", () => {
	test("rejects retired model references at creation and update without rewriting a channel pin", async () => {
		const owner = await makeUser();
		const model = "gateway:channel:upstream";
		const task = await createTask(owner, { model });
		expect(task.model).toBe(model);
		for (const old of ["__agg__:group", `__agg__:group:${model}`, "__unavailable__:group"]) {
			await expect(createTask(owner, { model: old })).rejects.toThrow(/model selection/);
			await expect(scheduledTaskService.update(task.id, { model: old })).rejects.toThrow(
				/model selection/,
			);
		}
		const stored = await db.query.scheduledTasks.findFirst({
			where: eq(scheduledTasksTable.id, task.id),
		});
		expect(stored?.model).toBe(model);
	});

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

	test("a slug is stored as the canonical device id", async () => {
		const owner = await makeUser();
		const task = await createTask(owner, { deviceId: ONLINE_DEVICE_SLUG, cwd: "C:\\work" });
		// The connection registry opens devices by id; keeping the slug would make every
		// later run — and the directory check — fail as if the device were offline.
		expect(task.deviceId).toBe(ONLINE_DEVICE);
	});

	test("an offline device does not block editing unrelated fields", async () => {
		const owner = await makeUser();
		const task = await createTask(owner, { deviceId: ONLINE_DEVICE, cwd: "C:\\work" });
		devices = devices.map((device) =>
			device.id === ONLINE_DEVICE ? { ...device, online: false } : device,
		);

		// The editor sends the whole form, so the unchanged target arrives every time.
		const updated = await scheduledTaskService.update(
			task.id,
			{ prompt: "a new prompt", name: task.name, cronExpr: task.cronExpr },
			{ actorUserId: owner },
		);
		expect(updated.prompt).toBe("a new prompt");
		expect(updated.deviceId).toBe(ONLINE_DEVICE);
	});

	test("a changed directory is validated again", async () => {
		const owner = await makeUser();
		const task = await createTask(owner, { deviceId: ONLINE_DEVICE, cwd: "C:\\work" });
		remoteFs.allowDirectory = false;

		await expect(
			scheduledTaskService.update(task.id, { cwd: "C:\\missing" }, { actorUserId: owner }),
		).rejects.toThrow("does not exist or is not accessible");
	});

	test("refuses a project the creator cannot write", async () => {
		const owner = await makeUser();
		const projectId = await makeProject();
		projectAcl.deniedUserIds.add(owner);

		await expect(createTask(owner, { projectId, runContext: "project" })).rejects.toThrow(
			"No write access to this project",
		);
	});

	test("an editor cannot point another user's task at a device its creator cannot see", async () => {
		const creator = await makeUser();
		const editor = await makeUser();
		const task = await createTask(creator);
		// The editor may use this machine; the person the run executes as may not.
		devices = devices.map((device) =>
			device.id === ONLINE_DEVICE ? { ...device, visibleTo: [editor] } : device,
		);

		await expect(
			scheduledTaskService.update(
				task.id,
				{ deviceId: ONLINE_DEVICE, cwd: "C:\\work" },
				{ actorUserId: editor },
			),
		).rejects.toThrow("Unknown or unauthorized device");
	});

	test("an editor who cannot see the creator's offline device learns nothing about it", async () => {
		const creator = await makeUser();
		const editor = await makeUser();
		const task = await createTask(creator);
		// The creator can reach this machine, the editor cannot — and it is offline, so a
		// check of the creator first would name it in the error.
		devices = devices.map((device) =>
			device.id === OFFLINE_DEVICE ? { ...device, visibleTo: [creator] } : device,
		);

		await expect(
			scheduledTaskService.update(
				task.id,
				{ deviceId: OFFLINE_DEVICE, cwd: "C:\\work" },
				{ actorUserId: editor },
			),
		).rejects.toThrow("Unknown or unauthorized device");
	});

	test("validates a target change against the editor, not the creator", async () => {
		const owner = await makeUser();
		const editor = await makeUser();
		const projectId = await makeProject();
		const task = await createTask(owner, { projectId, runContext: "project" });
		// The creator may still write; only the person doing this save may not.
		projectAcl.deniedUserIds.add(editor);

		await expect(
			scheduledTaskService.update(
				task.id,
				{ deviceId: ONLINE_DEVICE, cwd: "C:\\work" },
				{ actorUserId: editor },
			),
		).rejects.toThrow("No write access to this project");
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

	test("reuse follows a changed directory on the same device", async () => {
		const owner = await makeUser();
		const remembered = await makeLocalNarrator(owner);
		const task = await createTask(owner, {
			deviceId: ONLINE_DEVICE,
			cwd: "C:\\new",
			narratorMode: "reuse",
		});
		rememberedNarrator = {
			id: remembered,
			defaultDeviceId: ONLINE_DEVICE,
			status: "idle",
			ownerUserId: owner,
			visibility: "private",
			writeAudience: "owner",
			cwd: "C:\\old",
			workspaceDirectories: {
				[ONLINE_DEVICE]: { cwd: "C:\\old", pathFlavor: "windows" },
			},
		};

		const row: ScheduledTaskRow = { ...task, reuseNarratorId: remembered };
		await expect(scheduledTaskService.launchNarrator(row)).rejects.toThrow("sentinel");

		// The router binds relative paths to the session's workspace, so reusing a session
		// parked in the old directory would silently run the prompt over there.
		const created = await narratorIdsForTask(task.id);
		expect(created).toHaveLength(1);
		expect(created[0]).not.toBe(remembered);
	});

	test("reuse keeps a session when a symlink resolves to the session's directory", async () => {
		const owner = await makeUser();
		const remembered = await makeLocalNarrator(owner);
		const task = await createTask(owner, {
			deviceId: ONLINE_DEVICE,
			cwd: "C:\\current",
			narratorMode: "reuse",
		});
		// The device's own stat turns the configured symlink into its real target, which is
		// what the first session recorded.
		remoteFs.resolvedPath = "C:\\release";
		rememberedNarrator = {
			id: remembered,
			defaultDeviceId: ONLINE_DEVICE,
			status: "idle",
			ownerUserId: owner,
			visibility: "private",
			writeAudience: "owner",
			cwd: "C:\\release",
			workspaceDirectories: {
				[ONLINE_DEVICE]: { cwd: "C:\\release", pathFlavor: "windows" },
			},
		};

		const row: ScheduledTaskRow = { ...task, reuseNarratorId: remembered };
		await expect(scheduledTaskService.launchNarrator(row)).rejects.toThrow("sentinel");

		// Comparing the configured string instead of the resolved one would open a new
		// session on every run.
		expect(await narratorIdsForTask(task.id)).toHaveLength(0);
		expect(lastDispatched).toBe(remembered);
	});

	test("reuse keeps a session already in the configured directory", async () => {
		const owner = await makeUser();
		const remembered = await makeLocalNarrator(owner);
		const task = await createTask(owner, {
			deviceId: ONLINE_DEVICE,
			cwd: "C:\\work",
			narratorMode: "reuse",
		});
		rememberedNarrator = {
			id: remembered,
			defaultDeviceId: ONLINE_DEVICE,
			status: "idle",
			ownerUserId: owner,
			visibility: "private",
			writeAudience: "owner",
			cwd: "C:\\work",
			workspaceDirectories: {
				[ONLINE_DEVICE]: { cwd: "C:\\work", pathFlavor: "windows" },
			},
		};

		const row: ScheduledTaskRow = { ...task, reuseNarratorId: remembered };
		await expect(scheduledTaskService.launchNarrator(row)).rejects.toThrow("sentinel");

		expect(await narratorIdsForTask(task.id)).toHaveLength(0);
		expect(lastDispatched).toBe(remembered);
	});
});
