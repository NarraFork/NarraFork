import { describe, expect, test } from "bun:test";
import { normalizeFileReferenceContext } from "@shared/file-reference-context";
import type { WorkspaceContext } from "@shared/workspace-context";
import type { ExecutionBackend } from "../lib/agent/execution/backend";
import { posixPathSemantics, windowsPathSemantics } from "../lib/agent/execution/path-semantics";
import {
	FileReferenceContextTracker,
	getAgentFileReferenceContext,
} from "./file-reference-context";

const backend = (deviceId: string, defaultCwd?: string | null) =>
	({
		deviceId,
		kind: deviceId === "local" ? "local" : "remote",
		defaultCwd,
		paths: /^[a-z]:[\\/]/i.test(defaultCwd ?? "") ? windowsPathSemantics : posixPathSemantics,
	}) as ExecutionBackend;

const workspace = (deviceId: string, cwd: string, pathFlavor: "posix" | "windows" = "posix") =>
	({
		revision: 1,
		deviceId,
		cwd,
		pathFlavor,
		contextKey: `${deviceId}:${cwd}`,
		capabilities: { switchDirectory: true },
	}) as WorkspaceContext;

describe("file reference generation contexts", () => {
	test("uses the active device's memory backend cwd, never a remote host fallback", () => {
		expect(getAgentFileReferenceContext({ cwd: "/host/repo" }, () => backend("local"))).toEqual({
			deviceId: "local",
			cwd: "/host/repo",
		});
		expect(
			getAgentFileReferenceContext({ cwd: "/host/repo", defaultDeviceId: "Remote" }, () =>
				backend("Remote", "C:\\project"),
			),
		).toEqual({ deviceId: "Remote", cwd: "C:\\project" });
		expect(
			getAgentFileReferenceContext({ cwd: "/host/repo", defaultDeviceId: "Remote" }, () =>
				backend("Remote"),
			),
		).toBeNull();
		expect(
			getAgentFileReferenceContext({ cwd: "/host/repo", defaultDeviceId: "Offline" }, () => {
				throw new Error("offline");
			}),
		).toBeNull();
	});

	test("uses the session's own directory on the device before the device default", () => {
		const remote = () => backend("Remote", "/device/home");
		expect(
			getAgentFileReferenceContext(
				{
					cwd: "/host/repo",
					defaultDeviceId: "Remote",
					workspaceContext: workspace("Remote", "/work/repo"),
				},
				remote,
			),
		).toEqual({ deviceId: "Remote", cwd: "/work/repo" });
		// A context belonging to another device (a per-call override session) never becomes this one's base.
		expect(
			getAgentFileReferenceContext(
				{
					cwd: "/host/repo",
					defaultDeviceId: "Remote",
					workspaceContext: workspace("Other", "/work/repo"),
				},
				remote,
			),
		).toEqual({ deviceId: "Remote", cwd: "/device/home" });
		// A path this device's grammar does not read as absolute is not a usable base.
		expect(
			getAgentFileReferenceContext(
				{
					cwd: "/host/repo",
					defaultDeviceId: "Remote",
					workspaceContext: workspace("Remote", "D:\\work", "windows"),
				},
				remote,
			),
		).toEqual({ deviceId: "Remote", cwd: "/device/home" });
		expect(
			getAgentFileReferenceContext(
				{
					cwd: "/host/repo",
					defaultDeviceId: "Windows",
					workspaceContext: workspace("Windows", "D:\\work\\repo", "windows"),
				},
				() => backend("Windows", "D:\\home"),
			),
		).toEqual({ deviceId: "Windows", cwd: "D:\\work\\repo" });
		// A backend frozen for this call is bound the same way, not trusted as already bound.
		expect(
			getAgentFileReferenceContext(
				{
					cwd: "/host/repo",
					defaultDeviceId: "Remote",
					executionBackend: backend("Remote", "/device/home"),
					workspaceContext: workspace("Remote", "/work/repo"),
				},
				() => backend("Unused", "/unused"),
			),
		).toEqual({ deviceId: "Remote", cwd: "/work/repo" });
		// A remote device with no recorded directory keeps its own default.
		expect(
			getAgentFileReferenceContext(
				{ cwd: "/host/repo", defaultDeviceId: "Remote", workspaceContext: workspace("Remote", "") },
				remote,
			),
		).toEqual({ deviceId: "Remote", cwd: "/device/home" });
		// The local device keeps the narrator's own directory; only a remote one has a device default.
		expect(
			getAgentFileReferenceContext(
				{ cwd: "/host/repo", workspaceContext: workspace("local", "/host/other") },
				() => backend("local"),
			),
		).toEqual({ deviceId: "local", cwd: "/host/repo" });
	});

	test("captures each element once and retains its copy across device/cwd changes", () => {
		const tracker = new FileReferenceContextTracker();
		const current = { deviceId: "A", cwd: "/repo" };
		let reads = 0;
		const getter = () => {
			reads++;
			return current;
		};
		expect(tracker.capture("e1", getter)).toEqual({ deviceId: "A", cwd: "/repo" });
		current.deviceId = "B";
		current.cwd = "/other";
		expect(tracker.capture("e1", getter)).toEqual({ deviceId: "A", cwd: "/repo" });
		expect(reads).toBe(1);
		// A later element (a reused provider output index) reads its own.
		expect(tracker.capture("e2", getter)).toEqual(current);
		expect(tracker.peek("e1")).toEqual({ deviceId: "A", cwd: "/repo" });
		expect(tracker.peek("e2")).toEqual(current);
		expect(tracker.peek(undefined)).toBeNull();
		expect(tracker.fallback()).toBeNull();
	});

	test("null is captured, not replaced by a later device; clear discards it", () => {
		const tracker = new FileReferenceContextTracker();
		tracker.capture("e1", () => null);
		const known = { deviceId: "local", cwd: "/repo" };
		expect(tracker.capture("e1", () => known)).toBeNull();
		expect(tracker.fallback()).toBeNull();
		tracker.clear();
		tracker.capture("e2", () => known);
		expect(tracker.fallback()).toEqual(known);
		tracker.clear();
		expect(tracker.peek("e2")).toBeNull();
		expect(tracker.fallback()).toBeNull();
	});

	test("unknown, relative and over-budget contexts do not become inferred links", () => {
		for (const value of [
			undefined,
			null,
			{},
			{ deviceId: "local", cwd: "src" },
			{ deviceId: "", cwd: "/repo" },
			{ deviceId: "bad\nname", cwd: "/repo" },
			{ deviceId: "local", cwd: `/${"x".repeat(4096)}` },
		]) {
			expect(normalizeFileReferenceContext(value)).toBeNull();
		}
	});
});
