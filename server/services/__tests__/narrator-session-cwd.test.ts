import { describe, expect, test } from "bun:test";
import {
	isFormerChapterSessionWithoutDirectory,
	resolveNarratorLocalCwd,
	resolveNarratorSessionCwd,
	storedNarratorLocalCwd,
} from "../narrator-cwd";

describe("resolveNarratorSessionCwd", () => {
	test("prefers an explicit narrator cwd over the project directory", () => {
		expect(resolveNarratorSessionCwd("/chosen/workspace", "/project", "/home")).toBe(
			"/chosen/workspace",
		);
	});

	test("uses the project path for a project-context session", () => {
		expect(resolveNarratorSessionCwd(null, "/project", "/home")).toBe("/project");
	});

	test("uses the supplied fallback when no persisted path exists", () => {
		expect(resolveNarratorSessionCwd(null, null, "/home")).toBe("/home");
		expect(resolveNarratorSessionCwd("", "", "/home")).toBe("/home");
	});
});

describe("storedNarratorLocalCwd / resolveNarratorLocalCwd", () => {
	test("never treats a remote session's device path as the server-local directory", () => {
		const narrator = {
			cwd: "/remote-only/workspace",
			defaultDeviceId: "dev-1",
			workspaceRevision: 1,
			workspaceContext: { revision: 1, deviceId: "dev-1", cwd: "/remote-only/workspace" },
			workspaceDirectories: {
				"dev-1": { cwd: "/remote-only/workspace", pathFlavor: "posix" },
			},
			traits: ["standalone"],
		};
		expect(storedNarratorLocalCwd(narrator)).toBeNull();
		expect(resolveNarratorLocalCwd(narrator, "/server/project", "/server/home")).toBe(
			"/server/project",
		);
		expect(resolveNarratorLocalCwd(narrator, null, "/server/home")).toBe("/server/home");
	});

	test("uses workspaceDirectories.local when present for a remote session", () => {
		const narrator = {
			cwd: "/remote-only/workspace",
			defaultDeviceId: "dev-1",
			workspaceDirectories: {
				"dev-1": { cwd: "/remote-only/workspace", pathFlavor: "posix" },
				local: { cwd: "/server/local-worktree", pathFlavor: "posix" },
			},
			traits: ["standalone"],
		};
		expect(storedNarratorLocalCwd(narrator)).toBe("/server/local-worktree");
		expect(resolveNarratorLocalCwd(narrator, "/server/project", "/server/home")).toBe(
			"/server/local-worktree",
		);
	});

	test("uses narrator.cwd or committed local workspaceContext for a local session", () => {
		expect(
			storedNarratorLocalCwd({
				cwd: null,
				defaultDeviceId: null,
				workspaceRevision: 2,
				workspaceContext: { revision: 2, deviceId: "local", cwd: "/committed/local" },
				traits: null,
			}),
		).toBe("/committed/local");
		expect(
			storedNarratorLocalCwd({
				cwd: "/explicit/local",
				defaultDeviceId: "local",
				traits: ["standalone"],
			}),
		).toBe("/explicit/local");
	});
});

describe("former chapter sessions", () => {
	test("a session without a directory or the standalone trait was created in a chapter", () => {
		expect(isFormerChapterSessionWithoutDirectory({ cwd: null, traits: null })).toBe(true);
		expect(isFormerChapterSessionWithoutDirectory({ cwd: null, traits: ["review"] })).toBe(true);
		expect(isFormerChapterSessionWithoutDirectory({ cwd: "", traits: [] })).toBe(true);
	});

	test("its own directory, even one unavailable on this host, is kept", () => {
		expect(isFormerChapterSessionWithoutDirectory({ cwd: "/old-worktree", traits: null })).toBe(
			false,
		);
	});

	test("a standalone session without a directory is not one", () => {
		expect(isFormerChapterSessionWithoutDirectory({ cwd: null, traits: ["standalone"] })).toBe(
			false,
		);
	});
});
