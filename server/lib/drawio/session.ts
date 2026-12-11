/**
 * draw.io 画布会话：唯一事实源。
 *
 * 所有写入路径（agent 工具、HTTP 状态回传、版本恢复）都必须经过本模块，
 * 这样 revision 才能保持单调、乐观并发才有意义、持久化才有唯一出口。
 *
 * 设计约束（见 knowledge/agent/tools/drawio.md）：
 * - 会话保存在进程内 Map，按 narrator 分桶；磁盘只是持久层，不参与并发判定。
 * - 版本只在 agent 写入与手动 restore 时追加；用户连续手改不刷版本，靠
 *   编辑器自带撤销历史兜底。
 * - 落盘用「临时文件 + rename」的原子替换，坏文件只记日志不阻断启动。
 */

import { randomUUID } from "node:crypto";
import {
	DRAWIO_MAX_OPERATIONS,
	DRAWIO_MAX_XML_BYTES,
	DRAWIO_SELECTION_TTL_MS,
	type DrawioOperation,
	type DrawioSelection,
	type DrawioSessionState,
	type DrawioSessionSummary,
	type DrawioUpdatedBy,
	type DrawioVersionSummary,
	type DrawioWriteResult,
} from "../../../shared/drawio";
import { eventBus } from "../event-bus";
import { logger } from "../logger";
import {
	deleteSessionFile,
	flushStorePersistence,
	isSafeDrawioId,
	listSessionFiles,
	narratorDrawioDir,
	resetStoreForTests,
	type StoredSession,
	type StoredSessionFile,
	type StoredVersion,
	scheduleSessionWrite,
	writeSessionFileNow,
} from "./store";
import { appendVersion, createVersion, findVersion, toVersionSummary } from "./version";
import { applyOperationsToXml, countCells, diffCells, normalizeToMxfile } from "./xml";

/** 新建会话的来源，仅影响标题兜底与日志。 */
export type DrawioSessionSource = "agent" | "panel" | "import";

export interface CreateSessionOptions {
	title?: string;
	/** 初始 XML；省略或为空则得到空画布。 */
	xml?: string;
	source?: DrawioSessionSource;
}

/** 写入时通用的可选标注。 */
export interface DrawioWriteOptions {
	/** 版本摘要上的短标签，例如 "add 3 cells"。 */
	label?: string;
	/** 写入来源；默认 "agent"。 */
	author?: "agent" | "restore";
}

/** 进程内会话：持久化字段 + 版本列表。 */
type Session = StoredSession & { versions: StoredVersion[] };

const sessions = new Map<string, Map<string, Session>>();
/** 已经尝试过懒加载的 narrator；避免每次读都去 stat 目录。 */
const loadedNarrators = new Set<string>();
/** 进行中的懒加载，保证并发调用只读一次磁盘。 */
const loadingNarrators = new Map<string, Promise<void>>();

const DEFAULT_TITLE = "Diagram";

function bucket(narratorId: string): Map<string, Session> {
	let map = sessions.get(narratorId);
	if (!map) {
		map = new Map();
		sessions.set(narratorId, map);
	}
	return map;
}

function assertNarratorId(narratorId: string): string {
	if (!isSafeDrawioId(narratorId)) {
		throw new Error(`Invalid narratorId: "${String(narratorId)}" is not a safe identifier`);
	}
	return narratorId;
}

function assertSessionId(sessionId: string): string {
	if (!isSafeDrawioId(sessionId)) {
		throw new Error(`Invalid sessionId: "${String(sessionId)}" is not a safe identifier`);
	}
	return sessionId;
}

function newSessionId(): string {
	// 紧凑的 12 位十六进制：足够唯一，也满足 `[A-Za-z0-9_-]` 的路径安全约束。
	return randomUUID().replaceAll("-", "").slice(0, 12);
}

/** 选中信息在返回值里过一遍 TTL；过期的直接不返回。 */
function freshSelection(
	selection: DrawioSelection | undefined,
	now: number,
): DrawioSelection | undefined {
	if (!selection) return undefined;
	if (now - selection.at > DRAWIO_SELECTION_TTL_MS) return undefined;
	return { cellIds: [...selection.cellIds], at: selection.at };
}

function summarize(session: Session): DrawioSessionSummary {
	return {
		id: session.id,
		title: session.title,
		revision: session.revision,
		updatedAt: session.updatedAt,
		updatedBy: session.updatedBy,
		cellCount: countCells(session.xml),
		versionCount: session.versions.length,
	};
}

function toState(session: Session): DrawioSessionState {
	const summary = summarize(session);
	const selection = freshSelection(session.selection, Date.now());
	if (!selection) return { ...summary, xml: session.xml };
	return { ...summary, xml: session.xml, selection };
}

function snapshotFile(session: Session): StoredSessionFile {
	return {
		version: 1,
		session: {
			id: session.id,
			title: session.title,
			revision: session.revision,
			updatedAt: session.updatedAt,
			updatedBy: session.updatedBy,
			xml: session.xml,
			...(session.selection ? { selection: session.selection } : {}),
		},
		versions: session.versions,
	};
}

function persist(narratorId: string, session: Session): void {
	scheduleSessionWrite(narratorId, session.id, () => snapshotFile(session));
}

function findSession(narratorId: string, sessionId: string): Session | undefined {
	return sessions.get(narratorId)?.get(sessionId);
}

async function requireLoaded(narratorId: string): Promise<void> {
	if (loadedNarrators.has(narratorId)) return;
	await ensureSessionsLoaded(narratorId);
}

function normalizeTitle(
	title: string | undefined,
	source: DrawioSessionSource | undefined,
): string {
	const trimmed = typeof title === "string" ? title.trim() : "";
	if (trimmed !== "") return trimmed.slice(0, 200);
	if (source === "import") return "Imported diagram";
	return DEFAULT_TITLE;
}

function staleFailure(session: Session, baseRevision: number): DrawioWriteResult {
	// `user_edited` 是 `stale` 的一个更有信息量的特例：模型据此知道该重新 get
	// 而不是和另一个 agent 抢。
	const reason = session.updatedBy === "user" ? "user_edited" : "stale";
	return {
		ok: false,
		reason,
		revision: session.revision,
		updatedBy: session.updatedBy,
		error:
			reason === "user_edited"
				? `The user edited this diagram by hand; revision ${session.revision} replaced the content you based revision ${baseRevision} on. Call get again before writing.`
				: `baseRevision ${baseRevision} is stale; the current revision is ${session.revision}. Call get again before writing.`,
	};
}

/**
 * 面板状态回传的冲突。
 *
 * 面板自己就是「用户」，所以这里不需要区分是不是用户改的：它落后了就一律
 * `stale`，由面板丢弃本地这份并重载服务端版本。
 */
function staleUserStateFailure(session: Session, baseRevision: number): DrawioWriteResult {
	return {
		ok: false,
		reason: "stale",
		revision: session.revision,
		updatedBy: session.updatedBy,
		error: `baseRevision ${baseRevision} is stale; the current revision is ${session.revision}. Reload the server state before writing again.`,
	};
}

function invalidFailure(error: string, revision?: number): DrawioWriteResult {
	return { ok: false, reason: "invalid", error, ...(revision === undefined ? {} : { revision }) };
}

function notFoundFailure(sessionId: string): DrawioWriteResult {
	return { ok: false, reason: "not_found", error: `Draw.io session not found: ${sessionId}` };
}

/** 提交一次成功写入：更新会话、追加版本、落盘、广播。 */
function commit(
	narratorId: string,
	session: Session,
	next: { xml: string; updatedBy: DrawioUpdatedBy; changedCellIds: string[] },
	options: { appendVersion: boolean; label?: string },
): DrawioWriteResult {
	const previousXml = session.xml;
	session.xml = next.xml;
	session.revision += 1;
	session.updatedAt = Date.now();
	session.updatedBy = next.updatedBy;
	if (options.appendVersion) {
		const version = createVersion({
			revision: session.revision,
			author: next.updatedBy,
			xml: next.xml,
			previousXml,
			...(options.label ? { label: options.label } : {}),
		});
		session.versions = appendVersion(session.versions, version);
	}
	persist(narratorId, session);
	eventBus.emit({
		type: "drawio:session_changed",
		sessionId: session.id,
		narratorId,
		revision: session.revision,
		updatedBy: next.updatedBy,
		...(next.changedCellIds.length > 0 ? { changedCellIds: next.changedCellIds } : {}),
	});
	return {
		ok: true,
		revision: session.revision,
		changedCellIds: next.changedCellIds,
		cellCount: countCells(session.xml),
	};
}

// ---------------------------------------------------------------------------
// 公开 API
// ---------------------------------------------------------------------------

/**
 * 新建会话。
 *
 * XML 会先经过 `normalizeToMxfile`；不合法或超限时抛错（这是调用方的输入
 * 问题，不是运行时故障）。
 */
export async function createSession(
	narratorId: string,
	options?: CreateSessionOptions,
): Promise<DrawioSessionSummary> {
	assertNarratorId(narratorId);
	await requireLoaded(narratorId);
	const normalized = normalizeToMxfile(options?.xml ?? "", { emptyFallback: true });
	if (normalized.ok === false) throw new Error(normalized.error);
	const sessionId = newSessionId();
	const now = Date.now();
	const session: Session = {
		id: sessionId,
		title: normalizeTitle(options?.title, options?.source),
		revision: 1,
		updatedAt: now,
		updatedBy: "agent",
		xml: normalized.xml,
		versions: [],
	};
	session.versions = appendVersion(
		[],
		createVersion({
			revision: 1,
			author: "agent",
			xml: normalized.xml,
			label: options?.source === "import" ? "import" : "create",
			at: now,
		}),
	);
	bucket(narratorId).set(sessionId, session);
	persist(narratorId, session);
	eventBus.emit({
		type: "drawio:session_created",
		sessionId,
		narratorId,
		title: session.title,
	});
	return summarize(session);
}

/** 列出该 narrator 的会话摘要，按 updatedAt 降序。 */
export async function listSessions(narratorId: string): Promise<DrawioSessionSummary[]> {
	assertNarratorId(narratorId);
	await requireLoaded(narratorId);
	const map = sessions.get(narratorId);
	if (!map) return [];
	return [...map.values()]
		.sort((left, right) => right.updatedAt - left.updatedAt)
		.map((session) => summarize(session));
}

/** 完整状态；会话不存在时返回 undefined。 */
export async function getSessionState(
	narratorId: string,
	sessionId: string,
): Promise<DrawioSessionState | undefined> {
	assertNarratorId(narratorId);
	assertSessionId(sessionId);
	await requireLoaded(narratorId);
	const session = findSession(narratorId, sessionId);
	return session ? toState(session) : undefined;
}

/**
 * 以单元格级操作写入。
 *
 * 失败语义：
 * - `baseRevision` 与当前 revision 不一致 → `stale`；
 * - 当前 revision 由用户手改产生且 `baseRevision` 不是它 → `user_edited`；
 * - XML/操作不合法 → `invalid`（带可操作 error）。
 *
 * 成功时追加一个版本快照，并广播 `drawio_session_changed`。
 */
export async function applyOperations(
	narratorId: string,
	sessionId: string,
	input: { baseRevision: number; operations: readonly DrawioOperation[] } & DrawioWriteOptions,
): Promise<DrawioWriteResult> {
	assertNarratorId(narratorId);
	assertSessionId(sessionId);
	await requireLoaded(narratorId);
	const session = findSession(narratorId, sessionId);
	if (!session) return notFoundFailure(sessionId);
	if (input.baseRevision !== session.revision) return staleFailure(session, input.baseRevision);
	const operations = input.operations;
	if (!Array.isArray(operations)) {
		return invalidFailure("operations must be an array", session.revision);
	}
	if (operations.length === 0) {
		return invalidFailure("operations must contain at least one command", session.revision);
	}
	if (operations.length > DRAWIO_MAX_OPERATIONS) {
		return invalidFailure(
			`Too many operations (${operations.length}); at most ${DRAWIO_MAX_OPERATIONS} are accepted per call.`,
			session.revision,
		);
	}
	const applied = applyOperationsToXml(session.xml, operations);
	if (applied.ok === false) {
		return invalidFailure(applied.error, session.revision);
	}
	return commit(
		narratorId,
		session,
		{ xml: applied.xml, updatedBy: "agent", changedCellIds: applied.changedCellIds },
		{
			appendVersion: true,
			...(input.label ? { label: input.label } : {}),
		},
	);
}

/** 整份文档替换。并发语义与 `applyOperations` 一致。 */
export async function replaceXml(
	narratorId: string,
	sessionId: string,
	input: { baseRevision: number; xml: string } & DrawioWriteOptions,
): Promise<DrawioWriteResult> {
	assertNarratorId(narratorId);
	assertSessionId(sessionId);
	await requireLoaded(narratorId);
	const session = findSession(narratorId, sessionId);
	if (!session) return notFoundFailure(sessionId);
	if (input.baseRevision !== session.revision) return staleFailure(session, input.baseRevision);
	if (typeof input.xml !== "string") {
		return invalidFailure("xml must be a string", session.revision);
	}
	if (Buffer.byteLength(input.xml, "utf8") > DRAWIO_MAX_XML_BYTES) {
		return invalidFailure(
			`The diagram XML is ${Buffer.byteLength(input.xml, "utf8")} bytes; the limit is ${DRAWIO_MAX_XML_BYTES} bytes. Nothing was written.`,
			session.revision,
		);
	}
	const normalized = normalizeToMxfile(input.xml, { emptyFallback: true });
	if (normalized.ok === false) return invalidFailure(normalized.error, session.revision);
	const diff = diffCells(session.xml, normalized.xml);
	const changed = [...diff.added, ...diff.updated, ...diff.removed];
	return commit(
		narratorId,
		session,
		{ xml: normalized.xml, updatedBy: input.author ?? "agent", changedCellIds: changed },
		{
			appendVersion: true,
			...(input.label ? { label: input.label } : {}),
		},
	);
}

/**
 * 面板回传的用户编辑。
 *
 * `baseRevision` 必须等于当前 revision 才接受；否则返回 `stale`（面板应当放弃
 * 自己这份并重载服务端版本）。用户写入不追加版本，也不带 `changedCellIds`。
 */
export async function setUserState(
	narratorId: string,
	sessionId: string,
	input: { baseRevision: number; xml: string; selection?: DrawioSelection },
): Promise<DrawioWriteResult> {
	assertNarratorId(narratorId);
	assertSessionId(sessionId);
	await requireLoaded(narratorId);
	const session = findSession(narratorId, sessionId);
	if (!session) return notFoundFailure(sessionId);
	if (input.baseRevision !== session.revision) {
		return staleUserStateFailure(session, input.baseRevision);
	}
	if (typeof input.xml !== "string") {
		return invalidFailure("xml must be a string", session.revision);
	}
	if (Buffer.byteLength(input.xml, "utf8") > DRAWIO_MAX_XML_BYTES) {
		return invalidFailure(
			`The diagram XML is ${Buffer.byteLength(input.xml, "utf8")} bytes; the limit is ${DRAWIO_MAX_XML_BYTES} bytes. Nothing was written.`,
			session.revision,
		);
	}
	const normalized = normalizeToMxfile(input.xml, { emptyFallback: true });
	if (normalized.ok === false) return invalidFailure(normalized.error, session.revision);
	const selection = input.selection;
	const nextSelection: DrawioSelection | undefined =
		selection && Array.isArray(selection.cellIds)
			? {
					cellIds: selection.cellIds.filter((id): id is string => typeof id === "string"),
					at: Number.isFinite(selection.at) ? selection.at : Date.now(),
				}
			: session.selection;
	const result = commit(
		narratorId,
		session,
		{ xml: normalized.xml, updatedBy: "user", changedCellIds: [] },
		{ appendVersion: false },
	);
	if (nextSelection) session.selection = nextSelection;
	persist(narratorId, session);
	return result;
}

/**
 * 记录面板选中。best-effort：会话不存在时返回 false，不抛错、不改 revision。
 */
export async function setSelection(
	narratorId: string,
	sessionId: string,
	cellIds: readonly string[],
): Promise<boolean> {
	if (!isSafeDrawioId(narratorId) || !isSafeDrawioId(sessionId)) return false;
	try {
		await requireLoaded(narratorId);
	} catch (error) {
		logger.warn("Failed to load draw.io sessions while recording a selection", {
			narratorId,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
	const session = findSession(narratorId, sessionId);
	if (!session) return false;
	const ids = Array.isArray(cellIds)
		? cellIds.filter((id): id is string => typeof id === "string")
		: [];
	session.selection = { cellIds: ids, at: Date.now() };
	persist(narratorId, session);
	return true;
}

/** 版本摘要列表（新→旧）；会话不存在时返回 undefined。 */
export async function listVersions(
	narratorId: string,
	sessionId: string,
): Promise<DrawioVersionSummary[] | undefined> {
	assertNarratorId(narratorId);
	assertSessionId(sessionId);
	await requireLoaded(narratorId);
	const session = findSession(narratorId, sessionId);
	if (!session) return undefined;
	return session.versions.map((version) => toVersionSummary(version));
}

/**
 * 恢复到指定版本。
 *
 * 恢复本身产生**新** revision（历史只追加），因此并发语义是：只要版本存在就
 * 接受，`baseRevision` 不参与判定——用户明确要求回到旧版，覆盖当前内容正是
 * 目的。返回值里 `changedCellIds` 覆盖全部差异 cell。
 */
export async function restoreVersion(
	narratorId: string,
	sessionId: string,
	versionId: string,
): Promise<DrawioWriteResult> {
	assertNarratorId(narratorId);
	assertSessionId(sessionId);
	await requireLoaded(narratorId);
	const session = findSession(narratorId, sessionId);
	if (!session) return notFoundFailure(sessionId);
	const version = findVersion(session.versions, versionId);
	if (!version) {
		return invalidFailure(`Version not found: ${versionId}`, session.revision);
	}
	// Preserve unversioned hand edits (e.g. from setUserState) before overwriting
	// session.xml so restoring never erases the user's latest work from history.
	if (!session.versions.some((entry) => entry.revision === session.revision)) {
		const latestVersionXml = session.versions[0]?.xml;
		const backup = createVersion({
			revision: session.revision,
			author: session.updatedBy,
			xml: session.xml,
			previousXml: latestVersionXml,
			label: "before restore",
		});
		session.versions = appendVersion(session.versions, backup);
	}
	const diff = diffCells(session.xml, version.xml);
	const changed = [...diff.added, ...diff.updated, ...diff.removed];
	return commit(
		narratorId,
		session,
		{ xml: version.xml, updatedBy: "restore", changedCellIds: changed },
		{ appendVersion: true, label: `restore ${versionId}` },
	);
}

/** 关闭会话（删除内存与磁盘文件）。不存在时返回 false。 */
export async function closeSession(narratorId: string, sessionId: string): Promise<boolean> {
	assertNarratorId(narratorId);
	assertSessionId(sessionId);
	await requireLoaded(narratorId);
	const map = sessions.get(narratorId);
	const existing = map?.get(sessionId);
	if (!existing || !map) return false;
	map.delete(sessionId);
	if (map.size === 0) sessions.delete(narratorId);
	await deleteSessionFile(narratorId, sessionId);
	eventBus.emit({ type: "drawio:session_closed", sessionId, narratorId });
	return true;
}

/** 会话数量，供 WS 徽标广播使用。 */
export async function countSessions(narratorId: string): Promise<number> {
	if (!isSafeDrawioId(narratorId)) return 0;
	await requireLoaded(narratorId);
	return sessions.get(narratorId)?.size ?? 0;
}

/** 按需从磁盘懒加载该 narrator 的会话；重复调用是幂等的。 */
export async function ensureSessionsLoaded(narratorId: string): Promise<void> {
	assertNarratorId(narratorId);
	if (loadedNarrators.has(narratorId)) return;
	const inFlight = loadingNarrators.get(narratorId);
	if (inFlight) return inFlight;
	const task = (async () => {
		const map = bucket(narratorId);
		try {
			const files = await listSessionFiles(narratorId);
			for (const file of files) {
				if (map.has(file.session.id)) continue;
				map.set(file.session.id, { ...file.session, versions: file.versions });
			}
		} catch (error) {
			// 目录读不到只是「这台机器上还没有画布」，绝不是启动失败。
			logger.warn("Failed to load draw.io sessions from disk", {
				narratorId,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			loadedNarrators.add(narratorId);
			loadingNarrators.delete(narratorId);
		}
	})();
	loadingNarrators.set(narratorId, task);
	return task;
}

/** 等待所有待落盘写入完成（测试与优雅关闭用）。 */
export async function flushPersistence(): Promise<void> {
	await flushStorePersistence();
}

/** 丢弃全部内存状态并取消待落盘任务（测试用）。 */
export function resetSessionsForTests(): void {
	sessions.clear();
	loadedNarrators.clear();
	loadingNarrators.clear();
	resetStoreForTests();
}

/** 供测试与诊断：把当前内存里的会话立刻写盘，返回文件路径。 */
export async function persistNowForTests(narratorId: string, sessionId: string): Promise<string> {
	assertNarratorId(narratorId);
	assertSessionId(sessionId);
	const session = findSession(narratorId, sessionId);
	if (!session) throw new Error(`Draw.io session not found: ${sessionId}`);
	const result = await writeSessionFileNow(narratorId, sessionId, snapshotFile(session));
	if (result.ok === false) throw new Error(result.error);
	return `${narratorDrawioDir(narratorId)}/${sessionId}.json`;
}
