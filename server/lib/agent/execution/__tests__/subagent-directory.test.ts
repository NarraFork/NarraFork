import { describe, expect, test } from "bun:test";
import type { ExecutionBackend } from "../backend";
import { posixPathSemantics, windowsPathSemantics } from "../path-semantics";
import { resolveRemoteSubagentDirectory, subagentDecisionDirectory } from "../subagent-directory";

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

// The parent session runs on a Linux device; its directory there is the backend's bound
// `defaultCwd`. Its directory on this (Windows) server is never consulted.
const linuxDevice = backend({ kind: "remote", defaultCwd: "/home/me/project" });

function onLinux(workdir?: string) {
	return resolveRemoteSubagentDirectory(() => linuxDevice, { workdir });
}

describe("resolveRemoteSubagentDirectory", () => {
	test("a local session keeps the existing local resolution", () => {
		const local = backend({ kind: "local" });
		const result = resolveRemoteSubagentDirectory(() => local, { workdir: "sub" });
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
		const result = resolveRemoteSubagentDirectory(() => windowsDevice, { workdir: "src" });
		expect(result).toEqual({ deviceId: "win-box", cwd: "D:\\repo\\src", pathFlavor: "windows" });
	});

	test("an unknown device directory asks for an absolute workdir instead of a server path", () => {
		const noDefault = backend({ kind: "remote", defaultCwd: null });
		const missing = { error: expect.stringContaining("absolute path") };
		expect(resolveRemoteSubagentDirectory(() => noDefault, {})).toMatchObject(missing);
		expect(resolveRemoteSubagentDirectory(() => noDefault, { workdir: "sub" })).toMatchObject(
			missing,
		);
		const absolute = resolveRemoteSubagentDirectory(() => noDefault, { workdir: "/srv/x/../y" });
		expect(absolute).toMatchObject({ cwd: "/srv/y" });
	});

	test("a device directory in the wrong grammar is not a base", () => {
		const garbled = backend({ kind: "remote", defaultCwd: "C:/Users/me/work" });
		expect(resolveRemoteSubagentDirectory(() => garbled, { workdir: "sub" })).toMatchObject({
			error: expect.stringContaining("absolute path"),
		});
	});

	test("an unavailable remote device is an error, never a local fallback", () => {
		const offline = () => {
			throw new Error("device offline");
		};
		const remote = resolveRemoteSubagentDirectory(offline, { defaultDeviceId: "linux-box" });
		expect(remote).toMatchObject({ error: expect.stringContaining("device offline") });
		expect(resolveRemoteSubagentDirectory(offline, {})).toBeNull();
	});
});

describe("subagentDecisionDirectory", () => {
	const linux = { deviceId: "linux-box", pathFlavor: "posix" as const };

	test("a local session has nothing of its own to compare", () => {
		const local = backend({ kind: "local" });
		const session = { deviceId: "local", pathFlavor: "windows" as const };
		expect(subagentDecisionDirectory(() => local, session, "sub")).toBeNull();
	});

	test("compares the device directories the Agent tool will use", () => {
		const result = subagentDecisionDirectory(() => linuxDevice, linux, "../shared");
		expect(result?.deviceId).toBe("linux-box");
		expect(result?.paths.flavor).toBe("posix");
		expect(result?.base).toBe("/home/me/project");
		expect(result?.workdir).toBe("/home/me/shared");
	});

	test("no workdir: only the device directory", () => {
		const result = subagentDecisionDirectory(() => linuxDevice, linux);
		expect(result?.base).toBe("/home/me/project");
		expect(result?.workdir).toBeNull();
	});

	test("an unknown device directory leaves a relative workdir unknown too", () => {
		const unknown = backend({ kind: "remote" });
		const relative = subagentDecisionDirectory(() => unknown, linux, "sub");
		expect(relative?.base).toBeNull();
		expect(relative?.workdir).toBeNull();
		const absolute = subagentDecisionDirectory(() => unknown, linux, "/srv/app");
		expect(absolute?.workdir).toBe("/srv/app");
	});

	test("an offline device is not compared as this server", () => {
		const offline = () => {
			throw new Error("device offline");
		};
		const result = subagentDecisionDirectory(offline, linux, "/home/me/project");
		expect(result?.base).toBeNull();
		expect(result?.workdir).toBeNull();
	});

	test("a Windows device uses its own grammar", () => {
		const windows = backend({
			kind: "remote",
			deviceId: "win-box",
			flavor: "windows",
			defaultCwd: "D:\\work\\app",
		});
		const session = { deviceId: "win-box", pathFlavor: "windows" as const };
		const result = subagentDecisionDirectory(() => windows, session, "..\\lib");
		expect(result?.paths.flavor).toBe("windows");
		expect(result?.workdir).toBe("D:\\work\\lib");
	});
});
