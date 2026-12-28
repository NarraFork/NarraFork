import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { narrators, remoteDevices, users } from "../../db/schema";
import type { ExecParams, ExecutionBackend } from "../../lib/agent/execution/backend";
import { posixPathSemantics } from "../../lib/agent/execution/path-semantics";
import { localBackend, setExecutorBackendResolver } from "../../lib/agent/execution/registry";
import { generateId } from "../../lib/id";
import { handleBashCommand } from "../narrator-service";

const now = new Date().toISOString();

function remoteBackend(deviceId: string, seen: ExecParams[]): ExecutionBackend {
	const unexpected = async (): Promise<never> => {
		throw new Error("Unexpected backend operation in manual Bash test");
	};
	return {
		kind: "remote",
		deviceId,
		defaultCwd: "/device-default",
		paths: posixPathSemantics,
		pathFlavor: "posix",
		runtimeGeneration: 1,
		resolvePathIdentity: unexpected,
		statFile: unexpected,
		readFileBytes: unexpected,
		readLines: unexpected,
		writeFileBytes: unexpected,
		removeFile: unexpected,
		mkdirp: unexpected,
		listDir: unexpected,
		fileExists: unexpected,
		glob: unexpected,
		grep: unexpected,
		gitStatus: unexpected,
		gitDiff: unexpected,
		execCommand: async (params: ExecParams) => {
			seen.push(params);
			return {
				onData: (callback: (chunk: Uint8Array) => void) =>
					callback(new TextEncoder().encode("from remote\n")),
				exited: Promise.resolve(0),
				isExited: () => true,
				kill: async () => {},
			};
		},
	} as ExecutionBackend;
}

function seedUser(userId: string): void {
	db.insert(users)
		.values({
			id: userId,
			username: userId,
			passwordHash: "test",
			createdAt: now,
		})
		.onConflictDoNothing()
		.run();
}

function seedDevice(options: {
	deviceId: string;
	ownerId: string;
	ownerScope?: "shared" | "private";
	defaultCwd?: string;
	revokedAt?: string | null;
}): void {
	seedUser(options.ownerId);
	db.insert(remoteDevices)
		.values({
			id: options.deviceId,
			name: `Device ${options.deviceId}`,
			slug: options.deviceId,
			tokenHash: `hash-${options.deviceId}`,
			tokenPrefix: "fixture",
			scope: "global",
			ownerScope: options.ownerScope ?? "shared",
			createdBy: options.ownerId,
			defaultCwd: options.defaultCwd ?? "/device-default",
			platformOs: "linux",
			platformArch: "x64",
			revokedAt: options.revokedAt ?? null,
			createdAt: now,
			updatedAt: now,
		})
		.run();
}

afterEach(() => {
	setExecutorBackendResolver(null);
});

describe("manual Bash on a remote-device session", () => {
	test("runs /bash on the session's authorized device in the recorded workspace directory", async () => {
		const narratorId = `manual-bash-${generateId()}`;
		const deviceId = `manual-bash-device-${generateId()}`;
		const ownerId = `manual-bash-owner-${generateId()}`;
		const remoteWorkspace = "/remote-manual-bash-workspace";
		seedDevice({ deviceId, ownerId, ownerScope: "shared", defaultCwd: "/device-default" });
		db.insert(narrators)
			.values({
				id: narratorId,
				title: "manual bash device",
				status: "idle",
				visibility: "public",
				cwd: remoteWorkspace,
				defaultDeviceId: deviceId,
				workspaceRevision: 1,
				workspaceContext: {
					revision: 1,
					deviceId,
					cwd: remoteWorkspace,
					pathFlavor: "posix",
					contextKey: `fixture:${deviceId}:${remoteWorkspace}`,
					capabilities: { switchDirectory: true },
				},
				workspaceDirectories: {
					[deviceId]: { cwd: remoteWorkspace, pathFlavor: "posix" },
				},
				createdAt: now,
				updatedAt: now,
			})
			.run();
		const seen: ExecParams[] = [];
		const local = localBackend.execCommand;
		localBackend.execCommand = async () => {
			throw new Error("local backend must not run a remote session's /bash");
		};
		setExecutorBackendResolver((id) => (id === deviceId ? remoteBackend(deviceId, seen) : null));
		try {
			const result = await handleBashCommand(narratorId, "pwd", "/bash pwd", ownerId, {
				skipUserMessage: true,
			});
			expect(result.isError).toBe(false);
			expect(result.output).toContain("from remote");
			expect(seen).toHaveLength(1);
			expect(seen[0]?.cwd).toBe(remoteWorkspace);
		} finally {
			localBackend.execCommand = local;
		}
	});

	test("falls back to the device default directory when no workspace directory is recorded", async () => {
		const narratorId = `manual-bash-default-${generateId()}`;
		const deviceId = `manual-bash-default-device-${generateId()}`;
		const ownerId = `manual-bash-default-owner-${generateId()}`;
		seedDevice({ deviceId, ownerId, ownerScope: "shared", defaultCwd: "/device-default" });
		db.insert(narrators)
			.values({
				id: narratorId,
				title: "manual bash default cwd",
				status: "idle",
				visibility: "public",
				cwd: "/stale-host-cwd",
				defaultDeviceId: deviceId,
				workspaceRevision: 0,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		const seen: ExecParams[] = [];
		const local = localBackend.execCommand;
		localBackend.execCommand = async () => {
			throw new Error("local backend must not run a remote session's /bash");
		};
		setExecutorBackendResolver((id) => (id === deviceId ? remoteBackend(deviceId, seen) : null));
		try {
			const result = await handleBashCommand(narratorId, "pwd", "/bash pwd", ownerId, {
				skipUserMessage: true,
			});
			expect(result.isError).toBe(false);
			expect(result.output).toContain("from remote");
			expect(seen).toHaveLength(1);
			expect(seen[0]?.cwd).toBe("/device-default");
		} finally {
			localBackend.execCommand = local;
		}
	});

	test("rejects /bash on a private device for another user without falling back to local", async () => {
		const narratorId = `manual-bash-private-${generateId()}`;
		const deviceId = `manual-bash-private-device-${generateId()}`;
		const ownerId = `manual-bash-priv-owner-${generateId()}`;
		const otherUserId = `manual-bash-priv-other-${generateId()}`;
		const remoteWorkspace = "/private-device-workspace";
		seedDevice({ deviceId, ownerId, ownerScope: "private", defaultCwd: "/device-default" });
		seedUser(otherUserId);
		db.insert(narrators)
			.values({
				id: narratorId,
				title: "manual bash private device",
				status: "idle",
				visibility: "public",
				writeAudience: "public",
				cwd: remoteWorkspace,
				defaultDeviceId: deviceId,
				workspaceRevision: 1,
				workspaceDirectories: {
					[deviceId]: { cwd: remoteWorkspace, pathFlavor: "posix" },
				},
				createdAt: now,
				updatedAt: now,
			})
			.run();
		const seen: ExecParams[] = [];
		const local = localBackend.execCommand;
		localBackend.execCommand = async () => {
			throw new Error("local backend must not run an unauthorized remote session's /bash");
		};
		setExecutorBackendResolver((id) => (id === deviceId ? remoteBackend(deviceId, seen) : null));
		try {
			const denied = await handleBashCommand(narratorId, "id", "/bash id", otherUserId, {
				skipUserMessage: true,
			});
			expect(denied.isError).toBe(true);
			expect(denied.output).toContain("not authorized");
			expect(seen).toHaveLength(0);

			const allowed = await handleBashCommand(narratorId, "id", "/bash id", ownerId, {
				skipUserMessage: true,
			});
			expect(allowed.isError).toBe(false);
			expect(seen).toHaveLength(1);
			expect(seen[0]?.cwd).toBe(remoteWorkspace);
		} finally {
			localBackend.execCommand = local;
		}
	});

	test("rejects /bash when the session's remote device has been revoked", async () => {
		const narratorId = `manual-bash-revoked-${generateId()}`;
		const deviceId = `manual-bash-revoked-device-${generateId()}`;
		const ownerId = `manual-bash-revoked-owner-${generateId()}`;
		seedDevice({ deviceId, ownerId, ownerScope: "shared" });
		db.insert(narrators)
			.values({
				id: narratorId,
				title: "manual bash revoked device",
				status: "idle",
				visibility: "public",
				cwd: "/remote-revoked",
				defaultDeviceId: deviceId,
				workspaceRevision: 1,
				workspaceDirectories: {
					[deviceId]: { cwd: "/remote-revoked", pathFlavor: "posix" },
				},
				createdAt: now,
				updatedAt: now,
			})
			.run();
		db.update(remoteDevices)
			.set({ revokedAt: new Date().toISOString() })
			.where(eq(remoteDevices.id, deviceId))
			.run();
		const seen: ExecParams[] = [];
		const local = localBackend.execCommand;
		localBackend.execCommand = async () => {
			throw new Error("local backend must not run a revoked device's /bash");
		};
		setExecutorBackendResolver((id) => (id === deviceId ? remoteBackend(deviceId, seen) : null));
		try {
			const result = await handleBashCommand(narratorId, "pwd", "/bash pwd", ownerId, {
				skipUserMessage: true,
			});
			expect(result.isError).toBe(true);
			expect(result.output).toContain("not authorized");
			expect(seen).toHaveLength(0);
		} finally {
			localBackend.execCommand = local;
		}
	});

	test("fails closed when an authorized remote device is offline", async () => {
		const narratorId = `manual-bash-offline-${generateId()}`;
		const deviceId = `manual-bash-offline-device-${generateId()}`;
		const ownerId = `manual-bash-offline-owner-${generateId()}`;
		seedDevice({ deviceId, ownerId, ownerScope: "shared" });
		db.insert(narrators)
			.values({
				id: narratorId,
				title: "manual bash offline device",
				status: "idle",
				visibility: "public",
				cwd: "/remote-offline",
				defaultDeviceId: deviceId,
				workspaceRevision: 1,
				workspaceDirectories: {
					[deviceId]: { cwd: "/remote-offline", pathFlavor: "posix" },
				},
				createdAt: now,
				updatedAt: now,
			})
			.run();
		const local = localBackend.execCommand;
		localBackend.execCommand = async () => {
			throw new Error("local backend must not run when the remote device is offline");
		};
		setExecutorBackendResolver(() => null);
		try {
			const result = await handleBashCommand(narratorId, "pwd", "/bash pwd", ownerId, {
				skipUserMessage: true,
			});
			expect(result.isError).toBe(true);
			expect(result.output).toContain("unknown or offline");
		} finally {
			localBackend.execCommand = local;
		}
	});
});
