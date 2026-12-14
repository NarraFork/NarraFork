import { describe, expect, test } from "bun:test";
import type { ExecutionBackend } from "../backend";
import { posixPathSemantics, windowsPathSemantics } from "../path-semantics";
import { resolveRemoteSubagentDirectory } from "../subagent-directory";

function backend(fields: {
	kind: "local" | "remote";
	deviceId?: string;
	flavor?: "posix" | "windows";
	defaultCwd?: string | null;
}): ExecutionBackend {
	const paths = fields.flavor === "windows" ? windowsPathSemantics : posixPathSemantics;
	return {
		kind: fields.kind,
		deviceId: fields.deviceId ?? (fields.kind === "local" ? "local" : "linux-box"),
		paths,
		pathFlavor: paths.flavor,
		defaultCwd: fields.defaultCwd ?? null,
	} as unknown as ExecutionBackend;
}

// The parent session runs on a Linux device; this server is Windows, so the session's
// own directory here (`cwd`) is a Windows path.
const serverCwd = "C:/Users/me/narrafork-work";
const linuxDevice = backend({ kind: "remote", defaultCwd: "/home/me/project" });

function onLinux(workdir?: string) {
	return resolveRemoteSubagentDirectory(() => linuxDevice, { cwd: serverCwd, workdir });
}

describe("resolveRemoteSubagentDirectory", () => {
	test("a local session keeps the existing local resolution", () => {
		const local = backend({ kind: "local" });
		const result = resolveRemoteSubagentDirectory(() => local, {
			cwd: "/worktree",
			workdir: "sub",
		});
		expect(result).toBeNull();
	});

	test("no workdir: the subagent runs in the parent's directory on the device", () => {
		expect(onLinux()).toEqual({
			deviceId: "linux-box",
			cwd: "/home/me/project",
			pathFlavor: "posix",
		});
	});

	test("a relative workdir resolves against the device directory with POSIX rules", () => {
		expect(onLinux("packages/api")).toEqual({
			deviceId: "linux-box",
			cwd: "/home/me/project/packages/api",
			pathFlavor: "posix",
		});
		expect(onLinux("../other")).toMatchObject({ cwd: "/home/me/other" });
	});

	test("an absolute POSIX workdir gets no drive letter", () => {
		expect(onLinux("/srv/app")).toMatchObject({ cwd: "/srv/app" });
	});

	test("a Windows device keeps Windows grammar", () => {
		const windowsDevice = backend({
			kind: "remote",
			deviceId: "win-box",
			flavor: "windows",
			defaultCwd: "D:\\repo",
		});
		const result = resolveRemoteSubagentDirectory(() => windowsDevice, {
			cwd: "/home/me",
			workdir: "src",
		});
		expect(result).toEqual({ deviceId: "win-box", cwd: "D:\\repo\\src", pathFlavor: "windows" });
	});

	test("an unknown device directory asks for an absolute workdir instead of a server path", () => {
		const noDefault = backend({ kind: "remote", defaultCwd: null });
		const relative = resolveRemoteSubagentDirectory(() => noDefault, {
			cwd: serverCwd,
			workdir: "sub",
		});
		expect(relative).toMatchObject({ error: expect.stringContaining("absolute path") });
		const absolute = resolveRemoteSubagentDirectory(() => noDefault, {
			cwd: serverCwd,
			workdir: "/srv/x",
		});
		expect(absolute).toMatchObject({ cwd: "/srv/x" });
	});

	test("an unavailable remote device is an error, never a local fallback", () => {
		const offline = () => {
			throw new Error("device offline");
		};
		const remote = resolveRemoteSubagentDirectory(offline, {
			cwd: serverCwd,
			defaultDeviceId: "linux-box",
		});
		expect(remote).toMatchObject({ error: expect.stringContaining("device offline") });
		expect(resolveRemoteSubagentDirectory(offline, { cwd: "/worktree" })).toBeNull();
	});
});
