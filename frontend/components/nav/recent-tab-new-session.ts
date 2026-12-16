/**
 * 侧栏右键「新建会话」的目标。
 *
 * 会话与子代理有自己的工作目录，新建时沿用它预填；文件夹只是一个分组，没有目录，
 * 目标就是「建完把新会话放进去」。
 */
import type { RecentTab } from "../../hooks/useRecentTabs";
import { LOCAL_DEVICE } from "../common/device-directory-options";

export type NewSessionTarget = { narratorId: string } | { folderId: string };

export function newSessionTargetFor(tab: RecentTab): NewSessionTarget | null {
	if (tab.type === "narrator" || tab.type === "subagent") return { narratorId: tab.id };
	if (tab.type === "folder") return { folderId: tab.id };
	return null;
}

export interface TabSessionDirectory {
	cwd: string;
	deviceId: string;
	/** The source session's effective project, when the caller may read it. */
	projectId: string | null;
}

/**
 * The directory and execution device a tab's narrator currently uses.
 *
 * The committed workspace context is authoritative for a remote session (legacy
 * rows kept a local path in `cwd`), so it comes first; the plain columns are the
 * fallback. A tab without a directory cannot seed the create dialog.
 */
export function tabSessionDirectory(narrator: unknown): TabSessionDirectory | null {
	if (!narrator || typeof narrator !== "object") return null;
	const row = narrator as {
		cwd?: unknown;
		defaultDeviceId?: unknown;
		workspaceContext?: { cwd?: unknown; deviceId?: unknown } | null;
		navigationSummary?: { projectId?: unknown } | null;
	};
	const context =
		row.workspaceContext && typeof row.workspaceContext === "object" ? row.workspaceContext : null;
	const cwd =
		typeof context?.cwd === "string" && context.cwd.trim()
			? context.cwd
			: typeof row.cwd === "string" && row.cwd.trim()
				? row.cwd
				: null;
	if (!cwd) return null;
	const deviceId =
		(typeof context?.deviceId === "string" && context.deviceId.trim()) ||
		(typeof row.defaultDeviceId === "string" && row.defaultDeviceId.trim()) ||
		LOCAL_DEVICE;
	const projectId =
		typeof row.navigationSummary?.projectId === "string" && row.navigationSummary.projectId.trim()
			? row.navigationSummary.projectId
			: null;
	return { cwd, deviceId, projectId };
}
