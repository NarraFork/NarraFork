/**
 * draw.io 画布面板的 HTTP 客户端。
 *
 * 契约来自 `shared/drawio.ts`（已冻结），这里只负责把它落到 8 个端点上，并把
 * 两种**需要分支处理**的失败做成可判别结果，而不是抛出一个字符串：
 *
 * - `409`（`POST …/:sid/state`）：画布已被 AI 或另一窗口改过。面板必须放弃本地
 *   这一份并重载服务端 XML，所以调用方需要拿到冲突双方的 revision 与作者。
 * - `413`（XML 超过字节上限）：面板要提示「画布太大」，而不是一个通用错误。
 *
 * 其余失败（401/404/500）仍抛 `ApiError`：它们没有可分支的语义，面板统一显示
 * 错误态即可。
 *
 * 路径统一走 `request()`，由它负责挂载前缀（`apiUrl`）、Bearer 令牌与错误体解析。
 * 注意 `shared/drawio.ts` 的端点不在 `/narrators` 之外另起一套路由，全部挂在
 * narrator 之下，因此 `narratorId` 是所有函数的第一个实参。
 */

import type {
	DrawioCreateSessionRequest,
	DrawioSessionState,
	DrawioSessionSummary,
	DrawioStateUpdateRequest,
	DrawioStateUpdateResponse,
	DrawioUpdatedBy,
	DrawioVersionListResponse,
	DrawioVersionSummary,
} from "@shared/drawio";
import { ApiError, request } from "./client";

const enc = encodeURIComponent;

/** 单个 narrator 的会话集合；`…/:sid` 之下的一切都从这里派生。 */
function sessionsBase(narratorId: string): string {
	return `/narrators/${enc(narratorId)}/drawio-sessions`;
}

function sessionBase(narratorId: string, sessionId: string): string {
	return `${sessionsBase(narratorId)}/${enc(sessionId)}`;
}

/**
 * `POST …/:sid/state` 的结果。
 *
 * 409 不是异常，而是一种**正常的并发结局**：另一处（agent 工具、另一窗口）先写了。
 * 把它做成可判别联合，是为了让同步逻辑用 `if (result.conflict)` 分支，而不是在
 * `catch` 里比对状态码字符串——后者在重构时会静默失效。
 */
export type DrawioStateUpdateResult =
	| { conflict: false; revision: number; changedCellIds: string[] }
	| { conflict: true; revision: number; updatedBy: DrawioUpdatedBy };

/**
 * `POST …/:sid/state`（面板回传用户编辑）。
 *
 * 200 → 新 revision 与本次带来的改动 cell（面板自身据此重置高亮）。
 * 409 → 冲突：`revision` 是服务端当前值，`updatedBy` 说清是谁先写的。
 *
 * 413 单独转成 `ApiError`（status 保持 413），面板据 `status` 提示超限；其余错误
 * 原样抛出。
 */
export async function updateDrawioState(
	narratorId: string,
	sessionId: string,
	body: DrawioStateUpdateRequest,
	signal?: AbortSignal,
): Promise<DrawioStateUpdateResult> {
	try {
		const response = await request<DrawioStateUpdateResponse>(
			`${sessionBase(narratorId, sessionId)}/state`,
			{ method: "POST", body: JSON.stringify(body), ...(signal ? { signal } : {}) },
		);
		return {
			conflict: false,
			revision: response.revision,
			changedCellIds: response.changedCellIds ?? [],
		};
	} catch (error) {
		if (error instanceof ApiError && error.status === 409) {
			const data = error.data ?? {};
			const revision = typeof data.revision === "number" ? data.revision : 0;
			const updatedBy = data.updatedBy;
			return {
				conflict: true,
				revision,
				updatedBy:
					updatedBy === "agent" || updatedBy === "user" || updatedBy === "restore"
						? updatedBy
						: // 服务端没说是谁写的：按 `agent` 处理是保守的——面板会重载服务端 XML
							// 并显示「已被更新」提示，而不会误把它当成自己刚发出去的那一份。
							"agent",
			};
		}
		throw error;
	}
}

/**
 * `POST …/:sid/versions/:versionId/restore` 的结果。
 *
 * 恢复本身永远产生新 revision（历史只追加），所以这里没有 409 语义；失败只有
 * `not_found`（版本或会话不在了），按普通错误抛出。
 */
export type DrawioRestoreResult = { revision: number; changedCellIds: string[] };

/**
 * 摘要列表的两种合法响应形状。
 *
 * `shared/drawio.ts` 冻结了会话与版本的类型，但没有为列表端点定一个包装对象，
 * 所以这里两个都接受：新路由大概率回 `{ sessions }`，而裸数组与
 * `GET …/:sid/versions` 之外的既有列表端点风格一致。不猜一个然后依赖服务端
 * 恰好同意——那会把一处规格空白变成运行期 `undefined.map`。
 */
function readSessionList(value: unknown): DrawioSessionSummary[] {
	if (Array.isArray(value)) return value as DrawioSessionSummary[];
	if (value && typeof value === "object") {
		const sessions = (value as { sessions?: unknown }).sessions;
		if (Array.isArray(sessions)) return sessions as DrawioSessionSummary[];
	}
	return [];
}

export const drawioApi = {
	/** 摘要列表，按更新时间降序。 */
	listDrawioSessions: async (narratorId: string, signal?: AbortSignal) =>
		readSessionList(
			await request<unknown>(sessionsBase(narratorId), { ...(signal ? { signal } : {}) }),
		),

	/**
	 * 新建会话。省略 `xml` 时服务端用 `DRAWIO_EMPTY_XML`，面板的「新建画布」正是
	 * 这种用法。
	 */
	createDrawioSession: (narratorId: string, body: DrawioCreateSessionRequest = {}) =>
		request<DrawioSessionSummary>(sessionsBase(narratorId), {
			method: "POST",
			body: JSON.stringify(body),
		}),

	/** 完整状态：摘要 + 当前 XML + 面板选中。 */
	getDrawioSession: (narratorId: string, sessionId: string, signal?: AbortSignal) =>
		request<DrawioSessionState>(sessionBase(narratorId, sessionId), {
			...(signal ? { signal } : {}),
		}),

	updateDrawioState,

	/**
	 * 选中回传。best-effort：调用方（面板）对失败静默——它不参与并发校验，丢了
	 * 只是让 agent 少一条提示。这里仍返回 promise，方便调用方 `catch` 后忽略。
	 */
	updateDrawioSelection: (narratorId: string, sessionId: string, cellIds: readonly string[]) =>
		request<{ ok: true }>(`${sessionBase(narratorId, sessionId)}/selection`, {
			method: "PATCH",
			body: JSON.stringify({ cellIds }),
		}),

	/** 历史版本摘要（新→旧）；快照本身不随列表返回。 */
	listDrawioVersions: (narratorId: string, sessionId: string, signal?: AbortSignal) =>
		request<DrawioVersionListResponse>(`${sessionBase(narratorId, sessionId)}/versions`, {
			...(signal ? { signal } : {}),
		}),

	/**
	 * 恢复到指定版本。
	 *
	 * 服务端返回 `DrawioWriteSuccess` 形状（`ok/revision/changedCellIds/cellCount`）；
	 * 这里只暴露面板需要的两项，避免调用方依赖 `cellCount` 这种展示无关字段。
	 */
	restoreDrawioVersion: async (
		narratorId: string,
		sessionId: string,
		versionId: string,
	): Promise<DrawioRestoreResult> => {
		const response = await request<DrawioVersionSummary & { changedCellIds?: string[] }>(
			`${sessionBase(narratorId, sessionId)}/versions/${enc(versionId)}/restore`,
			{ method: "POST" },
		);
		return {
			revision: response.revision,
			changedCellIds: response.changedCellIds ?? [],
		};
	},

	/** 关闭会话（删除内存与磁盘文件）。 */
	closeDrawioSession: (narratorId: string, sessionId: string) =>
		request<{ ok: true }>(sessionBase(narratorId, sessionId), { method: "DELETE" }),
};
