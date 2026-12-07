/**
 * draw.io 会话的磁盘持久层。
 *
 * 一个会话一个文件：`<narrafork-home>/drawio/<narratorId>/<sessionId>.json`。
 *
 * 三条硬约束：
 * - narratorId / sessionId 只允许 `[A-Za-z0-9_-]`，杜绝路径穿越；
 * - 写入用「同目录临时文件 + rename」原子替换，绝不让半截 JSON 落盘；
 * - 连续写入去抖合并，`flushPersistence()` 可强制落盘（测试与优雅关闭用）。
 *
 * 磁盘只是持久层：读取失败（坏 JSON、schema 不符）只记一条 warn 并跳过，
 * 不阻断任何写入路径。
 */

import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	DRAWIO_MAX_SESSION_FILE_BYTES,
	type DrawioSelection,
	type DrawioUpdatedBy,
} from "../../../shared/drawio";
import { logger } from "../logger";
import { getNarraforkPath } from "../narrafork-home";

/** 一个历史版本快照（含整份 XML）。 */
export interface StoredVersion {
	id: string;
	revision: number;
	at: number;
	author: DrawioUpdatedBy;
	label?: string;
	xml: string;
	/** 相对上一版新增/改动/删除的 cell 数。 */
	added: number;
	updated: number;
	removed: number;
}

/** 会话本体。 */
export interface StoredSession {
	id: string;
	title: string;
	revision: number;
	updatedAt: number;
	updatedBy: DrawioUpdatedBy;
	xml: string;
	selection?: DrawioSelection;
}

/** 磁盘文件形状。 */
export interface StoredSessionFile {
	version: 1;
	session: StoredSession;
	/** 新→旧。 */
	versions: StoredVersion[];
}

/** 写入去抖窗口：连续写入合并成一次 rename。 */
const WRITE_DEBOUNCE_MS = 300;

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** id 是否可用于拼路径。 */
export function isSafeDrawioId(value: unknown): value is string {
	return typeof value === "string" && SAFE_ID_PATTERN.test(value);
}

function assertSafeId(value: unknown, label: string): string {
	if (!isSafeDrawioId(value)) {
		throw new Error(`Invalid ${label}: "${String(value)}" is not a safe identifier`);
	}
	return value;
}

/** 根目录；每次调用都重新解析，测试可切换 NARRAFORK_HOME。 */
export function drawioRoot(): string {
	return getNarraforkPath("drawio");
}

/** 某个 narrator 的会话目录。 */
export function narratorDrawioDir(narratorId: string): string {
	return join(drawioRoot(), assertSafeId(narratorId, "narratorId"));
}

/** 单个会话文件路径。 */
export function sessionFilePath(narratorId: string, sessionId: string): string {
	return join(narratorDrawioDir(narratorId), `${assertSafeId(sessionId, "sessionId")}.json`);
}

// ---------------------------------------------------------------------------
// schema 校验
// ---------------------------------------------------------------------------

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isUpdatedBy(value: unknown): value is DrawioUpdatedBy {
	return value === "agent" || value === "user" || value === "restore";
}

function parseSelection(raw: unknown): DrawioSelection | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const candidate = raw as { cellIds?: unknown; at?: unknown };
	if (!Array.isArray(candidate.cellIds)) return undefined;
	if (!isFiniteNumber(candidate.at)) return undefined;
	const cellIds = candidate.cellIds.filter((id): id is string => typeof id === "string");
	return { cellIds, at: candidate.at };
}

function parseSession(raw: unknown): StoredSession | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const candidate = raw as Record<string, unknown>;
	if (typeof candidate.id !== "string" || candidate.id === "") return undefined;
	if (typeof candidate.title !== "string") return undefined;
	if (!isFiniteNumber(candidate.revision) || candidate.revision < 1) return undefined;
	if (!isFiniteNumber(candidate.updatedAt)) return undefined;
	if (!isUpdatedBy(candidate.updatedBy)) return undefined;
	if (typeof candidate.xml !== "string" || candidate.xml === "") return undefined;
	const session: StoredSession = {
		id: candidate.id,
		title: candidate.title,
		revision: Math.floor(candidate.revision),
		updatedAt: candidate.updatedAt,
		updatedBy: candidate.updatedBy,
		xml: candidate.xml,
	};
	const selection = parseSelection(candidate.selection);
	if (selection) session.selection = selection;
	return session;
}

function parseVersion(raw: unknown): StoredVersion | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const candidate = raw as Record<string, unknown>;
	if (typeof candidate.id !== "string" || candidate.id === "") return undefined;
	if (!isFiniteNumber(candidate.revision) || candidate.revision < 1) return undefined;
	if (!isFiniteNumber(candidate.at)) return undefined;
	if (!isUpdatedBy(candidate.author)) return undefined;
	if (typeof candidate.xml !== "string" || candidate.xml === "") return undefined;
	const version: StoredVersion = {
		id: candidate.id,
		revision: Math.floor(candidate.revision),
		at: candidate.at,
		author: candidate.author,
		xml: candidate.xml,
		added: isFiniteNumber(candidate.added) ? Math.max(0, Math.floor(candidate.added)) : 0,
		updated: isFiniteNumber(candidate.updated) ? Math.max(0, Math.floor(candidate.updated)) : 0,
		removed: isFiniteNumber(candidate.removed) ? Math.max(0, Math.floor(candidate.removed)) : 0,
	};
	if (typeof candidate.label === "string" && candidate.label !== "")
		version.label = candidate.label;
	return version;
}

/** 把任意 JSON 解析结果收成 `StoredSessionFile`；不符则返回 undefined。 */
export function parseSessionFile(raw: unknown): StoredSessionFile | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const candidate = raw as Record<string, unknown>;
	if (candidate.version !== 1) return undefined;
	const session = parseSession(candidate.session);
	if (!session) return undefined;
	const versions: StoredVersion[] = [];
	if (Array.isArray(candidate.versions)) {
		for (const entry of candidate.versions) {
			const version = parseVersion(entry);
			if (version) versions.push(version);
		}
	}
	return { version: 1, session, versions };
}

// ---------------------------------------------------------------------------
// 序列化与体积控制
// ---------------------------------------------------------------------------

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/**
 * 序列化并保证不超过文件上限。
 *
 * 超限时从最旧版本开始丢弃快照重试；当前状态（session）永远不丢——宁可少存
 * 历史，不能让用户看不到自己刚画的东西。仍超限则报错，由调用方拒绝这次写入。
 */
export function fitSessionFile(
	data: StoredSessionFile,
): { ok: true; json: string; droppedVersions: number } | { ok: false; error: string } {
	let versions = data.versions;
	let dropped = 0;
	while (true) {
		const json = JSON.stringify({ version: 1, session: data.session, versions });
		const bytes = byteLength(json);
		if (bytes <= DRAWIO_MAX_SESSION_FILE_BYTES) {
			return { ok: true, json, droppedVersions: dropped };
		}
		if (versions.length === 0) {
			return {
				ok: false,
				error:
					`The diagram session is ${bytes} bytes on disk, above the ` +
					`${DRAWIO_MAX_SESSION_FILE_BYTES}-byte per-session limit. ` +
					"Shorten the diagram (fewer cells or shorter labels) before writing again.",
			};
		}
		versions = versions.slice(0, -1);
		dropped += 1;
	}
}

// ---------------------------------------------------------------------------
// 读取
// ---------------------------------------------------------------------------

/** 读一个会话文件；不存在返回 undefined，坏文件 warn 后返回 undefined。 */
export async function readSessionFile(
	narratorId: string,
	sessionId: string,
): Promise<StoredSessionFile | undefined> {
	let raw: string;
	try {
		raw = await readFile(sessionFilePath(narratorId, sessionId), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
			logger.warn("Failed to read draw.io session file", {
				narratorId,
				sessionId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return undefined;
	}
	try {
		const parsed = parseSessionFile(JSON.parse(raw));
		if (!parsed) {
			logger.warn("Ignoring a draw.io session file with an unexpected shape", {
				narratorId,
				sessionId,
			});
			return undefined;
		}
		if (parsed.session.id !== sessionId) {
			logger.warn("Ignoring a draw.io session file whose id does not match its name", {
				narratorId,
				sessionId,
				storedId: parsed.session.id,
			});
			return undefined;
		}
		return parsed;
	} catch (error) {
		logger.warn("Ignoring a corrupted draw.io session file", {
			narratorId,
			sessionId,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/** 读某个 narrator 的全部会话文件；坏文件跳过，目录不存在返回空数组。 */
export async function listSessionFiles(narratorId: string): Promise<StoredSessionFile[]> {
	const dir = narratorDrawioDir(narratorId);
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
			logger.warn("Failed to list draw.io session directory", {
				narratorId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return [];
	}
	const files: StoredSessionFile[] = [];
	for (const entry of entries) {
		if (!entry.endsWith(".json")) continue;
		const sessionId = entry.slice(0, -".json".length);
		if (!isSafeDrawioId(sessionId)) continue;
		const parsed = await readSessionFile(narratorId, sessionId);
		if (parsed) files.push(parsed);
	}
	return files;
}

// ---------------------------------------------------------------------------
// 写入
// ---------------------------------------------------------------------------

type Snapshot = () => StoredSessionFile;

interface PendingWrite {
	timer: ReturnType<typeof setTimeout>;
	snapshot: Snapshot;
}

const pendingWrites = new Map<string, PendingWrite>();
const inFlightWrites = new Set<Promise<void>>();
let tmpCounter = 0;

function writeKey(narratorId: string, sessionId: string): string {
	return `${narratorId}/${sessionId}`;
}

/**
 * 真正落盘：序列化 → 裁剪 → 临时文件 → rename。
 *
 * 返回丢弃的版本数，便于调用方同步内存里的版本列表。
 */
export async function writeSessionFileNow(
	narratorId: string,
	sessionId: string,
	snapshot: StoredSessionFile,
): Promise<{ ok: true; droppedVersions: number } | { ok: false; error: string }> {
	const fitted = fitSessionFile(snapshot);
	if (fitted.ok === false) return { ok: false, error: fitted.error };
	const dir = narratorDrawioDir(narratorId);
	const target = sessionFilePath(narratorId, sessionId);
	tmpCounter += 1;
	const temporary = `${target}.${process.pid}.${tmpCounter}.tmp`;
	await mkdir(dir, { recursive: true });
	try {
		await writeFile(temporary, fitted.json, { encoding: "utf8", mode: 0o600 });
		await rename(temporary, target);
	} catch (error) {
		await unlink(temporary).catch(() => {});
		throw error;
	}
	return { ok: true, droppedVersions: fitted.droppedVersions };
}

/** 安排一次去抖写入；同一会话的连续调用只保留最后一次快照。 */
export function scheduleSessionWrite(
	narratorId: string,
	sessionId: string,
	snapshot: Snapshot,
): void {
	const key = writeKey(narratorId, sessionId);
	const existing = pendingWrites.get(key);
	if (existing) clearTimeout(existing.timer);
	const timer = setTimeout(() => {
		pendingWrites.delete(key);
		const task = runWrite(narratorId, sessionId, snapshot);
		inFlightWrites.add(task);
		void task.finally(() => inFlightWrites.delete(task));
	}, WRITE_DEBOUNCE_MS);
	timer.unref?.();
	pendingWrites.set(key, { timer, snapshot });
}

async function runWrite(narratorId: string, sessionId: string, snapshot: Snapshot): Promise<void> {
	try {
		const result = await writeSessionFileNow(narratorId, sessionId, snapshot());
		if (result.ok === false) {
			logger.warn("draw.io session exceeds the per-file limit and was not written", {
				narratorId,
				sessionId,
				error: result.error,
			});
		}
	} catch (error) {
		logger.warn("Failed to write draw.io session file", {
			narratorId,
			sessionId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** 删除会话文件；不存在不算错误。 */
export async function deleteSessionFile(narratorId: string, sessionId: string): Promise<void> {
	const key = writeKey(narratorId, sessionId);
	const pending = pendingWrites.get(key);
	if (pending) {
		clearTimeout(pending.timer);
		pendingWrites.delete(key);
	}
	try {
		await unlink(sessionFilePath(narratorId, sessionId));
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
			logger.warn("Failed to delete draw.io session file", {
				narratorId,
				sessionId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

/** 等待所有待落盘写入完成。 */
export async function flushStorePersistence(): Promise<void> {
	const pending = [...pendingWrites.entries()];
	pendingWrites.clear();
	const tasks: Promise<void>[] = [];
	for (const [key, write] of pending) {
		clearTimeout(write.timer);
		const separator = key.indexOf("/");
		const narratorId = key.slice(0, separator);
		const sessionId = key.slice(separator + 1);
		const task = runWrite(narratorId, sessionId, write.snapshot);
		tasks.push(task);
	}
	for (const task of tasks) inFlightWrites.add(task);
	for (const task of tasks) void task.finally(() => inFlightWrites.delete(task));
	await Promise.all([...tasks, ...inFlightWrites]);
}

/** 丢弃全部待落盘任务且不写入（测试隔离用）。 */
export function resetStoreForTests(): void {
	for (const write of pendingWrites.values()) clearTimeout(write.timer);
	pendingWrites.clear();
	inFlightWrites.clear();
}
