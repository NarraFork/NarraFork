/**
 * 数据可移植性：导出 / 导入预览 / 导入 / 清空。
 *
 * 性能取向：导出在子进程里把固定的几张表复制成 SQLite 快照，导入用 `ATTACH` + 纯 SQL 合并
 * （`INSERT OR IGNORE ... SELECT`、行值 `UPDATE`），全程不把表数据搬进 JS 再逐行写回——
 * 请求历史与消息表可能有数十万行，SQLite 引擎内部完成合并比 JSON 往返快几个数量级。
 *
 * ZIP 内容：snapshot.db（原生快照）、providers.json（配置，非表）、manifest.json。
 * 会话冲突：预览阶段用 ATTACH 联查检出重复 id，由调用方决定覆盖或跳过。
 * 覆盖时保留会话行、用导入行更新列（messages.narrator_id 为 NOT NULL，删行会失败）。
 * 清空：分项（requests / sessions / providers）与全量；调用方先校验当前用户密码。
 *
 * ⚠️ 维护约定（修改 server/db/schema.ts 时必读）：
 * - 导出 = `SNAPSHOT_TABLES` 里的表。新增需要跨机迁移的表必须加进那份清单，否则不会进 ZIP；
 * - 导入 = 只合并 `copyTable` 里显式列举的表。同一张表还要在 `applyImport` 里补 `copyTable`，
 *   否则导入会静默丢数据；
 * - 新增 NOT NULL 且无默认值的列会让旧快照导入缺列（列交集只能拷贝双方都有的列），
 *   需要补默认值或拒绝旧版本；
 * - 新增需要「清空」的数据需在 `clearData` 对应分支处理；
 * - 不导出的会话附属表（如 `outline_spec_imports`）：覆盖会话改了 task_backend 时删掉它的行，清空会话时一起清；
 * - 被吞内容排查的两张表（`outline_spec_loss_findings` / `outline_spec_loss_scans`，12c）也不导出：
 *   说的是本机 spec 修订的事（spec 表不导出），覆盖会话不动它们，清空会话时一起清；
 * - team 的五张表（`project_teams` / `team_work_items` / `team_work_item_dependencies` /
 *   `team_work_events` / `team_path_locks`）不导出：它们记的是
 *   本机的 git 分支、worktree 和独占路径的持有者。导入后会话的 `team` trait 以本机有没有 team 行为准
 *   （`reconcileImportedTeamTraits`）；清空会话时先删 team 表（team 行 RESTRICT 会话删除）；
 * - 改完跑 `bun test --isolate server/services/__tests__/data-portability*.test.ts`。
 * 详见 docs/DATA_PORTABILITY.md。
 */

import { Database } from "bun:sqlite";
import { randomBytes, randomInt } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, type FileHandle, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import { createInflateRaw, inflateRawSync } from "node:zlib";
import { getCredentialStore } from "@server/lib/credential-store";
import { bundleCatalogError, BundleError } from "@server/lib/credential-transfer/bundle";
import type { CredentialTransferData } from "@server/lib/credential-transfer/kinds";
import { AppError, catalogError } from "@server/lib/errors";
import { invalidateGitIdentityCache } from "@server/lib/git-identity";
import { generateId } from "@server/lib/id";
import { logger } from "@server/lib/logger";
import { exportModelCatalogSettings, importModelCatalogSettings } from "@server/lib/model-catalog";
import { getProviderKeyStore } from "@server/lib/provider-keys";
import { saveSettings, settings } from "@server/lib/settings";
import type { NarraForkSettings } from "@server/lib/settings/types";
import { createGroupAllocator } from "@server/lib/sourcing/allocate-group";
import type { ServiceTemplateId } from "@server/lib/sourcing/templates";
import { AggregationRetirement, MAX_TRAITS_LENGTH } from "@server/services/aggregation-retirement";
import { createExportZip } from "@server/services/data-export-zip";
import { MAX_SMALL_ENTRY_BYTES } from "@server/services/data-export-zip-protocol";
import {
	openProviderTransferItems,
	SEALED_KEYS_ENTRY,
	sealProviderTransferItems,
	withoutKeys,
} from "@server/services/data-portability-keys";
import { resetExecutionPlanCompaction } from "@server/services/execution-plan-compaction";
import {
	GenUiRequestValidationError,
	validateGenUiRequestDefinition,
} from "@server/services/gen-ui/request-definition";
import { notifyHumanAttentionChanged } from "@server/services/human-attention-events";
import type { NarratorPrincipal } from "@server/services/narrator-acl";
import {
	communicationAuthorityText,
	communicationWritePredicate,
	currentCommunicationPrincipalTx,
} from "@server/services/narrator-communication/access";
import { resetNarratorContextBlobsBackfill } from "@server/services/narrator-context-blobs-backfill";
import { scheduleNarratorPurge } from "@server/services/narrator-purge";
import { clearNarratorSeqFloorHealed } from "@server/services/narrator-refs/seq-store";
import { getNarratorMessageRefsPort } from "@server/services/narrator-refs/store";
import {
	messageCountSql,
	messageVersionSql,
	modelHistoryRevisionSql,
	nextSeqSql,
} from "@server/services/narrator-runtime-counters";
import { resetSpecImportStateCache } from "@server/services/outline/spec-import/state";
import { invalidateTaskBackend } from "@server/services/task-source/backend";
import { forgetTeamSessions } from "@server/services/teams/team-session-memo";
import { resolveNarratorRuntimePolicyNow } from "@server/services/trait-layer-service";
import { addImportedRequestsToUsageDaily } from "@server/services/usage-daily";
import { isAggregationValue } from "@shared/aggregation-migration";
import type { GenUiRequestDefinition } from "@shared/gen-ui-request";
import { legacyClearedToolOutputSql } from "@shared/narrator-blocks/retention";
import type { CommunicationImportReport } from "@shared/narrator-communication";
import { COMMUNICATION_LIMITS } from "@shared/narrator-communication";
import { QUESTION_SNAPSHOT_MAX_BYTES } from "@shared/question-protocol";
import { identifyService } from "@shared/sourcing/identify";
import {
	MAX_IMPORT_BYTES,
	MAX_IMPORT_LABEL,
	MAX_SNAPSHOT_LABEL,
	MAX_SNAPSHOT_UNCOMPRESSED_BYTES,
} from "@shared/storage-transfer";
import { activeDatabaseBackend, db, sqlite } from "../db";
import {
	backfillNarratorAliasSelectors,
	recomputeNarratorAliasSelectors,
} from "../db/alias-selector-backfill";
import { getDbPath } from "../db/connection";
import { narratorQuestions } from "../db/schema";
import { buildSnapshotInSubprocess } from "../db/snapshot-build";
import {
	type ArtifactValidation,
	InvalidArtifactArchiveError,
	PORTABLE_OPEN_FORM_SQL,
	SNAPSHOT_TABLES,
	VALIDATE_ARTIFACTS,
} from "../db/snapshot-protocol";
import { eventBus } from "../lib/event-bus";

/** Archives without sealed provider keys; every version of this importer reads them. */
const PLAIN_EXPORT_VERSION = 1;
/** Archives whose unified credentials are sealed in `provider-keys.sealed.json`. */
const SEALED_KEYS_EXPORT_VERSION = 3;
/** The newest version this importer reads. */
const EXPORT_VERSION = SEALED_KEYS_EXPORT_VERSION;
const PREVIEW_TTL_MS = 30 * 60 * 1000;

/** 供应商配置里参与导出/导入的顶层字段。 */
const PROVIDER_KEYS = [
	"customApiProviders",
	"nugProviders",
	"codex",
	"tokendance",
	"commandCode",
] as const;

/**
 * 挂在 `agent` 下、但语义上属于供应商配置的字段。
 *
 * 导出包按顶层键平铺，导入/清空时再放回 `agent`，这样没有平台实例功能的版本读到的仍是
 * 同一份 providers.json 结构。
 *
 * 除实例清单外，逐模型的设置（隐藏、协议、自定义模型、上下文等元数据）也在这里：它们以
 * `<前缀>:<模型>` 为键，换一份设置就全部对不上，必须跟供应商一起搬。
 */
const AGENT_PROVIDER_KEYS = [
	"platformInstances",
	"hiddenModels",
	// Provider prefixes left out of auto:<model> routing; follows prefix renames on import.
	"autoExcludedProviders",
	"modelProtocols",
	"modelProtocolOverrides",
	"customModels",
	"modelCatalog",
] as const;

type ProviderKey = (typeof PROVIDER_KEYS)[number] | (typeof AGENT_PROVIDER_KEYS)[number];
const transferGroupKey = (templateId: ServiceTemplateId, groupId: string) =>
	`${templateId}:${groupId}`;
type ClearTarget = "requests" | "sessions" | "providers" | "all";

interface ImportPreview {
	token: string;
	snapshotPath: string;
	createdAt: number;
	/** 导出包里的供应商配置（小体量，直接随预览保存在内存）。 */
	providers: Partial<Record<ProviderKey, unknown>>;
	counts: { requests: number; sessions: number; providers: number };
	conflicts: Array<{ id: string; name: string; importedMessages: number }>;
	exportedAt?: string;
	version?: number;
	/** `provider-keys.sealed.json` as found in the archive; opened at import with a passphrase. */
	sealedKeys?: string;
	/** Owners in the sealed file, from its plaintext header; for the preview only. */
	sealedKeyCount?: number;
}

const previews = new Map<string, ImportPreview>();

/** 清理过期预览（连同临时快照）。 */
function prunePreviews() {
	const now = Date.now();
	for (const [token, preview] of previews) {
		if (now - preview.createdAt > PREVIEW_TTL_MS) {
			previews.delete(token);
			void rm(preview.snapshotPath, { force: true }).catch(() => {});
		}
	}
}

// ── ZIP 读取（只读实现，避免引入额外依赖）─────────────────────────────────

/**
 * 条目索引：只记录位置与压缩方式，不读数据。
 *
 * 导出包里的 snapshot.db 可以有 GB 级，整份读进 Buffer 会把主线程内存打满，
 * 所以索引与数据分开：小条目（manifest/providers）整份读，快照流式解压到磁盘。
 */
interface ZipEntryIndex {
	method: number;
	compressedSize: number;
	dataStart: number;
}

const EOCD_SIGNATURE = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
/** 中央目录本身的上限：条目再多也不该到这个量级，超过即视为构造异常。 */
const MAX_ZIP_DIRECTORY_BYTES = 16 * 1024 * 1024;

/** 读满缓冲区：`FileHandle.read` 与 write 一样可能只返回一部分字节。 */
async function readFully(handle: FileHandle, buffer: Buffer, position: number): Promise<void> {
	let filled = 0;
	while (filled < buffer.byteLength) {
		const { bytesRead } = await handle.read(
			buffer,
			filled,
			buffer.byteLength - filled,
			position + filled,
		);
		if (bytesRead <= 0) throw catalogError("IMPORT_ZIP_INVALID");
		filled += bytesRead;
	}
}

/** 解析 ZIP 中央目录，返回 `条目名 → 位置`（支持 store / deflate）。 */
async function readZipIndex(zipPath: string): Promise<Map<string, ZipEntryIndex>> {
	const handle = await open(zipPath, "r");
	try {
		const { size } = await handle.stat();
		if (size < 22) throw catalogError("IMPORT_ZIP_INVALID");
		const tailSize = Math.min(size, 66_000);
		const tail = Buffer.allocUnsafe(tailSize);
		await readFully(handle, tail, size - tailSize);
		const eocdIndex = tail.lastIndexOf(EOCD_SIGNATURE);
		if (eocdIndex < 0) throw catalogError("IMPORT_ZIP_INVALID");
		const entryCount = tail.readUInt16LE(eocdIndex + 10);
		const dirOffset = tail.readUInt32LE(eocdIndex + 16);
		const dirLength = size - tailSize + eocdIndex - dirOffset;
		if (dirLength <= 0 || dirLength > MAX_ZIP_DIRECTORY_BYTES) {
			throw catalogError("IMPORT_ZIP_INVALID");
		}

		const directory = Buffer.allocUnsafe(dirLength);
		await readFully(handle, directory, dirOffset);

		const index = new Map<string, ZipEntryIndex>();
		let offset = 0;
		for (let i = 0; i < entryCount; i += 1) {
			if (directory.readUInt32LE(offset) !== CENTRAL_HEADER_SIGNATURE) break;
			const method = directory.readUInt16LE(offset + 10);
			const compressedSize = directory.readUInt32LE(offset + 20);
			const nameLength = directory.readUInt16LE(offset + 28);
			const extraLength = directory.readUInt16LE(offset + 30);
			const commentLength = directory.readUInt16LE(offset + 32);
			const localOffset = directory.readUInt32LE(offset + 42);
			const name = directory.toString("utf8", offset + 46, offset + 46 + nameLength);
			offset += 46 + nameLength + extraLength + commentLength;
			if (name.endsWith("/")) continue;

			// 本地头的名字/extra 长度可能与中央目录不同，必须读它自己的那 30 字节
			const header = Buffer.allocUnsafe(30);
			await readFully(handle, header, localOffset);
			const localNameLength = header.readUInt16LE(26);
			const localExtraLength = header.readUInt16LE(28);
			index.set(name, {
				method,
				compressedSize,
				dataStart: localOffset + 30 + localNameLength + localExtraLength,
			});
		}
		return index;
	} finally {
		await handle.close();
	}
}

/** 读一个小条目（manifest.json / providers.json）并解压。 */
async function readSmallEntry(zipPath: string, entry: ZipEntryIndex): Promise<Buffer> {
	if (entry.compressedSize > MAX_SMALL_ENTRY_BYTES) throw catalogError("IMPORT_ZIP_INVALID");
	const handle = await open(zipPath, "r");
	try {
		const raw = Buffer.allocUnsafe(entry.compressedSize);
		await readFully(handle, raw, entry.dataStart);
		const inflated = entry.method === 0 ? raw : inflateRawSync(raw);
		if (inflated.byteLength > MAX_SMALL_ENTRY_BYTES) throw catalogError("IMPORT_ZIP_INVALID");
		return inflated;
	} finally {
		await handle.close();
	}
}

/** 把条目流式解压到目标文件：内存占用与快照大小无关。 */
async function extractEntryToFile(
	zipPath: string,
	entry: ZipEntryIndex,
	destination: string,
): Promise<void> {
	const source = createReadStream(zipPath, {
		start: entry.dataStart,
		end: entry.dataStart + entry.compressedSize - 1,
	});
	const target = createWriteStream(destination);
	// 解压后的字节数才是磁盘占用。压缩包停在 4 GB，展开后仍可能把磁盘写满。
	let seen = 0;
	const limited = new Transform({
		transform(chunk, _encoding, callback) {
			const bytes = Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(chunk);
			seen += bytes;
			if (seen > MAX_SNAPSHOT_UNCOMPRESSED_BYTES) {
				callback(catalogError("IMPORT_FILE_TOO_LARGE", { limit: MAX_SNAPSHOT_LABEL }));
				return;
			}
			callback(null, chunk);
		},
	});
	if (entry.method === 0) await pipeline(source, limited, target);
	else await pipeline(source, createInflateRaw(), limited, target);
}

// ── 导出 ─────────────────────────────────────────────────────────────────

export interface ExportCounts {
	requests: number;
	sessions: number;
	providers: number;
}

function countRowsIn(path: string | null, table: string): number {
	if (!path) {
		const row = sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
		return Number(row.n);
	}
	const probe = new Database(path, { readonly: true });
	try {
		const row = probe.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
		return Number(row.n);
	} finally {
		probe.close();
	}
}

/** 导出/导入的类别选择。缺省即全选。 */
export interface TransferSelection {
	requests: boolean;
	sessions: boolean;
	providers: boolean;
}

export const ALL_DATA_KINDS: TransferSelection = {
	requests: true,
	sessions: true,
	providers: true,
};

/**
 * 没有 File System Access API 的浏览器不能把 fetch 流直接存成用户文件。
 * 管理员会话换一张短期票据，浏览器再用普通导航下载，下载管理器自己写盘。
 * 票据挂在全局会话认证之前，本身就是凭证，所以必须短、一次有效、数量有上限。
 */
export const EXPORT_TICKET_TTL_MS = 2 * 60 * 1000;
const EXPORT_TICKET_LIMIT = 32;

interface ExportTicket {
	selection: TransferSelection;
	expiresAt: number;
	/**
	 * Seals provider keys. Kept only in memory, for one download, so it never appears in the
	 * download URL. Step-up was consumed when the ticket was issued.
	 */
	passphrase?: string;
}

const exportTickets = new Map<string, ExportTicket>();

function copySelection(selection: TransferSelection): TransferSelection {
	return {
		requests: selection.requests,
		sessions: selection.sessions,
		providers: selection.providers,
	};
}

function pruneExportTickets(now: number) {
	for (const [token, ticket] of exportTickets) {
		if (now >= ticket.expiresAt) exportTickets.delete(token);
	}
	while (exportTickets.size >= EXPORT_TICKET_LIMIT) {
		const oldest = exportTickets.keys().next().value;
		if (oldest === undefined) break;
		exportTickets.delete(oldest);
	}
}

/** 签发一张导出下载票据。`now` 只给测试注入时钟。 */
export function createExportTicket(
	selection: TransferSelection,
	now = Date.now(),
	passphrase?: string,
): string {
	pruneExportTickets(now);
	const token = randomBytes(18).toString("base64url");
	exportTickets.set(token, {
		selection: copySelection(selection),
		expiresAt: now + EXPORT_TICKET_TTL_MS,
		...(passphrase ? { passphrase } : {}),
	});
	return token;
}

/**
 * 取出并作废一张票据。过期、伪造、用过第二次都返回 null。
 * 先删除再判断过期，避免时钟回拨后同一张票据还能用。
 */
export function consumeExportTicket(token: string, now = Date.now()): TransferSelection | null {
	return redeemExportTicket(token, now)?.selection ?? null;
}

/** Like consumeExportTicket, with the passphrase a providers export was issued with. */
export function redeemExportTicket(
	token: string,
	now = Date.now(),
): { selection: TransferSelection; passphrase?: string } | null {
	const ticket = exportTickets.get(token);
	if (!ticket) return null;
	exportTickets.delete(token);
	if (now >= ticket.expiresAt) return null;
	return {
		selection: ticket.selection,
		...(ticket.passphrase ? { passphrase: ticket.passphrase } : {}),
	};
}

/**
 * 导出一份 ZIP：先在子进程里把导入需要的表复制成原生 SQLite 快照，再压缩进 ZIP。
 * 供应商配置与清单是小的 JSON 文件。
 */
/**
 * Provider keys never go into `providers.json`. With `options.passphrase` they are sealed
 * into `provider-keys.sealed.json` (data-portability-keys.ts); without it the providers are
 * exported without keys. The route requires step-up before it passes a passphrase.
 */
export async function exportData(
	selection: TransferSelection = ALL_DATA_KINDS,
	options: { passphrase?: string; signal?: AbortSignal } = {},
) {
	return createExportZip(
		async (snapshotPath, signal) => {
			// 只导出供应商时不建快照，以免带走与选择无关的会话和请求历史。
			const needsSnapshot = selection.requests || selection.sessions;
			if (needsSnapshot) {
				// 只把导入需要的表复制进快照，且整段 O(数据量) 的工作放在子进程里，
				// 不让 INSERT…SELECT / VACUUM 占住服务器的单一线程。
				// Sessions read the main database first and the prefix snapshot store after it;
				// no collection may reclaim content between the two reads.
				const releaseCollection = selection.sessions
					? await (await import("./narrator-prefix-snapshots")).holdPrefixSnapshotCollection()
					: undefined;
				try {
					await buildSnapshotInSubprocess({
						sourcePath: getDbPath(),
						outputPath: snapshotPath,
						requests: selection.requests,
						sessions: selection.sessions,
						signal,
					});
				} finally {
					releaseCollection?.();
				}
			}

			const collected = selection.providers
				? collectProviders(settings)
				: ({} as Partial<Record<ProviderKey, unknown>>);
			// Keys leave providers.json and travel sealed. Sealing (async scrypt) is done before
			// archiving starts, so a failure leaves no half-written ZIP.
			const sealedKeys =
				selection.providers && options.passphrase
					? await sealProviderTransferItems(
							(await import("@server/lib/credential-transfer/kinds")).collectProviderTransferItems(
								collected,
							),
							options.passphrase,
						)
					: null;
			const providers = selection.providers ? withoutKeys(collected) : collected;
			// 计数从快照读，与实际导出的内容一致；没有快照时这两类必然是 0。
			const counts: ExportCounts = {
				requests: needsSnapshot ? countRowsIn(snapshotPath, "api_requests") : 0,
				sessions: needsSnapshot ? countRowsIn(snapshotPath, "narrators") : 0,
				providers: countProviders(providers),
			};

			return {
				snapshot: needsSnapshot,
				providers: JSON.stringify(providers, null, 2),
				sealedKeys,
				counts,
				manifest: JSON.stringify(
					{
						version: sealedKeys ? SEALED_KEYS_EXPORT_VERSION : PLAIN_EXPORT_VERSION,
						exportedAt: new Date().toISOString(),
						counts,
					},
					null,
					2,
				),
			};
		},
		{ signal: options.signal },
	);
}

function collectProviders(source: NarraForkSettings): Partial<Record<ProviderKey, unknown>> {
	const out: Partial<Record<ProviderKey, unknown>> = {};
	for (const key of PROVIDER_KEYS) {
		const value = source[key];
		if (value !== undefined) (out as Record<string, unknown>)[key] = value;
	}
	const agent = source.agent as unknown as Record<string, unknown> | undefined;
	for (const key of AGENT_PROVIDER_KEYS) {
		const value = agent?.[key];
		if (value !== undefined) (out as Record<string, unknown>)[key] = value;
	}
	// Model overrides live beside settings.json, not in it.
	out.modelCatalog = exportModelCatalogSettings();
	return out;
}

function countProviders(providers: Partial<Record<ProviderKey, unknown>>): number {
	let total = 0;
	if (Array.isArray(providers.customApiProviders)) total += providers.customApiProviders.length;
	if (Array.isArray(providers.nugProviders)) total += providers.nugProviders.length;
	if (Array.isArray(providers.platformInstances)) total += providers.platformInstances.length;
	for (const single of ["codex", "tokendance", "commandCode"] as const) {
		if (providers[single] !== undefined) total += 1;
	}
	return total;
}

// ── 导入预览 ─────────────────────────────────────────────────────────────

/** 校验导出的 manifest 版本是否可导入。 */
function assertVersion(manifest: Record<string, unknown> | undefined) {
	if (!manifest) return;
	const version = Number(manifest.version ?? 0);
	if (version > EXPORT_VERSION) {
		throw catalogError("IMPORT_VERSION_TOO_NEW", { version, supported: EXPORT_VERSION });
	}
}

/** 上传体边写盘边校验大小：GB 级导出包不进内存，超限立刻中断。 */
/**
 * 上传体边写盘边校验大小。
 *
 * `FileHandle.write` 可能只写入一部分字节，必须循环到写完——大包（数百 MB）里漏掉
 * 这一点会静默产出截断的 ZIP，随后表现为"缺少 snapshot.db"这种误导性错误。
 */
async function writeUploadToFile(
	stream: ReadableStream<Uint8Array>,
	path: string,
	expectedBytes?: number,
): Promise<number> {
	const handle = await open(path, "w");
	let total = 0;
	try {
		for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
			total += chunk.byteLength;
			if (total > MAX_IMPORT_BYTES) {
				throw catalogError("IMPORT_FILE_TOO_LARGE", { limit: MAX_IMPORT_LABEL });
			}
			const view = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
			let written = 0;
			while (written < view.byteLength) {
				const result = await handle.write(view, written, view.byteLength - written);
				if (result.bytesWritten <= 0) throw new Error("Import upload write stalled");
				written += result.bytesWritten;
			}
		}
	} finally {
		await handle.close();
	}
	// 传输被中断时长度会短于声明值；此时不能拿截断的包去解析。
	if (expectedBytes !== undefined && total !== expectedBytes) {
		throw catalogError("IMPORT_ZIP_INVALID");
	}
	return total;
}

/**
 * 预检上传的导出 ZIP：只读中央目录，快照流式解压到磁盘，再用 ATTACH 联查冲突。
 * 快照留在临时目录，token 30 分钟内可用于执行导入。
 */
export async function previewImportFromStream(
	stream: ReadableStream<Uint8Array>,
	expectedBytes?: number,
): Promise<ImportPreview> {
	const dir = await mkdtemp(join(tmpdir(), "narrafork-import-"));
	const zipPath = join(dir, "upload.zip");
	try {
		const bytes = await writeUploadToFile(stream, zipPath, expectedBytes);
		// 排障线索：真实落地字节数是判断"前端上传格式/传输中断"的第一手证据。
		logger.info("Import upload received", {
			bytes,
			declared: expectedBytes ?? null,
		});
		return await buildImportPreview(zipPath, dir);
	} catch (error) {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
		throw error;
	} finally {
		void rm(zipPath, { force: true }).catch(() => {});
	}
}

/** 内存字节路径（测试与 CLI 使用）；大包走 `previewImportFromStream`。 */
export async function previewImport(upload: ArrayBuffer, fileName: string): Promise<ImportPreview> {
	if (!fileName.toLowerCase().endsWith(".zip")) {
		throw catalogError("IMPORT_FILE_REQUIRED");
	}
	const bytes = new Uint8Array(upload);
	if (bytes.byteLength > MAX_IMPORT_BYTES) {
		throw catalogError("IMPORT_FILE_TOO_LARGE", { limit: MAX_IMPORT_LABEL });
	}
	const dir = await mkdtemp(join(tmpdir(), "narrafork-import-"));
	const zipPath = join(dir, "upload.zip");
	try {
		await writeFile(zipPath, bytes);
		return await buildImportPreview(zipPath, dir);
	} catch (error) {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
		throw error;
	} finally {
		void rm(zipPath, { force: true }).catch(() => {});
	}
}

/**
 * 只导出供应商的包里没有快照：造一个只有列结构的空库顶替。
 *
 * 这样 ATTACH 与合并语句照常执行、结果为空，导入流程不需要为「无快照」再分叉一条路径。
 */
function createEmptySnapshot(snapshotPath: string): void {
	const attachName = `empty_${randomBytes(4).toString("hex")}`;
	sqlite.run(`ATTACH DATABASE ? AS ${attachName}`, [snapshotPath]);
	try {
		for (const table of [...SNAPSHOT_TABLES.requests, ...SNAPSHOT_TABLES.sessions]) {
			sqlite.run(`CREATE TABLE ${attachName}.${table} AS SELECT * FROM main.${table} LIMIT 0`);
		}
	} finally {
		sqlite.run(`DETACH DATABASE ${attachName}`);
	}
}

async function buildImportPreview(zipPath: string, dir: string): Promise<ImportPreview> {
	const index = await readZipIndex(zipPath);
	const snapshotEntry = index.get("snapshot.db");
	const providersEntry = index.get("providers.json");
	const snapshotPath = join(dir, "snapshot.db");
	if (snapshotEntry) {
		await extractEntryToFile(zipPath, snapshotEntry, snapshotPath);
	} else if (providersEntry) {
		// 只导出了供应商的包：包里本来就没有快照。用一个空库顶替，让后面的
		// ATTACH/合并逻辑自然空跑，只应用 providers.json。
		createEmptySnapshot(snapshotPath);
	} else {
		// 空索引通常意味着请求体不是 ZIP（例如旧前端发的 multipart 包装）。
		logger.warn("Import archive has neither snapshot.db nor providers.json", {
			entries: [...index.keys()].slice(0, 10),
			entryCount: index.size,
		});
		throw catalogError("IMPORT_ENTRY_MISSING", { name: "snapshot.db" });
	}

	const manifestEntry = index.get("manifest.json");
	const manifest = manifestEntry
		? (JSON.parse((await readSmallEntry(zipPath, manifestEntry)).toString("utf8")) as Record<
				string,
				unknown
			>)
		: undefined;
	assertVersion(manifest);
	const providers = providersEntry
		? (JSON.parse((await readSmallEntry(zipPath, providersEntry)).toString("utf8")) as Partial<
				Record<ProviderKey, unknown>
			>)
		: {};
	// Opened only at import, with the passphrase; the preview just says the keys are there.
	const sealedEntry = index.get(SEALED_KEYS_ENTRY);
	const sealedKeys = sealedEntry
		? (await readSmallEntry(zipPath, sealedEntry)).toString("utf8")
		: undefined;

	// ATTACH 快照到主库连接，联查冲突（单条 SQL，不把 id 集合搬进 JS）
	const attachName = `imp_${randomBytes(4).toString("hex")}`;
	sqlite.run(`ATTACH DATABASE ? AS ${attachName}`, [snapshotPath]);
	try {
		// 快照可能来自残缺/手工构造的包：先确认三类核心表存在，给可读错误
		for (const table of ["api_requests", "narrators", "narrator_messages"]) {
			const exists = sqlite
				.prepare(
					`SELECT 1 FROM ${attachName}.sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`,
				)
				.get(table);
			if (!exists) {
				throw catalogError("IMPORT_TABLE_MISSING", { table });
			}
		}
		// The archive carries the count as a `narrators` column, except one with no sessions.
		const archiveCount = tableColumns(attachName, "narrators").includes("message_count")
			? "i.message_count"
			: "NULL";
		const conflicts = sqlite
			.prepare(
				`SELECT i.id AS id, i.title AS title, ${archiveCount} AS messageCount
				   FROM ${attachName}.narrators i
				   JOIN main.narrators m ON m.id = i.id`,
			)
			.all() as Array<{ id: string; title: string | null; messageCount: number | null }>;

		const counts = {
			requests: countRowsIn(snapshotPath, "api_requests"),
			sessions: countRowsIn(snapshotPath, "narrators"),
			providers: countProviders(providers),
		};
		const token = randomBytes(18).toString("base64url");
		const preview: ImportPreview = {
			token,
			snapshotPath,
			createdAt: Date.now(),
			providers,
			counts,
			conflicts: conflicts.map((row) => ({
				id: row.id,
				name: row.title || "(未命名会话)",
				importedMessages: Number(row.messageCount ?? 0),
			})),
			exportedAt: typeof manifest?.exportedAt === "string" ? manifest.exportedAt : undefined,
			version: manifest ? Number(manifest.version ?? PLAIN_EXPORT_VERSION) : undefined,
			...(sealedKeys ? { sealedKeys, sealedKeyCount: sealedHeaderCount(sealedKeys) } : {}),
		};
		previews.set(token, preview);
		prunePreviews();
		return preview;
	} finally {
		try {
			sqlite.run(`DETACH DATABASE ${attachName}`);
		} catch {
			// 连接可能已关闭；忽略
		}
	}
}

/** The plaintext `count` of a sealed bundle; 0 when it cannot be read. */
function sealedHeaderCount(text: string): number {
	try {
		const count = Number((JSON.parse(text) as { count?: unknown }).count);
		return Number.isSafeInteger(count) && count > 0 ? count : 0;
	} catch {
		return 0;
	}
}

export function getPreview(token: string): ImportPreview {
	const preview = previews.get(token);
	if (!preview) throw catalogError("IMPORT_PREVIEW_EXPIRED");
	return preview;
}

// ── 导入执行 ─────────────────────────────────────────────────────────────

export type ConflictDecision = "overwrite" | "skip";
export interface ImportOptions {
	/** 全部冲突的统一决策；也可按会话 id 给出逐条决策。 */
	conflictDefault?: ConflictDecision;
	conflictById?: Record<string, ConflictDecision>;
	/** 只导入选中的类别；缺省为全选。 */
	include?: Partial<TransferSelection>;
	/** Opens the archive's sealed provider keys; required when it has them and providers are imported. */
	passphrase?: string;
	/** Authenticated server-side caller, never an archive/request-body claim. Missing identity denies links. */
	importingUserId?: string;
}

export type CommunicationImportResult = CommunicationImportReport;

function emptyCommunicationImportResult(): CommunicationImportResult {
	return {
		nodesInserted: 0,
		nodesPreserved: 0,
		parentsDetachedMissingEndpoints: 0,
		parentsDetachedUnauthorized: 0,
		peersRestored: 0,
		peersSkipped: 0,
		peersMissingEndpoints: 0,
		peersUnauthorized: 0,
		peersInvalid: 0,
		peersAlreadyPresent: 0,
	};
}

export interface ImportResult {
	requestsInserted: number;
	sessionsInserted: number;
	sessionsOverwritten: number;
	sessionsSkipped: number;
	/** 被其它唯一约束挡住、无法落库的会话数；它们的消息/引用/请求也没有导入。 */
	sessionsRejected: number;
	artifactsInserted: number;
	/** Includes invalid rows, local conflicts, and artifacts of skipped sessions. */
	artifactsSkipped: number;
	artifactsInvalid: number;
	artifactIssues: ArtifactValidation["issues"];
	providersAdded: number;
	providersRenamed: number;
	/** Provider keys restored from the archive's sealed file (0 for an archive without it). */
	keysImported: number;
	/** Sealed keys that could not be written to the key store; see the server log. */
	keysFailed: number;
	/** Explicit link restoration/skipping report; archive relations are not portable ACL grants. */
	communication: CommunicationImportResult;
}

function changesOf(run: { changes?: number }): number {
	return Number(run.changes ?? 0);
}

/** 读取某库某表的列名（schema 为 "main" 或 ATTACH 别名）。 */
function tableColumns(schema: string, table: string): string[] {
	return (
		sqlite.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as Array<{ name: string }>
	).map((row) => row.name);
}

/** 批量合并并修复外键的表；待答表单在修复后按当前权限单独重建。 */
const IMPORTED_TABLES = [
	"narrators",
	"narrator_context_blobs",
	"narrator_communication_nodes",
	"narrator_communication_peers",
	"agent_message_tasks",
	"artifacts",
	"artifact_chunks",
	"narrator_messages",
	"narrator_message_refs",
	"narrator_tool_calls",
	"narrator_blocks",
	"narrator_text_snapshots",
	"recent_tab_archive_marks",
	"folder_git_identity_bindings",
	"api_requests",
] as const;

/** 单条 SQL 的占位符上限按 400 切段，避免顶到 SQLite 的变量个数限制。 */
const SQL_PARAM_CHUNK = 400;

function chunkedInLists(ids: string[]): { groups: string[]; params: string[] } {
	const groups: string[] = [];
	const params: string[] = [];
	for (let offset = 0; offset < ids.length; offset += SQL_PARAM_CHUNK) {
		const chunk = ids.slice(offset, offset + SQL_PARAM_CHUNK);
		groups.push(`(${chunk.map(() => "?").join(", ")})`);
		params.push(...chunk);
	}
	return { groups, params };
}

/**
 * 该表指向「未导入表」的外键列 → 目标表。
 *
 * 由 schema 推导而不是手工维护清单：漏一张表就会在提交时炸成
 * `FOREIGN KEY constraint failed`，这份清单以前确实漏过两次。
 */
function absentForeignKeyColumns(table: string): Record<string, string> {
	const absent: Record<string, string> = {};
	const rows = sqlite.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{
		from: string;
		table: string;
	}>;
	for (const fk of rows) {
		if (!(IMPORTED_TABLES as readonly string[]).includes(fk.table)) absent[fk.from] = fk.table;
	}
	return absent;
}

/**
 * 旧快照缺、但能由同一行其它列推出的目标列：列 → (推导表达式, 依赖的源列)。
 * 不推导就会落成列默认值，语义错（例如已清理的工具输出被当成未清理）。
 */
const DERIVED_IMPORT_COLUMNS: Record<string, Record<string, { sql: string; requires: string }>> = {
	narrator_tool_calls: {
		output_cleared: { sql: legacyClearedToolOutputSql('"output_json"'), requires: "output_json" },
	},
};

/**
 * Archives carry each call's result on its call row (`narrator_tool_calls.output_json`, which
 * the snapshot builder fills from narrator_tool_outputs so older versions can import them).
 * The ledger has no such column, so `copyTable` leaves it behind: the result of each call this
 * import added (rowid above `baseline`) goes to its side row here. A call that was already
 * local keeps its own result.
 *
 * Readers trust `output_cleared` alone (they no longer probe the result), so every added call
 * whose result is a cleared-output marker gets the flag here, whatever the archive said: an
 * archive written while an older version was still flagging its cleared rows, or edited by hand,
 * can carry the marker with a false flag, and the tool detail would then show the input that
 * cleanup kept back.
 */
function copyImportedToolOutputs(attachName: string, baseline: number): void {
	if (!tableColumns(attachName, "narrator_tool_calls").includes("output_json")) return;
	sqlite.run(
		`INSERT INTO main.narrator_tool_outputs (tool_call_id, output_json)
		 SELECT s.id, s.output_json FROM ${attachName}.narrator_tool_calls s
		 JOIN main.narrator_tool_calls m ON m.id = s.id
		 WHERE m.rowid > ? AND s.output_json IS NOT NULL
		 ON CONFLICT (tool_call_id) DO NOTHING`,
		[baseline],
	);
	sqlite.run(
		`UPDATE main.narrator_tool_calls SET output_cleared = TRUE
		 WHERE rowid > ? AND output_cleared = FALSE AND EXISTS (
			SELECT 1 FROM main.narrator_tool_outputs o
			WHERE o.tool_call_id = narrator_tool_calls.id AND ${legacyClearedToolOutputSql("o.output_json")})`,
		[baseline],
	);
}

const MAX_IMPORT_FORMS = 256;
interface ArchivedForm {
	id: string;
	narratorId: string;
	toolCallId: string;
	toolUseId: string;
	version: number;
	createdAt: string;
	definition: string;
	input: string;
	output: string;
}
/** A ZIP is history, not proof of authority to run as somebody else. Only the signed-in
 * owner can recover their own open forms, never on top of a local conversation. */
function restoreOpenForms(
	archive: string,
	principal: NarratorPrincipal | null,
	baselines: Map<string, number>,
) {
	if (
		!principal?.isAdmin ||
		activeDatabaseBackend !== "sqlite" ||
		getNarratorMessageRefsPort() ||
		!tableColumns(archive, "narrator_questions").includes("assigned_user_id")
	)
		return false;
	// Inspect at most one extra row before validating any executable markup. Large
	// archives still import as history, never as an arbitrary subset of live forms.
	const overBudget = sqlite.prepare(`
		SELECT count(*) FROM (
			SELECT octet_length(questions_json) AS bytes FROM ${archive}.narrator_questions
			LIMIT ${MAX_IMPORT_FORMS + 1}
		) HAVING count(*) > ${MAX_IMPORT_FORMS} OR sum(bytes) > ${1024 * 1024}`);
	if (overBudget.get()) {
		logger.warn(
			`Import kept Canvas forms as history: more than ${MAX_IMPORT_FORMS} forms or 1 MiB of definitions`,
		);
		return false;
	}
	const userId = principal.userId;
	// Turns are not in the archive. Rebind only to the authenticated caller, never
	// granting cross-session recall based on a missing source turn.
	const executionPrincipalJson = {
		version: 1,
		userId,
		crossRecallRestricted: true,
		restoredFromArchive: true,
	} as const;
	// The same backup can be restored repeatedly after clearing local sessions. A
	// deterministic +1 would accept stale submissions from a previous installation.
	const versionStep = randomInt(1, 2 ** 40);
	// Drive indexed lookups from the bounded archive table, not the local transcript.
	const candidates = sqlite.prepare<ArchivedForm, [number, number, number, number, string]>(`
		SELECT q.id, n.id AS narratorId, c.id AS toolCallId, c.tool_use_id AS toolUseId,
		       q.assignment_version AS version, q.created_at AS createdAt,
		       q.questions_json AS definition, c.input_json AS input, o.output_json AS output
		FROM ${archive}.narrator_questions q
		CROSS JOIN main.narrators n ON n.id = q.narrator_id AND n.rowid > ?
		CROSS JOIN main.narrator_tool_calls c ON c.id = q.tool_call_id AND c.narrator_id = n.id AND c.rowid > ?
		CROSS JOIN main.narrator_tool_outputs o ON o.tool_call_id = c.id
		CROSS JOIN main.narrator_messages m ON m.id = c.message_id AND m.narrator_id = n.id AND m.rowid > ?
		CROSS JOIN main.narrator_message_refs r ON r.narrator_id = n.id AND r.message_id = m.id AND r.rowid > ?
		WHERE n.owner_user_id = ? AND ${communicationAuthorityText("n")} AND ${PORTABLE_OPEN_FORM_SQL}
		  AND q.execution_principal_json IS NULL AND octet_length(q.id) BETWEEN 1 AND 128
		  AND octet_length(c.id) BETWEEN 1 AND 128 AND octet_length(n.id) BETWEEN 1 AND 128
		  AND typeof(q.assignment_version) = 'integer'
		  AND octet_length(q.questions_json) <= ${QUESTION_SNAPSHOT_MAX_BYTES}
		  AND octet_length(c.input_json) <= octet_length(q.questions_json) + 8192
		  AND octet_length(o.output_json) <= 8192 AND octet_length(q.created_at) <= 64
		  AND octet_length(c.tool_use_id) BETWEEN 1 AND 256
		`);
	let restored = false;
	const canAsk = new Map<string, boolean>();
	for (const row of candidates.iterate(
		baselines.get("narrators") ?? 0,
		baselines.get("narrator_tool_calls") ?? 0,
		baselines.get("narrator_messages") ?? 0,
		baselines.get("narrator_message_refs") ?? 0,
		userId,
	)) {
		if (
			!Number.isSafeInteger(row.version) ||
			row.version < 1 ||
			row.version >= Number.MAX_SAFE_INTEGER - versionStep ||
			!/^[A-Za-z0-9_-]+$/.test(row.id)
		)
			continue;
		let definition: GenUiRequestDefinition;
		try {
			const receipt = JSON.parse(row.output)?._metadata?.genUiRequest;
			if (receipt?.version !== 1 || receipt.requestId !== row.id) continue;
			definition = JSON.parse(row.definition);
			validateGenUiRequestDefinition(definition);
			const { version: _, ...fields } = definition;
			// These two fields belong to the ledger, not the arguments seen by Canvas.
			const stored = JSON.parse(row.input);
			if (!stored || typeof stored !== "object" || Array.isArray(stored)) continue;
			delete stored.__geminiThoughtSignature;
			delete stored.__geminiThoughtSignatureSource;
			if (!isDeepStrictEqual(stored, { action: "request", ...fields })) continue;
		} catch (error) {
			if (error instanceof SyntaxError || error instanceof GenUiRequestValidationError) continue;
			throw error;
		}
		let allowed = canAsk.get(row.narratorId);
		if (allowed === undefined) {
			allowed =
				resolveNarratorRuntimePolicyNow(row.narratorId, userId, db).capabilities.askUserQuestion !==
				"disabled";
			canAsk.set(row.narratorId, allowed);
		}
		if (!allowed) continue;
		const result = db
			.insert(narratorQuestions)
			.values({
				id: row.id,
				narratorId: row.narratorId,
				toolCallId: row.toolCallId,
				toolUseId: row.toolUseId,
				origin: "input_request",
				assignedUserId: userId,
				assignmentVersion: row.version + versionStep,
				questionsJson: definition,
				context: definition.context,
				summaryJson: [{ id: "form", header: definition.title }],
				createdAt: row.createdAt,
				executionPrincipalJson,
			})
			.onConflictDoNothing()
			.returning({ id: narratorQuestions.id })
			.get();
		if (result) restored = true;
	}
	return restored;
}

/** 列值表达式：被引用行存在则保留原值，否则置 NULL（NULL 本身也走 ELSE）。 */
function columnValue(name: string, absentFks?: Record<string, string>): string {
	const referencedTable = absentFks?.[name];
	return referencedTable
		? `CASE WHEN "${name}" IN (SELECT id FROM main."${referencedTable}") THEN "${name}" ELSE NULL END`
		: `"${name}"`;
}

/**
 * 提交前自检：只处理**本次新增**的行（rowid 高于导入前的最大值）。
 *
 * 目标库可能本来就存在历史悬空引用，那不是这次导入造成的，绝不能顺手改掉。新增行里
 * 仍指向缺失目标的：可空列置 NULL，NOT NULL 列删行——引用目标不存在时它本身没有意义。
 */
function repairDanglingReferences(baselines: Map<string, number>): void {
	const pendingViolations = () =>
		IMPORTED_TABLES.flatMap((table) =>
			(
				sqlite.prepare(`PRAGMA foreign_key_check(${table})`).all() as Array<{
					rowid: number;
					parent: string;
					fkid: number;
				}>
			)
				.filter((row) => row.rowid > (baselines.get(table) ?? 0))
				.map((row) => ({ ...row, table })),
		);

	for (let round = 0; round < 3; round += 1) {
		const violations = pendingViolations();
		if (violations.length === 0) return;

		let repaired = 0;
		for (const violation of violations) {
			const fks = sqlite.prepare(`PRAGMA foreign_key_list(${violation.table})`).all() as Array<{
				id: number;
				from: string;
			}>;
			const column = fks.find((fk) => fk.id === violation.fkid)?.from;
			if (!column) continue;
			try {
				repaired += changesOf(
					sqlite.run(`UPDATE main.${violation.table} SET "${column}" = NULL WHERE rowid = ?`, [
						violation.rowid,
					]),
				);
			} catch {
				repaired += changesOf(
					sqlite.run(`DELETE FROM main.${violation.table} WHERE rowid = ?`, [violation.rowid]),
				);
			}
		}
		logger.warn("Import repaired dangling references", {
			tables: [...new Set(violations.map((v) => `${v.table}->${v.parent}`))].slice(0, 20),
			count: violations.length,
			repaired,
		});
		if (repaired === 0) break;
	}

	const remaining = pendingViolations();
	if (remaining.length === 0) return;
	logger.error("Import has unresolvable dangling references", {
		details: [...new Set(remaining.map((v) => `${v.table}->${v.parent}`))].slice(0, 20),
	});
	throw new AppError("Import failed: unresolvable foreign key references (see server log)", 400);
}

/**
 * Team rows are not exported (they record this machine's git branches and worktrees), so an
 * imported coordinator arrives without its team. A session is a team coordinator exactly when a
 * local `project_teams` row says so: strip the `team` trait from incoming sessions without one,
 * and keep it on a local coordinator that an overwrite would otherwise strip. Set-based and
 * limited to the incoming ids, in the import transaction.
 */
function reconcileImportedTeamTraits(attachName: string): void {
	const incoming = `SELECT id FROM ${attachName}.narrators`;
	const hasTeamTrait = `EXISTS (SELECT 1 FROM json_each(main.narrators.traits) WHERE value = 'team')`;
	const hasTeamRow = `EXISTS (SELECT 1 FROM main.project_teams WHERE narrator_id = main.narrators.id)`;
	const stripped = changesOf(
		sqlite.run(
			`UPDATE main.narrators
			 SET traits = (SELECT json_group_array(value) FROM json_each(main.narrators.traits)
			               WHERE value <> 'team')
			 WHERE id IN (${incoming}) AND json_valid(traits) AND ${hasTeamTrait} AND NOT ${hasTeamRow}`,
		),
	);
	const kept = changesOf(
		sqlite.run(
			`UPDATE main.narrators SET traits = json_insert(traits, '$[#]', 'team')
			 WHERE id IN (${incoming}) AND json_valid(traits) AND NOT ${hasTeamTrait} AND ${hasTeamRow}`,
		),
	);
	if (stripped + kept > 0)
		logger.info("Import reconciled team coordinator traits", { stripped, kept });
}

/**
 * Folder picks are personal: the two foreign keys alone do not prove that the picked
 * identity belongs to the binding's user. Drop only newly imported mismatches; existing
 * local rows are not this import's responsibility. Missing identities are rejected by the
 * same ownership check; any other dangling references are repaired in this transaction.
 */
function removeInvalidFolderIdentityBindings(baseline: number): void {
	const removed = changesOf(
		sqlite.run(
			`DELETE FROM main.folder_git_identity_bindings
			 WHERE rowid > ?
			   AND NOT EXISTS (
			     SELECT 1 FROM main.user_git_identities
			     WHERE user_git_identities.id = folder_git_identity_bindings.identity_id
			       AND user_git_identities.user_id = folder_git_identity_bindings.user_id
			   )`,
			[baseline],
		),
	);
	if (removed > 0) {
		logger.warn("Import skipped folder bindings with missing or cross-user identities", {
			removed,
		});
	}
}

/**
 * 解决 `handle_fold` 唯一冲突：入站会话与本地会话同名时给它换一个后缀。
 *
 * 这是跨实例导入最常见的失败点——两个实例里同一个用户用了同名 handle。
 * `INSERT OR IGNORE` 会静默跳过整个会话，它的消息/引用/请求随后全部悬空，
 * 提交时表现为一句莫名的 `FOREIGN KEY constraint failed`。改名后数据一条不丢。
 *
 * @returns 被改名的 `会话 id → 新 handle`
 */
function dedupeIncomingHandles(attachName: string, ids: string[]): Map<string, string> {
	const renamed = new Map<string, string>();
	const taken = new Set(
		(
			sqlite
				.prepare(`SELECT handle_fold FROM main.narrators WHERE handle_fold IS NOT NULL`)
				.all() as Array<{
				handle_fold: string;
			}>
		).map((row) => row.handle_fold),
	);
	for (const id of ids) {
		const row = sqlite
			.prepare(`SELECT handle, handle_fold FROM ${attachName}.narrators WHERE id = ?`)
			.get(id) as { handle: string | null; handle_fold: string | null } | undefined;
		const fold = row?.handle_fold ?? null;
		if (!fold) continue;
		if (!taken.has(fold)) {
			taken.add(fold);
			continue;
		}
		const base = row?.handle?.trim() || fold;
		for (let suffix = 2; suffix < 500; suffix += 1) {
			const candidate = `${base}-${suffix}`;
			const candidateFold = candidate.toLowerCase();
			if (taken.has(candidateFold)) continue;
			sqlite.run(`UPDATE ${attachName}.narrators SET handle = ?, handle_fold = ? WHERE id = ?`, [
				candidate,
				candidateFold,
				id,
			]);
			taken.add(candidateFold);
			renamed.set(id, candidate);
			break;
		}
	}
	return renamed;
}

/**
 * 以「两库列交集」把快照表整体追加进主库（`INSERT OR IGNORE`）。
 * 用交集而不是 `SELECT *`：快照与当前库可能因迁移进度不同而列数不一致。
 */
function copyTable(
	attachName: string,
	table: string,
	options?: {
		where?: { column: string; value: string };
		/** 按 `ABSENT_TARGET_FKS` 把指向未导入表的列置 NULL。 */
		nullAbsentFks?: boolean;
		/** 这些会话没能落库，它们的子行必须一起跳过，否则留下悬空引用。 */
		excludeNarrators?: string[];
		/** 无论目标库有没有对应行都置 NULL 的列（会话整类未导入时用）。 */
		forceNull?: string[];
		/** Alias of the private rowid allowlist built by the validation process. */
		artifactApprovals?: string;
	},
): number {
	const target = new Set(tableColumns("main", table));
	const source = tableColumns(attachName, table);
	const shared = source.filter((name) => target.has(name));
	if (shared.length === 0) return 0;
	const derived = Object.entries(DERIVED_IMPORT_COLUMNS[table] ?? {}).filter(
		([name, rule]) => target.has(name) && !source.includes(name) && source.includes(rule.requires),
	);
	const cols = [...shared, ...derived.map(([name]) => name)].map((name) => `"${name}"`).join(", ");
	const absentFks = options?.nullAbsentFks ? absentForeignKeyColumns(table) : undefined;
	const forcedNull = new Set(options?.forceNull ?? []);
	const select = [
		...shared.map((name) => {
			// An external archive cannot attest a canvas admission on this installation.
			if (table === "narrator_messages" && name === "origin_label")
				return `CASE WHEN substr(origin_label, 1, 7) = 'canvas:' THEN 'canvas' ELSE origin_label END`;
			if (table === "artifacts" && name === "owner_user_id") {
				// Never resurrect an old owner if FK repair must detach a missing root.
				return `CASE WHEN root_id IS NOT NULL THEN
					(SELECT n.owner_user_id FROM main.narrators n WHERE n.id = root_id)
					ELSE ${columnValue(name, { owner_user_id: "users" })} END`;
			}
			return forcedNull.has(name) ? "NULL" : columnValue(name, absentFks);
		}),
		...derived.map(([, rule]) => rule.sql),
	].join(", ");
	const where = options?.where;
	const excluded = options?.excludeNarrators ?? [];
	const filters: string[] = [];
	const params: string[] = [];
	if (where) {
		filters.push(`"${where.column}" = ?`);
		params.push(where.value);
	}
	if (table === "artifacts") {
		if (!options?.artifactApprovals)
			throw new Error("Artifact import requires a validation allowlist");
		filters.push(
			`artifacts.rowid IN (SELECT locator FROM ${options.artifactApprovals}.deliveries)`,
		);
		// A collision with even one local staged part would extend a published revision.
		filters.push(
			`NOT EXISTS (SELECT 1 FROM main.artifact_chunks c WHERE c.artifact_id = artifacts.id AND c.revision = artifacts.revision)`,
		);
	}
	if (excluded.length > 0 && shared.includes("narrator_id")) {
		const { groups, params: chunkParams } = chunkedInLists(excluded);
		// A detached child can still be governed by the root. Neither reference may
		// bind an incoming delivery to a local session the operator chose to skip.
		const columns = table === "artifacts" ? ["narrator_id", "root_id"] : ["narrator_id"];
		for (const column of columns) {
			const absent = groups.map((group) => `${column} NOT IN ${group}`).join(" AND ");
			filters.push(`(${column} IS NULL OR (${absent}))`);
			params.push(...chunkParams);
		}
	} else if (
		excluded.length > 0 &&
		table === "narrator_blocks" &&
		tableColumns(attachName, "narrator_messages").includes("id")
	) {
		// 块行没有 narrator_id。跳过的会话只通过它的消息把块排除掉。
		const { groups, params: chunkParams } = chunkedInLists(excluded);
		const owned = groups.map((group) => `narrator_id IN ${group}`).join(" OR ");
		filters.push(
			`message_id NOT IN (SELECT id FROM ${attachName}.narrator_messages WHERE ${owned})`,
		);
		params.push(...chunkParams);
	}
	const clause = filters.length > 0 ? ` WHERE ${filters.join(" AND ")}` : "";
	return changesOf(
		sqlite.run(
			`INSERT OR IGNORE INTO main.${table} (${cols}) SELECT ${select} FROM ${attachName}.${table}${clause}`,
			params,
		),
	);
}

/** Hard import budgets, separate from the much smaller topology display budgets. */
const MAX_COMMUNICATION_IMPORT_NODES = 10_000;
const MAX_COMMUNICATION_IMPORT_PEERS = 20_000;

function invalidCommunicationImport(): never {
	throw new AppError(
		"Import contains an invalid communication forest (cycle, missing node, version or depth)",
		400,
		"IMPORT_COMMUNICATION_INVALID",
	);
}

function resolveCommunicationImportPrincipal(userId: string | undefined): NarratorPrincipal | null {
	if (!userId) return null;
	try {
		// Drizzle shares sqlite's active transaction. Never use the role cached at preview time.
		return currentCommunicationPrincipalTx(db, userId);
	} catch (error) {
		// A deleted caller fails closed; operational/SQL failures still roll back the import.
		if (!(error instanceof AppError) || ![403, 404].includes(error.statusCode)) throw error;
		return null;
	}
}

/** Unlike single-narrator history, tasks can add work to another narrator's context. Restore
 * only when both endpoints were imported and are writable; never enqueue an inbox message.
 * Existing receipts win. An exactly matching open task can learn its missing receipt once. */
function copyMessageTasks(attachName: string, mapping: string): void {
	if (!tableColumns(attachName, "agent_message_tasks").length) return; // Pre-task archive.
	const columns = "source_inbox_id, sender_id, recipient_id, text, created_at, receipt_inbox_id";
	sqlite.run(`INSERT OR IGNORE INTO main.agent_message_tasks (${columns})
		SELECT ${columns} FROM ${attachName}.agent_message_tasks
		WHERE sender_id COLLATE BINARY IN (SELECT narrator_id FROM temp.${mapping} WHERE can_write = 1)
		  AND recipient_id COLLATE BINARY IN (SELECT narrator_id FROM temp.${mapping} WHERE can_write = 1)
		ON CONFLICT(source_inbox_id) DO UPDATE SET receipt_inbox_id = excluded.receipt_inbox_id
		WHERE agent_message_tasks.receipt_inbox_id IS NULL AND excluded.receipt_inbox_id IS NOT NULL
		  AND agent_message_tasks.sender_id = excluded.sender_id
		  AND agent_message_tasks.recipient_id = excluded.recipient_id
		  AND agent_message_tasks.created_at = excluded.created_at AND agent_message_tasks.text = excluded.text
		  AND NOT EXISTS (SELECT 1 FROM main.agent_message_tasks used WHERE used.receipt_inbox_id = excluded.receipt_inbox_id)`);
}

/**
 * Runs on the same connection and inside the session import transaction. Only successfully
 * imported sessions are mapped: a coincidentally existing/skipped target id is NOT an endpoint.
 * Existing nodes are insert-only, including explicit NULL splits. Old archives create roots,
 * never reconstructing a relationship from historical parent/controller/ACL columns.
 */
function restoreImportedCommunication(
	attachName: string,
	excludedNarrators: string[],
	principal: NarratorPrincipal | null,
): CommunicationImportResult {
	const report = emptyCommunicationImportResult();
	const mapping = `${attachName}_communication_map`;
	const candidates = `${attachName}_communication_peers`;
	const count = (from: string, where = "1 = 1") =>
		Number(
			(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${from} WHERE ${where}`).get() as { n: number }).n,
		);
	const enforceBudget = (from: string, limit: number) => {
		if (count(`(SELECT 1 FROM ${from} LIMIT ${limit + 1})`) > limit) {
			throw new AppError(
				"Communication import exceeds the bounded node or peer budget",
				413,
				"IMPORT_COMMUNICATION_TOO_LARGE",
			);
		}
	};

	sqlite.run(`CREATE TEMP TABLE ${mapping} (
		narrator_id TEXT PRIMARY KEY, new_node INTEGER NOT NULL,
		can_write INTEGER NOT NULL DEFAULT 0, source_node INTEGER NOT NULL DEFAULT 0
	)`);
	try {
		const { groups, params } = chunkedInLists(excludedNarrators);
		const excluded = groups.map((group) => `i.id NOT IN ${group}`).join(" AND ");
		sqlite.run(
			`INSERT OR IGNORE INTO temp.${mapping} (narrator_id, new_node)
			 SELECT DISTINCT i.id, NOT EXISTS (SELECT 1 FROM main.narrator_communication_nodes n WHERE n.narrator_id = i.id)
			 FROM ${attachName}.narrators i JOIN main.narrators n ON n.id = i.id
			 ${excluded ? `WHERE ${excluded}` : ""} LIMIT ${MAX_COMMUNICATION_IMPORT_NODES + 1}`,
			params,
		);
		enforceBudget(`temp.${mapping}`, MAX_COMMUNICATION_IMPORT_NODES);

		if (principal) {
			const writable = communicationWritePredicate("n", principal);
			sqlite.run(
				`UPDATE temp.${mapping} SET can_write = EXISTS (
				 SELECT 1 FROM main.narrators n WHERE n.id = ${mapping}.narrator_id AND (${writable.sql})
				)`,
				writable.params,
			);
		}

		copyMessageTasks(attachName, mapping);
		const nodeColumns = tableColumns(attachName, "narrator_communication_nodes");
		const hasNodes = nodeColumns.length > 0;
		if (hasNodes) {
			if (!nodeColumns.includes("narrator_id") || !nodeColumns.includes("parent_narrator_id")) {
				invalidCommunicationImport();
			}
			enforceBudget(`${attachName}.narrator_communication_nodes`, MAX_COMMUNICATION_IMPORT_NODES);
			sqlite.run(`UPDATE temp.${mapping} SET source_node = 1 WHERE narrator_id IN (
			 SELECT narrator_id FROM ${attachName}.narrator_communication_nodes)`);
		}
		const original = nodeColumns.includes("original_parent_narrator_id")
			? "i.original_parent_narrator_id"
			: "NULL";
		const version = nodeColumns.includes("version") ? "i.version" : "1";
		if (
			hasNodes &&
			sqlite
				.prepare(
					`SELECT 1 FROM ${attachName}.narrator_communication_nodes i
				 JOIN temp.${mapping} m ON m.narrator_id = i.narrator_id AND m.new_node = 1
				 GROUP BY i.narrator_id HAVING COUNT(*) > 1 OR
				 MAX(typeof(${version}) <> 'integer' OR ${version} < 1 OR
				 (i.parent_narrator_id IS NOT NULL AND typeof(i.parent_narrator_id) <> 'text') OR
				 (${original} IS NOT NULL AND typeof(${original}) <> 'text') OR
				 i.parent_narrator_id = i.narrator_id OR ${original} = i.narrator_id) = 1 LIMIT 1`,
				)
				.get()
		) {
			invalidCommunicationImport();
		}

		report.nodesPreserved = count(`temp.${mapping}`, "new_node = 0");
		const source = hasNodes
			? `LEFT JOIN ${attachName}.narrator_communication_nodes i ON i.narrator_id = m.narrator_id
			 LEFT JOIN temp.${mapping} p ON p.narrator_id = i.parent_narrator_id
			 LEFT JOIN temp.${mapping} o ON o.narrator_id = ${original}`
			: "";
		if (hasNodes) {
			report.parentsDetachedMissingEndpoints = count(
				`temp.${mapping} m ${source}`,
				"m.new_node = 1 AND i.parent_narrator_id IS NOT NULL AND (p.narrator_id IS NULL OR p.source_node = 0)",
			);
			report.parentsDetachedUnauthorized = count(
				`temp.${mapping} m ${source}`,
				"m.new_node = 1 AND p.source_node = 1 AND NOT (m.can_write AND p.can_write)",
			);
		}
		report.nodesInserted = changesOf(
			sqlite.run(`INSERT INTO main.narrator_communication_nodes
			 (narrator_id, parent_narrator_id, original_parent_narrator_id, version)
			 SELECT m.narrator_id,
			 ${hasNodes ? "CASE WHEN m.can_write AND p.can_write AND p.source_node THEN i.parent_narrator_id ELSE NULL END" : "NULL"},
			 ${hasNodes ? `CASE WHEN m.can_write AND o.can_write THEN ${original} ELSE NULL END` : "NULL"},
			 ${hasNodes ? `COALESCE(${version}, 1)` : "1"}
			 FROM temp.${mapping} m ${source} WHERE m.new_node = 1`),
		);

		// At most sixteen indexed ancestor steps per new node. Cycles, broken retained
		// ancestor chains and a seventeenth node all fail the whole session transaction.
		if (
			sqlite
				.prepare(
					`WITH RECURSIVE paths(id, parent, depth) AS (
				 SELECT n.narrator_id, n.parent_narrator_id, 1
				 FROM main.narrator_communication_nodes n JOIN temp.${mapping} m
				 ON m.narrator_id = n.narrator_id WHERE m.new_node = 1
				 UNION ALL SELECT n.narrator_id, n.parent_narrator_id, p.depth + 1
				 FROM paths p JOIN main.narrator_communication_nodes n ON n.narrator_id = p.parent
				 WHERE p.depth < ${COMMUNICATION_LIMITS.maxDepth}
			 ) SELECT 1 FROM paths p WHERE p.parent IS NOT NULL AND (
				 p.depth >= ${COMMUNICATION_LIMITS.maxDepth} OR NOT EXISTS (
				 SELECT 1 FROM main.narrator_communication_nodes n WHERE n.narrator_id = p.parent)) LIMIT 1`,
				)
				.get()
		) {
			invalidCommunicationImport();
		}

		const peerColumns = tableColumns(attachName, "narrator_communication_peers");
		if (peerColumns.length === 0) return report;
		const peerTable = `${attachName}.narrator_communication_peers`;
		enforceBudget(peerTable, MAX_COMMUNICATION_IMPORT_PEERS);
		const total = count(peerTable);
		if (
			!["endpoint_lo", "endpoint_hi", "source", "created_at"].every((c) => peerColumns.includes(c))
		) {
			report.peersSkipped = report.peersInvalid = total;
			return report;
		}
		const optional = (name: string) => (peerColumns.includes(name) ? `i.${name}` : "NULL");
		// The archive can even define a column named rowid; use a local, numeric ordinal.
		sqlite.run(`CREATE TEMP TABLE ${candidates} AS SELECT ROW_NUMBER() OVER () AS local_ordinal,
		 i.endpoint_lo, i.endpoint_hi, i.source, i.created_at,
		 ${optional("admission_id")} AS admission_id, ${optional("message_id")} AS message_id,
		 CASE WHEN typeof(i.endpoint_lo) <> 'text' OR typeof(i.endpoint_hi) <> 'text'
		 OR i.endpoint_lo >= i.endpoint_hi OR i.source NOT IN ('manual', 'admission')
		 OR i.source IS NULL OR typeof(i.created_at) <> 'text' THEN 'invalid'
		 WHEN lo.narrator_id IS NULL OR hi.narrator_id IS NULL THEN 'missing'
		 WHEN NOT (lo.can_write AND hi.can_write) THEN 'unauthorized' ELSE 'eligible' END AS reason
		 FROM ${peerTable} i
		 LEFT JOIN temp.${mapping} lo ON lo.narrator_id = i.endpoint_lo
		 LEFT JOIN temp.${mapping} hi ON hi.narrator_id = i.endpoint_hi`);
		report.peersMissingEndpoints = count(`temp.${candidates}`, "reason = 'missing'");
		report.peersUnauthorized = count(`temp.${candidates}`, "reason = 'unauthorized'");
		report.peersInvalid = count(`temp.${candidates}`, "reason = 'invalid'");
		report.peersRestored = changesOf(
			sqlite.run(
				`INSERT OR IGNORE INTO main.narrator_communication_peers
				 (id, endpoint_lo, endpoint_hi, created_by, source, admission_id, message_id, created_at)
				 SELECT ? || '_' || local_ordinal, endpoint_lo, endpoint_hi, ?, source, admission_id, message_id, created_at
				 FROM temp.${candidates} WHERE reason = 'eligible'`,
				// Never reuse a source relation ID for an imported peer.
				[generateId(), principal?.userId ?? null],
			),
		);
		report.peersAlreadyPresent =
			count(`temp.${candidates}`, "reason = 'eligible'") - report.peersRestored;
		report.peersSkipped = total - report.peersRestored;
		return report;
	} finally {
		sqlite.run(`DROP TABLE IF EXISTS temp.${candidates}`);
		sqlite.run(`DROP TABLE temp.${mapping}`);
	}
}

type IncomingSessionStep = "insert" | "overwrite" | "skip";

/**
 * What the session step will do with each incoming narrator, judged against the destination's
 * current rows: insert a new id, overwrite an existing one, or skip it (the conflict decision, or
 * an importing user without write access to the existing session). Read-only. The ACL is
 * evaluated for every colliding row up front, so an earlier overwrite cannot change the ACL root
 * used to authorize a later subagent overwrite. An `insert` can still be rejected by another
 * unique constraint when it runs.
 */
function planIncomingSessions(
	attachName: string,
	incomingIds: readonly string[],
	options: ImportOptions,
	principal: NarratorPrincipal | null,
): Map<string, IncomingSessionStep> {
	const writable =
		principal && !principal.isAdmin ? communicationWritePredicate("n", principal) : null;
	const writableBeforeImport = writable
		? new Set(
				(
					sqlite
						.prepare(
							`SELECT n.id FROM main.narrators n
						 WHERE n.id IN (SELECT id FROM ${attachName}.narrators) AND (${writable.sql})`,
						)
						.all(...writable.params) as Array<{ id: string }>
				).map(({ id }) => id),
			)
		: null;
	const existing = new Map(
		(
			sqlite
				.prepare(
					`SELECT id, deleted_at FROM main.narrators WHERE id IN (SELECT id FROM ${attachName}.narrators)`,
				)
				.all() as Array<{ id: string; deleted_at: string | null }>
		).map((row) => [row.id, row.deleted_at] as const),
	);
	const plan = new Map<string, IncomingSessionStep>();
	for (const id of incomingIds) {
		if (!existing.has(id)) {
			plan.set(id, "insert");
			continue;
		}
		// Purge can already have detached one shard. Never change its root owner
		// or introduce more dependents between purge transactions.
		if (existing.get(id) !== null) {
			plan.set(id, "skip");
			continue;
		}
		const decision = options.conflictById?.[id] ?? options.conflictDefault ?? "skip";
		const denied =
			options.importingUserId !== undefined &&
			(!principal || (writableBeforeImport !== null && !writableBeforeImport.has(id)));
		plan.set(id, decision === "skip" || denied ? "skip" : "overwrite");
	}
	return plan;
}

/**
 * 按预览 token 执行导入：全程用 SQLite 原生 SQL 合并。
 *
 * 请求历史按主键 `INSERT OR IGNORE` 追加；会话按冲突决策「UPDATE 现有行」或「跳过」，
 * 新会话直接插入；消息、引用、工具调用和消息块都按主键合并，不删除本地行。
 * 跳过的会话连同它的消息、引用、工具调用、消息块，以及指向它的请求，一起不导入。
 * 整个数据合并在一个事务里完成。
 */
/** A session's counters as readers saw them before an overwrite merged the archive's copy in. */
interface LocalRuntimeCounters {
	rev: number;
	seq: number;
	ver: number;
	cnt: number;
}

/**
 * Write the counters of the imported sessions to `narrator_runtime`, where they live: the
 * `narrators` columns they started in are gone here, though an archive still carries them
 * (`snapshot-builder-worker.ts` writes them back for older importers). A column the archive
 * lacks reads as 0.
 *
 * A new session takes the archive's values. An overwritten one merges the archive's refs into
 * its own history, so its counters come from both sides: the next seq clears every merged ref
 * and both high-water marks, and the message version and model-history revision move past
 * both, so sync tokens, cached counts and model sources see the merged history as new.
 */
function writeImportedRuntimeCounters(
	attachName: string,
	inserted: readonly string[],
	local: ReadonlyMap<string, LocalRuntimeCounters>,
): void {
	if (inserted.length === 0 && local.size === 0) return;
	const archive = new Set(tableColumns(attachName, "narrators"));
	const incoming = (
		column: "model_history_revision" | "next_seq" | "message_version" | "message_count",
	) => (archive.has(column) ? `COALESCE(a.${column}, 0)` : "0");
	const from = `FROM main.narrators n LEFT JOIN ${attachName}.narrators a ON a.id = n.id WHERE n.id = ?`;
	// An archive's counter can trail its refs (one from before the counter existed reads 0).
	const refsHigh = `COALESCE((SELECT MAX(r.seq) + 1
				FROM main.narrator_message_refs r WHERE r.narrator_id = n.id), 0)`;
	const conflict = `ON CONFLICT (narrator_id) DO UPDATE SET
			model_history_revision = max(narrator_runtime.model_history_revision,
				excluded.model_history_revision),
			next_seq = excluded.next_seq,
			message_version = excluded.message_version,
			message_count = excluded.message_count`;
	const insert = sqlite.prepare(
		`INSERT INTO main.narrator_runtime
			(narrator_id, model_history_revision, next_seq, message_version, message_count)
		SELECT n.id, ${incoming("model_history_revision")}, max(${incoming("next_seq")}, ${refsHigh}),
			${incoming("message_version")}, ${incoming("message_count")}
		${from}
		${conflict}`,
	);
	for (const id of inserted) insert.run(id);
	const merge = sqlite.prepare(
		`INSERT INTO main.narrator_runtime
			(narrator_id, model_history_revision, next_seq, message_version, message_count)
		SELECT n.id, max(?, ${incoming("model_history_revision")}) + 1,
			max(?, ${incoming("next_seq")}, ${refsHigh}),
			max(?, ${incoming("message_version")}) + 1, max(?, ${incoming("message_count")})
		${from}
		${conflict}`,
	);
	for (const [id, counters] of local) {
		merge.run(
			Number(counters.rev),
			Number(counters.seq),
			Number(counters.ver),
			Number(counters.cnt),
			id,
		);
	}
}

export async function applyImport(token: string, options: ImportOptions): Promise<ImportResult> {
	const preview = getPreview(token);
	const result: ImportResult = {
		requestsInserted: 0,
		sessionsInserted: 0,
		sessionsOverwritten: 0,
		sessionsSkipped: 0,
		sessionsRejected: 0,
		artifactsInserted: 0,
		artifactsSkipped: 0,
		artifactsInvalid: 0,
		artifactIssues: [],
		providersAdded: 0,
		providersRenamed: 0,
		keysImported: 0,
		keysFailed: 0,
		communication: emptyCommunicationImportResult(),
	};

	await access(preview.snapshotPath).catch(() => {
		throw catalogError("IMPORT_SNAPSHOT_EXPIRED");
	});

	// Sealed credentials are opened before the transaction: scrypt is async and a wrong
	// passphrase must stop here, before any database, settings or credential write.
	const importProviders = options.include?.providers ?? true;
	let transferItems: CredentialTransferData[] = [];
	if (importProviders && (preview.version ?? PLAIN_EXPORT_VERSION) === PLAIN_EXPORT_VERSION) {
		transferItems = (
			await import("@server/lib/sourcing/legacy-transfer")
		).legacyProviderTransferItems(preview.providers);
	}
	if (preview.sealedKeys && importProviders) {
		if (!options.passphrase) throw catalogError("IMPORT_PASSPHRASE_REQUIRED");
		try {
			transferItems = await openProviderTransferItems(
				preview.sealedKeys,
				options.passphrase,
				preview.providers,
			);
		} catch (error) {
			if (error instanceof BundleError) bundleCatalogError(error);
			throw error;
		}
	}
	const incomingProviders = withoutKeys(preview.providers) as Partial<Record<ProviderKey, unknown>>;
	/** Exporting template/id → the local group created by this import. */
	let addedGroups: ReadonlyMap<string, { id: string }> = new Map();

	const attachName = `imp_${randomBytes(4).toString("hex")}`;
	const approvals = `${attachName}_approved`;
	let approvalPath: string | undefined;
	let approvalAttached = false;
	let validation: ArtifactValidation | undefined;
	sqlite.run(`ATTACH DATABASE ? AS ${attachName}`, [preview.snapshotPath]);
	try {
		// Legacy archives contain no deliveries. Validate the private, extracted snapshot
		// before publishing any data, including the separately stored prefix snapshots.
		const importArtifacts =
			(options.include?.sessions ?? true) &&
			tableColumns(attachName, "artifacts").length > 0 &&
			!!sqlite.prepare(`SELECT 1 FROM ${attachName}.artifacts LIMIT 1`).get();
		if (importArtifacts) {
			approvalPath = `${preview.snapshotPath}.${approvals}`;
			try {
				validation = await buildSnapshotInSubprocess({
					mode: VALIDATE_ARTIFACTS,
					sourcePath: preview.snapshotPath,
					outputPath: approvalPath,
				});
				if (!validation) throw new Error("Missing artifact validation report");
			} catch (error) {
				if (!(error instanceof InvalidArtifactArchiveError)) throw error;
				throw new AppError(
					`Import failed: ${error.message}. Export the sessions again and retry.`,
					400,
					"IMPORT_ARTIFACT_INVALID",
				);
			}
		}
		const archiveHasPrefixSnapshots =
			{ ...ALL_DATA_KINDS, ...options.include }.sessions &&
			tableColumns(attachName, "narrator_text_snapshots").includes("sha256");
		let prefixSnapshotsMerged = false;
		if (archiveHasPrefixSnapshots) {
			// Prefix snapshots live in their own file (db/prefix-snapshot-store.ts), written only
			// by the snapshot worker. Merge them there first, each with a fresh publication grace,
			// so the messages committed below never reference content the store lacks. Rows a
			// partly skipped or rolled-back import no longer needs are collected after that grace.
			// When every incoming session is going to be skipped nothing will reference them, so
			// the store is left alone; the transaction below then refuses to write any session.
			const incoming = (
				sqlite.prepare(`SELECT id FROM ${attachName}.narrators`).all() as Array<{ id: string }>
			).map((row) => row.id);
			const plan = planIncomingSessions(
				attachName,
				incoming,
				options,
				resolveCommunicationImportPrincipal(options.importingUserId),
			);
			if ([...plan.values()].some((step) => step !== "skip")) {
				const { importPrefixSnapshotArchive } = await import("./narrator-prefix-snapshots");
				await importPrefixSnapshotArchive(preview.snapshotPath);
				prefixSnapshotsMerged = true;
			}
		}
		// 覆盖列同样取交集（快照与主库可能列数不同）
		const incomingNarratorColumns = tableColumns(attachName, "narrators");
		// `deleted_at` is never overwritten: an import neither deletes a session the target keeps
		// nor brings back one it deleted (that one is being purged). A new row keeps its own
		// tombstone, and the purge job removes it like any other deleted session.
		const narratorColumns = tableColumns("main", "narrators").filter(
			(name) => name !== "id" && name !== "deleted_at" && incomingNarratorColumns.includes(name),
		);
		const absentNarratorFks = absentForeignKeyColumns("narrators");
		const columnAssignments = narratorColumns
			.map((name) => {
				const value = columnValue(name, absentNarratorFks);
				return `"${name}" = (SELECT ${value} FROM ${attachName}.narrators WHERE id = main.narrators.id)`;
			})
			.join(", ");

		if (approvalPath && validation && validation.checked > validation.invalid) {
			sqlite.run(`ATTACH DATABASE ? AS ${approvals}`, [approvalPath]);
			approvalAttached = true;
		}
		let overwrittenIds: string[] = [];
		let restoredForms = false;
		const transaction = sqlite.transaction(() => {
			const counts: ImportResult = {
				...result,
				artifactsSkipped: validation?.checked ?? 0,
				artifactsInvalid: validation?.invalid ?? 0,
				artifactIssues: validation?.issues ?? [],
				communication: emptyCommunicationImportResult(),
			};
			// 批内互相引用（会话父子、消息↔引用）无法靠行序满足，统一延到提交时校验：
			// 提交仍失败就整批回滚，主库不会被改坏。
			sqlite.run("PRAGMA defer_foreign_keys = ON");

			const include = { ...ALL_DATA_KINDS, ...options.include };

			// 1) 会话：先解决 handle 重名。`INSERT OR IGNORE` 遇到 `idx_narrators_handle_fold`
			//    冲突会静默跳过整个会话，它的消息/引用/请求随后全部悬空——跨实例导入时两个
			//    实例里的同名 handle 极常见，改名后数据一条不丢。
			const incomingIds = include.sessions
				? (
						sqlite.prepare(`SELECT id FROM ${attachName}.narrators`).all() as Array<{ id: string }>
					).map((row) => row.id)
				: [];
			const renamedHandles = include.sessions
				? dedupeIncomingHandles(attachName, incomingIds)
				: new Map<string, string>();
			if (renamedHandles.size > 0) {
				logger.info("Import renamed conflicting narrator handles", {
					count: renamedHandles.size,
					samples: [...renamedHandles].slice(0, 5),
				});
			}

			// 自检只修本次新增的行：库里原有的悬空引用不是这次导入造成的，不能顺手动它们。
			const baselines = new Map<string, number>();
			for (const table of IMPORTED_TABLES) {
				const row = sqlite
					.prepare(`SELECT COALESCE(MAX(rowid), 0) AS baseline FROM main.${table}`)
					.get() as { baseline: number };
				baselines.set(table, Number(row.baseline));
			}

			const rejected: string[] = [];
			const skipped: string[] = [];
			const touchedNarratorIds: string[] = [];
			const localCounters = new Map<string, LocalRuntimeCounters>();
			const principal = include.sessions
				? resolveCommunicationImportPrincipal(options.importingUserId)
				: null;
			if (include.sessions) {
				const plan = planIncomingSessions(attachName, incomingIds, options, principal);
				let withheld = 0;
				for (const id of incomingIds) {
					let step = plan.get(id) ?? "skip";
					// The archive's prefix snapshots were not merged because no session was going to
					// be written. One that became writable since must not commit references to
					// content the store does not have. Nothing awaits between that plan and this
					// transaction when the merge is skipped, so this only keeps the invariant local.
					if (archiveHasPrefixSnapshots && !prefixSnapshotsMerged && step !== "skip") {
						step = "skip";
						withheld += 1;
					}
					if (step === "insert") {
						copyTable(attachName, "narrators", {
							where: { column: "id", value: id },
							nullAbsentFks: true,
						});
						// 仍被其它唯一约束挡住时，会话进不来，它的子行必须一起跳过。
						if (sqlite.prepare(`SELECT 1 FROM main.narrators WHERE id = ?`).get(id)) {
							counts.sessionsInserted += 1;
							touchedNarratorIds.push(id);
						} else {
							rejected.push(id);
						}
						continue;
					}
					if (step === "skip") {
						counts.sessionsSkipped += 1;
						skipped.push(id);
						continue;
					}
					// 覆盖只更新会话行本身：删掉本地 refs/tool_calls 会级联抹掉其它表对它们的引用，
					// 也会丢掉导出之后本地新增的历史。合并语义不删除本地数据。
					const backendBefore = (
						sqlite.prepare(`SELECT task_backend FROM main.narrators WHERE id = ?`).get(id) as
							{ task_backend: string | null } | undefined
					)?.task_backend;
					// The counters a reader sees now, before the archive's values are merged in.
					localCounters.set(
						id,
						sqlite
							.prepare(
								`SELECT ${modelHistoryRevisionSql("n")} AS rev, ${nextSeqSql("n")} AS seq,
								${messageVersionSql("n")} AS ver, ${messageCountSql("n")} AS cnt
								FROM main.narrators n WHERE n.id = ?`,
							)
							.get(id) as LocalRuntimeCounters,
					);
					sqlite.run(`UPDATE main.narrators SET ${columnAssignments} WHERE id = ?`, [id]);
					// The Dynamic Spec import's state (outline P2 PR 12b2) is not exported: it relates
					// this machine's spec rows to its outline content. Kept while the incoming row keeps
					// the session's task backend (an administrator's move back stays decided); dropped
					// when it brings another one, derived again by the next attempt.
					sqlite.run(
						`DELETE FROM main.outline_spec_imports WHERE narrator_id = ?
						AND (SELECT task_backend FROM main.narrators WHERE id = ?) IS NOT ?`,
						[id, id, backendBefore ?? null],
					);
					// Workspaces are local UI state, not snapshot tables. Imported session titles
					// still invalidate any candidate generated from their previous metadata.
					sqlite.run(
						`UPDATE main.workspaces SET title_revision = title_revision + 1
						WHERE id IN (SELECT workspace_id FROM main.workspace_panels WHERE narrator_id = ?)`,
						[id],
					);
					counts.sessionsOverwritten += 1;
					touchedNarratorIds.push(id);
				}
				counts.sessionsRejected = rejected.length;
				if (withheld > 0) {
					logger.warn("Import skipped sessions that became writable after its snapshot plan", {
						count: withheld,
					});
				}
				if (rejected.length > 0) {
					logger.warn("Import skipped narrators blocked by unique constraints", {
						count: rejected.length,
						ids: rejected.slice(0, 10),
					});
				}
			}

			// 跳过或被唯一约束挡住的会话：子行和指向它的请求都不进来。
			const excludedNarrators = [...rejected, ...skipped];

			// The context blobs (system prompt, usage snapshot) follow the imported narrator row: a
			// local side row would shadow the legacy columns just written, so it goes, and the
			// archive's own side rows come in. An archive from before the side table has none; its
			// values sit in the legacy `narrators` columns, which readers fall back to and the
			// background split (`narrator-context-blobs-backfill.ts`) moves later.
			if (include.sessions && touchedNarratorIds.length > 0) {
				for (let offset = 0; offset < touchedNarratorIds.length; offset += SQL_PARAM_CHUNK) {
					const chunk = touchedNarratorIds.slice(offset, offset + SQL_PARAM_CHUNK);
					sqlite.run(
						`DELETE FROM main.narrator_context_blobs WHERE narrator_id IN (${chunk
							.map(() => "?")
							.join(", ")})`,
						chunk,
					);
				}
				copyTable(attachName, "narrator_context_blobs", { excludeNarrators: excludedNarrators });
				resetNarratorContextBlobsBackfill(sqlite);
			}

			// 2) 消息、引用、工具调用、消息块：按主键追加。
			//    `body_rows_only = 1` 时正文只在块行里，漏掉块就等于丢了会话内容。
			if (include.sessions) {
				copyTable(attachName, "narrator_messages", {
					nullAbsentFks: true,
					excludeNarrators: excludedNarrators,
				});
				copyTable(attachName, "narrator_message_refs", { excludeNarrators: excludedNarrators });
				writeImportedRuntimeCounters(
					attachName,
					touchedNarratorIds.filter((id) => !localCounters.has(id)),
					localCounters,
				);
				copyTable(attachName, "narrator_tool_calls", {
					nullAbsentFks: true,
					excludeNarrators: excludedNarrators,
				});
				copyImportedToolOutputs(attachName, baselines.get("narrator_tool_calls") ?? 0);
				// An archive from before the compact form brings full execution targets; walk again.
				resetExecutionPlanCompaction(sqlite);
				copyTable(attachName, "narrator_blocks", { excludeNarrators: excludedNarrators });
				copyTable(attachName, "recent_tab_archive_marks", {
					excludeNarrators: excludedNarrators,
				});
				reconcileImportedTeamTraits(attachName);
				// Overwrite keeps destination selector columns when the snapshot predates
				// them. Recompute from the title and traits just written; skip leaves
				// those rows alone. The null-only backfill still fills every other row.
				recomputeNarratorAliasSelectors(sqlite, touchedNarratorIds);
				backfillNarratorAliasSelectors(sqlite, { ownTransaction: false });
				// Import only published content, never a local share or a partial revision. Existing
				// artifacts and all of their pinned revisions win every conflict, even for an overwrite.
				if (approvalAttached) {
					counts.artifactsInserted = copyTable(attachName, "artifacts", {
						excludeNarrators: excludedNarrators,
						artifactApprovals: approvals,
						// Only inline kits are portable. A hash must never select private local bytes.
						forceNull: ["kit_hash"],
					});
					counts.artifactsSkipped -= counts.artifactsInserted;
					// Both the exact verified part and a newly inserted delivery are required.
					// Never silently drop a single part on a storage or constraint error.
					sqlite.run(
						`INSERT INTO main.artifact_chunks (artifact_id, revision, kind, part, data, created_at)
						SELECT c.artifact_id, c.revision, c.kind, c.part, c.data, c.created_at
						FROM ${approvals}.chunks p JOIN ${attachName}.artifact_chunks c ON c.rowid = p.locator
						JOIN main.artifacts a ON a.id = c.artifact_id AND a.revision = c.revision
						WHERE a.rowid > ?`,
						[baselines.get("artifacts") ?? 0],
					);
				}
				copyTable(attachName, "folder_git_identity_bindings");
				removeInvalidFolderIdentityBindings(baselines.get("folder_git_identity_bindings") ?? 0);
				// Prefix snapshot rows were merged into their own store before this transaction.
			}

			// 3) 请求历史最后：它同时引用会话与消息，必须在两者就位后插入
			if (include.requests) {
				counts.requestsInserted = copyTable(attachName, "api_requests", {
					excludeNarrators: excludedNarrators,
					// 会话整类没有导入时，请求上的会话/消息引用必然悬空
					forceNull: include.sessions ? [] : ["narrator_id", "message_id"],
				});
			}

			// 4) 自检：只处理本次新增行，兜住无法预见的悬空引用（日志会写明表与数量）
			repairDanglingReferences(baselines);
			if (include.sessions) {
				// Map only sessions still present after FK repair, never a rejected/deleted endpoint.
				counts.communication = restoreImportedCommunication(
					attachName,
					excludedNarrators,
					principal,
				);
				restoredForms = restoreOpenForms(attachName, principal, baselines);
			}
			// 本次新增的请求计入用量日账本（按 rowid 基线，重复导入被主键跳过的行不会重复计数）
			if (include.requests)
				addImportedRequestsToUsageDaily(sqlite, baselines.get("api_requests") ?? 0);

			// 5) 供应商合并：`saveSettings` 是原子写（临时文件 + rename），放在事务末尾，
			// 失败时数据整批回滚，不会留下「数据进了、供应商没进」的半成品。
			const merge = include.providers ? mergeProviders(incomingProviders, transferItems) : null;
			// Old snapshots never carried the source installation's group definitions. A local
			// group with the same id is *not* evidence of identity, even on session-only imports.
			if (include.sessions) {
				remapImportedNarratorModels(touchedNarratorIds, narratorColumns, merge?.prefixRemaps);
			}
			if (merge) {
				// Read after the transaction commits; a retried transaction recomputes them.
				addedGroups = merge.addedGroups;
				if (merge.changed) {
					const next = structuredClone(settings) as NarraForkSettings;
					for (const key of PROVIDER_KEYS) {
						if (merge.merged[key] !== undefined) {
							(next as unknown as Record<string, unknown>)[key] = merge.merged[key];
						}
					}
					const agentPatch: Record<string, unknown> = {};
					for (const key of AGENT_PROVIDER_KEYS) {
						if (merge.merged[key] !== undefined) agentPatch[key] = merge.merged[key];
					}
					if (Object.keys(agentPatch).length > 0) {
						next.agent = { ...next.agent, ...agentPatch } as NarraForkSettings["agent"];
					}
					saveSettings(next);
					counts.providersAdded = merge.added;
					counts.providersRenamed = merge.renamed;
					if (merge.skipped > 0) {
						// 同 apiKey + 同 baseUrl、单例已配置：默认不导入，避免出现改不动的重复项
						logger.info("Import skipped duplicate providers", { count: merge.skipped });
					}
				}
			}
			overwrittenIds = [...localCounters.keys()];
			return counts;
		});
		// 实例刚启动时后台维护任务（完整性检查、FTS 重建）可能短暂持有写锁。导入是低频
		// 运维操作，短重试即可；不延长全局 busy_timeout——那会把主线程卡在锁等待里。
		// 计数由事务返回：重试时旧的一次已经被回滚，不能让计数叠加。
		for (let attempt = 1; ; attempt += 1) {
			try {
				Object.assign(result, transaction());
				// Overwritten sessions merged refs this process has not seen: their next claim
				// re-checks the floor instead of trusting a heal from before the import.
				if (overwrittenIds.length > 0) clearNarratorSeqFloorHealed(overwrittenIds);
				if (result.sessionsInserted > 0 || result.sessionsOverwritten > 0) {
					eventBus.emit({ type: "narrator:imported" });
					if (restoredForms) notifyHumanAttentionChanged();
					// An archive keeps a deleted session that a kept one still reads; purge it here.
					scheduleNarratorPurge();
				}
				break;
			} catch (error) {
				const code = (error as { code?: string } | null)?.code;
				// The transaction is deferred, so a concurrent commit surfaces as
				// SQLITE_BUSY_SNAPSHOT: same "database is locked", suffixed code.
				const busy = !!code?.startsWith("SQLITE_BUSY") || code === "SQLITE_LOCKED";
				if (!busy || attempt >= 3) throw error;
				await Bun.sleep(250 * attempt);
			}
		}
	} finally {
		for (const alias of approvalAttached ? [approvals, attachName] : [attachName]) {
			try {
				sqlite.run(`DETACH DATABASE ${alias}`);
			} catch (error) {
				logger.warn("Cannot detach import database", { alias, error });
			}
		}
		if (approvalPath)
			await rm(approvalPath, { force: true }).catch((error) =>
				logger.warn("Cannot remove artifact import allowlist", { error }),
			);
	}

	if (result.artifactsSkipped)
		logger.warn("Import skipped artifacts", {
			skipped: result.artifactsSkipped,
			invalid: result.artifactsInvalid,
			samples: result.artifactIssues,
		});
	if (options.include?.sessions ?? true) {
		invalidateGitIdentityCache();
		// Overwritten sessions may bring another task backend; their import state was dropped.
		invalidateTaskBackend();
		resetSpecImportStateCache();
		// An overwritten id may now be another kind of session (team or not).
		forgetTeamSessions();
	}

	// Credential files live outside the SQLite transaction. Restore them only after the
	// configuration and sessions committed, under the ids chosen by the shared allocator.
	if (transferItems.length) {
		const restored = (
			await import("@server/lib/credential-transfer/kinds")
		).restoreProviderTransferItems(transferItems, addedGroups);
		result.keysImported = restored.imported;
		result.keysFailed = restored.failed;
		if (restored.failed > 0) {
			logger.warn("Import could not restore some provider credentials", restored);
		}
	}

	previews.delete(token);
	void rm(preview.snapshotPath, { force: true }).catch(() => {});
	return result;
}

// ── 供应商合并 ───────────────────────────────────────────────────────────

/** 同一端点判定：同 apiKey + 同 baseUrl 即视为同一供应商（忽略结尾斜杠）。 */
function sameProvider(
	a: Record<string, unknown>,
	b: Record<string, unknown>,
	keyA: string | undefined,
	keyB: string | undefined,
): boolean {
	if (!keyA || keyA !== keyB) return false;
	const url = (value: unknown) =>
		String(value ?? "")
			.trim()
			.replace(/\/+$/, "");
	return url(a.baseUrl) === url(b.baseUrl);
}

/**
 * 模型目录的合并：用户编辑层按 id 取并集，同键以导入为准。
 *
 * 实例级策略（`autoApply` / `pinnedVersion`）保留本地——导入搬的是模型数据，不是目录更新策略。
 */
/**
 * 按模型键的第一段（`prefix:model`）改写。
 *
 * 不用 `startsWith(prefix + ":")` 扫整张表：`openai` 会误中 `openai-2:model`。
 * 只认冒号前的完整前缀。旧虚拟值不是合法的供应商配置键。
 */
function rewritePrefixedModelKey(value: string, remaps: Map<string, string>): string {
	if (isAggregationValue(value)) {
		throw new AppError(
			"Retired aggregation metadata in providers.json. Remove the legacy model entry or import sessions only.",
			400,
			"IMPORT_RETIRED_MODEL",
		);
	}
	const colon = value.indexOf(":");
	if (colon < 0) return value;
	const next = remaps.get(value.slice(0, colon));
	if (!next) return value;
	return `${next}:${value.slice(colon + 1)}`;
}

function rememberPrefixRemap(remaps: Map<string, string>, from: string, to: string): void {
	if (!from || !to || from === to) return;
	const existing = remaps.get(from);
	if (existing && existing !== to) return;
	remaps.set(from, to);
}

/**
 * 前缀改名之后，逐模型设置仍指向旧前缀就会挂到本地那个同名供应商上。
 *
 * 每次从原始 `incoming` 复制一份再改：导入事务遇到 `SQLITE_BUSY` 会整段重跑，
 * 改到原对象上会把 `openai:model` 再写成 `openai-2-2:model`。
 */
function remapIncomingModelSettings(
	incoming: Partial<Record<ProviderKey, unknown>>,
	remaps: Map<string, string>,
): Partial<Record<ProviderKey, unknown>> {
	const rewrite = (value: string) => rewritePrefixedModelKey(value, remaps);
	const next: Partial<Record<ProviderKey, unknown>> = { ...incoming };
	if (Array.isArray(incoming.hiddenModels)) {
		next.hiddenModels = incoming.hiddenModels.map((item) => rewrite(String(item)));
	}
	// A list of bare prefixes, not `前缀:模型` keys.
	if (Array.isArray(incoming.autoExcludedProviders)) {
		next.autoExcludedProviders = incoming.autoExcludedProviders.map(
			(prefix) => remaps.get(String(prefix)) ?? String(prefix),
		);
	}
	for (const key of ["modelProtocols", "modelProtocolOverrides"] as const) {
		const record = incoming[key];
		if (!record || typeof record !== "object" || Array.isArray(record)) continue;
		const rewritten: Record<string, unknown> = {};
		for (const [modelKey, value] of Object.entries(record as Record<string, unknown>)) {
			rewritten[rewrite(modelKey)] = value;
		}
		next[key] = rewritten;
	}
	if (Array.isArray(incoming.customModels)) {
		next.customModels = (incoming.customModels as Array<Record<string, unknown>>).map((entry) => {
			const copy = { ...entry };
			if (typeof copy.value === "string") copy.value = rewrite(copy.value);
			if (typeof copy.provider === "string") {
				copy.provider = remaps.get(copy.provider) ?? copy.provider;
			}
			return copy;
		});
	}
	// 模型自定义参数里「单个来源」的键是 `前缀:模型`，跟着前缀改名；旧包的内联本地层同理。
	const catalog = incoming.modelCatalog as Record<string, unknown> | undefined;
	if (catalog && typeof catalog === "object") {
		// Two archived providers with one endpoint become one provider here, so their sources can
		// become one binding. The first in archive order keeps it, with its own parameters.
		const origins = new Map<string, string>();
		const dropped = new Map<string, string>();
		const binding = (value: string): string | null => {
			const target = rewrite(value);
			const origin = origins.get(target) ?? value;
			origins.set(target, origin);
			if (origin === value) return target;
			dropped.set(value, origin);
			return null;
		};
		const rekey = (record: unknown) =>
			record && typeof record === "object" && !Array.isArray(record)
				? Object.fromEntries(
						Object.entries(record as Record<string, unknown>).flatMap(([key, value]) => {
							const target = binding(key);
							return target === null ? [] : [[target, value]];
						}),
					)
				: record;
		const copy: Record<string, unknown> = { ...catalog };
		const library = catalog.library as { sources?: unknown } | undefined;
		if (Array.isArray(library?.sources)) {
			copy.library = {
				...library,
				sources: library.sources.flatMap((source) => {
					if (typeof source?.value !== "string") return [source];
					const value = binding(source.value);
					return value === null ? [] : [{ ...source, value }];
				}),
			};
		}
		for (const layer of ["overrides", "local"] as const) {
			const value = catalog[layer] as Record<string, unknown> | undefined;
			if (value && typeof value === "object")
				copy[layer] = { ...value, connections: rekey(value.connections) };
		}
		if (dropped.size)
			logger.warn("Imported model sources share one endpoint; kept the first of each", {
				dropped: dropped.size,
				sources: [...dropped].slice(0, 20).map(([source, kept]) => ({ source, kept })),
			});
		next.modelCatalog = copy;
	}
	return next;
}

/** 合并 `agent` 下的逐模型设置；返回是否产生了变化。 */
function mergeAgentModelSettings(
	current: NarraForkSettings,
	incoming: Partial<Record<ProviderKey, unknown>>,
	merged: Partial<Record<ProviderKey, unknown>>,
): boolean {
	const agent = (current.agent ?? {}) as unknown as Record<string, unknown>;
	const out = merged as Record<string, unknown>;
	let changed = false;

	for (const key of ["hiddenModels", "autoExcludedProviders"] as const) {
		const list = incoming[key];
		if (!Array.isArray(list)) continue;
		out[key] = [...new Set([...((agent[key] as string[] | undefined) ?? []), ...list])];
		changed = true;
	}

	for (const key of ["modelProtocols", "modelProtocolOverrides"] as const) {
		const patch = incoming[key];
		if (!patch || typeof patch !== "object") continue;
		out[key] = {
			...((agent[key] as Record<string, unknown> | undefined) ?? {}),
			...(patch as Record<string, unknown>),
		};
		changed = true;
	}

	if (Array.isArray(incoming.customModels)) {
		const byValue = new Map<string, Record<string, unknown>>();
		for (const entry of (agent.customModels as Array<Record<string, unknown>>) ?? []) {
			byValue.set(String(entry.value ?? ""), entry);
		}
		for (const entry of incoming.customModels as Array<Record<string, unknown>>) {
			byValue.set(String(entry.value ?? ""), entry);
		}
		out.customModels = [...byValue.values()];
		changed = true;
	}

	// Overrides are merged into the catalog's own file (incoming wins per entry); the
	// catalog keeps owning `agent.modelCatalog`, so nothing goes into the settings patch.
	if (incoming.modelCatalog && typeof incoming.modelCatalog === "object") {
		importModelCatalogSettings(incoming.modelCatalog);
		changed = true;
	}

	return changed;
}

function mergeProviders(
	incoming: Partial<Record<ProviderKey, unknown>>,
	transferItems: readonly CredentialTransferData[],
): {
	merged: Partial<Record<ProviderKey, unknown>>;
	changed: boolean;
	added: number;
	renamed: number;
	skipped: number;
	/** Incoming prefix → the prefix it was imported under, for providers that were renamed. */
	prefixRemaps: Map<string, string>;
	/** Only newly added groups receive credentials; merged local groups keep their own. */
	addedGroups: Map<string, { id: string }>;
} {
	const current = structuredClone(settings) as NarraForkSettings;
	const merged: Partial<Record<ProviderKey, unknown>> = {};
	let changed = false;
	let added = 0;
	let renamed = 0;
	let skipped = 0;
	const prefixRemaps = new Map<string, string>();
	const addedGroups = new Map<string, { id: string }>();
	const allocator = createGroupAllocator();
	const store = getProviderKeyStore();
	const firstIncomingKeys = new Map<string, string>();
	for (const item of transferItems) {
		if (item.credential?.auth.kind !== "api_key") continue;
		const key = transferGroupKey(item.templateId, item.group.id);
		if (!firstIncomingKeys.has(key)) firstIncomingKeys.set(key, item.credential.auth.apiKey);
	}

	const listKeys = ["customApiProviders", "nugProviders"] as const;
	for (const key of listKeys) {
		const incomingList = incoming[key];
		if (!Array.isArray(incomingList) || incomingList.length === 0) continue;
		const currentList = [
			...(((current as unknown as Record<string, unknown>)[key] ?? []) as Array<
				Record<string, unknown>
			>),
		];
		const existingNames = new Set(currentList.map((item) => String(item.name ?? "")));
		for (const item of incomingList as Array<Record<string, unknown>>) {
			const copy = { ...item };
			const templateId: ServiceTemplateId =
				key === "nugProviders" ? "nug" : identifyService(copy as never).templateId;
			const sourceKey = transferGroupKey(templateId, String(copy.id ?? ""));
			const incomingKey = firstIncomingKeys.get(sourceKey);
			// 同一端点（同 apiKey + 同 baseUrl）已在本地：默认不导入，避免出现一堆
			// 内容相同、id 也相同的副本——那会让整个供应商列表无法编辑。
			const sameEndpoint = currentList.find((existing) =>
				sameProvider(existing, copy, store.firstGroupKey(String(existing.id ?? "")), incomingKey),
			);
			if (sameEndpoint) {
				// 同一端点留在本地供应商上。两边前缀不同时，模型设置要改挂到本地前缀。
				rememberPrefixRemap(
					prefixRemaps,
					String(copy.prefix ?? ""),
					String(sameEndpoint.prefix ?? ""),
				);
				skipped += 1;
				continue;
			}
			const incomingPrefix = String(copy.prefix ?? "");
			const allocated = allocator.allocate({
				id: String(copy.id ?? ""),
				prefix: incomingPrefix,
			});
			copy.id = allocated.id;
			copy.prefix = allocated.prefix;
			addedGroups.set(sourceKey, { id: allocated.id });
			rememberPrefixRemap(prefixRemaps, incomingPrefix, allocated.prefix);
			// 重名 → 自动追加「-副本」（多次重复时继续加编号）
			const name = String(copy.name ?? "导入的供应商");
			if (existingNames.has(name)) {
				let n = 1;
				let candidate = `${name}-副本`;
				while (existingNames.has(candidate)) {
					n += 1;
					candidate = `${name}-副本${n}`;
				}
				copy.name = candidate;
				existingNames.add(candidate);
				renamed += 1;
			} else {
				existingNames.add(name);
			}
			currentList.push(copy);
			added += 1;
		}
		(merged as Record<string, unknown>)[key] = currentList;
		changed = true;
	}

	// 平台实例：与列表型供应商同一套避让规则。前缀是模型命名空间，本地已占用的前缀
	// 必须改名后再导入，否则两个实例会同时解析到同一批模型 ID。
	const incomingInstances = incoming.platformInstances;
	if (Array.isArray(incomingInstances) && incomingInstances.length > 0) {
		const agent = (current.agent ?? {}) as unknown as Record<string, unknown>;
		const currentList = [...((agent.platformInstances ?? []) as Array<Record<string, unknown>>)];
		for (const item of incomingInstances as Array<Record<string, unknown>>) {
			const copy = { ...item };
			const platform = String(copy.platform ?? "");
			const prefix = String(copy.prefix ?? "");
			// 同平台同前缀就是同一条命名空间，内容一样的实例没必要再导一份。
			if (
				currentList.some(
					(entry) =>
						String(entry.platform ?? "") === platform && String(entry.prefix ?? "") === prefix,
				)
			) {
				skipped += 1;
				continue;
			}
			const allocated = allocator.allocate({ id: String(copy.id ?? ""), prefix });
			copy.id = allocated.id;
			copy.prefix = allocated.prefix;
			rememberPrefixRemap(prefixRemaps, prefix, allocated.prefix);
			if (prefix !== allocated.prefix) renamed += 1;
			currentList.push(copy);
			added += 1;
		}
		(merged as Record<string, unknown>).platformInstances = currentList;
		changed = true;
	}

	// 逐模型设置（隐藏、协议、自定义模型、上下文元数据）跟着供应商一起搬。
	// 前缀避让发生在上面：这里用改写后的键，避免设置还粘在本地那个同名供应商上。
	if (
		mergeAgentModelSettings(current, remapIncomingModelSettings(incoming, prefixRemaps), merged)
	) {
		changed = true;
	}

	// 单例平台：本地已配置就不动它。覆盖本地配置是"导入后反而坏了"的直接来源。
	for (const key of ["codex", "tokendance", "commandCode"] as const) {
		const value = incoming[key];
		if (value === undefined) continue;
		const configured =
			key === "tokendance"
				? !!store.firstGroupKey("tokendance")
				: (current as unknown as Record<string, unknown>)[key] !== undefined;
		if (configured) {
			skipped += 1;
			continue;
		}
		added += 1;
		(merged as Record<string, unknown>)[key] = value;
		if (key === "tokendance") {
			addedGroups.set(transferGroupKey("tokendance", "tokendance"), { id: "tokendance" });
		}
		if (key === "commandCode") {
			addedGroups.set(transferGroupKey("command-code", "CommandCode"), { id: "CommandCode" });
		}
		changed = true;
	}

	return {
		merged,
		changed,
		added,
		renamed,
		skipped,
		prefixRemaps,
		addedGroups,
	};
}

/** Only rewrite columns this import wrote, never local restorations omitted by old archives. */
function remapImportedNarratorModels(
	ids: readonly string[],
	imported: readonly string[],
	remaps?: Map<string, string>,
): void {
	if (!ids.length) return;
	const columns = ["model", "pending_model_restore", "traits"].filter((column) =>
		imported.includes(column),
	);
	if (!columns.length) return;
	const migration = new AggregationRetirement(undefined, remaps);
	const projection = columns.map((column) =>
		column === "traits"
			? `CASE WHEN traits LIKE '%custom-subagent-models:%' THEN substr(traits,1,${MAX_TRAITS_LENGTH + 1}) END AS traits`
			: `substr("${column}",1,2049) AS "${column}"`,
	);
	const select = sqlite.prepare(
		`SELECT id, ${projection.join(", ")}
		 FROM main.narrators WHERE id IN (SELECT value FROM json_each(?)) LIMIT 64`,
	);
	const updates = columns.map((column) =>
		sqlite.prepare(`UPDATE main.narrators SET "${column}" = ? WHERE id = ?`),
	);
	for (let start = 0; start < ids.length; start += 64) {
		const rows = select.all(JSON.stringify(ids.slice(start, start + 64))) as Array<
			Record<string, string | null>
		>;
		for (const row of rows) {
			columns.forEach((column, index) => {
				const value = row[column];
				if (!value) return;
				if (typeof value !== "string" || (column !== "traits" && value.length > 2048))
					throw new AppError("Invalid imported model or restriction", 400, "IMPORT_INVALID_MODEL");
				const field = `narrators.${row.id}.${column}`;
				const next =
					column === "traits" ? migration.traits(field, value) : migration.choice(field, value);
				if (next !== value) updates[index]?.run(next, row.id as string);
			});
		}
	}
	migration.backup("import");
}

// ── 清空 ─────────────────────────────────────────────────────────────────

export interface ClearResult {
	target: ClearTarget;
	deleted: { requests: number; sessions: number; providers: number };
}

/** 清空指定类别的数据。调用方负责先验证密码。 */
export async function clearData(target: ClearTarget): Promise<ClearResult> {
	const deleted = { requests: 0, sessions: 0, providers: 0 };
	const clearRequests = target === "requests" || target === "all";
	const clearSessions = target === "sessions" || target === "all";
	const clearProviders = target === "providers" || target === "all";
	// Loaded on demand: data-portability is also used by lightweight import/export entrypoints,
	// where eagerly loading CodexManager would cycle through settings and credential migration.
	const codex = clearProviders
		? (await import("@server/lib/codex-manager")).getCodexManager()
		: null;

	if (clearRequests || clearSessions || clearProviders) {
		const transaction = sqlite.transaction(() => {
			if (clearRequests) {
				const before = sqlite.prepare(`SELECT COUNT(*) AS n FROM api_requests`).get() as {
					n: number;
				};
				sqlite.run(`DELETE FROM api_requests`);
				// 用量日账本是按天汇总的请求历史，随请求历史一起清空。
				sqlite.run(`DELETE FROM usage_daily`);
				deleted.requests = Number(before.n);
			}
			if (clearSessions) {
				const before = sqlite.prepare(`SELECT COUNT(*) AS n FROM narrators`).get() as {
					n: number;
				};
				// FK-cascaded panel removal must invalidate previously generated title candidates.
				sqlite.run(`UPDATE workspaces SET title_revision = title_revision + 1
					WHERE id IN (SELECT workspace_id FROM workspace_panels WHERE narrator_id IS NOT NULL)`);
				// 顺序：先断开其它表的会话引用（保留请求历史等），再删依赖表与会话本体。
				sqlite.run(`UPDATE terminals SET narrator_id = NULL WHERE narrator_id IS NOT NULL`);
				sqlite.run(
					`UPDATE benchmark_task_results SET narrator_id = NULL WHERE narrator_id IS NOT NULL`,
				);
				if (target === "all") {
					sqlite.run(`DELETE FROM artifact_shares`);
					sqlite.run(`DELETE FROM artifact_chunks`);
					sqlite.run(`DELETE FROM artifacts`);
				} else {
					// Clearing sessions must not revoke deliveries. As in narrator-purge, freeze
					// the last root owner (even NULL), leaving already detached artifacts alone.
					sqlite.run(`UPDATE artifacts SET narrator_id = NULL, root_id = NULL,
						owner_user_id = CASE WHEN root_id IS NULL THEN owner_user_id ELSE
							(SELECT owner_user_id FROM narrators WHERE id = artifacts.root_id) END
						WHERE root_id IS NOT NULL OR narrator_id IS NOT NULL`);
				}
				sqlite.run(`DELETE FROM agent_message_tasks`);
				sqlite.run(`DELETE FROM narrator_message_refs`);
				// Moved tool results; the ledger delete would cascade to them row by row.
				sqlite.run(`DELETE FROM narrator_tool_outputs`);
				sqlite.run(`DELETE FROM narrator_tool_calls`);
				sqlite.run(`DELETE FROM narrator_messages`);
				sqlite.run(`DELETE FROM recent_tab_archive_marks`);
				// Unlike narrator picks, folder picks have no narrator FK to cascade through.
				sqlite.run(`DELETE FROM folder_git_identity_bindings`);
				// The Dynamic Spec import's state (outline P2 PR 12b2); the narrator FK cascades too.
				sqlite.run(`DELETE FROM outline_spec_imports`);
				// What the swallowed-content scan recorded about these sessions (outline P2 PR 12c).
				sqlite.run(`DELETE FROM outline_spec_loss_findings`);
				sqlite.run(`DELETE FROM outline_spec_loss_scans`);
				// Teams are their coordinator sessions: the team row restricts the session delete, and
				// its work items and events cascade with it. Children first, explicitly.
				sqlite.run(`DELETE FROM team_path_locks`);
				sqlite.run(`DELETE FROM team_work_events`);
				sqlite.run(`DELETE FROM team_work_item_dependencies`);
				sqlite.run(`DELETE FROM team_work_items`);
				sqlite.run(`DELETE FROM project_teams`);
				// Exact peers first, then inheritance nodes; never reconnect children during clear.
				sqlite.run(`DELETE FROM narrator_communication_peers`);
				sqlite.run(`DELETE FROM narrator_communication_nodes`);
				sqlite.run(`DELETE FROM narrator_context_blobs`);
				sqlite.run(`DELETE FROM narrator_runtime`);
				sqlite.run(`DELETE FROM narrators`);
				deleted.sessions = Number(before.n);
			}
			// 供应商最后清：`saveSettings` 是原子写，失败则上面已删的数据一并回滚。
			if (clearProviders) {
				const next = structuredClone(settings) as NarraForkSettings;
				let removed = 0;
				for (const key of PROVIDER_KEYS) {
					const value = (next as unknown as Record<string, unknown>)[key];
					if (Array.isArray(value)) removed += value.length;
					else if (value !== undefined) removed += 1;
					(next as unknown as Record<string, unknown>)[key] = Array.isArray(value) ? [] : undefined;
				}
				// 逐模型的供应商设置同样归零；模型目录本身不清——它包含用户手写的模型卡片，
				// 不属于"删掉这个供应商"的范畴。
				const agent = next.agent as unknown as Record<string, unknown> | undefined;
				if (agent) {
					for (const key of [
						"platformInstances",
						"hiddenModels",
						"customModels",
						"autoExcludedProviders",
					] as const) {
						const value = agent[key];
						if (Array.isArray(value)) removed += value.length;
						agent[key] = [];
					}
					for (const key of ["modelProtocols", "modelProtocolOverrides"] as const) {
						const value = agent[key];
						if (value && typeof value === "object") removed += Object.keys(value).length;
						agent[key] = {};
					}
				}
				const groupIds = [
					...(settings.customApiProviders ?? []).map((provider) => provider.id),
					...(settings.nugProviders ?? []).map((provider) => provider.id),
					...(settings.tokendance ? ["tokendance"] : []),
					...(settings.commandCode ? ["CommandCode"] : []),
				];
				const snapshot = codex?.snapshot();
				const codexIds = [...(snapshot?.entries ?? []), ...(snapshot?.archivedEntries ?? [])].map(
					(entry) => entry.id,
				);
				saveSettings(next);
				for (const id of groupIds) getProviderKeyStore().removeGroup(id);
				if (codexIds.length) codex?.removeCredentials(codexIds);
				const credentials = getCredentialStore();
				if (credentials.unified) credentials.savePlugins([]);
				deleted.providers = removed;
			}
		});
		transaction();
		if (clearProviders) {
			await (await import("@server/lib/credential-transfer/plugin")).clearPluginCredentialSecrets();
		}
		if (clearSessions) {
			invalidateGitIdentityCache();
			invalidateTaskBackend();
			resetSpecImportStateCache();
			forgetTeamSessions();
		}
	}

	return { target, deleted };
}
