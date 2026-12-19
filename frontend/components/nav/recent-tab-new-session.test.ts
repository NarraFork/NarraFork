import { describe, expect, test } from "bun:test";
import type { RecentTab } from "../../hooks/recent-tabs-utils";
import { newSessionTargetFor, tabSessionDirectory } from "./recent-tab-new-session";

function tab(id: string, overrides: Partial<RecentTab> = {}): RecentTab {
	return { type: "narrator", id, title: id, lastVisitedAt: 1, ...overrides };
}

describe("侧栏新建会话的目标", () => {
	test("会话与子代理沿用自己作为目录来源", () => {
		expect(newSessionTargetFor(tab("n1"))).toEqual({ narratorId: "n1" });
		expect(newSessionTargetFor(tab("s1", { type: "subagent" }))).toEqual({ narratorId: "s1" });
	});

	test("文件夹是分组目标：没有目录可继承，建完归入该文件夹", () => {
		expect(newSessionTargetFor(tab("f1", { type: "folder" }))).toEqual({ folderId: "f1" });
	});

	test("项目标签不是新建目标", () => {
		expect(newSessionTargetFor(tab("p1", { type: "project" }))).toBeNull();
	});
});

describe("侧栏新建会话继承的目录与执行设备", () => {
	test("优先使用已提交的工作区上下文（远端会话的目录与设备在那里）", () => {
		expect(
			tabSessionDirectory({
				cwd: "/legacy/local",
				defaultDeviceId: "local",
				workspaceContext: { deviceId: "win-box", cwd: "C:\\repo" },
			}),
		).toEqual({ cwd: "C:\\repo", deviceId: "win-box", projectId: null });
	});

	test("没有工作区上下文时回退到 cwd 与 defaultDeviceId", () => {
		expect(tabSessionDirectory({ cwd: "/repo", defaultDeviceId: "win-box" })).toEqual({
			cwd: "/repo",
			deviceId: "win-box",
			projectId: null,
		});
	});

	test("设备和目录都缺省时回退到 local", () => {
		expect(tabSessionDirectory({ cwd: "/repo" })).toEqual({
			cwd: "/repo",
			deviceId: "local",
			projectId: null,
		});
	});

	test("继承可读的项目 ID，供项目作用域设备通过创建授权", () => {
		expect(
			tabSessionDirectory({
				cwd: "C:\\repo",
				defaultDeviceId: "win-box",
				navigationSummary: { projectId: "project-1" },
			}),
		).toEqual({ cwd: "C:\\repo", deviceId: "win-box", projectId: "project-1" });
	});

	test("没有目录时返回 null", () => {
		expect(
			tabSessionDirectory({ cwd: "  ", workspaceContext: { deviceId: "win-box" } }),
		).toBeNull();
		expect(tabSessionDirectory(null)).toBeNull();
	});
});
